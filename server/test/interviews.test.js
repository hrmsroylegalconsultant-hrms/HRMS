// Recruitment Phase 2: interview scheduling, conflicts, self-service, blind scorecards, offers, budget approvals, digital acceptance, tenant isolation.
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
const I = require('../interviews');
const M = require('../recruitmentModels');
const X = require('../interviewModels');
const { Employee, Master, User, Organization } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ACME = 'acme.hrms.theroylegalconsultant.com';
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); assert.equal((await a.post('/api/auth/login').send({ email, password: pw })).status, 200); return a; };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let sent = [];
const mailTo = (to) => sent.filter((m) => m.to === to);
const linkOf = (to) => /token=([\w-]+)/.exec(mailTo(to).at(-1).text)[1];
const candidate = async (email, host) => {
  const a = request.agent(app); if (host) a.set('Host', host);
  assert.equal((await a.post('/api/careers/signup').send({ email, name: 'Test Candidate', password: 'Str0ng!Passw0rd' })).status, 200);
  assert.equal((await a.post('/api/careers/access/verify').send({ token: linkOf(email) })).status, 200);
  return a;
};
let hourSlot = 48; // every booking gets its own time so tests never collide with each other
const inHours = (h) => { const d = new Date(Date.now() + h * 3600e3); d.setMinutes(0, 0, 0); return d; };
const nextHour = () => inHours(hourSlot++);

let admin, hr, rec, hm, mgr, emp, acme, org, jobId, roundId, mgrUser, empUser, recUser, acmeAdminUser;
const base = () => ({ title: 'Associate Counsel', departmentId: String(deptLegal), vacancies: 3, employmentType: 'full_time', workMode: 'hybrid', description: 'Draft and review commercial contracts.', hiringReason: 'new_role', salaryMin: 600000, salaryMax: 900000 });
let deptLegal;

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([...Object.values(M), ...Object.values(X)].filter((m) => m.init).map((m) => m.init()));
  org = await Organization.findOne({ code: 'RLC' });
  deptLegal = (await Master.findOne({ organizationId: org._id, kind: 'department', name: 'Legal' }))._id;
  const mk = async (email, role) => User.create({ organizationId: org._id, email, name: email.split('@')[0], role, passwordHash: await bcrypt.hash(PW, 4) });
  recUser = await mk('rec@demohrms.com', 'recruiter'); await mk('hm@demohrms.com', 'hiring_manager');
  [admin, hr, mgr, emp] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  [rec, hm] = await Promise.all(['rec', 'hm'].map((n) => as(`${n}@demohrms.com`)));
  [mgrUser, empUser] = await Promise.all([User.findOne({ email: 'manager@demohrms.com' }), User.findOne({ email: 'employee@demohrms.com' })]);
  S.setMailer(async (m) => { sent.push(m); });
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  acmeAdminUser = await User.create({ organizationId: other._id, email: 'hr@acme.test', name: 'Acme HR', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('hr@acme.test', ACME, 'Acme@12345');

  // one published job with a recruiter assigned and one interview round
  const c = await admin.post('/api/recruitment/requisitions').send(base());
  jobId = c.body.id;
  await admin.post(`/api/recruitment/requisitions/${jobId}/submit`);
  for (let i = 0; i < 3; i++) {
    const d = (await admin.get(`/api/recruitment/requisitions/${jobId}`)).body.approvals.find((a) => a.status === 'pending');
    await admin.post(`/api/recruitment/requisitions/${jobId}/approvals/${d.id}/approve`).send({});
  }
  assert.equal((await admin.post(`/api/recruitment/requisitions/${jobId}/publish`)).status, 200);
  assert.equal((await hr.put(`/api/recruitment/requisitions/${jobId}/assign`).send({ recruiterIds: [String(recUser._id)] })).status, 200);
});
after(async () => { S.setMailer(null); I.setLinkProvider('google_meet', null); await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

let n = 0;
const apply = async (email = `cand${++n}@example.com`) => {
  const c = await candidate(email);
  const r = await c.post(`/api/careers/jobs/${jobId}/apply`).send({ name: `Cand ${n}`, phone: `98000000${String(n).padStart(2, '0')}`, location: 'Kolkata', portfolioUrl: 'https://example.com/p' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { c, email, appId: r.body.id };
};
const link = 'https://meet.example.com/abc';
// schedule directly at a fresh time with the given interviewers
const book = async (appId, { interviewers = [mgrUser], when = nextHour(), as: who = rec } = {}) => {
  const r = await who.post('/api/interviews/schedules').send({ applicationId: appId, roundId, interviewerIds: interviewers.map((u) => String(u._id)), start: when.toISOString(), platform: 'other_link', meetingLink: link });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const inPast = async (id, hoursAgo) => {
  const start = new Date(Date.now() - hoursAgo * 3600e3), end = new Date(+start + 45 * 60000);
  await X.InterviewSchedule.updateOne({ _id: id }, { start, end });
  await X.InterviewerAssignment.updateMany({ scheduleId: id }, { start, end });
};
const rate = (v) => ({ technical: v, communication: v, problem_solving: v, culture: v });

describe('rounds and scheduling', () => {
  test('rounds: validation, default scorecard, and who may manage them', async () => {
    assert.equal((await emp.post('/api/interviews/rounds').send({})).status, 403);
    assert.equal((await hm.post('/api/interviews/rounds').send({})).status, 403);
    let r = await rec.post('/api/interviews/rounds').send({ requisitionId: jobId, name: '', type: 'weird' });
    assert.equal(r.status, 400); assert.ok(r.body.fields.name && r.body.fields.type);
    assert.equal((await rec.post('/api/interviews/rounds').send({ requisitionId: jobId, name: 'Tech', type: 'technical', defaultInterviewerIds: ['nope'] })).status, 400);
    r = await rec.post('/api/interviews/rounds').send({ requisitionId: jobId, name: 'Technical round', type: 'technical', durationMin: 45, platform: 'other_link', defaultInterviewerIds: [String(mgrUser._id)], instructions: 'Bring a laptop' });
    assert.equal(r.status, 201); assert.equal(r.body.scaleMax, 4); assert.equal(r.body.criteria.length, 4);
    roundId = r.body.id;
    assert.equal((await rec.get(`/api/interviews/rounds?requisitionId=${jobId}`)).body.items.length, 3); // two default rounds are created when the requisition is approved
    const jobB = (await admin.post('/api/recruitment/requisitions').send(base())).body.id; // not assigned to this recruiter
    assert.equal((await rec.post('/api/interviews/rounds').send({ requisitionId: jobB, name: 'X', type: 'hr' })).status, 404);
    assert.equal((await acme.get(`/api/interviews/rounds?requisitionId=${jobId}`)).status, 404);
  });

  test('direct booking: invitations to everyone, pipeline moves, links, double-booking is refused', async () => {
    const a = await apply();
    sent = [];
    const t = nextHour();
    const s = await book(a.appId, { when: t });
    assert.equal(s.status, 'scheduled'); assert.equal(s.interviewers.length, 1);
    const toCand = mailTo(a.email), toInt = mailTo('manager@demohrms.com');
    assert.equal(toCand.length, 1); assert.match(toCand[0].icalEvent.content, /METHOD:REQUEST/); assert.match(toCand[0].icalEvent.content, /ATTENDEE;RSVP=TRUE:mailto:manager@demohrms.com/);
    assert.equal(toInt.length, 1); assert.match(toInt[0].icalEvent.content, new RegExp(`DTSTART:${t.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`));
    assert.equal((await rec.get(`/api/recruitment/applications/${a.appId}`)).body.stage, 'Interviewing');
    // the same interviewer cannot be in two places: exact and overlapping times are refused
    const b = await apply();
    const clash = (when) => rec.post('/api/interviews/schedules').send({ applicationId: b.appId, roundId, interviewerIds: [String(mgrUser._id)], start: when.toISOString(), platform: 'other_link', meetingLink: link });
    let r = await clash(t); assert.equal(r.status, 409); assert.match(r.body.error, /already booked/);
    assert.equal((await clash(new Date(+t + 30 * 60000))).status, 409); // overlaps the last 15 minutes
    assert.equal((await clash(new Date(+t + 45 * 60000))).status, 201); // back-to-back is fine
    // a failed booking leaves nothing behind
    assert.equal(await X.InterviewSchedule.countDocuments({ applicationId: b.appId, status: 'scheduled' }), 1);
    // one open interview per round per candidate
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: a.appId, roundId, interviewerIds: [String(mgrUser._id)], start: nextHour().toISOString(), platform: 'other_link', meetingLink: link })).status, 409);
    // validation
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: b.appId, roundId, start: '2020-01-01', platform: 'other_link', meetingLink: link })).status, 409); // open interview exists (checked first)
    const c = await apply();
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: c.appId, roundId, start: '2020-01-01', platform: 'other_link', meetingLink: link })).status, 400);
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: c.appId, roundId, start: nextHour().toISOString(), platform: 'other_link', meetingLink: 'javascript:alert(1)' })).status, 400);
    // Meet / Teams links cannot be made up: without a connected provider the recruiter must paste one; with one it is generated
    const gen = { applicationId: c.appId, roundId, start: nextHour().toISOString(), platform: 'google_meet' };
    r = await rec.post('/api/interviews/schedules').send(gen);
    assert.equal(r.status, 409); assert.match(r.body.error, /paste the meeting link/i);
    I.setLinkProvider('google_meet', async () => 'https://meet.google.com/gen-erat-ed');
    r = await rec.post('/api/interviews/schedules').send({ ...gen, start: nextHour().toISOString() });
    assert.equal(r.status, 201); assert.equal(r.body.meetingLink, 'https://meet.google.com/gen-erat-ed'); assert.equal(r.body.linkSource, 'generated');
    I.setLinkProvider('google_meet', null);
  });

  test('recruiter reschedule and cancellation update the calendar', async () => {
    const a = await apply();
    const s = await book(a.appId);
    sent = [];
    const t2 = nextHour();
    let r = await rec.post(`/api/interviews/schedules/${s.id}/book`).send({ start: t2.toISOString() });
    assert.equal(r.status, 200); assert.equal(r.body.status, 'scheduled');
    assert.match(mailTo(a.email)[0].icalEvent.content, /SEQUENCE:2/); // same event, newer revision
    // the old time is free again
    const b = await apply();
    await book(b.appId, { when: new Date(s.start) });
    sent = [];
    r = await rec.post(`/api/interviews/schedules/${s.id}/cancel`).send({ reason: 'Panel unavailable' });
    assert.equal(r.body.status, 'cancelled');
    assert.match(mailTo(a.email)[0].icalEvent.content, /METHOD:CANCEL/); assert.match(mailTo('manager@demohrms.com')[0].icalEvent.content, /STATUS:CANCELLED/);
    assert.equal((await rec.post(`/api/interviews/schedules/${s.id}/book`).send({ start: nextHour().toISOString() })).status, 409);
    const full = (await rec.get(`/api/interviews/schedules/${s.id}`)).body;
    assert.deepEqual(full.activity.map((x) => x.action), ['created', 'scheduled', 'rescheduled', 'cancelled']);
  });
});

describe('candidate self-service', () => {
  test('slots, select, confirm, reschedule request, withdraw; nobody else can touch it', async () => {
    const a = await apply(), other = await apply();
    const t1 = nextHour(), t2 = nextHour();
    let r = await rec.post('/api/interviews/schedules').send({ applicationId: a.appId, roundId, interviewerIds: [String(mgrUser._id)], slots: [t1.toISOString(), t2.toISOString()], platform: 'other_link', meetingLink: link, instructions: 'Join 5 minutes early' });
    assert.equal(r.status, 201); assert.equal(r.body.status, 'pending');
    const id = r.body.id;
    assert.match(mailTo(a.email).at(-1).text, /pick a time/i);
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: a.appId, roundId, slots: [nextHour().toISOString()], platform: 'other_link', meetingLink: link })).status, 409); // one open interview per round
    assert.equal((await rec.post('/api/interviews/schedules').send({ applicationId: other.appId, roundId, slots: [t1.toISOString()], platform: 'other_link', meetingLink: link, interviewerIds: [String(mgrUser._id)] })).status, 201);

    let v = (await a.c.get(`/api/careers/me/interviews/${id}`)).body;
    assert.equal(v.slots.length, 2); assert.equal(v.status, 'pending'); assert.equal(v.meetingLink, undefined, 'link is shown only once confirmed');
    assert.ok(!JSON.stringify(v).includes('manager@demohrms.com') && !('notes' in v));
    assert.equal((await other.c.get(`/api/careers/me/interviews/${id}`)).status, 404);
    assert.equal((await other.c.post(`/api/careers/me/interviews/${id}/confirm`).send({ start: t1 })).status, 404);
    assert.equal((await request(app).get(`/api/careers/me/interviews/${id}`)).status, 401);

    assert.equal((await a.c.post(`/api/careers/me/interviews/${id}/select`).send({ start: inHours(5).toISOString() })).status, 409); // not an offered time
    assert.equal((await a.c.post(`/api/careers/me/interviews/${id}/select`).send({ start: t1 })).status, 200);
    sent = [];
    r = await a.c.post(`/api/careers/me/interviews/${id}/confirm`).send({});
    assert.equal(r.status, 200); assert.equal(r.body.status, 'scheduled'); assert.equal(r.body.meetingLink, link);
    assert.match(mailTo(a.email)[0].icalEvent.content, /METHOD:REQUEST/); assert.equal(mailTo('manager@demohrms.com').length, 1);

    // the other candidate's offered t1 is now gone, because the interviewer is booked
    v = (await other.c.get('/api/careers/me/interviews')).body.items[0];
    assert.deepEqual(v.slots.map((s) => +new Date(s.start)), []);
    assert.equal((await other.c.post(`/api/careers/me/interviews/${v.id}/confirm`).send({ start: t1 })).status, 409);

    // reschedule request releases the interviewer and withdraws the calendar entry
    sent = [];
    assert.equal((await a.c.post(`/api/careers/me/interviews/${id}/reschedule`).send({ reason: '' })).status, 400);
    r = await a.c.post(`/api/careers/me/interviews/${id}/reschedule`).send({ reason: 'Clash with a hearing', preferred: 'Afternoons' });
    assert.equal(r.body.status, 'rescheduled');
    assert.match(mailTo(a.email)[0].icalEvent.content, /METHOD:CANCEL/);
    assert.ok(mailTo('rec@demohrms.com').length >= 1, 'the recruiter is emailed');
    assert.equal((await X.InterviewerAssignment.countDocuments({ scheduleId: id, booked: true })), 0);
    // so the other candidate can now take that time
    assert.equal((await other.c.post(`/api/careers/me/interviews/${v.id}/confirm`).send({ start: t1 })).status, 200);
    // the recruiter offers fresh times, the candidate picks one, then changes their mind and withdraws
    const t3 = nextHour();
    assert.equal((await rec.post(`/api/interviews/schedules/${id}/slots`).send({ slots: [t3.toISOString()] })).status, 200);
    assert.equal((await a.c.post(`/api/careers/me/interviews/${id}/confirm`).send({ start: t3 })).body.status, 'scheduled');
    r = await a.c.post(`/api/careers/me/interviews/${id}/withdraw`).send({ reason: 'Accepted another job' });
    assert.equal(r.body.status, 'cancelled');
    assert.equal((await a.c.post(`/api/careers/me/interviews/${id}/confirm`).send({ start: t3 })).status, 409);
    const act = (await rec.get(`/api/interviews/schedules/${id}`)).body;
    assert.equal(act.cancelledBy, 'Candidate');
    assert.deepEqual(act.activity.map((x) => x.action), ['created', 'slot_selected', 'confirmed', 'reschedule_requested', 'slots_offered', 'confirmed', 'withdrawn']);
  });
});

describe('scorecards and blind feedback', () => {
  let sid, appId;
  test('only assigned interviewers see the form; feedback opens when the interview starts', async () => {
    const a = await apply(); appId = a.appId;
    const s = await book(a.appId, { interviewers: [mgrUser, empUser] }); sid = s.id;
    assert.equal(s.interviewers.length, 2);
    assert.equal((await mgr.get(`/api/interviews/schedules/${sid}`)).status, 200);
    assert.equal((await hm.get(`/api/interviews/schedules/${sid}`)).status, 404); // not assigned, no interview permission
    assert.equal((await hm.get(`/api/interviews/schedules/${sid}/feedback`)).status, 404);
    assert.deepEqual((await emp.get('/api/interviews/schedules?mine=true')).body.items.map((x) => x.id), [sid]);
    assert.deepEqual((await hm.get('/api/interviews/schedules')).body.items, []);
    let r = await mgr.get(`/api/interviews/schedules/${sid}`);
    assert.ok(!('candidateEmail' in r.body)); assert.ok(r.body.candidateBackground);
    r = await mgr.post(`/api/interviews/schedules/${sid}/feedback`).send({ ratings: rate(3), recommendation: 'hire' });
    assert.equal(r.status, 409); // not started yet
    await inPast(sid, 2);
  });

  test('validation; blind until you submit; consolidated for recruiters; completes when all submit', async () => {
    const fb = `/api/interviews/schedules/${sid}/feedback`;
    let r = await mgr.get(fb);
    assert.equal(r.status, 200); assert.equal(r.body.form.criteria.length, 4); assert.equal(r.body.hidden, true); assert.equal(r.body.mine, null);
    assert.equal((await rec.get(`/api/interviews/schedules/${sid}`)).body.status, 'feedback_pending'); // ended, nobody has submitted
    assert.equal((await rec.post(fb).send({ ratings: rate(3), recommendation: 'hire' })).status, 403); // recruiters are not interviewers
    r = await mgr.post(fb).send({ ratings: { ...rate(3), technical: 5 }, recommendation: 'maybe' });
    assert.equal(r.status, 400); assert.ok(r.body.fields.rating_technical && r.body.fields.recommendation);
    assert.equal((await mgr.post(fb).send({ ratings: { ...rate(3), culture: 0 }, recommendation: 'hire' })).status, 400);

    // the first panelist submits
    r = await mgr.post(fb).send({ ratings: { technical: 4, communication: 3, problem_solving: 4, culture: 3 }, strengths: 'Deep drafting skill', weaknesses: 'Slow on research', comments: 'Solid', recommendation: 'strong_hire' });
    assert.equal(r.status, 201); assert.equal(r.body.average, 3.5);
    assert.equal((await mgr.post(fb).send({ ratings: rate(2), recommendation: 'hold' })).status, 409); // one scorecard each, final
    // the second panelist still cannot see it, in the feedback API or anywhere else
    r = await emp.get(fb);
    assert.equal(r.body.hidden, true); assert.equal(r.body.feedback, undefined); assert.ok(!JSON.stringify(r.body).includes('Deep drafting'));
    // the first panelist sees only their own so far
    r = await mgr.get(fb); assert.equal(r.body.feedback.length, 1); assert.equal(r.body.pendingInterviewers, 1);
    // a recruiter sees what has been submitted
    r = await rec.get(fb); assert.equal(r.body.feedback.length, 1); assert.equal(r.body.consolidated.count, 1);
    assert.equal((await rec.get(`/api/interviews/schedules/${sid}`)).body.status, 'feedback_pending');

    r = await emp.post(fb).send({ ratings: rate(2), strengths: 'Good', weaknesses: 'Nervous', recommendation: 'hold' });
    assert.equal(r.status, 201);
    // having submitted, they now see their colleague's
    r = await emp.get(fb); assert.equal(r.body.feedback.length, 2);
    r = await rec.get(fb);
    assert.equal(r.body.consolidated.count, 2); assert.equal(r.body.consolidated.average, 2.75); assert.deepEqual(r.body.consolidated.recommendations, { strong_hire: 1, hold: 1 });
    assert.equal(r.body.consolidated.criteria.find((c) => c.key === 'technical').average, 3);
    // every panelist has submitted: the interview is completed and the pipeline reflects it
    assert.equal((await rec.get(`/api/interviews/schedules/${sid}`)).body.status, 'completed');
    assert.equal((await rec.get(`/api/recruitment/applications/${appId}`)).body.stage, 'Interviewing');
    assert.equal((await hm.get(fb)).status, 404);
  });

  test('selection decision moves the pipeline and the activity trail is complete', async () => {
    const dec = `/api/interviews/applications/${appId}/decision`;
    const fresh = await apply();
    assert.equal((await rec.post(`/api/interviews/applications/${fresh.appId}/decision`).send({ decision: 'select' })).status, 409); // no completed interview
    assert.equal((await rec.post(dec).send({ decision: 'maybe' })).status, 400);
    assert.equal((await rec.post(dec).send({ decision: 'reject' })).status, 400); // reason needed
    assert.equal((await hm.post(dec).send({ decision: 'select' })).status, 403);
    const r = await rec.post(dec).send({ decision: 'select', note: 'Panel agrees' });
    assert.equal(r.status, 200); assert.equal(r.body.stage, 'Offered');
    const act = (await rec.get(`/api/interviews/applications/${appId}/activity`)).body.items;
    const text = act.map((x) => x.text).join('\n');
    assert.match(text, /New -> Interviewing/); assert.match(text, /Technical round: Scheduled/); assert.match(text, /Technical round: Feedback submitted/); assert.match(text, /Technical round: Completed/); assert.match(text, /Selection decision: select/); assert.match(text, /Interviewing -> Offered/);
    assert.ok(act.every((x, i) => i === 0 || new Date(x.at) >= new Date(act[i - 1].at)));
  });
});

// ---------- offers ----------
let pastN = 0;
const selected = async () => { // an applicant who has been interviewed and selected
  const a = await apply();
  const s = await book(a.appId);
  await inPast(s.id, 100 + pastN++); // distinct past times: an interviewer's booked start is unique
  assert.equal((await mgr.post(`/api/interviews/schedules/${s.id}/feedback`).send({ ratings: rate(4), recommendation: 'strong_hire' })).status, 201);
  assert.equal((await rec.post(`/api/interviews/applications/${a.appId}/decision`).send({ decision: 'select' })).status, 200);
  return a;
};
let templateId;
const joining = () => new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
const draft = async (a, over = {}) => {
  const r = await rec.post('/api/offers').send({ applicationId: a.appId, templateId, joiningDate: joining(), fixedPay: 700000, variablePay: 100000, benefits: ['Health insurance'], terms: { probation: '6 months' }, ...over });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const approveAll = async (offerId) => { // super admin walks the whole chain
  for (;;) {
    const o = (await admin.get(`/api/offers/${offerId}`)).body;
    const a = o.approvals.find((x) => x.version === o.version && x.status === 'pending');
    if (!a) return o;
    assert.equal((await admin.post(`/api/offers/${offerId}/approvals/${a.id}/approve`).send({ comments: 'ok' })).status, 200);
  }
};

describe('offers', () => {
  let a1, o1;
  test('templates and the builder', async () => {
    assert.equal((await emp.get('/api/offers/templates')).status, 403);
    assert.equal((await hm.get('/api/offers')).status, 403);
    const t = (await rec.get('/api/offers/templates')).body.items;
    assert.equal(t.length, 1); templateId = t[0]._id;
    assert.equal((await rec.post('/api/offers/templates').send({ name: 'x', body: 'short' })).status, 400);
    assert.equal((await rec.post('/api/offers/templates').send({ name: 'Intern letter', body: 'Dear {{candidateName}}, welcome as {{jobTitle}} with {{probation}} probation. Pay {{totalPay}}.', terms: [{ label: 'Probation', key: 'probation', default: '1 month' }] })).status, 201);
    a1 = await apply();
    assert.equal((await rec.post('/api/offers').send({ applicationId: a1.appId, templateId, joiningDate: joining(), fixedPay: 1 })).status, 409); // not selected yet
    a1 = await selected();
    let r = await rec.post('/api/offers').send({ applicationId: a1.appId, templateId, fixedPay: 0 });
    assert.equal(r.status, 400); assert.ok(r.body.fields.fixedPay && r.body.fields.joiningDate);
    assert.equal((await rec.post('/api/offers').send({ applicationId: a1.appId, templateId: undefined, joiningDate: joining(), fixedPay: 5 })).status, 400);
    o1 = await draft(a1);
    assert.equal(o1.status, 'draft'); assert.equal(o1.version, 1); assert.equal(o1.totalPay, 800000); assert.equal(o1.budget.exceeds, false);
    assert.equal(o1.details.jobTitle, 'Associate Counsel'); assert.equal(o1.details.department, 'Legal'); assert.equal(o1.details.terms[0].value, '6 months');
    assert.equal((await rec.post('/api/offers').send({ applicationId: a1.appId, templateId, joiningDate: joining(), fixedPay: 5 })).status, 409); // one in progress
    // preview and letter before sending
    const pv = (await rec.get(`/api/offers/${o1.id}/preview`)).body;
    assert.match(pv.body, new RegExp(`Dear ${o1.details.candidateName}`)); assert.match(pv.body, /INR 8,00,000/); assert.ok(!pv.body.includes('{{'));
    const pdf = await rec.get(`/api/offers/${o1.id}/letter`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(pdf.status, 200); assert.match(pdf.headers['content-type'], /pdf/); assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
    // the candidate cannot see a draft
    assert.equal((await a1.c.get(`/api/careers/me/offers/${o1.id}`)).status, 404);
    assert.deepEqual((await a1.c.get('/api/careers/me/offers')).body.items, []);
  });

  test('within budget: HR approval only; recruiters cannot send; the creator cannot approve their own', async () => {
    assert.equal((await rec.post(`/api/offers/${o1.id}/send`)).status, 403);
    assert.equal((await hr.post(`/api/offers/${o1.id}/send`)).status, 409); // not approved
    let r = await rec.post(`/api/offers/${o1.id}/submit`);
    assert.equal(r.status, 200); assert.deepEqual(r.body.approvals.map((x) => x.stage), ['HR']);
    const aid = r.body.approvals[0].id;
    assert.equal((await rec.post(`/api/offers/${o1.id}/approvals/${aid}/approve`).send({})).status, 403);
    assert.equal((await mgr.post(`/api/offers/${o1.id}/approvals/${aid}/approve`).send({})).status, 404); // no business here
    assert.equal((await hr.post(`/api/offers/${o1.id}/approvals/${aid}/reject`).send({})).status, 400); // reason required
    assert.equal((await hr.post(`/api/offers/${o1.id}/send`)).status, 409);
    r = await hr.post(`/api/offers/${o1.id}/approvals/${aid}/approve`).send({ comments: 'Fine' });
    assert.equal(r.body.status, 'approved');
    const d = (await hr.get(`/api/offers/${o1.id}`)).body;
    assert.equal(d.approvals[0].decidedByName, 'Priya Menon'); assert.ok(d.approvals[0].decidedAt); assert.equal(d.approvals[0].comments, 'Fine');
    assert.equal((await hr.put(`/api/offers/${o1.id}`).send({ fixedPay: 710000 })).status, 200); // HR may revise an approved offer; see versioning below
  });

  test('revision creates a new version, keeps the old terms in history, and needs approval again', async () => {
    let d = (await rec.get(`/api/offers/${o1.id}`)).body;
    assert.equal(d.version, 2); assert.equal(d.status, 'draft'); assert.equal(d.details.fixedPay, 710000);
    const rev = d.history.find((h) => h.action === 'revised');
    assert.equal(rev.snapshot.previous.fixedPay, 700000); assert.equal(rev.snapshot.version, 1);
    let r = await rec.post(`/api/offers/${o1.id}/submit`); assert.equal(r.body.version, 2);
    assert.equal(r.body.approvals.filter((x) => x.version === 2).length, 1);
    // rejection returns it to the preparer with the reason recorded
    const aid = r.body.approvals.find((x) => x.version === 2).id;
    r = await hr.post(`/api/offers/${o1.id}/approvals/${aid}/reject`).send({ comments: 'Joining date too early' });
    assert.equal(r.body.status, 'draft');
    d = (await rec.get(`/api/offers/${o1.id}`)).body;
    assert.ok(d.history.some((h) => h.action === 'approval_rejected' && /too early/.test(h.detail)));
    r = await rec.put(`/api/offers/${o1.id}`).send({ joiningDate: new Date(Date.now() + 45 * 864e5).toISOString().slice(0, 10) });
    assert.equal(r.body.version, 3);
    await rec.post(`/api/offers/${o1.id}/submit`);
    const o = await approveAll(o1.id);
    assert.equal(o.status, 'approved'); assert.equal(o.version, 3);
  });

  test('dispatch: only HR/Super Admin send; the candidate is emailed the portal link and letter', async () => {
    sent = [];
    const r = await hr.post(`/api/offers/${o1.id}/send`);
    assert.equal(r.status, 200); assert.equal(r.body.status, 'sent'); assert.ok(r.body.expiresAt);
    const m = mailTo(a1.email).at(-1);
    assert.match(m.subject, /Your offer/); assert.match(m.text, /careers\/access\?token=/); assert.equal(m.attachments[0].filename, 'offer-letter.pdf'); assert.equal(m.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await rec.get(`/api/recruitment/applications/${a1.appId}`)).body.stage, 'Offered');
    assert.equal((await hr.post(`/api/offers/${o1.id}/send`)).status, 409); // only once
  });

  test('over budget: Finance and Leadership approval is required before dispatch', async () => {
    const a = await selected();
    const o = await draft(a, { fixedPay: 1000000, variablePay: 200000 });
    assert.equal(o.budget.exceeds, true);
    let r = await rec.post(`/api/offers/${o.id}/submit`);
    assert.deepEqual(r.body.approvals.map((x) => x.stage), ['HR', 'Finance', 'Leadership']);
    assert.ok(r.body.approvals.every((x) => x.reason === (x.stage === 'HR' ? 'standard' : 'over_budget')));
    const [h, f, l] = r.body.approvals;
    assert.equal((await admin.post(`/api/offers/${o.id}/approvals/${f.id}/approve`).send({})).status, 409); // order matters
    assert.equal((await hr.post(`/api/offers/${o.id}/approvals/${h.id}/approve`).send({})).status, 200);
    assert.equal((await hr.post(`/api/offers/${o.id}/approvals/${f.id}/approve`).send({})).status, 403); // HR is not Finance
    let s = await hr.post(`/api/offers/${o.id}/send`); assert.equal(s.status, 409); // HR alone is not enough
    assert.equal((await admin.post(`/api/offers/${o.id}/approvals/${f.id}/approve`).send({ comments: 'Budget exception OK' })).status, 200);
    s = await admin.post(`/api/offers/${o.id}/send`); assert.equal(s.status, 409); assert.match(s.body.error, /approved offer|all approvals|over the requisition budget/i);
    assert.equal((await admin.post(`/api/offers/${o.id}/approvals/${l.id}/approve`).send({})).status, 200);
    // even with every row approved, a tampered chain does not get through: remove the Finance approval and the send is refused
    await X.OfferApproval.updateOne({ _id: f.id }, { status: 'pending' });
    assert.equal((await admin.post(`/api/offers/${o.id}/send`)).status, 409);
    await X.OfferApproval.updateOne({ _id: f.id }, { status: 'approved' });
    assert.equal((await admin.post(`/api/offers/${o.id}/send`)).status, 200);
    const d = (await admin.get(`/api/offers/${o.id}`)).body;
    assert.deepEqual(d.approvals.map((x) => x.decidedByName), ['Priya Menon', (await User.findOne({ email: 'admin@demohrms.com' })).name, (await User.findOne({ email: 'admin@demohrms.com' })).name]);
  });

  test('a requisition with no budget cannot be checked, so it needs Finance too', async () => {
    const a = await selected();
    await M.JobRequisition.updateOne({ _id: jobId }, { $unset: { salaryMax: 1 } });
    const o = await draft(a, { fixedPay: 100000, variablePay: 0 });
    await M.JobRequisition.updateOne({ _id: jobId }, { salaryMax: 900000 });
    assert.equal(o.budget.exceeds, true);
    await rec.put(`/api/offers/${o.id}`).send({ fixedPay: 100000 }); // revalidated against the restored budget
    assert.equal((await rec.get(`/api/offers/${o.id}`)).body.budget.exceeds, false);
    assert.equal((await rec.post(`/api/offers/${o.id}/withdraw`).send({ reason: 'test cleanup' })).status, 200);
  });
});

describe('candidate offer portal', () => {
  let a, o, v;
  const mine = async (id) => (await a.c.get(`/api/careers/me/offers/${id}`)).body;
  test('candidate sees only their own sent offer; viewing marks it viewed', async () => {
    a = await selected();
    o = await draft(a);
    await rec.post(`/api/offers/${o.id}/submit`); await approveAll(o.id);
    const stranger = await apply();
    await hr.post(`/api/offers/${o.id}/send`);
    assert.equal((await stranger.c.get(`/api/careers/me/offers/${o.id}`)).status, 404);
    assert.equal((await stranger.c.post(`/api/careers/me/offers/${o.id}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'Eve' })).status, 404);
    assert.equal((await stranger.c.get('/api/careers/me/offers')).body.items.length, 0);
    assert.equal((await request(app).get(`/api/careers/me/offers/${o.id}`)).status, 401);
    assert.equal((await X.OfferRecord.findById(o.id)).status, 'sent');
    const view = await mine(o.id);
    assert.equal(view.status, 'viewed'); v = view.version; assert.equal(view.canAct, true);
    assert.ok(!('budget' in view) && !('approvals' in view) && !JSON.stringify(view).includes('exceeds'), 'internal budget and approvals stay private');
    assert.equal(view.details.fixedPay, 700000);
    const pdf = await a.c.get(`/api/careers/me/offers/${o.id}/letter`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(pdf.status, 200); assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await stranger.c.get(`/api/careers/me/offers/${o.id}/letter`)).status, 404);
  });

  test('questions and negotiation are not acceptance', async () => {
    const url = `/api/careers/me/offers/${o.id}`;
    sent = [];
    assert.equal((await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'nope', message: 'hello there' })).status, 400);
    assert.equal((await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'negotiation', message: 'hi' })).status, 400);
    let r = await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'clarification', message: 'What does variable pay depend on?' });
    assert.equal(r.status, 200); assert.equal(r.body.status, 'viewed'); // a question changes nothing
    r = await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'joining_date', message: 'Need to serve notice', proposedJoiningDate: '2020-01-01' });
    assert.equal(r.status, 400);
    r = await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'joining_date', message: 'Need to serve notice', proposedJoiningDate: new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10) });
    assert.equal(r.body.status, 'negotiation_requested');
    r = await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'negotiation', message: 'Could the fixed pay be 8,00,000?' });
    assert.equal(r.body.status, 'negotiation_requested'); assert.equal(r.body.requests.length, 3);
    assert.equal(await X.OfferSignature.countDocuments({ offerId: o.id }), 0, 'nothing was signed');
    assert.equal((await rec.get(`/api/recruitment/applications/${a.appId}`)).body.stage, 'Offered');
    assert.ok(mailTo('rec@demohrms.com').some((m) => /negotiation/i.test(m.subject)), 'the preparer is emailed');
    const d = (await rec.get(`/api/offers/${o.id}`)).body;
    assert.equal(d.status, 'negotiation_requested'); assert.equal(d.requests.length, 3);
  });

  test('digital acceptance: signature rules, version check, identity, and a signed letter', async () => {
    const url = `/api/careers/me/offers/${o.id}`;
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v })).status, 400);
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'typed', typedName: ' ' })).status, 400);
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'drawn', image: 'data:image/png;base64,AAAA' })).status, 400); // not a PNG
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'drawn', image: 'data:text/html;base64,PGI+' })).status, 400);
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v + 1, agree: true, method: 'typed', typedName: 'Cand' })).status, 409); // wrong version
    // the recruiter revises the offer meanwhile: the old version can no longer be accepted, and the candidate sees nothing until it is re-sent
    assert.equal((await rec.put(`/api/offers/${o.id}`).send({ fixedPay: 720000 })).body.version, 2);
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'typed', typedName: 'Cand' })).status, 404);
    await rec.post(`/api/offers/${o.id}/submit`); await approveAll(o.id);
    assert.equal((await hr.post(`/api/offers/${o.id}/send`)).status, 200);
    let cur = await mine(o.id);
    assert.equal(cur.version, 2); assert.equal(cur.details.fixedPay, 720000); v = cur.version;
    assert.equal((await a.c.post(`${url}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'Cand' })).status, 409);

    sent = [];
    const r = await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'drawn', image: PNG });
    assert.equal(r.status, 200); assert.equal(r.body.status, 'accepted'); assert.equal(r.body.signature.method, 'drawn');
    const sig = await X.OfferSignature.findOne({ offerId: o.id });
    assert.equal(sig.version, 2); assert.equal(sig.email, a.email); assert.ok(sig.candidateName); assert.ok(sig.acceptedAt); assert.equal(sig.method, 'drawn'); assert.ok(sig.image.startsWith('data:image/png'));
    assert.equal((await rec.get(`/api/recruitment/applications/${a.appId}`)).body.stage, 'Hired');
    assert.equal((await a.c.post(`${url}/accept`).send({ version: v, agree: true, method: 'typed', typedName: 'Cand' })).status, 409); // only once
    assert.equal((await a.c.post(`${url}/decline`).send({ version: v })).status, 409);
    assert.equal((await a.c.post(`${url}/negotiate`).send({ version: v, kind: 'negotiation', message: 'too late now' })).status, 409);
    assert.match(mailTo(a.email)[0].subject, /Offer accepted/); assert.ok(mailTo('rec@demohrms.com').some((m) => /accepted/i.test(m.subject)));
    const d = (await rec.get(`/api/offers/${o.id}`)).body;
    assert.equal(d.signature.email, a.email); assert.equal(d.signature.version, 2);
    assert.deepEqual(d.history.map((h) => h.action).filter((x) => ['sent', 'viewed', 'accepted', 'revised'].includes(x)), ['sent', 'viewed', 'revised', 'sent', 'viewed', 'accepted']);
    const pdf = await a.c.get(`${url}/letter`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d2) => c.push(d2)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(pdf.status, 200);
    assert.equal((await rec.post(`/api/offers/${o.id}/withdraw`).send({})).status, 409); // an accepted offer cannot be withdrawn
  });

  test('typed signature, decline with a reason, and withdrawal', async () => {
    const mk = async () => { const x = await selected(); const off = await draft(x); await rec.post(`/api/offers/${off.id}/submit`); await approveAll(off.id); await hr.post(`/api/offers/${off.id}/send`); return { x, off }; };
    let { x, off } = await mk();
    sent = [];
    let r = await x.c.post(`/api/careers/me/offers/${off.id}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'Typed Name' });
    assert.equal(r.body.signature.name, 'Typed Name');
    ({ x, off } = await mk());
    sent = [];
    r = await x.c.post(`/api/careers/me/offers/${off.id}/decline`).send({ version: 1, reason: 'Better offer elsewhere' });
    assert.equal(r.body.status, 'declined');
    assert.equal((await rec.get(`/api/recruitment/applications/${x.appId}`)).body.stage, 'Rejected');
    assert.ok(mailTo('rec@demohrms.com').some((m) => /declined/i.test(m.subject)));
    assert.equal((await rec.get(`/api/offers/${off.id}`)).body.declineReason, 'Better offer elsewhere');
    // a declined application can get a fresh offer later
    ({ x, off } = await mk());
    sent = [];
    r = await rec.post(`/api/offers/${off.id}/withdraw`).send({ reason: 'Role on hold' });
    assert.equal(r.body.status, 'withdrawn'); assert.match(mailTo(x.email)[0].subject, /withdrawn/i);
    assert.equal((await x.c.post(`/api/careers/me/offers/${off.id}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'X Y' })).status, 409);
  });

  test('offers expire: the candidate and the preparer are told once, and it can no longer be accepted', async () => {
    const x = await selected(); const off = await draft(x);
    await rec.post(`/api/offers/${off.id}/submit`); await approveAll(off.id); await hr.post(`/api/offers/${off.id}/send`);
    await X.OfferRecord.updateOne({ _id: off.id }, { expiresAt: new Date(Date.now() - 1000) });
    sent = [];
    const v2 = await x.c.get(`/api/careers/me/offers/${off.id}`);
    assert.equal(v2.body.status, 'expired'); assert.equal(v2.body.canAct, false);
    assert.equal((await x.c.post(`/api/careers/me/offers/${off.id}/accept`).send({ version: 1, agree: true, method: 'typed', typedName: 'Late One' })).status, 409);
    assert.equal(mailTo(x.email).filter((m) => /expired/i.test(m.subject)).length, 1);
    assert.ok(mailTo('rec@demohrms.com').some((m) => /expired/i.test(m.subject)));
    assert.equal(await I.expireOffers(), 0); assert.equal(mailTo(x.email).filter((m) => /expired/i.test(m.subject)).length, 1, 'idempotent');
  });
});

describe('tenant isolation', () => {
  test('another organization reaches none of the interview or offer data', async () => {
    const sch = (await rec.get('/api/interviews/schedules')).body.items[0];
    const offer = (await admin.get('/api/offers')).body.items[0];
    assert.ok(sch && offer);
    assert.equal((await acme.get(`/api/interviews/schedules/${sch.id}`)).status, 404);
    assert.equal((await acme.get(`/api/interviews/schedules/${sch.id}/feedback`)).status, 404);
    assert.equal((await acme.post(`/api/interviews/schedules/${sch.id}/cancel`).send({})).status, 404);
    assert.deepEqual((await acme.get('/api/interviews/schedules')).body.items, []);
    assert.equal((await acme.get(`/api/offers/${offer.id}`)).status, 404);
    assert.equal((await acme.get(`/api/offers/${offer.id}/letter`)).status, 404);
    assert.deepEqual((await acme.get('/api/offers')).body.items, []);
    assert.equal((await acme.post(`/api/offers/${offer.id}/send`)).status, 404);
    const aTemplates = (await acme.get('/api/offers/templates')).body.items;
    assert.equal(aTemplates.length, 1); assert.ok(!(await X.OfferTemplate.find({ organizationId: org._id }).distinct('_id')).map(String).includes(String(aTemplates[0]._id)));
    // a candidate session of one organization means nothing at another, even for the same email address
    const c = await candidate('cand1@example.com');
    const cookie = c.jar.getCookies({ domain: '127.0.0.1', path: '/api/careers', secure: false, script: false }).toString();
    assert.equal((await request(app).get('/api/careers/me/offers').set('Host', ACME).set('Cookie', cookie)).status, 401);
    for (const m of [X.InterviewRound, X.InterviewScorecard, X.InterviewSchedule, X.InterviewerAssignment, X.InterviewFeedback, X.OfferTemplate, X.OfferRecord, X.OfferApproval, X.OfferSignature, X.OfferHistory])
      assert.equal(await m.countDocuments({ organizationId: { $exists: false } }), 0, m.modelName);
  });
});
