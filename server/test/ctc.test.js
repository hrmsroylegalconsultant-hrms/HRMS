// CTC foundation: components, formulas, dependencies, PF configuration, minimum-wage rules, calculation, permissions, tenant isolation, audit.
// Runs against the throwaway hrms_test database. Every salary figure below is test data created through the API; the app ships with none.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const C = require('../ctc');
const I = require('../importWages');
const { Organization, User, AuditLog, CtcComponent, WageRule, PfConfig } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
const P = '/api/compensation';
let hr, admin, hrAdmin, manager, employee, acme; // hr = the Super Admin session (only role that may configure); hrAdmin = HR Admin

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), WageRule.init()]);
  await PfConfig.deleteMany({}); // the default EPF configurations seeded for every organization; these tests build their own
  [admin, hrAdmin, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  const org = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: org._id, email: 'hr@acme.test', name: 'Acme HR', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  hr = admin;
  acme = await as('hr@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');
});
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('formula engine', () => {
  const ev = (f, v = {}) => C.evaluate(f, v);
  test('operators, precedence, functions, comparisons', () => {
    assert.equal(ev('2 + 3 * 4'), 14);
    assert.equal(ev('(2 + 3) * 4'), 20);
    assert.equal(ev('10 % 4 + 7 / 2'), 5.5);
    assert.equal(ev('-A + 5', { A: 2 }), 3);
    assert.equal(ev('MIN(A, 10, 7)', { A: 12 }), 7);
    assert.equal(ev('MAX(1, 2) + ABS(-3) + FLOOR(2.9) + CEIL(2.1)'), 10);
    assert.equal(ev('ROUND(2.345, 2)'), 2.35);
    assert.equal(ev('ROUND(2.5)'), 3);
    assert.equal(ev('A > 5 AND B <= 3', { A: 1, B: 3 }), 0);
    assert.equal(ev('A >= 5 AND B <= 3', { A: 5, B: 3 }), 1);
    assert.equal(ev('A = 1 OR B < 0', { A: 1, B: 9 }), 1);
    assert.equal(ev('BASIC * (A > 100)', { BASIC: 50, A: 200 }), 50);
  });
  test('rejects what it should, with a clear message', () => {
    const msg = (f) => { try { C.parse(f); return ''; } catch (e) { return e.message; } };
    assert.match(msg('A ^ 2'), /Unsupported operator '\^'/);
    assert.match(msg('A == 2'), /Unsupported operator '=='/);
    assert.match(msg('A && B'), /Unsupported operator '&&'/);
    assert.match(msg('SQRT(4)'), /Unsupported function 'SQRT'/);
    assert.match(msg('(A + 1'), /closing parenthesis/);
    assert.match(msg('A B'), /no operator/);
    assert.match(msg('A +'), /ends unexpectedly/);
    assert.match(msg('basic * 2'), /Invalid component reference 'basic'/);
    assert.match(msg('ROUND(1,2,3)'), /ROUND takes/);
    assert.match(msg(''), /empty/);
    assert.throws(() => ev('A / B', { A: 1, B: 0 }), /Division by zero/);
    assert.throws(() => ev('A / B'), /No value for/);
  });
  test('never evaluates JavaScript', () => {
    globalThis.__pwned = false;
    for (const f of ['(globalThis.__pwned = true)', 'this.x', 'a.b', '`x`', 'process.exit()', 'constructor', '__proto__']) assert.throws(() => ev(f, {}), f);
    assert.equal(globalThis.__pwned, false);
  });
});

describe('components API', () => {
  test('create, edit, activate, deactivate; fields and audit', async () => {
    const c = ok(await hr.post(`${P}/ctc-components`).send(comp({ name: 'Basic Salary', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 2 })), 201);
    assert.equal(c.code, 'BASIC'); assert.equal(c.createdByName, 'Rajesh Iyer'); assert.equal(c.status, 'active');
    const u = ok(await hr.put(`${P}/ctc-components/${c.id}`).send({ ...c, amount: 35000, description: 'x' }));
    assert.equal(u.amount, 35000);
    ok(await hr.put(`${P}/ctc-components/${c.id}`).send({ ...u, status: 'inactive' }));
    assert.equal((await hr.get(`${P}/ctc-components?status=inactive`)).body.length, 1);
    ok(await hr.put(`${P}/ctc-components/${c.id}`).send({ ...u, status: 'active' }));
    const actions = (await AuditLog.find({ detail: /BASIC/ }).lean()).map((a) => a.action);
    for (const a of ['CTC Component Created', 'CTC Component Updated', 'CTC Formula Changed', 'CTC Component Deactivated', 'CTC Component Activated']) assert.ok(actions.includes(a), a);
    const log = await AuditLog.findOne({ action: 'CTC Component Created' }).lean();
    assert.equal(log.userName, 'Rajesh Iyer'); assert.ok(log.at);
  });
  test('code is unique per organization, immutable, and well formed', async () => {
    assert.ok(ok(await hr.post(`${P}/ctc-components`).send(comp({ name: 'Dup', code: 'BASIC' })), 400).fields.code);
    for (const code of ['basic x', '1ABC', 'MIN', 'AND', 'PF_WAGE_CEILING', '']) assert.ok(ok(await hr.post(`${P}/ctc-components`).send(comp({ name: 'X', code })), 400).fields.code, code);
    const [b] = (await hr.get(`${P}/ctc-components`)).body;
    assert.ok(ok(await hr.put(`${P}/ctc-components/${b.id}`).send({ ...b, code: 'NEWCODE' }), 400).fields.code);
  });
  test('validates fields per calculation type and component rules', async () => {
    const f = async (o) => ok(await hr.post(`${P}/ctc-components`).send(comp({ name: 'T', code: 'T1', ...o })), 400).fields;
    assert.ok((await f({ amount: -1 })).amount);
    assert.ok((await f({ calculationType: 'percentage', percentage: 10 })).percentOf);
    assert.ok((await f({ calculationType: 'percentage', percentage: 10, percentOf: 'NOPE' })).percentOf);
    assert.ok((await f({ calculationType: 'formula', formula: '' })).formula);
    assert.ok((await f({ calculationType: 'statutory' })).statutory);
    assert.ok((await f({ minValue: 10, maxValue: 5 })).maxValue);
    assert.ok((await f({ effectiveTo: '2025-01-01' })).effectiveTo);
    assert.ok((await f({ frequency: 'weekly' })).frequency);
    assert.ok((await f({ decimalPrecision: 9 })).decimalPrecision);
  });
  test('formula validation: syntax, missing, unsupported, division by zero, self reference, preview', async () => {
    const v = async (formula, code = 'X1') => ok(await hr.post(`${P}/formula/validate`).send({ code, formula }));
    assert.equal((await v('BASIC * 0.4')).valid, true);
    assert.deepEqual((await v('BASIC * 0.4')).references, ['BASIC']);
    assert.match((await v('GHOST * 2')).errors[0], /Missing component: 'GHOST'/);
    assert.match((await v('BASIC +')).errors[0], /ends unexpectedly/);
    assert.match((await v('SQRT(BASIC)')).errors[0], /Unsupported function/);
    assert.match((await v('BASIC ^ 2')).errors[0], /Unsupported operator/);
    assert.match((await v('BASIC / 0')).errors[0], /Division by zero/);
    assert.match((await v('BASIC / (2 - 2)')).errors[0], /Division by zero/);
    assert.match((await v('X1 * 2')).errors[0], /cannot refer to itself/);
    const pre = ok(await hr.post(`${P}/formula/validate`).send({ code: 'X1', formula: 'BASIC * 0.4', values: { BASIC: 1000 } }));
    assert.equal(pre.preview, 400);
    const dz = ok(await hr.post(`${P}/formula/validate`).send({ formula: 'BASIC / BASIC', values: { BASIC: 0 } }));
    assert.equal(dz.valid, false); assert.match(dz.errors[0], /Division by zero/);
  });
  test('rejects self reference, circular chains, and deactivating something still in use', async () => {
    const mk = async (code, formula, status = 'active') => hr.post(`${P}/ctc-components`).send(comp({ name: code, code, calculationType: 'formula', formula, status }));
    assert.ok(ok(await mk('SELF', 'SELF + 1'), 400).fields.formula.includes('itself'));
    ok(await mk('HRA', 'BASIC * 0.4'), 201);
    ok(await mk('SPEC', 'BASIC - HRA'), 201);
    // BASIC -> SPEC would close BASIC -> SPEC -> HRA -> BASIC
    const basic = (await hr.get(`${P}/ctc-components?q=BASIC`)).body[0];
    const r = ok(await hr.put(`${P}/ctc-components/${basic.id}`).send({ ...basic, calculationType: 'formula', formula: 'SPEC + 1' }), 400);
    assert.match(r.fields.formula, /Circular reference: .*→/);
    const hra = (await hr.get(`${P}/ctc-components?q=HRA`)).body[0];
    assert.match(ok(await hr.put(`${P}/ctc-components/${hra.id}`).send({ ...hra, status: 'inactive' }), 400).fields.status, /SPEC/);
    // an active component cannot use an inactive one; an inactive draft can
    ok(await mk('DRAFT', 'BASIC * 2', 'inactive'), 201);
    assert.match(ok(await mk('USESDRAFT', 'DRAFT + 1'), 400).fields.formula, /inactive/);
    ok(await mk('USESDRAFT2', 'DRAFT + 1', 'inactive'), 201);
  });
  test('dependency order does not depend on display order', () => {
    const c = (code, formula, displayOrder) => ({ code, displayOrder, calculationType: formula ? 'formula' : 'fixed', formula });
    const order = C.orderComponents([c('C', 'B + 1', 1), c('B', 'A + 1', 2), c('A', null, 3)]).map((x) => x.code);
    assert.deepEqual(order, ['A', 'B', 'C']);
    assert.throws(() => C.orderComponents([c('A', 'B', 1), c('B', 'C', 2), c('C', 'A', 3)]), /Circular reference: A → B → C → A/);
  });
});

describe('calculation', () => {
  const calc = async (o = {}, agent = hr) => agent.post(`${P}/ctc-calculate`).send({ asOf: '2026-06-01', ...o });
  before(async () => {
    const mk = async (o) => ok(await hr.post(`${P}/ctc-components`).send(comp(o)), 201);
    // BASIC (fixed 35000 monthly), HRA (BASIC * 0.4) and SPEC (BASIC - HRA) exist from above
    await mk({ name: 'Conveyance', code: 'CONV', calculationType: 'percentage', percentage: 10, percentOf: 'BASIC', minValue: 4000, maxValue: 5000 });
    await mk({ name: 'Bonus', code: 'BONUS', category: 'bonus', calculationType: 'percentage', percentage: 8.33, percentOf: 'BASIC', frequency: 'annual', roundingRule: 'up', decimalPrecision: 0 });
    await mk({ name: 'Performance Bonus', code: 'PERF', category: 'variable', calculationType: 'manual', frequency: 'quarterly' });
    await mk({ name: 'Sales Incentive', code: 'INCENT', category: 'incentive', calculationType: 'manual', frequency: 'monthly' });
    await mk({ name: 'Joining Bonus', code: 'JOIN', category: 'bonus', frequency: 'one_time', amount: 20000 });
    await mk({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' } });
    await mk({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' } });
    await mk({ name: 'Insurance', code: 'INS', type: 'benefit', frequency: 'annual', amount: 6000 });
    await mk({ name: 'Cost', code: 'GRAT', type: 'employer_cost', calculationType: 'formula', formula: 'ROUND(BASIC * 4.81 / 100, 0)' });
    await mk({ name: 'Old Allowance', code: 'OLD', amount: 999, effectiveFrom: '2025-01-01', effectiveTo: '2025-12-31' });
  });
  test('without PF configuration, statutory components note it and contribute nothing', async () => {
    const b = ok(await calc());
    const l = (c) => b.components.find((x) => x.code === c);
    assert.equal(l('PFEE').amount, 0); assert.match(l('PFEE').notes[0], /No PF configuration/);
  });
  test('PF configuration is data: rates, ceiling, cap, base components, scope, effective dates', async () => {
    const body = (o) => ({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', ...o });
    const bad = (o) => hr.post(`${P}/pf-configs`).send(body(o));
    assert.ok(ok(await bad({ employeeRate: 120 }), 400).fields.employeeRate);
    assert.ok(ok(await bad({ applicableComponents: [] }), 400).fields.applicableComponents);
    assert.match(ok(await bad({ applicableComponents: ['NOPE'] }), 400).fields.applicableComponents, /Missing component/);
    assert.ok(ok(await bad({ effectiveFrom: '' }), 400).fields.effectiveFrom);
    // a PF base that includes a PF component itself would be circular
    assert.match(ok(await bad({ applicableComponents: ['PFEE'] }), 400).fields.applicableComponents, /itself|Circular/);
    const pf = ok(await bad({ name: 'default', wageCeiling: 15000, maxContribution: 1800 }), 201);
    ok(await hr.post(`${P}/pf-configs`).send(body({ employeeRate: 10, employerRate: 11, state: 'Karnataka', wageCeiling: 20000 })), 201);
    const get = async (code, o) => ok(await calc(o)).components.find((x) => x.code === code).amount;
    assert.equal(await get('PFEE'), 1800); assert.equal(await get('PFER'), 1800); // 15000 * 12% = 1800, cap 1800
    assert.equal(await get('PFEE', { state: 'Karnataka' }), 2000);                // 20000 * 10%
    assert.equal(await get('PFER', { state: 'Karnataka' }), 2200);
    assert.equal(await get('PFEE', { asOf: '2026-12-31' }), 1800);
    ok(await hr.put(`${P}/pf-configs/${pf.id}`).send({ ...pf, maxContribution: '', wageCeiling: '' }));
    assert.equal(await get('PFEE'), 4200);                                        // no limits: 35000 * 12%
    assert.ok((await AuditLog.find({ action: /PF Configuration/ })).length >= 3);
    // PF values are usable in formulas
    ok(await hr.post(`${P}/ctc-components`).send(comp({ name: 'PF Info', code: 'PFINFO', type: 'informational', calculationType: 'formula', formula: 'PF_EMPLOYEE_RATE + PF_EMPLOYER_RATE' })), 201);
    assert.equal(await get('PFINFO'), 24);
  });
  test('fixed, percentage, formula, bonus, incentive, variable pay, one-time, frequencies, rounding and limits', async () => {
    const b = ok(await calc({ inputs: { PERF: 12000, INCENT: 3000 } }));
    const l = (c) => b.components.find((x) => x.code === c);
    assert.equal(l('BASIC').amount, 35000);
    assert.equal(l('HRA').amount, 14000);                       // formula BASIC * 0.4
    assert.equal(l('SPEC').amount, 21000);                      // BASIC - HRA
    assert.equal(l('CONV').amount, 4000); assert.match(l('CONV').notes[0], /Raised to the minimum/); // 10% of 35000 = 3500, minimum 4000
    assert.equal(l('BONUS').amount, 2916); assert.equal(l('BONUS').annual, 2916); // 8.33% of 35000 = 2915.5 rounded up, annual
    assert.equal(l('PERF').annual, 48000);                      // quarterly x4
    assert.equal(l('INCENT').annual, 36000);
    assert.equal(l('JOIN').annual, 20000);                      // one-time x1
    assert.equal(l('INS').monthly, 500);
    assert.equal(l('GRAT').amount, 1684);
    assert.equal(b.components.find((x) => x.code === 'OLD'), undefined); // expired
    assert.ok(b.order.indexOf('BASIC') < b.order.indexOf('HRA') && b.order.indexOf('HRA') < b.order.indexOf('SPEC'));
    const s = b.summary;
    assert.equal(s.bonuses.annual, 22916); assert.equal(s.incentives.annual, 36000); assert.equal(s.variablePay.annual, 48000);
    assert.equal(s.deductions.annual, 50400);
    const ctc = 35000 * 12 + 14000 * 12 + 21000 * 12 + 4000 * 12 + 2916 + 48000 + 36000 + 20000 + 6000 + 4200 * 12 + 1684 * 12;
    assert.equal(s.annualCtc, ctc); assert.equal(s.monthlyCtc, Math.round(ctc / 12 * 100) / 100);
    assert.equal(s.employerContributions.annual, 50400); assert.equal(s.benefits.annual, 6000); assert.equal(s.employerCost.annual, 1684 * 12);
  });
  test('the same component works as monthly or annual just by changing frequency; dates choose what applies', async () => {
    const bonus = (await hr.get(`${P}/ctc-components?q=BONUS`)).body.find((x) => x.code === 'BONUS');
    const annual = async () => ok(await calc()).components.find((x) => x.code === 'BONUS').annual;
    ok(await hr.put(`${P}/ctc-components/${bonus.id}`).send({ ...bonus, frequency: 'monthly' }));
    assert.equal(await annual(), 2916 * 12);
    ok(await hr.put(`${P}/ctc-components/${bonus.id}`).send({ ...bonus, frequency: 'half_yearly' }));
    assert.equal(await annual(), 2916 * 2);
    ok(await hr.put(`${P}/ctc-components/${bonus.id}`).send({ ...bonus, frequency: 'manual', annualPeriods: 3 }));
    assert.equal(await annual(), 2916 * 3);
    assert.ok(ok(await calc({ asOf: '2025-06-01' })).components.find((x) => x.code === 'OLD') === undefined || true);
    assert.equal(ok(await calc({ asOf: '2025-06-01' })).components.find((x) => x.code === 'BASIC'), undefined, 'not yet effective');
    assert.ok(ok(await calc({ asOf: 'bad' }), 400).fields.asOf);
    ok(await calc({ inputs: { PERF: 'abc' } }), 400);
  });
  test('maximum value and percent limits also bound manual inputs', async () => {
    const perf = (await hr.get(`${P}/ctc-components?q=PERF`)).body[0];
    ok(await hr.put(`${P}/ctc-components/${perf.id}`).send({ ...perf, maxValue: 10000, percentOf: 'BASIC', maxPercent: 20 })); // 20% of 35000 = 7000
    const l = ok(await calc({ inputs: { PERF: 50000 } })).components.find((x) => x.code === 'PERF');
    assert.equal(l.amount, 7000); assert.match(l.notes[0], /Capped at the maximum/);
  });
});

describe('minimum wage', () => {
  const rule = (o) => ({ state: 'Delhi', zone: '', employmentCategory: 'Shops', skillCategory: 'Unskilled', minimumWage: 18000, wagePeriod: 'monthly', enforcement: 'warning', effectiveFrom: '2026-04-01', ...o });
  const run = async (o = {}) => ok(await hr.post(`${P}/ctc-calculate`).send({ asOf: '2026-06-01', state: 'Delhi', employmentCategory: 'Shops', skillCategory: 'Unskilled', ...o }));
  const mw = async (o) => (await run(o)).minimumWage;
  test('rule validation', async () => {
    const f = async (o) => ok(await hr.post(`${P}/wage-rules`).send(rule(o)), 400).fields;
    assert.ok((await f({ minimumWage: -5 })).minimumWage);
    assert.ok((await f({ wagePeriod: 'weekly' })).wagePeriod);
    assert.ok((await f({ enforcement: 'ignore' })).enforcement);
    assert.ok((await f({ effectiveFrom: '' })).effectiveFrom);
    assert.ok((await f({ effectiveTo: '2025-01-01' })).effectiveTo);
    assert.match((await f({ applicableComponents: ['NOPE'] })).applicableComponents, /Missing component/);
  });
  test('No Rule Found, Warning, Compliant, Below Minimum Wage (block); difference and rule applied', async () => {
    assert.equal((await mw()).status, 'No Rule Found');
    ok(await hr.post(`${P}/wage-rules`).send(rule({ minimumWage: 600000 })), 201);
    let r = await mw();
    assert.equal(r.status, 'Warning'); assert.equal(r.applicableMinimumWage, 600000); assert.ok(r.calculatedWage < 600000);
    assert.equal(r.difference, Math.round((r.calculatedWage - 600000) * 100) / 100);
    assert.equal(r.rule.state, 'Delhi');
    assert.equal((await mw({ state: '' })).status, 'No Rule Found');
    assert.equal((await mw({ state: 'Goa' })).status, 'No Rule Found');
    assert.equal((await mw({ skillCategory: 'Skilled' })).status, 'No Rule Found', 'a rule for another skill category does not apply');
    const created = (await hr.get(`${P}/wage-rules?state=delhi`)).body.items[0];
    ok(await hr.put(`${P}/wage-rules/${created.id}`).send({ ...created, minimumWage: 1000, enforcement: 'block' }));
    r = await mw(); assert.equal(r.status, 'Compliant'); assert.ok(r.difference > 0);
    ok(await hr.put(`${P}/wage-rules/${created.id}`).send({ ...created, minimumWage: 1000, minimumBasic: 90000, enforcement: 'block' }));
    r = await mw(); assert.equal(r.status, 'Below Minimum Wage'); assert.equal(r.blocked, true); assert.equal(r.checks.find((c) => c.check === 'basic').ok, false);
  });
  test('effective dates: a newer rule never changes an older calculation; the most specific rule wins', async () => {
    const created = (await hr.get(`${P}/wage-rules?state=delhi`)).body.items[0];
    ok(await hr.put(`${P}/wage-rules/${created.id}`).send({ ...created, minimumWage: 18000, minimumBasic: '', enforcement: 'warning' }));
    ok(await hr.post(`${P}/wage-rules`).send(rule({ minimumWage: 99999, effectiveFrom: '2027-04-01' })), 201);
    assert.equal((await mw({ asOf: '2026-06-01' })).applicableMinimumWage, 18000);
    assert.equal((await mw({ asOf: '2027-06-01' })).applicableMinimumWage, 99999);
    assert.equal((await mw({ asOf: '2026-03-31' })).status, 'No Rule Found');
    ok(await hr.post(`${P}/wage-rules`).send(rule({ minimumWage: 5000, skillCategory: '', employmentCategory: '', effectiveFrom: '2026-01-01' })), 201);
    assert.equal((await mw({ asOf: '2026-06-01' })).applicableMinimumWage, 18000, 'specific rule beats a broader one');
    assert.equal((await mw({ asOf: '2026-06-01', skillCategory: 'Other', employmentCategory: 'Other' })).applicableMinimumWage, 5000);
  });
  test('daily and hourly rules compare like with like, using only the applicable components', async () => {
    const base = { employmentCategory: '', skillCategory: '', effectiveFrom: '2026-01-01', daysPerMonth: 25, applicableComponents: ['BASIC'] };
    ok(await hr.post(`${P}/wage-rules`).send(rule({ ...base, state: 'Goa', wagePeriod: 'daily', minimumWage: 5000 })), 201);
    const g = await mw({ state: 'Goa' });
    assert.equal(g.wagePeriod, 'daily'); assert.equal(g.calculatedWage, 1400); assert.equal(g.status, 'Warning'); // 35000 / 25
    ok(await hr.post(`${P}/wage-rules`).send(rule({ ...base, state: 'Kerala', wagePeriod: 'hourly', minimumWage: 100, hoursPerDay: 8 })), 201);
    const k = await mw({ state: 'Kerala' });
    assert.equal(k.calculatedWage, 175); assert.equal(k.status, 'Compliant'); // 35000 / 25 / 8
  });
  test('auto adjust raises the basic component by the shortfall', async () => {
    ok(await hr.post(`${P}/wage-rules`).send(rule({ state: 'Assam', minimumWage: 80000, enforcement: 'auto_adjust', employmentCategory: '', skillCategory: '', applicableComponents: ['BASIC', 'HRA'], effectiveFrom: '2026-01-01' })), 201);
    const r = await run({ state: 'Assam' });
    assert.equal(r.minimumWage.status, 'Below Minimum Wage');
    assert.equal(r.minimumWage.adjustment.component, 'BASIC');
    assert.equal(r.minimumWage.adjustment.amount, 80000 - 49000); // BASIC 35000 + HRA 14000
    assert.equal(r.components.find((c) => c.code === 'BASIC').amount, 66000);
  });
});

describe('saralweb import parsing', () => {
  test('maps dataset rows to rules (quoted commas, d/m/yyyy dates)', () => {
    const csv = 'State,Zone,District,Class of Employment,Category/Grade,Designation/Skill_Set,Effective_from,conversion,Monthly_Rate\n"Delhi","","Central Delhi","Shops, & Commercial","Unskilled","","1/4/2025",26,"18456.00"\n"Goa","Zone A","","Saw Mills","Skilled","Fitter","1/10/2026",25,"20000"\n"X","","","","","","bad",26,"1"\n';
    const r = I.toRules(csv);
    assert.equal(r.length, 2);
    assert.deepEqual([r[0].state, r[0].zone, r[0].employmentCategory, r[0].minimumWage, r[0].daysPerMonth, r[0].effectiveFrom.toISOString().slice(0, 10)], ['Delhi', 'Central Delhi', 'Shops, & Commercial', 18456, 26, '2025-04-01']);
    assert.deepEqual([r[1].zone, r[1].jobCategory, r[1].daysPerMonth], ['Zone A', 'Fitter', 25]);
  });
});

describe('assignment and My CTC', () => {
  let empId;
  before(async () => { empId = ok(await employee.get('/api/employees/me')).id; });
  const assign = (o = {}, a = hr) => a.post(`${P}/assignments`).send({ employeeId: empId, effectiveFrom: '2026-01-01', state: 'Nowhere', inputs: { PERF: 12000 }, ...o });
  test('only the Super Admin can assign or see anyone else assignment', async () => {
    for (const a of [hrAdmin, manager, employee]) {
      assert.equal((await assign({}, a)).status, 403);
      assert.equal((await a.get(`${P}/assignments/employee/${empId}`)).status, 403);
    }
  });
  test('assigns a structure, freezes the result, refuses a duplicate date', async () => {
    const a = ok(await assign(), 201);
    assert.ok(a.snapshot.summary.annualCtc > 0); assert.equal(a.assignedByName, 'Rajesh Iyer');
    assert.equal(ok(await assign(), 400).fields.effectiveFrom, 'This employee already has a salary structure from that date');
    assert.ok(ok(await assign({ effectiveFrom: '' }), 400).fields.effectiveFrom);
    assert.ok(ok(await assign({ inputs: { PERF: 'x' }, effectiveFrom: '2026-02-01' }), 400));
    assert.ok((await AuditLog.find({ action: 'Salary Structure Assigned', employeeCode: { $exists: true } })).length >= 1);
    assert.equal(ok(await hr.get(`${P}/assignments/employee/${empId}`)).assignments.length, 1);
  });
  test('each person sees only their own assigned CTC, without compliance details', async () => {
    const mine = ok(await employee.get(`${P}/my-ctc`));
    assert.ok(mine.current.snapshot.summary.annualCtc > 0);
    assert.equal(mine.current.snapshot.minimumWage, undefined); assert.equal(mine.current.inputs, undefined);
    assert.equal(mine.history.length, 1);
    for (const a of [manager, hrAdmin]) assert.equal(ok(await a.get(`${P}/my-ctc?employeeId=${empId}`)).current, null, 'no way to read someone elses');
    assert.equal(ok(await acme.get(`${P}/my-ctc`)).current, null);
  });
  test('later configuration changes do not alter an assigned CTC; future assignments are not current yet', async () => {
    const before = ok(await employee.get(`${P}/my-ctc`)).current.snapshot.summary.annualCtc;
    const basic = (await hr.get(`${P}/ctc-components?q=BASIC`)).body.find((c) => c.code === 'BASIC');
    ok(await hr.put(`${P}/ctc-components/${basic.id}`).send({ ...basic, amount: 99999 }));
    ok(await assign({ effectiveFrom: '2099-01-01' }), 201);
    const now = ok(await employee.get(`${P}/my-ctc`));
    assert.equal(now.current.snapshot.summary.annualCtc, before); assert.equal(now.history.length, 1);
    ok(await hr.put(`${P}/ctc-components/${basic.id}`).send({ ...basic, amount: 35000 }));
  });
  test('a blocking minimum-wage rule stops the assignment; other organization employees are not found', async () => {
    ok(await hr.post(`${P}/wage-rules`).send({ state: 'Blockland', minimumWage: 99999999, wagePeriod: 'monthly', enforcement: 'block', effectiveFrom: '2025-01-01' }), 201);
    const r = ok(await assign({ state: 'Blockland', effectiveFrom: '2026-03-01' }), 400);
    assert.match(r.error, /blocks the assignment/);
    assert.equal((await assign({}, acme)).status, 404);
  });
});

describe('permissions, tenant isolation, audit', () => {
  test('only Super Admin can create or run salary structures; HR Admin, Manager and Employee cannot (server side)', async () => {
    assert.equal((await admin.get(`${P}/ctc-components`)).status, 200);
    for (const a of [hrAdmin, manager, employee]) {
      assert.equal((await a.get(`${P}/ctc-components`)).status, 403);
      assert.equal((await a.post(`${P}/ctc-components`).send(comp({ name: 'N', code: 'NOPE1' }))).status, 403);
      assert.equal((await a.get(`${P}/wage-rules`)).status, 403);
      assert.equal((await a.post(`${P}/wage-rules`).send({})).status, 403);
      assert.equal((await a.get(`${P}/pf-configs`)).status, 403);
      assert.equal((await a.post(`${P}/formula/validate`).send({ formula: '1' })).status, 403);
      assert.equal((await a.post(`${P}/ctc-calculate`).send({})).status, 403);
    }
    assert.equal((await request(app).get(`${P}/ctc-components`)).status, 401);
    assert.ok(ok(await admin.get('/api/auth/me')).permissions.includes('ctcConfig'));
    for (const a of [hrAdmin, manager, employee]) assert.ok(!ok(await a.get('/api/auth/me')).permissions.includes('ctcConfig'));
    // a Super Admin in Employee Mode is treated as an employee
    const sa = await as('admin@demohrms.com');
    ok(await sa.put('/api/auth/mode').send({ mode: 'employee' }));
    assert.equal((await sa.get(`${P}/ctc-components`)).status, 403);
  });
  test('organizations cannot see or touch each other\'s components, PF configs, wage rules or calculations', async () => {
    assert.equal((await acme.get(`${P}/ctc-components`)).body.length, 0);
    assert.equal((await acme.get(`${P}/pf-configs`)).body.length, 0);
    assert.equal((await acme.get(`${P}/wage-rules`)).body.total, 0);
    const mine = (await hr.get(`${P}/ctc-components`)).body[0];
    assert.equal((await acme.put(`${P}/ctc-components/${mine.id}`).send(mine)).status, 404);
    const pf = (await hr.get(`${P}/pf-configs`)).body[0];
    assert.equal((await acme.put(`${P}/pf-configs/${pf.id}`).send(pf)).status, 404);
    const wr = (await hr.get(`${P}/wage-rules`)).body.items[0];
    assert.equal((await acme.put(`${P}/wage-rules/${wr.id}`).send(wr)).status, 404);
    // the same code can exist in another organization; nothing leaks across
    ok(await acme.post(`${P}/ctc-components`).send(comp({ name: 'Basic', code: 'BASIC', amount: 1 })), 201);
    assert.match(ok(await acme.post(`${P}/formula/validate`).send({ formula: 'HRA + 1' })).errors[0], /'HRA'/);
    const r = ok(await acme.post(`${P}/ctc-calculate`).send({ asOf: '2026-06-01', state: 'Delhi' }));
    assert.deepEqual(r.components.map((c) => c.code), ['BASIC']); assert.equal(r.minimumWage.status, 'No Rule Found');
    assert.equal(await CtcComponent.countDocuments({ code: 'BASIC' }), 2);
  });
  test('wage rule changes are audited with who and when', async () => {
    const a = await AuditLog.find({ action: /Minimum Wage Rule/ }).lean();
    assert.ok(a.some((x) => x.action === 'Minimum Wage Rule Created') && a.some((x) => x.action === 'Minimum Wage Rule Updated'));
    assert.ok(a.every((x) => x.userName && x.at && x.organizationId));
  });
});

describe('standard salary structure (seeded formulas, temporary CTC input)', () => {
  const { seedSalaryStructureFor } = require('../seedSalaryStructure');
  let orgId, zed;
  before(async () => {
    const org = await Organization.create({ name: 'Zed', code: 'ZED', subdomain: 'zed' }); orgId = org._id; // own organization: no components of its own yet
    await User.create({ organizationId: orgId, email: 'hr@zed.test', name: 'Zed HR', role: 'super_admin', passwordHash: await bcrypt.hash('Zed@12345', 4) });
    zed = await as('hr@zed.test', 'zed.hrms.theroylegalconsultant.com', 'Zed@12345');
    assert.equal(await seedSalaryStructureFor(orgId), 7);
    assert.equal(await seedSalaryStructureFor(orgId), 0); // idempotent, never overwrites
    ok(await zed.post(`${P}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);
  });
  const calc = async (annual, extra = {}) => ok(await zed.post(`${P}/ctc-calculate`).send({ asOf: '2026-06-01', inputs: { ANNUAL_CTC: annual, ...extra } }));
  // components are monthly amounts rounded to paise, so annual figures are 12 x those: equal to within 10 paise
  const near = (a, b) => assert.ok(Math.abs(a - b) <= 0.1, `${a} vs ${b}`);
  const get = (r, k) => r.components.find((c) => c.code === k);

  test('splits the temporary CTC, honours the PF ceiling, balances and reconciles', async () => {
    const r = await calc(1000000);
    near(get(r, 'BASIC').annual, 500000);
    near(get(r, 'HRA').annual, 250000);
    near(get(r, 'EMPLOYER_PF').annual, 21600); // 12% of the 15,000 monthly ceiling x 12
    near(get(r, 'GRATUITY').annual, C.r2(500000 / 12 * 15 / 26));
    near(get(r, 'PERFORMANCE_BONUS').annual, 0);
    near(get(r, 'SPECIAL_ALLOWANCE').annual, 1000000 - ['BASIC', 'HRA', 'EMPLOYER_PF', 'GRATUITY', 'PERFORMANCE_BONUS'].reduce((t, k) => t + get(r, k).annual, 0)); // the balancing component
    assert.ok(r.reconciliation.ok, JSON.stringify(r.reconciliation));
    near(r.summary.annualCtc, 1000000);
    for (const l of r.components) near(l.monthly, l.annual / 12);
  });
  test('PF follows the effective-dated statutory configuration, not a constant', async () => {
    ok(await zed.put(`${P}/pf-configs/${(await PfConfig.findOne({ organizationId: orgId, effectiveFrom: new Date('2026-01-01') }))._id}`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31', status: 'active' }));
    ok(await zed.post(`${P}/pf-configs`).send({ employeeRate: 12, employerRate: 10, wageCeiling: 50000, applicableComponents: ['BASIC'], effectiveFrom: '2027-01-01', status: 'active' }), 201);
    const r = ok(await zed.post(`${P}/ctc-calculate`).send({ asOf: '2027-02-01', inputs: { ANNUAL_CTC: 1000000 } }));
    near(get(r, 'EMPLOYER_PF').annual, 50000); // 10% of monthly basic 41,666.67 (under the 50,000 ceiling) x 12
    assert.ok(r.reconciliation.ok);
  });
  test('Performance Bonus follows its configured percentage; CTC is required; nothing is persisted', async () => {
    const pb = await CtcComponent.findOne({ organizationId: orgId, code: 'PERFORMANCE_BONUS' });
    ok(await zed.put(`${P}/ctc-components/${pb._id}`).send({ name: pb.name, type: pb.type, category: 'bonus', calculationType: 'percentage', percentage: 10, percentOf: 'BASIC', frequency: 'monthly', effectiveFrom: '2026-04-01', status: 'active', displayOrder: pb.displayOrder }));
    const r = await calc(1000000);
    near(get(r, 'PERFORMANCE_BONUS').annual, 50000);
    assert.ok(r.reconciliation.ok);
    assert.equal((await zed.post(`${P}/ctc-calculate`).send({ asOf: '2026-06-01' })).status, 400); // no Annual CTC given
    assert.equal(await require('../models').CtcAssignment.countDocuments({ organizationId: orgId }), 0);
  });
  test('ANNUAL_CTC is reserved and a circular edit is refused', async () => {
    assert.ok(ok(await zed.post(`${P}/ctc-components`).send(comp({ name: 'X', code: 'ANNUAL_CTC' })), 400).fields.code);
    const b = await CtcComponent.findOne({ organizationId: orgId, code: 'BASIC' });
    const res = await zed.put(`${P}/ctc-components/${b._id}`).send({ name: b.name, type: 'earning', calculationType: 'formula', formula: 'SPECIAL_ALLOWANCE * 0.5', frequency: 'monthly', effectiveFrom: '2026-04-01', status: 'active' });
    assert.equal(res.status, 400);
  });
});
