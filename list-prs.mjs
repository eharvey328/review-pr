#!/usr/bin/env node
// Ranked list of open PRs across repos.json. Usage: node list-prs.mjs [--all] [--json]
import { daysSince, listPrs } from './lib/prs.mjs';

const args = new Set(process.argv.slice(2));
const { prs, errors } = await listPrs();
for (const e of errors) process.stderr.write(`! ${e}\n`);
const shown = args.has('--all') ? prs : prs.filter((p) => !p.hidden);

if (args.has('--json')) {
  console.log(JSON.stringify(shown, null, 2));
  process.exit(0);
}

const age = (iso) => {
  const d = daysSince(iso);
  if (d < 1) return `${Math.max(1, Math.round(d * 24))}h`;
  if (d < 60) return `${Math.round(d)}d`;
  return `${Math.round(d / 30)}mo`;
};
const trunc = (str, n) => (str.length > n ? `${str.slice(0, n - 1)}…` : str);
const ciMark = { pass: 'ok', fail: 'FAIL', pending: '...', none: '-' };

const table = shown.map((r, i) => [
  String(i + 1), String(r.score), r.key, trunc(r.title, 52), trunc(r.author, 18),
  `+${r.additions}/-${r.deletions} ${r.changedFiles}f`, ciMark[r.ci], String(r.approvals), age(r.createdAt), r.tags.join(' '),
]);
const head = ['#', 'score', 'pr', 'title', 'author', 'size', 'ci', 'appr', 'age', 'tags'];
const widths = head.map((h, c) => Math.max(h.length, ...table.map((row) => row[c].length)));
const fmt = (row) => row.map((cell, c) => (c === 1 ? cell.padStart(widths[c]) : cell.padEnd(widths[c]))).join('  ').trimEnd();
console.log(fmt(head));
for (const row of table) console.log(fmt(row));
const hidden = prs.length - shown.length;
if (hidden) console.log(`\n${hidden} draft/stale PRs hidden (--all to show)`);
