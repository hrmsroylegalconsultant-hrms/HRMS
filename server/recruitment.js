// Recruitment Foundation: the rules shared by the staff routes (routes/recruitment.js) and the public career portal (routes/careers.js).
const { Master, Employee, ApprovalWorkflow, User, Organization, Notification } = require('./models');
const M = require('./recruitmentModels');
const { token, hash } = require('./crypto');
const { getMailer } = require('./reportSchedule');
const { HttpError } = require('./lib');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LINK_MS = 24 * 3600e3; // emailed access links: single use, one day
const NOTIFY_LINK_MS = 3 * 24 * 3600e3; // links inside status emails live a little longer
const SESSION_MS = 2 * 3600e3;
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);

// ---------- pipeline ----------
// Seeds the default stages for an organization the first time they are needed; a later phase edits these rows.
const stages = async (orgId) => {
  let rows = await M.PipelineStage.find({ organizationId: orgId }).sort({ order: 1 }).lean();
  if (!rows.length) {
    await M.PipelineStage.insertMany(M.DEFAULT_STAGES.map((name, i) => ({ organizationId: orgId, name, order: i, kind: name === 'Hired' ? 'hired' : name === 'Rejected' ? 'rejected' : 'open' }))).catch((e) => { if (e.code !== 11000 && !e.writeErrors) throw e; });
    rows = await M.PipelineStage.find({ organizationId: orgId }).sort({ order: 1 }).lean();
  }
  return rows;
};

// ---------- who can see what ----------
const FULL = ['super_admin', 'hr_admin'];
// Mongo filter for the requisitions this user may see. Hiring managers: their own, their department's, ones they report on or must approve.
const requisitionScope = async (req) => {
  if (FULL.includes(req.role)) return {};
  const uid = req.user._id;
  if (req.role === 'recruiter') return { $or: [{ recruiterIds: uid }, { createdBy: uid }] };
  const emp = req.user.employeeId && (await Employee.findById(req.user.employeeId).select('departmentId').lean());
  const approving = req.user.employeeId ? await M.JobApproval.distinct('requisitionId', { approverEmployeeId: req.user.employeeId }) : [];
  const or = [{ createdBy: uid }, { hiringManagerId: uid }, { _id: { $in: approving } }];
  if (req.role === 'hiring_manager' && emp) { or.push({ departmentId: emp.departmentId }); or.push({ reportingManagerId: emp._id }); }
  return { $or: or };
};

// ---------- approvals ----------
const LEVEL_LABEL = { department_head: 'Department Head', reporting_manager: 'Reporting Manager', hr_manager: 'HR', business_unit_head: 'Business Unit Head', employee: 'Approver', role: 'Approval' };
// Rows for the requisition's approval chain: the organization's active "job_requisition" workflow, else Department Head -> Finance -> HR.
// A level that cannot be resolved to a person (no department head set) falls back to a role, so a requisition can never be left without an approver.
const buildApprovals = async (orgId, r) => {
  const [dept, fin, wf] = await Promise.all([Master.findById(r.departmentId).lean(), Master.findOne({ organizationId: orgId, kind: 'department', name: /^finance$/i }).lean(),
    ApprovalWorkflow.findOne({ organizationId: orgId, requestType: 'job_requisition', active: true }).lean()]);
  const rm = r.reportingManagerId && (await Employee.findById(r.reportingManagerId).select('departmentId businessUnitId').lean());
  const bu = rm?.businessUnitId && (await Master.findById(rm.businessUnitId).lean());
  const raw = wf?.levels?.length
    ? [...wf.levels].filter((l) => l.active).sort((a, b) => a.sequence - b.sequence).map((l) => ({
      stage: l.approverType === 'role' ? (l.role === 'hr_admin' ? 'HR' : 'Final Approval') : l.approverType === 'employee' && String(l.approverId) === String(fin?.headId) ? 'Finance' : LEVEL_LABEL[l.approverType],
      who: { department_head: dept?.headId, reporting_manager: r.reportingManagerId, business_unit_head: bu?.headId, employee: l.approverId }[l.approverType], role: l.approverType === 'role' ? l.role : l.approverType === 'hr_manager' ? 'hr_admin' : undefined }))
    : [{ stage: 'Department Head', who: dept?.headId }, { stage: 'Finance', who: fin?.headId, role: 'super_admin' }, { stage: 'HR', role: 'hr_admin' }];
  const rows = [];
  for (const l of raw) {
    if (l.who && rows.some((x) => String(x.approverEmployeeId) === String(l.who))) continue; // one person never approves twice
    rows.push({ stage: l.stage, approverEmployeeId: l.who || undefined, role: l.who ? undefined : l.role || 'hr_admin' });
  }
  return rows.map((x, i) => ({ ...x, sequence: i + 1, organizationId: orgId, requisitionId: r._id }));
};
// May this user decide this approval row? Named approver, or the role the level names. Super Admin may always decide.
const canDecide = (req, a) => a.status === 'pending' && (req.role === 'super_admin' || (a.approverEmployeeId ? String(a.approverEmployeeId) === String(req.user.employeeId) : a.role === req.role));

const notifyUser = async (orgId, userId, title, message) => Notification.create({ organizationId: orgId, userId, audience: 'user', title, message });
const notifyApprover = async (orgId, a, title, message) => {
  const u = a.approverEmployeeId && (await User.findOne({ organizationId: orgId, employeeId: a.approverEmployeeId, status: 'active' }).select('_id').lean());
  if (u) return notifyUser(orgId, u._id, title, message);
  return Notification.create({ organizationId: orgId, audience: 'admins', title, message });
};

// ---------- candidate access ----------
const issueLink = async (orgId, email, { requisitionId, ms = LINK_MS } = {}) => {
  const t = token();
  await M.CandidateAccess.create({ organizationId: orgId, email, purpose: 'link', tokenHash: hash(t), requisitionId, expiresAt: new Date(Date.now() + ms) });
  return t;
};
// Exchanges a link for a session. Atomic, so a link can be used once even if two requests race.
const startSession = async (orgId, email, requisitionId) => {
  const sid = token();
  await M.CandidateAccess.create({ organizationId: orgId, email, purpose: 'session', tokenHash: hash(sid), requisitionId, expiresAt: new Date(Date.now() + SESSION_MS) });
  return { sid, email, requisitionId };
};
const redeemLink = async (orgId, t) => {
  const l = t && (await M.CandidateAccess.findOneAndUpdate({ organizationId: orgId, purpose: 'link', tokenHash: hash(String(t)), usedAt: null, expiresAt: { $gt: new Date() } }, { usedAt: new Date() }));
  if (!l) throw new HttpError(400, 'This link is invalid or has expired. Request a new one.');
  await M.CandidateAccount.updateOne({ organizationId: orgId, email: l.email, verifiedAt: null }, { verifiedAt: new Date() }); // opening the emailed link proves the address
  return startSession(orgId, l.email, l.requisitionId);
};
// Every candidate link points at the careers host (careers.<BASE_DOMAIN> or careers.<org>.<BASE_DOMAIN>); a host that is not under BASE_DOMAIN (local dev) is used as is.
const origin = (req) => {
  const host = req.get('host');
  const hostname = host.split(':')[0].toLowerCase();
  const base = require('./tenant').baseDomain();
  const isBaseOrSub = hostname === base || hostname.endsWith('.' + base);
  const careers = /^careers\./.test(hostname) || !isBaseOrSub;
  return `${req.protocol}://${careers ? '' : 'careers.'}${host}`;
};

// ---------- mail (the same SMTP transport the scheduled reports use) ----------
// Records the message on the application either way; delivery says whether it left (sent), had nowhere to go (not_configured) or failed.
const sendMail = async (to, subject, text, extra = {}) => { // extra: attachments / icalEvent for calendar invitations
  const orgId = require('./tenantScope').tenantOrg();
  const mail = (orgId && (await require('./mailSettings').mailerFor(orgId))) || getMailer(); // the organization's own mail server first, else the platform default
  if (!mail) { if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') console.log(`[mail not configured] to ${to}: ${subject}\n${text}`); return 'not_configured'; }
  try { await mail({ to, subject, text, ...extra }); return 'sent'; } catch { return 'failed'; }
};
const orgName = async (orgId) => (await Organization.findById(orgId).select('name').lean())?.name || 'the organization';
// Emails the candidate and keeps a copy on the application (what they see under "Messages" in the portal).
const emailCandidate = async (req, app, profile, kind, subject, lines, extra) => {
  const tpl = await require('./hiringConfig').emailTemplate(req.org, kind, app, profile); // a published e-mail template (Recruitment Phase 4) replaces the built-in wording
  if (tpl) { subject = tpl.subject; lines = tpl.lines; }
  const link = `${origin(req)}/careers/access?token=${await issueLink(req.org, profile.email, { ms: NOTIFY_LINK_MS })}`;
  const body = `Hello ${profile.name},\n\n${lines.join('\n\n')}\n\nView your application: ${link}\n(This secure link works once and expires in 3 days. You can always request a new one on the career page.)\n\n${await orgName(req.org)}`;
  const delivery = await sendMail(profile.email, subject, body, extra);
  await app.constructor.updateOne({ _id: app._id }, { $push: { communications: { kind, template: tpl?.ref, subject, body: body.replace(link, '[secure link]'), delivery } } });
  return delivery;
};

// ---------- screening ----------
// Checks answers against the questions; returns the cleaned answers plus knockout results. Throws field errors for missing required answers.
const evaluate = (questions, given) => {
  const errors = {}, answers = [], reasons = [];
  for (const q of questions) {
    const raw = given?.[String(q._id)];
    const a = raw == null ? '' : String(raw).trim().slice(0, 2000);
    if (!a) { if (q.required) errors[`q_${q._id}`] = 'This question is required'; continue; }
    if (q.type === 'dropdown' && !q.options.includes(a)) { errors[`q_${q._id}`] = 'Choose one of the options'; continue; }
    if (q.type === 'yes_no' && !['Yes', 'No'].includes(a)) { errors[`q_${q._id}`] = 'Answer Yes or No'; continue; }
    const passed = q.knockout ? q.knockoutAnswers.some((k) => k.toLowerCase() === a.toLowerCase()) : true;
    if (!passed) reasons.push(q.text);
    answers.push({ questionId: q._id, question: q.text, answer: a, knockout: q.knockout, passed });
  }
  return { errors, answers, reasons };
};

// An application this user may see (recruiters/hiring managers only within their scope of requisitions); 404 otherwise.
const loadApplication = async (req, id) => {
  const s = await requisitionScope(req);
  const a = require('mongoose').isValidObjectId(id) && (await M.CandidateApplication.findOne({ _id: id }));
  if (!a || (Object.keys(s).length && !(await M.JobRequisition.exists({ $and: [{ _id: a.requisitionId }, s] })))) throw new HttpError(404, 'Application not found');
  return a;
};
// Moves an application to a pipeline stage and records who did it. `by` null = the system or the candidate.
const moveStage = async (orgId, a, toName, { by, byName, note } = {}) => {
  if (a.stage === toName) return false;
  const from = a.stage;
  a.stage = toName; a.stageChangedAt = new Date();
  await a.save();
  await M.ApplicationStageHistory.create({ organizationId: orgId, applicationId: a._id, from, to: toName, by, byName, note });
  return true;
};

module.exports = { loadApplication, moveStage, orgName, EMAIL, phoneKey, stages, FULL, requisitionScope, buildApprovals, canDecide, notifyUser, notifyApprover, issueLink, redeemLink, startSession, origin, sendMail, emailCandidate, evaluate, SESSION_MS };
