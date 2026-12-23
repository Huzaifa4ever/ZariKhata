/**
 * The System card in Settings.
 *
 * Open to the owner and to the super admin - the shop needs to see whether its
 * backups are running without asking anyone, and the administrator needs the
 * same screen when they are called about it. `requireRole('OWNER')` already
 * admits a super admin (see middleware/auth.ts), so naming OWNER here gives
 * exactly those two and no staff member.
 *
 * Split across routes on purpose. Everything local answers in milliseconds;
 * the Cloudflare figure crosses the internet and may time out, and one slow
 * external call should not hold up the backup status, which is the part that
 * actually matters.
 */
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middleware/auth';
import { getFrontendAnalytics } from '../../lib/cloudflareAnalytics';
import { hashSessionToken } from '../../lib/session';
import { writeAuditLog } from '../../lib/audit';
import { prisma } from '../../db/prisma';
import { AppError } from '../../lib/errors';
import {
  getAllowances,
  getApiStats,
  getAuditTrail,
  getBackupStats,
  getDatabaseStats,
  getServerStats,
  getSessions,
  revokeSession,
} from './system.service';

export const systemRouter = Router();
systemRouter.use(requireAuth, requireRole('OWNER'));

systemRouter.get('/', async (req, res, next) => {
  try {
    const businessId = req.businessId!;
    const [database, backups, server, allowances] = await Promise.all([
      getDatabaseStats(businessId),
      getBackupStats(businessId),
      getServerStats(),
      getAllowances(businessId),
    ]);
    res.json({ database, backups, server, allowances, api: getApiStats(), generatedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
});

/**
 * Who is signed in, and what has been done.
 *
 * Its own route rather than part of the snapshot above: this is the part that
 * changes while you are looking at it, and the one you reload after revoking
 * something.
 */
systemRouter.get('/activity', async (req, res, next) => {
  try {
    const businessId = req.businessId!;
    // Marking the caller's own session needs the token they presented, which
    // only exists on the request - hence doing it here rather than in the
    // service. The hash is one-way; nothing here can produce a usable token.
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    const currentHash = token ? hashSessionToken(token) : null;

    const [sessions, audit] = await Promise.all([
      getSessions(businessId, currentHash),
      getAuditTrail(businessId, 25),
    ]);
    res.json({ sessions, audit });
  } catch (err) {
    next(err);
  }
});

/**
 * Ends somebody else's session.
 *
 * Written to the audit log, because forcing a user off is exactly the kind of
 * act that should leave a trace - including when the super admin does it.
 */
systemRouter.delete('/sessions/:id', async (req, res, next) => {
  try {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const businessId = req.businessId!;

    const target = await prisma.session.findFirst({
      where: { id, user: { businessId } },
      include: { user: { select: { id: true, name: true } } },
    });
    if (!target) throw AppError.notFound('Session not found');

    const ended = await revokeSession(businessId, id);
    if (!ended) throw AppError.notFound('Session not found');

    await prisma.$transaction((tx) =>
      writeAuditLog(tx, {
        businessId,
        userId: req.user!.id,
        action: 'REVOKE_SESSION',
        entityType: 'Session',
        entityId: id,
        beforeData: { user: target.user.name, signedInAt: target.createdAt } as any,
        ipAddress: req.ip,
      }),
    );

    res.json({ revoked: true });
  } catch (err) {
    next(err);
  }
});

systemRouter.get('/frontend', async (_req, res, next) => {
  try {
    res.json(await getFrontendAnalytics(7));
  } catch (err) {
    next(err);
  }
});
