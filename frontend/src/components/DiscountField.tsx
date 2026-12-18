import { formatMoney } from '../lib/format';

export type DiscountMode = 'PERCENT' | 'AMOUNT';

export interface DiscountState {
  mode: DiscountMode;
  /** The raw text in the box, whichever mode is active. */
  value: string;
}

export const emptyDiscount: DiscountState = { mode: 'PERCENT', value: '' };

/**
 * What a discount actually comes to, in rupees.
 *
 * One function, used by the form to show the figure and by the submit handler
 * to decide what to send, so what the shopkeeper reads on screen and what the
 * server stores cannot drift apart. The server computes the same thing again
 * from the percentage - this is not the authority, just the preview.
 */
export function discountAmount(subtotal: number, discount: DiscountState): number {
  const typed = Number(discount.value || 0);
  if (!Number.isFinite(typed) || typed <= 0) return 0;
  if (discount.mode === 'AMOUNT') return Math.min(typed, subtotal);
  // subtotal × percent ÷ 100, rounded half-up to the paisa. Written as one
  // round of the product so it matches the server's Decimal arithmetic
  // exactly rather than being a floating-point approximation of it.
  return Math.round(subtotal * Math.min(typed, 100)) / 100;
}

/** The body to send, so the server is told which way it was entered. */
export function discountPayload(discount: DiscountState): { discount?: number; discountPercent?: number } {
  const typed = Number(discount.value || 0);
  if (!Number.isFinite(typed) || typed <= 0) return { discount: 0 };
  return discount.mode === 'PERCENT' ? { discountPercent: typed } : { discount: typed };
}

/**
 * Invoice discount, entered as a percentage or as a flat amount.
 *
 * Percentage is the default because it is what gets agreed out loud - "ten
 * percent off" - and working the rupees out by hand on a 17,450 invoice is
 * both slow and where the mistakes come from. The flat box stays, because
 * sometimes the figure really is "knock off 500".
 *
 * Whichever is typed, the line underneath shows both the amount and the total
 * it produces, so nobody has to trust the arithmetic unseen.
 */
export function DiscountField({
  subtotal,
  discount,
  onChange,
  label = 'Invoice discount',
}: {
  subtotal: number;
  discount: DiscountState;
  onChange: (next: DiscountState) => void;
  label?: string;
}) {
  const amount = discountAmount(subtotal, discount);
  const finalTotal = Math.max(0, subtotal - amount);
  const typed = Number(discount.value || 0);
  const tooBig =
    discount.mode === 'PERCENT' ? typed > 100 : typed > subtotal && subtotal > 0;

  return (
    <div className="discount-row">
      <div className="field">
        <label htmlFor="disc-value">{label}</label>
        <div className="segmented small" style={{ marginBottom: 6 }}>
          <button
            type="button"
            className={discount.mode === 'PERCENT' ? 'active' : ''}
            onClick={() => onChange({ ...discount, mode: 'PERCENT' })}
          >
            Percent
          </button>
          <button
            type="button"
            className={discount.mode === 'AMOUNT' ? 'active' : ''}
            onClick={() => onChange({ ...discount, mode: 'AMOUNT' })}
          >
            Amount
          </button>
        </div>
        <input
          id="disc-value"
          type="number"
          min="0"
          max={discount.mode === 'PERCENT' ? 100 : undefined}
          step="0.01"
          value={discount.value}
          placeholder={discount.mode === 'PERCENT' ? 'e.g. 10' : 'e.g. 500'}
          onChange={(e) => onChange({ ...discount, value: e.target.value })}
        />
        <span className="hint">
          {discount.mode === 'PERCENT' ? 'Percent off the subtotal. Decimals are fine.' : 'A flat amount off.'}
        </span>
      </div>

      <div className="discount-effect">
        {amount > 0 ? (
          <>
            {discount.mode === 'PERCENT' && (
              <>
                {typed}% of {formatMoney(subtotal)} ={' '}
              </>
            )}
            <strong>{formatMoney(amount)}</strong> off
            <br />
            Final amount <strong>{formatMoney(finalTotal)}</strong>
          </>
        ) : (
          <>No discount. Total {formatMoney(subtotal)}</>
        )}
        {tooBig && (
          <div className="hint hint-danger">
            {discount.mode === 'PERCENT'
              ? 'A discount cannot be more than 100%.'
              : 'That is more than the goods come to.'}
          </div>
        )}
      </div>
    </div>
  );
}
