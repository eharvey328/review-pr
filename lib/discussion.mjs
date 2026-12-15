import { gh } from './prs.mjs';

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      author { login }
      reviewThreads(first: 100) {
        nodes {
          isResolved isOutdated path line originalLine
          comments(first: 50) { nodes { author { login } body createdAt url } }
        }
      }
      comments(last: 100) { nodes { author { login } body createdAt url } }
      reviews(last: 50) { nodes { author { login } state body submittedAt url commit { oid } } }
    }
  }
}`;

const MAX_BODY = 1500;
const clip = (s) => {
  const t = (s ?? '').trim();
  return t.length > MAX_BODY ? `${t.slice(0, MAX_BODY)} [truncated]` : t;
};
const quote = (s) => clip(s).split('\n').map((l) => `> ${l}`).join('\n');
const isBot = (login) => /\[bot\]$|^(app\/)?(whitesource|mend|renovate|dependabot|github-actions)/i.test(login ?? '');

export async function fetchDiscussion(host, repo, number) {
  const [owner, name] = repo.split('/');
  const raw = await gh(host, ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`]);
  return JSON.parse(raw).data.repository.pullRequest;
}

export function summarize(d) {
  const threads = d.reviewThreads.nodes;
  return {
    threads: threads.length,
    unresolved: threads.filter((t) => !t.isResolved).length,
    comments: d.comments.nodes.filter((c) => !isBot(c.author?.login)).length,
  };
}

// Markdown handed to the reviewer as context
export function toMarkdown(d) {
  const out = [`# Existing discussion on this PR (author: ${d.author?.login ?? '?'})`, ''];
  const threads = d.reviewThreads.nodes;
  const open = threads.filter((t) => !t.isResolved);
  const resolved = threads.filter((t) => t.isResolved);

  const thread = (t) => {
    const where = `${t.path}:${t.line ?? t.originalLine ?? '?'}${t.isOutdated ? ' (outdated: code changed since)' : ''}`;
    const lines = [`### ${where}`, t.comments.nodes[0]?.url ?? ''];
    for (const c of t.comments.nodes) lines.push(`**${c.author?.login ?? '?'}** (${c.createdAt}):`, quote(c.body), '');
    return lines.join('\n');
  };

  out.push(`## Unresolved review threads (${open.length})`, '', ...(open.length ? open.map(thread) : ['None.', '']));
  out.push(`## Resolved review threads (${resolved.length})`, '', ...(resolved.length ? resolved.map(thread) : ['None.', '']));

  const reviews = d.reviews.nodes.filter((r) => r.body?.trim() || r.state !== 'COMMENTED');
  out.push(`## Reviews (${reviews.length})`, '');
  for (const r of reviews) {
    out.push(`**${r.author?.login ?? '?'}** ${r.state} at ${r.commit?.oid?.slice(0, 10) ?? '?'} (${r.submittedAt}) ${r.url}`);
    if (r.body?.trim()) out.push(quote(r.body));
    out.push('');
  }

  const comments = d.comments.nodes.filter((c) => !isBot(c.author?.login));
  out.push(`## Conversation comments (${comments.length}, bots omitted)`, '');
  for (const c of comments) out.push(`**${c.author?.login ?? '?'}** (${c.createdAt}) ${c.url}`, quote(c.body), '');
  return out.join('\n');
}
