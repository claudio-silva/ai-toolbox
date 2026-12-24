# heavy-job-queue

An [MCP](https://modelcontextprotocol.io) server that gives every AI agent on a machine the same queue for heavy commands: whole test suites, browser tests, and large builds.

When several agents work on one machine, their test suites and builds run at the same time, saturate the CPU, and make timing-sensitive tests fail for reasons that have nothing to do with the code. With this server, agents submit such commands and one worker runs them in turn, whichever project or agent they come from.

- **No project setup.** The server's own instructions define what to queue and what to run directly, so nothing has to be added to each project's `AGENTS.md`.
- **Waiting costs little.** An agent that runs under [Paseo](https://paseo.sh) can end its turn, and receives the result as a message. Other agents wait inside a single tool call, or in a background command.
- **Fair.** Projects take turns, so a project with ten jobs does not hold back a project with one. The worktrees of a repository count as one project.
- **Accurate results.** Each result records the commit and whether there were uncommitted changes, at submission and when the job started. A job cut short by a crash or a reboot is reported as interrupted and is never repeated automatically.
- **Local and private.** There is no network access and no service to install. The files of the queue are readable only by their owner.

The same program is also a command line, for people, scripts, and agents without MCP.

## Installation

It requires [Node](https://nodejs.org) 22.13 or later, bash, and Linux or macOS (so far tested only on Linux).

```sh
aitools install heavy-job-queue
```

Restart the MCP clients afterwards. The program is installed in `~/bin` or `~/.local/bin`, which must be in your `PATH` for the command line to be available by name.

To configure a client by hand, use the command `heavy-job-queue` with the argument `mcp`. Codex passes only a few variables to MCP servers, so its configuration also needs `env_vars = ["PASEO_AGENT_ID", "PASEO_HOME"]` for Paseo notifications, plus any variable from [the list below](#what-a-job-gets) that your jobs need. `aitools` writes all of these.

### Permissions

`submit_job` runs any command, as your user, **outside the sandbox of the client**. Clients may therefore ask for approval, and can be configured to allow the tool:

- **Claude Code**: allow `mcp__heavy-job-queue` in the permission settings.
- **Codex**: set `default_tools_approval_mode = "approve"` under `[mcp_servers.heavy-job-queue]` in `config.toml`. Without it, Codex may ask the user, which stops unattended work, and a session that cannot ask may refuse the tool. With it, every Codex agent that may write files can run any command outside its sandbox through the queue, without asking.

Codex applies that setting to read-only agents too, so the server itself refuses `submit_job` and `cancel_job` to them. It relies on the description of the sandbox that Codex sends with each call (tested with Codex 0.180), and also refuses when Codex sends none. The restriction covers only the MCP tools: do not configure Codex to run `heavy-job-queue` outside the sandbox of its shell.

## Tools

| Tool | Purpose |
| --- | --- |
| `submit_job` | Queues a command and returns its id at once. Takes `command` and `cwd`, and optionally `label`, `timeout_minutes` (default 60), `env`, `resources`, and `notify` |
| `job_result` | The outcome of a job and the end of its log. With `wait_seconds` (up to 300), it waits for the job to end |
| `queue_status` | The jobs that are running, queued, and recently ended |
| `cancel_job` | Removes a job from the queue, or stops it with all its processes |

## Command line

```sh
heavy-job-queue submit --label "unit tests" -- npm test
heavy-job-queue submit --timeout 30 --resource port:8080 -- 'npm run build && npm run e2e'
heavy-job-queue submit --wait -- npm test     # wait, and exit with the command's exit code
heavy-job-queue status                        # --json for scripts: runningCount, queuedCount, and the jobs
heavy-job-queue log <id> 80
heavy-job-queue result <id>                   # JSON
heavy-job-queue wait <id>
heavy-job-queue cancel <id>
```

A single argument after `--` is a bash command line. Several arguments are one command, and each is quoted as needed, so `-- npm test -- --grep "two words"` works as written. `heavy-job-queue help` lists all the options and exit codes.

## What a job gets

- **Directory:** the one given at submission, with the files as they are **when the job starts**. Do not edit the files under test until it ends.
- **Environment:** `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TZ`, `CI`, the locale, the display, `NO_PROXY`, and the usual variables that locate toolchains (`JAVA_HOME`, `GOPATH`, `CARGO_HOME`, `NVM_DIR`, `VIRTUAL_ENV`, `PLAYWRIGHT_BROWSERS_PATH`, and similar), with the submitter's values. Any other variable is left out, because a queued job is stored on disk and an agent's environment often contains secrets. The reply to a submission and the result of a failed job list the names of the variables concerned, without their values.
- **Other variables:** add them with `env` or `--env NAME`. Their values are on disk until the job ends, so a command that needs secrets should load them itself, for example from the project's `.env` file.
- **No terminal and no input.**
- **Its processes end with it.** Processes that the command leaves in the background are stopped when it ends, and all of them are stopped on a timeout or cancellation. A process that both clears its environment and detaches from its parent can escape this.
- **Containers are the command's responsibility.** A detached container (`docker run -d`, `podman run -d`) is not a process of the job. It can keep running, or remain registered under its name and make the next run fail. The command should remove the containers it creates, also when it fails: `trap 'docker rm -f my-db' EXIT`. A job that is stopped may not get to do so, so remove a leftover container at the start as well.

A job can submit other jobs, but cannot wait for them, because it would hold the place they need.

## Notifications

A job submitted by a Paseo agent notifies that agent through `paseo send`. The message is delivered when the agent's current turn ends, or starts a new turn. `notify` accepts another agent's id, or `none`.

If Paseo cannot be reached, the worker tries again at growing intervals, up to every 30 minutes, until a day after the job ended. Other jobs are not delayed. The result of the job shows whether the notification was sent, is being retried, or failed, with the last error.

A subagent usually has the Paseo identity of the agent that started it, which then receives the message. The reply to the submission names the recipient, and a subagent should wait with `job_result` instead.

## Settings

The owner of the machine can create `~/.local/state/heavy-job-queue/config.json`. Changes apply without a restart:

```json
{ "maxJobs": 1, "keepDays": 14, "keepMegabytes": 500 }
```

- `maxJobs`: how many jobs can run at the same time. Jobs that name the same resource never run together, whatever this number is. `0` pauses the queue: running jobs continue, and no other starts.
- `keepDays`, `keepMegabytes`: when old results and logs are removed. The five most recent are always kept.

## The worker

The worker starts when there is something to run and exits when the queue is empty and no notification is waiting to be retried. If it is killed, or the machine restarts, the next use of the queue or any open agent session starts another one, which stops what is left of the interrupted jobs, reports them, and continues with the queue.

To resume the queue at boot, before any agent is opened, run `heavy-job-queue worker` at startup. For example, as a systemd user unit in `~/.config/systemd/user/heavy-job-queue.service`, enabled with `systemctl --user enable heavy-job-queue` (and `loginctl enable-linger`, if it has to run before you log in):

```ini
[Service]
Type=oneshot
# Must include the directory of node
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.local/bin/heavy-job-queue worker

[Install]
WantedBy=default.target
```

On Linux, if lingering is enabled for your user (`loginctl enable-linger`), the worker starts in its own systemd scope, so it survives a restart of the service that the agents run in. Otherwise, or if the scope cannot be created, it belongs to that service: a restart stops it, and the running job is reported as interrupted.

## Moving from `bin/heavy`

`heavy-job-queue` replaces the `bin/heavy` script. The commands `submit`, `status`, `result`, `log`, `wait`, and `cancel`, and the options `--label`, `--cwd`, `--timeout`, and `--notify`, are still valid. The differences are:

| Before | Now |
| --- | --- |
| Arguments after `--` were joined with spaces, so `-- npm test '&&' npm run lint` ran two commands | Several arguments are one quoted command. Pass a command line as a single argument: `-- 'npm test && npm run lint'` |
| Jobs had the environment of the worker | Jobs have a [defined part](#what-a-job-gets) of the submitter's environment |
| The worker was started by hand | It starts by itself |
| Jobs ran in submission order | Projects take turns |
| A job interrupted by the death of the worker ran again | It is reported as interrupted |
| Background processes survived the job | They are stopped when the job ends |
| `submit` printed the id as the first word | It prints `Job <id> is queued`, with the id as the second word |
| An unknown id made a command exit with 1 | It exits with 2, like any other wrong argument |
| `wait` exited with the command's code, or 1, after a timeout | It exits with 124 |
| Unknown options were ignored | They are errors |
| Jobs had `HEAVY_JOB_ID` | They have `HEAVY_JOB_QUEUE_JOB_ID` |
| `results.jsonl` had a line for each job that ended | There is one file per job in `done/`, removed after some time. Use `result <id>` or `status --json` |
| `result` had `git` | It has `gitAtSubmission` and `gitAtStart`, with the full commit |
| Scripts, such as load samplers, counted the files of the queue's directory | They have to use `status --json`, which has `runningCount` and `queuedCount` |
| Only one job ran at a time, so jobs that share a service never met | The owner can allow more. Submit such jobs with `--resource`, for example `--resource port:8080`, so that they never run together |

To retire the old queue without losing jobs:

1. Install `heavy-job-queue`, and point the link that agents use to it: `ln -sfn "$(command -v heavy-job-queue)" ~/.local/bin/heavy`. New jobs now go to the new queue. Until the old one is empty, each queue may run one job at the same time.
2. Call the old script by its path, and wait until `bin/heavy status` shows no running or queued job.
3. Stop the old worker: `kill "$(cat ~/.cache/heavy-queue/worker.lock)"`, after checking with `ps` that this is still the process of the worker. Remove whatever started it at boot.
4. Remove the script and its instructions from the project.

Old results are not imported. They stay in `~/.cache/heavy-queue`, as JSON files in `done/` and logs in `logs/`, for as long as you keep that directory.

## Development

See [DEVELOPING.md](DEVELOPING.md).
