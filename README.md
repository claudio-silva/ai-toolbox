# ai-toolbox

A hand-picked set of skills and MCP servers that make AI coding agents more capable, more economical and more reliable. Works with **Claude Code, Codex, Devin, Antigravity, and Grok Build**.

Every tool here exists because I needed it in real work. Each one is small, focused and installs with a single command.

## What you get

- **Creative and media work.** Generate and edit images, remove backgrounds and drive design apps, all from the conversation.
- **Browser automation.** Give your agent a real browser to use websites, to test your app end to end, or to inspect and debug live pages.
- **Multi-agent work and cost control.** Delegate to subagents and remote machines, and keep each task on the cheapest model that can handle it.
- **Shared machines.** Let several agents work on one machine without their test suites and builds getting in each other's way.
- **Prompt engineering.** Building and optimizing prompts and skills for agents and subagents.
- **Documentation quality.** Write and revise technical documentation with precise terminology, controlled density, and meaning-preserving edits.
- **Platform know-how.** Tested guides to the parts of agent platforms the official docs leave vague or wrong.
- **Toolbox management.** Turn your own hand-made skills into versioned tools that install and update like the rest.

## Quick start

### Installation with aitools

This toolbox is designed to work seamlessly with my `aitools` manager, which manages skills and MCP servers for the most popular agents (Claude Code, Codex, Devin, Antigravity, and Grok Build).

You only need to install [`aitools`](https://github.com/claudio-silva/aitools) (macOS, Linux, or Windows through WSL2) once; the CLI tool manager will be available thereafter:

```sh
curl -fsSL https://raw.githubusercontent.com/claudio-silva/aitools/main/install.sh | sh
```

Then point it at this toolbox and pick what you want:

```sh
aitools use @gh/claudio-silva/ai-toolbox     # make this toolbox your default source
aitools list                                 # browse everything
aitools install imagen                       # install one tool
aitools install --all                        # or install everything
aitools install removebg-cli -p codex        # install for a single platform
```

Day to day: `aitools update` brings installed tools up to date, `aitools installed` shows what you have, and `aitools about <tool>` explains any one of them.

### Installation with Vercel's "Skills"

Prefer not to install my manager? You can also use the popular [`npx skills`](https://github.com/vercel-labs/skills) CLI:

```sh
npx skills add claudio-silva/ai-toolbox --list
npx skills add claudio-silva/ai-toolbox --skill lite-chrome-automation
```

**It has some limitations, though:** it ignores platform limits (choose your agent with `-a`), and it can't install MCP servers. Two Codex skills, `auto-routing` and `codex-remote`, set up their agent roles on first use and ask you to restart Codex.

---

## MCP SERVERS

---

### imagen: image generation and editing for your agent

[`imagen`](mcp/imagen/) is an MCP server that gives your agent access to OpenAI's **GPT Image 2.6**. It is a single small binary with nothing else to install, and it needs only an `OPENAI_API_KEY`.

GPT Image 2.6 brings capabilities `imagen` exposes in full:

- **Two models for two jobs.** `sunburst` for detail, text accuracy and precise edits; `flare` when speed matters more. Both cost the same, and the built-in guide teaches your agent to pick well and never quietly downgrade production work.
- **Animated GIFs.** Ask for a looping animation, with control over frame count and speed.
- **SVG output.** Generate logos, icons and flat illustrations as real vector files, with transparent backgrounds.
- **Markup-guided edits.** Circle the part of an image you want changed and say what to do; no mask painting needed.
- **Quality and complexity as separate dials.** Tune how much detail is rendered independently of how much the model plans, up to `max` quality.
- **Reference images.** Upload a brand asset or subject once and reuse it across many edits, with up to 16 inputs per edit.
- **Flexible output.** Custom sizes up to 3840 pixels per edge, transparent backgrounds, PNG, JPEG, WebP, GIF and SVG.
- **Fail-free mistakes.** Invalid parameter combinations are rejected before the call, so they are never billed.

```sh
aitools install imagen
```

Details and parameters are in the [imagen README](mcp/imagen/README.md).

### heavy-job-queue: one queue for the heavy jobs of all your agents

[`heavy-job-queue`](mcp/heavy-job-queue/) is an MCP server for machines where several agents work at once. Agents submit whole test suites, browser tests, and large builds to one queue, which runs them in turn instead of all at the same time. It is a single file that needs only Node.

- **Nothing to add to your projects.** The server's instructions define what to queue and what to run directly.
- **Agents do not have to poll.** Paseo agents are notified when their job ends; others wait in a single call.
- **Fair between projects**, with a configurable number of simultaneous jobs and named resources, such as a port, that only one job can use at a time.
- **Accurate results.** Each one records the commit tested, and an interrupted job is reported as such.
- **Also a command line**, for scripts and people.

```sh
aitools install heavy-job-queue
```

Usage, settings, and permissions are in the [heavy-job-queue README](mcp/heavy-job-queue/README.md).

---

### virtual-web-user: a real browser for your agent

[`virtual-web-user`](mcp/virtual-web-user/) is an MCP server that lets your agent operate a real Google Chrome through mouse and keyboard input. It needs Node.js and Chrome, and opens only the sites that you allow.

- **Several steps in one call.** Open a page, fill in a form, submit it, and check the result, with compact outlines instead of HTML.
- **Verified results.** Each action can state what should happen, and a run stops at the first step that fails, with the reason.
- **One browser for all your agents.** They share a dedicated Chrome, separate from yours, through a queue.
- **You can take over.** Pause the agents, sign in or complete a verification yourself, and hand the browser back.
- **Local or remote.** Run the browser on another machine, with a key and a list of sites for each client.

```sh
aitools install virtual-web-user
```

Configuration, data handling, and limitations are in the [virtual-web-user README](mcp/virtual-web-user/README.md).

---

## SKILLS

---

Names link to each skill's own page. "All" means Claude Code, Codex, Devin, Antigravity, and Grok Build.

### Managing your toolbox

| Skill | Platforms | What it does for you |
| --- | --- | --- |
| [save-skill](skills/save-skill/) | all | Turns hand-written skills, AGENTS.md sections, or durable conversation instructions into versioned, installable parts of your toolbox |

### Browser and design

| Skill | Platforms | What it does for you |
| --- | --- | --- |
| [cua-browser-automation](skills/cua-browser-automation/) | all | Real-browser end-to-end testing: snapshot, act, verify, with parallel sessions and saved evidence |
| [lite-chrome-automation](skills/lite-chrome-automation/) | all | Lightweight control of a dedicated Chrome: run JavaScript in the page, set cookies, take screenshots, debug extensions |
| [affinity-sdk](skills/affinity-sdk/) | all | A tested playbook for driving the official Affinity by Canva MCP |
| [removebg-cli](skills/removebg-cli/) | all | Background removal through remove.bg, with credit-saving defaults and a validation check on every result |

### Cost-aware delegation (Codex)

| Skill | Platforms | What it does for you |
| --- | --- | --- |
| [auto-routing](skills/codex/auto-routing/) | codex | Sends each piece of work to the cheapest suitable worker role; ships nine ready-made roles |
| [codex-remote](skills/codex/codex-remote/) | codex | Hand bounded tasks to Codex on your SSH servers, with durable job IDs you can check later |
| [who-am-i](skills/codex/who-am-i/) | codex | Reports the model, effort and thread the agent is really running on, from local evidence |

### Documentation and writing

| Skill | Platforms | What it does for you |
| --- | --- | --- |
| [documentation-writing](skills/documentation-writing/) | all | Writes and revises technical documentation with precise terminology, controlled density, and meaning-preserving edits |

### Prompts and agent building

| Skill | Platforms | What it does for you |
| --- | --- | --- |
| [managing-project-invariants](skills/managing-project-invariants/) | all | Keeps old design decisions from becoming accidental permanent constraints, while preserving true project invariants |
| [project-memory](skills/project-memory/) | all | Keeps project memory in the repository as a live, pruned decision tracker instead of private agent memories |
| [ultracompact-prompt](skills/claude-code/ultracompact-prompt/) | claude-code | Shrinks a rules-style prompt to the fewest words that behave the same, verified with scored A/B runs |
| [working-with-codex-subagents](skills/codex/working-with-codex-subagents/) | codex | How Codex subagents are discovered, spawned and assigned models, verified rather than guessed |
| [working-with-grok-subagents](skills/grok/working-with-grok-subagents/) | grok | The same for Grok Build (formerly Cursor): where subagents live and which model they run on, in the desktop app and the terminal |
| [grok-plugin-development](skills/grok/grok-plugin-development/) | grok | Build Grok Build plugins (commands, skills, subagents, hooks) with the undocumented gotchas included |

## Make it your own

This repository doubles as a template. [`aitools`](https://github.com/claudio-silva/aitools) can use any repository laid out this way as a toolbox, so you can fork it, or start your own and use `save-skill` to grow it. The conventions are in [CONTRIBUTING.md](CONTRIBUTING.md), and the file format is specified in [aitools/ABOUT.md](https://github.com/claudio-silva/aitools/blob/main/ABOUT.md).

## Contributing

This is my personal collection, so I'm not expecting anyone to contribute new tools. But pull requests that improve what is already here are welcome:

- fixes for bugs or outdated instructions in a skill or in an MCP server;
- corrections where a skill's guidance no longer matches how an agent platform behaves;
- clearer documentation.

If you're planning something larger, open an issue first so we can agree on it. For a tool of your own, a fork is the right home. See [CONTRIBUTING.md](CONTRIBUTING.md) for how a tool is structured.

## Author and license

Created and maintained by **Cláudio Silva** ([@claudio-silva](https://github.com/claudio-silva)).

Copyright © 2026 Cláudio Silva. Licensed under the [Apache License 2.0](LICENSE). Some tools carry their own copy of the license, so they can be used on their own.
