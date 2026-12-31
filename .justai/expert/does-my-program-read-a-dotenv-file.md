---
tags:
  - flownet
  - env
  - dotenv
  - bun
  - rust
  - secrets
  - config
  - how-to

summary: |
  Yes — both Bun and Rust Flownet programs (nodes and flows, all modes, `cli`, `cli:dev`,
  `cli:compile`, `binary`, `image`, and packaged desktop apps) read `.env` files from the
  working directory at startup before reading `secrets:` or flags. Covers file order,
  `BUN_ENV` / `NODE_ENV` mode detection, non-regular files (directories, named pipes),
  NUL bytes and invalid UTF-8, `FNET_RUNS`, Windows case-insensitivity, and security.

queries:
  - "Does my program read a .env file?"
  - "Does a Rust Flownet program read .env?"
  - "Which .env files does a Flownet program load?"
  - "In what order are .env and .env.local loaded?"
  - "How does BUN_ENV or NODE_ENV choose .env.<mode>?"
  - "Does a .env file override environment variables already set?"
  - "What happens if .env is a directory or a named pipe?"
  - "Why is a .env variable with a NUL byte missing on Rust?"
  - "Does .env work in fnet window:compile desktop apps?"
  - ".env.local"
  - "BUN_ENV"
  - "NODE_ENV"
---

# Does my program read a `.env` file?

Yes. Both **Bun** and **Rust** Flownet programs (nodes and flows, across all CLI modes,
`cli`, `cli:dev`, `cli:compile`, `type: binary`, `type: image`, and packaged desktop apps)
read `.env` files from the **working directory** at startup, before any threads start and
before `secrets:` or flags are read. Child processes started by the program inherit those
values.

## 1. Where to put `.env`

Put `.env` **beside the project file** (`fnode.yml` or `fnet.yml`), **never** into
`.workspace/` (which `build` regenerates). When you run `fnode cli`, `fnode cli:dev`,
`fnet cli`, or `fnet cli:dev` from the project folder, your program reads that file.

A program you give away or run directly (`cli:compile`, `cli:install`, `type: binary`,
`type: image`, or a packaged desktop app) reads `.env` from the **folder it starts in**
(its working directory). Parent folders and the folder holding the executable itself are
not searched.

For a packaged desktop app (`fnet window:compile`), the working directory is the OS app
data folder for its `identifier` (`where-does-a-desktop-app-keep-its-files.md`).

## 2. File order and mode

The first source that has a variable name wins (including an empty value):

1. What the process was already given in its environment (even if empty)
2. `.env.<mode>.local`
3. `.env.local` (skipped when mode is `test`)
4. `.env.<mode>`
5. `.env`

The mode comes strictly from the process environment (never from a `.env` file):

- If `BUN_ENV` is set (even if empty), it decides; otherwise `NODE_ENV`.
- Exact `production` or `test` selects that mode; anything else (or unset) is `development`.

Files are read from strongest to weakest, and `$VAR` / `${VAR}` / `${VAR:-default}`
references are resolved after each file, so `.env` sees names from `.env.local` (while
`.env.local` does not see names from `.env`).

## 3. Parsing rules and edge cases

The Rust loader matches Bun 1.5.0:

- Supports `export NAME=val`, leading/trailing whitespace, `=` or whitespace-followed `:`
  separators (`KEY: value`; `KEY:1` is skipped), `#` inline comments on unquoted values,
  duplicate keys (last wins), dotted/dashed/digit-start names (`A.X`, `A-B`, `1A`), BOM
  stripping, CRLF normalization, and multiline quoted values. `export = 1` treats `export`
  itself as the variable name.
- Double quotes interpret `\n` and `\r`; `\t` and `\"` keep their backslashes. Single quotes
  and backticks keep escapes verbatim, and single quotes do not block `$` expansion.
- In all three quote styles (`"`, `'`, `` ` ``), `\` escapes the next character while
  scanning for the closing quote (so `A='C:\data\'` is unclosed and falls back to unquoted
  parsing, while `A="C:\\data\\"` closes cleanly). To keep a trailing backslash literally,
  write it without quotes: `A=C:\data\`.
- An opening quote with no matching closing quote later in the file falls back to unquoted
  parsing for that line; if a matching quote appears on a later line, the value spans across
  lines up to that quote.
- `${VAR:-default}` uses the default only when `VAR` is absent (not when present with empty
  value `""`).
- No variable name is reserved — including `FNET_RUNS`, which is loaded from `.env` just as
  on Bun.
- On **Windows**, variable names are matched without regard to case, as the OS environment
  does.

## 4. Safety and missing files

- Only a regular file (or a symlink to one) is read. A missing file, a directory, a named
  pipe (FIFO), or an unreadable file is skipped silently with no error, no message, and no
  blocking.
- Invalid UTF-8 bytes become `U+FFFD`.
- A value containing a NUL byte (`\0`) cannot be placed in a process environment on Rust, so
  that key is skipped without panicking (the one difference from Bun, which keeps it in
  memory inside the process).
- No line, key, or value of a `.env` file is ever printed in logs or errors.

## What it was checked with

Verified in `test/rust-dotenv-655.test.js` on macOS and Windows 11 (comparing a Rust node
and a Rust flow with `fnode cli`, `fnode cli:dev`, `secrets:`, and `shell:` directly against
a Bun 1.5.0 binary compiled in the same run, including a 250-seed randomized 2-file fuzz
suite) and via a 20,000-seed randomized fuzz run (0 diffs vs Bun 1.5.0).

## Related

- `where-does-a-desktop-app-keep-its-files.md`
- `declare-and-read-the-secrets-a-project-needs.md`
- `reference/bun.md`
- `reference/rust.md`
