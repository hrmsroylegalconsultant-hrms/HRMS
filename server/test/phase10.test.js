// Payroll Phase 10: year-end payroll and tax closure. Annual tax reconciliation (reusing the tax engine and the rule versions frozen in each payroll record),
// previous-employer inputs, approved adjustments, missing-data validation, report accuracy and privacy, the closure workflow and its controls,
// protection of finalized monthly payroll, Super Admin only access, audit and organization isolation.
// Runs against the throwaway hrms_test database. Every rate and slab below is test data created through the API; the app ships with none.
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
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PayrollPeriod, PayrollRecord, PayrollStatutoryRecord, StatutoryRule, EmployeeTaxDetail, YearEndClosure, YearEndTaxRecord } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', ST = '/api/statutory', YE = '/api/payroll/year-end', FY = '2026-27';
let sa, hr, manager, employee, acme, orgId, acmeOrgId, apr, may;
const E = {};
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: 'present' })));
const MONTH = (m, last) => ({ payrollMonth: `2026-${m}`, startDate: `2026-${m}-01`, endDate: `2026-${m}-${last}`, cutoffDate: `2026-${m}-25`, paymentDate: `2026-${String(+m + 1).padStart(2, '0')}-01` });
const taxPut = async (code, body) => ok(await sa.put(`${ST}/employees/${E[code]._id}/tax`).send({ financialYear: FY, reason: 'test setup', ...body }));
const audits = (action, org = orgId) => AuditLog.find({ organizationId: org, action }).lean();
const rec = async (code) => ok(await sa.get(`${YE}/years/${FY}/employees/${E[code]._id}`));
const adjust = (code, body) => sa.post(`${YE}/years/${FY}/employees/${E[code]._id}/adjustments`).send({ reason: 'approved by the Super Admin', ...body });
const view = async () => ok(await sa.get(`${YE}/years/${FY}`));
const check = (d, key) => d.checks.find((c) => c.key === key);
const sumTds = async (code) => (await PayrollStatutoryRecord.find({ organizationId: orgId, employeeId: E[code]._id })).reduce((t, r) => t + (r.employee?.tds || 0), 0);
const finalize = async (p) => { ok(await sa.post(`${PR}/periods/${p.id}/process`).send({})); ok(await sa.post(`${PR}/periods/${p.id}/review`).send({})); ok(await sa.post(`${PR}/periods/${p.id}/approve`).send({})); ok(await sa.post(`${PR}/periods/${p.id}/finalize`).send({})); };
const NEW_REGIME = { ruleType: 'tds', name: 'New regime FY26-27', financialYear: FY, regime: 'new', regimeName: 'New regime', effectiveFrom: '2026-04-01', standardDeduction: 75000, rebateLimit: 1200000, rebateAmount: 60000, cessRate: 4,
  taxSlabs: [{ from: 0, to: 400000, rate: 0 }, { from: 400000, to: 800000, rate: 5 }, { from: 800000, to: 1200000, rate: 10 }, { from: 1200000, to: 1600000, rate: 15 }, { from: 1600000, to: 2000000, rate: 20 }, { from: 2000000, rate: 30 }] };

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init(), PayrollStatutoryRecord.init(), StatutoryRule.init(), EmployeeTaxDetail.init(), YearEndClosure.init(), YearEndTaxRecord.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' }); acmeOrgId = other._id;
  await User.create({ organizationId: acmeOrgId, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');
  ok(await sa.post(`${CT}/ctc-components`).send({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, name: 'Basic', code: 'BASIC', basicWage: true, displayOrder: 1 }), 201);
  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const base = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  for (const c of ['Y01', 'Y02', 'Y03', 'Y04']) {
    E[c] = await Employee.create({ organizationId: orgId, employeeId: c, firstName: c, lastName: 'Year', officialEmail: `${c.toLowerCase()}@year.test`, departmentId: base.departmentId, designationId: base.designationId, locationId: base.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01'), gender: 'male', payrollEligible: true,
      panEnc: encrypt('ABCDE1234F'), panHint: '1234' });
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[c]._id, effectiveFrom: '2026-01-01', state: 'West Bengal', inputs: { BASIC: 150000 } }), 201);
    await present(E[c], '2026-04-01', '2026-04-30'); await present(E[c], '2026-05-01', '2026-05-31');
  }
  ok(await sa.post(`${ST}/rules`).send(NEW_REGIME), 201);
  for (const c of ['Y01', 'Y02', 'Y03', 'Y04']) await taxPut(c, { regime: 'new' });
  apr = ok(await sa.post(`${PR}/periods`).send(MONTH('04', '30')), 201);
  may = ok(await sa.post(`${PR}/periods`).send(MONTH('05', '31')), 201);
  await finalize(apr); // May stays a draft until the closure checks have been seen to refuse it
}, { timeout: 240000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('permissions and organization isolation', () => {
  test('only the Super Admin reaches any year-end route; reports are included', async () => {
    for (const who of [hr, manager, employee]) {
      for (const [m, path] of [['get', `${YE}/years`], ['get', `${YE}/years/${FY}`], ['post', `${YE}/years/${FY}/reconcile`], ['get', `${YE}/years/${FY}/employees`], ['post', `${YE}/years/${FY}/approve`], ['post', `${YE}/years/${FY}/close`], ['post', `${YE}/years/${FY}/reopen`], ['get', `${YE}/years/${FY}/reports/employee-tds?format=csv`]])
        assert.equal((await who[m](path).send({})).status, 403, `${m} ${path}`);
    }
    assert.equal((await request(app).get(`${YE}/years`)).status, 401);
    assert.equal((await sa.get(`${YE}/years/not-a-year`)).status, 400);
  });
  test('another organization sees none of this organization\'s year', async () => {
    assert.deepEqual(ok(await acme.get(`${YE}/years`)).items, []);
    const v = ok(await acme.get(`${YE}/years/${FY}`)); assert.equal(v.periods.length, 0); assert.equal(v.totals.employees, 0);
    assert.equal((await acme.post(`${YE}/years/${FY}/reconcile`)).status, 409);
    assert.equal((await acme.post(`${YE}/years/${FY}/employees/${E.Y01._id}/adjustments`).send({ kind: 'refund', amount: 1, reason: 'cross-organization' })).status, 404);
    assert.equal(ok(await acme.get(`${YE}/years/${FY}/reports/annual-earnings`)).rows.length, 0);
  });
});

describe('financial year review and missing-data validation', () => {
  test('a year with a pending period shows it and cannot be approved or closed', async () => {
    const d = await view();
    assert.equal(d.stage, 'review'); assert.deepEqual(d.pending, ['2026-05']); assert.equal(d.periods.length, 2);
    assert.equal(check(d, 'periods').passed, false); assert.match(check(d, 'periods').detail, /2026-05/);
    assert.equal(check(d, 'coverage').warning, true); // ten months have no payroll period: told, not blocked
    for (const a of ['approve', 'close']) { const r = await sa.post(`${YE}/years/${FY}/${a}`).send({}); assert.equal(r.status, 409); }
  });
  test('a year with no finalized payroll cannot be reconciled', async () => {
    assert.equal((await sa.post(`${YE}/years/2025-26/reconcile`)).status, 409);
  });
  test('finalize May; the review lists earnings, taxable income and TDS from the finalized payroll', async () => {
    await finalize(may);
    const d = await view();
    assert.deepEqual(d.pending, []); assert.equal(d.totals.employees, 4);
    assert.equal(d.totals.annualEarnings, 1200000); assert.equal(d.totals.taxableIncome, 1200000);
    assert.equal(d.totals.tdsDeducted, Math.round((await Promise.all(['Y01', 'Y02', 'Y03', 'Y04'].map(sumTds))).reduce((t, x) => t + x, 0) * 100) / 100);
    assert.equal(check(d, 'reconciliation').passed, false);
  });
  test('missing and inconsistent tax information is flagged for the employee', async () => {
    await taxPut('Y04', { declarations: [{ section: '80C', amount: 1000, status: 'declared' }] });
    await taxPut('Y03', { previousEmployment: { income: 0, tds: 5000, employer: 'Old Co' } });
    await EmployeeTaxDetail.updateOne({ organizationId: orgId, employeeId: E.Y02._id, financialYear: FY }, { $unset: { regime: 1 } });
    await Employee.updateOne({ _id: E.Y02._id }, { $unset: { panEnc: 1, panHint: 1 } });
    const d = await view();
    const by = Object.fromEntries(d.incomplete.map((r) => [r.code, r.problems.join('; ')]));
    assert.match(by.Y04, /declaration\(s\) not yet accepted or rejected/); assert.match(by.Y03, /TDS is recorded without previous employer income/);
    assert.match(by.Y02, /PAN is missing/); assert.match(by.Y02, /No tax regime/); assert.equal(by.Y01, undefined);
    assert.equal(check(d, 'tax_information').passed, false);
  });
  test('the data is put right again', async () => {
    await taxPut('Y04', { declarations: [{ section: '80C', amount: 1000, status: 'rejected' }] });
    await taxPut('Y03', { previousEmployment: { income: 0, tds: 0, employer: '' } });
    await taxPut('Y02', { regime: 'new' }); await Employee.updateOne({ _id: E.Y02._id }, { panEnc: encrypt('ABCDE1234F'), panHint: '1234' });
    assert.equal(check(await view(), 'tax_information').passed, true);
  });
});

describe('annual tax reconciliation', () => {
  test('annual tax comes from the frozen tax rule; the difference is shortfall or excess against the TDS deducted', async () => {
    const out = ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    assert.equal(out.reconciliation.runNo, 1); assert.equal(out.stage, 'exception_resolution');
    // two months of income only: 300000 is inside the zero slab and the rebate, so the tax is 0 and everything deducted is an excess
    const r = await rec('Y01'), tds = await sumTds('Y01');
    assert.equal(r.regime, 'new'); assert.equal(r.annualEarnings, 300000); assert.equal(r.taxableIncome, 300000); assert.equal(r.annualTaxableIncome, 225000); assert.equal(r.annualTax, 0);
    assert.equal(r.tdsDeducted, Math.round(tds * 100) / 100); assert.ok(r.tdsDeducted > 0); assert.equal(r.difference, -r.tdsDeducted); assert.equal(r.status, 'excess');
    assert.ok(r.refs.rule.id && r.refs.rule.version === 1 && r.refs.rule.regime === 'new'); assert.equal(r.refs.periodIds.length, 2);
    assert.equal(r.panOnFile, true); assert.ok(!JSON.stringify(r).includes('ABCDE1234F') && !('pan' in r));
    assert.equal((await audits('Year-End Reconciliation Run')).length, 1);
  });
  test('previous employer income and TDS, other income and tax deducted elsewhere are part of the liability', async () => {
    await taxPut('Y02', { previousEmployment: { income: 1000000, tds: 40000, employer: 'Old Co' } });
    await taxPut('Y03', { otherIncome: 1500000, taxDeductedElsewhere: 2000 });
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    const y2 = await rec('Y02'), t2 = await sumTds('Y02');
    // income 300000 + 1000000 = 1300000, taxable 1225000: 20000 + 40000 + 3750 = 63750, with 4% cess
    assert.equal(y2.annualTaxableIncome, 1225000); assert.equal(y2.annualTax, 66300); assert.equal(y2.previousEmployerTds, 40000);
    assert.equal(y2.difference, Math.round((66300 - t2 - 40000) * 100) / 100);
    const y3 = await rec('Y03'), t3 = await sumTds('Y03');
    // income 300000 + 1500000 = 1800000, taxable 1725000: 20000 + 40000 + 60000 + 25000 = 145000, with 4% cess
    assert.equal(y3.annualTax, 150800); assert.equal(y3.difference, Math.round((150800 - t3 - 2000) * 100) / 100); assert.equal(y3.status, 'shortfall'); assert.ok(y3.difference > 100000);
  });
  test('tax adjustments recorded on the employee tax information feed the same engine', async () => {
    ok(await sa.post(`${ST}/employees/${E.Y04._id}/tax/adjustments`).send({ financialYear: FY, kind: 'income', amount: 1000000, reason: 'Perquisite income assessed' }), 201);
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    assert.equal((await rec('Y04')).annualTaxableIncome, 1225000); // 300000 + 1000000 - 75000
    ok(await sa.post(`${ST}/employees/${E.Y04._id}/tax/adjustments`).send({ financialYear: FY, kind: 'income', amount: -1000000, reason: 'Assessment withdrawn' }), 201);
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
  });
  test('the employee tax record list is searchable and filterable', async () => {
    const all = ok(await sa.get(`${YE}/years/${FY}/employees`)); assert.equal(all.total, 4);
    assert.equal(ok(await sa.get(`${YE}/years/${FY}/employees?status=shortfall`)).items.every((x) => x.status === 'shortfall'), true);
    assert.equal(ok(await sa.get(`${YE}/years/${FY}/employees?q=Y03`)).total, 1);
    assert.equal((await sa.get(`${YE}/years/${FY}/employees/${E.Y01._id}x`)).status, 404);
  });
});

describe('adjustment handling', () => {
  test('an adjustment needs a reason, the right kind, and no more than the difference', async () => {
    assert.equal((await sa.post(`${YE}/years/${FY}/employees/${E.Y03._id}/adjustments`).send({ kind: 'recovery', amount: 100 })).status, 400); // no reason
    assert.equal((await adjust('Y03', { kind: 'refund', amount: 100 })).status, 409); // a shortfall is not refunded
    assert.equal((await adjust('Y01', { kind: 'recovery', amount: 100 })).status, 409); // an excess is not recovered
    assert.equal((await adjust('Y03', { kind: 'bogus', amount: 100 })).status, 400);
    assert.equal((await adjust('Y03', { kind: 'recovery', amount: 0 })).status, 400);
    const y3 = await rec('Y03'); assert.equal((await adjust('Y03', { kind: 'recovery', amount: y3.balance + 1 })).status, 409);
    assert.equal((await adjust('Y02', { kind: 'recovery', amount: 1 })).status, 201); // Y02 is in shortfall as well
  });
  test('a partial and then a final adjustment settle a shortfall; the audit names kinds, not amounts', async () => {
    const y3 = await rec('Y03'), half = Math.round(y3.balance / 2 * 100) / 100;
    const a = ok(await adjust('Y03', { kind: 'recovery', amount: half }), 201); assert.equal(a.status, 'shortfall'); assert.equal(a.adjustments.length, 1);
    const b = ok(await adjust('Y03', { kind: 'write_off', amount: a.balance }), 201);
    assert.equal(b.balance, 0); assert.equal(b.status, 'reconciled'); assert.equal(b.adjustments[0].byName.length > 0, true);
    assert.equal((await adjust('Y03', { kind: 'recovery', amount: 1 })).status, 409); // nothing left to settle
    const log = await audits('Year-End Adjustment Approved'); assert.ok(log.length >= 3); assert.ok(log.every((l) => /Kind: /.test(l.detail) && !/\d{4,}/.test(l.detail.replace(FY, ''))));
  });
  test('an excess is refunded; employees with missing data take no adjustment', async () => {
    const y1 = await rec('Y01');
    ok(await adjust('Y01', { kind: 'refund', amount: -y1.balance }), 201); assert.equal((await rec('Y01')).status, 'reconciled');
    await taxPut('Y04', { declarations: [{ section: '80C', amount: 1000, status: 'declared' }] });
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    const r = await adjust('Y04', { kind: 'refund', amount: 1 }); assert.equal(r.status, 409); assert.match(r.body.error, /missing tax information/);
  });
  test('changed source data makes the reconciliation stale: adjustments wait for a new run, and earlier adjustments survive it', async () => {
    await taxPut('Y04', { declarations: [{ section: '80C', amount: 1000, status: 'rejected' }] });
    const r = await adjust('Y02', { kind: 'recovery', amount: 1 }); assert.equal(r.status, 409); assert.match(r.body.error, /Run it again/);
    const d = await view(); assert.equal(d.reconciliation.fresh, false); assert.equal(d.stage, 'reconciliation');
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    assert.equal((await rec('Y03')).adjustments.length, 2); assert.equal((await rec('Y03')).status, 'reconciled');
    assert.equal((await rec('Y01')).adjustments.length, 1);
  });
});

describe('closure workflow and controls', () => {
  test('closing is refused while a shortfall is unsettled', async () => {
    const d = await view();
    assert.equal(d.stage, 'exception_resolution'); assert.equal(check(d, 'settlement').passed, false);
    for (const a of ['approve', 'close']) { const r = await sa.post(`${YE}/years/${FY}/${a}`).send({}); assert.equal(r.status, 409); assert.match(r.body.error, /settled by an approved adjustment/); }
  });
  test('open payroll exceptions that need a fix block the year', async () => {
    const x = await mongoose.connection.collection('payroll_exceptions').insertOne({ organizationId: orgId, payrollPeriodId: new mongoose.Types.ObjectId(String(apr.id)), employeeId: E.Y01._id, employeeCode: 'Y01', code: 'calculation_error', severity: 'error', message: 'Test exception', status: 'open', createdAt: new Date(), updatedAt: new Date() });
    const d = await view(); assert.equal(check(d, 'payroll_exceptions').passed, false); assert.equal(d.exceptions.errors, 1);
    assert.equal(ok(await sa.get(`${YE}/years/${FY}/reports/payroll-exceptions`)).rows.filter((r) => r.message === 'Test exception').length, 1);
    await mongoose.connection.collection('payroll_exceptions').deleteOne({ _id: x.insertedId });
    assert.equal(check(await view(), 'payroll_exceptions').passed, true);
  });
  test('settling the rest reaches Final Approval; approval and closing are separate steps', async () => {
    const y2 = await rec('Y02'), y4 = await rec('Y04'); ok(await adjust('Y02', { kind: 'write_off', amount: y2.balance }), 201); ok(await adjust('Y04', { kind: 'refund', amount: -y4.balance }), 201);
    const d = await view(); assert.equal(d.stage, 'final_approval'); assert.equal(d.ready, true); assert.equal(d.actions.close, false);
    assert.equal((await sa.post(`${YE}/years/${FY}/close`).send({})).status, 409); // approve first
    ok(await sa.post(`${YE}/years/${FY}/approve`).send({}));
    assert.equal((await sa.post(`${YE}/years/${FY}/approve`).send({})).status, 409);
    assert.equal((await view()).actions.close, true); assert.equal((await audits('Year-End Approved')).length, 1);
  });
  test('new data after approval withdraws it: the year is not closed on numbers nobody approved', async () => {
    await taxPut('Y01', { otherIncome: 10 });
    const d = await view(); assert.equal(d.stage, 'reconciliation');
    assert.equal((await sa.post(`${YE}/years/${FY}/close`).send({})).status, 409);
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    const y1 = await rec('Y01'); assert.ok(Math.abs(y1.balance) <= 1);
    const v = await view(); assert.equal(v.stage, 'final_approval'); assert.equal(v.approvedAt, null); // a new run needs a new approval
    ok(await sa.post(`${YE}/years/${FY}/approve`).send({}));
  });
  let snapBefore;
  test('closing ends the year and leaves finalized monthly payroll exactly as it was', async () => {
    const snap = async () => JSON.stringify({ p: await PayrollPeriod.find({ organizationId: orgId }).sort({ payrollMonth: 1 }).lean(), r: await PayrollRecord.find({ organizationId: orgId }).sort({ employeeId: 1, payrollPeriodId: 1 }).lean(), s: await PayrollStatutoryRecord.find({ organizationId: orgId }).sort({ employeeId: 1, payrollPeriodId: 1 }).lean() });
    snapBefore = await snap();
    const d = ok(await sa.post(`${YE}/years/${FY}/close`).send({}));
    assert.equal(d.stage, 'closed'); assert.equal(d.closed, true); assert.ok(d.closedAt); assert.equal((await audits('Year-End Closed')).length, 1);
    assert.equal(await snap(), snapBefore);
  });
  test('a closed year takes no reconciliation, adjustment, tax change, new payroll or payroll reopening', async () => {
    assert.equal((await sa.post(`${YE}/years/${FY}/reconcile`)).status, 423);
    assert.equal((await adjust('Y01', { kind: 'refund', amount: 1 })).status, 423);
    assert.equal((await sa.put(`${ST}/employees/${E.Y01._id}/tax`).send({ financialYear: FY, otherIncome: 5, reason: 'late change' })).status, 423);
    assert.equal((await sa.post(`${ST}/employees/${E.Y01._id}/tax/adjustments`).send({ financialYear: FY, kind: 'tax', amount: 5, reason: 'late change' })).status, 423);
    assert.equal((await sa.post(`${PR}/periods`).send(MONTH('06', '30'))).status, 423);
    const r = await sa.post(`${PR}/periods/${apr.id}/reopen`).send({ reason: 'Correct April payroll' }); assert.equal(r.status, 423); assert.match(r.body.error, /year-end is closed/);
    assert.equal((await PayrollPeriod.findById(apr.id)).status, 'finalized');
    assert.equal((await sa.post(`${YE}/years/${FY}/close`).send({})).status, 409);
  });
  test('reports still build for a closed year', async () => {
    assert.equal(ok(await sa.get(`${YE}/years/${FY}/reports/closure-status`)).closed, true);
  });
  test('reopening needs a reason, is audited and recorded, and does not touch payroll', async () => {
    assert.equal((await sa.post(`${YE}/years/${FY}/reopen`).send({ reason: 'short' })).status, 400);
    const d = ok(await sa.post(`${YE}/years/${FY}/reopen`).send({ reason: 'Late previous-employer certificate received' }));
    assert.equal(d.stage, 'reconciliation'); assert.equal(d.reopenCount, 1); assert.equal(d.closedAt, null); assert.equal(d.approvedAt, null);
    const h = d.history.filter((x) => /reopened/.test(x.action)); assert.equal(h.length, 1); assert.match(h[0].reason, /certificate/); assert.equal(h[0].byName.length > 0, true);
    const a = await audits('Year-End Reopened'); assert.equal(a.length, 1); assert.match(a[0].reason, /certificate/);
    assert.equal((await sa.post(`${YE}/years/${FY}/reopen`).send({ reason: 'Reopen it again please' })).status, 409); // not closed
    assert.equal((await PayrollPeriod.findById(apr.id)).status, 'finalized');
    await taxPut('Y01', { otherIncome: 0 }); // tax information can be corrected again
  });
});

describe('historical protection and configuration references', () => {
  test('the reconciliation keeps pointing at the tax rule version and payroll periods it used, even if the rule later changes', async () => {
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    const d = await view();
    assert.equal(d.reconciliation.refs.rules.length, 1); assert.equal(d.reconciliation.refs.rules[0].version, 1); assert.equal(d.reconciliation.refs.periods.length, 2);
    const prior = await rec('Y03');
    await StatutoryRule.updateMany({ organizationId: orgId, ruleType: 'tds' }, { $set: { standardDeduction: 0, cessRate: 0 } }); // a later change to the live rule
    ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
    const after = await rec('Y03'); assert.equal(after.annualTax, prior.annualTax); assert.equal(after.annualTaxableIncome, prior.annualTaxableIncome);
  });
});

describe('year-end reports', () => {
  const KEYS = ['annual-earnings', 'employee-tds', 'tax-reconciliation', 'statutory-summary', 'outstanding-declarations', 'payroll-exceptions', 'closure-status'];
  test('every report is listed and builds on request', async () => {
    assert.deepEqual(ok(await sa.get(`${YE}/years/${FY}/reports`)).items.map((x) => x.key), KEYS);
    for (const k of KEYS) { const r = ok(await sa.get(`${YE}/years/${FY}/reports/${k}`)); assert.ok(r.columns.length && Array.isArray(r.rows)); }
    assert.equal((await sa.get(`${YE}/years/${FY}/reports/nope`)).status, 404);
  });
  test('figures match the finalized payroll', async () => {
    const earn = ok(await sa.get(`${YE}/years/${FY}/reports/annual-earnings`)), gross = (await PayrollRecord.find({ organizationId: orgId, finalized: true })).reduce((t, r) => t + r.grossEarnings, 0);
    assert.equal(earn.rows.reduce((t, r) => t + r.annualEarnings, 0), gross); assert.equal(earn.rows.length, 4);
    const tds = ok(await sa.get(`${YE}/years/${FY}/reports/employee-tds`));
    for (const row of tds.rows) assert.equal(row.tdsDeducted, Math.round((await sumTds(row.code)) * 100) / 100);
    const rc = ok(await sa.get(`${YE}/years/${FY}/reports/tax-reconciliation`)), y3 = rc.rows.find((r) => r.code === 'Y03');
    assert.equal(y3.annualTax, 150800); assert.equal(y3.status, 'reconciled'); assert.equal(y3.balance, 0);
  });
  test('the reconciliation report refuses to build before a run on the current data', async () => {
    await taxPut('Y01', { otherIncome: 7 });
    const r = await sa.get(`${YE}/years/${FY}/reports/tax-reconciliation`); assert.equal(r.status, 409);
    await taxPut('Y01', { otherIncome: 0 }); ok(await sa.post(`${YE}/years/${FY}/reconcile`).send({}));
  });
  test('downloads are built on request as CSV, Excel and PDF, are not cached, and carry no PAN', async () => {
    const csv = await sa.get(`${YE}/years/${FY}/reports/tax-reconciliation?format=csv`).buffer(true).parse((res, cb) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => cb(null, b)); });
    assert.equal(csv.status, 200); assert.match(csv.headers['content-type'], /text\/csv/); assert.match(csv.headers['content-disposition'], /attachment; filename="year-end-tax-reconciliation-2026-27\.csv"/); assert.equal(csv.headers['cache-control'], 'no-store');
    assert.match(csv.body, /Emp ID,Employee,Regime/); assert.ok(csv.body.includes('Y03')); assert.ok(!/ABCDE1234F|[A-Z]{5}\d{4}[A-Z]/.test(csv.body));
    const pdf = await sa.get(`${YE}/years/${FY}/reports/employee-tds?format=pdf`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(pdf.status, 200); assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
    const xlsx = await sa.get(`${YE}/years/${FY}/reports/statutory-summary?format=xlsx`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(xlsx.status, 200); assert.equal(xlsx.body.subarray(0, 2).toString(), 'PK');
    assert.equal((await sa.get(`${YE}/years/${FY}/reports/employee-tds?format=exe`)).status, 400);
  });
  test('report generation is audited with the report, format and row count; never amounts', async () => {
    const a = await audits('Year-End Report Generated'); assert.ok(a.length >= 10);
    const pdfLog = a.find((l) => /Report: employee-tds; Format: pdf/.test(l.detail)); assert.ok(pdfLog); assert.match(pdfLog.detail, /Rows: 4/);
  });
  test('the statutory and exception reports never expose identity numbers, even if an exception message holds one', async () => {
    await mongoose.connection.collection('payroll_exceptions').insertOne({ organizationId: orgId, payrollPeriodId: new mongoose.Types.ObjectId(String(apr.id)), employeeId: E.Y01._id, employeeCode: 'Y01', code: 'invalid_input', severity: 'warning', message: 'PAN ABCDE1234F and Aadhaar 1234 5678 9012 on file', status: 'open', createdAt: new Date(), updatedAt: new Date() });
    const r = ok(await sa.get(`${YE}/years/${FY}/reports/payroll-exceptions`)); assert.equal(r.rows.filter((x) => x.type === 'invalid_input').length, 1);
    const text = JSON.stringify(r); assert.ok(!text.includes('ABCDE1234F') && !text.includes('1234 5678 9012')); assert.match(text, /\[PAN\]/);
  });
});
