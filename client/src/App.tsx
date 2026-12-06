import React, { useEffect, useState } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { TenantInfo, TenantProvider } from './context/TenantContext';
import { api } from './api';
import { PlatformApp } from './pages/Platform';
import { ThemeProvider } from './context/ThemeContext';
import { ComingSoon, ErrorState, Spinner, UiProvider } from './components/ui';
import { AppBar, ModeBanner, Navbar, SettingsBack } from './components/Layout';
import { AgentAssistant } from './components/AgentAssistant';
import { ChangePasswordPage, ForgotPage, LoginPage, ResetPage, TwoFactorPage } from './pages/AuthPages';
import { Dashboard, Home } from './pages/Dashboards';
import { EmployeeList } from './pages/Employees';
import { EmployeeForm } from './pages/EmployeeForm';
import { EmployeeProfile } from './pages/EmployeeProfile';
import { ImportEmployees } from './pages/ImportEmployees';
import { AuditLogs, NotificationsPage, OrgSettings, UsersPage } from './pages/Admin';
import { HierarchyPage, MASTER_KINDS, MasterPage } from './pages/Masters';
import { HolidayCalendarPage } from './pages/Holidays';
import { DayRecordsPage } from './pages/DayRecords';
import { AttendanceDashboardPage, MyAttendancePage, RegularizationPage } from './pages/Attendance';
import { AttendanceConfigPage, LeaveConfigPage, WorkflowsPage } from './pages/Rules';
import { ShiftsPage } from './pages/Shifts';
import { ShiftAssignmentPage } from './pages/ShiftAssignment';
import { ShiftCalendarPage } from './pages/ShiftCalendar';
import { AttendanceLockPage } from './pages/AttendanceLock';
import { LeaveApprovalsPage, LeaveBalancePage, LeaveCalendarPage } from './pages/Leave';
import { LeaveManagePage, LeavePoliciesPage } from './pages/LeaveAdmin';
import { SeparationPage } from './pages/Separation';
import { SeparationSettingsPage } from './pages/SeparationSettings';
import { ImportCenterPage } from './pages/ImportCenter';
import { MusterRollPage } from './pages/Muster';
import { ReportPage, ReportsDashboardPage } from './pages/Reports';
import { ScheduledReportsPage } from './pages/ScheduledReports';
import { CalculationPreviewPage, CtcAssignmentPage, MyCtcPage, CtcComponentsPage, FormulaBuilderPage, MinimumWagePage } from './pages/Compensation';
import { StatutoryConfigPage, EmployeeTaxPage } from './pages/Statutory';
import { PayrollConfigPage } from './pages/PayrollConfig';
import { PayrollControlPage } from './pages/PayrollControl';
import { YearEndPage } from './pages/YearEnd';
import { PayrollInputsPage } from './pages/PayrollInputs';
import { PayrollDashboardPage, PayrollHistoryPage, PayrollPeriodsPage, PayrollProcessPage, PayrollReportsPage } from './pages/Payroll';
import { FnfCasePage, FnfPage, MyFnfPage } from './pages/Fnf';
import { CareersApp } from './pages/Careers';
import { CandidatesPage, RequisitionsPage } from './pages/Recruitment';
import { ApplicationPage, JobsPage } from './pages/Jobs';
import { InterviewsPage } from './pages/Interviews';
import { OffersPage } from './pages/Offers';
import { OnboardingDashboardPage, OnboardingSetupPage, OnboardingTasksPage } from './pages/Onboarding';
import { HiringConfigPage } from './pages/HiringConfig';
import { MyPayslipsPage } from './pages/MyPayslips';
import { SystemSettingsPage } from './pages/SystemSettings';
import { EmailSettingsPage } from './pages/EmailSettings';
import { SecuritySettingsPage } from './pages/SecuritySettings';
import { WebsiteFeedPage } from './pages/WebsiteFeed';
import { EmployeeMappingPage, ImportAttendancePage, IntegrationLogsPage, IntegrationsPage, UnmappedRecordsPage } from './pages/Integrations';

const useHash = () => {
  const read = () => location.hash.replace(/^#\/?/, '');
  const [h, setH] = useState(read);
  useEffect(() => { const f = () => setH(read()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return h;
};

const SOON: Record<string, string> = {
  payroll: 'Payroll',
};
// Routes the server will refuse for a given effective role; mirrored here only to avoid dead-end screens
const PERM_ROUTES: Record<string, string> = { hierarchy: 'orgStructure', 'attendance-config': 'attendanceConfig', 'leave-config': 'leaveConfig', 'approval-workflows': 'approvalWorkflows', shifts: 'shiftManagement', 'shift-assignment': 'shiftManagement', 'attendance-lock': 'attendanceLock', 'leave-policies': 'leavePolicy', 'leave-manage': 'leaveManage',
  integrations: 'attendanceIntegration', 'integration-logs': 'attendanceIntegration', 'employee-mapping': 'attendanceIntegration', 'unmapped-records': 'attendanceIntegration', 'import-attendance': 'attendanceIntegration', 'scheduled-reports': 'reportSchedule',
  'ctc-components': 'ctcConfig', 'minimum-wage': 'ctcConfig', 'formula-builder': 'ctcConfig', 'calculation-preview': 'ctcCalculate', 'ctc-assignment': 'ctcAssign',
  onboarding: 'onboardingView', 'onboarding-setup': 'onboardingManage', 'hiring-config': 'hiringConfig', 'email-settings': 'systemSettings', 'security-settings': 'systemSettings', 'website-feed': 'hiringConfig', interviews: 'interviewManage', offers: 'offerManage', recruitment: 'recruitmentView', jobs: 'recruitmentView', application: 'recruitmentCandidates', candidates: 'recruitmentCandidates', payroll: 'payrollView', 'payroll-periods': 'payrollView', 'payroll-process': 'payrollView', 'payroll-inputs': 'payrollView', 'payroll-history': 'payrollView', 'payroll-reports': 'payrollView', 'payroll-config': 'payrollConfig', 'payroll-control': 'payrollControl', 'year-end': 'yearEnd', 'statutory-config': 'statutoryConfig', 'employee-tax': 'employeeTax', fnf: 'fnfManage', 'import-center': 'importCenter', 'separation-reasons': 'separationConfig', 'separation-flow': 'separationConfig', 'separation-workflows': 'separationConfig' };
const ADMIN_ONLY = ['org-settings', 'audit-logs', 'employees/new', 'employees/import', 'system-settings'];
const NO_EMPLOYEE = ['employees', 'attendance-dashboard', 'leave-approvals', 'reports-dashboard', 'muster-roll', 'scheduled-reports', 'users', 'org-settings', 'day-records', 'approval-workflows', 'audit-logs', 'system-settings', 'ctc-components', 'minimum-wage', 'formula-builder', 'calculation-preview', 'ctc-assignment', 'payroll', 'payroll-periods', 'payroll-process', 'payroll-inputs', 'payroll-history', 'payroll-reports', 'payroll-config', 'payroll-control', 'year-end', 'statutory-config', 'employee-tax', 'fnf'];
const MODULE_ROUTES: Record<string, string> = {
  'attendance-dashboard': 'attendance', 'my-attendance': 'attendance', regularization: 'attendance', 'shift-calendar': 'attendance', 'shift-assignment': 'attendance', 'attendance-config': 'attendance', shifts: 'attendance', 'attendance-lock': 'attendance', integrations: 'attendance', 'integration-logs': 'attendance', 'employee-mapping': 'attendance', 'unmapped-records': 'attendance', 'import-attendance': 'attendance', 'muster-roll': 'attendance',
  'leave-approvals': 'leave', 'leave-calendar': 'leave', 'leave-balance': 'leave', 'leave-manage': 'leave', 'leave-config': 'leave', 'leave-policies': 'leave',
  'my-ctc': 'payroll', 'my-payslips': 'payroll', 'ctc-assignment': 'payroll', 'calculation-preview': 'payroll', 'ctc-components': 'payroll', 'minimum-wage': 'payroll', 'formula-builder': 'payroll', payroll: 'payroll', 'payroll-periods': 'payroll', 'payroll-process': 'payroll', 'payroll-inputs': 'payroll', 'payroll-history': 'payroll', 'payroll-reports': 'payroll', 'payroll-config': 'payroll', 'payroll-control': 'payroll', 'year-end': 'payroll', 'statutory-config': 'payroll', 'employee-tax': 'payroll', fnf: 'payroll', 'my-fnf': 'payroll',
  recruitment: 'recruitment', jobs: 'recruitment', application: 'recruitment', candidates: 'recruitment', interviews: 'recruitment', 'my-interviews': 'recruitment', offers: 'recruitment', 'hiring-config': 'recruitment', 'website-feed': 'recruitment',
  onboarding: 'onboarding', 'onboarding-setup': 'onboarding', 'onboarding-tasks': 'onboarding',
};

const Shell: React.FC = () => {
  const { me, role, can, hasModule } = useAuth();
  const hash = useHash();
  const [path, query = ''] = hash.split('?');
  const seg = path.split('/').filter(Boolean);
  const key = seg[0] || 'dashboard';
  const route = seg[0] === 'employees' ? 'employees' : key === 'report' ? 'reports-dashboard' : key === 'application' ? 'jobs' : key;

  let page: React.ReactNode;
  const moduleBlocked = !!(MODULE_ROUTES[key] && !hasModule(MODULE_ROUTES[key]));
  const denied = (['super_admin', 'hr_admin'].includes(role) ? [] : ADMIN_ONLY).includes(path.replace(/\/$/, '') || key) || (role === 'employee' && NO_EMPLOYEE.includes(path.replace(/\/$/, ''))) || (role !== 'super_admin' && (key === 'users' || key === 'day-records')) || (MASTER_KINDS[key] ? !can(MASTER_KINDS[key].perm) : PERM_ROUTES[key] ? !can(PERM_ROUTES[key]) : false);
  if (moduleBlocked) page = <ErrorState error="This module is currently unavailable for your organization. Contact your administrator." />;
  else if (denied) page = <ErrorState error="You do not have access to this page." />;
  else if (key === 'dashboard') page = <Home />;
  else if (key === 'overview') page = <Dashboard />;
  else if (key === 'employees' && seg[1] === 'new') page = <EmployeeForm />;
  else if (key === 'employees' && seg[1] === 'import') page = <ImportEmployees />;
  else if (key === 'employees' && seg[1] && seg[2] === 'edit') page = <EmployeeForm key={seg[1]} code={seg[1]} />;
  else if (key === 'employees' && seg[1]) page = <EmployeeProfile key={seg[1]} code={seg[1]} />;
  else if (key === 'employees') page = <EmployeeList initialQ={new URLSearchParams(query).get('q') || ''} />;
  else if (MASTER_KINDS[key]) page = <MasterPage key={key} route={key} />;
  else if (key === 'day-records') page = <DayRecordsPage />;
  else if (key === 'hierarchy') page = <HierarchyPage />;
  else if (key === 'holiday-calendar') page = <HolidayCalendarPage />;
  else if (key === 'attendance-config') page = <AttendanceConfigPage />;
  else if (key === 'leave-config') page = <LeaveConfigPage />;
  else if (key === 'approval-workflows') page = <WorkflowsPage />;
  else if (key === 'attendance-dashboard') page = <AttendanceDashboardPage />;
  else if (key === 'my-attendance') page = <MyAttendancePage />;
  else if (key === 'shifts') page = <ShiftsPage />;
  else if (key === 'shift-assignment') page = <ShiftAssignmentPage />;
  else if (key === 'shift-calendar') page = <ShiftCalendarPage />;
  else if (key === 'attendance-lock') page = <AttendanceLockPage />;
  else if (key === 'integrations') page = <IntegrationsPage />;
  else if (key === 'integration-logs') page = <IntegrationLogsPage key={query} initialIntegration={new URLSearchParams(query).get('integration') || ''} />;
  else if (key === 'employee-mapping') page = <EmployeeMappingPage />;
  else if (key === 'unmapped-records') page = <UnmappedRecordsPage />;
  else if (key === 'import-attendance') page = <ImportAttendancePage />;
  else if (key === 'leave-approvals') page = <LeaveApprovalsPage />;
  else if (key === 'leave-calendar') page = <LeaveCalendarPage />;
  else if (key === 'leave-balance') page = <LeaveBalancePage />;
  else if (key === 'leave-policies') page = <LeavePoliciesPage />;
  else if (key === 'leave-manage') page = <LeaveManagePage />;
  else if (key === 'ctc-components') page = <CtcComponentsPage />;
  else if (key === 'minimum-wage') page = <MinimumWagePage />;
  else if (key === 'formula-builder') page = <FormulaBuilderPage />;
  else if (key === 'calculation-preview') page = <CalculationPreviewPage />;
  else if (key === 'ctc-assignment') page = <CtcAssignmentPage />;
  else if (key === 'my-ctc') page = <MyCtcPage />;
  else if (key === 'my-payslips') page = <MyPayslipsPage />;
  else if (key === 'payroll') page = <PayrollDashboardPage />;
  else if (key === 'payroll-periods') page = <PayrollPeriodsPage />;
  else if (key === 'payroll-process') page = <PayrollProcessPage key={query} />;
  else if (key === 'payroll-inputs') page = <PayrollInputsPage />;
  else if (key === 'payroll-history') page = <PayrollHistoryPage />;
  else if (key === 'payroll-reports') page = <PayrollReportsPage />;
  else if (key === 'fnf') page = seg[1] ? <FnfCasePage key={seg[1]} id={seg[1]} /> : <FnfPage />;
  else if (key === 'my-fnf') page = <MyFnfPage />;
  else if (key === 'payroll-config') page = <PayrollConfigPage />;
  else if (key === 'payroll-control') page = <PayrollControlPage id={seg[1]} />;
  else if (key === 'year-end') page = <YearEndPage />;
  else if (key === 'statutory-config') page = <StatutoryConfigPage />;
  else if (key === 'employee-tax') page = <EmployeeTaxPage />;
  else if (key === 'recruitment') page = <RequisitionsPage id={seg[1]} />;
  else if (key === 'jobs') page = <JobsPage id={seg[1]} />;
  else if (key === 'application' && seg[1]) page = <ApplicationPage key={seg[1]} id={seg[1]} />;
  else if (key === 'onboarding') page = <OnboardingDashboardPage />;
  else if (key === 'onboarding-setup') page = <OnboardingSetupPage />;
  else if (key === 'hiring-config') page = <HiringConfigPage />;
  else if (key === 'system-settings') page = <SystemSettingsPage group={seg[1]} />;
  else if (key === 'email-settings') page = <EmailSettingsPage />;
  else if (key === 'security-settings') page = <SecuritySettingsPage />;
  else if (key === 'website-feed') page = <WebsiteFeedPage />;
  else if (key === 'onboarding-tasks') page = <OnboardingTasksPage />;
  else if (key === 'interviews') page = <InterviewsPage />;
  else if (key === 'my-interviews') page = <InterviewsPage mine />;
  else if (key === 'offers') page = <OffersPage />;
  else if (key === 'candidates') page = <CandidatesPage />;
  else if (key === 'separation') page = <SeparationPage />;
  else if (key === 'separation-reasons') page = <SeparationSettingsPage tab="reasons" />;
  else if (key === 'separation-flow') page = <SeparationSettingsPage tab="flow" />;
  else if (key === 'separation-workflows') page = <SeparationSettingsPage tab="workflows" />;
  else if (key === 'import-center') page = <ImportCenterPage />;
  else if (key === 'regularization') page = <RegularizationPage key={query} initialDate={new URLSearchParams(query).get('date') || undefined} />;
  else if (key === 'users') page = <UsersPage />;
  else if (key === 'org-settings') page = <OrgSettings />;
  else if (key === 'audit-logs') page = <AuditLogs />;
  else if (key === 'notifications') page = <NotificationsPage />;
  else if (key === 'reports-dashboard') page = <ReportsDashboardPage />;
  else if (key === 'report' && seg[1]) page = <ReportPage key={`${seg[1]}?${query}`} id={seg[1]} initial={query} />;
  else if (key === 'muster-roll') page = <MusterRollPage />;
  else if (key === 'scheduled-reports') page = <ScheduledReportsPage />;
  else if (SOON[key]) page = <ComingSoon title={SOON[key]} />;
  else page = <Home />;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      <ModeBanner />
      <Navbar />
      <AppBar route={route} />
      <main className="flex-1"><div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto" key={`${me!.user.mode}`}><SettingsBack route={route} />{page}</div></main>
      <AgentAssistant />
    </div>
  );
};

const Gate: React.FC = () => {
  const { me, loading } = useAuth();
  const hash = useHash();
  if (loading) return <div className="min-h-screen bg-slate-50 dark:bg-slate-950"><Spinner /></div>;
  if (!me) {
    const [path, query = ''] = hash.split('?');
    if (path === 'forgot') return <ForgotPage />;
    if (path === 'reset') return <ResetPage token={new URLSearchParams(query).get('token') || ''} />;
    return <LoginPage />;
  }
  if (me.user.mfaRequired) return <TwoFactorPage />;
  if (me.user.mustChangePassword) return <ChangePasswordPage />;
  return <Shell />;
};

type Resolved = { kind: 'platform' } | ({ kind: 'tenant' } & TenantInfo);

// The first thing every tab does: ask the server which organization this hostname belongs to. Nothing else loads until that is known.
export default function App() {
  const [t, setT] = useState<Resolved | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<Resolved>('/tenant').then((r) => { if (r.kind === 'tenant') document.title = `${r.name} - HRMS`; setT(r); }, (e) => setError(e instanceof Error ? e.message : 'Something went wrong')); }, []);
  return (
    <ThemeProvider>
      <UiProvider>
        {error ? <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4"><ErrorState error={error} /></div>
          : !t ? <div className="min-h-screen bg-slate-50 dark:bg-slate-950"><Spinner /></div>
          : t.kind === 'platform' ? <PlatformApp />
          : location.hostname.startsWith('careers.') || location.pathname === '/careers' || location.pathname.startsWith('/careers/') ? <TenantProvider tenant={t}><CareersApp /></TenantProvider> // public career site: no staff sign-in
          : <TenantProvider tenant={t}><AuthProvider><Gate /></AuthProvider></TenantProvider>}
      </UiProvider>
    </ThemeProvider>
  );
}
