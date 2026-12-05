// Rule-based agent framework (no LLM, no external AI). It owns: the agent and command registries, the deterministic interpreter
// (synonyms, phrase groups, parameter extraction, missing / ambiguous detection), the plan -> confirm -> execute workflow and the audit trail.
// It never calculates salary or touches business data itself: a command's `plan` and `execute` call the existing HRMS routes in-process
// (so every permission, validation, status flow, lock and audit of those services still applies), and the interpreter only ever
// selects a registered command id and its structured parameters. Free text is never turned into code, queries or URLs.
const http = require('http');
const { HttpError, audit } = require('../lib');
const { getEntitlements, assertEnabled, MODULE_MAP } = require('../entitlements');
const { AgentExecution } = require('../agentModels');
const { Organization, Master, CtcComponent, Employee, PayrollPeriod } = require('../models');

const CONFIRM_MINUTES = 15;
const AGENT_ROLES = ['super_admin']; // every agent in this framework: Super Admin only (effective role, so Employee Mode is refused too)

// ---------------------------------------------------------------- registries
const agents = new Map(), commands = new Map();
const registerAgent = (a) => {
  agents.set(a.id, { roles: AGENT_ROLES, ...a, commands: a.commands.map((c) => c.id) });
  for (const c of a.commands) {
    if (commands.has(c.id)) throw new Error(`Duplicate agent command ${c.id}`);
    commands.set(c.id, { required: [], optional: [], labels: {}, not: [], confirm: true, ...c, agent: a.id });
  }
};
const listAgents = (entitlements) => [...agents.values()].map((a) => ({
  id: a.id, name: a.name, description: a.description, examples: a.examples,
  module: a.module || null,
  enabled: !a.module || !entitlements || entitlements[a.module] === true,
  commands: a.commands.map((id) => { const c = commands.get(id); return { id, name: c.name, description: c.description, example: c.examples?.[0], confirm: c.confirm, required: c.required }; }),
}));
const listAgentsFor = async (orgId) => listAgents(await getEntitlements(orgId));

const requiredModules = (agent, cmd, params) => {
  const set = new Set();
  if (agent?.module) set.add(agent.module);
  if (cmd?.module) set.add(cmd.module);
  if (cmd?.modulesFor) for (const m of cmd.modulesFor(params) || []) if (m) set.add(m);
  return [...set];
};

const MODULE_KEYWORDS = [
  ['attendance', /\b(attendance|punch|regularization|shift|shifts|muster)\b/i],
  ['leave', /\b(leave|leaves|unpaid leave)\b/i],
  ['payroll', /\b(payroll|pay roll|payslip|payslips|salary|ctc|pf|esi|tds|fnf|full and final|cutoff|lop)\b/i],
  ['recruitment', /\b(recruitment|requisition|candidate|candidates|interview|interviews|offer|offers|hiring)\b/i],
  ['onboarding', /\b(onboarding|new hire|joining)\b/i],
];
const disabledModuleInText = (text, ent) => {
  for (const [mod, rx] of MODULE_KEYWORDS) {
    if (ent[mod] === false && rx.test(text)) return mod;
  }
  return null;
};

const assertCommandModules = async (ctx, cmd, params) => {
  const agent = agents.get(cmd?.agent);
  for (const mod of requiredModules(agent, cmd, params)) {
    await assertEnabled(ctx.org, mod, { req: ctx.req, source: 'agent', detail: `${cmd.agent}:${cmd.id}` });
  }
};

// ---------------------------------------------------------------- text helpers
const SYNONYMS = [[/\bpay[\s-]?slips?\b|\bsalary (?:slips?|statements?)\b/g, 'payslip'], [/\bf\s*&\s*f\b|\bfnf\b|\bfull (?:and|&) final\b/g, 'fnf'], [/\bloss of pay\b/g, 'lop'],
  [/\bpay[\s-]?roll\b/g, 'payroll'], [/\bbasic (?:salary|pay|wage)\b/g, 'basic'], [/\bprovident fund\b/g, 'pf'], [/\bcost to company\b/g, 'ctc'], [/\bcut[\s-]?off\b/g, 'cutoff'],
  [/\bper ?cent\b/g, '%']];
const norm = (s) => ` ${SYNONYMS.reduce((t, [r, to]) => t.replace(r, to), String(s || '').toLowerCase()).replace(/\.(?=\s|$)/g, ' ').replace(/[^a-z0-9%./\-\s]/g, ' ').replace(/\s+/g, ' ').trim()} `; // a sentence-ending "." must not stick to the last word
const has = (t, alt) => t.includes(` ${alt} `);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthIdx = (w) => MONTHS.findIndex((m) => m === w || (w.length >= 3 && m.startsWith(w) && w.length <= 4 && !(m === 'may' && w !== 'may')));
const pad = (n) => String(n).padStart(2, '0');
const nowMonth = (d = new Date(), shift = 0) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + shift, 1)); return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}`; };

// Government identifiers and long account-like numbers are masked before an instruction is stored or echoed.
const redact = (s) => String(s || '').slice(0, 500).replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, '[PAN]').replace(/\b\d{4}\s?\d{4}\s?\d{4}\b/g, '[AADHAAR]').replace(/\b\d{9,18}\b/g, '[NUMBER]');

// ---------------------------------------------------------------- interpreter: parameter extraction
const monthOf = (text) => {
  const t = norm(text), out = {};
  let m;
  if ((m = t.match(/\b(20\d{2})[-/](0[1-9]|1[0-2])\b/))) return { month: `${m[1]}-${m[2]}` };
  if ((m = t.match(/\b(0?[1-9]|1[0-2])[-/](20\d{2})\b/))) return { month: `${m[2]}-${pad(m[1])}` };
  const name = [...t.matchAll(/(?:\b(for|in|of|during|month)\s+)?\b([a-z]{3,9})\b(?:\s+(?:of\s+)?(20\d{2}))?/g)].find((x) => monthIdx(x[2]) >= 0 && (x[3] || x[1]));
  if (name) { const i = monthIdx(name[2]) + 1; return name[3] ? { month: `${name[3]}-${pad(i)}` } : { monthName: i }; }
  if (/\b(this|current) month\b/.test(t)) return { month: nowMonth() };
  if (/\b(last|previous) month\b/.test(t)) return { month: nowMonth(new Date(), -1) };
  if (/\bnext month\b/.test(t)) return { month: nowMonth(new Date(), 1) };
  return out;
};
const dateOf = (text) => { const m = String(text).match(/\b(20\d{2}-\d{2}-\d{2})\b/); return m && !isNaN(Date.parse(m[1])) ? m[1] : undefined; };

// lk = lookups loaded once per message: org code, departments, components. Everything here is a lookup, never a guess.
const extract = (text, lk) => {
  const t = norm(text), p = { ...monthOf(text) };
  const pct = String(text).match(/(\d+(?:\.\d+)?)\s*(?:%|per ?cent)/i); if (pct) p.percent = Number(pct[1]);
  const day = t.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/); if (day) p.day = Number(day[1]);
  const d = dateOf(text); if (d) p.date = d;
  const dates = [...String(text).matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)].map((x) => x[1]); if (dates.length > 1) p.dates = dates;
  const amt = String(text).replace(/\d{4}-\d{2}-\d{2}/g, ' ').replace(p.month ? /\b20\d{2}\b/g : /$^/, ' ').match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)|\b(?:of|to|at|as|by|=)\s+([\d,]+(?:\.\d+)?)\b(?!\s*(?:%|th|st|nd|rd))/i);
  if (amt && !pct) p.amount = Number((amt[1] || amt[2]).replace(/,/g, ''));
  if (lk.orgCode) { const codes = [...new Set([...String(text).matchAll(/\b([a-z]{2,5}\d{2,6})\b/gi)].map((m) => m[1].toUpperCase()).filter((c) => c.startsWith(lk.orgCode)))]; if (codes.length) p.employees = codes; }
  const dep = lk.departments.filter((x) => has(t, norm(x.name).trim())).sort((a, b) => b.name.length - a.name.length)[0]; if (dep) p.department = dep.name;
  const comps = lk.components.map((c) => ({ code: c.code, at: Math.min(...[c.code, c.name].map((n) => t.indexOf(` ${norm(n).trim()} `)).filter((i) => i >= 0), Infinity) })).filter((c) => c.at !== Infinity).sort((a, b) => a.at - b.at);
  if (comps.length) p.components = comps.map((c) => c.code);
  if (has(t, 'ctc')) p.mentionsCtc = true;
  return p;
};

// ---------------------------------------------------------------- interpreter: command recognition
// A command matches when every phrase group has at least one alternative in the text (and no `not` word is present). Score = groups + specificity.
const matchCommands = (text, agentId) => {
  const t = norm(text);
  return [...commands.values()].filter((c) => c.agent === agentId).map((c) => {
    if (c.not.some((n) => has(t, n)) || (c.when && !c.when(String(text)))) return null; // `when`: an extra pattern test for commands recognised by shape ("<x> 50% of <y>")
    let score = 0;
    for (const group of c.phrases) {
      const hit = group.filter((alt) => has(t, alt)).sort((a, b) => b.length - a.length)[0];
      if (!hit) return null;
      score += 1 + Math.min(hit.split(' ').length, 4) * 0.1;
    }
    return { c, score: score + (c.weight || 0) };
  }).filter(Boolean).sort((a, b) => b.score - a.score);
};

// ---------------------------------------------------------------- loopback to the existing services
let srvP;
const server = () => srvP || (srvP = new Promise((resolve) => { const s = http.createServer(require('../app')); s.unref(); s.listen(0, '127.0.0.1', () => resolve(s.address().port)); }));
// Calls an existing HRMS route as the signed-in Super Admin (same cookie, same host): its guards, flow rules, locks and audit all apply.
const callService = async (ctx, method, url, body) => {
  if (!/^\/api\/[A-Za-z0-9\-_/]*(\?[A-Za-z0-9=&%\-_.]*)?$/.test(url)) throw new Error('Agent attempted a path outside the registered services');
  const port = await server(), data = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: url, method, headers: { host: ctx.host, cookie: ctx.cookie, 'content-type': 'application/json', ...(data && { 'content-length': Buffer.byteLength(data) }) } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => {
        let j = {}; try { j = JSON.parse(b); } catch { /* not JSON */ }
        if (res.statusCode >= 400) return reject(new HttpError(res.statusCode, j.error || 'The request was refused', j.fields));
        resolve(j);
      });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
};

// ---------------------------------------------------------------- engine
const view = (ex, extra = {}) => {
  const e = ex.toObject ? ex.toObject() : ex;
  const message = e.status === 'clarification' ? e.clarification?.question : e.status === 'rejected' ? e.plan?.errors?.join(' ') || e.problems?.[0]
    : e.status === 'awaiting_confirmation' ? e.plan?.summary : e.status === 'executed' ? e.result?.message : e.status === 'failed' ? e.problems?.[0] : e.status === 'cancelled' ? 'Cancelled. Nothing was changed.' : e.status === 'expired' ? 'This confirmation expired. Give the instruction again.' : '';
  return { id: String(e._id), agentId: e.agentId, status: e.status, commandId: e.commandId, commandName: e.commandName, instruction: e.instruction, params: e.params, message, clarification: e.clarification,
    plan: e.plan, result: e.result, problems: e.problems, expiresAt: e.expiresAt, createdAt: e.createdAt, executedAt: e.executedAt, ...extra };
};
const event = (status, note) => ({ at: new Date(), status, note });
const save = (ex, status, note, set = {}) => { ex.set({ status, ...set }); ex.events.push(event(status, note)); return ex.save(); };

const loadLookups = async (ctx) => {
  const [org, deps, comps] = await Promise.all([Organization.findById(ctx.org).select('code').lean(), Master.find({ organizationId: ctx.org, kind: 'department' }).select('name').lean(),
    CtcComponent.find({ organizationId: ctx.org }).select('code name basicWage').lean()]);
  return { orgCode: String(org?.code || '').toUpperCase(), departments: deps.filter((d) => d.name), components: comps };
};

const CONFIRM_WORDS = /^\s*(yes|confirm|confirmed|proceed|go ahead|do it|approve|ok|okay|execute)[\s.!]*$/i, CANCEL_WORDS = /^\s*(no|cancel|stop|abort|never ?mind|discard)[\s.!]*$/i;

const newExec = (ctx, agentId, text) => AgentExecution.create({ organizationId: ctx.org, userId: ctx.user._id, userName: ctx.user.name, agentId, instruction: redact(text), status: 'clarification', events: [event('received')] });

// Month without a year ("Generate payslips for November"): resolved only from the payroll periods that exist; several candidates are asked about.
const resolveMonthName = async (ctx, ex, p) => {
  const mm = pad(p.monthName), found = await PayrollPeriod.find({ organizationId: ctx.org, status: { $ne: 'cancelled' }, payrollMonth: new RegExp(`-${mm}$`) }).select('payrollMonth').sort({ payrollMonth: -1 }).lean();
  if (found.length === 1) { p.month = found[0].payrollMonth; delete p.monthName; return null; }
  const name = MONTHS[p.monthName - 1][0].toUpperCase() + MONTHS[p.monthName - 1].slice(1);
  return { kind: 'param', param: 'month', question: found.length ? `Which year of ${name}?` : `Which year of ${name}? There is no payroll period for ${name} yet, so please give the full month (for example ${name} ${new Date().getUTCFullYear()}).`, options: found.map((f) => f.payrollMonth) };
};

// Takes a recognised command and its parameters as far as they can go: ask for what is missing, validate, then plan.
const advance = async (ctx, ex, cmd, params) => {
  const p = { ...params };
  if (p.monthName && !p.month) { const q = await resolveMonthName(ctx, ex, p); if (q) return save(ex, 'clarification', 'month year needed', { commandId: cmd.id, commandName: cmd.name, params: p, clarification: q }); }
  const missing = cmd.required.find((k) => p[k] === undefined || p[k] === null || p[k] === '' || (Array.isArray(p[k]) && !p[k].length));
  if (missing) {
    const options = missing === 'month' ? (await PayrollPeriod.find({ organizationId: ctx.org, status: { $ne: 'cancelled' } }).select('payrollMonth').sort({ payrollMonth: -1 }).limit(6).lean()).map((x) => x.payrollMonth) : undefined; // existing periods as quick answers
    return save(ex, 'clarification', `${missing} needed`, { commandId: cmd.id, commandName: cmd.name, params: p, clarification: { kind: 'param', param: missing, question: cmd.labels[missing] || `Please provide ${missing}.`, options } });
  }
  let plan;
  try {
    await assertCommandModules(ctx, cmd, p);
    plan = await cmd.plan(ctx, p);
  } catch (e) { if (e instanceof HttpError) plan = { errors: [e.message] }; else throw e; }
  plan = { summary: '', details: {}, warnings: [], errors: [], ...plan };
  ex.set({ commandId: cmd.id, commandName: cmd.name, params: plan.params || p, plan });
  if (plan.clarify) return save(ex, 'clarification', 'clarified', { clarification: plan.clarify, plan: undefined });
  if (plan.errors.length) { await audit(ctx.req, 'Agent Action Blocked', { detail: `${cmd.id}; ${plan.errors[0]}`.slice(0, 280) }); return save(ex, 'rejected', 'validation errors', { problems: plan.errors }); }
  if (cmd.confirm) return save(ex, 'awaiting_confirmation', 'preview shown', { expiresAt: new Date(Date.now() + CONFIRM_MINUTES * 60000) });
  return run(ctx, ex, cmd, plan, true);
};

const run = async (ctx, ex, cmd, plan, readOnly = false) => {
  try {
    const out = await cmd.execute(ctx, ex.params, plan);
    await audit(ctx.req, readOnly ? 'Agent Query Run' : 'Agent Action Executed', { detail: `${ex.agentId}: ${cmd.id}${out.affected?.length ? `; ${out.affected.map((a) => a.ref).join(', ')}` : ''}`.slice(0, 280) });
    return save(ex, 'executed', 'done', { result: { message: out.message, data: out.data }, affected: out.affected || [], before: out.before, after: out.after, executedAt: new Date() });
  } catch (e) {
    const msg = e instanceof HttpError ? e.message : 'The action could not be completed. Nothing further was changed';
    if (!(e instanceof HttpError)) console.error('agent execution failed', cmd.id, e.name, String(e.message).slice(0, 200));
    await audit(ctx.req, 'Agent Action Failed', { detail: `${ex.agentId}: ${cmd.id}; ${msg}`.slice(0, 280) });
    return save(ex, 'failed', msg, { problems: [msg], executedAt: new Date() });
  }
};

const optionsFor = (agentId, list) => list.slice(0, 4).map((x) => ({ commandId: x.c.id, label: x.c.name, example: x.c.examples?.[0] }));

// One chat message. `replyTo` is the open conversation item (a question being answered, or a plan awaiting confirmation).
const handleMessage = async (ctx, { agentId, text, replyTo, choose }) => {
  const agent = agents.get(agentId);
  if (!agent) throw new HttpError(404, 'Unknown agent');
  text = String(text || '').trim().slice(0, 500);
  if (!text && !choose) throw new HttpError(400, 'Type an instruction');
  const base = { organizationId: ctx.org, userId: ctx.user._id, agentId };
  const ent = await getEntitlements(ctx.org);
  if (agent.module && ent[agent.module] === false) {
    const ex = await newExec(ctx, agentId, text);
    try { await assertEnabled(ctx.org, agent.module, { req: ctx.req, source: 'agent', detail: agentId }); }
    catch (e) { return view(await save(ex, 'rejected', 'module disabled', { problems: [e.message], plan: { errors: [e.message] } })); }
  }
  const blockedInText = disabledModuleInText(text, ent);
  if (blockedInText) {
    const ex = await newExec(ctx, agentId, text);
    try { await assertEnabled(ctx.org, blockedInText, { req: ctx.req, source: 'agent', detail: `${agentId}:keyword` }); }
    catch (e) { return view(await save(ex, 'rejected', 'module disabled', { problems: [e.message], plan: { errors: [e.message] } })); }
  }
  const pending = replyTo && /^[a-f0-9]{24}$/i.test(replyTo) ? await AgentExecution.findOne({ ...base, _id: replyTo, status: { $in: ['clarification', 'awaiting_confirmation'] } }) : null;
  const lk = await loadLookups(ctx);

  if (pending?.status === 'awaiting_confirmation') {
    if (CONFIRM_WORDS.test(text)) return confirm(ctx, pending.id);
    if (CANCEL_WORDS.test(text)) return cancel(ctx, pending.id);
    await cancel(ctx, pending.id, 'Replaced by a new instruction'); // a different instruction: the earlier plan is dropped, never executed
  } else if (pending?.status === 'clarification') {
    if (CANCEL_WORDS.test(text)) return cancel(ctx, pending.id);
    const cmd = choose ? commands.get(choose) : pending.clarification?.kind === 'command' ? matchPick(pending, text) : commands.get(pending.commandId);
    if (cmd && cmd.agent === agentId) {
      const got = pending.clarification?.kind === 'command' ? {} : extractReply(text, lk, pending);
      if (pending.clarification?.kind === 'command' || Object.keys(got).length) {
        const params = pending.clarification?.kind === 'command' ? build(cmd, `${pending.instruction} ${text}`, lk) : { ...pending.params, ...got };
        await save(pending, 'cancelled', 'continued in a new item');
        const ex = await newExec(ctx, agentId, pending.clarification?.kind === 'command' ? `${pending.instruction} (${cmd.name})` : `${pending.instruction}; ${text}`);
        return view(await advance(ctx, ex, cmd, params));
      }
    }
  }
  // a fresh instruction
  const ex = await newExec(ctx, agentId, text);
  await audit(ctx.req, 'Agent Instruction', { detail: `${agentId}`.slice(0, 100) });
  const hits = choose ? [{ c: commands.get(choose), score: 99 }].filter((h) => h.c?.agent === agentId) : matchCommands(text, agentId);
  if (!hits.length) return view(await save(ex, 'clarification', 'not recognised', { clarification: { kind: 'command', question: 'I could not map that to a supported action. Which of these did you mean?',
    options: optionsFor(agentId, agent.commands.map((id) => ({ c: commands.get(id) }))) } }));
  if (hits.length > 1 && hits[0].score - hits[1].score < 0.15) return view(await save(ex, 'clarification', 'ambiguous', { clarification: { kind: 'command', question: 'That could mean more than one action. Which did you intend?', options: optionsFor(agentId, hits) } }));
  const cmd = hits[0].c, params = build(cmd, text, lk);
  if (!params.month && !params.monthName && cmd.required.includes('month') && /\b(it|that|same|this payroll|the payroll)\b/i.test(text)) { // follow-up: "validate it" after a command that named a month
    const last = await AgentExecution.findOne({ ...base, 'params.month': { $exists: true }, createdAt: { $gt: new Date(Date.now() - 3600000) } }).sort({ createdAt: -1 }).select('params.month').lean();
    if (last) params.month = last.params.month;
  }
  return view(await advance(ctx, ex, cmd, params));
};

const build = (cmd, text, lk) => { const p = extract(text, lk); if (cmd.parse) Object.assign(p, cmd.parse(text, lk, p) || {}); return p; };
const matchPick = (pending, text) => { const t = norm(text); return (pending.clarification.options || []).map((o) => commands.get(o.commandId)).find((c) => c && (has(t, norm(c.name).trim()) || has(t, c.id) || matchCommands(text, c.agent).some((h) => h.c.id === c.id))); };
// An answer to "which month / which department / what percentage" is read as that parameter only.
const extractReply = (text, lk, pending) => {
  const p = extract(text, lk), want = pending.clarification?.param, got = {};
  if (want === 'month' && pending.params?.monthName) { const y = String(text).match(/\b(20\d{2})\b/); if (y) got.month = `${y[1]}-${pad(pending.params.monthName)}`; else if (p.month) got.month = p.month; }
  else if (want && p[want] !== undefined) got[want] = p[want];
  else if (want) { const cmd = commands.get(pending.commandId); const v = cmd?.reply?.(want, text, lk); if (v !== undefined) got[want] = v; }
  if (got.month) got.monthName = undefined;
  return got;
};

const confirm = async (ctx, id) => {
  const ex = /^[a-f0-9]{24}$/i.test(id || '') && await AgentExecution.findOne({ _id: id, organizationId: ctx.org, userId: ctx.user._id });
  if (!ex) throw new HttpError(404, 'Instruction not found');
  const cmd = commands.get(ex.commandId);
  if (!cmd || ex.status !== 'awaiting_confirmation') throw new HttpError(409, ex.status === 'executed' ? 'This action has already been executed' : `This action is ${ex.status.replace('_', ' ')} and cannot be confirmed`);
  if (ex.expiresAt < new Date()) { await save(ex, 'expired', 'confirmation expired'); throw new HttpError(409, 'This confirmation expired. Give the instruction again'); }
  // atomic: two clicks (or two tabs) cannot both execute it
  const locked = await AgentExecution.findOneAndUpdate({ _id: ex._id, organizationId: ctx.org, status: 'awaiting_confirmation' }, { $set: { status: 'executing', confirmation: { byId: ctx.user._id, byName: ctx.user.name, at: new Date() } }, $push: { events: event('confirmed', ctx.user.name) } }, { new: true });
  if (!locked) throw new HttpError(409, 'This action has already been confirmed');
  await audit(ctx.req, 'Agent Action Confirmed', { detail: `${ex.agentId}: ${cmd.id}`.slice(0, 280) });
  let plan;
  try {
    await assertCommandModules(ctx, cmd, locked.params);
    plan = await cmd.plan(ctx, locked.params);
  } catch (e) { plan = { errors: [e instanceof HttpError ? e.message : 'The situation could not be re-checked'] }; } // state may have changed since the preview
  if (plan.errors?.length || plan.clarify) { await audit(ctx.req, 'Agent Action Blocked', { detail: `${cmd.id}; ${plan.errors?.[0] || 'needs clarification'}`.slice(0, 280) }); return view(await save(locked, 'rejected', 're-check failed', { problems: plan.errors || ['The situation changed; give the instruction again'], plan: { ...locked.plan, errors: plan.errors || [] } })); }
  return view(await run(ctx, locked, cmd, plan));
};
const cancel = async (ctx, id, note = 'Cancelled by the Super Admin') => {
  const ex = /^[a-f0-9]{24}$/i.test(id || '') && await AgentExecution.findOne({ _id: id, organizationId: ctx.org, userId: ctx.user._id, status: { $in: ['clarification', 'awaiting_confirmation'] } });
  if (!ex) throw new HttpError(409, 'Nothing to cancel');
  await audit(ctx.req, 'Agent Action Cancelled', { detail: `${ex.agentId}: ${ex.commandId || 'no command'}`.slice(0, 280) });
  return view(await save(ex, 'cancelled', note));
};
const history = async (ctx, { agentId, limit = 30 }) => (await AgentExecution.find({ organizationId: ctx.org, ...(agentId && { agentId }) }).sort({ createdAt: -1 }).limit(Math.min(limit, 100)).lean()).map((e) => ({ ...view(e), userName: e.userName, affected: e.affected, confirmation: e.confirmation }));

module.exports = { registerAgent, listAgents, listAgentsFor, agents, commands, handleMessage, confirm, cancel, history, callService, extract, matchCommands, norm, redact, monthOf, AGENT_ROLES, view, nowMonth };
