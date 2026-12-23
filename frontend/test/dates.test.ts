import { describe, it, expect, afterEach, vi } from 'vitest';
import { toIsoDate, todayIsoDate, formatDate } from '../src/lib/format';
import { withinRange } from '../src/components/LedgerFilters';
import { daysUntil } from '../src/components/StockBatchesModal';

/**
 * The shop keeps its books in Asia/Karachi, so a date-only value is stored as
 * Karachi midnight - which is 19:00 the *previous* day in UTC.
 *
 * Reading the day by slicing the ISO string therefore reports every such
 * record a day early. That bug shipped: invoices displayed and printed on the
 * wrong day, date filters silently dropped the rows they should have matched,
 * batches were reported expiring a day before they did, and editing an
 * invoice moved it backwards one day every time it was saved.
 *
 * It survived for months because between about 05:00 and midnight PKT the two
 * dates agree, so it only showed itself in the small hours. These tests use a
 * stored instant from that window, which fails on a naive slice whatever the
 * clock says when the suite runs.
 */

/** 17 March 2026 in Karachi. Note the UTC date is the 16th. */
const KARACHI_17_MARCH = '2026-03-16T19:00:00.000Z';

describe('reading the shop day out of a stored instant', () => {
  it('gives the Karachi day, not the UTC one', () => {
    expect(toIsoDate(KARACHI_17_MARCH)).toBe('2026-03-17');
    // The bug, written out, so it is obvious what this is defending:
    expect(KARACHI_17_MARCH.slice(0, 10)).toBe('2026-03-16');
  });

  it('handles the whole 00:00-05:00 window where UTC and Karachi disagree', () => {
    expect(toIsoDate('2026-03-16T19:00:00.000Z')).toBe('2026-03-17'); // 00:00 PKT
    expect(toIsoDate('2026-03-16T21:30:00.000Z')).toBe('2026-03-17'); // 02:30 PKT
    expect(toIsoDate('2026-03-16T23:59:59.000Z')).toBe('2026-03-17'); // 04:59 PKT
    expect(toIsoDate('2026-03-17T00:00:00.000Z')).toBe('2026-03-17'); // 05:00 PKT
  });

  it('is unchanged for an instant where the two already agree', () => {
    expect(toIsoDate('2026-03-17T09:00:00.000Z')).toBe('2026-03-17');
  });

  it('survives a year and a month boundary', () => {
    expect(toIsoDate('2026-12-31T19:00:00.000Z')).toBe('2027-01-01');
    expect(toIsoDate('2026-01-31T19:00:00.000Z')).toBe('2026-02-01');
  });

  it('formats the same instant for display on the right day', () => {
    expect(formatDate(KARACHI_17_MARCH)).toBe('17 Mar 2026');
  });

  it('returns nothing useful rather than a wrong day for bad input', () => {
    expect(toIsoDate('')).toBe('');
    expect(toIsoDate(null)).toBe('');
    expect(toIsoDate('not a date')).toBe('');
  });

  it('agrees with what the app calls today', () => {
    expect(todayIsoDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(toIsoDate(new Date())).toBe(todayIsoDate());
  });
});

describe('date range filters on Sales, Purchases and Expenses', () => {
  it('includes a row dated on the single day being filtered for', () => {
    // The exact case that used to vanish from the list.
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-03-17', to: '2026-03-17' })).toBe(true);
  });

  it('treats the "to" date as inclusive', () => {
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-03-01', to: '2026-03-17' })).toBe(true);
  });

  it('treats the "from" date as inclusive', () => {
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-03-17', to: '2026-03-31' })).toBe(true);
  });

  it('still excludes what genuinely falls outside', () => {
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-03-18', to: '2026-03-31' })).toBe(false);
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-03-01', to: '2026-03-16' })).toBe(false);
  });

  it('matches everything when no range is set', () => {
    expect(withinRange(KARACHI_17_MARCH, { from: '', to: '' })).toBe(true);
  });

  it('accepts an open-ended range at either end', () => {
    expect(withinRange(KARACHI_17_MARCH, { from: '2026-01-01', to: '' })).toBe(true);
    expect(withinRange(KARACHI_17_MARCH, { from: '', to: '2026-12-31' })).toBe(true);
  });
});

describe('days until a batch expires', () => {
  afterEach(() => vi.useRealTimers());

  /** Freeze the clock at a known Karachi moment. */
  function freezeAt(iso: string) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(iso));
  }

  it('counts to the stored expiry day, not the day before', () => {
    freezeAt('2026-12-23T07:00:00.000Z'); // midday in Karachi, 23 Dec
    // 2 Jan 2027 in Karachi, stored as 1 Jan 19:00Z - the shape that used to
    // report one day short.
    expect(daysUntil('2027-01-01T19:00:00.000Z')).toBe(10);
  });

  it('reads an expiry of today as zero days, not minus one', () => {
    freezeAt('2026-12-23T07:00:00.000Z');
    expect(daysUntil('2026-12-22T19:00:00.000Z')).toBe(0);
  });

  it('goes negative once the batch is genuinely past', () => {
    freezeAt('2026-12-23T07:00:00.000Z');
    // 20 Dec 19:00Z is the 21st in Karachi, so from the 23rd that is two
    // days ago - not three. Counting in UTC is what makes it look like three.
    expect(daysUntil('2026-12-20T19:00:00.000Z')).toBe(-2);
  });

  it('is right in the small hours, when UTC is still on yesterday', () => {
    freezeAt('2026-12-22T20:00:00.000Z'); // 01:00 PKT on 23 Dec
    expect(daysUntil('2026-12-24T19:00:00.000Z')).toBe(2);
  });
});
