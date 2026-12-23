import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * A saved session must survive a bad minute of internet.
 *
 * The app discarded the saved token whenever the "who am I" call failed, for
 * any reason at all. A dropped connection did it. So did a 502 while the API
 * restarted - which happens on every single deployment. The shop would come
 * back to a login screen with no explanation, having done nothing wrong, and
 * on a rural connection that is several times a day.
 *
 * A token is only bad when the server says it is bad. These tests pin that
 * distinction, because the failing behaviour looked perfectly reasonable in
 * code: `catch { setToken(null) }` reads like tidying up.
 */

const ME = '/api/users/me';

describe('restoring a session when the network misbehaves', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Drive apiRequest directly - the rule under test lives in how it reports failure. */
  async function callMe(response: () => Promise<Response> | Promise<never>) {
    const { apiRequest, setToken, ApiError } = await import('../src/api/client');
    setToken('a-saved-token');
    vi.stubGlobal('fetch', vi.fn(response));
    try {
      await apiRequest(ME);
      return { error: null as InstanceType<typeof ApiError> | null };
    } catch (err) {
      return { error: err as InstanceType<typeof ApiError> };
    }
  }

  it('keeps the token when there is no connection at all', async () => {
    const { getToken } = await import('../src/api/client');
    const { error } = await callMe(() => Promise.reject(new TypeError('Failed to fetch')));

    expect(error?.status).toBe(0);
    // The session is still here. Reloading once the internet is back signs
    // them straight in, with no password.
    expect(getToken()).toBe('a-saved-token');
  });

  it('keeps the token through a 502 while the API restarts', async () => {
    const { getToken } = await import('../src/api/client');
    const { error } = await callMe(() => Promise.resolve(new Response('', { status: 502 })));

    expect(error?.status).toBe(502);
    expect(getToken()).toBe('a-saved-token');
  });

  it('keeps the token when the server is briefly broken', async () => {
    const { getToken } = await import('../src/api/client');
    await callMe(() => Promise.resolve(new Response('', { status: 500 })));
    expect(getToken()).toBe('a-saved-token');
  });

  it('throws the token away when the server actually rejects it', async () => {
    const { getToken } = await import('../src/api/client');
    const { error } = await callMe(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Session expired' }), { status: 401 })),
    );

    expect(error?.status).toBe(401);
    // This is the one case where the session really is gone.
    expect(getToken()).toBeNull();
  });

  it('tells the user it is the connection, not their password', async () => {
    const { error } = await callMe(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(error?.message).toMatch(/connection/i);
    expect(error?.message).not.toMatch(/sign in|password/i);
  });

  it('keeps a failed sign-in attempt from clearing an existing session', async () => {
    // A wrong password on the login form is a 401, but it must not be treated
    // as "the saved session expired" - that is a different token entirely.
    const { apiRequest, setToken, getToken } = await import('../src/api/client');
    setToken('a-saved-token');
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'Invalid credentials' }), { status: 401 })),
    ));

    await expect(apiRequest('/api/auth/login', { method: 'POST', body: {} })).rejects.toThrow();
    expect(getToken()).toBe('a-saved-token');
  });
});
