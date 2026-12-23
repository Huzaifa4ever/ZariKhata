/**
 * Create (or rotate the password of) the super admin account.
 *
 * The super admin signs in through the ordinary login form, with the ordinary
 * username and password fields, exactly as the shopkeeper does. Nothing about
 * the sign-in is special - only the authority that comes with it.
 *
 * ── why this is a script and not an API ────────────────────────────────────
 * Because a route that creates a super admin is a route that can be called.
 * The only sensible authority to create one is shell access to the server
 * itself, which is the same authority that could read the database anyway.
 * `POST /api/users` explicitly refuses to assign this role for the same
 * reason: an owner who could mint one could promote themselves past every
 * check in the system.
 *
 * ── credentials ────────────────────────────────────────────────────────────
 * Read from the environment, never from argv - a password on a command line
 * lands in shell history and in `ps` output for every other user on the box.
 *
 *   SUPERADMIN_USERNAME=maintainer \
 *   SUPERADMIN_PASSWORD='...' \
 *   npm run superadmin:create --workspace backend
 *
 * The password is hashed with the same bcrypt cost as every other account and
 * is never written to the log, the console, or the audit trail.
 */
import { UserRole } from '@prisma/client';
import { prisma } from '../db/prisma';
import { hashPassword } from '../lib/password';
import { writeAuditLog } from '../lib/audit';
import { destroyAllSessionsForUser } from '../lib/session';

const MIN_PASSWORD_LENGTH = 12;

async function main() {
  const username = process.env.SUPERADMIN_USERNAME?.trim();
  const password = process.env.SUPERADMIN_PASSWORD;
  const name = process.env.SUPERADMIN_NAME?.trim() || 'System Administrator';

  if (!username || !password) {
    console.error(
      '\nSet both SUPERADMIN_USERNAME and SUPERADMIN_PASSWORD, for example:\n\n' +
        "  SUPERADMIN_USERNAME=maintainer SUPERADMIN_PASSWORD='...' \\\n" +
        '    npm run superadmin:create --workspace backend\n\n' +
        'Put a space before the command if your shell is configured to keep it out of history.\n',
    );
    process.exitCode = 1;
    return;
  }

  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
    throw new Error('Username must be 3-40 characters of letters, numbers, dot, dash or underscore.');
  }
  // Held to a higher bar than the 8 characters staff accounts require: this
  // one account can see and change everything in the business.
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Pick a password of at least ${MIN_PASSWORD_LENGTH} characters for this account.`);
  }

  const business = await prisma.business.findFirst();
  if (!business) throw new Error('No business exists yet - run the first-time setup before this.');

  const passwordHash = await hashPassword(password);
  const existing = await prisma.user.findUnique({ where: { username } });

  if (existing && existing.role !== UserRole.SUPER_ADMIN) {
    // Never quietly promote the shopkeeper's own account, or a member of
    // staff, by reusing their username.
    throw new Error(
      `"${username}" already belongs to a ${existing.role.toLowerCase()} account. ` +
        'Pick a different username for the super admin.',
    );
  }

  if (existing) {
    await prisma.user.update({
      where: { id: existing.id },
      data: { passwordHash, name, isActive: true },
    });
    // A rotated password should not leave old sessions alive - that is usually
    // the whole reason for rotating it.
    await destroyAllSessionsForUser(existing.id);
    await writeAuditLog(prisma, {
      businessId: existing.businessId,
      userId: existing.id,
      action: 'SUPER_ADMIN_PASSWORD_ROTATED',
      entityType: 'User',
      entityId: existing.id,
      afterData: { username },
    });
    console.log(`\nPassword rotated for super admin "${username}". Other sessions signed out.`);
  } else {
    const created = await prisma.user.create({
      data: {
        businessId: business.id,
        name,
        username,
        passwordHash,
        role: UserRole.SUPER_ADMIN,
        // Not on payroll: the payroll query selects EMPLOYEE rows with a
        // salary, so this stays off the salaries page either way, but leaving
        // it null says so plainly.
        monthlySalary: null,
      },
    });
    await writeAuditLog(prisma, {
      businessId: business.id,
      userId: created.id,
      action: 'SUPER_ADMIN_CREATED',
      entityType: 'User',
      entityId: created.id,
      afterData: { username, name },
    });
    console.log(`\nSuper admin "${username}" created.`);
  }

  console.log(
    'Sign in on the normal login page with that username and password.\n' +
      "It does not appear on the owner's Users page and the owner cannot change it.\n",
  );
}

main()
  .catch((err) => {
    console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
