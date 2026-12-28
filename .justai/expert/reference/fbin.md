---
tags:
  - flownet
  - cli
  - fbin
  - binary
  - bun
  - compile
  - reference

summary: |
  The reference for `fbin`: how a Flownet program becomes one executable file and is installed
  so it runs by name (and as a service with fservice). It covers compiling with Bun (targets,
  the embedded source map, bytecode, trimming (--trim), the .env and bunfig.toml a compiled program loads, assets,
  Windows metadata, the macOS signature), the record written beside a binary, installing over a
  running copy, the registry and what `fbin list` says of each binary, the PATH on each system,
  `fnode install` and `fnet install`, what changed from earlier versions, and symptoms.

queries:
  # Questions
  - "How do I compile a Flownet program into one executable?"
  - "How do I cross-compile a Flownet program for Linux, macOS or Windows?"
  - "Which targets can fbin compile for?"
  - "Why does my compiled program read a .env file?"
  - "How do I stop a compiled program from loading .env?"
  - "Why does a crash of my binary point at /$bunfs?"
  - "How do I make a compiled program start faster?"
  - "How do I embed files in a binary?"
  - "Why does fbin list say version 0.0.0?"
  - "How do I update a binary a service is running?"
  - "Why was my service killed after I updated its binary on macOS?"
  - "What does fbin list mean by changed or missing?"
  - "How does fbin put ~/.fnet/bin on the PATH on Windows?"
  - "What is the .fbin.json file beside a binary?"
  - "What is the difference between fnode install and fnode cli:compile?"

  # Noun/keyword phrases
  - "fbin compile --target"
  - "bun-linux-x64 bun-darwin-arm64 bun-windows-x64 musl"
  - "--sourcemap --bytecode"
  - "fbin compile --trim"
  - "features.cli.trim"
  - "Why is my compiled binary 140 MB?"
  - "How do I make a compiled Flownet program smaller?"
  - "--no-autoload-dotenv --no-autoload-bunfig"
  - "--asset --exec-argv"
  - "--windows-icon --windows-title"
  - "<binary>.fbin.json"
  - "~/.fnet/metadata/binaries.json"
  - "fbin install --force"
  - "fbin list state"
  - "codesign ad hoc"

  # Imperative/task forms
  - "Compile a program for several systems"
  - "Install a binary over a running one"
  - "Put ~/.fnet/bin on the PATH"
  - "Check which installed binaries changed"

  # Symptoms
  - "Invalid Argument ''"
  - "killed 9 after updating a binary"
  - "exit 137 after fbin install"
  - "Text file busy"
  - "Bun is not on the PATH"
  - "is not a target"
---

# `fbin`

## What it is for

`fbin` is the middle link of what Flownet gives a program:

```text
fnode build / fnet build   →   fbin compile   →   fbin install   →   fservice register
the program                    one executable     ~/.fnet/bin        kept running
```

A compiled program carries its code and the Bun runtime in one file: it runs without the
project folder, without Bun installed, by its name. `fbin` compiles it, installs it in
`~/.fnet/bin`, keeps a record of what is installed, and puts that folder on the PATH.
`fservice manifest create` offers the installed binaries.

| Command | Does |
| --- | --- |
| `fbin compile [source]` | compile a program (default `./dist/cli/esm/index.js`) into `.bin/<name>` |
| `fbin install <binary>` | install it in `~/.fnet/bin` and record it |
| `fbin list` | list what is installed, and whether each file is still what was installed |
| `fbin uninstall <name>` | remove it and its record |
| `fbin setup`, `fbin path` | make `~/.fnet/bin` and put it on the PATH |
| `fbin backup`, `restore`, `cleanup` | the shell files (and the user PATH on Windows) fbin changed, and the binaries |

In a project, `fnode cli:compile` runs `fbin compile` on the built program, and `fnode install`
(`fnet install`) compiles and installs in one step.

## Compiling

`fbin compile` runs `bun build --compile` with the Bun that runs the CLI (`bun bin/fbin`), else
the `bun` on the PATH (`bun.exe` on Windows). The CLI installed as compiled executables
(Homebrew) needs a `bun` on the PATH. Its own file is never taken for Bun: run as Bun, a
compiled program cannot compile for its own machine ("Error writing standalone module graph:
InvalidObject"). An earlier version ran itself instead, exited 0, and passed the binary already
in `.bin/` off as the new one. The output file is removed before each build, so what is there
afterwards is what was built. What Bun 1.4.5 does, each tried:

| Option | Default | What it does |
| --- | --- | --- |
| `--target` | `auto` | where it runs. `auto`: this machine. Otherwise `<os>-<arch>[-musl]`, with or without `bun-`: `linux-x64`, `linux-arm64`, `linux-x64-musl`, `darwin-arm64`, `darwin-x64`, `windows-x64`, `windows-arm64`. Several with commas (`auto,linux-x64`): each gets `-<os>-<arch>` after its name. `linux`, `macos`, `windows` mean that system on this machine's architecture. Bun downloads a target's runtime once. |
| `--sourcemap` | on | the source map is embedded (compressed) in the executable: a crash points at the source (`index.js:12:9`), not at `/$bunfs/root/<name>:4:9`. It carries the source itself, readable from the file: give a binary to others with `--no-sourcemap`. The `.map` file this build writes beside it is removed. |
| `--bytecode` | off | parsing moves to build time: a faster start |
| `--trim` | on | Bun's `--trim` (experimental): the Bun and Node.js APIs the program never calls are left out (about 140 MB → 69–72 MB on Bun 1.5.0). On by default in `fbin compile`, `fnode`/`fnet cli:compile`, `fnode`/`fnet install`, and `bun run cli:compile`; `cli:compile:dev` stays untrimmed unless `features.cli.trim` is set. Turn off with `--no-trim` or `features.cli.trim: false`. No build-time warning is printed; at runtime, `ERR_FEATURE_REMOVED` adds a line naming both opt-outs. `eval` and `new Function` stay available for templates and dynamic JavaScript code. With trim, Bun does not load `bunfig.toml` unless `--autoload-bunfig` says so. |
| `--trim-locales` | | with `--trim`: keep only these locales, with commas (`en,de-AT`); implies `--trim` and wins over the default `true`. In a project: `features.cli.trim: { locales: [en, de-AT] }` |
| `--autoload-dotenv` | Bun's: on | **a compiled program loads `.env` from the folder it runs in.** A service with a `.env` in its working directory gets those variables. `--no-autoload-dotenv` stops it. |
| `--autoload-bunfig` | Bun's: on | the same for `bunfig.toml` |
| `--asset <path>` | | embed a file or a folder (repeatable). The program reads it under `import.meta.dir` (read-only). |
| `--exec-argv` | | runtime arguments the program starts with (`process.execArgv`) |
| `--windows-icon`, `-title`, `-publisher`, `-version`, `-description`, `-copyright` | | Windows metadata; set by Windows' API, so only when compiling on Windows |
| `--windows-hide-console` | | no console window |
| `--external` | | packages left out of the bundle (comma-separated) |
| `--minify` | | kept for compatibility: Bun always minifies a compiled program (`--compile` implies `--production`) |

**The macOS signature.** On Apple silicon a binary whose signature does not match its content
is killed (fnetai/cli#19). A macOS binary compiled on a Mac is checked
(`codesign --verify --strict`) and, when it does not verify, signed ad hoc again
(`codesign --force --sign -`). A macOS binary cross-compiled elsewhere is reported as unsigned:
sign it on a Mac before it runs. Bun's binaries are signed ad hoc: they run on the Mac that
made them. Distributing to other Macs needs a Developer ID signature, with the JIT entitlements
of the CLI's own `entitlements.plist`.

**The record.** Beside each binary, `<binary>.fbin.json`:

```json
{
  "name": "hello", "version": "1.2.3", "project": "hello", "projectDir": "/…/hello",
  "target": "bun-darwin-arm64", "host": true, "bun": "1.4.5", "cli": "1.44.0",
  "size": 89160066, "sha256": "…", "builtAt": "…",
  "sourcemap": true, "bytecode": false,
  "autoload": { "dotenv": "bun default (on)", "bunfig": "bun default (on)" },
  "signature": "verified"
}
```

The name and version are those of the package.json of the folder compiled in: a Flownet
project compiles in its `.workspace/`, whose package.json carries the project's name and the
version its program reports with `--version` when it runs from there (`fnode cli --version`).
A compiled program has no package.json beside its file; since 1.45.0 it says the name and
version its build was given (`npm::name`/`name`, `npm::version` or `0.1.0`), the same as
`fnode cli --version`. (A CommonJS program of the node runtime keeps the path it was built at,
and on that machine reads the package.json there.) Up to 1.44.0 it said `Unknown` (fnetai/cli#191). The record does not
depend on it.

## Installing

`fbin install <binary>` copies it into `~/.fnet/bin` (or links it, `--symlink`) and records it in
`~/.fnet/metadata/binaries.json`. An installed binary of the same name is replaced after a
question, or at once with `--force` or `--yes`.

- **Never written in place.** The new file is written beside the old one and renamed over it.
  An installed binary may be running, often as a service, and in-place writes break it:
  - Linux refuses to write a running executable (`Text file busy`).
  - On macOS a file written in place while it ran is killed the next time it starts. Tried:
    exit 137, SIGKILL. The kernel keeps the old file's signature for it. So the service
    restarted to run the new version would be killed at every start.

  Renamed into place, the running program keeps its old file until it ends, and its next start
  runs the new one. Restart the service to run it: `fservice restart`.
- **Windows** cannot rename over a running `.exe`, but can rename the running one. It is moved
  aside to `.fbin-aside.<name>.<time>` and removed by a later install once it no longer runs.
  If the new one cannot then be put in place, the old one is moved back. If even that fails,
  it is kept as `<name>.recovered-<time>` and the error says so. A later install sweeps only
  set-aside files, and half-copied files older than ten minutes. Uninstalling a
  running binary sets it aside the same way.
- **The version and project** come from the record beside the binary, and only when the
  record's SHA-256 is the copied file's. Nothing is run to ask.
  A binary compiled without `fbin compile` is recorded as `0.0.0`, with
  `versionSource: "unknown: compiled without fbin compile"`.
- A name is a file in `~/.fnet/bin`: no folder in it, no `..`, no control character, not
  starting with `.` (fbin's own working files do) or `-`, and on Windows no `< > : " | ? *`, no
  device name (`con`, `nul`, `com1`, ...) and no dot or space at the end. `fbin compile` in a
  project's `.workspace/` names the binary after the project's folder when `--name` is not given. It is
  checked before anything is compiled or written: `features.cli.bin: ../../x` cannot write
  outside `.bin/`.

## The registry and `fbin list`

`~/.fnet/metadata/binaries.json`:

```json
{ "binaries": { "<name>": { "path", "source", "created", "updated", "platform", "version",
  "project", "isSymlink", "sha256", "target", "bun", "cli", "builtAt", "projectDir" } },
  "lastUpdated": "…" }
```

It has the shape earlier versions wrote; fields are only added, so `fservice` and an older
`fbin` read it. It is written to a new file and renamed into place.

**One install or uninstall at a time.** A SQLite exclusive transaction lock on
`binaries.json.lockdb` is held from before a binary is put in place or taken away until its
record is written. So a binary is never in place without its record, and concurrent installs
all keep theirs. Because the lock is backed by OS file locking, if a run dies (Ctrl-C, killed)
the OS releases it at once with no pid file or manual removal. A run that cannot get the lock
within 30 s changes nothing and names the lock file. An older `fbin` (which used
`binaries.json.lock`) and a new `fbin` (which uses `binaries.json.lockdb`) running at the same
time do not see each other's lock.

A file whose text is not JSON is kept as `binaries.json.corrupt-<time>`, and a new one begins
(an earlier version began a new one and kept nothing). A file that cannot be read for a moment
is an error, and nothing is written over it. `fbin list` (and
`--json`) says of each binary:

| State | |
| --- | --- |
| `ok` | the file is there and is what was installed |
| `changed` | the file is there, and its SHA-256 is not the one installed |
| `missing` | the file is not there (a record of an earlier version whose file was removed by hand) |

`fbin uninstall <name>` removes the file, only if it is in `~/.fnet/bin`, and the record.

## The PATH

`fbin setup` (and `fbin path`) puts `~/.fnet/bin` on the PATH:

- **macOS, Linux:** one line in the shell's file (`.zshrc`, `.bashrc`, `config.fish`, ...).
  The shell is detected and confirmed, or picked. The file is backed up first, to
  `~/.fnet/backups/<time>/`. A file that already names the folder is left as it is.
- **Windows:** the user's PATH itself (`HKCU\Environment\Path`), whatever the shell. The folder
  is added once. The value is kept unexpanded (`%USERPROFILE%` stays) and with its kind. The
  value before is written to `~/.fnet/backups/<time>/configs/user-path.txt`. Windows is told the
  environment changed: a new terminal sees it. Earlier versions wrote a batch file running
  `SETX PATH "%PATH%;…"`, which cuts the value at 1024 characters and copies the machine's PATH
  into the user's.

## `fnode install` and `fnet install`

They compile the project's program (`.workspace/<name>/dist/cli/esm/index.js`) into
`.workspace/<name>/.bin/<name>` and install it, with the same code as `fbin compile` and
`fbin install`, in the same process. Earlier versions called `bun build` themselves and then
the `fbin` on the PATH. The name is `--name`, else `features.cli.bin`, else the project's
folder. Both accept `--ftag` and `--fworkspace` to select the workspace and evaluate tag-conditional
fields (such as `t::<tag>::features.cli.bin`) when reading `fnode.yml` / `fnet.yml`.

## What changed

The commands, their options and the registry's shape are the same.

| Before | Now |
| --- | --- |
| `--target linux|macos|windows` was passed to Bun, which refused it (`Invalid Argument ''`) | real targets; those three mean this architecture |
| no source map: a crash pointed into the minified bundle | an embedded source map |
| `--minify`/`--no-minify` | Bun always minifies; the option is accepted |
| the version was always `0.0.0`: `install` ran `require()` in an ES module under Node, which threw, and the error was caught; the binary it would have asked said `Unknown` anyway (fnetai/cli#191, fixed in 1.45.0) | the version and project from the compile record |
| `project` was the folder the command ran in (`.workspace`) | the project's name |
| an installed binary was written in place | written beside and renamed |
| `~/.fnet/bin-registry.json` was loaded by every command and used by none | not read |
| `fnode install` ran the `fbin` on the PATH | the same code, in process |
| Windows: `SETX` | the user's PATH, unexpanded, backed up |
| compiled MCP SDK v2 servers carried the SDK's unused Ajv validator | `fbin compile` checks `src/cli/index.js` (`packages: 'external'`) and the compiled entry (packages bundled) in one child `bun` (empty `--config`) and leaves Ajv out via `@modelcontextprotocol/server/_shims` for Flownet's own CLI entry (falls back to ordinary `bun build --compile` with a `Note:` if Core, `cli.extend`, a re-export, or any package imports `@modelcontextprotocol/server`; plain scripts and `@modelcontextprotocol/client` untouched) |

## Symptoms

| You see | Because | Do |
| --- | --- | --- |
| `error: Invalid Argument ''` from `fbin compile --target …` | an earlier fbin passed `linux`/`macos`/`windows` to Bun | update the CLI, or write `linux-x64` |
| a service killed at every start (exit 137, `Killed: 9`) after its binary was updated on macOS | the binary was written in place while it ran (an earlier fbin, `cp`) | install it again with today's fbin, or `rm` it and copy it; then restart the service |
| `Text file busy` installing on Linux | the same, refused by Linux | today's fbin renames |
| a compiled program sees variables nobody passed it | it loaded `.env` from the folder it runs in | `fbin compile --no-autoload-dotenv` |
| a crash points at `/$bunfs/root/<name>` | compiled without a source map | compile again (on by default) |
| `fbin list` says `changed` | the file in `~/.fnet/bin` is not the one installed | install it again; find what changed it |
| `fbin list` says `missing` | the file was removed without `fbin uninstall` | `fbin uninstall <name>` |
| version `0.0.0` | installed by an earlier fbin, or compiled without `fbin compile` | compile and install it again |
| `Bun is not on the PATH` | fbin compiles with Bun; the compiled CLI cannot be Bun for itself | install Bun |

## What it was tried with

`.github/scripts/fbin-lifecycle.mjs` runs in a home of its own, so it never touches the
`~/.fnet` of whoever runs it. On this Mac (macOS 27, Node 24.12, Bun 1.4.5) and in CI on
macos-latest, ubuntu-latest and windows-latest, it:

1. compiles a project laid out as a Flownet build: the record, no `.map` beside, the macOS
   signature;
2. runs the binary; a crash points at `index.js`; `.env` is loaded by default and not with
   `--no-autoload-dotenv`;
3. compiles with the old target name of the system, cross-compiles for another system and this
   one at once, and refuses an unknown target;
4. installs it, with version and project recorded and state `ok`;
5. installs a new version over a running copy: the copy is not killed, the installed file is
   the new version, and it starts again after the copy ended;
6. lists a changed file as `changed`, and a 0.x record whose file is gone as `missing`;
7. uninstalls it, also while it runs; keeps an unreadable registry aside; refuses a name with a
   folder in it before compiling; compiles with a compiled fbin: refused without a bun on the
   PATH, and with one the earlier output is replaced and the record names Bun's version;
8. puts the bin folder on the PATH: once in `.bashrc` (macOS, Linux); on Windows the user's
   PATH, keeping what was there unexpanded, and once.
