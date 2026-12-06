// Payroll Phase 7: bulk payroll inputs, manual inputs, adjustments, corrections and reversals. Covers the template, upload validation, preview and confirmation,
// duplicate detection, cut-offs, finalized-payroll protection, Super Admin only rights, the audit trail, payroll engine integration and organization isolation.
// Runs against the throwaway hrms_test database; every figure is test data created through the API.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const ExcelJS = require('exceljs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PayrollPeriod, PayrollRecord, PayrollInput, PayrollAdjustment, PayrollImport, PayrollInputHistory } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', PI = '/api/payroll-inputs', CF = '/api/payroll-config';
const period = (m, last, pay) => ({ payrollMonth: m, startDate: `${m}-01`, endDate: `${m}-${last}`, cutoffDate: `${m}-25`, paymentDate: pay });
let sa, hr, manager, employee, acme, orgId, acmeOrgId, may, june, aug, importBatch;
const E = {};
const HEAD = ['Employee ID', 'Payroll Month', 'Component Code', 'Input Type', 'Amount', 'Effective Date', 'Remarks', 'Reference ID'];
const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csvFile = (rows, head = HEAD) => ({ name: 'inputs.csv', data: Buffer.from([head, ...rows].map((r) => r.map(q).join(',')).join('\r\n')).toString('base64') });
const validate = (rows, head) => sa.post(`${PI}/imports/validate`).send({ file: csvFile(rows, head) });
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: 'present' })));
const version = async (type, data, effectiveFrom, reason = 'test change') => { const d = ok(await sa.post(`${CF}/types/${type}`).send({ data, effectiveFrom, reason }), 201); return ok(await sa.post(`${CF}/types/${type}/${d.id}/activate`).send({ reason })); };
const record = (p, k) => PayrollRecord.findOne({ organizationId: orgId, payrollPeriodId: p.id, employeeId: E[k]._id }).lean();
const rows = (b, s) => b.rows.filter((r) => r.status === s);
const byRow = (b, n) => b.rows.find((r) => r.row === n);

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  acmeOrgId = other._id;
  await User.create({ organizationId: acmeOrgId, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'Performance Bonus', code: 'PBONUS', category: 'bonus', frequency: 'annual', calculationType: 'formula', formula: 'BASIC * 0.5', displayOrder: 3 }),
    comp({ name: 'Sales Incentive', code: 'SINC', category: 'incentive', frequency: 'one_time', calculationType: 'manual', displayOrder: 4 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 5 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 6 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const tmpl = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  const mk = (n, code, doj, extra = {}) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Inp', officialEmail: `${n.toLowerCase()}@inp.test`, departmentId: tmpl.departmentId, designationId: tmpl.designationId, locationId: tmpl.locationId, currentState: 'West Bengal', dateOfJoining: new Date(doj), ...extra });
  E.one = await mk('One', 'PIN001', '2025-01-01');
  E.two = await mk('Two', 'PIN002', '2025-01-01');
  E.late = await mk('Late', 'PIN003', '2026-09-01'); // joins after June
  E.held = await mk('Held', 'PIN004', '2025-01-01', { payrollEligible: false });
  for (const k of ['one', 'two']) ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[k]._id, effectiveFrom: '2026-01-01', state: 'West Bengal' }), 201);
  for (const k of ['one', 'two']) { await present(E[k], '2026-05-01', '2026-05-31'); await present(E[k], '2026-06-01', '2026-06-30'); }
  // components the structure does not need: a plain deduction, an earning with a ceiling, an inactive earning (created directly: they only have to exist in the master)
  await CtcComponent.insertMany([
    { organizationId: orgId, name: 'Loan Recovery', code: 'LOANREC', type: 'deduction', calculationType: 'manual', frequency: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active' },
    { organizationId: orgId, name: 'Capped Allowance', code: 'CAPPED', type: 'earning', calculationType: 'manual', frequency: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active', maxValue: 10000, minValue: 100 },
    { organizationId: orgId, name: 'Old Allowance', code: 'OLDALW', type: 'earning', calculationType: 'manual', frequency: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'inactive' },
    { organizationId: orgId, name: 'Acme Only', code: 'ACMEONLY', type: 'earning', calculationType: 'manual', frequency: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active' },
  ].map((c, n) => (c.code === 'ACMEONLY' ? { ...c, organizationId: acmeOrgId } : { ...c, displayOrder: 10 + n })));
}, { timeout: 180000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('template', () => {
  test('the Excel and CSV templates carry exactly the agreed columns, no example data and no calculated or organization fields', async () => {
    const c = await sa.get(`${PI}/template?format=csv`);
    assert.equal(c.status, 200); assert.match(c.headers['content-disposition'], /payroll-input-template\.csv/);
    assert.equal(c.text.replace(/^﻿/, '').trim(), HEAD.join(','));
    assert.ok(!/organi|gross|net pay|\bpf\b|esi|tds|name/i.test(c.text));
    const x = await sa.get(`${PI}/template`).buffer().parse((res, cb) => { const d = []; res.on('data', (b) => d.push(b)); res.on('end', () => cb(null, Buffer.concat(d))); });
    assert.equal(x.status, 200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.body);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Payroll Inputs', 'Instructions', 'Components']);
    assert.deepEqual(wb.getWorksheet('Payroll Inputs').getRow(1).values.slice(1), HEAD);
    assert.equal(wb.getWorksheet('Payroll Inputs').rowCount, 1); // header only: no hardcoded example rows or component codes
    const codes = wb.getWorksheet('Components').getSheetValues().slice(2).map((r) => r[1]); // read from the organization's component master
    assert.ok(codes.includes('PBONUS') && codes.includes('LOANREC') && !codes.includes('PFEE') && !codes.includes('ACMEONLY') && !codes.includes('OLDALW'));
    assert.equal(wb.getWorksheet('Instructions').getSheetValues().slice(2).filter((r) => r[2] === 'Yes').length, 7);
  });
});

describe('Super Admin only, enforced on the server', () => {
  test('HR Admin, manager, employee and anonymous callers are refused on every route', async () => {
    const calls = [['get', '/template'], ['get', '/meta'], ['get', '/imports'], ['post', '/imports/validate'], ['get', '/inputs'], ['post', '/inputs'], ['get', '/adjustments'], ['post', '/adjustments'], ['get', '/history'],
      ['post', '/imports/000000000000000000000000/confirm'], ['put', '/inputs/000000000000000000000000'], ['delete', '/inputs/000000000000000000000000'], ['post', '/inputs/000000000000000000000000/reverse'], ['post', '/adjustments/000000000000000000000000/reverse']];
    for (const who of [hr, manager, employee]) for (const [m, p] of calls) assert.equal((await who[m](PI + p).send({})).status, 403, `${m} ${p}`);
    for (const [m, p] of calls) assert.equal((await request(app)[m](PI + p).send({})).status, 401, `${m} ${p} anonymous`);
    assert.equal(await PayrollImport.countDocuments(), 0);
  });
});

describe('periods', () => {
  test('May is processed with a manual input and finalized; June and August stay open', async () => {
    may = ok(await sa.post(`${PR}/periods`).send(period('2026-05', 31, '2026-06-01')), 201);
    june = ok(await sa.post(`${PR}/periods`).send(period('2026-06', 30, '2026-07-01')), 201);
    aug = ok(await sa.post(`${PR}/periods`).send(period('2026-08', 31, '2026-09-01')), 201);
    E.mayInput = ok(await sa.post(`${PI}/inputs`).send({ employeeId: 'PIN001', payrollMonth: '2026-05', componentCode: 'PBONUS', inputType: 'Bonus', amount: 2000, effectiveDate: '2026-05-10', remarks: 'May bonus' }), 201);
    ok(await sa.post(`${PR}/periods/${may.id}/process`).send({}));
    for (const a of ['review', 'approve', 'finalize']) ok(await sa.post(`${PR}/periods/${may.id}/${a}`).send({}));
    assert.equal((await PayrollPeriod.findById(may.id)).status, 'finalized');
  });
});

describe('bulk import: upload, validate, preview', () => {
  let batch;
  const GOOD = ['PIN001', '2026-06', 'PBONUS', 'Bonus', '5000', '2026-06-15', 'Q1 bonus', 'REF-1'];
  test('every rule is applied row by row and reported with a clear message; nothing is imported', async () => {
    const before = await PayrollInput.countDocuments();
    batch = ok(await validate([
      GOOD,                                                                                       // 2  valid bonus
      ['pin002', '2026-06', 'loanrec', 'recovery', '1,000.50', '15/06/2026', 'Loan EMI', ''],       // 3  valid: case-insensitive, comma amount, DD/MM/YYYY
      ['PIN999', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', 'test row', ''],                      // 4  unknown employee
      ['PIN001', '2026-06', 'NOSUCH', 'Bonus', '100', '2026-06-15', 'test row', ''],                      // 5  unknown component
      ['PIN001', '2026-06', 'LOANREC', 'Bonus', '100', '2026-06-15', 'test row', ''],                     // 6  deduction component for an earning
      ['PIN001', '2026-06', 'BASIC', 'Recovery', '100', '2026-06-15', 'test row', ''],                    // 7  earning component for a recovery
      ['PIN001', '2026-06', 'PBONUS', 'Bonus', '-5', '2026-06-15', 'test row', ''],                       // 8  negative amount
      ['PIN001', '2026-06', 'PBONUS', 'Bonus', '100', '31/02/2026', 'test row', ''],                      // 9  impossible date
      ['PIN001', '2026-06', 'PBONUS', 'Bonus', '100', '2026-07-02', 'test row', ''],                      // 10 date outside the period
      ['PIN001', '2026-06', 'HRA', 'Arrear', '800', '2026-04-30', 'April HRA revision', ''],        // 11 valid: an arrear may be dated before the period
      ['PIN001', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', '', ''],                        // 12 remarks missing
      ['PIN001', '2027-01', 'PBONUS', 'Bonus', '100', '2027-01-15', 'test row', ''],                      // 13 no payroll period
      ['PIN001', '2026-05', 'PBONUS', 'Bonus', '100', '2026-05-15', 'test row', ''],                      // 14 finalized payroll
      GOOD,                                                                                       // 15 duplicate of row 2
      ['PIN001', '2026-06', 'CAPPED', 'Other Earning', '20000', '2026-06-15', 'over the ceiling', ''], // 16 component maximum
      ['PIN003', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', 'test row', ''],                      // 17 joined after the period
      ['PIN004', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', 'test row', ''],                      // 18 held out of payroll
      ['PIN001', '2026-06', 'OLDALW', 'Other Earning', '100', '2026-06-15', 'test row', ''],              // 19 inactive component
      ['PIN001', '2026-06', 'PBONUS', 'Salary Bump', '100', '2026-06-15', 'test row', ''],                // 20 unknown input type
      ['PIN001', '2026-06', 'PBONUS', 'Variable Pay', '100', '2026-06-15', 'test row', ''],               // 21 variable pay is a manual-form type
      ['PIN001', '2026-06', 'PFEE', 'Recovery', '100', '2026-06-15', 'test row', ''],                     // 22 statutory deduction: payroll calculates it
      ['PIN001', '2026-06', 'SINC', 'Incentive', 'abc', '2026-06-15', 'test row', ''],                    // 23 not a number
      ['ACMEONLY', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', 'test row', ''],                    // 24 an employee id that does not exist here
      ['PIN001', '2026-06', 'SINC', 'Incentive', '100', '2026-06-15', 'test row', 'REF-1'],               // 25 reference already used in this file (other type: fine)
      ['PIN001', '26-6', 'PBONUS', 'Bonus', '100', '2026-06-15', 'test row', ''],                         // 26 bad month
    ]), 201);
    assert.deepEqual(batch.summary, { total: 25, valid: 4, errors: 20, duplicates: 1, warnings: 0 });
    assert.equal(batch.status, 'previewed'); importBatch = batch;
    assert.deepEqual(batch.rows.filter((r) => r.status === 'ok').map((r) => r.row), [2, 3, 11, 25]);
    assert.equal(byRow(batch, 3).treatment, 'deduction'); assert.equal(byRow(batch, 3).amount, 1000.5); assert.equal(byRow(batch, 3).effectiveDate, '2026-06-15'); assert.equal(byRow(batch, 3).componentCode, 'LOANREC');
    assert.equal(byRow(batch, 2).treatment, 'earning');
    const msg = (n) => byRow(batch, n).messages.join(' | ');
    assert.match(msg(4), /PIN999 is not an employee of this organization/);
    assert.match(msg(5), /NOSUCH is not a component/);
    assert.match(msg(6), /LOANREC is a deduction component and cannot be used for Bonus/);
    assert.match(msg(7), /BASIC is an earning component and cannot be used for Recovery/);
    assert.match(msg(8), /Amount: Enter an amount greater than 0/);
    assert.match(msg(9), /Effective Date: Use YYYY-MM-DD/);
    assert.match(msg(10), /Must fall inside the 2026-06 payroll period/);
    assert.match(msg(12), /Remarks: Required/);
    assert.match(msg(13), /no payroll period for 2027-01/);
    assert.match(msg(14), /finalized and read-only.*adjustment/);
    assert.equal(byRow(batch, 15).status, 'duplicate'); assert.match(msg(15), /Same entry as row 2/);
    assert.match(msg(16), /Above the maximum of 10000/);
    assert.match(msg(17), /joined after 2026-06 ended/);
    assert.match(msg(18), /not eligible.*Held out of payroll/);
    assert.match(msg(19), /OLDALW is inactive/);
    assert.match(msg(20), /Input Type: Use one of: Bonus, Incentive, Reimbursement, Arrear, Recovery, Other Earning, Other Deduction/);
    assert.match(msg(21), /Input Type: Use one of/);
    assert.match(msg(22), /statutory deduction/);
    assert.match(msg(23), /Amount: Enter an amount greater than 0/);
    assert.match(msg(24), /not an employee of this organization/);
    assert.match(msg(26), /Payroll Month: Use YYYY-MM/);
    assert.equal(await PayrollInput.countDocuments(), before); // preview writes no payroll input
    assert.equal(await PayrollImport.countDocuments({ organizationId: orgId }), 1);
  });
  test('a file that carries organization, name, pay or statutory columns is refused; so is a wrong file', async () => {
    for (const h of ['organizationId', 'Employee Name', 'Gross Pay', 'Net Pay', 'PF', 'ESI', 'TDS']) {
      const r = await validate([[...GOOD, 'x']], [...HEAD, h]);
      assert.equal(r.status, 400, h); assert.match(r.body.fields.file, /never read from a file/);
    }
    assert.match((await validate([['a']], ['Employee ID', 'Amount'])).body.fields.file, /Missing required columns?: Payroll Month, Component Code, Input Type/);
    assert.equal((await sa.post(`${PI}/imports/validate`).send({ file: { name: 'x.txt', data: Buffer.from('a').toString('base64') } })).status, 400);
    assert.equal((await sa.post(`${PI}/imports/validate`).send({})).status, 400);
    assert.match((await validate([])).body.fields.file, /no payroll input rows/);
  });
  test('an Excel upload (real date and number cells) reads the same way', async () => {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Payroll Inputs');
    ws.addRow(HEAD); ws.addRow(['PIN002', '2026-06', 'SINC', 'Incentive', 750, new Date(Date.UTC(2026, 5, 20)), 'Sales incentive', '']); ws.addRow(['PIN002', '2026-06', 'SINC', 'Incentive', '=1+1', new Date(Date.UTC(2026, 5, 20)), 'formula cell', '']);
    const r = ok(await sa.post(`${PI}/imports/validate`).send({ file: { name: 'in.xlsx', data: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64') } }), 201);
    assert.equal(r.summary.valid, 1); assert.equal(byRow(r, 2).amount, 750); assert.equal(byRow(r, 2).effectiveDate, '2026-06-20'); assert.equal(byRow(r, 3).status, 'error');
    ok(await sa.post(`${PI}/imports/${r.id}/discard`).send({}));
  });
  test('the error report lists exactly the rows that cannot be imported, with their problems', async () => {
    const r = await sa.get(`${PI}/imports/${batch.id}/errors?format=csv`);
    assert.equal(r.status, 200);
    const lines = r.text.replace(/^﻿/, '').trim().split(/\r\n/);
    assert.equal(lines.length, 1 + 21); assert.match(lines[0], /^Row,Employee ID,.*Status,Problems$/);
    assert.ok(lines.some((l) => /PIN999.*Error.*not an employee/.test(l))); assert.ok(lines.some((l) => /Duplicate.*Same entry as row 2/.test(l)));
    const x = await sa.get(`${PI}/imports/${batch.id}/errors`).buffer().parse((res, cb) => { const d = []; res.on('data', (b) => d.push(b)); res.on('end', () => cb(null, Buffer.concat(d))); });
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.body); assert.equal(wb.getWorksheet('Errors').rowCount, 22);
  });
  test('confirming with problem rows is refused unless the invalid ones are explicitly skipped; nothing is imported by the refusal', async () => {
    const before = await PayrollInput.countDocuments();
    const r = await sa.post(`${PI}/imports/${batch.id}/confirm`).send({});
    assert.equal(r.status, 409); assert.match(r.body.error, /21 rows cannot be imported.*Nothing was imported/);
    assert.equal(await PayrollInput.countDocuments(), before);
    assert.equal(ok(await sa.get(`${PI}/imports/${batch.id}`)).status, 'previewed');
  });
  test('a finalized period closes between preview and confirmation: the row is caught again and not imported', async () => {
    const b = ok(await validate([['PIN002', '2026-08', 'SINC', 'Incentive', '100', '2026-08-10', 'Aug incentive', '']]), 201);
    assert.equal(b.summary.valid, 1);
    await PayrollPeriod.updateOne({ _id: aug.id }, { status: 'approved' });
    const r = await sa.post(`${PI}/imports/${b.id}/confirm`).send({ skipInvalid: true });
    assert.equal(r.status, 409); assert.match(r.body.error, /no valid row/);
    await PayrollPeriod.updateOne({ _id: aug.id }, { status: 'draft' });
    ok(await sa.post(`${PI}/imports/${b.id}/discard`).send({}));
    assert.equal((await sa.post(`${PI}/imports/${b.id}/confirm`).send({ skipInvalid: true })).status, 409); // discarded
  });

  describe('confirm and import', () => {
    test('the valid rows become payroll inputs with the treatment taken from the component master; the rest are left out', async () => {
      const r = ok(await sa.post(`${PI}/imports/${batch.id}/confirm`).send({ skipInvalid: true }), 201);
      assert.equal(r.status, 'confirmed'); assert.equal(r.summary.imported, 4); assert.equal(r.summary.skipped, 21); assert.equal(r.confirmedByName, 'Rajesh Iyer');
      const inputs = await PayrollInput.find({ batchId: batch.id }).sort({ createdAt: 1 }).lean();
      assert.equal(inputs.length, 4);
      assert.deepEqual(inputs.map((i) => i.type).sort(), ['arrears', 'bonus', 'incentive', 'recovery']);
      const rec = inputs.find((i) => i.type === 'recovery');
      assert.equal(String(rec.organizationId), String(orgId)); assert.equal(rec.origin, 'import'); assert.equal(rec.source, 'manual'); assert.equal(rec.amount, 1000.5); assert.equal(rec.data.treatment, 'deduction'); assert.equal(rec.employeeCode, 'PIN002');
      assert.equal(rec.componentCode, 'LOANREC'); // kept as a reference: the engine only links earning components on earning inputs, and a recovery is not one
      const bonus = inputs.find((i) => i.type === 'bonus'); assert.equal(bonus.componentCode, 'PBONUS'); assert.equal(bonus.referenceId, 'REF-1'); assert.equal(bonus.reason, 'Q1 bonus');
      assert.equal(await PayrollInput.countDocuments({ organizationId: acmeOrgId }), 0);
      assert.equal(ok(await sa.get(`${PI}/imports/${batch.id}`)).rows.find((x) => x.row === 2).inputId, String(bonus._id));
    });
    test('a batch is confirmed once only', async () => {
      assert.equal((await sa.post(`${PI}/imports/${batch.id}/confirm`).send({ skipInvalid: true })).status, 409);
      assert.equal(await PayrollInput.countDocuments({ batchId: batch.id }), 4);
    });
    test('uploading the same file again flags what is already entered as duplicate', async () => {
      const again = ok(await validate([GOOD, ['PIN002', '2026-06', 'SINC', 'Incentive', '300', '2026-06-20', 'new one', 'REF-1']]), 201);
      assert.equal(again.summary.duplicates, 1); assert.equal(again.summary.valid, 1); assert.match(byRow(again, 2).messages.join(), /already entered/);
      ok(await sa.post(`${PI}/imports/${again.id}/discard`).send({}));
    });
    test('history, the batch list and the audit trail record who did what, when and from which batch', async () => {
      const h = ok(await sa.get(`${PI}/history?batchId=${batch.id}`)).items;
      assert.equal(h.length, 4); assert.ok(h.every((x) => x.action === 'imported' && x.source === 'import' && x.byName === 'Rajesh Iyer' && x.at && x.payrollMonth === '2026-06'));
      assert.equal(ok(await sa.get(`${PI}/imports`)).items[0].status === undefined, false);
      const logs = await AuditLog.find({ organizationId: orgId, action: { $regex: /^Payroll Input Import/ } }).sort({ at: 1 }).lean();
      assert.ok(logs.some((l) => l.action === 'Payroll Input Import Validated') && logs.some((l) => l.action === 'Payroll Input Import Discarded'));
      const conf = logs.find((l) => l.action === 'Payroll Input Import Confirmed');
      assert.equal(conf.userName, 'Rajesh Iyer'); assert.ok(conf.at); assert.match(conf.detail, new RegExp(`Batch: ${batch.id}; Source: bulk import; Imported: 4; Skipped: 21; Months: 2026-06`));
      assert.ok(!/5000|1000/.test(conf.detail)); // amounts never go to the audit log
    });
  });
});

describe('payroll engine integration', () => {
  test('confirmed inputs flow through the existing engine: component linked bonus and arrear, incentive, recovery, statutory unchanged', async () => {
    const p = ok(await sa.post(`${PR}/periods/${june.id}/process`).send({}));
    assert.equal(p.status, 'calculated');
    const r1 = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.one._id}`)), r2 = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.two._id}`));
    assert.equal(r1.earnings.bonus, 5000); assert.equal(r1.earnings.incentive, 100); assert.equal(r1.arrears, 800);
    assert.equal(r1.components.find((c) => c.code === 'PBONUS').extraEarning, 5000); assert.equal(r1.components.find((c) => c.code === 'HRA').arrear, 800);
    assert.equal(r1.statutoryDetail.pf.employee, 3600); // PF is on BASIC only: the inputs do not disturb it
    assert.equal(r1.netPay, r1.grossEarnings + 800 - r1.deductions);
    assert.equal(r2.deductionsDetail.other + r2.deductionsDetail.recoveries, 1000.5); assert.equal(r2.netPay, r2.grossEarnings - r2.deductions);
    assert.equal(r2.deductions, 3600 + 1000.5);
  });
  test('an input added after the calculation marks the payroll for recalculation; recalculating picks it up', async () => {
    const i = ok(await sa.post(`${PI}/inputs`).send({ employeeId: 'PIN002', payrollMonth: '2026-06', componentCode: 'SINC', inputType: 'incentive', amount: 250, effectiveDate: '2026-06-25', remarks: 'Late incentive' }), 201);
    E.junInput = i;
    assert.equal((await PayrollPeriod.findById(june.id)).needsRecalc, true);
    ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'new input' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/records/${E.two._id}`)).earnings.incentive, 250);
  });
});

describe('manual inputs', () => {
  test('create validates like the import: the same rules, the same messages; variable pay is available here', async () => {
    const f = async (o, s = 400) => { const r = await sa.post(`${PI}/inputs`).send({ employeeId: 'PIN001', payrollMonth: '2026-06', componentCode: 'SINC', inputType: 'incentive', amount: 10, effectiveDate: '2026-06-10', remarks: 'manual test', ...o }); assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
    assert.ok((await f({ componentCode: 'LOANREC' })).fields.componentCode); assert.ok((await f({ amount: 0 })).fields.amount); assert.ok((await f({ payrollMonth: '2026-05' })).fields.payrollMonth);
    assert.ok((await f({ employeeId: 'ACMEONLY' })).fields.employeeId); assert.ok((await f({ remarks: '' })).fields.remarks);
    const v = await f({ inputType: 'Variable Pay', componentCode: 'SINC', amount: 1500 }, 201); assert.equal(v.type, 'variable_pay'); assert.equal(v.origin, 'manual');
    await f({ componentCode: '', inputType: 'Reimbursement', amount: 300 }, 201); // a component is optional on the manual form
    const dup = await f({ amount: 1500, inputType: 'Variable Pay' }, 409); assert.match(dup.error, /already entered/);
    E.manual = v;
  });
  test('edit needs a reason and keeps the original value in the history; an unchanged edit and a duplicate are refused', async () => {
    const id = E.manual.id;
    assert.equal((await sa.put(`${PI}/inputs/${id}`).send({ amount: 2000 })).status, 400);
    const c = ok(await sa.put(`${PI}/inputs/${id}`).send({ amount: 2000, remarks: 'Corrected variable pay', reason: 'Wrong figure in the sheet' }));
    assert.equal(c.amount, 2000); assert.equal(c.remarks, 'Corrected variable pay'); assert.equal(c.updatedByName, 'Rajesh Iyer');
    assert.equal((await sa.put(`${PI}/inputs/${id}`).send({ amount: 2000, reason: 'again' })).status, 409);
    assert.equal((await sa.put(`${PI}/inputs/${id}`).send({ amount: 0, reason: 'bad' })).status, 400);
    const h = ok(await sa.get(`${PI}/history?inputId=${id}`)).items;
    assert.deepEqual(h.map((x) => x.action), ['edited', 'created']);
    assert.equal(h[0].original.amount, 1500); assert.equal(h[0].revised.amount, 2000); assert.equal(h[0].reason, 'Wrong figure in the sheet'); assert.equal(h[0].byName, 'Rajesh Iyer'); assert.ok(h[0].at);
    assert.equal((await PayrollInput.findById(id)).history[0].amount, 1500); // and the per-period history the Process Payroll screen shows
  });
  test('removal keeps the entry (marked removed, with the reason and history) and drops it from payroll', async () => {
    const id = E.manual.id;
    assert.equal((await sa.delete(`${PI}/inputs/${id}`).send({})).status, 400);
    ok(await sa.delete(`${PI}/inputs/${id}`).send({ reason: 'Entered by mistake' }));
    const doc = await PayrollInput.findById(id).lean(); assert.equal(doc.voided, true); assert.equal(doc.voidReason, 'Entered by mistake'); assert.equal(doc.amount, 2000);
    assert.equal((await sa.delete(`${PI}/inputs/${id}`).send({ reason: 'again' })).status, 409);
    assert.equal((await sa.put(`${PI}/inputs/${id}`).send({ amount: 5, reason: 'edit removed' })).status, 409);
    assert.ok(!ok(await sa.get(`${PI}/inputs?month=2026-06`)).items.some((x) => x.id === id));
    assert.ok(ok(await sa.get(`${PI}/inputs?month=2026-06&status=removed`)).items.some((x) => x.id === id));
    assert.equal(ok(await sa.get(`${PI}/history?inputId=${id}`)).items[0].action, 'removed');
  });
  test('a finalized payroll takes no create, edit or removal', async () => {
    const r = await sa.post(`${PI}/inputs`).send({ employeeId: 'PIN001', payrollMonth: '2026-05', componentCode: 'SINC', inputType: 'incentive', amount: 10, effectiveDate: '2026-05-10', remarks: 'late' });
    assert.equal(r.status, 400); assert.match(r.body.fields.payrollMonth, /finalized and read-only/);
    const e = await sa.put(`${PI}/inputs/${E.mayInput.id}`).send({ amount: 1, reason: 'change history' }); assert.equal(e.status, 423); assert.match(e.body.error, /finalized and read-only/);
    assert.equal((await sa.delete(`${PI}/inputs/${E.mayInput.id}`).send({ reason: 'remove history' })).status, 423);
    assert.equal((await PayrollInput.findById(E.mayInput.id)).amount, 2000);
  });
  test('the list shows who entered what, where it came from and whether it can still be changed', async () => {
    const l = ok(await sa.get(`${PI}/inputs?month=2026-06&limit=50`)).items;
    const imported = l.find((x) => x.origin === 'import' && x.type === 'bonus'); assert.equal(imported.employeeName, 'One Inp'); assert.equal(imported.editable, true); assert.equal(imported.batchId, importBatch.id);
    assert.equal(ok(await sa.get(`${PI}/inputs?month=2026-05`)).items[0].editable, false);
    assert.ok(ok(await sa.get(`${PI}/inputs?origin=import`)).items.every((x) => x.origin === 'import'));
  });
});

describe('cut-offs', () => {
  test('a blocking cut-off refuses an input and an import row; a warning cut-off accepts with a message', async () => {
    await version('cutoffs', { incentives: { offsetDays: -10, action: 'block' }, reimbursements: { offsetDays: -10, action: 'warn' } }, '2026-08-01', 'cut-off rules');
    const r = await sa.post(`${PI}/inputs`).send({ employeeId: 'PIN001', payrollMonth: '2026-08', componentCode: 'SINC', inputType: 'Incentive', amount: 10, effectiveDate: '2026-08-10', remarks: 'late' });
    assert.equal(r.status, 400); assert.match(r.body.fields.payrollMonth, /incentives cut-off for 2026-08 was 2026-08-21; changes are not accepted after it/);
    const b = ok(await validate([['PIN001', '2026-08', 'SINC', 'Incentive', '10', '2026-08-10', 'late', ''], ['PIN001', '2026-08', 'BASIC', 'Reimbursement', '10', '2026-08-10', 'warned', '']]), 201);
    assert.equal(byRow(b, 2).status, 'error'); assert.match(byRow(b, 2).messages[0], /cut-off/);
    assert.equal(byRow(b, 3).status, 'ok'); assert.match(byRow(b, 3).warnings[0], /reimbursements cut-off for 2026-08 was 2026-08-21; this change is after it/);
    assert.equal(b.summary.warnings, 1);
    ok(await sa.post(`${PI}/imports/${b.id}/discard`).send({}));
  });
});


describe('controlled adjustments', () => {
  const base = { employeeId: 'PIN001', payrollMonth: '2026-06', componentCode: 'PBONUS', adjustmentType: 'deduction', amount: 500, effectiveDate: '2026-06-20', reason: 'May bonus overpaid', remarks: 'Recover 500', referenceId: 'ADJ-1' };
  const adj = async (o, s = 400) => { const r = await sa.post(`${PI}/adjustments`).send({ ...base, ...o }); assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
  let netBefore;
  test('an adjustment needs a valid direction, reason and component, and an open period; a finalized period is never its target', async () => {
    ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'pick up the manual inputs' }));
    netBefore = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.one._id}`)).netPay;
    assert.ok((await adj({ adjustmentType: 'refund' })).fields.adjustmentType); assert.ok((await adj({ reason: 'no' })).fields.reason); assert.ok((await adj({ componentCode: 'NOSUCH' })).fields.componentCode);
    assert.ok((await adj({ payrollMonth: '2026-05' })).fields.payrollMonth);
    assert.ok((await adj({ correctsMonth: '2026-06' })).fields.correctsMonth); assert.ok((await adj({ correctsMonth: '2026-08' })).fields.correctsMonth);
    assert.ok((await adj({ amount: -5 })).fields.amount); assert.ok((await adj({ componentCode: 'PFEE' })).fields.componentCode); // payroll calculates statutory deductions itself
    assert.equal(await PayrollAdjustment.countDocuments(), 0);
  });
  test('a correction of finalized May is applied in open June; May stays exactly as it was finalized', async () => {
    const mayBefore = JSON.stringify(await record(may, 'one')), mayInputs = await PayrollInput.countDocuments({ payrollPeriodId: may.id });
    const a = await adj({ correctsMonth: '2026-05' }, 201);
    assert.equal(a.payrollMonth, '2026-06'); assert.equal(a.correctsMonth, '2026-05'); assert.equal(a.status, 'active'); assert.equal(a.referenceId, 'ADJ-1');
    const i = await PayrollInput.findOne({ adjustmentId: a.id }).lean();
    assert.equal(i.origin, 'adjustment'); assert.equal(i.type, 'other_deduction'); assert.equal(i.amount, 500); assert.equal(String(i.organizationId), String(orgId)); assert.equal(i.data.component, 'PBONUS'); assert.equal(i.reason, 'May bonus overpaid');
    assert.equal(JSON.stringify(await record(may, 'one')), mayBefore); assert.equal(await PayrollInput.countDocuments({ payrollPeriodId: may.id }), mayInputs); assert.equal((await record(may, 'one')).finalized, true);
    assert.ok((await adj({ correctsMonth: '2026-05' }, 409)).error); // the same adjustment twice
    E.adj = a;
    const refund = await adj({ employeeId: 'PIN002', componentCode: 'LOANREC', adjustmentType: 'addition', amount: 200, reason: 'Wrong EMI recovered', referenceId: 'ADJ-2' }, 201);
    const ri = await PayrollInput.findOne({ adjustmentId: refund.id }).lean();
    assert.equal(ri.type, 'other_earning'); assert.equal(ri.componentCode, undefined); assert.equal(ri.data.component, 'LOANREC'); assert.equal(ri.data.treatment, 'deduction'); // the direction (pay the employee) is the caller's choice; the master's own treatment of the component is only recorded
    E.refund = refund;
    assert.equal(ok(await sa.get(`${PI}/adjustments?month=2026-06`)).total, 2);
  });
  test('the engine applies it (net pay down by the adjustment) and the history and audit trail record it', async () => {
    ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'adjustments' }));
    const r = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.one._id}`));
    assert.equal(r.netPay, netBefore - 500); assert.equal(r.deductionsDetail.other, 500);
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/records/${E.two._id}`)).earnings.otherEarnings, 200);
    const h = ok(await sa.get(`${PI}/history?adjustmentId=${E.adj.id}`)).items; assert.equal(h[0].action, 'created'); assert.equal(h[0].source, 'adjustment');
    const log = await AuditLog.findOne({ action: 'Payroll Adjustment Created', employeeCode: 'PIN001' }).lean();
    assert.equal(log.userName, 'Rajesh Iyer'); assert.equal(log.reason, 'May bonus overpaid'); assert.equal(log.payrollMonth, '2026-06'); assert.match(log.detail, new RegExp(`Adjustment: ${E.adj.id}; Type: deduction; Component: PBONUS; Source: manual; Corrects: 2026-05`)); assert.ok(!/500/.test(log.detail));
  });
  test('an adjustment is corrected with a reason (original kept), then reversed in its open period', async () => {
    const inputId = (await PayrollAdjustment.findById(E.adj.id)).inputId;
    assert.equal((await sa.put(`${PI}/adjustments/${E.adj.id}`).send({ amount: 600 })).status, 400);
    const c = ok(await sa.put(`${PI}/adjustments/${E.adj.id}`).send({ amount: 600, reason: 'Overpayment was 600' }));
    assert.equal(c.amount, 600); assert.equal((await PayrollInput.findById(inputId)).amount, 600);
    const h = ok(await sa.get(`${PI}/history?adjustmentId=${E.adj.id}`)).items; assert.equal(h[0].action, 'edited'); assert.equal(h[0].original.amount, 500); assert.equal(h[0].revised.amount, 600); assert.equal(h[0].reason, 'Overpayment was 600');
    assert.equal((await sa.delete(`${PI}/inputs/${inputId}`).send({ reason: 'not like this' })).status, 409); // adjustments are reversed, not removed
    assert.equal((await sa.post(`${PI}/adjustments/${E.adj.id}/reverse`).send({ reason: 'x' })).status, 400); // a reason of at least 5 characters
    const r = ok(await sa.post(`${PI}/adjustments/${E.adj.id}/reverse`).send({ reason: 'Adjustment raised in error' }));
    assert.equal(r.status, 'reversed'); assert.equal(r.appliedIn, '2026-06'); assert.equal(r.reverseReason, 'Adjustment raised in error');
    const doc = await PayrollAdjustment.findById(E.adj.id).lean(); assert.equal(doc.amount, 600); assert.equal(doc.reversedByName, 'Rajesh Iyer'); assert.ok(doc.reversedAt); // kept, not deleted
    assert.equal((await sa.post(`${PI}/adjustments/${E.adj.id}/reverse`).send({ reason: 'twice over' })).status, 409);
    assert.equal((await sa.put(`${PI}/adjustments/${E.adj.id}`).send({ amount: 1, reason: 'edit a reversed one' })).status, 409);
    ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'reversal' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/records/${E.one._id}`)).netPay, netBefore);
    assert.equal(ok(await sa.get(`${PI}/history?adjustmentId=${E.adj.id}`)).items[0].action, 'reversed');
  });
});

describe('reversals', () => {
  test('an imported input in an open period is reversed where it stands: kept, marked, no longer paid', async () => {
    const bonus = await PayrollInput.findOne({ batchId: importBatch.id, type: 'bonus' });
    assert.equal((await sa.post(`${PI}/inputs/${bonus.id}/reverse`).send({})).status, 400);
    const r = ok(await sa.post(`${PI}/inputs/${bonus.id}/reverse`).send({ reason: 'Bonus withdrawn' }));
    assert.equal(r.appliedIn, '2026-06'); assert.equal(r.reversal, null);
    const doc = await PayrollInput.findById(bonus.id).lean(); assert.equal(doc.voided, true); assert.equal(doc.amount, 5000); assert.match(doc.voidReason, /Bonus withdrawn/); assert.ok(doc.reversedAt);
    assert.equal((await sa.post(`${PI}/inputs/${bonus.id}/reverse`).send({ reason: 'again' })).status, 409);
    const h = ok(await sa.get(`${PI}/history?inputId=${bonus.id}`)).items; assert.deepEqual(h.map((x) => x.action), ['reversed', 'imported']); assert.equal(h[0].original.amount, 5000); assert.equal(h[0].reason, 'Bonus withdrawn');
    const log = await AuditLog.findOne({ action: 'Payroll Input Reversed', reason: 'Bonus withdrawn' }).lean(); assert.match(log.detail, new RegExp(`Batch: ${importBatch.id}`));
  });
  test('an input in a finalized period is never touched: its reversal is a new opposite entry in a later open period', async () => {
    const mayBefore = JSON.stringify(await record(may, 'one')), id = E.mayInput.id;
    assert.equal((await sa.post(`${PI}/inputs/${id}/reverse`).send({ reason: 'Bonus paid twice' })).status, 400); // which open period?
    assert.equal((await sa.post(`${PI}/inputs/${id}/reverse`).send({ reason: 'Bonus paid twice', targetMonth: '2026-05' })).status, 400); // must be a later, open period
    assert.equal((await sa.post(`${PI}/inputs/${id}/reverse`).send({ reason: 'Bonus paid twice', targetMonth: '2026-12' })).status, 400); // no such period
    const r = ok(await sa.post(`${PI}/inputs/${id}/reverse`).send({ reason: 'Bonus paid twice', targetMonth: '2026-06' }));
    assert.equal(r.appliedIn, '2026-06'); assert.equal(r.reversal.type, 'other_deduction'); assert.equal(r.reversal.amount, 2000); assert.equal(r.reversal.origin, 'reversal'); assert.equal(r.reversal.reversalOf, id);
    const orig = await PayrollInput.findById(id).lean(); assert.equal(orig.voided, false); assert.equal(orig.amount, 2000); assert.equal(String(orig.reversedBy), r.reversal.id);
    assert.equal(JSON.stringify(await record(may, 'one')), mayBefore); // finalized May unchanged
    assert.equal((await sa.post(`${PI}/inputs/${id}/reverse`).send({ reason: 'again', targetMonth: '2026-06' })).status, 409);
    assert.equal((await sa.put(`${PI}/inputs/${r.reversal.id}`).send({ amount: 1, reason: 'edit a reversal' })).status, 409);
    const h = ok(await sa.get(`${PI}/history?inputId=${id}`)).items; assert.equal(h[0].action, 'reversed'); assert.equal(h[0].revised.reversedInto, '2026-06'); assert.equal(h[0].original.amount, 2000);
    ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'reversal into June' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/records/${E.one._id}`)).deductionsDetail.other, 2000);
    // taking the reversal out again makes the original reversible again
    ok(await sa.delete(`${PI}/inputs/${r.reversal.id}`).send({ reason: 'Wrong period chosen' }));
    assert.equal((await PayrollInput.findById(id).lean()).reversedBy, undefined);
  });
});

describe('audit trail and organization isolation', () => {
  test('every input change, adjustment, reversal and import action is audited with user, time and reason, and no amounts', async () => {
    const logs = await AuditLog.find({ organizationId: orgId, action: { $regex: /^Payroll (Input|Adjustment)/ } }).lean(), actions = new Set(logs.map((l) => l.action));
    for (const a of ['Payroll Input Added', 'Payroll Input Changed', 'Payroll Input Removed', 'Payroll Input Reversed', 'Payroll Adjustment Created', 'Payroll Adjustment Changed', 'Payroll Adjustment Reversed', 'Payroll Input Import Validated', 'Payroll Input Import Confirmed', 'Payroll Input Import Discarded']) assert.ok(actions.has(a), a);
    assert.ok(logs.every((l) => l.userName === 'Rajesh Iyer' && l.at));
    assert.ok(logs.filter((l) => /Changed|Removed|Reversed|Adjustment Created/.test(l.action)).every((l) => l.reason));
    assert.ok(logs.every((l) => !/\b(5000|2000|1000\.5|600)\b/.test(l.detail || '')));
  });
  test('another organization sees none of it and cannot reach any of it by id', async () => {
    assert.equal(ok(await acme.get(`${PI}/imports`)).total, 0); assert.equal(ok(await acme.get(`${PI}/inputs`)).total, 0); assert.equal(ok(await acme.get(`${PI}/adjustments`)).total, 0); assert.equal(ok(await acme.get(`${PI}/history`)).total, 0);
    const adjId = String((await PayrollAdjustment.findOne())._id), inId = String((await PayrollInput.findOne({ origin: 'import' }))._id);
    assert.equal((await acme.get(`${PI}/imports/${importBatch.id}`)).status, 404); assert.equal((await acme.get(`${PI}/imports/${importBatch.id}/errors`)).status, 404);
    assert.equal((await acme.post(`${PI}/imports/${importBatch.id}/confirm`).send({ skipInvalid: true })).status, 404);
    assert.equal((await acme.put(`${PI}/inputs/${inId}`).send({ amount: 1, reason: 'cross tenant' })).status, 404); assert.equal((await acme.delete(`${PI}/inputs/${inId}`).send({ reason: 'cross tenant' })).status, 404);
    assert.equal((await acme.post(`${PI}/inputs/${inId}/reverse`).send({ reason: 'cross tenant' })).status, 404);
    assert.equal((await acme.put(`${PI}/adjustments/${adjId}`).send({ amount: 1, reason: 'cross tenant' })).status, 404); assert.equal((await acme.post(`${PI}/adjustments/${adjId}/reverse`).send({ reason: 'cross tenant' })).status, 404);
    // their own uploads cannot name this organization's employees or periods, and the template lists only their own components
    const b = ok(await acme.post(`${PI}/imports/validate`).send({ file: csvFile([['PIN001', '2026-06', 'PBONUS', 'Bonus', '100', '2026-06-15', 'cross', '']]) }), 201);
    assert.equal(b.summary.valid, 0); assert.match(b.rows[0].messages.join(), /PIN001 is not an employee of this organization/);
    assert.ok((await acme.post(`${PI}/adjustments`).send({ employeeId: 'PIN001', payrollMonth: '2026-06', componentCode: 'PBONUS', adjustmentType: 'addition', amount: 5, reason: 'cross tenant' })).body.fields);
    assert.equal(await PayrollInput.countDocuments({ organizationId: acmeOrgId }), 0);
    const meta = ok(await acme.get(`${PI}/meta`)); assert.deepEqual(meta.components.map((c) => c.code), ['ACMEONLY']); assert.deepEqual(meta.periods, []);
  });
  test('every record this phase writes carries the organization, and the collections are indexed by it', async () => {
    for (const M of [PayrollInput, PayrollAdjustment, PayrollImport, PayrollInputHistory]) {
      assert.ok(await M.countDocuments() > 0, M.modelName);
      assert.equal(await M.countDocuments({ organizationId: { $ne: orgId } }), M.modelName === 'PayrollImport' ? 1 : 0, M.modelName); // the one Acme batch above
    }
    for (const [M, idx] of [[PayrollImport, 'organizationId_1_createdAt_-1'], [PayrollAdjustment, 'organizationId_1_payrollPeriodId_1_employeeId_1'], [PayrollInputHistory, 'organizationId_1_inputId_1_at_-1']]) assert.ok((await M.collection.indexes()).some((i) => i.name === idx), idx);
  });
});
