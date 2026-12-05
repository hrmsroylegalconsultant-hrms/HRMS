// Phase 7: attendance integrations (API / SQL / SFTP), employee mapping, unmapped records, sync logs and manual CSV/Excel import.
// Credentials are encrypted at rest, accepted on write only, and never returned: the API reports which secrets are set, never their values.
// Everything here is HR/Admin (permission `attendanceIntegration`); Managers and Employees get 403 from `can`.
const router = require('express').Router();
const express = require('express');
const { AttendanceIntegration, IntegrationSync, EmployeeMapping, ExternalPunch, Employee, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, can, audit, isId, esc, paging } = require('../lib');
const { requireModule } = require('../entitlements');
const A = require('../attendance');
const N = require('../integrations/normalize');
const AD = require('../integrations/adapters');
const T = require('../integrations/transports');
const I = require('../integrations/importer');
const S = require('../integrations/sync');

const guard = [auth, requireModule('attendance'), can('attendanceIntegration'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next))];
const bigJson = express.json({ limit: '15mb' });
const CI = { locale: 'en', strength: 2 };
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const nameOf = (e) => `${e.firstName} ${e.lastName}`;
const DAY_MS = 864e5;

// ======================================================================
// Integrations
// ======================================================================
const AUTH_TYPES = ['none', 'api_key', 'bearer', 'basic'], FORMATS = ['csv', 'excel', 'txt'], DELIMS = ['auto', ',', 'tab', '|', ';'];
const HOST = /^(?:[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[?[0-9a-fA-F:]+\]?$/;
const bool = (v) => v === true || v === 'true';

const view = (i, extra = {}) => ({
  id: i._id, name: i.name, type: i.type, vendor: i.vendor, enabled: i.enabled, status: i.enabled ? 'enabled' : 'disabled', health: i.health, lastError: i.lastError,
  lastSyncAt: i.lastSyncAt, lastSuccessAt: i.lastSuccessAt, nextSyncAt: i.enabled ? i.nextSyncAt : undefined, scheduleMinutes: i.scheduleMinutes, employeeMatch: i.employeeMatch,
  recordsProcessed: i.totals?.processed || 0, recordsImported: i.totals?.imported || 0, errors: i.totals?.errors || 0, syncing: !!i.syncing && +i.syncing > Date.now() - 15 * 6e4, ...extra,
});
const detail = (i) => view(i, { config: i.config, fields: i.config?.fields || {}, credentials: S.credFlags(S.readCreds(i)), createdAt: i.createdAt });

// Whitelists the settings of one type; nothing else (and never a secret) is stored in `config`.
const cleanConfig = (type, b, errors) => {
  const c = {}, req = (k, label) => { if (!c[k]) errors[k] = `${label} is required`; };
  const f = b.fields && typeof b.fields === 'object' ? b.fields : {};
  c.fields = Object.fromEntries(AD.FIELDS.map((k) => [k, str(f[k], 100)]));
  if (type === 'api') {
    c.url = str(b.url, 500);
    try { const u = new URL(c.url); if (!/^https?:$/.test(u.protocol)) throw 0; if (u.username || u.password) errors.url = 'Do not put a username or password in the URL'; } catch { errors.url = 'Enter a valid http:// or https:// URL'; }
    c.authType = AUTH_TYPES.includes(b.authType) ? b.authType : 'none';
    if (b.authType && !AUTH_TYPES.includes(b.authType)) errors.authType = 'Choose an authentication type';
    c.apiKeyHeader = str(b.apiKeyHeader, 60) || 'X-API-Key';
    if (!/^[A-Za-z0-9-]+$/.test(c.apiKeyHeader)) errors.apiKeyHeader = 'Use letters, numbers and hyphens only';
    Object.assign(c, { dataPath: str(b.dataPath, 100), fromParam: str(b.fromParam, 60), toParam: str(b.toParam, 60) });
  } else if (type === 'sql') {
    c.dialect = str(b.dialect, 20);
    if (!T.DIALECTS.includes(c.dialect)) errors.dialect = 'Choose MySQL, SQL Server or PostgreSQL';
    c.host = str(b.host, 253); if (!c.host) errors.host = 'Host is required'; else if (!HOST.test(c.host)) errors.host = 'Enter a valid host name or IP address';
    const port = b.port === '' || b.port == null ? T.DEFAULT_PORT[c.dialect] : Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'Enter a port between 1 and 65535'; else c.port = port;
    c.database = str(b.database, 128); req('database', 'Database');
    c.table = str(b.table, 128); if (!c.table) errors.table = 'Table or view is required'; else if (!T.identOk(c.table)) errors.table = 'Use letters, numbers and underscores only';
    c.ssl = bool(b.ssl); c.trustServerCertificate = bool(b.trustServerCertificate);
    c.incrementalBy = b.incrementalBy === 'id' ? 'id' : 'date';
  } else {
    c.host = str(b.host, 253); if (!c.host) errors.host = 'Host is required'; else if (!HOST.test(c.host)) errors.host = 'Enter a valid host name or IP address';
    const port = b.port === '' || b.port == null ? 22 : Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'Enter a port between 1 and 65535'; else c.port = port;
    c.remoteFolder = str(b.remoteFolder, 300) || '/';
    c.fileFormat = b.fileFormat; if (!FORMATS.includes(c.fileFormat)) errors.fileFormat = 'Choose CSV, Excel or TXT';
    c.filePattern = str(b.filePattern, 100) || '*';
    c.hasHeader = b.hasHeader !== false && b.hasHeader !== 'false';
    c.delimiter = DELIMS.includes(b.delimiter) ? b.delimiter : 'auto';
    c.hostFingerprint = str(b.hostFingerprint, 200);
  }
  return c;
};

// Required secrets for the chosen settings, given what is saved plus what is being sent.
const checkCreds = (type, config, creds, errors) => {
  const need = (k, label) => { if (!creds[k]) errors[k] = `${label} is required`; };
  if (type === 'api') {
    if (config.authType === 'api_key' || config.authType === 'bearer') need('apiKey', config.authType === 'bearer' ? 'Token' : 'API key');
    if (config.authType === 'basic') { need('username', 'Username'); need('password', 'Password'); }
  } else if (type === 'sql') { need('username', 'Username'); need('password', 'Password'); } else {
    need('username', 'Username');
    if (!creds.password && !creds.privateKey) errors.password = 'Enter a password or an SSH key';
  }
};

const parseBody = (b, existing) => {
  const errors = {};
  const type = existing ? existing.type : b.type;
  if (!['api', 'sql', 'sftp'].includes(type)) errors.type = 'Choose API, SQL Database or SFTP';
  const name = str(b.name, 80); if (!name) errors.name = 'Name is required';
  const vendor = b.vendor && AD.ADAPTERS[b.vendor] ? b.vendor : 'generic';
  const employeeMatch = ['both', 'mapping', 'employeeId'].includes(b.employeeMatch) ? b.employeeMatch : 'both';
  let scheduleMinutes = 0;
  if (b.scheduleMinutes !== undefined && b.scheduleMinutes !== '' && b.scheduleMinutes !== null) {
    scheduleMinutes = Number(b.scheduleMinutes);
    if (!Number.isInteger(scheduleMinutes) || (scheduleMinutes !== 0 && (scheduleMinutes < 5 || scheduleMinutes > 1440))) errors.scheduleMinutes = 'Use 0 (off) or 5 to 1440 minutes';
  }
  const config = type ? cleanConfig(type, b, errors) : {};
  if (type) {
    const eff = AD.effectiveFields({ vendor, type, config });
    if (!eff.employeeId) errors.employeeId = 'Employee ID field is required';
    if (!eff.date) errors.date = 'Punch date field is required';
  }
  const incoming = b.credentials && typeof b.credentials === 'object' ? b.credentials : {};
  const clear = Array.isArray(b.clearCredentials) ? b.clearCredentials : [];
  const creds = S.packCreds(existing ? S.readCreds(existing) : {}, incoming, clear);
  if (type) checkCreds(type, config, creds, errors);
  return { errors, type, name, vendor, employeeMatch, scheduleMinutes, config, creds, incoming: Object.keys(incoming).some((k) => incoming[k]) };
};

const connectionKeys = ['url', 'authType', 'apiKeyHeader', 'dialect', 'host', 'port', 'database', 'table', 'ssl', 'trustServerCertificate', 'remoteFolder', 'filePattern', 'fileFormat'];
const clash = (e) => (e.code === 11000 ? new HttpError(409, 'An integration with this name already exists') : e);

router.get('/attendance/integration-adapters', ...guard, (_req, res) => res.json({ adapters: AD.catalogue() }));

router.get('/attendance/integrations', ...guard, async (req, res) => {
  const filter = { organizationId: req.org };
  if (['api', 'sql', 'sftp'].includes(req.query.type)) filter.type = req.query.type;
  if (req.query.status === 'enabled' || req.query.status === 'disabled') filter.enabled = req.query.status === 'enabled';
  if (req.query.q) filter.name = new RegExp(esc(String(req.query.q).slice(0, 80)), 'i');
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([AttendanceIntegration.find(filter).sort({ name: 1 }).skip(skip).limit(limit).lean(), AttendanceIntegration.countDocuments(filter)]);
  res.json({ items: items.map((i) => view(i)), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

const load = async (req) => {
  const i = isId(req.params.id) && (await AttendanceIntegration.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!i) throw new HttpError(404, 'Integration not found');
  return i;
};

// Tries a connection with the settings being edited (saved credentials are used for any secret left blank). Saves nothing except, for a saved integration, its health.
router.post('/attendance/integrations/test', ...guard, async (req, res) => {
  const existing = req.body.id ? await (async () => { req.params.id = req.body.id; return load(req); })() : null;
  const p = parseBody(req.body, existing);
  const { errors } = p;
  delete errors.name;
  if (Object.keys(errors).length) throw bad(errors);
  const r = await S.testConnection({ type: p.type, vendor: p.vendor, config: p.config }, p.creds);
  await audit(req, 'Integration Connection Tested', { detail: `Type: ${p.type}; Result: ${r.ok ? 'success' : 'failed'}` });
  if (existing) await AttendanceIntegration.updateOne({ _id: existing._id }, { $set: { testedAt: new Date(), testedOk: r.ok, ...(r.ok ? { health: 'connected', lastError: null } : { health: r.health, lastError: r.message }) } });
  res.json({ ok: r.ok, warning: r.warning, message: r.message, health: r.ok ? 'connected' : r.health });
});

router.post('/attendance/integrations', ...guard, async (req, res) => {
  const p = parseBody(req.body);
  if (Object.keys(p.errors).length) throw bad(p.errors);
  if (p.type === 'sql') { // a database connection must work before it is saved
    const t = await S.testConnection({ type: p.type, vendor: p.vendor, config: p.config }, p.creds);
    if (!t.ok) throw bad({ connection: `Connection test failed: ${t.message}` });
  }
  let i;
  try { i = await AttendanceIntegration.create({ organizationId: req.org, name: p.name, type: p.type, vendor: p.vendor, employeeMatch: p.employeeMatch, scheduleMinutes: p.scheduleMinutes, config: p.config, credentials: S.sealCreds(p.creds), createdBy: req.user._id }); } catch (e) { throw clash(e); }
  await audit(req, 'Integration Created', { detail: `Type: ${p.type}; Vendor: ${p.vendor}` });
  res.status(201).json(detail(i));
});

router.get('/attendance/integrations/:id', ...guard, async (req, res) => res.json(detail(await load(req))));

router.put('/attendance/integrations/:id', ...guard, async (req, res) => {
  const i = await load(req), p = parseBody(req.body, i);
  if (Object.keys(p.errors).length) throw bad(p.errors);
  const changedConn = p.incoming || connectionKeys.some((k) => JSON.stringify(p.config[k] ?? '') !== JSON.stringify(i.config?.[k] ?? ''));
  if (p.type === 'sql' && changedConn) {
    const t = await S.testConnection({ type: p.type, vendor: p.vendor, config: p.config }, p.creds);
    if (!t.ok) throw bad({ connection: `Connection test failed: ${t.message}` });
  }
  const changed = ['name', 'vendor', 'employeeMatch', 'scheduleMinutes'].filter((k) => String(p[k]) !== String(i[k]));
  if (JSON.stringify(p.config) !== JSON.stringify(i.config)) changed.push('config');
  if (p.incoming || (Array.isArray(req.body.clearCredentials) && req.body.clearCredentials.length)) changed.push('credentials');
  Object.assign(i, { name: p.name, vendor: p.vendor, employeeMatch: p.employeeMatch, scheduleMinutes: p.scheduleMinutes, config: p.config, credentials: S.sealCreds(p.creds) });
  if (changedConn) i.set({ testedAt: undefined, testedOk: undefined });
  if (i.enabled && p.scheduleMinutes && (!i.nextSyncAt || p.scheduleMinutes !== i.scheduleMinutes)) i.nextSyncAt = new Date();
  if (!p.scheduleMinutes) i.nextSyncAt = undefined;
  i.markModified('config');
  try { await i.save(); } catch (e) { throw clash(e); }
  if (changed.length) await audit(req, 'Integration Updated', { detail: `Fields: ${changed.join(', ')}` });
  res.json(detail(i));
});

const toggle = (on) => async (req, res) => {
  const i = await load(req);
  if (i.enabled !== on) {
    i.enabled = on;
    i.nextSyncAt = on && i.scheduleMinutes ? new Date() : undefined;
    await i.save();
    await audit(req, on ? 'Integration Enabled' : 'Integration Disabled', { detail: `Type: ${i.type}` });
  }
  res.json(detail(i));
};
router.post('/attendance/integrations/:id/enable', ...guard, toggle(true));
router.post('/attendance/integrations/:id/disable', ...guard, toggle(false));

router.post('/attendance/integrations/:id/test', ...guard, async (req, res) => {
  const i = await load(req);
  const r = await S.testConnection(i, S.readCreds(i));
  await i.updateOne({ $set: { testedAt: new Date(), testedOk: r.ok, ...(r.ok ? { health: 'connected', lastError: null } : { health: r.health, lastError: r.message }) } });
  await audit(req, 'Integration Connection Tested', { detail: `Type: ${i.type}; Result: ${r.ok ? 'success' : 'failed'}` });
  res.json({ ok: r.ok, warning: r.warning, message: r.message, health: r.ok ? 'connected' : r.health });
});

const syncView = (s) => ({ id: s._id, integrationId: s.integration, integration: s.integrationName, trigger: s.trigger, status: s.status, startTime: s.startedAt, endTime: s.endedAt, from: s.from, to: s.to,
  recordsRead: s.read, recordsImported: s.imported, duplicates: s.duplicates, unmapped: s.unmapped, errors: (s.invalid || 0) + (s.failed || 0), startedBy: s.startedByName, retryOf: s.retryOf });

// Starts a sync and answers when it finishes; a long one answers 202 after 25 seconds and carries on in the background (see Integration Logs).
const startSync = async (req, res, i, opts) => {
  if (!i.enabled) throw new HttpError(409, 'Enable this integration before syncing');
  const run = S.runSync(i, { user: req.user, ...opts });
  run.catch(() => {});
  const done = await Promise.race([run, new Promise((r) => setTimeout(() => r(null), 25000).unref())]);
  if (!done) return res.status(202).json({ status: 'running', message: 'The sync is still running. Check Integration Logs for the result.' });
  res.json(syncView(done));
};
const dateRange = async (req) => {
  const { from, to } = req.body, ctx = await A.loadCtx(req.org), errors = {};
  if (!from && !to) return {};
  if (!A.isYmd(from)) errors.from = 'Enter a valid start date';
  if (!A.isYmd(to)) errors.to = 'Enter a valid end date';
  if (!errors.from && !errors.to) {
    if (from > to) errors.from = 'Must be on or before the end date';
    else if ((Date.parse(to) - Date.parse(from)) / DAY_MS > 366) errors.to = 'Choose a range of one year or less';
    if (to > ctx.today) errors.to = 'Date cannot be in the future';
  }
  if (Object.keys(errors).length) throw bad(errors);
  return { from, to };
};
router.post('/attendance/integrations/:id/sync', ...guard, async (req, res) => startSync(req, res, await load(req), await dateRange(req)));

// ---------- sync logs ----------
router.get('/attendance/integration-logs', ...guard, async (req, res) => {
  const filter = { organizationId: req.org };
  if (isId(req.query.integrationId)) filter.integration = req.query.integrationId;
  if (['running', 'success', 'partial', 'failed'].includes(req.query.status)) filter.status = req.query.status;
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([IntegrationSync.find(filter).sort({ startedAt: -1 }).skip(skip).limit(limit).lean(), IntegrationSync.countDocuments(filter)]);
  res.json({ items: items.map(syncView), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});
const loadSync = async (req) => {
  const s = isId(req.params.id) && (await IntegrationSync.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!s) throw new HttpError(404, 'Sync not found');
  return s;
};
router.get('/attendance/integration-logs/:id', ...guard, async (req, res) => {
  const s = await loadSync(req);
  res.json({ ...syncView(s), errorMessage: s.errorMessage, problems: s.problems, invalid: s.invalid, failed: s.failed, retriable: ['failed', 'partial'].includes(s.status) });
});
router.post('/attendance/integration-logs/:id/retry', ...guard, async (req, res) => {
  const s = await loadSync(req);
  if (!['failed', 'partial'].includes(s.status)) throw new HttpError(409, 'Only a failed sync can be retried');
  const i = await AttendanceIntegration.findOne({ _id: s.integration, organizationId: req.org });
  if (!i) throw new HttpError(404, 'Integration not found');
  await startSync(req, res, i, { from: s.from, to: s.to, retryOf: s._id });
});

// ======================================================================
// Employee mapping
// ======================================================================
const mapView = (m, emp, integ) => ({ id: m._id, externalId: m.externalId, employee: emp ? { id: emp._id, code: emp.employeeId, name: nameOf(emp) } : undefined, integrationId: m.integration, integration: integ?.name, note: m.note, updatedAt: m.updatedAt });

// An HRMS employee by Employee ID (RLC0021) - or by record id when the caller has it.
const findEmployee = async (req, ref) => {
  const v = str(ref, 40);
  if (!v) return null;
  return (isId(v) && (await Employee.findOne({ _id: v, organizationId: req.org }))) || Employee.findOne({ organizationId: req.org, employeeId: v.toUpperCase() });
};
const scopeOf = async (req, integrationId) => {
  if (!integrationId) return { scope: 'all' };
  const i = isId(integrationId) && (await AttendanceIntegration.findOne({ _id: integrationId, organizationId: req.org }).select('_id name').lean());
  if (!i) throw bad({ integrationId: 'Invalid selection' });
  return { scope: String(i._id), integration: i._id };
};
const integOf = (req) => (id) => AttendanceIntegration.findOne({ _id: id, organizationId: req.org });
const extId = (v, errors) => { const x = str(v, 64); if (!x) errors.externalId = 'External ID is required'; return x; };

// Newly mapped ids make earlier unmapped punches importable.
const reprocessFor = async (req, ids) => {
  if (!ids.length) return undefined;
  const ctx = await A.loadCtx(req.org);
  const r = await I.reprocess(ctx, { externalEmployeeId: { $in: ids } }, { integrationOf: integOf(req), user: req.user });
  if (r.considered) await audit(req, 'Attendance Reprocessed', { detail: `Trigger: mapping; Records: ${r.considered}; Imported: ${r.imported}; Still unmapped: ${r.stillUnmapped}; Failed: ${r.failed}` });
  return { considered: r.considered, imported: r.imported, stillUnmapped: r.stillUnmapped, failed: r.failed, errors: r.errors.slice(0, 20) };
};
// reprocess() matches ids case-sensitively through $in; mappings are case-insensitive, so ask with the stored spelling of every unmapped id that matches
const unmappedSpellings = async (req, id) => (await ExternalPunch.distinct('externalEmployeeId', { organizationId: req.org, status: { $in: ['unmapped', 'failed'] }, externalEmployeeId: id }).collation(CI));

router.get('/attendance/employee-mappings', ...guard, async (req, res) => {
  const filter = { organizationId: req.org };
  if (req.query.integrationId === 'all') filter.scope = 'all'; else if (isId(req.query.integrationId)) filter.integration = req.query.integrationId;
  const q = str(req.query.q, 80);
  if (q) {
    const rx = new RegExp(esc(q), 'i');
    const people = await Employee.find({ organizationId: req.org, searchText: rx }).select('_id').limit(500).lean();
    filter.$or = [{ externalId: rx }, { employee: { $in: people.map((p) => p._id) } }];
  }
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([EmployeeMapping.find(filter).sort({ externalId: 1 }).collation({ locale: 'en', numericOrdering: true }).skip(skip).limit(limit).lean(), EmployeeMapping.countDocuments(filter)]);
  const emps = new Map((await Employee.find({ _id: { $in: items.map((m) => m.employee) } }).select('employeeId firstName lastName').lean()).map((e) => [String(e._id), e]));
  const integs = new Map((await AttendanceIntegration.find({ _id: { $in: items.map((m) => m.integration).filter(Boolean) } }).select('name').lean()).map((x) => [String(x._id), x]));
  res.json({ items: items.map((m) => mapView(m, emps.get(String(m.employee)), integs.get(String(m.integration)))), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

const saveMapping = async (req, { id, externalId, employeeRef, integrationId, note }) => {
  const errors = {};
  const ext = extId(externalId, errors);
  const emp = await findEmployee(req, employeeRef);
  if (!str(employeeRef)) errors.employeeId = 'Employee ID is required'; else if (!emp) errors.employeeId = 'No employee has this Employee ID'; else if (FORMER.includes(emp.employmentStatus)) errors.employeeId = 'This employee is no longer active';
  const sc = await scopeOf(req, integrationId).catch((e) => { errors.integrationId = e.fields?.integrationId || 'Invalid selection'; return {}; });
  if (Object.keys(errors).length) throw bad(errors);
  const data = { externalId: ext, employee: emp._id, integration: sc.integration, scope: sc.scope, note: str(note, 200) || undefined };
  try {
    if (id) {
      const m = await EmployeeMapping.findOne({ _id: id, organizationId: req.org });
      if (!m) throw new HttpError(404, 'Mapping not found');
      m.set({ ...data, integration: sc.integration ?? undefined, note: data.note }); await m.save();
      return { m, emp, created: false };
    }
    return { m: await EmployeeMapping.create({ organizationId: req.org, ...data, createdBy: req.user._id }), emp, created: true };
  } catch (e) { throw e.code === 11000 ? bad({ externalId: 'This external ID is already mapped' }) : e; }
};

router.post('/attendance/employee-mappings', ...guard, async (req, res) => {
  const { m, emp } = await saveMapping(req, { externalId: req.body.externalId, employeeRef: req.body.employeeId, integrationId: req.body.integrationId, note: req.body.note });
  await audit(req, 'Employee Mapping Changed', { employee: emp, detail: 'Action: added' });
  const reprocessed = req.body.reprocess === false ? undefined : await reprocessFor(req, await unmappedSpellings(req, m.externalId));
  res.status(201).json({ ...mapView(m, emp), reprocessed });
});
router.put('/attendance/employee-mappings/:id', ...guard, async (req, res) => {
  if (!isId(req.params.id)) throw new HttpError(404, 'Mapping not found');
  const { m, emp } = await saveMapping(req, { id: req.params.id, externalId: req.body.externalId, employeeRef: req.body.employeeId, integrationId: req.body.integrationId, note: req.body.note });
  await audit(req, 'Employee Mapping Changed', { employee: emp, detail: 'Action: edited' });
  const reprocessed = req.body.reprocess === false ? undefined : await reprocessFor(req, await unmappedSpellings(req, m.externalId));
  res.json({ ...mapView(m, emp), reprocessed });
});
router.delete('/attendance/employee-mappings/:id', ...guard, async (req, res) => {
  const m = isId(req.params.id) && (await EmployeeMapping.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!m) throw new HttpError(404, 'Mapping not found');
  const emp = await Employee.findById(m.employee).select('employeeId firstName lastName');
  await m.deleteOne();
  await audit(req, 'Employee Mapping Changed', { employee: emp, detail: 'Action: deleted' });
  res.json({ ok: true });
});

// Bulk: a pasted list or an uploaded file; the first column is the external ID, the second the HRMS Employee ID.
const HEADER_WORDS = new Set(['externalid', 'machineid', 'deviceid', 'userid', 'id', 'empid', 'employeeid', 'hrmsemployeeid', 'hrmsid', 'machinecode', 'badge', 'biometricid', 'external', 'machine']);
const readPairs = async (b) => {
  let buf;
  if (typeof b.file?.data === 'string') { buf = Buffer.from(b.file.data, 'base64'); if (!buf.length) throw bad({ file: 'Choose a file' }); } else if (typeof b.text === 'string' && b.text.trim()) buf = Buffer.from(b.text.slice(0, 1e6), 'utf8'); else throw bad({ file: 'Paste the mappings or choose a file' });
  let t;
  try { t = await N.readTable(buf, { format: 'auto', hasHeader: false }); } catch (e) { throw bad({ file: e.message }); }
  const rows = t.rows.map((r) => ({ row: r.row, ext: N.text(r.cells[t.headers[0]]), emp: N.text(r.cells[t.headers[1]]) }));
  if (rows.length && (HEADER_WORDS.has(N.key(rows[0].ext)) || HEADER_WORDS.has(N.key(rows[0].emp)))) rows.shift();
  if (!rows.length) throw bad({ file: 'There are no mappings in this file' });
  if (rows.length > 5000) throw bad({ file: 'At most 5000 mappings at a time' });
  return rows;
};
router.post('/attendance/employee-mappings/bulk', ...guard.slice(0, 2), bigJson, guard[2], async (req, res) => {
  const rows = await readPairs(req.body), sc = await scopeOf(req, req.body.integrationId).catch(() => { throw bad({ integrationId: 'Invalid selection' }); });
  const codes = [...new Set(rows.map((r) => r.emp.toUpperCase()).filter(Boolean))];
  const emps = new Map((await Employee.find({ organizationId: req.org, employeeId: { $in: codes } })).map((e) => [e.employeeId, e]));
  const problems = [], ok = [], seen = new Set();
  for (const r of rows) {
    const emp = emps.get(r.emp.toUpperCase());
    if (!r.ext || r.ext.length > 64) problems.push({ row: r.row, message: 'External ID is missing or too long' });
    else if (!emp) problems.push({ row: r.row, message: `No employee has Employee ID ${r.emp.slice(0, 20) || '(blank)'}` });
    else if (FORMER.includes(emp.employmentStatus)) problems.push({ row: r.row, message: `${emp.employeeId} is no longer active` });
    else if (seen.has(r.ext.toLowerCase())) problems.push({ row: r.row, message: `External ID ${r.ext} appears more than once` });
    else { seen.add(r.ext.toLowerCase()); ok.push({ ...r, emp }); }
  }
  let created = 0, updated = 0;
  if (ok.length) {
    const result = await EmployeeMapping.bulkWrite(ok.map((r) => ({ updateOne: { filter: { organizationId: req.org, scope: sc.scope, externalId: r.ext }, collation: CI,
      update: { $set: { employee: r.emp._id, integration: sc.integration }, $setOnInsert: { organizationId: req.org, scope: sc.scope, externalId: r.ext, createdBy: req.user._id } }, upsert: true } })), { ordered: false });
    created = result.upsertedCount; updated = ok.length - created;
    await audit(req, 'Employee Mapping Changed', { detail: `Action: bulk; Added: ${created}; Updated: ${updated}` });
  }
  let reprocessed;
  if (ok.length && req.body.reprocess !== false) reprocessed = await reprocessFor(req, (await Promise.all(ok.map((r) => unmappedSpellings(req, r.ext)))).flat());
  res.json({ created, updated, skipped: problems.length, problems: problems.slice(0, 100), reprocessed });
});

// ======================================================================
// Unmapped records
// ======================================================================
router.get('/attendance/unmapped-records', ...guard, async (req, res) => {
  const filter = { organizationId: req.org, status: ['unmapped', 'failed'].includes(req.query.status) ? req.query.status : { $in: ['unmapped', 'failed'] } };
  if (['api', 'sql', 'sftp', 'import'].includes(req.query.source)) filter.source = req.query.source;
  const q = str(req.query.q, 64);
  if (q) filter.externalEmployeeId = new RegExp(esc(q), 'i');
  const { limit, page, skip } = paging(req.query);
  const [items, total, summary] = await Promise.all([ExternalPunch.find(filter).sort({ at: -1 }).skip(skip).limit(limit).lean(), ExternalPunch.countDocuments(filter),
    ExternalPunch.aggregate([{ $match: { organizationId: req.org, status: { $in: ['unmapped', 'failed'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }])]);
  const integs = new Map((await AttendanceIntegration.find({ _id: { $in: items.map((p) => p.integration).filter(Boolean) } }).select('name').lean()).map((x) => [String(x._id), x.name]));
  const emps = new Map((await Employee.find({ _id: { $in: items.map((p) => p.employee).filter(Boolean) } }).select('employeeId firstName lastName').lean()).map((e) => [String(e._id), e]));
  res.json({ items: items.map((p) => ({ id: p._id, externalEmployeeId: p.externalEmployeeId, date: p.date, time: p.time, source: p.source, integration: integs.get(String(p.integration)), status: p.status, error: p.error,
    employee: p.employee && emps.get(String(p.employee)) ? `${emps.get(String(p.employee)).employeeId} · ${nameOf(emps.get(String(p.employee)))}` : undefined })),
  total, page, pages: Math.max(Math.ceil(total / limit), 1), counts: Object.fromEntries(summary.map((s) => [s._id, s.n])) });
});

router.post('/attendance/unmapped-records/map', ...guard, async (req, res) => {
  const first = isId(req.body.recordId) ? await ExternalPunch.findOne({ _id: req.body.recordId, organizationId: req.org, status: 'unmapped' }).lean() : null;
  const externalId = req.body.externalId || first?.externalEmployeeId;
  const integrationId = req.body.scope === 'integration' ? (req.body.integrationId || first?.integration) : undefined;
  const { m, emp, created } = await saveMapping(req, { externalId, employeeRef: req.body.employeeId, integrationId, note: req.body.note }).catch(async (e) => {
    if (!(e.fields?.externalId === 'This external ID is already mapped')) throw e;
    // already mapped (to someone else, or a failed record): repoint it
    const sc = await scopeOf(req, integrationId), existing = await EmployeeMapping.findOne({ organizationId: req.org, scope: sc.scope, externalId }).collation(CI);
    return saveMapping(req, { id: String(existing._id), externalId: existing.externalId, employeeRef: req.body.employeeId, integrationId, note: req.body.note });
  });
  await audit(req, 'Employee Mapping Changed', { employee: emp, detail: `Action: ${created ? 'added' : 'edited'}; From: unmapped records` });
  const reprocessed = await reprocessFor(req, await unmappedSpellings(req, m.externalId));
  res.json({ mapping: mapView(m, emp), reprocessed });
});

router.post('/attendance/unmapped-records/reprocess', ...guard, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(isId).slice(0, 5000) : null;
  if (!ids && req.body.all !== true) throw bad({ ids: 'Choose the records to reprocess' });
  const ctx = await A.loadCtx(req.org);
  const r = await I.reprocess(ctx, ids ? { _id: { $in: ids } } : {}, { integrationOf: integOf(req), user: req.user });
  await audit(req, 'Attendance Reprocessed', { detail: `Trigger: manual; Records: ${r.considered}; Imported: ${r.imported}; Still unmapped: ${r.stillUnmapped}; Failed: ${r.failed}` });
  res.json({ considered: r.considered, imported: r.imported, stillUnmapped: r.stillUnmapped, failed: r.failed, errors: r.errors.slice(0, 20) });
});

// ======================================================================
// Manual import (CSV / Excel)
// ======================================================================
const COLUMN_FIELDS = ['employeeId', 'date', 'time', 'type', 'recordId'];
const readUpload = async (req) => {
  const file = req.body.file, buf = typeof file?.data === 'string' ? Buffer.from(file.data, 'base64') : null;
  if (!buf?.length) throw bad({ file: 'Choose a file to import' });
  const name = String(file.name || '');
  if (!/\.(csv|xlsx|txt)$/i.test(name) && !N.isXlsx(buf)) throw bad({ file: 'Upload a .csv or .xlsx file' });
  if (/\.xls$/i.test(name)) throw bad({ file: 'Save the file as .xlsx or .csv first' });
  let t;
  try { t = await N.readTable(buf, { format: 'auto', hasHeader: true }); } catch (e) { throw bad({ file: e.message }); }
  if (!t.rows.length) throw bad({ file: 'The file has no records' });
  const chosen = req.body.columns && typeof req.body.columns === 'object' ? req.body.columns : {};
  const columns = { ...N.detectColumns(t.headers) };
  for (const f of COLUMN_FIELDS) if (typeof chosen[f] === 'string' && t.headers.includes(chosen[f])) columns[f] = chosen[f]; else if (chosen[f] === '') delete columns[f];
  return { t, columns };
};
const analyse = async (req, dryRun) => {
  const { t, columns } = await readUpload(req);
  const out = { headers: t.headers, columns, total: t.rows.length };
  const missing = ['employeeId', 'date'].filter((f) => !columns[f]);
  if (missing.length) return { ...out, canImport: false, message: `Could not find the ${missing.map((f) => (f === 'employeeId' ? 'Employee ID' : 'Date')).join(' and ')} column. Choose it below.`, valid: 0, invalid: 0, unmapped: 0, duplicates: 0, invalidRows: [], unmappedIds: [], duplicateRows: [] };
  const generic = { vendor: 'generic', type: 'sftp', config: {} };
  const items = t.rows.map((r) => AD.toRecord(generic, r.cells, `row ${r.row}`, columns));
  const ctx = await A.loadCtx(req.org);
  const r = await I.ingest(ctx, items, { source: 'import', dryRun, match: 'both' });
  return { ...out, canImport: r.valid + r.unmapped > 0 && !missing.length, valid: r.valid, invalid: r.invalid, unmapped: r.unmapped, duplicates: r.duplicates, imported: r.imported, failed: r.failed,
    invalidRows: r.invalidRows.slice(0, 100), duplicateRows: r.duplicateRows.slice(0, 50), unmappedIds: Object.entries(r.unmappedIds).map(([externalId, count]) => ({ externalId, count })).slice(0, 200), errors: r.errors.slice(0, 100) };
};
router.post('/attendance/import/preview', ...guard.slice(0, 2), bigJson, guard[2], async (req, res) => res.json(await analyse(req, true)));
router.post('/attendance/import', ...guard.slice(0, 2), bigJson, guard[2], async (req, res) => {
  const r = await analyse(req, false);
  if (r.message) throw bad({ file: r.message });
  await audit(req, 'Attendance Imported', { detail: `Source: file; Read: ${r.total}; Imported: ${r.imported}; Duplicates: ${r.duplicates}; Unmapped: ${r.unmapped}; Invalid: ${r.invalid}; Failed: ${r.failed}` });
  res.json(r);
});

module.exports = router;
