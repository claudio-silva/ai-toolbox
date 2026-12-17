# Hook events of the Grok Build desktop app: input and output per event

This reference covers the desktop app (formerly Cursor) and its native format. For the terminal agent, read `~/.grok/docs/user-guide/10-hooks.md` instead: its events, fields, and replies differ.

Checked in December 2026 against the source of truth, <https://docs.grok.com/build/agents-window/hooks>.

Every hook receives a JSON object on **stdin** and may return a JSON object on **stdout**.

- **Common input fields:** `hook_event_name`, `cursor_version`, `workspace_roots`, `user_email`, `conversation_id`, `generation_id`, `model`, `model_id`, `model_params`, and `transcript_path`. `workspaceOpen` runs outside any conversation and gets only the first four.
- **Exit codes:** `0` = use stdout; `2` = block (same as `permission: "deny"`); any other = the action proceeds, unless the hook sets `failClosed: true`.
- **Permission events** (`preToolUse`, `beforeShellExecution`, `beforeMCPExecution`, `beforeReadFile`, `beforeTabFileRead`, `subagentStart`): invalid JSON, or a reply that doesn't match the schema, blocks the action even without `failClosed`.

In the tables, "none" means that the event only observes.

## App and session

| Event | When | Input | Output |
|---|---|---|---|
| `workspaceOpen` | A workspace opens, or its folders change | common fields only | `pluginPaths`: absolute paths of plugin folders to load |
| `sessionStart` | A new chat is created (not on reload or restart) | `session_id`, `is_background_agent`, `composer_mode` | `env` (for later hooks only), `additional_context`. It cannot block |
| `sessionEnd` | A chat ends | `session_id`, `reason` (`completed`, `aborted`, `error`, `window_close`, `user_close`), `duration_ms`, `is_background_agent`, `final_status`, `error_message` | none |

## Prompt and agent loop

| Event | When | Input | Output |
|---|---|---|---|
| `beforeSubmitPrompt` | Before the user's message is sent | `prompt`, `attachments` | `continue` (`false` blocks), `user_message` |
| `afterAgentResponse` | After an assistant message | `text` | none |
| `afterAgentThought` | After a thinking block | `text`, `duration_ms` | none |
| `stop` | The agent loop ends | `status` (`completed`, `aborted`, `error`), `loop_count` | `followup_message`: sent as the next user message, up to `loop_limit` times (default 5) |
| `preCompact` | Before context compaction | `trigger` (`auto`, `manual`), `context_usage_percent`, `context_tokens`, `context_window_size`, `message_count`, `messages_to_compact`, `is_first_compaction` | `user_message`. It cannot block |

## Tools

`matcher` filters by tool: `Shell`, `Read`, `Write`, `Grep`, `Delete`, `Task`, or `MCP:<tool_name>`.

| Event | When | Input | Output |
|---|---|---|---|
| `preToolUse` | Before any tool call | `tool_name`, `tool_input`, `tool_use_id`, `cwd`, `agent_message` | `permission` (`allow`, `deny`), `updated_input`, `user_message`, `agent_message`. `ask` is accepted but not enforced |
| `postToolUse` | After a tool succeeds | `tool_name`, `tool_input`, `tool_output` (a JSON string), `tool_use_id`, `cwd`, `duration` | `additional_context`, `updated_mcp_tool_output` (MCP tools only) |
| `postToolUseFailure` | After a tool fails, times out, or is denied | `tool_name`, `tool_input`, `tool_use_id`, `cwd`, `error_message`, `failure_type` (`error`, `timeout`, `permission_denied`), `duration`, `is_interrupt` | `additional_context` |

## Shell

`matcher` is tested against the full command text.

| Event | When | Input | Output |
|---|---|---|---|
| `beforeShellExecution` | Before a shell command | `command`, `cwd`, `sandbox` | `permission` (`allow`, `deny`, `ask`), `user_message`, `agent_message` |
| `afterShellExecution` | After a shell command | `command`, `output`, `duration`, `sandbox` | none |

For security checks, set `failClosed: true`, so that a crash or a timeout blocks too.

## MCP tools

| Event | When | Input | Output |
|---|---|---|---|
| `beforeMCPExecution` | Before an MCP tool call | `tool_name`, `tool_input` (a JSON string), `mcp_server_name`; `url` and `mcp_server_url` for a remote server, or `command` for a local one | `permission` (`allow`, `deny`, `ask`), `user_message`, `agent_message` |
| `afterMCPExecution` | After an MCP tool call | `tool_name`, `tool_input`, `mcp_server_name`, `mcp_server_url`, `result_json`, `duration` | none |

Identify the server by `mcp_server_name`. `command` varies between installs, and remote servers don't have one. A hook that allows whatever it doesn't recognize should deny a call with a missing or unexpected `mcp_server_name`.

## Files

| Event | When | Input | Output |
|---|---|---|---|
| `beforeReadFile` | Before the agent reads a file | `file_path`, `content`, `attachments` | `permission` (`allow`, `deny`), `user_message` |
| `afterFileEdit` | After the agent edits a file | `file_path`, `edits` (`old_string`, `new_string`) | none |

## Subagents

`matcher` is tested against the subagent type.

| Event | When | Input | Output |
|---|---|---|---|
| `subagentStart` | Before a Task subagent starts | `subagent_id`, `subagent_type`, `task`, `parent_conversation_id`, `tool_call_id`, `subagent_model`, `is_parallel_worker`, `git_branch` | `permission` (`allow`, `deny`; `ask` counts as `deny`), `user_message` |
| `subagentStop` | A Task subagent finishes | `subagent_type`, `status` (`completed`, `error`, `aborted`), `task`, `description`, `summary`, `duration_ms`, `message_count`, `tool_call_count`, `loop_count`, `modified_files`, `agent_transcript_path` | `followup_message`, used only when `status` is `completed`, up to `loop_limit` times |

## Tab (inline completion)

| Event | When | Input | Output |
|---|---|---|---|
| `beforeTabFileRead` | Before Tab reads a file | `file_path`, `content` | `permission` (`allow`, `deny`) |
| `afterTabFileEdit` | After Tab applies an edit | `file_path`, `edits` (`old_string`, `new_string`, `range`, `old_line`, `new_line`) | none |

Environment variables and working directories are described in the Hooks section of [SKILL.md](../SKILL.md).
