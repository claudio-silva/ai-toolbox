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

`koffi`, with which the input of Windows calls the system, is native and cannot be part of that file. It is a development dependency here, and `src/windows/koffi.ts` loads it from the folder of the program, only when `input` is `windows`. If it is missing, the error contains the exact command that installs it. Embedding the binary and extracting it at run time was rejected, because the user would then run a library that they did not install and that security software may block.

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
| `src/local/` | State folder, allowed sites, configuration file, detection of Chrome, and life cycle of the local service |
| `src/server.ts` | The HTTP API, authentication, and checks of `Host` and `Origin` |
| `src/service.ts`, `src/sessions.ts`, `src/runs.ts` | Startup, the queue, and the execution of requests |
| `src/executor.ts` | The steps |
| `src/uploads.ts`, `src/files.ts` | The files that clients send, their removal, and the copies made for each upload |
| `src/gate.ts` | The only path from the steps to Chrome |
| `src/hand.ts`, `src/input/` | Movement, clicks, and typing |
| `src/windows/` | The real mouse and keyboard of Windows, the watch of the user, and the notice |
| `src/chrome/` | The DevTools Protocol, including the closed list of methods in `methods.ts` |
| `src/home-router.ts` | The router through which Windows reaches the internet, for strict sites |
| `src/operation.ts`, `src/classify.ts`, `src/governor.ts` | The strict policy: declared operations, what a free step may do, and the limits |
| `src/conversation.ts` | The messages of a conversation, for the step `messages` and the operation `message` |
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

The self-check at startup accepts both connections. It records the options of Chrome, including the connection, in the `service_start` line of the log. The fence and the preloading setting do not depend on the connection. The internal configuration can also connect to the port of a Chrome that is already running, which the tests use. The pipes have been tested only on Linux.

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

### The input of Windows

`windows/input.ts` implements the same `InputDriver` as `chrome/cdp-input.ts`. The path and the rhythm come from `hand.ts`, `input/path.ts`, and `input/typing.ts`, so both drivers move and type in the same way. Only the last step differs: `SendInput` instead of a command to Chrome. Opening an address and going back still use the DevTools Protocol.

**Position.** Windows knows the exact area of the page (the child window `Chrome_RenderWidgetHostHWND`), and Chrome knows the scale. The area, the window, and the screen are verified before every event, so a window that moves or a resolution that changes in the middle of a drag ends it with `moved`. Windows leaves a Chrome that starts without the focus behind the active window, which can be the desktop itself. The driver therefore puts it in front, by making it a topmost window and at once a normal one again. Before that, and before it closes or restores a window, it verifies again that the user is away. Chrome can also come to the front by itself when it starts or opens a tab, so `sessions.ts` starts it only when the user is away, and refuses a session while a program occupies the whole screen: a window without a title bar that covers a screen and either has the focus or is in the place of Chrome. A program that keeps its title bar while it covers the screen counts as a maximised window. A minimised Chrome counts as being on the screen that it left. Before the first start, nobody knows on which screen Chrome will open: only the main screen and the window with the focus are examined, so Chrome could cover a video on a second screen that does not have the focus. The trials used a single screen. Windows does not give the focus to a program that lacks it, so the driver then clicks a point of the title bar for which `WM_NCHITTEST` answers `HTCAPTION`. It measures the page only afterwards, because Chrome may keep it hidden until it has the focus. It presses the button only if the pointer is still exactly at that point, since anywhere else in the window the click could reach the page.

**Keys.** `windows/keyboard.ts` derives the keys of each character from the active layout, with dead keys, AltGr, and Caps Lock. A character that the layout lacks is sent whole with `KEYEVENTF_UNICODE`, as the emoji panel does, and the page sees it without a key code. Nothing is pasted.

**Whose input it is.** Two low-level hooks see every mouse and keyboard event of the machine. The events of the service carry a random number in `dwExtraInfo`, and any other event belongs to the user. That number only serves to recognise the user; it does not hide the automation. The hooks do not see touch, pens, or the input of windows with more privileges. Windows still records the time of the last input, whatever the device, and that time is compared in two places. While the service sends nothing, the watch compares it with the last event that it saw: a difference that lasts for two checks, 50 ms apart, counts as the user. While the service works, its own events would hide the difference, so the driver reads the time right after each of its events. It must be exactly the time that the watch saw in that event, and must not change before the next one: any difference comes from the user. Windows gives both the same value: they never differed in 330,000 movements and 6,000 keys, half of them with all the cores busy. When a release finds the change, no other event may follow, so the driver itself reports it: until then, the watch would take the next events of the user as already reported. Before its first event in a session, the driver has nothing to compare with and depends on the watch, so a touch in the last 100 ms may only be noticed after that event, or after Chrome comes to the front. The time advances in steps of about 16 ms, so a touch that begins and ends in the same step as an event of the service leaves no difference. It is then noticed only if Windows also makes mouse events from it; otherwise the action goes on or, if the touch took the focus from Chrome, ends with `moved`, and the service does not pause until the next event of the user. A finger normally stays for several steps, but remote access could deliver a touch in an instant. The driver makes the same comparison before it reports that the window of Chrome moved or lost the focus, because a touch can take the focus first.

**Stopping.** The hook runs before the event reaches its destination. For the first event of the user, it sets a flag in shared memory and releases the button and the keys that the service holds. The driver reads that flag before and after every `SendInput`, and the hook discards the presses of the service that arrive meanwhile.

**A watch that does not see.** Windows calls the hooks before `SendInput` returns, so after each call the driver verifies that the watch saw the events that it has just sent. Otherwise the watch would miss the user as well, and the service stops until somebody runs `resume`. Only the events of that call count: one that was missed earlier, such as a release while the user arrived, says nothing about the present, and each new event proves again that the watch works. The count includes only events with the mark of the service, so an event of the user can never make up for a missing one. There is one exception: if a movement was not seen and the pointer did not leave its place, Windows discarded the event without reporting it, and the action ends with `moved`.

**The notice.** It appears only if the user, or a failure of the watch, interrupted work in progress. The store keeps that fact, so a restart neither loses the notice nor shows one without a reason.

**Threads.** The hooks and the notice have a thread each, because they are blocked inside Windows, and because the user would feel any delay of the hook. A thread runs the same single file as the program: `windows/thread.ts` recognises its role in `workerData`, and `cli.ts` does nothing outside the main thread. The watch releases the keys and the button of the service before the event of the user goes on, except when that event is itself of a button, or comes from touch or a pen: a release of the button sent from the watch at that moment made Windows stop for 0.3 to 0.6 seconds in the trials, and the watch did not see it. The thread of the notice then does the release, about a millisecond later.

**Priority.** Scheduled tasks run below the normal priority unless their settings specify another, so `windows-setup.ps1` sets it. At the default one, with both cores of the test machine busy, the watch once could not start within 15 seconds, and the main thread received the events of the user late. The mouse of the user was not slower: in both cases, an event took a median of 0.7 ms.

**Uploads.** The driver operates the file window with the keyboard: first the folder, and then the names of the files. The name box drops whatever exceeds 255 characters, without an error, so longer lists are refused, and the text is read back before Enter. This window is typed faster than a page, since no page can observe it. While it is open, Chrome receives no input. An upload that is interrupted can leave it open, even if it had not appeared yet at that moment, so the driver closes any file window of its Chrome before it starts an action.

### Files sent by a client

`PUT /uploads/<name>` has its own limit of 15 MB, so its route is registered before the limit of 1 MB that applies to all the others. The name is the hash of the content, which makes the request idempotent. Only the first bytes are checked to recognise a JPEG or a PNG; the picture is not decoded.

The table `sent_files` records the path and the last use of each file that a client sent. This record, and not the form of the name, is what distinguishes these files from those of the owner: a file that was already in the folder is not recorded when a client sends the same content, so it is never removed. The record is written before the file, so that a file left by a crash is also removed. Every upload goes through `Uploads.prepare`, which renews the last use.

`test/server.test.ts` covers the storage, the refusals, and the removal, on Linux. The route has not been tried on Windows.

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
- Only a later version replaces the running service, and only while no session, queue, or pause exists. Until then, both versions share it, unless it is older than [the list of allowed sites](#the-sites-of-the-local-service).
- `stop` waits for its process, which holds the profile until it ends.
- A variable whose value is its own placeholder, such as `$VIRTUAL_WEB_USER_URL`, counts as absent, because `aitools` writes placeholders for values that were not given.
- A configuration error is returned as the answer to every tool call. If the server failed to start instead, most agents would show no reason.

### The sites of the local service

The user requires that the local service open nothing by default, and that each use of the browser be allowed for a purpose and for a time. `local/allowed-sites.ts` reads and writes the list, and the README describes [what it protects](README.md#what-this-protects-and-what-it-does-not).

- `origins`, in the general policy, can be a function that returns the sites allowed at the moment. `whyNot` calls it for each address, and the fence for each request of Chrome. The file is read every time, because it is small, and because a copy in memory could be out of date.
- An agent may ask for nothing while its pages keep working, and a page can outlive its session: it can change its address, or open a window later. `chrome/agent-pages.ts` therefore records every page that the service opened, and every window opened by one of them, until the page closes. `Gate.enforce` runs every second, closes those whose site is no longer allowed, and ends the session if its page is one of them.
- The site of a page is the last allowed origin that it had. A `blob:` address contains its origin, a window without an address has the origin of the page that opened it, and the address of a navigation that the fence stopped does not count.
- After a pause, a recorded page at another site, which is not allowed, is one that the user took there, so the record drops it. Windows that appeared during the pause are never recorded, even if a page opened them by itself, because Chrome does not report who did it.
- Service workers outlive the pages, so the fence stops their requests when their site was allowed and is no longer. Such a site is one that agents visited since the service started, or one in an ended entry that is still in the list. After a restart of the service, the workers of an entry that was removed before it are therefore not recognised. A worker of any other origin belongs to a frame of an allowed page, and is not stopped.
- The refusal has a reason of its own, `site_not_allowed`. The adapter adds the instruction for the agent in `next`, outside `untrusted`, because the instruction comes from the service and not from a page.
- Chrome starts with the first session, and not with the service. Asking for the state of the service therefore opens no browser.
- `connect.ts` never uses a service older than 0.3.0 (`CLOSED_SINCE`), which would open any site. It does not end one that is paused either, because the user may be working in its Chrome.
- No tool, and no path of the HTTP API, changes the list.

### Agents that share a key

Agents of one machine use the same key. Each `mcp` process therefore generates an identifier and sends it with its requests, and sessions, their pages, and the results of runs belong to that identifier. It separates agents that behave as intended, and is not a protection against a program that has the key. Runs with an effect, which only the strict policy has, belong to the key, so that an agent that was restarted can recover their outcome.

`runs.ts` removes a queued request when the connection of its client closes and, under the general policy, when nobody has asked for its result for two minutes. A session that opens for a client that has left is closed.

### Policies

A policy belongs to a site in the configuration of the installation. No request, recipe, or tool can select or change it.

In the **general** policy, steps are unrestricted within the allowed origins, and the agent establishes the result with `expect`. The policy limits the pace, the duration of a session, and the addresses. The site name, the mode, and the epoch may be omitted from requests.

The **strict** policy is intended for sites where an unintended action has consequences. Most of the code about effects, authorisations, grants, recipes, and quotas belongs to it. It has never been tried on a real site, so `installation.ts` refuses it unless the owner sets `strict.enabled`. [The strict policy](#the-strict-policy) describes it. The declarations of a strict site in the installation file go unchanged to the schema in `config.ts`, which is their only definition and refuses unknown fields. The entry points `src/main.ts` and `src/mcp/main.ts` use the complete internal configuration, and only the tests run them.

When both exist in one installation, a strict origin must not be reachable through the general policy. Two mechanisms ensure this:

1. **Checks of addresses.** `open`, and links whose destination is known, are refused before any action.
2. **The fence.** The site decides where redirects, scripts, forms, and new windows lead, so `chrome/fence.ts` intercepts every request of the browser and blocks those that are not allowed. It is active only if a general site has restrictions. Service workers outlive the tabs of their site, and Chrome may start them again, so the fence also remains in force while no general site has the browser: it then blocks every request to a strict origin from a worker of any other origin. Chrome identifies the worker that makes each request. The fence is lowered while the user has the browser.

`test/general.test.ts` tries each way to a strict origin and examines what its server received, not what the service reported. Chrome does not submit WebSockets, connections opened in advance, or preloaded pages to the fence. `chrome/launch.ts` turns preloading off in the preferences of the profile when the fence is needed; the command-line options that were tried had no effect. A strict origin and an origin in `except` receive no other request. An origin that is only missing from an explicit list cannot be opened as a page, but an allowed page can load images, scripts, and frames from it.

A general site cannot be above or under the domain of a real strict one either (`sharingDomain` in `general.ts`), because its pages may share the cookies of the sign-in. Siblings are refused only when a pattern covers them: to recognise one that is listed exactly, the service would need the public suffix list.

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

The step `messages` reads the open conversation with the same declaration, and with the same function (`messagesIn`) that the operation `message` uses to compare `lastMessage`, so an identifier has the same meaning in both. The step fails, instead of returning an empty list, when the page shows no messages, does not identify the conversation, or shows another account. The line breaks come from `<br>`, from the CSS `display` of each element, and from `white-space-collapse`, which are part of every reading of a page. The declaration does not describe the list of conversations, so whether one is unread is not returned. The description of the MCP tools does not mention this step, because it is at its size limit. `test/conversation.test.ts` verifies the reading and the answer with the simulated marketplace, on Linux.

Accessory buttons (`dismiss` and `edit.open`) are refused if they submit a form or lead to an undeclared address. Entries cannot have a fragment, because opening one may not load a new document.

The limits are those of `policySchema`, in `config.ts`, which `strict.limits` replaces field by field, also inside each kind of write in `writes`: to change `publish.perDay`, for example, leaves the lower limit of a new account in force. The secret that signs authorizations is in a file apart from the keys, because an agent has its key and must not be able to authorise itself.

Before a session of a real strict site, `home-router.ts` reads the routes from Windows and identifies the router that has all of the wide ones: the default route and the large blocks into which a VPN divides it. Among routes to the same destination, only the one with the lowest metric counts (the metric of the route plus that of its interface), because Windows uses that one and may not know the router through the others. The user decided to use no external service, so the operator and the public address remain unknown. The session line of the log has the MAC address of the router in `network`, or `not-checked` for general and simulated sites.

Each refusal in the action log has a `criterion`, which names the rule, such as `write-limits`, `activity-window`, or `site-border`.

Sessions start only after the user has been away from the mouse and the keyboard for five minutes; `userAwayIn`, in the state of the service, contains the seconds that remain. If the user can no longer be detected, the service stops until a client with the right `manual` ends that state with `DELETE /manual`.

The policy has these limitations:

- If a script makes a confirmation dialog act on another listing, the service detects it only afterwards, and the effect is `unknown`.
- A site that saves while a form is being filled in is detected only by reading the listing again. Such a flow is not supported.
- Lists of listings divided into several pages are not supported. A list that is redrawn continuously may end the operation with `moved`.
- An interruption during the submission or the proof results in `unknown`.
- The automated tests simulate physical input and the detection of the user. [The trials on Windows](#trials-on-windows) use the real ones.

### Taking over

`pause` stops the service from sending commands to Chrome and opens Chrome if it is not running, so that nothing interferes with the user, and persists until `resume`. There is no tool for either: only the user decides when the agents continue. `epoch` increases with each takeover, which allows a client to detect that the page may have changed.

With `input: "cdp"`, the input does not use the pointer of the system, so there is no automatic stop when the user moves the mouse. With `input: "windows"`, the first event of the user causes the same state as `pause`, with the reason `user_active`, which ends by itself after `userQuietMs` without activity.

### Security boundaries

- The service refuses to listen on addresses other than loopback and Tailscale, and the client refuses to send a key over plain HTTP to any other address.
- Every request needs a key. `Origin` is refused and `Host` is verified, which prevents a web page from using the service, including through DNS rebinding.
- Uploads are limited to the folder of the client, and downloads are refused. A client can add to that folder only JPEG and PNG pictures, named after their hash.
- The state folder and its files are accessible only to the user, except on Windows, where they inherit the permissions of the folder that contains them.
- The project does not solve verification challenges, falsify browser characteristics, or rotate addresses. Contributions that add any of these will not be accepted.

## Tests

The tests need neither the network nor an account. `fake-market/` is a simulated marketplace that exercises the strict policy, and `examples/` contains its configuration and recipes. `test/local.test.ts`, `test/local-interrupted.test.ts`, `test/allowed-sites.test.ts`, and `test/strict-installation.test.ts` run the generated file as an agent would, so build it first.

A test must protect behaviour that matters to users or to correctness.

### Trials on Windows

The input of Windows needs a real desktop, so `test/windows.ts` is not part of the test suite. It uses the simulated marketplace and a temporary Chrome profile, waits until nobody has used the machine for five minutes, and ends if a person arrives. Run it in the session of the user, with one of these trials:

| Trial | What it verifies or measures |
| --- | --- |
| `page` | What a page sees of the published program: `navigator.webdriver`, WebGL, and whether the events are trusted |
| `published` | A withdrawal and a publication with two photos, with the published program and the steps that an agent would choose |
| `market` | The four declared operations, with real time and real input, and the memory in use |
| `speed` | Reading, pictures, and movement, with a normal and a maximised window |
| `user` | A simulated user, in another process, who arrives during a movement, a text, and a drag, holds a key, or clicks with Shift held; an interrupted upload; a window that moves; the notice; a restart |
| `touch` | A simulated finger, a pen, and a pen that hovers, during a movement and a text; a finger that stays and one that leaves at once, during a drag; the mouse that goes on moving afterwards |
| `focus` | Work that starts while the desktop, a maximised window, or one in full screen has the focus, and in a session whose Chrome is behind it or minimised; that no page receives the click that obtains the focus |
| `cycle` | The stop and the resumption with the real five minutes |

```sh
pnpm install
pnpm build
node test/windows.ts page
```

### The package in `aitools`

To verify the package as `aitools` sees it, run this from the root of the repository:

```sh
aitools list .
aitools install . virtual-web-user -l -C "$(mktemp -d)" -n
```

## Known gaps

- The `home-router` command has been run on one Windows machine, with Ethernet and Wi-Fi connected to the same router. It identified the router, and reading the routes took about 3 seconds. An exit node, a VPN, and the check before a session, with its use of `route print`, have not been tried there.
- `test/strict-installation.test.ts` runs a strict site from an installation file with the published program, but only with the simulated marketplace and `input: "cdp"`. The strict policy from such a file, with the input of Windows, has not been tried.
- `upload` waits for as many new pictures as files, so uploading a document ends with `expect_failed` even if the site accepted it.
- macOS and a visible window on Linux have not been tested, and neither has `input: "cdp"` on Windows. With Google Chrome on Linux, only opening and reading a page was tried.
- Touch and pens have only been tried with the simulated devices of Windows. In the last run, all 24 touches paused the service, and a button that it held was released within 93 ms. A touch that ended in under a millisecond was missed in 4 of 6 drags of an earlier run: the run ended with `moved`, and the service did not pause. One movement of the service that was already under way arrived 29 ms after a touch. Real devices, and those of remote access, have not been tried.
- The trials on Windows simulate the user with another process. A person who arrives through remote access in the middle of an action, a real change of resolution during a drag, and a locked session have not been tried.
- The upgrade from version 0.2.0 was tried once by hand, on Linux, with the published file of that version, both paused and idle. The tests only simulate an older version by its announced number.
- The scheduled task of `windows-setup.ps1` uses the identity of the process since 0.3.0, because its creation failed over SSH. The corrected script has not been run yet.
