import React, { useEffect, useState } from 'react';
import { ArrowRight, Eye, EyeOff, Lock, Mail, Moon, Sun } from 'lucide-react';
import { api, ApiError } from '../api';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { useTenant } from '../context/TenantContext';
import { btnPrimary, card, Field, inputCls } from '../components/ui';

const AUTH_VIDEO = 'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260809_012548_ef22562c-c0ae-4816-ad9d-f8922af4e6a7.mp4';
const iconInput = 'w-full pl-10 pr-3 py-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-900/60 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 outline-none transition focus:border-brand-500 focus:ring-4 focus:ring-brand-500/15';

// Split screen: a looping video brand panel (gradient behind it if the video cannot load) beside the form. Shared by sign in, forgot and reset.
const Shell: React.FC<{ title: string; subtitle: string; children: React.ReactNode }> = ({ title, subtitle, children }) => {
  const { theme, toggleTheme } = useTheme();
  const tenant = useTenant();
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4 sm:p-6">
      <style>{`@keyframes auth-rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}.auth-rise{animation:auth-rise .5s cubic-bezier(.22,1,.36,1) both}@media (prefers-reduced-motion:reduce){.auth-rise{animation:none}}`}</style>
      <button onClick={toggleTheme} className="absolute top-4 right-4 z-10 p-2 rounded-lg text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer" aria-label="Toggle theme">
        {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
      </button>
      <div className={`${card} auth-rise w-full max-w-5xl overflow-hidden grid lg:grid-cols-5 shadow-xl`}>
        <aside className="lg:col-span-3 relative min-h-[12rem] lg:min-h-[36rem] text-white overflow-hidden bg-gradient-to-br from-brand-700 via-brand-900 to-slate-950">
          <video className="absolute inset-0 w-full h-full object-cover opacity-70 motion-reduce:hidden" src={AUTH_VIDEO} autoPlay muted loop playsInline preload="metadata" aria-hidden="true" />
          <div className="absolute inset-0 bg-gradient-to-t from-slate-950/85 via-slate-950/40 to-slate-950/20" />
          <div className="relative h-full p-6 lg:p-10 flex flex-col justify-between gap-6">
            <div className="flex items-center gap-2.5"><span className="w-10 h-10 rounded-xl bg-white/15 backdrop-blur ring-1 ring-white/25 font-bold flex items-center justify-center">{tenant?.code?.[0] || 'R'}</span><div className="text-sm font-semibold">{tenant?.name || 'Roy Legal Consultants'}</div></div>
            <div>
              <h1 className="text-2xl lg:text-4xl font-semibold tracking-tight leading-tight">People, Time, Payroll<br />all in one place.</h1>
            </div>
          </div>
        </aside>
        <div className="lg:col-span-2 p-6 sm:p-8 lg:p-10 flex flex-col justify-center">
          <div className="w-full max-w-sm mx-auto">
            <h2 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">{title}</h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 mb-5">{subtitle}</p>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
};

const Alert: React.FC<{ kind?: 'error' | 'ok'; children: React.ReactNode }> = ({ kind = 'error', children }) => (
  <div role="alert" className={`mb-3 p-3 rounded-lg text-xs border ${kind === 'error' ? 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300' : 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300'}`}>{children}</div>
);

export const LoginPage: React.FC = () => {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try { await login(email, password); location.hash = '#/dashboard'; } catch (err) { setError(err instanceof ApiError ? err.message : 'Sign in failed'); } finally { setBusy(false); }
  };
  return (
    <Shell title="Welcome back" subtitle="Sign in with your work email and password.">
      {error && <Alert>{error}</Alert>}
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Field label="Email"><div className="relative"><Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" /><input type="email" autoComplete="username" className={iconInput} value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></div></Field>
        <Field label="Password"><div className="relative"><Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" /><input type={show ? 'text' : 'password'} autoComplete="current-password" className={`${iconInput} pr-11`} value={password} onChange={(e) => setPassword(e.target.value)} required /><button type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide password' : 'Show password'} className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer">{show ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}</button></div></Field>
        <button className={`${btnPrimary} w-full justify-center py-3 rounded-xl`} disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}<ArrowRight className="w-4 h-4" /></button>
      </form>
      <a href="#/forgot" className="block text-center text-xs text-brand-600 dark:text-brand-400 hover:underline mt-4">Forgot password?</a>
    </Shell>
  );
};

export const ForgotPage: React.FC = () => {
  const [email, setEmail] = useState('');
  const [done, setDone] = useState<{ message: string; devResetToken?: string } | null>(null);
  const [error, setError] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError('');
    try { setDone(await api('/auth/forgot', 'POST', { email })); } catch (err) { setError(err instanceof ApiError ? err.message : 'Request failed'); }
  };
  return (
    <Shell title="Forgot password" subtitle="Enter your email and we'll send a reset link.">
      {error && <Alert>{error}</Alert>}
      {done ? (
        <>
          <Alert kind="ok">{done.message}</Alert>
          {done.devResetToken && <a className="block text-xs text-amber-600 dark:text-amber-400 underline mb-3" href={`#/reset?token=${done.devResetToken}`}>Development only (no email service configured): open reset link</a>}
        </>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          <Field label="Email"><input type="email" className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
          <button className={`${btnPrimary} w-full`} disabled={!email}>Send reset link</button>
        </form>
      )}
      <a href="#/login" className="block text-center text-xs text-brand-600 dark:text-brand-400 hover:underline mt-4">Back to sign in</a>
    </Shell>
  );
};

export const ResetPage: React.FC<{ token: string }> = ({ token }) => {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [ok, setOk] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError('');
    if (password !== confirm) return setError('Passwords do not match');
    try { await api('/auth/reset', 'POST', { token, password }); setOk(true); } catch (err) { setError(err instanceof ApiError ? (err.fields?.password || err.message) : 'Reset failed'); }
  };
  return (
    <Shell title="Reset password" subtitle="Choose a new password: 8+ characters with a letter and a number.">
      {error && <Alert>{error}</Alert>}
      {ok ? <Alert kind="ok">Password updated. You can now sign in.</Alert> : (
        <form onSubmit={submit} className="space-y-3">
          <Field label="New password"><input type="password" autoComplete="new-password" className={inputCls} value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
          <Field label="Confirm password"><input type="password" autoComplete="new-password" className={inputCls} value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></Field>
          <button className={`${btnPrimary} w-full`} disabled={!password || !confirm}>Update password</button>
        </form>
      )}
      <a href="#/login" className="block text-center text-xs text-brand-600 dark:text-brand-400 hover:underline mt-4">Back to sign in</a>
    </Shell>
  );
};

export const TwoFactorPage: React.FC = () => {
  const { me, verify2fa, logout } = useAuth();
  const enrolled = !!me?.user.totpEnabled;
  const [setup, setSetup] = useState<{ secret: string; qrDataUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (enrolled) return;
    let active = true;
    api<{ secret: string; qrDataUrl: string }>('/auth/2fa/setup', 'POST')
      .then((res) => { if (active) setSetup(res); })
      .catch((err) => { if (active) setError(err instanceof ApiError ? err.message : 'Could not start 2FA setup'); });
    return () => { active = false; };
  }, [enrolled]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await verify2fa(code);
      location.hash = '#/dashboard';
    } catch (err) {
      setError(err instanceof ApiError ? (err.fields?.code || err.message) : 'Verification failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell
      title={enrolled ? 'Two-factor authentication' : 'Set up two-factor authentication'}
      subtitle={enrolled
        ? `Enter the 6-digit code from your authenticator app for ${me?.user.email}.`
        : `Scan this QR code with Google Authenticator, Microsoft Authenticator, or Authy for ${me?.user.email}.`}
    >
      {error && <Alert>{error}</Alert>}
      {!enrolled && (
        <div className="mb-4 p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/60 flex flex-col items-center gap-3">
          {setup ? (
            <>
              <img src={setup.qrDataUrl} alt="Authenticator QR code" className="w-40 h-40 rounded-lg bg-white p-1" />
              <div className="text-center">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">Manual setup key</div>
                <code className="text-xs font-mono text-slate-800 dark:text-slate-200 select-all break-all">{setup.secret}</code>
              </div>
            </>
          ) : (
            <div className="text-xs text-slate-500 py-8">Generating authenticator key…</div>
          )}
        </div>
      )}
      <form onSubmit={submit} className="space-y-3" noValidate>
        <Field label="6-digit authenticator code">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            maxLength={6}
            className={`${inputCls} text-center tracking-[0.35em] font-mono text-base`}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            required
            autoFocus
          />
        </Field>
        <button className={`${btnPrimary} w-full justify-center py-3 rounded-xl`} disabled={busy || code.length !== 6 || (!enrolled && !setup)}>
          {busy ? 'Verifying…' : enrolled ? 'Verify & continue' : 'Enable 2FA & continue'}<ArrowRight className="w-4 h-4" />
        </button>
      </form>
      <button type="button" onClick={logout} className="block w-full text-center text-xs text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 hover:underline mt-4 cursor-pointer">Sign out</button>
    </Shell>
  );
};

export const ChangePasswordPage: React.FC = () => {
  const { me, changePassword, logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword !== confirm) return setError('Passwords do not match');
    setBusy(true);
    try {
      await changePassword(currentPassword, newPassword);
      location.hash = '#/dashboard';
    } catch (err) {
      setError(err instanceof ApiError ? (err.fields?.currentPassword || err.fields?.newPassword || err.message) : 'Password update failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Set your new password" subtitle={`Signed in as ${me?.user.email}. Please replace your temporary password to continue.`}>
      {error && <Alert>{error}</Alert>}
      <form onSubmit={submit} className="space-y-3" noValidate>
        <Field label="Current (temporary) password"><input type="password" autoComplete="current-password" className={inputCls} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required autoFocus /></Field>
        <Field label="New password" hint="At least 9 characters with an uppercase letter, a lowercase letter, and a symbol."><input type="password" autoComplete="new-password" className={inputCls} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required /></Field>
        <Field label="Confirm new password"><input type="password" autoComplete="new-password" className={inputCls} value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></Field>
        <button className={`${btnPrimary} w-full justify-center py-3 rounded-xl`} disabled={busy || !currentPassword || !newPassword || !confirm}>
          {busy ? 'Updating password…' : 'Set new password'}<ArrowRight className="w-4 h-4" />
        </button>
      </form>
      <button type="button" onClick={logout} className="block w-full text-center text-xs text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 hover:underline mt-4 cursor-pointer">Sign out</button>
    </Shell>
  );
};
