# save-skill

Turn reusable agent instructions into a managed, versioned part of your toolbox: it moves or converts them into a skill, commits and pushes the result, then reinstalls it through [aitools](https://github.com/claudio-silva/aitools) so it updates like everything else.

Works with Claude Code, Codex, Devin, Antigravity, and Grok Build. Invoke it as `/save-skill` where slash invocation is available, or ask the agent to save, publish, or convert instructions into a skill.

## What it does

- **Handles three sources**: an existing hand-made skill directory, a section of a global or project-local `AGENTS.md`, or durable instructions written in the conversation
- **Writes the activation clause** in the skill description, so the finished skill loads under the conditions the user intended rather than merely because the source was always loaded
- **Flags poor conversions**: instructions that must apply to every task belong in `AGENTS.md`; the agent recommends keeping them there unless the user explicitly decides otherwise
- **Finds your toolbox** from your aitools default source, and reads that repository's own `CONTRIBUTING.md` instead of trusting a copy of the rules
- **Validates the skill**: frontmatter, naming, quoting that strict YAML parsers need
- **Places it correctly**: cross-platform or single-platform folder, with an `aitools.json` when needed
- **Commits, pushes, installs, and verifies** the managed result
- **Cleans up the source** after verification: removes converted `AGENTS.md` sections and replaces hand-made skill copies with managed installs
- **Keeps this toolbox's showcase current**: when run on `ai-toolbox`, it also updates the root `README.md` so the new or changed tool appears there

## Install

```sh
aitools install @gh/claudio-silva/ai-toolbox save-skill
npx skills add claudio-silva/ai-toolbox --skill save-skill   # alternative
```

All platforms. The skill uses only portable frontmatter and shell or aitools operations; `/save-skill` remains available in clients with slash invocation. See the [repository README](../../README.md).

## Contents

| Path | Purpose |
| --- | --- |
| `SKILL.md` | The publication and conversion procedure, including activation-clause and source-cleanup rules |
