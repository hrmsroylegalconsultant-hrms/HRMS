// Platform Admin API (console.<BASE_DOMAIN> only; mounted behind platformOnly). The only code that deliberately works across organizations.
// Cross-organization endpoints, by design: organizations CRUD/status, creating or resetting a client Super Admin, and the platform audit log.
// Everything here takes the organization from the route (an admin choosing a tenant), never from a body field, and always filters by it explicitly.
const router = require('express').Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { PlatformAdmin, PlatformSession, PlatformAuditLog, Organization, User, Session, Employee } = require('../models');
const { token, hash } = require('../crypto');
const { HttpError, bad, SESSION_MS, cookieOpts, readCookie, platformAudit, isId, esc, paging } = require('../lib');
const { baseDomain, subdomainProblem } = require('../tenant');
const { seedDefaults } = require('../defaults');
const entitlements = require('../entitlements');
const { strong } = require('./auth');

const PCOOKIE = 'psid';
const MAX_FAILS = 5, LOCK_MS = 15 * 60 * 1000, SETUP_MS = 72 * 60 * 60 * 1000;
const DUMMY = bcrypt.hashSync('not-a-real-password', 10);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clientUrl = (sub) => `${process.env.PUBLIC_SCHEME || 'https'}://${sub}.${baseDomain()}`;

// ---------- platform authentication (separate cookie, separate sessions, separate accounts) ----------
const pauth = async (req, _res, next) => {
  const sid = readCookie(req, PCOOKIE);
  const session = sid && (await PlatformSession.findOne({ tokenHash: hash(sid) }));
  const admin = session && (await PlatformAdmin.findById(session.adminId));
  if (!admin || admin.status !== 'active') {
    if (session) await session.deleteOne();
    throw new HttpError(401, 'Please sign in');
  }
  req.admin = admin;
  next();
};
const adminView = (a) => ({ id: a.id, name: a.name, email: a.email, lastLoginAt: a.lastLoginAt });

router.post('/auth/login', async (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();
  const admin = await PlatformAdmin.findOne({ email });
  const fail = async (why) => {
    if (admin) { admin.failedAttempts += 1; if (admin.failedAttempts >= MAX_FAILS) { admin.lockUntil = new Date(Date.now() + LOCK_MS); admin.failedAttempts = 0; } await admin.save(); }
    await platformAudit('Failed Platform Login', { actor: email, detail: why });
    throw new HttpError(401, 'Invalid email or password');
  };
  if (admin?.lockUntil > new Date()) throw new HttpError(423, 'Too many failed attempts. Try again later.');
  const password = String(req.body.password || '');
  const ok = await bcrypt.compare(password, admin?.passwordHash || DUMMY);
  if (!admin && !ok) {
    // a client user with correct credentials: refuse and record it as an unauthorized platform access attempt
    for (const u of await User.find({ email }).limit(5)) {
      if (await bcrypt.compare(password, u.passwordHash)) {
        await platformAudit('Unauthorized Platform Access Attempt', { actor: email, detail: 'client user tried the platform admin portal', sourceOrgId: u.organizationId });
        throw new HttpError(403, 'This account does not have platform access');
      }
    }
  }
  if (!admin || !ok) return fail(admin ? 'wrong password' : 'unknown email');
  if (admin.status !== 'active') return fail('inactive account');
  admin.failedAttempts = 0; admin.lockUntil = undefined;
  const prev = admin.lastLoginAt; admin.lastLoginAt = new Date();
  await admin.save();
  const sid = token();
  await PlatformSession.create({ tokenHash: hash(sid), adminId: admin._id, expiresAt: new Date(Date.now() + SESSION_MS) });
  res.cookie(PCOOKIE, sid, cookieOpts());
  await platformAudit('Platform Admin Login', { admin });
  res.json({ admin: { ...adminView(admin), lastLoginAt: prev } });
});

router.post('/auth/logout', async (req, res) => {
  const sid = readCookie(req, PCOOKIE);
  if (sid) await PlatformSession.deleteOne({ tokenHash: hash(sid) });
  res.clearCookie(PCOOKIE, { ...cookieOpts(), maxAge: undefined }).json({ ok: true });
});

// Setup / reset link target for platform admins created by `npm run platform:admin`.
router.post('/auth/reset', async (req, res) => {
  const { token: t, password } = req.body;
  if (!strong(password)) throw bad({ password: require('../security').problem('', require('../security').DEFAULTS) });
  const admin = t && (await PlatformAdmin.findOne({ resetTokenHash: hash(String(t)), resetExpires: { $gt: new Date() } }));
  if (!admin) throw new HttpError(400, 'This reset link is invalid or has expired');
  admin.passwordHash = await bcrypt.hash(password, 10);
  admin.resetTokenHash = undefined; admin.resetExpires = undefined; admin.failedAttempts = 0; admin.lockUntil = undefined;
  await admin.save();
  await PlatformSession.deleteMany({ adminId: admin._id });
  await platformAudit('Platform Admin Password Set', { admin });
  res.json({ ok: true });
});

router.get('/auth/me', pauth, (req, res) => res.json({ admin: adminView(req.admin), baseDomain: baseDomain() }));

// ---------- organizations ----------
const view = (o, extra = {}) => ({
  id: o.id, name: o.name, code: o.code, subdomain: o.subdomain, clientUrl: o.subdomain ? clientUrl(o.subdomain) : null,
  legalName: o.legalName, country: o.country, currency: o.currency, timezone: o.timezone,
  primaryContact: o.primaryContact, primaryEmail: o.primaryEmail, phone: o.phone, status: o.status || 'active', createdAt: o.createdAt, ...extra,
});
const validTz = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const clean = (v) => (typeof v === 'string' ? v.trim() : v);

// Validates the editable fields; `partial` skips the ones not sent (edit). Subdomain/code are checked for format here, uniqueness by the caller.
const parseOrg = (b, partial) => {
  const f = {}, out = {};
  const take = (k, test, msg) => { if (partial && b[k] === undefined) return; const v = clean(b[k]); if (!test(v)) f[k] = msg; else out[k] = v; };
  const text = (min = 1, max = 120) => (v) => typeof v === 'string' && v.length >= min && v.length <= max;
  take('name', text(2), 'Organization name is required');
  take('legalName', (v) => v === undefined || v === '' || text(2)(v), 'Too short');
  take('country', text(2, 60), 'Country is required');
  take('currency', (v) => /^[A-Z]{3}$/.test(v), 'Use a 3-letter currency code, e.g. INR');
  take('timezone', (v) => typeof v === 'string' && validTz(v), 'Unknown timezone');
  take('primaryContact', (v) => v === undefined || v === '' || text(2)(v), 'Too short');
  take('primaryEmail', (v) => v === undefined || v === '' || EMAIL.test(v), 'Enter a valid email');
  take('phone', (v) => v === undefined || v === '' || /^[0-9+()\-\s]{6,20}$/.test(v), 'Enter a valid phone number');
  if (!partial || b.subdomain !== undefined) { const p = subdomainProblem(clean(b.subdomain)); if (p) f.subdomain = p; else out.subdomain = clean(b.subdomain); }
  if (!partial) { const c = clean(b.code); if (!/^[A-Z0-9]{2,10}$/.test(c || '')) f.code = 'Use 2-10 uppercase letters or numbers'; else out.code = c; }
  if (Object.keys(f).length) throw bad(f);
  return out;
};
const dupe = (e) => {
  if (e.code !== 11000) throw e;
  throw bad(e.keyPattern?.subdomain ? { subdomain: 'That subdomain is already taken' } : { code: 'That organization code is already in use' });
};
const find = async (req) => {
  const o = isId(req.params.id) && (await Organization.findById(req.params.id));
  if (!o) throw new HttpError(404, 'Organization not found');
  return o;
};

router.use(pauth);

router.get('/organizations', async (req, res) => {
  const { limit, page, skip } = paging(req.query);
  const q = {};
  if (['active', 'inactive'].includes(req.query.status)) q.status = req.query.status === 'active' ? { $ne: 'inactive' } : 'inactive';
  if (req.query.q) { const rx = new RegExp(esc(String(req.query.q).slice(0, 60)), 'i'); q.$or = [{ name: rx }, { code: rx }, { subdomain: rx }]; }
  const [items, total] = await Promise.all([Organization.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit), Organization.countDocuments(q)]);
  res.json({ items: items.map((o) => view(o)), total, page, pages: Math.ceil(total / limit) || 1 });
});

router.post('/organizations', async (req, res) => {
  const f = parseOrg({ country: 'India', currency: 'INR', timezone: 'Asia/Kolkata', ...req.body }, false);
  let org;
  try { org = await Organization.create({ ...f, status: 'active' }); } catch (e) { dupe(e); }
  await seedDefaults(org._id); // job levels, attendance codes, leave types and approval workflows, so the client HRMS works on day one
  await entitlements.ensureEntitlements(org._id);
  await platformAudit('Organization Created', { admin: req.admin, detail: `${org.code} / ${org.subdomain}`, targetOrgId: org._id });
  res.status(201).json(view(org));
});

router.get('/organizations/:id', async (req, res) => {
  const o = await find(req);
  const [users, employees, modules] = await Promise.all([User.countDocuments({ organizationId: o._id }), Employee.countDocuments({ organizationId: o._id }), entitlements.listEntitlementDetails(o._id)]);
  res.json(view(o, { counts: { users, employees }, modules }));
});

router.put('/organizations/:id', async (req, res) => {
  const o = await find(req);
  const f = parseOrg(req.body, true);
  const before = o.subdomain;
  const changed = Object.keys(f).filter((k) => String(o[k] ?? '') !== String(f[k] ?? ''));
  o.set(f);
  try { await o.save(); } catch (e) { dupe(e); }
  if (changed.length) await platformAudit('Organization Updated', { admin: req.admin, detail: `Fields: ${changed.join(', ')}`, targetOrgId: o._id });
  if (f.subdomain && f.subdomain !== before) await platformAudit('Subdomain Changed', { admin: req.admin, detail: `${before || 'none'} -> ${f.subdomain}`, targetOrgId: o._id });
  res.json(view(o));
});

router.post('/organizations/:id/status', async (req, res) => {
  if (!['active', 'inactive'].includes(req.body.status)) throw bad({ status: 'Must be active or inactive' });
  const o = await find(req);
  o.status = req.body.status;
  await o.save();
  if (o.status === 'inactive') await Session.deleteMany({ organizationId: o._id }); // everyone is signed out at once
  await platformAudit(o.status === 'active' ? 'Organization Activated' : 'Organization Deactivated', { admin: req.admin, detail: o.code, targetOrgId: o._id });
  res.json(view(o));
});

// ---------- tenant module entitlements ----------
router.get('/organizations/:id/modules', async (req, res) => {
  const o = await find(req);
  res.json({ organization: view(o), modules: await entitlements.listEntitlementDetails(o._id) });
});

router.get('/organizations/:id/modules/history', async (req, res) => {
  const o = await find(req);
  res.json(await entitlements.getEntitlementHistory(o._id, req.query));
});

router.put('/organizations/:id/modules/:moduleKey', async (req, res) => {
  const o = await find(req);
  if (typeof req.body?.isEnabled !== 'boolean') throw bad({ isEnabled: 'Must be true or false' });
  const updated = await entitlements.setModuleEntitlement(o._id, req.params.moduleKey, {
    isEnabled: req.body.isEnabled,
    admin: req.admin,
    reason: req.body.reason,
  });
  res.json(updated);
});

// ---------- client Super Admin ----------
const adminOut = (u) => ({ id: u.id, name: u.name, email: u.email, status: u.status, isPrimary: u.isPrimary, lastLoginAt: u.lastLoginAt });
// No password is ever chosen, shown or stored by the platform: the account gets an unusable hash and a one-time set-password link.
const setupLink = async (org, user) => {
  const t = token();
  user.resetTokenHash = hash(t); user.resetExpires = new Date(Date.now() + SETUP_MS);
  user.passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
  user.failedAttempts = 0; user.lockUntil = undefined; user.status = 'active';
  await user.save();
  await Session.deleteMany({ userId: user._id });
  return { setupUrl: `${clientUrl(org.subdomain)}/#/reset?token=${t}`, expiresAt: user.resetExpires };
};

router.get('/organizations/:id/admins', async (req, res) => {
  const o = await find(req);
  res.json((await User.find({ organizationId: o._id, role: 'super_admin' }).sort({ createdAt: 1 })).map(adminOut));
});

router.post('/organizations/:id/super-admin', async (req, res) => {
  const o = await find(req);
  const name = clean(req.body.name), email = String(req.body.email || '').toLowerCase().trim();
  const f = {};
  if (!name || name.length < 2) f.name = 'Name is required';
  if (!EMAIL.test(email)) f.email = 'Enter a valid email';
  if (Object.keys(f).length) throw bad(f);
  if (!o.subdomain) throw new HttpError(409, 'Set the organization subdomain first');
  if (await User.exists({ organizationId: o._id, role: 'super_admin' })) throw new HttpError(409, 'This organization already has a Super Admin. Use reset access instead.');
  let user;
  try { user = new User({ organizationId: o._id, email, name, role: 'super_admin', isPrimary: true, passwordHash: 'pending' }); const link = await setupLink(o, user); await platformAudit('Client Super Admin Created', { admin: req.admin, detail: o.code, targetOrgId: o._id }); res.status(201).json({ user: adminOut(user), ...link }); } catch (e) { dupe(e); }
});

router.post('/organizations/:id/admins/:userId/reset-access', async (req, res) => {
  const o = await find(req);
  const user = isId(req.params.userId) && (await User.findOne({ _id: req.params.userId, organizationId: o._id, role: 'super_admin' }));
  if (!user) throw new HttpError(404, 'Admin not found');
  const link = await setupLink(o, user);
  await platformAudit('Client Admin Access Reset', { admin: req.admin, detail: o.code, targetOrgId: o._id });
  res.json({ user: adminOut(user), ...link });
});

// ---------- audit ----------
router.get('/audit-logs', async (req, res) => {
  const { limit, page, skip } = paging(req.query, 100);
  const q = {};
  if (req.query.action) q.action = String(req.query.action).slice(0, 60);
  if (isId(req.query.organization)) q.$or = [{ targetOrgId: req.query.organization }, { sourceOrgId: req.query.organization }];
  const [items, total] = await Promise.all([PlatformAuditLog.find(q).sort({ at: -1 }).skip(skip).limit(limit).lean(), PlatformAuditLog.countDocuments(q)]);
  const orgs = new Map((await Organization.find({ _id: { $in: items.flatMap((i) => [i.targetOrgId, i.sourceOrgId]).filter(Boolean) } }).select('name code').lean()).map((o) => [String(o._id), o]));
  const label = (id) => (id ? orgs.get(String(id))?.code || 'unknown' : undefined);
  res.json({ items: items.map((i) => ({ id: i._id, at: i.at, actor: i.actor, action: i.action, detail: i.detail, organization: label(i.targetOrgId), source: label(i.sourceOrgId) })), total, page, pages: Math.ceil(total / limit) || 1 });
});

module.exports = router;
module.exports.PCOOKIE = PCOOKIE;
