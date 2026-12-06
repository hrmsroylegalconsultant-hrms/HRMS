// Agents: Configuration Agent and Payroll Processing Agent (rule-based, Super Admin only).
// Interpreter (pure), access control, confirmation workflow, configuration execution through the CTC / PF / payroll-config services,
// payroll run -> duplicate prevention -> finalize, audit trail and tenant isolation. Runs against the throwaway hrms_test database.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const F = require('../agents/framework');
require('../agents/configAgent'); require('../agents/payrollAgent');
const { Organization, User, Employee, Attendance, AuditLog, CtcComponent, PfConfig, PayrollPeriod, PayrollConfiguration } = require('../models');
const { AgentExecution } = require('../agentModels');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', AG = '/api/agents';
let sa, hr, manager, employee, acme, orgId, normal;
const say = async (agent, text, extra = {}, who = sa) => ok(await who.post(`${AG}/${agent}/messages`).send({ text, ...extra }));
const go = async (id, who = sa) => ok(await who.post(`${AG}/executions/${id}/confirm`).send({}));
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), AgentExecution.init()]);
  [sa, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', calculationType: 'formula', formula: 'ANNUAL_CTC * 0.4 / 12', basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 3 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 4 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  await PfConfig.deleteMany({ organizationId: orgId }); // the seed has its own PF configuration; the test sets a known one
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  normal = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  await Employee.updateOne({ _id: normal._id }, { payrollEligible: true });
  ok(await sa.post(`${CT}/assignments`).send({ employeeId: normal._id, effectiveFrom: '2026-01-01', state: 'West Bengal', inputs: { ANNUAL_CTC: 600000 } }), 201);
  await Attendance.insertMany(dates('2026-11-01', '2026-11-30').map((date) => ({ organizationId: orgId, employee: normal._id, date, status: [0, 6].includes(date.getUTCDay()) ? 'weekly_off' : 'present' })));
}, { timeout: 120000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('interpreter (no database)', () => {
  const lk = { orgCode: 'RLC', departments: [{ name: 'Engineering' }], components: [{ code: 'BASIC', name: 'Basic' }, { code: 'HRA', name: 'HRA' }] };
  const top = (text, agent) => F.matchCommands(text, agent)[0]?.c.id;
  test('maps wording variations to command ids', () => {
    assert.equal(top('Run payroll for November 2026', 'payroll'), 'payroll.run');
    assert.equal(top('please process the pay roll for nov 2026', 'payroll'), 'payroll.run');
    assert.equal(top('Show me pending payroll inputs', 'payroll'), 'payroll.pending_inputs');
    assert.equal(top('Generate payslips for November', 'payroll'), 'payroll.payslips');
    assert.equal(top('generate pay slips', 'payroll'), 'payroll.payslips');
    assert.equal(top('Recalculate payroll for 2026-11', 'payroll'), 'payroll.recalculate');
    assert.equal(top('Initiate full and final settlement for RLC0004', 'payroll'), 'payroll.fnf');
    assert.equal(top('Set Basic to 50% of CTC.', 'config'), 'config.component_rule');
    assert.equal(top('Make HRA 50% of Basic', 'config'), 'config.component_rule');
    assert.equal(top('Add a new monthly allowance', 'config'), 'config.add_allowance');
    assert.equal(top('Change the employer PF contribution rule', 'config'), 'config.pf_rate');
    assert.equal(top('Change the professional tax slab', 'config'), 'config.statutory_change');
  });
  test('an unsupported instruction maps to nothing, and commands never cross agents', () => {
    assert.equal(top('what is the weather', 'payroll'), undefined);
    assert.equal(top('Run payroll for November 2026', 'config'), undefined);
  });
  test('extracts months, percentages, employees, departments, components', () => {
    assert.deepEqual(F.monthOf('payroll for November 2026'), { month: '2026-11' });
    assert.deepEqual(F.monthOf('for 11/2026'), { month: '2026-11' });
    assert.deepEqual(F.monthOf('payslips for November'), { monthName: 11 });
    assert.deepEqual(F.monthOf('may I run payroll'), {}); // the word "may" is not May
    const p = F.extract('Make HRA 50% of Basic for RLC0004 in Engineering', lk);
    assert.equal(p.percent, 50); assert.deepEqual(p.employees, ['RLC0004']); assert.equal(p.department, 'Engineering'); assert.deepEqual(p.components, ['HRA', 'BASIC']);
    assert.equal(F.extract('Set Basic to 50% of CTC', lk).mentionsCtc, true);
  });
  test('government identifiers are masked before an instruction is stored', () => {
    const r = F.redact('pay ABCDE1234F and 1234 5678 9012 account 123456789012');
    assert.ok(!/ABCDE1234F|9012|123456789012/.test(r), r);
  });
  test('no LLM or AI client is loaded', () => {
    const deps = Object.keys(require('../../package.json').dependencies);
    assert.ok(!deps.some((d) => /openai|anthropic|langchain|gemini|generative-ai|llama|transformers/i.test(d)), deps.join());
  });
});

describe('access control', () => {
  test('only the Super Admin reaches any agent endpoint', async () => {
    for (const who of [hr, manager, employee]) {
      assert.equal((await who.get(AG)).status, 403);
      assert.equal((await who.get(`${AG}/history`)).status, 403);
      assert.equal((await who.post(`${AG}/payroll/messages`).send({ text: 'Run payroll for November 2026' })).status, 403);
      assert.equal((await who.post(`${AG}/executions/000000000000000000000000/confirm`).send({})).status, 403);
    }
    assert.equal((await request(app).get(AG)).status, 401);
    assert.ok(await AuditLog.countDocuments({ organizationId: orgId, action: 'Agent Access Denied' }));
    assert.equal(ok(await sa.get(AG)).agents.length, 2);
  });
  test('a Super Admin in Employee Mode is refused as well', async () => {
    ok(await sa.put('/api/auth/mode').send({ mode: 'employee' }));
    assert.equal((await sa.get(AG)).status, 403);
    ok(await sa.put('/api/auth/mode').send({ mode: 'admin' }));
    assert.equal((await sa.get(AG)).status, 200);
  });
});

describe('conversation: clarification, ambiguity, follow-ups', () => {
  test('an unknown instruction asks which action was meant; a missing month is asked for, never guessed', async () => {
    const a = await say('payroll', 'sing me a song');
    assert.equal(a.status, 'clarification'); assert.equal(a.clarification.kind, 'command'); assert.ok(a.clarification.options.length);
    const b = await say('payroll', 'Run payroll');
    assert.equal(b.status, 'clarification'); assert.equal(b.clarification.param, 'month');
    const c = await say('payroll', 'November 2026', { replyTo: b.id }); // the answer fills the month of the same command
    assert.equal(c.commandId, 'payroll.run'); assert.ok(['awaiting_confirmation', 'clarification'].includes(c.status));
    if (c.status === 'clarification') await sa.post(`${AG}/executions/${c.id}/cancel`).send({});
    else await sa.post(`${AG}/executions/${c.id}/cancel`).send({});
  });
  test('a month without a year with no matching period asks for the year', async () => {
    const r = await say('payroll', 'Generate payslips for March');
    assert.equal(r.status, 'clarification'); assert.equal(r.clarification.param, 'month'); assert.match(r.message, /Which year/);
  });
  test('scoped payroll runs are refused with the reason (engine runs whole periods)', async () => {
    const r = await say('payroll', 'Run payroll for November 2026 for RLC0004');
    assert.equal(r.status, 'rejected'); assert.match(r.message, /whole payroll period/);
  });
  test('confirmation of a plan that was never made, or of someone else, fails', async () => {
    assert.equal((await sa.post(`${AG}/executions/000000000000000000000000/confirm`).send({})).status, 404);
    assert.equal((await sa.post(`${AG}/executions/not-an-id/confirm`).send({})).status, 404);
  });
});

describe('Configuration Agent', () => {
  test('previews first, changes nothing until confirmed, then saves through the CTC service', async () => {
    const p = await say('config', 'Make HRA 50% of Basic');
    assert.equal(p.status, 'awaiting_confirmation'); assert.match(p.message, /40% of BASIC to 50% of BASIC/);
    assert.equal((await CtcComponent.findOne({ organizationId: orgId, code: 'HRA' })).percentage, 40);
    const done = await go(p.id);
    assert.equal(done.status, 'executed');
    assert.equal((await CtcComponent.findOne({ organizationId: orgId, code: 'HRA' })).percentage, 50);
    const row = await AgentExecution.findById(p.id).lean();
    assert.equal(row.before.percentage, 40); assert.equal(row.after.percentage, 50); // version history of the change
    assert.ok(await AuditLog.countDocuments({ organizationId: orgId, action: 'CTC Formula Changed' }));
  });
  test('a confirmed action cannot be executed twice', async () => {
    const p = await say('config', 'Make HRA 45% of Basic');
    await go(p.id);
    assert.equal((await sa.post(`${AG}/executions/${p.id}/confirm`).send({})).status, 409);
    assert.equal((await CtcComponent.findOne({ organizationId: orgId, code: 'HRA' })).percentage, 45);
  });
  test('Basic as a percentage of CTC becomes an ANNUAL_CTC formula; circular formulas are refused before saving', async () => {
    const p = await say('config', 'Set Basic to 50% of CTC.');
    assert.equal(p.status, 'awaiting_confirmation'); await go(p.id);
    assert.match((await CtcComponent.findOne({ organizationId: orgId, code: 'BASIC' })).formula, /ANNUAL_CTC \* 0\.5 \/ 12/);
    const loop = await say('config', 'Set Basic to 30% of HRA'); // HRA is 45% of BASIC: a loop
    assert.equal(loop.status, 'rejected'); assert.match(loop.message, /[Cc]ircular/);
  });
  test('validation: percentage range, unknown component, statutory component', async () => {
    assert.equal((await say('config', 'Set HRA to 150% of Basic')).status, 'rejected');
    assert.equal((await say('config', 'Set PFEE to 12% of Basic')).status, 'rejected');
  });
  test('adds a monthly allowance, and refuses a duplicate', async () => {
    const p = await say('config', 'Add a new monthly allowance named Travel of 2000');
    assert.equal(p.status, 'awaiting_confirmation', JSON.stringify(p)); await go(p.id);
    const c = await CtcComponent.findOne({ organizationId: orgId, code: 'TRAVEL_ALLOWANCE' }).lean();
    assert.equal(c.amount, 2000); assert.equal(c.frequency, 'monthly');
    assert.equal((await say('config', 'Add a new monthly allowance named Travel of 3000')).status, 'rejected');
  });
  test('PF rate change is effective-dated: a new version, the old one ends the day before; no date = asked', async () => {
    const ask = await say('config', 'Set employer PF contribution to 10%');
    assert.equal(ask.status, 'clarification'); assert.equal(ask.clarification.param, 'effectiveFrom');
    const p = await say('config', 'Set employer PF contribution to 10% from 2026-12-01');
    assert.equal(p.status, 'awaiting_confirmation'); await go(p.id);
    const all = await PfConfig.find({ organizationId: orgId }).sort({ effectiveFrom: 1 }).lean();
    assert.equal(all.length, 2); assert.equal(all[0].employerRate, 12); assert.equal(all[0].effectiveTo.toISOString().slice(0, 10), '2026-11-30');
    assert.equal(all[1].employerRate, 10); assert.equal(all[1].employeeRate, 12);
  });
  test('cutoff and LOP rules are saved as new effective-dated versions', async () => {
    const p = await say('config', 'Set the attendance cutoff to 5 days after period end from 2026-12-01 and block later changes');
    assert.equal(p.status, 'awaiting_confirmation', JSON.stringify(p)); await go(p.id);
    const v = await PayrollConfiguration.findOne({ organizationId: orgId, configurationType: 'cutoffs', status: 'active' }).lean();
    assert.equal(v.data.attendance.offsetDays, 5); assert.equal(v.data.attendance.action, 'block');
    const l = await say('config', 'Update the LOP calculation rule to calendar days from 2026-12-01');
    assert.equal(l.status, 'awaiting_confirmation', JSON.stringify(l)); await go(l.id);
    assert.equal((await PayrollConfiguration.findOne({ organizationId: orgId, configurationType: 'proration', status: 'active' }).lean()).data.unpaidLeave, 'calendar_days');
  });
  test('statutory values are never set by the agent, only shown', async () => {
    const r = await say('config', 'Change the professional tax slab');
    assert.equal(r.status, 'rejected'); assert.match(r.message, /does not set statutory values/);
    const s = await say('config', 'Show the current PF configuration');
    assert.equal(s.status, 'executed'); assert.match(s.message, /employer 10%/);
  });
});

describe('Payroll Processing Agent', () => {
  test('pending inputs for a month with no period explains rather than inventing one', async () => {
    const r = await say('payroll', 'Show pending payroll inputs for June 2026');
    assert.equal(r.status, 'rejected'); assert.match(r.message, /no payroll period/i);
  });
  test('run payroll: cutoff is asked (no earlier period), preview, confirm, calculated through the engine', async () => {
    const ask = await say('payroll', 'Run payroll for November 2026');
    assert.equal(ask.status, 'clarification'); assert.equal(ask.clarification.param, 'day');
    const p = await say('payroll', '25th', { replyTo: ask.id });
    assert.equal(p.status, 'awaiting_confirmation', JSON.stringify(p));
    assert.equal(p.plan.details.cutoff, '2026-11-25'); assert.equal(await PayrollPeriod.countDocuments({ organizationId: orgId }), 0); // nothing created by a preview
    const done = await go(p.id);
    assert.equal(done.status, 'executed', JSON.stringify(done));
    const per = await PayrollPeriod.findOne({ organizationId: orgId, payrollMonth: '2026-11' }).lean();
    assert.equal(per.status, 'calculated'); assert.ok(per.summary.netPay > 0);
    assert.equal((await AgentExecution.findById(p.id)).affected[0].ref, '2026-11');
  });
  test('duplicate processing of the same period is prevented', async () => {
    const r = await say('payroll', 'Run payroll for November 2026');
    assert.equal(r.status, 'rejected'); assert.match(r.message, /already exists/);
    assert.equal(await PayrollPeriod.countDocuments({ organizationId: orgId, payrollMonth: '2026-11' }), 1);
  });
  test('read-only commands: pending inputs, validate, exceptions, reconciliation; follow-up "it" reuses the month', async () => {
    for (const t of ['Show pending payroll inputs for November 2026', 'Validate payroll inputs for November 2026', 'Identify payroll exceptions for November 2026', 'Generate payroll reconciliation for November 2026']) {
      const r = await say('payroll', t); assert.equal(r.status, 'executed', `${t}: ${JSON.stringify(r)}`);
    }
    const f = await say('payroll', 'now validate it'); assert.equal(f.status, 'executed'); assert.equal(f.params.month, '2026-11');
  });
  test('payslips are refused until the payroll is finalized', async () => {
    const r = await say('payroll', 'Generate payslips for November');
    assert.equal(r.status, 'rejected'); assert.match(r.message, /finalized/);
  });
  test('recalculate, then finalize with confirmation; payslips become available; finalized payroll is not rerun', async () => {
    const rc = await say('payroll', 'Recalculate payroll for November 2026'); assert.equal(rc.status, 'awaiting_confirmation'); assert.equal((await go(rc.id)).status, 'executed');
    const blocked = await say('payroll', 'Finalize payroll for November 2026'); // the employee has no tax regime: a blocking exception stops finalization until it is waived
    assert.equal(blocked.status, 'rejected'); assert.match(blocked.message, /blocking exception/);
    { const per = await PayrollPeriod.findOne({ organizationId: orgId, payrollMonth: '2026-11' }), xs = ok(await sa.get(`/api/payroll/periods/${per._id}/exceptions?severity=error`)); for (const x of xs.items) ok(await sa.post(`/api/payroll/periods/${per._id}/exceptions/${x.id}/waive`).send({ reason: 'Accepted for the test' })); }
    const fin = await say('payroll', 'Finalize payroll for November 2026'); assert.equal(fin.status, 'awaiting_confirmation', JSON.stringify(fin));
    assert.equal((await PayrollPeriod.findOne({ organizationId: orgId, payrollMonth: '2026-11' })).status, 'calculated'); // still not final before confirmation
    const done = await go(fin.id); assert.equal(done.status, 'executed', JSON.stringify(done));
    assert.ok(['finalized', 'locked'].includes((await PayrollPeriod.findOne({ organizationId: orgId, payrollMonth: '2026-11' })).status));
    const slips = await say('payroll', 'Generate payslips for November'); assert.equal(slips.status, 'executed', JSON.stringify(slips)); assert.ok(slips.result.data.count >= 1);
    const link = slips.result.data.links[0].url, pdf = await sa.get(link.replace('/api', '/api')); assert.equal(pdf.status, 200);
    assert.equal((await say('payroll', 'Recalculate payroll for November 2026')).status, 'rejected');
    assert.equal((await say('payroll', 'Run payroll for November 2026')).status, 'rejected');
  });
  test('full and final settlement for an employee who has not separated is refused', async () => {
    const r = await say('payroll', 'Initiate full and final settlement for RLC0004'); assert.equal(r.status, 'rejected'); assert.match(r.message, /separation/);
    const unk = await say('payroll', 'Initiate full and final settlement for RLC9999'); assert.equal(unk.status, 'rejected'); assert.match(unk.message, /Unknown employee/);
  });
});

describe('audit trail and isolation', () => {
  test('every execution records who, what, parameters, confirmation, outcome', async () => {
    const row = await AgentExecution.findOne({ organizationId: orgId, commandId: 'payroll.run', status: 'executed' }).lean();
    assert.ok(row.userId && row.userName && row.instruction && row.params.month === '2026-11' && row.confirmation.byName && row.executedAt && row.plan.summary && row.events.length >= 3);
    for (const a of ['Agent Instruction', 'Agent Action Confirmed', 'Agent Action Executed', 'Agent Action Blocked']) assert.ok(await AuditLog.countDocuments({ organizationId: orgId, action: a }), a);
  });
  test('history is Super Admin only and tenant scoped', async () => {
    const mine = ok(await sa.get(`${AG}/history?agentId=payroll`)).items, theirs = ok(await acme.get(`${AG}/history`)).items;
    assert.ok(mine.length > 5); assert.equal(theirs.length, 0);
    assert.ok(mine.every((x) => x.agentId === 'payroll'));
  });
  test("another organization's Super Admin cannot confirm this organization's plan", async () => {
    const p = await say('config', 'Make HRA 41% of Basic');
    assert.equal((await acme.post(`${AG}/executions/${p.id}/confirm`).send({})).status, 404);
    await sa.post(`${AG}/executions/${p.id}/cancel`).send({});
    assert.equal((await CtcComponent.findOne({ organizationId: orgId, code: 'HRA' })).percentage, 45);
  });
});
