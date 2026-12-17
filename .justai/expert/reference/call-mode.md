# Call Mode (`--cli-mode call` / `call/1` protocol)

Every Flownet CLI built for Bun (nodes and flows), Rust, and Python compiles an always-on **`call/1`** protocol mode invoked with:

```bash
<binary> --cli-mode call
```

No input, flags, or secrets are passed in `argv` (keeping process listings clean and avoiding OS `E2BIG` limits). Request and response data flow strictly over stdin and stdout.

## Wire framing

### Request (stdin)
- Single strict RFC 8259 JSON object encoded as UTF-8, terminated by EOF.
- Refused before Core runs with exit code `1` and an `InputError` envelope when:
  - stdin cannot be read (e.g. closed fd `0`),
  - the payload starts with a UTF-8 BOM (`EF BB BF`),
  - bytes are not valid UTF-8 (never decoded lossily),
  - the payload is empty/whitespace or invalid JSON,
  - the payload contains `NaN`, `Infinity`, or `-Infinity`,
  - the payload contains an escaped unpaired surrogate (`\uD800`–`\uDFFF`),
  - any number overflows IEEE 754 `f64` (e.g. `1e400`),
  - any integer literal exceeds **4300 digits**,
  - nesting depth reaches **128** (`127` nested containers + leaf accepted; `128` nested containers refused with `"Input JSON exceeds maximum nesting depth of 128"`),
  - the top-level JSON value is not an object (`null`, array, primitive).
- If the project declares `input:` validation, schema validation runs on the parsed object before Core executes. Failures return exit `1` with `name: "ValidationError"` and the same YAML-shaped `Validation Errors:` text as default mode across Bun, Rust, and Python.

### Response (stdout)
- **Exit `0`:** one compact JSON value followed by `\n`. `undefined` (Bun) and `None` (Python) encode as `null`. Non-finite floats (`NaN`, `Infinity`, `-Infinity`) encode as `null`. Output has no nesting depth cap.
- **Exit `1`:** one compact error envelope followed by `\n` with keys in canonical order (`message`, `name`, `code`, `status`):
  ```json
  {"error":{"message":"...","name":"...","code":"...","status":404}}
  ```
  - `name`, `code`, and `status` are included only when present on the error (default `"Error"` name is omitted).
  - All error fields are redacted with the callee's `secrets:` rules when `secrets:` is enabled.
  - Contained runtime faults emit an exit-`1` envelope rather than crashing:
    - **Rust:** sync and async panics (`catch_unwind` on the main thread, preserving main-thread stack size) → `name: "Panic"`.
    - **Python:** `SystemExit` (`name: "SystemExit"`), `GeneratorExit` (`name: "GeneratorExit"`), `asyncio.CancelledError` (`name: "CancelledError"`), and unencodable results (circular references, deep `RecursionError`, tuple dict keys `TypeError`) → exception class name.
    - **Bun:** uncaught exceptions and unhandled rejections while the result has not yet been written, plus unencodable results (`TypeError`).
- **Exit `2` (or other non-`0`/non-`1` exit / signal):** crash. If writing the result or error envelope to real stdout fails (e.g. closed stdout or `EPIPE`), all three runtimes write a diagnostic to stderr and exit **`2`** (never exit `0` with no result).

## Stdout diversion & per-runtime limits

Core log output must never corrupt the result line on stdout. All three runtimes divert Core stdout to stderr before Core runs and write only the `call/1` line to the saved real stdout handle:

| Runtime | Mechanism | Import-time prints | Inherited child stdout | Known limits / notes |
| --- | --- | --- | --- | --- |
| **Bun** (Unix) | Early side-effect `src/cli/divert.js` imported **first**; uses `bun:ffi` `dlopen` (`libSystem.B.dylib` / `libc.so.6` / musl `libc`) with `dup(1)` + `fcntl(F_SETFD, FD_CLOEXEC)` + `dup2(2, 1)` | Diverted | Diverted | Captures `console.*`, `process.stdout.*`, `fs.writeSync(1)`, `Bun.write(Bun.stdout)`, and child processes. |
| **Bun** (Windows / no FFI fallback) | Early `divert.js` rebinds `globalThis.console` to a stderr-only `Console`, maps fd `1 → 2` in `fs.write`/`fs.writeSync`, redirects `Bun.write(Bun.stdout)`, and wraps `process.stdout.{write,_write,end}` | Diverted | **Not diverted** | Child processes spawned by Core inherit the real Windows stdout handle unless redirected explicitly. |
| **Rust** (Unix) | POSIX `dup(1)` + `fcntl(F_SETFD, FD_CLOEXEC)` + `dup2(2, 1)` via `extern "C"` (zero extra crates) | N/A | Diverted | If stderr is a broken pipe (`EPIPE`), Rust's `println!` in Core panics (contained as a `Panic` envelope; see `#305`). |
| **Rust** (Windows) | Win32 `GetStdHandle(STD_OUTPUT_HANDLE)` / `SetStdHandle(STD_OUTPUT_HANDLE, stderr)` + `WriteFile` via `extern "system"` on `kernel32` (zero extra crates) | N/A | Diverted | Never locks `io::stdout()` across Core execution. |
| **Python** | Early pre-import `os.dup(1)` + `os.set_inheritable(fd, False)` + `os.dup2(2, 1)` before loading Core | Diverted | Diverted | Flushes buffered streams on exit and redirects fds `1`/`2` to `/dev/null` on broken stderr pipe so CPython never exits `120`. |

## Capability metadata & Python launchers

- Flownet builds (`fnode cli:compile`, `fnode install`, `fnet cli:compile`, `fnet install`) record `"protocols": ["call/1"]` and `"runtime": "<bun|rust|python>"` in `<binary>.fbin.json`, which `fbin install` copies into `~/.fnet/metadata/binaries.json`.
- A bare `fbin compile <script>` (outside Flownet) omits `protocols`, so `call: bin:` never invokes non-Flownet executables with `--cli-mode call`.
- Python builds (`fnode cli:compile` / `fnode install` / `fnode cli:install`) stage a local launcher script (`exec`ing `.workspace/.conda/bin/python` on Unix, `.cmd` on Windows) with `"relocatable": false`:
  - When `"relocatable": false`, the recorded `sha256` covers **only the launcher script itself**, not the `.workspace/.conda` environment or `.workspace/src` Python files.
  - If `.workspace/.conda` is missing when the launcher runs, it prints a message advising to run `` `fnode build` `` on stderr and exits **`126`**.
  - Symlink installs (`fbin install --symlink`) skip `sha256` verification while still requiring `"protocols": ["call/1"]` in the registry record.

## Known cross-runtime differences

- **Bun integers above `2^53`:** JavaScript `JSON.parse` decodes integers above `Number.MAX_SAFE_INTEGER` as IEEE 754 `f64` (losing low-bit precision); Rust (`i64`/`u64`) and Python (arbitrary-precision `int`, up to 4300 digits) preserve exact values.
- **Rust JSON number formatting:** Whole-valued floats format with `.0` (e.g. `1.0`) per `serde_json` (tracked in `#276`).
- **Python free-form flags (backward compatibility):** Python nodes without `typed_flags` previously passed unrecognized flags including `--cli-mode call` through to the Core function; `--cli-mode call` is now reserved by the CLI dispatcher.
