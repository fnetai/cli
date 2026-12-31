---
tags:
  - flownet
  - deploy
  - gcs
  - google-cloud-storage
  - page
  - bun
  - rust
  - how-to

summary: |
  How to upload a Bun or Rust flow's browser page to a Google Cloud Storage bucket using
  deploy `type: gcs`. Covers the whole target for Bun and Rust flows, `.fnet/gcs.fnet` and
  `config:` (`GCS_PROJECT_ID`, `GCS_BUCKET_NAME`, `GCS_UPLOADER_KEY_FILE`, optional `DOMAIN`),
  resolving the key file relative to the settings file folder, bucket destination
  `<params.name>/<nextVersion>`, what is uploaded on Bun vs Rust, refused secret files and
  symlinks, `dryRun: true` with real output, and what it does not do.

queries:
  # Questions
  - "How do I upload my page to a Google Cloud Storage bucket?"
  - "How do I deploy a Bun flow page to GCS?"
  - "How do I deploy a Rust flow page to Google Cloud Storage?"
  - "Can I upload the page of a Rust project to a Google Cloud Storage bucket?"
  - "Where do GCS deploy settings live?"
  - "Which environment keys does type: gcs read?"
  - "How is GCS_UPLOADER_KEY_FILE resolved?"
  - "Where do uploaded files land in the GCS bucket?"
  - "What is the difference between Bun and Rust for type: gcs?"
  - "Why did type: gcs refuse my .env file in features.copy?"
  - "Does type: gcs create the bucket or set public access?"

  # Noun/keyword phrases
  - "type: gcs"
  - "GCS_PROJECT_ID"
  - "GCS_BUCKET_NAME"
  - "GCS_UPLOADER_KEY_FILE"
  - "DOMAIN in gcs.fnet"
  - ".fnet/gcs.fnet"
  - "config: of a gcs target"
  - "fnet-files-to-gcs"
  - "dryRun: true for gcs"

  # Imperative/task forms
  - "Upload a Flownet page to Google Cloud Storage"
  - "Preview a GCS deploy with dryRun"
  - "Use a custom config file for a GCS target"

  # Symptoms
  - "The target 'site' (gcs) uploads a project's browser page, but this Rust project has no built page"
  - "refuses 'assets/.env' inside a copied folder or wildcard match"
  - "private_key and client_email are required"
---

# How do I upload my page to a Google Cloud Storage bucket?

Add a `type: gcs` target to `targets:` (or `fnet/targets.yaml`) and run `fnet deploy`. It
calls `fnet-files-to-gcs` (installed with `@fnet/cli` via `@fnet/files-to-gcs`) to upload the
built files to an existing Google Cloud Storage bucket under `<params.name>/<nextVersion>`.

`type: gcs` supports **Bun nodes/flows** and **Rust flows** (it refuses Rust nodes, which
have no browser page). Note the runtime difference up front: on **Bun**, the target uploads
the entire `dist/` tree — including `dist/cli` and `dist/default` (the server-side program
code) and `.map` source maps — so in a publicly readable bucket anyone can read that code
(no secret value is in there unless written into your code). On **Rust**, it uploads only the
built browser page (`dist/app/` plus any non-page `features.copy` files).

## 1. Bun flow example (`dryRun: true` first)

`fnet.yml`:

```yaml
name: my-bun-page
features:
  s::runtime.type: bun
  app:
    enabled: true
targets:
  site:
    type: gcs
    enabled: true
    dryRun: true
    version: "0.1.0"
    params:
      name: my-bun-page
```

`src/index.yml`:

```yaml
main:
  steps:
    - done:
        return: ok
app:
  steps:
    - done:
        return: ok
```

`.fnet/gcs.fnet` (keep out of git):

```yaml
env:
  GCS_PROJECT_ID: demo-project-id
  GCS_BUCKET_NAME: demo-pages-bucket
  GCS_UPLOADER_KEY_FILE: ./fake-uploader-key.json
```

Run `fnet deploy`. With `dryRun: true`, `fnet-files-to-gcs` previews every upload without
contacting Google Cloud and leaves `version: "0.1.0"` unchanged:

```text
Deploying.
Deploying it as gcs package.
fnet-files-to-gcs --projectId=demo-project-id --bucketName=demo-pages-bucket --keyFilename=<project>/.fnet/fake-uploader-key.json --dir=<project>/.workspace/bun --pattern=dist/**/** --pattern=bin/**/** --pattern=test/**/** --pattern=*.html --destDir=my-bun-page/0.1.1 --metadata.cacheControl=public, max-age=31536000, immutable
{
  files: [
    {
      from: "<project>/.workspace/bun/dist/cli/esm/index.js.map",
      to: "my-bun-page/0.1.1/dist/cli/esm/index.js.map",
      url: "https://demo-pages-bucket.storage.googleapis.com/my-bun-page/0.1.1/dist/cli/esm/index.js.map",
    },
    ...
    {
      from: "<project>/.workspace/bun/dist/app/esm/index.html",
      to: "my-bun-page/0.1.1/dist/app/esm/index.html",
      url: "https://demo-pages-bucket.storage.googleapis.com/my-bun-page/0.1.1/dist/app/esm/index.html",
    }
  ],
}
Dry run: site (my-bun-page 0.1.1) previewed with --dryRun. Version was not bumped.
Building workflow succeeded!
```

## 2. Rust flow example

On a Rust flow, turn on `features.cli.enabled: true` and `features.cli.app.enabled: true` so
the browser page is built into `.workspace/rust/.page/dist/app`:

`fnet.yml`:

```yaml
name: my-rust-page
features:
  s::runtime.type: rust
  cli:
    enabled: true
    app:
      enabled: true
targets:
  site:
    type: gcs
    enabled: true
    dryRun: true
    version: "0.1.0"
    params:
      name: my-rust-page
```

Running `fnet deploy` with the same `src/index.yml` and `.fnet/gcs.fnet` outputs:

```text
Deploying.
Deploying it as gcs package.
fnet-files-to-gcs --projectId=demo-project-id --bucketName=demo-pages-bucket --keyFilename=<project>/.fnet/fake-uploader-key.json --dir=<project>/.workspace/rust/.out/.gcs-stage-<id> --pattern=**/** --destDir=my-rust-page/0.1.1 --metadata.cacheControl=public, max-age=31536000, immutable
{
  files: [
    {
      from: "<project>/.workspace/rust/.out/.gcs-stage-<id>/dist/app/esm/index.js.map",
      to: "my-rust-page/0.1.1/dist/app/esm/index.js.map",
      url: "https://demo-pages-bucket.storage.googleapis.com/my-rust-page/0.1.1/dist/app/esm/index.js.map",
    },
    {
      from: "<project>/.workspace/rust/.out/.gcs-stage-<id>/dist/app/esm/index.js",
      to: "my-rust-page/0.1.1/dist/app/esm/index.js",
      url: "https://demo-pages-bucket.storage.googleapis.com/my-rust-page/0.1.1/dist/app/esm/index.js",
    },
    {
      from: "<project>/.workspace/rust/.out/.gcs-stage-<id>/dist/app/esm/index.html",
      to: "my-rust-page/0.1.1/dist/app/esm/index.html",
      url: "https://demo-pages-bucket.storage.googleapis.com/my-rust-page/0.1.1/dist/app/esm/index.html",
    }
  ],
}
Dry run: site (my-rust-page 0.1.1) previewed with --dryRun. Version was not bumped.
Building workflow succeeded!
```

If a Rust flow has no built page in `.workspace/rust/.page/dist/app`, `fnet deploy` fails
with a message telling you to enable `features.cli.app.enabled: true` and build first.

## 3. Settings file and `config:`

Without `config:`, the target reads `.fnet/gcs.fnet`. Set `config:` on the target to use a
different file (for example, `config: gcs-staging` reads `.fnet/gcs-staging.fnet`):

```yaml
targets:
  site:
    type: gcs
    enabled: true
    config: gcs-staging
    version: "0.1.0"
    params:
      name: my-bun-page
```

`@fnet/config` searches `.fnet/` in the workspace/project folder, then walks upward to the
filesystem root, and finally checks `~/.fnet/` (skipping shared sticky-bit directories such as
`/tmp`). The file defines these keys under `env:`:

| Key | Required | Purpose |
| --- | --- | --- |
| `GCS_PROJECT_ID` | yes | Google Cloud project ID passed as `--projectId=` |
| `GCS_BUCKET_NAME` | yes | Existing bucket name passed as `--bucketName=` |
| `GCS_UPLOADER_KEY_FILE` | yes | Path to the service-account JSON key file passed as `--keyFilename=` |
| `DOMAIN` | no | Custom domain passed as `--domain=` when set |

`GCS_UPLOADER_KEY_FILE` is resolved **relative to the folder that contains the settings
file** (for example, `./fake-uploader-key.json` inside `.fnet/gcs-staging.fnet` resolves to
`<project>/.fnet/fake-uploader-key.json`). Keep `.fnet/` and service-account key files out of
git.

## 4. Where files land and what is uploaded (Bun vs Rust)

Every upload lands at `<params.name>/<nextVersion>` (`--destDir`), where `<nextVersion>` is
`target.version` with its patch number incremented (`0.1.0` -> `0.1.1`), with metadata
`cacheControl: public, max-age=31536000, immutable`.

| Runtime | Source folder (`--dir`) | Patterns (`--pattern`) | What is included |
| --- | --- | --- | --- |
| **Bun** | `.workspace/bun/` | `dist/**/**`, `bin/**/**`, `test/**/**`, `*.html` | The entire built `dist/` tree — `dist/app` **plus** `dist/cli` and `dist/default` (the server-side program code) and their `.map` source maps — as well as `bin/`, `test/`, and top-level `*.html` if present. In a publicly readable bucket, anyone can read that server-side code (no secret value is included unless written into your source code). `package.json` is temporarily updated to `params.name` and `<nextVersion>` (without `scripts` / `devDependencies`) and restored afterward. |
| **Rust** | `.workspace/rust/.out/.gcs-stage-<id>/` (temporary, deleted afterward) | `**/**` | Only `.page/dist/app` dereferenced into `dist/app/` plus any non-page `features.copy` files. No `dist/cli` or `dist/default` files are uploaded. |

There is **no option today** to upload only the page on Bun (`src/builder/deploy/gcs/index.js`
hardcodes `--pattern=dist/**/**`, `--pattern=bin/**/**`, `--pattern=test/**/**`, and
`--pattern=*.html`). Setting `features.sourcemap: none` omits `.map` files from the build,
but `dist/cli` and `dist/default` are still uploaded.

### The URL to open

After upload, the browser page is at:

```text
https://<bucket>.storage.googleapis.com/<params.name>/<nextVersion>/dist/app/esm/index.html
```

With our example above (`demo-pages-bucket`, `my-bun-page`, `0.1.1`), that URL is
`https://demo-pages-bucket.storage.googleapis.com/my-bun-page/0.1.1/dist/app/esm/index.html`.
When `DOMAIN` is set in `.fnet/gcs.fnet`, `--domain=<DOMAIN>` is passed to
`fnet-files-to-gcs`.

**Every deploy produces a new URL**, because `<nextVersion>` is part of the path and every
uploaded file is cached for a year (`public, max-age=31536000, immutable`).

## 5. Refused secret files and symlinks

Before mutating `package.json` or calling `fnet-files-to-gcs`, the target validates both page
and non-page `features.copy` entries, and on Bun it also inspects the actual outgoing build
output folders (`dist/`, `bin/`, `test/`, and every `features.copy` destination):

- Inside a **copied folder or wildcard match**, `.env`, `.env.*` (except `.env.example`),
  `.npmrc`, `.git`, and `*.fnet` are refused. Exclude them with `'!'` in `features.copy`
  (for example `'!assets/.env'`) and rebuild, or list a specific file directly in `src:` if
  you intend to ship it. On Bun, `!` patterns filter files inside copied folders in every
  build (nodes and flows, with or without a page), and `type: gcs` refuses a blocked file
  that is still present in the outgoing output even if a `!` pattern names it.
- Symlinks pointing outside the project root, dangling symlinks, and symlink cycles are
  refused. In-project symlinks are dereferenced as regular files.

## 6. Live deploy and `dryRun: true`

- `dryRun: true` (or `dry_run: true`, on the target or inside `params:`) passes `--dryRun`
  to `fnet-files-to-gcs` and leaves `target.version` untouched.
- Removing `dryRun: true` runs `fnet-files-to-gcs` without `--dryRun` and writes the bumped
  patch version back to `target.version` on success.

## 7. What it does not do

- It does **not** create the Google Cloud Storage bucket.
- It does **not** configure IAM permissions, public read access, CORS, caching CDN rules, or
  custom domain routing.
- On live runs, `fnet-files-to-gcs` requires a real service-account JSON key with
  `private_key` and `client_email` (and permission to upload to the bucket).

## What it was checked with

Verified on Flownet CLI `d03301fc` (Bun 1.5.0) using invented names (`demo-project-id`,
`demo-pages-bucket`, dummy `{}` key file) and an isolated empty `HOME` so no existing `.fnet`
file was read:

- Bun flow `dryRun: true` (default `.fnet/gcs.fnet`) and custom `config: gcs-staging`
  (`.fnet/gcs-staging.fnet`), confirming relative `GCS_UPLOADER_KEY_FILE` resolution,
  `--destDir=my-bun-page/0.1.1`, real `--dryRun` file list output, and unchanged `version`.
- Secret refusal with `assets/.env` inside a `features.copy` folder (exit 1 before calling
  `fnet-files-to-gcs`).
- Rust flow `dryRun: true` (`features.cli.enabled: true`, `features.cli.app.enabled: true`),
  confirming staged `dist/app/esm/*` only with `--pattern=**/**` and unchanged `version`.
- Live path (`dryRun: false`) via `deployToGcs` with a fake `fnet-files-to-gcs` first in
  `PATH`, confirming no `--dryRun` flag and `target.version` bumped from `0.1.0` to `0.1.1`.

*(Note: when run through `fnet deploy`, `src/fnet-cli/utils.js` prepends `@fnet/cli`'s own
`node_modules/.bin` — which ships `fnet-files-to-gcs` from `@fnet/files-to-gcs` — ahead of
the shell `PATH`.)*

## Related

- `reference/deploy.md`
- `where-are-the-deploy-targets-of-a-project.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `give-a-program-a-browser-page.md`
