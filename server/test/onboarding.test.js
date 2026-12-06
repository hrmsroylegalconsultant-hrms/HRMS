// Recruitment Phase 3: onboarding gate, configurable forms, document centre, HR verification, policies, tasks, welcome guide, dashboard, sensitive data, isolation.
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
const X = require('../interviewModels');
const O = require('../onboardingModels');
const { Employee, Master, User, Organization, AuditLog } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ACME = 'acme.hrms.theroylegalconsultant.com';
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); assert.equal((await a.post('/api/auth/login').send({ email, password: pw })).status, 200); return a; };
const PDF = (t = 'x') => ({ name: 'doc.pdf', data: Buffer.from(`%PDF-1.4 ${t}`).toString('base64') });
const PAN = 'ABCDE1234F', AADHAAR = '234567890123', ACCOUNT = '123456789012';

let sent = [];
const mailTo = (to) => sent.filter((m) => m.to === to);
const linkOf = (to) => /token=([\w-]+)/.exec(mailTo(to).at(-1).text)[1];
const candidate = async (email, host) => {
  const a = request.agent(app); if (host) a.set('Host', host);
  assert.equal((await a.post('/api/careers/signup').send({ email, name: 'Test Candidate', password: 'Str0ng!Passw0rd' })).status, 200);
  assert.equal((await a.post('/api/careers/access/verify').send({ token: linkOf(email) })).status, 200);
  return a;
};

let admin, hr, rec, mgr, emp, hm, acme, org, deptLegal, deptOps, locA, locB, jobId, jobOps, mgrUser, empUser, recUser, mgrEmp;
const joinOn = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
const day = (d) => new Date(d).toISOString().slice(0, 10);
let hour = 24, past = 0;
const nextHour = () => { const d = new Date(Date.now() + hour++ * 3600e3); d.setMinutes(0, 0, 0); return d; };

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([...Object.values(M), ...Object.values(X), ...Object.values(O)].filter((m) => m.init).map((m) => m.init()));
  org = await Organization.findOne({ code: 'RLC' });
  const masters = await Master.find({ organizationId: org._id }).lean();
  const pick = (kind, name) => masters.find((m) => m.kind === kind && (!name || m.name === name))._id;
  deptLegal = pick('department', 'Legal'); deptOps = pick('department', 'Operations'); locA = pick('location', 'Kolkata (HQ)'); locB = pick('location', 'Mumbai');
  const mk = async (email, role) => User.create({ organizationId: org._id, email, name: email.split('@')[0], role, passwordHash: await bcrypt.hash(PW, 4) });
  recUser = await mk('rec@demohrms.com', 'recruiter'); await mk('hm@demohrms.com', 'hiring_manager');
  [admin, hr, mgr, emp] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  [rec, hm] = await Promise.all(['rec', 'hm'].map((n) => as(`${n}@demohrms.com`)));
  [mgrUser, empUser] = await Promise.all([User.findOne({ email: 'manager@demohrms.com' }), User.findOne({ email: 'employee@demohrms.com' })]);
  mgrEmp = await Employee.findById(mgrUser.employeeId);
  S.setMailer(async (m) => { sent.push(m); });
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'hr@acme.test', name: 'Acme HR', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('hr@acme.test', ACME, 'Acme@12345');

  // one published Legal job (Kolkata) whose reporting manager is the manager login, and one Operations job (Mumbai)
  const mkJob = async (departmentId, locationId, title) => {
    const c = await admin.post('/api/recruitment/requisitions').send({ title, departmentId: String(departmentId), locationId: String(locationId), vacancies: 5, employmentType: 'full_time', workMode: 'hybrid', description: 'Do the work well.', hiringReason: 'new_role', salaryMin: 500000, salaryMax: 900000, reportingManagerId: String(mgrEmp._id) });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const id = c.body.id;
    await admin.post(`/api/recruitment/requisitions/${id}/submit`);
    for (let i = 0; i < 3; i++) { const d = (await admin.get(`/api/recruitment/requisitions/${id}`)).body.approvals.find((a) => a.status === 'pending'); await admin.post(`/api/recruitment/requisitions/${id}/approvals/${d.id}/approve`).send({}); }
    assert.equal((await admin.post(`/api/recruitment/requisitions/${id}/publish`)).status, 200);
    return id;
  };
  jobId = await mkJob(deptLegal, locA, 'Associate Counsel');
  jobOps = await mkJob(deptOps, locB, 'Operations Executive');
});
after(async () => { S.setMailer(null); await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

// ---------- building joiners ----------
let n = 0;
const apply = async (job, email) => {
  const c = await candidate(email);
  const r = await c.post(`/api/careers/jobs/${job}/apply`).send({ name: `Joiner ${++n}`, phone: `97000000${String(n).padStart(2, '0')}`, location: 'Kolkata', portfolioUrl: 'https://example.com/p' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { c, email, appId: r.body.id };
};
// The real route: interview, feedback, selection, offer, approvals, dispatch, signature
const realJoiner = async (email, { acceptNow = true } = {}) => {
  const a = await apply(jobId, email);
  const round = (await admin.post('/api/interviews/rounds').send({ requisitionId: jobId, name: `Round ${n}`, type: 'hr', defaultInterviewerIds: [String(mgrUser._id)] })).body.id;
  const s = (await admin.post('/api/interviews/schedules').send({ applicationId: a.appId, roundId: round, start: nextHour().toISOString(), platform: 'other_link', meetingLink: 'https://meet.example.com/x' })).body;
  const start = new Date(Date.now() - (50 + past++) * 3600e3);
  await X.InterviewSchedule.updateOne({ _id: s.id }, { start, end: new Date(+start + 45 * 60000) }); await X.InterviewerAssignment.updateMany({ scheduleId: s.id }, { start, end: new Date(+start + 45 * 60000) });
  assert.equal((await mgr.post(`/api/interviews/schedules/${s.id}/feedback`).send({ ratings: { technical: 4, communication: 4, problem_solving: 4, culture: 4 }, recommendation: 'hire' })).status, 201);
  assert.equal((await admin.post(`/api/interviews/applications/${a.appId}/decision`).send({ decision: 'select' })).status, 200);
  const tpl = (await admin.get('/api/offers/templates')).body.items[0]._id;
  const o = await admin.post('/api/offers').send({ applicationId: a.appId, templateId: tpl, joiningDate: joinOn(30), fixedPay: 600000, variablePay: 50000 });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  await admin.post(`/api/offers/${o.body.id}/submit`);
  for (;;) { const d = (await admin.get(`/api/offers/${o.body.id}`)).body; const p = d.approvals.find((x) => x.version === d.version && x.status === 'pending'); if (!p) break; await admin.post(`/api/offers/${o.body.id}/approvals/${p.id}/approve`).send({}); }
  assert.equal((await admin.post(`/api/offers/${o.body.id}/send`)).status, 200);
  if (acceptNow) assert.equal((await a.c.post(`/api/careers/me/offers/${o.body.id}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'Joiner Name' })).status, 200);
  return { ...a, offerId: o.body.id };
};
// A shortcut for the many other joiners the dashboard needs: the accepted, signed offer is written directly
const quickJoiner = async (email, { job = jobOps, department = deptOps, days = 10, location = locB } = {}) => {
  const a = await apply(job, email);
  const app = await M.CandidateApplication.findById(a.appId);
  const offer = await X.OfferRecord.create({ organizationId: org._id, applicationId: app._id, candidateId: app.candidateId, requisitionId: job, templateBody: 'x', templateSubject: 'x', status: 'accepted', sentAt: new Date(), decidedAt: new Date(), totalPay: 1, budget: {},
    details: { candidateName: 'Q', email, jobTitle: 'Operations Executive', joiningDate: joinOn(days), fixedPay: 1 } });
  await X.OfferSignature.create({ organizationId: org._id, offerId: offer._id, version: 1, candidateId: app.candidateId, candidateName: 'Q', email, method: 'typed', typedName: 'Q' });
  return { ...a, offerId: offer._id };
};
const hub = (c) => c.get('/api/careers/me/onboarding');
const OB = '/api/careers/me/onboarding';
const caseOf = async (appId) => O.OnboardingCase.findOne({ applicationId: appId });
const tinyDay = (iso) => new Date(iso).toISOString().slice(0, 10);

let A; // the main joiner, created through the real flow
describe('access gate', () => {
  test('onboarding is closed until the offer is accepted and signed', async () => {
    // a task owner must exist before the joiner so the tasks are assigned to them at acceptance
    const templates = (await admin.get('/api/onboarding/task-templates')).body.items;
    for (const t of templates.filter((x) => x.ownerType === 'it' || x.ownerType === 'facilities')) {
      const r = await hr.put(`/api/onboarding/task-templates/${t._id}`).send({ ...t, assigneeUserIds: [String(empUser._id)] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const early = await realJoiner('early@example.com', { acceptNow: false });
    assert.equal((await hub(early.c)).status, 403); // offer sent, not accepted
    assert.equal((await request(app).get(OB)).status, 401);
    const nobody = await candidate('nobody@example.com');
    assert.equal((await hub(nobody)).status, 403); // never applied
    assert.equal(await O.OnboardingCase.countDocuments({ applicationId: early.appId }), 0);
    // a declined offer does not open it either
    await X.OfferRecord.updateOne({ _id: early.offerId }, { status: 'declined' });
    assert.equal((await hub(early.c)).status, 403);
    // an "accepted" offer with no signature does not either
    await X.OfferRecord.updateOne({ _id: early.offerId }, { status: 'accepted' });
    assert.equal((await hub(early.c)).status, 403);

    sent = [];
    A = await realJoiner('anita@example.com'); // real flow: acceptance starts onboarding
    const c = await caseOf(A.appId);
    assert.ok(c, 'case created at acceptance');
    assert.ok(mailTo(A.email).some((m) => /Start your onboarding/.test(m.subject)));
    const r = await hub(A.c);
    assert.equal(r.status, 200);
    assert.equal(r.body.offer.status, 'accepted'); assert.ok(r.body.offer.signedAt); assert.ok(r.body.offer.signedBy);
    assert.equal(day(r.body.joiningDate), joinOn(30));
    assert.equal(r.body.forms.length, 3); assert.equal(r.body.documents.length, 6);
    assert.equal(r.body.progress.percent, 0); assert.equal(r.body.verification, 'not_started');
    assert.equal(r.body.firstDay, null);
  });

  test('tasks are generated at acceptance, assigned, and dated from the joining date', async () => {
    const c = await caseOf(A.appId);
    const tasks = await O.OnboardingTask.find({ caseId: c._id }).lean();
    assert.equal(tasks.length, 9);
    const by = Object.fromEntries(tasks.map((t) => [t.key, t]));
    assert.equal(day(by.it_laptop.dueDate), day(new Date(new Date(joinOn(30)).getTime() - 5 * 864e5)));
    assert.equal(day(by.fac_desk.dueDate), day(new Date(new Date(joinOn(30)).getTime() - 2 * 864e5)));
    assert.deepEqual(by.it_laptop.assigneeUserIds.map(String), [String(empUser._id)]);
    assert.deepEqual(by.mgr_buddy.assigneeUserIds.map(String), [String(mgrUser._id)], 'the reporting manager is resolved per joiner');
    assert.deepEqual(by.hr_verify.assigneeUserIds, []);
    assert.deepEqual(by.it_access.dependsOn.map(String), [String(by.it_email._id)]);
    // idempotent: opening the hub again does not create another case or more tasks
    await hub(A.c);
    assert.equal(await O.OnboardingCase.countDocuments({ applicationId: A.appId }), 1); assert.equal(await O.OnboardingTask.countDocuments({ caseId: c._id }), 9);
  });
});

describe('forms', () => {
  let forms, bank, personal;
  test('forms come from configuration; HR can add one and assign it to a joiner', async () => {
    forms = (await hub(A.c)).body.forms;
    assert.deepEqual(forms.map((f) => f.name).sort(), ['Bank & Statutory Details', 'Personal & Family Details', 'Previous Employment']);
    bank = forms.find((f) => f.name.startsWith('Bank')); personal = forms.find((f) => f.name.startsWith('Personal'));
    const detail = (await A.c.get(`${OB}/forms/${bank.id}`)).body;
    assert.ok(detail.sections.length && JSON.stringify(detail.sections).includes('"sensitive":"pan"'));
    // a new form, built by HR with a dropdown, a radio and a checkbox
    assert.equal((await rec.post('/api/onboarding/forms').send({})).status, 403);
    assert.equal((await hr.post('/api/onboarding/forms').send({ name: 'x', sections: [{ title: 'a', fields: [{ label: 'Pick', type: 'select', options: ['only'] }] }] })).status, 400);
    const f = await hr.post('/api/onboarding/forms').send({ name: 'T-shirt & Dietary', autoAssign: false, sections: [{ title: 'Welcome kit', fields: [{ label: 'T-shirt size', type: 'select', options: ['S', 'M', 'L'], required: true }, { label: 'Diet', type: 'radio', options: ['Veg', 'Non-veg'] }, { label: 'Parking needed', type: 'checkbox' }] }] });
    assert.equal(f.status, 201);
    assert.equal((await hr.post(`/api/onboarding/cases/${(await caseOf(A.appId))._id}/forms`).send({ formIds: [f.body._id] })).status, 200);
    const h = (await hub(A.c)).body;
    assert.equal(h.forms.length, 4);
    // editing the form later does not alter what a joiner was already given
    await hr.put(`/api/onboarding/forms/${f.body._id}`).send({ ...f.body, sections: [{ title: 'Changed', fields: [{ label: 'Something else', type: 'text' }] }] });
    const given = (await A.c.get(`${OB}/forms/${h.forms.find((x) => x.name.startsWith('T-shirt')).id}`)).body;
    assert.equal(given.sections[0].title, 'Welcome kit');
    const kit = given;
    assert.equal((await A.c.put(`${OB}/forms/${kit.id}`).send({ data: { t_shirt_size: 'XXL' } })).status, 400);
    assert.equal((await A.c.put(`${OB}/forms/${kit.id}`).send({ data: { t_shirt_size: 'M', diet: 'Veg', parking_needed: true } })).status, 200);
    assert.equal((await A.c.post(`${OB}/forms/${kit.id}/submit`).send({})).body.status, 'submitted');
  });

  test('save and resume; sensitive values are validated, encrypted and masked', async () => {
    const url = `${OB}/forms/${bank.id}`;
    let r = await A.c.put(url).send({ data: { pan: 'BAD', aadhaar: '123', account_number: '12' } });
    assert.equal(r.status, 400); assert.ok(r.body.fields.pan && r.body.fields.aadhaar && r.body.fields.account_number);
    r = await A.c.put(url).send({ data: { account_holder: 'Anita Rao', bank_name: 'SBI', account_number: ACCOUNT, pan: PAN.toLowerCase() } }); // a partial draft is fine
    assert.equal(r.status, 200); assert.equal(r.body.status, 'pending'); assert.ok(r.body.savedAt);
    // "resume later": the saved values come back, sensitive ones masked
    const back = (await A.c.get(url)).body;
    assert.equal(back.values.account_holder, 'Anita Rao'); assert.equal(back.values.account_number, 'XXXX9012'); assert.equal(back.values.pan, 'XXXXX1234X');
    assert.ok(!JSON.stringify(back).includes(ACCOUNT) && !JSON.stringify(back).includes(PAN));
    // stored encrypted
    const raw = await O.OnboardingSubmission.findById(bank.id).lean();
    assert.ok(!JSON.stringify(raw).includes(ACCOUNT) && !JSON.stringify(raw).includes(PAN)); assert.ok(raw.sensitive.pan && raw.sensitive.account_number);
    // sending the masked text back keeps the stored value
    assert.equal((await A.c.put(url).send({ data: { pan: back.values.pan, aadhaar: AADHAAR, ifsc: 'SBIN0001234', pf_member: 'No' } })).status, 200);
    // submit enforces required fields
    r = await A.c.post(`${url}/submit`).send({ data: { account_holder: '' } }); // clearing a required field is refused on submit
    assert.equal(r.status, 400); assert.ok(r.body.fields.account_holder); assert.equal(r.body.fields.pan, undefined); assert.equal(r.body.fields.uan, undefined);
    r = await A.c.post(`${url}/submit`).send({ data: { account_holder: 'Anita Rao' } });
    assert.equal(r.status, 200); assert.equal(r.body.status, 'submitted');
    assert.equal((await A.c.put(url).send({ data: { bank_name: 'HDFC' } })).status, 409); // locked once submitted
    assert.equal((await A.c.post(`${url}/submit`).send({})).status, 409);
  });

  test('repeating groups (family, emergency contacts) and dates are validated', async () => {
    const url = `${OB}/forms/${personal.id}`;
    let r = await A.c.post(`${url}/submit`).send({ data: { dob: 'not a date' } });
    assert.equal(r.status, 400); assert.ok(r.body.fields.dob && r.body.fields.current_address && r.body.fields.emergency);
    r = await A.c.put(url).send({ data: { emergency: [{ name: 'Ravi', relationship: 'Brother', phone: '12' }] } });
    assert.equal(r.status, 400); assert.ok(r.body.fields['emergency.0.phone']);
    r = await A.c.post(`${url}/submit`).send({ data: { dob: '1994-05-17', blood_group: 'O+', marital_status: 'Single', current_address: '12 Park Street', same_address: true, family: [{ name: 'Sita', relationship: 'Mother', dependent: true }, {}],
      emergency: [{ name: 'Ravi', relationship: 'Brother', phone: '9876543210' }] } });
    assert.equal(r.status, 200);
    const saved = (await A.c.get(url)).body.values;
    assert.equal(saved.family.length, 1); assert.equal(saved.dob, '1994-05-17'); assert.equal(saved.same_address, true);
  });
});

describe('documents', () => {
  let ident, payslips;
  test('upload, validation, replacement with version history', async () => {
    const docs = (await hub(A.c)).body.documents;
    ident = docs.find((d) => d.slotKey === 'identity_proof'); payslips = docs.find((d) => d.slotKey === 'previous_payslips');
    assert.equal(ident.status, 'pending');
    assert.equal((await A.c.post(`${OB}/documents/${ident.id}`).send({ file: { name: 'x.exe', data: Buffer.from('MZ binary').toString('base64') } })).status, 400);
    assert.equal((await A.c.post(`${OB}/documents/${ident.id}`).send({ file: { name: 'x.pdf', data: '' } })).status, 400);
    assert.equal((await A.c.post(`${OB}/documents/${ident.id}`).send({ file: { name: 'big.pdf', data: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(5.5 * 1024 * 1024)]).toString('base64') } })).status, 400);
    let r = await A.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('v1') });
    assert.equal(r.status, 201); assert.equal(r.body.status, 'submitted'); assert.equal(r.body.version, 1);
    r = await A.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('v2') });
    assert.equal(r.body.version, 2); assert.equal(r.body.history.length, 2); assert.equal(r.body.current.name, 'doc.pdf');
    // both files are kept
    const d = await O.OnboardingDocument.findById(ident.id).lean();
    assert.equal(d.versions.length, 2); assert.notEqual(d.versions[0].key, d.versions[1].key);
    const old = await A.c.get(`${OB}/documents/${ident.id}/download?version=1`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.match(old.body.toString(), /v1/);
  });

  test('HR review: remarks required, the candidate is told, and only that document can be re-uploaded', async () => {
    const c = await caseOf(A.appId);
    await A.c.post(`${OB}/documents/${payslips.id}`).send({ file: PDF('pay') });
    const rev = (id, body) => hr.post(`/api/onboarding/cases/${c._id}/documents/${id}/review`).send(body);
    assert.equal((await rev(ident.id, { action: 'needs_correction' })).status, 400);
    assert.equal((await rev(ident.id, { action: 'bogus' })).status, 400);
    assert.equal((await hr.post(`/api/onboarding/cases/${c._id}/documents/${(await hub(A.c)).body.documents.find((d) => d.slotKey === 'address_proof').id}/review`).send({ action: 'verified' })).status, 409); // nothing uploaded yet
    assert.equal((await rec.post(`/api/onboarding/cases/${c._id}/documents/${ident.id}/review`).send({ action: 'verified' })).status, 403);
    sent = [];
    assert.equal((await rev(payslips.id, { action: 'verified' })).status, 200);
    assert.equal((await rev(ident.id, { action: 'needs_correction', remarks: 'The photo is blurry. Please scan again.' })).status, 200);
    const mail = mailTo(A.email);
    assert.equal(mail.length, 1); assert.match(mail[0].subject, /Action needed: Identity proof/); assert.match(mail[0].text, /photo is blurry/); assert.match(mail[0].text, /this document only/);
    const h = (await hub(A.c)).body;
    assert.equal(h.verification, 'action_required'); assert.equal(h.pending.corrections, 1);
    assert.equal(h.documents.find((d) => d.id === ident.id).remarks, 'The photo is blurry. Please scan again.');
    // verified documents are locked; the flagged one can be replaced
    assert.equal((await A.c.post(`${OB}/documents/${payslips.id}`).send({ file: PDF('other') })).status, 409);
    let r = await A.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('v3') });
    assert.equal(r.status, 201); assert.equal(r.body.version, 3); assert.equal(r.body.status, 'submitted');
    // history keeps what was said about the earlier version
    const d = (await hr.get(`/api/onboarding/cases/${c._id}`)).body.documents.find((x) => x.id === ident.id);
    assert.deepEqual(d.versions.map((v) => v.status), ['submitted', 'needs_correction', 'submitted']);
    assert.equal(d.versions[1].remarks, 'The photo is blurry. Please scan again.'); assert.equal(d.versions[1].reviewedByName, 'Priya Menon');
    // under review, then rejected
    assert.equal((await rev(ident.id, { action: 'under_review' })).status, 200);
    assert.equal((await A.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('mid') })).status, 409); // under review: wait for HR
    sent = [];
    assert.equal((await rev(ident.id, { action: 'rejected', remarks: 'Expired document' })).status, 200);
    assert.match(mailTo(A.email)[0].text, /could not accept it/);
    assert.equal((await A.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('v4') })).body.version, 4);
    assert.equal((await rev(ident.id, { action: 'verified' })).status, 200);
    const log = (await hr.get(`/api/onboarding/cases/${c._id}`)).body.verificationLog.filter((l) => l.itemName === 'Identity proof').map((l) => l.action);
    assert.deepEqual(log, ['needs_correction', 'under_review', 'rejected', 'verified']);
  });

  test('document access: own files only, and downloads are audited', async () => {
    const c = await caseOf(A.appId);
    const B = await quickJoiner('bella@example.com');
    const hubB = (await hub(B.c)).body;
    assert.equal(hubB.documents.length, 6);
    assert.equal((await B.c.get(`${OB}/documents/${ident.id}/download`)).status, 404, "another candidate cannot fetch Anita's file");
    assert.equal((await B.c.post(`${OB}/documents/${ident.id}`).send({ file: PDF('evil') })).status, 404);
    assert.equal((await B.c.get(`${OB}/forms/${(await hub(A.c)).body.forms[0].id}`)).status, 404);
    assert.equal((await B.c.put(`${OB}/forms/${(await hub(A.c)).body.forms[0].id}`).send({ data: { dob: '2000-01-01' } })).status, 404);
    // HR download works and is logged; recruiters and managers cannot
    const dl = await hr.get(`/api/onboarding/cases/${c._id}/documents/${ident.id}/download`).buffer(true).parse((res, cb) => { const ch = []; res.on('data', (x) => ch.push(x)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    assert.equal(dl.status, 200); assert.match(dl.body.toString(), /v4/);
    assert.equal((await rec.get(`/api/onboarding/cases/${c._id}/documents/${ident.id}/download`)).status, 403);
    assert.equal((await mgr.get(`/api/onboarding/cases/${c._id}/documents/${ident.id}/download`)).status, 403);
    assert.ok(await AuditLog.exists({ action: 'Onboarding Document Downloaded', detail: /Identity proof v4/, userName: 'Priya Menon' }));
    await A.c.get(`${OB}/documents/${ident.id}/download`).buffer(true).parse((res, cb) => { res.on('data', () => {}); res.on('end', () => cb(null, '')); });
    assert.ok(await AuditLog.exists({ action: 'Onboarding Document Downloaded', userName: /^Candidate anita@example.com/ }));
  });
});

describe('sensitive data and HR verification', () => {
  test('forms are reviewed by HR; values are masked everywhere and revealed only to HR Admin / Super Admin, with an audit trail', async () => {
    const c = await caseOf(A.appId);
    const detail = (await hr.get(`/api/onboarding/cases/${c._id}`)).body;
    const bank = detail.forms.find((f) => f.name.startsWith('Bank'));
    assert.equal(bank.values.pan, 'XXXXX1234X'); assert.equal(bank.values.aadhaar, 'XXXX XXXX 0123'); assert.equal(bank.values.account_number, 'XXXX9012');
    assert.ok(!JSON.stringify(detail).includes(PAN) && !JSON.stringify(detail).includes(AADHAAR) && !JSON.stringify(detail).includes(ACCOUNT));
    assert.deepEqual(bank.sensitiveKeys.sort(), ['aadhaar', 'account_number', 'pan']);
    // recruiters get statuses only: no values, no file names, no email address
    const r = await rec.get(`/api/onboarding/cases/${c._id}`);
    assert.equal(r.status, 200); assert.equal(r.body.redacted, true);
    assert.ok(!JSON.stringify(r.body).includes('Anita Rao') && !JSON.stringify(r.body).includes('1994-05-17') && !JSON.stringify(r.body).includes('doc.pdf') && !JSON.stringify(r.body).includes('anita@example.com'));
    assert.ok(r.body.forms.every((f) => !('values' in f) && !('sections' in f)));
    // reveal
    const url = `/api/onboarding/cases/${c._id}/submissions/${bank.id}/reveal`;
    for (const who of [rec, mgr, emp, hm]) assert.equal((await who.get(url)).status, 403);
    assert.equal((await A.c.get(url)).status, 401); // a candidate session is not a staff login
    const before = await AuditLog.countDocuments({ action: 'Onboarding Sensitive Data Viewed' });
    const rv = await hr.get(url);
    assert.equal(rv.status, 200); assert.deepEqual(rv.body.values, { account_number: ACCOUNT, pan: PAN, aadhaar: AADHAAR });
    assert.equal(await AuditLog.countDocuments({ action: 'Onboarding Sensitive Data Viewed' }), before + 1);
    assert.equal((await admin.get(url)).status, 200);
    // review the forms
    const rev = (id, body) => hr.post(`/api/onboarding/cases/${c._id}/submissions/${id}/review`).send(body);
    sent = [];
    assert.equal((await rev(bank.id, { action: 'needs_correction' })).status, 400);
    assert.equal((await rev(bank.id, { action: 'needs_correction', remarks: 'IFSC does not match the bank' })).status, 200);
    assert.match(mailTo(A.email)[0].text, /IFSC does not match/); assert.match(mailTo(A.email)[0].text, /update this form/);
    // the candidate may edit and resubmit only the flagged form
    const h = (await hub(A.c)).body;
    assert.equal(h.forms.find((f) => f.id === bank.id).editable, true); assert.equal(h.forms.find((f) => f.name.startsWith('Personal')).editable, false);
    assert.equal((await A.c.put(`${OB}/forms/${bank.id}`).send({ data: { ifsc: 'SBIN0000001' } })).status, 200);
    assert.equal((await A.c.post(`${OB}/forms/${bank.id}/submit`).send({})).status, 200);
    for (const f of detail.forms.filter((x) => !x.name.startsWith('Previous') && !x.name.startsWith('T-shirt'))) assert.equal((await rev(f.id, { action: 'verified' })).status, 200);
    assert.equal((await rev(bank.id, { action: 'verified' })).status, 200);
  });
});

describe('policies', () => {
  let handbook, legalOnly;
  test('HR publishes policies; candidates see the ones that apply and acknowledge them', async () => {
    assert.equal((await rec.post('/api/onboarding/policies').send({ name: 'Handbook', body: 'text' })).status, 403);
    assert.equal((await hr.post('/api/onboarding/policies').send({ name: 'Handbook' })).status, 400); // needs a file or text
    handbook = (await hr.post('/api/onboarding/policies').send({ name: 'Employee Handbook', description: 'How we work', file: PDF('handbook') })).body;
    legalOnly = (await hr.post('/api/onboarding/policies').send({ name: 'Legal Privilege Policy', body: 'Keep client matters confidential.', departmentIds: [String(deptOps)] })).body; // Operations only
    assert.equal(handbook.version, 1);
    assert.equal((await hr.post('/api/onboarding/policies').send({ name: 'Employee Handbook', body: 'dup' })).status, 400);
    const h = (await hub(A.c)).body; // Anita is in Legal
    assert.deepEqual(h.policies.map((p) => p.name), ['Employee Handbook']);
    assert.equal(h.pending.policies, 1);
    assert.equal((await A.c.post(`${OB}/policies/${legalOnly.id}/acknowledge`).send({ agree: true })).status, 404);
    assert.equal((await A.c.get(`${OB}/policies/${legalOnly.id}/file`)).status, 404);
    const f = await A.c.get(`${OB}/policies/${handbook.id}/file`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(f.status, 200); assert.match(f.body.toString(), /handbook/);
    assert.equal((await A.c.post(`${OB}/policies/${handbook.id}/acknowledge`).send({})).status, 400);
    assert.equal((await A.c.post(`${OB}/policies/${handbook.id}/acknowledge`).send({ agree: true })).status, 200);
    assert.equal((await A.c.post(`${OB}/policies/${handbook.id}/acknowledge`).send({ agree: true })).status, 200); // harmless twice
    const ack = await O.OnboardingAcknowledgement.find({ policyId: handbook.id });
    assert.equal(ack.length, 1); assert.equal(ack[0].version, 1); assert.equal(ack[0].email, A.email); assert.ok(ack[0].candidateName); assert.ok(ack[0].acknowledgedAt); assert.equal(ack[0].accepted, true);
    assert.equal((await hub(A.c)).body.pending.policies, 0);
  });

  test('a revised policy needs a fresh acknowledgement; the earlier one stays on record', async () => {
    const r = await hr.post(`/api/onboarding/policies/${handbook.id}/revise`).send({ body: 'Updated rules.', description: 'v2' });
    assert.equal(r.status, 201); assert.equal(r.body.version, 2);
    assert.equal((await hr.post(`/api/onboarding/policies/${handbook.id}/revise`).send({ body: 'again' })).status, 409); // only the current version
    const h = (await hub(A.c)).body;
    assert.equal(h.policies.length, 1); assert.equal(h.policies[0].version, 2); assert.equal(h.policies[0].acknowledged, false); assert.equal(h.pending.policies, 1);
    assert.equal((await A.c.post(`${OB}/policies/${r.body.id}/acknowledge`).send({ agree: true })).status, 200);
    const all = await O.OnboardingAcknowledgement.find({ candidateId: (await caseOf(A.appId)).candidateId }).sort({ version: 1 });
    assert.deepEqual(all.map((a) => a.version), [1, 2]);
    const detail = (await hr.get(`/api/onboarding/cases/${(await caseOf(A.appId))._id}`)).body;
    assert.equal(detail.acknowledgements.length, 2);
  });
});

describe('tasks and welcome guide', () => {
  test('assignees act on their tasks, dependencies are enforced, HR can act on any', async () => {
    const c = await caseOf(A.appId);
    const tasks = await O.OnboardingTask.find({ caseId: c._id });
    const t = Object.fromEntries(tasks.map((x) => [x.key, x]));
    assert.equal((await emp.get('/api/onboarding/my-tasks')).body.items.filter((x) => String(x.caseId) === String(c._id)).length, 6); // IT + facilities
    assert.equal((await mgr.get('/api/onboarding/my-tasks')).body.items.filter((x) => String(x.caseId) === String(c._id)).length, 2);
    assert.equal((await rec.get('/api/onboarding/my-tasks')).body.items.length, 0);
    let r = await emp.post(`/api/onboarding/tasks/${t.it_access._id}/complete`).send({});
    assert.equal(r.status, 409); assert.match(r.body.error, /Create company email/);
    assert.equal((await emp.post(`/api/onboarding/tasks/${t.it_email._id}/complete`).send({ notes: 'ravi@firm' })).status, 200);
    assert.equal((await emp.post(`/api/onboarding/tasks/${t.it_access._id}/complete`).send({})).status, 200);
    assert.equal((await emp.post(`/api/onboarding/tasks/${t.it_access._id}/complete`).send({})).status, 409);
    assert.equal((await emp.post(`/api/onboarding/tasks/${t.mgr_buddy._id}/complete`).send({})).status, 404); // not theirs
    assert.equal((await rec.post(`/api/onboarding/tasks/${t.it_laptop._id}/complete`).send({})).status, 404);
    assert.equal((await mgr.post(`/api/onboarding/tasks/${t.mgr_schedule._id}/complete`).send({})).status, 409); // buddy first
    assert.equal((await mgr.post(`/api/onboarding/tasks/${t.mgr_buddy._id}/complete`).send({})).status, 200);
    assert.equal((await mgr.post(`/api/onboarding/tasks/${t.mgr_schedule._id}/complete`).send({})).status, 200);
    assert.equal((await hr.post(`/api/onboarding/tasks/${t.hr_verify._id}/complete`).send({})).status, 200);
    assert.equal((await emp.post(`/api/onboarding/tasks/${t.hr_verify._id}/reopen`).send({})).status, 403);
    assert.equal((await hr.post(`/api/onboarding/tasks/${t.hr_verify._id}/reopen`).send({})).status, 200);
    const d = (await hr.get(`/api/onboarding/cases/${c._id}`)).body;
    assert.equal(d.counts.openTasks, 5);
    assert.equal(d.tasks.find((x) => x.title === 'Create company email').completedByName, empUser.name);
  });

  test('changing the joining date moves open tasks; configurable templates', async () => {
    const c = await caseOf(A.appId);
    const newDate = joinOn(40);
    assert.equal((await rec.put(`/api/onboarding/cases/${c._id}`).send({ joiningDate: newDate })).status, 403);
    assert.equal((await hr.put(`/api/onboarding/cases/${c._id}`).send({ joiningDate: 'nope' })).status, 400);
    assert.equal((await hr.put(`/api/onboarding/cases/${c._id}`).send({ joiningDate: newDate })).status, 200);
    const open = await O.OnboardingTask.findOne({ caseId: c._id, key: 'fac_badge' });
    assert.equal(day(open.dueDate), day(new Date(new Date(newDate).getTime() - 3 * 864e5)));
    const done = await O.OnboardingTask.findOne({ caseId: c._id, key: 'it_email' });
    assert.equal(day(done.dueDate), day(new Date(new Date(joinOn(30)).getTime() - 3 * 864e5)), 'completed tasks keep their date');
    // a new template for another department, with a dependency
    assert.equal((await hr.post('/api/onboarding/task-templates').send({ name: 'Order business cards', ownerType: 'other', dueOffsetDays: -4 })).status, 400); // department needed
    const t = await hr.post('/api/onboarding/task-templates').send({ name: 'Order business cards', ownerType: 'other', ownerLabel: 'Marketing', dueOffsetDays: -4, dependsOn: ['fac_badge'] });
    assert.equal(t.status, 201);
    assert.equal((await hr.post('/api/onboarding/task-templates').send({ name: 'Bad', ownerType: 'it', dependsOn: ['ghost'] })).status, 400);
    const J = await quickJoiner('carla@example.com', { days: 20 });
    await hub(J.c);
    const jc = await caseOf(J.appId);
    const tasks = await O.OnboardingTask.find({ caseId: jc._id });
    assert.equal(tasks.length, 10);
    const cards = tasks.find((x) => x.title === 'Order business cards');
    assert.equal(day(cards.dueDate), day(new Date(new Date(joinOn(20)).getTime() - 4 * 864e5))); assert.equal(cards.ownerLabel, 'Marketing');
    assert.deepEqual(cards.dependsOn.map(String), [String(tasks.find((x) => x.key === 'fac_badge')._id)]);
  });

  test('welcome guide: hidden until HR publishes it', async () => {
    const c = await caseOf(A.appId);
    const guide = { reportingTime: '9:30 AM', officeAddress: '12 Park Street, Kolkata', mapUrl: 'https://maps.example.com/office', workMode: 'Onsite for the first week', dressCode: 'Business casual', schedule: [{ time: '9:30', activity: 'Welcome and badge' }, { time: '11:00', activity: 'IT setup' }, { time: '', activity: '' }],
      hrContact: { name: 'Priya', email: 'hr@demohrms.com', phone: '9000000001' }, buddy: { name: 'Vikram' }, reportingManager: { name: 'Arjun' }, notes: 'Bring originals of your documents.' };
    assert.equal((await rec.put(`/api/onboarding/cases/${c._id}/guide`).send(guide)).status, 403);
    assert.equal((await hr.put(`/api/onboarding/cases/${c._id}/guide`).send({ ...guide, mapUrl: 'javascript:alert(1)' })).status, 400);
    assert.equal((await hr.put(`/api/onboarding/cases/${c._id}/guide`).send(guide)).status, 200);
    assert.equal((await hub(A.c)).body.firstDay, null, 'a saved draft is not shown');
    sent = [];
    assert.equal((await hr.put(`/api/onboarding/cases/${c._id}/guide`).send({ ...guide, published: true })).status, 200);
    const f = (await hub(A.c)).body.firstDay;
    assert.equal(f.reportingTime, '9:30 AM'); assert.equal(f.schedule.length, 2); assert.equal(f.buddy.name, 'Vikram'); assert.equal(f.mapUrl, 'https://maps.example.com/office'); assert.equal(f.hrContact.email, 'hr@demohrms.com');
    assert.match(mailTo(A.email)[0].subject, /first-day guide/);
  });
});

describe('dashboard', () => {
  test('filters, counts and joining readiness', async () => {
    await quickJoiner('dev@example.com', { days: 5, job: jobId, department: deptLegal, location: locA });
    const all = (await hr.get('/api/onboarding/dashboard')).body;
    assert.ok(all.items.length >= 4);
    assert.deepEqual(all.items.map((r) => r.daysToJoin), [...all.items.map((r) => r.daysToJoin)].sort((a, b) => a - b), 'ordered by joining date');
    const anita = all.items.find((r) => r.candidate && r.job === 'Associate Counsel' && r.percent > 0);
    assert.ok(anita);
    assert.equal(anita.ready, false); assert.ok(anita.openTasks > 0);
    assert.ok(all.summary.upcoming >= 2); assert.ok(all.summary.pendingForms >= 1); assert.ok(all.summary.incompleteTasks >= 1);
    const ops = (await hr.get(`/api/onboarding/dashboard?departmentId=${deptOps}`)).body.items;
    assert.ok(ops.length >= 1 && ops.every((r) => String(r.departmentId) === String(deptOps)));
    const mum = (await hr.get(`/api/onboarding/dashboard?locationId=${locB}`)).body.items;
    assert.ok(mum.every((r) => String(r.locationId) === String(locB)));
    const soon = (await hr.get(`/api/onboarding/dashboard?from=${joinOn(0)}&to=${joinOn(12)}`)).body.items;
    assert.ok(soon.length >= 1 && soon.every((r) => r.daysToJoin <= 12));
    assert.ok((await hr.get('/api/onboarding/dashboard?status=not_started')).body.items.every((r) => r.status === 'not_started'));
    assert.equal((await hr.get('/api/onboarding/dashboard?departmentId=junk')).body.items.length, 0);
    assert.equal((await rec.get('/api/onboarding/dashboard')).status, 200); // recruiters may see progress
    for (const who of [mgr, emp, hm]) assert.equal((await who.get('/api/onboarding/dashboard')).status, 403);

    // finish everything for Anita: she becomes ready
    const c = await caseOf(A.appId);
    const detail = (await hr.get(`/api/onboarding/cases/${c._id}`)).body;
    for (const f of detail.forms) {
      if (f.name.startsWith('Previous') || f.name.startsWith('T-shirt')) {
        const sub = await O.OnboardingSubmission.findById(f.id);
        if (sub.status === 'pending') { await A.c.put(`${OB}/forms/${f.id}`).send({ data: {} }); const r = await A.c.post(`${OB}/forms/${f.id}/submit`).send({}); assert.ok([200, 409].includes(r.status)); }
        if ((await O.OnboardingSubmission.findById(f.id)).status === 'submitted') assert.equal((await hr.post(`/api/onboarding/cases/${c._id}/submissions/${f.id}/review`).send({ action: 'verified' })).status, 200);
      }
    }
    for (const d of detail.documents.filter((x) => x.required && x.status === 'pending')) {
      assert.equal((await A.c.post(`${OB}/documents/${d.id}`).send({ file: PDF(d.label) })).status, 201);
      assert.equal((await hr.post(`/api/onboarding/cases/${c._id}/documents/${d.id}/review`).send({ action: 'verified' })).status, 200);
    }
    let mid = (await hr.get(`/api/onboarding/cases/${c._id}`)).body;
    assert.equal(mid.ready, false, 'tasks still open');
    for (const t of mid.tasks.filter((x) => x.status === 'pending')) { const r = await hr.post(`/api/onboarding/tasks/${t.id}/complete`).send({}); assert.ok([200, 409].includes(r.status)); }
    for (const t of (await hr.get(`/api/onboarding/cases/${c._id}`)).body.tasks.filter((x) => x.status === 'pending')) assert.equal((await hr.post(`/api/onboarding/tasks/${t.id}/complete`).send({})).status, 200);
    mid = (await hr.get(`/api/onboarding/cases/${c._id}`)).body;
    assert.equal(mid.ready, true); assert.equal(mid.status, 'ready'); assert.equal(mid.readyPercent, 100); assert.equal(mid.verification, 'verified');
    const h = (await hub(A.c)).body;
    assert.equal(h.progress.percent, 100); assert.equal(h.verification, 'verified');
    assert.ok((await hr.get('/api/onboarding/dashboard?status=ready')).body.items.some((r) => r.id === String(c._id) || String(r.id) === String(c._id)));
  });
});

describe('tenant isolation', () => {
  test('another organization reaches none of the onboarding data', async () => {
    const c = await caseOf(A.appId);
    const form = (await O.OnboardingSubmission.findOne({ caseId: c._id }))._id;
    const doc = (await O.OnboardingDocument.findOne({ caseId: c._id }))._id;
    assert.deepEqual((await acme.get('/api/onboarding/dashboard')).body.items, []);
    for (const path of [`cases/${c._id}`, `cases/${c._id}/documents/${doc}/download`, `cases/${c._id}/submissions/${form}/reveal`, `policies/${(await O.OnboardingPolicy.findOne())._id}/file`]) assert.equal((await acme.get(`/api/onboarding/${path}`)).status, 404, path);
    assert.equal((await acme.post(`/api/onboarding/cases/${c._id}/documents/${doc}/review`).send({ action: 'verified' })).status, 404);
    assert.equal((await acme.put(`/api/onboarding/cases/${c._id}`).send({ joiningDate: joinOn(5) })).status, 404);
    const task = await O.OnboardingTask.findOne({ caseId: c._id });
    assert.equal((await acme.post(`/api/onboarding/tasks/${task._id}/complete`).send({})).status, 404);
    // Acme has its own defaults and none of RLC's policies
    assert.equal((await acme.get('/api/onboarding/policies')).body.items.length, 0);
    assert.equal((await acme.get('/api/onboarding/forms')).body.items.length, 4);
    // a candidate session from one organization is useless on the other
    const cs = await candidate('anita@example.com');
    const cookie = cs.jar.getCookies({ domain: '127.0.0.1', path: '/api/careers', secure: false, script: false }).toString();
    assert.equal((await request(app).get(OB).set('Host', ACME).set('Cookie', cookie)).status, 401);
    for (const m of Object.values(O).filter((x) => x.modelName)) assert.equal(await m.countDocuments({ organizationId: { $exists: false } }), 0, m.modelName);
  });
});
