// Recruitment Phase 2 rules shared by the staff routes (routes/interviews.js, routes/offers.js) and the candidate portal (routes/careers.js).
const PDFDocument = require('pdfkit');
const { Master, Employee, User, Organization } = require('./models');
const M = require('./recruitmentModels');
const X = require('./interviewModels');
const R = require('./recruitment');
const { baseDomain } = require('./tenant');
const { HttpError } = require('./lib');

const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const L = (s) => String(s || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const money = (n) => `INR ${Number(n || 0).toLocaleString('en-IN')}`;
const URL_RE = /^https?:\/\/[^\s]{3,500}$/i;

// ---------- activity ----------
const log = (schedule, by, action, detail) => schedule.activity.push({ by, action, detail });

// ---------- meeting links ----------
// Google Meet / Teams links can only be generated through the organization's own Google or Microsoft app, so generation is a hook:
// setLinkProvider('google_meet', async ({ schedule }) => url). Until one is registered, a link must be pasted in.
const providers = {};
const setLinkProvider = (platform, fn) => { if (fn) providers[platform] = fn; else delete providers[platform]; };
const resolveLink = async (platform, manual, ctx) => {
  const link = clip(manual, 500);
  if (platform === 'in_person') return { meetingLink: link || undefined, linkSource: 'manual' }; // the venue
  if (link) { if (!URL_RE.test(link)) throw Object.assign(new HttpError(400, 'Validation failed'), { fields: { meetingLink: 'Enter a full link starting with https://' } }); return { meetingLink: link, linkSource: 'manual' }; }
  if (!providers[platform]) throw new HttpError(409, `No ${L(platform)} integration is connected for this organization, so a link cannot be generated. Paste the meeting link instead.`);
  return { meetingLink: await providers[platform](ctx), linkSource: 'generated' };
};

// ---------- calendar invitations ----------
const icsDate = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const ics = ({ uid, sequence, method, start, end, summary, description, location, organizer, attendees }) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//HRMS Recruitment//EN', `METHOD:${method}`, 'BEGIN:VEVENT', `UID:${uid}`, `SEQUENCE:${sequence}`, `DTSTAMP:${icsDate(new Date())}`,
  `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`, `SUMMARY:${icsText(summary)}`, `DESCRIPTION:${icsText(description)}`, ...(location ? [`LOCATION:${icsText(location)}`] : []),
  ...(organizer ? [`ORGANIZER:mailto:${organizer}`] : []), ...attendees.map((a) => `ATTENDEE;RSVP=TRUE:mailto:${a}`), `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

// Sends the invitation (method REQUEST) or cancellation (CANCEL) to the candidate and every interviewer. Never throws: mail trouble must not undo a booking.
const sendInvites = async (req, schedule, method) => {
  const [profile, app, job, ass] = await Promise.all([M.CandidateProfile.findById(schedule.candidateId), M.CandidateApplication.findById(schedule.applicationId),
    M.JobRequisition.findById(schedule.requisitionId).select('title').lean(), X.InterviewerAssignment.find({ scheduleId: schedule._id }).lean()]);
  const users = await User.find({ _id: { $in: ass.map((a) => a.userId) } }).select('name email').lean();
  const cancel = method === 'CANCEL';
  const cal = ics({ uid: `interview-${schedule._id}@${baseDomain()}`, sequence: schedule.sequence, method, start: schedule.start, end: schedule.end, summary: `Interview: ${schedule.roundName} - ${profile.name} (${job.title})`,
    description: [schedule.instructions, schedule.meetingLink && `Join: ${schedule.meetingLink}`].filter(Boolean).join('\n'), location: schedule.meetingLink,
    organizer: req.user?.email, attendees: [profile.email, ...users.map((u) => u.email)] });
  const extra = { icalEvent: { method, content: cal } };
  const when = `${new Date(schedule.start).toUTCString()} (${schedule.durationMin} minutes)`;
  try {
    await R.emailCandidate(req, app, profile, cancel ? 'interview_cancelled' : 'interview_confirmed', cancel ? `Interview cancelled: ${job.title}` : `Interview confirmed: ${job.title}`,
      cancel ? [`Your ${schedule.roundName} interview for ${job.title} on ${when} has been cancelled.`, ...(schedule.cancelReason ? [schedule.cancelReason] : [])]
        : [`Your ${schedule.roundName} interview for ${job.title} is confirmed for ${when}.`, ...(schedule.meetingLink ? [`Meeting: ${schedule.meetingLink}`] : []), ...(schedule.instructions ? [schedule.instructions] : []), 'A calendar invitation is attached.'], extra);
    for (const u of users) {
      await R.sendMail(u.email, cancel ? `Interview cancelled: ${profile.name}` : `Interview: ${profile.name} - ${schedule.roundName}`,
        `${cancel ? 'Cancelled' : 'Scheduled'}: ${schedule.roundName} interview with ${profile.name} for ${job.title}\nWhen: ${when}\n${schedule.meetingLink ? `Where: ${schedule.meetingLink}\n` : ''}${schedule.notes ? `Notes: ${schedule.notes}\n` : ''}`, extra);
      await R.notifyUser(req.org, u._id, cancel ? 'Interview cancelled' : 'Interview scheduled', `${schedule.roundName} with ${profile.name} - ${when}`);
    }
  } catch (e) { console.error('interview invite failed:', e.message); }
};

// ---------- booking and conflicts ----------
// Interviewers who are already booked for any part of [start, end)
const busy = async (orgId, userIds, start, end, exceptSchedule) => X.InterviewerAssignment.find({ organizationId: orgId, userId: { $in: userIds }, booked: true, start: { $lt: end }, end: { $gt: start }, ...(exceptSchedule ? { scheduleId: { $ne: exceptSchedule } } : {}) }).distinct('userId');
const conflictError = async (ids) => {
  const names = (await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => u.name);
  return new HttpError(409, `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} already booked at that time`);
};
// Reserves the interviewers and marks the schedule scheduled. All or nothing.
const book = async (orgId, schedule, start) => {
  const s = new Date(start), e = new Date(s.getTime() + schedule.durationMin * 60000);
  const ass = await X.InterviewerAssignment.find({ scheduleId: schedule._id });
  if (!ass.length) throw new HttpError(409, 'Assign at least one interviewer first');
  const clash = await busy(orgId, ass.map((a) => a.userId), s, e, schedule._id);
  if (clash.length) throw await conflictError(clash);
  const done = [];
  try {
    for (const a of ass) { await X.InterviewerAssignment.updateOne({ _id: a._id }, { booked: true, start: s, end: e }); done.push(a._id); }
  } catch (err) {
    await X.InterviewerAssignment.updateMany({ _id: { $in: done } }, { booked: false, $unset: { start: 1, end: 1 } });
    if (err.code === 11000) throw new HttpError(409, 'An interviewer was just booked for that time. Choose another slot.');
    throw err;
  }
  Object.assign(schedule, { status: 'scheduled', start: s, end: e, preferredSlot: undefined, sequence: schedule.sequence + 1 });
};
const release = (scheduleId) => X.InterviewerAssignment.updateMany({ scheduleId }, { booked: false, $unset: { start: 1, end: 1 } });
// Slots still free for every interviewer (offered slots go stale as the panel gets booked elsewhere)
const freeSlots = async (orgId, schedule) => {
  const ids = (await X.InterviewerAssignment.find({ scheduleId: schedule._id }).lean()).map((a) => a.userId);
  const out = [];
  for (const sl of schedule.slots) if (new Date(sl.start) > new Date() && !(await busy(orgId, ids, new Date(sl.start), new Date(sl.end), schedule._id)).length) out.push({ start: sl.start, end: sl.end });
  return out;
};
// An interview whose time has passed with no result becomes "feedback pending"
const settle = (orgId) => X.InterviewSchedule.updateMany({ organizationId: orgId, status: 'scheduled', end: { $lt: new Date() } }, { status: 'feedback_pending' });

// ---------- pipeline ----------
const EARLY = ['New', 'Shortlisted', 'Screening'];
const advanceToInterviewing = async (req, app) => {
  if (EARLY.includes(app.stage) && (await R.stages(req.org)).some((s) => s.name === 'Interviewing')) await R.moveStage(req.org, app, 'Interviewing', { by: req.user._id, byName: req.user.name, note: 'Interview scheduled' });
};

// ---------- offers ----------
const render = (text, v) => String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (v[k] ?? ''));
// The offer's CTC table, worked out from the organization's configured salary structure (Compensation) for this annual CTC. Empty when no structure is set up.
const ctcBreakup = async (orgId, annualCtc) => {
  const { CtcComponent, PfConfig, WageRule } = require('./models');
  const C = require('./ctc');
  const [components, pfConfigs, wageRules] = await Promise.all([CtcComponent.find({ organizationId: orgId }).lean(), PfConfig.find({ organizationId: orgId }).lean(), WageRule.find({ organizationId: orgId, status: 'active' }).lean()]);
  if (!components.length || !(annualCtc > 0)) return [];
  try {
    const res = C.calculate({ components, pfConfigs, wageRules, ctx: { asOf: new Date(), inputs: { ANNUAL_CTC: annualCtc }, state: '' } });
    return res.components.filter((l) => l.includeInCtc !== false && ['earning', 'employer_contribution'].includes(l.type) && l.annual > 0).map(({ code, name, type, monthly, annual }) => ({ code, name, type, monthly, annual }));
  } catch (e) { return []; } // a structure that cannot be calculated leaves the table out rather than blocking the offer
};
const ctcText = (rows) => (rows?.length ? [...rows.map((c) => `${c.name}: ${money(c.monthly)} per month, ${money(c.annual)} per year`), `Total CTC: ${money(rows.reduce((t, c) => t + (c.annual || 0), 0))} per year`].join('\n') : '');
const offerVars = (o, orgName) => {
  const d = o.details;
  return { candidateName: d.candidateName, jobTitle: d.jobTitle, designation: d.designation || d.jobTitle, department: d.department, location: d.location, employmentType: L(d.employmentType), reportingManager: d.reportingManager,
    joiningDate: d.joiningDate ? new Date(d.joiningDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' }) : '', fixedPay: money(d.fixedPay), variablePay: money(d.variablePay), totalPay: money(o.totalPay),
    benefits: (d.benefits || []).join(', '), ctcTable: ctcText(d.salary), organization: orgName, organizationName: orgName, validUntil: o.expiresAt ? new Date(o.expiresAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' }) : '',
    ...Object.fromEntries((d.terms || []).map((t) => [t.key, t.value])) };
};
// Total pay against the requisition's approved budget. A requisition with no budget cannot be checked, so it counts as over budget (Finance decides).
const budgetOf = (job, details) => {
  const total = Number(details.fixedPay || 0) + Number(details.variablePay || 0);
  const exceeds = job.salaryMax == null || total > job.salaryMax;
  return { totalPay: total, budget: { min: job.salaryMin ?? undefined, max: job.salaryMax ?? undefined, exceeds } };
};
// HR always approves; an over-budget offer also needs Finance and Leadership.
const offerChain = async (orgId, exceeds) => {
  const fin = await Master.findOne({ organizationId: orgId, kind: 'department', name: /^finance$/i }).lean();
  const rows = [{ stage: 'HR', role: 'hr_admin', reason: 'standard' }];
  if (exceeds) rows.push({ stage: 'Finance', approverEmployeeId: fin?.headId || undefined, role: fin?.headId ? undefined : 'super_admin', reason: 'over_budget' }, { stage: 'Leadership', role: 'super_admin', reason: 'over_budget' });
  return rows;
};
const offerLog = (orgId, offer, by, action, detail, snapshot) => X.OfferHistory.create({ organizationId: orgId, offerId: offer._id, version: offer.version, action, by: by?.name || by || 'System', byUserId: by?._id, detail, snapshot });

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// The formal letter as a PDF; includes the candidate's signature once accepted.
const letterPdf = async (offer, sig) => {
  const name = await R.orgName(offer.organizationId);
  const v = offerVars(offer, name), d = offer.details;
  const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `Offer letter - ${d.candidateName}` } });
  const chunks = []; doc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => doc.on('end', r));
  doc.fontSize(16).font('Helvetica-Bold').text(name).moveDown(0.2).fontSize(9).font('Helvetica').fillColor('#666').text(`Offer reference: ${String(offer._id).slice(-8).toUpperCase()}-v${offer.version}`).fillColor('#000').moveDown();
  doc.fontSize(13).font('Helvetica-Bold').text(render(offer.templateSubject, v)).moveDown(0.6);
  doc.fontSize(10.5).font('Helvetica').text(render(offer.templateBody, v), { lineGap: 3 }).moveDown();
  doc.font('Helvetica-Bold').text('Compensation').font('Helvetica');
  if (d.salary?.length && !/\{\{\s*ctcTable\s*\}\}/.test(offer.templateBody || '')) {
    const row = (a, b, c, bold) => { const y = doc.y; doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').text(a, 56, y, { width: 250 }).text(b, 310, y, { width: 90, align: 'right' }).text(c, 410, y, { width: 90, align: 'right' }); doc.y = y + 16; };
    doc.moveDown(0.3); row('Component', 'Monthly', 'Annual', true);
    for (const c of d.salary) row(c.name, money(c.monthly), money(c.annual));
    row('Total CTC', money(d.salary.reduce((t, c) => t + (c.monthly || 0), 0)), money(d.salary.reduce((t, c) => t + (c.annual || 0), 0)), true);
    doc.font('Helvetica').moveDown(0.3);
  }
  for (const [k, val] of [['Fixed pay (per year)', money(d.fixedPay)], ['Variable pay (per year)', money(d.variablePay)], ['Total (per year)', money(offer.totalPay)]]) doc.text(`${k}: ${val}`);
  if (d.benefits?.length) doc.moveDown(0.5).font('Helvetica-Bold').text('Benefits').font('Helvetica').list(d.benefits);
  if (d.terms?.length) doc.moveDown(0.5).font('Helvetica-Bold').text('Other terms').font('Helvetica').list(d.terms.map((t) => `${t.label}: ${t.value}`));
  doc.moveDown().text(`This offer is valid until ${v.validUntil}.`);
  if (sig) {
    doc.moveDown().font('Helvetica-Bold').text('Accepted by candidate').font('Helvetica');
    if (sig.method === 'drawn' && sig.image) { try { doc.image(Buffer.from(sig.image.split(',')[1], 'base64'), { fit: [200, 70] }); } catch { /* unreadable image: the typed identity below still stands */ } }
    else doc.font('Helvetica-Oblique').fontSize(16).text(sig.typedName).fontSize(10.5).font('Helvetica');
    doc.text(`${sig.candidateName} <${sig.email}>`).text(`Signed ${new Date(sig.acceptedAt).toUTCString()} (offer version ${sig.version})`);
  }
  doc.end(); await done;
  return Buffer.concat(chunks);
};

// ---------- notifications to the people who prepared the offer ----------
const notifyOwner = async (offer, title, text) => {
  if (!offer.createdBy) return;
  await R.notifyUser(offer.organizationId, offer.createdBy, title, text);
  const u = await User.findById(offer.createdBy).select('email').lean();
  if (u) await R.sendMail(u.email, title, text);
};
// A request-shaped object for work done outside a request (expiry job)
const asRequest = async (orgId) => {
  const org = await Organization.findById(orgId).select('subdomain').lean();
  return { org: orgId, protocol: 'https', get: () => `${org?.subdomain || 'app'}.${baseDomain()}` };
};
// Marks overdue offers expired and tells the candidate and the preparer. Idempotent; orgId omitted = every organization (cron).
const expireOffers = async (orgId, req) => {
  const { isEnabled } = require('./entitlements');
  const due = await X.OfferRecord.find({ ...(orgId ? { organizationId: orgId } : {}), status: { $in: X.OFFER_OPEN }, expiresAt: { $lt: new Date() } });
  for (const o of due) {
    if (!(await isEnabled(o.organizationId, 'recruitment'))) continue;
    const hit = await X.OfferRecord.findOneAndUpdate({ _id: o._id, status: { $in: X.OFFER_OPEN } }, { status: 'expired', decidedAt: new Date() });
    if (!hit) continue;
    await offerLog(o.organizationId, o, 'System', 'expired', 'The offer passed its validity date');
    const [profile, app] = await Promise.all([M.CandidateProfile.findById(o.candidateId), M.CandidateApplication.findById(o.applicationId)]);
    const r = req && String(req.org) === String(o.organizationId) ? req : await asRequest(o.organizationId);
    if (profile && app) await R.emailCandidate(r, app, profile, 'offer_expired', `Your offer has expired: ${o.details.jobTitle}`, [`The offer for ${o.details.jobTitle} passed its validity date and is no longer open. Please contact us if you are still interested.`]);
    await notifyOwner(o, 'Offer expired', `The offer to ${o.details.candidateName} for ${o.details.jobTitle} expired without a response.`);
  }
  return due.length;
};

module.exports = { ctcBreakup, clip, L, esc, log, setLinkProvider, resolveLink, ics, sendInvites, busy, conflictError, book, release, freeSlots, settle, advanceToInterviewing,
  render, offerVars, budgetOf, offerChain, offerLog, letterPdf, notifyOwner, expireOffers, asRequest, URL_RE, money };
