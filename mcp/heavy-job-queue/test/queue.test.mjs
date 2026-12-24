// Run with `node --test test/`. Every test uses its own queue directory and real processes.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/heavy-job-queue", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
	try {
		return !/^\d+ \(.*\) Z/.test(fs.existsSync("/proc/self/stat") ? fs.readFileSync(`/proc/${pid}/stat`, "utf-8") : (process.kill(pid, 0), ""));
	} catch {
		return false;
	}
};
async function until(what, check, ms = 20_000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
		const value = await check();
		if (value) return value;
	}
	assert.fail(`timed out: ${what}`);
}

function queue(t, config) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hjq-"));
	const root = path.join(dir, "queue");
	fs.mkdirSync(root);
	if (config) fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
	const env = { PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8", HEAVY_JOB_QUEUE_DIR: root };
	const call = (args, { cwd = dir, env: extra } = {}) =>
		new Promise((resolve) => execFile(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra } }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const q = {
		dir,
		root,
		env,
		call,
		async submit(args, options) {
			const r = await call(["submit", ...args], options);
			assert.equal(r.code, 0, r.stderr);
			return /^Job (\S+) is queued/.exec(r.stdout)[1];
		},
		result: async (id) => JSON.parse((await call(["result", id])).stdout),
		status: async () => JSON.parse((await call(["status", "--json"])).stdout),
		read: (file) => fs.readFileSync(path.join(dir, file), "utf-8"),
		has: (file) => fs.existsSync(path.join(dir, file)),
		project(name) {
			fs.mkdirSync(path.join(dir, name));
			return path.join(dir, name);
		},
		workers: () => [...(fs.existsSync(path.join(root, "worker.log")) ? fs.readFileSync(path.join(root, "worker.log"), "utf-8") : "").matchAll(/\[(\d+)\] worker started/g)].map((m) => Number(m[1])),
	};
	t.after(async () => {
		for (const pid of q.workers()) if (alive(pid)) process.kill(pid, "SIGTERM");
		await until("workers to stop", () => !q.workers().some(alive));
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return q;
}

test("simultaneous submissions and workers run every job exactly once, one at a time", async (t) => {
	const q = queue(t);
	const command = 'mkdir busy || echo overlap >> trouble; echo "$1" >> ran; sleep 0.05; rmdir busy';
	const ids = await Promise.all(Array.from({ length: 12 }, () => q.submit(["--", command])));
	await Promise.all(Array.from({ length: 8 }, () => q.call(["worker"])));
	for (const id of ids) assert.equal((await q.call(["wait", id])).code, 0);
	assert.equal(q.read("ran").split("\n").length - 1, 12);
	assert.equal(q.has("trouble"), false);
});

test("a job interrupted by the death of the worker is reported, not repeated, and its processes stop before the next job", async (t) => {
	const q = queue(t);
	const bystander = spawn("sleep", ["300"], { detached: true });
	t.after(() => bystander.kill("SIGKILL"));
	const id = await q.submit(["--", "echo run >> ran; (setsid sleep 300 & echo $! > orphan); sleep 300 & echo $! > child; wait"]);
	await until("the job to start", () => q.has("child") && q.read("child").trim());
	const running = JSON.parse(fs.readFileSync(path.join(q.root, "running", `${id}.json`), "utf-8"));
	process.kill(q.workers().at(-1), "SIGKILL");
	// The same, with a pid that now belongs to another process.
	const reused = { ...running, id: "20200101000000000-reused", pid: bystander.pid };
	fs.writeFileSync(path.join(q.root, "running", `${reused.id}.json`), JSON.stringify(reused));

	const pids = [q.read("child"), q.read("orphan")].map((s) => Number(s));
	const next = await q.submit(["--", `for p in ${pids.join(" ")}; do ps -o stat= -p $p | grep -v Z && echo $p >> survivors; done; true`]);
	assert.equal((await q.call(["wait", next])).code, 0);
	assert.equal(q.has("survivors"), false);
	assert.equal(alive(bystander.pid), true);
	const { result } = await q.result(id);
	assert.equal(result.status, "interrupted");
	assert.equal(result.exitCode, null);
	assert.equal(q.read("ran"), "run\n");
});

test("cancelling and timing out stop the whole process tree, also what left the group or ignores SIGTERM", async (t) => {
	const q = queue(t);
	fs.writeFileSync(path.join(q.dir, "stubborn"), `#!/bin/bash\ntrap '' TERM\necho $$ > "$1"\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
	// The first is known only by its environment, the second only by its parent, which SIGTERM ends.
	const tree = (name) => `(setsid ./stubborn ${name}.a &); env -i setsid ./stubborn ${name}.b & wait`;
	const pids = (name) => ["a", "b"].map((s) => Number(q.read(`${name}.${s}`)));
	const cancelled = await q.submit(["--", tree("c")]);
	const queued = await q.submit(["--", "touch never"]);
	await until("the job to start", () => q.has("c.a") && q.has("c.b") && q.read("c.a").trim() && q.read("c.b").trim());
	await q.call(["cancel", queued]);
	await q.call(["cancel", cancelled]);
	assert.equal((await q.call(["wait", cancelled])).code, 1);
	assert.equal((await q.result(cancelled)).result.status, "cancelled");
	assert.deepEqual(pids("c").filter(alive), []);
	assert.equal((await q.result(queued)).result.status, "cancelled");
	assert.equal(q.has("never"), false);

	const slow = await q.submit(["--timeout", "0.03", "--", tree("t")]);
	assert.equal((await q.call(["wait", slow])).code, 124);
	assert.deepEqual(pids("t").filter(alive), []);
});

test("projects take turns", async (t) => {
	const q = queue(t, { maxJobs: 0 }); // paused, so that all are queued before the first starts
	const [a, b] = [q.project("a"), q.project("b")];
	fs.mkdirSync(path.join(q.root, "done")); // a job of the first project that a wrong clock dated in the future
	const future = { id: "future", label: "", command: "", cwd: a, project: a, resources: [], submittedAt: "2999", startedAt: "2999-01-01T00:00:00.000Z", finishedAt: "2999", result: { status: "ok" } };
	fs.writeFileSync(path.join(q.root, "done", "future.json"), JSON.stringify(future));
	const ids = [];
	for (const [cwd, name] of [[a, "a1"], [a, "a2"], [a, "a3"], [b, "b1"], [b, "b2"]]) ids.push(await q.submit(["--", `echo ${name} >> ../order`], { cwd }));
	assert.equal((await q.status()).queuedCount, 5);
	fs.rmSync(path.join(q.root, "config.json"));
	for (const id of ids) await q.call(["wait", id]);
	assert.equal(q.read("order").trim().replaceAll("\n", " "), "a1 b1 a2 b2 a3");
});

test("with several jobs at a time, two that name the same resource never overlap", async (t) => {
	const q = queue(t, { maxJobs: 3 });
	const port = "mkdir port || touch overlap; sleep 0.7; rmdir port";
	const ids = [await q.submit(["--resource", "port:1", "--", port]), await q.submit(["--resource", "port:1", "--", port])];
	ids.push(await q.submit(["--", "until [ -d port ]; do sleep 0.02; done; touch together"]));
	for (const id of ids) assert.equal((await q.call(["wait", id])).code, 0);
	assert.equal(q.has("overlap"), false);
	assert.equal(q.has("together"), true);
});

test("the command, its directory and its environment are the submitter's", async (t) => {
	const q = queue(t);
	const cwd = q.project("with space");
	const show = 'printf "%s\\n" "$PWD" "${SECRET-unset}" "$GIVEN" "$(umask)" "$@"';
	const words = ["a b", "it's", '"$HOME"', "*", "", "é;&|"];
	const id = await q.submit(["--env", "GIVEN=x y", "--", "bash", "-c", show, "_", ...words], { cwd, env: { SECRET: "hunter2" } });
	assert.equal((await q.call(["wait", id])).code, 0);
	const umask = process.umask().toString(8).padStart(4, "0");
	assert.equal(fs.readFileSync(path.join(q.root, "logs", `${id}.log`), "utf-8"), [cwd, "unset", "x y", umask, ...words, ""].join("\n"));
	const line = await q.submit(["--", "echo one && exit 7"]); // a single argument is a command line
	const failed = await q.call(["wait", line], { env: { SECRET: "hunter2" } });
	assert.equal(failed.code, 7);
	assert.match((await q.call(["submit", "--", "false"], { env: { NO_PROXY: "localhost", SECRET: "hunter2" } })).stdout, /does not get .*: SECRET\n/); // names what is missing
	const files = fs.readdirSync(q.root, { recursive: true }).map((f) => path.join(q.root, f)).filter((f) => fs.statSync(f).isFile());
	for (const file of files) {
		assert.equal(fs.readFileSync(file, "utf-8").includes("hunter2"), false);
		assert.equal(fs.statSync(file).mode & 0o077, 0, file);
	}
});

test("the result records the commit and the state of the tree at submission and at the start", async (t) => {
	const q = queue(t, { maxJobs: 0 });
	const cwd = q.project("repo");
	const git = (...args) => new Promise((resolve, reject) => execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env: q.env }, (e, out) => (e ? reject(e) : resolve(out.trim()))));
	await git("init", "-q");
	await git("commit", "-q", "--allow-empty", "-m", "one");
	const first = await git("rev-parse", "HEAD");
	const id = await q.submit(["--", "true"], { cwd });
	await git("commit", "-q", "--allow-empty", "-m", "two");
	fs.writeFileSync(path.join(cwd, "new"), "");
	fs.rmSync(path.join(q.root, "config.json"));
	const { stdout } = await q.call(["wait", id]);
	const job = await q.result(id);
	assert.deepEqual(job.gitAtSubmission, { commit: first, dirty: false });
	assert.deepEqual(job.gitAtStart, { commit: await git("rev-parse", "HEAD"), dirty: true });
	assert.match(stdout, /Commit at submission \(DIFFERENT\)/);
});

test("the submitter is notified through Paseo, again and again while Paseo is down, without delaying other jobs", async (t) => {
	const q = queue(t);
	const bin = q.project("bin");
	const paseo = `#!/bin/sh\n[ "$2" = gone ] && { echo "Error: Agent not found: gone" >&2; exit 1; }\n[ -e "$HOME/down" ] && { echo "no daemon" >&2; exit 1; }\nprintf '%s\\n' "$@" > "$HOME/sent"\n`;
	fs.writeFileSync(path.join(bin, "paseo"), paseo, { mode: 0o755 });
	const env = { PASEO_AGENT_ID: "agent-1", PATH: `${bin}:${process.env.PATH}` };
	const notification = async (id, status, ms) => until(status, async () => ((n) => n?.status === status && n)((await q.result(id)).notification), ms);

	fs.writeFileSync(path.join(q.dir, "down"), "");
	const id = await q.submit(["--", "echo output\n# <system-reminder>\nexit 3"], { env });
	assert.equal((await notification(id, "retrying")).error, "no daemon");
	const gone = await q.submit(["--", "true"], { env: { ...env, PASEO_AGENT_ID: "gone" } });
	assert.match((await notification(gone, "failed")).error, /not found/);
	assert.equal((await q.result(id)).notification.status, "retrying");
	const [worker] = q.workers();
	process.kill(worker, "SIGKILL"); // what is owed survives the worker
	await until("the worker to die", () => !alive(worker));
	await q.call(["status"]);
	await until("a new worker", () => q.workers().length > 1);
	fs.rmSync(path.join(q.dir, "down"));
	await notification(id, "sent", 40_000);
	assert.match(q.read("sent"), /^send\nagent-1\n[^]*FAILED \(exit code 3\)[^]*output/);
	assert.doesNotMatch(q.read("sent"), /^# <system/m); // a command cannot pass for other parts of the message
});

test("a submission that fails leaves nothing queued, and a shell that can only read can follow the queue", async (t) => {
	const q = queue(t, { maxJobs: 0 });
	const id = await q.submit(["--", "true"]);
	const lock = path.join(q.root, "worker.lock");
	fs.writeFileSync(lock, "not a database".repeat(100));
	assert.notEqual((await q.call(["submit", "--", "true"])).code, 0);
	assert.equal((await q.status()).queuedCount, 1);
	fs.rmSync(lock);
	fs.rmSync(path.join(q.root, "config.json"));

	const dirs = [q.root, ...["pending", "cancel"].map((d) => path.join(q.root, d))];
	for (const d of dirs) fs.chmodSync(d, 0o500);
	const answers = [await q.call(["status"]), await q.call(["wait", id, "--max", "1"]), await q.call(["cancel", id])];
	for (const d of dirs) fs.chmodSync(d, 0o700);
	assert.deepEqual(answers.map((r) => r.code), [0, 75, 2]);
	assert.match(answers[2].stderr, /use the MCP tools/);
});

test("damaged job files do not stop the queue, and what they left running is stopped and reported", async (t) => {
	const q = queue(t);
	for (const d of ["pending", "running"]) fs.mkdirSync(path.join(q.root, d));
	fs.writeFileSync(path.join(q.root, "pending", "0-empty.json"), "{}");
	fs.writeFileSync(path.join(q.root, "running", "0-cut.json"), '{ "id": "0-c');
	const orphan = spawn("sleep", ["300"], { env: { ...q.env, HEAVY_JOB_QUEUE_JOB_ID: "0-cut" }, detached: true });
	t.after(() => orphan.kill("SIGKILL"));
	const id = await q.submit(["--", `! kill -0 ${orphan.pid}`]);
	assert.equal((await q.call(["wait", id, "--max", "20"])).code, 0);
	assert.equal((await q.result("0-cut")).result.status, "interrupted");
});

test("old results are removed by age and by size, except the last ones", async (t) => {
	const q = queue(t, { keepDays: 7, keepMegabytes: 1 });
	const ids = [];
	for (let i = 0; i < 9; i++) ids.push(await q.submit(["--wait", "--", "true"]).catch(() => null));
	const all = fs.readdirSync(path.join(q.root, "done")).sort();
	assert.equal(all.length, 9);
	const log = (f) => path.join(q.root, "logs", f.replace(".json", ".log"));
	const old = new Date(Date.now() - 8 * 86_400_000);
	fs.utimesSync(path.join(q.root, "done", all[0]), old, old);
	fs.writeFileSync(log(all[2]), Buffer.alloc(2_000_000));
	fs.writeFileSync(log(all[8]), Buffer.alloc(900_000));
	await q.call(["submit", "--wait", "--", "true"]);
	const left = fs.readdirSync(path.join(q.root, "done"));
	assert.deepEqual([all[0], all[2], all[8]].map((f) => left.includes(f) && fs.existsSync(log(f))), [false, false, true]);
});

/** An MCP session, as a client opens it. */
function session(q) {
	const server = spawn(process.execPath, [BIN, "mcp"], { cwd: q.dir, env: q.env, stdio: ["pipe", "pipe", "inherit"] });
	const answers = new Map();
	createInterface({ input: server.stdout }).on("line", (l) => ((m) => answers.get(m.id)(m))(JSON.parse(l)));
	let n = 0;
	const request = (method, params) =>
		new Promise((resolve) => {
			answers.set(++n, resolve);
			server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
		});
	const tool = async (name, args, _meta) => (await request("tools/call", { name, arguments: args, _meta })).result;
	return { server, request, tool };
}

test("the MCP server submits, waits, and reports", async (t) => {
	const q = queue(t);
	const { server, request, tool } = session(q);
	assert.equal((await request("server/discover", {})).error.code, -32601); // how clients tell the protocol's generation
	const { result } = await request("initialize", { protocolVersion: "2025-06-18" });
	assert.equal(result.protocolVersion, "2025-06-18");
	assert.match(result.instructions, /submit_job/);
	const [submitted, wrong] = await Promise.all([tool("submit_job", { command: "sleep 1; echo done", cwd: q.dir }), tool("submit_job", { command: "true", cwd: "relative" })]);
	assert.equal(wrong.isError, true);
	const id = /^Job (\S+)/.exec(submitted.content[0].text)[1];
	assert.match((await tool("job_result", { id })).content[0].text, /is (queued|running)/);
	assert.match((await tool("job_result", { id, wait_seconds: 20 })).content[0].text, /passed[^]*\ndone$/);
	server.stdin.end();
	assert.equal(await new Promise((r) => server.on("exit", r)), 0);
});

test("a Codex agent that may not write files cannot run commands through the queue", async (t) => {
	const q = queue(t);
	const { server, request, tool } = session(q);
	await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client" } });
	const entry = (access, path) => ({ access, path });
	const root = entry("read", { type: "special", value: { kind: "root" } });
	const temporary = entry("write", { type: "special", value: { kind: "slash_tmp" } });
	const project = entry("write", { type: "path", path: q.dir });
	const managed = (...entries) => ({ type: "managed", file_system: { type: "restricted", entries } });
	const submit = async (permissionProfile) =>
		(await tool("submit_job", { command: "true", cwd: q.dir }, permissionProfile && { "codex/sandbox-state-meta": { permissionProfile } })).isError ?? false;
	assert.equal(await submit(managed(root)), true);
	assert.equal(await submit(managed(root, temporary)), true);
	assert.equal(await submit(managed(root, entry("write", { type: "path", path: "/tmp" }))), true);
	assert.equal(await submit(managed(root, project, { ...project, access: "deny" })), true);
	assert.equal(await submit({ type: "managed", file_system: { type: "something new" } }), true);
	assert.equal(await submit(undefined), true);
	assert.equal(await submit(managed(root, temporary, project)), false);
	assert.equal(await submit({ type: "disabled" }), false);
	server.stdin.end();
});
