import { Router } from 'express';
import { z } from 'zod';
import { LedgerDirection, PaymentMethod } from '@prisma/client';
import { requireAuth, requireRole } from '../../middleware/auth';
import * as service from './companyLedger.service';
import { recordSupplierPayment } from '../payments/supplierPayments.service';

export const companyLedgerRouter = Router();
companyLedgerRouter.use(requireAuth);

companyLedgerRouter.get('/companies', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json(await service.listCompanies(req.businessId!, q));
  } catch (err) {
    next(err);
  }
});

/**
 * Just the four figures, for a form that needs to know whether this company
 * is holding any of our money. Pulling the whole statement into the New
 * Purchase dialog to answer that would be several hundred rows for one
 * number.
 */
companyLedgerRouter.get('/:supplierId/position', async (req, res, next) => {
  try {
    res.json(await service.getCompanyPosition(req.businessId!, Number(req.params.supplierId)));
  } catch (err) {
    next(err);
  }
});

companyLedgerRouter.get('/:supplierId', async (req, res, next) => {
  try {
    const { from, to, type, paymentStatus } = req.query as Record<string, string | undefined>;
    const ledger = await service.getCompanyLedger(req.businessId!, Number(req.params.supplierId), {
      from,
      to,
      type,
      paymentStatus,
    });
    res.json(ledger);
  } catch (err) {
    next(err);
  }
});

/**
 * Pay a company, with or without a purchase behind it.
 *
 * The same route handles both because they are the same event: money leaves
 * an account and the company's balance falls. Whether it lands on an invoice
 * is a question of allocation, not of what kind of transaction it is - and
 * allocation is exactly what the payment service already does, oldest invoice
 * first, with the excess left as credit. Sending `advance: true` simply says
 * "don't match this to anything", which is what makes it possible to send
 * money three days before the stock arrives without inventing a fake invoice
 * to hang it on.
 */
const paymentSchema = z.object({
  accountId: z.number().int(),
  amount: z.number().positive(),
  method: z.nativeEnum(PaymentMethod),
  paymentDate: z.string().optional(),
  notes: z.string().optional(),
  idempotencyKey: z.string().optional(),
  /** Hold the whole amount as credit instead of settling open invoices. */
  advance: z.boolean().optional(),
  /** Settle these specific invoices rather than oldest-first. */
  allocations: z.array(z.object({ purchaseId: z.number().int(), amount: z.number().positive() })).optional(),
});

companyLedgerRouter.post('/:supplierId/payments', async (req, res, next) => {
  try {
    const data = paymentSchema.parse(req.body);
    const payment = await recordSupplierPayment(req.businessId!, req.user!.id, {
      supplierId: Number(req.params.supplierId),
      accountId: data.accountId,
      amount: data.amount,
      method: data.method,
      paymentDate: data.paymentDate,
      notes: data.notes,
      idempotencyKey: data.idempotencyKey,
      // An empty allocation list is how the service is told "allocate nothing"
      // as distinct from "decide for me", which is what undefined means.
      allocations: data.advance ? [] : data.allocations,
    });
    res.status(201).json(payment);
  } catch (err) {
    next(err);
  }
});

const applyCreditSchema = z.object({
  purchaseId: z.number().int(),
  /** Omitted means "as much as will fit". */
  amount: z.number().positive().optional(),
});

companyLedgerRouter.post('/:supplierId/apply-credit', async (req, res, next) => {
  try {
    const data = applyCreditSchema.parse(req.body);
    const result = await service.applyCredit(
      req.businessId!,
      req.user!.id,
      Number(req.params.supplierId),
      data.purchaseId,
      data.amount,
    );
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

const adjustmentSchema = z.object({
  /** DEBIT raises what we owe, CREDIT reduces it - the ledger's convention. */
  direction: z.nativeEnum(LedgerDirection),
  amount: z.number().positive(),
  reason: z.string().min(1, 'Say what this adjustment is for.'),
  adjustmentDate: z.string().optional(),
});

// Owner-only: an adjustment changes a balance without any money moving, which
// is precisely the entry that should never be available to everyone.
companyLedgerRouter.post('/:supplierId/adjustments', requireRole('OWNER'), async (req, res, next) => {
  try {
    const data = adjustmentSchema.parse(req.body);
    const adjustment = await service.recordAdjustment(
      req.businessId!,
      req.user!.id,
      Number(req.params.supplierId),
      data,
    );
    res.status(201).json(adjustment);
  } catch (err) {
    next(err);
  }
});
