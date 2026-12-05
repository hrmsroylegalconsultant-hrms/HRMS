const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { User, Session, Organization, Employee } = require('../models');
const { token, hash } = require('../crypto');
const { HttpError, bad, COOKIE, SESSION_MS, cookieOpts, readCookie, auth, permissionsFor, audit, platformAudit } = require('../lib');
const { getEntitlements } = require('../entitlements');
const scope = require('../tenantScope');

const DUMMY = bcrypt.hashSync('not-a-real-password', 10); // keeps timing similar for unknown emails
const SEC = require('../security');
const strong = (p) => !SEC.problem(p, SEC.DEFAULTS); // platform-level accounts use the default policy

const me = async (req) => {
  const [org, emp, entitlements] = await Promise.all([
    Organization.findById(req.org).lean(),
    req.user.employeeId && Employee.findById(req.user.employeeId).lean(),
    getEntitlements(req.org),
  ]);
  return {
    user: { id: req.user.id, name: req.user.name, email: req.user.email, role: req.realRole, effectiveRole: req.role, mode: req.session.mode,
      isPrimary: req.user.isPrimary, lastLoginAt: req.user.lastLoginAt, employeeId: emp?._id, employeeCode: emp?.employeeId, avatar: emp?.profilePicture },
    org: { name: org.name, code: org.code, subdomain: org.subdomain, country: org.country, currency: org.currency, timezone: org.timezone, logo: org.logo },
    permissions: permissionsFor(req.role),
    entitlements,
  };
};

router.post('/login', async (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();
  const password = String(req.body.password || '');
  const orgId = req.org; // resolved from the hostname; the login form cannot choose an organization
  // only users of THIS organization are candidates (the plugin enforces it too)
  const user = await User.findOne({ organizationId: orgId, email });
  const pol = await SEC.get(orgId);
  // the attempted email is logged, never the password
  const logFail = (why) => audit({ org: orgId }, 'Failed Login', { user: { _id: user?._id, name: email, organizationId: orgId }, detail: why });
  const fail = async (why) => {
    if (user) {
      user.failedAttempts += 1;
      if (user.failedAttempts >= pol.maxFailedAttempts) { user.lockUntil = new Date(Date.now() + pol.lockMinutes * 60000); user.failedAttempts = 0; }
      await user.save();
    }
    await logFail(why);
    throw new HttpError(401, 'Invalid email or password');
  };
  if (user?.lockUntil > new Date()) { await logFail('account locked'); throw new HttpError(423, 'Too many failed attempts. Try again later.'); }
  const ok = await bcrypt.compare(password, user?.passwordHash || DUMMY);
  if (!user && ok === false) {
    // valid credentials belonging to a different organization: deny, say nothing about which one, record it for the platform admins
    const other = await scope.system(() => User.findOne({ email, organizationId: { $ne: orgId } }));
    if (other && (await bcrypt.compare(password, other.passwordHash))) {
      await platformAudit('Cross-Tenant Access Attempt', { actor: email, detail: 'login with a different organization account', targetOrgId: orgId, sourceOrgId: other.organizationId });
      throw new HttpError(403, 'You do not have access to this organization');
    }
  }
  if (!user || !ok) return fail(user ? 'wrong password' : 'unknown email');
  if (user.status !== 'active') return fail('inactive account');

  user.failedAttempts = 0; user.lockUntil = undefined;
  const prev = user.lastLoginAt;
  user.lastLoginAt = new Date();
  await user.save();
  const sid = token();
  await Session.create({ organizationId: orgId, tokenHash: hash(sid), userId: user._id, mode: 'admin', expiresAt: new Date(Date.now() + pol.sessionHours * 3600e3) });
  res.cookie(COOKIE, sid, { ...cookieOpts(), maxAge: pol.sessionHours * 3600e3 });
  req.user = user; req.org = user.organizationId; req.realRole = req.role = user.role; req.session = { mode: 'admin' };
  await audit(req, 'Login');
  if (user.role === 'super_admin') await platformAudit('Client Admin Login', { actor: user.name, targetOrgId: orgId });
  const out = await me(req);
  out.user.lastLoginAt = prev;
  res.json(out);
});

router.post('/logout', async (req, res) => {
  const sid = readCookie(req, COOKIE);
  const session = sid && (await Session.findOneAndDelete({ tokenHash: hash(sid) }));
  const user = session && (await User.findById(session.userId));
  if (user) await audit({ org: user.organizationId }, 'Logout', { user });
  res.clearCookie(COOKIE, { ...cookieOpts(), maxAge: undefined }).json({ ok: true });
});

router.get('/me', auth, async (req, res) => res.json(await me(req)));
router.get('/entitlements', auth, async (req, res) => res.json({ entitlements: await getEntitlements(req.org) }));

// Mode only changes what the server lets the session do; user.role is untouched.
router.put('/mode', auth, async (req, res) => {
  if (req.realRole !== 'super_admin') throw new HttpError(403, 'Only the Super Admin can switch modes');
  const mode = req.body.mode;
  if (!['admin', 'employee'].includes(mode)) throw bad({ mode: 'Must be admin or employee' });
  if (mode === 'employee' && !req.user.employeeId) throw new HttpError(409, 'No employee profile is linked to this account');
  req.session.mode = mode;
  await req.session.save();
  req.role = mode === 'employee' ? 'employee' : req.realRole;
  await audit(req, mode === 'employee' ? 'Switched to Employee Mode' : 'Switched to Admin Mode');
  res.json(await me(req));
});

// No SMTP is configured yet, so outside production the reset token is returned/printed for local use.
router.post('/forgot', async (req, res) => {
  const user = await User.findOne({ organizationId: req.org, email: String(req.body.email || '').toLowerCase().trim(), status: 'active' });
  const out = { ok: true, message: 'If that email is registered, a reset link has been sent.' };
  if (user) {
    const t = token();
    user.resetTokenHash = hash(t); user.resetExpires = new Date(Date.now() + 30 * 60 * 1000);
    await user.save();
    await audit({ org: user.organizationId }, 'Password Reset Requested', { user });
    if (process.env.NODE_ENV !== 'production') out.devResetToken = t;
  }
  res.json(out);
});

router.post('/reset', async (req, res) => {
  const { token: t, password } = req.body;
  const why = SEC.problem(password, await SEC.get(req.org));
  if (why) throw bad({ password: why });
  const user = t && (await User.findOne({ organizationId: req.org, resetTokenHash: hash(String(t)), resetExpires: { $gt: new Date() } }));
  if (!user) throw new HttpError(400, 'This reset link is invalid or has expired');
  user.passwordHash = await bcrypt.hash(password, 10);
  user.resetTokenHash = undefined; user.resetExpires = undefined; user.failedAttempts = 0; user.lockUntil = undefined;
  await user.save();
  await Session.deleteMany({ userId: user._id });
  await audit({ org: user.organizationId }, 'Password Reset', { user });
  res.json({ ok: true });
});

module.exports = router;
module.exports.strong = strong;
