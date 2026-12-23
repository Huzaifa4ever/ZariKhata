import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { UserRole } from '@prisma/client';
import { app, getTestContext, uniqueSuffix, TestContext } from './helpers';
import { prisma } from '../src/db/prisma';
import { hashPassword } from '../src/lib/password';

/**
 * The super admin signs in through the same login form, with the same two
 * fields, as everybody else. What these tests pin down is that it is only the
 * authority that differs - and that the owner cannot reach the role, in any
 * direction, from inside the application.
 */
describe('super admin', () => {
  let ctx: TestContext;
  let ownerAuth: string;

  const superUsername = `sa-${uniqueSuffix()}`;
  const superPassword = 'SuperAdminPassword123!';
  let superId: number;

  const staffUsername = `staff-${uniqueSuffix()}`;
  const staffPassword = 'StaffPassword123!';

  beforeAll(async () => {
    ctx = await getTestContext();
    ownerAuth = `Bearer ${ctx.token}`;

    // Created the way the script creates it: directly, never through the API.
    const sa = await prisma.user.create({
      data: {
        businessId: ctx.businessId,
        name: 'System Administrator',
        username: superUsername,
        passwordHash: await hashPassword(superPassword),
        role: UserRole.SUPER_ADMIN,
      },
    });
    superId = sa.id;

    await prisma.user.create({
      data: {
        businessId: ctx.businessId,
        name: 'Counter Staff',
        username: staffUsername,
        passwordHash: await hashPassword(staffPassword),
        role: UserRole.EMPLOYEE,
      },
    });
  });

  async function login(username: string, password: string) {
    return request(app).post('/api/auth/login').send({ username, password });
  }

  /* ───────────────────── the same login form ───────────────────── */

  it('signs in through the ordinary login endpoint, with no extra fields', async () => {
    const res = await login(superUsername, superPassword);
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.role).toBe('SUPER_ADMIN');
    expect(res.body.user.username).toBe(superUsername);
  });

  it('leaves the existing owner sign-in exactly as it was', async () => {
    const res = await login('test-owner', 'Test1234!');
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('OWNER');
    // The owner's own credentials are untouched by any of this.
    const owner = await prisma.user.findUnique({ where: { username: 'test-owner' } });
    expect(owner!.role).toBe('OWNER');
  });

  it('still refuses a wrong password, with the same generic message', async () => {
    const res = await login(superUsername, 'not-the-password');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid username or password');
  });

  it('records the sign-in distinctly in the audit trail', async () => {
    await login(superUsername, superPassword);
    const entry = await prisma.auditLog.findFirst({
      where: { businessId: ctx.businessId, userId: superId, action: 'LOGIN_SUPER_ADMIN' },
      orderBy: { id: 'desc' },
    });
    expect(entry).not.toBeNull();
  });

  /* ───────────────────── full authority ───────────────────── */

  it('passes every owner-only gate without those routes being changed', async () => {
    const res = await login(superUsername, superPassword);
    const auth = `Bearer ${res.body.token}`;

    // A spread of the thirteen requireRole('OWNER') routes.
    const users = await request(app).get('/api/users').set('Authorization', auth);
    expect(users.status).toBe(200);

    const payroll = await request(app).get('/api/salaries').set('Authorization', auth);
    expect(payroll.status).toBe(200);

    // Deliberately not the name: test/helpers.ts finds the shared fixture
    // business by name, so renaming it here would strand every other test
    // file's fixtures against a second business.
    const business = await request(app)
      .patch('/api/business')
      .set('Authorization', auth)
      .send({ phone: '0300-0000000' });
    expect(business.status).toBe(200);

    // Admin mode, the whole destructive surface, is requireRole('OWNER') too.
    const adminDelete = await request(app).delete('/api/admin/sales/99999999').set('Authorization', auth);
    expect(adminDelete.status).toBe(404); // reached the handler, nothing to delete
  });

  it('an employee is still refused on those same routes', async () => {
    const res = await login(staffUsername, staffPassword);
    const auth = `Bearer ${res.body.token}`;
    expect((await request(app).get('/api/users').set('Authorization', auth)).status).toBe(403);
    expect((await request(app).get('/api/salaries').set('Authorization', auth)).status).toBe(403);
  });

  /* ───────────────────── out of the owner's reach ───────────────────── */

  it('does not appear on the owner\'s Users page', async () => {
    const res = await request(app).get('/api/users').set('Authorization', ownerAuth);
    expect(res.status).toBe(200);
    expect(res.body.some((u: { username: string }) => u.username === superUsername)).toBe(false);
    // The staff the owner actually manages are still listed.
    expect(res.body.some((u: { username: string }) => u.username === staffUsername)).toBe(true);
  });

  it('but another super admin sees the whole list', async () => {
    const res = await login(superUsername, superPassword);
    const list = await request(app).get('/api/users').set('Authorization', `Bearer ${res.body.token}`);
    expect(list.body.some((u: { username: string }) => u.username === superUsername)).toBe(true);
  });

  it('refuses to let an owner create one - the escalation path', async () => {
    const res = await request(app)
      .post('/api/users')
      .set('Authorization', ownerAuth)
      .send({
        name: 'Sneaky',
        username: `esc-${uniqueSuffix()}`,
        password: 'EscalationAttempt123!',
        role: 'SUPER_ADMIN',
      });
    expect(res.status).toBe(403);
  });

  it('refuses to let an owner promote an existing user into one', async () => {
    const staff = await prisma.user.findUnique({ where: { username: staffUsername } });
    const res = await request(app)
      .patch(`/api/users/${staff!.id}`)
      .set('Authorization', ownerAuth)
      .send({ role: 'SUPER_ADMIN' });
    expect(res.status).toBe(403);

    const after = await prisma.user.findUnique({ where: { username: staffUsername } });
    expect(after!.role).toBe('EMPLOYEE');
  });

  it('refuses to let an owner edit or deactivate one', async () => {
    const res = await request(app)
      .patch(`/api/users/${superId}`)
      .set('Authorization', ownerAuth)
      .send({ isActive: false, password: 'OwnerTakeover123!' });
    expect(res.status).toBe(404);

    const after = await prisma.user.findUnique({ where: { id: superId } });
    expect(after!.isActive).toBe(true);
  });

  it('refuses to let an owner delete one from admin mode', async () => {
    const res = await request(app).delete(`/api/admin/users/${superId}`).set('Authorization', ownerAuth);
    expect(res.status).toBe(404);
    expect(await prisma.user.findUnique({ where: { id: superId } })).not.toBeNull();
  });

  it('does not get a password-recovery code, which it could never redeem', async () => {
    const res = await login(superUsername, superPassword);
    const auth = `Bearer ${res.body.token}`;
    // The recovery code is the shopkeeper's way back into their own books.
    // A super admin is re-provisioned by the script instead, so handing it a
    // password bypass would only weaken the most privileged account - and
    // /recover accepts OWNER alone, so the code could never be redeemed.
    expect((await request(app).get('/api/auth/recovery-code').set('Authorization', auth)).status).toBe(403);
    expect(
      (await request(app).post('/api/auth/recovery-code').set('Authorization', auth).send({ password: superPassword }))
        .status,
    ).toBe(403);
  });

  /* ───────────────────── nothing else moved ───────────────────── */

  it('leaves ordinary employee permissions exactly as they were', async () => {
    const res = await login(staffUsername, staffPassword);
    const auth = `Bearer ${res.body.token}`;
    // Still allowed to do the counter work.
    expect((await request(app).get('/api/products').set('Authorization', auth)).status).toBe(200);
    expect((await request(app).get('/api/sales').set('Authorization', auth)).status).toBe(200);
    // Still not allowed to rewrite history.
    expect((await request(app).delete('/api/admin/sales/1').set('Authorization', auth)).status).toBe(403);
  });
});
