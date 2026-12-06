import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, Me } from '../api';

interface AuthCtx {
  me: Me | null;
  loading: boolean;
  isAdmin: boolean; // effective role is super_admin or hr_admin
  role: string; // effective role (what the server will let this session do)
  can: (permission: string) => boolean; // configuration permissions for the effective role
  hasModule: (moduleKey: string) => boolean; // tenant-level module entitlement
  login: (email: string, password: string) => Promise<void>;
  verify2fa: (code: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  logout: () => Promise<void>;
  setMode: (mode: 'admin' | 'employee') => Promise<void>;
  refresh: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // The last known profile (this tab only) lets the app draw at once on a reload; the server's answer replaces it a moment later, and every request is still checked server-side
  const [me, setMe] = useState<Me | null>(() => { try { return JSON.parse(sessionStorage.getItem('me') || 'null'); } catch { return null; } });
  const [loading, setLoading] = useState(() => { try { return !sessionStorage.getItem('me'); } catch { return true; } });
  useEffect(() => { try { if (me) sessionStorage.setItem('me', JSON.stringify(me)); else sessionStorage.removeItem('me'); } catch { /* storage unavailable: no instant start next time */ } }, [me]);

  const refresh = useCallback(async () => {
    try { setMe(await api<Me>('/auth/me')); } catch { setMe(null); } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    refresh();
    const expired = () => setMe(null);
    const syncEntitlements = () => {
      api<{ entitlements: Record<string, boolean> }>('/auth/entitlements')
        .then((r) => setMe((prev) => (prev ? { ...prev, entitlements: r.entitlements } : prev)))
        .catch(() => {});
    };
    window.addEventListener('session-expired', expired);
    window.addEventListener('entitlements-changed', syncEntitlements);
    window.addEventListener('focus', syncEntitlements);
    return () => {
      window.removeEventListener('session-expired', expired);
      window.removeEventListener('entitlements-changed', syncEntitlements);
      window.removeEventListener('focus', syncEntitlements);
    };
  }, [refresh]);

  const role = me?.user.effectiveRole || 'employee';
  const hasModule = useCallback((m: string) => (me?.entitlements ? me.entitlements[m] === true : true), [me?.entitlements]);
  return (
    <Ctx.Provider value={{
      me, loading, role, can: (p) => !!me?.permissions?.includes(p), hasModule, isAdmin: role === 'super_admin' || role === 'hr_admin', refresh,
      login: async (email, password) => setMe(await api<Me>('/auth/login', 'POST', { email, password })),
      verify2fa: async (code) => setMe(await api<Me>('/auth/2fa/verify', 'POST', { code })),
      changePassword: async (currentPassword, newPassword) => setMe(await api<Me>('/auth/change-password', 'POST', { currentPassword, newPassword })),
      logout: async () => { await api('/auth/logout', 'POST').catch(() => {}); setMe(null); location.hash = ''; },
      setMode: async (mode) => { setMe(await api<Me>('/auth/mode', 'PUT', { mode })); location.hash = '#/dashboard'; },
    }}>
      {children}
    </Ctx.Provider>
  );
};

export const useAuth = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth must be used within AuthProvider');
  return c;
};
