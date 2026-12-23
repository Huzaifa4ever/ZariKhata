/**
 * What the installation itself is doing: how much data there is, whether the
 * backups are running, what the API is being asked to do, and how much room
 * is left on the machine.
 *
 * None of this is business information - it is the state of the thing the
 * business is kept in. It is gathered here rather than on the dashboard
 * because it is read occasionally and deliberately, not every morning.
 *
 * A rule runs through the whole file: never present an estimate, a stale
 * reading or a missing source as a confident number. Where a figure is
 * approximate it says so in the field name; where it cannot be had at all the
 * caller gets `null` and a reason, not a zero.
 */
import os from 'node:os';
import fs from 'node:fs';
import { BackupStatus } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { formatBusinessDateTime } from '../../lib/dates';
import { RETENTION_DAILY_DAYS, measureBackupDir } from '../../backup/backupDir';

/* ───────────────────────────── database ───────────────────────────── */

/**
 * MySQL Always Free gives 50 GB of storage. Stated here so the page can show
 * headroom rather than a number with nothing to compare it against.
 */
const DB_ALLOWANCE_BYTES = 50 * 1024 * 1024 * 1024;

export interface DatabaseStats {
  /** On-disk bytes including indexes, or null if the server would not report it. */
  sizeBytes: number | null;
  allowanceBytes: number;
  tableCount: number | null;
  /** Exact counts, from COUNT(*) - not MySQL's row estimates. */
  records: {
    sales: number;
    purchases: number;
    products: number;
    farmers: number;
    suppliers: number;
    expenses: number;
    payments: number;
    ledgerEntries: number;
    stockMovements: number;
    accountTransactions: number;
    auditEntries: number;
  };
  totalRecords: number;
  /** Bytes per day, measured from the backup sizes. Null until there are two. */
  growthBytesPerDay: number | null;
}

async function getDatabaseSize(): Promise<{ sizeBytes: number | null; tableCount: number | null }> {
  try {
    // information_schema reports the schema's own storage. Sizes only - the
    // row counts it carries are InnoDB estimates and are not used here.
    const rows = await prisma.$queryRaw<Array<{ bytes: bigint | number | null; tables: bigint | number }>>`
      SELECT SUM(data_length + index_length) AS bytes, COUNT(*) AS tables
      FROM information_schema.TABLES
      WHERE table_schema = DATABASE()
    `;
    const row = rows[0];
    if (!row) return { sizeBytes: null, tableCount: null };
    return {
      sizeBytes: row.bytes === null ? null : Number(row.bytes),
      tableCount: Number(row.tables),
    };
  } catch {
    // A managed MySQL can withhold information_schema. Not worth failing the
    // whole card over - the record counts below are the useful part anyway.
    return { sizeBytes: null, tableCount: null };
  }
}

export async function getDatabaseStats(businessId: number): Promise<DatabaseStats> {
  const where = { businessId };
  const [
    size,
    sales, purchases, products, farmers, suppliers, expenses,
    farmerPayments, supplierPayments,
    ledgerEntries, stockMovements, accountTransactions, auditEntries,
    growthBytesPerDay,
  ] = await Promise.all([
    getDatabaseSize(),
    prisma.sale.count({ where }),
    prisma.purchase.count({ where }),
    prisma.product.count({ where }),
    prisma.farmer.count({ where }),
    prisma.supplier.count({ where }),
    prisma.expense.count({ where }),
    prisma.farmerPayment.count({ where }),
    prisma.supplierPayment.count({ where }),
    prisma.ledgerEntry.count({ where }),
    prisma.stockMovement.count({ where }),
    prisma.accountTransaction.count({ where }),
    prisma.auditLog.count({ where }),
    measureGrowth(businessId),
  ]);

  const records = {
    sales, purchases, products, farmers, suppliers, expenses,
    payments: farmerPayments + supplierPayments,
    ledgerEntries, stockMovements, accountTransactions, auditEntries,
  };

  return {
    sizeBytes: size.sizeBytes,
    allowanceBytes: DB_ALLOWANCE_BYTES,
    tableCount: size.tableCount,
    records,
    totalRecords: Object.values(records).reduce((a, b) => a + b, 0),
    growthBytesPerDay,
  };
}

/**
 * How fast the data is actually growing, taken from the backups.
 *
 * The compressed dumps are the only honest time series we keep - the database
 * only ever reports its size today. Comparing the oldest and newest successful
 * backup gives a real rate, which is what turns "50 GB" from a number into
 * "you will never fill this".
 */
async function measureGrowth(businessId: number): Promise<number | null> {
  const backups = await prisma.backupRecord.findMany({
    where: { businessId, status: BackupStatus.SUCCESS, sizeBytes: { not: null } },
    orderBy: { startedAt: 'asc' },
    select: { sizeBytes: true, startedAt: true },
  });
  if (backups.length < 2) return null;

  const first = backups[0];
  const last = backups[backups.length - 1];
  const days = (last.startedAt.getTime() - first.startedAt.getTime()) / 86_400_000;
  if (days < 1) return null;

  return Math.round(((last.sizeBytes ?? 0) - (first.sizeBytes ?? 0)) / days);
}

/* ───────────────────────────── backups ───────────────────────────── */

/** The cron on the server runs at 02:00 Pakistan time. */
const BACKUP_HOUR_PKT = 2;
/** A backup older than this means something has stopped working. */
const STALE_AFTER_HOURS = 36;

export interface BackupStats {
  lastSuccessAt: string | null;
  lastSuccessLabel: string | null;
  hoursSinceLastSuccess: number | null;
  lastAttempt: { at: string; status: BackupStatus; error: string | null } | null;
  /** 'healthy' | 'stale' | 'failing' | 'none' - the one word the card colours on. */
  health: 'healthy' | 'stale' | 'failing' | 'none';
  nextRunAt: string;
  nextRunLabel: string;
  /** Backups recorded since the beginning, including files since removed. */
  successCount: number;
  failureCount: number;
  /**
   * What is on the server right now - counted from the directory, not by
   * adding up every record ever written. Null when the directory could not be
   * read, which is a different answer from "nothing there".
   */
  onDisk: { fileCount: number; bytes: number } | null;
  /**
   * The volume the backups are written to. Shared with the application, so
   * "used" is everything on the disk and not just the backups - reporting the
   * backups' own size as the used portion would suggest 45 GB of room that
   * is not there.
   */
  disk: { totalBytes: number; usedBytes: number; freeBytes: number } | null;
  latestSizeBytes: number | null;
  retentionDays: number;
}

/** The next 02:00 Pakistan time strictly after `from`. */
export function nextBackupRun(from = new Date()): Date {
  // Karachi is UTC+5 all year - no daylight saving - so the hour can be found
  // by shifting, without pulling in a timezone library.
  const pkt = new Date(from.getTime() + 5 * 3_600_000);
  const next = new Date(Date.UTC(
    pkt.getUTCFullYear(), pkt.getUTCMonth(), pkt.getUTCDate(), BACKUP_HOUR_PKT, 0, 0,
  ));
  if (next.getTime() <= pkt.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return new Date(next.getTime() - 5 * 3_600_000);
}

export async function getBackupStats(businessId: number): Promise<BackupStats> {
  const [latestAttempt, successCount, failureCount, onDisk, lastSuccess, disk] = await Promise.all([
    prisma.backupRecord.findFirst({
      where: { businessId },
      orderBy: { startedAt: 'desc' },
    }),
    prisma.backupRecord.count({ where: { businessId, status: BackupStatus.SUCCESS } }),
    prisma.backupRecord.count({ where: { businessId, status: BackupStatus.FAILED } }),
    measureBackupDir(),
    prisma.backupRecord.findFirst({
      where: { businessId, status: BackupStatus.SUCCESS },
      orderBy: { startedAt: 'desc' },
    }),
    getDiskUsage(),
  ]);

  const now = Date.now();
  const hoursSince = lastSuccess
    ? (now - lastSuccess.startedAt.getTime()) / 3_600_000
    : null;

  // The order matters. A failure last night is the loudest thing on the page
  // even if a successful backup from the night before is still within the
  // window - the point is that it stopped working, not that a copy exists.
  let health: BackupStats['health'];
  if (!lastSuccess) health = 'none';
  else if (latestAttempt?.status === BackupStatus.FAILED) health = 'failing';
  else if (hoursSince !== null && hoursSince > STALE_AFTER_HOURS) health = 'stale';
  else health = 'healthy';

  const next = nextBackupRun();

  return {
    lastSuccessAt: lastSuccess?.startedAt.toISOString() ?? null,
    lastSuccessLabel: lastSuccess ? formatBusinessDateTime(lastSuccess.startedAt) : null,
    hoursSinceLastSuccess: hoursSince === null ? null : Math.round(hoursSince * 10) / 10,
    lastAttempt: latestAttempt
      ? {
          at: latestAttempt.startedAt.toISOString(),
          status: latestAttempt.status,
          error: latestAttempt.errorMessage,
        }
      : null,
    health,
    nextRunAt: next.toISOString(),
    nextRunLabel: formatBusinessDateTime(next),
    successCount,
    failureCount,
    onDisk,
    disk: disk
      ? { totalBytes: disk.totalBytes, usedBytes: disk.totalBytes - disk.freeBytes, freeBytes: disk.freeBytes }
      : null,
    latestSizeBytes: lastSuccess?.sizeBytes ?? null,
    retentionDays: RETENTION_DAILY_DAYS,
  };
}

/* ───────────────────────────── server ───────────────────────────── */

/**
 * Memory, and nothing else.
 *
 * The machine has under a gigabyte, which is the one figure here that could
 * ever become a problem. Disk, load, uptime and the deployed commit were all
 * reported for a while and all sat at a comfortable number and stayed there -
 * and a row that never changes is a row nobody reads. Dropping them also
 * removes a statfs call and a spawned git process from every load of the
 * page.
 */
export interface ServerStats {
  /** Resident memory of the API process, and what the machine has in total. */
  processMemoryBytes: number;
  systemMemoryBytes: number;
  systemMemoryFreeBytes: number;
}

async function getDiskUsage(): Promise<{ totalBytes: number; freeBytes: number } | null> {
  try {
    // statfs landed in Node 18. Guarded anyway: this is a nice-to-have figure
    // and must never be the reason the page fails to load.
    const statfs = (fs.promises as unknown as {
      statfs?: (p: string) => Promise<{ blocks: number; bsize: number; bavail: number }>;
    }).statfs;
    if (!statfs) return null;
    const s = await statfs('/');
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

export async function getServerStats(): Promise<ServerStats> {
  return {
    processMemoryBytes: process.memoryUsage().rss,
    systemMemoryBytes: os.totalmem(),
    systemMemoryFreeBytes: os.freemem(),
  };
}
