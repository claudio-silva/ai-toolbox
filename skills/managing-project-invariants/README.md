# managing-project-invariants

Helps agents distinguish true project invariants from decisions that merely happen to be written down, so old implementation strategies do not become accidental permanent constraints.

Use it when planning architecture or implementation changes, evaluating a departure from the existing design, or editing `AGENTS.md` and other agent-read files that impose constraints.

## What it does

- **Treats the current design as a baseline:** the existing implementation and established decisions remain the starting point, but are not immutable law.
- **Distinguishes kinds of constraints:** true invariants, revisable decisions, phase-specific constraints, and accidental constraints are handled differently.
- **Requires explicit reasoning and approval:** agents identify the affected constraint, explain why a departure is warranted, and wait for approval before adopting it.
- **Scopes shared instructions:** constraints in files read by several kinds of agents are written for the agents and situations they actually govern.
- **Reviews accidental permanence:** when editing `AGENTS.md` or other agent-read files, agents check nearby constraints for outdated or phase-specific rules being treated as permanent.

## Install

```sh
aitools install @gh/claudio-silva/ai-toolbox managing-project-invariants
npx skills add claudio-silva/ai-toolbox --skill managing-project-invariants   # alternative
```

All platforms. See the [repository README](../../README.md).

## Contents

| Path | Purpose |
| --- | --- |
| `SKILL.md` | Rules for classifying, planning around, and writing project constraints |
