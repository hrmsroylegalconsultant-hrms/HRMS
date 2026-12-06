// Payroll Phase 6: Payroll Configuration & Rules Center. Versioning and effective dating, validation, preview, cut-offs, proration, rounding,
// component behaviour, lock settings, calendar, minimum-wage integration, permissions, tenant isolation and historical protection.
// Runs against the throwaway hrms_test database. All figures are test data created through the API.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PayrollPeriod, PayrollRecord, PayrollStatutoryRecord, PayrollConfiguration, PayrollRuleVersion, PfConfig, WageRule } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', CF = '/api/payroll-config';
let sa, hr, manager, employee, acme, orgId, april, july, joiner, normal;
const APRIL = { payrollMonth: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', cutoffDate: '2026-04-25', paymentDate: '2026-05-01' };
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: [0, 6].includes(date.getUTCDay()) ? 'weekly_off' : 'present' })));
const rec = (periodId, e) => PayrollRecord.findOne({ organizationId: orgId, payrollPeriodId: periodId, employeeId: e._id }).lean();
const version = async (type, data, effectiveFrom, reason = 'test change') => {
  const d = ok(await sa.post(`${CF}/types/${type}`).send({ data, effectiveFrom, reason }), 201);
  return ok(await sa.post(`${CF}/types/${type}/${d.id}/activate`).send({ reason }));
};

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init(), PayrollConfiguration.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 3 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 4 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  normal = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  await Employee.updateOne({ _id: normal._id }, { payrollEligible: true });
  joiner = await Employee.create({ organizationId: orgId, employeeId: 'PAY001', firstName: 'Joiner', lastName: 'Test', officialEmail: 'joiner@payroll.test', departmentId: normal.departmentId, designationId: normal.designationId, locationId: normal.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2026-04-16') });
  for (const [e, from] of [[normal, '2026-01-01'], [joiner, '2026-04-16']]) ok(await sa.post(`${CT}/assignments`).send({ employeeId: e._id, effectiveFrom: from, state: 'West Bengal' }), 201);
  await present(normal, '2026-04-01', '2026-04-30'); await present(joiner, '2026-04-16', '2026-04-30');
}, { timeout: 120000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('permissions and tenancy', () => {
  test('only the Super Admin reaches payroll configuration', async () => {
    for (const who of [hr, manager, employee]) {
      assert.equal((await who.get(`${CF}/dashboard`)).status, 403);
      assert.equal((await who.get(`${CF}/types/rounding`)).status, 403);
      assert.equal((await who.post(`${CF}/types/rounding`).send({ data: {}, effectiveFrom: '2026-01-01', reason: 'x1x' })).status, 403);
      assert.equal((await who.put(`${CF}/components/BASIC`).send({ behavior: {}, reason: 'x1x' })).status, 403);
      assert.equal((await who.get(`${CF}/history`)).status, 403);
    }
    assert.equal((await request(app).get(`${CF}/dashboard`)).status, 401);
  });
  test('the dashboard lists every configuration area with status, effective date, version and updated-by fields', async () => {
    const r = ok(await sa.get(`${CF}/dashboard`));
    const keys = r.items.map((i) => i.key);
    for (const k of ['calendar', 'frequency', 'cutoffs', 'proration', 'rounding', 'components', 'statutory', 'tax', 'minimumWage', 'processing', 'lock', 'fnf']) assert.ok(keys.includes(k), k);
    const rounding = r.items.find((i) => i.key === 'rounding');
    assert.equal(rounding.status, 'default'); for (const f of ['effectiveFrom', 'updatedAt', 'updatedByName', 'version']) assert.ok(f in rounding, f);
    assert.ok(r.items.find((i) => i.key === 'statutory').status === 'active'); // the PF configuration created above
  });
});

describe('versioning, effective dating and validation', () => {
  let v1, v2;
  test('a draft is validated, previewed and activated; nothing applies before activation', async () => {
    const bad1 = await sa.post(`${CF}/types/rounding`).send({ data: { precision: 9, method: 'sideways' }, effectiveFrom: '2026-01-01', reason: 'bad' });
    assert.equal(bad1.status, 400); assert.ok(bad1.body.fields.precision && bad1.body.fields.method);
    assert.equal((await sa.post(`${CF}/types/rounding`).send({ data: {}, effectiveFrom: '2026-01-01' })).status, 400); // a reason is required
    assert.equal((await sa.post(`${CF}/types/nonsense`).send({ data: {}, effectiveFrom: '2026-01-01', reason: 'abc' })).status, 404);
    const d = ok(await sa.post(`${CF}/types/rounding`).send({ data: { precision: 0, method: 'nearest', payrollLevel: true }, effectiveFrom: '2026-01-01', reason: 'initial' }), 201);
    assert.equal(d.status, 'draft'); assert.equal(d.version, 1);
    assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2026-02-01`)).version, 0); // still the built-in default
    const pv = ok(await sa.post(`${CF}/types/rounding/${d.id}/preview`).send({}));
    assert.equal(pv.valid, true); assert.ok(pv.preview.affectedEmployees >= 1); assert.match(pv.preview.note, /no payroll data is changed/);
    assert.equal(await PayrollConfiguration.countDocuments({ organizationId: orgId, status: 'active' }), 0); // preview wrote nothing
    v1 = ok(await sa.post(`${CF}/types/rounding/${d.id}/activate`).send({ reason: 'go live' }));
    assert.equal(v1.status, 'active'); assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2026-02-01`)).version, 1);
  });
  test('a later version closes the earlier one the day before; each date resolves to its own version', async () => {
    v2 = await version('rounding', { precision: 3, method: 'down', payrollLevel: false }, '2026-06-01', 'new rule');
    const items = ok(await sa.get(`${CF}/types/rounding`)).items;
    const first = items.find((i) => i.version === 1);
    assert.equal(first.status, 'superseded'); assert.equal(first.effectiveTo, '2026-05-31');
    assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2026-05-31`)).version, 1);
    assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2026-06-01`)).version, 2);
    assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2025-12-31`)).version, 0);
  });
  test('invalid, conflicting and out-of-order configurations are not activated', async () => {
    const d = ok(await sa.post(`${CF}/types/rounding`).send({ data: { precision: 1, method: 'up', payrollLevel: true }, effectiveFrom: '2026-03-01', reason: 'backdated' }), 201);
    const r = await sa.post(`${CF}/types/rounding/${d.id}/activate`).send({ reason: 'try' });
    assert.equal(r.status, 400); assert.match(r.body.fields.effectiveFrom, /Must be after 2026-06-01/);
    assert.equal((await PayrollConfiguration.findById(d.id)).status, 'draft');
    const same = ok(await sa.post(`${CF}/types/rounding`).send({ data: { precision: 1, method: 'up', payrollLevel: true }, effectiveFrom: '2026-06-01', reason: 'same date' }), 201);
    assert.equal((await sa.post(`${CF}/types/rounding/${same.id}/activate`).send({ reason: 'try' })).status, 400); // same effective date as an existing version
    assert.equal((await sa.post(`${CF}/types/rounding/${v1.id}/activate`).send({ reason: 'again' })).status, 409); // already active
    assert.equal((await sa.put(`${CF}/types/rounding/${v2.id}`).send({ data: { precision: 1 }, reason: 'edit active' })).status, 409); // active versions are never edited in place
  });
  test('validation messages for each type; a bad percentage-like value is refused', async () => {
    const f = async (type, data) => (await sa.post(`${CF}/types/${type}`).send({ data, effectiveFrom: '2026-01-01', reason: 'check' })).body.fields || {};
    assert.ok((await f('frequency', { frequency: 'daily', paymentDateRule: { mode: 'days_after_period_end', value: 5 } })).frequency);
    assert.ok((await f('frequency', { frequency: 'monthly', paymentDateRule: { mode: 'day_of_next_month', value: 40 } }))['paymentDateRule.value']);
    assert.ok((await f('cutoffs', { bonus: { action: 'explode' }, leave: { offsetDays: 999, action: 'warn' } }))['bonus.action']);
    assert.ok((await f('proration', { newJoiner: 'fixed_days' })).fixedDays); // a fixed-days basis needs its day count
    assert.ok((await f('proration', { leaver: 'lunar_days' })).leaver);
    assert.ok((await f('lock', { allowReopen: 'yes' })).allowReopen);
  });
  test('restore copies an earlier version into a new draft; the change log and audit trail record everything', async () => {
    const d = ok(await sa.post(`${CF}/types/rounding/${v1.id}/restore`).send({ effectiveFrom: '2026-09-01', reason: 'revert to v1 rules' }), 201);
    assert.equal(d.status, 'draft'); assert.equal(d.restoredFrom, 1); assert.equal(d.data.precision, 0);
    const hist = ok(await sa.get(`${CF}/history?type=rounding`)).items;
    assert.ok(['created', 'activated', 'restored'].every((a) => hist.some((h) => h.action === a)));
    const act = hist.find((h) => h.action === 'activated' && h.version === 2);
    assert.equal(act.previousValue.version, 1); assert.equal(act.newValue.precision, 3); assert.equal(act.reason, 'new rule'); assert.ok(act.changedByName && act.changedAt);
    assert.ok(await AuditLog.findOne({ organizationId: orgId, action: 'Payroll Configuration Activated' }));
    const rows = await PayrollRuleVersion.find({ organizationId: orgId }).lean();
    assert.ok(rows.every((x) => !/aadhaar|pan|bank/i.test(JSON.stringify(x.newValue || {}))));
  });
  test('deactivating the latest version falls back to the earlier one; earlier versions cannot be deactivated', async () => {
    assert.equal((await sa.post(`${CF}/types/rounding/${v1.id}/deactivate`).send({ reason: 'not allowed' })).status, 409);
    ok(await sa.post(`${CF}/types/rounding/${v2.id}/deactivate`).send({ reason: 'withdrawn' }));
    assert.equal(ok(await sa.get(`${CF}/types/rounding/effective?asOf=2026-07-01`)).version, 1);
  });
  test('tenant isolation: another organization sees none of this and cannot touch it', async () => {
    assert.equal(ok(await acme.get(`${CF}/types/rounding`)).items.length, 0);
    assert.equal((await acme.post(`${CF}/types/rounding/${v1.id}/activate`).send({ reason: 'cross tenant' })).status, 404);
    assert.equal((await acme.put(`${CF}/components/BASIC`).send({ behavior: { prorate: false }, reason: 'cross tenant' })).status, 404);
    assert.equal(ok(await acme.get(`${CF}/history`)).items.length, 0);
    assert.equal(ok(await acme.get(`${CF}/types/rounding/effective?asOf=2026-02-01`)).version, 0);
  });
});

describe('payroll frequency, payment date rule and calendar', () => {
  test('frequency and payment date rule are stored per organization; the rule sets a missing payment date', async () => {
    await version('frequency', { frequency: 'monthly', paymentDateRule: { mode: 'days_after_period_end', value: 5 } }, '2026-01-01', 'pay five days after');
    const { paymentDate, ...noPay } = APRIL;
    april = ok(await sa.post(`${PR}/periods`).send({ ...noPay, attendanceCutoff: '2026-04-28', leaveCutoff: '2026-04-28', inputCutoff: '2026-04-26', processingDate: '2026-05-02', approvalDate: '2026-05-04' }), 201);
    assert.equal(april.paymentDate, '2026-05-05');
    for (const [k, v] of Object.entries({ attendanceCutoff: '2026-04-28', inputCutoff: '2026-04-26', processingDate: '2026-05-02', approvalDate: '2026-05-04' })) assert.equal(april[k], v);
    assert.equal(ok(await acme.get(`${CF}/types/frequency`)).current.configured, false);
  });
  test('future periods can be created; overlaps are refused; dates are validated', async () => {
    july = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-07', startDate: '2026-07-01', endDate: '2026-07-31', cutoffDate: '2026-07-25' }), 201);
    assert.equal(july.paymentDate, '2026-08-05');
    const ov = await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-08', startDate: '2026-07-20', endDate: '2026-08-19', cutoffDate: '2026-08-15' });
    assert.equal(ov.status, 409); assert.match(ov.body.error, /overlap/);
    assert.equal((await sa.post(`${PR}/periods`).send({ ...APRIL, payrollMonth: '2026-09', startDate: '2026-09-01', endDate: '2026-09-30', cutoffDate: '2026-09-25', paymentDate: '2026-10-01', approvalDate: '2026-09-02', processingDate: '2026-09-05' })).status, 400);
  });
  test('dates can be edited until the payroll is final; a finalized or locked period needs the reopen process', async () => {
    const u = ok(await sa.put(`${PR}/periods/${july.id}`).send({ inputCutoff: '2026-07-27', paymentDate: '2026-08-07', reason: 'calendar change' }));
    assert.equal(u.inputCutoff, '2026-07-27'); assert.equal(u.paymentDate, '2026-08-07');
    assert.equal((await sa.put(`${PR}/periods/${july.id}`).send({ paymentDate: '2026-07-01' })).status, 400); // before the cut-off
    assert.equal((await sa.put(`${PR}/periods/${july.id}`).send({ startDate: '2026-04-20' })).status, 409); // would overlap April
  });
  test('a closed period refuses date changes', async () => {
    await PayrollPeriod.updateOne({ _id: july.id }, { status: 'finalized' });
    const r = await sa.put(`${PR}/periods/${july.id}`).send({ inputCutoff: '2026-07-28' });
    assert.equal(r.status, 423); assert.match(r.body.error, /Reopen/);
    await PayrollPeriod.updateOne({ _id: july.id }, { status: 'draft' });
    assert.equal((await hr.put(`${PR}/periods/${july.id}`).send({ inputCutoff: '2026-07-28' })).status, 403);
  });
});

describe('cut-offs', () => {
  test('a blocking cut-off refuses the change, a warning one accepts it with a message, allow accepts silently', async () => {
    await version('cutoffs', { bonus: { offsetDays: -10, action: 'block' }, payrollInputs: { offsetDays: null, action: 'warn' }, attendance: { offsetDays: null, action: 'allow' } }, '2026-01-01', 'cut-off rules');
    const input = (type) => sa.post(`${PR}/periods/${april.id}/inputs`).send({ employeeId: normal._id, type, amount: 500, remarks: 'x' });
    const blocked = await input('bonus');
    assert.equal(blocked.status, 409); assert.match(blocked.body.error, /bonus cut-off for 2026-04 was 2026-04-20/);
    assert.equal(await PayrollPeriod.countDocuments({ _id: april.id, needsRecalc: true }), 0); // nothing was accepted
    const warned = ok(await input('other_earning'), 201);
    assert.match(warned.warning, /payroll inputs cut-off for 2026-04 was 2026-04-26/);
    const silent = ok(await input('incentive'), 201); // incentives have no cut-off rule: accepted without a message
    assert.ok(!silent.warning);
  });
  test('the cut-off for a new version applies only from its effective date', async () => {
    // a later version making bonus "allow" takes effect for July only; April stays blocked
    await version('cutoffs', { bonus: { offsetDays: null, action: 'allow' } }, '2026-06-01', 'relax from June');
    assert.equal((await sa.post(`${PR}/periods/${april.id}/inputs`).send({ employeeId: normal._id, type: 'bonus', amount: 500, remarks: 'x' })).status, 409);
    const j = await sa.post(`${PR}/periods/${july.id}/inputs`).send({ employeeId: normal._id, type: 'bonus', amount: 500, remarks: 'x' });
    assert.equal(j.status, 201); assert.ok(!j.body.warning);
  });
});

describe('proration, rounding and component configuration feed the payroll engine', () => {
  test('proration basis per case is used for the matching employees only', async () => {
    ok(await sa.post(`${PR}/periods/${april.id}/process`).send({}));
    const before = await rec(april.id, joiner), n0 = await rec(april.id, normal);
    assert.equal(before.proration.method, 'calendar_days'); assert.equal(before.configRefs.proration.version, 0); // nothing configured yet
    await version('proration', { newJoiner: 'fixed_days', fixedDays: 26 }, '2026-01-01', 'joiners on 26 days');
    assert.equal((await PayrollPeriod.findById(april.id)).needsRecalc, true); // the calculation is out of date
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'config changed' }));
    const after = await rec(april.id, joiner), n1 = await rec(april.id, normal);
    assert.equal(after.proration.method, 'fixed_days'); assert.equal(after.proration.divisor, 26);
    assert.ok(after.grossEarnings > before.grossEarnings); // 15/26 of the month instead of 15/30
    assert.equal(n1.proration.method, 'calendar_days'); assert.equal(n1.grossEarnings, n0.grossEarnings); // the full-month employee is unchanged
    assert.equal(after.configRefs.proration.version, 1);
  });
  test('payroll-level rounding rounds net pay and keeps the difference', async () => {
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'rounding' })); // rounding version 1 (from the versioning tests) is effective on April's dates
    assert.equal((await rec(april.id, normal)).roundingAdjustment, undefined); // a whole-rupee net pay needs no adjustment
    const r = await rec(april.id, joiner);
    assert.equal(r.netPay, Math.round(r.netPay)); assert.ok(r.roundingAdjustment !== undefined && r.roundingAdjustment !== 0);
    assert.equal(r.configRefs.rounding.version, 1);
  });
  test('component behaviour: payroll applicability and arrears applicability are enforced; statutory applicability is read, not stored', async () => {
    const list = ok(await sa.get(`${CF}/components`)).items, basic = list.find((c) => c.code === 'BASIC'), hra = list.find((c) => c.code === 'HRA');
    assert.equal(basic.appliesTo.pf, true); assert.equal(hra.appliesTo.pf, false); assert.equal(basic.behavior.payrollApplicable, true);
    assert.equal((await sa.put(`${CF}/components/HRA`).send({ behavior: { payrollApplicable: false } })).status, 400); // reason required
    assert.equal((await sa.put(`${CF}/components/HRA`).send({ behavior: { payrollApplicable: 'no' }, reason: 'abc' })).status, 400);
    ok(await sa.put(`${CF}/components/HRA`).send({ behavior: { payrollApplicable: false, arrearApplicable: false }, reason: 'HRA paid outside payroll' }));
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'component change' }));
    const r = await rec(april.id, normal);
    assert.ok(!r.components.some((c) => c.code === 'HRA')); assert.ok(r.components.some((c) => c.code === 'BASIC'));
    assert.equal(CtcComponent.schema.path('payrollBehavior') !== undefined, true); // stored on the existing CTC master: no second component collection
    const arr = await sa.post(`${PR}/periods/${july.id}/arrears`).send({ employeeId: normal._id, arrearType: 'allowance', amount: 100, componentCode: 'HRA', effectiveFrom: '2026-06', reason: 'test' });
    assert.equal(arr.status, 400); assert.match(arr.body.fields.componentCode, /not allowed/);
    ok(await sa.put(`${CF}/components/HRA`).send({ behavior: { payrollApplicable: true, arrearApplicable: true }, reason: 'back in payroll' }));
    const h = ok(await sa.get(`${CF}/history?type=component`)).items;
    assert.equal(h.length, 2); assert.equal(h[1].previousValue.payrollApplicable, true); assert.equal(h[1].newValue.payrollApplicable, false);
  });
});

describe('minimum wage integration', () => {
  test('the existing wage rules are matched and the result and rule reference are stored with the payroll; overrides are labelled', async () => {
    const dataset = await WageRule.create({ organizationId: orgId, state: 'West Bengal', minimumWage: 100000, wagePeriod: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active', enforcement: 'warning', source: 'saralweb' });
    await WageRule.create({ organizationId: orgId, state: 'Kerala', minimumWage: 9000, wagePeriod: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active', enforcement: 'warning' }); // organization-level
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'minimum wage' }));
    const r = ok(await sa.get(`${CF}/minimum-wage?periodId=${april.id}`));
    assert.ok(r.period.counts['Below Minimum Wage'] >= 1 || r.period.counts.Warning >= 1, JSON.stringify(r.period.counts));
    const row = r.period.rows[0];
    assert.equal(String(row.ruleId), String(dataset._id)); assert.ok(row.applicableMinimumWage === 100000 && row.difference !== null);
    assert.equal(r.rules.find((x) => x.state === 'Kerala').origin, 'Organization override');
    assert.match(r.rules.find((x) => x.state === 'West Bengal').origin, /Dataset \(saralweb\)/);
    assert.equal(String((await rec(april.id, normal)).configRefs.minimumWageRule), String(dataset._id)); // reference stored with the calculation
    const before = await WageRule.countDocuments({ organizationId: orgId });
    assert.equal(before, 2); // payroll processing never creates or changes minimum-wage master data
    await WageRule.deleteMany({ organizationId: orgId });
    assert.equal(ok(await acme.get(`${CF}/minimum-wage`)).rules.length, 0);
  });
});

describe('historical payroll keeps its configuration; future payroll uses the new one', () => {
  test('a version effective later does not touch April, and July is calculated with it', async () => {
    const v3 = await version('rounding', { precision: 2, method: 'nearest', payrollLevel: false }, '2026-07-01', 'stop payroll rounding from July');
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'recheck' })); // April is recalculated: still the version effective on its dates
    assert.equal((await rec(april.id, joiner)).configRefs.rounding.version, 1);
    assert.ok((await rec(april.id, joiner)).roundingAdjustment !== 0);
    await present(normal, '2026-07-01', '2026-07-31');
    ok(await sa.post(`${PR}/periods/${july.id}/process`).send({}));
    const j = await rec(july.id, normal);
    assert.equal(j.configRefs.rounding.version, v3.version); assert.equal(j.roundingAdjustment, undefined);
    const refs = ok(await sa.get(`${CF}/references?periodId=${july.id}&employeeId=${normal._id}`));
    assert.equal(refs.periodConfiguration.rounding.version, v3.version); assert.equal(refs.record.configRefs.rounding.version, v3.version);
    assert.ok(Array.isArray(j.configRefs.ctcAssignments) && j.configRefs.ctcAssignments.length === 1);
    assert.ok(j.configRefs.statutoryRules.some((s) => s.type === 'pf')); // the statutory configuration used
    assert.equal((await PayrollStatutoryRecord.countDocuments({ organizationId: orgId, payrollPeriodId: july.id })) > 0, true);
  });
  test('a finalized payroll is not recalculated by a configuration change', async () => {
    const p = ok(await sa.get(`${PR}/periods/${april.id}`));
    for (const a of ['review', 'approve', 'finalize']) ok(await sa.post(`${PR}/periods/${april.id}/${a}`).send({}));
    const frozen = await rec(april.id, joiner);
    assert.equal(frozen.finalized, true);
    await version('proration', { newJoiner: 'calendar_days' }, '2026-04-02', 'late change');
    const after = await rec(april.id, joiner);
    assert.equal(after.netPay, frozen.netPay); assert.equal(after.configRefs.proration.version, frozen.configRefs.proration.version);
    assert.equal((await PayrollPeriod.findById(april.id)).needsRecalc, false); // closed periods are never marked stale
    assert.ok(p);
  });
});

describe('payroll lock configuration', () => {
  test('reopening can be turned off, and a reason requirement is configurable', async () => {
    await version('lock', { allowReopen: false }, '2026-01-01', 'no reopen');
    const r = await sa.post(`${PR}/periods/${april.id}/reopen`).send({ reason: 'needs correction' });
    assert.equal(r.status, 403); assert.match(r.body.error, /turned off/);
    assert.equal((await hr.post(`${PR}/periods/${april.id}/reopen`).send({ reason: 'needs correction' })).status, 403);
  });
  test('after enabling reopening: recalculation and output regeneration follow the settings; finalization can lock automatically', async () => {
    await version('lock', { allowReopen: true, reopenReasonRequired: false, recalculateAfterReopen: true, lockAfterFinalization: true }, '2026-02-01', 'reopen allowed');
    const re = ok(await sa.post(`${PR}/periods/${april.id}/reopen`).send({}));
    assert.equal(re.status, 'under_review'); assert.equal(re.needsRecalc, true); // recalculate after reopening
    ok(await sa.post(`${PR}/periods/${april.id}/recalculate`).send({ reason: 'after reopen' }));
    for (const a of ['review', 'approve', 'finalize']) ok(await sa.post(`${PR}/periods/${april.id}/${a}`).send({}));
    assert.equal((await PayrollPeriod.findById(april.id)).status, 'locked'); // locked straight after finalization
  });
});

describe('configuration check across modules', () => {
  test('missing dependencies and invalid statutory configuration are reported, nothing is changed', async () => {
    const pf = await PfConfig.create({ organizationId: orgId, name: 'Broken PF', employeeRate: 12, employerRate: 12, applicableComponents: ['GHOST'], effectiveFrom: new Date('2026-01-01'), status: 'active', state: 'Goa' });
    const r = ok(await sa.get(`${CF}/check`));
    assert.equal(r.ok, false); assert.ok(r.issues.some((i) => i.area === 'PF' && /GHOST/.test(i.message)));
    await PfConfig.deleteOne({ _id: pf._id });
    assert.equal(ok(await sa.get(`${CF}/check`)).ok, true);
    assert.equal((await CtcComponent.countDocuments({ organizationId: orgId })), 4); // no duplicate component definitions were created
  });
});
