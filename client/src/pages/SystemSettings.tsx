import React, { useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { SETTINGS } from '../components/Layout';
import { card, EmptyState, inputCls, PageHeader } from '../components/ui';

import { settingsSlug as slug } from '../components/Layout';

// Level 1: one tile per area. Level 2 (#/system-settings/<area>): that area's settings as tiles. Each opens the existing screen, which keeps its own permission checks.
export const SystemSettingsPage: React.FC<{ group?: string }> = ({ group }) => {
  const { role, can, hasModule } = useAuth();
  const [q, setQ] = useState('');
  const term = q.trim().toLowerCase();
  const ok = (i: { roles?: string[]; perm?: string; module?: string }) => (!i.roles || i.roles.includes(role)) && (!i.perm || can(i.perm)) && (!i.module || hasModule(i.module));
  const areas = SETTINGS.map((g) => ({ ...g, items: g.items.filter(ok) })).filter((g) => g.items.length);
  const open = group ? areas.find((g) => slug(g.label) === group) : undefined;
  const tile = (key: string, href: string, Icon: React.ElementType, title: string, sub?: string) => (
    <a key={key} href={href} className={`${card} p-4 flex items-center gap-3 hover:border-brand-500 transition-colors`}>
      <span className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-slate-800 text-brand-700 dark:text-brand-300 flex items-center justify-center shrink-0"><Icon className="w-5 h-5" /></span>
      <span className="min-w-0"><span className="block text-sm font-medium">{title}</span>{sub && <span className="block text-xs text-slate-500 truncate">{sub}</span>}</span>
    </a>);
  const grid = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';
  if (group && !open) return <EmptyState title="Nothing here" hint="This area does not exist, or you do not have access to it." action={<a className="text-brand-600 underline text-sm" href="#/system-settings">Back to System Settings</a>} />;
  if (open) return (
    <div className="space-y-4">
      <a href="#/system-settings" className="inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800 dark:hover:text-white"><ArrowLeft className="w-4 h-4" />System Settings</a>
      <PageHeader title={open.label} subtitle={open.hint} />
      <div className={grid}>{open.items.map((i) => tile(i.path, `#/${i.path}`, i.icon, i.label))}</div>
    </div>);
  const hits = term ? areas.flatMap((g) => g.items.filter((i) => `${g.label} ${i.label}`.toLowerCase().includes(term)).map((i) => ({ ...i, area: g.label }))) : [];
  return (
    <div className="space-y-4">
      <PageHeader title="System Settings" subtitle="Pick an area to open its settings" />
      <div className="relative max-w-md"><Search className="w-4 h-4 absolute left-3 top-3 text-slate-400" /><input aria-label="Search settings" placeholder="Search all settings" className={`${inputCls} pl-9`} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {term ? (!hits.length ? <EmptyState title="No settings match" hint="Try a different word." /> : <div className={grid}>{hits.map((i) => tile(i.path, `#/${i.path}`, i.icon, i.label, i.area))}</div>)
        : <div className={grid}>{areas.map((g) => (g.items.length === 1 ? tile(g.label, `#/${g.items[0].path}`, g.icon, g.label, g.hint) : tile(g.label, `#/system-settings/${slug(g.label)}`, g.icon, g.label, g.hint)))}</div>}
    </div>);
};
