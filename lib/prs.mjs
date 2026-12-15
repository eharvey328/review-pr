import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

export const expandHome = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function loadConfig() {
  const file = join(SKILL_DIR, 'repos.json');
  if (!existsSync(file)) copyFileSync(join(SKILL_DIR, 'repos.default.json'), file);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const reviewRoot = expandHome(config.reviewRoot ?? '~/.pr-reviews');
  return {
    reviewRoot,
    repos: config.repos.map((r) => ({ ...r, name: r.repo.split('/')[1], clone: r.clone ? expandHome(r.clone) : null })),
  };
}

export async function gh(host, args) {
  const { stdout } = await run('gh', args, {
    env: { ...process.env, GH_HOST: host },
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const FIELDS = [
  'number', 'title', 'author', 'isDraft', 'createdAt', 'updatedAt', 'additions', 'deletions',
  'changedFiles', 'reviewDecision', 'reviewRequests', 'latestReviews', 'statusCheckRollup',
  'headRefOid', 'baseRefName', 'labels', 'url', 'comments', 'reviews',
].join(',');

const identities = new Map();
function identity(host) {
  if (!identities.has(host)) {
    identities.set(host, (async () => {
      const login = (await gh(host, ['api', 'user', '--jq', '.login'])).trim();
      let teams = [];
      try {
        teams = (await gh(host, ['api', 'user/teams', '--paginate', '--jq', '.[] | .organization.login + "/" + .slug']))
          .split('\n').filter(Boolean);
      } catch {
        // no read:org scope, team requests just won't count
      }
      return { login: login.toLowerCase(), teams: new Set(teams.map((t) => t.toLowerCase())) };
    })());
  }
  return identities.get(host);
}

function ciState(rollup) {
  if (!rollup?.length) return 'none';
  const states = rollup.map((c) => (c.conclusion || c.state || c.status || '').toUpperCase());
  if (states.some((s) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(s))) return 'fail';
  if (states.some((s) => ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', ''].includes(s))) return 'pending';
  return 'pass';
}

const isBot = (pr) =>
  pr.author?.is_bot || /\[bot\]$|deploy|renovate|dependabot|whitesource|mend/i.test(pr.author?.login ?? '') ||
  /^release\b/i.test(pr.title);

export const daysSince = (iso) => (Date.now() - Date.parse(iso)) / 86_400_000;

function score(pr, who, org) {
  const tags = [];
  let s = 0;
  const add = (n, tag) => { s += n; if (tag) tags.push(tag); };

  const direct = pr.reviewRequests.some((r) => r.login?.toLowerCase() === who.login);
  // gh returns team slug as "org/slug"
  const team = pr.reviewRequests.some((r) => {
    const slug = r.slug?.toLowerCase();
    return slug && (who.teams.has(slug) || who.teams.has(`${org}/${slug}`.toLowerCase()));
  });
  if (direct) add(60, 'req:me');
  else if (team) add(45, 'req:team');

  const mine = pr.latestReviews.find((r) => r.author?.login?.toLowerCase() === who.login);
  if (mine) {
    // thread replies show up as COMMENTED reviews, top-level ones as comments
    const author = pr.author?.login?.toLowerCase();
    const since = mine.submittedAt ?? '';
    const replied = [...(pr.comments ?? []).map((c) => [c.author?.login, c.createdAt]), ...(pr.reviews ?? []).map((r) => [r.author?.login, r.submittedAt])]
      .some(([login, at]) => login?.toLowerCase() === author && at > since);
    const newCommits = mine.commit?.oid && mine.commit.oid !== pr.headRefOid;
    if (replied) add(20, 'replied');
    if (newCommits) add(15, 're-review');
    if (!replied && !newCommits) add(-30, 'reviewed');
  }

  if (pr.isDraft) add(-50, 'draft');
  if (isBot(pr)) add(-20, 'bot');

  const ci = ciState(pr.statusCheckRollup);
  if (ci === 'pass') add(10);
  else if (ci === 'fail') add(-15);

  const lines = pr.additions + pr.deletions;
  if (lines < 50) add(15);
  else if (lines < 200) add(10);
  else if (lines < 500) add(5);
  else if (lines > 1500) add(-10);

  add(Math.min(20, Math.round(daysSince(pr.createdAt) * 2)));

  const approvals = pr.latestReviews.filter((r) => r.state === 'APPROVED').length;
  if (approvals === 0) add(10);
  if (pr.reviewDecision === 'APPROVED') add(-10, 'approved');
  if (pr.reviewDecision === 'CHANGES_REQUESTED') add(-10, 'changes-req');
  const stale = daysSince(pr.updatedAt) > 60;
  if (stale) add(-15, 'stale');

  return { score: s, ci, lines, approvals, tags, hidden: pr.isDraft || stale, bot: isBot(pr) };
}

export async function listPrs() {
  const { repos } = loadConfig();
  const errors = [];
  const perRepo = await Promise.all(
    repos.filter((r) => r.list !== false).map(async ({ host, repo, name }) => {
      try {
        const [who, raw] = await Promise.all([
          identity(host),
          gh(host, ['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', FIELDS]),
        ]);
        const org = repo.split('/')[0];
        return JSON.parse(raw)
          .filter((pr) => pr.author?.login?.toLowerCase() !== who.login)
          .map((pr) => ({
            key: `${name}#${pr.number}`, host, repo, name,
            number: pr.number, title: pr.title, url: pr.url, author: pr.author?.login ?? '?',
            isDraft: pr.isDraft, createdAt: pr.createdAt, updatedAt: pr.updatedAt,
            additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles,
            baseRefName: pr.baseRefName, headRefOid: pr.headRefOid,
            ...score(pr, who, org),
          }));
      } catch (e) {
        errors.push(`${host}/${repo}: ${e.stderr?.toString().trim() || e.message}`);
        return [];
      }
    })
  );
  const prs = perRepo.flat().sort((a, b) => b.score - a.score || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { prs, errors, fetchedAt: new Date().toISOString() };
}
