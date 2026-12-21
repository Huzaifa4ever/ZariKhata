import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';

/**
 * Percentage discounts and product packaging.
 *
 * The discount tests all check the same thing from different angles: the
 * percentage is only a way of typing the number, and the rupee figure it
 * produces is what the receivable, the invoice balance and the sales total
 * are all built from. If any of those ever read the percentage instead, the
 * books would disagree with the printed invoice.
 */
describe('percentage discounts', () => {
  let ctx: TestContext;
  let auth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
  });

  async function stockedProduct(price: number, quantity = 1000) {
    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({
        name: `Billing ${uniqueSuffix()}`,
        unit: 'bottle',
        sellingPrice: price,
        openingStock: quantity,
        openingStockCost: price / 2,
      });
    return product.body;
  }

  async function newFarmer() {
    const res = await request(app)
      .post('/api/farmers')
      .set('Authorization', auth)
      .send({ name: `Farmer ${uniqueSuffix()}` });
    return res.body;
  }

  /** Test 7: a 10,000 sale at 10% off comes to 9,000. */
  it('turns a percentage into the right amount and the right final total', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 10,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    expect(sale.status).toBe(201);
    expect(Number(sale.body.subtotal)).toBe(10000);
    expect(Number(sale.body.discount)).toBe(1000);
    expect(Number(sale.body.discountPercent)).toBe(10);
    expect(Number(sale.body.total)).toBe(9000);
    expect(Number(sale.body.balance)).toBe(9000);
  });

  it('charges the farmer the discounted total, not the gross one', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 10,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    const state = await request(app).get(`/api/farmers/${farmer.id}`).set('Authorization', auth);
    expect(Number(state.body.outstandingBalance)).toBe(9000);
  });

  it('accepts a decimal percentage and rounds the money to the paisa', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 2.5,
        items: [{ productId: product.id, quantity: 7, unitPrice: 999 }],
      });

    // 6,993 × 2.5% = 174.825 -> 174.83
    expect(Number(sale.body.subtotal)).toBe(6993);
    expect(Number(sale.body.discount)).toBe(174.83);
    expect(Number(sale.body.total)).toBe(6818.17);
  });

  it('a flat discount still works exactly as it always did', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discount: 750,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    expect(Number(sale.body.discount)).toBe(750);
    expect(sale.body.discountPercent).toBeNull();
    expect(Number(sale.body.total)).toBe(9250);
  });

  it('refuses a percentage that would make the invoice negative', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 140,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    expect(res.status).toBe(400);
  });

  it('refuses a flat discount larger than the goods', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discount: 15000,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    expect(res.status).toBe(400);
  });

  it('applies a percentage discount to a purchase too', async () => {
    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Authorization', auth)
      .send({ name: `Sup ${uniqueSuffix()}` });
    const product = await stockedProduct(1000, 0);

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: supplier.body.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 5,
        items: [{ productId: product.id, quantity: 100, unitCost: 500 }],
      });

    expect(Number(purchase.body.subtotal)).toBe(50000);
    expect(Number(purchase.body.discount)).toBe(2500);
    expect(Number(purchase.body.total)).toBe(47500);

    const state = await request(app).get(`/api/suppliers/${supplier.body.id}`).set('Authorization', auth);
    expect(Number(state.body.outstandingBalance)).toBe(47500);
  });

  it('the invoice lookup carries both the percentage and the money, for printing', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 10,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    const lookup = await request(app)
      .get(`/api/reports/invoice/${encodeURIComponent(sale.body.invoiceNumber)}`)
      .set('Authorization', auth);

    expect(Number(lookup.body.discountPercent)).toBe(10);
    expect(Number(lookup.body.discount)).toBe(1000);
    expect(Number(lookup.body.total)).toBe(9000);
  });

  it('a percentage invoice re-derives its discount when the lines are corrected', async () => {
    const product = await stockedProduct(1000);
    const farmer = await newFarmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 10,
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000 }],
      });

    // Correct 10 bottles down to 8, saying nothing about the discount.
    const edited = await request(app)
      .patch(`/api/admin/sales/${sale.body.id}`)
      .set('Authorization', auth)
      .send({ items: [{ productId: product.id, quantity: 8, unitPrice: 1000 }] });

    expect(edited.status).toBe(200);
    // Still 10% off - of 8,000, not of the old 10,000.
    expect(Number(edited.body.subtotal)).toBe(8000);
    expect(Number(edited.body.discount)).toBe(800);
    expect(Number(edited.body.total)).toBe(7200);
  });
});

/**
 * A sale's discount is given per product line, not against the bill.
 *
 * "Ten percent off the Aegis" is what actually gets said at the counter, so
 * the percentage belongs to the line that was discounted and must not bleed
 * into the other lines on the same invoice.
 */
describe('per-line sale discounts', () => {
  let ctx: TestContext;
  let auth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
  });

  async function stocked(price: number, quantity = 1000) {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({
        name: `Line ${uniqueSuffix()}`,
        unit: 'bottle',
        sellingPrice: price,
        openingStock: quantity,
        openingStockCost: price / 2,
      });
    return res.body;
  }

  async function farmer() {
    const res = await request(app)
      .post('/api/farmers')
      .set('Authorization', auth)
      .send({ name: `Farmer ${uniqueSuffix()}` });
    return res.body;
  }

  it('takes the percentage off that line and makes it the invoice total', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000, discountPercent: 10 }],
      });

    expect(sale.status).toBe(201);
    const line = sale.body.items[0];
    expect(Number(line.discount)).toBe(1000);
    expect(Number(line.discountPercent)).toBe(10);
    expect(Number(line.lineTotal)).toBe(9000);
    expect(Number(sale.body.subtotal)).toBe(9000);
    expect(Number(sale.body.total)).toBe(9000);
    // No invoice-level discount is involved at all any more.
    expect(Number(sale.body.discount)).toBe(0);
    expect(sale.body.discountPercent).toBeNull();
  });

  it('discounts only the line it was given on', async () => {
    const cheap = await stocked(100);
    const dear = await stocked(500);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [
          { productId: cheap.id, quantity: 10, unitPrice: 100, discountPercent: 50 },
          { productId: dear.id, quantity: 2, unitPrice: 500 },
        ],
      });

    const byProduct = new Map(sale.body.items.map((i: any) => [i.productId, i]));
    // 1,000 less 50% = 500
    expect(Number((byProduct.get(cheap.id) as any).lineTotal)).toBe(500);
    // 1,000 untouched - the other line's discount must not reach it
    expect(Number((byProduct.get(dear.id) as any).lineTotal)).toBe(1000);
    expect(Number((byProduct.get(dear.id) as any).discount)).toBe(0);
    expect(Number(sale.body.total)).toBe(1500);
  });

  it('rounds a decimal percentage to the paisa, per line', async () => {
    const product = await stocked(999);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 7, unitPrice: 999, discountPercent: 2.5 }],
      });

    // 6,993 x 2.5% = 174.825 -> 174.83
    expect(Number(sale.body.items[0].discount)).toBe(174.83);
    expect(Number(sale.body.total)).toBe(6818.17);
  });

  it('charges the farmer the discounted total', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000, discountPercent: 10 }],
      });

    const state = await request(app).get(`/api/farmers/${buyer.id}`).set('Authorization', auth);
    expect(Number(state.body.outstandingBalance)).toBe(9000);
  });

  it('refuses a line discount over 100%', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000, discountPercent: 140 }],
      });

    expect(res.status).toBe(400);
  });

  it('carries the line percentage into the invoice lookup, for printing', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 4, unitPrice: 1000, discountPercent: 25 }],
      });

    const lookup = await request(app)
      .get(`/api/reports/invoice/${encodeURIComponent(sale.body.invoiceNumber)}`)
      .set('Authorization', auth);

    expect(Number(lookup.body.lines[0].discountPercent)).toBe(25);
    expect(Number(lookup.body.lines[0].discount)).toBe(1000);
    expect(Number(lookup.body.lines[0].lineTotal)).toBe(3000);
  });

  it('re-derives a line percentage when the quantity is corrected', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 10, unitPrice: 1000, discountPercent: 10 }],
      });

    const edited = await request(app)
      .patch(`/api/admin/sales/${sale.body.id}`)
      .set('Authorization', auth)
      .send({ items: [{ productId: product.id, quantity: 8, unitPrice: 1000, discountPercent: 10 }] });

    expect(edited.status).toBe(200);
    // 10% of 8,000, not of the old 10,000.
    expect(Number(edited.body.subtotal)).toBe(7200);
    expect(Number(edited.body.total)).toBe(7200);

    // The edit response carries the invoice, not its lines, so read the line back.
    const after = await request(app).get(`/api/sales/${sale.body.id}`).set('Authorization', auth);
    expect(Number(after.body.items[0].discount)).toBe(800);
    expect(Number(after.body.items[0].discountPercent)).toBe(10);
    expect(Number(after.body.items[0].lineTotal)).toBe(7200);
  });

  it('a line with no discount is billed in full', async () => {
    const product = await stocked(1000);
    const buyer = await farmer();

    const sale = await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: buyer.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.id, quantity: 3, unitPrice: 1000 }],
      });

    expect(Number(sale.body.items[0].discount)).toBe(0);
    expect(sale.body.items[0].discountPercent).toBeNull();
    expect(Number(sale.body.total)).toBe(3000);
  });
});

describe('product packaging', () => {
  let ctx: TestContext;
  let auth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
  });

  /** Test 6: 20 bottles of an 800 ml product. */
  it('records packaging, and counts units of it rather than its contents', async () => {
    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Authorization', auth)
      .send({ name: `Sup ${uniqueSuffix()}` });

    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({ name: `Pesticide ABC ${uniqueSuffix()}`, unit: 'bottle', packSize: '800 ml', sellingPrice: 1800 });

    expect(product.body.packSize).toBe('800 ml');

    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', auth)
      .send({
        supplierId: supplier.body.id,
        invoiceDate: new Date().toISOString(),
        items: [{ productId: product.body.id, quantity: 20, unitCost: 1500 }],
      });

    expect(Number(purchase.body.total)).toBe(30000);

    // Stock is 20 bottles. The 800 ml is a label on the bottle, and must
    // never be multiplied into the quantity.
    const stocked = await request(app).get(`/api/products/${product.body.id}`).set('Authorization', auth);
    expect(Number(stocked.body.currentStock)).toBe(20);
    expect(stocked.body.packSize).toBe('800 ml');

    const lookup = await request(app)
      .get(`/api/reports/invoice/${encodeURIComponent(purchase.body.invoiceNumber)}`)
      .set('Authorization', auth);
    expect(lookup.body.lines[0].packSize).toBe('800 ml');
    expect(Number(lookup.body.lines[0].quantity)).toBe(20);

    const stock = await request(app).get('/api/reports/stock').set('Authorization', auth);
    const row = stock.body.rows.find((r: any) => r.sku === stocked.body.sku);
    expect(row.packSize).toBe('800 ml');
  });

  it('leaves products that have no packaging recorded completely alone', async () => {
    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({ name: `Plain ${uniqueSuffix()}`, unit: 'bag', sellingPrice: 500 });

    expect(product.body.packSize).toBeNull();

    const stock = await request(app).get('/api/reports/stock').set('Authorization', auth);
    const row = stock.body.rows.find((r: any) => r.sku === product.body.sku);
    expect(row.packSize).toBe('');
  });

  it('can be added to, and cleared from, an existing product', async () => {
    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({ name: `Later ${uniqueSuffix()}`, unit: 'bag', sellingPrice: 500 });

    const added = await request(app)
      .patch(`/api/products/${product.body.id}`)
      .set('Authorization', auth)
      .send({ packSize: '50 kg' });
    expect(added.body.packSize).toBe('50 kg');

    const cleared = await request(app)
      .patch(`/api/products/${product.body.id}`)
      .set('Authorization', auth)
      .send({ packSize: '' });
    expect(cleared.body.packSize).toBeNull();
  });
});

describe('dashboard headline figures', () => {
  let ctx: TestContext;
  let auth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    auth = `Bearer ${ctx.token}`;
  });

  /** Test 8: the three cards against the actual transaction records. */
  it('reports cash in hand, total sale and total purchase from the real rows', async () => {
    const kpi = await request(app).get('/api/dashboard/kpis?period=all').set('Authorization', auth);
    expect(kpi.status).toBe(200);

    const { getAccountBalance } = await import('../src/lib/accountLedger');
    const cashAccounts = await prisma.account.findMany({
      where: { businessId: ctx.businessId, isActive: true, type: 'CASH' },
    });
    let cash = 0;
    for (const account of cashAccounts) cash += Number(await getAccountBalance(prisma, account.id));
    expect(Number(kpi.body.cashInHand)).toBeCloseTo(cash, 2);

    const sales = await prisma.sale.aggregate({
      where: { businessId: ctx.businessId, status: { not: 'VOID' } },
      _sum: { total: true },
    });
    const purchases = await prisma.purchase.aggregate({
      where: { businessId: ctx.businessId, status: { not: 'VOID' } },
      _sum: { total: true },
    });
    expect(Number(kpi.body.totalSale)).toBeCloseTo(Number(sales._sum.total ?? 0), 2);
    expect(Number(kpi.body.totalPurchase)).toBeCloseTo(Number(purchases._sum.total ?? 0), 2);
    expect(kpi.body.period.label).toBe('All time');
  });

  it('counts a discounted sale at its discounted total', async () => {
    const product = await request(app)
      .post('/api/products')
      .set('Authorization', auth)
      .send({
        name: `Kpi ${uniqueSuffix()}`,
        unit: 'bottle',
        sellingPrice: 1000,
        openingStock: 100,
        openingStockCost: 400,
      });
    const farmer = await request(app)
      .post('/api/farmers')
      .set('Authorization', auth)
      .send({ name: `Farmer ${uniqueSuffix()}` });

    const before = await request(app).get('/api/dashboard/kpis?period=all').set('Authorization', auth);

    await request(app)
      .post('/api/sales')
      .set('Authorization', auth)
      .send({
        farmerId: farmer.body.id,
        invoiceDate: new Date().toISOString(),
        discountPercent: 10,
        items: [{ productId: product.body.id, quantity: 10, unitPrice: 1000 }],
      });

    const after = await request(app).get('/api/dashboard/kpis?period=all').set('Authorization', auth);
    // 9,000, not the 10,000 that was billed before the discount.
    expect(Number(after.body.totalSale) - Number(before.body.totalSale)).toBeCloseTo(9000, 2);
  });

  it('keeps cash in hand apart from the bank', async () => {
    const kpi = await request(app).get('/api/dashboard/kpis').set('Authorization', auth);
    expect(Number(kpi.body.cashAndBank)).toBeCloseTo(
      Number(kpi.body.cashInHand) + Number(kpi.body.bankBalance),
      2,
    );
    expect(kpi.body.period.label).toBe('This month');
  });
});
