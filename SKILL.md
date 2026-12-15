---
name: review-pr
description: Find, check out, and review a pull request from the configured repos (GHE and github.com). Use when the user types /review-pr, pastes a PR URL, or asks to review a PR, see PRs waiting on their review, or add a repo to the review list.
---

# Review PR

End-to-end PR review: rank open PRs, review them in isolated worktrees with headless Claude runs, optionally post the review, clean up.

Files (all siblings of this one):
- `repos.json`: created from `repos.default.json` on first run and never overwritten by updates; edit this one, not the default. Each entry has `host`, `repo` (owner/name), `clone` (local path, filled in by `setup`), optional `list: false` to keep a repo out of the ranked list while still reviewable by URL or `name#N`. `reviewRoot` (default `~/.pr-reviews`) is where worktrees and `_state/` (jobs, reports) go.
- `setup.mjs`: interactive terminal prompt for each repo's `clone` path.
- `list-prs.mjs`: ranked PR table. `review.mjs`: terminal review runner. `server.mjs`: browser dashboard. Both runners share `lib/reviews.mjs`, so every review shows up in the dashboard.

Every `gh` call must target the right host: prefix with `GH_HOST=<host>`, or pass `-R <owner>/<name>` with `GH_HOST` set.

## Arguments

- none: rank PRs (step 1)
- `serve`: start the dashboard (see Dashboard)
- one or more PR URLs or `name#N` (e.g. `my-app#123`), optionally followed by `low|medium|high` (default `medium`): go to step 2
- bare number: use the configured repo whose `clone` matches the session's current repo; if none matches, ask
- `add <url-or-owner/name>`: add a repo (see Adding a repo)
- `clean`: remove review worktrees (step 4)
- `setup`: configure local clone paths (see Setup)

## 1. Rank PRs

```bash
node ~/.claude/skills/review-pr/list-prs.mjs        # --all includes drafts and PRs idle 60d+
```

It lists every open PR not authored by the user across listed repos, ranked by score. Boosts: review requested of the user (`req:me` > `req:team`), new commits since the user's last GitHub review (`re-review`), the author replied after it (`replied`), small diff, CI passing, no approvals yet, age. Penalties: draft, bot/release, already reviewed with no new commits, already approved, changes requested, stale.

Show the output verbatim in a code block, add one line on anything notable, and ask the user to reply with row numbers or `name#N`s. Mention `/review-pr serve` for the browser dashboard. Do not use AskUserQuestion here; the user wants the full list. Tweak weights in `score()` in `lib/prs.mjs` if asked.

## 2. Review

Run with Bash `run_in_background` (reviews take from under a minute to several minutes; multiple refs run in parallel, 3 at a time):

```bash
node ~/.claude/skills/review-pr/review.mjs <ref> [<ref>...] [low|medium|high]
```

It creates the worktree at `<reviewRoot>/<name>-<N>`, runs the "Review procedure" below in a headless `claude -p` session with a read-only toolset, and prints for each PR: verdict, counts, model, worktree, a `claude --resume` command, and the report with `path:line` refs already linked to the PR diff. Reviewing a PR again after new commits automatically runs a follow-up review against the previous report (Follow-up procedure). Every review also reads the PR's existing threads and comments. When it finishes, show each report to the user as is (keep the links), then offer to post (step 3).

Never touch the user's main checkout. Don't install dependencies or run builds/tests unless asked. If a repo has no `clone` or the path doesn't exist, run Setup.

## 3. Post (only on explicit request)

Never post without the user saying so. Show the exact text first and let them edit or drop findings.

Post as a single review with inline comments:

```bash
GH_HOST=<host> gh api repos/<owner>/<name>/pulls/<N>/reviews --method POST --input review.json
```

`review.json`: `{"commit_id": "<head sha>", "event": "COMMENT|APPROVE|REQUEST_CHANGES", "body": "...", "comments": [{"path": "...", "line": 42, "side": "RIGHT", "body": "..."}]}`. Inline comments must target lines inside the diff (the ones the report links to `/files#diff-...`); put others in the body. Write `review.json` in the scratchpad, not the worktree. No em dashes. Write `@name` only for a real login you intend to notify.

If the user resumed a review session (`claude --resume` from the dashboard or `review.mjs` output), the review is already in the conversation; start here.

## 4. Clean up

When the user is done with a PR, ask, then: `git -C <clone> worktree remove --force <worktree> && git -C <clone> update-ref -d refs/pr-review/<N>` (or the dashboard's Remove worktree button). `/review-pr clean` lists all worktrees under `reviewRoot` and removes them and their `refs/pr-review/*` refs (and any legacy `pr-review/*` branches) after confirming. Leave `_state/` alone.

## Dashboard

`/review-pr serve`: run `node ~/.claude/skills/review-pr/server.mjs --open` with Bash `run_in_background` (http://localhost:4783, `PORT` env to change). If the port is taken it's already running; just give the URL. It shows the ranked list, starts reviews (same runner as step 2), and shows reports and model used. It never posts to GitHub.

## Setup

`/review-pr setup`, also used whenever a review fails with "no local clone configured". Don't search the disk for clones; the user supplies the paths.

List the configured repos with their current `clone` (if any) and ask the user, in one plain message, for the local clone path of each, or which to drop. Check each path with `git -C <path> remote get-url origin` and confirm it points at that `host/repo`; re-ask for any that don't. Then write `clone` (with `~/` for the home dir) into `repos.json`, and remove dropped repos.

They can also do it without Claude in a terminal: `node ~/.claude/skills/review-pr/setup.mjs` prompts for each path and validates it the same way.

## Adding a repo

`/review-pr add <url or owner/name>`: work out host (default `github.com` for `owner/name`), append `{host, repo}` to `repos.json` after confirming with the user, then run Setup to fill in its `clone`.

## Review procedure

This section is executed by the headless review session, inside the PR worktree. You have read-only tools. Do not modify files, install dependencies, run builds or tests, or post anything to GitHub. Never use em dashes.

1. **Intent and discussion.** `gh pr view <N> -R <repo> --json title,body,files` and any linked issue (`gh issue view`). Read the discussion file named in the prompt: review threads (with resolved and outdated flags), reviews, and conversation comments. Know what the PR claims and what reviewers already said before judging it.
2. **Correctness.** Invoke the `code-review` skill with the Skill tool, args `<effort> <N>` (effort from the prompt). Never pass `--comment` or `--fix`. Its verified findings are the core of the report; keep its file, line, summary, failure scenario, and severity rather than re-deriving them.
3. **Repo conventions.** Read the worktree's `CLAUDE.md` / `AGENTS.md`. List `.claude/skills/` in the worktree and Read the `SKILL.md` of each skill whose domain matches the changed files (e.g. a Tailwind/styling skill for class changes, a Next.js skill for app router files, a React skill for components). Skip unrelated ones. Check the diff against those rules and report only violations this PR introduces, verified in the code. Skip anything `code-review` already reported.
4. **Fit.** Does the change do what the description says? Anything missing that the change needs (tests for risky logic, translations, docs)?
5. **Dedupe against the discussion.** Drop any finding an unresolved thread already raises, unless you have something new to add (then say so and link the thread). If a resolved thread's concern is still present in the code, report it and link the thread. If the author replied with an explanation, judge whether it holds up.

Effort `low`: report blocking findings only. `high`: also include plausible but unconfirmed issues, labeled as unconfirmed.

Severity: `blocking` (code-review `important`: bug, regression, security, data loss), `should-fix` (convention or skill-rule violation, missing test for risky logic, confusing API), `pre-existing` (code-review `pre_existing`: real issue the PR didn't introduce, worth a follow-up), `nit`.

Your final message is saved verbatim as the report. Its first line must be exactly:

```
REVIEW_META {"verdict":"approve|comment|request-changes","blocking":<n>,"shouldFix":<n>,"preExisting":<n>,"nits":<n>}
```

Then a blank line, then Markdown with these level-2 headings:

- `## Summary`: what the PR does and whether it matches the description, 2-4 sentences.
- `## Findings`: most severe first, each as `### [<severity>] <short title>`, then the file reference, the defect, a concrete failure scenario, and a suggested fix. Write "None." if empty.
- `## Open threads`: only if there are unresolved threads. One bullet per thread: a Markdown link to the thread URL labelled with its `path:line`, who raised it, and your one-line take (addressed by the code, answered convincingly by the author, or still open and why).
- `## Questions for the author`: only if any.
- `## Verdict`: approve / comment / request changes, with one line why. Pre-existing findings and nits don't block approval.

Reference code as `path:line` or `path:start-end` in backticks with the full repo-relative path (e.g. `packages/web/src/foo.tsx:42`); these become links to the PR diff, so point at the exact line a reviewer should comment on. Don't pad with praise or restate the diff.

## Follow-up procedure

Used instead of the Review procedure when the prompt says this is a follow-up. Same rules, severities, link format and META line, with two extra META fields: `"fixed":<n>,"stillOpen":<n>`.

1. Read the previous report (path in the prompt) and the discussion file, then see what changed since the previous review with the git commands in the prompt (plain diff for new commits, `git range-diff` after a force-push).
2. For every finding in the previous report, check the current code and decide: `fixed`, `still open`, or `no longer applies` (code removed or the concern was answered convincingly in a thread). Verify; don't infer from commit messages.
3. Run `code-review` (args `<effort> <N>`) as in the Review procedure step 2, then apply steps 3 and 5 of the Review procedure. Report a finding as new if it's in code changed since the previous review, or as `missed earlier` if it was already there.

Report headings:

- `## Summary`: what changed since the previous review and where the PR stands now, 2-4 sentences.
- `## Previous findings`: one bullet per previous finding, `**[fixed]**`, `**[still open]**` or `**[no longer applies]**`, its title, the current `path:line`, and one line of evidence.
- `## New findings`: as in the Review procedure (`### [<severity>] <title>`); write "None." if empty.
- `## Open threads`, `## Questions for the author`, `## Verdict`: as in the Review procedure. Count `blocking`/`shouldFix`/`preExisting`/`nits` over still-open plus new findings.
