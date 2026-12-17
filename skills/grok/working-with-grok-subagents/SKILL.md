---
name: working-with-grok-subagents
description: How Grok Build (formerly Cursor) finds subagents, resolves their models, and spawns them, in the desktop app and in the terminal agent. Use when developing subagents (.cursor/agents, .grok/agents, plugin agents) or when writing prompts, skills, or commands that spawn them.
---

# Working with Grok Build subagents

Load this skill when writing a subagent definition or a parent prompt that spawns one. It covers **model selection** and spawn gotchas, not plugin packaging (see `grok-plugin-development` for a plugin's `agents/` folder).

## Two surfaces, two sets of rules

Cursor was renamed Grok Build. The product now has two surfaces that handle subagents differently. Find out which one you are on, or writing for, before applying anything below:

| | Desktop app (formerly the Cursor editor) | Terminal agent (`grok`) |
|---|---|---|
| Spawn tool | `Task` | `spawn_subagent` |
| Own agent folders | `.cursor/agents/`, `~/.cursor/agents/` | `.grok/agents/`, `~/.grok/agents/` |
| Built-in types | Explore, Browser | `general-purpose`, `explore`, `plan` |
| Sections that apply | All, except "Terminal agent" | "Terminal agent" |

The former Cursor CLI (`cursor-agent`) follows the desktop rules, but doesn't read subagents from the home folder.

**Where the claims come from.** Results marked "tested" were obtained in Cursor, before the rename. Grok Build's documentation still describes the same files, fields, and Task tool, but the tests were not repeated after the rename. If a result matters to your work, check it with a small probe agent. Official documentation: [desktop app](https://docs.grok.com/build/agents-window/subagents), [terminal agent](https://docs.grok.com/build/features/subagents).

## Where subagents live (desktop app)

| Location | Scope |
|---|---|
| `<workspace>/.cursor/agents/<name>.md` | Project (workspace root only; not recursive) |
| `~/.cursor/agents/<name>.md` | User / global |
| `.claude/agents/`, `~/.claude/agents/` | Also read, for compatibility |
| `.grok/agents/`, `~/.grok/agents/` | Also read, while **Include Third-Party Plugins, Skills, and Other Configs** is on |
| `<plugin>/agents/<name>.md` | Bundled with a plugin |

When names conflict, a project agent wins over a user agent, and `.cursor/` wins over `.claude/` and `.grok/`.

**To serve both surfaces with one file**, use `.grok/agents/` or `.claude/agents/`: both surfaces read them, while `grok` does not read `.cursor/agents/`.

Each top-level `.md` file is one agent. Frontmatter:

```yaml
---
name: my-agent                 # Task `subagent_type`
description: When to use it.   # keep short
model: inherit                 # optional; see Model selection
readonly: false                # optional: true|false
is_background: false           # optional: true|false
---
```

| Field | Notes |
|---|---|
| `name` | Task `subagent_type` / slash identity. Derived from the file name if omitted; set it, so that renaming the file doesn't break callers |
| `description` | Used to decide when to delegate. Optional, but without it the agent has nothing to match on. Keep it short |
| `model` | Pin a model (full bracket syntax allowed) or `inherit`, the default |
| `readonly` | `true`: no file edits and no shell commands that change state |
| `is_background` | `true`: runs without blocking the parent |

The markdown **body** (frontmatter stripped) is the subagent's instruction prompt.

## Discovery lag

Tested: a **newly created** agent file is often **missing** from the Task tool's `subagent_type` enum on the **same turn** it was written. Spawn fails with an invalid-enum error. Retry on a **later turn** after the app rediscovers agents. Editing an already-registered agent's body typically hot-reloads; **adding** a new name needs rediscovery.

## Model selection: Task argument vs frontmatter (desktop app)

**Two different surfaces, different syntax:**

| Surface | What you can pass |
|---|---|
| Task tool `model` argument | Only a **small allow-list of flat slugs** (non-empty). The validation error lists the current set. Empty string is rejected. **No** square-bracket parameter syntax. |
| Agent frontmatter `model` | **Full model selection syntax**, including `inherit` and bracketed forms like `claude-opus-5[effort=high,context=300k]`. |

So: if you need thinking/effort/context/fast knobs (or any model the Task enum cannot express), put it on the agent's **frontmatter** `model`, spawn with **no** Task `model` arg, and let the pin apply. Task `model` cannot carry that syntax.

### Resolution (tested)

Tested (pin = agent YAML `model: <slug-or-bracket-form>`; unpinned = no `model` field in frontmatter):

| Agent frontmatter | Task spawn `model` | What actually runs |
|---|---|---|
| pinned | **omitted** | **the pin**, not the parent chat model |
| pinned | `"inherit"` | **the pin**, not the parent chat model |
| pinned | explicit allow-listed slug | **the spawn slug** (override wins) |
| unpinned (no `model` field) | **omitted** | **parent** chat model |
| unpinned | `"inherit"` | **parent** chat model |
| unpinned | explicit allow-listed slug | **the spawn slug** |
| any | `""` (empty string) | **rejected**: Task validation error; subagent never starts |

Even a correct pin is replaced by a compatible model when a team admin blocked the model, the plan doesn't include it, or a legacy request-based plan needs Max Mode for it. The subagent's task card shows the model that ran.

### Implications for authors

1. **Omit Task `model` when you want inheritance or a frontmatter pin.** Do not pass `model: ""`.
2. **`"inherit"` as a Task arg ≠ "always use the parent".** With an unpinned agent it matches the parent. With a **pinned** agent it still resolved to the **pin** in testing, the same as omitting the arg.
3. **Frontmatter pin beats parent.** If the agent YAML pins a model, omitting Task `model` (or passing `"inherit"`) does **not** cascade the user's chat model.
4. **Explicit Task slug always wins** over a frontmatter pin when you need a one-off override, but only with an allow-listed flat slug.
5. Task help text that says "if omitted, uses the parent model" is only accurate for **unpinned** agents.

### Product pattern: inherit the user's model

- Agent frontmatter: **`model: inherit`** (or omit `model`)
- Parent spawn: **no `model` argument** on Task
- Never bake a concrete model into product-runtime agent frontmatter unless you intentionally want that pin

### Product pattern: force a fixed / parameterized model

- Agent frontmatter: `model: <flat-or-bracket-form>` (use brackets here when you need parameters)
- Parent spawn: omit Task `model`
- Only pass Task `model: <allow-listed-flat-slug>` when you deliberately override the pin

## Frontmatter model syntax

`inherit` follows the parent, unless Task passes a `model`.

A model ID alone selects the model with its default settings. Square brackets set options as `id=value` pairs separated by commas:

| Example | Meaning |
|---|---|
| `composer-2.5` | The model's default variant (the fast one) |
| `composer-2.5[]` | Empty brackets: the standard variant instead of the fast one |
| `claude-opus-5[effort=high]` | Sets the reasoning effort |
| `claude-opus-5[effort=high,context=300k]` | Combines options |

Options differ from model to model, and model IDs change often. Take both from the [models reference](https://docs.grok.com/build/agents-window/models-and-pricing), not from memory. Bracket forms belong in the **frontmatter** `model` only; Task `model` accepts only its flat allow-list.

## How a subagent learns its model

Two different facts; only one is injected automatically.

### Effective (running) model: yes, it is injected

Tested: the app puts the **model the subagent is actually executing as** into the subagent's own developer / system / communication instructions (for example "powered by Gemini 3.6 Flash" or "You are Composer…"). The subagent can read that from its session context with **no tools**. Display names vary by family; they are not always the Task allow-list slug.

Instruct the subagent (in its agent body or in the Task `prompt`) to report that identity when you need it, for example for model-aware behavior or diagnostics.

### Task `model` argument: not visible unless you pass it in the prompt

The value the **parent** passed to Task's `model` parameter (omitted, `"inherit"`, or a slug) is **not** exposed as separate metadata to the subagent. Neither is the agent's YAML frontmatter `model` field. Tested: when Task was called with `model: "gpt-5.6-luna-medium"` or `model: "inherit"`, the child could see only its running identity, and reported `TASK_MODEL_SPECIFIED: NOT_VISIBLE` / `FRONTMATTER_MODEL: NOT_VISIBLE`.

If the child must know what was **requested** on the Task call (especially when that can differ from what it runs, for example Task `"inherit"` while frontmatter pins another model), the **parent must include that value in the Task `prompt`** (or bake the expectation into the agent body). Do not assume the subagent can recover the Task arg from system context.

| Fact | Visible to subagent? |
|---|---|
| Effective / running model | **Yes**: developer/system/communication identity |
| Task `model` arg as specified | **No**: put it in the Task `prompt` if needed |
| Agent frontmatter `model` | **No**: same; prompt or agent body must say if it matters |

## Resume (desktop app)

Do not pass `model` when `resume` is set; resume keeps the subagent's existing model.

## Nesting

The main agent and the subagents it launches can launch subagents; a subagent launched by another subagent can't (desktop app 2.5 and later). The child also needs access to the Task tool in the current mode, and hooks can block it.

## Terminal agent (`grok`)

`grok` ships its own guide, which matches the installed version: read `~/.grok/docs/user-guide/16-subagents.md` before relying on details. The facts below come from that guide and from `grok inspect`, in version 1.0.112; 2.x may differ.

- **Folders:** `.grok/agents/`, `~/.grok/agents/`, `.claude/agents/`, and `~/.claude/agents/`. `.cursor/agents/` is **not** read. Plugin agents appear as `<plugin>:<agent>`.
- **Check discovery** with `grok inspect`. It lists every agent and where it comes from, without starting a session.
- **Spawning:** `spawn_subagent` takes `prompt`, `description`, and optionally `subagent_type`, `model`, `run_in_background` (default `true`), `isolation` (`none` or `worktree`), `resume_from`, and `cwd`.
- **Model:** a subagent inherits the parent's model unless something overrides it. `[subagents.models]` in `~/.grok/config.toml` sets a model per agent type. The `model` argument lists the models it accepts, and is hidden when `subagent_model_inheritance` is on and every available model is an xAI model; a spawn that still names one then fails.
- **Do not assume** that the Task results above (pins, `"inherit"`, bracket syntax, empty string) hold here. They were not tested with `grok`.
- **Results:** a background subagent's result is read with `get_command_or_subagent_output`.
- **Nesting:** limited by `[subagents] max_depth`; the default depends on how `grok` runs.

## Checklist for parent prompts that spawn subagents

- [ ] The prompt names the right tool for the surface: `Task` (desktop app) or `spawn_subagent` (`grok`)
- [ ] The agent file is in a folder that surface reads

For the desktop app:

- [ ] `subagent_type` matches the agent's frontmatter `name` exactly
- [ ] New agents: expect possible same-turn discovery miss; retry next turn
- [ ] Omit Task `model` unless intentionally overriding with an allow-listed flat slug; never pass `""`
- [ ] Parameterized models (brackets) go on frontmatter `model`, not on Task
- [ ] If the product needs the user's model, ensure the agent is unpinned / `model: inherit` and spawn without Task `model`
- [ ] If the child must know the Task `model` arg (not just what it is running as), include that value in the Task `prompt`
- [ ] Put all task operands in the Task `prompt` (no `$1` / `$ARGUMENTS` macros in agent files)
