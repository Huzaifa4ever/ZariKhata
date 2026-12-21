import { DocumentStatus, LedgerDirection, PartyType, Prisma, SequenceType, PaymentMethod } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { runInTransaction } from '../../lib/db';
import { consumeBatchesFifo } from '../../lib/fifoBatches';
import { recordLedgerEntry } from '../../lib/ledger';
import { recordAccountTransaction } from '../../lib/accountLedger';
import { nextInvoiceNumber } from '../../lib/invoiceNumber';
import { writeAuditLog } from '../../lib/audit';
import { AppError } from '../../lib/errors';
import { deriveStatus } from '../../lib/invoiceStatus';
import { parseBusinessDate } from '../../lib/dates';
import { resolveDiscount } from '../../lib/discount';

const Decimal = Prisma.Decimal;

export interface SaleItemInput {
  productId: number;
  quantity: number;
  unitPrice: number;
  /** A flat figure off this line. Kept for corrections and older callers. */
  discount?: number;
  /**
   * A percentage off this line, which is how a counter discount is actually
   * agreed - "ten percent off the Aegis". Wins over `discount` when both
   * arrive; the money it produces is what the books use.
   */
  discountPercent?: number;
}

export interface CreateSaleInput {
  farmerId?: number | null;
  customerName?: string;
  invoiceDate: string;
  dueDate?: string;
  discount?: number;
  /** A percentage of the subtotal, instead of typing the rupee figure. */
  discountPercent?: number;
  notes?: string;
  items: SaleItemInput[];
  initialPayment?: { accountId: number; amount: number; method: PaymentMethod; notes?: string };
}

export async function createSale(businessId: number, userId: number, input: CreateSaleInput) {
  if (input.items.length === 0) throw AppError.badRequest('A sale needs at least one item');

  // A walk-in sale has no farmer. Only validate one when it was actually given.
  const farmer = input.farmerId
    ? await prisma.farmer.findFirst({ where: { id: input.farmerId, businessId } })
    : null;
  if (input.farmerId && !farmer) throw AppError.notFound('Farmer not found');

  const products = await prisma.product.findMany({
    where: { id: { in: input.items.map((i) => i.productId) }, businessId },
  });
  if (products.length !== new Set(input.items.map((i) => i.productId)).size) {
    throw AppError.badRequest('One or more products were not found');
  }

  // Each line is discounted on its own, against its own gross, before
  // anything is summed. Working out a percentage against the invoice total
  // instead would spread one product's discount across every other line.
  const lineTotals = input.items.map((item) => {
    const gross = new Decimal(item.quantity).times(item.unitPrice);
    const { amount, percent } = resolveDiscount(gross, item);
    return { ...item, lineDiscount: amount, linePercent: percent, lineTotal: gross.minus(amount) };
  });
  const subtotal = lineTotals.reduce((sum, i) => sum.plus(i.lineTotal), new Decimal(0));
  const { amount: invoiceDiscount, percent: discountPercent } = resolveDiscount(subtotal, input);
  // `total` is the discounted figure, and it is the only one anything
  // downstream sees: the receivable posted to the farmer's ledger, the
  // balance on the invoice, what the dashboard counts as a sale, and what
  // profit and loss treats as revenue all read from here.
  const total = subtotal.minus(invoiceDiscount);
  if (total.lt(0)) throw AppError.badRequest('Total cannot be negative');

  const initialPaymentAmount = new Decimal(input.initialPayment?.amount ?? 0);
  if (initialPaymentAmount.gt(total)) {
    throw AppError.badRequest('Initial payment cannot exceed the invoice total');
  }

  // A walk-in has no account to owe against. Letting one leave unpaid wrote an
  // invoice with a balance that no receivables figure anywhere could see - the
  // Sales list called it UNPAID while the dashboard, the farmer ledger and
  // every statement reported nothing owing, so the shop quietly under-counted
  // what it was owed. Credit requires a name to chase.
  if (!farmer && total.gt(initialPaymentAmount)) {
    throw AppError.badRequest(
      'A walk-in customer has no account to carry credit on. Take the full amount, or add the buyer as a farmer first so the balance shows on their khata.',
    );
  }

  const sale = await runInTransaction(async (tx) => {
    const invoiceNumber = await nextInvoiceNumber(tx, businessId, SequenceType.SALE);

    const created = await tx.sale.create({
      data: {
        businessId,
        farmerId: farmer ? farmer.id : null,
        customerName: farmer ? null : input.customerName?.trim() || null,
        invoiceNumber,
        invoiceDate: parseBusinessDate(input.invoiceDate),
        dueDate: input.dueDate ? parseBusinessDate(input.dueDate) : null,
        subtotal: subtotal.toString(),
        discount: invoiceDiscount.toString(),
        discountPercent: discountPercent ? discountPercent.toString() : null,
        total: total.toString(),
        amountPaid: '0',
        balance: total.toString(),
        status: DocumentStatus.UNPAID,
        notes: input.notes,
        createdByUserId: userId,
      },
    });

    for (const item of lineTotals) {
      // Overselling is rejected here: consumeBatchesFifo throws a conflict
      // if total remaining stock across all batches is less than requested,
      // and the row lock it takes on Product serializes two concurrent
      // sales of the same product so they can't both succeed against stock
      // that only covers one of them.
      const { consumed, weightedUnitCost } = await consumeBatchesFifo(tx, {
        businessId,
        productId: item.productId,
        quantity: item.quantity,
        relatedType: 'Sale',
        relatedId: created.id,
        createdByUserId: userId,
      });

      await tx.saleItem.create({
        data: {
          saleId: created.id,
          productId: item.productId,
          batchId: consumed[0]?.batchId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          unitCost: weightedUnitCost.toString(),
          discount: item.lineDiscount.toString(),
          discountPercent: item.linePercent ? item.linePercent.toString() : null,
          lineTotal: item.lineTotal.toString(),
        },
      });
    }

    // Only a registered farmer has a running account. A walk-in owes nothing
    // on credit, so posting a ledger entry for them would invent a debtor.
    if (farmer) {
      await recordLedgerEntry(tx, {
        businessId,
        partyType: PartyType.FARMER,
        farmerId: farmer.id,
        direction: LedgerDirection.DEBIT,
        amount: total,
        relatedType: 'Sale',
        relatedId: created.id,
        description: `Sale ${invoiceNumber}`,
        entryDate: created.invoiceDate,
      });
    }

    await writeAuditLog(tx, {
      businessId,
      userId,
      action: 'CREATE',
      entityType: 'Sale',
      entityId: created.id,
      afterData: { invoiceNumber, total: total.toString(), farmerId: farmer?.id ?? null, customerName: input.customerName ?? null },
    });

    let finalSale = created;

    if (initialPaymentAmount.gt(0) && input.initialPayment) {
      const account = await tx.account.findFirst({ where: { id: input.initialPayment.accountId, businessId } });
      if (!account) throw AppError.notFound('Account not found');

      // A registered farmer gets a FarmerPayment allocated to the invoice so
      // it shows on their statement. A walk-in has no statement, so the money
      // is booked straight to the account against the sale itself.
      if (farmer) {
        const payment = await tx.farmerPayment.create({
          data: {
            businessId,
            farmerId: farmer.id,
            accountId: input.initialPayment.accountId,
            amount: initialPaymentAmount.toString(),
            method: input.initialPayment.method,
            notes: input.initialPayment.notes ?? `Initial payment on sale ${invoiceNumber}`,
            createdByUserId: userId,
          },
        });
        await tx.farmerPaymentAllocation.create({
          data: { farmerPaymentId: payment.id, saleId: created.id, allocatedAmount: initialPaymentAmount.toString() },
        });
        await recordLedgerEntry(tx, {
          businessId,
          partyType: PartyType.FARMER,
          farmerId: farmer.id,
          direction: LedgerDirection.CREDIT,
          amount: initialPaymentAmount,
          relatedType: 'FarmerPayment',
          relatedId: payment.id,
          description: `Payment on sale ${invoiceNumber}`,
          entryDate: created.invoiceDate,
        });
        await recordAccountTransaction(tx, {
          businessId,
          accountId: input.initialPayment.accountId,
          direction: LedgerDirection.CREDIT,
          amount: initialPaymentAmount,
          relatedType: 'FarmerPayment',
          relatedId: payment.id,
          description: `Payment on sale ${invoiceNumber}`,
          // The cash book follows the invoice, not the clock. Back-date an
          // invoice to last week and the money has to land in last week, or
          // that week never reconciles against the drawer.
          txnDate: created.invoiceDate,
        });
      } else {
        await recordAccountTransaction(tx, {
          businessId,
          accountId: input.initialPayment.accountId,
          direction: LedgerDirection.CREDIT,
          amount: initialPaymentAmount,
          relatedType: 'Sale',
          relatedId: created.id,
          description: `Counter sale ${invoiceNumber}`,
          txnDate: created.invoiceDate,
        });
      }

      finalSale = await tx.sale.update({
        where: { id: created.id },
        data: {
          amountPaid: initialPaymentAmount.toString(),
          balance: total.minus(initialPaymentAmount).toString(),
          status: deriveStatus(total, initialPaymentAmount),
        },
      });
    }

    return finalSale;
  });

  return getSaleDetail(businessId, sale.id);
}

export async function getSaleDetail(businessId: number, id: number) {
  const sale = await prisma.sale.findFirst({
    where: { id, businessId },
    include: {
      farmer: true,
      items: { include: { product: true, batch: true } },
      returns: { include: { items: true } },
      paymentAllocations: { include: { farmerPayment: true } },
    },
  });
  if (!sale) throw AppError.notFound('Sale not found');
  return sale;
}

export interface ListSalesFilters {
  farmerId?: number;
  status?: DocumentStatus;
  from?: string;
  to?: string;
  q?: string;
}

export async function listSales(businessId: number, filters: ListSalesFilters) {
  return prisma.sale.findMany({
    where: {
      businessId,
      ...(filters.farmerId ? { farmerId: filters.farmerId } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.from || filters.to
        ? {
            invoiceDate: {
              ...(filters.from ? { gte: new Date(filters.from) } : {}),
              ...(filters.to ? { lte: new Date(filters.to) } : {}),
            },
          }
        : {}),
      ...(filters.q ? { invoiceNumber: { contains: filters.q } } : {}),
    },
    include: { farmer: true },
    orderBy: { invoiceDate: 'desc' },
  });
}
