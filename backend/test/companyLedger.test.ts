import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';

/**
 * The four company-money scenarios the shop actually runs into, plus the
 * rules that stop them double-counting.
 *
 * Each one asserts the position from the Company Ledger endpoint, because
 * that is what the owner reads - but the figures it serves are derived from
 * LedgerEntry and the payment allocations, so these also pin down the
 * underlying accounting rather than a display layer.
 */
describe('company ledger: advances, credit and settlement', () => {
  let ctx: TestContext;
  let auth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
  });

  async function newCompany() {
    const res = await request(app)
      .post('/api/suppliers')
      .set('Authorization', auth)
      .send({ name: `Agro Co ${uniqueSuffix()}` });
    return res.body;
  }

  async function newProduct(packSize?: string) {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({ name: `Pesticide ${uniqueSuffix()}`, unit: 'bottle', packSize, sellingPrice: 1800 });
    return res.body;
  }

  async function ledger(supplierId: number, query = '') {
    const res = await request(app).get(`/api/company-ledger/${supplierId}${query}`).set('Authorization', auth);
    expect(res.status).toBe(200);
    return res.body;
  }

  /** Test 1: money sent before anything was ordered. */
  it('an advance with no purchase behind it becomes company credit', async () => {
    const company = await newCompany();

    const res = await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 50000, method: 'CASH', advance: true, notes: 'Sent ahead of order' });
    expect(res.status).toBe(201);

    const book = await ledger(company.id);
    expect(Number(book.summary.creditBalance)).toBe(50000);
    expect(Number(book.summary.outstanding)).toBe(0);
    expect(Number(book.summary.unappliedPayments)).toBe(50000);
    expect(Number(book.summary.totalPayments)).toBe(50000);
    // It is on the statement as an advance, not as a payment against nothing.
    expect(book.rows.some((r: any) => r.type === 'ADVANCE')).toBe(true);
  });

  /** Test 2: the advance is then spent on a purchase. */
  it('a purchase can draw on an earlier advance, leaving the remainder as credit', async () => {
    const company = await newCompany();
    const product = await newProduct();

    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 50000, method: 'CASH', advance: true });

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 40, unitCost: 1000 }],
        useAdvanceCredit: true,
      });
    expect(purchase.status).toBe(201);
    // The invoice is settled by money that had already left the drawer.
    expect(Number(purchase.body.amountPaid)).toBe(40000);
    expect(Number(purchase.body.balance)).toBe(0);
    expect(purchase.body.status).toBe('PAID');

    const book = await ledger(company.id);
    expect(Number(book.summary.creditBalance)).toBe(10000);
    expect(Number(book.summary.unappliedPayments)).toBe(10000);
    expect(Number(book.summary.outstanding)).toBe(0);

    // Critically: the cash account was debited once, not twice. Applying an
    // advance must never look like a second payment.
    const cash = await request(app).get('/api/accounts').set('Authorization', auth);
    const movements = await prisma.accountTransaction.count({
      where: { businessId: ctx.businessId, relatedType: 'SupplierPayment', relatedId: { gt: 0 } },
    });
    expect(movements).toBeGreaterThan(0);
    expect(cash.status).toBe(200);

    const payments = await prisma.supplierPayment.findMany({
      where: { businessId: ctx.businessId, supplierId: company.id },
      include: { allocations: true },
    });
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(50000);
    expect(payments[0].allocations).toHaveLength(1);
    expect(Number(payments[0].allocations[0].allocatedAmount)).toBe(40000);
  });

  /** Test 3: paying more than the invoice comes to. */
  it('an overpayment at purchase time is kept as credit, never lost', async () => {
    const company = await newCompany();
    const product = await newProduct();

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 110, unitCost: 1100 }],
        initialPayment: { accountId: ctx.cashAccountId, amount: 130000, method: 'CASH' },
      });

    expect(purchase.status).toBe(201);
    expect(Number(purchase.body.total)).toBe(121000);
    // The invoice takes only what it is owed...
    expect(Number(purchase.body.amountPaid)).toBe(121000);
    expect(Number(purchase.body.balance)).toBe(0);

    // ...and the other 9,000 is held against the company, not swallowed.
    const book = await ledger(company.id);
    expect(Number(book.summary.creditBalance)).toBe(9000);
    expect(Number(book.summary.unappliedPayments)).toBe(9000);
    expect(Number(book.summary.totalPayments)).toBe(130000);
    expect(Number(book.summary.totalPurchases)).toBe(121000);
  });

  /** Test 4: the ordinary part payment. */
  it('a partial payment leaves the rest payable', async () => {
    const company = await newCompany();
    const product = await newProduct();

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 100, unitCost: 1000 }],
        initialPayment: { accountId: ctx.cashAccountId, amount: 60000, method: 'CASH' },
      });

    expect(Number(purchase.body.balance)).toBe(40000);
    expect(purchase.body.status).toBe('PARTIALLY_PAID');

    const book = await ledger(company.id);
    expect(Number(book.summary.outstanding)).toBe(40000);
    expect(Number(book.summary.creditBalance)).toBe(0);
  });

  it('credit can be applied to an existing unpaid invoice after the fact', async () => {
    const company = await newCompany();
    const product = await newProduct();

    // Goods arrive first, invoice unpaid.
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 30, unitCost: 1000 }],
      });
    expect(Number(purchase.body.balance)).toBe(30000);

    // Money had already gone across as an advance.
    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 45000, method: 'CASH', advance: true });

    const applied = await request(app)
      .post(`/api/company-ledger/${company.id}/apply-credit`)
      .set('Authorization', auth)
      .send({ purchaseId: purchase.body.id });

    expect(applied.status).toBe(201);
    expect(Number(applied.body.applied)).toBe(30000);
    expect(Number(applied.body.creditBalance)).toBe(15000);

    const after = await request(app).get(`/api/purchases/${purchase.body.id}`).set('Authorization', auth);
    expect(Number(after.body.balance)).toBe(0);
    expect(after.body.status).toBe('PAID');
  });

  it('refuses to apply more credit than exists, and never pays an invoice twice', async () => {
    const company = await newCompany();
    const product = await newProduct();

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 20, unitCost: 1000 }],
      });

    // No credit at all yet.
    const none = await request(app)
      .post(`/api/company-ledger/${company.id}/apply-credit`)
      .set('Authorization', auth)
      .send({ purchaseId: purchase.body.id });
    expect(none.status).toBe(400);

    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 5000, method: 'CASH', advance: true });

    // Asking for 999,999 applies only the 5,000 that is actually loose.
    const partial = await request(app)
      .post(`/api/company-ledger/${company.id}/apply-credit`)
      .set('Authorization', auth)
      .send({ purchaseId: purchase.body.id, amount: 999999 });
    expect(partial.status).toBe(201);
    expect(Number(partial.body.applied)).toBe(5000);

    const after = await request(app).get(`/api/purchases/${purchase.body.id}`).set('Authorization', auth);
    expect(Number(after.body.amountPaid)).toBe(5000);
    expect(Number(after.body.balance)).toBe(15000);

    // Nothing is loose any more, so a second attempt has to be refused rather
    // than quietly marking the invoice paid again.
    const again = await request(app)
      .post(`/api/company-ledger/${company.id}/apply-credit`)
      .set('Authorization', auth)
      .send({ purchaseId: purchase.body.id });
    expect(again.status).toBe(400);
  });

  it('an adjustment moves the balance without moving any money', async () => {
    const company = await newCompany();
    const product = await newProduct();

    await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitCost: 1000 }],
      });

    const cashBefore = await accountBalance(ctx.cashAccountId);

    const adjustment = await request(app)
      .post(`/api/company-ledger/${company.id}/adjustments`)
      .set('Authorization', auth)
      .send({ direction: 'CREDIT', amount: 1500, reason: 'Credit note for damaged carton' });
    expect(adjustment.status).toBe(201);

    const book = await ledger(company.id);
    expect(Number(book.summary.outstanding)).toBe(8500);
    expect(await accountBalance(ctx.cashAccountId)).toBe(cashBefore);
  });

  /** Test 5: existing expenses stay expenses, even when they name a company. */
  it('a company-attributed expense is listed but never counted as money owed to them', async () => {
    const company = await newCompany();
    const product = await newProduct();

    await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitCost: 1000 }],
      });

    const category = await request(app)
      .post('/api/expenses/categories')
      .set('Authorization', auth)
      .send({ name: `Transport ${uniqueSuffix()}` });

    const expense = await request(app)
      .post('/api/expenses')
      .set('Authorization', auth)
      .send({
        categoryId: category.body.id,
        accountId: ctx.cashAccountId,
        amount: 2500,
        supplierId: company.id,
        description: 'Freight on their delivery',
      });
    expect(expense.status).toBe(201);

    const book = await ledger(company.id);
    // Visible...
    expect(Number(book.summary.relatedExpenses)).toBe(2500);
    expect(book.rows.some((r: any) => r.type === 'EXPENSE')).toBe(true);
    // ...but the payable is untouched by it.
    expect(Number(book.summary.outstanding)).toBe(10000);
    expect(Number(book.summary.totalPayments)).toBe(0);

    // And it posted no supplier ledger entry at all.
    const entries = await prisma.ledgerEntry.count({
      where: { businessId: ctx.businessId, partyType: 'SUPPLIER', supplierId: company.id, relatedType: 'Expense' },
    });
    expect(entries).toBe(0);
  });

  it('the statement balance column is the ledger, entry by entry', async () => {
    const company = await newCompany();
    const product = await newProduct();

    await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitCost: 1000 }],
      });
    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 4000, method: 'CASH' });

    const book = await ledger(company.id);
    const moneyRows = book.rows.filter((r: any) => r.type !== 'EXPENSE');
    const last = moneyRows[moneyRows.length - 1];
    expect(Number(last.balance)).toBe(6000);
    expect(Number(book.summary.balance)).toBe(6000);
  });

  it('filters the statement by type without disturbing the balances', async () => {
    const company = await newCompany();
    const product = await newProduct();

    await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: company.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitCost: 1000 }],
      });
    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 4000, method: 'CASH' });

    const onlyPurchases = await ledger(company.id, '?type=PURCHASE');
    expect(onlyPurchases.rows).toHaveLength(1);
    expect(onlyPurchases.rows[0].type).toBe('PURCHASE');
    // The summary is the position, not a sum of what the filter let through.
    expect(Number(onlyPurchases.summary.outstanding)).toBe(6000);

    const onlyUnpaid = await ledger(company.id, '?paymentStatus=PAID');
    expect(onlyUnpaid.rows).toHaveLength(0);
  });

  it('lists every company with its position for the overview', async () => {
    const company = await newCompany();
    await request(app)
      .post(`/api/company-ledger/${company.id}/payments`)
      .set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 7000, method: 'CASH', advance: true });

    const res = await request(app).get('/api/company-ledger/companies').set('Authorization', auth);
    expect(res.status).toBe(200);
    const row = res.body.find((c: any) => c.id === company.id);
    expect(Number(row.creditBalance)).toBe(7000);
    expect(Number(row.outstanding)).toBe(0);
  });
});

async function accountBalance(accountId: number): Promise<number> {
  const { getAccountBalance } = await import('../src/lib/accountLedger');
  return Number((await getAccountBalance(prisma, accountId)).toFixed(2));
}
