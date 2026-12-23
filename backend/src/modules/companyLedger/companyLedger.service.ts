/**
 * The Company Ledger: one account per company we buy from.
 *
 * Nothing here is a second set of books. Every figure is read back out of the
 * rows the rest of the app already writes - LedgerEntry for the running
 * account, SupplierPayment and its allocations for what has been paid and what
 * of it is still loose, Purchase for the invoices, Expense for the operating
 * costs that merely mention a company. The running balance down the right of
 * the statement is the ledger itself, entry by entry, so it cannot disagree
 * with the payable on the dashboard or with what `npm run reconcile` computes.
 *
 * The one deliberate exclusion: company-attributed expenses (freight, loading,
 * delivery) are listed but never added to the balance. Money paid to a carrier
 * because of a company's delivery is a running cost, not something owed to
 * that company, and folding it in would both overstate what we have "paid
 * them" and lose the cost from profit and loss.
 */
import { DocumentStatus, LedgerDirection, PartyType, Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { runInTransaction } from '../../lib/db';
import { recordLedgerEntry } from '../../lib/ledger';
import {
  getSupplierPosition,
  getSupplierPositions,
  listUnappliedPayments,
  applyCreditToPurchase,
} from '../../lib/supplierCredit';
import { writeAuditLog } from '../../lib/audit';
import { AppError } from '../../lib/errors';
import { parseBusinessDate, formatBusinessDate } from '../../lib/dates';

const Decimal = Prisma.Decimal;

/** What a row in the statement is. `EXPENSE` never touches the balance. */
export type LedgerRowType =
  | 'OPENING'
  | 'PURCHASE'
  | 'PAYMENT'
  | 'ADVANCE'
  | 'RETURN'
  | 'ADJUSTMENT'
  | 'EXPENSE';

export interface CompanyLedgerFilters {
  from?: string;
  to?: string;
  /** One of LedgerRowType, or undefined for everything. */
  type?: string;
  /** Narrows purchase rows to a settlement state. */
  paymentStatus?: string;
}

/* ───────────────────────── the company list ───────────────────────── */

/**
 * Every company with its position, for the picker and the overview table.
 *
 * Deliberately lifetime figures, not period ones: "what is the position with
 * this company" is a question about today, and a date-filtered balance is a
 * number nobody can act on. The date range narrows the statement, not this.
 */
/**
 * Every company with its position, in a fixed number of queries.
 *
 * This used to call `getSupplierPosition` inside the map, plus three more
 * lookups per row - about ten queries per company, so the page got slower in
 * direct proportion to how many companies the shop had. It is nine queries
 * now whether there is one company or a thousand.
 *
 * Note what is and is not filtered, because the two purchase aggregates are
 * deliberately different: the money total excludes VOID invoices, while
 * "last purchase" does not. A voided invoice is not money owed, but it is
 * still the last time an order was placed with that company, and the column
 * is answering "when did we last deal with them".
 */
export async function listCompanies(businessId: number, q?: string) {
  const suppliers = await prisma.supplier.findMany({
    where: { businessId, ...(q ? { name: { contains: q } } : {}) },
    orderBy: { name: 'asc' },
  });
  if (suppliers.length === 0) return [];

  const supplierId = { in: suppliers.map((s) => s.id) };

  const [positions, expenses, lastPurchases, lastPayments] = await Promise.all([
    getSupplierPositions(prisma, businessId, suppliers),
    prisma.expense.groupBy({
      by: ['supplierId'],
      where: { businessId, supplierId },
      _sum: { amount: true },
    }),
    prisma.purchase.groupBy({
      by: ['supplierId'],
      where: { businessId, supplierId },
      _max: { invoiceDate: true },
    }),
    prisma.supplierPayment.groupBy({
      by: ['supplierId'],
      where: { businessId, supplierId },
      _max: { paymentDate: true },
    }),
  ]);

  const expensesBy = new Map(
    expenses.flatMap((e) => (e.supplierId === null ? [] : [[e.supplierId, e._sum.amount] as const])),
  );
  const lastPurchaseBy = new Map(
    lastPurchases.flatMap((p) => (p.supplierId === null ? [] : [[p.supplierId, p._max.invoiceDate] as const])),
  );
  const lastPaymentBy = new Map(
    lastPayments.flatMap((p) => (p.supplierId === null ? [] : [[p.supplierId, p._max.paymentDate] as const])),
  );

  return suppliers.map((supplier) => {
    const position = positions.get(supplier.id)!;
    const lastPurchase = lastPurchaseBy.get(supplier.id) ?? null;
    const lastPayment = lastPaymentBy.get(supplier.id) ?? null;

    return {
      id: supplier.id,
      name: supplier.name,
      phone: supplier.phone,
      address: supplier.address,
      isActive: supplier.isActive,
      openingBalance: position.openingBalance.toFixed(2),
      totalPurchases: position.totalPurchased.toFixed(2),
      totalPayments: position.totalPaid.toFixed(2),
      outstanding: position.outstanding.toFixed(2),
      creditBalance: position.creditBalance.toFixed(2),
      unappliedPayments: position.unappliedPayments.toFixed(2),
      /** Operating costs about this company. Never part of the balance. */
      relatedExpenses: new Decimal(expensesBy.get(supplier.id)?.toString() ?? 0).toFixed(2),
      lastPurchaseDate: lastPurchase ? formatBusinessDate(lastPurchase) : null,
      lastPaymentDate: lastPayment ? formatBusinessDate(lastPayment) : null,
    };
  });
}

/** The position alone - no statement, no invoices, no expenses. */
export async function getCompanyPosition(businessId: number, supplierId: number) {
  const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, businessId } });
  if (!supplier) throw AppError.notFound('Company not found');
  const position = await getSupplierPosition(prisma, businessId, supplierId);
  return {
    id: supplier.id,
    name: supplier.name,
    outstanding: position.outstanding.toFixed(2),
    creditBalance: position.creditBalance.toFixed(2),
    unappliedPayments: position.unappliedPayments.toFixed(2),
  };
}

/* ───────────────────────── one company's statement ───────────────────────── */

interface EnrichedEntry {
  type: LedgerRowType;
  reference: string;
  description: string;
  method: string | null;
  account: string | null;
  purchaseId: number | null;
  paymentId: number | null;
  invoiceStatus: DocumentStatus | null;
  invoiceTotal: string | null;
  invoicePaid: string | null;
  invoiceBalance: string | null;
  /** Of a payment, how much is still not matched to an invoice. */
  unapplied: string | null;
}

export async function getCompanyLedger(
  businessId: number,
  supplierId: number,
  filters: CompanyLedgerFilters = {},
) {
  const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, businessId } });
  if (!supplier) throw AppError.notFound('Company not found');

  const from = filters.from ? parseBusinessDate(filters.from) : null;
  const to = filters.to ? endOfDay(parseBusinessDate(filters.to)) : null;

  const [allEntries, purchases, payments, adjustments, expenses, position, unapplied] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: { businessId, partyType: PartyType.SUPPLIER, supplierId },
      orderBy: [{ entryDate: 'asc' }, { id: 'asc' }],
    }),
    prisma.purchase.findMany({
      where: { businessId, supplierId },
      select: {
        id: true,
        invoiceNumber: true,
        supplierInvoiceNumber: true,
        total: true,
        amountPaid: true,
        balance: true,
        status: true,
        arrivalStatus: true,
        invoiceDate: true,
      },
    }),
    prisma.supplierPayment.findMany({
      where: { businessId, supplierId },
      include: { account: { select: { name: true } }, allocations: { include: { purchase: { select: { invoiceNumber: true } } } } },
    }),
    prisma.supplierAdjustment.findMany({ where: { businessId, supplierId } }),
    prisma.expense.findMany({
      where: {
        businessId,
        supplierId,
        ...(from || to ? { expenseDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      },
      include: { category: { select: { name: true } }, account: { select: { name: true } } },
      orderBy: { expenseDate: 'desc' },
    }),
    getSupplierPosition(prisma, businessId, supplierId),
    listUnappliedPayments(prisma, businessId, supplierId),
  ]);

  const purchaseById = new Map(purchases.map((p) => [p.id, p]));
  const paymentById = new Map(payments.map((p) => [p.id, p]));
  const adjustmentById = new Map(adjustments.map((a) => [a.id, a]));

  function enrich(entry: (typeof allEntries)[number]): EnrichedEntry {
    const blank: EnrichedEntry = {
      type: 'ADJUSTMENT',
      reference: '-',
      description: entry.description ?? entry.relatedType,
      method: null,
      account: null,
      purchaseId: null,
      paymentId: null,
      invoiceStatus: null,
      invoiceTotal: null,
      invoicePaid: null,
      invoiceBalance: null,
      unapplied: null,
    };

    if (entry.relatedType === 'Purchase') {
      const purchase = purchaseById.get(entry.relatedId);
      return {
        ...blank,
        type: 'PURCHASE',
        reference: purchase?.invoiceNumber ?? `#${entry.relatedId}`,
        description:
          purchase?.supplierInvoiceNumber
            ? `Purchase ${purchase.invoiceNumber} (their ref ${purchase.supplierInvoiceNumber})`
            : entry.description ?? `Purchase ${purchase?.invoiceNumber ?? ''}`.trim(),
        purchaseId: purchase?.id ?? null,
        invoiceStatus: purchase?.status ?? null,
        invoiceTotal: purchase?.total.toString() ?? null,
        invoicePaid: purchase?.amountPaid.toString() ?? null,
        invoiceBalance: purchase?.balance.toString() ?? null,
      };
    }

    if (entry.relatedType === 'SupplierPayment') {
      const payment = paymentById.get(entry.relatedId);
      const allocated = (payment?.allocations ?? []).reduce(
        (sum, a) => sum.plus(a.allocatedAmount.toString()),
        new Decimal(0),
      );
      const stillLoose = payment ? new Decimal(payment.amount.toString()).minus(allocated) : new Decimal(0);
      // A payment that settled nothing in particular is an advance; one that
      // was matched to invoices is a payment against them. Both are the same
      // CREDIT - the label is for the person reading the statement.
      const isAdvance = payment ? allocated.lte(0) : false;
      const against = (payment?.allocations ?? [])
        .map((a) => a.purchase?.invoiceNumber)
        .filter(Boolean)
        .join(', ');
      return {
        ...blank,
        type: isAdvance ? 'ADVANCE' : 'PAYMENT',
        reference: against || (isAdvance ? 'Advance' : `#${entry.relatedId}`),
        description:
          payment?.notes ||
          (isAdvance
            ? 'Advance paid - held as credit until a purchase uses it'
            : `Payment against ${against || 'the account'}`),
        method: payment?.method ?? null,
        account: payment?.account?.name ?? null,
        paymentId: payment?.id ?? null,
        unapplied: stillLoose.toFixed(2),
      };
    }

    if (entry.relatedType === 'PurchaseReturn') {
      return { ...blank, type: 'RETURN', reference: 'Return', description: entry.description ?? 'Goods returned' };
    }

    if (entry.relatedType === 'PurchaseReceipt') {
      return {
        ...blank,
        type: 'RETURN',
        reference: 'Short / damaged',
        description: entry.description ?? 'Credited back - never arrived',
      };
    }

    if (entry.relatedType === 'SupplierAdjustment') {
      const adjustment = adjustmentById.get(entry.relatedId);
      return {
        ...blank,
        type: 'ADJUSTMENT',
        reference: 'Adjustment',
        description: adjustment?.reason ?? entry.description ?? 'Adjustment',
      };
    }

    return blank;
  }

  // The running balance has to start from the opening balance and walk every
  // entry ever made, or a date-filtered view would show a balance column that
  // starts from nowhere. Entries before the window move the running figure
  // without being shown.
  let running = new Decimal(supplier.openingBalance.toString());
  let openingForRange = running;
  const rows: Array<Record<string, unknown>> = [];

  let periodPurchases = new Decimal(0);
  let periodPayments = new Decimal(0);

  for (const entry of allEntries) {
    const amount = new Decimal(entry.amount.toString());
    const isDebit = entry.direction === LedgerDirection.DEBIT;
    const beforeWindow = from ? entry.entryDate < from : false;
    const afterWindow = to ? entry.entryDate > to : false;

    // Earlier entries are what the window opens at, so they move the running
    // figure without appearing. Later ones are not this statement's business
    // at all, and must not be folded into its opening balance either.
    if (beforeWindow) {
      running = isDebit ? running.plus(amount) : running.minus(amount);
      openingForRange = running;
      continue;
    }
    if (afterWindow) continue;

    running = isDebit ? running.plus(amount) : running.minus(amount);
    const detail = enrich(entry);

    if (detail.type === 'PURCHASE') periodPurchases = periodPurchases.plus(amount);
    if (detail.type === 'PAYMENT' || detail.type === 'ADVANCE') periodPayments = periodPayments.plus(amount);

    rows.push({
      id: entry.id,
      date: formatBusinessDate(entry.entryDate),
      ...detail,
      debit: isDebit ? amount.toFixed(2) : '',
      credit: isDebit ? '' : amount.toFixed(2),
      balance: running.toFixed(2),
    });
  }

  // Company-attributed expenses ride alongside the statement, tagged so the
  // UI can show them without them ever reaching the balance column.
  for (const expense of expenses) {
    rows.push({
      id: -expense.id,
      date: formatBusinessDate(expense.expenseDate),
      type: 'EXPENSE' as LedgerRowType,
      reference: expense.category?.name ?? 'Expense',
      description: expense.description || `${expense.category?.name ?? 'Expense'} relating to ${supplier.name}`,
      method: null,
      account: expense.account?.name ?? null,
      purchaseId: null,
      paymentId: null,
      invoiceStatus: null,
      invoiceTotal: null,
      invoicePaid: null,
      invoiceBalance: null,
      unapplied: null,
      debit: '',
      credit: '',
      /** Blank on purpose: an expense does not move what we owe the company. */
      balance: '',
      amount: expense.amount.toString(),
    });
  }

  rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.id) - Number(b.id));

  const filtered = rows.filter((row) => {
    if (filters.type && filters.type !== 'ALL' && row.type !== filters.type) return false;
    if (filters.paymentStatus && filters.paymentStatus !== 'ALL') {
      // Only purchases have a settlement state; the filter is about them, so
      // it hides everything else rather than silently passing it through.
      if (row.type !== 'PURCHASE') return false;
      if (row.invoiceStatus !== filters.paymentStatus) return false;
    }
    return true;
  });

  // Two different totals, because they answer two different questions and the
  // summary block is headed "the position today": `summary` must stay a
  // lifetime figure even when a date filter is narrowing the statement, or it
  // would shrink alongside the rows and quietly contradict its own heading.
  const periodExpenses = expenses.reduce((sum, e) => sum.plus(e.amount.toString()), new Decimal(0));
  const lifetimeExpenses = await prisma.expense.aggregate({
    where: { businessId, supplierId },
    _sum: { amount: true },
  });
  const lifetimeExpenseTotal = new Decimal(lifetimeExpenses._sum.amount?.toString() ?? 0);

  return {
    company: {
      id: supplier.id,
      name: supplier.name,
      phone: supplier.phone,
      address: supplier.address,
      type: supplier.type,
      isActive: supplier.isActive,
    },
    summary: {
      openingBalance: position.openingBalance.toFixed(2),
      totalPurchases: position.totalPurchased.toFixed(2),
      totalPayments: position.totalPaid.toFixed(2),
      outstanding: position.outstanding.toFixed(2),
      creditBalance: position.creditBalance.toFixed(2),
      unappliedPayments: position.unappliedPayments.toFixed(2),
      /** Signed: positive we owe, negative they hold ours. */
      balance: position.balance.toFixed(2),
      relatedExpenses: lifetimeExpenseTotal.toFixed(2),
    },
    period: {
      from: from ? formatBusinessDate(from) : null,
      to: to ? formatBusinessDate(to) : null,
      openingBalance: openingForRange.toFixed(2),
      purchases: periodPurchases.toFixed(2),
      payments: periodPayments.toFixed(2),
      closingBalance: running.toFixed(2),
      expenses: periodExpenses.toFixed(2),
    },
    /** Invoices with money still on them - what an advance can be put against. */
    openInvoices: purchases
      .filter((p) => Number(p.balance) > 0 && p.status !== DocumentStatus.VOID)
      .sort((a, b) => a.invoiceDate.getTime() - b.invoiceDate.getTime())
      .map((p) => ({
        id: p.id,
        invoiceNumber: p.invoiceNumber,
        invoiceDate: formatBusinessDate(p.invoiceDate),
        total: p.total.toString(),
        amountPaid: p.amountPaid.toString(),
        balance: p.balance.toString(),
        status: p.status,
        arrivalStatus: p.arrivalStatus,
      })),
    unappliedPayments: unapplied.map((p) => ({
      id: p.id,
      date: formatBusinessDate(p.paymentDate),
      amount: p.amount.toFixed(2),
      allocated: p.allocated.toFixed(2),
      unapplied: p.unapplied.toFixed(2),
    })),
    rows: filtered,
  };
}

function endOfDay(date: Date): Date {
  return new Date(date.getTime() + 24 * 60 * 60 * 1000 - 1);
}

/* ───────────────────────── writing to the ledger ───────────────────────── */

export interface RecordAdjustmentInput {
  direction: LedgerDirection;
  amount: number;
  reason: string;
  adjustmentDate?: string;
}

/**
 * A correction that moves no money: a credit note, an agreed write-down, a
 * wrong opening balance. It posts a real LedgerEntry, because the balance is
 * derived from the ledger and anything else would be undone by the next
 * recomputation.
 */
export async function recordAdjustment(
  businessId: number,
  userId: number,
  supplierId: number,
  input: RecordAdjustmentInput,
) {
  const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, businessId } });
  if (!supplier) throw AppError.notFound('Company not found');

  const amount = new Decimal(input.amount);
  if (amount.lte(0)) throw AppError.badRequest('An adjustment must be more than zero.');

  return runInTransaction(async (tx) => {
    const entryDate = input.adjustmentDate ? parseBusinessDate(input.adjustmentDate) : new Date();

    const adjustment = await tx.supplierAdjustment.create({
      data: {
        businessId,
        supplierId,
        direction: input.direction,
        amount: amount.toString(),
        adjustmentDate: entryDate,
        reason: input.reason.trim(),
        createdByUserId: userId,
      },
    });

    await recordLedgerEntry(tx, {
      businessId,
      partyType: PartyType.SUPPLIER,
      supplierId,
      direction: input.direction,
      amount,
      relatedType: 'SupplierAdjustment',
      relatedId: adjustment.id,
      description: input.reason.trim(),
      entryDate,
    });

    await writeAuditLog(tx, {
      businessId,
      userId,
      action: 'CREATE',
      entityType: 'SupplierAdjustment',
      entityId: adjustment.id,
      afterData: { supplierId, direction: input.direction, amount: amount.toFixed(2), reason: input.reason },
    });

    return adjustment;
  });
}

/** Put a company's unapplied payment money towards one of its open invoices. */
export async function applyCredit(
  businessId: number,
  userId: number,
  supplierId: number,
  purchaseId: number,
  amount?: number,
) {
  const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, businessId } });
  if (!supplier) throw AppError.notFound('Company not found');

  const result = await runInTransaction(async (tx) => {
    const applied = await applyCreditToPurchase(tx, { businessId, supplierId, purchaseId, amount });

    await writeAuditLog(tx, {
      businessId,
      userId,
      action: 'APPLY_CREDIT',
      entityType: 'Purchase',
      entityId: purchaseId,
      afterData: {
        supplierId,
        applied: applied.applied.toFixed(2),
        fromPayments: applied.fromPayments.map((p) => ({ paymentId: p.paymentId, amount: p.amount.toFixed(2) })),
      },
    });

    return applied;
  });

  const position = await getSupplierPosition(prisma, businessId, supplierId);
  return {
    applied: result.applied.toFixed(2),
    creditBalance: position.creditBalance.toFixed(2),
    unappliedPayments: position.unappliedPayments.toFixed(2),
    outstanding: position.outstanding.toFixed(2),
  };
}
