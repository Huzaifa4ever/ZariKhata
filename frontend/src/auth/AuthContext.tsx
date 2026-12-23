import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import * as api from '../api/resources';
import { ApiError, getToken, setToken, SESSION_EXPIRED_EVENT } from '../api/client';
import type { User } from '../api/types';

interface AuthState {
  user: User | null;
  loading: boolean;
  /** Set when the session died on its own rather than by signing out. */
  expired: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [expired, setExpired] = useState(false);

  // The session can end mid-shift. Rather than leaving every screen stuck on
  // "could not load", drop to the login form and say why.
  useEffect(() => {
    function onExpired() {
      setUser((current) => {
        if (current) setExpired(true);
        return null;
      });
    }
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    let cancelled = false;

    /**
     * Restore the signed-in user from the saved token.
     *
     * The token is thrown away only when the server actually rejects it. It
     * used to be discarded on *any* failure, which meant a dropped connection
     * or a 502 while the API restarted signed the shop out and made them type
     * the password again - and the API restarts on every deployment. A session
     * that survives a bad minute of internet is the whole point of having one.
     *
     * A transient failure is retried briefly instead. A 401 is the one answer
     * that really does end the session, and the token is dropped for it here
     * as well as in the client.
     */
    async function restore() {
      if (!getToken()) {
        setLoading(false);
        return;
      }

      const delays = [0, 1000, 3000];
      for (let attempt = 0; attempt < delays.length; attempt += 1) {
        if (delays[attempt] > 0) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
        if (cancelled) return;

        try {
          const me = await api.me();
          if (!cancelled) {
            setUser(me);
            setLoading(false);
          }
          return;
        } catch (err) {
          // Status 0 is a network-level failure; 5xx is the server having a
          // bad moment. Neither says anything about whether the token is good.
          const transient = err instanceof ApiError && (err.status === 0 || err.status >= 500);
          if (!transient) {
            // A definite answer. If the server rejected the token, drop it
            // here as well as in the client - relying on another module's
            // side effect to end a session is how a stale token survives a
            // refactor nobody connected to this file.
            if (err instanceof ApiError && err.status === 401) setToken(null);
            break;
          }
        }
      }

      // Out of retries, or the server gave a definite answer. Either way the
      // token is left alone unless the server rejected it, so a reload once
      // the connection is back signs them straight in.
      if (!cancelled) setLoading(false);
    }

    restore();
    return () => {
      cancelled = true;
    };
  }, []);

  async function login(username: string, password: string) {
    const result = await api.login(username, password);
    setToken(result.token);
    setUser(result.user);
    setExpired(false);
  }

  async function logout() {
    try {
      await api.logout();
    } catch {
      // Even if the network call fails, clear local state so the UI doesn't get stuck.
    }
    setToken(null);
    setUser(null);
    setExpired(false);
  }

  return <AuthContext.Provider value={{ user, loading, expired, login, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
