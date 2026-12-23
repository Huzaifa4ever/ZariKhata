import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

/**
 * The saved session, restored on page load.
 *
 * This is the half of the fix that `session.test.ts` cannot reach. The API
 * client was always right - it clears the token on 401 and on nothing else.
 * The damage was done one layer up, where restoring the session read:
 *
 *     try { setUser(await api.me()); } catch { setToken(null); }
 *
 * which looks like tidying up and is in fact "sign the shop out whenever the
 * internet hiccups". The API restarts on every deployment, so this fired on
 * a schedule.
 */

const me = vi.fn();
vi.mock('../src/api/resources', () => ({
  me: (...args: unknown[]) => me(...args),
  login: vi.fn(),
  logout: vi.fn(),
}));

async function renderAuth() {
  const { AuthProvider, useAuth } = await import('../src/auth/AuthContext');
  function Probe() {
    const { user, loading } = useAuth();
    if (loading) return <span>loading</span>;
    return <span>{user ? `signed in as ${user.name}` : 'signed out'}</span>;
  }
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
}

describe('restoring the session on load', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    me.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('keeps the token when the server cannot be reached', async () => {
    const { setToken, getToken, ApiError } = await import('../src/api/client');
    setToken('a-saved-token');
    me.mockRejectedValue(new ApiError(0, 'No connection to the server.'));

    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed out')).toBeInTheDocument(), { timeout: 8000 });

    // The session is intact. Reloading once the connection returns signs them
    // in with no password. Before the fix this was null.
    expect(getToken()).toBe('a-saved-token');
  }, 15000);

  it('keeps the token through a 502 while the API restarts', async () => {
    const { setToken, getToken, ApiError } = await import('../src/api/client');
    setToken('a-saved-token');
    me.mockRejectedValue(new ApiError(502, 'Cannot reach the server right now.'));

    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed out')).toBeInTheDocument(), { timeout: 8000 });

    expect(getToken()).toBe('a-saved-token');
  }, 15000);

  it('retries, and signs in when the server comes back', async () => {
    const { setToken, ApiError } = await import('../src/api/client');
    setToken('a-saved-token');
    // Down for the first attempt, up for the second - a deployment, exactly.
    me.mockRejectedValueOnce(new ApiError(0, 'No connection to the server.'))
      .mockResolvedValue({ id: 1, name: 'Shop Owner', username: 'owner', role: 'OWNER' });

    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed in as Shop Owner')).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(me).toHaveBeenCalledTimes(2);
  }, 15000);

  it('still gives up the token when the server rejects it', async () => {
    const { setToken, getToken, ApiError } = await import('../src/api/client');
    setToken('a-stale-token');
    me.mockRejectedValue(new ApiError(401, 'Session expired'));

    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed out')).toBeInTheDocument(), { timeout: 8000 });

    // A genuinely dead session must not linger. (The client clears it; what
    // matters is that the retry loop does not keep a rejected token alive.)
    expect(getToken()).toBeNull();
    // and it does not retry a definite answer
    expect(me).toHaveBeenCalledTimes(1);
  }, 15000);

  it('signs straight in when the server is fine', async () => {
    const { setToken } = await import('../src/api/client');
    setToken('a-saved-token');
    me.mockResolvedValue({ id: 1, name: 'Shop Owner', username: 'owner', role: 'OWNER' });

    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed in as Shop Owner')).toBeInTheDocument());
    expect(me).toHaveBeenCalledTimes(1);
  });

  it('does not call the server at all with no saved token', async () => {
    await renderAuth();
    await waitFor(() => expect(screen.getByText('signed out')).toBeInTheDocument());
    expect(me).not.toHaveBeenCalled();
  });
});
