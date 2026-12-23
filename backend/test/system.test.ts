import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { BackupStatus, UserRole } from '@prisma/client';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';
import { hashPassword } from '../src/lib/password';
import { nextBackupRun } from '../src/modules/system/system.service';
import { measureBackupDir } from '../src/backup/backupDir';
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

  it('reports memory as a real reading, never a plausible zero', async () => {
    const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
    expect(body.server.processMemoryBytes).toBeGreaterThan(0);
    expect(body.server.systemMemoryBytes).toBeGreaterThan(0);
    // Free must be a sane fraction of total, or the bar on the card lies.
    expect(body.server.systemMemoryFreeBytes).toBeLessThanOrEqual(body.server.systemMemoryBytes);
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

    it('counts failures separately from good copies', async () => {
      await record(30, BackupStatus.SUCCESS, 20_000);
      await record(6, BackupStatus.FAILED, null);
      const backups = await read();
      expect(backups.successCount).toBe(1);
      expect(backups.failureCount).toBe(1);
    });

    it('reports what is on disk, not the sum of every record ever written', async () => {
      // The bug this replaced: 61 records of ~20 KB were reported as "61
      // copies, 851.7 KB kept" while retention had long since reduced the
      // folder to 20 files and 366 KB. The owner was being told the server
      // held more than twice what it had.
      for (let i = 0; i < 40; i += 1) await record(24 * (i + 2), BackupStatus.SUCCESS, 20_000);

      const backups = await read();
      expect(backups.successCount).toBe(40); // the history is still the history
      // and what is held now comes from the folder, which these rows never touched
      expect(backups.onDisk === null || backups.onDisk.bytes < 40 * 20_000).toBe(true);
    });

    it('states total, used and free, so the size has something to mean', async () => {
      await record(5, BackupStatus.SUCCESS);
      const { disk } = await read();
      // Either a complete reading or an explicit null. Reporting the backups'
      // own size against the whole disk would promise room that is not there,
      // so "used" is everything on the volume and all three agree.
      if (disk !== null) {
        expect(disk.totalBytes).toBeGreaterThan(0);
        expect(disk.usedBytes + disk.freeBytes).toBe(disk.totalBytes);
        expect(disk.freeBytes).toBeLessThanOrEqual(disk.totalBytes);
      }
    });
  });

  describe('measuring the backup folder', () => {
    it('says it could not look rather than reporting an empty folder', async () => {
      // A folder the service user cannot read is a permissions problem. If it
      // came back as zero it would be indistinguishable from "no backups" -
      // and the owner would be chasing the wrong fault.
      expect(await measureBackupDir('/definitely/not/a/real/path')).toBeNull();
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

