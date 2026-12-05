// Configuration Agent. Recognises a supported configuration instruction, reads the current configuration from the existing services,
// validates with the existing engines (CTC formula graph, payroll-config normalizer) and previews old -> new. On confirmation it saves
// through the same routes the Compensation and Payroll Configuration screens use, so validation, history and audit are theirs.
// Statutory values (ESI, PT, gratuity, minimum wage, TDS) are never set here: the agent only reads them.
const { registerAgent, callService: call } = require('./framework');
const { CtcComponent, PfConfig } = require('../models');
const C = require('../ctc');
const PC = require('../payrollConfig');

const CT = '/api/compensation', CF = '/api/payroll-config';
const REASON = 'Requested through the Configuration Agent';
const today = () => new Date().toISOString().slice(0, 10);
const dayBefore = (ymd) => new Date(Date.parse(ymd) - 864e5).toISOString().slice(0, 10);
const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const iso = (t, ...words) => { const m = String(t).match(new RegExp(`(?:${words.join('|')})[^0-9]{0,20}(20\\d{2}-\\d{2}-\\d{2})`, 'i')); return m?.[1]; };
const effDate = (text) => iso(text, 'from', 'effective', 'w\\.?e\\.?f\\.?', 'starting', 'with effect from');
const rule = (c) => c.calculationType === 'formula' ? `formula ${c.formula}` : c.calculationType === 'percentage' ? `${c.percentage}% of ${c.percentOf}` : c.calculationType === 'fixed' ? `fixed ${c.amount}` : c.calculationType;
const snap = (c) => ({ calculationType: c.calculationType, percentage: c.percentage, percentOf: c.percentOf, formula: c.formula, amount: c.amount });
const EFFECTIVE_Q = (what) => `From which date should ${what} take effect? (YYYY-MM-DD, for example ${today()})`;

// ------------------------------------------------------------------------------------------------ salary component formulas
const componentRule = {
  id: 'config.component_rule', name: 'Set a salary component as a percentage', description: 'Sets a component to a percentage of CTC or of another component (for example Basic = 50% of CTC, HRA = 50% of Basic).',
  examples: ['Set Basic to 50% of CTC', 'Make HRA 50% of Basic'], phrases: [], weight: 1, when: (t) => /\d+(?:\.\d+)?\s*(?:%|per ?cent)\s*of\b/i.test(t), not: ['esi', 'gratuity', 'cutoff', 'allowance'],
  required: ['component', 'percent', 'base'], labels: { component: 'Which salary component? Use its name or code (for example Basic, HRA).', percent: 'What percentage (0 to 100)?', base: 'A percentage of what: CTC, or another component (for example Basic)?' }, confirm: true,
  service: 'PUT /api/compensation/ctc-components/:id (CTC formula engine)',
  parse: (text, lk, p) => { const comps = p.components || []; return { component: comps[0], base: p.mentionsCtc && !/\bof\s+(?:the\s+)?basic\b/i.test(text) ? 'CTC' : comps[1] || (p.mentionsCtc ? 'CTC' : undefined) }; },
  reply: (want, text, lk) => { const t = text.trim().toUpperCase(); if (want === 'base' && /^(ANNUAL )?CTC$/.test(t)) return 'CTC'; const c = lk.components.find((x) => x.code === t || x.name.toUpperCase() === t); return want === 'component' || want === 'base' ? c?.code : undefined; },
  async plan(ctx, p) {
    const errors = [], list = await call(ctx, 'GET', `${CT}/ctc-components`), cur = list.find((c) => c.code === p.component);
    if (!cur) return { errors: [`There is no salary component ${p.component}.`] };
    if (!(p.percent >= 0 && p.percent <= 100)) errors.push('A percentage must be between 0 and 100.');
    if (p.base !== 'CTC' && !list.find((c) => c.code === p.base)) errors.push(`There is no salary component ${p.base} to take a percentage of.`);
    if (p.base === p.component) errors.push('A component cannot be a percentage of itself.');
    if (cur.calculationType === 'statutory') errors.push(`${cur.code} is a statutory component; its amount comes from the statutory configuration and is not set here.`);
    if (errors.length) return { errors };
    const next = p.base === 'CTC' ? { calculationType: 'formula', formula: `ANNUAL_CTC * ${p.percent / 100} / ${cur.annualPeriods || C.PERIODS[cur.frequency] || 12}`, percentage: undefined, percentOf: undefined, amount: undefined }
      : { calculationType: 'percentage', percentage: p.percent, percentOf: p.base, formula: undefined, amount: undefined };
    if (cur.frequency !== 'monthly' && p.base === 'CTC') errors.push(`${cur.code} is paid ${cur.frequency.replace('_', ' ')}; a CTC percentage is only set here for monthly components.`);
    // the existing engine's own dependency ordering: refuses a circular chain before anything is saved
    const [rows, pfs] = await Promise.all([CtcComponent.find({ organizationId: ctx.org }).lean(), PfConfig.find({ organizationId: ctx.org, status: 'active' }).lean()]);
    try { C.orderComponents(rows.map((r) => (r.code === cur.code ? { ...r, ...next } : r)), pfs); } catch (e) { if (e instanceof C.FormulaError) errors.push(`Circular salary formula: ${e.message}`); else throw e; }
    if (p.base === 'CTC') { const v = await call(ctx, 'POST', `${CT}/formula/validate`, { code: cur.code, formula: next.formula }); if (!v.valid) errors.push(...v.errors); }
    if (errors.length) return { errors };
    return { summary: `Change ${cur.name} (${cur.code}) from ${rule(cur)} to ${p.base === 'CTC' ? `${p.percent}% of CTC` : `${p.percent}% of ${p.base}`}.`, details: { component: cur.code, current: rule(cur), proposed: next.formula ? `formula ${next.formula}` : `${p.percent}% of ${p.base}`, effectiveFrom: cur.effectiveFrom, status: cur.status, next },
      warnings: ['Payrolls already calculated are marked to be recalculated; finalized payrolls keep the figures they were calculated with.', 'The component keeps its existing effective date; the earlier rule is saved in this change record.'] };
  },
  async execute(ctx, p, plan) {
    const list = await call(ctx, 'GET', `${CT}/ctc-components`), cur = list.find((c) => c.code === p.component);
    const { id, createdAt, updatedAt, createdByName, updatedByName, ...body } = cur;
    const saved = await call(ctx, 'PUT', `${CT}/ctc-components/${cur.id}`, { ...body, ...plan.details.next });
    return { message: `${saved.name} (${saved.code}) is now ${rule(saved)}. The previous rule (${rule(cur)}) is kept in the agent's change record and the audit log.`, data: { component: saved.code, rule: rule(saved) },
      affected: [{ kind: 'ctcComponent', ref: saved.code }], before: snap(cur), after: snap(saved) };
  },
};

const addAllowance = {
  id: 'config.add_allowance', name: 'Add a monthly allowance', description: 'Creates a new fixed monthly earning component in the salary component master.',
  examples: ['Add a new monthly allowance named Travel Allowance of 2000'], phrases: [['add', 'create', 'new', 'introduce'], ['allowance']],
  required: ['name', 'amount'], labels: { name: 'What should the allowance be called?', amount: 'What is the fixed monthly amount?' }, confirm: true, service: 'POST /api/compensation/ctc-components',
  parse: (text) => { const m = text.match(/(?:named|called|name)\s+"?([A-Za-z][A-Za-z0-9 &-]{1,40}?)"?(?=\s+(?:of|at|with|for|worth|amounting|as)\b|\s*$)/i) || text.match(/\b(?:add|create)\s+(?:a |an )?(?:new )?(?:monthly )?([A-Za-z][A-Za-z0-9 &-]{1,30}?)\s+allowance/i); return { name: m?.[1] && !/^(monthly|new)$/i.test(m[1]) ? m[1].replace(/\s+allowance$/i, '').trim() + ' Allowance' : undefined }; },
  reply: (want, text) => (want === 'name' ? text.trim().slice(0, 60) : want === 'amount' && /^[\d,.]+$/.test(text.trim()) ? Number(text.replace(/,/g, '')) : undefined),
  async plan(ctx, p) {
    const code = p.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30), errors = [];
    if (!(p.amount >= 0)) errors.push('The amount must be 0 or more.');
    if (!C.CODE_RE.test(code) || C.RESERVED.includes(code)) errors.push(`"${p.name}" cannot be turned into a valid component code. Use a name that starts with a letter.`);
    if ((await call(ctx, 'GET', `${CT}/ctc-components`)).some((c) => c.code === code || c.name.toLowerCase() === p.name.toLowerCase())) errors.push(`A component called ${p.name} (${code}) already exists. Say "Set ${p.name} ..." to change it.`);
    if (errors.length) return { errors };
    return { summary: `Add a monthly earning component "${p.name}" (${code}), fixed ${p.amount} per month, active from ${today()}, included in CTC.`, details: { name: p.name, code, amount: p.amount, frequency: 'monthly', type: 'earning', effectiveFrom: today() }, warnings: ['It applies to salary structures and payroll from today. Existing payroll results are not changed until recalculated.'] };
  },
  async execute(ctx, p, plan) {
    const d = plan.details, made = await call(ctx, 'POST', `${CT}/ctc-components`, { name: d.name, code: d.code, type: 'earning', calculationType: 'fixed', amount: d.amount, frequency: 'monthly', includeInCtc: true, status: 'active', effectiveFrom: d.effectiveFrom });
    return { message: `Added ${made.name} (${made.code}), fixed ${made.amount} per month.`, data: { code: made.code }, affected: [{ kind: 'ctcComponent', ref: made.code }], after: { code: made.code, amount: made.amount } };
  },
};

// ------------------------------------------------------------------------------------------------ PF contribution (effective-dated: a new version, the old one ends the day before)
const pfRate = {
  id: 'config.pf_rate', name: 'Change the PF contribution rate', description: 'Creates a new effective-dated PF configuration with a different employer or employee rate; the current one ends the day before.',
  examples: ['Set employer PF contribution to 12% from 2026-12-01'], phrases: [['pf'], ['employer', 'employee']], required: ['side', 'percent', 'effectiveFrom'],
  labels: { side: 'Employer or employee contribution?', percent: 'What rate in percent (0 to 100)?', effectiveFrom: EFFECTIVE_Q('the new PF rate') }, confirm: true, service: 'POST/PUT /api/compensation/pf-configs',
  parse: (text) => ({ side: /\bemployer\b/i.test(text) ? 'employer' : /\bemployee\b/i.test(text) ? 'employee' : undefined, effectiveFrom: effDate(text) }),
  reply: (want, text) => (want === 'side' ? (/employer/i.test(text) ? 'employer' : /employee/i.test(text) ? 'employee' : undefined) : want === 'effectiveFrom' ? (text.match(/(20\d{2}-\d{2}-\d{2})/) || [])[1] : want === 'percent' && /^[\d.]+$/.test(text.trim()) ? Number(text) : undefined),
  async plan(ctx, p) {
    const key = p.side === 'employer' ? 'employerRate' : 'employeeRate', all = await call(ctx, 'GET', `${CT}/pf-configs`), act = all.filter((c) => c.status === 'active').sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
    const errors = [];
    if (!(p.percent >= 0 && p.percent <= 100)) errors.push('A rate must be between 0 and 100.');
    if (!act.length) errors.push('No active PF configuration exists. Create the first one in Compensation > PF configuration: the agent does not invent statutory values.');
    const cur = act[0];
    if (cur && p.effectiveFrom <= cur.effectiveFrom) errors.push(`The new rate must start after the current configuration's start date (${cur.effectiveFrom}).`);
    if (cur?.effectiveTo) errors.push(`The current PF configuration already ends on ${cur.effectiveTo}; adjust it in Compensation > PF configuration.`);
    if (cur && cur[key] === p.percent) errors.push(`The ${p.side} PF rate is already ${p.percent}%.`);
    if (errors.length) return { errors };
    return { summary: `Change the ${p.side} PF rate from ${cur[key]}% to ${p.percent}% effective ${p.effectiveFrom}. The current configuration ends ${dayBefore(p.effectiveFrom)}; payroll before that date keeps ${cur[key]}%.`, details: { side: p.side, current: cur[key], proposed: p.percent, effectiveFrom: p.effectiveFrom, endsPrevious: dayBefore(p.effectiveFrom), wageCeiling: cur.wageCeiling },
      warnings: ['Statutory contribution rates are normally set by law: confirm this value from the official notification.'] };
  },
  async execute(ctx, p) {
    const key = p.side === 'employer' ? 'employerRate' : 'employeeRate', act = (await call(ctx, 'GET', `${CT}/pf-configs`)).filter((c) => c.status === 'active').sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom)), cur = act[0];
    const { id, createdAt, updatedAt, createdByName, updatedByName, history, version, ...body } = cur;
    await call(ctx, 'PUT', `${CT}/pf-configs/${cur.id}`, { ...body, effectiveTo: dayBefore(p.effectiveFrom) });
    let made;
    try { made = await call(ctx, 'POST', `${CT}/pf-configs`, { ...body, [key]: p.percent, effectiveFrom: p.effectiveFrom, effectiveTo: undefined, status: 'active' }); }
    catch (e) { await call(ctx, 'PUT', `${CT}/pf-configs/${cur.id}`, { ...body, effectiveTo: body.effectiveTo || undefined }).catch(() => {}); throw e; } // never leave the old version ended with no successor
    return { message: `PF ${p.side} rate is ${p.percent}% from ${p.effectiveFrom} (new version); the previous configuration ended ${dayBefore(p.effectiveFrom)} and is preserved.`, data: { side: p.side, rate: p.percent, effectiveFrom: p.effectiveFrom }, affected: [{ kind: 'pfConfig', ref: String(made.id) }], before: { [key]: cur[key], effectiveFrom: cur.effectiveFrom }, after: { [key]: p.percent, effectiveFrom: p.effectiveFrom } };
  },
};

// ------------------------------------------------------------------------------------------------ versioned payroll rules (cut-offs, LOP proration)
// New version -> activate, both through the Payroll Configuration routes (validation, previous version closed, history, recalculation flags).
const newVersion = async (ctx, type, data, effectiveFrom) => {
  const d = await call(ctx, 'POST', `${CF}/types/${type}`, { data, effectiveFrom, reason: REASON });
  try { return await call(ctx, 'POST', `${CF}/types/${type}/${d.id}/activate`, { reason: REASON }); }
  catch (e) { throw Object.assign(e, { message: `${e.message}. The new version was saved as a draft in Payroll Configuration and is not in effect.` }); }
};
const versionGuard = async (ctx, type, effectiveFrom) => { // the new version must start after the latest one
  const r = await call(ctx, 'GET', `${CF}/types/${type}`), latest = r.items.filter((i) => ['active', 'superseded'].includes(i.status)).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  return { current: r.current, error: latest && effectiveFrom <= latest.effectiveFrom ? `The new version must start after ${latest.effectiveFrom}, when version ${latest.version} began.` : null };
};

const CUT_WORDS = { attendance: ['attendance'], leave: ['leave'], overtime: ['overtime', 'ot'], payrollInputs: ['payroll inputs', 'inputs', 'input'], salaryChanges: ['salary changes', 'salary revision', 'revisions'], bonus: ['bonus'], incentives: ['incentive', 'incentives'], reimbursements: ['reimbursement', 'reimbursements'], arrears: ['arrears', 'arrear'], recoveries: ['recoveries', 'recovery'] };
const cutoff = {
  id: 'config.cutoff', name: 'Configure a payroll cutoff', description: 'Sets how many days after the period end a category of changes (attendance, leave, inputs, ...) is accepted, and whether later changes are allowed, warned or blocked.',
  modulesFor: (p) => (p?.category === 'attendance' ? ['payroll', 'attendance'] : p?.category === 'leave' ? ['payroll', 'leave'] : ['payroll']),
  examples: ['Set the attendance cutoff to 5 days after period end from 2026-12-01'], phrases: [['cutoff'], ['set', 'configure', 'change', 'update', 'make']], not: ['show', 'what'], required: ['category', 'offset', 'effectiveFrom'],
  labels: { category: `Which category? (${Object.values(PC.CUT_CATEGORIES).join(', ')})`, offset: 'How many days after the period end? (use a negative number for days before)', effectiveFrom: EFFECTIVE_Q('the cutoff') }, confirm: true, service: 'POST /api/payroll-config/types/cutoffs (+ activate)',
  parse: (text) => {
    const t = ` ${text.toLowerCase()} `, category = Object.entries(CUT_WORDS).find(([, ws]) => ws.some((w) => t.includes(` ${w} `)))?.[0];
    const m = t.match(/(-?\d+)\s*days?\s*(after|before)?/), offset = m ? Number(m[1]) * (m[2] === 'before' && Number(m[1]) > 0 ? -1 : 1) : undefined;
    return { category, offset, action: /\bblock\b/.test(t) ? 'block' : /\bwarn\b/.test(t) ? 'warn' : /\ballow\b/.test(t) ? 'allow' : undefined, effectiveFrom: effDate(text) };
  },
  reply: (want, text) => (want === 'offset' && /^-?\d+$/.test(text.trim()) ? Number(text) : want === 'effectiveFrom' ? (text.match(/(20\d{2}-\d{2}-\d{2})/) || [])[1] : want === 'category' ? Object.entries(CUT_WORDS).find(([, ws]) => ws.some((w) => ` ${text.toLowerCase()} `.includes(` ${w} `)))?.[0] : undefined),
  async plan(ctx, p) {
    const g = await versionGuard(ctx, 'cutoffs', p.effectiveFrom); if (g.error) return { errors: [g.error] };
    const before = g.current.data, data = { ...before, [p.category]: { offsetDays: p.offset, action: p.action || before[p.category]?.action || 'allow' } }, { errors } = PC.normalize('cutoffs', data);
    if (errors.length) return { errors: errors.map((e) => e.message) };
    return { summary: `Change the ${PC.CUT_CATEGORIES[p.category]} cutoff from ${before[p.category]?.offsetDays ?? 'the calendar date'} to ${p.offset} day(s) after period end (${data[p.category].action}), effective ${p.effectiveFrom}.`, details: { category: p.category, current: before[p.category], proposed: data[p.category], effectiveFrom: p.effectiveFrom, data },
      warnings: ['A new configuration version is created; the earlier version stays in history and applies to earlier periods.'] };
  },
  async execute(ctx, p, plan) {
    const v = await newVersion(ctx, 'cutoffs', plan.details.data, p.effectiveFrom);
    return { message: `${PC.CUT_CATEGORIES[p.category]} cutoff is now ${p.offset} day(s) after period end from ${p.effectiveFrom} (configuration version ${v.version}).`, data: { category: p.category, version: v.version }, affected: [{ kind: 'payrollConfiguration', ref: `cutoffs v${v.version}` }], before: plan.details.current, after: plan.details.proposed };
  },
};

const lopRule = {
  id: 'config.lop_rule', name: 'Update the LOP (unpaid leave) calculation basis', description: 'Chooses how unpaid-leave days are divided: calendar days, a fixed number of days, or working days.',
  examples: ['Update the LOP calculation rule to calendar days from 2026-12-01'], phrases: [['lop', 'unpaid leave', 'proration']], not: ['show', 'what', 'pending'], required: ['method', 'effectiveFrom'],
  labels: { method: 'Which basis: calendar days, fixed days (say how many), or working days?', effectiveFrom: EFFECTIVE_Q('the new LOP basis') }, confirm: true, service: 'POST /api/payroll-config/types/proration (+ activate)',
  parse: (text) => { const t = text.toLowerCase(), fd = t.match(/fixed\s*(?:at\s*)?(\d{1,2})|(\d{1,2})\s*(?:fixed )?days\b/); return { method: /\bcalendar\b/.test(t) ? 'calendar_days' : /\bworking\b/.test(t) ? 'working_days' : /\bfixed\b|\b\d{2}\s*days\b/.test(t) ? 'fixed_days' : undefined, fixedDays: fd ? Number(fd[1] || fd[2]) : undefined, effectiveFrom: effDate(text) }; },
  reply: (want, text) => (want === 'method' ? (/calendar/i.test(text) ? 'calendar_days' : /working/i.test(text) ? 'working_days' : /fixed/i.test(text) ? 'fixed_days' : undefined) : want === 'effectiveFrom' ? (text.match(/(20\d{2}-\d{2}-\d{2})/) || [])[1] : undefined),
  async plan(ctx, p) {
    if (p.method === 'fixed_days' && !(p.fixedDays >= 1 && p.fixedDays <= 31)) return { clarify: { kind: 'param', param: 'fixedDays', question: 'How many fixed days (1 to 31)?' } };
    const g = await versionGuard(ctx, 'proration', p.effectiveFrom); if (g.error) return { errors: [g.error] };
    const before = g.current.data, data = { ...before, unpaidLeave: p.method, fixedDays: p.method === 'fixed_days' ? p.fixedDays : before.fixedDays }, { errors } = PC.normalize('proration', data);
    if (errors.length) return { errors: errors.map((e) => e.message) };
    return { summary: `Change the unpaid-leave (LOP) basis from ${before.unpaidLeave || 'the payroll settings default'} to ${p.method.replace('_', ' ')}${p.method === 'fixed_days' ? ` (${p.fixedDays} days)` : ''}, effective ${p.effectiveFrom}.`, details: { current: before.unpaidLeave, proposed: p.method, fixedDays: data.fixedDays, effectiveFrom: p.effectiveFrom, data },
      warnings: ['Applies to payroll periods from the effective date; finalized payroll is not changed.'] };
  },
  async execute(ctx, p, plan) {
    const v = await newVersion(ctx, 'proration', plan.details.data, p.effectiveFrom);
    return { message: `LOP basis is now ${p.method.replace('_', ' ')} from ${p.effectiveFrom} (configuration version ${v.version}).`, data: { version: v.version }, affected: [{ kind: 'payrollConfiguration', ref: `proration v${v.version}` }], before: { unpaidLeave: plan.details.current }, after: { unpaidLeave: p.method } };
  },
};
lopRule.reply = ((orig) => (want, text, lk) => (want === 'fixedDays' && /^\d{1,2}$/.test(text.trim()) ? Number(text) : orig(want, text, lk)))(lopRule.reply);

// ------------------------------------------------------------------------------------------------ read-only views and refused statutory changes
const AREAS = { components: ['component', 'components', 'salary structure', 'ctc', 'earnings', 'deductions'], pf: ['pf'], esi: ['esi'], pt: ['professional tax', 'pt'], lwf: ['lwf'], tds: ['tds', 'income tax'], gratuity: ['gratuity'],
  minimumWage: ['minimum wage', 'minimum wages'], cutoffs: ['cutoff', 'cutoffs'], proration: ['lop', 'proration', 'unpaid leave'], rounding: ['rounding'], lock: ['lock'], frequency: ['payment date', 'frequency'], calendar: ['calendar', 'periods'] };
const areaOf = (t) => { const s = ` ${t.toLowerCase()} `; return Object.entries(AREAS).find(([, ws]) => ws.some((w) => s.includes(` ${w} `)))?.[0]; };
const show = {
  id: 'config.show', name: 'Show current configuration', description: 'Reads the current configuration: components, PF, ESI, PT, gratuity, minimum wage, cutoffs, LOP basis, rounding, lock, payroll calendar.',
  examples: ['Show the current PF configuration', 'What are the payroll cutoffs?'], phrases: [['show', 'display', 'view', 'list', 'what', 'current', 'tell me', 'get']], required: ['area'], labels: { area: `Which configuration? (${Object.keys(AREAS).join(', ')})` }, confirm: false,
  parse: (text) => ({ area: areaOf(text) }), reply: (want, text) => (want === 'area' ? areaOf(text) : undefined),
  async plan() { return {}; },
  async execute(ctx, p) {
    const a = p.area; let lines = [], data = {};
    if (a === 'components') { const l = await call(ctx, 'GET', `${CT}/ctc-components`); lines = l.map((c) => `${c.code} (${c.type}, ${c.status}): ${rule(c)}`); data = { count: l.length }; }
    else if (a === 'pf') { const l = await call(ctx, 'GET', `${CT}/pf-configs`); lines = l.map((c) => `${c.status} from ${c.effectiveFrom}${c.effectiveTo ? ` to ${c.effectiveTo}` : ''}: employee ${c.employeeRate}%, employer ${c.employerRate}%, wage ceiling ${c.wageCeiling ?? 'none'}`); data = { count: l.length }; }
    else if (['esi', 'pt', 'lwf', 'tds'].includes(a)) { const l = (await call(ctx, 'GET', `/api/statutory/rules?ruleType=${a}`)).items; lines = l.slice(0, 15).map((r) => `${r.name || r.ruleType} (${r.status}${r.state ? `, ${r.state}` : ''}) from ${String(r.effectiveFrom).slice(0, 10)}`); data = { count: l.length }; }
    else if (a === 'minimumWage') { const l = await call(ctx, 'GET', `${CT}/wage-rules`); const items = l.items || l; lines = items.slice(0, 15).map((r) => `${r.state}${r.zone ? `/${r.zone}` : ''} ${r.employmentCategory || ''}: ${r.minimumWage} per ${r.wagePeriod} (${r.status})`); data = { count: items.length }; }
    else if (a === 'gratuity') { const c = await call(ctx, 'GET', '/api/payroll/fnf/config'); lines = [`Gratuity settings are held in the Full & Final configuration: ${JSON.stringify(c.gratuity || c.config?.gratuity || 'see Payroll > Full & Final settings')}`.slice(0, 300)]; }
    else if (a === 'calendar') { const l = await call(ctx, 'GET', '/api/payroll/periods?limit=12'); lines = l.items.map((x) => `${x.payrollMonth} ${x.startDate} to ${x.endDate}, cutoff ${x.cutoffDate}, pay ${x.paymentDate}: ${x.status}`); data = { count: l.total }; }
    else { const r = await call(ctx, 'GET', `${CF}/types/${a}`); lines = [`${r.label}: ${r.current.configured ? `version ${r.current.version}, effective ${String(r.current.effectiveFrom).slice(0, 10)}` : 'not configured (defaults apply)'}`, JSON.stringify(r.current.data).slice(0, 400)]; data = { version: r.current.version }; }
    return { message: lines.length ? `Current ${a} configuration:\n${lines.join('\n')}` : `Nothing is configured for ${a} yet.`, data: { area: a, ...data, lines: lines.slice(0, 30) } };
  },
};

const REFUSED = ['esi', 'professional tax', 'pt', 'gratuity', 'minimum wage', 'lwf', 'tds', 'salary structure template', 'structure template', 'approval workflow'];
const statutoryRefusal = {
  id: 'config.statutory_change', name: 'Statutory or structural changes (not done by the agent)', description: 'ESI, PT, gratuity, minimum wage, TDS and workflow/template changes are not made by the agent.',
  examples: ['Change the professional tax slab'], phrases: [REFUSED, ['set', 'change', 'update', 'configure', 'create', 'add', 'modify', 'edit']], not: ['show', 'what', 'list'], required: [], confirm: false,
  async plan() { return { errors: ['The agent does not set statutory values or templates: ESI, professional tax, gratuity, minimum wage and TDS come from the official statutory datasets, and salary structure templates and approval workflows have their own screens. I can show you the current values ("Show the current ESI configuration"), or open Statutory configuration, Minimum Wage, Compensation or Workflows to change them there.'] }; },
  async execute() { return { message: '' }; },
};

registerAgent({ id: 'config', module: 'payroll', name: 'Configuration Agent', description: 'Configures salary components, PF, payroll cut-offs and LOP rules through the existing configuration services. Super Admin only.',
  examples: ['Set Basic to 50% of CTC', 'Make HRA 50% of Basic', 'Show the current PF configuration'], commands: [componentRule, addAllowance, pfRate, cutoff, lopRule, show, statutoryRefusal] });
