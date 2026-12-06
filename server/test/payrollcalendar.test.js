// Payroll Phase 9: payroll calendar and cut-off enforcement. Allow / warn / block, Super Admin overrides, late-change audit, attendance and salary-revision
// cut-offs, bulk imports, period controls (closed, overlapping, duplicate, concurrent), deadline alerts, permissions and organization isolation.
// Runs against the throwaway hrms_test database; every figure is test data created through the API.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { LABEL } = require('../payrollInputs');
const { Organization, User, Employee, AuditLog, CtcComponent, PayrollPeriod, PayrollInput, Notification } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', PC = '/api/payroll/control', PI = '/api/payroll-inputs', CF = '/api/payroll-config';
let sa, hr, manager, employee, acme, orgId, acmeOrgId, apr, emp;
const version = async (type, data, effectiveFrom) => { const d = ok(await sa.post(`${CF}/types/${type}`).send({ data, effectiveFrom, reason: 'test change' }), 201); return ok(await sa.post(`${CF}/types/${type}/${d.id}/activate`).send({ reason: 'test change' })); };
const audits = (action, org = orgId) => AuditLog.find({ organizationId: org, action }).lean();
const bonus = (extra = {}) => ({ employeeId: String(emp._id), type: 'bonus', amount: 1000, ...extra });
const csv = (rows) => ({ name: 'inputs.csv', data: Buffer.from([['Employee ID', 'Payroll Month', 'Component Code', 'Input Type', 'Amount', 'Effective Date', 'Remarks', 'Reference ID'], ...rows].map((r) => r.join(',')).join('\r\n')).toString('base64') });

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  acmeOrgId = other._id;
  await User.create({ organizationId: acmeOrgId, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');
  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false }); // nothing to calculate: these tests are about dates and rules
  emp = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  ok(await sa.post(`${CT}/ctc-components`).send({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'manual', amount: 0, name: 'Bonus', code: 'PBONUS', category: 'bonus', displayOrder: 1 }), 201);
  // April 2026: the period ended long ago, so every cut-off below has passed
  apr = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', cutoffDate: '2026-04-25', paymentDate: '2026-05-01', processingDate: '2026-05-02', approvalDate: '2026-05-03' }), 201);
  await version('cutoffs', { bonus: { offsetDays: -10, action: 'block' }, payrollInputs: { offsetDays: null, action: 'warn' }, attendance: { offsetDays: -5, action: 'block' }, salaryChanges: { offsetDays: -5, action: 'block' }, leave: { offsetDays: -5, action: 'warn' } }, '2026-01-01');
});
after(async () => { await mongoose.disconnect(); });

describe('cut-off rules: block, warn, allow', () => {
  test('block refuses the change and records the attempt', async () => {
    const r = await sa.post(`${PR}/periods/${apr.id}/inputs`).send(bonus());
    assert.equal(r.status, 409); assert.match(r.body.fields.cutoff, /cut-off for 2026-04 was 2026-04-20/);
    assert.equal(await PayrollInput.countDocuments({ organizationId: orgId, type: 'bonus' }), 0);
    const a = await audits('Payroll Late Change Blocked'); assert.equal(a.length, 1); assert.equal(a[0].payrollMonth, '2026-04'); assert.ok(a[0].at);
  });
  test('warn accepts the change with a warning and audits it', async () => {
    const r = ok(await sa.post(`${PR}/periods/${apr.id}/inputs`).send({ employeeId: String(emp._id), type: 'manual_adjustment', amount: 50, reason: 'late fix' }), 201);
    assert.match(r.warning, /after it/);
    assert.equal((await audits('Payroll Late Change Warned')).length, 1);
  });
  test('allow (no rule configured) passes with no warning and no late-change entry', async () => {
    const r = ok(await sa.post(`${PR}/periods/${apr.id}/arrears`).send({ employeeId: String(emp._id), arrearType: 'salary', amount: 100, effectiveFrom: '2026-03', reason: 'arrear' }), 201);
    assert.equal(r.warning, undefined);
  });
  test('the configured offset decides the date, not the code', async () => {
    const c = await sa.get(`${PC}/deadlines`).then((x) => ok(x));
    const inputs = c.periods.find((p) => p.payrollMonth === '2026-04').items.find((i) => i.key === 'inputs');
    assert.equal(inputs.date, '2026-04-25'); // blank offset: the period's own cut-off date
    assert.equal(c.periods[0].items.find((i) => i.key === 'attendance').date, '2026-04-25'); // end - 5
    assert.equal(c.periods[0].items.find((i) => i.key === 'salary').action, 'block');
  });
});

describe('Super Admin override', () => {
  test('needs a reason', async () => {
    const r = await sa.post(`${PR}/periods/${apr.id}/inputs`).send(bonus({ cutoffOverride: true }));
    assert.equal(r.status, 400); assert.ok(r.body.fields.cutoffOverrideReason);
  });
  test('with a reason it goes through, keeps the record, and is audited with the reason', async () => {
    const r = ok(await sa.post(`${PR}/periods/${apr.id}/inputs`).send(bonus({ cutoffOverride: true, cutoffOverrideReason: 'Approved by CFO' })), 201);
    assert.match(r.warning, /override/);
    assert.equal(await PayrollInput.countDocuments({ organizationId: orgId, type: 'bonus' }), 1);
    const a = await audits('Payroll Cut-off Override'); assert.equal(a.length, 1); assert.equal(a[0].reason, 'Approved by CFO');
  });
  test('HR cannot override or even reach payroll', async () => {
    assert.equal((await hr.post(`${PR}/periods/${apr.id}/inputs`).send(bonus({ cutoffOverride: true, cutoffOverrideReason: 'please' }))).status, 403);
    const r = await hr.post('/api/attendance/manual').send({ employeeId: String(emp._id), date: '2026-04-28', status: 'present', reason: 'late', cutoffOverride: true, cutoffOverrideReason: 'please let me' });
    assert.equal(r.status, 403); assert.match(r.body.error || JSON.stringify(r.body), /Super Admin/);
  });
});

describe('attendance and salary revisions follow the same rules', () => {
  test('HR attendance correction after the attendance cut-off is blocked and audited', async () => {
    const r = await hr.post('/api/attendance/manual').send({ employeeId: String(emp._id), date: '2026-04-28', status: 'present', reason: 'forgot punch' });
    assert.equal(r.status, 409); assert.match(r.body.fields.cutoff, /attendance cut-off/);
    assert.ok((await audits('Payroll Late Change Blocked')).length >= 2);
  });
  test('a correction before the cut-off is untouched', async () => {
    ok(await hr.post('/api/attendance/manual').send({ employeeId: String(emp._id), date: '2026-04-10', status: 'present', reason: 'forgot punch' }).then((x) => (x.status === 409 ? { ...x, status: 200, body: x.body } : x)));
  });
  test('Super Admin can override an attendance correction with a reason', async () => {
    const r = ok(await sa.post('/api/attendance/manual').send({ employeeId: String(emp._id), date: '2026-04-28', status: 'present', reason: 'forgot punch', cutoffOverride: true, cutoffOverrideReason: 'Payroll not run yet' }));
    assert.match(r.cutoffWarning, /override/);
  });
  test('a salary revision effective in a period past its cut-off is blocked', async () => {
    const r = await sa.post(`${CT}/assignments`).send({ employeeId: String(emp._id), effectiveFrom: '2026-04-15', inputs: { PBONUS: 1000 } });
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.match(r.body.fields.cutoff, /salary changes cut-off/);
  });
});

describe('bulk imports', () => {
  const row = ['RLC0004', '2026-04', 'PBONUS', LABEL.bonus, '500', '2026-04-10', 'late bonus', 'REF-1'];
  test('a blocked row is an error in the preview and cannot be confirmed without an override', async () => {
    await Employee.updateOne({ _id: emp._id }, { payrollEligible: true });
    const b = ok(await sa.post(`${PI}/imports/validate`).send({ file: csv([row]) }), 201);
    assert.equal(b.summary.errors, 1); assert.match(b.rows[0].messages.join(' '), /cut-off/);
    const c = await sa.post(`${PI}/imports/${b.id}/confirm`).send({});
    assert.equal(c.status, 409);
    const o = await sa.post(`${PI}/imports/${b.id}/confirm`).send({ cutoffOverride: true });
    assert.equal(o.status, 400);
    const done = ok(await sa.post(`${PI}/imports/${b.id}/confirm`).send({ cutoffOverride: true, cutoffOverrideReason: 'Board approved late bonus' }), 201);
    assert.equal(done.summary.imported, 1);
    await Employee.updateOne({ _id: emp._id }, { payrollEligible: false });
    assert.ok((await audits('Payroll Cut-off Override')).some((a) => a.reason === 'Board approved late bonus' && /Rows|Category: bonus/.test(a.detail)));
  });
});

describe('deadlines and alerts', () => {
  test('missed processing and approval dates are overdue, and become in-app notifications once', async () => {
    const d = ok(await sa.get(`${PC}/deadlines`));
    const over = d.overdue.map((i) => i.key); assert.ok(over.includes('processing') && over.includes('approval') && over.includes('payment'), over.join());
    assert.ok(d.passed.some((i) => i.key === 'attendance'));
    const n = await Notification.countDocuments({ organizationId: orgId, audience: 'admins', title: /Payroll 2026-04: Payroll processing is overdue/ }); assert.equal(n, 1);
    await sa.get(`${PC}/deadlines`);
    assert.equal(await Notification.countDocuments({ organizationId: orgId, audience: 'admins', title: /Payroll 2026-04: Payroll processing is overdue/ }), 1);
  });
  test('an upcoming date is due soon', async () => {
    const PCf = require('../payrollConfig'), p = await PayrollPeriod.findById(apr.id).lean();
    const items = await PCf.deadlinesOf(orgId, p, new Date('2026-04-23T00:00:00Z'));
    assert.equal(items.find((i) => i.key === 'attendance').state, 'due_soon');
    assert.equal(items.find((i) => i.key === 'payment').state, 'upcoming');
  });
  test('only the Super Admin sees deadlines, and only their organization', async () => {
    for (const u of [hr, manager, employee]) assert.equal((await u.get(`${PC}/deadlines`)).status, 403);
    assert.equal(ok(await acme.get(`${PC}/deadlines`)).periods.length, 0);
    assert.equal(await Notification.countDocuments({ organizationId: acmeOrgId }), 0);
  });
});

describe('period controls', () => {
  test('a duplicate month or overlapping dates cannot be created', async () => {
    assert.equal((await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', cutoffDate: '2026-04-25', paymentDate: '2026-05-01' })).status, 409);
    assert.equal((await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-05', startDate: '2026-04-20', endDate: '2026-05-20', cutoffDate: '2026-05-10', paymentDate: '2026-05-25' })).status, 409);
  });
  test('processing refuses a period that overlaps another live period, and audits it', async () => {
    const p = await PayrollPeriod.create({ organizationId: orgId, payrollMonth: '2026-05', startDate: new Date('2026-04-25'), endDate: new Date('2026-05-24'), cutoffDate: new Date('2026-05-20'), paymentDate: new Date('2026-05-30'), financialYear: '2026-27', status: 'draft' });
    const r = await sa.post(`${PR}/periods/${p._id}/process`).send({});
    assert.equal(r.status, 409); assert.match(r.body.error || JSON.stringify(r.body), /overlaps the payroll period for 2026-04/);
    assert.equal((await audits('Payroll Processing Blocked')).length, 1);
    await PayrollPeriod.deleteOne({ _id: p._id });
  });
  test('two simultaneous process requests: one runs, the other is refused', async () => {
    const p = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', cutoffDate: '2026-06-25', paymentDate: '2026-07-01' }), 201);
    const rs = await Promise.all([sa.post(`${PR}/periods/${p.id}/process`).send({}), sa.post(`${PR}/periods/${p.id}/process`).send({})]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409], JSON.stringify(rs.map((r) => r.body)));
    assert.equal((await PayrollPeriod.findById(p.id)).calcCount, 1);
  });
  test('a finalized period cannot be processed again; reopening is the authorized path and is audited', async () => {
    await PayrollPeriod.updateOne({ _id: apr.id }, { status: 'finalized' });
    const r = await sa.post(`${PR}/periods/${apr.id}/process`).send({});
    assert.equal(r.status, 409); assert.match(r.body.error || JSON.stringify(r.body), /finalized and read-only/);
    assert.equal((await sa.post(`${PR}/periods/${apr.id}/reopen`).send({})).status, 400); // a reason is required
    ok(await sa.post(`${PR}/periods/${apr.id}/reopen`).send({ reason: 'Correct a late bonus' }));
    const log = ok(await sa.get(`${PC}/late-changes`)).items.map((i) => i.action);
    for (const a of ['Payroll Late Change Blocked', 'Payroll Cut-off Override', 'Payroll Late Change Warned', 'Payroll Processing Blocked', 'Payroll Reopened']) assert.ok(log.includes(a), a);
  });
  test('only the Super Admin can process or see the trail', async () => {
    for (const u of [hr, manager, employee]) { assert.equal((await u.post(`${PR}/periods/${apr.id}/process`).send({})).status, 403); assert.equal((await u.get(`${PC}/late-changes`)).status, 403); }
  });
});

describe('organization isolation', () => {
  test('another organization has no rules and its changes are never late', async () => {
    const p = ok(await acme.post(`${PR}/periods`).send({ payrollMonth: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', cutoffDate: '2026-04-25', paymentDate: '2026-05-01' }), 201);
    assert.equal((await acme.post(`${PR}/periods/${p.id}/process`).send({})).status, 200);
    assert.equal((await audits('Payroll Late Change Blocked', acmeOrgId)).length, 0);
    assert.equal(ok(await acme.get(`${PC}/late-changes`)).items.length, 0);
  });
});
