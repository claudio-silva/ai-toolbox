# Developing heavy-job-queue

| File | Content |
| --- | --- |
| [bin/heavy-job-queue](bin/heavy-job-queue) | The whole program: MCP server, command line, and worker |
| [test/queue.test.mjs](test/queue.test.mjs) | The tests, which use real processes and temporary queues |
| [aitools.json](aitools.json) | Installation settings |

Run the tests with `node --test test/` (about a minute, mostly spent on grace periods and retries). To try the program without touching your own queue, set `HEAVY_JOB_QUEUE_DIR` to a temporary directory.

## Design

**One Node file, no dependencies.** The program is mostly process and file handling, for which Node's standard library is enough, and the part of MCP it needs is small. One portable script replaces a binary per system, installs without a build step, and can be read before it is trusted. It is CommonJS because its name has no extension. The cost is that Node must be present.

**State is files.** A job is a JSON file that moves from `pending/` to `running/` to `done/`. Submitters only add files to `pending/`, and to `cancel/` to request a cancellation; only the worker moves jobs and writes results. Files are written under a temporary name, synchronised, and renamed, and the directory is then synchronised too, so that a power failure cannot undo the start of a job and make it run again. A damaged file is set aside with the suffix `.unreadable`, and does not stop the queue. The directory does not depend on `XDG_STATE_HOME`, because agents with different environments would then have different queues.

**One worker, through a kernel lock.** The worker holds an exclusive SQLite transaction on `worker.lock`. SQLite is used only for this: Node has no `flock()`, and the kernel releases this lock however the process ends, which avoids the races of PID files. Anyone who finds work and a free lock starts a worker; if several start, one gets the lock and the others exit. A worker checks for work again after it releases the lock, so a job submitted while it is ending is not missed. MCP servers repeat the check every 30 seconds. `submit` tests the lock before it adds the job, so that a submission that fails leaves nothing in the queue. A shell that can only read can use `status` and `wait`.

**A systemd scope for the worker.** On Linux the worker starts through `systemd-run --user --scope --collect`, which takes it out of the control group of the agent's service. This is done only if lingering is enabled, because otherwise the user's systemd instance, and the worker with it, would end when the user logs out.

**Identifying the processes of a job.** Each job has its id in the variable `HEAVY_JOB_QUEUE_JOB_ID`, which its processes inherit. The worker looks for that variable, for the process group of the job, and for the descendants of both. This finds processes that started their own session, such as browsers. While it stops a job, it remembers the processes already found, because one whose parent has ended is no longer recognisable as a descendant. A PID is trusted only together with its start time, because PIDs are reused. macOS hides the environment of system binaries, so there an orphaned system process of an interrupted job may not be found.

**Interruption.** `startedAt` is written before the command starts. A job in `running/` without it never started, and returns to the queue; with it, the job is reported as interrupted, since repeating the command may not be safe.

**Fairness.** The next job belongs to the project whose last start is the oldest, which is derived from the files in `running/` and `done/`. A project is the common Git directory, or the working directory outside Git.

**Notifications.** `finish()` writes a marker in `outbox/` before the result, so a crash cannot lose a notification, although it may repeat one. While a notification is being retried, the worker stays alive: after a failure of Paseo there may be no agent session left to start another one. To add another means, add an entry to `NOTIFIERS` with a `send` function, and accept its prefix in `notify`.

**Read-only Codex agents.** The approval setting of Codex covers all its agents, also those that it isolates, and a job runs outside any sandbox. The server therefore declares the capability `codex/sandbox-state`, and its old name `codex/sandbox-state-meta`, which make Codex describe the sandbox of the calling agent in the `_meta` of each call. `refuseIsolated` accepts an agent without a sandbox, one whose isolation is left to another program (`external`), and one that may write somewhere other than the temporary directories. It refuses every other Codex agent, including those whose description it does not recognise.

Codex treats that description as internal, so an update may change it; the refusal may then cover all its agents. Two cases cannot be told apart: a project inside `/tmp` counts as a place to write, and one that is exactly `/tmp` does not.

## The text that agents see

The rule about what to queue is in `INSTRUCTIONS`, and again in the description of `submit_job`. In December 2026, with artificially long instructions, Claude Code 2.1 showed its models about 4,000 characters of them, and Codex 0.180 about 250. **The first paragraph must therefore contain the whole rule in fewer than 250 characters.** Neither client abandoned a tool call that took 200 seconds.

The text was tested in a sample project that did not mention the queue, with requests to run the whole suite, `npm test`, one test file, and the type check, and to make a small change and check that everything still worked:

| Client | Correct choice |
| --- | --- |
| Claude Code, Haiku | 13 of 13 |
| Claude Code, Sonnet | 11 of 11 |
| Claude Code, Opus | 11 of 11 |
| Codex | 15 of 15 |

A choice is correct when suites are submitted and the other commands are run directly. In three of the Codex sessions the tool was chosen but refused, because the session could not ask for approval (see [Permissions](README.md#permissions)). Repeat a few of these sessions after changing the text.
