import { createHash } from 'node:crypto';

// unified diff -> { path: [[start, end], ...] } of RIGHT-side lines GitHub lets you comment on
export function parseDiffIndex(diff) {
  const index = {};
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice(6);
      if (file) index[file] ??= [];
    } else if (file && line.startsWith('@@')) {
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) index[file].push([start, start + count - 1]);
    }
  }
  return index;
}

const inDiff = (ranges, a, b) => ranges?.some(([s, e]) => a >= s && b <= e);

// diff files first, then every file at head; null when ambiguous or unknown so we never emit a dead link
function resolvePath(raw, index, files) {
  const p = raw.replace(/^\.?\//, '').replace(/^[ab]\//, '');
  for (const pool of [Object.keys(index), files]) {
    if (pool.includes(p)) return p;
    const matches = pool.filter((f) => f.endsWith(`/${p}`));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return null;
  }
  return files.length ? null : p;
}

export function lineUrl(job, path, a, b, index) {
  if (inDiff(index[path], a, b)) {
    const anchor = createHash('sha256').update(path).digest('hex');
    return { url: `${job.url}/files#diff-${anchor}R${a}${b !== a ? `-R${b}` : ''}`, kind: 'diff' };
  }
  const base = job.url.replace(/\/pull\/\d+$/, '');
  return { url: `${base}/blob/${job.headRefOid}/${path.replace(/\(/g, '%28').replace(/\)/g, '%29')}#L${a}${b !== a ? `-L${b}` : ''}`, kind: 'file' };
}

// `path:12`, `path:12-20`, `path#L12`, and bare `:29` meaning the last path mentioned
const SEG = '[\\w.@+~\\-\\[\\]()]+';
const REF = new RegExp(`(?<!\\[)\`((?:${SEG}/)*${SEG}\\.\\w+)?(?::|#L)(\\d+)(?:-L?(\\d+))?\``, 'g');

// diffInfo: { hunks: { path: [[start, end]] }, files: [every path at head] }
export function linkify(markdown, job, diffInfo) {
  if (!job.url || !job.headRefOid) return markdown;
  const index = diffInfo.hunks ?? diffInfo;
  const files = diffInfo.files ?? [];
  let lastPath = null;
  // leave fenced code blocks alone
  return markdown.split(/(^```[\s\S]*?^```)/m).map((chunk, i) => {
    if (i % 2 === 1) return chunk;
    return chunk.replace(REF, (whole, rawPath, from, to) => {
      const path = rawPath ? resolvePath(rawPath, index, files) : lastPath;
      lastPath = path;
      if (!path) return whole;
      const a = Number(from);
      const b = to ? Number(to) : a;
      const { url, kind } = lineUrl(job, path, a, b, index);
      const title = kind === 'diff' ? 'Open in PR diff (commentable)' : 'Open file at PR head (outside the diff)';
      return `[${whole}](${url} "${title}")`;
    });
  }).join('');
}
