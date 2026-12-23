import { describe, it, expect } from 'vitest';
import { percentageOf, formatMoney, formatQty, describeBalance } from '../src/lib/format';
import { discountAmount, discountPayload, emptyDiscount } from '../src/components/DiscountField';

/**
 * The browser previews a discount and the server stores one. If the two round
 * differently the invoice on screen disagrees with the invoice in the books,
 * and the shopkeeper is the one who finds out at the counter.
 *
 * `percentageOf` is written to match the backend's Decimal ROUND_HALF_UP
 * exactly. The figures below are the same ones asserted in the backend suite,
 * on purpose: if either side changes its rounding, one of the two suites goes
 * red rather than the shop quietly being out by a paisa.
 */
describe('a percentage of an amount, rounded the way the server rounds it', () => {
  it('takes a plain ten percent', () => {
    expect(percentageOf(10000, 10)).toBe(1000);
  });

  it('matches the backend on the awkward half-paisa case', () => {
    // 6,993 x 2.5% = 174.825, which the server stores as 174.83.
    expect(percentageOf(6993, 2.5)).toBe(174.83);
  });

  it('handles decimal percentages generally', () => {
    expect(percentageOf(1000, 7.5)).toBe(75);
    expect(percentageOf(999, 33.33)).toBe(332.97);
  });

  it('caps at a hundred percent rather than inventing a negative total', () => {
    expect(percentageOf(5000, 150)).toBe(5000);
  });

  it('is zero for the cases that mean "no discount"', () => {
    expect(percentageOf(1000, 0)).toBe(0);
    expect(percentageOf(0, 10)).toBe(0);
    expect(percentageOf(1000, -5)).toBe(0);
    expect(percentageOf(Number.NaN, 10)).toBe(0);
    expect(percentageOf(1000, Number.NaN)).toBe(0);
  });
});

describe('the invoice discount field', () => {
  it('reads a percentage as a percentage', () => {
    expect(discountAmount(10000, { mode: 'PERCENT', value: '10' })).toBe(1000);
  });

  it('reads a flat amount as rupees', () => {
    expect(discountAmount(10000, { mode: 'AMOUNT', value: '750' })).toBe(750);
  });

  it('never lets a flat amount exceed the goods', () => {
    expect(discountAmount(1000, { mode: 'AMOUNT', value: '5000' })).toBe(1000);
  });

  it('is zero when the box is empty', () => {
    expect(discountAmount(10000, emptyDiscount)).toBe(0);
    expect(discountAmount(10000, { mode: 'PERCENT', value: '' })).toBe(0);
  });

  it('tells the server which way the figure was entered', () => {
    expect(discountPayload({ mode: 'PERCENT', value: '10' })).toEqual({ discountPercent: 10 });
    expect(discountPayload({ mode: 'AMOUNT', value: '750' })).toEqual({ discount: 750 });
    expect(discountPayload(emptyDiscount)).toEqual({ discount: 0 });
  });
});

describe('money and quantities on screen', () => {
  it('always shows two decimal places, with thousands separated', () => {
    expect(formatMoney(1234.5)).toBe('Rs 1,234.50');
    expect(formatMoney('9000')).toBe('Rs 9,000.00');
  });

  it('shows nothing rather than NaN for missing figures', () => {
    expect(formatMoney(null)).toBe('Rs 0');
    expect(formatMoney(undefined)).toBe('Rs 0');
    expect(formatMoney('not a number')).toBe('Rs 0');
  });

  it('never prints negative zero', () => {
    // A subtraction landing exactly on zero produces -0 in JavaScript, and
    // "Rs -0.00" under Running costs is how that first showed up.
    expect(formatMoney(-0)).toBe('Rs 0.00');
  });

  it('trims trailing zeros off a quantity', () => {
    expect(formatQty('10.000')).toBe('10');
    expect(formatQty('2.500')).toBe('2.5');
  });
});

describe('describing a balance in words', () => {
  it('says who owes whom rather than printing a signed number', () => {
    expect(describeBalance(3200, 'receivable').text).toBe('owes Rs 3,200.00');
    expect(describeBalance(3200, 'payable').text).toBe('you owe Rs 3,200.00');
  });

  it('calls a negative balance credit, not a negative debt', () => {
    const credit = describeBalance(-3200, 'receivable');
    expect(credit.text).toBe('Rs 3,200.00 in credit');
    expect(credit.tone).toBe('credit');
  });

  it('treats a sub-paisa remainder as settled', () => {
    expect(describeBalance(0).tone).toBe('settled');
    expect(describeBalance(0.001).tone).toBe('settled');
  });
});
