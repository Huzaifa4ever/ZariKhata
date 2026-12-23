import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';
import { getSupplierPosition, getSupplierPositions } from '../src/lib/supplierCredit';
import { listCompanies } from '../src/modules/companyLedger/companyLedger.service';

/**
 * The Company Ledger list, which reads every company's position at once.
 *
 * It used to do that by calling the single-company function in a loop - about
 * ten queries per company - so the page got slower in exact proportion to how
 * many companies the shop had. It went unnoticed because a shop has a handful
 * and the test database had hundreds: the suite's own fixtures eventually
 * pushed it past twenty seconds and timed out an unrelated date test.
 *
 * Two things are pinned here, and they are different things:
 *
 *   1. The batched answer is identical to the per-company one. These are
 *      supplier payables and advance credit; "faster" is worthless if it is
 *      also different, and the two implementations can drift silently because
 *      nothing in the type system connects them.
 *
 *   2. The number of queries does not grow with the number of companies. That
 *      is the actual property that was broken, and asserting the timing
 *      instead would be a flaky way of asking the same question.
 */
describe('reading every company at once', () => {
  let ctx: TestContext;
  let auth: string;
  const companies: Array<{ id: number; name: string }> = [];

  /**
   * Counts Prisma operations rather than raw SQL: one `groupBy` is one unit of
   * work the database is asked to do, which is the thing being economised.
   */
  let counting = false;
  let queryCount = 0;
  prisma.$use(async (params, next) => {
    if (counting) queryCount += 1;
    return next(params);
  });

  async function measure<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
    queryCount = 0;
    counting = true;
    try {
      const result = await fn();
      return { result, queries: queryCount };
    } finally {
      counting = false;
    }
  }

  async function newCompany(openingBalance = 0) {
    const res = await request(app)
      .post('/api/suppliers')
      .set('Authorization', auth)
      .send({ name: `Batch Co ${uniqueSuffix()}`, openingBalance });
    expect(res.status).toBe(201);
    companies.push(res.body);
    return res.body;
  }

  async function newProduct() {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({ name: `Batch Product ${uniqueSuffix()}`, unit: 'bottle', sellingPrice: 1500 });
    return res.body;
  }

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
    const product = await newProduct();

    // Deliberately one company per shape the arithmetic has to survive, so an
    // equivalence failure points at which rule was lost rather than just
    // "a number differs".

    // 1. Nothing has ever happened.
    await newCompany();

    // 2. An opening balance and nothing else - the case where the ledger
    //    answer and the allocation answer are supposed to disagree.
    await newCompany(50000);

    // 3. An unpaid purchase.
    const unpaid = await newCompany();
    await request(app).post('/api/purchases').set('Authorization', auth).send({
      supplierId: unpaid.id,
      invoiceDate: new Date().toISOString(),
      items: [{ productId: product.id, quantity: 30, unitCost: 1000 }],
    });

    // 4. An advance with nothing drawn against it.
    const advanced = await newCompany();
    await request(app).post(`/api/company-ledger/${advanced.id}/payments`).set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 70000, method: 'CASH', advance: true });

    // 5. An overpayment: part allocated, the remainder loose.
    const overpaid = await newCompany();
    await request(app).post('/api/purchases').set('Authorization', auth).send({
      supplierId: overpaid.id,
      invoiceDate: new Date().toISOString(),
      items: [{ productId: product.id, quantity: 110, unitCost: 1100 }],
      initialPayment: { accountId: ctx.cashAccountId, amount: 130000, method: 'CASH' },
    });

    // 6. An opening balance paid against - where the two answers diverge most,
    //    because an opening balance is not an invoice anything can go against.
    const opening = await newCompany(50000);
    await request(app).post(`/api/company-ledger/${opening.id}/payments`).set('Authorization', auth)
      .send({ accountId: ctx.cashAccountId, amount: 60000, method: 'CASH' });

    // 7. A company whose only trace is an operating expense, which must never
    //    reach the balance.
    const freightOnly = await newCompany();
    const category = await request(app)
      .post('/api/expenses/categories')
      .set('Authorization', auth)
      .send({ name: `Freight ${uniqueSuffix()}` });
    expect(category.status).toBe(201);

    const expense = await request(app).post('/api/expenses').set('Authorization', auth).send({
      categoryId: category.body.id,
      amount: 4500,
      expenseDate: new Date().toISOString(),
      accountId: ctx.cashAccountId,
      supplierId: freightOnly.id,
    });
    // Asserted, because a fixture that silently 400s turns a real test into a
    // test of nothing - which is how this one first passed.
    expect(expense.status).toBe(201);
  });

  it('gives every company the same position the single-company function does', async () => {
    const suppliers = await prisma.supplier.findMany({ where: { businessId: ctx.businessId } });
    const batched = await getSupplierPositions(prisma, ctx.businessId, suppliers);

    expect(batched.size).toBe(suppliers.length);

    for (const supplier of suppliers) {
      const one = await getSupplierPosition(prisma, ctx.businessId, supplier.id);
      const many = batched.get(supplier.id)!;

      // toFixed(2) on both sides: these are money, and that is the form the
      // page serves them in.
      const describe = (p: typeof one) => ({
        balance: p.balance.toFixed(2),
        outstanding: p.outstanding.toFixed(2),
        creditBalance: p.creditBalance.toFixed(2),
        unappliedPayments: p.unappliedPayments.toFixed(2),
        totalPurchased: p.totalPurchased.toFixed(2),
        totalPaid: p.totalPaid.toFixed(2),
        openingBalance: p.openingBalance.toFixed(2),
      });

      expect(describe(many), `company ${supplier.id} (${supplier.name})`).toEqual(describe(one));
    }
  });

  it('keeps the ledger answer and the allocation answer apart', async () => {
    // The case that proves the batched version did not simply sum payments:
    // 60,000 paid against a 50,000 opening balance leaves them holding 10,000
    // of ours, while all 60,000 is still unapplied.
    const suppliers = await prisma.supplier.findMany({ where: { businessId: ctx.businessId } });
    const batched = await getSupplierPositions(prisma, ctx.businessId, suppliers);

    const diverging = [...batched.values()].find(
      (p) => p.openingBalance.equals(50000) && p.totalPaid.equals(60000),
    );
    expect(diverging).toBeDefined();
    expect(diverging!.creditBalance.toFixed(2)).toBe('10000.00');
    expect(diverging!.unappliedPayments.toFixed(2)).toBe('60000.00');
  });

  it('does not ask the database more as more companies are added', async () => {
    const before = await measure(() => listCompanies(ctx.businessId));

    // Five more companies, one of them with real activity so it is not just
    // empty rows being counted.
    const product = await newProduct();
    for (let i = 0; i < 5; i += 1) {
      const extra = await newCompany(1000 * i);
      if (i === 0) {
        await request(app).post('/api/purchases').set('Authorization', auth).send({
          supplierId: extra.id,
          invoiceDate: new Date().toISOString(),
          items: [{ productId: product.id, quantity: 5, unitCost: 900 }],
        });
      }
    }

    const after = await measure(() => listCompanies(ctx.businessId));

    expect(after.result.length).toBe(before.result.length + 5);
    // The whole point. Before this change the second call cost ~50 queries
    // more than the first.
    expect(after.queries).toBe(before.queries);
  });

  it('answers in a handful of queries, not a handful per company', async () => {
    const { result, queries } = await measure(() => listCompanies(ctx.businessId));
    expect(result.length).toBeGreaterThan(5);
    // Nine: the suppliers, five for the positions, and three for expenses and
    // the two "last dealt with" dates. Pinned so an added lookup inside a loop
    // is noticed here rather than on the shop's screen.
    expect(queries).toBe(9);
  });

  it('still reports the last dealings and related expenses per company', async () => {
    const rows = await listCompanies(ctx.businessId);
    const withExpense = rows.find((r) => Number(r.relatedExpenses) === 4500);
    expect(withExpense).toBeDefined();
    // An operating expense is listed for context and is never part of what is owed.
    expect(Number(withExpense!.outstanding)).toBe(0);

    const withPurchase = rows.find((r) => Number(r.totalPurchases) === 30000);
    expect(withPurchase!.lastPurchaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('serves the same figures through the endpoint the page actually calls', async () => {
    const res = await request(app).get('/api/company-ledger/companies').set('Authorization', auth);
    expect(res.status).toBe(200);

    const direct = await listCompanies(ctx.businessId);
    expect(res.body).toEqual(direct);
  });

  it('returns nothing, and asks nothing, when there are no companies to read', async () => {
    const empty = await prisma.business.create({ data: { name: `Empty Shop ${uniqueSuffix()}` } });
    const { result, queries } = await measure(() => listCompanies(empty.id));
    expect(result).toEqual([]);
    expect(queries).toBe(1); // just the lookup that found none
    await prisma.business.delete({ where: { id: empty.id } });
  });
});
