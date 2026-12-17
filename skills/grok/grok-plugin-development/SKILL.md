---
name: grok-plugin-development
description: Use when developing or debugging Grok Build (formerly Cursor) plugins, slash commands, skills, subagents, and hooks, for the desktop app or the terminal agent. Extends the official documentation and explains known gotchas.
---

# Developing Grok Build plugins, commands, skills, and hooks

Cursor was renamed Grok Build. The product has two surfaces, and they load plugins from different folders and run hooks under different rules:

- the **desktop app** (formerly the Cursor editor), which keeps Cursor's formats and `.cursor` folders. The former Cursor CLI (`cursor-agent`) follows it in most respects;
- the **terminal agent** (`grok`), which has its own folders and hook format.

Most of this skill describes the **desktop app**. Read [Terminal agent](#terminal-agent-grok) when the plugin must run in `grok`; do not carry desktop rules over to it.

A plugin can bundle these features, along with rules (`rules/`) and MCP servers (`mcp.json`), which this skill doesn't cover:

| Feature | Purpose | `/`-menu invocable | Desktop app documentation |
|---|---|:---:|---|
| commands | user-invoked prompt macros ("slash commands") | Yes | [Plugins reference](https://docs.grok.com/build/agents-window/reference/plugins#commands-format) |
| skills | model- or user-invoked instructions | Yes | [Skills](https://docs.grok.com/build/agents-window/skills) |
| subagents | prompts for specialized subagents | Yes | [Subagents](https://docs.grok.com/build/agents-window/subagents) |
| hooks | scripts around agent loop events | No | [Hooks](https://docs.grok.com/build/agents-window/hooks) |

**Where the claims come from.** Claims marked "tested" were tested in Cursor, before the rename, and were not repeated since. File formats, locations, and hook schemas were checked against the Grok Build documentation in December 2026.

## First check: the third-party setting

In the desktop app, **Settings → Agents → Third-Party Imports → "Include Third-Party Plugins, Skills, and Other Configs"** must be **on**. It is on by default. Tested: with it off, a local plugin's skills and subagents may still appear in the `/` menu, while its commands never show up and its hooks never fire, which looks like a plugin bug. Check it first when "my command/hook doesn't load".

On Enterprise plans, local plugins also need **Allow local plugin imports** in the dashboard, which is off by default.

## Plugin anatomy

```
~/.cursor/plugins/local/<name>/
├── .cursor-plugin/
│   ├── plugin.json        # manifest; only `name` is required
│   └── marketplace.json   # only for a repository with several plugins
├── commands/<cmd>.md      # slash commands
├── skills/<skill>/SKILL.md
├── agents/<agent>.md      # subagents
├── hooks/hooks.json       # + hook scripts
├── rules/<rule>.mdc
└── mcp.json
```

- **Location**: local plugins live in `~/.cursor/plugins/local/<name>/`. Component folders are discovered automatically. A path given in the manifest (such as `"skills": "./my-skills/"`) **replaces** the default folder for that component; the default is then not scanned.
- **Second format**: the desktop app also loads [Agent Plugins](https://agent-plugins.org), an open standard with `plugin.json` at the plugin root. They carry only skills and MCP servers, so a plugin with commands, subagents, or hooks needs `.cursor-plugin/plugin.json`.
- **Reload**: after adding a plugin, run **Developer: Reload Window** or restart. Tested: edits to command, skill, and agent bodies were picked up without a reload. If an edit has no effect, reload before looking for another cause.
- **Don't symlink** a repository into `plugins/local/`: a symlink whose target is outside that folder is skipped. Mirror with `rsync` instead, or load the plugin live from a `workspaceOpen` hook that returns `pluginPaths`.
- **Duplicates**: if a marketplace plugin with the same name is also installed, both load. Remove or rename one while testing.
- **Logo**: a relative `logo` path resolves to a `raw.githubusercontent.com` URL, so it cannot show a file that exists only locally.

## Commands (`commands/<name>.md`)

The documentation covers only the `name` and `description` fields. The behavior of arguments and macros below was tested.

The markdown **body is the prompt** injected when the command runs. YAML frontmatter:

```yaml
---
name: my-command
description: What it does.   # also always-loaded into context (see Skills) — keep it short
argument-hint: "[<path>] [--flag] [--n N]"   # shown in the slash menu (UX)
---
```

- Surface in the `/` menu (with the setting on). **Always manual** — a command is never auto-invoked by the model.
- **The agent already receives the raw invocation** — the user's message, including the command name and every argument. So you usually do **not** need a macro to "parse" arguments: just instruct the agent to read the flags/operands off the invocation. Reach for a macro only when it splices a value into the prompt more cleanly than prose can.
- **Macros are substituted to their VALUES before the prompt reaches the model** (commands ONLY — Skills receive none of these). `$ARGUMENTS`, `$1`, `$2`, … **never appear literally**: at invocation time the app replaces each with the actual text — or with **nothing** when it's absent. So write the body as if the value is already spliced in, and describe the **value**, never the token:
  - ✅ *"Load the plan from `$1` (empty means no plan was given)."* → at runtime becomes *"Load the plan from /abs/foo.plan.md (empty means…)."*
  - ❌ *"`$1` is the first token unless it starts with `--`."* → gibberish once `$1` is already a value; this kind of meta-description never works.
- **`$1`, `$2`, … `$N`** — whitespace-split positionals. Use `$1` to splice **one discrete value** into a sentence. A file added by `@`-select or by dragging a file/dir/editor-tab becomes a literal **`@/absolute/path`** token (contents **not** expanded; have the agent strip the leading `@`), and it lands as the first argument — so `$1` is the natural handle for a path operand.
- **`$ARGUMENTS`** — the entire trailing text after the command name. Use it to hand the agent a **verbatim blob to act on**, e.g. *"Search the web for `$ARGUMENTS`"* or *"forward every `--…` flag from this list: `$ARGUMENTS`"*. Don't wrap it as *"the arguments are: `$ARGUMENTS`"* — that just duplicates what the agent can already see in the invocation.
- **Don't parse option-values positionally.** `--flag value` splits across positionals (`$3=--flag`, `$4=value`), so positional parsing is fragile — read flags off the invocation (or `$ARGUMENTS`), not `$2…$N`.
- **Decision rule:** default to prose ("read the invocation"); add `$1` only to splice a single value elegantly; add `$ARGUMENTS` only when the prompt must operate on the raw text inline. If a macro isn't earning its place, omit it.
- A command **cannot learn its own file path** or the plugin dir. If you need the plugin path, use a hook (see Bootstrap pattern).

## Skills (`skills/<name>/SKILL.md`)

Folder-per-skill. Frontmatter:

```yaml
---
name: my-skill
description: What it does and WHEN to use it.   # always pre-loaded into context — keep it short
disable-model-invocation: true   # optional — manual-only when true
paths: "**/*.tsx, packages/ui/**"  # optional — glob-scope (legacy alias: globs)
metadata: { team: platform }       # optional — arbitrary key/values
color: blue                        # optional: badge color as a Custom Mode (`icon` sets its icon)
---
```

- **Load locations**: besides a plugin's bundled `skills/`, the desktop app auto-discovers standalone skills (recursively, nested category folders allowed) from `.cursor/skills/` and `.agents/skills/` (project) and `~/.cursor/skills/` and `~/.agents/skills/` (user/global). Compat dirs `.claude/skills/` and `.codex/skills/` (plus their `~/` equivalents) are also read. `~/.agents/skills/` is the one user folder the documentation lists for both the desktop app and `grok`.
- **Keep `description` short because it costs context on every turn.** The `description` of *every active skill* — and of every command — is pre-loaded into *every* agent context (it's what the model scans to decide whether to auto-invoke). Write the shortest effective description; cut repetition and redundant trigger-term stuffing. Padding it to "raise the odds the skill gets read" backfires: it just burns context on every request. State the WHAT and WHEN once, plainly.
- **`disable-model-invocation: true`** → manual-only: appears in the `/` menu, never auto-invoked. This makes a skill behave like a slash command. **Omit it** → the model auto-invokes the skill from ambient context, matched on `description`.
- **`paths` → glob-scope the skill.** A comma-separated string or YAML list of globs; when set, the skill is surfaced **only** while the agent reads/edits matching files (keeps file-specific guidance out of context elsewhere). `globs` is accepted as a **legacy alias** — prefer `paths`. Equivalently, a skill placed in a nested `.cursor/skills/` (e.g. `apps/web/.cursor/skills/`) is auto-scoped to that subtree without setting `paths`.
- **No `$ARGUMENTS` / `$N`.** In the desktop app, skills receive only the user's plain message text; parse arguments agent-side. (`grok` does substitute them; see [Terminal agent](#terminal-agent-grok).)
- **Self-location / relative assets**: when a skill is invoked, the app injects it via a `manually_attached_skills` block that includes the SKILL.md absolute **`Path:`**. The model derives the skill's directory from that path to resolve **relative references** to sibling files (`scripts/`, `prompts/`, assets) — the self-containment mechanism. Note `pwd` is the **project root**, not the skill dir, so relative paths only work via the injected SKILL.md path, not the shell CWD.
- **No `!`shell`` injection** — the app does not run `` !`cmd` `` and inline its output (true for both skills and commands). Have the agent run the command via a tool instead.
- **Frontmatter fields**: `name`, `description`, `disable-model-invocation`, `paths` (legacy `globs`), `icon`, `color`, `metadata`. No macros or templating. Folder-local hooks are **not** read from inside a skill — hooks live at the plugin level.
- **Migrating**: the built-in `/migrate-to-skills` converts dynamic rules (the "Apply Intelligently" kind) and slash commands into skills — commands become skills with `disable-model-invocation: true`. Rules with `alwaysApply: true` or explicit `globs` are left as-is.

## Subagents (`agents/<name>.md`)

One markdown file per agent under the plugin's `agents/` directory. The body is the subagent's instruction prompt; YAML frontmatter registers it:

```yaml
---
name: my-plugin-agent          # Task `subagent_type` / slash identity
description: What it does and when to delegate to it.   # keep short — used for discovery/auto-delegation
model: inherit                 # optional — pin a slug (full bracket syntax ok), or `inherit` / omit to follow the parent
readonly: false                # optional — true|false
is_background: false           # optional — true|false
---
```

- **Plugin path only here.** In a plugin, agents live at `agents/<name>.md` next to `commands/`, `skills/`, and `hooks/`. They are auto-discovered with the rest of the plugin. (For project and user agents, see `working-with-grok-subagents`.)
- **Always load** (tested), even when the third-party setting is **off**, unlike plugin commands and hooks. They still appear in the `/` menu and as Task `subagent_type` values when the plugin is loaded.
- **`name` is the identity.** It becomes the Task tool `subagent_type` enum value and the slash-menu handle. Keep it stable; renaming breaks callers that hard-code the old type.
- **Keep `description` short.** Like skills/commands, descriptions are scanned for delegation matching — pad them and you burn context without helping discovery.
- **`model` (optional):** pin a concrete model (flat slug or full `id[param=…]` syntax), or use `inherit` / omit so the subagent follows the parent (Task spawn overrides and allow-list limits — see `working-with-grok-subagents`).
- **`readonly` / `is_background` (optional):** booleans (`true` \| `false`).
- **Body = isolated prompt.** The subagent runs in its own context; it receives the caller's Task `prompt` plus this file's body (frontmatter stripped). Write it as a self-contained role: what the caller will pass, what to read/write, what to return, and what **not** to do (for example, don't spawn further subagents: a subagent launched by another subagent can't).
- **No command macros.** Same as skills — no `$ARGUMENTS` / `$1` substitution in agent files. The caller puts operands in the Task `prompt`.
- **Edits auto-reload** with the rest of the plugin (body/frontmatter changes). A **brand-new** agent file may not appear in the Task enum until a later turn after the app rediscovers it — don't assume same-turn spawn after creating the file.
- **Hooks that touch subagents:** `subagentStart` / `subagentStop` (see Hooks). Matchers filter on subagent type.
- Official overview: [Subagents](https://docs.grok.com/build/agents-window/subagents).

## Hooks (`hooks/hooks.json`)

Scripts that observe/gate/extend the agent loop, exchanging JSON over stdin/stdout. **Use the desktop app's native format** — flat, `version: 1`, **camelCase** event keys, each an array of `{ command }`:

```json
{
  "version": 1,
  "hooks": {
    "stop": [ { "command": "${CURSOR_PLUGIN_ROOT}/hooks/on-stop.sh" } ],
    "preToolUse": [ { "command": "${CURSOR_PLUGIN_ROOT}/hooks/guard.sh", "matcher": "Shell" } ]
  }
}
```

- **Do NOT use the Claude Code format in `hooks/hooks.json`** (tested). The nested PascalCase shape (`{hooks:{Stop:[{matcher,hooks:[{type,command}]}]}}`) is a separate compatibility path; in a native plugin it only partially registers (typically only `stop` fires). The native flat camelCase format registers all events.
- **Per-hook options**: `command` (required), `type` (`"command"` default | `"prompt"`), `timeout` (s), `matcher` (regular expression), `failClosed` (block on hook failure), `loop_limit` (for `stop`/`subagentStop` follow-ups; default 5, `null` for no limit).
- **Exit codes**: `0` = ok (use stdout JSON); `2` = block (= `permission:"deny"`); other = fail-open unless `failClosed:true`.
- **Malformed output blocks.** For the events that return a permission, invalid JSON or a reply that doesn't match the schema blocks the action, even without `failClosed`. Print nothing but the JSON reply to stdout, and send logs to stderr.
- **Reload**: the app watches `hooks.json` and reloads on save; if a hook still doesn't register, restart the app. A newly-added event may only fire on the next turn; `sessionStart` only fires for a brand-new chat.
- **Debug**: **Customize** → **Hooks** tab + the **Hooks** output channel.

### Environment & working directory (critical)

Plugin hook scripts receive these env vars:

| Variable | Meaning | When set |
|---|---|---|
| `CURSOR_PROJECT_DIR` | workspace root; **use this for the project** | Always |
| `CURSOR_PLUGIN_ROOT` | plugin install folder; **use this for plugin files**, in the `command` string and in the script | Plugin hooks |
| `CLAUDE_PROJECT_DIR` | alias of the project folder | Always |
| `CLAUDE_PLUGIN_ROOT` | alias of the plugin folder (tested; not documented for hooks) | Plugin hooks |
| `CURSOR_CODE_REMOTE` | `"true"` | Remote workspaces |
| `CURSOR_VERSION`, `CURSOR_USER_EMAIL`, `CURSOR_TRANSCRIPT_PATH` | session metadata | `CURSOR_VERSION` always; the others when available |

- **Never derive paths from `pwd`.** The working directory depends on where the hook is defined, and even on the event:

  | Hook source | Working directory |
  |---|---|
  | Plugin | the plugin folder, except `stop` and `subagentStop`, which run from the workspace root |
  | Project (`.cursor/hooks.json`) | the project root |
  | User (`~/.cursor/hooks.json`) | `~/.cursor/` |

  A relative path such as `./hooks/on-stop.sh` therefore fails in a plugin's `stop` hook. Use `${CURSOR_PLUGIN_ROOT}` and `CURSOR_PROJECT_DIR`.
- **Never write into the plugin dir** from a hook: the app may watch it and reload (churn). Write to the project (`CURSOR_PROJECT_DIR`) or a temp/state dir.

### Hook-event map

Names below are the exact camelCase keys; the reported `hook_event_name` equals the key (no mapping). Full per-event input/output schemas: [references/hook-events.md](references/hook-events.md).

| Event | Fires when | Notes / output |
|---|---|---|
| `workspaceOpen` | workspace opens + on folder change — **outside any session** (`conversation_id` absent) | can return `pluginPaths` to load plugins live |
| `sessionStart` | a **new chat** (composer conversation) is created — **NOT** on window reload/restart | fire-and-forget; `additional_context` → conversation context (tested); `env` → **later hooks only, NOT the agent's Shell tool** (tested) |
| `sessionEnd` | a chat ends/closes | fire-and-forget; `reason` |
| `beforeSubmitPrompt` | user sends a message | can block (`continue:false`) |
| `preToolUse` | before any tool (filter via `matcher`: `Shell`/`Read`/`Write`/`Grep`/`Delete`/`Task`/`MCP:<t>`) | `permission` allow/deny (`ask` is accepted but not enforced), `updated_input` |
| `postToolUse` | after a tool succeeds | `additional_context`; MCP: `updated_mcp_tool_output` |
| `postToolUseFailure` | tool fails/times out/denied | `additional_context` |
| `beforeShellExecution` | before a shell command (matcher = command text) | `permission`; set `failClosed` for security |
| `afterShellExecution` | after a shell command | observational (`output`, `duration`) |
| `beforeMCPExecution` | before an MCP tool call | `permission`; identify the server by `mcp_server_name`, not by `command` |
| `afterMCPExecution` | after an MCP tool call | observational (`result_json`, `duration`) |
| `beforeReadFile` | before the agent reads a file | `permission` deny to block |
| `afterFileEdit` | after the agent edits a file | observational (`file_path`, `edits`) |
| `subagentStart` | before a Task subagent (matcher = subagent type) | `permission` allow/deny (`ask` counts as deny) |
| `subagentStop` | a Task subagent finishes | `followup_message` (loop; only after `status: "completed"`) |
| `preCompact` | before context compaction | `user_message`; cannot block |
| `afterAgentResponse` | after an assistant message | observational (`text`) |
| `afterAgentThought` | after a thinking block | observational (`text`) |
| `stop` | the agent loop ends | `followup_message` (auto-continue; `loop_limit`) |
| `beforeTabFileRead` / `afterTabFileEdit` | Tab (inline completion) file access/edit | Tab-only surface |

**Key behavioral facts:**
- **Reload/restart fires no agent hook** — the session resumes; only `workspaceOpen` fires on reopen/folder-change.
- `sessionStart` is the only per-chat startup hook, and it's **per new conversation**, not per window.
- Hooks defined at `.cursor/hooks.json` (project) and `~/.cursor/hooks.json` (user) use the same native schema; plugin hooks live in the plugin's `hooks/hooks.json`. All matching sources run; precedence Enterprise → Team → Project → User.

### Bootstrap pattern: capturing the plugin path

Commands and skills can't reliably resolve their own install dir, so the robust way to record `$<PLUGIN>_DIR` for a project is a **hook** that self-locates and writes into the project:

- A `workspaceOpen` (no session needed) or `sessionStart` hook reads `CURSOR_PLUGIN_ROOT` (plugin) + `CURSOR_PROJECT_DIR` (project) and **writes the plugin path into a project state file** the commands then read. Prefer `workspaceOpen` for a once-per-open bootstrap.
- **Do not expect to expose the path as a shell `$VAR` via `sessionStart` `env`.** Tested: that `env` reaches only *subsequent hooks*, never the agent's Shell tool (a `Shell` command sees the var **unset**). To put the value in front of the model, use `sessionStart` `additional_context` (tested: it does reach the conversation), but that costs context on **every** new chat regardless of whether the plugin is used; persisting to a state file (read on demand) is leaner.

## Terminal agent (`grok`)

`grok` ships guides that match the installed version. Read the relevant one before writing for it: `08-skills.md`, `09-plugins.md`, `10-hooks.md`, or `16-subagents.md`, in `~/.grok/docs/user-guide/`. The facts below come from those guides and from `grok inspect`, in version 1.0.112; 2.x may differ. Online: [skills and plugins](https://docs.grok.com/build/features/skills-plugins-marketplaces), [hooks](https://docs.grok.com/build/features/hooks).

| | Desktop app | `grok` |
|---|---|---|
| Local plugin folder | `~/.cursor/plugins/local/` | `.grok/plugins/`, `~/.grok/plugins/` |
| Manifest | `.cursor-plugin/plugin.json` | optional; folders are discovered without one |
| After copying a plugin | reload the window | enable it: plugins are **off** until listed in `[plugins] enabled` in `~/.grok/config.toml`. Project plugins also need trust |
| MCP file in a plugin | `mcp.json` | `.mcp.json` |
| Plugin folder variable | `CURSOR_PLUGIN_ROOT` | `GROK_PLUGIN_ROOT`, and `GROK_PLUGIN_DATA` for files the plugin writes |
| Hook format | flat, camelCase, `"version": 1` | nested, PascalCase, as in Claude Code |
| Malformed hook reply | blocks the action | allows it, unless `failClosed` is set |
| Default hook timeout | not documented | 5 s for most events, 600 s for `PostToolUse`, `Stop`, and `SubagentStop` |

- **One plugin folder can serve both surfaces** for skills, commands, and subagents: `grok` loaded them from a folder that has only `.cursor-plugin/plugin.json`. Install a copy in each surface's own folder; `grok` does not look in `~/.cursor/plugins/`. Hooks can't be shared: both surfaces read `hooks/hooks.json`, in different formats, so each copy needs its own. MCP servers go in `mcp.json` for one and `.mcp.json` for the other.
- **Arguments count from 0.** `grok` fills placeholders in skills, and loads commands as skills. There, `$0` is the first word. In desktop commands the first word is `$1`. `$ARGUMENTS` means the same in both, so prefer it, or prose, in a command that both surfaces load.
- **Desktop hooks mostly don't carry over.** `grok` reads `.cursor/hooks.json`, but in 1.0.112 entries in the desktop app's flat format run only with `[features] cursor_hook_entries` on, which is off by default. Write a native `grok` hook instead of relying on this.
- **Check what loaded** with `grok inspect`. It lists every plugin, skill, agent, and hook with its source, without starting a session.

## Choosing the right feature

| Need | Use |
|---|---|
| `$ARGUMENTS`/`$1` macros in the desktop app, `argument-hint`, always-manual | **Command** |
| Auto-invoke from context, or self-contained relative assets | **Skill** (omit `disable-model-invocation`) |
| Slash entry that's manual-only like a command but folder-structured | **Skill** with `disable-model-invocation: true` |
| Specialized delegated worker with its own prompt / Task `subagent_type` | **Subagent** (`agents/<name>.md`) |
| Observe / gate / extend the agent loop, or capture plugin/project paths | **Hook** (native format) |

## Local dev checklist (desktop app)

1. Check that "Include Third-Party Plugins, Skills, and Other Configs" is on.
2. Put the plugin under `~/.cursor/plugins/local/<name>/` (or rsync-mirror a repo there).
3. Reload the window after adding the plugin, and whenever an edit has no effect; for hooks, save and (if needed) restart; `sessionStart` needs a new chat.
4. Verify: commands/skills in the `/` menu; subagents in the Task picker; hooks in Customize → Hooks.
