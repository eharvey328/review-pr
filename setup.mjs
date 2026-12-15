#!/usr/bin/env node
// Asks for the local clone path of each configured repo and saves it in repos.json.
// Usage: node setup.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expandHome, loadConfig, SKILL_DIR } from './lib/prs.mjs';

const normalize = (url) => {
  const m = url.trim().match(/^(?:[\w+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
};

const origin = (dir) => {
  try {
    return normalize(execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
};

const home = homedir();
const tilde = (p) => (p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);

loadConfig();
const file = join(SKILL_DIR, 'repos.json');
const config = JSON.parse(readFileSync(file, 'utf8'));
const rl = createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
const ask = async (prompt) => {
  process.stdout.write(prompt);
  const { value, done } = await lines.next();
  if (done) {
    console.log('\nAborted, nothing saved.');
    process.exit(1);
  }
  if (!process.stdin.isTTY) console.log(value);
  return value;
};

if (!config.repos.length) {
  console.log('No repos configured yet. Add one with /review-pr add <url or owner/name>.');
  process.exit(0);
}
console.log('Enter the path to your local clone of each repo. Press Enter to keep the current value, or type "-" to remove the repo.\n');
const keep = [];
for (const r of config.repos) {
  const want = `${r.host}/${r.repo}`.toLowerCase();
  for (;;) {
    const answer = (await ask(`${r.host}/${r.repo}${r.clone ? ` [${r.clone}]` : ''}: `)).trim();
    if (answer === '-') break;
    const path = answer || r.clone;
    if (!path) {
      console.log('  a path is required, or "-" to remove the repo');
      continue;
    }
    const remote = origin(expandHome(path));
    if (remote !== want) {
      console.log(remote ? `  origin of ${path} is ${remote}, expected ${want}` : `  ${path} is not a git clone`);
      continue;
    }
    keep.push({ ...r, clone: tilde(expandHome(path)) });
    break;
  }
}
rl.close();

config.repos = keep;
writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
console.log(`\nSaved ${keep.length} repo(s) to ${tilde(file)}`);
