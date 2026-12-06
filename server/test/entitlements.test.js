// Acceptance tests for Tenant-Level Module Access Control in Master Admin Console.
// Covers: Master Admin module management, backend enforcement across APIs/reports/settings/imports/dashboards,
// bot integration (existing sessions & conversations), tenant isolation, data preservation & re-enablement, and audit trail.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
require('../agents/configAgent');
require('../agents/payrollAgent');
const { Organization, PlatformAdmin, User, AuditLog, PlatformAuditLog, ModuleEntitlement, ModuleEntitlementHistory, CtcComponent } = require('../models');
const { baseDomain, PLATFORM_SUB } = require('../tenant');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ADMIN_HOST = `${PLATFORM_SUB}.${baseDomain()}`;
const TENANT_B_HOST = `acme.${baseDomain()}`;

const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const blocked = (r) => {
  assert.equal(r.status, 403, `Expected 403 MODULE_DISABLED, got ${r.status}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body?.fields?.code, 'MODULE_DISABLED', JSON.stringify(r.body));
  return r.body;
};

const asHost = (ag, host) => ({
  get: (u) => ag.get(u).set('Host', host),
  post: (u) => ag.post(u).set('Host', host),
  put: (u) => ag.put(u).set('Host', host),
});

const loginTenant = async (email, host, pw = PW) => {
  const a = request.agent(app);
  ok(await a.post('/api/auth/login').set('Host', host).send({ email, password: pw }));
  return asHost(a, host);
};

let platformAgent, saA, hrA, empA, saB, orgAId, orgBId, adminDoc, TENANT_A_HOST;

const setMod = async (orgId, moduleKey, isEnabled, reason) =>
  ok(await platformAgent.put(`/api/platform/organizations/${orgId}/modules/${moduleKey}`).send({ isEnabled, reason }));

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([ModuleEntitlement.init(), ModuleEntitlementHistory.init(), PlatformAdmin.init()]);

  const orgA = await Organization.findOne({ code: 'RLC' });
  orgAId = String(orgA._id);
  TENANT_A_HOST = `${orgA.subdomain}.${baseDomain()}`;

  // Create Tenant B (Acme)
  const orgB = await Organization.create({ name: 'Acme Corp', code: 'ACM', subdomain: 'acme', status: 'active' });
  orgBId = String(orgB._id);
  await User.create({ organizationId: orgB._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', isPrimary: true, passwordHash: await bcrypt.hash('Acme@12345', 4) });

  // Create Platform Admin
  const pEmail = 'master@platform.test';
  adminDoc = await PlatformAdmin.create({ name: 'Master Admin', email: pEmail, passwordHash: await bcrypt.hash('Master@12345', 4), status: 'active' });
  const pa = request.agent(app);
  ok(await pa.post('/api/platform/auth/login').set('Host', ADMIN_HOST).send({ email: pEmail, password: 'Master@12345' }));
  platformAgent = asHost(pa, ADMIN_HOST);

  [saA, hrA, empA] = await Promise.all([
    loginTenant('admin@demohrms.com', TENANT_A_HOST),
    loginTenant('hr@demohrms.com', TENANT_A_HOST),
    loginTenant('employee@demohrms.com', TENANT_A_HOST),
  ]);
  saB = await loginTenant('sa@acme.test', TENANT_B_HOST, 'Acme@12345');

  // Ensure a CTC component exists for config agent confirmation test
  await CtcComponent.create({
    organizationId: orgA._id, name: 'Basic', code: 'BASIC', type: 'earning',
    calculationType: 'formula', formula: 'ANNUAL_CTC * 0.4 / 12', basicWage: true,
    frequency: 'monthly', effectiveFrom: '2026-01-01', status: 'active', displayOrder: 1,
  }).catch(() => {});
}, { timeout: 120000 });

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe('Master Admin Console: Tenant Module Management & Security', () => {
  test('lists all 5 modules for a tenant with org metadata and denies tenant super admin access to platform endpoints', async () => {
    const res = ok(await platformAgent.get(`/api/platform/organizations/${orgAId}/modules`).set('Host', ADMIN_HOST));
    assert.equal(res.organization.id, orgAId);
    assert.equal(res.organization.name, 'Roy Legal Consultants');
    assert.ok(res.organization.clientUrl);
    assert.deepEqual(res.modules.map((m) => m.moduleKey), ['attendance', 'leave', 'payroll', 'recruitment', 'onboarding']);
    assert.ok(res.modules.every((m) => m.isEnabled === true));

    // Tenant Super Admin cannot call platform endpoints
    const denied = await saA.put(`/api/platform/organizations/${orgAId}/modules/attendance`).send({ isEnabled: false });
    assert.equal(denied.status, 403);
  });
});

describe('Scenario 1, 2, 10: Attendance disabled for Tenant A, operational for Tenant B', () => {
  test('disabling Attendance blocks Tenant A APIs, reports, settings, imports, and bot, while Tenant B stays active', async () => {
    await setMod(orgAId, 'attendance', false, 'Contract paused');

    // /api/auth/me & /api/auth/entitlements reflect disabled immediately for existing session
    const meA = ok(await saA.get('/api/auth/me'));
    assert.equal(meA.entitlements.attendance, false);
    assert.equal(meA.entitlements.leave, true);

    // Attendance APIs, settings, imports, and reports blocked for Tenant A
    blocked(await empA.get('/api/attendance/today'));
    blocked(await saA.get('/api/attendance/dashboard'));
    blocked(await saA.get('/api/shifts'));
    blocked(await saA.get('/api/regularizations'));
    blocked(await saA.get('/api/attendance/config'));
    blocked(await saA.get('/api/attendance/codes'));
    blocked(await saA.get('/api/attendance/integrations'));
    blocked(await saA.get('/api/reports/muster-roll'));
    blocked(await saA.get('/api/reports/data/monthly'));
    blocked(await saA.get('/api/reports/export/monthly?format=csv'));
    blocked(await saA.get('/api/reports/day-detail?employeeId=000000000000000000000000&date=2026-01-01'));
    blocked(await saA.get('/api/import-center/attendance/template'));

    // Reports catalog excludes Attendance reports
    const cat = ok(await saA.get('/api/reports'));
    assert.ok(!cat.reports.some((r) => r.group === 'Attendance'));

    // Bot rejects attendance-related command
    const botRes = ok(await saA.post('/api/agents/config/messages').send({ text: 'Set the attendance cutoff to 5 days after period end from 2026-12-01' }));
    assert.equal(botRes.status, 'rejected');
    assert.match(botRes.message, /disabled/i);

    // Tenant B remains unaffected
    const meB = ok(await saB.get('/api/auth/me').set('Host', TENANT_B_HOST));
    assert.equal(meB.entitlements.attendance, true);
    ok(await saB.get('/api/attendance/dashboard').set('Host', TENANT_B_HOST));
    ok(await saB.get('/api/shifts').set('Host', TENANT_B_HOST));
    const catB = ok(await saB.get('/api/reports').set('Host', TENANT_B_HOST));
    assert.ok(catB.reports.some((r) => r.group === 'Attendance'));

    await setMod(orgAId, 'attendance', true, 'Restored');
  });
});

describe('Scenario 3: Leave Management disabled', () => {
  test('blocks Leave APIs, employee onleave filter, Leave reports, dashboard summary, and Leave bot commands', async () => {
    await setMod(orgAId, 'leave', false, 'Leave off');

    blocked(await empA.get('/api/leave/balances'));
    blocked(await saA.get('/api/leave/requests'));
    blocked(await saA.get('/api/leave-types'));
    blocked(await saA.post('/api/day-records/leave').send({}));
    blocked(await saA.get('/api/employees?status=onleave'));
    blocked(await saA.get('/api/reports/data/leave'));
    blocked(await saA.get('/api/reports/data/leave-balance'));

    const cat = ok(await saA.get('/api/reports'));
    assert.ok(!cat.reports.some((r) => r.group === 'Leave'));

    const sum = ok(await saA.get('/api/dashboard/summary'));
    assert.equal(sum.leavePending, null);

    const botRes = ok(await saA.post('/api/agents/config/messages').send({ text: 'Set the leave cutoff to 3 days after period end from 2026-12-01' }));
    assert.equal(botRes.status, 'rejected');
    assert.match(botRes.message, /disabled/i);

    await setMod(orgAId, 'leave', true, 'Restored');
  });
});

describe('Scenario 4 & 8: Payroll disabled & existing bot conversation cannot bypass', () => {
  test('blocks Payroll APIs and both Configuration & Payroll Processing agents, including pending confirmations', async () => {
    // Start a conversation in Configuration Agent while Payroll is enabled
    const pending = ok(await saA.post('/api/agents/config/messages').send({ text: 'Set Basic to 50% of CTC' }));
    assert.equal(pending.status, 'awaiting_confirmation');

    // Now Master Admin disables Payroll
    await setMod(orgAId, 'payroll', false, 'Payroll suspended');

    // Existing awaiting_confirmation execution CANNOT be confirmed
    const conf = ok(await saA.post(`/api/agents/executions/${pending.id}/confirm`).send({}));
    assert.equal(conf.status, 'rejected');
    assert.match(conf.message, /disabled/i);

    // New messages to both config and payroll agents are rejected
    const r1 = ok(await saA.post('/api/agents/config/messages').send({ text: 'Show the current PF configuration' }));
    assert.equal(r1.status, 'rejected');
    const r2 = ok(await saA.post('/api/agents/payroll/messages').send({ text: 'Run payroll for November 2026' }));
    assert.equal(r2.status, 'rejected');

    // Payroll APIs blocked
    blocked(await saA.get('/api/payroll/periods'));
    blocked(await saA.get('/api/payroll-config/types/cutoffs'));
    blocked(await saA.get('/api/payroll/control/periods/000000000000000000000000/readiness'));
    blocked(await saA.get('/api/payroll/year-end/years/2026-27/employees'));
    blocked(await saA.get('/api/payroll/fnf/exits'));
    blocked(await saA.get('/api/compensation/ctc-components'));
    blocked(await saA.get('/api/statutory/rules'));

    const sum = ok(await saA.get('/api/dashboard/summary'));
    assert.equal(sum.payroll, null);

    await setMod(orgAId, 'payroll', true, 'Payroll resumed');
  });
});

describe('Scenario 5 & 6: Recruitment & Onboarding disabled', () => {
  test('blocks Recruitment APIs, career portal, dashboard indicator, and bot commands', async () => {
    await setMod(orgAId, 'recruitment', false, 'Hiring freeze');

    blocked(await hrA.get('/api/recruitment/requisitions'));
    blocked(await hrA.get('/api/interviews'));
    blocked(await hrA.get('/api/offers'));
    blocked(await hrA.get('/api/hiring-config'));
    blocked(await request(app).get('/api/careers/jobs').set('Host', TENANT_A_HOST));

    const sum = ok(await saA.get('/api/dashboard/summary'));
    assert.equal(sum.requisitionsOpen, null);

    const botRes = ok(await saA.post('/api/agents/config/messages').send({ text: 'Show recruitment requisitions' }));
    assert.equal(botRes.status, 'rejected');

    await setMod(orgAId, 'recruitment', true, 'Hiring resumed');
  });

  test('blocks Onboarding APIs, portal, conversion, dashboard indicator, and bot commands', async () => {
    await setMod(orgAId, 'onboarding', false, 'Onboarding paused');

    blocked(await hrA.get('/api/onboarding/cases'));
    blocked(await saA.get('/api/conversion/cases/000000000000000000000000'));
    blocked(await request(app).get('/api/careers/me/onboarding').set('Host', TENANT_A_HOST));

    const sum = ok(await saA.get('/api/dashboard/summary'));
    assert.equal(sum.myTasks, null);

    const botRes = ok(await saA.post('/api/agents/config/messages').send({ text: 'Show onboarding tasks' }));
    assert.equal(botRes.status, 'rejected');

    await setMod(orgAId, 'onboarding', true, 'Onboarding resumed');
  });
});

describe('Scenario 7 & 9: Re-enablement preserves data, and audit/history logs are recorded', () => {
  test('preserves existing data after disable/re-enable and records entitlement history + denied access audits', async () => {
    const beforeComps = ok(await saA.get('/api/compensation/ctc-components'));
    assert.ok(beforeComps.length > 0);

    await setMod(orgAId, 'payroll', false, 'Maintenance');
    blocked(await saA.get('/api/compensation/ctc-components'));
    await setMod(orgAId, 'payroll', true, 'Maintenance complete');

    const afterComps = ok(await saA.get('/api/compensation/ctc-components'));
    assert.equal(afterComps.length, beforeComps.length);

    // History & audit logs
    const hist = ok(await platformAgent.get(`/api/platform/organizations/${orgAId}/modules/history`).set('Host', ADMIN_HOST));
    assert.ok(hist.items.length >= 2);
    assert.ok(hist.items.some((h) => h.moduleKey === 'payroll' && h.previousStatus === true && h.newStatus === false && h.reason === 'Maintenance'));

    const deniedAudit = await AuditLog.findOne({ organizationId: orgAId, action: 'Module Access Denied' }).lean();
    assert.ok(deniedAudit, 'Expected Module Access Denied audit log');

    const platAudit = await PlatformAuditLog.findOne({ targetOrgId: orgAId, action: 'Module Disabled' }).lean();
    assert.ok(platAudit, 'Expected PlatformAuditLog Module Disabled entry');
  });
});
