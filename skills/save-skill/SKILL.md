---
name: save-skill
description: Publish or convert agent instructions into a versioned skill in the user's toolbox repository, then reinstall it through aitools as a managed install. Use when the user asks to save, publish, version, or make a hand-written skill managed, or to turn instructions from AGENTS.md or the conversation into a reusable skill.
---

# Save a skill to the toolbox

Put reusable agent instructions under version control in the user's toolbox repository, then install them through `aitools` so they are shareable and maintained rather than managed by hand.

The source may be an existing hand-made skill directory, a section of a global or project-local `AGENTS.md`, or instructions written in the current conversation. The result is a managed skill: `aitools` shows it as ◉ rather than ◎.

## Inputs

The user may provide any of these sources:

| Source | Input needed |
| --- | --- |
| Existing skill | The skill name, or a path to its directory |
| Instructions file | The `AGENTS.md` path and the section heading |
| Conversation | The instructions to preserve, or a reference to the message that contains them |

If the user names a skill, section, or instruction that was just created or discussed in this session, use that one without asking. Ask when the source, target skill name, activation conditions, or intended install scope remain ambiguous.

## Procedure

### 1. Resolve and extract the source

#### Existing skill directory

When only a name is given, look for `<name>` in the user-level skills directories of the supported platforms:

| Platform | User-level skills directory |
| --- | --- |
| Claude Code | `~/.claude/skills/` |
| Codex | `${CODEX_HOME:-~/.codex}/skills/` |
| Devin | `~/.config/devin/skills/` |
| Antigravity | `~/.gemini/config/skills/` |
| Grok Build | `${GROK_HOME:-~/.grok}/skills/`, or `~/.cursor/skills/` for the desktop app (formerly Cursor) |
| Shared by several agents | `~/.agents/skills/` |

Also consider a project-local path when the skill was created for the current project: `.claude/skills/`, `.agents/skills/`, `.grok/skills/`, `.cursor/skills/`, or `.devin/skills/`. If several directories match, or none does, ask the user which skill to save.

#### `AGENTS.md` section

Resolve the file path first. A global file may live under a provider directory, while a project-local file is the `AGENTS.md` at the project root. Resolve symlinks and treat the canonical target as the source. When several provider files link to the same canonical file, edit that target once; when they are separate copies, ask which copies the conversion applies to before editing any of them.

Extract the exact Markdown section. A section starts at the selected heading and ends immediately before the next heading of the same or higher level; nested subsections belong to the extraction. Preserve the text exactly while authoring the skill. Do not remove it from the source yet.

#### Conversation instructions

Identify the exact instructions the user wants to preserve, including clarifications and constraints already given in the conversation. Exclude one-off task details, transient file paths, secrets, and other information that is not meant to become reusable behavior. If the instructions only make sense for the current task, ask whether the user really intends to create a reusable skill.

### 2. Decide suitability, scope, and activation

The target skill's `description` frontmatter is its activation clause. Write one sentence or a compact sequence of clauses that states what the skill does and when to use it, usually in the form `<capability>. Use when <conditions>`. Use concrete artifacts, actions, and contexts that should trigger the skill; do not write vague activation text such as "use when needed" or "use for everything".

Derive the activation conditions from the user's intent, not from where the instructions happened to be stored:

- **Global `AGENTS.md`:** the source was loaded for every task, but that does not mean the skill should activate for every task. Look for the conditional situations the instructions are meant to govern. If no narrower trigger exists and the instructions must apply to every task, the section is a poor candidate for a skill: recommend keeping it in the global `AGENTS.md`, and continue only if the user explicitly confirms after hearing that recommendation.
- **Project-local `AGENTS.md`:** the source was loaded for every task in that project. Decide whether the instructions are project-specific or generally reusable. Preserve project scope with a project-local managed install unless the user clearly intends a global skill. If they must apply to every task in the project, recommend keeping them in the project's `AGENTS.md` instead.
- **Conversation instructions:** infer recurrence and scope from words such as "when", "whenever", "for", "always", and "in this project". Ask when the intended recurrence or scope is unclear.

Choose a user-level install for a general skill. Choose a project-local install for instructions that only apply to one project.

### 3. Resolve the toolbox

```sh
aitools use          # prints the default source
```

A local path means edits and `git push` happen in that clone, and `aitools pull` is a `git pull` there. A remote `@gh/owner/repo` means you must find the working clone (usually `~/My-GitHub-Projects/<repo>`) and push there first; installing from a stale snapshot silently ships the old version.

Read that repository's `CONTRIBUTING.md` before writing anything. The conventions below were true at the time of writing; the file is authoritative.

### 4. Author or validate the skill

For an existing skill, validate what is already present. For a conversion, choose a lowercase hyphenated name based on the behavior rather than the source, then write a new `SKILL.md`:

- Preserve the meaning, technical semantics, normative force, and deliberate design decisions of the source instructions.
- Turn the extracted material into a self-contained skill prompt. Keep or adapt useful headings and lists, but remove source-specific scaffolding that no longer applies.
- For conversation instructions, organise durable rules clearly instead of copying the conversation verbatim.
- Put the activation clause in the frontmatter `description`; do not rely on the skill body for discovery.

Validate the result:

- `SKILL.md` exists, with frontmatter `name` and `description`.
- `name` is lowercase letters, digits and hyphens, and matches the directory name.
- Quote any `description` containing `: `; strict YAML parsers skip the skill otherwise.
- The activation clause is specific enough to load the skill under the intended conditions and narrow enough not to load it for unrelated work.

### 5. Choose the repository location

Read the placement rules from the repository's `CONTRIBUTING.md`: which directory a skill goes in depends on how many platforms it serves, and whether `aitools.json` is required. Follow that file, not memory.

Platforms are `claude-code`, `codex`, `devin`, `agy` (Antigravity), and `grok` (Grok Build, formerly Cursor). Never nest deeper than `skills/<platform>/<name>/`.

Treat a skill as limited to one or some platforms when it depends on client-specific behavior: a frontmatter field whose semantics matter, client-specific subagent spawning, agent `.toml` roles, `.cursor/agents` or `.grok/agents` files, or install locations and commands only that client provides. When in doubt, ask the user rather than guessing wide.

### 6. Copy and document

Copy `SKILL.md` and every supporting file, or write the converted `SKILL.md` and its supporting files. Then add:

- **`aitools.json`**: only when needed for platform limits or install behavior (`exclude`, `files`, or `remove`).
- **`README.md`**: required by the repo, and excluded from installs. Write it for a person deciding whether to install: a summary, what's inside, the install commands (`aitools install @gh/<owner>/<repo> <name>` and the `npx skills add` alternative), the platform note, and a contents table. Match the shape of a neighbouring skill's README.

### 7. Update the toolbox README (author's toolbox only)

Applies only when the repository is `claudio-silva/ai-toolbox`: its root `README.md` begins with `# ai-toolbox` and `git remote get-url origin` points at `claudio-silva/ai-toolbox`. Skip this step for any other toolbox.

The root README is the showcase for the whole collection, so a new or changed tool must be reflected there:

1. Read the root `README.md` and match its current structure, tone and table formats; do not assume the layout below is still accurate.
2. **New tool:** add its entry to the skills table (or the MCP servers section for a server), in alphabetical order. The description is one line of user-facing value: what the tool lets someone do, not how it works. Set the platforms column to match `aitools.json` (`all` when there is none). If the README has a counts line, a highlights list or a per-platform grouping, update those too.
3. **Existing tool updated (new capability, renamed, removed):** edit its entry and any other README passage that mentions it, so nothing goes stale.
4. Link to the tool's own `README.md`, which holds the detail.
5. Check every relative link in the lines you touched.

Stage `README.md` in the same commit as the tool.

### 8. Commit and push

Stage only the skill directory (plus the root `README.md` when step 7 applied). Write a message saying what the skill does and why it exists, not just "add skill". Push before installing.

### 9. Install and verify

Use the default user-level install for a global skill; add `--local -C <project>` when the managed skill must remain project-local.

For an existing hand-made skill directory, verify and remove the unmanaged copy before installing:

```sh
diff -r <source-skill-dir> <repo>/skills/.../<name>   # expect only README.md and aitools.json to differ
rm -rf <source-skill-dir>                              # remove the unmanaged copy FIRST
```

If the same unmanaged directory exists under several platforms, verify and remove each copy before installing, or install with `--force` only after the same verification. Then install and check the managed status:

```sh
aitools pull
aitools install <name>                                 # add --local -C <project> for project scope
aitools about <name>                                   # must show ◉
```

`aitools install <name>` installs the tool on every platform its `platforms` metadata allows; use `-p` when the user asked for only some of them.

Removing a hand-made directory before installing is what makes the install recorded. Installing over it with `--force` drops the directory wholesale and is riskier; verify with `diff` first either way, so nothing unpushed is lost. A conversion from `AGENTS.md` or from conversation has no hand-made skill directory to remove at this stage.

### 10. Remove converted source material

Only after the new skill is pushed, installed, and verified:

- **`AGENTS.md` source:** remove exactly the extracted section from the canonical source file. Preserve the surrounding sections and normalize only excess blank lines left by the removal. If the file changed since extraction, stop and re-check rather than deleting a near match. When the file belongs to a different repository, treat that edit as a separate change in that repository; do not include it in the toolbox commit.
- **Conversation source:** there is nothing to remove.
- **Existing skill source:** confirm that no unmanaged duplicate remains.

Do not leave duplicate instructions in `AGENTS.md` after conversion: they will still be always loaded there and can conflict with or duplicate the skill.

### 11. Report

Give the user: the source that was converted, the repository path, the commit, the installed path and scope, the activation clause, the source cleanup performed, and the ◉ status line from `aitools about`.

## Gotchas

- **Push before install.** With a local-clone source, `aitools pull` is a `git pull`; with a remote source it re-downloads. Either way an unpushed commit will not be installed.
- **`README.md` is not installed.** The repository's root `aitools.json` excludes it. Do not put anything the agent needs at runtime there; that belongs in `SKILL.md` or a reference file.
- **Supporting files ship by default.** Everything except dotfiles, `.DS_Store`, `__pycache__`, `.pyc` and `aitools.json` is copied. Use `exclude` for notes meant only for maintainers.
- **Folder and `platforms` must agree.** The folder is organisation only; `aitools.json` is what is enforced.
- **Invocation fields are platform-specific.** Fields such as `disable-model-invocation` or `triggers` do not have the same meaning across agents. Omit them unless the skill needs their behavior, and treat that need as part of the platform targeting decision.
- **A skill is conditional.** Instructions that must apply to every task belong in `AGENTS.md`, not in a skill.
- **Symlinked instruction files have one canonical target.** Editing each provider path separately can corrupt or duplicate the same underlying file.
