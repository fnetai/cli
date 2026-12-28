# Call Mode (`--cli-mode call` / `call/1` protocol)

Every Flownet CLI built for Bun (nodes and flows) and Rust compiles an always-on **`call/1`** protocol mode invoked with:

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
  - any number (float or integer) overflows IEEE 754 `f64` (e.g. `1e400` or a 400-digit integer),
  - any integer literal exceeds **4300 digits**,
  - nesting depth reaches **128** (`127` nested containers + leaf accepted; `128` nested containers refused with `"Input JSON exceeds maximum nesting depth of 128"`),
  - the top-level JSON value is not an object (`null`, array, primitive).
- If the project declares `input:` validation, schema validation runs on the parsed object before Core executes. Failures return exit `1` with `name: "ValidationError"` and single-line messages using bare property names (e.g. `qty: must be a number`, without the `--` prefix used by flags in `default` mode; see `reference/flags.md`) across Bun and Rust.

### Response (stdout)
- **Exit `0`:** one compact JSON value followed by `\n`. `undefined` (Bun) encodes as `null`. Non-finite floats (`NaN`, `Infinity`, `-Infinity`) encode as `null`. Output has no artificial protocol depth limit, though runtime serializer/stack limits still apply in every mode (Rust sync can overflow the stack at extreme depths such as ~100,000 nested containers; Bun is bounded by JS call-stack and memory limits).
- **Exit `1`:** one compact error envelope followed by `\n` with keys in canonical order (`message`, `name`, `code`, `status`):
  ```json
  {"error":{"message":"...","name":"...","code":"...","status":404}}
  ```
  - `name`, `code`, and `status` are included only when present on the error (default `"Error"` name is omitted).
  - All error fields are redacted with the callee's `secrets:` rules when `secrets:` is enabled.
  - Contained runtime faults emit an exit-`1` envelope rather than crashing:
    - **Rust:** sync and async panics (`catch_unwind` on the main thread, preserving main-thread stack size) → `name: "Panic"`.
    - **Bun:** uncaught exceptions and unhandled rejections while the result has not yet been written, plus unencodable results (`TypeError`). Note: in `call` mode, an unhandled promise rejection terminates the call immediately with an exit-`1` envelope even if Core would have attached a `.catch()` handler on a later turn.
- **Exit `2` (or other non-`0`/non-`1` exit / signal):** crash. If writing the result or error envelope to real stdout fails (for example `EPIPE` on a broken pipe), both runtimes write a diagnostic to stderr and exit **`2`** (never exit `0` with no result). Note: when Unix fd `1` is closed before startup (`1>&-`), both Bun and Rust runtimes sanitize a closed fd `1` to `/dev/null` before user code runs, so writes succeed silently and the process exits `0` (or `1` on error) with nothing written on stdout.

## Stdout diversion & per-runtime limits

In all protocol modes where stdout is the wire — `--cli-mode call`, `--cli-mode pipeline`, and `--cli-mode mcp --mcp-transport stdio` — stdout carries only protocol frames/results. Both runtimes divert stdout to stderr before Core runs so flow `print:` steps, Core logs (`console.log`, `process.stdout.write`, Rust `println!`), `print_steps`, and inherited child-process stdout go to stderr while protocol output writes directly to the saved real stdout handle (in `pipeline` mode, downstream `EPIPE` / `BrokenPipe` exits `0`; in `call` mode it exits `2`):

| Runtime | Mechanism | Import-time prints | Inherited child stdout | Known limits / notes |
| --- | --- | --- | --- | --- |
| **Bun** (Unix) | Early side-effect `src/cli/divert.js` imported **first**; uses `bun:ffi` `dlopen` (`open("/dev/fd/1", O_WRONLY\|O_CLOEXEC)` on macOS, `dup(1)` + `fcntl(F_SETFD, FD_CLOEXEC)` on Linux, both verified via `F_GETFD`) + `dup2(2, 1)` | Diverted | Diverted | Captures `console.*`, `process.stdout.*`, `fs.writeSync(1)`, `Bun.write(Bun.stdout)`, and child processes; falls back loudly to JS diversion if `FD_CLOEXEC` does not stick. |
| **Bun** (Windows / no FFI fallback) | Early `divert.js` rebinds `globalThis.console` to a stderr-only `Console`, maps fd `1 → 2` in `fs.write`/`fs.writeSync`, redirects `Bun.write(Bun.stdout)`, and wraps `process.stdout.{write,_write,end}` | Diverted | **Not diverted** | Child processes spawned by Core inherit the real Windows stdout handle unless redirected explicitly (verified on Windows 11 / Bun 1.5.0: Bun keeps its startup stdout handle even after Win32 `SetStdHandle(STD_OUTPUT_HANDLE, stderr)` succeeds). |
| **Rust** (Unix) | POSIX `dup(1)` + `fcntl(F_SETFD, FD_CLOEXEC)` + `dup2(2, 1)` via `extern "C"` (zero extra crates) | N/A | Diverted | If stderr is a broken pipe (`EPIPE`), Rust's `println!` in Core panics (contained as a `Panic` envelope; see `#305`). |
| **Rust** (Windows) | Win32 `GetStdHandle(STD_OUTPUT_HANDLE)` / `SetStdHandle(STD_OUTPUT_HANDLE, stderr)` + `WriteFile` via `extern "system"` on `kernel32` (zero extra crates) | N/A | Diverted | Never locks `io::stdout()` across Core execution. |

## Capability metadata

- Flownet builds (`fnode cli:compile`, `fnode install`, `fnet cli:compile`, `fnet install`) record `"protocols": ["call/1"]` and `"runtime": "<bun|rust>"` in `<binary>.fbin.json`, which `fbin install` copies into `~/.fnet/metadata/binaries.json`.
- A bare `fbin compile <script>` (outside Flownet) omits `protocols`, so `call: bin:` never invokes non-Flownet executables with `--cli-mode call`.
- Symlink installs (`fbin install --symlink`) skip `sha256` verification while still requiring `"protocols": ["call/1"]` in the registry record.

## Known cross-runtime differences

- **Closed fd `1` at process start (`1>&-`):** On Unix, both Bun and Rust's standard library reopen a closed fd `1` onto `/dev/null` before user code runs, so starting a binary with `1>&-` exits `0` (or `1` on error) with nothing written rather than exiting `2`. Broken stdout pipes (`EPIPE`) exit `2` in both runtimes.
- **Large integers (`> 2^53` and `> u64::MAX`):** JavaScript `JSON.parse` (Bun) decodes integers above `Number.MAX_SAFE_INTEGER` (`2^53 - 1`) as IEEE 754 `f64` (losing low-bit precision). Rust (`serde_json`) preserves exact signed/unsigned 64-bit integers (`i64::MIN..=u64::MAX`) and converts larger integers to `f64` (for example `18446744073709551617` → `1.8446744073709552e+19`).
- **Bun unhandled rejections:** In `call` mode, an unhandled promise rejection terminates the call immediately with an exit-`1` envelope even if Core later attaches a `.catch()` handler.
- **Rust JSON number formatting:** Whole-valued floats format with `.0` (e.g. `1.0`) per `serde_json` (tracked in `#276`).
