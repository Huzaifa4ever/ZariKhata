/**
 * Company (supplier) credit: what we hold with them, and what of it is still
 * loose.
 *
 * There are two different, both-correct answers to "how much credit do we have
 * with this company", and conflating them is how supplier accounting goes
 * wrong, so they are kept apart here:
 *
 *   creditBalance      - the ledger answer. opening + debits - credits, and
 *                        when that comes out negative, the company is holding
 *                        our money. This is the number on the statement.
 *
 *   unappliedPayments  - the allocation answer. Money we have paid that is not
 *                        yet matched against any particular invoice. This is
 *                        the pool that can be put towards a purchase.
 *
 * They agree whenever the company's account started at zero, which is the
 * normal case. They diverge when there was an opening balance: pay 60,000
 * against a 50,000 opening balance and the ledger says they hold 10,000 of
 * ours, while 60,000 is unapplied because an opening balance is not an invoice
 * anything can be allocated to.
 *
 * Applying credit to a purchase moves money between those two answers and
 * changes neither total. It writes an allocation row and nothing else: no
 * second LedgerEntry, no second AccountTransaction. The CREDIT was already
 * posted the day the money left, and posting it again - the obvious-looking
 * way to "apply" an advance - would pay the company twice in the books while
 * the drawer only emptied once.
 */
import { DocumentStatus, Prisma } from '@prisma/client';
import type { Tx } from '../db/prisma';
import { getSupplierBalance } from './ledger';
import { deriveStatusFromBalance } from './invoiceStatus';
import { AppError } from './errors';

const Decimal = Prisma.Decimal;

export interface SupplierPosition {
  /** opening + DEBIT - CREDIT. Positive: we owe them. Negative: they hold ours. */
  balance: Prisma.Decimal;
  /** What we still owe. Never negative. */
  outstanding: Prisma.Decimal;
  /** What they hold of ours. Never negative. */
  creditBalance: Prisma.Decimal;
  /** Paid but not yet matched to an invoice - the pool applicable to a purchase. */
  unappliedPayments: Prisma.Decimal;
  totalPurchased: Prisma.Decimal;
  totalPaid: Prisma.Decimal;
  openingBalance: Prisma.Decimal;
}

/** One payment with the part of it that has not been put against an invoice. */
export interface UnappliedPayment {
  id: number;
  paymentDate: Date;
  amount: Prisma.Decimal;
  allocated: Prisma.Decimal;
  unapplied: Prisma.Decimal;
}

/**
 * Every payment to this company that still has money loose on it, oldest
 * first - the same order payments are applied in everywhere else.
 */
export async function listUnappliedPayments(
  tx: Tx,
  businessId: number,
  supplierId: number,
): Promise<UnappliedPayment[]> {
  const payments = await tx.supplierPayment.findMany({
    where: { businessId, supplierId },
    include: { allocations: true },
    orderBy: [{ paymentDate: 'asc' }, { id: 'asc' }],
  });

  return payments
    .map((p) => {
      const allocated = p.allocations.reduce(
        (sum, a) => sum.plus(a.allocatedAmount.toString()),
        new Decimal(0),
      );
      return {
        id: p.id,
        paymentDate: p.paymentDate,
        amount: new Decimal(p.amount.toString()),
        allocated,
        unapplied: new Decimal(p.amount.toString()).minus(allocated),
      };
    })
    .filter((p) => p.unapplied.gt(0));
}

export async function getSupplierPosition(
  tx: Tx,
  businessId: number,
  supplierId: number,
): Promise<SupplierPosition> {
  const supplier = await tx.supplier.findFirstOrThrow({ where: { id: supplierId, businessId } });
  const balance = await getSupplierBalance(tx, supplierId);

  const [purchased, paid, unapplied] = await Promise.all([
    tx.purchase.aggregate({
      where: { businessId, supplierId, status: { not: DocumentStatus.VOID } },
      _sum: { total: true },
    }),
    tx.supplierPayment.aggregate({ where: { businessId, supplierId }, _sum: { amount: true } }),
    listUnappliedPayments(tx, businessId, supplierId),
  ]);

  return {
    balance,
    outstanding: Decimal.max(new Decimal(0), balance),
    creditBalance: Decimal.max(new Decimal(0), balance.negated()),
    unappliedPayments: unapplied.reduce((sum, p) => sum.plus(p.unapplied), new Decimal(0)),
    totalPurchased: new Decimal(purchased._sum.total?.toString() ?? 0),
    totalPaid: new Decimal(paid._sum.amount?.toString() ?? 0),
    openingBalance: new Decimal(supplier.openingBalance.toString()),
  };
}

export interface AppliedCredit {
  applied: Prisma.Decimal;
  /** Which payments it came off, for the audit trail. */
  fromPayments: Array<{ paymentId: number; amount: Prisma.Decimal }>;
}

/**
 * Put money already paid towards a purchase invoice.
 *
 * Bounded by three things at once, and silently takes the smallest: what was
 * asked for, what the invoice still owes, and what is actually loose. Asking
 * for more credit than exists is not an error - it is the normal case of
 * "put whatever is spare against this" - so it applies what it can.
 *
 * Must run inside a transaction: it writes allocation rows and the invoice
 * totals that must agree with them.
 */
export async function applyCreditToPurchase(
  tx: Tx,
  params: { businessId: number; supplierId: number; purchaseId: number; amount?: Prisma.Decimal | number | string },
): Promise<AppliedCredit> {
  const purchase = await tx.purchase.findFirst({
    where: { id: params.purchaseId, businessId: params.businessId, supplierId: params.supplierId },
  });
  if (!purchase) throw AppError.notFound('That purchase was not found for this company.');
  if (purchase.status === DocumentStatus.VOID) {
    throw AppError.badRequest('This purchase has been voided, so nothing can be applied to it.');
  }

  const invoiceOwes = new Decimal(purchase.balance.toString());
  if (invoiceOwes.lte(0)) {
    throw AppError.badRequest('That purchase is already settled - there is nothing left to apply credit to.');
  }

  const pool = await listUnappliedPayments(tx, params.businessId, params.supplierId);
  const poolTotal = pool.reduce((sum, p) => sum.plus(p.unapplied), new Decimal(0));
  if (poolTotal.lte(0)) {
    throw AppError.badRequest('This company is not holding any unapplied payment to put against an invoice.');
  }

  const asked = params.amount === undefined ? poolTotal : new Decimal(params.amount.toString());
  if (asked.lte(0)) throw AppError.badRequest('Enter how much credit to apply.');

  let remaining = Decimal.min(asked, invoiceOwes, poolTotal);
  const fromPayments: Array<{ paymentId: number; amount: Prisma.Decimal }> = [];

  for (const payment of pool) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(payment.unapplied, remaining);
    await tx.supplierPaymentAllocation.create({
      data: {
        supplierPaymentId: payment.id,
        purchaseId: params.purchaseId,
        allocatedAmount: take.toString(),
      },
    });
    fromPayments.push({ paymentId: payment.id, amount: take });
    remaining = remaining.minus(take);
  }

  const applied = fromPayments.reduce((sum, p) => sum.plus(p.amount), new Decimal(0));
  if (applied.gt(0)) {
    const newAmountPaid = new Decimal(purchase.amountPaid.toString()).plus(applied);
    const newBalance = invoiceOwes.minus(applied);
    await tx.purchase.update({
      where: { id: params.purchaseId },
      data: {
        amountPaid: newAmountPaid.toString(),
        balance: newBalance.toString(),
        status: deriveStatusFromBalance(newBalance, newAmountPaid),
      },
    });
  }

  return { applied, fromPayments };
}
