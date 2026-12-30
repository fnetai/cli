---
tags:
  - flownet
  - cli
  - window
  - desktop
  - tauri
  - app
  - bun
  - rust
  - packaging
  - how-to

summary: |
  How to make a desktop app from a Flownet flow project (Bun or Rust) with `fnet window` and
  `fnet window:compile`. Turn on `features.cli.app.window.enabled: true` alongside
  `features.cli.app.enabled: true` to open the project's embedded page inside a small Tauri 2
  window over `--app-transport stdio` with no local TCP port. The window is a separate program
  so one window serves both Bun and Rust and nothing of Tauri enters a server build. Covers
  prerequisites (`rustc` 1.92.0+, Linux `webkit2gtk-4.1`), configuration keys, distributable
  bundles (`.app`, NSIS `.exe`, `.deb`, AppImage for Rust), lifecycle, and OS differences.

queries:
  - "How do I make a desktop app from a Flownet project?"
  - "How do I open my flow's page in a desktop window?"
  - "How do I package a Flownet flow as a .app, .exe installer, .deb, or AppImage?"
  - "Why is the window a program of its own?"
  - "What do I need to install for fnet window?"
  - "Why does a link in my window open in the browser?"
  - "Why is there no AppImage for a Bun project?"
  - "Do cookies or localStorage work in fnet window?"
  - "features.cli.app.window.enabled"
  - "fnet window"
  - "fnet window:compile"
  - "Tauri"
  - "desktop window"
  - "window:compile"
---

# Open the page of a flow in a desktop window (`fnet window`)

To make a desktop app from a Flownet flow project (Bun or Rust), turn on one key —
`features.cli.app.window.enabled: true` (alongside `features.cli.app.enabled: true`) — and
run two commands: `fnet window` to build and open it during development, or
`fnet window:compile` to produce a distributable bundle (`.app`, NSIS `.exe` installer,
`.deb`, or AppImage for Rust). You need Cargo with `rustc` 1.92.0 or newer, plus `pkg-config`
and the `webkit2gtk-4.1` development headers on Linux. The window is a small Tauri 2 program
of its own so one window serves both Bun and Rust, nothing of Tauri enters a program built for
a server, and no local TCP port is opened — when the window closes or crashes, the program
sees the end of its stdin and exits with all of its child processes.

## 1. Enable the window in `fnet.yml`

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
        title: My App                     # default: project name
        identifier: com.example.myapp     # default: ai.flownet.local.<name>
        width: 960                        # default: 960
        height: 720                       # default: 720
        # icon: ./icon.png                # optional PNG icon relative to project root
```

Pair it with a minimal `src/index.yml`:

```yaml
main:
  steps:
    - done:
        return: Open the page with fnet window

app:
  steps:
    - greet:
        call: api:greet
        args:
          name: World
        result: reply
    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::reply

greet:
  params:
    - name
  steps:
    - done:
        return: 'e::`Hello, ${v.name}`'
```

On a Rust flow project, write `greet`'s expression in Rust:

```yaml
    - done:
        return: 'e::format!("Hello, {}", v::name.as_str().unwrap_or(""))'
```

## 2. Build, open, and package

```bash
# Build the program and the window crate in .workspace/<ws>/.window/, then open the window
fnet window

# Produce an unsigned distributable bundle using @tauri-apps/cli installed in .workspace/<ws>/.window/
fnet window:compile
```

- **Zero change to the program:** `window.enabled: true` does not alter a single byte of the
  built program. Turning it on without `features.cli.app.enabled: true` stops the build.
- **No Tauri globals in the page:** the window talks to the program exclusively over
  `--app-transport stdio` (custom scheme `fnet://localhost`, or `http://fnet.localhost` on
  Windows) with no local TCP port.
- **Outputs of `fnet window:compile`:**
  - macOS: `.app`
  - Windows: NSIS `.exe` installer
  - Linux (Rust): `.deb` and AppImage (run with `APPIMAGE_EXTRACT_AND_RUN=1` where FUSE is absent)
  - Linux (Bun): `.deb` only (`linuxdeploy` corrupts Bun standalone executables)
- **Identifier:** `identifier` determines where the WebView stores `localStorage` and where a
  packaged app starts its program (created if missing, so relative files — and `.env` for Bun
  programs — live there):
  - macOS: `~/Library/Application Support/<identifier>`
  - Linux: `$XDG_DATA_HOME/<identifier>` (or `~/.local/share/<identifier>`)
  - Windows: `%APPDATA%\<identifier>`

  `fnet window` during development starts the program in the workspace folder
  (`.workspace/<ws>/`). Keep `identifier` stable across releases and set your own
  reverse-DNS ID before distributing (`window:compile` warns when using the default
  `ai.flownet.local.<name>`). See `where-does-a-desktop-app-keep-its-files.md` for details.

## 3. Prerequisites

- Cargo with `rustc` 1.92.0 or newer.
- On Linux: `pkg-config` and the `webkit2gtk-4.1` development headers (plus GTK 3 and
  appindicator headers required by Tauri 2).
- On Windows: Visual Studio C++ build tools and Windows SDK (`rc.exe` is located automatically
  on ARM64 and x64).

Missing tools are reported before building.

## 4. Lifecycle and OS behavior

Closing the window hides it immediately, closes the program's stdin to trigger graceful
shutdown, waits up to 10.5 s, and terminates any leftover process tree (process group on Unix,
Job Object on Windows). If the program fails to start or exits on its own, the window
terminates any leftover child processes, displays a notice with its exit code and recent
stderr lines, and stays open until you close it. Links to external sites (`http:`, `https:`,
`mailto:`) open in the system browser. Pages of other sites cannot be shown in a frame.

When launched from Finder or a desktop menu, the program has a minimal `PATH`, a different
working directory, and no interactive shell environment; stderr written by the program is not
shown in a GUI launch. On Windows the program is started without a console window of its own.

| Behavior | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Cookies | Not kept (`fnet://` scheme); use `localStorage` | Not kept (`fnet://` scheme); use `localStorage` | Kept (`http://fnet.localhost/`) |
| Foreign page in `<iframe>` | Not shown; gets `403` from program | Not shown; gets `403` from program | Shown (WebView2 does not ask about frames); gets `403` from program |
| `window.open` without a click | Opens in browser | Blocked | Opens in browser |
| Covered window timers | Keep running on macOS 14+ (`Throttle`); may pause on older macOS | Keep running | Keep running |

## Related

- `give-a-program-a-browser-page.md` — `--cli-mode app`, `call: api:<flow>`, and `--app-transport stdio`
- `reference/forms.md` — forms, `app` flow, and `call: api:<flow>`
- `reference/rust.md` — Rust flows with an embedded page
