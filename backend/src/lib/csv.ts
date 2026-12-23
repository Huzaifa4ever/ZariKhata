/**
 * Rows to CSV, quoted per RFC 4180.
 *
 * The second job here is less obvious. A spreadsheet treats a cell beginning
 * with `=`, `+`, `@` or `-` as a formula, so a farmer recorded as
 * `=HYPERLINK(...)` - or any name a customer gives that happens to start with
 * one of those - stops being text the moment the shop opens the export in
 * Excel or Google Sheets. Every free-text field in this system reaches a CSV
 * somewhere: farmer and company names, product names, expense descriptions,
 * payment notes, account names.
 *
 * The fix is to prefix such a value with an apostrophe, which spreadsheets
 * read as "this is literally text".
 *
 * `-` needs care, because the obvious version of this breaks the books:
 * `-500` in a balance column is a perfectly ordinary negative number and must
 * stay a number. So a leading `-` is only neutralised when what follows is
 * not a number at all.
 */

const FORMULA_START = /^[=+@\t\r]/;

function neutraliseFormula(s: string): string {
  if (s === '') return s;
  const looksLikeFormula =
    FORMULA_START.test(s) || (s.startsWith('-') && !Number.isFinite(Number(s)));
  return looksLikeFormula ? `'${s}` : s;
}

export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]);
  const escape = (v: unknown) => {
    const s = neutraliseFormula(v === null || v === undefined ? '' : String(v));
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escape(row[h])).join(','));
  }
  return lines.join('\n');
}
