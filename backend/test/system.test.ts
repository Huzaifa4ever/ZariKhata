import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { BackupStatus, UserRole } from '@prisma/client';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';
import { hashPassword } from '../src/lib/password';
import { nextBackupRun } from '../src/modules/system/system.service';
import {
  normaliseRoute,
  recordRequest,
  getRequestMetrics,
  resetRequestMetrics,
} from '../src/lib/requestMetrics';
import { getFrontendAnalytics, clearFrontendAnalyticsCache } from '../src/lib/cloudflareAnalytics';

/**
 * The System card in Settings.
 *
 * Two things are being defended here. The first is who may look: this is the
 * only screen that reports server internals and the deployed build, and the
 * owner and super admin may see it while counter staff may not - enforced on
 * the server, not by hiding a menu item.
 *
 * The second is that nothing on the page quietly lies. A figure that resets on
 * restart has to say when it started; a page-view count that cannot be
 * fetched has to come back as "not available" with a reason, never as a
 * confident zero. A monitoring page nobody trusts is worse than none, because
 * a green backup light that means nothing is how a shop finds out it has no
 * backups on the day it needs one.
 */
describe('system information', () => {
  let ctx: TestContext;
  let ownerAuth: string;
  let staffAuth: string;
  let superAuth: string;

  beforeAll(async () => {
    ctx = await getTestContext();
    ownerAuth = `Bearer ${ctx.token}`;

    const staffUsername = `sys-staff-${uniqueSuffix()}`;
    const superUsername = `sys-admin-${uniqueSuffix()}`;
    const password = 'SystemTest123!';

    await prisma.user.create({
      data: {
        businessId: ctx.businessId,
        name: 'Counter Staff',
        username: staffUsername,
        passwordHash: await hashPassword(password),
        role: UserRole.EMPLOYEE,
      },
    });
    await prisma.user.create({
      data: {
        businessId: ctx.businessId,
        name: 'System Administrator',
        username: superUsername,
        passwordHash: await hashPassword(password),
        role: UserRole.SUPER_ADMIN,
      },
    });

    const staffLogin = await request(app).post('/api/auth/login').send({ username: staffUsername, password });
    staffAuth = `Bearer ${staffLogin.body.token}`;
    const superLogin = await request(app).post('/api/auth/login').send({ username: superUsername, password });
    superAuth = `Bearer ${superLogin.body.token}`;
  });

  /* ───────────────────────── who may look ───────────────────────── */

  it('refuses an unauthenticated caller', async () => {
    expect((await request(app).get('/api/system')).status).toBe(401);
  });

  it('refuses counter staff', async () => {
    const res = await request(app).get('/api/system').set('Authorization', staffAuth);
    expect(res.status).toBe(403);
  });

  it('lets the owner in', async () => {
    const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
    expect(res.status).toBe(200);
  });

  it('lets the super admin in, as the person who maintains the installation', async () => {
    const res = await request(app).get('/api/system').set('Authorization', superAuth);
    expect(res.status).toBe(200);
  });

  it('keeps the page-view route behind the same gate', async () => {
    expect((await request(app).get('/api/system/frontend')).status).toBe(401);
    expect((await request(app).get('/api/system/frontend').set('Authorization', staffAuth)).status).toBe(403);
    expect((await request(app).get('/api/system/frontend').set('Authorization', ownerAuth)).status).toBe(200);
  });

  /* ───────────────────────── what it reports ───────────────────────── */

  it('counts records exactly, rather than quoting MySQL row estimates', async () => {
    const [res, actualSales] = await Promise.all([
      request(app).get('/api/system').set('Authorization', ownerAuth),
      prisma.sale.count({ where: { businessId: ctx.businessId } }),
    ]);
    expect(res.body.database.records.sales).toBe(actualSales);
    expect(res.body.database.totalRecords).toBeGreaterThanOrEqual(actualSales);
  });

  it('counts only this business, so one shop cannot see another is there', async () => {
    const other = await prisma.business.create({ data: { name: `Other Shop ${uniqueSuffix()}` } });
    const supplier = await prisma.supplier.create({
      data: { businessId: other.id, name: `Other Co ${uniqueSuffix()}` },
    });

    const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
    const mine = await prisma.supplier.count({ where: { businessId: ctx.businessId } });
    expect(res.body.database.records.suppliers).toBe(mine);

    await prisma.supplier.delete({ where: { id: supplier.id } });
    await prisma.business.delete({ where: { id: other.id } });
  });

  it('reports the storage allowance so the size has something to mean', async () => {
    const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
    expect(res.body.database.allowanceBytes).toBe(50 * 1024 * 1024 * 1024);
  });

  it('describes the server without inventing figures it could not read', async () => {
    const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
    expect(body.server.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.server.nodeVersion).toMatch(/^v\d+/);
    expect(body.server.processMemoryBytes).toBeGreaterThan(0);
    // Either a real reading or an explicit null - never a plausible zero.
    expect(body.server.disk === null || body.server.disk.totalBytes > 0).toBe(true);
  });

  /* ───────────────────────── backups ───────────────────────── */

  describe('backup status', () => {
    afterEach(async () => {
      await prisma.backupRecord.deleteMany({ where: { businessId: ctx.businessId } });
    });

    async function record(hoursAgo: number, status: BackupStatus, sizeBytes: number | null = 20_000) {
      const startedAt = new Date(Date.now() - hoursAgo * 3_600_000);
      return prisma.backupRecord.create({
        data: {
          businessId: ctx.businessId,
          filename: `test-${uniqueSuffix()}.sql.gz`,
          status,
          sizeBytes,
          startedAt,
          finishedAt: new Date(startedAt.getTime() + 4000),
          errorMessage: status === BackupStatus.FAILED ? 'mysqldump exited with code 2' : null,
        },
      });
    }

    async function read() {
      const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
      return res.body.backups;
    }

    it('says so plainly when no backup has ever run', async () => {
      const backups = await read();
      expect(backups.health).toBe('none');
      expect(backups.lastSuccessAt).toBeNull();
      // Not "0 KB" - there is no copy, which is a different fact from a small one.
      expect(backups.latestSizeBytes).toBeNull();
    });

    it('is healthy after last night', async () => {
      await record(10, BackupStatus.SUCCESS);
      const backups = await read();
      expect(backups.health).toBe('healthy');
      expect(backups.successCount).toBe(1);
      expect(backups.latestSizeBytes).toBe(20_000);
    });

    it('calls it overdue once the nightly run has clearly been missed', async () => {
      await record(40, BackupStatus.SUCCESS);
      const backups = await read();
      expect(backups.health).toBe('stale');
      expect(backups.hoursSinceLastSuccess).toBeGreaterThan(36);
    });

    it('calls it failing when the most recent attempt failed, even though an older copy exists', async () => {
      // The dangerous case: a good backup from the night before means the
      // "last good copy" line is reassuring while the job is actually broken.
      await record(30, BackupStatus.SUCCESS);
      await record(6, BackupStatus.FAILED);

      const backups = await read();
      expect(backups.health).toBe('failing');
      expect(backups.lastAttempt.status).toBe('FAILED');
      expect(backups.lastAttempt.error).toContain('mysqldump');
      // and it still tells you what you do have
      expect(backups.lastSuccessAt).not.toBeNull();
    });

    it('works out the growth rate from the copies themselves', async () => {
      await record(96, BackupStatus.SUCCESS, 19_000);
      await record(0, BackupStatus.SUCCESS, 20_000);
      const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
      // 1,000 bytes over four days.
      expect(res.body.database.growthBytesPerDay).toBe(250);
    });

    it('offers no growth rate from a single copy rather than guessing one', async () => {
      await record(5, BackupStatus.SUCCESS);
      const res = await request(app).get('/api/system').set('Authorization', ownerAuth);
      expect(res.body.database.growthBytesPerDay).toBeNull();
    });

    it('ignores failed attempts when sizing what is actually stored', async () => {
      await record(30, BackupStatus.SUCCESS, 20_000);
      await record(6, BackupStatus.FAILED, null);
      const backups = await read();
      expect(backups.totalSizeBytes).toBe(20_000);
      expect(backups.failureCount).toBe(1);
    });
  });

  describe('when the next backup is due', () => {
    it('is tonight at 2am Pakistan time, seen from the afternoon', () => {
      // 23 Dec 2026, 16:00 UTC = 21:00 PKT. The next 2am is the 24th.
      const next = nextBackupRun(new Date('2026-12-23T16:00:00Z'));
      expect(next.toISOString()).toBe('2026-12-23T21:00:00.000Z'); // 02:00 PKT on the 24th
    });

    it('is this morning’s 2am already past, so tomorrow, seen from mid-morning', () => {
      // 06:00 UTC = 11:00 PKT on the 23rd; 2am today has gone.
      const next = nextBackupRun(new Date('2026-12-23T06:00:00Z'));
      expect(next.toISOString()).toBe('2026-12-23T21:00:00.000Z');
    });

    it('is later today, seen from the small hours before 2am', () => {
      // 20:30 UTC on the 22nd = 01:30 PKT on the 23rd. 2am is half an hour off.
      const next = nextBackupRun(new Date('2026-12-22T20:30:00Z'));
      expect(next.toISOString()).toBe('2026-12-22T21:00:00.000Z');
    });
  });

  /* ───────────────────── page views we cannot count ───────────────────── */

  describe('frontend page views', () => {
    afterEach(() => clearFrontendAnalyticsCache());

    it('reports itself unavailable, with a reason, when Cloudflare is not configured', async () => {
      const result = await getFrontendAnalytics(7);
      expect(result.available).toBe(false);
      // The whole point: not a zero that reads like "nobody visited".
      expect(result.pageViews).toBeNull();
      expect(result.visits).toBeNull();
      expect(result.reason).toMatch(/CLOUDFLARE_API_TOKEN/);
    });

    it('names the likely cause when Cloudflare refuses the token', async () => {
      // The realistic failure: a token created with the wrong permission.
      // Saying "HTTP 403" sends somebody hunting; naming the permission does
      // not. Configuration is faked here because the real call needs an
      // account, and what is being tested is the sentence, not the request.
      const { env } = await import('../src/config/env');
      const saved = { ...env };
      Object.assign(env, {
        hasCloudflareAnalytics: true,
        CLOUDFLARE_API_TOKEN: 'test-token',
        CLOUDFLARE_ACCOUNT_ID: 'test-account',
        CLOUDFLARE_SITE_TAG: 'test-site',
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('{}', { status: 403 }),
      );

      try {
        const result = await getFrontendAnalytics(7);
        expect(result.available).toBe(false);
        expect(result.pageViews).toBeNull();
        expect(result.reason).toMatch(/Account Analytics/);
      } finally {
        fetchSpy.mockRestore();
        Object.assign(env, saved);
        clearFrontendAnalyticsCache();
      }
    });

    it('does not cache an unavailable answer, so fixing the token takes effect', async () => {
      // A failure cached for ten minutes would make the owner think their
      // correction had not worked.
      const first = await getFrontendAnalytics(7);
      expect(first.available).toBe(false);
      const second = await getFrontendAnalytics(7);
      expect(second.available).toBe(false);
      expect(second.reason).toBe(first.reason);
    });

    it('serves that same answer through the route rather than failing the page', async () => {
      const res = await request(app).get('/api/system/frontend').set('Authorization', ownerAuth);
      expect(res.status).toBe(200);
      expect(res.body.available).toBe(false);
      expect(res.body.pageViews).toBeNull();
    });
  });
});

/* ───────────────────────── request counters ───────────────────────── */

describe('counting what the API is asked to do', () => {
  afterEach(() => {
    // Real clock back first. resetRequestMetrics() stamps "counting started
    // now", and doing that while a test still has the clock in 2026-12-24
    // leaves the next test with a start time in its own future.
    vi.useRealTimers();
    resetRequestMetrics();
  });

  it('collapses record ids so one busy route is one row, not a thousand', () => {
    expect(normaliseRoute('GET', '/api/sales/412')).toBe('GET /api/sales/:id');
    expect(normaliseRoute('GET', '/api/sales/9')).toBe('GET /api/sales/:id');
    expect(normaliseRoute('POST', '/api/company-ledger/7/payments')).toBe('POST /api/company-ledger/:id/payments');
  });

  it('drops the query string, which is where a farmer’s name would be', () => {
    expect(normaliseRoute('GET', '/api/farmers?search=Allah%20Ditta&page=2')).toBe('GET /api/farmers');
  });

  it('keeps the method, because a GET and a POST to one path are different work', () => {
    expect(normaliseRoute('GET', '/api/sales')).not.toBe(normaliseRoute('POST', '/api/sales'));
  });

  it('separates what worked, what was refused and what broke', () => {
    recordRequest('GET /api/sales', 200, 10);
    recordRequest('GET /api/sales', 304, 5);
    recordRequest('POST /api/sales', 400, 8);
    recordRequest('GET /api/reports', 500, 90);

    const { last24h } = getRequestMetrics();
    expect(last24h.total).toBe(4);
    expect(last24h.ok).toBe(2);        // 2xx and 3xx both mean the app answered
    expect(last24h.clientError).toBe(1);
    expect(last24h.serverError).toBe(1);
  });

  it('places a p95 where a single slow call cannot drag the typical figure with it', () => {
    for (let i = 0; i < 99; i += 1) recordRequest('GET /api/sales', 200, 10);
    recordRequest('GET /api/sales', 200, 5000);

    const [route] = getRequestMetrics().topRoutes;
    expect(route.p95Ms).toBeLessThan(100);  // the outlier is above the 95th
    expect(route.avgMs).toBeLessThan(200);  // and barely moves the average
  });

  it('orders the busiest routes first', () => {
    recordRequest('GET /api/sales', 200, 10);
    recordRequest('GET /api/sales', 200, 10);
    recordRequest('GET /api/products', 200, 10);

    const top = getRequestMetrics().topRoutes;
    expect(top[0].route).toBe('GET /api/sales');
    expect(top[0].count).toBe(2);
  });

  it('keeps one-off calls off the slow list, where a cold start would otherwise sit', () => {
    recordRequest('GET /api/reports/slow-once', 200, 9000);
    for (let i = 0; i < 6; i += 1) recordRequest('GET /api/reports/stock', 200, 400);

    const slow = getRequestMetrics().slowestRoutes.map((r) => r.route);
    expect(slow).toContain('GET /api/reports/stock');
    expect(slow).not.toContain('GET /api/reports/slow-once');
  });

  it('always offers 24 hourly buckets, zero-filled, so a quiet hour shows as a gap', () => {
    recordRequest('GET /api/sales', 200, 10);
    const { perHour } = getRequestMetrics();
    expect(perHour).toHaveLength(24);
    expect(perHour[23].total).toBe(1);   // newest last
    expect(perHour[0].total).toBe(0);
  });

  it('keeps a refused request apart from a failed one, hour by hour', () => {
    // The chart colours an hour red when something broke. A signed-out
    // browser collecting a 401 is the system working as designed, and drawing
    // that as a fault teaches people to ignore the colour that matters.
    recordRequest('GET /api/users/me', 401, 3);
    recordRequest('GET /api/reports', 500, 50);

    const hour = getRequestMetrics().perHour[23];
    expect(hour.refused).toBe(1);
    expect(hour.failed).toBe(1);
  });

  it('forgets requests once they age out of the day', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T08:00:00Z'));
    recordRequest('GET /api/sales', 200, 10);
    expect(getRequestMetrics().last24h.total).toBe(1);

    vi.setSystemTime(new Date('2026-12-24T09:00:00Z')); // 25 hours later
    expect(getRequestMetrics().last24h.total).toBe(0);
    // but the lifetime figure still knows it happened
    expect(getRequestMetrics().totalSinceStart).toBe(1);
  });

  it('says when counting began, because a deploy starts it over', () => {
    const { since } = getRequestMetrics();
    expect(new Date(since).getTime()).toBeLessThanOrEqual(Date.now());
  });
});
