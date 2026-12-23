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
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UserRole } from '@prisma/client';
import { prisma } from '../db/prisma';
import { hashPassword } from '../lib/password';
import { writeAuditLog } from '../lib/audit';
import { destroyAllSessionsForUser } from '../lib/session';

const MIN_PASSWORD_LENGTH = 12;

/**
 * A password nobody chose and nobody needs to remember.
 *
 * `--generate` exists so the account can be provisioned by someone who should
 * not learn its password - an operator running the deployment, or an
 * assistant doing the setup. The value is minted here, written to a file only
 * the owner of the server can read, and never printed to stdout, so it does
 * not reach a terminal scrollback, a CI log, or anybody's chat transcript.
 *
 * 24 characters from a 64-symbol alphabet is ~143 bits. Unambiguous
 * characters only, because this gets typed in by hand at least once.
 */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/**
 * Prove the credential actually works, through the real login route.
 *
 * A hash comparison would only show that bcrypt agrees with itself. This
 * posts to the running API exactly as the login form does, so what is
 * verified is the whole path - route, lookup, password check, session,
 * role - and it reports the status and role only, never the password.
 */
async function verifyLogin(username: string, password: string): Promise<{ ok: boolean; detail: string }> {
  const url = process.env.SUPERADMIN_VERIFY_URL || 'http://127.0.0.1:4000/api/auth/login';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = (await res.json().catch(() => ({}))) as { user?: { role?: string } };
    return {
      ok: res.status === 200 && body.user?.role === 'SUPER_ADMIN',
      detail: `HTTP ${res.status}, role ${body.user?.role ?? 'none'}`,
    };
  } catch (err) {
    return { ok: false, detail: `could not reach ${url}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function main() {
  const username = process.env.SUPERADMIN_USERNAME?.trim();
  const name = process.env.SUPERADMIN_NAME?.trim() || 'System Administrator';
  const generate = process.argv.includes('--generate');
  const password = generate ? generatePassword() : process.env.SUPERADMIN_PASSWORD;

  if (!username || !password) {
    console.error(
      '\nEither set the password yourself:\n\n' +
        "  SUPERADMIN_USERNAME=maintainer SUPERADMIN_PASSWORD='...' \\\n" +
        '    npm run superadmin:create --workspace backend\n\n' +
        'or have one generated that is written to a file instead of the screen:\n\n' +
        '  SUPERADMIN_USERNAME=maintainer \\\n' +
        '    npm run superadmin:create --workspace backend -- --generate\n\n' +
        'Put a space before the command if your shell keeps it out of history.\n',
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

  if (generate) {
    // 0600 and owned by whoever ran the script: readable by them and root,
    // nobody else. Written before the verification so a failure still leaves
    // the credential recoverable rather than lost.
    const file = path.resolve(process.cwd(), '..', 'superadmin-credentials.txt');
    fs.writeFileSync(
      file,
      `ZariKhata super admin\n` +
        `created ${new Date().toISOString()}\n\n` +
        `username: ${username}\n` +
        `password: ${password}\n\n` +
        `Sign in at the normal login page. Change the password from Settings\n` +
        `once you are in, then delete this file.\n`,
      { mode: 0o600 },
    );
    fs.chmodSync(file, 0o600);
    console.log(`\nA password was generated and written to:\n  ${file}\n`);
    console.log('It was deliberately not printed here, so it stays out of terminal history and logs.');
    console.log(`Read it with:  cat ${file}`);
    console.log('Then change it from Settings and delete the file.\n');
  }

  // Prove the whole login path works, without revealing what was used.
  const check = await verifyLogin(username, password);
  console.log(`Login check: ${check.ok ? 'PASSED' : 'FAILED'} (${check.detail})`);
  if (!check.ok) {
    console.log('The account exists but could not be signed into - is the API running on this host?');
    process.exitCode = 1;
    return;
  }

  console.log(
    '\nReady. Sign in on the normal login page with that username and password.\n' +
      "It does not appear on the owner's Users page and the owner cannot change it.\n",
  );
}

main()
  .catch((err) => {
    console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
