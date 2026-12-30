---
tags:
  - flownet
  - cli
  - app
  - api
  - program
  - forms
  - bun
  - rust
  - window
  - desktop
  - how-to

summary: |
  How to give a Flownet flow project (Bun or Rust) an embedded browser page served by its own
  program (`--cli-mode app`). Turn on `features.cli.app.enabled: true`, write the page in the
  `app` flow, and call program-side flows with `call: api:<flow>`. The build embeds `dist/app`
  inside the compiled binary (Bun `$bunfs` or Rust `include_bytes!`), serves it on `127.0.0.1`
  with Host/Origin protection, supports `File`/`Blob` uploads via multipart, and shuts down
  gracefully on `SIGTERM`/`SIGINT`. `fnet window` opens the page in a small Tauri 2 window without
  a port, and `fnet window:compile` makes the file to give away (`.app`, `.exe` installer, `.deb`,
  AppImage).

queries:
  - "How do I give a Flownet program a browser page?"
  - "How do I use --cli-mode app?"
  - "How does call: api:<flow> work?"
  - "Can a Rust flow have a browser UI with forms?"
  - "How do I upload a file from the page flow to a program flow?"
  - "How do I return a 409 refusal error from an api flow?"
  - "How do I test a page flow that calls api:<flow> with fnet play?"
  - "Can a program with a page be used without a port?"
  - "How do I put an image or another file next to the page of my program?"
  - "How do I open my flow's page in a desktop window?"
  - "How do I make a desktop app from a Flownet project?"
  - "Why is the window a program of its own?"
  - "What do I need to install for fnet window?"
  - "Why does a link in my window open in the browser?"
  - "Why is there no AppImage for a Bun project?"
  - "--cli-mode app"
  - "--app-transport stdio"
  - "features.cli.app.enabled"
  - "features.cli.app.window.enabled"
  - "fnet window"
  - "fnet window:compile"
  - "Tauri"
  - "call: api:"
  - "App ready at http://127.0.0.1:"
---

# Give a program a browser page (`--cli-mode app`)

A flow project can ship a browser interface embedded right inside its command line program —
on both the **Bun** and **Rust** runtimes — with no separate web server and no loose static
files beside the binary.

## 1. Enable app mode in `fnet.yml`

```yaml
name: my-app
features:
  runtime:
    type: bun   # or rust
  cli:
    app:
      enabled: true
      # optional: list flows exposed under POST /api/<flow> even without a direct call: api: step
      # flows: [extra]
      # optional: allowed extra origins (repeatable via --cli-app-origin)
      # origin: ["https://app.example"]
```

On a Rust flow project, `features.cli.app.enabled: true` tells the build to compile only the
page subgraph (`app` and flows it reaches) via Bun inside `.workspace/<ws>/.page/`, then embed
the built files (`*.map` excluded) directly into the Rust binary with `include_bytes!` and zero
extra crates. To put images or other static files next to the page so `--cli-mode app` embeds
and serves them on both Bun and Rust, copy them into `./dist/app/esm/…` with
`features.copy.options.targets` (`ship-files-that-are-not-code-with-the-build.md`).

## 2. Call program flows from the page with `call: api:<flow>`

Write the UI in the `app` flow (forms, buttons, state) and call backend flows on the program
side with `call: api:<flow>` (`main` is still required):

```yaml
main:
  steps:
    - say:
        return: Open the page with --cli-mode app

app:
  steps:
    - ask:
        form: npm:@fnet/form-text
        props:
          title: Your name
        result: answer
    - greet:
        call: api:greet
        args:
          name: v::answer
        result: reply
    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::reply
```

The `greet` flow runs on the program side — write its expression in the project's runtime:

```yaml
# Bun
greet:
  params:
    - name
  steps:
    - done:
        return: 'e::`Hello, ${v.name}`'
```

```yaml
# Rust
greet:
  params:
    - name
  steps:
    - done:
        return: 'e::format!("Hello, {}", v::name.as_str().unwrap_or(""))'
```

- **Graph split:** `call: api:` is allowed only inside `app` (or flows reached from `app`). On
  Rust, page flows and program flows must be disjoint — a flow cannot belong to both sides, and
  page flows cannot read `engine.secret(...)` or `context.secret`.
- **Files:** `File` and `Blob` values inside `args` are automatically encoded as a single
  `Uint8Array` `multipart/form-data` request (part `args` first, file parts addressed by RFC
  6901 JSON pointers, up to 64 files). The program writes them into a per-run temp directory and
  deletes that directory as soon as the flow finishes or the server shuts down.
- **Return values:** a flow with no `return:` answers `204 No Content`; `return: null` answers
  `200` with JSON `null`.
- **Refusals vs failures:** raising `{ status, name }` with status in
  `400, 403, 404, 409, 410, 422` answers that status with `{ "error": "flow.refused", "name": "..." }`
  (when `name` matches `^[a-z0-9._-]{1,64}$`). Any other error answers `502` with
  `{ "error": "flow.failed" }` and logs the details to stderr only.
- **JSON edge cases:** Rust refuses `1e400` and a lone `\ud800` in the JSON (`400`), while Bun
  takes them; a Rust flow keeps `1.0` and the key order as sent.

## 3. Run the program

```bash
fnet cli --cli-mode app --cli-port 0
```

- Port precedence: `--cli-port` > `<BIN>_PORT` > `PORT` > `cli.port` > `3000`.
- Default bind host: `127.0.0.1` (loopback only; `Host` checked -> `421 host.unknown`, `Origin` /
  `Sec-Fetch-Site` checked on `/api/` -> `403 request.forged`).
- Prints one readiness line on stdout: `App ready at http://127.0.0.1:<port>/`.
- On `SIGTERM` / `SIGINT`: stops accepting new connections, cancels active runs, lets in-flight
  responses finish (up to 10 s), cleans up temp directories, and exits `0`.

### Behind a reverse proxy

Page mode has **no login**. Anyone who can reach the port can call every open flow; with
`--cli-host 0.0.0.0` that means the whole network, so something in front has to decide who
comes in.

- **Proxy keeps `Host` (for example `Host: app.example`, `Origin: https://app.example`):**
  when bound to `--cli-host 0.0.0.0`, no extra flag is needed — any valid `Host` is accepted
  and `Origin` only has to match it (over `http` or `https`).
- **Proxy rewrites `Host` (or you bind to `127.0.0.1`):** pass the public origin once via
  `features.cli.app.origin` or `--cli-app-origin`:

```bash
fnet cli --cli-mode app --cli-host 127.0.0.1 --cli-port 8080 --cli-app-origin https://app.example
```

Trailing slashes and default ports (`:80`, `:443`) on the named origin are normalized at
startup; paths, queries, or non-`http(s)` schemes exit `1` with an error message.

### Without a port: `--app-transport stdio`

Pass `--app-transport stdio` (default: `http`) when a window or host program talks to the
program directly over standard input and output instead of opening a local TCP port:

```bash
fnet cli --cli-mode app --app-transport stdio --cli-app-origin fnet://localhost
```

- **No port bound:** stdout carries protocol frames only; `App ready` and all flow/step prints
  go to stderr. Child processes started by steps never inherit the protocol stdin.
- **Custom scheme origin (stdio only):** `--cli-app-origin` accepts custom schemes such as
  `fnet://localhost` (or `http://fnet.localhost` on Windows) only with `--app-transport stdio`.
  HTTP mode still refuses non-`http(s)` origins at startup.
- **Shutdown:** keep stdin open as long as you wait for an answer; closing stdin is the
  signal to shut down. Closing stdin triggers the same graceful shutdown as `SIGTERM` / `SIGINT`
  (cancel active runs, stop schedules, clean temp dirs, kill child trees, exit `0`) under one
  shared 10 s deadline — even if the host stops reading stdout. An unreadable or truncated
  frame prints one line on stderr, cleans up, and exits `1`.
- **Unknown transport:** any value other than `http` or `stdio` prints one line on stderr and
  exits `1`.

#### Frame format

Both directions send binary frames:

| Field | Size | Notes |
| --- | --- | --- |
| `id` | 4 bytes (`u32` BE) | Request number chosen by the host; reusable after the response's `end` frame |
| `kind` | 1 byte (`u8`) | `1` = `head` (JSON, <= 64 KiB), `2` = `data` (bytes, <= 256 KiB), `3` = `end` (length `0`) |
| `len` | 4 bytes (`u32` BE) | Byte length of `payload` |
| `payload` | `len` bytes | Request `head`: `{ method, path, headers }`; response `head`: `{ status, headers }` |

Responses to `HEAD` send `head` and `end` with zero `data` frames. Query strings on `path`
(for example `/api/echo?a=1` or `/app.js?v=2`) are stripped before routing.

#### Example exchange

```js
// ask.mjs — run as:
//   bun ask.mjs ./.bin/my-program
//   bun ask.mjs bun dist/cli/esm/index.js
import { spawn } from 'node:child_process';
const [command, ...args] = process.argv.slice(2);
const frame = (id, kind, data = Buffer.alloc(0)) => {
  const b = Buffer.allocUnsafe(9 + data.length);
  b.writeUInt32BE(id, 0); b.writeUInt8(kind, 4); b.writeUInt32BE(data.length, 5);
  data.copy(b, 9); return b;
};
const p = spawn(command, [...args, '--cli-mode', 'app', '--app-transport', 'stdio', '--cli-app-origin', 'fnet://localhost'], { stdio: ['pipe', 'pipe', 'inherit'] });
const head = Buffer.from(JSON.stringify({ method: 'POST', path: '/api/echo', headers: { host: 'localhost', origin: 'fnet://localhost', 'content-type': 'application/json' } }));
const body = Buffer.from(JSON.stringify({ note: 'hello' }));
p.stdin.write(frame(1, 1, head));
p.stdin.write(frame(1, 2, body));
p.stdin.write(frame(1, 3));
let buf = Buffer.alloc(0);
p.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 9 && buf.length >= 9 + buf.readUInt32BE(5)) {
    const len = buf.readUInt32BE(5);
    const kind = buf.readUInt8(4);
    const payload = buf.subarray(9, 9 + len).toString('utf8');
    buf = buf.subarray(9 + len);
    if (kind === 1 || kind === 2) console.log({ kind, payload });
    if (kind === 3) p.stdin.end();
  }
});
```

Output against a Bun program with an `echo` flow:

```text
App ready
{
  kind: 1,
  payload: "{\"status\":200,\"headers\":{\"content-type\":\"application/json; charset=utf-8\",\"cache-control\":\"no-store\",\"x-content-type-options\":\"nosniff\"}}",
}
{
  kind: 2,
  payload: "{\"note\":\"hello\"}",
}
```

## 4. Show the page in a desktop window (`fnet window`)

The window is a program of its own so one window serves both Bun and Rust, nothing of Tauri enters
a program that goes to a server, and no local TCP port is opened. When the window is gone for
whatever reason, the program sees the end of its input and ends with everything below it.

To open the page inside a small Tauri 2 window that talks to the program over
`--app-transport stdio` (no local TCP port, no Tauri globals exposed to the page), turn on
`features.cli.app.window.enabled: true` alongside `features.cli.app.enabled: true`:

```yaml
name: my-app
features:
  runtime:
    type: bun   # or rust
  cli:
    app:
      enabled: true
      window:
        enabled: true
        title: Damage report              # default: project name
        identifier: com.example.damage    # default: ai.flownet.local.<name>
        width: 960                        # default: 960
        height: 720                       # default: 720
        icon: ./icon.png                  # optional PNG icon relative to project root
```

- **Zero change to the program:** `window.enabled: true` does not alter a single byte of the
  built program. Turning it on without `features.cli.app.enabled: true` stops the build.
- **Commands:**
  - `fnet window` builds the program and the window crate inside `.workspace/<ws>/.window/`,
    then opens the window.
  - `fnet window:compile` prepares an unsigned distributable bundle (`.app` on macOS, NSIS `.exe`
    installer on Windows, `.deb` and AppImage for Rust on Linux using `APPIMAGE_EXTRACT_AND_RUN=1`,
    or `.deb` for Bun on Linux because `linuxdeploy` corrupts Bun standalone executables) using
    `@tauri-apps/cli` installed locally inside `.workspace/<ws>/.window/`.
- **Identifier:** `identifier` determines where the WebView stores `localStorage`; keep it
  stable across releases and set your own reverse-DNS ID before distributing (`window:compile`
  warns when using the default `ai.flownet.local.<name>`).
- **Prerequisites:** Cargo with `rustc` 1.92.0 or newer, and on Linux `pkg-config` plus the
  `webkit2gtk-4.1` development headers. Missing tools are reported before building.
- **Lifecycle:** closing the window hides it immediately, closes stdin to trigger graceful
  shutdown, waits up to 10.5 s, and terminates any leftover process tree (process group on
  Unix, Job Object on Windows). If the program fails to start or exits on its own, the window
  terminates any leftover child processes, displays a notice with its exit code and recent
  stderr lines, and stays open until you close it. Links to external sites (`http:`, `https:`,
  `mailto:`) open in the system browser. Pages of other sites cannot be shown in a frame.
- **Known desktop behavior:** when launched from Finder or a desktop menu, the program has a
  minimal `PATH`, a different working directory, and no interactive shell environment; stderr
  written by the program is not shown in a GUI launch. On Windows the program is started
  without a console window of its own.

  | Behavior | macOS | Linux | Windows |
  | --- | --- | --- | --- |
  | Cookies | Not kept (`fnet://` scheme); use `localStorage` | Not kept (`fnet://` scheme); use `localStorage` | Kept (`http://fnet.localhost/`) |
  | Foreign page in `<iframe>` | Not shown; gets `403` from program | Not shown; gets `403` from program | Shown (WebView2 does not ask about frames); gets `403` from program |
  | `window.open` without a click | Opens in browser | Blocked | Opens in browser |
  | Covered window timers | Keep running on macOS 14+ (`Throttle`); may pause on older macOS | Keep running | Keep running |

## 5. Test it with `fnet play`

In a `$play` list, set `server: true` (or `server: { mode: app, port: 0 }`) so `fnet play`
starts the program in `--cli-mode app`, reads the ready line, and points the JSDOM page at it:

```yaml
$play:
  entry: app
  server: true
  steps:
    - screen: ...
```

## Related

- `reference/program.md` — all `--cli-mode` options
- `reference/forms.md` — forms, `app` flow, and `call: api:<flow>`
- `reference/rust.md` — Rust flows with an embedded page
- `reference/play.md` — testing pages with `fnet play`
