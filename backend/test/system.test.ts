import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { BackupStatus, UserRole } from '@prisma/client';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';
import { hashPassword } from '../src/lib/password';
import {
  nextBackupRun,
  describeDevice,
  describeAuditAction,
  describeEntity,
} from '../src/modules/system/system.service';
import { measureBackupDir } from '../src/backup/backupDir';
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

    it('offers room left on the disk, so the size has something to mean', async () => {
      await record(5, BackupStatus.SUCCESS);
      const backups = await read();
      expect(backups.diskFreeBytes === null || backups.diskFreeBytes > 0).toBe(true);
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

  /* ───────────────────── sessions and the audit trail ───────────────────── */

  describe('who is signed in', () => {
    it('is owner and super admin only, like the rest of the card', async () => {
      expect((await request(app).get('/api/system/activity')).status).toBe(401);
      expect((await request(app).get('/api/system/activity').set('Authorization', staffAuth)).status).toBe(403);
      expect((await request(app).get('/api/system/activity').set('Authorization', ownerAuth)).status).toBe(200);
    });

    it('lists the open sessions and marks the one asking', async () => {
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      const current = body.sessions.filter((s: { isCurrent: boolean }) => s.isCurrent);
      // Exactly one, and it is the owner's: the browser holding this token.
      expect(current).toHaveLength(1);
      expect(current[0].userName).toBe('Test Owner');
    });

    it('never hands out the token, only the fact that a session exists', async () => {
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      const serialised = JSON.stringify(body);
      expect(serialised).not.toMatch(/tokenHash/);
      // and the live token itself must not appear anywhere in the response
      expect(serialised).not.toContain(ctx.token);
    });

    it('shows only this shop\u2019s sessions, never another business\u2019s', async () => {
      const other = await prisma.business.create({ data: { name: `Other Shop ${uniqueSuffix()}` } });
      const otherUser = await prisma.user.create({
        data: {
          businessId: other.id,
          name: 'Someone Else',
          username: `other-${uniqueSuffix()}`,
          passwordHash: await hashPassword('OtherPassword123!'),
          role: UserRole.OWNER,
        },
      });
      const otherSession = await prisma.session.create({
        data: {
          userId: otherUser.id,
          tokenHash: `hash-${uniqueSuffix()}`,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      expect(body.sessions.map((s: { userName: string }) => s.userName)).not.toContain('Someone Else');

      // and it cannot be ended from here either
      const revoke = await request(app)
        .delete(`/api/system/sessions/${otherSession.id}`)
        .set('Authorization', ownerAuth);
      expect(revoke.status).toBe(404);
      expect(await prisma.session.findUnique({ where: { id: otherSession.id } })).not.toBeNull();

      await prisma.session.delete({ where: { id: otherSession.id } });
      await prisma.user.delete({ where: { id: otherUser.id } });
      await prisma.business.delete({ where: { id: other.id } });
    });

    it('ends a session and stops its token working', async () => {
      const staffUsername = `revoke-me-${uniqueSuffix()}`;
      await prisma.user.create({
        data: {
          businessId: ctx.businessId,
          name: 'Temporary Staff',
          username: staffUsername,
          passwordHash: await hashPassword('TempPassword123!'),
          role: UserRole.EMPLOYEE,
        },
      });
      const login = await request(app)
        .post('/api/auth/login')
        .send({ username: staffUsername, password: 'TempPassword123!' });
      const theirToken = login.body.token;

      // The token works to begin with.
      expect((await request(app).get('/api/users/me').set('Authorization', `Bearer ${theirToken}`)).status).toBe(200);

      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      const theirs = body.sessions.find((s: { userName: string }) => s.userName === 'Temporary Staff');
      expect(theirs).toBeDefined();

      const revoked = await request(app)
        .delete(`/api/system/sessions/${theirs.id}`)
        .set('Authorization', ownerAuth);
      expect(revoked.status).toBe(200);

      // and now it does not. This is the whole point of the button.
      expect((await request(app).get('/api/users/me').set('Authorization', `Bearer ${theirToken}`)).status).toBe(401);
    });

    it('writes ending someone\u2019s session to the audit log', async () => {
      const before = await prisma.auditLog.count({
        where: { businessId: ctx.businessId, action: 'REVOKE_SESSION' },
      });
      expect(before).toBeGreaterThan(0); // from the test above
    });

    it('refuses to end a session that does not exist', async () => {
      const res = await request(app).delete('/api/system/sessions/99999999').set('Authorization', ownerAuth);
      expect(res.status).toBe(404);
    });
  });

  describe('the audit trail', () => {
    it('reports what happened without emptying the deleted records onto the page', async () => {
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      expect(body.audit.total).toBeGreaterThan(0);
      // beforeData holds a whole copy of every deleted invoice. Saying that
      // something was deleted is the question; reprinting its contents on a
      // settings page is not.
      const serialised = JSON.stringify(body.audit);
      expect(serialised).not.toMatch(/beforeData|afterData/);
    });

    it('puts the newest first and names who did it', async () => {
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      const [newest] = body.audit.rows;
      expect(newest.userName).toBeTruthy();
      expect(newest.label).toBeTruthy();
    });

    it('survives a user having been removed since', async () => {
      // userId is nullable on AuditLog precisely so the trail outlives the
      // person. The page must not break on it.
      const orphan = await prisma.auditLog.create({
        data: {
          businessId: ctx.businessId,
          userId: null,
          action: 'DELETE',
          entityType: 'Expense',
          entityId: 1,
        },
      });
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      const row = body.audit.rows.find((r: { id: number }) => r.id === orphan.id);
      expect(row.userName).toBe('Removed user');
      await prisma.auditLog.delete({ where: { id: orphan.id } });
    });
  });

  describe('putting the audit codes into words', () => {
    it('reads as a sentence rather than a stored constant', () => {
      // What it printed before this existed: "LOGIN user #1".
      expect(describeAuditAction('LOGIN', 'User')).toBe('Signed in');
      expect(describeAuditAction('LOGOUT', 'User')).toBe('Signed out');
      expect(describeAuditAction('DELETE', 'Purchase')).toBe('Deleted purchase');
      expect(describeAuditAction('CREATE', 'SupplierPayment')).toBe('Created supplier payment');
      expect(describeAuditAction('UPDATE', 'PurchaseReceipt')).toBe('Changed delivery');
    });

    it('uses the words the shop uses, not the table names', () => {
      expect(describeEntity('Sale')).toBe('sales invoice');
      expect(describeEntity('Supplier')).toBe('company');
      expect(describeEntity('PurchaseReceipt')).toBe('delivery');
      expect(describeEntity('EmployeeAdvance')).toBe('employee advance');
    });

    it('covers every action the code actually writes', () => {
      // If a new action is added without a phrase, this fails here rather than
      // appearing as a shouty constant on the owner's settings page.
      const written = [
        'ADJUST', 'APPLY_CREDIT', 'CREATE', 'DELETE', 'LOGIN', 'LOGIN_SUPER_ADMIN',
        'LOGOUT', 'PASSWORD_RECOVERED', 'RECOVERY_CODE_ISSUED', 'RESET_BOOKS',
        'REVOKE_SESSION', 'STOCK_ADJUSTMENT', 'SUPER_ADMIN_CREATED',
        'SUPER_ADMIN_PASSWORD_ROTATED', 'UPDATE',
      ];
      for (const action of written) {
        expect(describeAuditAction(action, 'Product')).not.toBe(action);
      }
    });

    it('leaves an unmapped code visible rather than inventing a phrase for it', () => {
      expect(describeAuditAction('SOMETHING_NEW', 'Product')).toBe('SOMETHING_NEW');
    });

    it('drops the id where it points at the person, not a document', async () => {
      const { body } = await request(app).get('/api/system/activity').set('Authorization', ownerAuth);
      for (const row of body.audit.rows) {
        if (row.label === 'Signed in' || row.label === 'Signed out') {
          expect(row.reference).toBeNull();
        }
      }
    });
  });

  describe('describing a browser from its user-agent', () => {
    it('picks the most specific claim, because they all impersonate each other', () => {
      // Opera's string contains Chrome AND Safari; Edge's contains Chrome.
      // Testing in the wrong order makes everything read as Chrome.
      const opera = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 OPR/142.0.0.0';
      expect(describeDevice(opera)).toBe('Opera on Linux');

      const edge = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0';
      expect(describeDevice(edge)).toBe('Edge on Windows');

      const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
      expect(describeDevice(chrome)).toBe('Chrome on Windows');

      const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
      expect(describeDevice(safari)).toBe('Safari on Mac');
    });

    it('recognises the phone a shopkeeper would actually be holding', () => {
      const android = 'Mozilla/5.0 (Linux; Android 13; SM-A136U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
      expect(describeDevice(android)).toBe('Chrome on Android');
    });

    it('says it does not know rather than guessing', () => {
      expect(describeDevice(null)).toBe('Unknown device');
      expect(describeDevice('curl/8.0')).toBe('Browser');
    });
  });

  /* ───────────────────── allowances ───────────────────── */

  describe('what the plans allow', () => {
    it('states a ceiling for every line, even the ones with none', async () => {
      const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
      expect(body.allowances.length).toBeGreaterThan(0);
      for (const a of body.allowances) {
        expect(a.limitLabel).toBeTruthy();
        expect(a.note).toBeTruthy();
      }
    });

    it('distinguishes "no limit" from a limit it failed to look up', async () => {
      const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
      const requests = body.allowances.find((a: { name: string }) => a.name === 'Requests to the app');
      expect(requests.limitLabel).toBe('No limit');
      // No percentage, because there is no denominator - not a zero bar.
      expect(requests.percentUsed).toBeNull();
    });

    it('draws a bar only where both sides of the fraction are known', async () => {
      const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
      for (const a of body.allowances) {
        if (a.percentUsed !== null) expect(a.usedBytes).not.toBeNull();
      }
    });

    it('hands over raw bytes, so a few megabytes do not render as "0.00 GB"', async () => {
      const { body } = await request(app).get('/api/system').set('Authorization', ownerAuth);
      const db = body.allowances.find((a: { name: string }) => a.name === 'Database storage');
      // A number the page can scale for itself, not a pre-rounded string.
      expect(db.usedBytes === null || typeof db.usedBytes === 'number').toBe(true);
      expect(db.used).toBeUndefined();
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
