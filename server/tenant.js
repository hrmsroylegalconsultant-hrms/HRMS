// Centralised tenant resolution. The ONLY place that parses the hostname.
//   console.<BASE_DOMAIN>    -> platform admin portal (master admin)
//   careers.<BASE_DOMAIN>    -> default tenant's candidate/careers site (when DEFAULT_TENANT is set)
//   <BASE_DOMAIN>            -> default tenant's HRMS (when DEFAULT_TENANT is set)
//   <sub>.<BASE_DOMAIN>      -> that organization's HRMS
//   careers.<sub>.<BASE_DOMAIN> -> that organization's candidate/careers site
// Nothing here trusts a URL parameter, body field, header other than Host (X-Forwarded-Host only if TRUST_PROXY is set) or cookie.
const { HttpError } = require('./lib');
const { Organization } = require('./models');
const scope = require('./tenantScope');

const baseDomain = () => String(process.env.BASE_DOMAIN || 'hrms.theroylegalconsultant.com').toLowerCase();
const PLATFORM_SUB = 'console';
const RESERVED = ['admin', 'console', 'careers', 'www', 'api', 'app', 'mail', 'support', 'help', 'docs'];
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;

// Why a subdomain cannot be used, or null. Shared by the platform admin API and host parsing.
const subdomainProblem = (s) => {
  if (typeof s !== 'string' || !s) return 'Subdomain is required';
  if (s !== s.toLowerCase()) return 'Subdomain must be lowercase';
  if (/\s/.test(s)) return 'Subdomain cannot contain spaces';
  if (!SUBDOMAIN_RE.test(s)) return 'Use 1-30 lowercase letters, numbers or hyphens (not at the start or end)';
  if (RESERVED.includes(s)) return 'That subdomain is reserved';
  return null;
};

// Development/test only: a host that is not under BASE_DOMAIN (127.0.0.1, bare localhost) falls back to this organization.
// Never honoured in production, so production hostnames always decide the tenant.
const devDefault = () => (process.env.NODE_ENV === 'production' ? '' : process.env.DEFAULT_TENANT || (process.env.NODE_ENV === 'test' ? 'rlc' : ''));

const hostMap = () => {
  const raw = process.env.HOST_TENANT_MAP || '';
  const map = Object.create(null);
  for (const entry of raw.split(',')) {
    const idx = entry.indexOf('=');
    if (idx <= 0) continue;
    const h = entry.slice(0, idx).trim().toLowerCase();
    const target = entry.slice(idx + 1).trim().toLowerCase();
    if (h && target) map[h] = target;
  }
  return map;
};

// -> { kind: 'platform' } | { kind: 'tenant', sub } | { kind: 'unknown' }
const parseHost = (hostname) => {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const mapped = hostMap()[host];
  if (mapped) {
    if (mapped === PLATFORM_SUB) return { kind: 'platform' };
    const sub = mapped.startsWith('careers.') ? mapped.slice(8) : mapped;
    return subdomainProblem(sub) ? { kind: 'unknown' } : { kind: 'tenant', sub, careers: sub !== mapped };
  }
  const base = baseDomain();
  const rootSub = (process.env.DEFAULT_TENANT || '').trim().toLowerCase();
  if (host === base && rootSub && !subdomainProblem(rootSub)) {
    return { kind: 'tenant', sub: rootSub };
  }
  if (host.endsWith('.' + base)) {
    const label = host.slice(0, -(base.length + 1));
    if (label === PLATFORM_SUB) return { kind: 'platform' };
    if (label === 'careers' && rootSub && !subdomainProblem(rootSub)) {
      return { kind: 'tenant', sub: rootSub, careers: true };
    }
    const sub = label.startsWith('careers.') ? label.slice(8) : label; // careers.<sub>.<BASE_DOMAIN> is the same organization's candidate site
    return subdomainProblem(sub) ? { kind: 'unknown' } : { kind: 'tenant', sub, careers: sub !== label };
  }
  const d = devDefault();
  return d ? { kind: 'tenant', sub: d } : { kind: 'unknown' };
};

// Resolves the organization for every /api request and opens the tenant context the Mongoose plugin enforces.
const resolveTenant = async (req, _res, next) => {
  const h = parseHost(req.hostname);
  if (h.kind === 'platform') { req.tenant = { kind: 'platform' }; return scope.run({ kind: 'platform' }, next); }
  if (h.kind === 'unknown') throw new HttpError(404, 'Organization not found');
  if (h.careers && !/^\/(careers|tenant)(\/|$)/.test(req.path)) throw new HttpError(404, 'Not found'); // the candidate host serves candidate APIs only, never staff ones
  const org = await scope.system(() => Organization.findOne({ subdomain: h.sub }).lean());
  if (!org) throw new HttpError(404, 'Organization not found');
  if (org.status === 'inactive') throw new HttpError(403, 'This organization is currently inactive.');
  req.tenant = { kind: 'tenant', org };
  req.org = org._id; // from the hostname, never from the client; auth() checks the signed-in user belongs to it
  // a client may never name its own organization
  if (req.body && typeof req.body === 'object') delete req.body.organizationId;
  scope.run({ kind: 'tenant', org: org._id }, next);
};

const tenantOnly = (req, _res, next) => (req.tenant?.kind === 'tenant' ? next() : next(new HttpError(404, 'Not found')));
const platformOnly = (req, _res, next) => (req.tenant?.kind === 'platform' ? next() : next(new HttpError(404, 'Not found')));

module.exports = { baseDomain, PLATFORM_SUB, RESERVED, subdomainProblem, parseHost, resolveTenant, tenantOnly, platformOnly };
