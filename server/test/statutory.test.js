// Payroll Phase 2: statutory configuration, PF/ESI/PT/LWF/TDS, employee tax information, minimum-wage record, statutory exceptions,
// effective-dated rule history, comparison, finalization, audit, RBAC and tenant isolation.
// Runs against the throwaway hrms_test database. Every rate, slab and tax table below is test data created through the API; the app ships with none.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { encrypt } = require('../crypto');
const S = require('../statutory');
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PfConfig, WageRule, PayrollPeriod, PayrollRecord, PayrollStatutoryRecord, PayrollException, StatutoryRule, EmployeeTaxDetail } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', ST = '/api/statutory';
let sa, hrAdmin, manager, employee, acme, orgId, period, may;
const E = {}; // code -> employee doc
const near = (a, b, tol = 0.011) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to, over = {}) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: over[date.toISOString().slice(0, 10)] || 'present' })));
const rec = async (code, p = period) => ok(await sa.get(`${PR}/periods/${p.id}/records/${E[code]._id}`));
const exc = async (code, p = period) => ok(await sa.get(`${PR}/periods/${p.id}/exceptions?employeeId=${E[code]._id}&limit=100`)).items;
const codesOf = async (code, p) => (await exc(code, p)).map((x) => x.code);
const recalc = async (p = period, reason) => ok(await sa.post(`${PR}/periods/${p.id}/recalculate`).send({ reason }));
const rule = async (body, status = 201) => ok(await sa.post(`${ST}/rules`).send(body), status);
const taxPut = async (code, body, fy = '2026-27') => ok(await sa.put(`${ST}/employees/${E[code]._id}/tax`).send({ financialYear: fy, reason: 'test setup', ...body }));
const MONTH = (m, last) => ({ payrollMonth: `2026-${m}`, startDate: `2026-${m}-01`, endDate: `2026-${m}-${last}`, cutoffDate: `2026-${m}-25`, paymentDate: `2026-${String(+m + 1).padStart(2, '0')}-01` });
const WB_SLABS = [{ from: 0, to: 10000, amount: 0 }, { from: 10001, to: 15000, amount: 110 }, { from: 15001, to: 25000, amount: 130 }, { from: 25001, to: 40000, amount: 150 }, { from: 40001, amount: 200 }];
const NEW_REGIME = { ruleType: 'tds', name: 'New regime FY26-27', financialYear: '2026-27', regime: 'new', regimeName: 'New regime', effectiveFrom: '2026-04-01', standardDeduction: 75000, rebateLimit: 1200000, rebateAmount: 60000, cessRate: 4,
  taxSlabs: [{ from: 0, to: 400000, rate: 0 }, { from: 400000, to: 800000, rate: 5 }, { from: 800000, to: 1200000, rate: 10 }, { from: 1200000, to: 1600000, rate: 15 }, { from: 1600000, to: 2000000, rate: 20 }, { from: 2000000, to: 2400000, rate: 25 }, { from: 2400000, rate: 30 }] };
const OLD_REGIME = { ruleType: 'tds', name: 'Old regime FY26-27', financialYear: '2026-27', regime: 'old', regimeName: 'Old regime', effectiveFrom: '2026-04-01', standardDeduction: 50000, rebateLimit: 500000, rebateAmount: 12500, cessRate: 4, allowDeclarations: true,
  deductionSections: [{ code: '80C', name: 'Investments', limit: 150000 }], taxSlabs: [{ from: 0, to: 250000, rate: 0 }, { from: 250000, to: 500000, rate: 5 }, { from: 500000, to: 1000000, rate: 20 }, { from: 1000000, rate: 30 }] };

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init(), PayrollStatutoryRecord.init(), StatutoryRule.init(), EmployeeTaxDetail.init()]);
  [sa, hrAdmin, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  const org = await Organization.findOne({ code: 'RLC' }); orgId = org._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'Special', code: 'SPL', amount: 5000, displayOrder: 3 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 4 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 5 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);

  const keep = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07'];
  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const base = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  for (const c of keep) E[c] = await Employee.create({ organizationId: orgId, employeeId: c, firstName: c, lastName: 'Stat', officialEmail: `${c.toLowerCase()}@stat.test`, departmentId: base.departmentId, designationId: base.designationId, locationId: base.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01'), gender: 'male' });
  for (const [c, state, inputs] of [['S01', 'West Bengal'], ['S02', 'West Bengal', { BASIC: 10000, SPL: 3000 }], ['S03', 'Maharashtra'], ['S04', 'West Bengal'], ['S05', 'West Bengal', { BASIC: 100000 }], ['S06', 'West Bengal', { BASIC: 100000 }], ['S07', 'Goa']])
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[c]._id, effectiveFrom: '2026-01-01', state, inputs }), 201);
  for (const c of keep) { await present(E[c], '2026-04-01', '2026-04-30', c === 'S04' ? { '2026-04-06': 'absent', '2026-04-07': 'absent', '2026-04-08': 'absent' } : {}); await present(E[c], '2026-05-01', '2026-05-31', c === 'S01' ? { '2026-05-04': 'absent' } : {}); }
}, { timeout: 180000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('PF configuration (CTC module, reused)', () => {
  test('PF with EPS, ceiling and maximum; overlapping configurations for the same scope are refused', async () => {
    const pf = ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, epsRate: 8.33, epsWageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);
    assert.equal(pf.epsRate, 8.33); assert.equal(pf.version, 1);
    const dup = await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-03-01', status: 'active' });
    assert.equal(dup.status, 400); assert.match(JSON.stringify(dup.body), /Overlaps an active PF configuration/);
    assert.equal((await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, epsRate: 150, applicableComponents: ['BASIC'], effectiveFrom: '2027-01-01', state: 'Kerala' })).status, 400); // EPS is a percentage
    ok(await sa.put(`${CT}/pf-configs/${pf.id}`).send({ ...pf, maxContribution: '' })); // an edit keeps the previous version
    assert.equal((await PfConfig.findById(pf.id)).history.length, 1); assert.equal((await PfConfig.findById(pf.id)).version, 2);
  });
});

describe('statutory rules: configuration, validation, overlap', () => {
  test('ESI rule: rates, eligibility, and clear validation errors', async () => {
    const bad1 = await sa.post(`${ST}/rules`).send({ ruleType: 'esi', employeeRate: -1, employerRate: 3.25, effectiveFrom: '2026-04-01' });
    assert.equal(bad1.status, 400); assert.match(JSON.stringify(bad1.body), /Employee rate must be a percentage/);
    assert.equal((await sa.post(`${ST}/rules`).send({ ruleType: 'esi', employeeRate: 0.75, employerRate: 3.25 })).status, 400); // effective date required
    assert.equal((await sa.post(`${ST}/rules`).send({ ruleType: 'pf', employeeRate: 1 })).status, 400); // PF lives in the CTC module
    const r = await rule({ ruleType: 'esi', name: 'ESI', employeeRate: 0.75, employerRate: 3.25, eligibility: { maxWage: 21000 }, effectiveFrom: '2026-04-01', roundingRule: 'nearest', decimalPrecision: 0, organizationId: 'ignored' });
    assert.equal(r.version, 1); assert.equal(r.status, 'active');
    assert.equal(String((await StatutoryRule.findById(r.id)).organizationId), String(orgId)); // taken from the session, not the request
  });
  test('Professional Tax: different slabs per state; overlapping slabs are refused', async () => {
    const overlap = await sa.post(`${ST}/rules`).send({ ruleType: 'pt', state: 'Kerala', slabs: [{ from: 0, to: 10000, amount: 0 }, { from: 9000, to: 20000, amount: 50 }], effectiveFrom: '2026-04-01' });
    assert.equal(overlap.status, 400); assert.match(JSON.stringify(overlap.body), /overlap/);
    await rule({ ruleType: 'pt', name: 'West Bengal PT', state: 'West Bengal', slabs: WB_SLABS, effectiveFrom: '2026-04-01' });
    await rule({ ruleType: 'pt', name: 'Maharashtra PT', state: 'Maharashtra', slabs: [{ from: 0, to: 7500, amount: 0 }, { from: 7501, to: 10000, amount: 175 }, { from: 10001, amount: 200, monthOverrides: [{ month: 2, amount: 300 }] }], effectiveFrom: '2026-04-01' });
    const all = ok(await sa.get(`${ST}/rules?ruleType=pt`)).items; assert.deepEqual(all.map((x) => x.state).sort(), ['Maharashtra', 'West Bengal']);
  });
  test('an overlapping active rule with the same applicability is refused; a different state is not', async () => {
    const clash = await sa.post(`${ST}/rules`).send({ ruleType: 'pt', state: 'west bengal', slabs: WB_SLABS, effectiveFrom: '2026-06-01' });
    assert.equal(clash.status, 409); assert.match(clash.body.error, /overlaps an active PT rule/i);
    await rule({ ruleType: 'pt', name: 'Kerala PT', state: 'Kerala', slabs: [{ from: 0, amount: 100 }], effectiveFrom: '2026-04-01' });
    assert.equal((await sa.post(`${ST}/rules`).send({ ruleType: 'esi', employeeRate: 1, employerRate: 2, effectiveFrom: '2026-05-01' })).status, 409); // ESI already covers every state
    const inactive = await rule({ ruleType: 'esi', name: 'Draft ESI', employeeRate: 1, employerRate: 2, effectiveFrom: '2026-05-01', status: 'inactive' });
    assert.equal((await sa.post(`${ST}/rules/${inactive.id}/status`).send({ status: 'active', reason: 'try it' })).status, 409); // cannot be activated over an active one
    assert.equal((await sa.post(`${ST}/rules/${inactive.id}/status`).send({ status: 'active' })).status, 400); // a reason is required
  });
  test('Labour Welfare Fund rule: fixed amounts, half-yearly months', async () => {
    assert.equal((await sa.post(`${ST}/rules`).send({ ruleType: 'lwf', state: 'Maharashtra', frequency: 'half_yearly', employeeAmount: 12, employerAmount: 36, effectiveFrom: '2026-04-01' })).status, 400); // months are required
    const l = await rule({ ruleType: 'lwf', state: 'Maharashtra', frequency: 'half_yearly', deductionMonths: [6, 12], employeeAmount: 12, employerAmount: 36, effectiveFrom: '2026-04-01' });
    assert.deepEqual(l.deductionMonths, [6, 12]);
  });
});

describe('payroll calculation with PF, ESI and Professional Tax', () => {
  test('process April: statutory wage, PF with EPS, ESI, PT are separate lines; structure PF lines are not counted twice', async () => {
    period = ok(await sa.post(`${PR}/periods`).send(MONTH('04', '30')), 201);
    ok(await sa.post(`${PR}/periods/${period.id}/process`).send({}));
    const r = await rec('S01');
    const d = r.statutoryDetail;
    assert.equal(r.grossEarnings, 47000);
    assert.equal(d.pf.employee, 1800); assert.equal(d.pf.employer, 1800); assert.equal(d.pf.pfWage, 15000); assert.equal(d.pf.statutoryWage, 30000);
    assert.equal(d.pf.eps, 1249.5); assert.equal(d.pf.employerPf, 550.5); // 8.33% of the ceiling is the pension share of the employer's 12%
    assert.equal(d.esi.applicable, false); assert.match(d.esi.reason, /above the eligibility limit/);
    assert.equal(d.pt.amount, 200); assert.equal(d.pt.slab.from, 40001);
    assert.equal(r.statutory.employeeTotal, 2000); assert.equal(r.deductionsDetail.statutory.total, 2000); assert.equal(r.deductions, 2000);
    assert.equal(r.netPay, 45000); assert.equal(r.employerCost, 48800);
    assert.ok(r.components.find((c) => c.code === 'PFEE').replacedByStatutory);
    assert.deepEqual(d.order.slice(0, 5), ['Earnings after loss of pay', 'Statutory wage', 'PF', 'ESI', 'Professional Tax']);
    assert.equal(d.rules.find((x) => x.type === 'pf').version, 2);
  });
  test('gross, statutory wage, taxable income, net pay and employer cost are different things', async () => {
    const r = await rec('S04');
    assert.equal(r.grossEarnings, 47000); assert.equal(r.lop.amount, 4700);
    assert.equal(r.statutoryDetail.wages.pf, 27000); // BASIC after 10% loss of pay, before the PF ceiling
    assert.equal(r.statutoryDetail.pf.pfWage, 15000); assert.equal(r.statutoryDetail.pf.employee, 1800);
    assert.equal(r.statutoryDetail.wages.pt, 42300); assert.equal(r.statutoryDetail.pt.amount, 200);
    assert.equal(r.statutoryWage, 27000); assert.equal(r.netPay, 40300); assert.equal(r.employerCost, 47000 - 4700 + 1800);
    assert.notEqual(r.statutoryWage, r.grossEarnings);
  });
  test('ESI applies only to an eligible employee, and shows wage, employee and employer shares', async () => {
    const r = await rec('S02'), d = r.statutoryDetail;
    assert.equal(r.grossEarnings, 17000);
    assert.equal(d.esi.applicable, true); assert.equal(d.esi.statutoryWage, 17000); assert.equal(d.esi.employee, 128); assert.equal(d.esi.employer, 553);
    assert.equal(d.pf.pfWage, 10000); assert.equal(d.pf.employee, 1200); assert.equal(d.pf.eps, 833); assert.equal(d.pf.employerPf, 367);
    assert.equal(d.pt.amount, 130);
    assert.equal(r.statutory.employeeTotal, 1458); assert.equal(r.netPay, 15542); assert.equal(r.statutory.employerTotal, 1753);
    assert.equal((await rec('S03')).statutoryDetail.esi.applicable, false);
  });
  test('Professional Tax is state-specific, and a non-monthly frequency only deducts in its months', async () => {
    assert.equal((await rec('S01')).statutoryDetail.pt.amount, 200);
    assert.equal((await rec('S03')).statutoryDetail.pt.rule.state, 'Maharashtra');
    const mh = (await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'pt', state: 'Maharashtra' })).toObject();
    const x = (monthNo, wage = 47000) => ({ env: { rules: [mh] }, rec: { components: [{ code: 'BASIC', type: 'earning', payable: wage, fullMonthly: wage }] }, lopRatio: 0, money: {}, ctx: { asOf: new Date('2026-04-01'), state: 'Maharashtra', employeeCategory: '' }, info: {}, e: {}, monthNo });
    assert.equal(S.calcPt(x(2)).amount, 300); // February override
    assert.equal(S.calcPt(x(3)).amount, 200);
    assert.equal(S.calcPt(x(3, 9000)).amount, 175);
    const half = { ...mh, frequency: 'half_yearly', deductionMonths: [9, 3] };
    assert.equal(S.calcPt({ ...x(4), env: { rules: [half] } }).deducted, false); assert.equal(S.calcPt({ ...x(9), env: { rules: [half] } }).amount, 200);
    assert.equal(S.calcPt({ ...x(4), ctx: { asOf: new Date('2026-04-01'), state: 'Assam' } }).missing !== undefined, true); // no rule for that state
  });
  test('Labour Welfare Fund: employee and employer amounts, only in the configured months', async () => {
    const lwf = (await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'lwf' })).toObject();
    const x = (monthNo) => ({ env: { rules: [lwf] }, rec: { components: [{ code: 'BASIC', type: 'earning', payable: 30000, fullMonthly: 30000 }] }, lopRatio: 0, money: {}, ctx: { asOf: new Date('2026-04-01'), state: 'Maharashtra', employeeCategory: '' }, info: {}, e: {}, monthNo });
    const june = S.calcContribution('lwf', x(6)), april = S.calcContribution('lwf', x(4));
    assert.equal(june.employee, 12); assert.equal(june.employer, 36); assert.equal(april.deducted, false); assert.equal(april.employee, 0);
  });
  test('exemptions and the PF exemption flag', async () => {
    const pt = (await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'pt', state: 'West Bengal' })).toObject();
    const x = { env: { rules: [{ ...pt, exemption: { wageBelow: 20000, note: 'low wage' } }] }, rec: { components: [{ code: 'BASIC', type: 'earning', payable: 17000, fullMonthly: 17000 }] }, lopRatio: 0, money: {}, ctx: { asOf: new Date('2026-04-01'), state: 'West Bengal', employeeCategory: '' }, info: {}, e: { gender: 'female' }, monthNo: 4 };
    const r = S.calcPt(x); assert.equal(r.amount, 0); assert.equal(r.exempt, true); assert.match(r.reason, /exempt limit/);
    ok(await sa.put(`${ST}/employees/${E.S03._id}/statutory-info`).send({ pfExempt: true, reason: 'Opted out under the PF scheme rules' }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    const r3 = await rec('S03'); assert.equal(r3.statutoryDetail.pf.applicable, false); assert.match(r3.statutoryDetail.pf.reason, /PF-exempt/); assert.equal(r3.statutory.pf, 0);
    ok(await sa.put(`${ST}/employees/${E.S03._id}/statutory-info`).send({ pfExempt: false, reason: 'Back in PF' }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await rec('S03')).statutory.pf, 1800);
    assert.equal((await sa.put(`${ST}/employees/${E.S03._id}/statutory-info`).send({ pfExempt: true })).status, 400); // a reason is required
    assert.equal((await sa.put(`${ST}/employees/${E.S03._id}/statutory-info`).send({ uan: '123' })).status, 400);
  });
  test('PF eligibility follows the effective configuration: none in effect is an exception, not a silent zero', async () => {
    const pf = await PfConfig.findOne({ organizationId: orgId });
    await PfConfig.updateOne({ _id: pf._id }, { effectiveFrom: new Date('2026-06-01') });
    await recalc();
    assert.ok((await exc('S01')).some((x) => x.code === 'missing_statutory_rule' && x.severity === 'error' && /No PF configuration/.test(x.message)));
    await PfConfig.updateOne({ _id: pf._id }, { effectiveFrom: new Date('2026-01-01') });
    await recalc();
    assert.equal((await rec('S01')).statutory.pf, 1800);
  });
  test('missing UAN / ESI number are exceptions only when the organization requires them', async () => {
    assert.ok(!(await codesOf('S02')).includes('missing_pf_info'));
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30, requireStatutoryInfo: true }));
    await recalc();
    const c = await codesOf('S02'); assert.ok(c.includes('missing_pf_info') && c.includes('missing_esi_info'));
    assert.ok(!(await codesOf('S01')).includes('missing_esi_info')); // not covered by ESI
    ok(await sa.put(`${ST}/employees/${E.S02._id}/statutory-info`).send({ uan: '123456789012', esiNumber: '1234567890' }));
    await recalc(); assert.ok(!(await codesOf('S02')).some((x) => ['missing_pf_info', 'missing_esi_info'].includes(x)));
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30, requireStatutoryInfo: false }));
  });
});

describe('TDS', () => {
  test('TDS rules per financial year and regime; the regimes of a year can be listed', async () => {
    assert.equal((await sa.post(`${ST}/rules`).send({ ...NEW_REGIME, taxSlabs: [{ from: 0, to: 400000, rate: 0 }, { from: 300000, rate: 5 }] })).status, 400); // overlapping slabs
    await rule(NEW_REGIME); await rule(OLD_REGIME);
    assert.equal((await sa.post(`${ST}/rules`).send({ ...NEW_REGIME, effectiveFrom: '2026-09-01' })).status, 409); // same year and regime
    const reg = ok(await sa.get(`${ST}/regimes?financialYear=2026-27`)).regimes; assert.deepEqual(reg.map((r) => r.regime).sort(), ['new', 'old']);
    assert.deepEqual(ok(await sa.get(`${ST}/regimes?financialYear=2025-26`)).regimes, []);
  });
  test('missing tax regime and missing PAN are exceptions; TDS is not guessed', async () => {
    await recalc();
    const c = await codesOf('S05'); assert.ok(c.includes('missing_tax_regime') && c.includes('missing_pan'));
    const r = await rec('S05'); assert.equal(r.statutory.tds, 0); assert.equal(r.statutoryDetail.tds.applicable, false);
    assert.equal((await exc('S05')).find((x) => x.code === 'missing_tax_regime').severity, 'error');
  });
  test('tax regime selection: only a configured regime is accepted; PAN status; PAN is never exposed', async () => {
    const t = await sa.put(`${ST}/employees/${E.S05._id}/tax`).send({ financialYear: '2026-27', regime: 'fantasy', reason: 'x' });
    assert.equal(t.status, 400); assert.match(JSON.stringify(t.body), /not configured/);
  });
  test('regime set; PAN applied for = warning, PAN on file = none', async () => {
    await taxPut('S05', { regime: 'new', panStatus: 'applied_for' });
    await recalc();
    const x = (await exc('S05')).find((e) => e.code === 'missing_pan'); assert.equal(x.severity, 'warning');
    await Employee.updateOne({ _id: E.S05._id }, { panEnc: encrypt('ABCDE1234F'), panHint: '1234' });
    const info = ok(await sa.get(`${ST}/employees/${E.S05._id}/tax?financialYear=2026-27`));
    assert.equal(info.pan.onFile, true); assert.ok(!JSON.stringify(info).includes('ABCDE1234F')); assert.ok(!JSON.stringify(info).includes(E.S05.panEnc || 'zzzz'));
    await recalc(); assert.ok(!(await codesOf('S05')).includes('missing_pan'));
  });
  test('new regime: annual estimated income, tax with cess, remaining tax spread over the remaining periods', async () => {
    const t = (await rec('S05')).statutoryDetail.tds;
    assert.equal(t.regime, 'new'); assert.equal(t.taxableIncome, 145000); assert.equal(t.annualEstimatedIncome, 1740000);
    assert.equal(t.annualTaxableIncome, 1665000); assert.equal(t.estimatedAnnualTax, 138320); assert.equal(t.taxAlreadyDeducted, 0); assert.equal(t.remainingTax, 138320);
    assert.equal(t.remainingPeriods, 12); near(t.current, 11526.67);
    assert.equal((await rec('S05')).statutory.tds, t.current); assert.equal((await rec('S05')).taxableIncome, 145000);
    // net pay carries the TDS: gross 145000 - PF 1800 - PT 200 - TDS
    near((await rec('S05')).netPay, 145000 - 1800 - 200 - t.current);
  });
  test('previous employer income and TDS, other income, tax already deducted elsewhere, adjustments', async () => {
    await taxPut('S05', { previousEmployment: { income: 500000, tds: 20000, employer: 'Old Co' }, otherIncome: 100000, taxDeductedElsewhere: 5000 });
    await recalc();
    const t = (await rec('S05')).statutoryDetail.tds;
    assert.equal(t.annualEstimatedIncome, 2340000); assert.equal(t.estimatedAnnualTax, 276900); assert.equal(t.taxAlreadyDeducted, 25000); assert.equal(t.previousEmployerTds, 20000);
    assert.equal(t.remainingTax, 251900); near(t.current, 20991.67);
    // a manual tax adjustment needs a reason and changes the estimate
    assert.equal((await sa.post(`${ST}/employees/${E.S05._id}/tax/adjustments`).send({ financialYear: '2026-27', kind: 'tax', amount: 1200 })).status, 400);
    ok(await sa.post(`${ST}/employees/${E.S05._id}/tax/adjustments`).send({ financialYear: '2026-27', kind: 'tax', amount: 1200, reason: 'Perquisite tax assessed' }), 201);
    await recalc(); assert.equal((await rec('S05')).statutoryDetail.tds.estimatedAnnualTax, 278100);
    ok(await sa.post(`${ST}/employees/${E.S05._id}/tax/adjustments`).send({ financialYear: '2026-27', kind: 'tax', amount: -1200, reason: 'Assessment withdrawn' }), 201);
    await recalc(); assert.equal((await rec('S05')).statutoryDetail.tds.estimatedAnnualTax, 276900);
  });
  test('old regime: only accepted declarations count, up to the section limit', async () => {
    await Employee.updateOne({ _id: E.S06._id }, { panEnc: encrypt('ABCDE5678G'), panHint: '5678' });
    await taxPut('S06', { regime: 'old', declarations: [{ section: '80C', amount: 200000, status: 'accepted' }, { section: '80C', amount: 50000, status: 'declared' }, { section: '80D', amount: 30000, status: 'accepted' }] });
    await recalc();
    const t = (await rec('S06')).statutoryDetail.tds;
    assert.equal(t.regime, 'old'); assert.equal(t.declarations, 150000); assert.equal(t.annualTaxableIncome, 1740000 - 50000 - 150000);
    assert.equal(t.estimatedAnnualTax, 285480); near(t.current, 23790);
    assert.ok(t.declarationSections.some((s) => s.code === '80D' && s.allowed === 0));
  });
  test('tax information of the other employees; small incomes pay no tax (rebate)', async () => {
    for (const c of ['S01', 'S02', 'S03', 'S04', 'S07']) { await Employee.updateOne({ _id: E[c]._id }, { panEnc: encrypt('ABCDE9999Z'), panHint: '9999' }); await taxPut(c, { regime: 'new' }); }
    await recalc();
    assert.equal((await rec('S02')).statutory.tds, 0); assert.equal((await rec('S01')).statutoryDetail.tds.estimatedAnnualTax, 0); // 564000 - 75000 is within the rebate
  });
  test('an invalid tax configuration is an exception: a regime that is no longer configured', async () => {
    const old = (await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'tds', regime: 'old' }));
    ok(await sa.post(`${ST}/rules/${old._id}/status`).send({ status: 'inactive', reason: 'Withdrawn for testing' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}`)).needsRecalc, true);
    await recalc();
    const x = (await exc('S06')).find((e) => e.code === 'invalid_tax_config'); assert.ok(x); assert.match(x.message, /old/);
    ok(await sa.post(`${ST}/rules/${old._id}/status`).send({ status: 'active', reason: 'Restored' }));
    await recalc(); assert.ok(!(await codesOf('S06')).includes('invalid_tax_config'));
  });
  test('tax calculation errors and invalid contributions are caught per employee', async () => {
    const tds = (await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'tds', regime: 'new' })).toObject();
    const x = { env: { rules: [tds], pfConfigs: [{ status: 'active', employeeRate: 150, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: new Date('2026-01-01'), _id: 'pf1' }], wageRules: [], cfg: {} },
      e: { panEnc: 'x', statutoryInfo: {} }, rec: { components: [{ code: 'BASIC', type: 'earning', payable: 30000, fullMonthly: 30000 }], grossEarnings: 30000, lop: {} }, lopRatio: 0, money: {}, adjustments: [], period: { financialYear: '2026-27', payrollMonth: '2026-04', startDate: new Date('2026-04-01'), endDate: new Date('2026-04-30') },
      ctx: { asOf: new Date('2026-04-01'), state: 'West Bengal', employeeCategory: '' }, taxDetail: { regime: 'new', declarations: 5 }, prior: [], env2: 0 };
    x.env.fyStartMonth = 4;
    const out = S.calcEmployee(x);
    assert.ok(out.exc.some((e) => e.code === 'tax_calculation_error')); assert.ok(out.exc.some((e) => e.code === 'invalid_contribution'));
  });
  test('an invalid rule that reached the database is reported, not trusted', async () => {
    await StatutoryRule.collection.insertOne({ organizationId: orgId, ruleType: 'pt', state: 'Goa', name: 'Broken', slabs: [{ from: 0, to: 20000, amount: 50 }, { from: 10000, amount: 100 }], effectiveFrom: new Date('2026-04-01'), status: 'active', version: 1, frequency: 'monthly', deductionMonths: [] });
    await recalc();
    const x = (await exc('S07')).find((e) => e.code === 'invalid_statutory_rule'); assert.ok(x); assert.match(x.message, /overlap/); assert.equal(x.severity, 'error');
    assert.equal((await rec('S07')).statutory.pt, 0);
  });
});

describe('minimum wage record', () => {
  const wr = (o) => ({ state: 'West Bengal', minimumWage: 5000, wagePeriod: 'monthly', enforcement: 'warning', effectiveFrom: '2026-01-01', status: 'active', ...o });
  test('Compliant, No Rule Found, Warning, Below Minimum Wage with the configured enforcement', async () => {
    const w = ok(await sa.post(`${CT}/wage-rules`).send(wr({})), 201);
    await recalc();
    let s1 = (await rec('S01')).statutoryDetail.minimumWage; assert.equal(s1.status, 'Compliant'); assert.equal(s1.applicableMinimumWage, 5000);
    const s3 = (await rec('S03')).statutoryDetail.minimumWage; assert.equal(s3.status, 'No Rule Found');
    assert.ok((await exc('S03')).some((x) => x.code === 'minimum_wage' && x.severity === 'warning' && /No minimum wage rule/.test(x.message)));
    ok(await sa.put(`${CT}/wage-rules/${w.id}`).send(wr({ minimumWage: 100000 })));
    await recalc();
    s1 = (await rec('S01')).statutoryDetail.minimumWage; assert.equal(s1.status, 'Warning'); assert.equal(s1.enforcement, 'warning'); assert.equal(s1.action, 'Warning only');
    assert.ok((await exc('S01')).some((x) => x.code === 'minimum_wage' && x.severity === 'warning'));
    await WageRule.updateOne({ _id: w.id }, { enforcement: 'block' });
    await recalc();
    s1 = (await rec('S01')).statutoryDetail.minimumWage; assert.equal(s1.status, 'Below Minimum Wage'); assert.match(s1.action, /Blocked/);
    assert.ok((await exc('S01')).some((x) => x.code === 'minimum_wage' && x.severity === 'error'));
    await WageRule.updateOne({ _id: w.id }, { enforcement: 'auto_adjust' });
    await recalc();
    s1 = (await rec('S01')).statutoryDetail.minimumWage; assert.equal(s1.status, 'Below Minimum Wage'); assert.match(s1.action, /Auto-adjusted/);
    await WageRule.deleteMany({ organizationId: orgId });
    await recalc(); assert.ok(!(await codesOf('S01')).includes('minimum_wage'));
  });
});

describe('statutory adjustments and negative net pay', () => {
  test('a manual statutory adjustment needs a target and a reason, and is audited', async () => {
    const b = { employeeId: E.S01._id, type: 'statutory_adjustment', amount: -50, reason: 'PT concession granted' };
    assert.equal((await sa.post(`${PR}/periods/${period.id}/inputs`).send(b)).status, 400); // no target
    assert.equal((await sa.post(`${PR}/periods/${period.id}/inputs`).send({ ...b, target: 'pt', reason: '' })).status, 400);
    const i = ok(await sa.post(`${PR}/periods/${period.id}/inputs`).send({ ...b, target: 'pt' }), 201);
    await recalc();
    const r = await rec('S01'); assert.equal(r.statutoryDetail.pt.amount, 200); assert.equal(r.statutory.pt, 150); assert.equal(r.statutoryDetail.adjustments[0].reason, 'PT concession granted');
    assert.equal(r.netPay, 47000 - 1800 - 150);
    ok(await sa.delete(`${PR}/periods/${period.id}/inputs/${i.id}`).send({ reason: 'Not approved' }));
    await recalc(); assert.equal((await rec('S01')).statutory.pt, 200);
    const log = await AuditLog.find({ organizationId: orgId, action: /Statutory Adjustment/ }).lean(); assert.equal(log.length, 2);
  });
  test('negative net pay is raised', async () => {
    const i = ok(await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: E.S02._id, type: 'recovery', amount: 90000, reason: 'Large recovery' }), 201);
    await recalc(); assert.ok((await exc('S02')).some((x) => x.code === 'negative_net_pay'));
    ok(await sa.delete(`${PR}/periods/${period.id}/inputs/${i.id}`).send({ reason: 'Entered in error' })); await recalc();
  });
});

describe('uniqueness, finalization, locking and history', () => {
  test('one statutory record per employee per period', async () => {
    assert.equal(await PayrollStatutoryRecord.countDocuments({ payrollPeriodId: period.id }), 7);
    await assert.rejects(PayrollStatutoryRecord.create({ organizationId: orgId, payrollPeriodId: period.id, employeeId: E.S01._id }), /duplicate key|E11000/);
    for (const idx of ['organizationId', 'employeeId', 'payrollPeriodId']) assert.ok((await PayrollStatutoryRecord.collection.indexes()).some((i) => i.key[idx]), idx);
    assert.ok((await StatutoryRule.collection.indexes()).some((i) => i.key.ruleType && i.key.state));
    assert.ok((await StatutoryRule.collection.indexes()).some((i) => i.key.effectiveFrom && i.key.effectiveTo));
  });
  test('required statutory exceptions block finalization until they are waived with a note', async () => {
    ok(await sa.post(`${PR}/periods/${period.id}/review`).send({})); ok(await sa.post(`${PR}/periods/${period.id}/approve`).send({}));
    const f = await sa.post(`${PR}/periods/${period.id}/finalize`).send({}); assert.equal(f.status, 409); assert.match(f.body.error, /must be resolved or waived/);
    const open = (await exc('S07')).find((x) => x.code === 'invalid_statutory_rule');
    assert.equal((await sa.post(`${PR}/periods/${period.id}/exceptions/${open.id}/waive`).send({ reason: '' })).status, 400);
    ok(await sa.post(`${PR}/periods/${period.id}/exceptions/${open.id}/waive`).send({ reason: 'Goa PT will be configured next month' }));
    const rest = ok(await sa.get(`${PR}/periods/${period.id}/exceptions?status=open&severity=error`)); assert.equal(rest.total, 0);
  });
  test('finalize locks statutory records; recalculation is refused', async () => {
    ok(await sa.post(`${PR}/periods/${period.id}/finalize`).send({}));
    assert.equal(await PayrollStatutoryRecord.countDocuments({ payrollPeriodId: period.id, finalized: true }), 7);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/recalculate`).send({})).status, 409);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/process`).send({})).status, 409);
  });
  test('a new rule version applies only from its effective date; the old version stays for historical payroll', async () => {
    const wb = await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'pt', state: 'West Bengal' });
    assert.equal(ok(await sa.get(`${ST}/rules?ruleType=pt&state=West Bengal`)).items[0].used, true);
    // a rule that payroll has used cannot be edited in place
    const edit = await sa.put(`${ST}/rules/${wb._id}`).send({ slabs: [{ from: 0, amount: 999 }], reason: 'try' });
    assert.equal(edit.status, 409); assert.match(edit.body.error, /Revise/);
    assert.equal((await sa.post(`${ST}/rules/${wb._id}/revise`).send({ effectiveFrom: '2026-05-01', slabs: [...WB_SLABS.slice(0, 4), { from: 40001, amount: 210 }] })).status, 400); // reason
    assert.equal((await sa.post(`${ST}/rules/${wb._id}/revise`).send({ effectiveFrom: '2026-01-01', reason: 'Too early', slabs: WB_SLABS })).status, 400);
    const v2 = ok(await sa.post(`${ST}/rules/${wb._id}/revise`).send({ effectiveFrom: '2026-05-01', reason: 'State revised the slabs', slabs: [...WB_SLABS.slice(0, 4), { from: 40001, amount: 210 }] }), 201);
    assert.equal(v2.version, 2); assert.equal(v2.effectiveFrom, '2026-05-01'); assert.equal(v2.supersedes, String(wb._id));
    const old = await StatutoryRule.findById(wb._id); assert.equal(old.effectiveTo.toISOString().slice(0, 10), '2026-04-30'); assert.equal(old.slabs.at(-1).amount, 200);
    const hist = ok(await sa.get(`${ST}/rules/${v2.id}/history`)).versions; assert.deepEqual(hist.map((h) => h.version), [2, 1]);
    // the finalized April payroll is untouched
    assert.equal((await rec('S01')).statutoryDetail.pt.amount, 200); assert.equal((await rec('S01')).statutoryDetail.rules.find((x) => x.type === 'pt').version, 1);
  });
  test('reopen needs a reason, unlocks; recalculating April still uses April\'s rule version; it finalizes again', async () => {
    assert.equal((await sa.post(`${PR}/periods/${period.id}/reopen`).send({ reason: '' })).status, 400);
    ok(await sa.post(`${PR}/periods/${period.id}/reopen`).send({ reason: 'Correct a tax declaration' }));
    assert.equal(await PayrollStatutoryRecord.countDocuments({ payrollPeriodId: period.id, finalized: true }), 0);
    await recalc(period, 'After reopening');
    assert.equal((await rec('S01')).statutoryDetail.pt.amount, 200); assert.equal((await rec('S01')).statutoryDetail.rules.find((x) => x.type === 'pt').version, 1);
    const open = await exc('S07'); for (const x of open.filter((e) => e.severity === 'error' && e.status === 'open')) ok(await sa.post(`${PR}/periods/${period.id}/exceptions/${x.id}/waive`).send({ reason: 'Still waived' }));
    ok(await sa.post(`${PR}/periods/${period.id}/review`).send({})); ok(await sa.post(`${PR}/periods/${period.id}/approve`).send({})); ok(await sa.post(`${PR}/periods/${period.id}/finalize`).send({}));
  });
});

describe('May: new rule version, TDS across periods, comparison with April', () => {
  test('May uses the new PT version; TDS keeps spreading the remaining tax', async () => {
    may = ok(await sa.post(`${PR}/periods`).send(MONTH('05', '31')), 201);
    ok(await sa.post(`${PR}/periods/${may.id}/process`).send({}));
    const r = await rec('S01', may); assert.equal(r.statutoryDetail.pt.amount, 210); assert.equal(r.statutoryDetail.rules.find((x) => x.type === 'pt').version, 2);
    assert.equal(r.lop.days, 1);
    const t = (await rec('S05', may)).statutoryDetail.tds;
    assert.equal(t.remainingPeriods, 11); assert.equal(t.estimatedAnnualTax, 276900); near(t.deductedInEarlierPeriods, 20991.67); near(t.taxAlreadyDeducted, 45991.67); near(t.current, 20991.67, 0.05);
    assert.equal((await rec('S05')).statutoryDetail.rules.find((x) => x.type === 'pt').version, 1);
  });
  test('statutory comparison with the previous month highlights significant changes and gives reasons', async () => {
    const c = ok(await sa.get(`${ST}/periods/${may.id}/comparison?pct=1&min=100`));
    assert.equal(c.previous.payrollMonth, '2026-04'); assert.ok(c.metrics.some((m) => m.key === 'employerCost'));
    for (const k of ['gross', 'pf', 'esi', 'pt', 'tds', 'otherDeductions', 'netPay', 'employerContributions', 'employerCost']) assert.ok(k in c.totals, k);
    const s1 = c.items.find((i) => i.code === 'S01'); assert.ok(s1.significant);
    assert.equal(s1.cells.pt.change, 10); assert.ok(s1.reasons.some((x) => /Professional Tax rule changed/.test(x))); assert.ok(s1.reasons.some((x) => /Loss of pay changed from 0 to 1/.test(x)));
    assert.ok(s1.cells.netPay.change < 0);
    const s4 = c.items.find((i) => i.code === 'S04'); assert.ok(s4.cells.netPay.change > 0); assert.ok(s4.reasons.some((x) => /Loss of pay changed from 3 to 0/.test(x)));
    assert.equal(ok(await sa.get(`${ST}/periods/${period.id}/comparison`)).previous, null); // nothing before April
  });
});

describe('audit', () => {
  test('rule, tax, adjustment, recalculation, reopen and finalization are audited with user, time, period and reason; never PAN', async () => {
    const log = await AuditLog.find({ organizationId: orgId }).lean();
    const has = (a) => log.filter((l) => l.action === a);
    for (const a of ['Statutory Rule Created', 'Statutory Rule Revised', 'Statutory Rule Deactivated', 'Statutory Rule Activated', 'Employee Tax Information Updated', 'Employee Tax Adjustment Added', 'Employee Statutory Information Updated', 'Payroll Statutory Recalculated', 'Payroll Statutory Adjustment Added', 'Payroll Reopened', 'Payroll Finalized']) assert.ok(has(a).length, a);
    const dev = has('Statutory Rule Deactivated')[0]; assert.equal(dev.userName, 'Rajesh Iyer'); assert.equal(dev.reason, 'Withdrawn for testing'); assert.ok(dev.at);
    assert.equal(has('Payroll Statutory Recalculated')[0].payrollMonth, '2026-04'); assert.ok(has('Payroll Reopened')[0].reason);
    assert.equal(has('Employee Tax Information Updated')[0].employeeCode.startsWith('S0'), true);
    const text = JSON.stringify(log); assert.ok(!/ABCDE\d{4}[A-Z]/.test(text), 'no PAN in the audit log'); assert.ok(!/panEnc/.test(text));
    assert.ok(!/\b138320\b|\b276900\b/.test(JSON.stringify(log.map((l) => l.detail))), 'no tax amounts in audit details');
  });
});

describe('RBAC: only the Super Admin configures or processes statutory payroll', () => {
  test('HR Admin, Manager and Employee are refused on every statutory API and on payroll finalization and reopening, and nothing changes', async () => {
    const rid = String((await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'esi' }))._id), eid = String(E.S01._id);
    const calls = [
      ['get', `${ST}/meta`], ['get', `${ST}/rules`], ['post', `${ST}/rules`, { ruleType: 'esi', employeeRate: 1, employerRate: 1, effectiveFrom: '2030-01-01' }], ['put', `${ST}/rules/${rid}`, { employeeRate: 5, reason: 'x y z' }],
      ['post', `${ST}/rules/${rid}/revise`, { effectiveFrom: '2030-01-01', reason: 'x y z' }], ['post', `${ST}/rules/${rid}/status`, { status: 'inactive', reason: 'x y z' }], ['get', `${ST}/rules/${rid}/history`], ['get', `${ST}/regimes?financialYear=2026-27`],
      ['get', `${ST}/employees/${eid}/tax?financialYear=2026-27`], ['put', `${ST}/employees/${eid}/tax`, { financialYear: '2026-27', regime: 'old', reason: 'x y z' }], ['post', `${ST}/employees/${eid}/tax/adjustments`, { financialYear: '2026-27', kind: 'tax', amount: 5, reason: 'x y z' }],
      ['put', `${ST}/employees/${eid}/statutory-info`, { uan: '123456789012' }], ['get', `${ST}/periods/${may.id}/comparison`],
      ['post', `${PR}/periods/${may.id}/process`, {}], ['post', `${PR}/periods/${may.id}/recalculate`, {}], ['post', `${PR}/periods/${may.id}/finalize`, {}], ['post', `${PR}/periods/${period.id}/reopen`, { reason: 'because I can' }],
      ['post', `${PR}/periods/${may.id}/inputs`, { employeeId: eid, type: 'statutory_adjustment', target: 'pt', amount: -10, reason: 'because' }],
      ['post', `${CT}/pf-configs`, { employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2031-01-01' }],
    ];
    const snap = async () => [await StatutoryRule.countDocuments(), await EmployeeTaxDetail.countDocuments(), await PayrollStatutoryRecord.countDocuments(), await PayrollPeriod.find({ organizationId: orgId }).sort({ payrollMonth: 1 }).select('status').lean(), await PfConfig.countDocuments(), JSON.stringify((await Employee.findById(E.S01._id).lean()).statutoryInfo)];
    const before = await snap();
    for (const [who, a] of [['hr', hrAdmin], ['manager', manager], ['employee', employee]]) for (const [m, path, body] of calls) assert.equal((await a[m](path).send(body)).status, 403, `${who} ${m} ${path}`);
    assert.deepEqual(await snap(), before);
    assert.equal((await request(app).get(`${ST}/rules`)).status, 401);
  });
  test('a Super Admin working in Employee Mode has no statutory rights', async () => {
    const s = await as('admin@demohrms.com');
    ok(await s.put('/api/auth/mode').send({ mode: 'employee' }));
    assert.equal((await s.get(`${ST}/rules`)).status, 403); assert.equal((await s.put(`${ST}/employees/${E.S01._id}/tax`).send({ financialYear: '2026-27', regime: 'new', reason: 'x y z' })).status, 403);
    const perms = ok(await hrAdmin.get('/api/auth/me')).permissions; assert.ok(!perms.includes('statutoryConfig') && !perms.includes('employeeTax'));
    assert.ok(ok(await sa.get('/api/auth/me')).permissions.includes('statutoryConfig'));
  });
});

describe('multi-tenant isolation', () => {
  test('another organization sees none of these rules, tax details or statutory records and cannot reach them by id', async () => {
    assert.equal(ok(await acme.get(`${ST}/rules`)).items.length, 0);
    const rid = String((await StatutoryRule.findOne({ organizationId: orgId, ruleType: 'esi' }))._id);
    for (const [m, p, b] of [['put', `/rules/${rid}`, { employeeRate: 9, reason: 'x y z' }], ['post', `/rules/${rid}/revise`, { effectiveFrom: '2030-01-01', reason: 'x y z' }], ['post', `/rules/${rid}/status`, { status: 'inactive', reason: 'x y z' }], ['get', `/rules/${rid}/history`],
      ['get', `/employees/${E.S01._id}/tax?financialYear=2026-27`], ['put', `/employees/${E.S01._id}/tax`, { financialYear: '2026-27', regime: 'new', reason: 'x y z' }], ['post', `/employees/${E.S01._id}/tax/adjustments`, { financialYear: '2026-27', kind: 'tax', amount: 5, reason: 'x y z' }],
      ['put', `/employees/${E.S01._id}/statutory-info`, { uan: '123456789012' }], ['get', `/periods/${may.id}/comparison`]]) assert.equal((await acme[m](ST + p).send(b)).status, 404, `${m} ${p}`);
    // the same rule can exist in the other organization without clashing, and carries its own organizationId
    const a = ok(await acme.post(`${ST}/rules`).send({ ruleType: 'esi', employeeRate: 0.75, employerRate: 3.25, effectiveFrom: '2026-04-01' }), 201);
    assert.equal(String((await StatutoryRule.findById(a.id)).organizationId), String((await Organization.findOne({ code: 'ACM' }))._id));
    assert.equal(ok(await acme.get(`${ST}/rules`)).items.length, 1);
    for (const M of [StatutoryRule, EmployeeTaxDetail, PayrollStatutoryRecord]) assert.equal(await M.countDocuments({ organizationId: { $exists: false } }), 0);
    assert.equal(await PayrollStatutoryRecord.countDocuments({ organizationId: (await Organization.findOne({ code: 'ACM' }))._id }), 0);
    assert.equal(await StatutoryRule.countDocuments({ organizationId: orgId, ruleType: 'esi' }), 2);
  });
});
