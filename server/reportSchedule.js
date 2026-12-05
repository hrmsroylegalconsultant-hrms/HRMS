// Phase 8: scheduled reports. HR/Admin set up "this report, these filters, this often, to these people, in this format"; the scheduler builds the file
// with the *creator's* own access (so a schedule can never show more than its owner may see), keeps it, emails it when SMTP is configured, and
// tells the recipients in the app. Date ranges are relative ("period") so every run covers the right days.
const { PassThrough } = require('stream');
const { Organization, ReportSchedule, ReportRun, User, Employee, Notification, REPORT_FORMATS, REPORT_FREQUENCIES } = require('./models');
const A = require('./attendance');
const R = require('./reports');
const X = require('./reportExport');
const storage = require('./storage');
const { HttpError, bad } = require('./lib');
const { isEnabled } = require('./entitlements');

const PERIODS = { yesterday: 'Yesterday', last_7_days: 'Last 7 days', last_30_days: 'Last 30 days', month_to_date: 'Month to date', previous_month: 'Previous month' };
const FILTER_KEYS = ['employeeCode', 'departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'employeeId', 'shiftId', 'leaveTypeId', 'status', 'type', 'employmentStatus', 'q'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KEEP_RUNS = 30;

// ---------- mail ----------
let mailer; // (message) => Promise; undefined until configured
const defaultMailer = () => {
  if (!process.env.SMTP_URL) return null;
  const t = require('nodemailer').createTransport(process.env.SMTP_URL);
  return (m) => t.sendMail({ from: process.env.MAIL_FROM || 'Roy Legal HRMS <no-reply@localhost>', ...m });
};
const setMailer = (fn) => { mailer = fn; };
const getMailer = () => (mailer === undefined ? (mailer = defaultMailer()) : mailer);

// ---------- timing ----------
const nextRun = (s, after, tz) => {
  const today = A.ymdIn(after, tz);
  for (let i = 0; i < 400; i++) {
    const ymd = A.addDays(today, i), dow = new Date(ymd).getUTCDay(), dom = +ymd.slice(8);
    if (s.frequency === 'weekly' && dow !== s.dayOfWeek) continue;
    if (s.frequency === 'monthly' && dom !== s.dayOfMonth) continue;
    const at = A.zonedToUtc(ymd, s.time, tz);
    if (at > after) return at;
  }
  return undefined;
};

const resolvePeriod = (period, today) => {
  if (period === 'yesterday') { const y = A.addDays(today, -1); return { from: y, to: y }; }
  if (period === 'last_7_days') return { from: A.addDays(today, -7), to: A.addDays(today, -1) };
  if (period === 'last_30_days') return { from: A.addDays(today, -30), to: A.addDays(today, -1) };
  if (period === 'month_to_date') return { from: today.slice(0, 8) + '01', to: today };
  const first = today.slice(0, 8) + '01', last = A.addDays(first, -1); // previous_month
  return { from: last.slice(0, 8) + '01', to: last };
};
// A report's own idea of "the period": a range, a day, a month or a year
const queryFor = (s, today) => {
  const { from, to } = resolvePeriod(s.period, today);
  return { ...s.filters, from, to, date: to, month: to.slice(0, 7), year: to.slice(0, 4) };
};

// ---------- validation ----------
const parseSchedule = async (env, b) => {
  const errors = {}, d = {};
  const name = String(b.name ?? '').trim().slice(0, 80);
  if (!name) errors.name = 'Enter a name';
  d.name = name;
  const rep = b.reportId === R.MUSTER.id ? R.MUSTER : R.REPORTS[b.reportId];
  if (!rep) errors.reportId = 'Choose a report';
  else if (R.moduleOfReport(rep.id) && !env.entitlements?.[R.moduleOfReport(rep.id)]) errors.reportId = 'This module is disabled for your organization';
  else if (!rep.roles.includes(env.role)) errors.reportId = 'You do not have access to this report';
  d.reportId = b.reportId;
  const f = {};
  if (b.filters && typeof b.filters === 'object') for (const k of FILTER_KEYS) if (b.filters[k] !== undefined && b.filters[k] !== '') f[k] = String(b.filters[k]).slice(0, 100);
  if (rep && !errors.reportId) { try { R.parseFilters({ ...f, ...queryFor({ period: 'yesterday', filters: {} }, env.ctx.today) }, env, rep); } catch (e) { errors.filters = e.fields ? Object.values(e.fields).join('; ') : 'Invalid filters'; } }
  if (b.filters?.columns && rep && rep.kind !== 'muster') f.columns = String(b.filters.columns).slice(0, 500);
  d.filters = f;
  if (!PERIODS[b.period]) errors.period = 'Choose a period'; d.period = b.period;
  if (!REPORT_FORMATS.includes(b.format)) errors.format = 'Choose Excel, CSV or PDF'; d.format = b.format;
  if (!REPORT_FREQUENCIES.includes(b.frequency)) errors.frequency = 'Choose daily, weekly or monthly'; d.frequency = b.frequency;
  if (b.frequency === 'weekly') { const w = Number(b.dayOfWeek); if (!Number.isInteger(w) || w < 0 || w > 6) errors.dayOfWeek = 'Choose a day'; else d.dayOfWeek = w; }
  if (b.frequency === 'monthly') { const m = Number(b.dayOfMonth); if (!Number.isInteger(m) || m < 1 || m > 28) errors.dayOfMonth = 'Choose a day from 1 to 28'; else d.dayOfMonth = m; }
  d.time = b.time === undefined ? '07:00' : b.time;
  if (!A.isHm(d.time)) errors.time = 'Use HH:MM (24-hour)';
  d.active = b.active === undefined ? true : !!b.active;
  // Recipients must be people in this organization: a schedule cannot mail data to an outside address
  const list = [...new Set((Array.isArray(b.recipients) ? b.recipients : String(b.recipients || '').split(/[,;\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (!list.length) errors.recipients = 'Add at least one recipient';
  else if (list.length > 20) errors.recipients = 'At most 20 recipients';
  else if (list.some((x) => !EMAIL.test(x))) errors.recipients = 'Enter valid email addresses';
  else {
    const known = new Set([...(await User.find({ organizationId: env.org, email: { $in: list }, status: 'active' }).select('email').lean()).map((u) => u.email), ...(await Employee.find({ organizationId: env.org, officialEmail: { $in: list } }).select('officialEmail').lean()).map((e) => e.officialEmail)]);
    const stranger = list.find((x) => !known.has(x));
    if (stranger) errors.recipients = `${stranger} is not a user in this organization`;
  }
  d.recipients = list;
  if (Object.keys(errors).length) throw bad(errors);
  return d;
};

const scheduleView = (s) => ({ id: String(s._id), name: s.name, reportId: s.reportId, reportTitle: s.reportId === R.MUSTER.id ? R.MUSTER.title : R.REPORTS[s.reportId]?.title || s.reportId, filters: s.filters, period: s.period, periodLabel: PERIODS[s.period], format: s.format,
  frequency: s.frequency, dayOfWeek: s.dayOfWeek, dayOfMonth: s.dayOfMonth, time: s.time, recipients: s.recipients, active: s.active, createdBy: s.createdByName, nextRunAt: s.active ? s.nextRunAt : null, lastRunAt: s.lastRunAt, lastStatus: s.lastStatus });
const runView = (r) => ({ id: String(r._id), at: r.at, status: r.status, rows: r.rows, recipients: r.recipients, error: r.error, format: r.format, from: r.from, to: r.to, file: r.file?.key ? { name: r.file.name, size: r.file.size } : null });

// ---------- running ----------
const collect = () => { const sink = new PassThrough(), chunks = []; sink.on('data', (c) => chunks.push(c)); const done = new Promise((res, rej) => { sink.on('end', res); sink.on('error', rej); }); return { sink, done, buffer: () => Buffer.concat(chunks) }; };

const runSchedule = async (s, { now = new Date() } = {}) => {
  const run = { organizationId: s.organizationId, schedule: s._id, name: s.name, reportId: s.reportId, format: s.format, at: now, status: 'failed', recipients: s.recipients.length };
  let env;
  try {
    const mod = R.moduleOfReport(s.reportId);
    if (mod && !(await isEnabled(s.organizationId, mod))) throw new Error('This module is disabled for the organization');
    const user = await User.findOne({ _id: s.createdBy, organizationId: s.organizationId, status: 'active' });
    if (!user || !R.HRR.includes(user.role)) { await ReportSchedule.updateOne({ _id: s._id }, { active: false }); throw new Error('The person who created this schedule no longer has access, so it was switched off'); }
    env = await R.envForUser(user);
    const muster = s.reportId === R.MUSTER.id, d = muster ? R.MUSTER : R.defOf(s.reportId, env), q = queryFor(s, env.ctx.today), f = R.parseFilters(q, env, d);
    Object.assign(run, { from: f.from, to: f.to });
    const out = collect();
    const rows = muster ? await X.exportMuster(env, f, s.format, out.sink, await R.musterLock(env, f.month)) : await X.exportReport(env, d, f, q, s.format, out.sink);
    await out.done;
    const buf = out.buffer(), name = X.fileName(s.reportId, f, s.format);
    Object.assign(run, { rows, file: { key: await storage.put(buf), name, mime: X.MIME[s.format].split(';')[0], size: buf.length } });
    const send = getMailer();
    run.status = 'generated';
    if (send) {
      try {
        await send({ to: s.recipients, subject: `${s.name} - ${d.title}`, text: `Attached: ${d.title} (${f.month || `${f.from} to ${f.to}`}).\nThis is a scheduled report from Roy Legal HRMS.`, attachments: [{ filename: name, content: buf, contentType: run.file.mime }] });
        run.status = 'delivered';
      } catch { run.error = 'The email could not be sent. The file is kept under Scheduled Reports'; run.status = 'failed'; }
    }
    const users = await User.find({ organizationId: s.organizationId, email: { $in: s.recipients }, status: 'active' }).select('_id').lean();
    if (users.length) await Notification.insertMany(users.map((u) => ({ organizationId: s.organizationId, userId: u._id, audience: 'user', title: 'Scheduled report ready', message: `${s.name}: ${d.title} for ${f.month || `${f.from} to ${f.to}`} is ready.` })));
    await R.logAudit(env, muster ? 'Muster Roll Generated' : 'Report Generated', `Report: ${s.reportId}; Scheduled: yes; Rows: ${rows}`);
    await R.logAudit(env, muster ? 'Muster Roll Exported' : 'Report Exported', `Report: ${s.reportId}; Format: ${s.format}; Scheduled: yes; Rows: ${rows}`);
  } catch (e) {
    run.error = run.error || (e instanceof HttpError || e.message?.startsWith('The person') ? e.message : 'The report could not be generated');
    if (!(e instanceof HttpError) && !e.message?.startsWith('The person')) console.error('scheduled report failed:', e.name, String(e.message).slice(0, 200));
  }
  const rec = await ReportRun.create(run);
  await ReportSchedule.updateOne({ _id: s._id }, { lastRunAt: now, lastStatus: run.status });
  const old = await ReportRun.find({ schedule: s._id }).sort({ at: -1 }).skip(KEEP_RUNS).select('file').lean();
  if (old.length) { await Promise.all(old.map((o) => storage.del(o.file?.key).catch(() => {}))); await ReportRun.deleteMany({ _id: { $in: old.map((o) => o._id) } }); }
  return rec;
};

// One pass of the scheduler: runs every active schedule that is due. Each is claimed first (by moving its next run), so two processes never both run it.
// (A run started by hand with "Run now" leaves the next scheduled time alone.)
const runDue = async (now = new Date()) => {
  const off = await Organization.find({ status: 'inactive' }).distinct('_id'); // inactive organizations run nothing
  const due = await ReportSchedule.find({ active: true, organizationId: { $nin: off }, nextRunAt: { $lte: now } }).limit(25).lean();
  const done = [];
  for (const s of due) {
    const tz = (await A.loadCtx(s.organizationId)).tz;
    const claimed = await ReportSchedule.findOneAndUpdate({ _id: s._id, nextRunAt: s.nextRunAt }, { nextRunAt: nextRun(s, now, tz) });
    if (claimed) done.push(await runSchedule(claimed, { now }));
  }
  return done;
};

let timer, busy = false;
const startSchedule = () => {
  if (timer) return;
  const tick = async () => { if (busy) return; busy = true; try { await runDue(); } catch (e) { console.error('report scheduler:', e.name, String(e.message).slice(0, 200)); } finally { busy = false; } };
  timer = setInterval(tick, 60_000); timer.unref();
  setTimeout(tick, 15_000).unref();
};

module.exports = { PERIODS, parseSchedule, nextRun, resolvePeriod, queryFor, scheduleView, runView, runSchedule, runDue, startSchedule, setMailer, getMailer };
