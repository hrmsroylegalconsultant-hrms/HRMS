#!/usr/bin/env node
// Writes a commit into the Obsidian vault changelog (called by the git post-commit hook).
//   <vault>/ProductDocs/Changelog/<repo>/Code/<date hash subject>.md   one note per commit
//   <vault>/ProductDocs/Changelog/<repo>/Features.md | Bug Fixes.md    newest entry first
// Time = Claude Code activity in this repo between the parent commit and this one, read from
// session transcripts. Gaps over OBSIDIAN_IDLE_MINUTES (default 30) don't count toward time spent.
// Usage: node scripts/obsidian-changelog.mjs [commit-ish]   (default HEAD; safe to re-run)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const VAULT = process.env.OBSIDIAN_VAULT ?? "C:\\Users\\abhis\\OneDrive\\Documents\\Obsidian Vault";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();

// ponytail: relies on Claude Code's internal transcript format and only sees Claude Code work;
// hand-coded time shows "not recorded". Add an explicit start/stop marker if that matters.
function workTime(root, since, until) {
  const projects = process.env.CLAUDE_PROJECTS ?? path.join(os.homedir(), ".claude", "projects");
  if (!existsSync(projects)) return null;
  const norm = (p) => path.resolve(p).toLowerCase();
  const base = norm(root);
  const times = [];
  for (const f of readdirSync(projects, { recursive: true })) {
    if (!f.endsWith(".jsonl")) continue;
    const file = path.join(projects, f);
    if (statSync(file).mtimeMs < since) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.includes('"timestamp"')) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; } // a live transcript can end mid-line
      const t = Date.parse(o.timestamp);
      if (!o.cwd || !(t > since && t <= until)) continue;
      const cwd = norm(o.cwd);
      if (cwd === base || cwd.startsWith(base + path.sep)) times.push(t);
    }
  }
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  const idle = (Number(process.env.OBSIDIAN_IDLE_MINUTES) || 30) * 60000;
  let spent = 0;
  // The commit time closes the last interval.
  [...times, until].reduce((prev, t) => {
    if (t - prev <= idle) spent += t - prev;
    return t;
  });
  return { start: times[0], end: until, minutes: Math.round(spent / 60000) };
}

const local = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const duration = (min) => (min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`);

try {
  const ref = process.argv[2] ?? "HEAD";
  const root = git("rev-parse", "--show-toplevel");
  const repo = path.basename(root);
  const [hash, branch, author, iso, subject] = git("show", "-s", "--format=%H%n%D%n%an%n%aI%n%s", ref).split("\n");
  const body = git("show", "-s", "--format=%b", ref);
  const co = /^co-authored-by:/i;
  const text = body.split("\n").filter((l) => !co.test(l)).join("\n").trim();
  const stat = git("show", "--stat=100", "--format=", ref);
  const short = hash.slice(0, 7);
  const date = iso.slice(0, 10);

  // Conventional "type(scope): subject" first; otherwise fall back to keywords.
  const m = subject.match(/^(\w+)(?:\(([^)]+)\))?!?:\s*(.+)$/);
  const type = m?.[1]?.toLowerCase() ?? "";
  const scope = m?.[2] ?? "";
  const title = m?.[3] ?? subject;
  let kind = "other";
  if (type === "fix" || (!m && /\b(fix|bug|hotfix|patch|resolve)/i.test(subject))) kind = "fix";
  else if (type === "feat" || (!m && /\b(add|implement|introduce|support|phase \d|build|create)/i.test(subject))) kind = "feature";

  const dir = path.join(VAULT, "ProductDocs", "Changelog", repo);
  const codeDir = path.join(dir, "Code");
  mkdirSync(codeDir, { recursive: true });
  const safe = subject.replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  const noteName = `${date} ${short} ${safe}`;
  const notePath = path.join(codeDir, `${noteName}.md`);
  if (existsSync(notePath)) process.exit(0); // already recorded

  // Window: parent commit → this commit. A root commit has no parent, so it takes all earlier activity.
  const [committed, parents] = git("show", "-s", "--format=%cI%n%P", ref).split("\n");
  const parent = parents?.split(" ")[0];
  const since = parent ? Date.parse(git("show", "-s", "--format=%cI", parent)) : 0;
  let time = null;
  try {
    time = workTime(root, since, Date.parse(committed) + 999); // git drops milliseconds
  } catch (e) {
    console.error(`obsidian-changelog: time not recorded: ${e.message}`);
  }
  const timeLine = time
    ? `Start: ${local(time.start)} · End: ${local(time.end)} · Time spent: ${duration(time.minutes)}`
    : "Time: not recorded";
  const timeProps = time
    ? `start: ${local(time.start).replace(" ", "T")}\nend: ${local(time.end).replace(" ", "T")}\nminutes_spent: ${time.minutes}\n`
    : "";

  const branchName = (branch.split(", ").find((b) => b.startsWith("HEAD -> "))?.slice(8)) ?? git("rev-parse", "--abbrev-ref", "HEAD");
  writeFileSync(
    notePath,
    `---\ntype: change\nrepo: ${repo}\ncommit: ${hash}\nbranch: ${branchName}\nauthor: ${author}\ndate: ${iso}\nkind: ${kind}\nscope: "${scope}"\ntitle: ${JSON.stringify(title)}\n${timeProps}tags: [changelog, code]\n---\n\n# ${title}\n\n${timeLine}\n\n${text}\n\n## Files changed\n\`\`\`\n${stat}\n\`\`\`\n`,
  );

  if (kind === "other") process.exit(0);
  const file = path.join(dir, kind === "fix" ? "Bug Fixes.md" : "Features.md");
  const heading = `# ${repo} ${kind === "fix" ? "bug fixes" : "feature updates"}\n`;
  const label = kind === "fix" ? "🐛 Fix" : "✨ Feature";
  const entry = `## ${date} · ${label}${scope ? ` · ${scope}` : ""}\n**${title}**\n\n${text ? `${text}\n\n` : ""}${timeLine}\n\nCode: [[${noteName}]]\n`;
  const existing = existsSync(file) ? readFileSync(file, "utf8") : heading;
  const nl = existing.indexOf("\n");
  writeFileSync(file, `${existing.slice(0, nl + 1)}\n${entry}\n${existing.slice(nl + 1).replace(/^\n+/, "")}`);
} catch (e) {
  // A changelog problem must never block or fail a commit.
  console.error(`obsidian-changelog: ${e.message}`);
}
