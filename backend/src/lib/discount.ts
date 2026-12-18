import { Prisma } from '@prisma/client';
import { AppError } from './errors';

const Decimal = Prisma.Decimal;

export interface DiscountInput {
  /** A flat rupee figure, as it has always been accepted. */
  discount?: number;
  /** A percentage of the subtotal. Wins over `discount` when both arrive. */
  discountPercent?: number;
}

export interface ResolvedDiscount {
  /** The money figure. Every total, balance and report is built from this. */
  amount: Prisma.Decimal;
  /** Only how the figure was arrived at, for the invoice to print. */
  percent: Prisma.Decimal | null;
}

/**
 * Turn whatever the user typed into one authoritative discount amount.
 *
 * A percentage is a way of *entering* a discount, not a second kind of
 * discount: the rupee figure it produces is what the invoice totals, the
 * payable, the receivable and profit-and-loss are all computed from. Storing
 * only the percentage and re-deriving the money later would mean a historical
 * invoice silently re-prices itself the moment its lines are corrected, which
 * is exactly the sort of drift the rest of this system is built to avoid.
 *
 * The percentage is kept alongside purely so the invoice can say "10% (Rs
 * 1,000)" rather than an unexplained round number.
 *
 * Rounded to the rupee's two decimal places, half-up, the way a shopkeeper
 * writing the figure by hand would.
 */
export function resolveDiscount(
  subtotal: Prisma.Decimal | number | string,
  input: DiscountInput,
): ResolvedDiscount {
  const base = new Decimal(subtotal.toString());

  if (input.discountPercent !== undefined && input.discountPercent !== null) {
    const percent = new Decimal(input.discountPercent);
    if (percent.lt(0)) throw AppError.badRequest('A discount percentage cannot be negative.');
    if (percent.gt(100)) {
      throw AppError.badRequest('A discount cannot be more than 100% - that would make the invoice negative.');
    }
    const amount = base.times(percent).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    return { amount, percent };
  }

  const amount = new Decimal(input.discount ?? 0);
  if (amount.lt(0)) throw AppError.badRequest('A discount cannot be negative.');
  if (amount.gt(base)) {
    throw AppError.badRequest(
      `A discount of ${amount.toFixed(2)} is more than the ${base.toFixed(2)} being billed - the total would be negative.`,
    );
  }
  return { amount, percent: null };
}
