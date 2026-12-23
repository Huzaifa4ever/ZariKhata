/**
 * The System card in Settings.
 *
 * Open to the owner and to the super admin - the shop needs to see whether its
 * backups are running without asking anyone, and the administrator needs the
 * same screen when they are called about it. `requireRole('OWNER')` already
 * admits a super admin (see middleware/auth.ts), so naming OWNER here gives
 * exactly those two and no staff member.
 *
 * Split into two routes on purpose. Everything local answers in milliseconds;
 * the Cloudflare figure crosses the internet and may time out, and one slow
 * external call should not hold up the backup status, which is the part that
 * actually matters.
 */
import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth';
import { getFrontendAnalytics } from '../../lib/cloudflareAnalytics';
import { getApiStats, getBackupStats, getDatabaseStats, getServerStats } from './system.service';

export const systemRouter = Router();
systemRouter.use(requireAuth, requireRole('OWNER'));

systemRouter.get('/', async (req, res, next) => {
  try {
    const businessId = req.businessId!;
    const [database, backups, server] = await Promise.all([
      getDatabaseStats(businessId),
      getBackupStats(businessId),
      getServerStats(),
    ]);
    res.json({ database, backups, server, api: getApiStats(), generatedAt: new Date().toISOString() });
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
