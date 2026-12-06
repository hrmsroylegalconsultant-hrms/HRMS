// Phase 2: organization configuration. Runs against the throwaway hrms_test database (files run one at a time).
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Employee, User, AuditLog, Organization, Master, HolidayCalendar, LeaveType, ApprovalWorkflow } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const as = async (email, host) => {
  const a = request.agent(app);
  if (host) a.set('Host', host);
  assert.equal((await a.post('/api/auth/login').send({ email, password: PW })).status, 200, `login ${email}`);
  return a;
};
const NEW = (o = {}) => ({ firstName: 'Tanvi', lastName: 'Saxena', officialEmail: `tanvi${Math.random().toString(36).slice(2, 8)}@roylegal.in`, dateOfJoining: '2026-09-01', ...o });
const oid = () => String(new mongoose.Types.ObjectId());

before(async () => {
  assert.notEqual(process.env.MONGODB_URI, undefined);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
});
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('org structure CRUD', () => {
  let hr, dept, sub, level, desg;
  before(async () => { hr = await as('hr@demohrms.com'); });

  test('departments: add, edit, search, filter, deactivate; heads and codes are validated', async () => {
    const head = String((await Employee.findOne({ employeeId: 'RLC0002' }))._id);
    let r = await hr.post('/api/masters/department').send({ name: 'Research', code: 'res', headId: head });
    assert.equal(r.status, 201);
    dept = r.body;
    assert.equal(dept.code, 'RES'); // normalised
    assert.equal((await hr.post('/api/masters/department').send({ name: 'Research 2', code: 'RES' })).body.fields.code, 'Already exists');
    assert.equal((await hr.post('/api/masters/department').send({ name: 'Research', code: 'RES2' })).body.fields.name, 'Already exists');
    assert.ok((await hr.post('/api/masters/department').send({ name: 'No code' })).body.fields.code);
    assert.ok((await hr.post('/api/masters/department').send({ name: 'Bad head', code: 'BH', headId: oid() })).body.fields.headId);
    r = await hr.put(`/api/masters/department/${dept.id}`).send({ name: 'Research & Insights', code: 'RES', headId: head });
    assert.equal(r.body.name, 'Research & Insights');
    const list = (await hr.get('/api/masters/department?q=insights')).body;
    assert.equal(list.length, 1);
    assert.match(list[0].head, /RLC0002/);
    await hr.put(`/api/masters/department/${dept.id}`).send({ name: 'Research & Insights', code: 'RES', active: false });
    assert.equal((await hr.get('/api/masters/department?status=inactive')).body.length, 1);
    assert.equal((await hr.get('/api/masters/department?status=active&q=insights')).body.length, 0);
    await hr.put(`/api/masters/department/${dept.id}`).send({ name: 'Research & Insights', code: 'RES', active: true });
    assert.equal((await hr.get('/api/masters/nonsense')).status, 404);
  });

  test('sub-departments need a parent department; designations link department and job level', async () => {
    assert.ok((await hr.post('/api/masters/subDepartment').send({ name: 'Orphan', code: 'ORP' })).body.fields.parentId);
    let r = await hr.post('/api/masters/subDepartment').send({ name: 'Market Research', code: 'MKT', parentId: dept.id });
    assert.equal(r.status, 201);
    sub = r.body;
    assert.equal((await hr.get(`/api/masters/subDepartment?parentId=${dept.id}`)).body[0].parent, 'Research & Insights');
    const levels = (await hr.get('/api/masters/jobLevel')).body;
    assert.deepEqual(levels.map((l) => l.code), ['L1', 'L2', 'L3', 'L4', 'L5']);
    level = levels[2];
    r = await hr.post('/api/masters/designation').send({ name: 'Research Analyst', code: 'RAN', departmentId: dept.id, jobLevelId: level.id });
    assert.equal(r.status, 201);
    desg = r.body;
    const row = (await hr.get(`/api/masters/designation?departmentId=${dept.id}`)).body[0];
    assert.equal(row.department, 'Research & Insights');
    assert.equal(row.jobLevel, 'L3');
    assert.equal((await hr.post('/api/masters/jobLevel').send({ name: 'L6', code: 'L6', description: 'Executive' })).status, 201);
  });

  test('locations default to India and validate pincode; business units and employee types work', async () => {
    const r = await hr.post('/api/masters/location').send({ name: 'Pune', code: 'PNQ', city: 'Pune', state: 'Maharashtra', pincode: '411001', address: 'FC Road' });
    assert.equal(r.status, 201);
    assert.equal((await hr.get('/api/masters/location?q=pune')).body[0].country, 'India');
    assert.equal((await hr.post('/api/masters/location').send({ name: 'Chennai', code: 'MAA', pincode: '60' })).body.fields.pincode, 'Indian pincodes have 6 digits');
    assert.equal((await hr.post('/api/masters/businessUnit').send({ name: 'Research BU', code: 'RBU' })).status, 201);
    assert.deepEqual((await hr.get('/api/masters/employeeType')).body.map((t) => t.name).sort(), ['Consultant', 'Contract', 'Intern', 'Permanent', 'Temporary']);
    assert.equal((await hr.post('/api/masters/employeeType').send({ name: 'Freelancer' })).status, 201);
  });

  test('records in use cannot be deleted; unused ones can', async () => {
    const legal = (await hr.get('/api/masters/department?q=legal')).body[0];
    const used = await hr.delete(`/api/masters/department/${legal.id}`);
    assert.equal(used.status, 409);
    assert.match(used.body.error, /assigned to \d+ employees and cannot be deleted/);
    const kol = (await hr.get('/api/masters/location?q=kolkata')).body[0];
    assert.equal((await hr.delete(`/api/masters/location/${kol.id}`)).status, 409);
    const l2 = (await hr.get('/api/masters/jobLevel?q=L2')).body[0];
    assert.equal((await hr.delete(`/api/masters/jobLevel/${l2.id}`)).status, 409); // used by designations and employees
    assert.equal((await hr.delete(`/api/masters/department/${dept.id}`)).status, 409); // still has a sub-department and a designation
    assert.equal((await hr.delete(`/api/masters/subDepartment/${sub.id}`)).status, 200);
    assert.equal((await hr.delete(`/api/masters/designation/${desg.id}`)).status, 200);
    assert.equal((await hr.delete(`/api/masters/department/${dept.id}`)).status, 200);
    assert.equal((await hr.delete(`/api/masters/department/${dept.id}`)).status, 404);
  });

  test('changes are audited', async () => {
    const id = async (k, q) => (await hr.get(`/api/masters/${k}?q=${q}`)).body[0].id;
    await hr.put(`/api/masters/employeeType/${await id('employeeType', 'freelancer')}`).send({ name: 'Freelancer', active: false });
    await hr.put(`/api/masters/location/${await id('location', 'pune')}`).send({ name: 'Pune', code: 'PNQ', active: false });
    await hr.put(`/api/masters/businessUnit/${await id('businessUnit', 'research')}`).send({ name: 'Research BU', code: 'RBU', active: false });
    for (const a of ['Department Created', 'Department Updated', 'Department Deactivated', 'Department Deleted', 'Designation Created', 'Location Created', 'Business Unit Created', 'Employee Type Created',
      'Employee Type Deactivated', 'Location Deactivated', 'Business Unit Deactivated']) assert.ok(await AuditLog.findOne({ action: a }), a);
  });
});

describe('permissions', () => {
  const WRITES = [
    ['post', '/api/masters/department', { name: 'X', code: 'X' }], ['post', '/api/masters/designation', { name: 'X', code: 'X' }], ['post', '/api/masters/jobLevel', { name: 'X', code: 'X' }],
    ['post', '/api/masters/location', { name: 'X', code: 'X' }], ['post', '/api/masters/businessUnit', { name: 'X', code: 'X' }], ['post', '/api/masters/employeeType', { name: 'X' }],
    ['post', '/api/holiday-calendars', { name: 'X' }], ['post', '/api/attendance/codes', { code: 'X', name: 'X', category: 'present' }], ['put', '/api/attendance/config', { gracePeriodMinutes: 5 }],
    ['post', '/api/leave-types', { name: 'X' }], ['post', '/api/approval-workflows', { name: 'X' }],
  ];
  test('manager and employee cannot modify (or read admin) configuration', async () => {
    for (const email of ['manager@demohrms.com', 'employee@demohrms.com']) {
      const a = await as(email);
      for (const [m, url, body] of WRITES) assert.equal((await a[m](url).send(body)).status, 403, `${email} ${m} ${url}`);
      for (const url of ['/api/attendance/config', '/api/attendance/codes', '/api/leave-types', '/api/approval-workflows', '/api/hierarchy']) assert.equal((await a.get(url)).status, 403, url);
      const id = (await a.get('/api/masters/department')).body[0].id;
      assert.equal((await a.put(`/api/masters/department/${id}`).send({ name: 'Hack', code: 'HK' })).status, 403);
      assert.equal((await a.delete(`/api/masters/department/${id}`)).status, 403);
    }
  });
  test('/auth/me reports effective permissions per role', async () => {
    const perms = async (e) => (await (await as(e)).get('/api/auth/me')).body.permissions;
    assert.equal((await perms('admin@demohrms.com')).length, 21); // Phase 6 added leavePolicy and leaveManage; Phase 7 added attendanceIntegration; Phase 8 added reportSchedule and musterLock
    assert.ok((await perms('hr@demohrms.com')).includes('holidayCalendar'));
    assert.deepEqual(await perms('manager@demohrms.com'), ['recruitmentView']); // Recruitment Phase 1: managers can open and approve requisitions routed to them
    assert.deepEqual(await perms('employee@demohrms.com'), []);
  });
  test('Super Admin in Employee Mode loses configuration access; holiday calendars stay readable', async () => {
    const a = await as('admin@demohrms.com');
    assert.equal((await a.get('/api/leave-types')).status, 200);
    await a.put('/api/auth/mode').send({ mode: 'employee' });
    assert.equal((await a.get('/api/leave-types')).status, 403);
    assert.equal((await a.post('/api/masters/department').send({ name: 'Z', code: 'Z' })).status, 403);
    assert.equal((await a.get('/api/holiday-calendars')).status, 200); // public information
    await a.put('/api/auth/mode').send({ mode: 'admin' });
  });
  test('writes need a session', async () => {
    assert.equal((await request(app).post('/api/masters/department').send({ name: 'X', code: 'X' })).status, 401);
  });
});

describe('employee configuration mapping and reporting hierarchy', () => {
  let hr, ids;
  before(async () => {
    hr = await as('hr@demohrms.com');
    const get = async (k, q) => (await hr.get(`/api/masters/${k}?q=${encodeURIComponent(q)}`)).body[0];
    ids = {
      dept: (await get('department', 'Finance')).id, sub: (await get('subDepartment', 'Accounts')).id, other: (await get('department', 'Legal')).id,
      desg: (await get('designation', 'Finance Exec')).id, level: (await get('jobLevel', 'L2')).id, loc: (await get('location', 'Mumbai')).id,
      bu: (await get('businessUnit', 'Support')).id, type: (await get('employeeType', 'Contract')).id, cal: (await hr.get('/api/holiday-calendars?q=mumbai')).body[0].id,
    };
  });
  test('an employee can be created from configured options and the profile shows them', async () => {
    const mgr = String((await Employee.findOne({ employeeId: 'RLC0003' }))._id), hrm = String((await Employee.findOne({ employeeId: 'RLC0002' }))._id);
    const r = await hr.post('/api/employees').send(NEW({ departmentId: ids.dept, subDepartmentId: ids.sub, designationId: ids.desg, jobLevelId: ids.level, locationId: ids.loc, businessUnitId: ids.bu, employeeTypeId: ids.type, holidayCalendarId: ids.cal, reportingManagerId: mgr, hrManagerId: hrm }));
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.department, r.body.subDepartment, r.body.designation, r.body.jobLevel, r.body.location, r.body.businessUnit, r.body.employeeType, r.body.holidayCalendar, r.body.manager, r.body.hrManager],
      ['Finance', 'Accounts Payable', 'Finance Executive', 'L2', 'Mumbai', 'Support Services', 'Contract', 'Mumbai Holidays 2026', 'Arjun Banerjee', 'Priya Menon']);
    ids.emp = r.body.employeeId;
  });
  test('free text, unknown, wrong-kind, other-department and inactive options are rejected', async () => {
    const put = (b) => hr.put(`/api/employees/${ids.emp}`).send(b);
    assert.ok((await put({ departmentId: 'Finance' })).body.fields.departmentId);
    assert.ok((await put({ designationId: oid() })).body.fields.designationId);
    assert.ok((await put({ jobLevelId: ids.dept })).body.fields.jobLevelId); // a department is not a job level
    assert.ok((await put({ holidayCalendarId: ids.dept })).body.fields.holidayCalendarId);
    assert.equal((await put({ departmentId: ids.other })).body.fields.subDepartmentId, 'Does not belong to the selected department');
    const closed = await hr.post('/api/masters/location').send({ name: 'Closed Office', code: 'CLS', active: false });
    assert.ok((await put({ locationId: closed.body.id })).body.fields.locationId); // inactive options can't be newly chosen
    await hr.put(`/api/masters/location/${ids.loc}`).send({ name: 'Mumbai', code: 'MUM', active: false });
    assert.equal((await put({ locationId: ids.loc, firstName: 'Tanvi' })).status, 200); // ...but an already-assigned one is kept
    await hr.put(`/api/masters/location/${ids.loc}`).send({ name: 'Mumbai', code: 'MUM', active: true });
  });
  test('employees cannot change their own organization fields', async () => {
    const a = await as('employee@demohrms.com');
    const me = (await a.get('/api/employees/me')).body;
    await a.put(`/api/employees/${me.employeeId}`).send({ departmentId: ids.dept, jobLevelId: ids.level, reportingManagerId: oid() });
    const after = (await a.get('/api/employees/me')).body;
    assert.equal(after.department, me.department);
    assert.equal(after.manager, me.manager);
  });
  test('circular and self reporting is rejected', async () => {
    const put = async (code, mgrCode) => hr.put(`/api/employees/${code}`).send({ reportingManagerId: String((await Employee.findOne({ employeeId: mgrCode }))._id) });
    assert.match((await put('RLC0003', 'RLC0003')).body.fields.reportingManagerId, /themselves/);
    assert.match((await put('RLC0001', 'RLC0003')).body.fields.reportingManagerId, /circular/); // RLC0001 is RLC0003's manager
    assert.match((await put('RLC0001', 'RLC0006')).body.fields.reportingManagerId, /circular/); // RLC0006 -> RLC0005 -> RLC0001
    assert.equal((await put('RLC0006', 'RLC0003')).status, 200); // valid re-parenting
    assert.equal((await put('RLC0006', 'RLC0005')).status, 200);
  });
  test('hierarchy view: Employee -> Manager -> Department Head -> Business Unit Head', async () => {
    const chain = (await hr.get('/api/employees/RLC0006/hierarchy')).body;
    assert.deepEqual(chain.map((c) => c.label), ['Employee', 'Reporting Manager', 'Department Head', 'Business Unit Head']);
    assert.deepEqual(chain.map((c) => c.code), ['RLC0006', 'RLC0005', 'RLC0001', 'RLC0001']);
    const n = (await hr.get('/api/hierarchy')).body.find((x) => x.code === 'RLC0006');
    assert.deepEqual([n.manager, n.departmentHead, n.businessUnitHead], ['Vikram Chatterjee', 'Rajesh Iyer', 'Rajesh Iyer']);
    const emp = await as('employee@demohrms.com');
    assert.equal((await emp.get('/api/employees/RLC0006/hierarchy')).status, 404); // not theirs
    assert.equal((await emp.get('/api/employees/RLC0004/hierarchy')).status, 200);
  });
});

describe('holiday calendar', () => {
  let hr, cal, mumbai;
  before(async () => { hr = await as('hr@demohrms.com'); mumbai = (await hr.get('/api/masters/location?q=mumbai')).body[0].id; });
  test('create a calendar per location; add, edit, delete holidays', async () => {
    let r = await hr.post('/api/holiday-calendars').send({ name: 'Mumbai 2027', year: 2027, locationId: mumbai });
    assert.equal(r.status, 201);
    cal = r.body;
    assert.equal((await hr.post('/api/holiday-calendars').send({ name: 'Mumbai 2027' })).body.fields.name, 'A calendar with this name already exists');
    const add = (b) => hr.post(`/api/holiday-calendars/${cal.id}/holidays`).send(b);
    r = await add({ name: 'Republic Day', date: '2027-01-26', type: 'national', description: 'Parade' });
    assert.equal(r.status, 201);
    assert.equal(r.body.holidays[0].type, 'national');
    assert.equal((await add({ name: 'Republic Day', date: '2027-01-26', type: 'national' })).status, 400); // duplicate
    assert.equal((await add({ name: 'Old', date: '2026-01-26', type: 'national' })).body.fields.date, 'Must fall in 2027');
    assert.ok((await add({ name: 'Bad', date: 'soon', type: 'national' })).body.fields.date);
    assert.ok((await add({ name: 'Bad', date: '2027-03-01', type: 'bank' })).body.fields.type);
    r = await add({ name: 'Local Fair', date: '2027-03-10', type: 'regional', locationId: mumbai });
    assert.equal(r.body.holidays.length, 2);
    assert.equal(r.body.holidays[1].location, 'Mumbai');
    const hid = r.body.holidays[1].id;
    r = await hr.put(`/api/holiday-calendars/${cal.id}/holidays/${hid}`).send({ name: 'Local Fair', date: '2027-03-11', type: 'optional', active: false });
    assert.deepEqual([r.body.holidays[1].date.slice(0, 10), r.body.holidays[1].type, r.body.holidays[1].active], ['2027-03-11', 'optional', false]);
    assert.equal((await hr.delete(`/api/holiday-calendars/${cal.id}/holidays/${hid}`)).body.holidays.length, 1);
    assert.equal((await hr.delete(`/api/holiday-calendars/${cal.id}/holidays/${hid}`)).status, 404);
    for (const a of ['Holiday Calendar Created', 'Holiday Created', 'Holiday Updated', 'Holiday Deleted']) assert.ok(await AuditLog.findOne({ action: a }), a);
  });
  test('activate / deactivate; the default calendar is protected; list filters', async () => {
    assert.equal((await hr.put(`/api/holiday-calendars/${cal.id}`).send({ name: 'Mumbai 2027', year: 2027, locationId: mumbai, active: false })).body.active, false);
    assert.equal((await hr.get('/api/holiday-calendars?status=inactive')).body.length, 1);
    assert.equal((await hr.get(`/api/holiday-calendars?locationId=${mumbai}&status=active`)).body.length, 1); // the seeded Mumbai 2026
    const def = (await hr.get('/api/holiday-calendars?q=national')).body[0];
    assert.equal(def.isDefault, true);
    assert.equal((await hr.put(`/api/holiday-calendars/${def.id}`).send({ name: def.name, year: 2026, active: false })).status, 409);
    assert.ok(await AuditLog.findOne({ action: 'Holiday Calendar Deactivated' }));
  });
  test('employees can read calendars but not edit them', async () => {
    const a = await as('employee@demohrms.com');
    assert.ok((await a.get(`/api/holiday-calendars/${cal.id}`)).body.holidays.length);
    assert.equal((await a.post(`/api/holiday-calendars/${cal.id}/holidays`).send({ name: 'X', date: '2027-05-05', type: 'company' })).status, 403);
    assert.equal((await a.delete(`/api/holiday-calendars/${cal.id}/holidays/${oid()}`)).status, 403);
  });
});

describe('attendance configuration', () => {
  let hr;
  before(async () => { hr = await as('hr@demohrms.com'); });
  test('seeded codes and codes CRUD', async () => {
    assert.deepEqual((await hr.get('/api/attendance/codes')).body.map((c) => c.code).sort(), ['A', 'H', 'HD', 'L', 'P', 'WO']);
    const r = await hr.post('/api/attendance/codes').send({ code: 'wfh', name: 'Work From Home', category: 'present' });
    assert.equal(r.status, 201);
    assert.equal(r.body.code, 'WFH');
    assert.equal((await hr.post('/api/attendance/codes').send({ code: 'WFH', name: 'Again', category: 'present' })).body.fields.code, 'Already exists');
    assert.ok((await hr.post('/api/attendance/codes').send({ code: 'Q', name: 'Q', category: 'nope' })).body.fields.category);
    assert.equal((await hr.put(`/api/attendance/codes/${r.body.id}`).send({ code: 'WFH', name: 'Work From Home', category: 'present', active: false })).body.active, false);
    assert.equal((await hr.get('/api/attendance/codes?status=inactive')).body.length, 1);
    assert.equal((await hr.get('/api/attendance/codes?category=weekly_off')).body[0].code, 'WO');
  });
  test('rules: defaults, validation, saved and audited', async () => {
    const d = (await hr.get('/api/attendance/config')).body;
    assert.deepEqual([d.workingDays, d.weeklyOff, d.gracePeriodMinutes], [[1, 2, 3, 4, 5], [0, 6], 15]);
    const put = (b) => hr.put('/api/attendance/config').send(b);
    assert.ok((await put({ weeklyOff: [1] })).body.fields.weeklyOff); // overlaps a working day
    assert.ok((await put({ halfDayHours: 9 })).body.fields.halfDayHours); // exceeds full day
    assert.ok((await put({ gracePeriodMinutes: -1 })).body.fields.gracePeriodMinutes);
    assert.ok((await put({ shiftStart: '25:00' })).body.fields.shiftStart);
    assert.ok((await put({ lateComing: { allowedPerMonth: 2, action: 'fire' } })).body.fields.lateComing);
    assert.equal((await put({ workingDays: [1, 2, 3, 4, 5, 6], weeklyOff: [0], gracePeriodMinutes: 10, lateComing: { allowedPerMonth: 2, action: 'loss_of_pay' }, earlyLeaving: { allowedPerMonth: 1, action: 'half_day' }, minimumWorkingHours: 5, halfDayHours: 4, fullDayHours: 8.5 })).status, 200);
    const n = (await hr.get('/api/attendance/config')).body;
    assert.deepEqual([n.workingDays, n.weeklyOff, n.gracePeriodMinutes, n.lateComing.action, n.fullDayHours], [[1, 2, 3, 4, 5, 6], [0], 10, 'loss_of_pay', 8.5]);
    assert.match((await AuditLog.findOne({ action: 'Attendance Rule Changed' }).sort({ at: -1 })).detail, /workingDays/);
    const count = await AuditLog.countDocuments({ action: 'Attendance Rule Changed' });
    await put({ gracePeriodMinutes: 10 });
    assert.equal(await AuditLog.countDocuments({ action: 'Attendance Rule Changed' }), count); // unchanged = not logged
  });
});

describe('leave configuration', () => {
  let hr;
  before(async () => { hr = await as('hr@demohrms.com'); });
  const LT = (o = {}) => ({ name: 'Study Leave', code: 'stl', paid: true, annualEntitlement: 5, accrualFrequency: 'yearly', carryForward: true, maxCarryForward: 2, encashmentAllowed: false, requiresApproval: true, ...o });
  test('seeded leave types include the standard set', async () => {
    const names = (await hr.get('/api/leave-types')).body.map((l) => l.name);
    for (const n of ['Casual Leave', 'Sick Leave', 'Earned Leave', 'Privilege Leave', 'Maternity Leave', 'Paternity Leave', 'Loss of Pay']) assert.ok(names.includes(n), n);
    assert.equal((await hr.get('/api/leave-types?paid=unpaid')).body[0].code, 'LOP');
  });
  test('create, validate, edit and deactivate', async () => {
    let r = await hr.post('/api/leave-types').send(LT());
    assert.equal(r.status, 201);
    assert.equal(r.body.code, 'STL');
    assert.equal((await hr.post('/api/leave-types').send(LT({ name: 'Other', code: 'STL' }))).body.fields.code, 'Already exists');
    assert.ok((await hr.post('/api/leave-types').send(LT({ name: 'Neg', code: 'NG', annualEntitlement: -1 }))).body.fields.annualEntitlement);
    assert.ok((await hr.post('/api/leave-types').send(LT({ name: 'Free', code: 'FR', paid: false }))).body.fields.annualEntitlement); // unpaid has no entitlement
    assert.ok((await hr.post('/api/leave-types').send(LT({ name: 'Freq', code: 'FQ', accrualFrequency: 'daily' }))).body.fields.accrualFrequency);
    assert.ok((await hr.post('/api/leave-types').send({ name: 'Bare', code: 'BR' })).body.fields.paid);
    const id = r.body.id;
    r = await hr.put(`/api/leave-types/${id}`).send(LT({ carryForward: false, maxCarryForward: 9, encashmentAllowed: true }));
    assert.deepEqual([r.body.carryForward, r.body.maxCarryForward, r.body.encashmentAllowed], [false, 0, true]); // no carry forward => no maximum
    assert.equal((await hr.put(`/api/leave-types/${id}`).send(LT({ active: false }))).body.active, false);
    assert.equal((await hr.get('/api/leave-types?status=inactive&q=study')).body.length, 1);
    for (const a of ['Leave Type Created', 'Leave Type Updated', 'Leave Type Deactivated']) assert.ok(await AuditLog.findOne({ action: a }), a);
  });
});

describe('approval workflows', () => {
  let hr, wf;
  before(async () => { hr = await as('hr@demohrms.com'); });
  test('seeded leave workflow is Employee -> Manager -> HR', async () => {
    assert.deepEqual((await hr.get('/api/approval-workflows?requestType=leave')).body[0].levels.map((l) => l.approverType), ['reporting_manager', 'hr_manager']);
  });
  test('multi-level workflows: create, validate, edit, one active per request type', async () => {
    await ApprovalWorkflow.deleteMany({ requestType: 'attendance_regularization' }); // Phase 4 seeds a default; start this test from none
    const hrEmp = String((await Employee.findOne({ employeeId: 'RLC0002' }))._id);
    let r = await hr.post('/api/approval-workflows').send({ name: 'Regularization', requestType: 'attendance_regularization', levels: [
      { sequence: 2, approverType: 'role', role: 'hr_admin' }, { sequence: 1, approverType: 'reporting_manager' }, { sequence: 3, approverType: 'employee', approverId: hrEmp }] });
    assert.equal(r.status, 201);
    wf = r.body;
    assert.deepEqual(wf.levels.map((l) => l.sequence), [1, 2, 3]); // ordered by sequence
    assert.match(wf.levels[2].approver, /RLC0002/);
    assert.equal((await hr.post('/api/approval-workflows').send({ name: 'Dup', requestType: 'attendance_regularization', levels: [{ sequence: 1, approverType: 'hr_manager' }] })).body.fields.requestType, 'An active workflow already exists for this request type');
    const bad = (levels) => hr.post('/api/approval-workflows').send({ name: 'Payroll flow', requestType: 'payroll', levels });
    assert.ok((await bad([])).body.fields.levels);
    assert.ok((await bad([{ sequence: 1, approverType: 'reporting_manager' }, { sequence: 1, approverType: 'hr_manager' }])).body.fields.levels);
    assert.ok((await bad([{ sequence: 1, approverType: 'ceo' }])).body.fields.levels);
    assert.ok((await bad([{ sequence: 1, approverType: 'employee', approverId: oid() }])).body.fields.levels);
    assert.ok((await bad([{ sequence: 1, approverType: 'role', role: 'manager' }])).body.fields.levels);
    r = await hr.put(`/api/approval-workflows/${wf.id}`).send({ name: 'Regularization', requestType: 'attendance_regularization', levels: [{ sequence: 1, approverType: 'reporting_manager' }, { sequence: 2, approverType: 'department_head' }] });
    assert.deepEqual(r.body.levels.map((l) => l.approverType), ['reporting_manager', 'department_head']);
    await hr.put(`/api/approval-workflows/${wf.id}`).send({ name: 'Regularization', requestType: 'attendance_regularization', active: false, levels: r.body.levels });
    assert.equal((await hr.post('/api/approval-workflows').send({ name: 'Regularization v2', requestType: 'attendance_regularization', levels: [{ sequence: 1, approverType: 'hr_manager' }] })).status, 201); // type is free again
    assert.equal((await hr.get('/api/approval-workflows?status=inactive')).body.length, 1);
    for (const a of ['Approval Workflow Created', 'Approval Workflow Updated']) assert.ok(await AuditLog.findOne({ action: a }), a);
  });
});

describe('organization settings', () => {
  test('defaults are India / INR / Asia/Kolkata; Super Admin edits, HR reads', async () => {
    const admin = await as('admin@demohrms.com'), hr = await as('hr@demohrms.com');
    const o = (await hr.get('/api/org')).body;
    assert.deepEqual([o.country, o.currency, o.timezone, o.financialYearStartMonth, o.dateFormat, o.timeFormat, o.weekStartDay, o.defaultWorkingDays], ['India', 'INR', 'Asia/Kolkata', 4, 'DD/MM/YYYY', '12h', 1, [1, 2, 3, 4, 5]]);
    assert.ok(o.defaultHolidayCalendarId);
    const put = (b) => admin.put('/api/org').send(b);
    assert.ok((await put({ currency: 'rupee' })).body.fields.currency);
    assert.ok((await put({ timezone: 'Mars/Base' })).body.fields.timezone);
    assert.ok((await put({ financialYearStartMonth: 13 })).body.fields.financialYearStartMonth);
    assert.ok((await put({ dateFormat: 'D/M' })).body.fields.dateFormat);
    assert.ok((await put({ defaultWorkingDays: [] })).body.fields.defaultWorkingDays);
    await hr.put(`/api/holiday-calendars/${(await hr.get('/api/holiday-calendars?q=mumbai')).body[0].id}`).send({ name: 'Mumbai Holidays 2026', year: 2026, active: false });
    const inactive = (await hr.get('/api/holiday-calendars?status=inactive&q=mumbai')).body[0];
    assert.ok((await put({ defaultHolidayCalendarId: inactive.id })).body.fields.defaultHolidayCalendarId);
    const kol = (await hr.get('/api/holiday-calendars?q=kolkata')).body[0];
    assert.equal((await put({ timeFormat: '24h', weekStartDay: 0, dateFormat: 'YYYY-MM-DD', financialYearStartMonth: 1, defaultWorkingDays: [1, 2, 3, 4, 5, 6], defaultHolidayCalendarId: kol.id })).status, 200);
    const n = (await hr.get('/api/org')).body;
    assert.deepEqual([n.timeFormat, n.weekStartDay, n.defaultWorkingDays, n.defaultHolidayCalendarId], ['24h', 0, [1, 2, 3, 4, 5, 6], kol.id]);
    assert.match((await AuditLog.findOne({ action: 'Organization Settings Updated' }).sort({ at: -1 })).detail, /defaultHolidayCalendarId/);
    assert.equal((await hr.put('/api/org').send({ timeFormat: '12h' })).status, 403);
  });
});

describe('organization data isolation', () => {
  let other, mine, theirs;
  before(async () => {
    const org = await Organization.create({ name: 'Other Firm', code: 'OTH', subdomain: 'other' });
    await User.create({ organizationId: org._id, email: 'hr@other.test', name: 'Other HR', role: 'hr_admin', passwordHash: await bcrypt.hash(PW, 4) });
    await Master.create({ organizationId: org._id, kind: 'department', name: 'Legal', code: 'LEGAL' }); // same name as org 1 is fine
    theirs = {
      org, cal: await HolidayCalendar.create({ organizationId: org._id, name: 'Other 2026' }), lt: await LeaveType.create({ organizationId: org._id, name: 'Casual Leave', code: 'CL' }),
      wf: await ApprovalWorkflow.create({ organizationId: org._id, name: 'Leave', requestType: 'leave', levels: [{ sequence: 1, approverType: 'hr_manager' }] }),
      emp: await Employee.create({ organizationId: org._id, employeeId: 'OTH0001', firstName: 'Out', lastName: 'Sider', officialEmail: 'out@other.test', dateOfJoining: new Date() }),
    };
    other = await as('hr@other.test', 'other.hrms.theroylegalconsultant.com');
    mine = await as('hr@demohrms.com');
  });
  test("lists only show the caller's own organization", async () => {
    assert.deepEqual((await other.get('/api/masters/department')).body.map((d) => d.code), ['LEGAL']);
    assert.equal((await other.get('/api/holiday-calendars')).body.length, 1);
    assert.equal((await other.get('/api/leave-types')).body.length, 1);
    assert.equal((await other.get('/api/approval-workflows')).body.length, 1);
    assert.equal((await other.get('/api/attendance/codes')).body.length, 0);
    assert.equal((await other.get('/api/hierarchy')).body.length, 1); // only its own employee
    assert.equal((await other.get('/api/employees')).body.total, 1);
  });
  test('records of another organization cannot be read, changed, deleted or referenced', async () => {
    const myDept = (await mine.get('/api/masters/department?q=legal')).body[0];
    const theirDept = (await other.get('/api/masters/department')).body[0];
    const id = (x) => String(x._id);
    assert.equal((await other.put(`/api/masters/department/${myDept.id}`).send({ name: 'Hijack', code: 'HJ' })).status, 404);
    assert.equal((await other.delete(`/api/masters/department/${myDept.id}`)).status, 404);
    assert.equal((await mine.put(`/api/masters/department/${theirDept.id}`).send({ name: 'Hijack', code: 'HJ' })).status, 404);
    assert.equal((await mine.get(`/api/holiday-calendars/${id(theirs.cal)}`)).status, 404);
    assert.equal((await mine.post(`/api/holiday-calendars/${id(theirs.cal)}/holidays`).send({ name: 'X', date: '2026-05-05', type: 'company' })).status, 404);
    assert.equal((await mine.put(`/api/leave-types/${id(theirs.lt)}`).send({ name: 'Casual Leave', code: 'CL', paid: true, annualEntitlement: 1, accrualFrequency: 'yearly' })).status, 404);
    assert.equal((await mine.put(`/api/approval-workflows/${id(theirs.wf)}`).send({ name: 'x', requestType: 'leave', levels: [{ sequence: 1, approverType: 'hr_manager' }] })).status, 404);
    assert.equal((await mine.get('/api/employees/OTH0001')).status, 404);
    // referencing another org's data is an invalid selection
    assert.ok((await mine.put('/api/employees/RLC0004').send({ departmentId: theirDept.id })).body.fields.departmentId);
    assert.ok((await mine.put('/api/employees/RLC0004').send({ holidayCalendarId: id(theirs.cal) })).body.fields.holidayCalendarId);
    assert.ok((await mine.put('/api/employees/RLC0004').send({ reportingManagerId: id(theirs.emp) })).body.fields.reportingManagerId);
    assert.ok((await mine.post('/api/masters/department').send({ name: 'Spy', code: 'SPY', headId: id(theirs.emp) })).body.fields.headId);
    assert.ok((await mine.post('/api/approval-workflows').send({ name: 'Spy', requestType: 'other', levels: [{ sequence: 1, approverType: 'employee', approverId: id(theirs.emp) }] })).body.fields.levels);
    assert.ok((await (await as('admin@demohrms.com')).put('/api/org').send({ defaultHolidayCalendarId: id(theirs.cal) })).body.fields.defaultHolidayCalendarId);
  });
});
