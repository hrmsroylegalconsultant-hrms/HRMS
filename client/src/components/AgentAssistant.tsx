import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, CheckCircle2, Clock, History, Loader2, Maximize2, Minimize2, Send, Settings2, Trash2, Wallet, X } from 'lucide-react';
import { api, fmtDateTime } from '../api';
import { useAuth } from '../context/AuthContext';
import { btnGhost, btnPrimary, errMsg } from './ui';

// Floating assistant for the Super Admin: Configuration Agent and Payroll Processing Agent. It only ever shows for the effective Super Admin
// role; every call is checked again by the server (/api/agents refuses any other role). The conversation lives here, so it survives
// minimizing, switching agent and moving between pages.
type Opt = { commandId?: string; label?: string; example?: string } | string;
type Item = { id: string; status: string; message?: string; commandName?: string; clarification?: { kind: string; param?: string; question: string; options?: Opt[] };
  plan?: { summary: string; details: Record<string, unknown>; warnings: string[]; errors: string[] }; result?: { message: string; data?: any } };
type Msg = { who: 'me' | 'agent'; text?: string; item?: Item; busy?: boolean; done?: 'confirmed' | 'cancelled' };
type AgentInfo = { id: string; name: string; description: string; examples: string[]; module?: string | null; enabled?: boolean };

const ICON: Record<string, React.ReactNode> = { config: <Settings2 className="w-4 h-4" />, payroll: <Wallet className="w-4 h-4" /> };
const hideKeys = new Set(['next', 'data', 'preview', 'sample']);
const label = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
const show = (v: unknown): string => (v == null ? '—' : typeof v === 'object' ? Object.entries(v as object).filter(([, x]) => x != null).map(([k, x]) => `${label(k)}: ${show(x)}`).join(', ') : String(v));

const Plan: React.FC<{ item: Item; settled?: string; busy: boolean; onYes: () => void; onNo: () => void }> = ({ item, settled, busy, onYes, onNo }) => {
  const d = Object.entries(item.plan?.details || {}).filter(([k, v]) => !hideKeys.has(k) && v != null);
  const pv = (item.plan?.details as any)?.preview;
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{item.plan?.summary}</p>
      {d.length > 0 && <dl className="text-xs grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-slate-600 dark:text-slate-300">{d.map(([k, v]) => <React.Fragment key={k}><dt className="text-slate-400">{label(k)}</dt><dd className="break-words">{show(v)}</dd></React.Fragment>)}</dl>}
      {pv && <p className="text-xs text-slate-600 dark:text-slate-300 rounded-md bg-slate-50 dark:bg-slate-800/60 px-2 py-1.5">Preview: {pv.employees} employee(s), gross {pv.gross}, deductions {pv.deductions}, net {pv.net}{pv.employeesWithErrors ? `, ${pv.employeesWithErrors} with errors` : ''}</p>}
      {item.plan?.warnings.map((w, i) => <p key={i} className="text-xs text-amber-700 dark:text-amber-400 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{w}</p>)}
      {settled ? <p className="text-xs text-slate-500 flex items-center gap-1"><Clock className="w-3 h-3" />{settled === 'confirmed' ? 'Confirmed' : 'Cancelled'}</p> : (
        <div className="flex gap-2 pt-1">
          <button className={btnPrimary} disabled={busy} onClick={onYes}>{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}Confirm and run</button>
          <button className={btnGhost} disabled={busy} onClick={onNo}>Cancel</button>
        </div>)}
    </div>
  );
};

export const AgentAssistant: React.FC = () => {
  const { me } = useAuth();
  const [open, setOpen] = useState(false), [wide, setWide] = useState(false), [agents, setAgents] = useState<AgentInfo[]>([]), [active, setActive] = useState('config');
  const [chats, setChats] = useState<Record<string, Msg[]>>({}), [text, setText] = useState(''), [sending, setSending] = useState(false), [showHistory, setShowHistory] = useState(false), [hist, setHist] = useState<any[] | null>(null);
  const end = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const allowed = me?.user.role === 'super_admin' && me.user.effectiveRole === 'super_admin';
  const msgs = chats[active] || [];
  const add = (agent: string, ...m: Msg[]) => setChats((c) => ({ ...c, [agent]: [...(c[agent] || []), ...m] }));
  const patch = (agent: string, id: string, f: (m: Msg) => Msg) => setChats((c) => ({ ...c, [agent]: (c[agent] || []).map((m) => (m.item?.id === id ? f(m) : m)) }));

  useEffect(() => { if (allowed && open) api<{ agents: AgentInfo[] }>('/agents').then((r) => { setAgents(r.agents); setActive((a) => (r.agents.some((x) => x.id === a) ? a : r.agents[0]?.id || 'config')); }).catch(() => {}); }, [allowed, open, me?.entitlements]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs.length, open, active, showHistory]);
  useEffect(() => { if (open && !showHistory) input.current?.focus(); }, [open, active, showHistory]);
  useEffect(() => { if (!allowed) { setOpen(false); setChats({}); } }, [allowed]); // leaving Super Admin (or Employee Mode) clears everything on screen
  if (!allowed) return null;

  const current = agents.find((a) => a.id === active);
  const last = msgs[msgs.length - 1]; // only the newest agent message can be answered: an earlier question or plan is already settled
  const openItem = last?.item && ['clarification', 'awaiting_confirmation'].includes(last.item.status) && !last.done ? last.item : undefined;
  const fail = (agent: string, e: unknown) => add(agent, { who: 'agent', item: { id: `e${Date.now()}`, status: 'failed', message: errMsg(e) } });

  const send = async (t: string, choose?: string) => {
    const agent = active, body = t.trim();
    if (!body || sending) return;
    setText(''); setSending(true); add(agent, { who: 'me', text: body });
    try { const it = await api<Item>(`/agents/${agent}/messages`, 'POST', { text: body, replyTo: openItem?.id, choose }); add(agent, { who: 'agent', item: it }); }
    catch (e) { fail(agent, e); } finally { setSending(false); }
  };
  const decide = async (it: Item, yes: boolean) => {
    const agent = active; patch(agent, it.id, (m) => ({ ...m, busy: true }));
    try { const r = await api<Item>(`/agents/executions/${it.id}/${yes ? 'confirm' : 'cancel'}`, 'POST', {}); patch(agent, it.id, (m) => ({ ...m, busy: false, done: yes ? 'confirmed' : 'cancelled' })); add(agent, { who: 'agent', item: r }); }
    catch (e) { patch(agent, it.id, (m) => ({ ...m, busy: false })); fail(agent, e); }
  };
  const loadHistory = () => { setShowHistory((v) => !v); setHist(null); api<{ items: any[] }>(`/agents/history?agentId=${active}&limit=30`).then((r) => setHist(r.items)).catch(() => setHist([])); };

  const size = wide ? 'w-[min(46rem,calc(100vw-1.5rem))] h-[calc(100dvh-6.5rem)]' : 'w-[min(24rem,calc(100vw-1.5rem))] h-[min(36rem,calc(100dvh-6.5rem))]';
  return (
    <div className="fixed bottom-4 right-3 sm:right-4 z-40 flex flex-col items-end gap-3 print:hidden" data-testid="agent-assistant">
      {open && (
        <section role="dialog" aria-label="HRMS agents" onKeyDown={(e) => e.key === 'Escape' && setOpen(false)} className={`${size} flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl shadow-slate-900/20 overflow-hidden transition-[width,height] duration-200`}>
          <header className="flex items-center gap-2 px-3 py-2.5 bg-brand-600 text-white">
            <Bot className="w-5 h-5 shrink-0" /><div className="min-w-0 flex-1"><p className="text-sm font-semibold leading-tight truncate">{current?.name || 'HRMS agents'}</p><p className="text-[11px] text-white/75 leading-tight">Rule-based · Super Admin only</p></div>
            <button aria-label="Execution history" title="History" onClick={loadHistory} className={`p-1.5 rounded-md hover:bg-white/15 cursor-pointer ${showHistory ? 'bg-white/20' : ''}`}><History className="w-4 h-4" /></button>
            <button aria-label="Clear this conversation" title="Clear conversation" onClick={() => setChats((c) => ({ ...c, [active]: [] }))} className="p-1.5 rounded-md hover:bg-white/15 cursor-pointer"><Trash2 className="w-4 h-4" /></button>
            <button aria-label={wide ? 'Make the panel smaller' : 'Expand the panel'} title={wide ? 'Smaller' : 'Expand'} onClick={() => setWide((w) => !w)} className="p-1.5 rounded-md hover:bg-white/15 cursor-pointer hidden sm:block">{wide ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}</button>
            <button aria-label="Minimize" title="Minimize (the conversation is kept)" onClick={() => setOpen(false)} className="p-1.5 rounded-md hover:bg-white/15 cursor-pointer"><X className="w-4 h-4" /></button>
          </header>
          <div role="tablist" aria-label="Choose an agent" className="grid grid-cols-2 gap-1 p-1.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800">
            {agents.map((a) => (
              <button key={a.id} role="tab" aria-selected={a.id === active} onClick={() => { setActive(a.id); setShowHistory(false); }} className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${a.id === active ? 'bg-white dark:bg-slate-800 text-brand-700 dark:text-brand-300 shadow-sm ring-1 ring-brand-200 dark:ring-slate-700' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'}`}>{ICON[a.id]}{a.name.replace(' Agent', '')}{a.id === active && <span className="sr-only"> (active)</span>}</button>))}
          </div>
          <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 text-sm" aria-live="polite">
            {showHistory ? (hist === null ? <p className="text-xs text-slate-500">Loading…</p> : !hist.length ? <p className="text-xs text-slate-500">Nothing yet.</p> : hist.map((h) => (
              <div key={h.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 text-xs"><p className="font-medium truncate">{h.instruction}</p><p className="text-slate-500">{h.commandName || 'Not recognised'} · {String(h.status).replace('_', ' ')} · {fmtDateTime(h.createdAt)}</p></div>))) : (
              <>
                {current && current.enabled === false && (
                  <div role="alert" className="rounded-lg border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 p-2.5 text-xs text-rose-800 dark:text-rose-200">
                    This agent's module is currently disabled for your organization.
                  </div>
                )}
                {!msgs.length && current && current.enabled !== false && (
                  <div className="text-slate-500 dark:text-slate-400 space-y-2"><p className="text-xs">{current.description}</p><p className="text-xs font-medium text-slate-700 dark:text-slate-200">Try:</p>
                    <div className="flex flex-wrap gap-1.5">{current.examples.map((x) => <button key={x} onClick={() => send(x)} className="text-xs px-2.5 py-1 rounded-full border border-brand-200 dark:border-slate-700 text-brand-700 dark:text-brand-300 hover:bg-brand-50 dark:hover:bg-slate-800 cursor-pointer text-left">{x}</button>)}</div></div>)}
                {msgs.map((m, i) => m.who === 'me' ? (
                  <div key={i} className="flex justify-end"><p className="max-w-[85%] rounded-2xl rounded-br-sm bg-brand-600 text-white px-3 py-2 break-words">{m.text}</p></div>) : (
                  <div key={i} className="flex gap-2"><span className="mt-0.5 w-6 h-6 rounded-full bg-brand-100 dark:bg-slate-800 text-brand-700 dark:text-brand-300 grid place-items-center shrink-0">{ICON[active]}</span>
                    <div className={`max-w-[90%] rounded-2xl rounded-tl-sm px-3 py-2 border ${m.item?.status === 'rejected' || m.item?.status === 'failed' ? 'border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 text-rose-800 dark:text-rose-200' : m.item?.status === 'executed' ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30' : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50'}`}>
                      {m.item && (m.item.status === 'awaiting_confirmation' ? <Plan item={m.item} settled={m.done} busy={!!m.busy} onYes={() => decide(m.item!, true)} onNo={() => decide(m.item!, false)} /> : (
                        <div className="space-y-2">
                          <p className="whitespace-pre-line break-words">{m.item.message}</p>
                          {m.item.status === 'clarification' && !!m.item.clarification?.options?.length && !m.done && (
                            <div className="flex flex-wrap gap-1.5">{m.item.clarification.options.map((o, k) => { const opt = typeof o === 'string' ? { label: o } : o; return <button key={k} disabled={sending} onClick={() => send(opt.label || opt.commandId || '', opt.commandId)} className="text-xs px-2.5 py-1 rounded-full border border-brand-300 text-brand-700 dark:text-brand-300 hover:bg-brand-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50">{opt.label}</button>; })}</div>)}
                          {m.item.status === 'executed' && m.item.result?.data?.links?.length > 0 && (
                            <ul className="text-xs max-h-28 overflow-y-auto space-y-0.5">{m.item.result.data.links.slice(0, 50).map((l: any) => <li key={l.url}><a className="text-brand-700 dark:text-brand-300 underline" href={l.url} target="_blank" rel="noreferrer">Payslip {l.employee}</a></li>)}</ul>)}
                        </div>))}
                      {m.busy && <Loader2 className="w-4 h-4 animate-spin mt-1" />}
                    </div></div>))}
                {sending && <p className="text-xs text-slate-500 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" />Working…</p>}
              </>)}
            <div ref={end} />
          </div>
          <form onSubmit={(e) => { e.preventDefault(); send(text); }} className="flex items-center gap-2 p-2.5 border-t border-slate-200 dark:border-slate-800">
            <input ref={input} value={text} onChange={(e) => setText(e.target.value)} maxLength={500} disabled={sending} aria-label={`Instruction for the ${current?.name || 'agent'}`} placeholder={openItem?.status === 'clarification' ? 'Type your answer…' : 'Type an instruction…'} className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-hidden focus:ring-2 focus:ring-brand-500" />
            <button type="submit" aria-label="Send" disabled={sending || !text.trim()} className="p-2.5 rounded-lg bg-brand-600 hover:bg-brand-500 text-white disabled:opacity-50 cursor-pointer"><Send className="w-4 h-4" /></button>
          </form>
        </section>)}
      <button aria-label={open ? 'Minimize the agent assistant' : 'Open the agent assistant'} aria-expanded={open} onClick={() => setOpen((o) => !o)} title="Agents (Super Admin)"
        className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-brand-600 hover:bg-brand-500 text-white shadow-lg shadow-brand-600/40 grid place-items-center transition-transform hover:scale-105 focus:outline-hidden focus-visible:ring-4 focus-visible:ring-brand-300 cursor-pointer">
        {open ? <X className="w-6 h-6" /> : <Bot className="w-6 h-6 sm:w-7 sm:h-7" />}
      </button>
    </div>
  );
};
