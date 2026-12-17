# grok-plugin-development

A guide to developing plugins for Grok Build (formerly Cursor): commands, skills, subagents, and hooks, with the behaviors and gotchas that the official documentation leaves out. It concentrates on the desktop app, and explains where the terminal agent (`grok`) differs.

## What's inside

- **The first thing to check:** the third-party setting that, when off, stops a plugin's commands and hooks from loading without any message
- **Plugin anatomy:** the folder layout, the manifests, when to reload, and why symlinks are skipped
- **Commands:** `$ARGUMENTS` and `$1` are replaced by their *values* before the model reads the prompt, so the text must describe values, not placeholders
- **Skills:** keeping `description` short, limiting a skill to some files with `paths`, and finding files next to `SKILL.md`
- **Subagents:** the `agents/<name>.md` format inside a plugin
- **Hooks:** the native `hooks.json` format, exit codes, working directories, the environment variables to rely on, and the input and output of every event
- **Bootstrap pattern:** recording the plugin's path for a project with a hook
- **Terminal agent:** its folders, hook format, and argument numbering, and what one plugin folder can share between both
- **Decision table and checklist** for local development

Some of the behavior was tested in Cursor before it became Grok Build, and the guide says which. File formats and hook schemas were checked against the Grok Build documentation in December 2026.

## Install

```sh
aitools install @gh/claudio-silva/ai-toolbox grok-plugin-development
npx skills add claudio-silva/ai-toolbox --skill grok-plugin-development   # alternative
```

Grok Build only (`aitools.json` sets `platforms`). See the [repository README](../../../README.md).

This skill was called `cursor-plugin-development`. If you installed it under that name, remove it with `aitools uninstall cursor-plugin-development`.

## Contents

| Path | Purpose |
| --- | --- |
| `SKILL.md` | The guide: plugin parts, formats, gotchas, and checklist |
| `references/hook-events.md` | Input and output of every hook event in the desktop app |
