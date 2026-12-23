export function formatMoney(value: string | number | undefined | null, symbol = 'Rs'): string {
  if (value === undefined || value === null) return `${symbol} 0`;
  const n = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(n)) return `${symbol} 0`;
  // `+ 0` turns -0 into 0. A subtraction that lands exactly on zero produces
  // negative zero in JavaScript, and the shop was reading "Rs -0.00" under
  // Running costs on a day with no costs at all.
  return `${symbol} ${(n + 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatQty(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return '0';
  const n = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(n)) return '0';
  // Trim trailing zeros on the fractional part for a cleaner look (e.g. "10" not "10.000").
  return (n + 0).toLocaleString('en-PK', { maximumFractionDigits: 3 });
}

export function formatDate(value: string | number | Date | undefined | null): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', year: 'numeric', month: 'short', day: '2-digit' }).format(d);
}

// The shop's date, not the computer's and not UTC. `toISOString()` would give
// the UTC date, which is a day behind Pakistan between midnight and 5am - and
// anything stamped with that date falls outside the backend's "today" window.
export function todayIsoDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
}

/**
 * Describe a party balance in words rather than a signed number.
 *
 * A farmer's balance goes negative when they have paid more than they were
 * invoiced - a real situation (advance payment, an overpaid settlement). Shown
 * raw it reads "owes Rs -3,200.00", which looks like a bug and makes a correct
 * payment look like it is moving the wrong way. Say "in credit" instead.
 */
export function describeBalance(
  value: string | number | null | undefined,
  side: 'receivable' | 'payable' = 'receivable',
): { text: string; tone: 'owing' | 'credit' | 'settled'; amount: number } {
  const n = Number(value ?? 0);
  if (Number.isNaN(n) || Math.abs(n) < 0.005) return { text: 'settled up', tone: 'settled', amount: 0 };
  if (n > 0) {
    return {
      text: `${side === 'receivable' ? 'owes' : 'you owe'} ${formatMoney(n)}`,
      tone: 'owing',
      amount: n,
    };
  }
  return { text: `${formatMoney(-n)} in credit`, tone: 'credit', amount: n };
}

/**
 * One date format across the whole app.
 *
 * Sales showed "28 Oct 2026", Reports showed "2026-10-28" and the date picker
 * showed "10/29/2026" - three ways of writing the same day on three screens,
 * and the American one is genuinely ambiguous to a reader here. Everything
 * user-facing goes through formatDate; this is for the places that need the
 * machine form (an <input type="date"> value, a CSV, a query parameter).
 */
export function toIsoDate(value: string | number | Date | undefined | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(d);
}

/** Date plus time, for a cash book where two entries can share a day. */
export function formatDateTime(value: string | number | Date | undefined | null): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

/**
 * A percentage of an amount, rounded to the paisa the way the server rounds it.
 *
 * Written as one round of the product rather than a round of the quotient so
 * it matches the backend's Decimal ROUND_HALF_UP exactly - if the browser
 * previews a discount of 174.82 and the server stores 174.83, the invoice on
 * screen and the invoice in the books disagree, and the shopkeeper is the one
 * who finds out.
 *
 * Lived in three copies - the discount field, the sale form and the edit
 * dialog - which is precisely how three copies of a rounding rule drift.
 */
export function percentageOf(amount: number, percent: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(percent)) return 0;
  if (amount <= 0 || percent <= 0) return 0;
  return Math.round(amount * Math.min(percent, 100)) / 100;
}

/**
 * A size in bytes, written the way a person would say it.
 *
 * Deliberately 1024-based and labelled KB/MB/GB, matching what `df` and the
 * backup log print - the figures on the System card should agree with what
 * somebody sees if they ever look at the server itself.
 */
export function formatBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '-';
  if (bytes < 0) return '-';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  // No point in "1.0 B"; whole bytes are whole.
  const places = i === 0 ? 0 : decimals;
  return `${value.toFixed(places)} ${units[i]}`;
}

/**
 * A span of seconds as "3 days, 4 hours".
 *
 * Two units at most. "55 days, 22 hours, 22 minutes, 9 seconds" is not more
 * informative than "55 days, 22 hours" - it is just harder to read.
 */
export function formatDuration(seconds: number | null | undefined, maxUnits = 2): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '-';
  const s = Math.floor(seconds);
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;

  const parts: string[] = [];
  const units: Array<[string, number]> = [['day', 86400], ['hour', 3600], ['minute', 60]];
  let remaining = s;
  for (const [name, size] of units) {
    const n = Math.floor(remaining / size);
    if (n > 0) {
      parts.push(`${n} ${name}${n === 1 ? '' : 's'}`);
      remaining -= n * size;
    }
    if (parts.length >= maxUnits) break;
  }
  return parts.join(', ');
}

/**
 * How long ago something happened, for timestamps where the exact instant
 * matters less than whether it was recent. The exact time is shown alongside
 * wherever this is used - this is the glance, not the record.
 */
export function timeAgo(value: string | number | Date | undefined | null, now = Date.now()): string {
  if (value === null || value === undefined || value === '') return '-';
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return '-';
  const seconds = (now - then) / 1000;
  // One unit only. At a glance "14 hours ago" is the answer; the exact
  // timestamp is printed next to it wherever this is used.
  if (seconds < 0) return `in ${formatDuration(-seconds, 1)}`;
  if (seconds < 60) return 'just now';
  return `${formatDuration(seconds, 1)} ago`;
}
