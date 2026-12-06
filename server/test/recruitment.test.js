// Recruitment Phase 1: requisitions + approvals, publishing, career portal, passwordless candidate access, duplicates, screening, pipeline, mail, tenant isolation.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const S = require('../reportSchedule');
const M = require('../recruitmentModels');
const { Employee, Master, User, Organization } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ACME = 'acme.hrms.theroylegalconsultant.com';
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); assert.equal((await a.post('/api/auth/login').send({ email, password: pw })).status, 200); return a; };
const PDF = { name: 'cv.pdf', data: Buffer.from('%PDF-1.4 test resume').toString('base64') };

let sent = [];
const mailTo = (to) => sent.filter((m) => m.to === to);
const linkOf = (to) => /token=([\w-]+)/.exec(mailTo(to).at(-1).text)[1];
// A candidate signed in through the emailed link, exactly as in real use
const candidate = async (email, host, jobId) => {
  const a = request.agent(app); if (host) a.set('Host', host);
  assert.equal((await a.post('/api/careers/signup').send({ email, jobId, name: 'Test Candidate', password: 'Str0ng!Passw0rd' })).status, 200);
  assert.equal((await a.post('/api/careers/access/verify').send({ token: linkOf(email) })).status, 200);
  return a;
};

let admin, hr, hm, hm2, recruiter, manager, employee, acme, dept, ops, acmeJob;
const base = () => ({ title: 'Legal Associate', departmentId: String(dept.Legal), vacancies: 2, employmentType: 'full_time', workMode: 'hybrid', locationId: String(dept.loc), description: 'Draft and review commercial contracts.',
  skills: ['Contract drafting', 'Research'], qualifications: 'LLB', expMin: 2, expMax: 5, salaryMin: 600000, salaryMax: 900000, hiringReason: 'new_role', priority: 'high' });

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all(Object.values(M).filter((m) => m.init).map((m) => m.init()));
  const org = await Organization.findOne({ code: 'RLC' });
  const masters = await Master.find({ organizationId: org._id }).lean();
  dept = { Legal: masters.find((m) => m.kind === 'department' && m.name === 'Legal')._id, Operations: masters.find((m) => m.kind === 'department' && m.name === 'Operations')._id, loc: masters.find((m) => m.kind === 'location')._id };
  const opsEmp = await Employee.findOne({ organizationId: org._id, employeeId: 'RLC0015' }); // Operations
  const legalEmp = await Employee.findOne({ organizationId: org._id, employeeId: 'RLC0005' }); // Legal
  ops = opsEmp;
  const mk = async (email, role, employeeId) => User.create({ organizationId: org._id, email, name: email.split('@')[0], role, employeeId, passwordHash: await bcrypt.hash(PW, 4) });
  await mk('hm@demohrms.com', 'hiring_manager', opsEmp._id); await mk('hm2@demohrms.com', 'hiring_manager', legalEmp._id); await mk('rec@demohrms.com', 'recruiter');
  [admin, hr, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  [hm, hm2, recruiter] = await Promise.all(['hm', 'hm2', 'rec'].map((n) => as(`${n}@demohrms.com`)));
  S.setMailer(async (m) => { sent.push(m); });
  // a second organization with its own published job
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'hr@acme.test', name: 'Acme HR', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  const ad = await Master.create({ organizationId: other._id, kind: 'department', name: 'Sales' });
  acmeJob = await M.JobRequisition.create({ organizationId: other._id, reqId: 'REQ-0001', departmentId: ad._id, title: 'Acme Sales Lead', vacancies: 1, employmentType: 'full_time', workMode: 'onsite', description: 'Sell things for Acme.', hiringReason: 'new_role', status: 'published', publishedAt: new Date() });
  acme = await as('hr@acme.test', ACME, 'Acme@12345');
});
after(async () => { S.setMailer(null); await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

// create -> submit -> approve everything -> publish, as the Super Admin
const publishJob = async (over = {}) => {
  const c = await admin.post('/api/recruitment/requisitions').send({ ...base(), ...over });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const id = c.body.id;
  assert.equal((await admin.post(`/api/recruitment/requisitions/${id}/submit`)).status, 200);
  for (let i = 0; i < 3; i++) {
    const d = (await admin.get(`/api/recruitment/requisitions/${id}`)).body.approvals.find((a) => a.status === 'pending');
    assert.equal((await admin.post(`/api/recruitment/requisitions/${id}/approvals/${d.id}/approve`).send({})).status, 200);
  }
  assert.equal((await admin.post(`/api/recruitment/requisitions/${id}/publish`)).status, 200);
  return id;
};

describe('requisitions and approvals', () => {
  test('validation and who may raise one', async () => {
    let r = await admin.post('/api/recruitment/requisitions').send({ title: 'x' });
    assert.equal(r.status, 400); assert.ok(r.body.fields.departmentId && r.body.fields.vacancies && r.body.fields.description);
    assert.equal((await admin.post('/api/recruitment/requisitions').send({ ...base(), expMin: 6, expMax: 2 })).status, 400);
    assert.equal((await employee.post('/api/recruitment/requisitions').send(base())).status, 403);
    assert.equal((await recruiter.post('/api/recruitment/requisitions').send(base())).status, 403);
    assert.equal((await employee.get('/api/recruitment/requisitions')).status, 403);
    // a Hiring Manager raises requisitions for their own department only (hm is in Operations)
    r = await hm.post('/api/recruitment/requisitions').send(base());
    assert.equal(r.status, 400); assert.ok(r.body.fields.departmentId);
    r = await hm.post('/api/recruitment/requisitions').send({ ...base(), departmentId: String(dept.Operations) });
    assert.equal(r.status, 201); assert.match(r.body.reqId, /^REQ-\d{4}$/); assert.equal(r.body.status, 'draft');
  });

  test('configurable chain: Department Head -> Finance -> HR; nothing publishes until all approve', async () => {
    const id = (await hm.post('/api/recruitment/requisitions').send({ ...base(), departmentId: String(dept.Operations), title: 'Ops Executive' })).body.id;
    const url = `/api/recruitment/requisitions/${id}`;
    assert.equal((await hm.post(`${url}/publish`)).status, 403); // not a publisher
    assert.equal((await admin.post(`${url}/publish`)).status, 409); // draft
    assert.equal((await hm.post(`${url}/submit`)).status, 200);
    let d = (await hm.get(url)).body;
    assert.deepEqual(d.approvals.map((a) => a.stage), ['Department Head', 'Finance', 'HR']);
    assert.equal(d.status, 'pending_approval');
    assert.equal((await hm.put(url).send({ ...base(), departmentId: String(dept.Operations) })).status, 409); // locked while in approval
    assert.equal((await admin.post(`${url}/publish`)).status, 409);

    const [a1, a2, a3] = d.approvals;
    assert.equal((await hr.post(`${url}/approvals/${a2.id}/approve`).send({})).status, 409); // out of order
    assert.equal((await hm.post(`${url}/approvals/${a1.id}/approve`).send({})).status, 403); // nobody approves their own
    assert.equal((await hr.post(`${url}/approvals/${a1.id}/approve`).send({})).status, 403); // Department Head is the Operations head only (HR is not)
    assert.equal((await manager.post(`${url}/approvals/${a1.id}/reject`).send({})).status, 400); // reason needed
    let r = await manager.post(`${url}/approvals/${a1.id}/reject`).send({ comments: 'Budget not in plan' });
    assert.equal(r.body.status, 'rejected');
    assert.equal((await admin.post(`${url}/publish`)).status, 409);

    // fix and resubmit: a fresh chain
    assert.equal((await hm.put(url).send({ ...base(), departmentId: String(dept.Operations), title: 'Ops Executive II' })).status, 200);
    assert.equal((await hm.post(`${url}/submit`)).status, 200);
    d = (await hm.get(url)).body;
    assert.equal(d.approvals.length, 3); assert.ok(d.approvals.every((a) => a.status === 'pending'));
    assert.equal((await manager.post(`${url}/approvals/${d.approvals[0].id}/approve`).send({})).status, 200);
    assert.equal((await admin.post(`${url}/publish`)).status, 409); // still two to go
    assert.equal((await admin.post(`${url}/approvals/${d.approvals[1].id}/approve`).send({})).status, 200);
    assert.equal((await hr.post(`${url}/approvals/${d.approvals[2].id}/approve`).send({})).status, 200);
    assert.equal((await hm.get(url)).body.status, 'approved');
    // tampering: an approval row flipped back makes publish refuse even though the status says approved
    await M.JobApproval.updateOne({ _id: d.approvals[2].id }, { status: 'pending' });
    assert.equal((await recruiter.post(`${url}/publish`)).status, 404); // not assigned to this recruiter
    assert.equal((await admin.post(`${url}/publish`)).status, 409);
    await M.JobApproval.updateOne({ _id: d.approvals[2].id }, { status: 'approved' });
    assert.equal((await admin.post(`${url}/publish`)).status, 200);
    assert.equal((await hm.get(url)).body.status, 'published');
  });

  test('assigned recruiters can publish; unassigned ones cannot even see it; scope for hiring managers', async () => {
    const id = (await admin.post('/api/recruitment/requisitions').send(base())).body.id; // Legal
    const rec = (await User.findOne({ email: 'rec@demohrms.com' }))._id;
    assert.equal((await recruiter.get(`/api/recruitment/requisitions/${id}`)).status, 404);
    assert.equal((await hm.get(`/api/recruitment/requisitions/${id}`)).status, 404); // Operations manager, Legal requisition
    assert.equal((await hm2.get(`/api/recruitment/requisitions/${id}`)).status, 200); // Legal department
    assert.equal((await hr.put(`/api/recruitment/requisitions/${id}/assign`).send({ recruiterIds: [String(rec)] })).status, 200);
    assert.equal((await recruiter.get(`/api/recruitment/requisitions/${id}`)).status, 200);
    const list = (await hm.get('/api/recruitment/requisitions')).body.items;
    assert.ok(list.every((r) => r.department !== 'Legal'), 'Operations hiring manager sees no Legal requisitions');
  });

  test('approval workflow from the existing configuration is honoured', async () => {
    const hrLevel = { sequence: 1, approverType: 'role', role: 'hr_admin' };
    const wf = await admin.post('/api/approval-workflows').send({ name: 'Requisition (one step)', requestType: 'job_requisition', active: true, levels: [hrLevel] });
    assert.equal(wf.status, 201);
    try {
      const id = (await admin.post('/api/recruitment/requisitions').send(base())).body.id;
      await admin.post(`/api/recruitment/requisitions/${id}/submit`);
      assert.deepEqual((await admin.get(`/api/recruitment/requisitions/${id}`)).body.approvals.map((a) => a.stage), ['HR']);
    } finally {
      await admin.put(`/api/approval-workflows/${wf.body.id}`).send({ name: 'Requisition (one step)', requestType: 'job_requisition', active: false, levels: [hrLevel] });
    }
  });
});

describe('career portal', () => {
  let jobId, hiddenId;
  test('only approved and published jobs appear, without internal data', async () => {
    jobId = await publishJob({ title: 'Senior Counsel', workMode: 'remote', skills: ['Litigation'] });
    hiddenId = (await admin.post('/api/recruitment/requisitions').send({ ...base(), title: 'Secret Draft Role' })).body.id;
    const cp = (q = '') => request(app).get('/api/careers/jobs' + q);
    let r = await cp();
    assert.equal(r.status, 200);
    const titles = r.body.items.map((j) => j.title);
    assert.ok(titles.includes('Senior Counsel')); assert.ok(!titles.includes('Secret Draft Role')); assert.ok(!titles.includes('Acme Sales Lead'));
    assert.ok(r.body.items.every((j) => !('salaryMin' in j) && !('salaryMax' in j) && !('createdBy' in j)));
    assert.equal((await request(app).get(`/api/careers/jobs/${hiddenId}`)).status, 404);
    assert.equal((await request(app).get(`/api/careers/jobs/${acmeJob._id}`)).status, 404); // another tenant's job
    assert.deepEqual((await cp('?q=litigation')).body.items.map((j) => j.title), ['Senior Counsel']); // search by keyword (skills)
    assert.deepEqual((await cp('?workMode=remote')).body.items.map((j) => j.title), ['Senior Counsel']);
    assert.equal((await cp('?workMode=onsite')).body.items.length, 0);
    const legal = (await cp(`?departmentId=${dept.Legal}&employmentType=full_time`)).body.items.map((j) => j.title);
    assert.ok(legal.includes('Senior Counsel') && !legal.includes('Ops Executive II'), 'department filter');
    assert.ok(titles.includes('Ops Executive II'));
    assert.equal((await request(app).get('/api/careers/filters')).status, 200);
  });

  test('screening questions: configuration rules, and knockout answers never reach the candidate', async () => {
    const u = `/api/recruitment/requisitions/${jobId}/questions`;
    assert.equal((await hm2.post(u).send({ text: 'x', type: 'yes_no' })).status, 403);
    assert.equal((await recruiter.post(u).send({ text: 'Work authorisation?', type: 'yes_no' })).status, 404); // not assigned
    assert.equal((await admin.post(u).send({ text: 'Notice period?', type: 'text', knockout: true })).status, 400); // text cannot knock out
    assert.equal((await admin.post(u).send({ text: 'Pick', type: 'dropdown', options: ['A'] })).status, 400);
    assert.equal((await admin.post(u).send({ text: 'Are you enrolled with a Bar Council?', type: 'yes_no', knockout: true, knockoutAnswers: ['Yes'] })).status, 201);
    assert.equal((await admin.post(u).send({ text: 'Preferred city', type: 'dropdown', options: ['Kolkata', 'Mumbai'], required: true })).status, 201);
    assert.equal((await admin.post(u).send({ text: 'Anything else?', type: 'text' })).status, 201);
    assert.equal((await admin.put(`/api/recruitment/requisitions/${jobId}/form`).send({ additionalFields: [{ label: 'Current CTC', type: 'number', required: true }] })).status, 200);
    const j = (await request(app).get(`/api/careers/jobs/${jobId}`)).body;
    assert.equal(j.questions.length, 3); assert.ok(j.questions.every((q) => !('knockoutAnswers' in q) && !('knockout' in q)));
    assert.equal(j.additionalFields[0].key, 'current_ctc');
  });

  let alice, aliceApp, q;
  const form = () => ({ name: 'Alice Rao', phone: '+91 98765 43210', location: 'Pune', resume: PDF, education: [{ degree: 'LLB', institution: 'NUJS', year: 2018 }], experience: [{ company: 'Firm A', title: 'Associate', from: '2018-07', to: '2024-01' }],
    answers: { [q[0].id]: 'Yes', [q[1].id]: 'Kolkata' }, additional: { current_ctc: '800000' } });

  test('passwordless access: single-use, expiring, never leaks, and required to apply', async () => {
    q = (await request(app).get(`/api/careers/jobs/${jobId}`)).body.questions;
    assert.equal((await request(app).post(`/api/careers/jobs/${jobId}/apply`).send(form())).status, 401); // no session
    assert.equal((await request(app).post('/api/careers/access').send({ email: 'nonsense' })).status, 400);
    const a = request.agent(app);
    const r = await a.post('/api/careers/signup').send({ name: 'Alice', password: 'Str0ng!Passw0rd', email: 'Alice@Example.com', jobId });
    assert.deepEqual(Object.keys(r.body).sort(), ['message', 'ok']); // same answer whether or not they have applied
    const tok = linkOf('alice@example.com');
    assert.equal((await a.post('/api/careers/access/verify').send({ token: 'wrong' })).status, 400);
    assert.equal((await a.post('/api/careers/access/verify').send({ token: tok })).status, 200);
    assert.equal((await request(app).post('/api/careers/access/verify').send({ token: tok })).status, 400, 'a link works once');
    // an expired link is refused
    await request(app).post('/api/careers/signup').send({ name: 'Late', password: 'Str0ng!Passw0rd', email: 'late@example.com' });
    await M.CandidateAccess.updateMany({ email: 'late@example.com' }, { expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await request(app).post('/api/careers/access/verify').send({ token: linkOf('late@example.com') })).status, 400);
    // tokens are stored hashed
    assert.equal(await M.CandidateAccess.countDocuments({ tokenHash: tok }), 0);
    alice = a;
    // links are rate limited per address: the sixth within the hour sends nothing
    for (let i = 0; i < 7; i++) await request(app).post('/api/careers/signup').send({ name: 'Spam', password: 'Str0ng!Passw0rd', email: 'spam@example.com' });
    assert.equal(mailTo('spam@example.com').length, 5);
  });

  test('sign-up and password login: unverified refused, wrong password generic, locks, link only for known addresses', async () => {
    const PWD = 'Str0ng!Passw0rd', body = { name: 'Dev', password: PWD, email: 'dev@example.com' };
    assert.equal((await request(app).post('/api/careers/signup').send({ ...body, password: 'weak' })).status, 400);
    assert.equal((await request(app).post('/api/careers/signup').send(body)).status, 200);
    assert.equal((await request(app).post('/api/careers/login').send({ email: body.email, password: PWD })).status, 403, 'email not confirmed yet');
    const a = request.agent(app);
    assert.equal((await a.post('/api/careers/access/verify').send({ token: linkOf(body.email) })).status, 200); // confirms and signs in
    assert.equal((await a.get('/api/careers/me')).status, 200);
    const b = request.agent(app);
    assert.equal((await b.post('/api/careers/login').send({ email: body.email, password: PWD })).status, 200);
    assert.equal((await b.get('/api/careers/me')).status, 200);
    assert.equal((await request(app).post('/api/careers/login').send({ email: body.email, password: 'Wrong!Passw0rd' })).status, 401);
    assert.equal((await request(app).post('/api/careers/login').send({ email: 'nobody@example.com', password: PWD })).status, 401);
    assert.equal((await b.put('/api/careers/me/password').send({ password: 'New!Passw0rdXyz' })).status, 200);
    assert.equal((await request(app).post('/api/careers/login').send({ email: body.email, password: 'New!Passw0rdXyz' })).status, 200);
    // a link is sent only to an address that has an account
    await request(app).post('/api/careers/access').send({ email: 'stranger@example.com' });
    assert.equal(mailTo('stranger@example.com').length, 0);
    // the candidate host serves candidate APIs only
    const h = request(app).get('/api/auth/me').set('Host', 'careers.rlc.hrms.theroylegalconsultant.com');
    assert.equal((await h).status, 404);
    assert.equal((await request(app).get('/api/careers/jobs').set('Host', 'careers.rlc.hrms.theroylegalconsultant.com')).status, 200);
  });

  test('applying: validation, knockout flagging, confirmation mail, one application per job', async () => {
    let r = await alice.post(`/api/careers/jobs/${jobId}/apply`).send({ ...form(), name: '', phone: '12', resume: undefined, answers: {}, additional: {} });
    assert.equal(r.status, 400); assert.ok(r.body.fields.name && r.body.fields.phone && r.body.fields.resume && r.body.fields[`q_${q[0].id}`] && r.body.fields.f_current_ctc);
    assert.equal((await alice.post(`/api/careers/jobs/${jobId}/apply`).send({ ...form(), resume: { name: 'x.pdf', data: Buffer.from('MZ not a pdf').toString('base64') } })).status, 400); // judged by bytes
    assert.equal((await alice.post(`/api/careers/jobs/${jobId}/apply`).send({ ...form(), answers: { [q[0].id]: 'Yes', [q[1].id]: 'Delhi' } })).status, 400); // not an option

    sent = [];
    r = await alice.post(`/api/careers/jobs/${jobId}/apply`).send(form());
    assert.equal(r.status, 201); assert.equal(r.body.stage, 'New'); aliceApp = r.body.id;
    const mail = mailTo('alice@example.com');
    assert.equal(mail.length, 1); assert.match(mail[0].subject, /received your application/i); assert.match(mail[0].text, /\/careers\/access\?token=/);
    assert.equal((await alice.post(`/api/careers/jobs/${jobId}/apply`).send(form())).status, 409);

    // a candidate who fails the knockout is flagged, not dropped
    const bob = await candidate('bob@example.com', undefined, jobId);
    r = await bob.post(`/api/careers/jobs/${jobId}/apply`).send({ ...form(), name: 'Bob Das', phone: '99999 11111', answers: { [q[0].id]: 'No', [q[1].id]: 'Mumbai' } });
    assert.equal(r.status, 201);
    const list = (await admin.get(`/api/recruitment/applications?requisitionId=${jobId}`)).body.items;
    assert.equal(list.length, 2);
    const flagged = list.find((x) => x.name === 'Bob Das');
    assert.equal(flagged.knockoutFailed, true); assert.equal(flagged.stage, 'New');
    assert.equal(list.find((x) => x.name === 'Alice Rao').knockoutFailed, false);
    assert.equal((await admin.get('/api/recruitment/applications?flagged=true')).body.total, 1);
    const detail = (await admin.get(`/api/recruitment/applications/${flagged.id}`)).body;
    assert.deepEqual(detail.knockoutReasons, ['Are you enrolled with a Bar Council?']);
    assert.equal(detail.history.length, 1);
    assert.equal(detail.documents.length, 1);
    // the resume downloads for staff
    const dl = await admin.get(`/api/recruitment/documents/${detail.documents[0].id}`);
    assert.equal(dl.status, 200); assert.match(dl.text || dl.body.toString(), /%PDF/);
  });

  test('duplicates: same email reuses the profile; same phone is flagged on both', async () => {
    const second = await publishJob({ title: 'Compliance Analyst' });
    // alice applies again for another job: same profile, two applications
    const r = await alice.post(`/api/careers/jobs/${second}/apply`).send({ name: 'Alice Rao', phone: '9876543210', location: 'Pune', portfolioUrl: 'https://example.com/alice' });
    assert.equal(r.status, 201);
    assert.equal(await M.CandidateProfile.countDocuments({ email: 'alice@example.com' }), 1);
    const cands = (await admin.get('/api/recruitment/candidates?q=alice')).body.items;
    assert.equal(cands.length, 1); assert.equal(cands[0].applications, 2);
    const full = (await admin.get(`/api/recruitment/candidates/${cands[0].id}`)).body;
    assert.equal(full.applications.length, 2);
    // a different email with the same phone number: a new profile, but both are flagged
    const dup = await candidate('alice.r@example.com', undefined, second);
    assert.equal((await dup.post(`/api/careers/jobs/${second}/apply`).send({ name: 'A Rao', phone: '+91-98765-43210', location: 'Pune', portfolioUrl: 'https://example.com/a' })).status, 201);
    const flagged = (await admin.get('/api/recruitment/candidates?duplicates=true')).body.items.map((c) => c.email).sort();
    assert.deepEqual(flagged, ['alice.r@example.com', 'alice@example.com']);
    const d = (await admin.get(`/api/recruitment/candidates/${cands[0].id}`)).body;
    assert.equal(d.possibleDuplicates[0].email, 'alice.r@example.com');
  });

  test('candidate portal: own application only, status, messages, permitted edits', async () => {
    let r = await alice.get('/api/careers/me');
    assert.equal(r.body.applications.length, 2);
    r = await alice.get(`/api/careers/me/applications/${aliceApp}`);
    assert.equal(r.status, 200); assert.equal(r.body.stage, 'New'); assert.equal(r.body.messages.length, 1); assert.equal(r.body.timeline.length, 1);
    assert.ok(!('knockoutFailed' in r.body) && !('knockoutReasons' in r.body), 'staff-only flags are never shown to candidates');
    assert.ok(!JSON.stringify(r.body).includes('secure link?token'), 'stored messages do not keep the live link');

    // another candidate cannot reach it by id, by guessing, or through the list
    const bobApp = (await admin.get('/api/recruitment/applications?q=bob')).body.items[0];
    const bob = await candidate('bob@example.com');
    assert.equal((await bob.get(`/api/careers/me/applications/${aliceApp}`)).status, 404);
    assert.equal((await bob.put(`/api/careers/me/applications/${aliceApp}`).send({ phone: '1111111111' })).status, 404);
    assert.equal((await bob.get('/api/careers/me')).body.applications.every((a) => String(a.id) === String(bobApp.id)), true);
    assert.equal((await request(app).get(`/api/careers/me/applications/${aliceApp}`)).status, 401);
    // after logout the session is dead
    const gone = await candidate('gone@example.com'); await gone.post('/api/careers/access/logout');
    assert.equal((await gone.get('/api/careers/me')).status, 401);

    r = await alice.put(`/api/careers/me/applications/${aliceApp}`).send({ phone: '+91 90000 00001', location: 'Mumbai', email: 'evil@example.com', stage: 'Hired', knockoutFailed: true });
    assert.equal(r.status, 200); assert.equal(r.body.profile.location, 'Mumbai'); assert.equal(r.body.profile.email, 'alice@example.com'); assert.equal(r.body.stage, 'New');
    assert.equal((await alice.put(`/api/careers/me/applications/${aliceApp}`).send({ phone: '1' })).status, 400);
    assert.equal((await alice.put(`/api/careers/me/applications/${aliceApp}`).send({ resume: { name: 'v2.pdf', data: PDF.data } })).body.resume.name, 'v2.pdf');
  });
});

describe('pipeline', () => {
  let jobId, appId, cand;
  test('stage list is seeded; recruiters move candidates; history and mail follow', async () => {
    assert.deepEqual((await admin.get('/api/recruitment/stages')).body.items.map((s) => s.name), ['New', 'Shortlisted', 'Screening', 'Interviewing', 'Offered', 'Hired', 'Rejected']);
    jobId = await publishJob({ title: 'Paralegal' });
    const rec = (await User.findOne({ email: 'rec@demohrms.com' }))._id;
    await hr.put(`/api/recruitment/requisitions/${jobId}/assign`).send({ recruiterIds: [String(rec)] });
    cand = await candidate('carol@example.com', undefined, jobId);
    appId = (await cand.post(`/api/careers/jobs/${jobId}/apply`).send({ name: 'Carol Sen', phone: '9123456780', location: 'Kolkata', portfolioUrl: 'https://example.com/c' })).body.id;

    const url = `/api/recruitment/applications/${appId}/stage`;
    assert.equal((await hm2.post(url).send({ stage: 'Shortlisted' })).status, 403); // hiring managers view, recruiters move
    assert.equal((await employee.post(url).send({ stage: 'Shortlisted' })).status, 403);
    assert.equal((await recruiter.post(url).send({ stage: 'Nowhere' })).status, 400);
    assert.equal((await recruiter.post(url).send({ stage: 'New' })).status, 409);
    sent = [];
    let r = await recruiter.post(url).send({ stage: 'Shortlisted', note: 'Strong profile' });
    assert.equal(r.status, 200); assert.equal(r.body.delivery, 'sent');
    assert.match(mailTo('carol@example.com')[0].text, /moved to: Shortlisted/); assert.match(mailTo('carol@example.com')[0].text, /careers\/access\?token=/);
    // rejection needs a reason, then mails the candidate
    assert.equal((await recruiter.post(url).send({ stage: 'Rejected' })).status, 400);
    sent = [];
    assert.equal((await recruiter.post(url).send({ stage: 'Rejected', note: 'Role filled internally' })).status, 200);
    assert.match(mailTo('carol@example.com')[0].text, /not be moving forward/); assert.ok(!mailTo('carol@example.com')[0].text.includes('filled internally'), 'the internal reason is not sent unless the recruiter chooses');
    // the history records each move with who did it and when
    const d = (await recruiter.get(`/api/recruitment/applications/${appId}`)).body;
    assert.deepEqual(d.history.map((h) => [h.from, h.to]), [[undefined, 'New'], ['New', 'Shortlisted'], ['Shortlisted', 'Rejected']].map(([a, b]) => [a ?? null, b]).map(([a, b]) => [a ?? undefined, b]));
    assert.equal(d.history[1].by, 'rec'); assert.ok(d.history.every((h) => h.at));
    // the candidate sees the status and the messages, but not the internal reason
    const c = (await cand.get(`/api/careers/me/applications/${appId}`)).body;
    assert.equal(c.stage, 'Rejected'); assert.equal(c.messages.length, 3); assert.equal(c.editable, false);
    assert.ok(!JSON.stringify(c).includes('filled internally'));
    assert.equal((await cand.put(`/api/careers/me/applications/${appId}`).send({ phone: '9999999999' })).status, 409);
    // a recruiter may move without mailing
    sent = [];
    assert.equal((await recruiter.post(url).send({ stage: 'New', notifyCandidate: false })).status, 200);
    assert.equal(mailTo('carol@example.com').length, 0);
  });

  test('pipeline board and scope', async () => {
    const b = (await recruiter.get(`/api/recruitment/pipeline?requisitionId=${jobId}`)).body.columns;
    assert.equal(b.length, 7); assert.equal(b.find((c) => c.stage === 'New').total, 1);
    // a recruiter sees only assigned jobs; a hiring manager only their department's
    const all = (await recruiter.get('/api/recruitment/applications')).body;
    assert.ok(all.items.every((a) => String(a.requisitionId) === String(jobId)));
    assert.equal((await hm.get(`/api/recruitment/applications/${appId}`)).status, 404);
    assert.equal((await hm.get(`/api/recruitment/candidates/${(await recruiter.get(`/api/recruitment/applications/${appId}`)).body.candidateId}`)).status, 404);
    assert.equal((await hm.get(`/api/recruitment/pipeline?requisitionId=${jobId}`)).body.columns.reduce((n, c) => n + c.total, 0), 0);
    assert.equal((await manager.get('/api/recruitment/applications')).status, 403);
    assert.equal((await employee.get('/api/recruitment/pipeline')).status, 403);
  });

  test('pipeline moves can be restricted by closing a job form: closed jobs take no new questions', async () => {
    assert.equal((await admin.post(`/api/recruitment/requisitions/${jobId}/close`)).status, 200);
    assert.equal((await admin.post(`/api/recruitment/requisitions/${jobId}/questions`).send({ text: 'Anything', type: 'text' })).status, 409);
    assert.equal((await request(app).get(`/api/careers/jobs/${jobId}`)).status, 404); // closed jobs leave the career page
  });
});

describe('tenant isolation', () => {
  test('another organization sees none of this data, on any route', async () => {
    assert.equal((await acme.get('/api/recruitment/requisitions')).body.items.length, 1); // only its own
    const rlcJobs = (await admin.get('/api/recruitment/requisitions')).body.items;
    assert.ok(rlcJobs.length > 3);
    for (const j of rlcJobs.slice(0, 3)) assert.equal((await acme.get(`/api/recruitment/requisitions/${j.id}`)).status, 404);
    assert.equal((await acme.get('/api/recruitment/applications')).body.total, 0);
    assert.equal((await acme.get('/api/recruitment/candidates')).body.total, 0);
    const appr = (await admin.get('/api/recruitment/applications')).body.items[0];
    assert.equal((await acme.get(`/api/recruitment/applications/${appr.id}`)).status, 404);
    assert.equal((await acme.post(`/api/recruitment/applications/${appr.id}/stage`).send({ stage: 'Shortlisted' })).status, 404);
    // the career page of one tenant never lists another's jobs
    const t = (await request(app).get('/api/careers/jobs').set('Host', ACME)).body.items.map((j) => j.title);
    assert.deepEqual(t, ['Acme Sales Lead']);
    // a candidate session from one organization is useless on another
    const alice = await candidate('alice@example.com');
    const cookie = alice.jar.getCookies({ domain: '127.0.0.1', path: '/api/careers', secure: false, script: false }).toString();
    assert.equal((await request(app).get('/api/careers/me').set('Host', ACME).set('Cookie', cookie)).status, 401);
    // and the same email at both organizations is two unrelated candidates
    const aa = await candidate('alice@example.com', ACME, String(acmeJob._id));
    assert.equal((await aa.get('/api/careers/me')).body.applications.length, 0);
    assert.equal((await aa.post(`/api/careers/jobs/${acmeJob._id}/apply`).send({ name: 'Alice Acme', phone: '9876543210', location: 'Pune', portfolioUrl: 'https://example.com/x' })).status, 201);
    assert.equal(await M.CandidateProfile.countDocuments({ email: 'alice@example.com' }), 2);
    assert.equal((await aa.get('/api/careers/me')).body.applications.length, 1);
    // every collection stamps organizationId
    for (const m of [M.JobRequisition, M.JobApproval, M.ScreeningQuestion, M.CandidateProfile, M.CandidateApplication, M.CandidateDocument, M.ApplicationStageHistory, M.PipelineStage])
      assert.equal(await m.countDocuments({ organizationId: { $exists: false } }), 0, m.modelName);
  });
});
