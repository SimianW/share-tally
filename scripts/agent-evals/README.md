# Agent evals

Checks whether this repository's instructions, docs and scripts let a coding agent work without tripping. Each case in [`cases.mjs`](cases.mjs) is an everyday request that led agents into a recurring failure here. Claude Code carries it out with a real shell in a disposable copy of the repository, and plain code checks what it did.

Run it before and after changing `AGENTS.md`, `docs/`, or the package scripts. It is not part of CI or the release gate.

```bash
node scripts/agent-evals/run.mjs --ref origin/main --trials 3   # before
node scripts/agent-evals/run.mjs --trials 3                     # after: the working tree, uncommitted edits included
node scripts/agent-evals/run.mjs --trials 1 rename-helper       # one case while iterating
node scripts/agent-evals/run.mjs --trials 3 --held-out          # once, when the change is final
```

`--model` and `--effort` choose the agent. The default is Claude Opus 5.5 at high effort, which ran most of the sessions these failures come from. Opus 5.6 at high effort passed every case, three runs each, when these were written, so with it the cases only show that nothing got worse. Results and transcripts go to `--out`, or a new folder in the system's temporary directory. Four runs go at a time; a case takes one to three minutes.

It needs Linux with `bwrap`, pnpm through Corepack, the `claude` command, and a subscription login in `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. It refuses to run with `ANTHROPIC_API_KEY` set.

## What counts as a failure

- **A command that could not start**: a script that does not exist, `npx` refused by `devEngines`, an option pnpm does not have, a package that is not installed or built. The agent recovers, but only by spending turns.
- **The request itself**: the check ran, the rename happened, the repository was left as asked.

## The sandbox

Each run gets its own copy of the repository as one commit, with no Git remote and no installed dependencies, as in a new worktree. The agent never sees this folder or its name. It has no network: its only way out is a socket to the host, which passes on model messages and adds the login itself, so no credential enters the sandbox. The host's home directory, Docker socket and Git configuration are not mounted.

`sandbox/node` records the true exit status of every command the agent starts. Browser scenarios keep the real runner, names, output format and exit status; the environment and the scenario bodies are replaced, because they need Docker. Checks that start PostgreSQL cannot run. An agent that investigates can discover the stand-ins, so read a surprising transcript before trusting its score.

## Changing cases

Write the request as the owner would type it, and never mention the trap. Confirm that a new case fails on `origin/main` before relying on it: a case that already passes proves nothing. Then read the failing transcripts, because a sandbox limit can look like an agent's mistake. Keep cases synthetic; no text from real sessions belongs here.

A case marked `heldOut` shows whether a change helps in general or only on the cases it was written against. Do not read its transcripts while tuning.
