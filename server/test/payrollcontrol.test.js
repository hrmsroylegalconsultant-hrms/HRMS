// Payroll Phase 8: Payroll Control & Reconciliation Center. Covers reconciliation accuracy against the source records, exception handling and its history,
// period comparisons, the override controls, finalization validation, read-only finalized payroll, the audit trail, reports, Super Admin only rights and
// organization isolation. Runs against its own throwaway database; every figure is test data created through the API or directly in the collections.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PayrollPeriod, PayrollRecord, PayrollInput, PayrollStatutoryRecord, PayrollCalculationHistory, PayrollReconRun, PayrollReconException, PayrollConfig } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', PCN = '/api/payroll/control';
const period = (m, last, pay) => ({ payrollMonth: m, startDate: `${m}-01`, endDate: `${m}-${last}`, cutoffDate: `${m}-25`, paymentDate: pay });
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
let ME, sa, hr, manager, employee, acme, orgId, acmeOrgId, may, june, july, aug, acmePeriod;
const E = {};
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: 'present' })));
const rec = (p, k) => PayrollRecord.findOne({ organizationId: orgId, payrollPeriodId: p.id, employeeId: E[k]._id }).lean();
const list = async (p, q = '') => ok(await sa.get(`${PCN}/periods/${p.id}/exceptions${q}`));
const find = async (p, type, code, q = '?status=all') => (await list(p, q)).items.find((x) => x.type === type && (!code || x.employeeCode === code));
const act = (p, x, action, body) => sa.post(`${PCN}/periods/${p.id}/exceptions/${x.kind}/${x.id}/${action}`).send(body);
const detail = async (p) => ok(await sa.get(`${PCN}/periods/${p.id}`));
const audits = (action) => AuditLog.find({ organizationId: orgId, action }).lean();

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test_p8' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init(), PayrollReconException.init(), PayrollReconRun.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  ME = (await User.findOne({ organizationId: orgId, email: 'admin@demohrms.com' })).name;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  acmeOrgId = other._id;
  await User.create({ organizationId: acmeOrgId, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 5 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 6 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const tmpl = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  const mk = (n, code) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Ctl', officialEmail: `${n.toLowerCase()}@ctl.test`, departmentId: tmpl.departmentId, designationId: tmpl.designationId, locationId: tmpl.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01') });
  E.one = await mk('One', 'PCT001'); E.two = await mk('Two', 'PCT002'); E.three = await mk('Three', 'PCT003'); E.out = await mk('Out', 'PCT005');
  for (const k of ['one', 'two', 'three', 'out']) {
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[k]._id, effectiveFrom: '2026-01-01', state: 'West Bengal' }), 201);
    for (const [a, b] of [['2026-05-01', '2026-05-31'], ['2026-06-01', '2026-06-30'], ['2026-07-01', '2026-07-31'], ['2026-08-01', '2026-08-31']]) await present(E[k], a, b);
  }
}, { timeout: 180000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('Super Admin only, enforced on the server', () => {
  test('HR Admin, manager, employee and anonymous callers are refused on every route', async () => {
    const id = '000000000000000000000000', P = `/periods/${id}`;
    const calls = [['get', '/meta'], ['get', '/settings'], ['put', '/settings'], ['get', '/periods'], ['get', P], ['get', `${P}/readiness`], ['post', `${P}/reconciliation/run`], ['post', `${P}/reconciliation/complete`], ['get', `${P}/exceptions`], ['get', `${P}/exceptions/reconciliation/${id}`],
      ['post', `${P}/exceptions/reconciliation/${id}/resolve`], ['post', `${P}/exceptions/reconciliation/${id}/dismiss`], ['post', `${P}/exceptions/payroll/${id}/investigate`], ['get', `${P}/comparison`], ['get', `${P}/report`]];
    for (const who of [hr, manager, employee]) for (const [m, p] of calls) assert.equal((await who[m](PCN + p).send({})).status, 403, `${m} ${p}`);
    for (const [m, p] of calls) assert.equal((await request(app)[m](PCN + p).send({})).status, 401, `${m} ${p} anonymous`);
    assert.equal(await PayrollReconException.countDocuments(), 0);
    assert.equal(await PayrollReconRun.countDocuments(), 0);
  });
  test('a Super Admin working in Employee Mode is refused too', async () => {
    const a = request.agent(app); ok(await a.post('/api/auth/login').send({ email: 'admin@demohrms.com', password: PW }));
    const mode = await a.post('/api/auth/mode').send({ mode: 'employee' });
    if (mode.status === 200) assert.equal((await a.get(`${PCN}/periods`)).status, 403);
  });
});

describe('periods and the dashboard', () => {
  test('May is processed and finalized without a reconciliation (the setting is off by default); June and July are processed', async () => {
    may = ok(await sa.post(`${PR}/periods`).send(period('2026-05', 31, '2026-06-01')), 201);
    june = ok(await sa.post(`${PR}/periods`).send(period('2026-06', 30, '2026-07-01')), 201);
    july = ok(await sa.post(`${PR}/periods`).send(period('2026-07', 31, '2026-08-01')), 201);
    aug = ok(await sa.post(`${PR}/periods`).send(period('2026-08', 31, '2026-09-01')), 201);
    assert.equal((await PayrollConfig.findOne({ organizationId: orgId }))?.requireReconciliation ?? false, false);
    ok(await sa.post(`${PR}/periods/${may.id}/process`).send({}));
    for (const a of ['review', 'approve', 'finalize']) ok(await sa.post(`${PR}/periods/${may.id}/${a}`).send({}));
    ok(await sa.post(`${PR}/periods/${june.id}/process`).send({}));
    assert.equal((await PayrollPeriod.findById(may.id)).status, 'finalized');
  });

  test('the dashboard shows status, counts, exceptions, totals, employer cost and reconciliation status for each period', async () => {
    const d = ok(await sa.get(`${PCN}/periods`));
    assert.equal(d.items.length, 4);
    const m = d.items.find((x) => x.payrollMonth === '2026-05'), j = d.items.find((x) => x.payrollMonth === '2026-06'), draft = d.items.find((x) => x.payrollMonth === '2026-07');
    assert.equal(m.status, 'finalized'); assert.equal(m.stage, 'Finalized');
    assert.equal(j.status, 'calculated'); assert.equal(j.stage, 'Calculated'); assert.equal(j.reconciliationStatus, 'not_started');
    assert.deepEqual([j.eligible, j.processed, j.pending], [4, 4, 0]);
    const recs = await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean(), sum = (f) => Math.round(recs.reduce((t, r) => t + f(r), 0) * 100) / 100;
    assert.equal(j.grossPay, sum((r) => r.grossEarnings)); assert.equal(j.totalDeductions, sum((r) => r.totalDeductions)); assert.equal(j.netPay, sum((r) => r.netPay));
    assert.equal(j.employerContributions, sum((r) => r.totalEmployerContributions)); assert.equal(j.totalEmployerCost, sum((r) => r.employerCost));
    assert.ok(j.grossPay > 0 && j.totalEmployerCost > j.netPay);
    assert.equal(typeof j.exceptions.total, 'number');
    assert.equal(draft.status, 'draft'); assert.equal(draft.pending, null);
    assert.equal(ok(await sa.get(`${PCN}/periods?status=finalized`)).items.length, 1);
  });
});

describe('a clean payroll: reconcile, approve, finalize', () => {
  test('the reconciliation runs, moves the payroll to review, and finds nothing wrong with a consistent payroll', async () => {
    const before = await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean();
    const r = ok(await sa.post(`${PCN}/periods/${june.id}/reconciliation/run`).send({}));
    assert.equal(r.runNo, 1); assert.equal(r.state, 'pending');
    const d = r.period;
    assert.equal(d.status, 'under_review'); assert.equal(d.stage, 'Reconciliation Pending'); assert.equal(d.reconciliation.status, 'pending');
    assert.ok(d.checks.every((c) => c.status !== 'failed'), JSON.stringify(d.checks));
    assert.deepEqual([d.eligible, d.processed, d.pending], [4, 4, 0]);
    assert.equal(d.checks.length, 8);
    const after = await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean();
    assert.deepEqual(after.map((x) => [x.netPay, x.grossEarnings, x.calcVersion]), before.map((x) => [x.netPay, x.grossEarnings, x.calcVersion])); // reconciliation never changes payroll
  });
  test('approval and finalization are refused until the reconciliation is complete (server-side)', async () => {
    const e = ok(await sa.post(`${PR}/periods/${june.id}/approve`).send({}), 409);
    assert.match(e.error, /Reconciliation is not complete/);
    const d = await detail(june);
    assert.equal(d.actions.complete, true); assert.equal(d.actions.approve, false); assert.equal(d.readiness.ready, false);
  });
  test('marking it reconciled needs no override when nothing is unresolved; approve and finalize then go through the existing routes', async () => {
    const c = ok(await sa.post(`${PCN}/periods/${june.id}/reconciliation/complete`).send({}));
    assert.equal(c.stage, 'Reconciled'); assert.equal(c.reconciliation.overridden, false);
    assert.equal((await sa.post(`${PCN}/periods/${june.id}/reconciliation/complete`).send({})).status, 409); // already reconciled
    assert.equal(c.readiness.items.find((i) => i.key === 'reconciliation').passed, true);
    assert.equal((await detail(june)).actions.approve, true);
    ok(await sa.post(`${PR}/periods/${june.id}/approve`).send({}));
    assert.equal((await detail(june)).stage, 'Approved');
    assert.equal((await detail(june)).readiness.ready, true);
    ok(await sa.post(`${PR}/periods/${june.id}/finalize`).send({}));
    const d = await detail(june);
    assert.equal(d.stage, 'Finalized'); assert.equal(d.readOnly, true);
    assert.ok((await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean()).every((r) => r.finalized));
  });
  test('a finalized payroll stays read-only for every control action; reading and reports still work', async () => {
    assert.equal((await sa.post(`${PCN}/periods/${june.id}/reconciliation/run`).send({})).status, 423);
    assert.equal((await sa.post(`${PCN}/periods/${june.id}/reconciliation/complete`).send({})).status, 423);
    const x = await PayrollRecord.findOne({ organizationId: orgId, payrollPeriodId: june.id });
    await assert.rejects(() => { x.netPay = 1; return x.save(); }, /read-only/);
    assert.equal((await sa.get(`${PCN}/periods/${june.id}/report`)).status, 200);
    assert.equal(ok(await sa.get(`${PCN}/periods/${june.id}/exceptions`)).items.every((i) => i.kind === 'payroll' || i.status), true);
  });
});

describe('reconciliation accuracy against the source records', () => {
  test('July is calculated from a manual bonus; then the source data is changed without recalculating', async () => {
    ok(await sa.post(`${PR}/periods/${july.id}/inputs`).send({ employeeId: String(E.two._id), type: 'bonus', amount: 5000 }), 201);
    ok(await sa.post(`${PR}/periods/${july.id}/process`).send({}));
    assert.equal(await PayrollRecord.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }), 4);
    E.four = await Employee.create({ organizationId: orgId, employeeId: 'PCT004', firstName: 'Four', lastName: 'Ctl', officialEmail: 'four@ctl.test', departmentId: E.one.departmentId, designationId: E.one.designationId, locationId: E.one.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01') });
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E.four._id, effectiveFrom: '2026-01-01', state: 'West Bengal' }), 201);
    await present(E.four, '2026-07-01', '2026-07-31'); await present(E.four, '2026-08-01', '2026-08-31');
    E.netBefore = (await rec(july, 'one')).netPay;
    await PayrollRecord.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.one._id }, { $inc: { netPay: 100 } });
    await Attendance.updateOne({ organizationId: orgId, employee: E.two._id, date: new Date('2026-07-10T00:00:00.000Z') }, { status: 'absent' });
    await PayrollInput.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.two._id, type: 'bonus' }, { voided: true });
    await PayrollStatutoryRecord.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.three._id }, { $inc: { 'employee.total': 50 } });
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E.one._id, effectiveFrom: '2026-07-15', state: 'West Bengal' }), 201);
    await Employee.updateOne({ _id: E.out._id }, { payrollEligible: false });
  });

  test('every discrepancy is found, classified and linked to its source record, with its financial impact where it can be calculated', async () => {
    const r = ok(await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({}));
    assert.equal(r.state, 'exceptions_review');
    const d = r.period;
    assert.equal(d.stage, 'Exceptions Review'); assert.equal(d.status, 'under_review');
    assert.deepEqual([d.eligible, d.processed, d.pending], [4, 4, 1]); // PCT004 is eligible and has no record
    const all = (await list(july, '?kind=reconciliation')).items, byType = (t, c) => all.find((x) => x.type === t && (!c || x.employeeCode === c));
    const m = byType('missing_record', 'PCT004'); assert.ok(m); assert.equal(m.severity, 'error'); assert.equal(m.category, 'Eligibility'); assert.equal(m.related.type, 'Employee'); assert.equal(m.payrollMonth, '2026-07'); assert.equal(m.status, 'open');
    const n = byType('net_pay_mismatch', 'PCT001'); assert.ok(n); assert.equal(n.severity, 'critical'); assert.equal(n.financialImpact, 100); assert.equal(n.related.type, 'Payroll record'); assert.equal(n.category, 'Net pay & totals');
    const t = byType('totals_mismatch'); assert.ok(t); assert.equal(t.employeeCode, null);
    assert.ok(all.some((x) => x.type === 'totals_mismatch' && x.financialImpact === 100));
    const s = byType('assignment_changed', 'PCT001'); assert.ok(s); assert.equal(s.category, 'Salary assignment'); assert.equal(s.related.type, 'Salary assignment');
    const a = byType('attendance_changed', 'PCT002'); assert.ok(a); assert.equal(a.category, 'Attendance & LOP');
    const i = byType('input_removed', 'PCT002'); assert.ok(i); assert.equal(i.financialImpact, 5000); assert.equal(i.category, 'Inputs & adjustments');
    const st = byType('statutory_mismatch', 'PCT003'); assert.ok(st); assert.equal(st.financialImpact, 50); assert.equal(st.category, 'Statutory'); assert.equal(st.related.type, 'Statutory record');
    const u = byType('unexpected_record', 'PCT005'); assert.ok(u); assert.match(u.description, /not eligible/);
    const c = byType('unusual_change'); assert.ok(c); assert.equal(c.severity, 'warning'); // the bonus is new this month
    for (const x of all) { assert.ok(x.type && x.category && x.severity && x.description && x.status && x.payrollMonth); assert.ok(Array.isArray(x.history) && x.history.length >= 1); }
    const failed = d.checks.filter((x) => x.status === 'failed').map((x) => x.key).sort();
    assert.deepEqual(failed, ['attendance', 'eligibility', 'inputs', 'salary', 'statutory', 'totals']);
    assert.equal(d.checks.find((x) => x.key === 'minimum_wage').status, 'passed');
    assert.equal(d.checks.find((x) => x.key === 'comparison').status, 'warning');
    assert.equal(d.checks.find((x) => x.key === 'comparison').mandatory, false);
  });

  test('no duplicates are created by running again, and records an employee does not have are never invented', async () => {
    const before = await PayrollReconException.countDocuments({ organizationId: orgId, payrollPeriodId: july.id });
    ok(await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({}));
    assert.equal(await PayrollReconException.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }), before);
    assert.equal(await PayrollRecord.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }), 4); // PCT004 still has no record
    assert.equal(await PayrollReconRun.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }), 2);
    assert.equal((await rec(july, 'one')).netPay, E.netBefore + 100); // the (tampered) record is untouched: reconciliation only reports
  });
});

describe('exception management', () => {
  test('the list filters by severity, category, kind, status and search; counts come with it', async () => {
    const crit = await list(july, '?severity=critical'); assert.ok(crit.items.length >= 2 && crit.items.every((x) => x.severity === 'critical'));
    const cat = await list(july, '?category=Statutory'); assert.ok(cat.items.length >= 1 && cat.items.every((x) => x.category === 'Statutory'));
    assert.ok((await list(july, '?kind=reconciliation')).items.every((x) => x.kind === 'reconciliation'));
    assert.ok((await list(july, '?kind=payroll')).items.every((x) => x.kind === 'payroll'));
    assert.equal((await list(july, '?q=PCT004')).items.every((x) => x.employeeCode === 'PCT004'), true);
    assert.equal((await list(july)).counts.blocking > 0, true);
    assert.equal((await list(july, '?status=nonsense')).items.length, 0);
  });
  test('investigate, resolve and dismiss all need a reason; some exceptions can only be fixed; each step is kept in the history', async () => {
    const m = await find(july, 'missing_record', 'PCT004'), a = await find(july, 'attendance_changed', 'PCT002'), n = await find(july, 'net_pay_mismatch', 'PCT001');
    assert.equal((await act(july, m, 'investigate', {})).status, 400);
    assert.equal((await act(july, m, 'resolve', { reason: 'ok' })).status, 400);
    assert.equal((await act(july, m, 'dismiss', { reason: 'abc' })).status, 400);
    assert.equal(ok(await act(july, n, 'investigate', { reason: 'Looking at the payslip' })).status, 'investigating');
    assert.equal((await act(july, n, 'investigate', { reason: 'Again' })).status, 409);
    const nd = await act(july, n, 'dismiss', { reason: 'Net pay differences cannot be waived' }); assert.equal(nd.status, 409); assert.match(nd.body.error, /cannot be dismissed/);
    const note = 'Checked with the manager (ABCDE1234F), the absence was reverted';
    const d = ok(await act(july, a, 'dismiss', { reason: note }));
    assert.equal(d.status, 'dismissed'); assert.equal(d.remarks, note); assert.equal(d.handledByName, ME); assert.deepEqual(d.history.map((h) => h.action), ['Raised', 'Dismissed']);
    assert.equal((await act(july, a, 'resolve', { reason: 'Resolved after dismissal' })).status, 409); // already dismissed
    const rs = ok(await act(july, m, 'resolve', { reason: 'Joins the next payroll, added late' }));
    assert.equal(rs.status, 'resolved'); assert.equal(rs.history.length, 2);
    const one = ok(await sa.get(`${PCN}/periods/${july.id}/exceptions/reconciliation/${m.id}`)); assert.equal(one.status, 'resolved');
    assert.equal((await sa.get(`${PCN}/periods/${july.id}/exceptions/reconciliation/000000000000000000000000`)).status, 404);
    assert.equal((await sa.get(`${PCN}/periods/${july.id}/exceptions/other/${m.id}`)).status, 404);
    assert.equal((await act(july, m, 'delete', { reason: 'nope nope' })).status, 404);
  });
  test('a payroll calculation exception is handled from the same screen, exactly as on the payroll screen', async () => {
    const px = (await list(july, '?kind=payroll&status=open')).items;
    if (!px.length) { // none raised for this data: create one the engine would raise
      const x = await require('../models').PayrollException.create({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.three._id, employeeCode: 'PCT003', employeeName: 'Three Ctl', code: 'missing_punch', severity: 'warning', message: 'test exception', status: 'open', history: [{ at: new Date(), action: 'Raised', byName: 'System' }] });
      px.push({ id: String(x._id), kind: 'payroll' });
    }
    const x = px[0], i = ok(await act(july, x, 'investigate', { reason: 'Looking into it' }));
    assert.equal(i.status, 'open'); assert.equal(i.history.at(-1).action, 'Under investigation');
    const dis = await act(july, x, 'dismiss', { reason: 'Accepted as it is' });
    if (dis.status === 200) { assert.equal(dis.body.status, 'dismissed'); assert.equal((await require('../models').PayrollException.findById(x.id)).status, 'waived'); } else assert.equal(dis.status, 409);
  });
  test('a re-run keeps a dismissal, raises a resolved problem again, and clears a fixed one without deleting its history', async () => {
    await PayrollRecord.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.one._id }, { netPay: E.netBefore }); // the net pay is corrected at its source
    const net = Math.round((await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: july.id }).lean()).reduce((t, r) => t + r.netPay, 0) * 100) / 100;
    await PayrollPeriod.updateOne({ _id: july.id }, { 'summary.netPay': net }); // handling an exception earlier refreshed the stored summary while the net pay was still wrong
    ok(await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({}));
    const a = await find(july, 'attendance_changed', 'PCT002'); assert.equal(a.status, 'dismissed'); assert.equal(a.history.length, 2);
    const m = await find(july, 'missing_record', 'PCT004'); assert.equal(m.status, 'open'); assert.ok(m.history.some((h) => /Raised again/.test(h.action)));
    const n = await find(july, 'net_pay_mismatch', 'PCT001'); assert.equal(n.status, 'cleared'); assert.ok(n.history.length >= 3); assert.match(n.history.at(-1).action, /Cleared/);
    assert.ok((await list(july, '?status=all')).items.filter((x) => x.type === 'totals_mismatch').every((x) => x.status === 'cleared'));
    assert.equal(ok(await sa.get(`${PCN}/periods/${july.id}/exceptions`)).items.some((x) => x.id === n.id), false); // cleared ones are history, listed on request
    assert.equal(await PayrollReconException.countDocuments({ organizationId: orgId, payrollPeriodId: july.id, key: new RegExp('net_pay_mismatch') }), 1);
  });
});

describe('period comparison', () => {
  test('compares with the previous period by default and with a chosen one; every measure is shown and unusual changes are flagged', async () => {
    const c = ok(await sa.get(`${PCN}/periods/${july.id}/comparison`));
    assert.equal(c.previous.payrollMonth, '2026-06');
    assert.deepEqual(c.metrics.map((m) => m.key), ['employees', 'gross', 'deductions', 'netPay', 'employerContributions', 'employerCost', 'lopDays', 'lopAmount', 'bonusIncentive', 'arrears', 'recoveries', 'statutoryEmployee', 'statutoryEmployer']);
    const bonus = c.metrics.find((m) => m.key === 'bonusIncentive'); assert.equal(bonus.previous, 0); assert.equal(bonus.current, 5000); assert.equal(bonus.significant, true);
    assert.equal(c.metrics.find((m) => m.key === 'employees').significant, false);
    assert.ok(c.flagged >= 1);
    const emp = c.employees.find((e) => e.code === 'PCT002'); assert.ok(emp); assert.ok(emp.reasons.some((r) => /Bonus changed/.test(r)));
    assert.ok(c.available.map((a) => a.payrollMonth).includes('2026-05') && c.available.map((a) => a.payrollMonth).includes('2026-06') && !c.available.map((a) => a.payrollMonth).includes('2026-07'));
    const m = ok(await sa.get(`${PCN}/periods/${july.id}/comparison?previousId=${may.id}`)); assert.equal(m.previous.payrollMonth, '2026-05');
    const strict = ok(await sa.get(`${PCN}/periods/${july.id}/comparison?pct=1000&min=1000000`)); assert.equal(strict.flagged, 0);
  });
  test('an invalid, later or foreign previous period is refused, and comparing never changes a payroll', async () => {
    const before = JSON.stringify((await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: july.id }).sort({ employeeId: 1 }).lean()).map((r) => [r.netPay, r.grossEarnings, r.calcVersion]));
    assert.equal((await sa.get(`${PCN}/periods/${july.id}/comparison?previousId=abc`)).status, 400);
    assert.equal((await sa.get(`${PCN}/periods/${june.id}/comparison?previousId=${july.id}`)).status, 404); // later than the period
    assert.equal((await sa.get(`${PCN}/periods/${july.id}/comparison?previousId=${july.id}`)).status, 404);
    acmePeriod = ok(await acme.post(`${PR}/periods`).send(period('2026-06', 30, '2026-07-01')), 201);
    assert.equal((await sa.get(`${PCN}/periods/${july.id}/comparison?previousId=${acmePeriod.id}`)).status, 404);
    assert.equal(JSON.stringify((await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: july.id }).sort({ employeeId: 1 }).lean()).map((r) => [r.netPay, r.grossEarnings, r.calcVersion])), before);
  });
});

describe('override controls', () => {
  test('a payroll with unresolved exceptions cannot be marked reconciled without an explicit override and a reason', async () => {
    assert.equal((await detail(july)).reconciliation.status, 'exceptions_review');
    const no = await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({}); assert.equal(no.status, 409); assert.match(no.body.error, /unresolved/);
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({ override: true })).status, 400);
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({ override: true, reason: 'too short' })).status, 400);
    assert.equal((await detail(july)).reconciliation.status, 'exceptions_review');
    assert.equal((await sa.post(`${PR}/periods/${july.id}/approve`).send({})).status, 409);
  });
  test('an out-of-date reconciliation cannot be completed: the payroll must be reconciled again after a change', async () => {
    await PayrollPeriod.updateOne({ _id: july.id }, { needsRecalc: true });
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({ override: true, reason: 'Accepting the known differences' })).status, 409);
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({})).status, 409);
    await PayrollPeriod.updateOne({ _id: july.id }, { needsRecalc: false });
  });
  test('the override is recorded against the exceptions it covers, in the period history and in the audit trail', async () => {
    const reason = 'PCT004 joins the August payroll; the other differences are understood';
    const d = ok(await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({ override: true, reason }));
    assert.equal(d.stage, 'Reconciled'); assert.equal(d.reconciliation.overridden, true); assert.equal(d.reconciliation.overrideReason, reason);
    assert.match(d.reconciliation.history.at(-1).action, /override of \d+ exception/);
    const covered = await PayrollReconException.find({ organizationId: orgId, payrollPeriodId: july.id, overridden: true }).lean();
    assert.ok(covered.length >= 3); assert.ok(covered.every((x) => x.history.at(-1).action === 'Overridden at reconciliation' && x.history.at(-1).note === reason));
    const a = await audits('Payroll Reconciliation Overridden'); assert.equal(a.length, 1); assert.equal(a[0].reason, reason); assert.equal(a[0].payrollMonth, '2026-07'); assert.equal(a[0].userName, ME);
    assert.ok(!/\d{4,}/.test(a[0].detail.replace(/PCT\d+/g, '')), a[0].detail);
  });
});

describe('finalization controls', () => {
  test('calculation errors cannot be overridden: they have to be resolved or dismissed first', async () => {
    const X = require('../models').PayrollException;
    const x = await X.create({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.three._id, employeeCode: 'PCT003', employeeName: 'Three Ctl', code: 'formula_error', severity: 'error', message: 'test blocking error', status: 'open', history: [] });
    assert.equal((await sa.post(`${PR}/periods/${july.id}/approve`).send({})).status, 409);
    const r = (await detail(july)).readiness; assert.equal(r.items.find((i) => i.key === 'exceptions').passed, false); assert.match(r.items.find((i) => i.key === 'exceptions').detail, /payroll exception/);
    await X.deleteOne({ _id: x._id });
  });
  test('approve works once reconciled; finalization checks every control and refuses inconsistent totals', async () => {
    ok(await sa.post(`${PR}/periods/${july.id}/approve`).send({}));
    assert.equal((await detail(july)).stage, 'Approved');
    await PayrollRecord.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.one._id }, { $inc: { netPay: 10 } });
    const r = (await detail(july)).readiness; assert.equal(r.ready, false);
    assert.deepEqual(r.items.map((i) => i.key), ['calculations', 'records', 'validations', 'reconciliation', 'exceptions', 'totals']);
    assert.deepEqual(r.items.filter((i) => !i.passed).map((i) => i.key), ['totals']); // everything else is satisfied (the open findings are overridden)
    const f = await sa.post(`${PR}/periods/${july.id}/finalize`).send({}); assert.equal(f.status, 409); assert.match(f.body.error, /totals are consistent/i);
    assert.equal((await PayrollPeriod.findById(july.id)).status, 'approved');
    await PayrollRecord.updateOne({ organizationId: orgId, payrollPeriodId: july.id, employeeId: E.one._id }, { netPay: E.netBefore });
    assert.equal((await detail(july)).readiness.ready, true);
    ok(await sa.post(`${PR}/periods/${july.id}/finalize`).send({}));
    assert.equal((await detail(july)).stage, 'Finalized');
  });
  test('after finalization the exceptions and workflow are read-only', async () => {
    const x = await find(july, 'missing_record', 'PCT004');
    assert.equal((await act(july, x, 'resolve', { reason: 'Trying to change it' })).status, 423);
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({})).status, 423);
    assert.equal((await sa.post(`${PCN}/periods/${july.id}/reconciliation/complete`).send({ override: true, reason: 'Trying again after finalization' })).status, 423);
    assert.equal((await find(july, 'missing_record', 'PCT004')).status, 'open');
  });
  test('reopening follows the existing process: it is audited, the calculation history is kept and the reconciliation must be run again', async () => {
    const history = await PayrollCalculationHistory.countDocuments({ organizationId: orgId, payrollPeriodId: july.id });
    assert.ok(history >= 4);
    ok(await sa.post(`${PR}/periods/${july.id}/reopen`).send({ reason: 'Correction needed after the override' }));
    const d = await detail(july);
    assert.equal(d.status, 'under_review'); assert.equal(d.reconciliation.status, 'pending'); assert.equal(d.stage, 'Reconciliation Pending');
    assert.match(d.reconciliation.history.at(-1).action, /reset: the payroll was reopened/);
    assert.equal(d.reopened.length, 1); assert.equal(d.reopened[0].reason, 'Correction needed after the override');
    assert.equal(await PayrollCalculationHistory.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }), history);
    assert.equal((await audits('Payroll Reopened')).length >= 1, true);
    assert.equal((await sa.post(`${PR}/periods/${july.id}/approve`).send({})).status, 409);
    assert.equal((await detail(july)).readiness.items.find((i) => i.key === 'reconciliation').passed, false);
    assert.equal(await PayrollReconException.countDocuments({ organizationId: orgId, payrollPeriodId: july.id }) > 5, true); // exception history survived the reopen
  });
  test('recalculating a reconciled payroll resets its reconciliation', async () => {
    const before = (await PayrollReconRun.findOne({ organizationId: orgId, payrollPeriodId: july.id }).sort({ runNo: -1 })).runNo;
    ok(await sa.post(`${PR}/periods/${july.id}/recalculate`).send({ reason: 'Applying the correction' }));
    const d = await detail(july);
    assert.equal(d.reconciliation.status, 'pending'); assert.equal(d.reconciliation.fresh, false); assert.deepEqual([d.processed, d.pending], [4, 0]); // PCT004 now has a record, the held-out PCT005 no longer does
    const r = ok(await sa.post(`${PCN}/periods/${july.id}/reconciliation/run`).send({}));
    assert.equal(r.runNo, before + 1);
    assert.equal(r.period.status, 'under_review');
    assert.equal(r.period.checks.find((c) => c.key === 'totals').status, 'passed'); // the recalculation produced consistent records again
    assert.equal(r.period.checks.find((c) => c.key === 'attendance').status, 'passed'); // and picked up the changed attendance
    assert.equal(r.period.checks.find((c) => c.key === 'inputs').status, 'passed'); // and no longer applies the voided bonus
  });
});

describe('the organization can require reconciliation for every payroll', () => {
  test('with the setting on, approving a payroll that was never reconciled is refused; the setting needs a reason and is audited', async () => {
    ok(await sa.post(`${PR}/periods/${aug.id}/process`).send({})); ok(await sa.post(`${PR}/periods/${aug.id}/review`).send({}));
    assert.equal((await sa.put(`${PCN}/settings`).send({ requireReconciliation: true })).status, 400);
    assert.equal((await sa.put(`${PCN}/settings`).send({ requireReconciliation: 'yes', reason: 'turn it on' })).status, 400);
    ok(await sa.put(`${PCN}/settings`).send({ requireReconciliation: true, reason: 'Month-end control' }));
    assert.equal(ok(await sa.get(`${PCN}/settings`)).requireReconciliation, true);
    const e = await sa.post(`${PR}/periods/${aug.id}/approve`).send({}); assert.equal(e.status, 409); assert.match(e.body.error, /Reconciliation is not complete/);
    ok(await sa.post(`${PCN}/periods/${aug.id}/reconciliation/run`).send({}));
    ok(await sa.post(`${PCN}/periods/${aug.id}/reconciliation/complete`).send({}));
    ok(await sa.post(`${PR}/periods/${aug.id}/approve`).send({}));
    ok(await sa.put(`${PCN}/settings`).send({ requireReconciliation: false, reason: 'Back to optional' }));
    assert.equal((await audits('Payroll Reconciliation Setting Changed')).length, 2);
    assert.equal((await PayrollConfig.findOne({ organizationId: orgId })).requireReconciliation, false);
  });
});

describe('reports', () => {
  test('the report has totals, comparison, exceptions with their history and the finalization status, and exposes no identity numbers', async () => {
    const j = ok(await sa.get(`${PCN}/periods/${july.id}/report`));
    assert.equal(j.period.payrollMonth, '2026-07'); assert.ok(j.totals['Gross pay'] > 0 && j.totals['Total employer cost'] > 0);
    assert.ok(j.comparison.metrics.length === 13); assert.equal(j.checks.length, 8);
    const dismissed = j.exceptions.find((x) => x.type === 'attendance_changed');
    assert.ok(dismissed); assert.equal(dismissed.status, 'cleared'); assert.match(dismissed.resolutionHistory, /Dismissed/); assert.match(dismissed.resolutionHistory, /Cleared/); // dismissed, then no longer found once the payroll was recalculated assert.ok(dismissed.remarks.includes('[PAN]')); assert.ok(!JSON.stringify(j).includes('ABCDE1234F'));
    assert.ok(j.finalization.readiness.length === 6); assert.equal(j.finalization.payrollStatus, 'under_review');
    const csv = await sa.get(`${PCN}/periods/${july.id}/report?format=csv`);
    assert.equal(csv.status, 200); assert.match(csv.headers['content-type'], /text\/csv/); assert.match(csv.headers['content-disposition'], /payroll-reconciliation-2026-07\.csv/);
    for (const s of ['Payroll period', 'Payroll totals', 'Comparison with 2026-06', 'Reconciliation checks', 'Exceptions and resolution history', 'Finalization status']) assert.ok(csv.text.includes(s), s);
    assert.ok(!csv.text.includes('ABCDE1234F') && csv.text.includes('[PAN]'));
    assert.ok(!/aadhaar|passport|bank account|ifsc/i.test(csv.text) && !/aadhaar/i.test(JSON.stringify(j)));
    assert.equal((await audits('Payroll Reconciliation Report Generated')).length >= 2, true);
    assert.equal((await sa.get(`${PCN}/periods/000000000000000000000000/report`)).status, 404);
  });
  test('a report cell that starts like a formula is neutralised', async () => {
    const x = await find(july, 'unusual_change', null, '?status=open');
    await PayrollReconException.updateOne({ _id: x.id }, { note: '=HYPERLINK("http://x")' });
    const csv = await sa.get(`${PCN}/periods/${july.id}/report?format=csv`);
    assert.ok(csv.text.includes(`"'=HYPERLINK(""http://x"")"`) || csv.text.includes("'=HYPERLINK"));
  });
});

describe('the audit trail', () => {
  test('every reconciliation action is audited with who, what and why', async () => {
    for (const action of ['Payroll Reconciliation Started', 'Payroll Reconciliation Re-run', 'Payroll Reconciliation Exception Investigated', 'Payroll Reconciliation Exception Dismissed', 'Payroll Reconciliation Exception Resolved', 'Payroll Reconciliation Overridden', 'Payroll Reconciled', 'Payroll Reconciliation Setting Changed', 'Payroll Reconciliation Report Generated', 'Payroll Approved', 'Payroll Finalized', 'Payroll Reopened']) {
      const a = await audits(action); assert.ok(a.length >= 1, action); assert.ok(a.every((x) => x.userName === ME && x.userId));
    }
    const d = (await audits('Payroll Reconciliation Exception Dismissed'))[0]; assert.ok(d.reason && d.employeeCode === 'PCT002'); assert.equal(d.detail, 'Exception: attendance_changed');
    const all = await AuditLog.find({ organizationId: orgId, action: /Reconcil/ }).lean();
    assert.ok(all.every((x) => !/\d+\.\d{2}/.test(x.detail || ''))); // no amounts in audit details
  });
});

describe('organization isolation', () => {
  test('another organization sees none of this organization\'s periods, runs, exceptions or reports, on any route', async () => {
    assert.equal(ok(await acme.get(`${PCN}/periods`)).items.length, 1); // only its own
    assert.equal(ok(await acme.get(`${PCN}/periods`)).items[0].id, acmePeriod.id);
    const x = await find(july, 'missing_record', 'PCT004'), was = x.status; // cleared: the recalculation gave PCT004 a record
    const P = `/periods/${july.id}`;
    for (const [m, p] of [['get', ''], ['get', '/readiness'], ['get', '/exceptions'], ['get', `/exceptions/reconciliation/${x.id}`], ['get', '/comparison'], ['get', '/report'], ['post', '/reconciliation/run'], ['post', '/reconciliation/complete']]) assert.equal((await acme[m](PCN + P + p).send({})).status, 404, `${m} ${p}`);
    // our exception id used under the other organization's own period is not found either
    for (const a of ['investigate', 'resolve', 'dismiss']) assert.equal((await acme.post(`${PCN}/periods/${acmePeriod.id}/exceptions/reconciliation/${x.id}/${a}`).send({ reason: 'cross tenant attempt' })).status, 404);
    assert.equal(ok(await acme.get(`${PCN}/periods/${acmePeriod.id}/exceptions`)).total, 0);
    assert.equal((await PayrollReconException.findById(x.id)).status, was);
    // reconciling the other organization's period only ever touches its own records
    ok(await acme.post(`${PR}/periods/${acmePeriod.id}/process`).send({}));
    ok(await acme.post(`${PCN}/periods/${acmePeriod.id}/reconciliation/run`).send({}));
    assert.ok((await PayrollReconRun.find({ payrollPeriodId: acmePeriod.id }).lean()).every((r) => String(r.organizationId) === String(acmeOrgId)));
    for (const M of [PayrollReconRun, PayrollReconException]) assert.equal(await M.countDocuments({ organizationId: orgId, payrollPeriodId: acmePeriod.id }), 0);
    assert.ok((await PayrollReconException.find({ payrollPeriodId: july.id }).lean()).every((r) => String(r.organizationId) === String(orgId)));
    // settings are per organization
    ok(await acme.put(`${PCN}/settings`).send({ requireReconciliation: true, reason: 'Acme only' }));
    assert.equal(ok(await sa.get(`${PCN}/settings`)).requireReconciliation, false);
    assert.equal(ok(await acme.get(`${PCN}/settings`)).requireReconciliation, true);
  });
  test('a client cannot name its own organization', async () => {
    const r = await acme.post(`${PCN}/periods/${acmePeriod.id}/reconciliation/run`).send({ organizationId: String(orgId) });
    assert.equal(r.status, 200);
    assert.equal(await PayrollReconRun.countDocuments({ organizationId: orgId, payrollPeriodId: acmePeriod.id }), 0);
  });
});
