#!/usr/bin/env node
// Headless PR review, same runner as the dashboard. Usage: node review.mjs <pr-url|name#N>... [low|medium|high]
import { getReport, resolveRef, startReview, waitFor } from './lib/reviews.mjs';

const args = process.argv.slice(2);
const effort = ['low', 'medium', 'high'].find((e) => args.includes(e)) ?? 'medium';
const refs = args.filter((a) => a !== effort);
if (!refs.length) {
  console.error('usage: node review.mjs <pr-url|name#N>... [low|medium|high]');
  process.exit(2);
}

const started = [];
for (const ref of refs) {
  try {
    const job = startReview({ ...resolveRef(ref), effort });
    started.push(job);
    console.error(`started ${job.key} (${effort})`);
  } catch (e) {
    console.error(`! ${ref}: ${e.message}`);
  }
}

let failed = 0;
await Promise.all(started.map(async ({ id }) => {
  const job = await waitFor(id);
  const out = [`=== ${job.key}: ${job.title ?? ''}`, `status: ${job.status}`];
  if (job.status === 'done') {
    const c = job.counts;
    out.push(
      `verdict: ${job.verdict ?? 'unknown'}${c ? ` (${c.blocking} blocking, ${c.shouldFix} should-fix, ${c.preExisting} pre-existing, ${c.nits} nit)` : ''}`,
      `model: ${(job.models ?? []).join(', ') || 'unknown'} · effort: ${job.effort}`,
      `pr: ${job.url} · head: ${job.headRefOid}`,
      `worktree: ${job.worktree}`,
      `resume: cd ${job.worktree} && claude --resume ${job.sessionId}`,
      '',
      await getReport(id),
    );
  } else {
    failed++;
    out.push(`error: ${job.error ?? 'none'}`);
  }
  console.log(`${out.join('\n')}\n`);
}));
process.exit(failed ? 1 : 0);
