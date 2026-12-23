import { describe, it, expect } from 'vitest';
import { formatBytes, formatDuration, timeAgo } from '../src/lib/format';

/**
 * The System card is read by someone asking "is this all right?", usually
 * while worried. Every number on it is a size or a span of time, and the
 * answer has to be legible at a glance - 20971520 is not an answer, "20 MB"
 * is.
 *
 * The cases that matter most here are the empty ones. A card that prints
 * "0 B" where it means "there is no backup" would be read as a backup that
 * exists and happens to be small, which is the opposite of the truth.
 */
describe('sizes', () => {
  it('scales to the unit a person would use', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(20_704)).toBe('20.2 KB');
    expect(formatBytes(421_888)).toBe('412.0 KB');
    expect(formatBytes(7.1 * 1024 ** 3)).toBe('7.1 GB');
  });

  it('counts in 1024s, so the figures agree with df and the backup log', () => {
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 ** 2)).toBe('1.0 MB');
    expect(formatBytes(50 * 1024 ** 3, 0)).toBe('50 GB');
  });

  it('writes whole bytes as whole bytes', () => {
    expect(formatBytes(1)).toBe('1 B');
    expect(formatBytes(999)).toBe('999 B');
  });

  it('distinguishes nothing-recorded from nothing-stored', () => {
    // No backup on file. Must not read as a backup of zero bytes.
    expect(formatBytes(null)).toBe('-');
    expect(formatBytes(undefined)).toBe('-');
    // A real, measured zero still prints as one.
    expect(formatBytes(0)).toBe('0 B');
  });

  it('refuses nonsense rather than printing NaN on the page', () => {
    expect(formatBytes(Number.NaN)).toBe('-');
    expect(formatBytes(-5)).toBe('-');
  });
});

describe('spans of time', () => {
  it('stops at two units, because the third is noise', () => {
    // 55 days, 22 hours, 22 minutes of real uptime.
    expect(formatDuration(55 * 86400 + 22 * 3600 + 22 * 60)).toBe('55 days, 22 hours');
  });

  it('handles the short end', () => {
    expect(formatDuration(0)).toBe('0 seconds');
    expect(formatDuration(1)).toBe('1 second');
    expect(formatDuration(45)).toBe('45 seconds');
    expect(formatDuration(60)).toBe('1 minute');
    expect(formatDuration(3600)).toBe('1 hour');
  });

  it('skips the units that are zero instead of printing them', () => {
    expect(formatDuration(86_400)).toBe('1 day');
    expect(formatDuration(86_400 + 60)).toBe('1 day, 1 minute');
  });

  it('gives a dash rather than a number for a span it was never given', () => {
    expect(formatDuration(null)).toBe('-');
    expect(formatDuration(undefined)).toBe('-');
    expect(formatDuration(Number.NaN)).toBe('-');
  });
});

describe('how long ago', () => {
  const NOW = new Date('2026-12-23T16:00:00.000Z').getTime();

  it('reads a backup from last night as hours ago', () => {
    // 02:00 PKT on the 23rd is 21:00Z on the 22nd - 19 hours before now.
    expect(timeAgo('2026-12-22T21:00:00.000Z', NOW)).toBe('19 hours ago');
  });

  it('calls the last few seconds "just now" rather than "0 seconds ago"', () => {
    expect(timeAgo('2026-12-23T15:59:30.000Z', NOW)).toBe('just now');
  });

  it('counts forwards for something still to come, like the next backup', () => {
    expect(timeAgo('2026-12-23T21:00:00.000Z', NOW)).toBe('in 5 hours');
  });

  it('gives a dash for a timestamp that is missing or unreadable', () => {
    expect(timeAgo(null, NOW)).toBe('-');
    expect(timeAgo('', NOW)).toBe('-');
    expect(timeAgo('not a date', NOW)).toBe('-');
  });
});
