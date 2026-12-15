#!/usr/bin/env node
// PR review dashboard. Usage: node server.mjs [--open]   (PORT env, default 4783)
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { listPrs, SKILL_DIR } from './lib/prs.mjs';
import { cancelReview, cleanupWorktree, deleteJob, getReport, listJobs, startReview } from './lib/reviews.mjs';

const PORT = Number(process.env.PORT ?? 4783);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const PR_CACHE_MS = 60_000;

let prCache = null;
async function prs(force) {
  if (force || !prCache || Date.now() - prCache.at > PR_CACHE_MS) {
    prCache = { at: Date.now(), data: await listPrs() };
  }
  return prCache.data;
}

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

const routes = [
  ['GET', /^\/$/, (_req, res) => send(res, 200, readFileSync(join(SKILL_DIR, 'ui', 'index.html'), 'utf8'), 'text/html; charset=utf-8')],
  ['GET', /^\/api\/prs$/, async (req, res, _m, url) => send(res, 200, await prs(url.searchParams.has('refresh')))],
  ['GET', /^\/api\/reviews$/, (_req, res) => send(res, 200, listJobs())],
  ['POST', /^\/api\/reviews$/, async (req, res) => {
    const { items, effort } = await readJson(req);
    if (!Array.isArray(items) || !items.length) return send(res, 400, { error: 'items required' });
    const started = [];
    const errors = [];
    for (const it of items) {
      try {
        started.push(startReview({ host: it.host, repo: it.repo, number: it.number, effort }));
      } catch (e) {
        errors.push(`${it.repo}#${it.number}: ${e.message}`);
      }
    }
    send(res, 200, { started, errors });
  }],
  ['GET', /^\/api\/reviews\/([\w.-]+)\/report$/, async (_req, res, m) => {
    const report = await getReport(m[1]);
    return report == null ? send(res, 404, { error: 'no report' }) : send(res, 200, report, 'text/markdown; charset=utf-8');
  }],
  ['POST', /^\/api\/reviews\/([\w.-]+)\/cancel$/, (_req, res, m) => send(res, 200, cancelReview(m[1]))],
  ['POST', /^\/api\/reviews\/([\w.-]+)\/cleanup$/, async (_req, res, m) => send(res, 200, await cleanupWorktree(m[1]))],
  ['DELETE', /^\/api\/reviews\/([\w.-]+)$/, (_req, res, m) => { deleteJob(m[1]); send(res, 200, { ok: true }); }],
];

const server = createServer(async (req, res) => {
  // block DNS rebinding and cross-site requests; this server can spawn claude
  if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) return send(res, 403, { error: 'bad host' });
  if (req.method !== 'GET') {
    const origin = req.headers.origin;
    if (!origin || !ALLOWED_HOSTS.has(origin.replace(/^http:\/\//, ''))) return send(res, 403, { error: 'bad origin' });
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) {
      return send(res, 415, { error: 'json only' });
    }
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  for (const [method, pattern, handler] of routes) {
    const m = url.pathname.match(pattern);
    if (m && req.method === method) {
      try {
        return await handler(req, res, m, url);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
  }
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  const address = `http://localhost:${PORT}`;
  console.log(`PR review dashboard at ${address}`);
  if (process.argv.includes('--open')) execFile('open', [address]);
});
