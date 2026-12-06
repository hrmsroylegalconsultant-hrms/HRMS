export class ApiError extends Error {
  constructor(public status: number, message: string, public fields?: Record<string, string>) {
    super(message);
  }
}

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch('/api' + path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/') && !path.startsWith('/platform/auth/') && path !== '/tenant') window.dispatchEvent(new Event('session-expired'));
    if (res.status === 403 && data?.fields?.code === 'MODULE_DISABLED') window.dispatchEvent(new Event('entitlements-changed'));
    throw new ApiError(res.status, data.error || 'Something went wrong', data.fields);
  }
  return data as T;
}

export const qs = (o: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  Object.entries(o).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, String(v)));
  const s = p.toString();
  return s ? '?' + s : '';
};

export const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export const fmtDateTime = (d?: string | null) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const isoDate = (d?: string | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

// Files travel as base64 inside JSON; the server checks the real type and size
export const readFile = (f: File, maxMb = 5) => new Promise<{ name: string; data: string }>((resolve, reject) => {
  if (f.size > maxMb * 1024 * 1024) return reject(new Error(`File must be ${maxMb} MB or smaller`));
  const r = new FileReader();
  r.onload = () => resolve({ name: f.name, data: String(r.result).split(',')[1] || '' });
  r.onerror = () => reject(new Error('Could not read that file'));
  r.readAsDataURL(f);
});
export const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export const ROLE_LABEL: Record<string, string> = { super_admin: 'Super Admin', hr_admin: 'HR Admin', manager: 'Manager', employee: 'Employee', hiring_manager: 'Hiring Manager', recruiter: 'Recruiter' };
export const STATUS_LABEL: Record<string, string> = { active: 'Active', probation: 'Probation', notice_period: 'Notice Period', on_hold: 'On Hold', resigned: 'Resigned', terminated: 'Terminated', inactive: 'Inactive' };

export interface Me {
  user: { id: string; name: string; email: string; role: string; effectiveRole: string; mode: 'admin' | 'employee'; isPrimary: boolean; lastLoginAt?: string; mustChangePassword?: boolean; mfaRequired?: boolean; totpEnabled?: boolean; employeeId?: string; employeeCode?: string; avatar?: string };
  org: { name: string; code: string; subdomain?: string; country: string; currency: string; timezone: string; logo?: string };
  permissions: string[];
  entitlements?: Record<string, boolean>;
}

export const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Saves a file the server builds on request (report exports). Errors come back as JSON, so they are shown rather than saved.
export async function download(path: string, fallbackName: string) {
  let res: Response;
  try { res = await fetch('/api' + path, { credentials: 'same-origin' }); } catch { throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.'); }
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('session-expired'));
    const data = await res.json().catch(() => ({}));
    if (res.status === 403 && data?.fields?.code === 'MODULE_DISABLED') window.dispatchEvent(new Event('entitlements-changed'));
    throw new ApiError(res.status, data.error || 'Something went wrong', data.fields);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
