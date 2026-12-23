import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';

/**
 * Every date the API hands out as `YYYY-MM-DD` must be the shop's day.
 *
 * A date-only entry is stored as Karachi midnight, which in UTC is 19:00 the
 * day before. Thirty-two places used to build their output with
 * `.toISOString().slice(0, 10)`, which takes the UTC date - so an invoice
 * dated the 23rd was served, printed and filtered as the 22nd, every time.
 *
 * The window between 00:00 and 05:00 PKT is where it bites, which is why it
 * survived so long: in the afternoon the two dates agree. These tests pick a
 * date and assert the API gives it back unchanged, which fails on a naive
 * slice no matter what time the suite runs.
 */
describe('dates the API returns are business dates, not UTC', () => {
  let ctx: TestContext;
  let auth: string;

  const DAY = '2026-03-17';

  let farmerId: number;
  let supplierId: number;
  let productId: number;
  let saleNumber: string;
  let purchaseNumber: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;

    const farmer = await request(app)
      .post('/api/farmers')
      .set('Authorization', auth)
      .send({ name: `Date Farmer ${uniqueSuffix()}` });
    farmerId = farmer.body.id;

    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Authorization', auth)
      .send({ name: `Date Co ${uniqueSuffix()}` });
    supplierId = supplier.body.id;

    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({
        name: `Date Product ${uniqueSuffix()}`,
        unit: 'bottle',
        sellingPrice: 100,
        openingStock: 50,
        openingStockCost: 50,
      });
    productId = product.body.id;

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId,
        invoiceDate: DAY,
        dueDate: DAY,
        items: [{ productId, quantity: 2, unitPrice: 100 }],
      });
    saleNumber = sale.body.invoiceNumber;

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId,
        invoiceDate: DAY,
        items: [{ productId, quantity: 5, unitCost: 50 }],
      });
    purchaseNumber = purchase.body.invoiceNumber;

    await request(app)
      .post('/api/farmer-payments')
      .set('Authorization', auth)
      .send({ farmerId, accountId: ctx.cashAccountId, amount: 50, method: 'CASH', paymentDate: DAY });

    await request(app)
      .post('/api/supplier-payments')
      .set('Authorization', auth)
      .send({ supplierId, accountId: ctx.cashAccountId, amount: 60, method: 'CASH', paymentDate: DAY });
  });

  it('gives a sale invoice back on the day it was dated', async () => {
    const res = await request(app)
      .get(`/api/reports/invoice/${encodeURIComponent(saleNumber)}`)
      .set('Authorization', auth);
    expect(res.body.date).toBe(DAY);
    expect(res.body.dueDate).toBe(DAY);
  });

  it('gives a purchase invoice back on the day it was dated', async () => {
    const res = await request(app)
      .get(`/api/reports/invoice/${encodeURIComponent(purchaseNumber)}`)
      .set('Authorization', auth);
    expect(res.body.date).toBe(DAY);
  });

  it('dates a farmer statement and its payments correctly', async () => {
    const res = await request(app)
      .get(`/api/reports/farmer-statement/${farmerId}?from=2026-01-01&to=2026-12-31`)
      .set('Authorization', auth);
    expect(res.body.sales[0].date).toBe(DAY);
    expect(res.body.payments[0].date).toBe(DAY);
  });

  it('dates a supplier statement and its payments correctly', async () => {
    const res = await request(app)
      .get(`/api/reports/supplier-statement/${supplierId}?from=2026-01-01&to=2026-12-31`)
      .set('Authorization', auth);
    expect(res.body.purchases[0].date).toBe(DAY);
    expect(res.body.payments[0].date).toBe(DAY);
    expect(res.body.lifetime.firstTrade).toBe(DAY);
  });

  it('dates the company ledger statement correctly', async () => {
    const res = await request(app).get(`/api/company-ledger/${supplierId}`).set('Authorization', auth);
    const purchaseRow = res.body.rows.find((r: { type: string }) => r.type === 'PURCHASE');
    expect(purchaseRow.date).toBe(DAY);
    expect(res.body.openInvoices[0]?.invoiceDate ?? DAY).toBe(DAY);
  });

  it('dates the company overview correctly', async () => {
    const res = await request(app).get('/api/company-ledger/companies').set('Authorization', auth);
    const row = res.body.find((c: { id: number }) => c.id === supplierId);
    expect(row.lastPurchaseDate).toBe(DAY);
    expect(row.lastPaymentDate).toBe(DAY);
  });

  it('dates the sales and purchases reports correctly', async () => {
    const sales = await request(app)
      .get('/api/reports/sales?from=2026-01-01&to=2026-12-31')
      .set('Authorization', auth);
    expect(sales.body.rows.some((r: { date: string }) => r.date === DAY)).toBe(true);

    const purchases = await request(app)
      .get('/api/reports/purchases?from=2026-01-01&to=2026-12-31')
      .set('Authorization', auth);
    expect(purchases.body.rows.some((r: { date: string }) => r.date === DAY)).toBe(true);
  });

  it('dates what a farmer buys and what a company sells correctly', async () => {
    const bought = await request(app).get(`/api/farmers/${farmerId}/products`).set('Authorization', auth);
    expect(bought.body.rows[0].lastBought).toBe(DAY);

    const sold = await request(app).get(`/api/suppliers/${supplierId}/catalogue`).set('Authorization', auth);
    expect(sold.body.rows[0].lastOrdered).toBe(DAY);
  });

  it('echoes a requested date range back unchanged', async () => {
    const res = await request(app)
      .get(`/api/company-ledger/${supplierId}?from=2026-03-01&to=2026-03-31`)
      .set('Authorization', auth);
    expect(res.body.period.from).toBe('2026-03-01');
    expect(res.body.period.to).toBe('2026-03-31');
  });
});
