# working-with-grok-subagents

How subagents work in Grok Build (formerly Cursor): where agent files live, which model a subagent runs on, and the gotchas of creating and spawning them. It covers the desktop app in depth, and lists what differs in the terminal agent (`grok`).

## What's inside

- **Two surfaces:** how to tell which rules apply, and which folders serve both
- **Locations and fields:** every folder that is read, and the frontmatter fields
- **Discovery lag:** a new agent can be missing from the Task tool until a later turn
- **Model resolution table:** what runs for each combination of the agent's `model` field and the Task `model` argument. A model set in the agent file wins over the parent's, and an explicit Task argument wins over both
- **What the subagent can see:** the model it runs on, but neither the Task `model` argument nor its own frontmatter
- **Patterns:** following the user's model or fixing one, plus a checklist for prompts that spawn subagents
- **Terminal agent:** the spawn tool, folders, model settings, and how to check what was found

The model results were tested in Cursor before it became Grok Build. Locations and fields were checked against the Grok Build documentation in December 2026.

## Install

```sh
aitools install @gh/claudio-silva/ai-toolbox working-with-grok-subagents
npx skills add claudio-silva/ai-toolbox --skill working-with-grok-subagents   # alternative
```

Grok Build only (`aitools.json` sets `platforms`). See the [repository README](../../../README.md).

This skill was called `working-with-cursor-subagents`. If you installed it under that name, remove it with `aitools uninstall working-with-cursor-subagents`.

## Contents

| Path | Purpose |
| --- | --- |
| `SKILL.md` | The reference: locations, model resolution, visibility, terminal differences, and checklist |
