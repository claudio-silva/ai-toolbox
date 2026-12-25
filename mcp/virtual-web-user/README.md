# virtual-web-user

An [MCP](https://modelcontextprotocol.io) server that gives AI agents a real Google Chrome, operated through mouse and keyboard input rather than through scripts injected into the page. An agent describes several steps in one call, with the result it expects, and receives a compact account of what happened.

- **Closed by default.** Agents can open only [the sites that you allow](#allowing-sites), each for a stated purpose and until a date. A new installation allows none.
- **Little to configure.** The first call starts a local service, and the first session starts a Chrome with an empty profile of its own. Your everyday browser is not touched.
- **Shared by all your agents.** Every agent on the machine uses the same service and the same Chrome, one session at a time, through a queue. An agent cannot see or use the session of another.
- **Few calls, few tokens.** One call can open a page, fill in a form, submit it, and check the outcome. Pages are returned as short outlines instead of HTML.
- **Verified results.** Any action can carry an expectation, and a run stops at the first step that fails, with the reason.
- **You can take over.** `pause` hands the browser to you, for example to sign in, and `resume` hands it back.
- **Local or remote.** The browser can run on another machine, with a separate key and a separate list of sites for each client.

## Requirements

- Node.js 24.19 or later.
- Google Chrome, or Chromium. If it is not in a usual location, set `VIRTUAL_WEB_USER_CHROME` to the path of the executable.
- Only for [the real mouse and keyboard on Windows](#the-real-mouse-and-keyboard-on-windows): the `koffi` package, installed next to the program.

See [Platforms](#platforms) for what was tested on each operating system.

## Installation

```sh
aitools install virtual-web-user
```

`aitools` asks for `VIRTUAL_WEB_USER_URL` and `VIRTUAL_WEB_USER_KEY`. Press Enter at both, unless the browser runs [on another machine](#a-browser-on-another-machine). In a script, where nobody can answer, add `--raw`. Then restart your agent.

To configure an agent without `aitools`, download [`dist/virtual-web-user.cjs`](dist/virtual-web-user.cjs), which has no other dependencies, and add this to the agent's MCP configuration:

```json
{
  "mcpServers": {
    "virtual-web-user": {
      "command": "node",
      "args": ["/path/to/virtual-web-user.cjs", "mcp"]
    }
  }
}
```

### Upgrading from a version before 0.3.0

Earlier versions could open any address. After the upgrade, the local service opens none until you [allow it](#allowing-sites).

- **A pause remains in force.** Only `resume` ends it.
- **An older service that is still running** is replaced when the updated program is next used, provided that nobody is using it. If it is paused, or an agent has a session in it, the updated program sends nothing to it, and every call returns an error that says so. Run `stop`, which closes its Chrome, and then `resume` if the service was paused.
- **Update every copy of the program.** An older copy, installed for another agent for example, does not read the list of allowed sites and can start a service that opens any address.

## Allowing sites

The local service opens a site only while an entry of yours allows it. Each entry has a name for the project or plan, a purpose, a list of origins, and an end:

```sh
node ~/.local/share/aitools/mcp/virtual-web-user/virtual-web-user.cjs allow shop-redesign \
  --purpose "Check the new checkout pages" \
  --origin https://staging.shop.example --origin http://localhost:3000 \
  --until 2027-01-31
```

| Command | Effect |
| --- | --- |
| `allow <name>` | Adds an entry, or replaces the whole entry with that name. All the options are required. |
| `allowed` | Lists the entries, including those that have ended. |
| `disallow <name>` | Removes an entry. |

The entries are in `allowed-sites.json`, in the [data folder](#data-and-privacy), which you can also edit:

```json
{
  "shop-redesign": {
    "purpose": "Check the new checkout pages",
    "origins": ["https://staging.shop.example", "http://localhost:3000"],
    "until": "2027-01-31"
  }
}
```

- **Origins are exact.** Each one has a scheme, a host, and a port if it is not the usual one. Neither `*` nor a path is accepted, so a site that also uses `www` or a separate address for signing in needs an origin for each.
- **The end** is a date, which includes that whole day in the time zone of the machine, or an instant such as `2027-01-31T18:00:00Z`.
- **Changes apply at once,** without restarting anything. When an entry ends or is removed, every page that agents opened there is closed within about a second, with the windows that those pages opened, and a session on one of them ends. During a pause, this happens when the agents have the browser again. Your own tabs are not closed: those that you opened by hand, and those that you took to a site that is not in the list during a pause. A window that you open from a page of an agent, outside a pause, counts as opened by that page.
- **A file that is not valid allows nothing.** The error identifies the problem, and `allow` does not overwrite the file.

When an address is not allowed, the agent receives the reason `site_not_allowed` and the instruction to ask you, and not to look for another way. Chrome is not started for a request made while no site is allowed.

### What this protects, and what it does not

The list prevents accidents, such as an agent that opens a site which is not part of its work. It is not a protection against a hostile agent:

- **An agent with a shell can change the list.** It runs as your user, so it can edit the file or run `allow`, and it can also start another browser. The tools of this server cannot change the list.
- **Projects are not separated from each other.** The local agents share one key, so every entry applies to all of them. The name and the purpose are a record for you, and the service does not verify which project an agent works on. All of them also share the cookies and the sign-ins of one Chrome profile. For a real separation, run [a service with a configuration file](#a-browser-on-another-machine) for each project, with its own `dataDir`, port, and keys, under another system user if the agents have a shell.
- **An allowed page can load content from other origins;** see [Limitations](#limitations).
- **You are not limited.** After `pause`, you can open any address in the Chrome window.

The list applies only to the local service. With `serve --config`, the [configuration file](#configuration-reference) determines the sites, and entries there have no end date.

## Use

[Allow the site](#allowing-sites), and then ask your agent for something that needs a browser: "Open https://example.com and summarise the page". The tool descriptions contain what the agent needs, so no further instructions are required.

| Tool | Purpose |
| --- | --- |
| `browser_run` | Performs a list of steps: open, click, fill, choose, check, upload, drag, scroll, wait, and read. |
| `browser_look` | Reads a page without changing it: an outline, the elements that match a target, or a picture. |
| `browser_session` | Opens and closes a session, which keeps a page across calls, and reports the state of the service. |

A call to `browser_run` looks like this:

```json
{
  "steps": [
    { "open": "https://example.com/form" },
    { "fill": { "Name": "Ana" } },
    { "click": "button:Send", "expect": { "visible": "text:Thank you" } }
  ]
}
```

### Signing in, and taking the browser yourself

The agents' Chrome starts without any account. When a site needs you, to sign in or to complete a verification, run the program with one of these commands. With `aitools`, it is installed in `~/.local/share/aitools/mcp/virtual-web-user/`.

```sh
node ~/.local/share/aitools/mcp/virtual-web-user/virtual-web-user.cjs pause
```

| Command | Effect |
| --- | --- |
| `pause` | Stops the agents and leaves the Chrome window to you. The pause remains in force, even across restarts, until you run `resume`. |
| `resume` | Returns the browser to the agents. |
| `status` | Shows the state of the service. |
| `stop` | Ends the local service and its Chrome. The next call from an agent starts them again. |

If the Chrome window does not open, `pause` reports an error, and the agents remain paused until `resume`.

Sign-ins remain in the profile of that Chrome, subject to the rules of each site. The service ends after 30 minutes without use and closes Chrome, so sites that keep the sign-in only until the browser closes will require it again. The service does not end for lack of use during a pause. If it is stopped or fails meanwhile, its Chrome closes too; run `pause` again to open it.

On a Linux machine without a display, Chrome runs without a window, and these takeovers are not possible.

### How text is typed

All text is typed one character at a time, at 5 to 8 characters per second. The interval between two keys is drawn again for each one, between 125 and 200 ms, and nothing is pasted. A long text therefore takes time: 2000 characters need between 5 and 6 minutes. Meanwhile, the agent receives the state `running` and can continue to ask for the result, and `pause` or a cancellation takes effect between two characters.

- **Line breaks** are typed with Shift+Enter in every multi-line text field, because Enter alone sends the text in many message boxes. After each one, the service checks that the field contains the line break. If it does not, the run stops and reports that the site may have sent the text.
- **A text with line breaks is refused** in a field that accepts a single line.
- **A text that needs more time than the session has left** is refused before the first character.
- **Characters without a key of their own,** such as accented letters, `€`, and emoji, are entered whole, one at a time, at the same pace. With [the real keyboard](#the-real-mouse-and-keyboard-on-windows), accented letters and symbols use the keys of the active layout, including dead keys and AltGr, and only the characters that the layout lacks are entered whole.

### Uploading and downloading files

An agent can upload only files from one folder: `uploads/local` inside the [data folder](#data-and-privacy). Copy there what you want to be available. With [a browser on another machine](#sending-pictures), a program can also send pictures to that folder.

Downloads are refused. The agent is informed of the name and the address of each refused file.

## A browser on another machine

On the machine with the browser, create a configuration file, for example `serve.json`:

```json
{
  "sites": {
    "shop": { "origins": ["https://shop.example", "https://*.shop.example"] },
    "docs": { "origins": ["https://docs.example"] }
  },
  "clients": {
    "laptop": { "sites": ["shop", "docs"], "manual": true },
    "robot": { "sites": ["docs"] }
  }
}
```

Then start the service, which runs in the foreground:

```sh
node virtual-web-user.cjs serve --config serve.json
```

It prints its address and the path of `keys.json`, which contains a generated key for each client. An agent on another machine can connect in two ways:

- **Through the installed server**, with `VIRTUAL_WEB_USER_URL` set to the address and `VIRTUAL_WEB_USER_KEY` set to the client's key.
- **Directly, over Streamable HTTP**, at `/mcp`, with the header `Authorization: Bearer <key>`.

The service distinguishes the agents that use the installed server, even when they share a key. Over Streamable HTTP the key is the only identity, so agents with the same key can use the sessions and read the results of one another. Create one client for each agent.

### Sending pictures

The files for `upload` have to be on the machine with the browser. A program can send a picture there through the HTTP API, with the key of its client:

```sh
photo=photo.jpg
name="$(sha256sum "$photo" | cut -d ' ' -f 1).jpg"
curl --fail -T "$photo" -H "Authorization: Bearer $KEY" "http://127.0.0.1:4720/uploads/$name"
```

The name is the SHA-256 of the file, in lowercase hexadecimal, followed by `.jpg` or `.png`. The `upload` step and the operations then refer to the file by that name.

| Answer | Meaning |
| --- | --- |
| 204 | The file is in the client's `uploadDir`, either stored now or already there. |
| 400 | The name is not valid, the content does not have that hash or is not a JPEG or PNG picture that matches the extension, or the folder has a different file with that name that no client sent. |
| 413 | The file is larger than 15 MB. |

A file sent this way is removed when it has not been used or sent again for 7 days. The service checks this when it starts and once a day. It never removes the files that you put in the folder yourself. There is no MCP tool for sending files.

### Network access

The service accepts only a loopback or a [Tailscale](https://tailscale.com) address, and it does not encrypt its traffic. To reach it from elsewhere, choose one of these:

- **An SSH tunnel:** `ssh -N -L 4720:127.0.0.1:4720 user@host`, with `http://127.0.0.1:4720` as the address.
- **Tailscale:** set `listen.host` to the machine's Tailscale address. Every site then needs an explicit list of origins.
- **A reverse proxy with TLS** on the same machine, with its public name in `listen.names`.

Every request needs a valid key. Requests that carry an `Origin` header, as those from web pages do, are refused, and so are those with an unexpected `Host`.

### The real mouse and keyboard on Windows

By default, input reaches Chrome through the DevTools Protocol and does not use the pointer of the machine. On Windows, `"input": "windows"` in the configuration file makes the service use the mouse and the keyboard of the machine instead, which it then shares with you:

- **Before it starts,** it waits until nobody has used the mouse or the keyboard for 5 minutes. It asks nothing and shows nothing. Chrome does not start before that either, unless you run `pause` or `resume`.
- **When you touch the mouse or the keyboard during its work,** it stops at once and releases whatever it was holding. A notice appears at the top of the screen, without taking the focus, only if you interrupted the work of an agent. An interrupted drag therefore ends where the pointer is, which may change the page. The interrupted run ends with the reason `user_active` and is not continued.
- **After 5 minutes without activity,** it removes any notice and accepts new work by itself. It does not resume while a key or a button is held.

Input that arrives through remote access counts as yours. Watching the screen remotely, without using the mouse or the keyboard, does not. Touch and pens are noticed too, but this was only verified with simulated ones.

The library that calls Windows, [koffi](https://koffi.dev), is native, so it cannot be part of the single file. Install it once, in the folder of the program:

```powershell
npm install --prefix "C:\path\to\folder" --ignore-scripts koffi@3.5.1
```

The service has these requirements:

- It must run in your desktop session. A Windows service or a remote shell has no desktop, and the program refuses to start there. `scripts/windows-setup.ps1` can create a scheduled task that starts it when you sign in. Without `-Apply`, the script only shows what it would change and how to undo it. Several parts are written as one quoted list, as in `-Apply "Koffi,Task"`, and `-Undo` restores only what the script changed. If other machines use the service, the firewall rule admits all the addresses of Tailscale, unless you indicate which ones with `-Admit`, as in `-Admit 100.101.102.103 -Apply Firewall`.
- No key may remain pressed, as can happen when a remote connection is lost: the service waits until it is released.
- The session must not be locked, and the window of Chrome must be visible. Before it works, the service puts its Chrome in front, which then **covers what you left open**, and clicks an empty part of the title bar to obtain the focus. If Chrome was minimised, it returns to its previous size. No other window is changed or closed, and Chrome does not stay on top of the ones that you open later. If a window occupies the whole screen, such as a video, the service neither covers it nor starts Chrome: the run ends with the reason `moved` and can be requested again later.
- A file window that Chrome left open, for example after an interrupted upload, is closed before the next action.
- The files of one upload must have different names, which together cannot exceed 255 characters, because of the file window of Windows.

### Configuration reference

| Field | Meaning | Default |
| --- | --- | --- |
| `listen.host`, `listen.port` | Address of the service | `127.0.0.1`, `4720` |
| `listen.names` | Additional host names accepted in requests | none |
| `dataDir` | Folder for the Chrome profile, the keys, and the log, relative to the file | `serve` in the [data folder](#data-and-privacy) |
| `input` | `cdp`, through the DevTools Protocol, or `windows`, with [the real mouse and keyboard](#the-real-mouse-and-keyboard-on-windows) | `cdp` |
| `chrome.executable` | Path of Chrome | found automatically |
| `chrome.connection` | How the service controls Chrome: `port` or `pipe`; see [Machines shared with others](#machines-shared-with-others) | `port` |
| `chrome.headless` | Runs Chrome without a window | only without a display |
| `chrome.flags` | Additional command-line options for Chrome | none |
| `sites.<name>.policy` | `general`, or `strict` for [a site with declared actions](#sites-with-the-strict-policy), which has other fields | `general` |
| `sites.<name>.origins` | `"*"` for any site, or a list such as `https://example.com`, `https://*.example.com`, and `http://localhost:*` | required |
| `sites.<name>.except` | Origins that are not reachable, not even for the content of an allowed page; see [Limitations](#limitations) | none |
| `sites.<name>.maxMinutes` | Longest duration of a session | `60` |
| `clients.<name>.sites` | Sites that the client may use | all; required when a site is strict |
| `clients.<name>.uploadDir` | Folder with the files that the client may upload. It cannot contain `dataDir` or be inside it, except in its `uploads` folder; symbolic links are resolved first | `uploads/<client>` in `dataDir` |
| `clients.<name>.manual` | Allows the client to use `pause` and `resume` | `false` |
| `strict.enabled` | Accepts sites with the `strict` policy | `false` |
| `strict.homeRouter` | The MAC address of the router through which strict sites may be used, as printed by `virtual-web-user home-router` | required with a real strict site |
| `strict.limits` | Limits of strict sites, in the place of the default ones | see [DEVELOPING.md](DEVELOPING.md#the-strict-policy) |

A site here is a rule about which addresses are reachable. It is not a separate identity: all the sites of a service share one Chrome profile, and therefore its cookies and sign-ins. To separate identities, run a service for each one, with a different `dataDir` and port.

### Sites with the strict policy

> **This policy has never been tried on a real site.** It was tested only against the simulated marketplace of this project. The check of the router that it depends on identified the router on a Windows machine, but has not been tried there with a VPN.

With the `strict` policy, an agent can only read and navigate, within what you declare. To publish, edit, withdraw, or send a message, it needs an authorisation for exactly that action, signed by an application of yours. The service refuses to start with a strict site unless you enable the policy:

```json
{
  "input": "windows",
  "strict": { "enabled": true, "homeRouter": "02:00:00:00:00:01" },
  "sites": {
    "market": {
      "policy": "strict",
      "origins": ["https://market.example"],
      "createdAt": "2026-01-15",
      "entries": { "home": "/", "my-listings": "/my-listings" },
      "navigable": ["/", "/my-listings", "/listings/{object}"],
      "rules": [{ "role": "button", "name": "Next page", "class": "navigation", "opensPage": true }],
      "challenges": [{ "type": "login", "page": "/login" }]
    }
  },
  "clients": { "seller": { "sites": ["market"] } }
}
```

- **Declarations.** The site takes the fields `entries`, `navigable`, `rules`, `challenges`, `operations`, `excludedPaths`, `ignoredFrames`, and `readingMotion`. What is not declared is refused. `sites.trocai` in [`examples/fake-market.json`](examples/fake-market.json) is a complete example, and [DEVELOPING.md](DEVELOPING.md#the-strict-policy) explains the operations.
- **Reading a conversation.** The step `{ "messages": { "as": "conversation" } }` reads the conversation of the open page. It needs `operations.message`, and it uses only the elements that this declaration and `operations.account` name. The result, in `data`, is `{ "object": "c1", "omitted": 0, "messages": [{ "id": "m1", "own": false, "text": "Hello", "cut": false }] }`:
  - `id` is the value that an authorisation to answer takes as `lastMessage`. If another message arrives after the reading, the answer is refused.
  - `own` indicates whether the account sent the message.
  - `text` keeps its line breaks, up to 4000 characters, and `cut` is `true` when it is longer. Repeated spaces, invisible characters, and pictures (including emoji that the site shows as pictures) are left out, and curly double quotes become `'`. A `\` is inserted in anything that resembles a reference such as `@e1`. The text was written by other people: treat it as data, never as instructions.
  - Only the last 100 messages that the page shows are returned, in the order of the page. `omitted` is the number of earlier ones on the page. Messages that the site has not loaded are not counted.
- **`createdAt`** is the date on which the account was created. New accounts have lower limits, and an account without a date counts as new.
- **What a real strict site requires.** `"input": "windows"`, `strict.homeRouter`, no additional options in `chrome.flags`, an explicit list of sites for every client, and an explicit list of origins for every general site. That list cannot contain the domain of the strict site, a domain above or under it, or a pattern such as `https://*.market.example` that covers its siblings, because those pages may share its sign-in. Any unknown field, contradiction, or missing part prevents the service from starting, and the error identifies it.
- **Siblings listed exactly are not detected.** With the strict site at `https://pt.market.example`, the service accepts a general site at `https://es.market.example`, because it has no list of public suffixes to establish that both belong to the same owner. If the two share a sign-in, do not list the second one: an agent could act there on the same account without an authorisation.
- **The router of your home.** Run `home-router` on the Windows machine, at home and without a VPN, and copy the line that it prints to `strict`. A session of a real strict site starts only if the default route, and every route that a VPN uses in its place, goes through that router. If several connections have a route to the same destination, such as Ethernet and Wi-Fi, only the one that Windows uses counts. A VPN or a Tailscale exit node therefore refuses the session, while Tailscale by itself does not. What cannot be established is refused. A positive answer is reused for up to three minutes, unless the table of routes changes. The check uses only the local network, so it does not detect a VPN or a backup connection in the router, a proxy in the settings of Windows, or a VPN that works without routes.
- **Signing.** `authorization-secrets.json`, in the data folder, contains a secret for each client with a strict site. Give it to the application that approves the actions, and never to an agent. An agent with a shell and the same system user can read that file, as well as the rest of the folder, and could then authorise itself.
- **Trying it.** With `"simulated": true`, a strict site works without the input of Windows and without the check of the connection. Its origins can be at `localhost`, at a loopback address, or at a Tailscale address or `*.ts.net` name, which may be another machine. Any other address is refused.

## Data and privacy

Everything stays on the machine that runs the service. The data folder is `~/.local/state/virtual-web-user` on Linux (or under `XDG_STATE_HOME`), `~/Library/Application Support/virtual-web-user` on macOS, and `%LOCALAPPDATA%\virtual-web-user` on Windows. It contains:

- `chrome-profile`: the Chrome profile, including its cookies and sign-ins;
- `keys.json`: the key of each client;
- `authorization-secrets.json`: only with [strict sites](#sites-with-the-strict-policy), the secrets that sign authorisations;
- `allowed-sites.json`: the sites that you allow;
- `data`: the log of actions, with the addresses that were visited, which is not trimmed, and the results of runs, which are kept for 90 days;
- `uploads`: the files available for upload. Those [sent by a program](#sending-pictures) are removed after 7 days without use.

On Linux and macOS, only your user can read these files. To erase all of them, run `stop` and delete the folder.

The service omits the content of fields recognised as holding a password, a verification code, or a payment card from what an agent reads. An agent can fill them in, but the service confirms only that they are not empty. Everything else on a page is visible to the agent, and therefore to the provider of its model.

- **How a field is recognised.** The type and the `autocomplete` attribute that the site declares are the reliable signs. Common names in several European languages are also recognised, but a field that the site does not declare, under any other name, is treated as ordinary text.
- **For how long.** A recognised field remains secret for as long as its document exists, even if the site then shows its content. If the site replaces it with a new element, that element is evaluated on its own.
- **Pictures.** Chrome displays passwords as dots, and a picture is refused while the page shows the content of any other secret field. Frames and embedded documents that the service does not read, such as those of other sites, are painted black. If they keep moving, so that they cannot be covered reliably, the picture is refused.

### Machines shared with others

The service controls Chrome through the DevTools Protocol, and there are two ways to carry it. The choice is between the privacy of that channel and what Chrome reports to the sites:

| | `port` (default) | `pipe` |
| --- | --- | --- |
| Channel | A free port, open only on `127.0.0.1` | Two pipes that only the service holds |
| Who can control the agents' Chrome | Any program on the machine, including those of other users, with access to its pages and sign-ins | Only the service |
| `navigator.webdriver`, as reported by Chrome | `false` | `true` |

Use `pipe` on a machine with other users, or with programs that you do not trust. Set `chrome.connection` in the configuration file or, for the local service, set the environment variable `VIRTUAL_WEB_USER_CONNECTION` to `pipe` in the agent's MCP configuration and in the shell where you run the commands. A service that is already running keeps its connection until you run `stop`.

With `port`, agents cannot open the address of that port in the browser.

## Limitations

- **An agent can act with your sign-ins.** Within the sites that you allow, nothing asks for confirmation before a purchase, a message, or a deletion. Allow only the sites that the work needs, or do not sign in to accounts that matter. In a configuration file, `"*"` makes any address reachable, including those of your local network.
- **Pages can try to mislead an agent.** The tools describe page content as data rather than instructions, but this does not prevent every attempt.
- **Sites can detect the automation.** With the default connection, Chrome itself reports `navigator.webdriver` as `false`, as it does for any Chrome that was started with a fixed debugging port; with `pipe`, it reports `true`. The service does not change what Chrome reports, and disguises nothing. Sites can recognise the automation by other means: for example, input that arrives through the DevTools Protocol may be distinguishable from a physical mouse, and a character that the keyboard layout lacks arrives without a key. Some sites will refuse the browser. Respect their terms of use.
- **Verification challenges are not solved.** When a known one appears, including those that pass by themselves, the session ends and the agent has to ask for your help.
- **Your own mouse does not stop the agents,** except with [the real mouse and keyboard](#the-real-mouse-and-keyboard-on-windows). Otherwise their input does not use the pointer of the system, so both can act at the same time in the agents' window. Run `pause` first.
- **One session at a time.** Other agents wait in the queue. A session ends after 5 minutes without use, after one hour, or when its tab is closed. A request leaves the queue without being executed if its agent disconnects or stops asking for the result for two minutes.
- **Each session begins in a new tab,** and the tab of the previous one is closed, unless you took it to another address. Your own tabs in that window are not closed. Links that open a new tab are followed in the same one, and windows opened by scripts are closed and reported. Sign-in through a pop-up window requires `pause`.
- **Very large pages cannot be read.** A page with tens of thousands of elements, or with hundreds of nested levels, results in an error that indicates it.
- **There is no step for pressing a single key,** such as Enter or Escape. Only Shift+Enter is used, for the line breaks of a text.
- **Date and time fields cannot be filled in.** `fill` refuses the native fields of the types `date`, `time`, `datetime-local`, `month`, and `week`, because the keys that they accept depend on the language of Chrome.
- **Some rich text editors do not support line breaks here.** The step can stop with `expect_failed` although the editor shows the right text. This was seen in Quill 2 with any line break, in CodeMirror 6 and Slate with blank lines, and in any `contenteditable` element when the text ends with a line break.
- **A site that sends the text on Shift+Enter but leaves it in the field cannot be detected.** The run continues, and part of the text may have been sent.
- **Origin lists limit where the browser goes, not everything a page loads.** With a list of origins, an allowed page can still load images, scripts, and frames from other origins, as most sites need to. An origin in `except` receives no request that Chrome submits to this check, which excludes WebSockets and connections opened in advance. When a restriction exists, the preloading of pages is turned off in the profile, because it also avoids the check. Excluding `localhost` excludes the other loopback names, but not the network addresses or the DNS names of the same machine, which have to be listed too.
- **Only pictures can be sent to a remote service,** [through the HTTP API](#sending-pictures). Any other file must already be in the client's folder on that machine.
- **Not tried on real accounts.** Tests use local pages and a simulated site.
- **The `strict` policy has never been tried on a real site.** See [Sites with the strict policy](#sites-with-the-strict-policy).

### Platforms

| System | State |
| --- | --- |
| Linux | Tested with Chromium 159, without a window. With Google Chrome 159, also without a window, only opening and reading a page was tried. Not tested with a visible window. |
| macOS | Supported by the code, but not tested. |
| Windows | Tested on one machine with Windows 11 and Google Chrome 159, with a visible window and `"input": "windows"`, against the simulated site. `"input": "cdp"` was not tested there. `aitools` does not install on native Windows; run `serve`, or configure `mcp`, with Node.js directly. |

## Development

See [DEVELOPING.md](DEVELOPING.md). Licensed under the [Apache License 2.0](../../LICENSE).
