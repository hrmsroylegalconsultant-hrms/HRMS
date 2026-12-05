import React from 'react';
import { ArrowRight, Bell, Briefcase, CalendarDays, Users, Wallet } from 'lucide-react';
import { api, fmtDate, fmtDateTime } from '../api';
import { useAuth } from '../context/AuthContext';
import { Avatar, card, ErrorState, PageHeader, Spinner, useAsync } from '../components/ui';
import { go, visibleApps } from '../components/Layout';
import { TodayPunch } from './Attendance';

const Panel: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className={`${card} p-4`}><h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-3">{title}</h2>{children}</section>
);

const Notifs: React.FC<{ items: any[] }> = ({ items }) => (
  <Panel title="Notifications">
    {items.length === 0 ? <p className="text-sm text-slate-500">You're all caught up.</p> : (
      <ul className="space-y-3">{items.map((n) => (
        <li key={n._id} className="flex gap-2 text-sm"><Bell className={`w-4 h-4 mt-0.5 shrink-0 ${n.read ? 'text-slate-300' : 'text-brand-500'}`} /><div><div className="font-medium text-slate-800 dark:text-slate-100">{n.title}</div><div className="text-xs text-slate-500">{n.message} · {fmtDateTime(n.at)}</div></div></li>
      ))}</ul>
    )}
  </Panel>
);

export const Dashboard: React.FC = () => {
  const { me } = useAuth();
  const { data, error, loading, reload } = useAsync(() => api('/dashboard'), [me?.user.mode, me?.user.effectiveRole]);
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return data.kind === 'employee' ? <EmployeeDashboard d={data} /> : <AdminDashboard d={data} />;
};


const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };
const BENTO = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-4 lg:auto-rows-[minmax(150px,auto)] grid-flow-dense';

const Kpi: React.FC<{ label: string; value: React.ReactNode; hint?: string; tone?: string }> = ({ label, value, hint, tone = 'text-slate-500 dark:text-slate-400' }) => (
  <div className={`${card} p-5`}>
    <div className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</div>
    <div className="mt-1 text-[28px] leading-9 font-bold tabular-nums text-slate-900 dark:text-white">{value}</div>
    {hint && <div className={`mt-1 text-xs font-medium ${tone}`}>{hint}</div>}
  </div>
);

const AdminDashboard: React.FC<{ d: any }> = ({ d }) => {
  const { me, hasModule } = useAuth();
  const leaveOn = hasModule('leave');
  const pendingReq = useAsync(() => (leaveOn ? api<any>('/leave/requests?status=pending') : Promise.resolve({ total: 0 })), [leaveOn]);
  const max = Math.max(1, ...d.byDepartment.map((x: any) => x.count));
  const active = d.byStatus.active || 0;
  const pending = pendingReq.data ? (pendingReq.data.total ?? pendingReq.data.items?.length ?? 0) : '…';
  return (
    <div className={BENTO}>
      <section className={`${card} p-6 sm:col-span-2 flex flex-col justify-between`}>
        <div className="text-xs text-slate-500">{new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        <div><div className="text-2xl font-semibold text-slate-900 dark:text-white">{greeting()}, {me?.user.name.split(' ')[0]}</div><div className="text-sm text-slate-500 mt-1">Here is your workforce at a glance.</div></div>
      </section>
      <Kpi label="Employees" value={d.total} hint={`${active} active`} tone="text-teal-700 dark:text-teal-400" />
      {leaveOn && <Kpi label="Pending approvals" value={pending} hint={pending === 0 ? 'Nothing waiting' : 'Need a decision'} tone="text-amber-700 dark:text-amber-400" />}
      <div className="sm:col-span-2"><Notifs items={d.notifications} /></div>
      {d.recentActivity.length > 0 && (
        <div className="sm:col-span-2"><Panel title="Recent activity">
          <ul className="space-y-2">{d.recentActivity.slice(0, 5).map((x: any) => (
            <li key={x.id} className="text-sm text-slate-700 dark:text-slate-200"><span className="font-medium">{x.action}</span>{x.employee && <span className="text-slate-400"> · {x.employee}</span>}</li>))}</ul>
        </Panel></div>)}
    </div>
  );
};

const Big: React.FC<{ v: React.ReactNode; hint?: string }> = ({ v, hint }) => (
  <div><div className="text-2xl font-semibold text-slate-900 dark:text-white">{v}</div>{hint && <div className="text-xs text-slate-500 mt-1">{hint}</div>}</div>
);

const nextHoliday = async () => {
  const cals = await api<any[]>('/holiday-calendars?status=active');
  const c = cals.find((x) => x.isDefault) || cals[0];
  if (!c) return null;
  const today = new Date().toISOString().slice(0, 10);
  return (await api<any>(`/holiday-calendars/${c.id}`)).holidays.find((h: any) => h.active !== false && String(h.date).slice(0, 10) >= today) || null;
};

const EmployeeSummary: React.FC = () => {
  const { hasModule } = useAuth();
  const leaveOn = hasModule('leave');
  const bal = useAsync(() => (leaveOn ? api<any>('/leave/balances') : Promise.resolve({ items: [] })), [leaveOn]);
  const hol = useAsync(nextHoliday, []);
  const req = useAsync(() => (leaveOn ? api<any>('/leave/requests?status=pending') : Promise.resolve({ total: 0 })), [leaveOn]);
  const available = bal.data ? Math.round(bal.data.items.reduce((n: number, b: any) => n + b.available, 0) * 100) / 100 : '…';
  const pending = req.data ? (req.data.total ?? req.data.items?.length ?? 0) : '…';
  return (
    <div className="grid md:grid-cols-3 gap-4">
      {leaveOn && <Panel title="Leave Balance"><Big v={available} hint="Paid leave available" /></Panel>}
      <Panel title="Upcoming Holiday"><Big v={hol.loading ? '…' : hol.data ? hol.data.name : 'NA'} hint={hol.data ? fmtDate(hol.data.date) : undefined} /></Panel>
      {leaveOn && <Panel title="Pending Requests">{pending === 0 ? <p className="text-sm text-slate-500">No pending requests</p> : <Big v={pending} hint="Awaiting approval" />}</Panel>}
    </div>
  );
};

const EmployeeDashboard: React.FC<{ d: any }> = ({ d }) => {
  const { hasModule } = useAuth();
  return (
    <div className={BENTO}>
      <section className={`${card} p-6 sm:col-span-2 flex flex-col justify-between`}>
        <div className="text-xs text-slate-500">{new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        <div><div className="text-2xl font-semibold text-slate-900 dark:text-white">{greeting()}, {String(d.name).split(' ')[0]}</div>{d.employeeId && <div className="text-sm text-slate-500 mt-1">Employee ID {d.employeeId}</div>}</div>
      </section>
      {hasModule('attendance') && <div className="sm:col-span-2"><TodayPunch /></div>}
      <div className="sm:col-span-2 lg:col-span-4"><EmployeeSummary /></div>
      <div className="sm:col-span-2"><Notifs items={d.notifications} /></div>
    </div>
  );
};

// ---------- Home: headline numbers and one tile per app ----------
const COPY: Record<string, { text: string; tint: string; ink: string }> = {
  'Employee Core': { text: 'Manage employee records, org structure and workforce data.', tint: 'from-violet-100/80 via-violet-50 to-white dark:from-violet-950/40 dark:via-slate-900 dark:to-slate-900', ink: 'text-violet-300 dark:text-violet-800' },
  Recruitment: { text: 'Requisitions, pipelines, candidates and hiring workflows.', tint: 'from-indigo-100/80 via-indigo-50 to-white dark:from-indigo-950/40 dark:via-slate-900 dark:to-slate-900', ink: 'text-indigo-300 dark:text-indigo-800' },
  Attendance: { text: 'Track attendance, regularize and view dashboards.', tint: 'from-emerald-100/70 via-emerald-50 to-white dark:from-emerald-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-emerald-300 dark:text-emerald-800' },
  Leave: { text: 'Apply, approve and manage leave requests.', tint: 'from-rose-100/70 via-rose-50 to-white dark:from-rose-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-rose-300 dark:text-rose-800' },
  Compensation: { text: 'Manage CTC, salary structures and compensation changes.', tint: 'from-amber-100/70 via-amber-50 to-white dark:from-amber-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-amber-300 dark:text-amber-800' },
  Reports: { text: 'Access workforce, payroll and statutory reports.', tint: 'from-sky-100/70 via-sky-50 to-white dark:from-sky-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-sky-300 dark:text-sky-800' },
  Payroll: { text: 'Run payroll, manage periods, and ensure statutory compliance.', tint: 'from-blue-100/70 via-blue-50 to-white dark:from-blue-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-blue-300 dark:text-blue-800' },
  Administration: { text: 'Manage system settings, day records and audit logs.', tint: 'from-purple-100/70 via-purple-50 to-white dark:from-purple-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-purple-300 dark:text-purple-800' },
  'My Space': { text: 'Your interviews, onboarding tasks and action items.', tint: 'from-fuchsia-100/60 via-violet-50 to-white dark:from-fuchsia-950/30 dark:via-slate-900 dark:to-slate-900', ink: 'text-fuchsia-300 dark:text-fuchsia-800' },
};
const SPAN: Record<string, string> = { 'Employee Core': 'lg:col-span-6', Recruitment: 'lg:col-span-6', Attendance: 'lg:col-span-3', Leave: 'lg:col-span-3', Compensation: 'lg:col-span-3', Reports: 'lg:col-span-3', Payroll: 'lg:col-span-4', Administration: 'lg:col-span-4', 'My Space': 'lg:col-span-4' };

const PAYROLL_STATUS: Record<string, [string, string]> = {
  draft: ['Draft', 'slate'], processing: ['Processing', 'amber'], calculated: ['Calculated', 'amber'], under_review: ['Under review', 'amber'], approved: ['Approved', 'sky'],
  finalized: ['Finalized', 'emerald'], locked: ['Locked', 'emerald'], failed: ['Failed', 'rose'],
};
const TONES: Record<string, string> = { slate: 'bg-slate-100 text-slate-700', amber: 'bg-amber-100 text-amber-800', sky: 'bg-sky-100 text-sky-800', emerald: 'bg-emerald-100 text-emerald-800', rose: 'bg-rose-100 text-rose-800', brand: 'bg-white/80 text-slate-700' };
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
// The one number that matters on each tile, and the things that need the person's attention. Both come from the same summary call.
type Metric = { value: string | number; caption: string; tone?: string };
const metricOf = (label: string, s: Record<string, any>, role: string): Metric | null => {
  if (label === 'Employee Core') return s.employees != null ? { value: s.employees, caption: 'active employees' } : null;
  if (label === 'Recruitment') return s.requisitionsOpen != null ? { value: s.requisitionsOpen, caption: s.requisitionsOpen === 1 ? 'open requisition' : 'open requisitions' } : null;
  if (label === 'Leave') return s.leavePending != null ? { value: s.leavePending, caption: role === 'employee' ? 'pending requests' : 'to approve', tone: s.leavePending ? 'amber' : undefined } : null;
  if (label === 'Payroll') { const p = s.payroll; if (!p) return null; const [t, tone] = PAYROLL_STATUS[p.status] || [p.status, 'slate']; return { value: t, caption: monthLabel(p.month), tone }; }
  if (label === 'My Space') return s.myTasks != null ? { value: s.myTasks, caption: s.myTasks === 1 ? 'open task' : 'open tasks', tone: s.myTasks ? 'amber' : undefined } : null;
  return null;
};
const NUM_TONE: Record<string, string> = { amber: 'text-amber-600', emerald: 'text-emerald-600', rose: 'text-rose-600', sky: 'text-sky-600', slate: 'text-slate-500' };
const attention = (s: Record<string, any>, role: string): { text: string; href: string }[] => {
  const out: { text: string; href: string }[] = [];
  if (s.leavePending && role !== 'employee') out.push({ text: `${s.leavePending} leave ${s.leavePending === 1 ? 'request' : 'requests'} to approve`, href: '#/leave-approvals' });
  if (s.requisitionsAwaiting) out.push({ text: `${s.requisitionsAwaiting} ${s.requisitionsAwaiting === 1 ? 'requisition' : 'requisitions'} awaiting approval`, href: '#/recruitment' });
  if (s.myTasks) out.push({ text: `${s.myTasks} onboarding ${s.myTasks === 1 ? 'task' : 'tasks'} assigned to you`, href: '#/onboarding-tasks' });
  if (s.payroll && !['finalized', 'locked', 'draft'].includes(s.payroll.status)) out.push({ text: `Payroll ${monthLabel(s.payroll.month)}: ${(PAYROLL_STATUS[s.payroll.status] || [s.payroll.status])[0].toLowerCase()}`, href: '#/payroll' });
  return out;
};

export const Home: React.FC = () => {
  const { me, role, can, hasModule } = useAuth();
  const sum = useAsync(() => api<any>('/dashboard/summary'), [me?.user.mode, me?.user.effectiveRole]);
  const ORDER = Object.keys(COPY);
  const apps = visibleApps(role, can, hasModule).sort((a, b) => ORDER.indexOf(a.label) - ORDER.indexOf(b.label)); // the order of the design, whatever the menu order
  const bespoke = apps.length === 9;
  const first = (me?.user.name || '').split(' ')[0];
  const todo = attention(sum.data || {}, role);
  return (
    <div className="relative rounded-3xl p-5 sm:p-8 -mt-2 overflow-hidden bg-linear-to-br from-violet-100/50 via-indigo-50/40 to-white dark:from-slate-900 dark:via-slate-900 dark:to-slate-900 border border-white/60 dark:border-slate-800">
      <div aria-hidden className="pointer-events-none absolute -top-24 -right-16 w-96 h-96 rounded-full bg-orange-200/[0.28] blur-3xl dark:hidden" />
      <div aria-hidden className="pointer-events-none absolute -top-10 right-40 w-72 h-72 rounded-full bg-violet-300/[0.21] blur-3xl dark:hidden" />
      <div className="relative space-y-6">
        <header>
          <h1 className="text-3xl font-semibold text-slate-900 dark:text-white">{greeting()}, <span className="text-brand-600">{first}</span></h1>
          <p className="text-slate-500 mt-1">{role === 'employee' ? "Here's what you can do today." : "Here's what's happening across your workforce today."}</p>
        </header>
        {me?.user.employeeId && hasModule('attendance') && <TodayPunch />}
        {todo.length > 0 && (
          <section aria-label="Needs your attention" className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 mr-1">Needs your attention</span>
            {todo.map((t) => <a key={t.text} href={t.href} className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-900 text-sm text-slate-800 dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:-translate-y-0.5 hover:shadow-[0_6px_14px_rgba(15,23,42,0.07)] transition-all"><span className="w-2 h-2 rounded-full bg-amber-500" />{t.text}</a>)}
          </section>)}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-12">
          {apps.map((a) => {
            const c = COPY[a.label] || COPY['My Space'];
            const m = metricOf(a.label, sum.data || {}, role);
            return (
              <a key={a.label} href={`#/${a.items[0].path}`} className={`group relative overflow-hidden rounded-2xl border border-white/70 dark:border-slate-800 bg-linear-to-br ${c.tint} p-6 min-h-44 flex flex-col justify-between shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:shadow-[0_8px_20px_rgba(15,23,42,0.07)] hover:-translate-y-1 transition-all duration-200 ${bespoke ? SPAN[a.label] : apps.length <= 3 ? 'lg:col-span-4' : 'lg:col-span-3'}`}>
                <div className="flex items-start justify-between gap-3">
                  <span className="w-10 h-10 rounded-xl bg-white/90 dark:bg-slate-800 text-brand-700 dark:text-brand-300 flex items-center justify-center shadow-xs"><a.icon className="w-5 h-5" /></span>
                  {m && <div className="text-right leading-tight"><div className={`text-3xl font-semibold tabular-nums ${NUM_TONE[m.tone || ''] || 'text-slate-900 dark:text-white'}`}>{m.value}</div><div className="text-xs text-slate-500 mt-0.5">{m.caption}</div></div>}
                </div>
                <div className="flex items-end justify-between gap-3 mt-4">
                  <div><div className="text-lg font-semibold text-slate-900 dark:text-white">{a.label}</div><p className="text-sm text-slate-600 dark:text-slate-400 mt-1 max-w-xs">{c.text}</p></div>
                  <span className="shrink-0 w-9 h-9 rounded-full bg-white dark:bg-slate-800 text-brand-700 flex items-center justify-center shadow-xs group-hover:bg-brand-600 group-hover:text-white transition-colors"><ArrowRight className="w-4 h-4" /></span>
                </div>
              </a>);
          })}
        </div>
      </div>
    </div>
  );
};
