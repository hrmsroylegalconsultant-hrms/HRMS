const mongoose = require('mongoose');
const { Session, User, AuditLog, PlatformAuditLog } = require('./models');
const scope = require('./tenantScope');
const { hash } = require('./crypto');

class HttpError extends Error {
  constructor(status, message, fields) { super(message); this.status = status; this.fields = fields; }
}
const bad = (fields) => new HttpError(400, 'Validation failed', fields);

const COOKIE = 'sid';
const SESSION_MS = 8 * 60 * 60 * 1000;
const cookieOpts = () => ({ httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: SESSION_MS, path: '/' });

const readCookie = (req, name) => {
  const m = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
};

// Platform-level audit trail (cross-tenant attempts, unauthorized platform access, platform admin actions). Never throws into a request;
// callers pass short fixed strings, never passwords or tokens.
const platformAudit = (action, { admin, actor, detail, targetOrgId, sourceOrgId } = {}) =>
  scope.system(() => PlatformAuditLog.create({ adminId: admin?._id, actor: admin?.name || actor, action, detail, targetOrgId, sourceOrgId })).catch(() => {});

// Loads the session + user for the organization resolved from the hostname (req.tenant, set by resolveTenant).
// The session, the user and the hostname must all name the same organization; anything else is refused and recorded.
// Effective role is "employee" while a Super Admin is in Employee Mode. The real role never changes; only what the server lets them do does.
const auth = async (req, _res, next) => {
  if (req.tenant?.kind !== 'tenant') throw new HttpError(403, 'Missing organization context');
  const hostOrg = String(req.tenant.org._id);
  const sid = readCookie(req, COOKIE);
  // looked up across organizations on purpose, so a cookie from another tenant is refused (403) and logged rather than just "not found"
  const [session, user] = sid ? await scope.system(async () => {
    const s = await Session.findOne({ tokenHash: hash(sid) });
    return [s, s && (await User.findById(s.userId))];
  }) : [];
  if (!user || user.status !== 'active') {
    if (session) await scope.system(() => session.deleteOne());
    throw new HttpError(401, 'Please sign in');
  }
  if (String(user.organizationId) !== hostOrg || String(session.organizationId) !== hostOrg) {
    await platformAudit('Cross-Tenant Access Attempt', { actor: user.email, detail: 'session used on a different organization host', targetOrgId: req.tenant.org._id, sourceOrgId: user.organizationId });
    throw new HttpError(403, 'You do not have access to this organization');
  }
  const path = `${req.baseUrl}${req.path}`;
  const mfaRequired = !session.mfaVerified && (process.env.NODE_ENV !== 'test' || user.totpEnabled || process.env.TEST_ENFORCE_2FA === '1');
  if (mfaRequired) {
    if (!['/api/auth/me', '/api/auth/logout', '/api/auth/entitlements', '/api/auth/2fa/setup', '/api/auth/2fa/verify'].includes(path)) {
      throw new HttpError(403, 'Two-factor authentication is required');
    }
  } else if (user.mustChangePassword && !['/api/auth/me', '/api/auth/logout', '/api/auth/change-password', '/api/auth/entitlements'].includes(path)) {
    throw new HttpError(403, 'You must change your temporary password before continuing');
  }
  req.user = user; req.session = session; req.org = user.organizationId;
  req.realRole = user.role;
  req.role = user.role === 'super_admin' && session.mode === 'employee' ? 'employee' : user.role;
  next();
};

const allow = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.role)) throw new HttpError(403, 'You do not have permission to do this');
  next();
};

// Permission -> roles. Super Admin holds all; HR Admin holds the HR configuration areas; Manager/Employee none.
const HR = ['super_admin', 'hr_admin'];
const PERMISSIONS = Object.fromEntries(['orgStructure', 'departments', 'designations', 'jobLevels', 'businessUnits', 'locations', 'employeeTypes',
  'holidayCalendar', 'attendanceConfig', 'leaveConfig', 'approvalWorkflows'].map((p) => [p, HR]));
for (const p of ['shiftManagement', 'attendanceManage', 'attendanceLock']) PERMISSIONS[p] = HR; // Phase 5: shifts, manual attendance operations, attendance lock
for (const p of ['leavePolicy', 'leaveManage']) PERMISSIONS[p] = HR; // Phase 6: policies; balances, accrual, carry forward, adjustments, encashment
PERMISSIONS.attendanceIntegration = HR; // Phase 7: integrations, employee mapping, unmapped records, sync logs, manual import
PERMISSIONS.reportSchedule = HR; // Phase 8: scheduled reports
PERMISSIONS.musterLock = HR; // Phase 8: lock / unlock a month's Muster Roll
PERMISSIONS.ctcConfig = ['super_admin']; // creating salary structures: CTC components, formulas, PF configuration, minimum-wage rules
PERMISSIONS.ctcAssign = ['super_admin']; // assigning a salary structure to an employee
PERMISSIONS.ctcCalculate = ['super_admin']; // running the calculation. Every other role may only see the CTC assigned to them
// Payroll Phase 1: Super Admin only. A read-only HR Admin permission can be added later by listing 'hr_admin' under payrollView alone.
PERMISSIONS.payrollView = ['super_admin'];
PERMISSIONS.payrollManage = ['super_admin']; // create, process, recalculate, adjust, review, approve, finalize, reopen, cancel, reports
// Payroll Phase 2: statutory rules (ESI, Professional Tax, TDS, LWF; PF stays under ctcConfig) and employee tax information. Super Admin only, checked on the server.
PERMISSIONS.statutoryConfig = ['super_admin'];
PERMISSIONS.employeeTax = ['super_admin'];
PERMISSIONS.payrollConfig = ['super_admin']; // Payroll Phase 6: Payroll Configuration & Rules Center. Super Admin only, checked on the server
PERMISSIONS.payrollControl = ['super_admin']; // Payroll Phase 8: control dashboard, reconciliation, exceptions, comparison, reports. Super Admin only, checked on the server
PERMISSIONS.yearEnd = ['super_admin']; // Payroll Phase 10: year-end reconciliation, tax records, adjustments, closure, reopening and the restricted tax reports. Super Admin only, checked on the server
PERMISSIONS.fnfManage = ['super_admin']; // Payroll Phase 5: full and final settlement. Super Admin only, checked on the server
// Recruitment Phase 1. Hiring Managers and Recruiters are further limited to their own requisitions/candidates in routes/recruitment.js.
PERMISSIONS.recruitmentView = [...HR, 'hiring_manager', 'recruiter', 'manager']; // requisitions and approvals (managers: only ones they must approve)
PERMISSIONS.recruitmentCandidates = [...HR, 'hiring_manager', 'recruiter']; // candidate database and pipeline (read)
PERMISSIONS.requisitionCreate = [...HR, 'hiring_manager'];
PERMISSIONS.recruitmentManage = [...HR, 'recruiter']; // publish, screening questions, move candidates between stages
// Recruitment Phase 2. Interviewers need no permission: they reach only the interviews they are assigned to. Approvers are named on the approval rows.
PERMISSIONS.interviewManage = [...HR, 'recruiter']; // rounds, scheduling, consolidated feedback, selection decisions
PERMISSIONS.offerManage = [...HR, 'recruiter']; // offer templates, drafting, revising, submitting for approval, withdrawing
PERMISSIONS.offerSend = HR; // only these can dispatch an approved offer
// Recruitment Phase 3. Recruiters see onboarding progress only; forms, documents and sensitive values are HR's.
PERMISSIONS.onboardingView = [...HR, 'recruiter']; // dashboard, statuses, readiness
PERMISSIONS.onboardingManage = HR; // forms, documents, verification, policies, task templates, welcome guides
PERMISSIONS.onboardingSensitive = HR; // reveal Aadhaar / PAN / bank details (audited)
// Recruitment Phase 4. The configuration centre and the Day-1 conversion are HR's; the salary assignment inside a conversion still needs ctcAssign (Super Admin).
PERMISSIONS.hiringConfig = HR;
PERMISSIONS.systemSettings = ['super_admin']; // outgoing mail server and other system-wide settings
PERMISSIONS.onboardingConvert = HR;
PERMISSIONS.employeeExport = HR;
PERMISSIONS.separationConfig = HR; // separation reasons and custom separation workflows
PERMISSIONS.importCenter = HR; // bulk imports; each import type narrows this further (see importCenter.js)
PERMISSIONS.dayRecordDelete = ['super_admin']; // bulk attendance deletion
PERMISSIONS.sensitiveExport = ['super_admin']; // Aadhaar/PAN in exports: a separate, narrower permission
const can = (perm) => (req, _res, next) => {
  if (!PERMISSIONS[perm].includes(req.role)) throw new HttpError(403, 'You do not have permission to do this');
  next();
};
const permissionsFor = (role) => Object.keys(PERMISSIONS).filter((p) => PERMISSIONS[p].includes(role));

// Audit entries never take free-form values from callers: detail is short, built from field names.
const audit = (req, action, { employee, detail, user, reason, payrollMonth } = {}) => AuditLog.create({
  organizationId: req.org || user?.organizationId,
  userId: (user || req.user)?._id, userName: (user || req.user)?.name,
  employeeId: employee?._id, employeeCode: employee?.employeeId,
  employeeName: employee ? `${employee.firstName} ${employee.lastName}` : undefined,
  action, detail, reason: reason ? String(reason).slice(0, 300) : undefined, payrollMonth,
});

// People who have left lose their login at once; their employee record and history stay.
const onLeaving = async (e) => {
  const ids = (await User.find({ employeeId: e._id, isPrimary: { $ne: true } }).select('_id').lean()).map((u) => u._id);
  await User.updateMany({ _id: { $in: ids } }, { status: 'inactive' });
  await Session.deleteMany({ userId: { $in: ids } });
};
const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const paging = (q, max = 100) => {
  const limit = Math.min(Math.max(parseInt(q.limit) || 10, 1), max);
  const page = Math.max(parseInt(q.page) || 1, 1);
  return { limit, page, skip: (page - 1) * limit };
};

module.exports = { platformAudit, HttpError, bad, COOKIE, SESSION_MS, cookieOpts, readCookie, auth, allow, can, permissionsFor, PERMISSIONS, audit, onLeaving, isId, esc, paging };
