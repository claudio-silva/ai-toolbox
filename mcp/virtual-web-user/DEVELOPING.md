# Developing virtual-web-user

This document describes the design and the maintenance of the package. The [README](README.md) covers installation, configuration, and limitations.

## Commands

Development needs Node.js 24.19 or later, [pnpm](https://pnpm.io), and the Chromium of Playwright (`pnpm exec playwright install chromium`), which only the tests use.

| Command | Purpose |
| --- | --- |
| `pnpm install` | Installs the dependencies |
| `pnpm typecheck`, `pnpm lint` | Static checks |
| `pnpm test` | The whole test suite; it takes about three minutes and starts several browsers |
| `pnpm exec vitest run test/general.test.ts` | A single test file |
| `pnpm build` | Generates `dist/virtual-web-user.cjs` |
| `node src/cli.ts <command>` | Runs the program from its source |

Node.js runs the TypeScript source directly, so it can use only syntax that disappears when types are removed.

`aitools` copies files and does not install dependencies, so the published program is a single generated file, which is committed. Run `pnpm build` after any change to the source: a test compares the file with the source. The build appends the licence of every included package and the copyright notices in its code, and fails if a package has no licence text. A release also changes the version in both `package.json` and `src/version.ts`; the local service uses it to detect that a newer version was installed.

`jpeg-js`, which decodes and encodes pictures to paint over parts of them, is written entirely in JavaScript, so it fits in the single file.

## Architecture

```mermaid
flowchart LR
  A[Agent] -- stdio --> M["mcp command"]
  B[Agent] -- "Streamable HTTP" --> E["/mcp"]
  M -- HTTP and key --> H[HTTP API]
  subgraph S["Service (serve command)"]
    E --> H
    H --> Q[Sessions and queue]
    Q --> X[Executor]
    X --> G[Gate]
  end
  G -- "DevTools Protocol, through a port or pipes" --> C[Chrome]
```

| Path | Responsibility |
| --- | --- |
| `src/cli.ts` | The commands |
| `src/mcp/adapter.ts` | The three tools, for both transports |
| `src/mcp/http.ts` | MCP over Streamable HTTP |
| `src/local/` | State folder, configuration file, detection of Chrome, and life cycle of the local service |
| `src/server.ts` | The HTTP API, authentication, and checks of `Host` and `Origin` |
| `src/service.ts`, `src/sessions.ts`, `src/runs.ts` | Startup, the queue, and the execution of requests |
| `src/executor.ts` | The steps |
| `src/gate.ts` | The only path from the steps to Chrome |
| `src/hand.ts`, `src/input/` | Movement, clicks, and typing |
| `src/chrome/` | The DevTools Protocol, including the closed list of methods in `methods.ts` |
| `src/operation.ts`, `src/classify.ts`, `src/governor.ts` | The strict policy: declared operations, what a free step may do, and the limits |
| `src/page/` | The model of a page, targets, and conditions |
| `src/general.ts`, `src/general-governor.ts`, `src/chrome/fence.ts` | The general policy |
| `src/journal.ts`, `src/store.ts` | The action log and the database |

`test/unit/architecture.test.ts` enforces the dependencies between these parts.

## Design

### One implementation of the rules

The tools only translate calls into requests to the HTTP API. This also applies to `/mcp`, which sends its requests to the same application, inside the process, with the key that the client presented. Rights and limits are therefore decided in one place, whichever transport is used.

The whole description of the tools stays below 2500 tokens, which a test verifies, because every agent session pays for it. It must be sufficient for an agent that has no other information about this project.

### Chrome without injected scripts

Pages are read through the DOM, accessibility, and layout domains of the DevTools Protocol, and operated through its input domain. The service never runs code in a page. Consequently, a page cannot interfere with the way it is read, and a click reaches whatever is really under the pointer. Before pressing, `hand.ts` confirms that the element is still the same, is in the same position, and is not covered.

### The connection to Chrome

`chrome/launch.ts` starts Chrome with a debugging port by default, and with two pipes (`--remote-debugging-pipe`) when `chrome.connection` is `pipe`. The README describes [the choice for users](README.md#machines-shared-with-others). The default is a requirement of the user: `navigator.webdriver` has to be `false`, and the value has to come from Chrome itself. Chrome reports `true` with the pipes, with `--remote-debugging-port=0`, and with `--enable-automation`, and `false` with any other port, with or without a window. Injected scripts and options that change what Chrome reports, such as `--disable-blink-features=AutomationControlled`, are not acceptable ways to obtain it.

The pipes are private, and Chrome ends when they close. With a port, the service has to provide the equivalent of both properties:

- **The program that answers is the Chrome that was started.** The service chooses a free port, which another program may take before Chrome opens it. Chrome then opens the same port on `[::1]` without failing. The service therefore connects only to the address that Chrome writes to its standard error, which nobody else can write to, and only if it is the chosen port on `127.0.0.1`. Otherwise it ends that Chrome and tries another port, up to three times.
- **Chrome does not outlive the service.** The parent of Chrome is a small Node.js process, the keeper, whose standard input is held open by the service. When that input closes, however the service ended, the keeper ends Chrome, by force after 10 seconds. It signals only its own child, so it cannot reach another process that received the same number. If the keeper itself is killed, the service still closes a Chrome to which it is connected. Chrome is left running, and holds the profile, in three rare cases: the service is killed as well, the keeper is killed while Chrome is starting, or Chrome no longer responds when the service closes it without a keeper. The service does not look for that process to end it: the error of the next start and the `stop` command both tell the user to close the Chrome that is using the profile.
- **Agents cannot open or read the port in the browser.** Its HTTP pages list the tabs of every agent, so the general policy refuses the addresses of that port on this machine (`debuggingPort` in `general.ts`). When the fence is up, it also stops the requests of pages to the port. Without restrictions on the origins there is no fence, and a page can send it simple requests (`no-cors`). The page cannot read the responses, a `PUT` to `/json/new` fails, and Chrome refuses the WebSocket.

Other programs of the machine can still use the port. This is the accepted cost of the default.

The self-check at startup accepts both connections. It records the options of Chrome, including the connection, in the `service_start` line of the log. The fence and the preloading setting do not depend on the connection. The internal configuration can also connect to the port of a Chrome that is already running, which the tests use. Both connections have been tested only on Linux.

### Typing

`input/typing.ts` defines the pace and divides a text into presses, and `hand.ts` applies it, so every input driver types at the same rhythm. A driver only enters one character or one line break when it is told to, and adds no pause of its own.

The interval is measured from key to key: the time spent confirming the focus and communicating with Chrome is part of it. The focus is confirmed again before every key. A text is divided into graphemes, so an emoji or an accented letter is never split. A line break is always Shift+Enter, since no page declares what Enter does. `controls.ts` reads the field again after each one, and stops if its value does not contain the line break. A site may still send the text and leave it in the field, which this check cannot detect.

Every key renews the lease of the session, so only the maximum duration of the session can end a long text, and `controls.ts` verifies beforehand that the text fits. Tests use the simulated clock, or short texts.

### Mouse movement

The pointer has to move as a person would move it. This is a requirement of the user, not an implementation detail, so a change to `input/path.ts` must preserve these properties:

- **Curve.** Each movement follows a cubic Bézier curve whose control points are drawn at random.
- **Speed.** The position along the curve follows a minimum-jerk profile: the pointer accelerates, and then brakes before the target.
- **Duration.** It grows with the logarithm of the distance, with a random variation.
- **Overshoot.** Some of the movements longer than 250 pixels go slightly past the target, and a second movement corrects them.
- **Tremor.** Every point except the last of each movement has a small random deviation.

`test/unit/path.test.ts` verifies each property. The tests in the browser do not: they also pass with a straight line at a constant speed.

### What does not reach the agent

- **Secret fields.** `page/model.ts` removes their content from the model of the page. `Tab` remembers the elements that were secret, by document, because a site may turn a password into ordinary text to show it.
- **Zones that were not read.** `Gate.capture` paints over frames and embedded documents that are not part of the reading (`page/picture.ts`). It reads their positions before and after the picture, and refuses the picture after three attempts in which they changed.
- **Text of the page in messages.** Names of elements appear between quotes and shortened (`nameOf` in `page/text.ts`), so that they cannot be mistaken for text of the service.

### The local service

The `mcp` command does not control Chrome. It looks for the service that is announced in `service.json`, inside the state folder, and starts one if there is none. This is what allows several agents to share one Chrome.

- Two agents may start a service at the same time. The database accepts a single owner, and a process reads or creates the keys only after it owns the database. The other process ends, and both agents use the first. If the process that an agent started ends and no service is available, the agent starts it again for up to 15 seconds.
- `service.json` may be out of date, and another program may be listening at its address. Before each request, the client sends a random value to `/proof`, and sends the key only if the answer was computed with that key.
- The service listens on a free loopback port. Its key is in a file that only the user can read.
- It starts on the first call of a tool, not when the agent starts, since most agent sessions never use the browser.
- Only a later version replaces the running service, and only while no session, queue, or pause exists.
- `stop` waits for its process, which holds the profile until it ends.
- A variable whose value is its own placeholder, such as `$VIRTUAL_WEB_USER_URL`, counts as absent, because `aitools` writes placeholders for values that were not given.
- A configuration error is returned as the answer to every tool call. If the server failed to start instead, most agents would show no reason.

### Agents that share a key

Agents of one machine use the same key. Each `mcp` process therefore generates an identifier and sends it with its requests, and sessions, their pages, and the results of runs belong to that identifier. It separates agents that behave as intended, and is not a protection against a program that has the key. Runs with an effect, which only the strict policy has, belong to the key, so that an agent that was restarted can recover their outcome.

`runs.ts` removes a queued request when the connection of its client closes and, under the general policy, when nobody has asked for its result for two minutes. A session that opens for a client that has left is closed.

### Policies

A policy belongs to a site in the configuration of the installation. No request, recipe, or tool can select or change it.

The **general** policy is the only one available. Steps are unrestricted within the allowed origins, and the agent establishes the result with `expect`. The policy limits the pace, the duration of a session, and the addresses. The site name, the mode, and the epoch may be omitted from requests.

The **strict** policy is intended for sites where an unintended action has consequences. Most of the code about effects, authorisations, grants, recipes, and quotas belongs to it. It has not been tried on any real site, so `installation.ts` refuses it. [The strict policy](#the-strict-policy) describes it. The entry points `src/main.ts` and `src/mcp/main.ts` use the complete internal configuration, and only the tests run them.

When both exist in one installation, a strict origin must not be reachable through the general policy. Two mechanisms ensure this:

1. **Checks of addresses.** `open`, and links whose destination is known, are refused before any action.
2. **The fence.** The site decides where redirects, scripts, forms, and new windows lead, so `chrome/fence.ts` intercepts every request of the browser and blocks those that are not allowed. It is active only if a general site has restrictions. Service workers outlive the tabs of their site, and Chrome may start them again, so the fence also remains in force while no general site has the browser: it then blocks every request to a strict origin from a worker of any other origin. Chrome identifies the worker that makes each request. The fence is lowered while the user has the browser.

`test/general.test.ts` tries each way to a strict origin and examines what its server received, not what the service reported. Chrome does not submit WebSockets, connections opened in advance, or preloaded pages to the fence. `chrome/launch.ts` turns preloading off in the preferences of the profile when the fence is needed; the command-line options that were tried had no effect. A strict origin and an origin in `except` receive no other request. An origin that is only missing from an explicit list cannot be opened as a page, but an allowed page can load images, scripts, and frames from it.

An explicit list of general origins is mandatory next to a strict site, and when the service listens beyond the loopback interface.

### The strict policy

Under this policy, free steps only navigate and read. A write is one of four operations (`publish`, `edit`, `withdraw`, and `message`) that the configuration of the site declares completely, and it needs an authorization, signed for one client, account, object, and set of values, that is valid only once. `examples/fake-market.json` contains a complete declaration.

Every operation follows the same sequence in `operation.ts`: read the current state, open the page, fill in the form, compare all of it with the authorization, press the button, and load a new document that proves the result. The effect is `done` only with that proof, and `not_started` only when the service can establish that nothing was saved. In every other case it is `unknown`: the write is recorded, its limits are spent, and the operation is never repeated by itself.

A line break may send the text that precedes it, even if the field keeps that text. The intention to write is therefore recorded before the first one. If a publication or a message stops after it, the effect is `not_started` only if the site, read again, shows no new listing or message; an interruption prevents that reading, and results in `unknown`. The effect is not `done` either if the account sent another message just before the approved one, or if a second new listing appeared, because it may be a part of the text.

The destination of a link or a form is the address that the browser will use: `addressIn`, in `page/native.ts`, resolves every address of a page from the base of its document, which a `<base>` element can change.

| Declaration | Meaning |
| --- | --- |
| `to` | Where the button leads: an address, or `script` when the page does not show it. If the page does show a destination, the declaration must cover it. |
| `{object}` | The identifier of the authorized object. It can appear in `to`, in the values of `hidden`, and in the selector of a button. An edit, a withdrawal, or a message whose destination is visible must have it in at least one of them. |
| `hidden` | The hidden fields of the form: each one repeats a visible field or contains `{object}`. `{ "unverified": true }` accepts any value, and therefore removes the protection against acting on another object. |
| `spends` | The kind of limit that a change of the field uses. Every `decimal` field needs it. A price must be declared as `decimal`, because a price declared as `text` is not detected. |
| `savesOnlyWhenSubmitted` | A statement by the author of the declaration that the site saves nothing before the submission. |

Accessory buttons (`dismiss` and `edit.open`) are refused if they submit a form or lead to an undeclared address. Entries cannot have a fragment, because opening one may not load a new document.

Each refusal in the action log has a `criterion`, which names the rule, such as `write-limits`, `activity-window`, or `site-border`.

Sessions start only after the user has been away from the mouse and the keyboard for five minutes; `userAwayIn`, in the state of the service, contains the seconds that remain. If the user can no longer be detected, the service stops until a client with the right `manual` ends that state with `DELETE /manual`.

The policy has these limitations:

- If a script makes a confirmation dialog act on another listing, the service detects it only afterwards, and the effect is `unknown`.
- A site that saves while a form is being filled in is detected only by reading the listing again. Such a flow is not supported.
- Lists of listings divided into several pages are not supported. A list that is redrawn continuously may end the operation with `moved`.
- An interruption during the submission or the proof results in `unknown`.
- Physical input and the detection of the user are simulated in the tests.

### Taking over

`pause` stops the service from sending commands to Chrome and opens Chrome if it is not running, so that nothing interferes with the user, and persists until `resume`. There is no tool for either: only the user decides when the agents continue. `epoch` increases with each takeover, which allows a client to detect that the page may have changed.

On macOS and Linux the input goes through the DevTools Protocol and does not use the pointer of the system. Hence there is no automatic stop when the user moves the mouse.

### Security boundaries

- The service refuses to listen on addresses other than loopback and Tailscale, and the client refuses to send a key over plain HTTP to any other address.
- Every request needs a key. `Origin` is refused and `Host` is verified, which prevents a web page from using the service, including through DNS rebinding.
- Uploads are limited to the folder of the client, and downloads are refused.
- The state folder and its files are accessible only to the user, except on Windows, where they inherit the permissions of the folder that contains them.
- The project does not solve verification challenges, falsify browser characteristics, or rotate addresses. Contributions that add any of these will not be accepted.

## Tests

The tests need neither the network nor an account. `fake-market/` is a simulated marketplace that exercises the strict policy, and `examples/` contains its configuration and recipes. `test/local.test.ts` runs the generated file as an agent would, so build it first.

A test must protect behaviour that matters to users or to correctness.

To verify the package as `aitools` sees it, run this from the root of the repository:

```sh
aitools list .
aitools install . virtual-web-user -l -C "$(mktemp -d)" -n
```

## Known gaps

- `upload` waits for as many new pictures as files, so uploading a document ends with `expect_failed` even if the site accepted it.
- macOS, Windows, Google Chrome itself, and a visible window have not been tested. Physical input on Windows, planned for the strict policy, is not implemented: `src/chrome/windows-input.ts` only describes its duties.
