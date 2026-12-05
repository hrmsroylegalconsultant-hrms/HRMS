// Payroll Configuration & Rules Center (Phase 6): the service behind /api/payroll-config.
// It holds the payroll settings that were not configurable before (frequency and payment-date rule, cut-offs, proration basis per case, rounding, locking)
// as versioned, effective-dated documents, and it reads the configuration that already lives elsewhere (CTC components, statutory rules, minimum-wage
// rules, FnF settings, payroll settings) without copying it. It calculates nothing: payroll.js asks `effective()` which version applies to a period
// and keeps doing the calculation. Every version a payroll run used is returned by `refsOf()` and stored with the run.
const { PayrollConfiguration, PayrollRuleVersion, PayrollConfig, PayrollPeriod, StatutoryRule, PfConfig, WageRule, CtcComponent, FnfConfig, LeaveType, Employee, Notification, Organization,
  PROMETHOD, PAYROLL_CONFIG_TYPES, CLOSED_PERIOD, ACTIVE_PERIOD, FORMER } = require('./models');
const { HttpError, audit } = require('./lib');
const S = require('./statutory');

const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const day = (s) => new Date(`${s}T00:00:00.000Z`);
const addDays = (d, n) => new Date(new Date(d).getTime() + n * 864e5);
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(day(s)) && day(s).toISOString().slice(0, 10) === s;

const FREQUENCIES = ['monthly']; // the only period the application runs (payroll periods are keyed by month)
const PAYMENT_MODES = ['days_after_period_end', 'day_of_next_month'];
const ROUND_METHODS = ['nearest', 'up', 'down', 'none'];
const CUT_ACTIONS = ['allow', 'warn', 'block'];
const CUT_CATEGORIES = { attendance: 'Attendance', leave: 'Leave', overtime: 'Overtime', payrollInputs: 'Payroll inputs', salaryChanges: 'Salary changes', bonus: 'Bonus', incentives: 'Incentives', reimbursements: 'Reimbursements', arrears: 'Arrears', recoveries: 'Recoveries' };
const PRORATION_CASES = { newJoiner: 'New joiners', leaver: 'Leavers', midMonthRevision: 'Mid-month salary revisions', unpaidLeave: 'Unpaid leave' };
const LOCK_FLAGS = { lockAfterFinalization: 'Lock after finalization', lockAfterPayment: 'Lock after payment', allowReopen: 'Allow reopening', reopenReasonRequired: 'Reopening needs a reason', recalculateAfterReopen: 'Recalculate after reopening', regenerateOutputsAfterReopen: 'Regenerate outputs after reopening' };
const LABELS = { frequency: 'Payroll frequency and payment date rules', cutoffs: 'Payroll cut-offs', proration: 'Proration', rounding: 'Rounding', lock: 'Payroll lock' };

// What applies when nothing has been configured: the behaviour payroll had before this phase, so existing payroll is unchanged.
const DEFAULTS = {
  frequency: () => ({ frequency: 'monthly', paymentDateRule: { mode: 'days_after_period_end', value: 1 } }),
  cutoffs: () => Object.fromEntries(Object.keys(CUT_CATEGORIES).map((k) => [k, { offsetDays: null, action: 'allow' }])),
  proration: () => ({ newJoiner: null, leaver: null, midMonthRevision: null, unpaidLeave: null, fixedDays: null }), // null = the payroll settings' method
  rounding: () => ({ precision: 2, method: 'nearest', payrollLevel: false }),
  lock: () => ({ lockAfterFinalization: false, lockAfterPayment: false, allowReopen: true, reopenReasonRequired: true, recalculateAfterReopen: false, regenerateOutputsAfterReopen: true }),
};

const int = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
// Shapes raw input into the stored form and lists what is wrong with it. Unknown keys are dropped.
const normalize = (type, raw = {}) => {
  const errors = [], err = (field, message) => errors.push({ field, message });
  const d = DEFAULTS[type]();
  if (type === 'frequency') {
    d.frequency = raw.frequency ?? d.frequency;
    if (!FREQUENCIES.includes(d.frequency)) err('frequency', `Supported payroll frequencies: ${FREQUENCIES.join(', ')}`);
    const r = raw.paymentDateRule || d.paymentDateRule;
    d.paymentDateRule = { mode: r.mode, value: int(r.value) };
    if (!PAYMENT_MODES.includes(r.mode)) err('paymentDateRule.mode', 'Choose how the payment date is set');
    const v = d.paymentDateRule.value, max = r.mode === 'day_of_next_month' ? 28 : 60;
    if (!Number.isInteger(v) || v < (r.mode === 'day_of_next_month' ? 1 : 0) || v > max) err('paymentDateRule.value', r.mode === 'day_of_next_month' ? 'Day of the month, 1 to 28' : 'Days after the period end, 0 to 60');
  } else if (type === 'cutoffs') {
    for (const k of Object.keys(CUT_CATEGORIES)) {
      const c = raw[k] || d[k], o = int(c.offsetDays), a = c.action ?? 'allow';
      d[k] = { offsetDays: o, action: a };
      if (o !== null && (!Number.isInteger(o) || o < -31 || o > 90)) err(`${k}.offsetDays`, 'Days from the period end, -31 to 90 (blank = use the payroll calendar date)');
      if (!CUT_ACTIONS.includes(a)) err(`${k}.action`, 'Choose allow, warn or block');
    }
  } else if (type === 'proration') {
    for (const k of Object.keys(PRORATION_CASES)) { const v = raw[k] === '' ? null : raw[k] ?? null; d[k] = v; if (v !== null && !PROMETHOD.includes(v)) err(k, `Choose one of: ${PROMETHOD.join(', ')}`); }
    d.fixedDays = int(raw.fixedDays);
    const usesFixed = Object.keys(PRORATION_CASES).some((k) => d[k] === 'fixed_days');
    if (usesFixed && !(Number.isInteger(d.fixedDays) && d.fixedDays >= 1 && d.fixedDays <= 31)) err('fixedDays', 'A fixed-days basis needs the number of days (1 to 31)');
    if (!usesFixed && d.fixedDays !== null && !(Number.isInteger(d.fixedDays) && d.fixedDays >= 1 && d.fixedDays <= 31)) err('fixedDays', 'Whole number, 1 to 31');
  } else if (type === 'rounding') {
    d.precision = int(raw.precision ?? d.precision); d.method = raw.method ?? d.method; d.payrollLevel = !!raw.payrollLevel;
    if (!(Number.isInteger(d.precision) && d.precision >= 0 && d.precision <= 4)) err('precision', 'Decimal places, 0 to 4');
    if (!ROUND_METHODS.includes(d.method)) err('method', `Choose one of: ${ROUND_METHODS.join(', ')}`);
  } else if (type === 'lock') {
    for (const k of Object.keys(LOCK_FLAGS)) { if (raw[k] !== undefined && typeof raw[k] !== 'boolean') err(k, 'Must be true or false'); else d[k] = raw[k] ?? d[k]; }
  }
  return { data: d, errors };
};

// ---------------------------------------------------------------------------------------------
// Resolution: which version applies on a date. Nothing configured = the built-in default (version 0).
// ---------------------------------------------------------------------------------------------
const applicable = (orgId, type, asOf) => PayrollConfiguration.findOne({ organizationId: orgId, configurationType: type, status: { $in: ['active', 'superseded'] }, effectiveFrom: { $lte: asOf }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: asOf } }] }).sort({ effectiveFrom: -1 }).lean();
const resolve = async (orgId, type, asOf) => {
  const d = await applicable(orgId, type, asOf);
  return d ? { type, id: d._id, version: d.version, data: { ...DEFAULTS[type](), ...d.data }, effectiveFrom: ymd(d.effectiveFrom), configured: true } : { type, id: null, version: 0, data: DEFAULTS[type](), effectiveFrom: null, configured: false };
};

// The settings payroll runs a period with: the existing payroll settings (cfg) overlaid with the versions effective on the period's first day.
const effective = async (orgId, period, cfg) => {
  const asOf = period?.startDate ? new Date(period.startDate) : new Date();
  const [frequency, cutoffs, proration, rounding, lock] = await Promise.all(PAYROLL_CONFIG_TYPES.map((t) => resolve(orgId, t, asOf)));
  const p = proration.data;
  const out = { ...cfg, proration: p.newJoiner || p.leaver || p.midMonthRevision || p.unpaidLeave ? { newJoiner: p.newJoiner, leaver: p.leaver, midMonthRevision: p.midMonthRevision, unpaidLeave: p.unpaidLeave } : null,
    rounding: rounding.data, lock: lock.data };
  if (p.fixedDays) out.fixedDays = p.fixedDays;
  out.versions = { frequency, cutoffs, proration, rounding, lock };
  return out;
};
const refsOf = (cfg) => Object.fromEntries(Object.entries(cfg.versions || {}).map(([k, v]) => [k, { id: v.id, version: v.version, effectiveFrom: v.effectiveFrom }]));

// Basis for an employee's partial month: the case that applies decides, otherwise the payroll settings' method.
const basisFor = (cfg, { joiner, leaver, revised }) => {
  const p = cfg.proration;
  return (p && (joiner ? p.newJoiner : leaver ? p.leaver : revised ? p.midMonthRevision : p.unpaidLeave)) || cfg.prorationMethod || 'calendar_days';
};

const roundTo = (n, precision, method) => {
  if (method === 'none') return n;
  const f = 10 ** precision, x = n * f, e = 1e-9;
  return (method === 'up' ? Math.ceil(x - e) : method === 'down' ? Math.floor(x + e) : Math.round(x + Math.sign(x) * e)) / f;
};

// Payment date for a period when the caller does not give one, from the payment date rule.
const paymentDateFor = async (orgId, period) => {
  const { mode, value } = (await resolve(orgId, 'frequency', new Date(period.startDate))).data.paymentDateRule;
  const end = new Date(period.endDate);
  return mode === 'day_of_next_month' ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, value)) : addDays(end, value);
};

// ---------------------------------------------------------------------------------------------
// Cut-offs: a change after a cut-off is allowed, allowed with a warning, or refused, as configured.
// ---------------------------------------------------------------------------------------------
const INPUT_CATEGORY = { bonus: 'bonus', incentive: 'incentives', reimbursement: 'reimbursements', arrears: 'arrears', recovery: 'recoveries', lop_adjustment: 'attendance', lop_override: 'attendance' };
const categoryOf = (inputType) => INPUT_CATEGORY[inputType] || 'payrollInputs';
const cutoffDate = (period, category, rule) => {
  if (rule.offsetDays !== null && rule.offsetDays !== undefined) return addDays(period.endDate, rule.offsetDays);
  const own = { attendance: 'attendanceCutoff', leave: 'leaveCutoff' }[category] || 'inputCutoff';
  return period[own] || period.cutoffDate;
};
const checkCutoff = async (orgId, period, category, now = new Date()) => {
  const c = await resolve(orgId, 'cutoffs', new Date(period.startDate)), rule = c.data[category] || { action: 'allow' };
  const date = cutoffDate(period, category, rule);
  if (rule.action === 'allow' || !date || ymd(now) <= ymd(date)) return { status: 'ok', date: date && ymd(date) };
  const message = `The ${CUT_CATEGORIES[category].toLowerCase()} cut-off for ${period.payrollMonth} was ${ymd(date)}`;
  return rule.action === 'block' ? { status: 'block', date: ymd(date), message: `${message}; changes are not accepted after it` } : { status: 'warn', date: ymd(date), message: `${message}; this change is after it` };
};

// ---------------------------------------------------------------------------------------------
// Phase 9: late changes, overrides, deadlines, period controls. Built on checkCutoff and the period's own calendar dates: no second calendar,
// no hardcoded date. The record being changed is never rewritten here; every late change is audited with its category, cut-off and outcome.
// ---------------------------------------------------------------------------------------------
// A cut-off override: only a Super Admin, and only with a reason. Returns null when the request does not ask for one.
const overrideOf = (req) => {
  if (req.body?.cutoffOverride !== true) return null;
  if (req.role !== 'super_admin') throw new HttpError(403, 'Only a Super Admin can override a payroll cut-off');
  const reason = String(req.body.cutoffOverrideReason ?? '').trim().slice(0, 300);
  if (reason.length < 3) throw new HttpError(400, 'Validation failed', { cutoffOverrideReason: 'A reason of at least 3 characters is required to override a cut-off' });
  return { reason };
};
const LATE_ACTION = { warn: 'Payroll Late Change Warned', block: 'Payroll Late Change Blocked', override: 'Payroll Cut-off Override' };
const lateAudit = (req, p, category, c, kind, { employee, reason, count } = {}) => audit(req, LATE_ACTION[kind],
  { employee, payrollMonth: p.payrollMonth, reason, detail: `Category: ${category}; Cut-off: ${c.date}; Rule: ${kind === 'override' ? 'block' : kind}${count > 1 ? `; Rows: ${count}` : ''}` });
// Enforces the configured rule for one change in `category` on period `p`: nothing when on time or allowed, a warning string when the rule warns,
// a 409 when it blocks (unless a valid override is given). Returns the warning text, if any.
const lateChange = async (req, p, category, { employee, override = overrideOf(req) } = {}) => {
  const c = await checkCutoff(req.org, p, category);
  if (c.status === 'ok') return undefined;
  if (c.status === 'warn') { await lateAudit(req, p, category, c, 'warn', { employee }); return c.message; }
  if (override) { await lateAudit(req, p, category, c, 'override', { employee, reason: override.reason }); return `${c.message}; allowed by Super Admin override`; }
  await lateAudit(req, p, category, c, 'block', { employee });
  throw new HttpError(409, c.message, { cutoff: c.message });
};
// The period whose dates contain `date`, for changes made outside payroll (attendance, leave, salary revisions).
const periodOn = (orgId, date) => PayrollPeriod.findOne({ organizationId: orgId, status: { $in: ACTIVE_PERIOD }, startDate: { $lte: new Date(date) }, endDate: { $gte: new Date(date) } }).lean();
const lateChangeOn = async (req, date, category, opts) => { const p = date && await periodOn(req.org, date); return p ? lateChange(req, p, category, opts) : undefined; };
// A change spanning several days (leave): one check per payroll period the days fall in.
const lateChangeDates = async (req, dates, category, opts) => {
  const seen = new Set(), out = [];
  for (const d of dates) { const p = await periodOn(req.org, d); if (p && !seen.has(String(p._id))) { seen.add(String(p._id)); out.push(await lateChange(req, p, category, opts)); } }
  return out.find(Boolean);
};
// Rows checked in bulk (import, manual entry): one audit entry per period, category and outcome.
const auditLateRows = async (req, rows, override) => {
  const groups = new Map();
  for (const r of rows) for (const l of r.late || []) { const k = `${l.month}|${l.category}|${l.kind}`; (groups.get(k) || groups.set(k, { ...l, count: 0 }).get(k)).count++; }
  for (const g of groups.values()) await lateAudit(req, { payrollMonth: g.month }, g.category, { date: g.date }, g.kind, { reason: g.kind === 'override' ? override?.reason : undefined, count: g.count });
};

const MILESTONES = [['attendance', 'Attendance cut-off', 'cutoff', 'attendance'], ['leave', 'Leave cut-off', 'cutoff', 'leave'], ['inputs', 'Payroll input cut-off', 'cutoff', 'payrollInputs'], ['salary', 'Salary revision cut-off', 'cutoff', 'salaryChanges'],
  ['processing', 'Payroll processing', 'action', 'processingDate'], ['approval', 'Payroll approval', 'action', 'approvalDate'], ['payment', 'Salary payment', 'action', 'paymentDate']];
const PROCESSED = ['calculated', 'under_review', 'approved', 'finalized', 'locked'], APPROVED = ['approved', 'finalized', 'locked'], PAID = ['finalized', 'locked'];
// Every deadline of a period with its state: done, upcoming (within `soon` days), overdue (an action not done by its date) or passed (a cut-off that has gone by).
const deadlinesOf = async (orgId, p, now = new Date(), soon = 3) => {
  const rules = (await resolve(orgId, 'cutoffs', new Date(p.startDate))).data, today = ymd(now), out = [];
  for (const [key, label, kind, src] of MILESTONES) {
    const date = kind === 'cutoff' ? cutoffDate(p, src, rules[src] || {}) : p[src];
    if (!date) continue;
    const done = kind === 'cutoff' || key === 'processing' ? PROCESSED.includes(p.status) : key === 'approval' ? APPROVED.includes(p.status) : key === 'payment' ? PAID.includes(p.status) : false;
    const d = ymd(date), days = Math.round((day(d) - day(today)) / 864e5);
    const state = done ? 'done' : days < 0 ? (kind === 'cutoff' ? 'passed' : 'overdue') : days <= soon ? 'due_soon' : 'upcoming';
    out.push({ key, label, date: d, daysLeft: days, state, ...(kind === 'cutoff' && { action: (rules[src] || {}).action || 'allow' }) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
};
// Deadlines for the periods that are still live (the dashboard), most recent first.
const deadlinesFor = async (orgId, now = new Date()) => {
  const periods = await PayrollPeriod.find({ organizationId: orgId, status: { $nin: ['cancelled', 'locked'] } }).sort({ startDate: -1 }).limit(3).lean();
  return Promise.all(periods.map(async (p) => ({ periodId: p._id, payrollMonth: p.payrollMonth, status: p.status, items: await deadlinesOf(orgId, p, now) })));
};
// In-app alerts reuse the Notification collection (visible to admins). One per period, milestone and state: running it again adds nothing.
const syncAlerts = async (orgId, now = new Date()) => {
  let created = 0;
  for (const per of await deadlinesFor(orgId, now)) for (const i of per.items) {
    if (!['due_soon', 'overdue', 'passed'].includes(i.state)) continue;
    const title = `Payroll ${per.payrollMonth}: ${i.label} ${i.state === 'due_soon' ? 'is due soon' : i.state === 'passed' ? 'has passed' : 'is overdue'}`, message = `${i.label} ${i.state === 'due_soon' ? 'falls' : 'fell'} on ${i.date}.`;
    if (await Notification.exists({ organizationId: orgId, audience: 'admins', title })) continue;
    await Notification.create({ organizationId: orgId, audience: 'admins', title, message, at: now }); created++;
  }
  return created;
};
// Runs for every organization (the scheduled job).
const syncAllAlerts = async () => {
  const { isEnabled } = require('./entitlements');
  for (const o of await Organization.find({ status: { $ne: 'inactive' } }).select('_id').lean()) {
    if (await isEnabled(o._id, 'payroll')) await syncAlerts(o._id);
  }
};

// Whether payroll may be processed for this period at all: valid dates, no other live period for the same month or dates. Closed and cancelled
// periods are refused by the status flow itself (the reopen workflow is the only way back).
const periodGuard = async (orgId, p) => {
  if (!(new Date(p.endDate) >= new Date(p.startDate)) || !p.payrollMonth) throw new HttpError(409, 'This payroll period has invalid dates; correct them before processing');
  const other = await PayrollPeriod.findOne({ organizationId: orgId, _id: { $ne: p._id }, status: { $in: ACTIVE_PERIOD }, $or: [{ payrollMonth: p.payrollMonth }, { startDate: { $lte: p.endDate }, endDate: { $gte: p.startDate } }] }).select('payrollMonth status').lean();
  if (other) throw new HttpError(409, other.payrollMonth === p.payrollMonth ? `Payroll for ${p.payrollMonth} already exists in another period (${other.status.replace('_', ' ')}); it cannot be processed twice` : `This period overlaps the payroll period for ${other.payrollMonth}; correct the dates before processing`);
};

// ---------------------------------------------------------------------------------------------
// Versions: validation, activation, preview, history
// ---------------------------------------------------------------------------------------------
const validateVersion = async (orgId, type, doc) => {
  const { errors } = normalize(type, doc.data), warnings = [];
  if (!doc.effectiveFrom || isNaN(new Date(doc.effectiveFrom))) errors.push({ field: 'effectiveFrom', message: 'Effective date is required' });
  else {
    const others = await PayrollConfiguration.find({ organizationId: orgId, configurationType: type, status: { $in: ['active', 'superseded'] }, _id: { $ne: doc._id } }).select('effectiveFrom version').sort({ effectiveFrom: -1 }).limit(1).lean();
    if (others[0] && ymd(doc.effectiveFrom) <= ymd(others[0].effectiveFrom)) errors.push({ field: 'effectiveFrom', message: `Must be after ${ymd(others[0].effectiveFrom)}, when version ${others[0].version} takes effect. Each version starts after the previous one` });
    const closed = await PayrollPeriod.find({ organizationId: orgId, status: { $in: CLOSED_PERIOD }, endDate: { $gte: new Date(doc.effectiveFrom) } }).select('payrollMonth').lean();
    if (closed.length) warnings.push(`Finalized payroll for ${closed.map((p) => p.payrollMonth).join(', ')} keeps the configuration it was calculated with; if reopened it is recalculated with the version effective at that time`);
    if (type === 'proration' && !errors.length) {
      const used = Object.keys(PRORATION_CASES).filter((k) => doc.data[k] === 'working_days');
      if (used.length) warnings.push('Working days basis uses the organization working-day rules from Attendance Configuration');
    }
  }
  if (type === 'lock' && doc.data?.allowReopen === false && doc.data?.recalculateAfterReopen) warnings.push('Reopening is not allowed, so "recalculate after reopening" never applies');
  return { valid: !errors.length, errors, warnings };
};

const diff = (a = {}, b = {}) => {
  const out = [];
  const walk = (x, y, p) => { for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) { const l = p ? `${p}.${k}` : k, u = x?.[k], v = y?.[k]; if (u && v && typeof u === 'object' && typeof v === 'object') walk(u, v, l); else if (JSON.stringify(u ?? null) !== JSON.stringify(v ?? null)) out.push({ field: l, from: u ?? null, to: v ?? null }); } };
  walk(a, b, ''); return out;
};

// Read only: what would change if this version took effect. Nothing is written.
const preview = async (orgId, type, doc) => {
  const from = new Date(doc.effectiveFrom);
  const current = await resolve(orgId, type, from);
  const [periods, employees] = await Promise.all([
    PayrollPeriod.find({ organizationId: orgId, endDate: { $gte: from } }).select('payrollMonth status startDate').sort({ startDate: 1 }).lean(),
    Employee.countDocuments({ organizationId: orgId, payrollEligible: { $ne: false }, employmentStatus: { $nin: [...FORMER, 'on_hold'] } }),
  ]);
  const open = periods.filter((p) => !CLOSED_PERIOD.includes(p.status) && p.status !== 'cancelled');
  return { type, label: LABELS[type], effectiveFrom: ymd(from), current: { version: current.version, data: current.data }, proposed: { data: normalize(type, doc.data).data }, changes: diff(current.data, normalize(type, doc.data).data),
    affectedEmployees: employees, affectedPeriods: open.map((p) => ({ payrollMonth: p.payrollMonth, status: p.status })), protectedPeriods: periods.filter((p) => CLOSED_PERIOD.includes(p.status)).map((p) => p.payrollMonth),
    note: 'Preview only: no payroll data is changed. Finalized payroll keeps the configuration it used.' };
};

const logChange = (req, o) => PayrollRuleVersion.create({ organizationId: req.org, changedBy: req.user._id, changedByName: req.user.name, ...o });

// ---------------------------------------------------------------------------------------------
// Component payroll behaviour, stored on the existing CTC component
// ---------------------------------------------------------------------------------------------
const BEHAVIOR_FLAGS = { payrollApplicable: 'Included in payroll', prorate: 'Prorated for part-month employment', lopApplicable: 'Reduced by loss of pay', fnfApplicable: 'Included in full and final settlement', arrearApplicable: 'Arrears can be paid against it' };
const behaviorOf = (c) => ({ ...Object.fromEntries(Object.keys(BEHAVIOR_FLAGS).map((k) => [k, true])), treatment: 'regular', ...(c.payrollBehavior || {}) });
const normalizeBehavior = (raw = {}) => {
  const errors = [], d = {};
  for (const k of Object.keys(BEHAVIOR_FLAGS)) { if (raw[k] === undefined) continue; if (typeof raw[k] !== 'boolean') errors.push({ field: k, message: 'Must be true or false' }); else d[k] = raw[k]; }
  if (raw.treatment !== undefined) { if (!['regular', 'reimbursement'].includes(raw.treatment)) errors.push({ field: 'treatment', message: 'Choose regular or reimbursement' }); else d.treatment = raw.treatment; }
  return { data: d, errors };
};
// Applicability that the statutory engine owns is read from the statutory configuration, never stored a second time.
const statutoryUse = async (orgId) => {
  const [pf, rules] = await Promise.all([PfConfig.find({ organizationId: orgId, status: 'active' }).select('applicableComponents').lean(), StatutoryRule.find({ organizationId: orgId, status: 'active' }).select('ruleType applicableComponents').lean()]);
  const use = { pf: new Set(pf.flatMap((p) => p.applicableComponents || [])), esi: new Set(), pt: new Set(), tds: new Set(), lwf: new Set() };
  for (const r of rules) for (const c of r.applicableComponents || []) use[r.ruleType]?.add(c);
  return use;
};

// ---------------------------------------------------------------------------------------------
// Consistency check across the configuration that lives in other modules (read only).
// ---------------------------------------------------------------------------------------------
const checkAll = async (orgId) => {
  const [comps, pf, rules, wages, fnf, leaveTypes] = await Promise.all([CtcComponent.find({ organizationId: orgId }).select('code status').lean(), PfConfig.find({ organizationId: orgId, status: 'active' }).lean(), StatutoryRule.find({ organizationId: orgId, status: 'active' }).lean(),
    WageRule.find({ organizationId: orgId, status: 'active' }).lean(), FnfConfig.findOne({ organizationId: orgId }).lean(), LeaveType.find({ organizationId: orgId }).select('_id').lean()]);
  const codes = new Set(comps.map((c) => c.code)), out = [];
  const add = (area, message, ref) => out.push({ area, message, ref });
  const missing = (list, area, label, ref) => { const m = (list || []).filter((c) => !codes.has(c)); if (m.length) add(area, `${label} uses a component that does not exist: ${m.join(', ')}`, ref); };
  for (const p of pf) {
    missing(p.applicableComponents, 'PF', `PF configuration "${p.name || p._id}"`, p._id);
    if (p.effectiveTo && p.effectiveTo < p.effectiveFrom) add('PF', `PF configuration "${p.name || p._id}": effective-to is before effective-from`, p._id);
  }
  for (const r of rules) {
    const area = r.ruleType === 'tds' ? 'Tax' : r.ruleType.toUpperCase();
    for (const m of S.ruleProblems(r)) add(area, `${r.name || r.ruleType}: ${m}`, r._id);
    missing(r.applicableComponents, area, `${r.name || r.ruleType}`, r._id);
  }
  const overlap = (list, key, area, label) => {
    const by = new Map();
    for (const r of list) (by.get(key(r)) || by.set(key(r), []).get(key(r))).push(r);
    for (const g of by.values()) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
      const a = g[i], b = g[j], aEnd = a.effectiveTo || new Date('9999-12-31'), bEnd = b.effectiveTo || new Date('9999-12-31');
      if (a.effectiveFrom <= bEnd && b.effectiveFrom <= aEnd) add(area, `${label(a)} has overlapping active versions (${ymd(a.effectiveFrom)} and ${ymd(b.effectiveFrom)})`, a._id);
    }
  };
  overlap(rules, (r) => [r.ruleType, r.state, r.employeeCategory, r.financialYear, r.regime].join('|'), 'Statutory', (r) => `${r.ruleType.toUpperCase()} rule ${r.name || ''}`.trim());
  overlap(pf, (r) => [r.state, r.employeeCategory].join('|'), 'PF', (r) => `PF configuration ${r.name || ''}`.trim());
  overlap(wages, (r) => [r.state, r.zone, r.employmentCategory, r.skillCategory, r.jobCategory].join('|'), 'Minimum wage', (r) => `Minimum-wage rule for ${r.state || 'all states'}`);
  if (fnf) {
    const lt = new Set(leaveTypes.map((l) => String(l._id)));
    for (const e of fnf.leaveEncashment || []) if (e.enabled !== false && !lt.has(String(e.leaveTypeId))) add('FnF', 'Leave encashment is set for a leave type that no longer exists', e.leaveTypeId);
    missing(fnf.noticeBasisCodes, 'FnF', 'Notice pay basis');
    for (const e of fnf.leaveEncashment || []) missing(e.basisCodes, 'FnF', 'Leave encashment basis');
  }
  return { ok: !out.length, issues: out };
};

module.exports = { FREQUENCIES, PAYMENT_MODES, ROUND_METHODS, CUT_ACTIONS, CUT_CATEGORIES, PRORATION_CASES, LOCK_FLAGS, LABELS, BEHAVIOR_FLAGS, DEFAULTS, normalize, resolve, effective, refsOf, basisFor, roundTo, paymentDateFor, categoryOf, checkCutoff,
  overrideOf, lateChange, lateChangeOn, lateChangeDates, periodOn, auditLateRows, deadlinesOf, deadlinesFor, syncAlerts, syncAllAlerts, periodGuard, validateVersion, preview, diff, logChange, behaviorOf, normalizeBehavior, statutoryUse, checkAll, ymd, day, addDays, isDay };
