// Payroll Processing Agent. Commands only recognise, validate, preview and delegate: every calculation, status move, statutory rule,
// lock, duplicate check and audit entry happens in the existing payroll routes and engine (called in-process as the Super Admin).
// Nothing here calculates salary. Figures shown are read from the engine's own results.
const { registerAgent, callService: call } = require('./framework');
const { PayrollPeriod, PayrollRecord, PayrollException, Employee, FnfCase, Master } = require('../models');
const P = require('../payroll');

const API = '/api/payroll';
const MONTH_LABEL = 'Which payroll month? (for example November 2026)';
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const money = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const lastDay = (month) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const findPeriod = (ctx, month) => PayrollPeriod.findOne({ organizationId: ctx.org, payrollMonth: month, status: { $ne: 'cancelled' } }).lean();
const noPeriod = (month) => ({ errors: [`There is no payroll period for ${month} yet. Say "Run payroll for ${month}" to create and calculate it.`] });
const REASON = 'Requested through the Payroll Processing Agent';

// Employees named in the instruction must exist; a department must exist. Used to explain scope, never to widen it.
const scopeOf = async (ctx, p) => {
  const out = { codes: null, label: 'all employees', errors: [] };
  if (p.employees?.length) {
    const found = await Employee.find({ organizationId: ctx.org, employeeId: { $in: p.employees } }).select('employeeId').lean();
    const miss = p.employees.filter((c) => !found.some((f) => f.employeeId === c));
    if (miss.length) out.errors.push(`Unknown employee code(s): ${miss.join(', ')}`);
    out.codes = new Set(found.map((f) => f.employeeId)); out.label = `employees ${[...out.codes].join(', ')}`;
  } else if (p.department) {
    const dep = await Master.findOne({ organizationId: ctx.org, kind: 'department', name: p.department }).select('_id').lean();
    out.codes = new Set((await Employee.find({ organizationId: ctx.org, departmentId: dep?._id }).select('employeeId').lean()).map((e) => e.employeeId)); out.label = `the ${p.department} department`;
  }
  return out;
};
const SCOPE_LIMIT = 'The existing payroll engine calculates a whole payroll period at once, so a department-only or selected-employee run is not supported (it would bypass the period controls). Run it for the whole period, or ask for a scoped view such as "show payroll exceptions for <department>".';

// ------------------------------------------------------------------------------------------------ read-only commands
const pendingInputs = {
  id: 'payroll.pending_inputs', name: 'Show pending payroll inputs', description: 'Inputs, exclusions and open problems that still need attention for a payroll month.',
  examples: ['Show me pending payroll inputs for November 2026'], phrases: [['pending', 'missing', 'outstanding', 'incomplete'], ['input', 'inputs']],
  required: ['month'], optional: ['department', 'employees'], labels: { month: MONTH_LABEL }, confirm: false, service: 'GET /api/payroll/periods/:id/inputs/summary, /exceptions, /eligibility',
  async plan(ctx, p) { const per = await findPeriod(ctx, p.month), sc = await scopeOf(ctx, p); return !per ? noPeriod(p.month) : sc.errors.length ? { errors: sc.errors } : {}; },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month), id = per._id, sc = await scopeOf(ctx, p);
    const [sum, exc, el] = await Promise.all([call(ctx, 'GET', `${API}/periods/${id}/inputs/summary`), call(ctx, 'GET', `${API}/periods/${id}/exceptions?status=open&limit=200`), call(ctx, 'GET', `${API}/periods/${id}/eligibility?filter=excluded&limit=200`)]);
    const items = exc.items.filter((x) => !sc.codes || sc.codes.has(x.employeeCode)), excluded = el.items.filter((x) => !sc.codes || sc.codes.has(x.code));
    const byCode = {}; for (const x of items) byCode[x.code] = (byCode[x.code] || 0) + 1;
    const lines = [`Pending items for ${p.month} (${sc.label}), period status: ${per.status.replace('_', ' ')}.`, `Manual inputs: ${sum.manualCount}; system inputs: ${sum.systemCount}.`,
      `Open exceptions: ${items.length}${items.length ? ` (${Object.entries(byCode).map(([k, n]) => `${k.replace(/_/g, ' ')}: ${n}`).join(', ')})` : ''}.`, `Employees excluded from this payroll: ${excluded.length}.`];
    if (per.needsRecalc) lines.push('Inputs or settings changed after the last calculation: it needs to be recalculated.');
    return { message: lines.join('\n'), data: { period: p.month, status: per.status, manual: sum.manualCount, system: sum.systemCount, openExceptions: items.length, byCode, excluded: excluded.length, needsRecalc: !!per.needsRecalc,
      sample: items.slice(0, 10).map((x) => ({ employee: x.employeeCode, issue: x.message })) } };
  },
};

const validate = {
  id: 'payroll.validate', name: 'Validate payroll inputs', description: 'Checks the payroll month against the Control Center readiness checklist and the open exceptions.',
  examples: ['Validate payroll for November 2026'], phrases: [['validate', 'validation', 'verify']],
  required: ['month'], labels: { month: MONTH_LABEL }, confirm: false, service: 'GET /api/payroll/control/periods/:id/readiness',
  async plan(ctx, p) { const per = await findPeriod(ctx, p.month); return per ? {} : noPeriod(p.month); },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month);
    const [ready, exc] = await Promise.all([call(ctx, 'GET', `${API}/control/periods/${per._id}/readiness`), call(ctx, 'GET', `${API}/periods/${per._id}/exceptions?status=open&limit=1`)]);
    const failed = (ready.items || []).filter((i) => !i.passed);
    const message = [`Validation for ${p.month} (status ${per.status.replace('_', ' ')}): ${failed.length ? `${failed.length} check(s) not passed` : 'all readiness checks passed'}.`, ...failed.map((i) => `- ${i.label}${i.detail ? `: ${i.detail}` : ''}`),
      `Open blocking errors: ${exc.openErrors}.`].join('\n');
    return { message, data: { period: p.month, checks: (ready.items || []).map((i) => ({ label: i.label, passed: i.passed, detail: i.detail })), openErrors: exc.openErrors } };
  },
};

const exceptions = {
  id: 'payroll.exceptions', name: 'Identify payroll exceptions', description: 'Lists open payroll exceptions with their severity.',
  examples: ['Show payroll exceptions for November 2026'], phrases: [['exception', 'exceptions', 'anomalies']], not: ['pending', 'validate'],
  required: ['month'], optional: ['department', 'employees'], labels: { month: MONTH_LABEL }, confirm: false, service: 'GET /api/payroll/periods/:id/exceptions',
  async plan(ctx, p) { const per = await findPeriod(ctx, p.month), sc = await scopeOf(ctx, p); return !per ? noPeriod(p.month) : sc.errors.length ? { errors: sc.errors } : {}; },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month), sc = await scopeOf(ctx, p);
    const r = await call(ctx, 'GET', `${API}/periods/${per._id}/exceptions?limit=200`);
    const items = r.items.filter((x) => !sc.codes || sc.codes.has(x.employeeCode)), bySev = {}; for (const x of items) bySev[x.severity] = (bySev[x.severity] || 0) + 1;
    const message = items.length ? [`${items.length} open exception(s) for ${p.month} (${sc.label}): ${Object.entries(bySev).map(([k, n]) => `${k}: ${n}`).join(', ')}.`, ...items.slice(0, 8).map((x) => `- ${x.employeeCode || 'Payroll'}: ${x.message}`)].join('\n') : `No open exceptions for ${p.month} (${sc.label}).`;
    return { message, data: { period: p.month, total: items.length, bySeverity: bySev, items: items.slice(0, 25).map((x) => ({ employee: x.employeeCode, severity: x.severity, code: x.code, message: x.message })) } };
  },
};

const reconciliation = {
  id: 'payroll.reconciliation', name: 'Generate payroll reconciliation', description: 'Reconciles the calculated payroll (totals, month-on-month flags, output problems).',
  examples: ['Generate payroll reconciliation for November 2026'], phrases: [['reconciliation', 'reconcile', 'reconciliations']],
  required: ['month'], labels: { month: MONTH_LABEL }, confirm: false, service: 'GET /api/payroll/outputs/periods/:id/reconciliation',
  async plan(ctx, p) { const per = await findPeriod(ctx, p.month); return per ? (per.status === 'draft' ? { errors: [`Payroll for ${p.month} has not been calculated yet. Run it first.`] } : {}) : noPeriod(p.month); },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month), r = await call(ctx, 'GET', `${API}/outputs/periods/${per._id}/reconciliation`);
    const t = r.totals || {};
    const message = [`Reconciliation for ${p.month}: ${String(r.status || 'complete').replace('_', ' ')}.`, `Flags: ${(r.flags || []).length}; output problems: ${(r.problems || []).length}.`, ...Object.entries(t).filter(([, v]) => typeof v === 'number').slice(0, 8).map(([k, v]) => `${k}: ${money(v)}`)].join('\n');
    return { message, data: { period: p.month, status: r.status, totals: t, flags: (r.flags || []).slice(0, 15).map((f) => ({ employee: f.employeeCode, message: f.message || f.reason })), problems: (r.problems || []).slice(0, 15) } };
  },
};

const payslips = {
  id: 'payroll.payslips', name: 'Generate payslips', description: 'Prepares payslip downloads for a finalized payroll (PDFs are produced by the existing payslip service when opened).',
  examples: ['Generate payslips for November 2026'], phrases: [['payslip']], required: ['month'], optional: ['employees', 'department'], labels: { month: MONTH_LABEL }, confirm: false, service: 'GET /api/payroll/outputs/payslips/periods/:id/employees/:employeeId/download',
  async plan(ctx, p) {
    const per = await findPeriod(ctx, p.month);
    if (!per) return noPeriod(p.month);
    const sc = await scopeOf(ctx, p); if (sc.errors.length) return { errors: sc.errors };
    if (!['finalized', 'locked'].includes(per.status)) return { errors: [`Payslips are generated only for finalized payroll. ${p.month} is ${per.status.replace('_', ' ')}${per.status === 'approved' ? '; say "Finalize payroll for ' + p.month + '"' : ''}.`] };
    return {};
  },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month), sc = await scopeOf(ctx, p);
    const recs = (await PayrollRecord.find({ organizationId: ctx.org, payrollPeriodId: per._id }).select('employeeId employee.code status').sort({ 'employee.code': 1 }).limit(500).lean()).filter((r) => r.status !== 'failed' && (!sc.codes || sc.codes.has(r.employee?.code)));
    const links = recs.map((r) => ({ employee: r.employee.code, url: `${API}/outputs/payslips/periods/${per._id}/employees/${r.employeeId}/download` }));
    return { message: `${links.length} payslip(s) for ${p.month} (${sc.label}) are ready. Each PDF is produced by the payslip service when you open its link and is never stored.`, data: { period: p.month, count: links.length, links: links.slice(0, 100) } };
  },
};

// ------------------------------------------------------------------------------------------------ run / recalculate
// The calendar of a new period: calendar-month dates, the payment date by the configured rule (done by the period route), and the cutoff from
// the instruction or carried from the previous period's offset. Nothing is invented: with neither, the Super Admin is asked.
const calendarFor = async (ctx, month, day) => {
  const end = `${month}-${String(lastDay(month)).padStart(2, '0')}`, start = `${month}-01`;
  let cutoff;
  if (day) { if (day < 1 || day > lastDay(month)) return { errors: [`Cutoff day ${day} is not a day in ${month}`] }; cutoff = `${month}-${String(day).padStart(2, '0')}`; }
  else {
    const prev = await PayrollPeriod.findOne({ organizationId: ctx.org, status: { $ne: 'cancelled' }, cutoffDate: { $exists: true } }).sort({ startDate: -1 }).select('endDate cutoffDate').lean();
    if (!prev) return { clarify: { kind: 'param', param: 'day', question: `What is the cutoff day of the month for ${month}? (for example 25th) There is no earlier payroll period to take it from.` } };
    const off = Math.round((new Date(prev.cutoffDate) - new Date(prev.endDate)) / 864e5); // same distance from the period end as the previous payroll
    cutoff = ymd(new Date(Date.parse(end) + off * 864e5)); if (cutoff < start) cutoff = start; if (cutoff > end) cutoff = end;
  }
  return { start, end, cutoff };
};
const preview = async (ctx, per) => {
  try {
    const c = await P.computePeriod(ctx.org, per), recs = c.results.map((r) => r.rec), sum = (k) => Math.round(recs.reduce((t, r) => t + (r[k] || 0), 0) * 100) / 100;
    return { employees: c.eligible.length, excluded: c.list.length - c.eligible.length, gross: sum('grossEarnings'), deductions: sum('totalDeductions'), net: sum('netPay'), employeesWithErrors: recs.filter((r) => r.status === 'failed').length, exceptions: c.results.reduce((n, r) => n + r.exc.length, 0) };
  } catch { return null; } // a preview that cannot be built never blocks the plan: the real run reports its own errors
};
const summarize = (per) => { const s = per.summary || {}; return { employees: s.records, gross: s.grossEarnings, deductions: s.deductions, net: s.netPay, employerCost: s.employerCost, employeesWithErrors: s.employeesWithErrors }; };
const resultText = (month, status, s) => `Payroll for ${month} is now ${status.replace('_', ' ')}: ${s.employees ?? 0} employee(s), gross ${money(s.gross)}, deductions ${money(s.deductions)}, net ${money(s.net)}${s.employeesWithErrors ? `; ${s.employeesWithErrors} with errors to resolve` : ''}.`;

const run = {
  id: 'payroll.run', name: 'Run payroll', description: 'Creates the payroll period if needed and calculates it with the payroll engine. It stops at Calculated: approval and finalization are separate, confirmed steps.',
  examples: ['Run payroll for November 2026'], phrases: [['run', 'process', 'execute', 'start', 'initiate', 'calculate', 'compute', 'kick off'], ['payroll']],
  not: ['recalculate', 're-calculate', 'recompute', 'payslip', 'fnf', 'finalize', 'finalise', 'reconciliation', 'exception', 'exceptions', 'pending', 'validate', 'validation'],
  required: ['month'], optional: ['department', 'employees', 'day'], labels: { month: MONTH_LABEL, day: 'What is the payroll cutoff day of the month? (for example 25th)' }, confirm: true,
  service: 'POST /api/payroll/periods, POST /api/payroll/periods/:id/process',
  reply: (want, text) => (want === 'day' && /^\s*\d{1,2}\s*$/.test(text) ? Number(text) : undefined),
  async plan(ctx, p) {
    if (p.department || p.employees?.length) { const sc = await scopeOf(ctx, p); return { errors: [...sc.errors, SCOPE_LIMIT] }; }
    const per = await findPeriod(ctx, p.month);
    if (per && !['draft', 'failed'].includes(per.status)) return { errors: [`Payroll for ${p.month} already exists and is ${per.status.replace('_', ' ')}; it is not processed a second time. ${['calculated', 'under_review'].includes(per.status) ? 'Say "Recalculate payroll for ' + p.month + '" to refresh it.' : per.status === 'approved' ? 'Say "Finalize payroll for ' + p.month + '".' : 'Reopen it from Payroll if corrections are needed.'}`] };
    let cal;
    if (per) cal = { start: ymd(per.startDate), end: ymd(per.endDate), cutoff: ymd(per.cutoffDate) };
    else { cal = await calendarFor(ctx, p.month, p.day); if (cal.errors || cal.clarify) return cal; }
    const doc = per || new PayrollPeriod({ organizationId: ctx.org, payrollMonth: p.month, financialYear: P.financialYearOf(cal.start), startDate: cal.start, endDate: cal.end, cutoffDate: cal.cutoff, paymentDate: cal.end, status: 'draft' });
    const pv = await preview(ctx, doc), warnings = [];
    if (pv && !pv.employees) return { errors: [`No employees are eligible for payroll in ${p.month}. Check salary assignments and employee eligibility first.`] };
    if (pv?.employeesWithErrors) warnings.push(`${pv.employeesWithErrors} employee(s) currently calculate with errors (for example a missing salary assignment). They will be flagged as exceptions and block finalization until resolved.`);
    return { summary: `${per ? 'Calculate' : 'Create and calculate'} payroll for ${p.month} (all eligible employees). Period ${cal.start} to ${cal.end}, cutoff ${cal.cutoff}; the payment date follows the configured rule.`,
      details: { period: p.month, ...cal, existing: per ? per.status : 'new', preview: pv }, warnings };
  },
  async execute(ctx, p, plan) {
    let per = await findPeriod(ctx, p.month), created = false;
    if (!per) { const d = plan.details; per = await call(ctx, 'POST', `${API}/periods`, { payrollMonth: p.month, startDate: d.start, endDate: d.end, cutoffDate: d.cutoff }); per._id = per.id; created = true; }
    const done = await call(ctx, 'POST', `${API}/periods/${per._id}/process`, { reason: REASON });
    return { message: `${created ? 'Created the period and calculated. ' : ''}${resultText(p.month, done.status, summarize(done))} Say "Generate payroll reconciliation for ${p.month}" to reconcile, or "Finalize payroll for ${p.month}" once exceptions are resolved. No bank transfer was initiated.`,
      data: { period: p.month, status: done.status, created, summary: summarize(done) }, affected: [{ kind: 'payrollPeriod', ref: p.month }] };
  },
};

const recalc = {
  id: 'payroll.recalculate', name: 'Recalculate payroll', description: 'Recalculates a calculated or under-review payroll (finalized payroll is never recalculated; it goes through reopen and adjustments).',
  examples: ['Recalculate payroll for November 2026'], phrases: [['recalculate', 're-calculate', 'recompute', 're-run', 'rerun', 'calculate again', 'refresh'], ['payroll', 'records', 'payslip']], not: ['payslip'],
  required: ['month'], optional: ['department', 'employees'], labels: { month: MONTH_LABEL }, confirm: true, service: 'POST /api/payroll/periods/:id/recalculate',
  async plan(ctx, p) {
    if (p.department || p.employees?.length) return { errors: [SCOPE_LIMIT] };
    const per = await findPeriod(ctx, p.month);
    if (!per) return noPeriod(p.month);
    if (!['calculated', 'under_review'].includes(per.status)) return { errors: [`Payroll for ${p.month} is ${per.status.replace('_', ' ')} and cannot be recalculated${['finalized', 'locked'].includes(per.status) ? '. Finalized payroll is preserved; corrections go through reopen, adjustments or a supplementary payroll' : per.status === 'draft' ? '. Run it first' : ''}.`] };
    return { summary: `Recalculate payroll for ${p.month}. Earlier calculation versions stay in the history.`, details: { period: p.month, status: per.status, needsRecalc: !!per.needsRecalc, preview: await preview(ctx, per) }, warnings: per.needsRecalc ? [] : ['Nothing has changed since the last calculation.'] };
  },
  async execute(ctx, p) {
    const per = await findPeriod(ctx, p.month), done = await call(ctx, 'POST', `${API}/periods/${per._id}/recalculate`, { reason: REASON });
    return { message: resultText(p.month, done.status, summarize(done)), data: { period: p.month, status: done.status, summary: summarize(done) }, affected: [{ kind: 'payrollPeriod', ref: p.month }] };
  },
};

const finalize = {
  id: 'payroll.finalize', name: 'Approve and finalize payroll', description: 'Moves a calculated payroll through review, approval and finalization using the existing gates (open exceptions and reconciliation block it).',
  examples: ['Finalize payroll for November 2026'], phrases: [['finalize', 'finalise', 'approve'], ['payroll']], required: ['month'], labels: { month: MONTH_LABEL }, confirm: true, service: 'POST /api/payroll/periods/:id/review|approve|finalize',
  async plan(ctx, p) {
    const per = await findPeriod(ctx, p.month);
    if (!per) return noPeriod(p.month);
    if (!['calculated', 'under_review', 'approved'].includes(per.status)) return { errors: [`Payroll for ${p.month} is ${per.status.replace('_', ' ')}; ${['finalized', 'locked'].includes(per.status) ? 'it is already final' : 'calculate it before finalizing'}.`] };
    if (per.needsRecalc) return { errors: ['Inputs or settings changed after the last calculation. Recalculate first.'] };
    const open = await PayrollException.countDocuments({ organizationId: ctx.org, payrollPeriodId: per._id, severity: 'error', status: { $in: ['open', 'resolved'] } });
    if (open) return { errors: [`${open} blocking exception(s) must be resolved or waived before finalization. Say "Show payroll exceptions for ${p.month}".`] };
    if (!(await PayrollRecord.countDocuments({ organizationId: ctx.org, payrollPeriodId: per._id }))) return { errors: ['There is no payroll to finalize.'] };
    return { summary: `Approve and finalize payroll for ${p.month}. Finalized records are locked and keep their calculation snapshot; changing them later requires a reason and reopening. No bank transfer is initiated.`, details: { period: p.month, from: per.status, summary: summarize(per) }, warnings: ['Finalization cannot be undone silently: reopening needs a recorded reason.'] };
  },
  async execute(ctx, p) {
    let per = await findPeriod(ctx, p.month);
    for (const step of { calculated: ['review', 'approve', 'finalize'], under_review: ['approve', 'finalize'], approved: ['finalize'] }[per.status] || []) await call(ctx, 'POST', `${API}/periods/${per._id}/${step}`, {});
    per = await findPeriod(ctx, p.month);
    return { message: `Payroll for ${p.month} is now ${per.status}. Say "Generate payslips for ${p.month}" for the payslips. No bank transfer was initiated.`, data: { period: p.month, status: per.status, summary: summarize(per) }, affected: [{ kind: 'payrollPeriod', ref: p.month }] };
  },
};

// ------------------------------------------------------------------------------------------------ full and final settlement
const dateAfter = (text, words) => { const m = String(text).match(new RegExp(`(?:${words})[^0-9]{0,25}(20\\d{2}-\\d{2}-\\d{2})`, 'i')); return m?.[1]; };
const fnf = {
  id: 'payroll.fnf', name: 'Initiate full and final settlement', description: 'Creates the settlement case for an employee who is marked for separation and calculates it with the FnF engine. Approval and payment stay in the FnF screen.',
  examples: ['Initiate full and final settlement for RLC0004'], phrases: [['fnf']], required: ['employees'], optional: ['lastWorkingDate', 'resignationDate'], labels: { employees: 'Which employee? Give the employee code (for example RLC0004).' }, confirm: true, service: 'POST /api/payroll/fnf/cases, POST /api/payroll/fnf/cases/:id/calculate',
  parse: (text) => ({ lastWorkingDate: dateAfter(text, 'last working (?:day|date)|lwd|relieving|last day'), resignationDate: dateAfter(text, 'resign\\w*|notice') }),
  async plan(ctx, p) {
    if (p.employees.length !== 1) return { errors: ['Settlements are initiated one employee at a time. Name a single employee code.'] };
    const e = await Employee.findOne({ organizationId: ctx.org, employeeId: p.employees[0] }).select('employeeId firstName lastName').lean();
    if (!e) return { errors: [`Unknown employee code ${p.employees[0]}.`] };
    if (await FnfCase.exists({ organizationId: ctx.org, employeeId: e._id, status: { $ne: 'cancelled' } })) return { errors: [`${e.employeeId} already has a settlement. Open it from Payroll > Full & Final.`] };
    const exits = await call(ctx, 'GET', `${API}/fnf/exits`), ex = exits.items.find((x) => String(x.employeeId || x.id) === String(e._id) || x.code === e.employeeId || x.employeeCode === e.employeeId);
    if (!ex) return { errors: [`${e.employeeId} has not been marked for separation. Record the separation first; a settlement cannot be started for an active employee.`] };
    return { summary: `Create the full and final settlement case for ${e.employeeId} (${e.firstName} ${e.lastName}) and calculate it${p.lastWorkingDate ? `, last working date ${p.lastWorkingDate}` : ' using the recorded separation dates'}. It stays a draft until approved in the FnF screen.`, details: { employee: e.employeeId, lastWorkingDate: p.lastWorkingDate || ex.lastWorkingDate || null, resignationDate: p.resignationDate || ex.resignationDate || null } };
  },
  async execute(ctx, p) {
    const e = await Employee.findOne({ organizationId: ctx.org, employeeId: p.employees[0] }).select('_id employeeId').lean();
    const made = await call(ctx, 'POST', `${API}/fnf/cases`, { employeeId: String(e._id), lastWorkingDate: p.lastWorkingDate, resignationDate: p.resignationDate }), id = made.case.id || made.case._id;
    const full = await call(ctx, 'POST', `${API}/fnf/cases/${id}/calculate`, { reason: REASON }), c = full.case || {};
    return { message: `Settlement for ${e.employeeId} created and calculated (version ${c.calcVersion ?? 1}); blocking exceptions: ${c.blockingExceptions ?? 0}. Review and approve it in Payroll > Full & Final. No payment was made.`, data: { employee: e.employeeId, status: c.status, version: c.calcVersion, blockingExceptions: c.blockingExceptions }, affected: [{ kind: 'fnfCase', ref: e.employeeId }] };
  },
};

registerAgent({ id: 'payroll', module: 'payroll', name: 'Payroll Processing Agent', description: 'Runs and manages payroll through the existing payroll engine. Super Admin only.',
  examples: ['Run payroll for November 2026', 'Show me pending payroll inputs', 'Generate payslips for November'], commands: [pendingInputs, validate, exceptions, reconciliation, payslips, run, recalc, finalize, fnf] });

module.exports = { SCOPE_LIMIT };
