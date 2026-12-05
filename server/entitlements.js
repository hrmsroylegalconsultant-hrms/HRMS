// Centralized Tenant-Level Module Entitlement Service & Middleware.
// Single source of truth for whether a tenant has access to Attendance, Leave Management, Payroll, Recruitment, or Onboarding.
// Fails closed on unknown modules, missing tenant context, or unavailable entitlement state.
const { MODULE_KEYS, ModuleEntitlement, ModuleEntitlementHistory, PlatformAuditLog, AuditLog } = require('./models');
const { HttpError } = require('./lib');
const scope = require('./tenantScope');

const MODULES = [
  { key: 'attendance', label: 'Attendance', description: 'Time tracking, punches, shifts, regularizations, attendance locks, and device integrations' },
  { key: 'leave', label: 'Leave Management', description: 'Leave types, policies, balances, requests, approvals, and accruals' },
  { key: 'payroll', label: 'Payroll', description: 'CTC & salary structures, payroll runs, statutory compliance, payslips, FnF, and year-end' },
  { key: 'recruitment', label: 'Recruitment', description: 'Requisitions, career portal, candidates, interviews, and offers' },
  { key: 'onboarding', label: 'Onboarding', description: 'Onboarding hub, new-hire tasks, document verification, and joining conversion' },
];
const MODULE_MAP = Object.fromEntries(MODULES.map((m) => [m.key, m]));

const CACHE_TTL_MS = 5000;
const cache = new Map(); // orgId -> { map: { [key]: boolean }, expiresAt: number }

const invalidate = (orgId) => {
  if (orgId) cache.delete(String(orgId));
  else cache.clear();
};

const allDisabled = () => Object.fromEntries(MODULE_KEYS.map((k) => [k, false]));

// Ensures a valid organization has entitlement rows for all known modules (defaulting to enabled).
const ensureEntitlements = async (orgId) => {
  if (!orgId) return [];
  return scope.system(async () => {
    const existing = await ModuleEntitlement.find({ organizationId: orgId }).lean();
    const have = new Set(existing.map((e) => e.moduleKey));
    const missing = MODULE_KEYS.filter((k) => !have.has(k));
    if (missing.length) {
      await ModuleEntitlement.bulkWrite(
        missing.map((moduleKey) => ({
          updateOne: {
            filter: { organizationId: orgId, moduleKey },
            update: { $setOnInsert: { organizationId: orgId, moduleKey, isEnabled: true } },
            upsert: true,
          },
        })),
        { ordered: false },
      ).catch(() => {});
      return ModuleEntitlement.find({ organizationId: orgId }).lean();
    }
    return existing;
  });
};

// Returns { attendance: bool, leave: bool, payroll: bool, recruitment: bool, onboarding: bool }.
// Fails closed (all false) if orgId is missing or the database lookup fails.
const getEntitlements = async (orgId) => {
  if (!orgId) return allDisabled();
  const key = String(orgId);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { ...hit.map };
  try {
    const rows = await ensureEntitlements(orgId);
    const map = allDisabled();
    for (const r of rows) {
      if (MODULE_MAP[r.moduleKey]) map[r.moduleKey] = r.isEnabled === true;
    }
    cache.set(key, { map, expiresAt: Date.now() + CACHE_TTL_MS });
    return { ...map };
  } catch {
    return allDisabled();
  }
};

const isEnabled = async (orgId, moduleKey) => {
  if (!orgId || !MODULE_MAP[moduleKey]) return false;
  const map = await getEntitlements(orgId);
  return map[moduleKey] === true;
};

const logDenied = async ({ req, orgId, moduleKey, source, detail }) => {
  const modLabel = MODULE_MAP[moduleKey]?.label || moduleKey;
  const info = `${modLabel} (${moduleKey})${source ? ` via ${source}` : ''}${detail ? `: ${detail}` : ''}`.slice(0, 280);
  if (orgId && req?.user) {
    await scope.system(() => AuditLog.create({
      organizationId: orgId,
      userId: req.user._id,
      userName: req.user.name,
      action: 'Module Access Denied',
      detail: info,
    })).catch(() => {});
  } else if (orgId) {
    await scope.system(() => PlatformAuditLog.create({
      action: 'Module Access Denied',
      actor: 'anonymous',
      detail: info,
      targetOrgId: orgId,
    })).catch(() => {});
  }
};

const assertEnabled = async (orgId, moduleKey, { req, source, detail } = {}) => {
  const mod = MODULE_MAP[moduleKey];
  if (!mod || !orgId) {
    throw new HttpError(403, 'This module is unavailable for your organization.', { code: 'MODULE_DISABLED', module: moduleKey });
  }
  const ok = await isEnabled(orgId, moduleKey);
  if (!ok) {
    await logDenied({ req, orgId, moduleKey, source, detail });
    throw new HttpError(403, `${mod.label} is disabled for your organization. Contact your administrator.`, { code: 'MODULE_DISABLED', module: moduleKey });
  }
};

const requireModule = (moduleKey) => async (req, _res, next) => {
  try {
    await assertEnabled(req.org, moduleKey, { req, source: 'api', detail: `${req.method} ${req.originalUrl || req.path}` });
    next();
  } catch (e) {
    next(e);
  }
};

// Master Admin Console helpers
const listEntitlementDetails = async (orgId) => {
  const rows = await ensureEntitlements(orgId);
  const byKey = new Map(rows.map((r) => [r.moduleKey, r]));
  return MODULES.map((m) => {
    const r = byKey.get(m.key);
    return {
      moduleKey: m.key,
      label: m.label,
      description: m.description,
      isEnabled: r ? r.isEnabled === true : true,
      updatedAt: r?.updatedAt || null,
      updatedBy: r?.updatedBy || null,
      updatedByName: r?.updatedByName || null,
      updatedByEmail: r?.updatedByEmail || null,
      disabledAt: r?.disabledAt || null,
      reason: r?.reason || null,
    };
  });
};

const setModuleEntitlement = async (orgId, moduleKey, { isEnabled: nextEnabled, admin, reason }) => {
  const mod = MODULE_MAP[moduleKey];
  if (!mod) throw new HttpError(400, 'Unknown module');
  if (typeof nextEnabled !== 'boolean') throw new HttpError(400, 'isEnabled must be a boolean');
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';

  return scope.system(async () => {
    await ensureEntitlements(orgId);
    const current = await ModuleEntitlement.findOne({ organizationId: orgId, moduleKey });
    const previousStatus = current ? current.isEnabled === true : true;
    const now = new Date();

    const updated = await ModuleEntitlement.findOneAndUpdate(
      { organizationId: orgId, moduleKey },
      {
        $set: {
          isEnabled: nextEnabled,
          updatedBy: admin?._id,
          updatedByName: admin?.name || 'Platform Admin',
          updatedByEmail: admin?.email || '',
          reason: cleanReason || undefined,
          ...(nextEnabled ? { disabledAt: null } : { disabledAt: now }),
        },
      },
      { returnDocument: 'after', upsert: true },
    ).lean();

    await ModuleEntitlementHistory.create({
      organizationId: orgId,
      moduleKey,
      previousStatus,
      newStatus: nextEnabled,
      changedBy: admin?._id,
      changedByName: admin?.name || 'Platform Admin',
      changedByEmail: admin?.email || '',
      reason: cleanReason || undefined,
      at: now,
    });

    await PlatformAuditLog.create({
      action: nextEnabled ? 'Module Enabled' : 'Module Disabled',
      actor: admin?.email || admin?.name || 'platform',
      detail: `${mod.label} (${moduleKey})${cleanReason ? `: ${cleanReason}` : ''}`.slice(0, 280),
      targetOrgId: orgId,
    });

    invalidate(orgId);

    return {
      moduleKey: mod.key,
      label: mod.label,
      description: mod.description,
      isEnabled: updated.isEnabled === true,
      updatedAt: updated.updatedAt,
      updatedBy: updated.updatedBy,
      updatedByName: updated.updatedByName,
      updatedByEmail: updated.updatedByEmail,
      disabledAt: updated.disabledAt || null,
      reason: updated.reason || null,
    };
  });
};

const getEntitlementHistory = async (orgId, { moduleKey, page = 1, limit = 25 } = {}) => {
  const q = { organizationId: orgId };
  if (moduleKey && MODULE_MAP[moduleKey]) q.moduleKey = moduleKey;
  const lim = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const skip = (pg - 1) * lim;
  return scope.system(async () => {
    const [items, total] = await Promise.all([
      ModuleEntitlementHistory.find(q).sort({ at: -1 }).skip(skip).limit(lim).lean(),
      ModuleEntitlementHistory.countDocuments(q),
    ]);
    return {
      items: items.map((h) => ({
        id: String(h._id),
        moduleKey: h.moduleKey,
        moduleLabel: MODULE_MAP[h.moduleKey]?.label || h.moduleKey,
        previousStatus: h.previousStatus,
        newStatus: h.newStatus,
        changedByName: h.changedByName,
        changedByEmail: h.changedByEmail,
        reason: h.reason || null,
        at: h.at,
      })),
      total,
      page: pg,
      pages: Math.max(Math.ceil(total / lim), 1),
    };
  });
};

module.exports = {
  MODULES,
  MODULE_MAP,
  MODULE_KEYS,
  invalidate,
  ensureEntitlements,
  getEntitlements,
  isEnabled,
  assertEnabled,
  requireModule,
  listEntitlementDetails,
  setModuleEntitlement,
  getEntitlementHistory,
};
