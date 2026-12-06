// Recruitment Phase 4: configuration centre (forms, templates, pipelines, e-mails, task templates), candidate document upload policy, Day-1 conversion.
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
const K = require('../configModels');
const { Employee, Master, User, Organization, AuditLog, PreviousEmployment, EmployeeDocument, CtcAssignment } = require('../models');
const { decrypt } = require('../crypto');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ACME = 'acme.hrms.theroylegalconsultant.com';
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); assert.equal((await a.post('/api/auth/login').send({ email, password: pw })).status, 200); return a; };
const PDF = (t = 'x', pad = 0) => ({ name: 'doc.pdf', data: Buffer.from(`%PDF-1.4 ${t}${' '.repeat(pad)}`).toString('base64') });
const PNG = { name: 'scan.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64') };

let sent = [];
const mailTo = (to) => sent.filter((m) => m.to === to);
const linkOf = (to) => /token=([\w-]+)/.exec(mailTo(to).at(-1).text)[1];
const candidate = async (email) => {
  const a = request.agent(app);
  assert.equal((await a.post('/api/careers/signup').send({ email, name: 'Test Candidate', password: 'Str0ng!Passw0rd' })).status, 200);
  assert.equal((await a.post('/api/careers/access/verify').send({ token: linkOf(email) })).status, 200);
  return a;
};

let admin, hr, rec, mgr, emp, acme, org, deptLegal, deptOps, locA, locB, jobLegal, jobOps, mgrUser, empUser;
const joinOn = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
const HC = '/api/hiring-config', OB = '/api/careers/me/onboarding';

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([...Object.values(M), ...Object.values(X), ...Object.values(O), ...Object.values(K)].filter((m) => m.init).map((m) => m.init()));
  org = await Organization.findOne({ code: 'RLC' });
  const masters = await Master.find({ organizationId: org._id }).lean();
  const pick = (kind, name) => masters.find((m) => m.kind === kind && m.name === name)._id;
  deptLegal = pick('department', 'Legal'); deptOps = pick('department', 'Operations'); locA = pick('location', 'Kolkata (HQ)'); locB = pick('location', 'Mumbai');
  const mk = async (email, role) => User.create({ organizationId: org._id, email, name: email.split('@')[0], role, passwordHash: await bcrypt.hash(PW, 4) });
  await mk('rec@demohrms.com', 'recruiter');
  [admin, hr, mgr, emp, rec] = await Promise.all(['admin', 'hr', 'manager', 'employee', 'rec'].map((n) => as(`${n}@demohrms.com`)));
  [mgrUser, empUser] = await Promise.all([User.findOne({ email: 'manager@demohrms.com' }), User.findOne({ email: 'employee@demohrms.com' })]);
  S.setMailer(async (m) => { sent.push(m); });
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'hr@acme.test', name: 'Acme HR', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('hr@acme.test', ACME, 'Acme@12345');
  jobLegal = await mkJob(deptLegal, locA, 'Associate Counsel', 3);
  jobOps = await mkJob(deptOps, locB, 'Operations Executive', 5);
});
after(async () => { S.setMailer(null); await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

async function mkJob(departmentId, locationId, title, vacancies) {
  const c = await admin.post('/api/recruitment/requisitions').send({ title, departmentId: String(departmentId), locationId: String(locationId), vacancies, employmentType: 'full_time', workMode: 'hybrid', description: 'Role description for the position', hiringReason: 'new_role', salaryMin: 100000, salaryMax: 2000000 });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const id = c.body.id;
  await admin.post(`/api/recruitment/requisitions/${id}/submit`);
  for (let i = 0; i < 3; i++) { const d = (await admin.get(`/api/recruitment/requisitions/${id}`)).body.approvals.find((a) => a.status === 'pending'); await admin.post(`/api/recruitment/requisitions/${id}/approvals/${d.id}/approve`).send({}); }
  assert.equal((await admin.post(`/api/recruitment/requisitions/${id}/publish`)).status, 200);
  return id;
}

// ---------- building joiners ----------
let n = 0;
const apply = async (job, email, extra = {}) => {
  const c = await candidate(email);
  const r = await c.post(`/api/careers/jobs/${job}/apply`).send({ name: `Joiner Person${++n}`, phone: `97000001${String(n).padStart(2, '0')}`, location: 'Kolkata', portfolioUrl: 'https://example.com/p', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { c, email, appId: r.body.id, n };
};
// An accepted, signed offer written directly (the interview and offer flow is covered by earlier phases)
const joiner = async (email, { job = jobLegal, days = 0, fixed = 600000, variable = 60000 } = {}) => {
  const a = await apply(job, email);
  const ap = await M.CandidateApplication.findById(a.appId);
  const offer = await X.OfferRecord.create({ organizationId: org._id, applicationId: ap._id, candidateId: ap.candidateId, requisitionId: job, templateBody: 'x', templateSubject: 'x', status: 'accepted', sentAt: new Date(), decidedAt: new Date(), totalPay: fixed + variable,
    details: { candidateName: 'Q', email, jobTitle: 'Role', joiningDate: joinOn(days), fixedPay: fixed, variablePay: variable } });
  await X.OfferSignature.create({ organizationId: org._id, offerId: offer._id, version: 1, candidateId: ap.candidateId, candidateName: 'Q', email, method: 'typed', typedName: 'Q' });
  const hub = await a.c.get(OB); // opens the case
  assert.equal(hub.status, 200, JSON.stringify(hub.body));
  const c = await O.OnboardingCase.findOne({ applicationId: a.appId });
  return { ...a, offerId: offer._id, caseId: c._id, hub: hub.body };
};
const DATA = (name, k) => ({
  'Personal & Family Details': { dob: '1995-05-05', gender: 'Female', marital_status: 'Single', current_address: '12 Park Street', same_address: true, emergency: [{ name: 'Ravi', relationship: 'Father', phone: '9876543210' }] },
  'Bank & Statutory Details': { account_holder: 'Joiner', bank_name: 'SBI', account_number: `1234567${10000 + k}`, ifsc: 'SBIN0001234', pan: `ABCDE${1000 + k}F`, aadhaar: `2345${10000000 + k}`, uan: `9876${10000000 + k}`, pf_member: 'No' },
  'Previous Employment': { employer: 'Acme Ltd', designation: 'Clerk', from: '2019-01-01', last_working_day: '2022-12-31', last_ctc: 300000, history: [{ employer: 'Old Co', designation: 'Intern', from: '2018-01-01', to: '2018-12-31', salary: 100000 }] },
}[name]);
// Everything the candidate and HR have to do before someone can be marked as joined
const finish = async (j, { skip = [] } = {}) => {
  const hubNow = (await j.c.get(OB)).body, base = `/api/onboarding/cases/${j.caseId}`;
  for (const f of hubNow.forms) {
    if (skip.includes('forms')) break;
    const r = await j.c.post(`${OB}/forms/${f.id}/submit`).send({ data: DATA(f.name, j.n) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (!skip.includes('verify')) assert.equal((await hr.post(`${base}/submissions/${f.id}/review`).send({ action: 'verified' })).status, 200);
  }
  for (const d of hubNow.documents.filter((x) => x.required && x.status === 'pending')) {
    if (skip.includes('docs')) break;
    assert.equal((await j.c.post(`${OB}/documents/${d.id}`).send({ file: PDF(d.label) })).status, 201);
    assert.equal((await hr.post(`${base}/documents/${d.id}/review`).send({ action: 'verified' })).status, 200);
  }
  if (!skip.includes('policies')) for (const p of hubNow.policies) await j.c.post(`${OB}/policies/${p.id}/acknowledge`).send({ agree: true });
  if (!skip.includes('tasks')) for (const t of (await hr.get(base)).body.tasks.filter((x) => x.status === 'pending' && x.ownerType === 'hr')) await hr.post(`/api/onboarding/tasks/${t.id}/complete`).send({});
};
const join = (who, j, body = {}) => who.post(`/api/conversion/cases/${j.caseId}/join`).send({ officialEmail: `${j.email.split('@')[0]}@rlc.test`, ...body });

describe('access', () => {
  test('only HR Admin and Super Admin reach the configuration centre', async () => {
    for (const who of [rec, mgr, emp]) { assert.equal((await who.get(`${HC}/settings`)).status, 403); assert.equal((await who.put(`${HC}/settings`).send({ candidateDocumentUpload: false })).status, 403); }
    for (const who of [hr, admin]) assert.equal((await who.get(`${HC}/settings`)).status, 200);
    assert.equal((await request(app).get(`${HC}/settings`)).status, 401);
    assert.equal((await rec.post('/api/conversion/cases/000000000000000000000000/join').send({})).status, 403);
  });
});

describe('candidate document upload policy', () => {
  let J, docs;
  const doc = (label) => docs.find((d) => d.label.startsWith(label));
  const cats = async () => Object.fromEntries((await hr.get(`${HC}/document-categories`)).body.items.map((c) => [c.key, c]));
  const putCat = (c, patch) => hr.put(`${HC}/document-categories/${c.id}`).send({ ...c, ...patch });

  test('the nine categories exist with their rules, and the portal shows them with mandatory flags', async () => {
    const c = await cats();
    assert.deepEqual(Object.keys(c).sort(), ['aadhaar', 'address_proof', 'bank', 'education', 'experience', 'other', 'pan', 'payslips', 'relieving_letter']);
    J = await joiner('docs@example.com');
    docs = J.hub.documents;
    assert.equal(J.hub.uploads.enabled, true);
    assert.equal(docs.length, 6);
    assert.equal(doc('Identity').required, true); assert.equal(doc('Relieving').required, false);
    assert.ok(docs.every((d) => d.upload.allowed && d.upload.formats.includes('pdf') && d.upload.maxMb === 5));
  });

  test('a category switched off is hidden, refused by the server, and a custom category can be added', async () => {
    const c = await cats();
    assert.equal((await putCat(c.experience, { uploadEnabled: false })).status, 200);
    const h = (await J.c.get(OB)).body;
    assert.ok(!h.documents.some((d) => d.label.startsWith('Experience')), 'hidden from the portal');
    const slot = await O.OnboardingDocument.findOne({ caseId: J.caseId, slotKey: 'experience_letters' });
    const r = await J.c.post(`${OB}/documents/${slot._id}`).send({ file: PDF() });
    assert.equal(r.status, 403); assert.match(r.body.error, /not enabled/);
    assert.equal((await O.OnboardingDocument.findById(slot._id)).version, 0);
    assert.equal((await putCat(c.experience, { uploadEnabled: true })).status, 200);
    const custom = await hr.post(`${HC}/document-categories`).send({ label: 'Driving Licence', maxSizeMb: 2, formats: ['pdf', 'jpg'] });
    assert.equal(custom.status, 201); assert.equal(custom.body.custom, true);
    assert.equal((await hr.post(`${HC}/document-categories`).send({ label: 'Driving Licence' })).status, 400, 'duplicate name');
    assert.equal((await rec.put(`${HC}/document-categories/${c.pan.id}`).send({ uploadEnabled: false })).status, 403);
  });

  test('file formats and maximum size are enforced server-side', async () => {
    const c = await cats();
    assert.equal((await putCat(c.address_proof, { formats: ['pdf'] })).status, 200);
    const addr = doc('Address');
    let r = await J.c.post(`${OB}/documents/${addr.id}`).send({ file: PNG });
    assert.equal(r.status, 400); assert.match(r.body.fields.file, /PDF/);
    assert.equal((await putCat(c.education, { maxSizeMb: 0.1 })).status, 200);
    r = await J.c.post(`${OB}/documents/${doc('Educational').id}`).send({ file: PDF('big', 300000) });
    assert.equal(r.status, 400); assert.match(r.body.fields.file, /0\.1 MB/);
    assert.equal((await putCat(c.education, { maxSizeMb: 9 })).status, 400, 'above the platform limit');
    assert.equal((await putCat(c.education, { formats: ['exe'] })).status, 400);
    assert.equal((await J.c.post(`${OB}/documents/${doc('Educational').id}`).send({ file: PDF('small') })).status, 201);
    assert.equal((await putCat(c.education, { maxSizeMb: 5 })).status, 200); assert.equal((await putCat(c.address_proof, { formats: ['pdf', 'png', 'jpg', 'webp', 'docx'] })).status, 200);
  });

  test('re-upload of a rejected document needs the replacement switch', async () => {
    const c = await cats(), idDoc = doc('Identity');
    assert.equal((await J.c.post(`${OB}/documents/${idDoc.id}`).send({ file: PDF('v1') })).status, 201);
    assert.equal((await hr.post(`/api/onboarding/cases/${J.caseId}/documents/${idDoc.id}/review`).send({ action: 'rejected', remarks: 'Blurry' })).status, 200);
    assert.equal((await putCat(c.aadhaar, { replacement: false })).status, 200);
    let r = await J.c.post(`${OB}/documents/${idDoc.id}`).send({ file: PDF('v2') });
    assert.equal(r.status, 403); assert.match(r.body.error, /Replacing/);
    const view = (await J.c.get(OB)).body.documents.find((d) => d.id === idDoc.id);
    assert.equal(view.upload.allowed, false); assert.equal(view.version, 1);
    assert.equal((await putCat(c.aadhaar, { replacement: true })).status, 200);
    r = await J.c.post(`${OB}/documents/${idDoc.id}`).send({ file: PDF('v2') });
    assert.equal(r.status, 201); assert.equal(r.body.version, 2);
    assert.equal(r.body.history.length, 2, 'the rejected version stays on record');
  });

  test('several files are accepted only where HR allows them', async () => {
    const c = await cats(), pay = doc('Previous');
    assert.equal((await J.c.post(`${OB}/documents/${pay.id}`).send({ file: PDF('p1') })).status, 201);
    assert.equal((await J.c.post(`${OB}/documents/${pay.id}`).send({ file: PDF('p2'), append: true })).status, 403);
    assert.equal((await putCat(c.payslips, { multiple: true })).status, 200);
    const r = await J.c.post(`${OB}/documents/${pay.id}`).send({ file: PDF('p2'), append: true });
    assert.equal(r.status, 201); assert.equal(r.body.files.length, 2);
    assert.equal((await J.c.post(`${OB}/documents/${doc('Relieving').id}`).send({ file: PDF('x'), append: true })).status, 403, 'nothing to add to');
  });

  test('the master switch blocks uploads and replacements, keeps every document, and is audited', async () => {
    const before = await O.OnboardingDocument.find({ caseId: J.caseId, version: { $gt: 0 } }).lean();
    assert.ok(before.length >= 3);
    assert.equal((await rec.put(`${HC}/settings`).send({ candidateDocumentUpload: false })).status, 403);
    assert.equal((await hr.put(`${HC}/settings`).send({ candidateDocumentUpload: false })).status, 200);
    const h = (await J.c.get(OB)).body;
    assert.equal(h.uploads.enabled, false); assert.match(h.uploads.message, /turned off/);
    assert.ok(h.documents.every((d) => d.upload.allowed === false), 'every control is off');
    assert.equal(h.documents.length, 6, 'uploaded and empty slots stay visible, read-only');
    const fresh = await O.OnboardingDocument.findOne({ caseId: J.caseId, slotKey: 'relieving_letter' });
    let r = await J.c.post(`${OB}/documents/${fresh._id}`).send({ file: PDF() });
    assert.equal(r.status, 403); assert.match(r.body.error, /turned off/);
    const idDoc = await O.OnboardingDocument.findOne({ caseId: J.caseId, slotKey: 'identity_proof' });
    await O.OnboardingDocument.updateOne({ _id: idDoc._id }, { status: 'rejected' });
    r = await J.c.post(`${OB}/documents/${idDoc._id}`).send({ file: PDF('replace') });
    assert.equal(r.status, 403, 'a rejected document cannot be replaced either');
    // earlier uploads are untouched and HR can still open them
    const after = await O.OnboardingDocument.find({ caseId: J.caseId, version: { $gt: 0 } }).lean();
    assert.deepEqual(after.map((d) => [String(d._id), d.versions.length]).sort(), before.map((d) => [String(d._id), d.versions.length]).sort());
    assert.equal((await hr.get(`/api/onboarding/cases/${J.caseId}/documents/${idDoc._id}/download`)).status, 200);
    assert.equal((await J.c.get(`${OB}/documents/${idDoc._id}/download`)).status, 200);
    const hist = (await hr.get(`${HC}/history?area=Document upload`)).body.items;
    assert.ok(hist.some((x) => /disabled/.test(x.action) && x.byName && x.before.candidateDocumentUpload === true && x.after.candidateDocumentUpload === false));
    assert.ok(await AuditLog.exists({ action: 'Config: Candidate document upload disabled' }));
    assert.equal((await hr.put(`${HC}/settings`).send({ candidateDocumentUpload: true })).status, 200);
    assert.equal((await J.c.post(`${OB}/documents/${idDoc._id}`).send({ file: PDF('replace') })).status, 201);
  });

  test('category changes are audited and mandatory flags reach joiners already onboarding', async () => {
    const c = await cats();
    assert.equal((await putCat(c.relieving_letter, { mandatory: true })).status, 200);
    assert.equal((await O.OnboardingDocument.findOne({ caseId: J.caseId, slotKey: 'relieving_letter' })).required, true);
    assert.equal((await putCat(c.relieving_letter, { mandatory: false })).status, 200);
    assert.ok((await hr.get(`${HC}/history?area=Document category`)).body.items.some((x) => x.action === 'Upload rules changed' && x.refName === 'Relieving Letter'));
  });
});

describe('forms, templates and versions', () => {
  const form = { kind: 'application_form', name: 'Legal application', content: { fields: [
    { label: 'Bar council number', type: 'text', required: true, rules: { pattern: '^BC\\d{4}$', patternMessage: 'Format BC1234' } },
    { label: 'Notice period (days)', type: 'number', required: true, rules: { min: 0, max: 90 } },
    { label: 'Are you currently employed', key: 'employed', type: 'radio', options: ['Yes', 'No'], required: true },
    { label: 'Current employer', type: 'text', required: true, showIf: { field: 'employed', op: 'eq', value: 'Yes' } },
    { label: 'Skills', type: 'multiselect', options: ['Contracts', 'Litigation'] }] } };
  let tpl;

  test('building a form validates the definition', async () => {
    const bad = (content) => hr.post(`${HC}/templates`).send({ ...form, name: 'x1', content });
    assert.equal((await bad({ fields: [] })).status, 400);
    assert.equal((await bad({ fields: [{ label: 'Pick', type: 'select', options: ['a'] }] })).status, 400);
    assert.equal((await bad({ fields: [{ label: 'A', type: 'text', showIf: { field: 'missing', value: 'x' } }] })).status, 400);
    assert.equal((await bad({ fields: [{ label: 'A', type: 'text', rules: { pattern: '(a+)+' } }] })).status, 400, 'nested quantifier refused');
    assert.equal((await bad({ fields: [{ label: 'A', type: 'text' }, { label: 'a', type: 'text' }] })).status, 400, 'duplicate keys');
    assert.equal((await rec.post(`${HC}/templates`).send(form)).status, 403);
    tpl = await hr.post(`${HC}/templates`).send(form);
    assert.equal(tpl.status, 201, JSON.stringify(tpl.body)); assert.equal(tpl.body.status, 'draft');
    tpl = tpl.body;
  });

  test('preview shows conditional fields and rule errors without saving anything', async () => {
    let r = await hr.post(`${HC}/templates/${tpl.id}/preview`).send({ answers: { employed: 'No', bar_council_number: 'XX', notice_period_days: 120 } });
    assert.equal(r.status, 200);
    assert.ok(!r.body.visible.includes('current_employer'));
    assert.equal(r.body.errors.f_bar_council_number, 'Format BC1234'); assert.match(r.body.errors.f_notice_period_days, /at most 90/);
    r = await hr.post(`${HC}/templates/${tpl.id}/preview`).send({ answers: { employed: 'Yes' } });
    assert.ok(r.body.visible.includes('current_employer')); assert.ok(r.body.errors.f_current_employer);
    assert.equal((await hr.post(`${HC}/forms/preview`).send({ fields: form.content.fields, answers: { employed: 'No' } })).status, 200);
  });

  test('a draft is not used; publishing makes version 1 live on the job and in applications', async () => {
    const jobBefore = (await request(app).get(`/api/careers/jobs/${jobLegal}`)).body;
    assert.equal(jobBefore.applicationForm, null);
    const r = await hr.post(`${HC}/templates/${tpl.id}/publish`);
    assert.equal(r.status, 200); assert.equal(r.body.publishedVersion, 1); assert.equal(r.body.status, 'published');
    const live = (await request(app).get(`/api/careers/jobs/${jobLegal}`)).body.applicationForm;
    assert.equal(live.version, 1); assert.equal(live.fields.length, 5);
    assert.equal((await request(app).get(`/api/careers/jobs/${jobOps}`)).body.applicationForm.version, 1, 'a template with no department applies to all');
  });

  test('applications are validated against the published version and keep it', async () => {
    const c = await candidate('form1@example.com');
    const post = (body) => c.post(`/api/careers/jobs/${jobLegal}/apply`).send({ name: 'Form Person', phone: '9811111111', location: 'Kolkata', portfolioUrl: 'https://example.com', ...body });
    let r = await post({ formAnswers: { employed: 'Yes', bar_council_number: 'bad', notice_period_days: 30 } });
    assert.equal(r.status, 400); assert.ok(r.body.fields.f_bar_council_number && r.body.fields.f_current_employer);
    r = await post({ formAnswers: { employed: 'No', bar_council_number: 'BC1234', notice_period_days: 30, current_employer: 'ignored' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const a1 = await M.CandidateApplication.findById(r.body.id).lean();
    assert.equal(a1.formResponse.version, 1); assert.equal(a1.formResponse.answers.bar_council_number, 'BC1234'); assert.equal(a1.formResponse.answers.current_employer, undefined, 'a hidden field is not stored');
  });

  test('editing a published template changes nothing live until it is published again; old submissions keep their version', async () => {
    const fields = [...form.content.fields, { label: 'Languages', type: 'text', required: true }];
    let r = await hr.put(`${HC}/templates/${tpl.id}`).send({ name: 'Legal application', content: { fields } });
    assert.equal(r.status, 200); assert.equal(r.body.dirty, true); assert.equal(r.body.status, 'published');
    assert.equal((await request(app).get(`/api/careers/jobs/${jobLegal}`)).body.applicationForm.fields.length, 5, 'live version unchanged');
    r = await hr.post(`${HC}/templates/${tpl.id}/publish`);
    assert.equal(r.body.publishedVersion, 2); assert.equal(r.body.dirty, false);
    assert.equal((await request(app).get(`/api/careers/jobs/${jobLegal}`)).body.applicationForm.fields.length, 6);
    const old = await M.CandidateApplication.findOne({ 'formResponse.key': 'legal_application' }).lean();
    assert.equal(old.formResponse.version, 1); assert.equal(old.formResponse.fields.length, 5, 'the submitted form is the version it was filled in');
    const d = (await hr.get(`${HC}/templates/${tpl.id}`)).body;
    assert.deepEqual(d.versions.map((v) => v.version), [2, 1]);
    assert.equal((await hr.get(`${HC}/templates/${tpl.id}/versions/1`)).body.content.fields.length, 5);
    assert.ok((await hr.get(`${HC}/history?area=Templates`)).body.items.some((x) => /published/.test(x.action) && x.refName === 'Legal application v2'));
  });

  test('two live forms cannot claim the same department; deactivating takes a form off the job but keeps its versions', async () => {
    const second = (await hr.post(`${HC}/templates`).send({ ...form, name: 'Another form' })).body;
    assert.equal((await hr.post(`${HC}/templates/${second.id}/publish`)).status, 409);
    const dept = (await hr.post(`${HC}/templates`).send({ ...form, name: 'Ops form', departmentIds: [String(deptOps)] })).body;
    assert.equal((await hr.post(`${HC}/templates/${dept.id}/publish`)).status, 200, 'a department form is separate from the all-departments one');
    assert.equal((await request(app).get(`/api/careers/jobs/${jobOps}`)).body.applicationForm.key, 'ops_form');
    assert.equal((await hr.post(`${HC}/templates/${tpl.id}/deactivate`)).status, 200);
    assert.equal((await request(app).get(`/api/careers/jobs/${jobLegal}`)).body.applicationForm, null);
    assert.equal((await hr.get(`${HC}/templates/${tpl.id}/versions/2`)).status, 200);
    assert.equal((await hr.post(`${HC}/templates/${tpl.id}/activate`)).status, 200);
    for (const id of [tpl.id, dept.id]) assert.equal((await hr.post(`${HC}/templates/${id}/deactivate`)).status, 200); // the rest of the suite applies without a form
  });

  test('onboarding forms take conditions and rules too, and each change is a kept version', async () => {
    const f = await hr.post('/api/onboarding/forms').send({ name: 'Conditional kit', autoAssign: false, sections: [{ title: 'Kit', fields: [
      { label: 'Needs parking', type: 'radio', options: ['Yes', 'No'] }, { label: 'Vehicle number', type: 'text', required: true, showIf: { field: 'needs_parking', op: 'eq', value: 'Yes' }, rules: { maxLength: 10 } }] }] });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    assert.equal((await hr.post('/api/onboarding/forms').send({ name: 'Bad cond', sections: [{ title: 'x', fields: [{ label: 'A', type: 'text', showIf: { field: 'nothing', value: '1' } }] }] })).status, 400);
    assert.equal((await hr.put(`/api/onboarding/forms/${f.body._id}`).send({ ...f.body, description: 'v2' })).status, 200);
    const v = (await hr.get(`${HC}/versions?kind=onboarding_form&key=${f.body._id}`)).body.items;
    assert.deepEqual(v.map((x) => x.version), [2, 1]);
    const J = await joiner('cond@example.com');
    assert.equal((await hr.post(`/api/onboarding/cases/${J.caseId}/forms`).send({ formIds: [f.body._id] })).status, 200);
    const sub = (await J.c.get(OB)).body.forms.find((x) => x.name === 'Conditional kit');
    assert.equal((await J.c.post(`${OB}/forms/${sub.id}/submit`).send({ data: { needs_parking: 'No' } })).status, 200, 'hidden and not required');
  });
});

describe('e-mail and offer templates', () => {
  let t;
  test('placeholders are validated before publishing', async () => {
    t = (await hr.post(`${HC}/templates`).send({ kind: 'email', subtype: 'application_confirmation', name: 'Thanks', content: { subject: 'Thanks {{candidateName}} for {{jobTitle}}', body: 'Dear {{candidateName}},\n\nWe got your application for {{jobTitle}} in {{department}} at {{organizationName}}. {{bogus}}' } })).body;
    assert.ok(t.id);
    const bad = await hr.post(`${HC}/templates/${t.id}/publish`);
    assert.equal(bad.status, 400); assert.match(bad.body.fields.content, /\{\{bogus\}\}/);
    assert.deepEqual((await hr.post(`${HC}/validate-placeholders`).send({ text: '{{candidateName}} {{nope}}' })).body.unknown, ['nope']);
    const preview = (await hr.post(`${HC}/templates/${t.id}/preview`).send({})).body;
    assert.deepEqual(preview.unknown, ['bogus']);
    assert.equal((await rec.post(`${HC}/templates/${t.id}/publish`)).status, 403);
  });

  test('a published e-mail replaces the built-in wording and each message records the version it used', async () => {
    await hr.put(`${HC}/templates/${t.id}`).send({ name: 'Thanks', content: { subject: 'Thanks {{candidateName}} for {{jobTitle}}', body: 'Dear {{candidateName}},\n\nWe got your application for {{jobTitle}} in {{department}} at {{organizationName}}.' } });
    assert.equal((await hr.post(`${HC}/templates/${t.id}/publish`)).body.publishedVersion, 1);
    sent = [];
    const a = await apply(jobLegal, 'mail1@example.com');
    const m = mailTo('mail1@example.com').find((x) => /Thanks Joiner Person\d+ for Associate Counsel/.test(x.subject));
    assert.ok(m, `got: ${sent.map((s) => s.subject)}`); assert.match(m.text, /in Legal at Roy Legal Consultants/);
    assert.equal((await M.CandidateApplication.findById(a.appId).lean()).communications[0].template, 'thanks@v1');
    await hr.put(`${HC}/templates/${t.id}`).send({ name: 'Thanks', content: { subject: 'Received: {{jobTitle}}', body: 'Hello {{candidateName}}, we have your application.' } });
    await hr.post(`${HC}/templates/${t.id}/publish`);
    const b = await apply(jobLegal, 'mail2@example.com');
    assert.equal((await M.CandidateApplication.findById(b.appId).lean()).communications[0].template, 'thanks@v2');
    assert.equal((await M.CandidateApplication.findById(a.appId).lean()).communications[0].template, 'thanks@v1', 'earlier messages keep their version');
  });

  test('one live template per e-mail type; a deactivated one falls back to the built-in message', async () => {
    const t2 = (await hr.post(`${HC}/templates`).send({ kind: 'email', subtype: 'application_confirmation', name: 'Thanks again', content: { subject: 'Again {{jobTitle}}', body: 'Hello {{candidateName}}, again.' } })).body;
    assert.equal((await hr.post(`${HC}/templates/${t2.id}/publish`)).status, 200);
    assert.equal((await hr.get(`${HC}/templates?kind=email`)).body.items.find((x) => x.id === t.id).status, 'inactive');
    await hr.post(`${HC}/templates/${t2.id}/deactivate`);
    sent = [];
    await apply(jobLegal, 'mail3@example.com');
    assert.ok(mailTo('mail3@example.com').some((x) => /We received your application/.test(x.subject)));
  });

  test('offer letter templates validate placeholders on save and keep every version', async () => {
    const bad = await rec.post('/api/offers/templates').send({ name: 'Bad letter', body: 'Dear {{candidateName}}, you earn {{salaryAmount}} which is nice and long enough.' });
    assert.equal(bad.status, 400); assert.match(bad.body.fields.body, /\{\{salaryAmount\}\}/);
    const ok = await rec.post('/api/offers/templates').send({ name: 'Good letter', body: 'Dear {{candidateName}}, welcome to {{organizationName}} as {{designation}} from {{joiningDate}}; fixed {{fixedPay}}, variable {{variablePay}}, reporting to {{reportingManager}}.' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    await rec.put(`/api/offers/templates/${ok.body._id}`).send({ ...ok.body, body: `${ok.body.body} Congratulations once more.` });
    const v = (await hr.get(`${HC}/versions?kind=offer&key=${ok.body._id}`)).body.items;
    assert.deepEqual(v.map((x) => x.version), [2, 1]); assert.ok(!v[1].content.body.includes('once more'));
  });
});

describe('pipelines', () => {
  let p, a1, a2;
  const move = (id, stage, note) => hr.post(`/api/recruitment/applications/${id}/stage`).send({ stage, note, notifyCandidate: false });
  test('a department pipeline defines stages, rounds, transitions and outcomes', async () => {
    const stages = [
      { name: 'New', allowedNext: ['Screening'] },
      { name: 'Screening', allowedNext: ['Panel round'] },
      { name: 'Panel round', allowedNext: ['Hired'], mandatoryFeedback: true, rounds: [{ name: 'Panel round', type: 'managerial', roles: ['hiring_manager', 'hr_admin'], durationMin: 60 }] },
      { name: 'Hired', kind: 'hired' }, { name: 'Rejected', kind: 'rejected' }];
    assert.equal((await hr.post(`${HC}/templates`).send({ kind: 'pipeline', name: 'Bad', content: { stages: stages.slice(0, 2) } })).status, 400, 'needs outcomes');
    assert.equal((await hr.post(`${HC}/templates`).send({ kind: 'pipeline', name: 'Bad next', content: { stages: stages.map((s) => ({ ...s, allowedNext: ['Nowhere'] })) } })).status, 400);
    assert.equal((await hr.post(`${HC}/templates`).send({ kind: 'pipeline', name: 'Bad role', content: { stages: stages.map((s) => ({ ...s, rounds: [{ name: 'r', type: 'hr', roles: ['wizard'] }] })) } })).status, 400);
    const r = await hr.post(`${HC}/templates`).send({ kind: 'pipeline', name: 'Legal hiring', departmentIds: [String(deptLegal)], content: { stages } });
    assert.equal(r.status, 201, JSON.stringify(r.body)); p = r.body;
    assert.equal((await hr.post(`${HC}/templates/${p.id}/publish`)).status, 200);
    assert.ok((await hr.get('/api/recruitment/stages').catch(() => ({ body: {} }))).status !== 500);
    assert.equal((await hr.get(`${HC}/pipeline-for/${deptLegal}`)).body.name, 'Legal hiring');
    assert.equal((await hr.get(`${HC}/pipeline-for/${deptOps}`)).body, null, 'other departments are unaffected');
  });

  test('custom stage names join the board; transitions, mandatory feedback and rejection follow the template', async () => {
    const stageNames = (await hr.get('/api/recruitment/stages')).body.items.map((s) => s.name);
    assert.ok(stageNames.includes('Panel round') && stageNames.indexOf('Panel round') < stageNames.indexOf('Hired'));
    a1 = await apply(jobLegal, 'pipe1@example.com'); a2 = await apply(jobOps, 'pipe2@example.com');
    let r = await move(a1.appId, 'Panel round');
    assert.equal(r.status, 409); assert.match(r.body.error, /allows: Screening/);
    assert.equal((await move(a1.appId, 'Screening')).status, 200);
    assert.equal((await move(a1.appId, 'Panel round')).status, 200);
    r = await move(a1.appId, 'Hired'); assert.equal(r.status, 409); assert.match(r.body.error, /feedback is required/);
    assert.equal((await move(a1.appId, 'Rejected')).status, 400, 'a rejection still needs a reason');
    assert.equal((await move(a1.appId, 'Rejected', 'Not a fit')).status, 200, 'rejection is allowed from any stage');
    assert.equal((await move(a2.appId, 'Interviewing')).status, 200, 'the Operations pipeline is the standard board');
  });

  test('applying a pipeline creates its interview rounds on a job once', async () => {
    const r = await hr.post(`${HC}/templates/${p.id}/apply`).send({ requisitionId: String(jobLegal) });
    assert.equal(r.status, 200); assert.equal(r.body.applied, 1);
    assert.equal((await X.InterviewRound.countDocuments({ requisitionId: jobLegal, name: 'Panel round' })), 1);
    assert.equal((await hr.post(`${HC}/templates/${p.id}/apply`).send({ requisitionId: String(jobLegal) })).body.applied, 0);
  });

  test('screening sets and evaluation criteria are applied to jobs and rounds', async () => {
    const job = await mkJob(deptLegal, locA, 'Screened role', 3);
    const s = (await hr.post(`${HC}/templates`).send({ kind: 'screening_set', name: 'Legal screen', content: { questions: [{ text: 'Enrolled with a Bar Council?', type: 'yes_no', required: true, knockout: true, knockoutAnswers: ['Yes'] }, { text: 'Years of practice', type: 'dropdown', options: ['0-2', '3+'] }] } })).body;
    await hr.post(`${HC}/templates/${s.id}/publish`);
    assert.equal((await hr.post(`${HC}/templates/${s.id}/apply`).send({ requisitionId: String(job) })).body.applied, 2);
    const qs = await M.ScreeningQuestion.find({ requisitionId: job }).lean();
    assert.equal(qs.length, 2); assert.equal(qs[0].knockout, true); assert.deepEqual(qs[0].knockoutAnswers, ['Yes']);
    const crit = (await hr.post(`${HC}/templates`).send({ kind: 'evaluation_criteria', name: 'Panel criteria', content: { scaleMax: 5, criteria: [{ label: 'Legal knowledge' }, { label: 'Drafting' }] } })).body;
    await hr.post(`${HC}/templates/${crit.id}/publish`);
    const round = await X.InterviewRound.findOne({ requisitionId: jobLegal, name: 'Panel round' });
    assert.equal((await hr.post(`${HC}/templates/${crit.id}/apply`).send({ roundId: String(round._id) })).status, 200);
    const card = await X.InterviewScorecard.findOne({ roundId: round._id }).lean();
    assert.equal(card.scaleMax, 5); assert.deepEqual(card.criteria.map((c) => c.key), ['legal_knowledge', 'drafting']);
  });
});

describe('onboarding task templates', () => {
  test('tasks follow department, location and work mode, carry mandatory flags and role assignees', async () => {
    const mk = (o) => hr.post('/api/onboarding/task-templates').send({ ownerType: 'other', ownerLabel: 'Legal desk', dueOffsetDays: -2, ...o });
    assert.equal((await mk({ name: 'Legal only', departmentIds: [String(deptLegal)], mandatory: false })).status, 201);
    assert.equal((await mk({ name: 'Mumbai only', locationIds: [String(locB)] })).status, 201);
    assert.equal((await mk({ name: 'Remote only', workModes: ['remote'] })).status, 201);
    assert.equal((await mk({ name: 'HR role task', ownerType: 'hr', assignedRoles: ['hr_admin'] })).status, 201);
    assert.equal((await mk({ name: 'Bad mode', workModes: ['space'] })).status, 400);
    assert.equal((await mk({ name: 'Bad dept', departmentIds: [String(locA)] })).status, 400, 'a location is not a department');
    assert.equal((await rec.post('/api/onboarding/task-templates').send({ name: 'x' })).status, 403);
    const legal = await joiner('tasks-l@example.com', { job: jobLegal });
    const ops = await joiner('tasks-o@example.com', { job: jobOps });
    const titles = async (j) => (await O.OnboardingTask.find({ caseId: j.caseId }).lean());
    const lt = await titles(legal), ot = await titles(ops);
    const names = (l) => l.map((t) => t.title);
    assert.ok(names(lt).includes('Legal only') && !names(ot).includes('Legal only'));
    assert.ok(names(ot).includes('Mumbai only') && !names(lt).includes('Mumbai only'));
    assert.ok(!names(lt).includes('Remote only') && !names(ot).includes('Remote only'));
    assert.equal(lt.find((t) => t.title === 'Legal only').mandatory, false);
    const hrTask = lt.find((t) => t.title === 'HR role task');
    assert.ok(hrTask.assigneeUserIds.length >= 1, 'everyone holding the role is assigned');
    assert.equal(lt.length, 9 + 2, 'the standard nine plus the two that apply');
  });
});

describe('Day-1 conversion', () => {
  let K1, policy;
  test('conversion is blocked, with every pending item listed, until everything is complete', async () => {
    policy = await hr.post('/api/onboarding/policies').send({ name: 'Code of Conduct', body: 'Be respectful and follow the rules at all times.' });
    assert.equal(policy.status, 201);
    K1 = await joiner('k1@example.com', { days: 0 });
    const e = (await hr.get(`/api/conversion/cases/${K1.caseId}`)).body;
    assert.equal(e.eligible, false);
    const codes = new Set(e.pending.map((p) => p.code));
    for (const c of ['form', 'document', 'policy', 'hr_check']) assert.ok(codes.has(c), c);
    const before = await Employee.countDocuments({});
    const r = await join(hr, K1);
    assert.equal(r.status, 409); assert.ok(r.body.pending.length >= 6); assert.match(r.body.error, /pending/);
    assert.equal(await Employee.countDocuments({}), before);
    assert.equal(await K.OnboardingConversion.countDocuments({ caseId: K1.caseId }), 0, 'a blocked attempt leaves no half-converted record');
  });

  test('partial progress still blocks; each check is independent', async () => {
    await finish(K1, { skip: ['policies', 'tasks'] });
    const codes = (await hr.get(`/api/conversion/cases/${K1.caseId}`)).body.pending.map((p) => p.code).sort();
    assert.deepEqual([...new Set(codes)], ['hr_check', 'policy']);
    assert.equal((await join(hr, K1)).status, 409);
  });

  test('the joining date must be reached, or early joining authorised and enabled', async () => {
    const F = await joiner('future@example.com', { days: 10 });
    await finish(F);
    let e = (await hr.get(`/api/conversion/cases/${F.caseId}`)).body;
    assert.deepEqual(e.pending.map((p) => p.code), ['joining_date']);
    assert.equal(e.pending[0].detail, 'Authorise early joining to continue');
    let r = await join(hr, F, { earlyJoining: true, earlyReason: 'Team needs them', actualJoiningDate: joinOn(0) });
    assert.equal(r.status, 409); assert.deepEqual(r.body.pending.map((p) => p.code), ['early_joining'], 'the organization has not enabled early joining');
    assert.equal((await hr.put(`${HC}/settings`).send({ allowEarlyJoining: true })).status, 200);
    assert.equal((await join(hr, F, { earlyJoining: true, actualJoiningDate: joinOn(0) })).status, 400, 'a reason is required');
    assert.equal((await join(hr, F, { earlyJoining: true, earlyReason: 'x', actualJoiningDate: joinOn(2) })).status, 409, 'not in the future');
    r = await join(hr, F, { earlyJoining: true, earlyReason: 'Team needs them', actualJoiningDate: joinOn(0) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const conv = await K.OnboardingConversion.findOne({ caseId: F.caseId });
    assert.equal(conv.earlyJoining, true); assert.equal(conv.earlyReason, 'Team needs them');
    assert.equal(new Date((await Employee.findById(conv.employeeId)).dateOfJoining).toISOString().slice(0, 10), joinOn(0), 'the actual date is recorded, not the scheduled one');
  });

  test('only HR can convert; the e-mail is checked; then Mark as Joined creates the employee', async () => {
    await finish(K1, { skip: ['forms', 'docs'] });
    assert.equal((await hr.get(`/api/conversion/cases/${K1.caseId}`)).body.eligible, true);
    for (const who of [rec, mgr, emp]) assert.equal((await join(who, K1)).status, 403);
    assert.equal((await hr.post(`/api/conversion/cases/${K1.caseId}/join`).send({ officialEmail: 'nope' })).status, 400);
    assert.equal((await join(hr, K1, { officialEmail: 'admin@demohrms.com' })).status, 400, 'official e-mail already in use');
    const before = await Employee.find({ organizationId: org._id }).sort({ employeeId: -1 }).limit(1).lean();
    sent = [];
    const r = await join(hr, K1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.conversion.status, 'completed');
    const u = await User.findOne({ email: 'k1@rlc.test' });
    assert.ok(u); assert.equal(u.role, 'employee'); assert.equal(String(u.employeeId), String(r.body.employee.id));
    for (const to of ['k1@rlc.test', 'k1@example.com']) assert.match(mailTo(to).at(-1).text, /#\/reset\?token=[\w-]+/, `login e-mail to ${to}`);
    const t = /token=([\w-]+)/.exec(mailTo('k1@rlc.test').at(-1).text)[1];
    assert.equal((await request(app).post('/api/auth/reset').send({ token: t, password: 'NewPass@123' })).status, 200);
    assert.equal((await request(app).post('/api/auth/login').send({ email: 'k1@rlc.test', password: 'NewPass@123' })).status, 200);
    const num = (id) => +id.replace(/\D/g, '');
    assert.equal(num(r.body.employee.employeeId), num(before[0].employeeId) + 1, 'the next ID from the existing counter');
    const next = await admin.post('/api/employees').send({ firstName: 'After', lastName: 'Convert', officialEmail: 'after@rlc.test', dateOfJoining: '2026-01-01', departmentId: String(deptLegal) });
    assert.equal(num(next.body.employeeId), num(before[0].employeeId) + 2, 'normal creation continues the same sequence');
  });

  test('personal, employment, bank, statutory details and documents move across, securely', async () => {
    const e = await Employee.findOne({ 'recruitment.applicationId': K1.appId });
    assert.ok(e); assert.equal(e.firstName, 'Joiner'); assert.equal(e.lastName, `Person${K1.n}`);
    assert.equal(e.officialEmail, 'k1@rlc.test'); assert.equal(e.personalEmail, 'k1@example.com');
    assert.equal(String(e.departmentId), String(deptLegal)); assert.equal(String(e.locationId), String(locA));
    assert.equal(e.gender, 'female'); assert.equal(e.maritalStatus, 'single'); assert.equal(e.currentAddress, '12 Park Street'); assert.equal(e.permanentSameAsCurrent, true);
    assert.equal(e.emergencyContacts[0].name, 'Ravi');
    assert.equal(decrypt(e.panEnc), `ABCDE${1000 + K1.n}F`); assert.equal(e.panHint, String(1000 + K1.n)); assert.ok(e.aadhaarIdx && e.panIdx);
    assert.equal(decrypt(e.bank.accountEnc), `1234567${10000 + K1.n}`); assert.equal(e.bank.accountHint, String(10000 + K1.n).slice(-4)); assert.equal(e.bank.ifsc, 'SBIN0001234');
    assert.ok(e.statutoryInfo.uan);
    const raw = JSON.stringify(e.toObject());
    assert.ok(!raw.includes(`ABCDE${1000 + K1.n}F`) && !raw.includes(`1234567${10000 + K1.n}`) && !raw.includes(`2345${10000000 + K1.n}`), 'no plain sensitive value on the employee record');
    const prev = await PreviousEmployment.find({ employee: e._id }).lean();
    assert.deepEqual(prev.map((p) => p.employer).sort(), ['Acme Ltd', 'Old Co']); assert.equal(prev.find((p) => p.employer === 'Acme Ltd').lastDrawnSalary, 300000);
    const docs = await EmployeeDocument.find({ employee: e._id }).lean();
    assert.equal(docs.length, 3, 'the three verified documents'); assert.ok(docs.every((d) => d.file.key && d.notes.startsWith('From onboarding')));
    assert.ok(docs.some((d) => d.type === 'aadhaar'));
    const slots = await O.OnboardingDocument.find({ caseId: K1.caseId, version: { $gt: 0 } }).lean();
    assert.ok(slots.length >= 3 && slots.every((s) => s.status === 'verified'), 'the onboarding records and their verification history are untouched');
    assert.ok(!docs.some((d) => slots.some((s) => s.versions.some((v) => v.key === d.file.key))), 'copied, not shared');
    // the employee API follows the existing masking rules
    const view = (await hr.get(`/api/employees/${e._id}`)).body;
    assert.match(view.sensitive.pan, /^XXXXX\d{4}X$/); assert.ok(!JSON.stringify(view).includes('ABCDE'));
  });

  test('records are linked in every direction and the requisition headcount moves', async () => {
    const e = await Employee.findOne({ 'recruitment.applicationId': K1.appId });
    const c = await O.OnboardingCase.findById(K1.caseId);
    const ap = await M.CandidateApplication.findById(K1.appId);
    const job = await M.JobRequisition.findById(jobLegal);
    assert.deepEqual(Object.fromEntries(Object.entries(e.recruitment.toObject()).map(([k, v]) => [k, String(v)])), { candidateId: String(ap.candidateId), applicationId: String(K1.appId), offerId: String(K1.offerId), requisitionId: String(jobLegal), onboardingCaseId: String(K1.caseId) });
    assert.equal(String(c.employeeId), String(e._id)); assert.equal(String(ap.employeeId), String(e._id)); assert.equal(ap.stage, 'Hired');
    assert.ok(job.hires.some((h) => String(h.employeeId) === String(e._id)));
    assert.ok(job.filled >= 1 && job.filled < job.vacancies, 'two of three filled');
    assert.equal(job.status, 'published', 'more vacancies remain: the job stays open');
    const conv = await K.OnboardingConversion.findOne({ caseId: K1.caseId });
    assert.equal(conv.requisition.remaining, job.vacancies - job.filled);
  });

  test('a second submit is refused, and two at the same moment create one employee', async () => {
    assert.equal((await join(hr, K1)).status, 409);
    assert.equal(await Employee.countDocuments({ 'recruitment.applicationId': K1.appId }), 1);
    const R2 = await joiner('race@example.com', { job: jobOps });
    await finish(R2);
    const before = await Employee.countDocuments({});
    const rs = await Promise.all([join(hr, R2), join(hr, R2), join(admin, R2)]);
    assert.equal(rs.filter((r) => r.status === 201).length, 1, JSON.stringify(rs.map((r) => [r.status, r.body.error])));
    assert.ok(rs.every((r) => [201, 409].includes(r.status)));
    assert.equal(await Employee.countDocuments({}), before + 1);
    assert.equal(await K.OnboardingConversion.countDocuments({ caseId: R2.caseId }), 1);
    assert.equal(await Employee.countDocuments({ 'recruitment.applicationId': R2.appId }), 1);
    assert.equal((await M.JobRequisition.findById(jobOps)).filled, 1, 'headcount counted once');
  });

  test('the last vacancy closes the requisition', async () => {
    const L = await joiner('last@example.com', { job: jobLegal });
    await finish(L);
    assert.equal((await join(hr, L)).status, 201);
    const job = await M.JobRequisition.findById(jobLegal);
    assert.equal(job.filled, 3); assert.equal(job.status, 'closed'); assert.ok(job.closedAt);
  });

  test('a failed step is recorded, loses nothing, and the retry resumes without a second employee', async () => {
    const F = await joiner('fail@example.com', { job: jobOps });
    await finish(F);
    const real = PreviousEmployment.insertMany;
    PreviousEmployment.insertMany = async () => { throw new Error('disk full'); };
    let r;
    try { r = await join(hr, F); } finally { PreviousEmployment.insertMany = real; }
    assert.equal(r.status, 502); assert.match(r.body.error, /previous_employment/);
    let conv = await K.OnboardingConversion.findOne({ caseId: F.caseId });
    assert.equal(conv.status, 'failed'); assert.equal(conv.failures.length, 1); assert.equal(conv.failures[0].step, 'previous_employment'); assert.ok(conv.employeeId, 'the employee exists already');
    assert.equal((await O.OnboardingCase.findById(F.caseId)).employeeId, undefined, 'not marked as joined yet');
    assert.equal((await M.JobRequisition.findOne({ 'hires.applicationId': F.appId })), null);
    const ops = (await M.JobRequisition.findById(jobOps)).filled;
    r = await join(hr, F);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    conv = await K.OnboardingConversion.findOne({ caseId: F.caseId });
    assert.equal(conv.status, 'completed'); assert.equal(conv.attempts, 2);
    assert.equal(await Employee.countDocuments({ 'recruitment.applicationId': F.appId }), 1);
    assert.equal(await PreviousEmployment.countDocuments({ employee: conv.employeeId }), 2);
    assert.equal((await M.JobRequisition.findById(jobOps)).filled, ops + 1);
    const actions = (await AuditLog.find({ detail: /Joiner/ }).lean()).map((a) => a.action);
    for (const a of ['Candidate Conversion Failed', 'Candidate Conversion Retried', 'Candidate Converted to Employee']) assert.ok(await AuditLog.exists({ action: a }), a);
    assert.ok(actions.length);
  });

  test('audit trail covers ID generation, data transfer and the requisition', async () => {
    for (const a of ['Employee ID Generated', 'Candidate Data Transferred', 'Requisition Headcount Updated', 'Candidate Converted to Employee', 'Candidate Conversion Started']) assert.ok(await AuditLog.exists({ action: a }), a);
    const conv = await K.OnboardingConversion.findOne({ caseId: K1.caseId }).lean();
    assert.deepEqual(conv.steps.map((s) => s.step), ['employee', 'previous_employment', 'documents', 'salary', 'requisition', 'application', 'case', 'login']);
    assert.ok(conv.steps.every((s) => s.ok));
  });
});

describe('CTC hand-off', () => {
  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'manual', ...o });
  let C1, C2;
  test('the offer maps to CTC components through the CTC service; HR alone cannot assign salary', async () => {
    assert.equal((await admin.post('/api/compensation/ctc-components').send(comp({ name: 'Fixed Pay', code: 'FIXEDPAY' }))).status, 201);
    assert.equal((await admin.post('/api/compensation/ctc-components').send(comp({ name: 'Variable Pay', code: 'VARPAY', frequency: 'annual' }))).status, 201);
    assert.equal((await hr.put(`${HC}/settings`).send({ ctcMapping: { fixedComponent: 'NOPE' } })).status, 400);
    assert.equal((await hr.put(`${HC}/settings`).send({ ctcMapping: { fixedComponent: 'FIXEDPAY', variableComponent: 'FIXEDPAY' } })).status, 400);
    assert.equal((await hr.put(`${HC}/settings`).send({ ctcMapping: { fixedComponent: 'FIXEDPAY', variableComponent: 'VARPAY' } })).status, 200);
    C1 = await joiner('ctc1@example.com', { job: jobOps, fixed: 600000, variable: 60000 });
    await finish(C1);
    const r = await join(hr, C1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.conversion.ctc.status, 'pending_super_admin');
    assert.equal(r.body.conversion.offerComp.fixedPay, 600000);
    assert.equal(await CtcAssignment.countDocuments({ employeeId: r.body.employee.id }), 0, 'HR cannot assign salary');
    assert.equal((await hr.post('/api/compensation/assignments').send({ employeeId: r.body.employee.id, effectiveFrom: '2026-11-01' })).status, 403);
    assert.equal((await hr.post(`/api/conversion/cases/${C1.caseId}/assign-ctc`)).status, 403);
  });

  test('Super Admin completes it later, and it is created exactly once', async () => {
    const r = await admin.post(`/api/conversion/cases/${C1.caseId}/assign-ctc`);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.ctc.status, 'assigned');
    const conv = await K.OnboardingConversion.findOne({ caseId: C1.caseId });
    const a = await CtcAssignment.findById(conv.ctc.assignmentId);
    assert.equal(a.inputs.FIXEDPAY, 50000, 'yearly 6,00,000 as a monthly amount'); assert.equal(a.inputs.VARPAY, 60000, 'yearly stays yearly');
    assert.equal(a.snapshot.summary.annualCtc >= 660000, true);
    assert.equal((await admin.post(`/api/conversion/cases/${C1.caseId}/assign-ctc`)).status, 409);
    assert.equal((await X.OfferRecord.findById(C1.offerId)).totalPay, 660000, 'the offer record is unchanged');
  });

  test('a Super Admin doing the joining assigns the structure in the same step', async () => {
    C2 = await joiner('ctc2@example.com', { job: jobOps, fixed: 480000, variable: 0 });
    await finish(C2);
    const r = await join(admin, C2);
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.conversion.ctc.status, 'assigned');
    assert.equal((await CtcAssignment.findById(r.body.conversion.ctc.assignmentId)).inputs.FIXEDPAY, 40000);
  });

  test('without a mapping the hand-off waits for HR to configure it', async () => {
    await hr.put(`${HC}/settings`).send({ ctcMapping: { fixedComponent: '', variableComponent: '' } });
    const C3 = await joiner('ctc3@example.com', { job: jobOps });
    await finish(C3);
    const r = await join(admin, C3);
    assert.equal(r.body.conversion.ctc.status, 'mapping_required');
    assert.equal(await CtcAssignment.countDocuments({ employeeId: r.body.employee.id }), 0, 'no salary is invented');
  });
});

describe('tenant isolation', () => {
  test('another organization sees none of this, and cannot act on it', async () => {
    const any = await O.OnboardingCase.findOne({ employeeId: { $exists: true } });
    assert.equal((await acme.get(`/api/conversion/cases/${any._id}`)).status, 404);
    assert.equal((await acme.post(`/api/conversion/cases/${any._id}/join`).send({ officialEmail: 'x@y.test' })).status, 404);
    assert.equal((await acme.post(`/api/conversion/cases/${any._id}/assign-ctc`)).status, 404);
    const mine = (await hr.get(`${HC}/document-categories`)).body.items[0];
    assert.equal((await acme.put(`${HC}/document-categories/${mine.id}`).send({ uploadEnabled: false })).status, 404);
    const theirs = (await acme.get(`${HC}/document-categories`)).body.items;
    assert.equal(theirs.length, 9); assert.ok(theirs.every((c) => c.id !== mine.id && c.uploadEnabled));
    assert.equal((await acme.get(`${HC}/settings`)).body.candidateDocumentUpload, true, 'our master switch changes did not leak');
    assert.equal((await acme.get(`${HC}/templates`)).body.items.length, 0);
    assert.equal((await acme.get(`${HC}/history`)).body.items.length, 0);
    const tpl = (await hr.get(`${HC}/templates`)).body.items[0];
    assert.equal((await acme.get(`${HC}/templates/${tpl.id}`)).status, 404);
    assert.equal((await acme.post(`${HC}/templates/${tpl.id}/publish`)).status, 404);
    // every record written in this phase carries its organization
    for (const Model of [K.DocumentCategory, K.RecruitmentSetting, K.RecruitmentTemplate, K.TemplateVersion, K.ConfigHistory, K.OnboardingConversion]) {
      assert.equal(await Model.countDocuments({ organizationId: { $ne: org._id } }) >= 0, true);
      assert.equal(await Model.countDocuments({ organizationId: null }), 0, Model.modelName);
    }
  });
});
