// Leave engine: effective policy rules, day counting, and the balance ledger.
// Balances are only ever changed by post(), which writes the LeaveTransaction first and then moves the buckets, so the history
// always explains the number. Leave years are calendar years (a request never spans two).
const { Employee, LeaveType, LeavePolicy, LeaveBalance, LeaveTransaction, AuditLog, Organization, FORMER } = require('./models');
const SH = require('./shifts');
const A = require('./attendance');
const { HttpError } = require('./lib');

const FREQ = { monthly: 12, quarterly: 4, half_yearly: 2, yearly: 1 };
const round = (n) => Math.round(n * 100) / 100;
const yearOf = (ymd) => +ymd.slice(0, 4);
// Available = Opening + Accrued + Adjusted + Carry Forward - Used - Pending, less anything encashed, expired or carried out of the year
const availableOf = (b) => round((b.opening || 0) + (b.accrued || 0) + (b.adjusted || 0) + (b.carriedForward || 0) - (b.used || 0) - (b.pending || 0) - (b.encashed || 0) - (b.expired || 0) - (b.carriedOut || 0));
const AVAILABLE_EXPR = { $subtract: [{ $add: ['$opening', '$accrued', '$adjusted', '$carriedForward'] }, { $add: ['$used', '$pending', '$encashed', '$expired', '$carriedOut'] }] };

// ---------- policy resolution ----------
const loadConfig = async (orgId) => {
  const [types, policies] = await Promise.all([LeaveType.find({ organizationId: orgId, active: true }).lean(), LeavePolicy.find({ organizationId: orgId, active: true }).lean()]);
  return { types: new Map(types.map((t) => [String(t._id), t])), policies };
};
const CRITERIA = [['employeeTypeIds', 'employeeTypeId'], ['departmentIds', 'departmentId'], ['locationIds', 'locationId']];
const matches = (p, emp) => CRITERIA.every(([k, f]) => !p[k]?.length || p[k].some((x) => String(x) === String(emp[f]))) && (p.gender === 'any' || !p.gender || p.gender === emp.gender);
const specificity = (p) => CRITERIA.filter(([k]) => p[k]?.length).length + (p.gender && p.gender !== 'any' ? 1 : 0);
const merge = (t, r = {}, policy) => ({
  type: t, leaveTypeId: String(t._id), policy: policy?.name, workflowId: policy?.workflowId,
  entitlement: r.entitlement ?? t.annualEntitlement, accrualFrequency: r.accrualFrequency ?? t.accrualFrequency, carryForward: r.carryForward ?? t.carryForward,
  maxCarryForward: r.maxCarryForward ?? t.maxCarryForward, encashmentAllowed: r.encashmentAllowed ?? t.encashmentAllowed,
  allowNegative: !!r.allowNegative, countHolidays: !!r.countHolidays, countWeeklyOffs: !!r.countWeeklyOffs,
  minServiceMonths: r.minServiceMonths || 0, allowedInProbation: r.allowedInProbation !== false,
});
// The leave types an employee may use, with the rule for each. Every matching policy contributes; for a leave type listed by several,
// the most specific policy wins. An employee matching no policy gets every active leave type with its own defaults.
const rulesFor = (cfg, emp) => {
  const ps = cfg.policies.filter((p) => matches(p, emp)).sort((a, b) => specificity(b) - specificity(a) || b.createdAt - a.createdAt);
  const out = new Map();
  if (!ps.length) { for (const [id, t] of cfg.types) out.set(id, merge(t)); return out; }
  for (const p of ps) for (const r of p.rules) { const t = cfg.types.get(String(r.leaveTypeId)); if (t && !out.has(String(t._id))) out.set(String(t._id), merge(t, r, p)); }
  return out;
};
const loadRules = async (orgId, emp) => rulesFor(await loadConfig(orgId), emp);

const serviceMonths = (emp, ymd) => { const j = emp.dateOfJoining, [y, m, d] = ymd.split('-').map(Number); return (y - j.getUTCFullYear()) * 12 + (m - 1 - j.getUTCMonth()) - (d < j.getUTCDate() ? 1 : 0); };
// -> a message when the employee cannot use this rule on that day, otherwise undefined
const ineligible = (emp, rule, ymd) => {
  if (emp.employmentStatus === 'probation' && !rule.allowedInProbation) return `${rule.type.name} is not available during probation`;
  if (rule.minServiceMonths && serviceMonths(emp, ymd) < rule.minServiceMonths) return `${rule.type.name} needs ${rule.minServiceMonths} month(s) of service`;
};

// ---------- days ----------
// Counts the days a leave takes: weekly offs and holidays (from the employee's own shift/calendar) are skipped unless the rule counts them.
const countDays = async (ctx, emp, rule, from, to, half) => {
  const R = await SH.loadResolver(ctx, [emp], to);
  const dates = [], holidays = [], weeklyOffs = [];
  for (let d = from; d <= to; d = A.addDays(d, 1)) {
    if (A.isWeeklyOff(ctx, d, R.on(emp, d).weeklyOff)) { weeklyOffs.push(d); if (!rule.countWeeklyOffs) continue; }
    else { const name = A.holidayName(ctx, emp, d); if (name) { holidays.push({ date: d, name }); if (!rule.countHolidays) continue; } }
    dates.push({ date: d, weight: half ? 0.5 : 1 });
  }
  return { dates, holidays, weeklyOffs, days: round(dates.reduce((n, x) => n + x.weight, 0)) };
};

// ---------- ledger ----------
const balanceKey = (orgId, emp, type, year) => ({ organizationId: orgId, employee: emp, leaveType: type, year });
const getBalance = async (orgId, emp, type, year) => (await LeaveBalance.findOne(balanceKey(orgId, emp, type, year)).lean()) || {};
const ensure = (key) => LeaveBalance.updateOne(key, { $setOnInsert: {} }, { upsert: true }).catch((e) => { if (e.code !== 11000) throw e; });

// Moves one balance and records why. `inc`: bucket -> change; `amount`: the resulting change to the available balance.
// idem: a key that may only be posted once (returns null when it already was). guard: refuse (400) if available would go negative.
// ponytail: no multi-document transaction (needs a replica set); a crash between the ledger entry and the bucket update would need a reconcile job.
const post = async (orgId, { employee, leaveType, year, type, inc, amount, reason, request, idem, user, date = new Date(), guard }) => {
  const key = balanceKey(orgId, employee, leaveType, year);
  if (guard) await ensure(key); // a guarded update must not upsert, so the row has to exist first
  let txn;
  try { txn = await LeaveTransaction.create({ organizationId: orgId, employee, leaveType, year, type, date, amount: round(amount), reason, request, idem, createdBy: user?._id, createdByName: user?.name || 'System' }); } catch (e) {
    if (e.code === 11000 && idem) return null;
    throw e;
  }
  const filter = guard ? { ...key, $expr: { $gte: [AVAILABLE_EXPR, round(-amount)] } } : key;
  const bal = await LeaveBalance.findOneAndUpdate(filter, { $inc: inc }, { returnDocument: 'after', upsert: !guard });
  if (!bal) { await txn.deleteOne(); throw new HttpError(400, 'Insufficient leave balance'); }
  txn.balanceAfter = availableOf(bal);
  await LeaveTransaction.updateOne({ _id: txn._id }, { balanceAfter: txn.balanceAfter });
  return txn;
};
const ledger = {
  hold: (o, x) => post(o, { ...x, type: 'leave_pending', inc: { pending: x.days }, amount: -x.days, guard: !x.allowNegative }),
  release: (o, x) => post(o, { ...x, type: 'leave_released', inc: { pending: -x.days }, amount: x.days }),
  use: (o, x) => post(o, { ...x, type: 'leave_used', inc: { pending: -x.days, used: x.days }, amount: 0 }),
  restore: (o, x) => post(o, { ...x, type: 'leave_cancelled', inc: { used: -x.days }, amount: x.days }),
};

// ---------- accrual ----------
const periodStart = (year, i, n) => `${year}-${String(i * (12 / n) + 1).padStart(2, '0')}-01`;
const periodEnd = (year, i, n) => A.addDays(i === n - 1 ? `${year + 1}-01-01` : periodStart(year, i + 1, n), -1);
const sysAudit = (orgId, user, action, detail) => AuditLog.create({ organizationId: orgId, userId: user?._id, userName: user?.name || 'System', action, detail });

// Credits every period of the leave year that has begun by `asOf`. Each (employee, leave type, year, period) is posted once ever, so repeat runs add nothing.
const runAccrual = async (orgId, { asOf, employeeId, leaveTypeId, user, quietIfEmpty } = {}) => {
  const year = yearOf(asOf), cfg = await loadConfig(orgId);
  const q = { organizationId: orgId, employmentStatus: { $nin: FORMER }, dateOfJoining: { $lte: new Date(asOf) } };
  if (employeeId) q._id = employeeId;
  let credited = 0, skipped = 0, employees = 0;
  const posted = new Set((await LeaveTransaction.find({ organizationId: orgId, type: 'accrual', year }).select('idem').lean()).map((t) => t.idem)); // already credited: no need to try again
  for (const emp of await Employee.find(q)) {
    employees++;
    for (const rule of rulesFor(cfg, emp).values()) {
      const n = FREQ[rule.accrualFrequency];
      if (!n || !rule.type.paid || !(rule.entitlement > 0) || (leaveTypeId && rule.leaveTypeId !== String(leaveTypeId))) continue;
      const base = round(rule.entitlement / n);
      for (let i = 0; i < n; i++) {
        const start = periodStart(year, i, n);
        if (start > asOf) break;
        if (A.ymdOf(emp.dateOfJoining) > periodEnd(year, i, n)) continue; // joined after this period ended
        const amount = i === n - 1 ? round(rule.entitlement - base * (n - 1)) : base;
        const idem = `accrual:${emp._id}:${rule.leaveTypeId}:${year}:${i}`;
        if (posted.has(idem)) { skipped++; continue; }
        const done = await post(orgId, { employee: emp._id, leaveType: rule.type._id, year, type: 'accrual', inc: { accrued: amount }, amount, date: new Date(start), reason: `${rule.accrualFrequency.replace('_', '-')} accrual, period ${i + 1} of ${n}`, idem, user });
        if (done) credited++; else skipped++;
      }
    }
  }
  if (credited || !quietIfEmpty) await sysAudit(orgId, user, 'Leave Accrual', `Year: ${year}; Employees: ${employees}; Credits: ${credited}`);
  return { year, employees, credited, skipped };
};

// ---------- carry forward ----------
// Closes a finished leave year: what is unused is carried into the next year up to the configured limit, and the rest expires.
// Each balance is closed once. Leave requests are never touched.
const runCarryForward = async (orgId, { fromYear, employeeId, user }) => {
  const cfg = await loadConfig(orgId), toYear = fromYear + 1;
  const q = { organizationId: orgId, year: fromYear };
  if (employeeId) q.employee = employeeId;
  let carried = 0, expired = 0, balances = 0;
  for (const b of await LeaveBalance.find(q).lean()) {
    const emp = await Employee.findById(b.employee);
    const rule = emp && rulesFor(cfg, emp).get(String(b.leaveType));
    const t = rule?.type || cfg.types.get(String(b.leaveType));
    if (!t || !t.paid) continue;
    const unused = round(b.opening + b.accrued + b.adjusted + b.carriedForward - b.used - b.pending - b.encashed); // stable: ignores what this run itself posts
    if (unused <= 0) continue;
    const cf = rule?.carryForward ? Math.min(unused, rule.maxCarryForward || 0) : 0, lapse = round(unused - cf);
    const base = { employee: b.employee, leaveType: b.leaveType, user, date: new Date(`${toYear}-01-01`) };
    if (cf > 0) {
      const out = await post(orgId, { ...base, year: fromYear, type: 'carry_forward', inc: { carriedOut: cf }, amount: -cf, reason: `Carried forward to ${toYear}`, idem: `cf-out:${b.employee}:${b.leaveType}:${fromYear}` });
      await post(orgId, { ...base, year: toYear, type: 'carry_forward', inc: { carriedForward: cf }, amount: cf, reason: `Carried forward from ${fromYear}`, idem: `cf-in:${b.employee}:${b.leaveType}:${fromYear}` });
      if (out) { carried += cf; balances++; }
    }
    if (lapse > 0 && await post(orgId, { ...base, year: fromYear, type: 'expiry', inc: { expired: lapse }, amount: -lapse, reason: `Unused balance lapsed at the end of ${fromYear}`, idem: `expiry:${b.employee}:${b.leaveType}:${fromYear}` })) { expired += lapse; if (!(cf > 0)) balances++; }
  }
  await sysAudit(orgId, user, 'Leave Carry Forward', `From year: ${fromYear}; Balances: ${balances}`);
  return { fromYear, toYear, balances, carried: round(carried), expired: round(expired) };
};

// ---------- scheduled accrual ----------
// Runs at start-up and then daily for every organization. Safe on several instances at once: postings are idempotent.
const accrueAll = async () => {
  const { isEnabled } = require('./entitlements');
  for (const org of await Organization.find({ status: { $ne: 'inactive' } }).select('_id timezone').lean()) {
    if (await isEnabled(org._id, 'leave')) await runAccrual(org._id, { asOf: A.ymdIn(new Date(), org.timezone || 'Asia/Kolkata'), quietIfEmpty: true });
  }
};
const startSchedule = (everyMs = 24 * 36e5) => {
  const tick = async () => { try { await accrueAll(); } catch (e) { console.error('scheduled leave accrual failed:', e.message); } };
  tick();
  return setInterval(tick, everyMs).unref();
};

module.exports = { FREQ, round, yearOf, availableOf, loadConfig, rulesFor, loadRules, ineligible, countDays, getBalance, post, ledger, runAccrual, runCarryForward, accrueAll, startSchedule, sysAudit };
