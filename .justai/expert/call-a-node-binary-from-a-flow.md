---
tags:
  - flownet
  - flow
  - call
  - bin
  - rust
  - python
  - bun
  - fbin
  - cross-runtime

summary: |
  A step with `call: bin:<name>` in a Bun flow runs an `fbin`-installed Flownet binary
  (Rust, Python, or Bun) over the `call/1` protocol. Supports `args:`, `timeout:` (new
  duration grammar), `maxBytes:`, `env:`, and `cwd:`, with structured `BinaryNotCallable`,
  `BinaryCallError`, `InputError`, and callee `FlowError` error handling.

queries:
  # Questions
  - "How do I call a Rust node from a flow?"
  - "How do I call a Python node from a flow?"
  - "How does a flow call a compiled binary?"
  - "How do I call an fbin-installed binary from a flow?"
  - "How do I compose Rust, Python, and Bun nodes in one flow?"
  - "What options does call: bin: accept?"
  - "What errors can call: bin: throw?"
  - "How does timeout work on call: bin:?"
  - "How does call: bin: work on Windows?"
  - "Why does call: bin: verify sha256 before spawning?"

  # Noun/keyword phrases
  - "call: bin:"
  - "call: bin:<name>"
  - "bin: protocol"
  - "BinaryNotCallable"
  - "BinaryCallError"
  - "call/1 flow step"
  - "timeout duration grammar"
  - "maxBytes"
  - "OUTPUT_TOO_LARGE"
  - "INVALID_OUTPUT"

  # Imperative/task forms
  - "Call a Rust node from a Bun flow"
  - "Call a Python node from a Bun flow"
  - "Call an installed binary from a flow"
  - "Set a timeout or maxBytes limit on a binary call"
  - "Handle BinaryNotCallable and BinaryCallError in except"

  # Symptoms
  - "bin:foo is not installed with fbin"
  - "was built before the call/1 protocol or with the deprecated node runtime; set runtime.type: bun (or rust/python), rebuild and reinstall"
  - "has changed since it was installed (sha256 mismatch)"
  - "call: bin: is only supported on the Bun runtime"
  - "cannot be invoked safely through cmd.exe because its path contains '%'"
---

# Call a node binary from a flow (`call: bin:<name>`)

A Bun flow can invoke any `fbin`-installed Flownet binary — whether built from a **Rust** node, a **Python** node, or a **Bun** node or flow — using `call: bin:<name>`.

## 1. Build and install the node with `fbin`

In your Rust, Python, or Bun node project:

```bash
fnode build
fnode install --yes
```

Every Flownet CLI built by a current CLI compiles the `call/1` protocol (`--cli-mode call`) and records `"protocols": ["call/1"]` in `~/.fnet/metadata/binaries.json`.

## 2. Call it from a Bun flow

```yaml
# fnet.yml
name: order-flow
features:
  s::runtime.type: bun
flows: g::file://./src/index.yml
```

```yaml
# src/index.yml
main:
  params:
    - amount
  steps:
    - price:
        call: bin:tax-rust
        args:
          amount: v::amount
          currency: USD
        timeout: 10s
        maxBytes: 1048576
        env:
          LOG_LEVEL: info
        cwd: /tmp
        result: priced
    - done:
        return: v::priced
```

```bash
fnet build
fnet cli --amount 42
```

The flow spawns the installed binary with `--cli-mode call`, writes the JSON `args` object to stdin, reads the compact JSON result line from stdout, and forwards the binary's stderr live prefixed with `[<step>] ` (for example `[price] ...`).

## Step keys

| Key | Type | Notes |
| --- | --- | --- |
| `call` | `bin:<name>` | **Static** `fbin` binary name only. Dynamic names (`bin:v::x`, `bin:e::...`), path separators, whitespace, and `..` are refused at build time. |
| `args` | object (or expression) | JSON object sent on stdin. Omitting `args:` sends `{}`. A literal non-object is refused at build time; a computed non-object throws `InputError` before spawning. |
| `timeout` | positive ms number, duration string, or expression | **New duration grammar** for `call: bin:`: positive number in ms (e.g. `5000`), or a string with unit `ms`, `s`, `m`, or `h` (e.g. `"500ms"`, `"30s"`, `"2m"`, `"1h"`, decimals like `"1.5s"` allowed; max `2147483647` ms). Invalid literals fail at build time; invalid computed values throw `InputError` before spawning. |
| `maxBytes` | positive safe integer (or expression) | Cap on bytes buffered from stdout before aborting with `BinaryCallError` (`code: "OUTPUT_TOO_LARGE"`). Defaults to **128 MiB** (`134217728`). |
| `env` | plain object (or expression) | Extra environment variables merged over the parent `process.env`. Values must be scalar (`string`, finite `number`, or `boolean`); non-scalars or NUL bytes (`\0`) throw `InputError` without echoing values. |
| `cwd` | string (or expression) | Working directory for the child process. Must exist and be a directory; otherwise throws `InputError` before spawning. |
| `result`, `assign`, `try`, `except`, `retry`, `parallel` | standard flow keys | Work the same as on any other `call:` step. Inside `try:` or `retry:`, stderr forwarding still prefixes lines with the step's own name. |

### Combinations refused at build time

- `call: bin:<name>` on the deprecated `node` runtime (`call: bin:` requires `features.runtime.type: bun`).
- Empty name (`call: bin:`), dynamic names (`call: bin:v::x`), or names with `/`, `\`, `..`, whitespace, or control characters.
- Combining `call: bin:<name>` with `new:`, `from:`, `import:`, `form:`, or `context:`.
- Using `bin:` in `from:`, `import:`, or `new:`.
- Literal non-object `args:`, invalid literal `timeout:`, or invalid literal `maxBytes:`.

## Errors

Catch errors with `try:` / `except:` and inspect `error.name`, `error.code`, `error.status`, and `error.message`:

| `error.name` | `error.code` | When it happens |
| --- | --- | --- |
| `BinaryNotCallable` | *(none)* | Binary is not in `~/.fnet/metadata/binaries.json`; lacks `"protocols": ["call/1"]`; registry path is missing or not a file; non-symlink record is missing `sha256` or has a non-boolean `isSymlink`; file `sha256` changed since install; unsafe `%` in a Windows `.cmd`/`.bat` path; or host runtime cannot spawn binaries (e.g. browser bundle). |
| `InputError` | *(none)* | Computed `args:` is not a plain object or cannot be serialized to JSON; invalid computed `timeout:` or `maxBytes:`; non-object or non-scalar `env:`; NUL byte in `env:` (value is never echoed); missing or non-directory `cwd:`; or the callee rejected stdin with an `InputError` envelope. |
| `BinaryCallError` | `"TIMEOUT"` | Step exceeded `timeout:`. Child process group is sent `SIGTERM`, then escalated to `SIGKILL` after 5 s (or `taskkill /T /F` on Windows). |
| `BinaryCallError` | `"CANCELLED"` | Engine or MCP `AbortSignal` cancelled the step (not parent `SIGINT`/`SIGTERM`, which terminate the flow without settling). |
| `BinaryCallError` | `"OUTPUT_TOO_LARGE"` | Callee stdout exceeded `maxBytes:` (default 128 MiB). |
| `BinaryCallError` | `"INVALID_OUTPUT"` | Callee exited `0` but stdout was not valid UTF-8 or valid JSON. |
| `BinaryCallError` | `"SPAWN_ERROR"` (or OS code) | Spawning the binary failed. |
| `BinaryCallError` | numeric exit code (e.g. `2`, `126`, `1`) | Callee exited non-zero without a valid `call/1` error envelope (exit `1` without a valid envelope, exit `2` on broken stdout, exit `126` when a Python launcher's `.conda` is missing, etc.). Error message includes up to the last 4 KiB of stderr. |
| `BinaryCallError` | signal name (e.g. `"SIGKILL"`, `"SIGSEGV"`) | Callee was terminated by a signal. Error message includes up to the last 4 KiB of stderr. |
| *(callee `FlowError`)* | *(callee code)* | Callee exited `1` with a valid `call/1` envelope `{"error":{"message":...,"name":...,"code":...,"status":...}}`. Reconstructed as a `FlowError` (`code: "RUN_STOPPED"` is stripped so a callee cannot impersonate an engine stop). |

### Exact runtime refusal messages

- Not installed: `bin:<name> is not installed with fbin`
- Pre-`call/1` or deprecated `node`-runtime binary (an unspecified `runtime.type` defaults to `node`, which does not compile `call/1`): `bin:<name> was built before the call/1 protocol or with the deprecated node runtime; set runtime.type: bun (or rust/python), rebuild and reinstall`
- Missing file: `bin:<name> is missing at <path>; reinstall it with fbin`
- Modified file: `bin:<name> at <path> has changed since it was installed (sha256 mismatch); reinstall it with fbin`
- Missing `sha256` on non-symlink record: `bin:<name> is missing sha256 in fbin registry; reinstall it with fbin`

## Integrity check and TOCTOU window

For every non-symlink record (`isSymlink !== true`), `callBin` requires a non-empty `sha256` in `~/.fnet/metadata/binaries.json` and verifies the file's digest before spawning. Within one flow process, hashes are cached by `(path, size, mtimeMs, ino, ctimeMs)` so loops calling the same binary avoid re-hashing large executables while detecting both in-place edits and atomic renames. Symlink installs (`fbin install --symlink`, where `isSymlink === true`) skip the `sha256` check while still requiring `"protocols": ["call/1"]`.

> **Note (TOCTOU window):** Verification happens just before `spawn()`. There is a small time-of-check-to-time-of-use window between computing the file's `sha256` and the kernel executing the path; closing that window completely requires `fexecve` and is intentionally out of scope for this best-effort integrity check.

## Process lifecycle and signals

- **Process groups:** On Unix, each child is spawned in its own process group (`detached: true`) so `timeout:`, cancellation, and parent signals terminate the child and any grandchildren together (`SIGTERM` → 5 s ref'd grace → `SIGKILL`). A synchronous `exit` hook also `SIGKILL`s any still-live groups if the flow process exits abruptly.
- **Parent `SIGINT` / `SIGTERM`:** On the first signal, active (and any subsequent) `call: bin:` promises stay pending so no `except:` handler or further flow step runs; every active process group receives `SIGTERM`, waits up to 5 s (ref'd), then `SIGKILL`s any survivors, removes its signal handlers, and re-raises the signal with default OS disposition so the flow exits `130` / `143` (in both default mode and `--cli-mode call`). A second signal skips the 5 s wait, `SIGKILL`s immediately, and re-raises at once. Engine / MCP cancellation (`AbortSignal`, without a process signal) continues to settle the step with `BinaryCallError` (`code: "CANCELLED"`).
- **Post-exit stream grace:** On exit `0`, the step resolves as soon as the child exits and stdout closes (with a brief ≤50 ms drain for already-buffered stderr) and destroys the child's stdio streams so a grandchild holding stderr (which shares fd 2 in `call/1` mode) neither delays the step by 5 s nor keeps the flow process alive. If a grandchild holds stdout open (or holds stderr open after a non-zero exit), a 5 s post-exit grace period applies before both streams are destroyed.

## Windows notes

- **Registry lookup order:** `call: bin:<name>` looks up `<name>`, then `<name>.exe`, then `<name>.cmd` in `%USERPROFILE%\.fnet\metadata\binaries.json`.
- **Python launchers bypass `cmd.exe`:** Because `cmd.exe` expands `%VAR%` even inside double quotes (and `%` is valid in Windows user names), Python records (`runtime: "python"`) spawn the recorded `python.exe` directly with `.workspace/src/cli/index.py --cli-mode call` and `PYTHONPATH=.workspace/src`, never invoking `cmd.exe`.
- **Other `.cmd` / `.bat` binaries:** Non-Python `.cmd`/`.bat` targets are invoked via `cmd.exe /d /s /c`. If the target path contains `%`, `callBin` refuses with `BinaryNotCallable` rather than risking `%VAR%` expansion.
- **Termination:** Timeouts, cancellations, and parent shutdown terminate the entire process tree with `taskkill /PID <pid> /T /F`.

## Working example (Bun + Rust + Python)

See `fnet-reference/fnet/call/13.yml` together with the three standalone showcase nodes under `fnet-reference/nodes/`:

- `fnet-reference/nodes/quote-bun/` (`ref-quote-bun`, Bun runtime) — calculates order subtotal and raises a structured `OrderError` (`INVALID_QTY`, `400`) on non-positive quantities.
- `fnet-reference/nodes/tax-rust/` (`ref-tax-rust`, Rust runtime) — computes regional tax and raises a structured `TaxError` (`UNKNOWN_REGION`, `404`) on unknown regions.
- `fnet-reference/nodes/format-python/` (`ref-format-python`, Python runtime with `typed_flags: true` and `validate_input: true`) — formats the receipt and enforces schema validation (`ValidationError`).

The flow demonstrates both a sequential Bun → Rust → Python pipeline and a `parallel:` fan-out running Rust and Python concurrently after the Bun quote, plus live `[<step>]` stderr forwarding and `try:`/`except:` error handling for all three runtimes. Run it end-to-end in an isolated temporary `HOME` (requiring `cargo` and `conda`) with:

```bash
cd fnet-reference
frun call-13
```

## Related

- `reference/call-mode.md` — wire format and per-runtime limits of the `call/1` protocol
- `reference/flows.md` — full flow step reference
- `call-a-published-node-from-a-flow.md` — calling an in-process npm package (`call: npm:`)
- `tell-which-error-a-flow-failed-with.md` — `FlowError` names, codes, and `except:`
