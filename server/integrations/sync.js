// Phase 7: running an integration. fetch (transport) -> read each record through the adapter -> importer -> log + health.
// A sync never touches attendance except through importer.js, keeps going past bad records, and records why it failed without ever
// including a credential. The incremental position (`cursor`) only moves forward after a sync that got as far as importing.
const { Organization, AttendanceIntegration, IntegrationSync, AuditLog, Notification } = require('../models');
const { encrypt, decrypt } = require('../crypto');
const A = require('../attendance');
const N = require('./normalize');
const T = require('./transports');
const AD = require('./adapters');
const I = require('./importer');

const LEASE_MS = 15 * 6e4, MAX_LOGGED_ERRORS = 200, OVERLAP_DAYS = 3, KEEP_FILES = 500;
const SECRET_KEYS = ['username', 'password', 'apiKey', 'privateKey', 'passphrase'];

// ---------- credentials ----------
const readCreds = (integ) => { try { return integ.credentials ? JSON.parse(decrypt(integ.credentials)) : {}; } catch { return {}; } };
// New values replace old ones; a blank leaves the saved value alone; `clear` lists keys to remove.
const packCreds = (existing, incoming = {}, clear = []) => {
  const next = { ...existing };
  for (const k of SECRET_KEYS) if (typeof incoming[k] === 'string' && incoming[k] !== '') next[k] = incoming[k];
  for (const k of clear) if (SECRET_KEYS.includes(k)) delete next[k];
  return next;
};
const sealCreds = (c) => (Object.keys(c).length ? encrypt(JSON.stringify(c)) : undefined);
const credFlags = (c) => Object.fromEntries(SECRET_KEYS.map((k) => [k, !!c[k]]));

// ---------- audit / notify (no request: scheduled syncs have no user) ----------
const sysAudit = (orgId, user, action, detail) => AuditLog.create({ organizationId: orgId, userId: user?._id, userName: user?.name || 'System', action, detail });
const healthOf = (e) => (e.kind === 'auth' ? 'auth_failed' : e.kind === 'connection' ? 'disconnected' : 'sync_failed');
const safe = (e) => (e instanceof T.IntegrationError ? { kind: e.kind, message: e.message } : { kind: 'other', message: 'The sync failed unexpectedly' });

// ---------- fetching ----------
const fetchRaw = async (integ, creds, { from, to, all }) => {
  const cfg = AD.effectiveConfig(integ), fields = cfg.fields, cur = integ.cursor || {};
  if (integ.type === 'api') {
    const since = from || (!all && cur.lastDate ? A.addDays(cur.lastDate, -OVERLAP_DAYS) : undefined);
    return { rows: await T.apiFetch(cfg, creds, { from: since, to }), since };
  }
  if (integ.type === 'sql') {
    const byId = cfg.incrementalBy === 'id' && fields.recordId;
    const since = from || (!all && !byId && cur.lastDate ? A.addDays(cur.lastDate, -OVERLAP_DAYS) : undefined);
    const rows = await T.sqlSelect({ ...cfg, idColumn: byId ? fields.recordId : undefined }, creds, fields, { from: since, to, lastId: !all && !from ? cur.lastId : undefined });
    return { rows, since };
  }
  const r = await T.sftpFetch(cfg, creds, { done: cur.files || [], all: all || !!(from || to) });
  return { rows: r.rows, files: r.files };
};

// ---------- connection test ----------
// Never throws. `integ` can be an unsaved draft ({ type, vendor, config }); `creds` are the decrypted credentials to try.
const testConnection = async (integ, creds) => {
  const cfg = AD.effectiveConfig(integ), fields = cfg.fields;
  try {
    if (integ.type === 'api') {
      const rows = await T.apiFetch(cfg, creds, { from: cfg.fromParam ? A.ymdIn(new Date(), 'UTC') : undefined });
      if (!rows.length) return { ok: true, message: 'Connected. The API returned no records to check the field names against.' };
      const missing = ['employeeId', 'date', 'time', 'type'].filter((f) => fields[f] && N.lookup(rows[0].raw, fields[f]) === undefined).map((f) => fields[f]);
      return missing.length ? { ok: true, warning: true, message: `Connected, but the first record has no field named ${missing.join(', ')}.` } : { ok: true, message: `Connected. ${rows.length} record${rows.length > 1 ? 's' : ''} returned; the configured fields were found.` };
    }
    if (integ.type === 'sql') {
      await T.sqlSelect(cfg, creds, fields, { limit: 1 });
      return { ok: true, message: 'Connected. The table was found and every configured column exists.' };
    }
    const sftp = await T.sftpConnect(cfg, creds);
    try {
      const files = await T.sftpList(sftp, cfg);
      return { ok: true, message: `Connected. ${files.length} file${files.length === 1 ? '' : 's'} match the file name pattern.` };
    } finally { await sftp.end().catch(() => {}); }
  } catch (e) { const f = safe(e); return { ok: false, kind: f.kind, message: f.message, health: healthOf(f) }; }
};

// ---------- the sync ----------
const maxOf = (list, f) => list.reduce((m, x) => (m === undefined || f(x) > m ? f(x) : m), undefined);

// opts: { trigger, from, to, user, retryOf }. Returns the IntegrationSync document. Throws 409 only when another sync is already running.
const runSync = async (integ, { trigger = 'manual', from, to, user, retryOf } = {}) => {
  const now = new Date();
  const leased = await AttendanceIntegration.findOneAndUpdate({ _id: integ._id, $or: [{ syncing: null }, { syncing: { $lt: new Date(+now - LEASE_MS) } }] }, { $set: { syncing: now } }, { returnDocument: 'after' });
  if (!leased) throw Object.assign(new Error('A sync is already running for this integration'), { status: 409 });
  integ = leased;
  const range = !!(from || to);
  const sync = await IntegrationSync.create({ organizationId: integ.organizationId, integration: integ._id, integrationName: integ.name, trigger: retryOf ? 'retry' : range ? 'range' : trigger, from, to, retryOf, startedBy: user?._id, startedByName: user?.name || 'System' });
  await sysAudit(integ.organizationId, user, 'Integration Sync Started', `Integration: ${integ.name}; Trigger: ${sync.trigger}`);
  const set = { lastSyncAt: now }, inc = {};
  try {
    const ctx = await A.loadCtx(integ.organizationId), creds = readCreds(integ), fields = AD.effectiveFields(integ);
    const { rows, files } = await fetchRaw(integ, creds, { from, to });
    const cur = integ.cursor || {};
    let items = rows.map((r) => AD.toRecord(integ, r.raw, r.ref, fields));
    // a range sync only wants its dates; an incremental one skips what an earlier sync already covered
    const lo = from || (!range && integ.type !== 'sftp' && cur.lastDate && integ.config?.incrementalBy !== 'id' ? A.addDays(cur.lastDate, -OVERLAP_DAYS) : undefined);
    if (lo || to) items = items.filter((x) => x.error || ((!lo || x.date >= lo) && (!to || x.date <= to)));
    const res = await I.ingest(ctx, items, { integration: integ, source: integ.type, sync });

    const fileErrors = (files || []).filter((f) => !f.ok).map((f) => ({ ref: f.name, message: f.error }));
    const problems = [...fileErrors, ...res.errors];
    const failedAll = files?.length > 0 && files.every((f) => !f.ok);
    Object.assign(sync, { read: items.length, imported: res.imported, duplicates: res.duplicates, unmapped: res.unmapped, invalid: res.invalid, failed: res.failed + fileErrors.length, problems: problems.slice(0, MAX_LOGGED_ERRORS), status: failedAll ? 'failed' : problems.length ? 'partial' : 'success' });
    if (failedAll) sync.errorMessage = 'None of the files could be read';
    if (res.unmapped) sync.problems.push({ ref: 'unmapped', message: `${res.unmapped} record${res.unmapped > 1 ? 's' : ''} could not be matched to an employee (see Unmapped Records)` });

    // move the incremental position forward only for what was actually covered
    const valid = items.filter((x) => !x.error);
    const next = { ...cur };
    if (!range && !failedAll) {
      if (integ.type === 'sftp') next.files = [...new Set([...(cur.files || []), ...(files || []).filter((f) => f.ok).map((f) => f.key)])].slice(-KEEP_FILES);
      else {
        const d = maxOf(valid, (x) => x.date);
        if (d && (!cur.lastDate || d > cur.lastDate)) next.lastDate = d;
        const ids = valid.map((x) => x.recordId).filter((x) => /^\d{1,15}$/.test(x || '')).map(Number);
        if (ids.length && integ.config?.incrementalBy === 'id') next.lastId = Math.max(...ids, cur.lastId || 0);
      }
    }
    Object.assign(set, { cursor: next, health: failedAll ? 'sync_failed' : 'connected', lastError: failedAll ? sync.errorMessage : null, ...(failedAll ? {} : { lastSuccessAt: new Date() }) });
    Object.assign(inc, { 'totals.processed': items.length, 'totals.imported': res.imported, 'totals.errors': res.invalid + res.failed + fileErrors.length });
    if (failedAll) await notifyFailure(integ, sync.errorMessage);
    await sysAudit(integ.organizationId, user, failedAll ? 'Integration Sync Failed' : 'Integration Sync Completed', `Integration: ${integ.name}; Read: ${items.length}; Imported: ${res.imported}; Duplicates: ${res.duplicates}; Unmapped: ${res.unmapped}; Errors: ${res.invalid + res.failed + fileErrors.length}`);
    if (res.imported) await sysAudit(integ.organizationId, user, 'Attendance Imported', `Source: ${integ.type}; Integration: ${integ.name}; Punches: ${res.imported}`);
  } catch (e) {
    const f = safe(e);
    Object.assign(sync, { status: 'failed', errorMessage: f.message });
    Object.assign(set, { health: healthOf(f), lastError: f.message });
    await sysAudit(integ.organizationId, user, 'Integration Sync Failed', `Integration: ${integ.name}; Reason: ${f.message}`).catch(() => {});
    await notifyFailure(integ, f.message).catch(() => {});
    if (!(e instanceof T.IntegrationError)) console.error('integration sync error:', e.name, String(e.message).slice(0, 200));
  } finally {
    sync.endedAt = new Date();
    await sync.save();
    const fresh = await AttendanceIntegration.findById(integ._id).select('enabled scheduleMinutes').lean();
    const update = { $set: { ...set, syncing: null, ...(fresh?.enabled && fresh.scheduleMinutes ? { nextSyncAt: new Date(Date.now() + fresh.scheduleMinutes * 6e4) } : {}) }, ...(Object.keys(inc).length ? { $inc: inc } : {}) };
    await AttendanceIntegration.updateOne({ _id: integ._id }, update);
  }
  return sync;
};

const notifyFailure = (integ, message) => Notification.create({ organizationId: integ.organizationId, audience: 'admins', title: 'Attendance integration sync failed', message: `${integ.name}: ${message}` });

// ---------- schedule ----------
// Every minute: run each enabled integration whose next sync is due. Safe on several instances: a sync takes a lease first.
const syncDue = async () => {
  const { isEnabled } = require('../entitlements');
  const off = await Organization.find({ status: 'inactive' }).distinct('_id'); // inactive organizations run nothing
  const due = await AttendanceIntegration.find({ enabled: true, organizationId: { $nin: off }, scheduleMinutes: { $gt: 0 }, $or: [{ nextSyncAt: null }, { nextSyncAt: { $lte: new Date() } }] });
  for (const integ of due) {
    if (!(await isEnabled(integ.organizationId, 'attendance'))) continue;
    try { await runSync(integ, { trigger: 'scheduled' }); } catch (e) { if (e.status !== 409) console.error('scheduled sync failed:', e.message); }
  }
};
const startSchedule = (everyMs = 60000) => {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await syncDue(); } catch (e) { console.error('integration schedule failed:', e.message); } finally { busy = false; }
  };
  tick();
  return setInterval(tick, everyMs).unref();
};

module.exports = { readCreds, packCreds, sealCreds, credFlags, testConnection, runSync, syncDue, startSchedule, sysAudit, healthOf, safe, SECRET_KEYS };
