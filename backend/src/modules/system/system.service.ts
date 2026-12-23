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
import { getRequestMetrics } from '../../lib/requestMetrics';
import { getDeployedVersion } from '../../lib/deployedVersion';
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
  /** Free space on the volume the backups are written to. */
  diskFreeBytes: number | null;
  latestSizeBytes: number | null;
  retentionDays: number;
  recent: Array<{
    id: number;
    startedAt: string;
    label: string;
    status: BackupStatus;
    sizeBytes: number | null;
    durationMs: number | null;
    error: string | null;
  }>;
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
  const [recent, successCount, failureCount, onDisk, lastSuccess, disk] = await Promise.all([
    prisma.backupRecord.findMany({
      where: { businessId },
      orderBy: { startedAt: 'desc' },
      take: 10,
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
  const latestAttempt = recent[0];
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
    diskFreeBytes: disk?.freeBytes ?? null,
    latestSizeBytes: lastSuccess?.sizeBytes ?? null,
    retentionDays: RETENTION_DAILY_DAYS,
    recent: recent.map((b) => ({
      id: b.id,
      startedAt: b.startedAt.toISOString(),
      label: formatBusinessDateTime(b.startedAt),
      status: b.status,
      sizeBytes: b.sizeBytes,
      durationMs: b.finishedAt ? b.finishedAt.getTime() - b.startedAt.getTime() : null,
      error: b.errorMessage,
    })),
  };
}

/* ───────────────────────────── server ───────────────────────────── */

export interface ServerStats {
  uptimeSeconds: number;
  startedAt: string;
  nodeVersion: string;
  /** Resident memory of the API process, and what the machine has in total. */
  processMemoryBytes: number;
  systemMemoryBytes: number;
  systemMemoryFreeBytes: number;
  loadAverage1m: number;
  cpuCount: number;
  disk: { totalBytes: number; freeBytes: number } | null;
  version: { commit: string | null; subject: string | null; committedAt: string | null };
  /** The per-minute ceiling in app.ts, so the request figures have a scale. */
  rateLimitPerMinute: number;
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
  const [disk, version] = await Promise.all([getDiskUsage(), getDeployedVersion()]);
  const uptimeSeconds = Math.floor(process.uptime());

  return {
    uptimeSeconds,
    startedAt: new Date(Date.now() - uptimeSeconds * 1000).toISOString(),
    nodeVersion: process.version,
    processMemoryBytes: process.memoryUsage().rss,
    systemMemoryBytes: os.totalmem(),
    systemMemoryFreeBytes: os.freemem(),
    loadAverage1m: Math.round(os.loadavg()[0] * 100) / 100,
    cpuCount: os.cpus().length,
    disk,
    version,
    rateLimitPerMinute: 300,
  };
}

/* ───────────────────────────── api ───────────────────────────── */

export function getApiStats() {
  return getRequestMetrics();
}

/* ───────────────────── who is signed in, and what was done ───────────────────── */

/**
 * Sessions and the audit trail.
 *
 * Both already existed and neither was ever shown. A session is how somebody
 * stays signed in, so the list of them is the honest answer to "who can get
 * into my books right now" - and the only way to end one from the outside.
 * The audit log is written on every delete and every sensitive action and had
 * no screen at all, which made it a record nobody could read.
 */

export interface SessionRow {
  id: number;
  userName: string;
  userRole: string;
  /** Rough description of the browser, not the raw user-agent string. */
  device: string;
  ipAddress: string | null;
  signedInAt: string;
  expiresAt: string;
  /** True for the browser making this request, which must not be revoked by accident. */
  isCurrent: boolean;
}

/**
 * A user-agent string, shortened to something a person can recognise.
 *
 * The full string is 150 characters of version numbers and compatibility
 * claims that exist to be lied to. What the owner needs is enough to answer
 * "is that me on the counter machine, or someone else".
 */
export function describeDevice(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  const ua = userAgent;

  // Order matters: every browser claims to be several others. Edge says
  // Chrome, Chrome says Safari, and Opera says both - so the most specific
  // claim has to be tested first or everything reads as Chrome.
  const browser =
    /EdgA?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Browser';

  const platform =
    /Android/.test(ua) ? 'Android'
    : /iPhone|iPad|iPod/.test(ua) ? 'iPhone or iPad'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
    : /Linux/.test(ua) ? 'Linux'
    : null;

  return platform ? `${browser} on ${platform}` : browser;
}

export async function getSessions(businessId: number, currentTokenHash: string | null): Promise<SessionRow[]> {
  const sessions = await prisma.session.findMany({
    // Session carries no businessId of its own, so the tenant filter has to go
    // through the user. Without this every shop would list every other's.
    where: { user: { businessId }, expiresAt: { gt: new Date() } },
    include: { user: { select: { name: true, role: true } } },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  return sessions.map((s) => ({
    id: s.id,
    userName: s.user.name,
    userRole: s.user.role,
    device: describeDevice(s.userAgent),
    ipAddress: s.ipAddress,
    signedInAt: s.createdAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    isCurrent: currentTokenHash !== null && s.tokenHash === currentTokenHash,
  }));
}

/** Ends one session. Returns false if it was not this business's to end. */
export async function revokeSession(businessId: number, sessionId: number): Promise<boolean> {
  const session = await prisma.session.findFirst({
    where: { id: sessionId, user: { businessId } },
  });
  if (!session) return false;
  await prisma.session.delete({ where: { id: sessionId } });
  return true;
}

export interface AuditRow {
  id: number;
  at: string;
  /** A complete phrase, e.g. "Deleted purchase" or "Signed in". */
  label: string;
  action: string;
  entityType: string;
  /** "#7", or null where the id refers to the actor rather than a document. */
  reference: string | null;
  userName: string;
  ipAddress: string | null;
}

/**
 * A stored action code, as a phrase somebody can read.
 *
 * The log is written by a dozen different places using whatever verb suited
 * them, so without this the page prints things like "LOGIN user #1". The map
 * is deliberately exhaustive over the codes the code actually writes; anything
 * new falls back to the raw code, which is ugly enough to get noticed and
 * added rather than quietly reading as something it is not.
 */
const SELF_ACTIONS: Record<string, string> = {
  // About the person doing it, so naming the entity adds nothing.
  LOGIN: 'Signed in',
  LOGOUT: 'Signed out',
  LOGIN_SUPER_ADMIN: 'System administrator signed in',
  PASSWORD_RECOVERED: 'Password reset with a recovery code',
  RECOVERY_CODE_ISSUED: 'Recovery code issued',
  SUPER_ADMIN_CREATED: 'System administrator account created',
  SUPER_ADMIN_PASSWORD_ROTATED: 'System administrator password changed',
  RESET_BOOKS: 'Reset the books',
  REVOKE_SESSION: 'Ended a session',
};

const VERBS: Record<string, string> = {
  CREATE: 'Created',
  UPDATE: 'Changed',
  DELETE: 'Deleted',
  ADJUST: 'Adjusted',
  APPLY_CREDIT: 'Applied credit to',
  STOCK_ADJUSTMENT: 'Adjusted stock on',
};

/** `SupplierPayment` -> `supplier payment`; `PurchaseReceipt` -> `delivery`. */
export function describeEntity(entityType: string): string {
  const SPECIAL: Record<string, string> = {
    PurchaseReceipt: 'delivery',
    Sale: 'sales invoice',
    Purchase: 'purchase',
    Supplier: 'company',
  };
  if (SPECIAL[entityType]) return SPECIAL[entityType];
  return entityType.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

export function describeAuditAction(action: string, entityType: string): string {
  if (SELF_ACTIONS[action]) return SELF_ACTIONS[action];
  const verb = VERBS[action];
  if (verb) return `${verb} ${describeEntity(entityType)}`;
  return action; // unmapped: visible, and obviously in need of a word
}

export async function getAuditTrail(businessId: number, take = 25) {
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where: { businessId },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take,
    }),
    prisma.auditLog.count({ where: { businessId } }),
  ]);

  return {
    total,
    // Deliberately not including beforeData/afterData. They hold whole copies
    // of deleted records, and a list is for seeing *that* something happened -
    // putting the contents of every deleted invoice on a settings page is more
    // than the question asks for.
    rows: rows.map((r): AuditRow => ({
      id: r.id,
      at: formatBusinessDateTime(r.createdAt),
      label: describeAuditAction(r.action, r.entityType),
      action: r.action,
      entityType: r.entityType,
      // On a sign-in the id is the user's own, which is not a reference the
      // owner can look up - printing "#1" next to it just looks like noise.
      reference: SELF_ACTIONS[r.action] || r.entityId === null ? null : `#${r.entityId}`,
      userName: r.user?.name ?? 'Removed user',
      ipAddress: r.ipAddress,
    })),
  };
}

/* ───────────────────────── what the free plans allow ───────────────────────── */

/**
 * The ceilings this installation runs against, with what is used against each.
 *
 * Gathered in one place because they come from four different suppliers and
 * are otherwise only discoverable by reading four dashboards. The useful
 * finding is usually that there is no ceiling worth worrying about - but that
 * is a finding, and it should be on the page rather than in somebody's memory.
 *
 * Where a service genuinely sets no limit, `limitBytes`/`limitCount` is null
 * and `limitLabel` says "No limit". That is not the same as a limit we failed
 * to look up, which says so instead.
 */
export interface Allowance {
  name: string;
  /**
   * Raw bytes, left unformatted on purpose. Rendering 2.3 MB as "0.00 GB"
   * because the ceiling happens to be in gigabytes tells the owner nothing;
   * the page scales each figure to its own size.
   */
  usedBytes: number | null;
  limitLabel: string;
  /** 0-100 when both sides are known, otherwise null - a bar needs both. */
  percentUsed: number | null;
  note: string;
}

export async function getAllowances(businessId: number): Promise<Allowance[]> {
  const [db, backups, disk] = await Promise.all([
    getDatabaseSize(),
    measureBackupDir(),
    getDiskUsage(),
  ]);
  void businessId;

  const pct = (used: number | null | undefined, limit: number) =>
    used === null || used === undefined ? null : Math.min(100, (used / limit) * 100);

  const gb = (n: number) => `${(n / 1024 ** 3).toFixed(0)} GB`;

  return [
    {
      name: 'Database storage',
      usedBytes: db.sizeBytes,
      limitLabel: '50 GB',
      percentUsed: pct(db.sizeBytes, 50 * 1024 ** 3),
      note: 'MySQL HeatWave, Oracle Always Free.',
    },
    {
      name: 'Backup files on the server',
      usedBytes: backups?.bytes ?? null,
      limitLabel: disk ? `${gb(disk.totalBytes)} disk` : 'Unknown',
      percentUsed: disk && backups ? pct(backups.bytes, disk.totalBytes) : null,
      note: 'Shares the server disk with the application itself.',
    },
    {
      name: 'Server disk',
      usedBytes: disk ? disk.totalBytes - disk.freeBytes : null,
      limitLabel: disk ? gb(disk.totalBytes) : 'Unknown',
      percentUsed: disk ? pct(disk.totalBytes - disk.freeBytes, disk.totalBytes) : null,
      note: 'The Always Free virtual machine.',
    },
    {
      name: 'Requests to the app',
      usedBytes: null,
      limitLabel: 'No limit',
      percentUsed: null,
      note: 'Cloudflare serves the app with unlimited requests and bandwidth on the free plan. '
        + 'The only ceiling is the 300 a minute this server sets for itself, to blunt an '
        + 'automated hammering rather than to ration ordinary use.',
    },
    {
      name: 'Rebuilds of the app',
      usedBytes: null,
      limitLabel: '500 a month',
      percentUsed: null,
      note: 'Cloudflare Pages rebuilds once per push to main. At a handful of changes a week '
        + 'this is not a figure worth watching.',
    },
    {
      name: 'Data out of the server',
      usedBytes: null,
      limitLabel: '10 TB a month',
      percentUsed: null,
      note: 'Oracle Always Free outbound transfer. A busy day at the counter moves a few '
        + 'megabytes.',
    },
  ];
}
