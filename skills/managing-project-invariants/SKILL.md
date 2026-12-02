---
name: managing-project-invariants
description: "Distinguish intentional invariants from mutable design decisions and keep broadly loaded agent constraints scoped to the agents they govern. Use when planning or writing constraints around architecture, implementation strategy, or editing AGENTS.md and other files that are read by agents working on a project."
---

# Managing project invariants

Use this skill when planning work, evaluating a departure from the current design, or editing `AGENTS.md` and other files that agents read when working on a project. It does not apply to unrelated implementation tasks.

## Treat the current design as a baseline, not as immutable law

Do not turn current implementation strategies, architectural decisions, or design choices into permanent constraints unless they are explicitly intended to be invariant. Treat the existing implementation and established decisions as the current baseline, not as immutable rules. Agents working within the current design should preserve that baseline unless their task calls for reconsidering it.

A constraint recorded in `AGENTS.md`, documentation, a decision record, or a plan is not automatically an invariant. It may be:

- **A true invariant:** a constraint deliberately established as permanent, or one whose violation would damage the product, users, security, compliance, or data integrity.
- **A revisable decision:** a design or implementation choice that still governs current work but may be reconsidered when requirements change.
- **A phase-specific constraint:** a choice that was convenient or necessary during an earlier phase of development, but no longer reflects the project's goals.
- **An accidental constraint:** an implementation detail or transitional instruction that was written down without any intention of binding future work.

When a constraint appears outdated, irrelevant, or obstructs necessary evolution, do not treat it as untouchable merely because it is written down. Do not silently disregard it either: identify it, explain why it no longer fits, propose the departure or revision, and obtain approval before adopting or implementing it.

## Planning within the baseline

Start from the existing implementation and established decisions. Preserve them when the task does not call for reconsideration. You may question existing decisions and propose alternatives when appropriate, including departures from the current design. Never adopt or implement such a departure without approval.

When a departure is worth considering, make the reasoning explicit:

1. Identify the decision or constraint affected and where it is recorded.
2. State whether it appears to be a true invariant, a revisable decision, a phase-specific constraint, or an accidental constraint.
3. Explain what changed or why the current baseline no longer serves the project.
4. Describe the proposed departure and its consequences.
5. Ask for approval before adopting it.

If the evidence is insufficient to classify a constraint, treat it as part of the current baseline and ask before departing from it.

## Writing agent-read constraints

When adding prohibitions or constraints to instruction files that may be read by multiple types of agents (for example coding agents and planning agents), scope each instruction to the agents and situations for which it is actually intended. Avoid rules that could cause unintended side effects when applied by agents operating in a different context.

Before adding or preserving a constraint, decide whether it must apply:

- to every agent and every task;
- only to planning, implementation, review, documentation, or another kind of work;
- only while a particular design, migration, or development phase remains in effect.

Write that scope explicitly. Do not use a global prohibition to express a temporary or role-specific concern. When a constraint is intentionally invariant, state the invariant clearly enough that future agents can distinguish it from surrounding phase-specific decisions.

## Reviewing existing constraints

When editing `AGENTS.md` or other agent-read files, review nearby constraints for accidental permanence. Preserve true invariants, revise constraints whose scope is wrong, and propose removal of instructions that are outdated, irrelevant, or phase-specific. Because these files direct future agents, do not remove or weaken constraints without the user's approval unless the task explicitly authorizes that cleanup.
