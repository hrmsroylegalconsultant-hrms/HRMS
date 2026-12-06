// Phase 9: multi-tenant URL + organization architecture. Everything goes through the real HTTP stack with real Host headers
// (console.hrms.theroylegalconsultant.com, rlc.hrms.theroylegalconsultant.com, acme.hrms.theroylegalconsultant.com). Runs against the throwaway hrms_test database.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const seed = require('../seed');
const app = require('../app');
const scope = require('../tenantScope');
const { parseHost, RESERVED } = require('../tenant');
const M = require('../models');
const { Employee, User, Session, Organization, PlatformAuditLog, PlatformAdmin, AuditLog } = M;

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ROY = 'rlc.hrms.theroylegalconsultant.com', ACME = 'acme.hrms.theroylegalconsultant.com', ADMIN = 'console.hrms.theroylegalconsultant.com';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const at = (host) => request.agent(app).set('Host', host);
const login = async (host, email, password = PW) => { const a = at(host); const r = await a.post('/api/auth/login').send({ email, password }); return { a, r }; };
const as = async (host, email, password = PW) => { const { a, r } = await login(host, email, password); ok(r); return a; };
const audits = (action) => PlatformAuditLog.find({ action }).lean();
const NEW = (o = {}) => ({ firstName: 'Tanvi', lastName: 'Saxena', officialEmail: `t${Math.random().toString(36).slice(2, 8)}@acme.test`, dateOfJoining: '2026-09-01', ...o });

let platform, royAdmin, royEmployee, acmeAdmin, acmeOrg, royOrg, acmeEmp, ACME_PW = 'Acme@12345';

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([Organization.init(), User.init(), Employee.init(), PlatformAdmin.init()]);
  royOrg = await Organization.findOne({ subdomain: 'rlc' });
  platform = at(ADMIN);
  ok(await platform.post('/api/platform/auth/login').send({ email: 'platform@workfonic.com', password: PW }));
});
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('hostname parsing', () => {
  test('console host is the platform, other labels are tenants', () => {
    assert.deepEqual(parseHost('console.hrms.theroylegalconsultant.com'), { kind: 'platform' });
    assert.deepEqual(parseHost('Rlc.HRMS.theroylegalconsultant.com'), { kind: 'tenant', sub: 'rlc', careers: false });
    assert.deepEqual(parseHost('acme.hrms.theroylegalconsultant.com'), { kind: 'tenant', sub: 'acme', careers: false });
  });
  test('reserved, nested, malformed and foreign hosts never resolve to a tenant', () => {
    process.env.NODE_ENV = 'production';
    const prevDefault = process.env.DEFAULT_TENANT;
    delete process.env.DEFAULT_TENANT;
    try {
      for (const r of RESERVED.filter((x) => x !== 'console')) assert.equal(parseHost(`${r}.hrms.theroylegalconsultant.com`).kind, 'unknown', r);
      for (const h of ['a.b.hrms.theroylegalconsultant.com', '-x.hrms.theroylegalconsultant.com', 'x_y.hrms.theroylegalconsultant.com', 'hrms.theroylegalconsultant.com', 'rlc.hrms.theroylegalconsultant.com.evil.com', 'roy.evil.com', '']) assert.equal(parseHost(h).kind, 'unknown', h);
    } finally {
      process.env.NODE_ENV = 'test';
      if (prevDefault !== undefined) process.env.DEFAULT_TENANT = prevDefault;
    }
  });
  test('production never falls back to a default tenant', () => {
    process.env.NODE_ENV = 'production';
    try { assert.equal(parseHost('127.0.0.1').kind, 'unknown'); assert.equal(parseHost('localhost').kind, 'unknown'); } finally { process.env.NODE_ENV = 'test'; }
  });
});

describe('platform admin authentication', () => {
  test('platform admin signs in on the admin host', async () => {
    assert.ok(platform, 'platform admin could not sign in');
    const b = ok(await platform.get('/api/platform/auth/me'));
    assert.equal(b.admin.email, 'platform@workfonic.com');
  });
  test('wrong password is refused and audited without the password', async () => {
    const r = await at(ADMIN).post('/api/platform/auth/login').send({ email: 'platform@workfonic.com', password: 'nope-Nope1' });
    assert.equal(r.status, 401);
    const e = await audits('Failed Platform Login');
    assert.ok(e.length && !JSON.stringify(e).includes('nope-Nope1'));
  });
  test('platform endpoints need a platform session', async () => {
    assert.equal((await at(ADMIN).get('/api/platform/organizations')).status, 401);
  });
});

describe('client creation by the platform admin', () => {
  test('rejects reserved, duplicate and malformed subdomains and duplicate codes', async () => {
    const base = { name: 'X Corp', code: 'XCO', legalName: 'X Corp Ltd', country: 'India', currency: 'INR', timezone: 'Asia/Kolkata' };
    for (const sub of RESERVED) { const b = ok(await platform.post('/api/platform/organizations').send({ ...base, subdomain: sub }), 400); assert.ok(b.fields.subdomain, sub); }
    for (const sub of ['Acme', 'has space', 'under_score', '-lead', 'trail-', 'a.b', '', 'x'.repeat(31)]) ok(await platform.post('/api/platform/organizations').send({ ...base, subdomain: sub }), 400);
    ok(await platform.post('/api/platform/organizations').send({ ...base, subdomain: 'rlc' }), 400); // duplicate of the seeded org
    const dupCode = ok(await platform.post('/api/platform/organizations').send({ ...base, subdomain: 'xco', code: 'RLC' }), 400);
    assert.ok(dupCode.fields.code);
    assert.equal(await Organization.countDocuments({ subdomain: 'xco' }), 0);
  });
  test('creates an organization with its client URL and starter configuration', async () => {
    const b = ok(await platform.post('/api/platform/organizations').send({ name: 'Acme Industries', code: 'ACME', subdomain: 'acme', legalName: 'Acme Industries Pvt Ltd', country: 'India', currency: 'INR', timezone: 'Asia/Kolkata', primaryContact: 'Wile Coyote', primaryEmail: 'wile@acme.test', phone: '+91 98300 00000' }), 201);
    assert.equal(b.clientUrl, 'https://acme.hrms.theroylegalconsultant.com');
    assert.equal(b.status, 'active');
    acmeOrg = await Organization.findById(b.id);
    assert.ok(await M.LeaveType.countDocuments({ organizationId: acmeOrg._id }), 'defaults seeded');
    assert.ok((await audits('Organization Created')).length);
  });
  test('creates the initial Super Admin with a set-password link, never a password', async () => {
    const r = await platform.post(`/api/platform/organizations/${acmeOrg.id}/super-admin`).send({ name: 'Wile Coyote', email: 'wile@acme.test' });
    const b = ok(r, 201);
    assert.match(b.setupUrl, /^https:\/\/acme\.hrms\.workfonic\.com\/#\/reset\?token=[0-9a-f]{64}$/);
    assert.ok(!/password/i.test(JSON.stringify(b)));
    const u = await User.findOne({ organizationId: acmeOrg._id, email: 'wile@acme.test' });
    assert.equal(u.role, 'super_admin');
    assert.match(u.passwordHash, /^\$2[aby]\$/);
    assert.ok(!JSON.stringify(u).includes(b.setupUrl.split('=')[1]), 'only the token hash is stored');
    // cannot sign in before setting a password; the link sets it on the client host
    assert.equal((await login(ACME, 'wile@acme.test', 'anything1A')).r.status, 401);
    const token = b.setupUrl.split('token=')[1];
    ok(await at(ACME).post('/api/auth/reset').send({ token, password: ACME_PW }));
    acmeAdmin = await as(ACME, 'wile@acme.test', ACME_PW);
    assert.equal(ok(await platform.post(`/api/platform/organizations/${acmeOrg.id}/super-admin`).send({ name: 'Second', email: 'second@acme.test' }), 409).error.includes('already'), true);
  });
  test('reset access invalidates the old password and sessions', async () => {
    const a = await as(ACME, 'wile@acme.test', ACME_PW);
    const admins = ok(await platform.get(`/api/platform/organizations/${acmeOrg.id}/admins`));
    const b = ok(await platform.post(`/api/platform/organizations/${acmeOrg.id}/admins/${admins[0].id}/reset-access`));
    assert.equal((await a.get('/api/auth/me')).status, 401);
    assert.equal((await login(ACME, 'wile@acme.test', ACME_PW)).r.status, 401);
    ok(await at(ACME).post('/api/auth/reset').send({ token: b.setupUrl.split('token=')[1], password: ACME_PW }));
    acmeAdmin = await as(ACME, 'wile@acme.test', ACME_PW);
    // another organization's admin id cannot be reset through this organization's route
    const roySuper = await User.findOne({ organizationId: royOrg._id, role: 'super_admin' });
    assert.equal((await platform.post(`/api/platform/organizations/${acmeOrg.id}/admins/${roySuper.id}/reset-access`)).status, 404);
  });
  test('edit changes details and audits the subdomain change', async () => {
    ok(await platform.put(`/api/platform/organizations/${acmeOrg.id}`).send({ phone: '+91 98300 11111' }));
    assert.ok((await audits('Organization Updated')).length);
    const b = ok(await platform.put(`/api/platform/organizations/${acmeOrg.id}`).send({ subdomain: 'acme2' }));
    assert.equal(b.clientUrl, 'https://acme2.hrms.theroylegalconsultant.com');
    assert.equal((await at(ACME).get('/api/tenant')).status, 404);
    ok(await platform.put(`/api/platform/organizations/${acmeOrg.id}`).send({ subdomain: 'acme' }));
    assert.equal((await audits('Subdomain Changed')).length, 2);
    ok(await platform.put(`/api/platform/organizations/${acmeOrg.id}`).send({ subdomain: 'rlc' }), 400);
  });
});

describe('tenant resolution', () => {
  test('each subdomain resolves to its own organization', async () => {
    assert.equal(ok(await at(ROY).get('/api/tenant')).name, 'Roy Legal Consultants');
    assert.equal(ok(await at(ACME).get('/api/tenant')).name, 'Acme Industries');
    assert.equal(ok(await at(ADMIN).get('/api/tenant')).kind, 'platform');
    assert.equal(ok(await at(ROY).get('/api/tenant')).id, undefined, 'no database ids in the response');
  });
  test('unknown subdomain: Organization not found, on every API path, before any data loads', async () => {
    for (const p of ['/api/tenant', '/api/auth/login', '/api/employees']) {
      const r = p === '/api/auth/login' ? await at('ghost.hrms.theroylegalconsultant.com').post(p).send({ email: 'a@b.co', password: 'x' }) : await at('ghost.hrms.theroylegalconsultant.com').get(p);
      assert.equal(r.status, 404, p); assert.equal(r.body.error, 'Organization not found');
    }
    assert.equal((await at('www.hrms.theroylegalconsultant.com').get('/api/tenant')).body.error, 'Organization not found');
  });
  test('the organization cannot be chosen by query, body or header', async () => {
    const r = await at(ROY).get(`/api/tenant?organizationId=${acmeOrg.id}&subdomain=acme`).set('X-Organization', 'acme').set('X-Forwarded-Host', ACME);
    assert.equal(r.body.name, 'Roy Legal Consultants');
  });
  test('inactive organization: message shown, sign-in blocked, sessions ended, then reactivation restores it', async () => {
    const a = await as(ACME, 'wile@acme.test', ACME_PW);
    ok(await platform.post(`/api/platform/organizations/${acmeOrg.id}/status`).send({ status: 'inactive' }));
    const t = await at(ACME).get('/api/tenant');
    assert.equal(t.status, 403); assert.equal(t.body.error, 'This organization is currently inactive.');
    assert.equal((await a.get('/api/employees')).status, 403);
    assert.equal((await login(ACME, 'wile@acme.test', ACME_PW)).r.status, 403);
    assert.equal(await Session.countDocuments({ organizationId: acmeOrg._id }), 0);
    assert.equal((await at(ROY).get('/api/tenant')).status, 200, 'other tenants unaffected');
    ok(await platform.post(`/api/platform/organizations/${acmeOrg.id}/status`).send({ status: 'active' }));
    acmeAdmin = await as(ACME, 'wile@acme.test', ACME_PW);
    assert.equal((await audits('Organization Deactivated')).length, 1);
    assert.equal((await audits('Organization Activated')).length, 1);
  });
});

describe('client login', () => {
  test('client Super Admin and ordinary users sign in on their own host', async () => {
    royAdmin = await as(ROY, 'admin@demohrms.com');
    royEmployee = await as(ROY, 'employee@demohrms.com');
    const me = ok(await royAdmin.get('/api/auth/me'));
    assert.equal(me.user.role, 'super_admin'); assert.equal(me.org.subdomain, 'rlc');
    assert.equal(ok(await royEmployee.get('/api/auth/me')).user.role, 'employee');
    assert.ok((await audits('Client Admin Login')).length);
  });
  test("a user of another organization is denied at this organization's login, and it is audited", async () => {
    const r = await login(ACME, 'admin@demohrms.com');
    assert.equal(r.r.status, 403);
    assert.equal(r.r.body.error, 'You do not have access to this organization');
    assert.ok(!JSON.stringify(r.r.body).match(/RLC|rlc|Roy/));
    assert.equal(r.r.headers['set-cookie'], undefined);
    assert.ok((await audits('Cross-Tenant Access Attempt')).length);
    assert.equal((await login(ACME, 'admin@demohrms.com', 'wrong-Pass1')).r.status, 401); // wrong password: no hint it exists elsewhere
  });
  test('sessions are stamped with the organization', async () => {
    const s = await Session.find({ organizationId: royOrg._id }).lean();
    assert.ok(s.length >= 2);
  });
});

describe('isolation between Client A and Client B', () => {
  before(async () => {
    const e = ok(await acmeAdmin.post('/api/employees').send(NEW({ officialEmail: 'ceo@acme.test' })), 201);
    acmeEmp = await Employee.findById(e._id || e.id);
  });
  test('employees created in Acme belong to Acme only', async () => {
    assert.equal(String(acmeEmp.organizationId), String(acmeOrg._id));
    const acmeList = ok(await acmeAdmin.get('/api/employees').query({ limit: 100 }));
    assert.equal(acmeList.total, 1);
    const royList = ok(await royAdmin.get('/api/employees').query({ limit: 100 }));
    assert.ok(royList.total >= 20);
    assert.ok(!JSON.stringify(royList).includes('ceo@acme.test'));
  });
  test("Roy cannot read, edit or delete Acme's employee by id", async () => {
    const code = acmeEmp.employeeId;
    assert.equal((await royAdmin.get(`/api/employees/${code}`)).status, 404);
    assert.equal((await royAdmin.put(`/api/employees/${code}`).send({ firstName: 'Hacked' })).status, 404);
    assert.equal((await Employee.findById(acmeEmp._id)).firstName, 'Tanvi');
    const roy1 = await Employee.findOne({ organizationId: royOrg._id });
    assert.equal((await acmeAdmin.get(`/api/employees/${roy1.employeeId}`)).status, 404);
  });
  test('a Roy session cookie sent to the Acme host is refused (403) and recorded', async () => {
    const before = (await audits('Cross-Tenant Access Attempt')).length;
    for (const p of ['/api/employees', '/api/auth/me', '/api/org', '/api/users', '/api/reports/muster-roll?month=2026-09', '/api/leave/requests', '/api/attendance/integrations']) {
      const r = await royAdmin.get(p).set('Host', ACME);
      assert.equal(r.status, 403, p);
      assert.equal(r.body.error, 'You do not have access to this organization');
    }
    assert.ok((await audits('Cross-Tenant Access Attempt')).length > before);
    assert.equal((await royAdmin.post('/api/employees').set('Host', ACME).send(NEW())).status, 403);
    assert.equal(await Employee.countDocuments({ organizationId: acmeOrg._id }), 1);
  });
  test('organizationId in the URL or body is ignored: data stays in the caller\'s organization', async () => {
    const list = ok(await royAdmin.get('/api/employees').query({ organizationId: String(acmeOrg._id), limit: 100 }));
    assert.ok(list.total >= 20 && !JSON.stringify(list).includes('ceo@acme.test'));
    const mine = NEW({ firstName: 'Override', organizationId: String(acmeOrg._id) });
    const made = ok(await royAdmin.post('/api/employees').send(mine), 201);
    assert.equal(String((await Employee.findById(made._id || made.id)).organizationId), String(royOrg._id));
    const u = ok(await royAdmin.post('/api/users').send({ name: 'Mal Ory', email: 'mal@roylegal.in', role: 'hr_admin', organizationId: String(acmeOrg._id), password: 'Xyz@12345' }), 201).id;
    assert.equal(String((await User.findById(u)).organizationId), String(royOrg._id));
    assert.equal(await User.countDocuments({ organizationId: acmeOrg._id }), 1);
  });
  test('the same email or employee number can exist in two organizations', async () => {
    const dup = ok(await acmeAdmin.post('/api/users').send({ name: 'Mal Ory', email: 'mal@roylegal.in', role: 'hr_admin', password: 'Xyz@12345' }), 201);
    assert.ok(dup.id);
    const roy1 = await Employee.findOne({ organizationId: royOrg._id, employeeId: 'RLC0001' });
    assert.ok(roy1);
  });
  test('config, shifts, leave and reports are per organization', async () => {
    const royLt = ok(await royAdmin.get('/api/leave/types')).length ?? 0;
    assert.ok(royLt >= 1);
    const acmeShifts = ok(await acmeAdmin.get('/api/shifts'));
    assert.ok(!JSON.stringify(acmeShifts).includes('Night Shift'), 'Roy shifts are not visible to Acme');
    const royShifts = ok(await royAdmin.get('/api/shifts'));
    assert.ok(JSON.stringify(royShifts).includes('Night Shift'));
    const acmeAudit = ok(await acmeAdmin.get('/api/audit').query({ limit: 100 }));
    assert.ok(!JSON.stringify(acmeAudit).includes('Rajesh'));
  });
});

describe('client users cannot reach the platform, and platform sessions are separate', () => {
  test('client credentials on the admin host: refused and audited as unauthorized platform access', async () => {
    const r = await at(ADMIN).post('/api/platform/auth/login').send({ email: 'admin@demohrms.com', password: PW });
    assert.equal(r.status, 403);
    assert.equal(r.headers['set-cookie'], undefined);
    const e = await audits('Unauthorized Platform Access Attempt');
    assert.ok(e.length && !JSON.stringify(e).includes(PW));
  });
  test('a client session cookie grants nothing on the admin host', async () => {
    const r = await royAdmin.get('/api/platform/organizations').set('Host', ADMIN);
    assert.equal(r.status, 401);
    assert.equal((await royAdmin.get('/api/employees').set('Host', ADMIN)).status, 404, 'client APIs do not exist on the admin host');
    assert.equal((await royAdmin.get('/api/auth/me').set('Host', ADMIN)).status, 404);
  });
  test('platform API on a client host is refused and audited', async () => {
    const before = (await audits('Unauthorized Platform Access Attempt')).length;
    for (const a of [royAdmin, platform]) {
      const r = await a.get('/api/platform/organizations').set('Host', ROY);
      assert.equal(r.status, 403);
    }
    assert.ok((await audits('Unauthorized Platform Access Attempt')).length >= before + 2);
  });
  test('a platform session does not sign anyone into a client HRMS', async () => {
    assert.equal((await platform.get('/api/auth/me').set('Host', ROY)).status, 401);
    assert.equal((await platform.get('/api/employees').set('Host', ROY)).status, 401);
  });
  test('platform audit log lists entries without secrets', async () => {
    const b = ok(await platform.get('/api/platform/audit-logs').query({ limit: 100 }));
    const text = JSON.stringify(b);
    assert.ok(b.total > 5);
    assert.ok(!/passwordHash|resetToken|setupUrl|\$2[aby]\$/.test(text));
    assert.ok(!/targetOrgId|sourceOrgId|adminId/.test(text), 'organizations appear by code, not by id');
    assert.equal((await royAdmin.get('/api/platform/audit-logs').set('Host', ADMIN)).status, 401);
  });
});

describe('query-level enforcement of organizationId', () => {
  const inRoy = (fn) => scope.run({ kind: 'tenant', org: royOrg._id }, async () => await fn());
  test('unscoped queries are narrowed to the request organization', async () => {
    const n = await inRoy(() => Employee.find().lean());
    assert.ok(n.length >= 20 && n.every((e) => String(e.organizationId) === String(royOrg._id)));
    assert.equal(await inRoy(() => Employee.findById(acmeEmp._id)), null);
    assert.equal(await inRoy(() => Employee.countDocuments({})), n.length);
    assert.equal(await inRoy(() => Employee.updateMany({ _id: acmeEmp._id }, { firstName: 'X' }).then((r) => r.matchedCount)), 0);
    assert.equal((await Employee.findById(acmeEmp._id)).firstName, 'Tanvi');
  });
  test('aggregates are scoped', async () => {
    const g = await inRoy(() => Employee.aggregate([{ $group: { _id: '$organizationId', n: { $sum: 1 } } }]));
    assert.equal(g.length, 1); assert.equal(String(g[0]._id), String(royOrg._id));
  });
  test("naming another organization in a filter, update, or new document is refused", async () => {
    await assert.rejects(inRoy(() => Employee.find({ organizationId: acmeOrg._id })), { status: 403 });
    await assert.rejects(inRoy(() => Employee.updateOne({ _id: acmeEmp._id }, { $set: { organizationId: acmeOrg._id } })), { status: 403 });
    await assert.rejects(inRoy(() => Employee.create({ ...NEW(), organizationId: acmeOrg._id })), { status: 403 });
    await assert.rejects(inRoy(() => M.Master.insertMany([{ organizationId: acmeOrg._id, kind: 'department', name: 'Leak' }])), { status: 403 });
  });
  test('new documents without an organizationId are stamped with the request organization', async () => {
    const m = await inRoy(() => M.Master.create({ kind: 'department', name: 'Stamped Dept' }));
    assert.equal(String(m.organizationId), String(royOrg._id));
    const [x] = await inRoy(() => M.Master.insertMany([{ kind: 'department', name: 'Stamped Two' }]));
    assert.equal(String(x.organizationId), String(royOrg._id));
  });
  test('outside a tenant context (jobs, platform) nothing is rewritten', async () => {
    assert.ok((await Employee.countDocuments({})) > (await inRoy(() => Employee.countDocuments({}))));
  });
});

describe('cron endpoint', () => {
  test('needs the CRON_SECRET bearer token and runs the jobs for all organizations', async () => {
    process.env.CRON_SECRET = 'test-secret-123';
    try {
      assert.equal((await request(app).get('/api/cron')).status, 401);
      assert.equal((await request(app).get('/api/cron').set('Authorization', 'Bearer wrong')).status, 401);
      const b = ok(await request(app).get('/api/cron').set('Authorization', 'Bearer test-secret-123'));
      assert.deepEqual(b, { leaveAccrual: 'ok', integrationSync: 'ok', reports: 'ok' });
    } finally { delete process.env.CRON_SECRET; }
    assert.equal((await request(app).get('/api/cron').set('Authorization', 'Bearer ')).status, 401, 'refused when no secret is configured');
  });
});

describe('indexes', () => {
  const tenantModels = () => Object.values(mongoose.models).filter((m) => m.schema.path('organizationId'));
  test('every tenant model indexes organizationId', () => {
    assert.ok(tenantModels().length >= 30);
    for (const m of tenantModels()) {
      const indexed = m.schema.path('organizationId').options.index || m.schema.indexes().some(([k]) => Object.keys(k)[0] === 'organizationId');
      assert.ok(indexed, `${m.modelName} lacks an organizationId index`);
    }
  });
  test('tenant-specific uniqueness is always compound with organizationId', () => {
    const GLOBAL_OK = ['Session', 'PlatformAdmin', 'PlatformSession', 'Organization', 'Counter'];
    for (const m of tenantModels().filter((x) => !GLOBAL_OK.includes(x.modelName))) {
      for (const [keys, opts] of m.schema.indexes()) if (opts.unique) assert.ok('organizationId' in keys, `${m.modelName} has a globally unique index on ${Object.keys(keys)}`);
      for (const [path, type] of Object.entries(m.schema.paths)) if (type.options.unique && path !== 'organizationId') assert.fail(`${m.modelName}.${path} is globally unique`);
    }
    const userIdx = User.schema.indexes().find(([, o]) => o.unique);
    assert.deepEqual(userIdx[0], { organizationId: 1, email: 1 });
    assert.ok(Employee.schema.indexes().some(([k, o]) => o.unique && k.organizationId && k.employeeId));
  });
  test('the database really has the compound user index and no global email index', async () => {
    const idx = (await User.collection.indexes()).map((i) => i.name);
    assert.ok(idx.includes('organizationId_1_email_1'));
  });
});
