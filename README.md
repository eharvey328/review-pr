# review-pr

A Claude Code skill that ranks the open PRs waiting on you, reviews them in isolated git worktrees with headless Claude runs, and can post the review to GitHub. It includes a browser dashboard.

> [!WARNING]
> This project was written entirely by AI and has not been reviewed by a human. Use it at your own risk.

## Install

```bash
git clone https://github.com/eharvey328/review-pr ~/.claude/skills/review-pr
```

Restart Claude Code. To update, `git -C ~/.claude/skills/review-pr pull`. Your `repos.json` is not tracked, so updates keep it.

## Prerequisites

- Node 20+
- `gh` logged in to every host you review (`gh auth login`, plus `gh auth login --hostname <host>` for each GitHub Enterprise host)
- The `code-review` skill available in Claude Code

## Setup

1. Add the repos you review: `/review-pr add <PR or repo URL, or owner/name>`. Repos on GitHub Enterprise work too.
2. Run `/review-pr setup`, and Claude asks you for the path to your local clone of each repo. Or run `node ~/.claude/skills/review-pr/setup.mjs` in a terminal. Paths are checked against each clone's `origin` remote.

Config lives in `repos.json`, created from `repos.default.json` on first run. To share a set of repos with your team, send them a `repos.json` without the `clone` paths and have them run setup.

Reviews never touch your working copy: each one runs in a separate git worktree under `~/.pr-reviews`. Set `"reviewRoot"` in `repos.json` to put them somewhere else.

## Usage

- `/review-pr`: ranked list of open PRs
- `/review-pr <url or name#N> [low|medium|high]`: review one or more PRs
- `/review-pr serve`: dashboard at http://localhost:4783
- `/review-pr setup`: set your local clone paths
- `/review-pr clean`: remove review worktrees

Nothing is posted to GitHub unless you ask for it.
