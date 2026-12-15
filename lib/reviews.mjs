import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fetchDiscussion, summarize, toMarkdown } from './discussion.mjs';
import { linkify, parseDiffIndex } from './links.mjs';
import { gh, loadConfig, SKILL_DIR } from './prs.mjs';

const run = promisify(execFile);
const git = (cwd, args) => run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 });

const MAX_CONCURRENT = Number(process.env.REVIEW_CONCURRENCY ?? 3);
const EFFORTS = new Set(['low', 'medium', 'high']);
const ACTIVE = new Set(['queued', 'preparing', 'running']);

// read-only toolset; anything else is denied in -p mode
const ALLOWED_TOOLS = [
  'Skill', 'Agent', 'Read', 'Grep', 'Glob', 'ReportFindings',
  'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git blame:*)', 'Bash(git status:*)',
  'Bash(git rev-parse:*)', 'Bash(git merge-base:*)', 'Bash(git ls-files:*)', 'Bash(git range-diff:*)',
  'Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh issue view:*)',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(wc:*)', 'Bash(rg:*)', 'Bash(grep:*)', 'Bash(find:*)',
];
const DISALLOWED_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Bash(gh api:*)', 'Bash(gh pr review:*)', 'Bash(gh pr comment:*)', 'Bash(git push:*)'];

const { reviewRoot } = loadConfig();
const stateDir = join(reviewRoot, '_state');
const reportsDir = join(stateDir, 'reports');
const jobsDir = join(stateDir, 'jobs');
const contextDir = join(stateDir, 'context');
mkdirSync(contextDir, { recursive: true });
mkdirSync(reportsDir, { recursive: true });
mkdirSync(jobsDir, { recursive: true });

// one file per job so the dashboard server and terminal runs can share state
const jobFile = (id) => join(jobsDir, `${id}.json`);
const diffIndexFile = (job) => join(reportsDir, `${job.id}.diff.json`);

function saveJob(job) {
  writeFileSync(`${jobFile(job.id)}.tmp`, JSON.stringify(job, null, 2));
  renameSync(`${jobFile(job.id)}.tmp`, jobFile(job.id));
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function readJob(id) {
  if (!/^[\w.-]+$/.test(id) || !existsSync(jobFile(id))) return null;
  const job = JSON.parse(readFileSync(jobFile(id), 'utf8'));
  if (ACTIVE.has(job.status) && !(job.ownerPid && alive(job.ownerPid))) {
    Object.assign(job, { status: 'interrupted', error: 'the process running this review stopped before it finished' });
    saveJob(job);
  }
  return job;
}

// fallback for runs without modelUsage: scan the session transcript
function modelsFromTranscript(sessionId) {
  const projects = join(homedir(), '.claude', 'projects');
  for (const dir of existsSync(projects) ? readdirSync(projects) : []) {
    const file = join(projects, dir, `${sessionId}.jsonl`);
    if (!existsSync(file)) continue;
    const counts = {};
    for (const m of readFileSync(file, 'utf8').matchAll(/"model":"([^"]+)"/g)) counts[m[1]] = (counts[m[1]] ?? 0) + 1;
    return Object.keys(counts).filter((m) => m.startsWith('claude')).sort((a, b) => counts[b] - counts[a]);
  }
  return [];
}

function modelsFromResult(result, sessionId) {
  const usage = result.modelUsage ?? {};
  const models = Object.keys(usage).sort((a, b) => (usage[b].outputTokens ?? 0) - (usage[a].outputTokens ?? 0));
  return models.length ? models : modelsFromTranscript(sessionId);
}

// one-time move from the old single jobs.json
const legacy = join(stateDir, 'jobs.json');
if (existsSync(legacy)) {
  for (const job of JSON.parse(readFileSync(legacy, 'utf8'))) {
    if (ACTIVE.has(job.status)) Object.assign(job, { status: 'interrupted', error: 'server stopped while this review was in progress' });
    if (job.status === 'done' && !job.models) job.models = modelsFromTranscript(job.sessionId);
    if (!existsSync(jobFile(job.id))) saveJob(job);
  }
  rmSync(legacy);
}

const procs = new Map();
const waiters = new Map();
const queue = [];

const update = (job, patch) => {
  Object.assign(job, patch);
  saveJob(job);
};

export function listJobs() {
  return readdirSync(jobsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJob(f.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export const getJob = readJob;

async function saveDiffIndex(job) {
  const [{ stdout: diff }, { stdout: tree }] = await Promise.all([
    git(job.clone, ['diff', '--no-color', '--no-ext-diff', `origin/${job.baseRefName}...${job.headRefOid}`]),
    git(job.clone, ['ls-tree', '-r', '--name-only', '-z', job.headRefOid]),
  ]);
  writeFileSync(diffIndexFile(job), JSON.stringify({ hunks: parseDiffIndex(diff), files: tree.split('\0').filter(Boolean) }));
}

export async function getReport(id) {
  const job = readJob(id);
  if (!job?.reportFile || !existsSync(job.reportFile)) return null;
  const md = readFileSync(job.reportFile, 'utf8');
  if (!existsSync(diffIndexFile(job))) await saveDiffIndex(job).catch(() => {});
  let info = existsSync(diffIndexFile(job)) ? JSON.parse(readFileSync(diffIndexFile(job), 'utf8')) : {};
  if (!info.files) {
    // old format without the file list
    await saveDiffIndex(job).catch(() => {});
    if (existsSync(diffIndexFile(job))) info = JSON.parse(readFileSync(diffIndexFile(job), 'utf8'));
  }
  return linkify(md, job, info);
}

export function findRepo(host, repo) {
  const entry = loadConfig().repos.find((r) => r.host === host && r.repo.toLowerCase() === repo.toLowerCase());
  if (!entry) throw new Error(`${host}/${repo} is not in repos.json (use /review-pr add)`);
  return entry;
}

// PR URL or name#N -> { host, repo, number }
export function resolveRef(ref) {
  const url = ref.match(/^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (url) return { host: url[1], repo: findRepo(url[1], url[2]).repo, number: Number(url[3]) };
  const short = ref.match(/^([\w.-]+)#(\d+)$/);
  if (short) {
    const matches = loadConfig().repos.filter((r) => r.name.toLowerCase() === short[1].toLowerCase());
    if (matches.length !== 1) throw new Error(`${short[1]} matches ${matches.length} configured repos`);
    return { host: matches[0].host, repo: matches[0].repo, number: Number(short[2]) };
  }
  throw new Error(`can't parse "${ref}", use a PR URL or name#number`);
}

export function startReview({ host, repo, number, effort = 'medium' }) {
  const entry = findRepo(host, repo);
  if (!entry.clone) throw new Error(`no local clone of ${entry.repo} configured, run /review-pr setup`);
  if (!Number.isInteger(number) || number <= 0) throw new Error('bad PR number');
  if (!EFFORTS.has(effort)) throw new Error('bad effort');
  const key = `${entry.name}#${number}`;
  if (listJobs().some((j) => j.key === key && ACTIVE.has(j.status))) throw new Error(`${key} already has a review in progress`);

  const id = `${entry.name}-${number}-${Date.now()}`;
  const job = {
    id, key, host, repo: entry.repo, number, effort, name: entry.name, clone: entry.clone,
    worktree: join(reviewRoot, `${entry.name}-${number}`),
    sessionId: randomUUID(), status: 'queued', createdAt: new Date().toISOString(), ownerPid: process.pid,
  };
  saveJob(job);
  let resolveDone;
  waiters.set(id, new Promise((r) => { resolveDone = r; }));
  queue.push({ job, resolveDone });
  pump();
  return job;
}

export const waitFor = (id) => waiters.get(id) ?? Promise.resolve(readJob(id));

let running = 0;
function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const { job, resolveDone } = queue.shift();
    running++;
    execute(job).finally(() => {
      running--;
      resolveDone(readJob(job.id));
      pump();
    });
  }
}

const prRef = (job) => `refs/pr-review/${job.number}`;
const cancelled = (job) => readJob(job.id)?.status === 'cancelled';

const previousReview = (job) =>
  listJobs().find((j) => j.key === job.key && j.id !== job.id && j.status === 'done' && j.reportFile && existsSync(j.reportFile) && j.headRefOid);

async function prepare(job) {
  const prev = previousReview(job);
  // pin the previously reviewed commit so a force-push + gc can't drop it
  if (prev) await git(job.clone, ['update-ref', `${prRef(job)}-reviewed`, prev.headRefOid]).catch(() => {});
  const meta = JSON.parse(await gh(job.host, [
    'pr', 'view', String(job.number), '-R', job.repo,
    '--json', 'title,author,baseRefName,headRefOid,url,additions,deletions,changedFiles',
  ]));
  if (!job.clone || !existsSync(job.clone)) throw new Error(`no local clone of ${job.repo} configured, run /review-pr setup`);
  // plain ref, not a branch: git refuses to fetch into a branch checked out in a worktree
  const ref = prRef(job);
  await git(job.clone, ['fetch', 'origin', `+pull/${job.number}/head:${ref}`, meta.baseRefName]);
  if (existsSync(job.worktree)) {
    await git(job.worktree, ['checkout', '--force', '--detach', ref]);
  } else {
    await git(job.clone, ['worktree', 'add', '--detach', job.worktree, ref]);
  }
  return meta;
}

async function followUpInfo(job, meta) {
  const prev = previousReview(job);
  if (!prev || prev.headRefOid === meta.headRefOid) return null;
  const known = await git(job.clone, ['cat-file', '-e', `${prev.headRefOid}^{commit}`]).then(() => true, () => false);
  if (!known) return null;
  const ancestor = await git(job.clone, ['merge-base', '--is-ancestor', prev.headRefOid, meta.headRefOid]).then(() => true, () => false);
  if (ancestor) return { prev, ancestor };
  const base = `origin/${meta.baseRefName}`;
  const mb = async (rev) => (await git(job.clone, ['merge-base', base, rev])).stdout.trim();
  return { prev, ancestor, oldBase: await mb(prev.headRefOid), newBase: await mb(meta.headRefOid) };
}

function prompt(job, meta, contextFile, follow) {
  const discussion = contextFile
    ? `Existing PR discussion (review threads, reviews, comments) is in ${contextFile}.`
    : 'The PR discussion could not be fetched; skip the discussion steps.';
  const followUp = follow
    ? `\n\nThis is a FOLLOW-UP review. The previous review (${follow.prev.id}) was of ${follow.prev.headRefOid}; its report is ${follow.prev.reportFile}. ${follow.ancestor
      ? `New commits were added on top: \`git log --oneline ${follow.prev.headRefOid}..HEAD\`, \`git diff ${follow.prev.headRefOid}..HEAD\`.`
      : `The branch was force-pushed or rebased since (the old head is not an ancestor). See what changed per commit with \`git range-diff ${follow.oldBase}..${follow.prev.headRefOid} ${follow.newBase}..${meta.headRefOid}\`.`} Follow "## Follow-up procedure" in the same file instead of "## Review procedure".`
    : '';
  return `Review pull request ${job.key} (${meta.url}) by ${meta.author.login}: "${meta.title}".

PR number: ${job.number}. Repo: ${job.repo} on ${job.host}. The PR head (${meta.headRefOid.slice(0, 10)}) is checked out in the current directory, a git worktree. Base: origin/${meta.baseRefName}. Effort: ${job.effort}. Size: +${meta.additions}/-${meta.deletions} across ${meta.changedFiles} files.

Follow the section "## Review procedure" of ${join(SKILL_DIR, 'SKILL.md')} exactly. ${discussion}${followUp}`;
}

function parseResult(text) {
  const m = text.match(/^[\s\S]*?REVIEW_META\s+(\{.*\})\s*\n/);
  if (!m) return { meta: null, body: text.trim() };
  try {
    return { meta: JSON.parse(m[1]), body: text.slice(m[0].length).trim() };
  } catch {
    return { meta: null, body: text.slice(m[0].length).trim() };
  }
}

async function execute(job) {
  try {
    update(job, { status: 'preparing', startedAt: new Date().toISOString() });
    const meta = await prepare(job);
    if (cancelled(job)) return;
    const contextFile = join(contextDir, `${job.id}.md`);
    let discussion = null;
    try {
      const d = await fetchDiscussion(job.host, job.repo, job.number);
      writeFileSync(contextFile, toMarkdown(d));
      discussion = summarize(d);
    } catch {
      // older GHE or no GraphQL access, review still runs
    }
    const follow = await followUpInfo(job, meta);
    update(job, {
      status: 'running', title: meta.title, headRefOid: meta.headRefOid, baseRefName: meta.baseRefName, url: meta.url,
      discussion, followUpOf: follow?.prev.id, followUpOfHead: follow?.prev.headRefOid, forcePushed: follow ? !follow.ancestor : undefined,
    });

    const result = await new Promise((resolve, reject) => {
      const child = spawn('claude', [
        '-p', prompt(job, meta, discussion ? contextFile : null, follow),
        '--session-id', job.sessionId,
        '--output-format', 'json',
        '--add-dir', SKILL_DIR, stateDir,
        '--allowedTools', ...ALLOWED_TOOLS,
        '--disallowedTools', ...DISALLOWED_TOOLS,
      ], { cwd: job.worktree, env: { ...process.env, GH_HOST: job.host }, stdio: ['ignore', 'pipe', 'pipe'] });
      procs.set(job.id, child);
      update(job, { childPid: child.pid });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => {
        procs.delete(job.id);
        if (cancelled(job)) return resolve(null);
        try {
          resolve(JSON.parse(out));
        } catch {
          reject(new Error(`claude exited ${code}: ${(err || out).trim().slice(-2000)}`));
        }
      });
    });
    if (!result) return;
    if (result.is_error) throw new Error(result.result || 'claude reported an error');

    const { meta: m, body } = parseResult(result.result ?? '');
    const reportFile = join(reportsDir, `${job.id}.md`);
    writeFileSync(reportFile, body);
    await saveDiffIndex(job).catch(() => {});
    update(job, {
      status: 'done', finishedAt: new Date().toISOString(), reportFile,
      verdict: m?.verdict,
      counts: m && {
        blocking: m.blocking ?? 0, shouldFix: m.shouldFix ?? 0, preExisting: m.preExisting ?? 0, nits: m.nits ?? 0,
        ...(follow && { fixed: m.fixed ?? 0, stillOpen: m.stillOpen ?? 0 }),
      },
      models: modelsFromResult(result, job.sessionId), costUsd: result.total_cost_usd, durationMs: result.duration_ms,
    });
  } catch (e) {
    if (!cancelled(job)) update(job, { status: 'failed', finishedAt: new Date().toISOString(), error: e.stderr?.toString().trim() || e.message });
  }
}

export function cancelReview(id) {
  const job = readJob(id);
  if (!job) throw new Error('no such review');
  if (!ACTIVE.has(job.status)) throw new Error('review is not in progress');
  update(job, { status: 'cancelled', finishedAt: new Date().toISOString() });
  const child = procs.get(id);
  if (child) child.kill('SIGTERM');
  else if (job.childPid && alive(job.childPid)) process.kill(job.childPid, 'SIGTERM');
  return job;
}

export async function cleanupWorktree(id) {
  const job = readJob(id);
  if (!job) throw new Error('no such review');
  const all = listJobs();
  if (all.some((j) => j.worktree === job.worktree && ACTIVE.has(j.status))) throw new Error('a review is still using this worktree');
  if (existsSync(job.worktree)) await git(job.clone, ['worktree', 'remove', '--force', job.worktree]);
  await git(job.clone, ['update-ref', '-d', prRef(job)]).catch(() => {});
  await git(job.clone, ['update-ref', '-d', `${prRef(job)}-reviewed`]).catch(() => {});
  await git(job.clone, ['branch', '-D', `pr-review/${job.number}`]).catch(() => {});
  for (const j of all) if (j.worktree === job.worktree) update(j, { cleanedUp: true });
  return readJob(id);
}

export function deleteJob(id) {
  const job = readJob(id);
  if (!job) throw new Error('no such review');
  if (ACTIVE.has(job.status)) throw new Error('cancel it first');
  if (job.reportFile) rmSync(job.reportFile, { force: true });
  rmSync(diffIndexFile(job), { force: true });
  rmSync(join(contextDir, `${id}.md`), { force: true });
  rmSync(jobFile(id), { force: true });
}
