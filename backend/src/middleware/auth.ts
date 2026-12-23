import type { NextFunction, Request, Response } from 'express';
import type { User, UserRole } from '@prisma/client';
import { getSessionUser } from '../lib/session';
import { AppError } from '../lib/errors';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
      businessId?: number;
    }
  }
}

function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = extractToken(req);
    if (!token) throw AppError.unauthorized();
    const user = await getSessionUser(token);
    if (!user) throw AppError.unauthorized('Session expired or invalid, please log in again');
    req.user = user;
    req.businessId = user.businessId;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Whether a role carries the authority the owner has.
 *
 * The super admin maintains the installation; the owner owns the business in
 * it. Everywhere the code asks "is this the owner", the honest answer for a
 * super admin is yes - so this is the single place that decides it, rather
 * than thirteen route files each growing a second role to check.
 */
export function hasOwnerPowers(role: UserRole): boolean {
  return role === 'OWNER' || role === 'SUPER_ADMIN';
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(AppError.unauthorized());
    // A super admin satisfies every requirement. Deliberately a short-circuit
    // here rather than adding 'SUPER_ADMIN' to thirteen call sites: one rule
    // in one place cannot be forgotten on the fourteenth route somebody adds.
    if (req.user.role === 'SUPER_ADMIN') return next();
    if (!roles.includes(req.user.role)) return next(AppError.forbidden());
    next();
  };
}
