---
tags:
  - flownet
  - cli
  - flags
  - help
  - reference

summary: |
  How a Flownet command line program (Bun and Rust) reads flags, maps names to
  input properties, parses values, merges repeats and objects, reports errors
  without echoing values, handles program-own options, and prints --help,
  --help=schema, and --version.

queries:
  - "How does a Flownet program read a flag?"
  - "What does a program print when a value is wrong?"
  - "What does --help of a Flownet program print?"
  - "How do I pass a list or an object as a CLI flag?"
  - "What happens when I repeat a CLI flag?"
  - "How are unknown or undeclared CLI flags parsed?"
  - "Which CLI flags belong to the program itself?"
  - "CLI flags reference"
  - "--help=schema"
  - "--dry-run camelCase kebab-case"
  - "Ignored argument"
---

# Command line flags and `--help`

All examples below were run on the same `greet` node built for both Bun and Rust:
`name` (string, required), `count` (integer, default `1`), `verbose` (boolean),
`tags` (array of strings), `opts` (object with `host` string and `port` integer),
`dryRun` (boolean), `HTTPPort` (integer), `multi` (`string|integer`),
`inn` (`integer|null`), and `any` (no type).

## 1. How does a Flownet program read its flags?

The project's `input:` schema decides how every declared flag is read on both Bun and Rust.
Values are combined in order: config file (`--fargs`, Bun only) < `--json` < individual flags,
with nested objects deep-merged and later values winning.
The merged object is then validated against `input:` (unless `features.runtime.validate_input: false`).

## 2. Which flag belongs to which property?

At each segment, the exact property name wins; if there is no exact match, `two-words` and
`twoWords` match each other.

| Written | Property | Result (`greet`) |
| --- | --- | --- |
| `--name Ada --count 3` | `name`, `count` | `{"name":"Ada","count":3}` |
| `--name Ada --dry-run` | `dryRun` | `{"name":"Ada","dryRun":true,"count":1}` |
| `--name Ada --http-port 8080` | *(not `HTTPPort`)* | Bun: `{"name":"Ada","http-port":8080,"httpPort":8080,"count":1}` · Rust: `{"name":"Ada","http-port":8080,"count":1}` |
| `--name Ada --opts.port 2` | `opts.port` | `{"name":"Ada","opts":{"port":2},"count":1}` |
| `--name Ada --no-verbose` | `verbose` | `{"name":"Ada","verbose":false,"count":1}` |
| `-n Ada` *(if `n` is declared)* | `n` | single-letter declared properties accept `-x` |

- `--no-x` checks `no-x` exact, then `x` exact, then `noX`, then `x` alternate spelling.
- `--` stops flag parsing; words after `--` are never treated as flags.
- Acronyms such as `--http-port` do **not** match `HTTPPort`.

## 3. How is a value read?

| Declared type | Written | Value |
| --- | --- | --- |
| `string` | `--name 007` | `"007"` |
| `integer` | `--count 007` | `7` |
| `integer` | `--count 0x10` | `16` |
| `integer` | `--count 1e3` | `1000` |
| `boolean` | `--verbose` / `--no-verbose` | `true` / `false` |
| `boolean` | `--verbose yes` | error (only `true` or `false`) |
| `["string", "integer"]` | `--multi 5` | `5` |
| `["string", "integer"]` | `--multi null` | `"null"` |
| `["integer", "null"]` | `--inn null` | `null` |
| *(no type)* | `--any 0x10` | `16` |
| *(no type)* | `--any +5` | `"+5"` |

- When `string` is in a type list, numeric values parse if a numeric type is also present, and everything else (`null`, `true`, `false`, `["a","b"]`, `{"a":1}`) stays text regardless of type order.
- Without `string`, types are tried in order: `null`, `boolean`, `integer`, `number`, JSON object, array.
- Whole integers above JavaScript's safe range (`> 2^53 - 1`, e.g. `9007199254740993`) are refused on Bun and kept exact on Rust.
- Long hex numbers: up to 16 hex digits Rust keeps the whole number exact (e.g. `0x1000000000000001` → `1152921504606846977`, `0x123456789abcdef1` → `1311768467463790321`) while Bun gives a double (matching the declared-integer rule), and above 16 digits Rust rounds accurately to IEEE-754 while Bun's `Number("0x…")` can differ in the last digit.

## 4. What happens when a flag is repeated?

The rule depends on the two **values**, never on the order of types in the schema.

| Case | Written | Result |
| --- | --- | --- |
| List + item | `--tags a --tags b` | `{"tags":["a","b"]}` |
| Item + JSON list | `--li 2 --li '[1]'` | `{"li":[2,1]}` |
| Two objects | `--opts '{"host":"a"}' --opts.port 2` | `{"opts":{"host":"a","port":2}}` |
| Two booleans | `--verbose --no-verbose --verbose` | `{"verbose":true}` |
| Two scalars | `--count 1 --count 2` | list `[1, 2]`, refused by schema check |
| String then `--no-` on `[boolean, array]` | `--ba a --no-ba` | list `["a", false]`, refused by schema check |

## 5. How do I pass a list or an object?

Repeat a flag to build a list, or pass JSON directly:

```bash
greet --name Ada --tags a --tags b
# {"name":"Ada","tags":["a","b"],"count":1}

greet --name Ada --tags '["a","b"]'
# {"name":"Ada","tags":["a","b"],"count":1}

greet --name Ada --opts '{"host":"a","port":1}' --opts.port 2
# {"name":"Ada","opts":{"host":"a","port":2},"count":1}
```

## 6. What does a program print when a value is wrong?

No error line repeats a flag value, because a value may contain a secret and logs often keep stderr.
Schema validation errors use the same single-line format on both Bun and Rust (including simple
`not` rules such as `not: { const: "admin" }` → `--name: must not be "admin"` and
`not: { enum: ["admin", "root"] }` → `--name: must not be one of: "admin", "root"`).

| Written | Exit | stderr |
| --- | --- | --- |
| `--name` | `1` | `--name: needs a value` |
| `--name Ada --verbose yes` | `1` | `--verbose: must be true or false` |
| `--name Ada --no-verbose=false` | `1` | `--no-verbose: takes no value` |
| `--=x` | `1` | `"": is not allowed as a name` |
| `--__proto__.x 1` | `1` | `--__proto__.x: is not allowed as a name` |
| `--name Ada --name Grace` | `1` | `--name: takes one value, but was given several` |
| `--name Ada Lovelace` | Bun `0` / Rust `1` | Bun: `Ignored argument 3: it belongs to no flag. A value with spaces needs quotes.` · Rust: `Unexpected argument 3` |

With `--cli-error-format json`, reader errors are emitted as `{"error":{"message":"...","name":"InputError"}}`.
`--json '{s3cr3t'` prints `--json: not valid JSON`, `--i s3cr3t` prints `--i: must be an integer`, `--n s3cr3t` prints `--n: must be a number`, `--o '{s3cr3t'` prints `--o: must be a JSON object`, and `--l '[s3cr3t'` prints `--l: not a valid JSON array`.

## 7. Which names are the program's own?

- **Top-level options:** `--cli-mode`, `--stdout-format`, `--cli-error-format`, `--json` (unless declared in `input:` or flow `params:`), and Bun-only `--fargs` / `--ftag` (and `=` forms).
- **Mode options:** `--cli-port`, `--cli-host`, `--cli-max-body`, `--mcp-transport`, `--cli-verbose`, `--webhook-path`, `--webhook-secret`, `--webhook-signature-header`, `--ws-heartbeat`, `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, `--pipeline-concurrency`.
- Mode options are matched only as written and never respelled, so a declared `webhookSecret` cannot shadow `--webhook-secret`.
- `-h`, `--help`, `--help=schema`, `-V`, and `--version` always win over schema properties before `--`.
- `--json` is plain input and **never** chooses `--cli-mode`, `--stdout-format`, `--cli-port`, `--cli-host`, `--mcp-transport`, or `--webhook-secret`, because `--json` often carries external data.

## 8. What do `--help`, `--help=schema`, and `--version` print?

Both runtimes share the same builder-generated `--help` layout across default and server modes (capped at 500 `Input:` lines):

```text
$ greet --help   # Bun
greet 1.0.0
Greet someone

Usage:
  greet [--<key> <value> ...] [--json '<object>'] [--stdout-format json|pretty]

Input:
  --name <string> (required)  Person to greet
  --count <integer>           Number of times [default: 1]
  --verbose <boolean>         Print extra details
  --tags <string[]>           Labels
  --opts <object>
  --opts.host <string>
  --opts.port <integer>
  --dryRun <boolean>
  --HTTPPort <integer>
  --multi <string|integer>
  --inn <integer|null>
  --any <any>

Options:
  --cli-mode <mode>           Execution mode: default (default), or call
  --cli-error-format <format> Error format on stderr: text (default) or json
  --json <json>               Pass raw JSON object as input
  --stdout-format <format>    Output format: pretty (default) or json
  -V, --version               Print version
  -h, --help                  Print help (--help=schema prints the schema as JSON)
```

`--help=schema` prints the raw `input:` schema as JSON even when `validate_input: false` (pretty JSON on Bun, compact JSON on Rust).

`--version` / `-V` stays per runtime: Bun prints `1.0.0`, Rust prints `greet 0.1.0` (the binary's name and Cargo version).

## 9. Flags that the schema does not declare

| Written | Bun (`yargs-parser` 22.0.1 compatible) | Rust |
| --- | --- | --- |
| `--name Ada --extra-flag 5` | `{"name":"Ada","extra-flag":5,"extraFlag":5,"count":1}` | `{"name":"Ada","extra-flag":5,"count":1}` |
| `--bad-key 1` *(closed schema)* | `{"bad-key":1}` only *(1 fault, not 2)* | `{"bad-key":1}` |
| `--u1 true --u2 false --u3 null` | `"true"`, `"false"`, `"null"` | Rust `fnode`: `true`, `false`, `null` · Rust flow: `"true"`, `"false"`, `"null"` |
| `--u4 '{"a":1}' --u5 '[1,2]'` | `"{\"a\":1}"`, `"[1,2]"` | Rust `fnode`: `{"a":1}`, `[1,2]` · Rust flow: `"{\"a\":1}"`, `"[1,2]"` |
| `--x='"1"'` | `1` | Rust `fnode`: `"1"` · Rust flow: `"\"1\""` |
| Programs without `input:` | matches `yargs-parser` 22.0.1 (no `@fnet/args` dep) | raw-string fallback when untyped coercion fails |

## 10. What changed from the older reader?

| Case | Before | After |
| --- | --- | --- |
| Bun flag reader | External `@fnet/args` (`yargs-parser` + Ajv) | Built-in reader (no runtime dependency) |
| Bun `--help` | Raw YAML schema (unresolved `$ref`) | Curated `Input:` + `Options:` (same as Rust; `--help=schema` prints JSON) |
| Missing value (`--s`, `--i`, `--stdout-format`) | Bun: `""` or type error | `--<flag>: needs a value` (`--s=` and `--s ""` stay `""`) |
| Booleans (`--b yes`, `--b=1`, `--no-b=false`) | Bun: `true`; `--no-b=false` set `no-b` | Refused (strict `true`/`false` only; `--no-b=` refused) |
| Unions with `string` | Rust depended on type order | `["a","b"]`, `{"a":1}`, `true` stay text regardless of order |
| Repeated flags | Rust could drop first value or depend on type order | Decided by the two values (`--ba a --ba b` → `["a","b"]`, `--li 2 --li '[1]'` → `[2,1]`, `--b --no-b --b` → `true`) |
| Stray words before `--` | Bun: silently dropped | Bun: `Ignored argument 3: it belongs to no flag. A value with spaces needs quotes.` |
| Bun `--fargs` / `--ftag` | Stayed in input, broke closed schema, no `=` form | Stripped before validation, never in input, supports `--fargs=cfg` |
| Rust `--cli_mode` / `--cli-mode --name` | Leaked without server / consumed `--name` | Handled unconditionally; refuses `--`-prefixed mode value |
| Node declaring `input.properties.json` | Rust could hijack `--json` | Treated as the node's own `json` property |
| Closed schema undeclared flag on Bun | Both spellings added (2 faults) | Written spelling only (1 fault) |
