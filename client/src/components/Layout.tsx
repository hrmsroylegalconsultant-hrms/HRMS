import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Mail, KeyRound, FileText, Link2, PlugZap, Unlink, Upload, Bell, CalendarCheck, CalendarClock, CalendarPlus, CalendarRange, ClipboardList, Scale, SlidersHorizontal, Lock, Repeat, Briefcase, Building2, CalendarDays, ChevronDown, ChevronRight, Clock, Cog, FileBarChart, Grid3x3, IdCard, LayoutDashboard, LogOut, MapPin, Menu,
  Moon, Network, BarChart3, GitBranch, Pin, PinOff, ScrollText, Search, Settings, ShieldAlert, ShieldCheck, Sun, Tags, UserCog, UserRound, Users, Wallet, Layers, X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { api, ROLE_LABEL } from '../api';
import { Avatar } from './ui';

export const go = (path: string) => { location.hash = '#/' + path.replace(/^\//, ''); };

interface Item { path: string; label: string; icon: React.ElementType; roles?: string[]; perm?: string; module?: string }
interface Group { label: string; icon?: React.ElementType; items: Item[]; roles?: string[]; module?: string }

const ADMIN = ['super_admin', 'hr_admin'];
const NAV: (Item | Group)[] = [
  { path: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { label: 'Employee Core', icon: Users, roles: ['super_admin', 'hr_admin', 'manager'], items: [
    { path: 'employees', label: 'Employees', icon: Users },
  ] },
  { label: 'Recruitment', icon: Briefcase, roles: ['super_admin', 'hr_admin', 'manager', 'hiring_manager', 'recruiter'], items: [
    { path: 'recruitment', label: 'Requisitions', icon: Briefcase, perm: 'recruitmentView', module: 'recruitment' },
    { path: 'jobs', label: 'Job Openings', icon: ClipboardList, perm: 'recruitmentView', module: 'recruitment' },
    { path: 'candidates', label: 'Candidates', icon: Users, perm: 'recruitmentCandidates', module: 'recruitment' },
    { path: 'interviews', label: 'Interviews', icon: CalendarCheck, perm: 'interviewManage', module: 'recruitment' },
    { path: 'offers', label: 'Offers', icon: FileText, perm: 'offerManage', module: 'recruitment' },
    { path: 'onboarding', label: 'Onboarding', icon: ClipboardList, perm: 'onboardingView', module: 'onboarding' },
  ] },
  { path: 'leave-approvals', label: 'Approvals', icon: CalendarCheck, roles: ['super_admin', 'hr_admin', 'manager'], module: 'leave' },
  { path: 'my-interviews', label: 'My Interviews', icon: CalendarCheck, module: 'recruitment' },
  { path: 'onboarding-tasks', label: 'Onboarding Tasks', icon: ClipboardList, module: 'onboarding' },
  { label: 'Attendance', icon: Clock, module: 'attendance', items: [
    { path: 'attendance-dashboard', label: 'Attendance Dashboard', icon: Clock, roles: ['super_admin', 'hr_admin', 'manager'] },
    { path: 'my-attendance', label: 'My Attendance', icon: Clock },
    { path: 'regularization', label: 'Regularization', icon: Clock },
    { path: 'shift-calendar', label: 'Shift Calendar', icon: CalendarClock },
    { path: 'shift-assignment', label: 'Shift Assignment', icon: Repeat, perm: 'shiftManagement' },
  ] },
  { label: 'Leave', icon: CalendarDays, module: 'leave', items: [
    { path: 'leave-calendar', label: 'Leave Calendar', icon: CalendarRange },
    { path: 'holiday-calendar', label: 'Holiday Calendar', icon: CalendarDays },
    { path: 'leave-balance', label: 'Leave Balance', icon: Scale },
    { path: 'leave-manage', label: 'Manage Balances', icon: SlidersHorizontal, perm: 'leaveManage' },
  ] },
  { label: 'Compensation', icon: Wallet, module: 'payroll', items: [ // everyone sees their own CTC and payslips; the setup and assignment screens are Super Admin only
    { path: 'my-ctc', label: 'My CTC', icon: Wallet },
    { path: 'my-payslips', label: 'My Payslips', icon: FileText },
    { path: 'ctc-assignment', label: 'CTC Assignment', icon: Users, roles: ['super_admin'], perm: 'ctcAssign' },
    { path: 'calculation-preview', label: 'Calculation Preview', icon: Grid3x3, roles: ['super_admin'], perm: 'ctcCalculate' },
  ] },
  { path: 'separation', label: 'Separation', icon: LogOut },
  { path: 'my-fnf', label: 'My FnF', icon: LogOut, roles: ['employee'], module: 'payroll' },
  { label: 'Payroll', icon: Wallet, roles: ['super_admin'], module: 'payroll', items: [
    { path: 'payroll', label: 'Payroll Dashboard', icon: Grid3x3, perm: 'payrollView' },
    { path: 'payroll-periods', label: 'Payroll Periods', icon: CalendarRange, perm: 'payrollView' },
    { path: 'payroll-process', label: 'Process Payroll', icon: Cog, perm: 'payrollView' },
    { path: 'payroll-inputs', label: 'Payroll Inputs', icon: Upload, perm: 'payrollView' },
    { path: 'payroll-control', label: 'Payroll Control', icon: ShieldCheck, perm: 'payrollControl' },
    { path: 'year-end', label: 'Year-End Closure', icon: CalendarRange, perm: 'yearEnd' },
    { path: 'employee-tax', label: 'Employee Tax Information', icon: Users, perm: 'employeeTax' },
    { path: 'fnf', label: 'Full & Final Settlement', icon: LogOut, perm: 'fnfManage' },
    { path: 'payroll-history', label: 'Payroll History', icon: ScrollText, perm: 'payrollView' },
    { path: 'payroll-reports', label: 'Payroll Reports', icon: FileBarChart, perm: 'payrollView' },
  ] },
  { label: 'Reports', icon: FileBarChart, roles: ['super_admin', 'hr_admin', 'manager'], items: [
    { path: 'reports-dashboard', label: 'Reports Dashboard', icon: FileBarChart },
    { path: 'muster-roll', label: 'Muster Roll', icon: Grid3x3, module: 'attendance' },
    { path: 'scheduled-reports', label: 'Scheduled Reports', icon: CalendarClock, perm: 'reportSchedule' },
  ] },
  { label: 'Administration', icon: Settings, roles: ['super_admin', 'hr_admin', 'manager'], items: [
    { path: 'day-records', label: 'Day Records', icon: CalendarDays, roles: ['super_admin'] },
    { path: 'audit-logs', label: 'Audit Logs', icon: ScrollText, roles: ADMIN },
    { path: 'system-settings', label: 'System Settings', icon: Settings, roles: ADMIN },
  ] },
];
// Every setup screen, grouped. They live behind System Settings so the menu on the left stays short; the routes and permissions are unchanged.
export const SETTINGS: { label: string; icon: React.ElementType; hint: string; items: Item[] }[] = [
  { label: 'Organization', icon: Network, hint: 'Structure, users and approvals', items: [
    { path: 'departments', label: 'Departments', icon: Building2, perm: 'departments' },
    { path: 'sub-departments', label: 'Sub-departments', icon: Building2, perm: 'departments' },
    { path: 'designations', label: 'Designations', icon: Briefcase, perm: 'designations' },
    { path: 'job-levels', label: 'Job Levels', icon: BarChart3, perm: 'jobLevels' },
    { path: 'business-units', label: 'Business Units', icon: Layers, perm: 'businessUnits' },
    { path: 'locations', label: 'Locations', icon: MapPin, perm: 'locations' },
    { path: 'employee-types', label: 'Employee Types', icon: Tags, perm: 'employeeTypes' },
    { path: 'hierarchy', label: 'Reporting Hierarchy', icon: Network, perm: 'orgStructure' },
    { path: 'org-settings', label: 'Organization Settings', icon: Building2, roles: ADMIN },
    { path: 'users', label: 'Users', icon: UserCog, roles: ['super_admin'] },
    { path: 'approval-workflows', label: 'Approval Workflows', icon: GitBranch, perm: 'approvalWorkflows' },
  ] },
  { label: 'Attendance & Shifts', icon: Clock, hint: 'Rules, shifts and locks', items: [
    { path: 'attendance-config', label: 'Attendance Configuration', icon: Cog, perm: 'attendanceConfig', module: 'attendance' },
    { path: 'shifts', label: 'Shifts', icon: Clock, perm: 'shiftManagement', module: 'attendance' },
    { path: 'attendance-lock', label: 'Attendance Lock', icon: Lock, perm: 'attendanceLock', module: 'attendance' },
  ] },
  { label: 'Integrations', icon: PlugZap, hint: 'Attendance devices, imports and sync logs', items: [
    { path: 'website-feed', label: 'Website Job Feed', icon: Briefcase, perm: 'hiringConfig', module: 'recruitment' },
    { path: 'integrations', label: 'Integrations', icon: PlugZap, perm: 'attendanceIntegration', module: 'attendance' },
    { path: 'integration-logs', label: 'Integration Logs', icon: ScrollText, perm: 'attendanceIntegration', module: 'attendance' },
    { path: 'employee-mapping', label: 'Employee Mapping', icon: Link2, perm: 'attendanceIntegration', module: 'attendance' },
    { path: 'unmapped-records', label: 'Unmapped Records', icon: Unlink, perm: 'attendanceIntegration', module: 'attendance' },
    { path: 'import-attendance', label: 'Import Attendance', icon: Upload, perm: 'attendanceIntegration', module: 'attendance' },
  ] },
  { label: 'Import Center', icon: Upload, hint: 'Employees, org structure, attendance, leave, CTC, bulk activation', items: [
    { path: 'import-center', label: 'Import Center', icon: Upload, perm: 'importCenter' },
  ] },
  { label: 'Separation', icon: LogOut, hint: 'Exit reasons, approval flow and workflows', items: [
    { path: 'separation-reasons', label: 'Separation Reasons', icon: Tags, perm: 'separationConfig' },
    { path: 'separation-flow', label: 'Separation Approval Flow', icon: GitBranch, perm: 'separationConfig' },
    { path: 'separation-workflows', label: 'Separation Workflows', icon: Layers, perm: 'separationConfig' },
  ] },
  { label: 'Leave', icon: CalendarDays, hint: 'Leave types and policies', items: [
    { path: 'leave-config', label: 'Leave Configuration', icon: Cog, perm: 'leaveConfig', module: 'leave' },
    { path: 'leave-policies', label: 'Leave Policies', icon: ScrollText, perm: 'leavePolicy', module: 'leave' },
  ] },
  { label: 'Compensation & Payroll', icon: Wallet, hint: 'CTC, wages and statutory rules', items: [
    { path: 'ctc-components', label: 'CTC Components', icon: Layers, perm: 'ctcConfig', module: 'payroll' },
    { path: 'minimum-wage', label: 'Minimum Wage', icon: Scale, perm: 'ctcConfig', module: 'payroll' },
    { path: 'formula-builder', label: 'Formula Builder', icon: Cog, perm: 'ctcConfig', module: 'payroll' },
    { path: 'payroll-config', label: 'Payroll Configuration', icon: Cog, perm: 'payrollConfig', module: 'payroll' },
    { path: 'statutory-config', label: 'Statutory Configuration', icon: Scale, perm: 'statutoryConfig', module: 'payroll' },
  ] },
  { label: 'Dashboard & Notifications', icon: Bell, hint: 'Workforce overview and alerts', items: [
    { path: 'overview', label: 'Workforce Overview', icon: LayoutDashboard },
    { path: 'notifications', label: 'Notifications', icon: Bell },
  ] },
  { label: 'Email & Notifications', icon: Mail, hint: 'Outgoing mail server', items: [
    { path: 'email-settings', label: 'Email Settings', icon: Mail, roles: ['super_admin'], perm: 'systemSettings' },
  ] },
  { label: 'Security & Access', icon: ShieldCheck, hint: 'Passwords, sessions and lockout', items: [
    { path: 'security-settings', label: 'Password & Sign-in Rules', icon: KeyRound, roles: ['super_admin'], perm: 'systemSettings' },
  ] },
  { label: 'Recruitment & Onboarding', icon: Briefcase, hint: 'Forms, pipelines and templates', items: [
    { path: 'hiring-config', label: 'Hiring Configuration', icon: SlidersHorizontal, perm: 'hiringConfig', module: 'recruitment' },
    { path: 'onboarding-setup', label: 'Onboarding Setup', icon: SlidersHorizontal, perm: 'onboardingManage', module: 'onboarding' },
  ] },
];
const SETTINGS_PATHS = SETTINGS.flatMap((g) => g.items.map((i) => i.path));
export const settingsSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// Shown above any setup screen: back to the area it belongs to (its tiles), and to System Settings
export const SettingsBack: React.FC<{ route: string }> = ({ route }) => {
  const { role } = useAuth();
  const g = !ADMIN.includes(role) ? undefined : SETTINGS.find((x) => x.items.some((i) => i.path === route));
  if (!g) return null;
  return (
    <nav aria-label="Settings" className="mb-4 flex flex-wrap items-center gap-2 text-sm">
      <a href={`#/system-settings/${settingsSlug(g.label)}`} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"><ArrowLeft className="w-4 h-4" />Back to {g.label}</a>
      <a href="#/system-settings" className="text-slate-500 hover:underline">All settings</a>
    </nav>
  );
};
const isGroup = (x: Item | Group): x is Group => 'items' in x;
// The home screen shows each group as an app tile; everything personal that sat loose in the menu becomes "My Space".
export const APPS: Group[] = [
  ...NAV.filter(isGroup),
  { label: 'My Space', icon: UserRound, items: [
    { path: 'overview', label: 'Overview', icon: LayoutDashboard, roles: ['manager', 'employee', 'hiring_manager', 'recruiter'] },
    { path: 'notifications', label: 'Notifications', icon: Bell, roles: ['manager', 'employee', 'hiring_manager', 'recruiter'] },
    ...NAV.filter((x): x is Item => !isGroup(x) && x.path !== 'dashboard'),
  ] },
];
export const itemAllowed = (role: string, can: (p: string) => boolean, it: { roles?: string[]; perm?: string; module?: string }, hasModule: (m: string) => boolean = () => true) => (!it.roles || it.roles.includes(role)) && (!it.perm || can(it.perm)) && (!it.module || hasModule(it.module));
export const visibleApps = (role: string, can: (p: string) => boolean, hasModule: (m: string) => boolean = () => true) => APPS
  .filter((a) => (!a.module || hasModule(a.module)))
  .map((a) => ({ ...a, items: a.items.filter((i) => itemAllowed(role, can, i, hasModule)) }))
  .filter((a) => a.items.length && (!a.roles || a.roles.includes(role)));
// The app a screen belongs to. Setup screens live under System Settings, which belongs to Administration.
export const appOf = (route: string) => APPS.find((a) => a.items.some((i) => i.path === route)) || (SETTINGS_PATHS.includes(route) ? APPS.find((a) => a.label === 'Administration') : undefined);

// The open app's submenu, along the top. Home shows only the app tiles, so there is nothing here on Home.
export const AppBar: React.FC<{ route: string }> = ({ route }) => {
  const { role, can, hasModule } = useAuth();
  const app = visibleApps(role, can, hasModule).find((a) => a.label === appOf(route)?.label);
  if (!app) return null;
  return (
    <nav aria-label={app.label} className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 lg:px-8">
      <div className="max-w-7xl mx-auto flex items-center gap-1 overflow-x-auto py-2">
        <span className="flex items-center gap-2 pr-3 mr-2 border-r border-slate-200 dark:border-slate-800 text-sm font-semibold text-slate-900 dark:text-white shrink-0"><app.icon className="w-4 h-4 text-brand-600" />{app.label}</span>
        {app.items.map((i) => (
          <a key={i.path} href={`#/${i.path}`} aria-current={route === i.path ? 'page' : undefined}
            className={`shrink-0 px-3 py-1.5 rounded-lg text-sm transition-colors ${route === i.path ? 'bg-brand-600 text-white font-medium' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'}`}>{i.label}</a>))}
      </div>
    </nav>
  );
};

export const ModeBanner: React.FC = () => {
  const { me, setMode } = useAuth();
  if (me?.user.role !== 'super_admin' || me.user.mode !== 'employee') return null;
  return (
    <div className="bg-amber-500 text-slate-950 px-4 py-2 text-sm flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2"><ShieldAlert className="w-4 h-4" /><span>You are in <strong>Employee Mode</strong>. You see exactly what a regular employee sees.</span></span>
      <button onClick={() => setMode('admin')} className="flex items-center gap-1.5 px-3 py-1 bg-slate-950 hover:bg-slate-800 text-white rounded text-xs font-semibold cursor-pointer">
        <ArrowLeft className="w-3.5 h-3.5" />Return to Admin Mode
      </button>
    </div>
  );
};

// The bell: unread dot, the latest alerts, mark all read, and a link to the full list
const Bell_: React.FC = () => {
  const [items, setItems] = useState<{ _id: string; title: string; message: string; read: boolean; at: string }[]>([]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const load = () => api<typeof items>('/notifications').then(setItems).catch(() => {});
  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const unread = items.filter((n) => !n.read).length;
  const readAll = async () => { await api('/notifications/read-all', 'POST', {}).catch(() => {}); load(); };
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => { setOpen(!open); if (!open) load(); }} className="relative p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-haspopup="true" aria-expanded={open} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}>
        <Bell className="w-5 h-5" />{unread > 0 && <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold flex items-center justify-center ring-2 ring-white dark:ring-slate-900">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 mt-2 w-80 max-w-[90vw] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg z-50">
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 dark:border-slate-800"><span className="text-sm font-semibold text-slate-900 dark:text-white">Notifications{unread > 0 ? ` (${unread})` : ''}</span>{unread > 0 && <button onClick={readAll} className="text-xs text-brand-600 cursor-pointer">Mark all read</button>}</div>
          <ul className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {!items.length ? <li className="px-4 py-6 text-sm text-slate-500 text-center">You're all caught up.</li> : items.slice(0, 8).map((n) => (
              <li key={n._id} className="px-4 py-3 flex gap-2"><span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${n.read ? 'bg-transparent' : 'bg-brand-600'}`} /><div className="min-w-0"><div className="text-sm font-medium text-slate-800 dark:text-slate-100">{n.title}</div><div className="text-xs text-slate-500 line-clamp-2">{n.message}</div><div className="text-[11px] text-slate-400 mt-0.5">{new Date(n.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div></div></li>))}
          </ul>
          <a href="#/notifications" onClick={() => setOpen(false)} className="block text-center text-sm text-brand-600 py-2.5 border-t border-slate-100 dark:border-slate-800">View all</a>
        </div>)}
    </div>
  );
};

export const Navbar: React.FC = () => {
  const { me, role, logout, setMode } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const canSearch = role !== 'employee';
  const u = me!.user;

  useEffect(() => {
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setMenu(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const item = 'w-full flex items-center gap-2 px-3 py-2 text-sm text-left text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer';
  const nav = (p: string) => { setMenu(false); go(p); };
  return (
    <header className="h-16 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center gap-3 px-4 sm:px-6 lg:px-8">
      <a href="#/dashboard" className="flex items-center gap-2.5 min-w-0 mr-2" aria-label="Home">
        {me?.org.logo ? <img src={me.org.logo} alt="" className="w-8 h-8 rounded-lg object-contain shrink-0" /> : <span className="w-8 h-8 rounded-lg bg-brand-600 flex items-center justify-center font-bold text-white shrink-0">{me?.org.name?.[0]}</span>}
        <span className="hidden sm:block min-w-0"><span className="block font-semibold text-sm text-slate-900 dark:text-white truncate">{me?.org.name}</span><span className="block text-[11px] text-slate-500">Home</span></span>
      </a>
      {canSearch && (
        <form className="relative flex-1 max-w-md" onSubmit={(e) => { e.preventDefault(); go('employees' + (q ? `?q=${encodeURIComponent(q)}` : '')); setQ(''); }} role="search">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search employees by ID, name or email" aria-label="Search employees"
            className="w-full pl-9 pr-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-hidden focus:ring-2 focus:ring-brand-500" />
        </form>
      )}
      <div className="hidden sm:block flex-1" />
      <Bell_ />
      <button onClick={toggleTheme} className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}>
        {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
      </button>
      <div className="relative" ref={ref}>
        <button onClick={() => setMenu(!menu)} className="flex items-center gap-2 p-1 pr-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-haspopup="menu" aria-expanded={menu}>
          <Avatar name={u.name} src={u.avatar} size={32} />
          <span className="hidden sm:block text-left leading-tight">
            <span className="block text-sm font-medium text-slate-900 dark:text-white">{u.name}</span>
            <span className="block text-[11px] text-slate-500 dark:text-slate-400">{ROLE_LABEL[u.role]}{u.role === 'super_admin' && ` · ${u.mode === 'admin' ? 'Admin' : 'Employee'} Mode`}</span>
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
        </button>
        {menu && (
          <div role="menu" className="absolute right-0 mt-2 w-60 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg py-1 z-50">
            <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-800">
              <div className="text-sm font-medium text-slate-900 dark:text-white truncate">{u.name}</div>
              <div className="text-xs text-slate-500 truncate">{u.email}</div>
            </div>
            {u.role === 'super_admin' && (
              <>
                <button role="menuitem" className={item} onClick={() => { setMenu(false); setMode('admin'); }}><ShieldAlert className="w-4 h-4" />Admin Mode{u.mode === 'admin' && <span className="ml-auto text-xs text-emerald-600">Active</span>}</button>
                <button role="menuitem" className={item} onClick={() => { setMenu(false); setMode('employee'); }}><UserRound className="w-4 h-4" />Employee Mode{u.mode === 'employee' && <span className="ml-auto text-xs text-emerald-600">Active</span>}</button>
              </>
            )}
            <button role="menuitem" className={item} onClick={() => nav(u.employeeCode ? `employees/${u.employeeCode}` : 'dashboard')}><IdCard className="w-4 h-4" />My Profile</button>
            {u.role === 'super_admin' && u.mode === 'admin' && <button role="menuitem" className={item} onClick={() => nav('org-settings')}><Building2 className="w-4 h-4" />Organization Settings</button>}
            <button role="menuitem" className={`${item} border-t border-slate-100 dark:border-slate-800`} onClick={logout}><LogOut className="w-4 h-4" />Logout</button>
          </div>
        )}
      </div>
    </header>
  );
};
