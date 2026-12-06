// Phase 3: Employee Core completion. Runs against the throwaway hrms_test database (files run one at a time).
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const ExcelJS = require('exceljs');
const seed = require('../seed');
const app = require('../app');
const { Employee, User, AuditLog, Organization, EmployeeDocument } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const as = async (email, password = PW, host) => {
  const a = request.agent(app);
  if (host) a.set('Host', host);
  assert.equal((await a.post('/api/auth/login').send({ email, password })).status, 200, `login ${email}`);
  return a;
};
const rnd = () => Math.random().toString(36).slice(2, 8);
const NEW = (o = {}) => ({ firstName: 'Tanvi', lastName: 'Saxena', officialEmail: `tanvi${rnd()}@roylegal.in`, dateOfJoining: '2026-09-01', ...o });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n% secret-passport-scan\n%%EOF\n');
const file = (buf, name = 'scan.pdf') => ({ name, data: buf.toString('base64') });
const csvFile = (text, name = 'people.csv') => ({ name, data: Buffer.from(text).toString('base64') });
const AADHAAR = '345678901234', PAN = 'QWERT9876Z', PASSPORT = 'Z1234567';
const storage = require('../storage');

let hr, admin, emp, mgr, other;
before(async () => {
  assert.notEqual(process.env.MONGODB_URI, undefined);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  [hr, admin, emp, mgr] = await Promise.all(['hr@demohrms.com', 'admin@demohrms.com', 'employee@demohrms.com', 'manager@demohrms.com'].map((e) => as(e)));
});
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

const masters = async (kind) => (await hr.get(`/api/masters/${kind}`)).body;
const byName = async (kind, name) => (await masters(kind)).find((m) => m.name === name);
const mk = async (o = {}) => { const r = await hr.post('/api/employees').send(NEW(o)); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };

describe('employee profile', () => {
  let e;
  test('HR saves personal, contact, address and multiple emergency contacts', async () => {
    e = await mk({
      dateOfBirth: '1994-05-17', gender: 'female', maritalStatus: 'married', bloodGroup: 'O+', nationality: 'Indian', mobile: '9876543210', alternatePhone: '+91 33 2222 3333', personalEmail: 'Tanvi.P@Gmail.com',
      currentAddress: '12 Park Street', currentCity: 'Kolkata', currentState: 'West Bengal', currentCountry: 'India', currentPincode: '700016',
      permanentSameAsCurrent: true,
      emergencyContacts: [{ name: 'Rahul Saxena', relationship: 'Spouse', phone: '9811111111', alternatePhone: '9822222222', address: 'Same' }, { name: 'Meena Saxena', relationship: 'Mother', phone: '9833333333' }],
    });
    const g = (await hr.get(`/api/employees/${e.employeeId}`)).body;
    assert.equal(g.maritalStatus, 'married'); assert.equal(g.bloodGroup, 'O+'); assert.equal(g.nationality, 'Indian'); assert.equal(g.alternatePhone, '+91 33 2222 3333');
    assert.equal(g.personalEmail, 'tanvi.p@gmail.com');
    assert.equal(g.emergencyContacts.length, 2);
    assert.equal(g.emergencyContacts[0].alternatePhone, '9822222222');
    // "same as current" copies every address part
    for (const a of ['Address', 'City', 'State', 'Country', 'Pincode']) assert.equal(g['permanent' + a], g['current' + a]);
    assert.equal(g.permanentCity, 'Kolkata');
  });
  test('permanent address follows the current one while "same" is ticked, and is independent once unticked', async () => {
    let g = (await hr.put(`/api/employees/${e.employeeId}`).send({ currentCity: 'Howrah' })).body;
    assert.equal(g.permanentCity, 'Howrah');
    g = (await hr.put(`/api/employees/${e.employeeId}`).send({ permanentSameAsCurrent: false, permanentCity: 'Pune', permanentPincode: '411001' })).body;
    assert.equal(g.permanentCity, 'Pune'); assert.equal(g.currentCity, 'Howrah');
    g = (await hr.put(`/api/employees/${e.employeeId}`).send({ currentCity: 'Kolkata' })).body;
    assert.equal(g.permanentCity, 'Pune');
  });
  test('invalid values are rejected field by field', async () => {
    const r = await hr.put(`/api/employees/${e.employeeId}`).send({ bloodGroup: 'Z+', maritalStatus: 'complicated', currentPincode: '!!', alternatePhone: 'abc', emergencyContacts: [{ name: 'No phone', phone: '' }] });
    assert.equal(r.status, 400);
    for (const k of ['bloodGroup', 'maritalStatus', 'currentPincode', 'alternatePhone', 'emergencyContacts']) assert.ok(r.body.fields[k], k);
    assert.ok((await hr.put(`/api/employees/${e.employeeId}`).send({ emergencyContacts: new Array(6).fill({ name: 'A', phone: '9811111111' }) })).body.fields.emergencyContacts);
    assert.equal((await hr.put(`/api/employees/${e.employeeId}`).send({ emergencyContacts: [] })).body.emergencyContacts.length, 0);
  });
  test('employees edit their own personal info but not anything HR controls', async () => {
    const me = (await emp.get('/api/employees/me')).body;
    const dept = await byName('department', 'Finance'), desg = await byName('designation', 'Finance Executive'), bu = await byName('businessUnit', 'Litigation'), typ = await byName('employeeType', 'Contract');
    const other = (await Employee.findOne({ employeeId: 'RLC0005' }))._id;
    const r = await emp.put(`/api/employees/${me.employeeId}`).send({
      bloodGroup: 'A+', alternatePhone: '9000000001', emergencyContacts: [{ name: 'Mum', relationship: 'Mother', phone: '9000000002' }], currentCity: 'Kolkata', permanentSameAsCurrent: true,
      employeeId: 'HACK0001', departmentId: dept.id, designationId: desg.id, businessUnitId: bu.id, employeeTypeId: typ.id, reportingManagerId: String(other), hrManagerId: String(other), employmentStatus: 'terminated', firstName: 'Hacked', dateOfJoining: '2000-01-01',
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.bloodGroup, 'A+'); assert.equal(r.body.permanentCity, 'Kolkata');
    assert.equal(r.body.employeeId, me.employeeId);
    for (const k of ['department', 'designation', 'businessUnit', 'employeeType', 'manager', 'hrManager', 'firstName', 'employmentStatus', 'dateOfJoining']) assert.equal(r.body[k], me[k], `${k} must not change`);
    assert.equal((await emp.put(`/api/employees/RLC0005`).send({ bloodGroup: 'B+' })).status, 404);
  });
  test('managers cannot edit profiles', async () => {
    assert.equal((await mgr.put(`/api/employees/${e.employeeId}`).send({ bloodGroup: 'B+' })).status, 404); // outside their team
    assert.equal((await mgr.put(`/api/employees/RLC0004`).send({ bloodGroup: 'B+' })).status, 403); // in their team
  });
});

describe('employee status', () => {
  test('inactive / resigned / terminated keep history and the ID, and leave active lists', async () => {
    for (const status of ['on_hold', 'probation', 'notice_period']) {
      const e = await mk();
      assert.equal((await hr.post(`/api/employees/${e.employeeId}/status`).send({ status })).body.employmentStatus, status);
      assert.ok((await hr.get(`/api/employees?q=${e.employeeId}`)).body.items.some((x) => x.employeeId === e.employeeId), `${status} stays listed`);
    }
    for (const status of ['inactive', 'resigned', 'terminated']) {
      const e = await mk();
      await hr.post(`/api/employees/${e.employeeId}/previous-employment`).send({ employer: 'Old Co' });
      assert.equal((await hr.post(`/api/employees/${e.employeeId}/status`).send({ status })).status, 200);
      assert.equal((await hr.get(`/api/employees?q=${e.employeeId}`)).body.total, 0, `${status} hidden by default`);
      assert.equal((await hr.get(`/api/employees?q=${e.employeeId}&status=${status}`)).body.total, 1);
      assert.equal((await hr.get(`/api/employees?q=${e.employeeId}&status=all`)).body.total, 1);
      assert.ok(!(await hr.get('/api/employees/options')).body.some((o) => o.label.startsWith(e.employeeId)), 'not offered as a manager');
      const g = (await hr.get(`/api/employees/${e.employeeId}`)).body; // record and history remain
      assert.equal(g.employeeId, e.employeeId); assert.equal(g.employmentStatus, status);
      assert.equal((await hr.get(`/api/employees/${e.employeeId}/previous-employment`)).body.length, 1);
      assert.equal(await Employee.countDocuments({ employeeId: e.employeeId }), 1);
      assert.ok(await AuditLog.findOne({ action: 'Employee Status Changed', employeeCode: e.employeeId, detail: `active -> ${status}` }));
    }
    assert.equal((await hr.post('/api/employees/RLC0010/status').send({ status: 'retired' })).status, 400);
  });
  test('leaving disables the login and ends sessions; no one can end their own record', async () => {
    const e = await mk();
    const em = `${e.employeeId.toLowerCase()}@roylegal.in`;
    const u = await admin.post('/api/users').send({ name: 'Temp', email: em, role: 'employee', password: 'Temp@12345', employeeId: e.id });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    const s = await as(em, 'Temp@12345');
    assert.equal((await s.get('/api/employees/me')).status, 200);
    await hr.put(`/api/employees/${e.employeeId}`).send({ employmentStatus: 'terminated' });
    assert.equal((await s.get('/api/employees/me')).status, 401);
    assert.equal((await request(app).post('/api/auth/login').send({ email: em, password: 'Temp@12345' })).status, 401);
    assert.equal((await hr.post('/api/employees/RLC0002/status').send({ status: 'resigned' })).status, 409);
    assert.equal((await hr.put('/api/employees/RLC0002').send({ employmentStatus: 'inactive' })).status, 409);
  });
  test('department, designation and manager changes are audited with labels, not personal data', async () => {
    const e = await mk({ departmentId: (await byName('department', 'Legal')).id, designationId: (await byName('designation', 'Legal Associate')).id });
    const m = (await Employee.findOne({ employeeId: 'RLC0003' }))._id;
    const fin = (await byName('department', 'Finance')).id, finExec = (await byName('designation', 'Finance Executive')).id;
    await hr.put(`/api/employees/${e.employeeId}`).send({ departmentId: fin, designationId: finExec, reportingManagerId: String(m), bloodGroup: 'B+' });
    const log = async (action) => AuditLog.findOne({ action, employeeCode: e.employeeId });
    assert.equal((await log('Department Changed')).detail, 'Legal -> Finance');
    assert.equal((await log('Designation Changed')).detail, 'Legal Associate -> Finance Executive');
    assert.equal((await log('Manager Changed')).detail, 'none -> RLC0003');
    assert.equal((await log('Employee Updated')).detail, 'Fields: bloodGroup');
    assert.ok(await log('Employee Created'));
    await hr.put(`/api/employees/${e.employeeId}`).send({ departmentId: fin });
    assert.equal(await AuditLog.countDocuments({ action: 'Department Changed', employeeCode: e.employeeId }), 1); // unchanged = no entry
  });
});

describe('documents', () => {
  let e, passport;
  const base = () => `/api/employees/${e.employeeId}/documents`;
  before(async () => { e = await mk({ firstName: 'Docu', lastName: 'Ment' }); });

  test('HR uploads; the file is stored encrypted outside public folders under a random name', async () => {
    const r = await hr.post(base()).send({ type: 'passport', number: PASSPORT, issueDate: '2020-01-01', expiryDate: '2030-01-01', notes: 'Renewed', file: file(PDF, 'My Passport!.pdf') });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    passport = r.body;
    assert.equal(passport.number, 'XXXX4567');
    assert.equal(passport.file.name, 'My Passport_.pdf'); assert.equal(passport.file.mime, 'application/pdf');
    assert.ok(!JSON.stringify(passport).includes(PASSPORT));
    const d = await EmployeeDocument.findById(passport.id).lean();
    assert.ok(!JSON.stringify(d).includes(PASSPORT), 'number is encrypted at rest');
    const onDisk = await storage.raw(d.file.key);
    assert.ok(!onDisk.includes('secret-passport-scan'), 'file is encrypted at rest');
    assert.match(d.file.key, /^[0-9a-f]{32}$/);
    assert.ok(!fs.existsSync(path.join(__dirname, '..', '..', 'client', 'dist', d.file.key)));
    assert.ok((await hr.post(base()).send({ type: 'other', file: file(PDF) })).status === 201); // number optional
  });
  test('view and download return the exact bytes; downloads are audited', async () => {
    const dl = await hr.get(`${base()}/${passport.id}/file?download=1`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(dl.status, 200); assert.ok(dl.body.equals(PDF));
    assert.match(dl.headers['content-disposition'], /^attachment/);
    assert.equal(dl.headers['x-content-type-options'], 'nosniff');
    assert.match((await hr.get(`${base()}/${passport.id}/file`)).headers['content-disposition'], /^inline/);
    assert.ok(await AuditLog.findOne({ action: 'Document Downloaded', employeeCode: e.employeeId }));
  });
  test('the owner sees their own permitted documents; HR-only ones stay hidden', async () => {
    const r = await hr.post('/api/employees/RLC0004/documents').send({ type: 'voter_id', number: 'ABC1234567', file: file(PNG, 'v.png') });
    const hidden = await hr.post('/api/employees/RLC0004/documents').send({ type: 'other', notes: 'internal', employeeVisible: false });
    assert.equal(hidden.status, 201);
    const list = (await emp.get('/api/employees/RLC0004/documents')).body;
    assert.deepEqual(list.map((d) => d.type), ['voter_id']);
    assert.equal((await hr.get('/api/employees/RLC0004/documents')).body.length, 2);
    assert.equal((await emp.get(`/api/employees/RLC0004/documents/${hidden.body.id}/file`)).status, 404);
    assert.equal((await emp.get(`/api/employees/RLC0004/documents/${r.body.id}/file?download=1`)).status, 200);
  });
  test('nobody else can see them: other employees, managers (even of the team), other organizations', async () => {
    assert.equal((await emp.get(base())).status, 404);                       // another employee, out of scope
    assert.equal((await mgr.get('/api/employees/RLC0004/documents')).status, 403); // their own team member
    assert.equal((await mgr.get(base())).status, 404);
    assert.equal((await request(app).get(base())).status, 401);
    assert.equal((await emp.get(`${base()}/${passport.id}/file`)).status, 404);
  });
  test('employees and managers cannot upload, change or delete documents', async () => {
    assert.equal((await emp.post('/api/employees/RLC0004/documents').send({ type: 'pan', number: PAN })).status, 403);
    assert.equal((await mgr.post('/api/employees/RLC0004/documents').send({ type: 'pan', number: PAN })).status, 403);
    const own = (await emp.get('/api/employees/RLC0004/documents')).body[0];
    assert.equal((await emp.put(`/api/employees/RLC0004/documents/${own.id}`).send({ notes: 'x' })).status, 403);
    assert.equal((await emp.delete(`/api/employees/RLC0004/documents/${own.id}`)).status, 403);
  });
  test('only real PDF/PNG/JPG/WebP up to 5 MB are accepted, judged by content, not name', async () => {
    const fake = await hr.post(base()).send({ type: 'other', file: file(Buffer.from('MZ\x90\x00 not a pdf'), 'virus.pdf') });
    assert.equal(fake.status, 400); assert.match(fake.body.fields.file, /PDF, PNG, JPG or WebP/);
    assert.equal((await hr.post(base()).send({ type: 'other', file: file(Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]), 'big.pdf') })).body.fields.file, 'File must be 5 MB or smaller');
    assert.ok((await hr.post(base()).send({ type: 'other', file: { name: 'e.pdf', data: '' } })).body.fields.file);
    assert.ok((await hr.post(base()).send({ type: 'nope' })).body.fields.type);
    assert.ok((await hr.post(base()).send({ type: 'passport', number: '!!', issueDate: '2020-01-01', expiryDate: '2019-01-01' })).body.fields.number);
    assert.ok((await hr.post(base()).send({ type: 'passport', issueDate: '2020-01-01', expiryDate: '2019-01-01' })).body.fields.expiryDate);
    assert.equal((await hr.post(base()).send({ type: 'other', file: file(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]), 'p.exe') })).body.file.name, 'p.jpg');
  });
  test('replace swaps the file and removes the old one; metadata edits keep the number unless a new one is given', async () => {
    const key = (await EmployeeDocument.findById(passport.id)).file.key;
    const r = await hr.put(`${base()}/${passport.id}`).send({ file: file(PNG, 'new.png'), notes: 'Replaced scan' });
    assert.equal(r.status, 200); assert.equal(r.body.file.mime, 'image/png'); assert.equal(r.body.number, 'XXXX4567'); assert.equal(r.body.notes, 'Replaced scan');
    assert.ok(!(await storage.exists(key)), 'old file deleted');
    assert.equal((await hr.put(`${base()}/${passport.id}`).send({ number: 'P7654321' })).body.number, 'XXXX4321');
    assert.ok(await AuditLog.findOne({ action: 'Document Replaced', employeeCode: e.employeeId }));
    assert.ok(await AuditLog.findOne({ action: 'Document Updated', employeeCode: e.employeeId }));
  });
  test('Aadhaar and PAN documents keep the Phase 1 rules: validated, unique, encrypted, masked, revealed only to HR or the owner', async () => {
    assert.equal((await hr.post(base()).send({ type: 'aadhaar', number: '123' })).status, 400);
    assert.equal((await hr.post(base()).send({ type: 'pan', number: 'bad' })).status, 400);
    const a = await hr.post(base()).send({ type: 'aadhaar', number: '3456 7890 1234', file: file(PNG, 'a.png') });
    assert.equal(a.status, 201); assert.equal(a.body.number, 'XXXX XXXX 1234');
    assert.equal((await hr.post(base()).send({ type: 'pan', number: PAN.toLowerCase() })).body.number, 'XXXXX9876X');
    // the profile's Aadhaar/PAN stay in step, so the one-per-employee uniqueness rule applies
    const prof = (await hr.get(`/api/employees/${e.employeeId}`)).body;
    assert.equal(prof.sensitive.aadhaar, 'XXXX XXXX 1234');
    const dup = await mk();
    assert.match((await hr.post(`/api/employees/${dup.employeeId}/documents`).send({ type: 'aadhaar', number: AADHAAR })).body.fields.aadhaar, /already registered/);
    const rv = await hr.post(`${base()}/${a.body.id}/reveal`).send({});
    assert.equal(rv.body.value, '3456 7890 1234');
    assert.equal((await emp.post(`${base()}/${a.body.id}/reveal`).send({})).status, 404);
    assert.equal((await mgr.post(`${base()}/${a.body.id}/reveal`).send({})).status, 404);
  });
  test('delete removes the record and the file; a replaced/deleted document cannot be fetched again', async () => {
    const d = await EmployeeDocument.findById(passport.id);
    const f = d.file.key;
    assert.ok(await storage.exists(f));
    assert.equal((await hr.delete(`${base()}/${passport.id}`)).status, 200);
    assert.ok(!(await storage.exists(f)));
    assert.equal((await hr.get(`${base()}/${passport.id}/file`)).status, 404);
    assert.equal((await hr.delete(`${base()}/${passport.id}`)).status, 404);
    assert.ok(await AuditLog.findOne({ action: 'Document Deleted', employeeCode: e.employeeId }));
  });
  test('audit logs and the timeline never contain document numbers, Aadhaar, PAN or file contents', async () => {
    const all = JSON.stringify(await AuditLog.find({}).lean());
    for (const secret of [PASSPORT, 'P7654321', AADHAAR, '345678901234', '3456 7890 1234', PAN, 'secret-passport-scan', 'ABC1234567']) assert.ok(!all.includes(secret), `leaked ${secret}`);
    const tl = JSON.stringify((await hr.get(`/api/employees/${e.employeeId}/timeline`)).body);
  });
});

describe('previous employment', () => {
  let e;
  before(async () => { e = await mk(); });
  const url = (x = '') => `/api/employees/${e.employeeId}/previous-employment${x}`;
  test('HR adds, views, edits and deletes; the latest employment comes first', async () => {
    const full = { employer: 'Alpha LLP', designation: 'Associate', employmentType: 'Permanent', dateOfJoining: '2015-01-01', dateOfLeaving: '2018-01-01', lastDrawnSalary: 500000, reasonForLeaving: 'Growth', location: 'Pune', previousEmployeeId: 'A-12', contactPerson: 'Boss', contactPhone: '9000000000', contactEmail: 'Boss@Alpha.com', notes: 'ok' };
    const a = await hr.post(url()).send(full);
    assert.equal(a.status, 201); assert.equal(a.body.contactEmail, 'boss@alpha.com');
    const b = await hr.post(url()).send({ employer: 'Beta & Co', dateOfJoining: '2018-06-01', dateOfLeaving: '2022-01-01' });
    const c = await hr.post(url()).send({ employer: 'Gamma', dateOfJoining: '2022-02-01' }); // ongoing
    assert.deepEqual((await hr.get(url())).body.map((x) => x.employer), ['Gamma', 'Beta & Co', 'Alpha LLP']);
    assert.equal((await hr.put(url(`/${a.body._id}`)).send({ ...full, employer: 'Alpha LLP (India)' })).body.employer, 'Alpha LLP (India)');
    assert.equal((await hr.delete(url(`/${c.body._id}`))).status, 200);
    assert.equal((await hr.get(url())).body.length, 2);
    for (const action of ['Added', 'Updated', 'Deleted']) assert.ok(await AuditLog.findOne({ action: `Previous Employment ${action}`, employeeCode: e.employeeId }));
    assert.ok(b.body._id);
  });
  test('validation, and access limited to HR and the owner', async () => {
    const r = await hr.post(url()).send({ employer: '', dateOfJoining: '2020-01-01', dateOfLeaving: '2019-01-01', lastDrawnSalary: -5, contactEmail: 'nope' });
    assert.equal(r.status, 400);
    for (const k of ['employer', 'dateOfLeaving', 'lastDrawnSalary', 'contactEmail']) assert.ok(r.body.fields[k], k);
    assert.equal((await mgr.get('/api/employees/RLC0004/previous-employment')).status, 403);
    assert.equal((await emp.get(url())).status, 404);
    assert.equal((await emp.get('/api/employees/RLC0004/previous-employment')).status, 200);
  });
});

describe('timeline', () => {
  test('shows date, action and user for profile, status and document events, and is limited to HR and the owner', async () => {
    const e = await mk();
    await hr.put(`/api/employees/${e.employeeId}`).send({ bloodGroup: 'B+' });
    await hr.post(`/api/employees/${e.employeeId}/status`).send({ status: 'probation' });
    const d = await hr.post(`/api/employees/${e.employeeId}/documents`).send({ type: 'passport', number: PASSPORT });
    await hr.delete(`/api/employees/${e.employeeId}/documents/${d.body.id}`);
    const tl = (await hr.get(`/api/employees/${e.employeeId}/timeline`)).body;
    assert.deepEqual(tl.items.map((i) => i.action), ['Document Deleted', 'Document Added', 'Status Changed', 'Profile Updated', 'Employee Created']);
    for (const i of tl.items) { assert.ok(i.at); assert.equal(i.user, 'Priya Menon'); }
    assert.ok(!JSON.stringify(tl).includes(PASSPORT));
    assert.equal((await hr.get(`/api/employees/${e.employeeId}/timeline?limit=2&page=2`)).body.items.length, 2);
    assert.equal((await emp.get('/api/employees/RLC0004/timeline')).status, 200);
    assert.equal((await emp.get(`/api/employees/${e.employeeId}/timeline`)).status, 404);
    assert.equal((await mgr.get('/api/employees/RLC0004/timeline')).status, 403);
  });
});

describe('search, filters and pagination', () => {
  before(async () => {
    await mk({ firstName: 'Zubin', lastName: 'Zaveri', personalEmail: 'zubin.private@gmail.com', mobile: '9123456780', officialEmail: 'zubin.z@roylegal.in', departmentId: (await byName('department', 'Finance')).id, designationId: (await byName('designation', 'Finance Executive')).id, locationId: (await byName('location', 'Mumbai')).id });
  });
  const ids = async (qs, who = hr) => (await who.get(`/api/employees?${qs}`)).body.items.map((i) => i.employeeId);
  const find = async (qs, who = hr) => (await ids(qs, who)).length > 0;
  test('Employee ID, name, official/personal email and mobile', async () => {
    assert.deepEqual(await ids('q=RLC0005'), ['RLC0005']);
    assert.ok(await find('q=zaveri'));
    assert.ok(await find('q=zubin.z@roy'));
    assert.ok(await find('q=zubin.private'));
    assert.ok(await find('q=9123456780'));
    assert.ok(!(await find('q=no-such-person-xyz')));
  });
  test('department, designation, location and manager names are searched in the database', async () => {
    assert.ok((await ids('q=human resources&limit=100')).includes('RLC0002'));
    assert.ok((await ids('q=senior legal associate&limit=100')).includes('RLC0005'));
    assert.ok((await ids('q=bengaluru&limit=100')).includes('RLC0010'));
    const reports = await ids('q=arjun&limit=100'); // Arjun Banerjee (RLC0003) manages many
    assert.ok(reports.includes('RLC0004') && reports.includes('RLC0003'));
  });
  test('filters combine, including manager, business unit, type and status', async () => {
    const legal = await byName('department', 'Legal'), mum = await byName('location', 'Mumbai');
    const r = await ids(`departmentId=${legal.id}&locationId=${mum.id}&limit=100`);
    assert.deepEqual(r.sort(), ['RLC0006']);
    const m = String((await Employee.findOne({ employeeId: 'RLC0003' }))._id);
    assert.ok((await ids(`managerId=${m}&limit=100`)).includes('RLC0004'));
    assert.ok((await ids('status=notice_period')).includes('RLC0020'));
    assert.ok((await ids(`employeeTypeId=${(await byName('employeeType', 'Intern')).id}`)).includes('RLC0019'));
    assert.ok((await ids(`businessUnitId=${(await byName('businessUnit', 'Litigation')).id}&limit=100`)).includes('RLC0005'));
    assert.equal((await hr.get('/api/employees?departmentId=bad')).status, 400);
    assert.equal((await hr.get('/api/employees?status=bogus')).status, 400);
  });
  test('pagination returns stable pages with totals', async () => {
    const p1 = (await hr.get('/api/employees?limit=5&page=1')).body, p2 = (await hr.get('/api/employees?limit=5&page=2')).body;
    assert.equal(p1.items.length, 5); assert.ok(p1.total > 5 && p1.pages === Math.ceil(p1.total / 5));
    assert.ok(p1.items.every((a) => p2.items.every((b) => a.employeeId !== b.employeeId)));
  });
  test('managers see only their team and cannot search by personal email or phone', async () => {
    const team = await ids('limit=100', mgr);
    assert.ok(team.includes('RLC0004') && !team.includes('RLC0001'));
    assert.ok(!(await find('q=zubin', mgr)));
    const personal = (await Employee.findOne({ employeeId: 'RLC0004' })).personalEmail;
    assert.ok(await find(`q=${personal}`, hr));
    assert.ok(!(await find(`q=${personal}`, mgr)));
    assert.equal((await emp.get('/api/employees')).status, 403);
  });
  test('regex characters in the search box are treated as text', async () => {
    assert.equal((await hr.get('/api/employees?q=.*')).body.total, 0);
    assert.equal((await hr.get('/api/employees?q=(')).status, 200);
  });
});

describe('bulk import', () => {
  const HEAD = 'Employee Name,Official Email,Personal Email,Mobile,Department,Designation,Location,Business Unit,Employee Type,Manager,HR Manager,Date of Joining,Employment Status';
  const validate = (text, who = hr) => who.post('/api/employees/import/validate').send({ file: csvFile(text) });
  const run = (text, extra = {}, who = hr) => who.post('/api/employees/import').send({ file: csvFile(text), ...extra });
  const GOOD = (n) => `Import Person${n} Test,import.p${n}.${rnd()}@roylegal.in,p${n}@gmail.com,98765432${String(10 + n)},Legal,Legal Associate,Mumbai,Litigation,Permanent,RLC0001,rlc0002,2026-09-0${n},Probation`;
  const MIXED = [HEAD, GOOD(1), GOOD(2),
    'Bad Dept,bad.dept@roylegal.in,,,Astrology,,,,,,,2026-09-01,',
    'Bad Date,bad.date@roylegal.in,,,,,,,,,,31/02/2026,',
    'Onlyone,one@roylegal.in,,,,,,,,,,2026-09-01,',
    'Dup Existing,hr@demohrms.com,,,,,,,,,,2026-09-01,',
    'Bad Mobile,bad.mobile@roylegal.in,,12345,,,,,,,,2026-09-01,',
    'Ghost Manager,ghost@roylegal.in,,,,,,,,RLC9999,,2026-09-01,',
    'Bad Status,bad.status@roylegal.in,,,,,,,,,,2026-09-01,sleeping'].join('\n');

  test('the template lists the supported columns', async () => {
    const r = await hr.get('/api/employees/import/template');
    assert.equal(r.status, 200); assert.ok(r.text.includes('Employee Name') && r.text.includes('Employment Status'));
  });
  test('validation reports errors, duplicates and what would be created, and writes nothing', async () => {
    const before = await Employee.countDocuments();
    const r = await validate(MIXED);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.summary, { total: 9, valid: 2, errors: 6, duplicates: 1 });
    const row = (n) => r.body.rows.find((x) => x.row === n);
    assert.equal(row(2).status, 'ok'); assert.equal(row(3).status, 'ok');
    assert.match(row(4).messages.join(), /Astrology.*not a configured department/);
    assert.match(row(5).messages.join(), /Date of Joining/);
    assert.match(row(6).messages.join(), /first and last name/);
    assert.equal(row(7).status, 'duplicate'); assert.match(row(7).messages.join(), /already belongs to RLC0002/);
    assert.match(row(8).messages.join(), /Mobile/);
    assert.match(row(9).messages.join(), /RLC9999.*not found/);
    assert.match(row(10).messages.join(), /Employment Status/);
    assert.equal(await Employee.countDocuments(), before);
  });
  test('duplicate emails inside the file are flagged against the first occurrence', async () => {
    const e = `dupe${rnd()}@roylegal.in`;
    const r = await validate([HEAD, `One Two,${e},,,,,,,,,,2026-09-01,`, `Three Four,${e.toUpperCase()},,,,,,,,,,2026-09-01,`].join('\n'));
    assert.deepEqual(r.body.summary, { total: 2, valid: 1, errors: 0, duplicates: 1 });
    assert.match(r.body.rows[1].messages[0], /row 2/);
  });
  test('importing a file with problem rows is refused unless skipping is explicit, and nothing is written when refused', async () => {
    const before = await Employee.countDocuments();
    const r = await run(MIXED);
    assert.equal(r.status, 409); assert.match(r.body.error, /Nothing was imported/);
    assert.equal(await Employee.countDocuments(), before);
  });
  test('skipping imports only valid rows with generated IDs, and reports exactly what happened', async () => {
    const lastId = (await Employee.find({ employeeId: /^RLC/ }).lean()).map((x) => +x.employeeId.slice(3)).sort((a, b) => b - a)[0];
    const r = await run(MIXED, { skipInvalid: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created.length, 2); assert.equal(r.body.skipped.length, 7);
    assert.deepEqual(r.body.created.map((c) => c.employeeId), [lastId + 1, lastId + 2].map((n) => `RLC${String(n).padStart(4, '0')}`));
    assert.ok(r.body.skipped.every((s) => s.messages.length && s.row));
    const e = await Employee.findOne({ employeeId: r.body.created[0].employeeId });
    assert.equal(e.firstName, 'Import'); assert.equal(e.middleName, 'Person1'); assert.equal(e.lastName, 'Test');
    assert.equal(e.employmentStatus, 'probation');
    assert.equal(String(e.hrManagerId), String((await Employee.findOne({ employeeId: 'RLC0002' }))._id));
    assert.ok(e.departmentId && e.locationId && e.businessUnitId && e.employeeTypeId && e.designationId && e.reportingManagerId);
    assert.ok(!e.aadhaarEnc && !e.panEnc);
    assert.ok(await AuditLog.findOne({ action: 'Employee Created', employeeCode: e.employeeId, detail: 'Source: bulk import' }));
    assert.ok(await AuditLog.findOne({ action: 'Employees Imported', detail: 'Created: 2; Skipped: 7' }));
    // re-running the same file now finds the rows it already created as duplicates
    assert.equal((await validate(MIXED)).body.summary.valid, 0);
  });
  test('a clean file imports fully without needing the skip option; Excel files work too', async () => {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('S');
    ws.addRow(HEAD.split(','));
    ws.addRow(['Excel Person', `excel.${rnd()}@roylegal.in`, '', '9876500001', 'Finance', '', '', '', '', '', '', new Date(Date.UTC(2026, 8, 15)), 'Active']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await hr.post('/api/employees/import').send({ file: { name: 'people.xlsx', data: buf.toString('base64') } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created.length, 1);
    const e = await Employee.findOne({ employeeId: r.body.created[0].employeeId });
    assert.equal(e.dateOfJoining.toISOString().slice(0, 10), '2026-09-15');
  });
  test('bad files: Aadhaar/PAN columns, missing columns, wrong type, empty, too many rows', async () => {
    assert.match((await validate(`${HEAD},Aadhaar\nA B,a.b@roylegal.in,,,,,,,,,,2026-09-01,,123`)).body.fields.file, /Aadhaar and PAN cannot be imported/);
    assert.match((await validate('Employee Name,PAN\nA B,ABCDE1234F')).body.fields.file, /Aadhaar and PAN/);
    assert.match((await validate('Employee Name,Official Email\nA B,a@b.co')).body.fields.file, /Missing required column: Date of Joining/);
    assert.equal((await hr.post('/api/employees/import/validate').send({ file: { name: 'x.txt', data: Buffer.from('hello').toString('base64') } })).status, 400);
    assert.equal((await hr.post('/api/employees/import/validate').send({})).status, 400);
    assert.equal((await validate(HEAD)).status, 400);
    const many = [HEAD, ...Array.from({ length: 1001 }, (_, i) => `A B,m${i}@x.co,,,,,,,,,,2026-09-01,`)].join('\n');
    assert.match((await validate(many)).body.fields.file, /At most 1000 rows/);
  });
  test('only HR/Admin can import', async () => {
    for (const who of [emp, mgr]) {
      assert.equal((await validate(MIXED, who)).status, 403);
      assert.equal((await run(MIXED, {}, who)).status, 403);
    }
    assert.equal((await request(app).post('/api/employees/import').send({})).status, 401);
  });
});

describe('export', () => {
  test('HR exports CSV without Aadhaar, PAN or authentication data, honouring the filters', async () => {
    const r = await hr.get('/api/employees/export?format=csv&q=RLC0005');
    assert.equal(r.status, 200); assert.match(r.headers['content-type'], /text\/csv/); assert.match(r.headers['content-disposition'], /employees\.csv/);
    const lines = r.text.replace('﻿', '').trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^Employee ID,Name,Official Email/);
    assert.ok(!/aadhaar|pan|password|hash|token/i.test(lines[0]));
    assert.ok(lines[1].startsWith('RLC0005,'));
    const e = await Employee.findOne({ employeeId: 'RLC0005' });
    const { decrypt } = require('../crypto');
    assert.ok(!r.text.includes(decrypt(e.aadhaarEnc)) && !r.text.includes(decrypt(e.panEnc)));
    assert.ok(!r.text.includes(e.aadhaarEnc) && !r.text.includes(e.aadhaarIdx));
  });
  test('Excel export works, former staff are excluded unless asked for, and cells cannot run as formulas', async () => {
    const e = await mk({ firstName: '=HYPERLINK("http://evil")', lastName: 'Payload' });
    const r = await hr.get(`/api/employees/export?format=xlsx&q=${e.employeeId}&status=all`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.match(r.headers['content-type'], /spreadsheetml/);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.body);
    const name = wb.worksheets[0].getRow(2).getCell(2).value;
    assert.equal(name, `'=HYPERLINK("http://evil") Payload`);
    assert.match((await hr.get(`/api/employees/export?q=${e.employeeId}`)).text, /Payload/);
    await hr.post(`/api/employees/${e.employeeId}/status`).send({ status: 'resigned' });
    assert.equal((await hr.get(`/api/employees/export?q=${e.employeeId}`)).text.trim().split(/\r?\n/).length, 1);
    assert.equal((await hr.get(`/api/employees/export?q=${e.employeeId}&status=resigned`)).text.trim().split(/\r?\n/).length, 2);
    const m = (await hr.get('/api/employees/export?q=RLC0004')).text;
    assert.ok(/9\d{9}/.test(m)); // phone numbers are not mangled
  });
  test('sensitive export needs its own permission (Super Admin only) and is audited', async () => {
    assert.equal((await hr.get('/api/employees/export?q=RLC0005&sensitive=1')).status, 403);
    const r = await admin.get('/api/employees/export?q=RLC0005&sensitive=1');
    assert.equal(r.status, 200); assert.match(r.text, /,Aadhaar,PAN/);
    const { decrypt } = require('../crypto');
    assert.ok(r.text.includes(decrypt((await Employee.findOne({ employeeId: 'RLC0005' })).panEnc)));
    assert.ok(await AuditLog.findOne({ action: 'Employee Data Exported', detail: /Sensitive: yes/ }));
    assert.ok(await AuditLog.findOne({ action: 'Employee Data Exported', detail: /Sensitive: no/ }));
    const all = JSON.stringify(await AuditLog.find({ action: 'Employee Data Exported' }).lean());
    assert.ok(!all.includes(decrypt((await Employee.findOne({ employeeId: 'RLC0005' })).panEnc)));
  });
  test('managers and employees cannot export', async () => {
    for (const who of [mgr, emp]) assert.equal((await who.get('/api/employees/export')).status, 403);
    assert.equal((await request(app).get('/api/employees/export')).status, 401);
    const perms = (await hr.get('/api/auth/me')).body.permissions;
    assert.ok(perms.includes('employeeExport') && !perms.includes('sensitiveExport'));
    assert.ok((await admin.get('/api/auth/me')).body.permissions.includes('sensitiveExport'));
  });
});

describe('organization data isolation', () => {
  let o, mine;
  before(async () => {
    const org = await Organization.create({ name: 'Other Firm', code: 'OTH', subdomain: 'other3' });
    await User.create({ organizationId: org._id, email: 'hr@other3.test', name: 'Other HR', role: 'hr_admin', passwordHash: await bcrypt.hash(PW, 4) });
    await Employee.create({ organizationId: org._id, employeeId: 'OTH0001', firstName: 'Out', lastName: 'Sider', officialEmail: 'out@other3.test', personalEmail: 'outsider.private@gmail.com', dateOfJoining: new Date() });
    o = await as('hr@other3.test', PW, 'other3.hrms.theroylegalconsultant.com');
    mine = (await Employee.findOne({ employeeId: 'RLC0005' }))._id;
  });
  test("another organization's HR cannot reach documents, timeline, previous employment or search results", async () => {
    const d = await hr.post('/api/employees/RLC0005/documents').send({ type: 'passport', number: PASSPORT, file: file(PDF) });
    for (const p of ['documents', 'timeline', 'previous-employment']) assert.equal((await o.get(`/api/employees/RLC0005/${p}`)).status, 404, p);
    assert.equal((await o.get(`/api/employees/${mine}/documents/${d.body.id}/file`)).status, 404);
    assert.equal((await o.post(`/api/employees/${mine}/documents`).send({ type: 'other' })).status, 404);
    assert.equal((await o.delete(`/api/employees/${mine}/documents/${d.body.id}`)).status, 404);
    assert.equal((await o.get('/api/employees?q=RLC0005&status=all')).body.total, 0);
    assert.equal((await o.get('/api/employees?q=zubin&status=all')).body.total, 0);
    assert.deepEqual((await o.get('/api/employees?status=all')).body.items.map((i) => i.employeeId), ['OTH0001']);
  });
  test('export and import only ever touch the caller\'s own organization', async () => {
    const csv = (await o.get('/api/employees/export?status=all')).text;
    assert.ok(csv.includes('OTH0001') && !csv.includes('RLC0'));
    const r = await o.post('/api/employees/import/validate').send({ file: csvFile('Employee Name,Official Email,Manager,Date of Joining\nNew Person,hr@demohrms.com,RLC0005,2026-09-01') });
    assert.equal(r.body.summary.duplicates, 0, 'another organization\'s email is not a duplicate of ours');
    assert.match(r.body.rows[0].messages.join(), /RLC0005.*not found/);
    const ok = await o.post('/api/employees/import').send({ file: csvFile('Employee Name,Official Email,Date of Joining\nNew Person,newperson@other3.test,2026-09-01') });
    assert.equal(ok.status, 201); assert.equal(ok.body.created[0].employeeId, 'OTH0002');
  });
});
