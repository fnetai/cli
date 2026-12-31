---
tags:
  - flownet
  - cli
  - ci
  - release
  - merge-queue
  - release-please
  - next

summary: |
  How a change reaches `main` in `fnetai/cli` and how `main` reaches users (rules RT1 to RT12,
  mirroring Atom's release-trains contract). Integrating and releasing are separate acts: pull
  requests run one required aggregator check (`ci`) covering the fast tier (under ~5 minutes,
  skipping heavy jobs for docs-only PRs), GitHub's merge queue runs the full suite before land,
  nightly builds publish npm `next` (`X.Y.Z-next.YYYYMMDD`) when `main` moved and passed, and
  stable `latest` releases leave on a weekly cadence from a `release-please` Release PR.

queries:
  # Questions
  - "How often is @fnet/cli released?"
  - "Why is there no new npm latest version after my PR merged?"
  - "How do I install a prerelease or nightly version of @fnet/cli?"
  - "What runs on a pull request and what runs in the merge queue in fnetai/cli?"
  - "How does release-please publish binaries and update Homebrew?"
  - "What happens when main is red in fnetai/cli?"
  - "How do I merge a pull request in fnetai/cli?"
  - "How are the Flownet CLI release binaries compiled?"
  - "Are the Flownet CLI binaries compiled ahead of time (--aot)?"
  - "How do I run the Flownet CLI tests against the compiled binaries?"

  # Noun/keyword phrases
  - "release trains"
  - "merge queue"
  - "fast tier"
  - "full tier"
  - "nightly next dist-tag"
  - "release-please"
  - "main-red issue"
  - "rules RT1 to RT12"
  - "RELEASE_AOT RELEASE_TRIM compile-binaries.mjs"
  - "aot-trial.yml try-aot.mjs"
  - "FNET_TEST_CLI_BIN_DIR swap-cli.js"

  # Imperative/task forms
  - "Install @fnet/cli@next"
  - "Run the fast CI checks locally before pushing"
  - "Cut a manual emergency patch release"

  # Symptoms
  - "CI skipped play jobs on my pull request"
  - "Docs-only pull request passed ci in seconds"
  - "Nightly next did not publish"
---

# How the Flownet CLI is released

Integrating a change into `main` and publishing a release to users are two separate acts. Small
pull requests merge frequently through GitHub's merge queue without forcing every user to chase
a new `latest` version every few hours.

`fnetai/cli` follows the same release-train principles as `fnetai/atom` (RT1 to RT12), using the
tools that fit an npm + binary + Homebrew CLI: Conventional Commit squash titles, `release-please`,
and an npm `next` dist-tag for nightly previews.

## The rules (RT1 to RT12)

### How a change reaches `main`

| Rule | |
| --- | --- |
| RT1 | **One required check, `ci`, fast on a pull request.** `main`'s classic branch protection requires a single check, `ci`, turns on GitHub's merge queue (squash), and enables auto-merge. `ci` is an aggregator job in `.github/workflows/regression.yml` with `if: always()` that runs `bun scripts/ci/tier.mjs check-ci`. It fails closed if `plan` failed, produced missing/invalid outputs, or planned a tier inconsistent with the triggering event; every leg expected for the planned tier must end in `success` (any `failure` or `cancelled` leg always fails `ci`, and `skipped` is accepted only when `plan` excluded that leg). On `pull_request`, `plan` selects the fast tier: `unit tests (1/2)` and `unit tests (2/2)` (two parallel shards of the fast JS/Bun tests), `call-bin (windows 1/2)` and `call-bin (windows 2/2)` (two parallel shards including the Windows packaging and deploy tests), `matrix doc check` (`bun scripts/matrix/generate-doc.mjs --check`), `compare-generated-rust`, `compare-generated-rust-flows`, and `compare-rust-flow-ir`. |
| RT2 | **Docs-only pull requests pass in seconds without third-party actions.** `plan` runs `bun scripts/ci/tier.mjs plan` on a `fetch-depth: 2` checkout (`git diff --name-only --no-renames HEAD^1 HEAD`) with no third-party path-filter actions. `--no-renames` ensures a move from code to docs (e.g. `git mv src/util.js docs/util.md`) still reports the deleted code path and runs the fast tier. If a `pull_request` changes only `.justai/**`, `docs/**`, `*.md`, or `LICENSE` — excluding generated checked files such as `.justai/expert/reference/runtime-feature-matrix.md`, which count as code — `plan` marks `docs_only=true`, skips the fast and full legs, and `ci` succeeds in seconds. Empty diff lists fail closed (treated as non-docs). |
| RT3 | **The merge queue and `main` run the full tier (without blocking the queue on the self-hosted macOS lane).** On `merge_group`, `push` to `main`, nightly `schedule`, and `workflow_dispatch`, `plan` selects `tier=full` (`run_fast=true`, `run_full=true`). In addition to the fast-tier legs, the full tier gated by `ci` runs all five `play` groups (`all`, `probes`, `a2a`, `mcp`, `form`), the Bun `generated code against main` comparison (`compare-generated.sh`), `node packages against main` (`compare-generated-packages.sh`), `fnode-reference (bun, rust)`, live `runtime x feature matrix`, `unit tests (rust e2e 1/4)` through `(rust e2e 4/4)` (four shards of the Rust test files with `bun test --shard` and WebKitGTK 4.1 installed so the desktop window crate test runs on Linux too, because the whole suite takes about 54 minutes and with three shards a slow runner ran close to or past the 30-minute limit), and `install & binaries without node`. The cross-platform `fbin` lifecycle (`.github/workflows/fbin.yml`, bounded by `timeout-minutes: 25`, using `vars.RUNNER_MACOS` when set) runs on `push` to `main` and nightly `schedule` only — it is intentionally excluded from `ci` and `merge_group` so a self-hosted macOS runner outage cannot stall the merge queue, while any `fbin` failure on `main` still triggers `main-red`. |
| RT4 | **Main is checked nightly, and a red `main` opens `main-red`.** `.github/workflows/regression.yml` runs the full tier on `main` once a night (`02:00 UTC`) and on `workflow_dispatch`. If `ci` fails (or `fbin` fails/cancels) on `refs/heads/main` (`push`, `schedule`, or `workflow_dispatch`), the `main-red` job (which never runs on `pull_request`, `merge_group`, or feature branches) runs `scripts/ci/report-main-red.mjs` with `issues: write` to open or update an open `main-red` issue. |
| RT5 | **Pull requests land via auto-merge in the queue.** Once reviewed, authors and maintainers queue pull requests with `gh pr merge --auto --squash` instead of waiting on CI or bypassing the merge queue. |
| RT6 | **Run the fast tier locally before pushing.** `bun run test:fast` runs the matrix doc check and fast unit tests locally before pushing so CI confirms what is already known. |

### How `main` reaches users

| Rule | |
| --- | --- |
| RT7 | **Nightly previews publish to npm `next` only.** `.github/workflows/nightly-next.yml` runs once a night (`03:00 UTC`) and on `workflow_dispatch`, strictly gated on `github.ref == 'refs/heads/main'` (never on `pull_request`, `push`, or a dispatched feature branch). `scripts/release/next-due.mjs` inspects the **newest completed** full-tier run of `regression.yml` on `HEAD` (an older green `merge_group` or `push` run never outweighs a newer failing nightly `schedule` run) and checks whether `main` moved since the latest `v*` tag and the last npm `next` `gitHead`. When moved and green, it publishes `X.Y.(Z+1)-next.YYYYMMDD` to npm under dist-tag `next` using the same build, shim verification, and `npm publish --access public --tag next --ignore-scripts` steps as `release-binaries.yml` (npm only — no standalone binaries and no Homebrew tap update). If `main` is red, it does not publish and opens or updates the `main-red` issue instead. |
| RT8 | **Weekly `latest` train via `release-please` with draft releases.** Stable `latest` releases are not published per phase or per PR. `.github/workflows/release-please.yml` (`release-please-action@v5`, `release-type: node`, `GITHUB_TOKEN`, no App token, gated on `refs/heads/main`) creates or refreshes the rolling Release PR only on `workflow_dispatch` and a weekly `schedule` (`0 8 * * 1`, Monday `08:00 UTC`), bumping `package.json`, `CHANGELOG.md`, and the two `.justai` version lines (`.justai/expert.md` and `.justai/expert/check-and-update-the-flownet-cli.md`, via `extra-files` and `<!-- x-release-please-version -->` markers). On `push` to `main`, it triggers only when `.release-please-manifest.json` changes and sets `skip-github-pull-request: true`, so ordinary merges do not spam outdated `action_required` PR CI runs — only merging the Release PR creates a **draft** GitHub Release plus the `vX.Y.Z` tag (`draft: true`, `force-tag-creation: true`) and invokes `.github/workflows/release-binaries.yml` via `workflow_call` (the single publish path) to build standalone binaries, upload all assets to the draft release, un-draft the release (`gh release edit <tag> --draft=false`) so `releases/latest` and `install.sh` never see an empty release, publish npm `latest`, update `fnetai/homebrew-tap`, and run install verification. Because a PR updated with `GITHUB_TOKEN` places its `pull_request` `regression.yml` run in `action_required` (and GitHub ignores `workflow_dispatch` check runs for PR required checks), the workflow keeps `scripts/ci/approve-release-pr-ci.mjs` using the optional least-privilege repo secret `RELEASE_CI_APPROVE_TOKEN` (fine-grained PAT with `Actions: write` only — no `contents` or `pull-requests` write) to auto-approve when set; otherwise it logs a notice explaining that no one needs to act before a release and **the maintainer agent approves that single per-release run as part of releasing** (the owner is never the one asked). |
| RT9 | **Manual emergency patches remain possible (manifest note).** `.github/workflows/release-binaries.yml` still triggers on a pushed `v*` tag (`push: tags: ['v*']`), creating a draft release, uploading assets, un-drafting it, and publishing npm + Homebrew, so maintainers can ship a security or data-loss patch at any time without waiting for the weekly Release PR. Note: the manual tag path bypasses `release-please` and therefore does not update `.release-please-manifest.json` automatically; update `.release-please-manifest.json` (alongside `package.json` and the `.justai` version lines) in the release commit so `release-please` stays in sync. |
| RT10 | **Conventional Commit squash titles build the changelog.** Every PR is squash-merged with a Conventional Commit title (`feat(bun): ...`, `fix(rust): ...`, `docs: ...`). `release-please-config.json` groups user-visible types (`feat`, `fix`, `perf`, `revert`, `docs`, `refactor`) into `CHANGELOG.md` and hides internal types (`ci`, `chore`, `test`, `build`, `style`). |
| RT11 | **Cross-team dependencies use pre-releases only.** When `fnetai/atom` needs an unreleased `@fnet/cli` change, it installs from npm dist-tag `next` (`@fnet/cli@next`), never by forcing a `latest` release; likewise `fnetai/cli` takes unreleased Atom changes from Atom's `dev` nightly, never by forcing a stable Atom release. |
| RT12 | **A contract test holds the workflows to these rules.** `test/ci-workflows.test.js` parses `.github/workflows/*.yml`, `release-please-config.json`, `.release-please-manifest.json`, and the `.justai` version markers, and unit-tests `scripts/ci/tier.mjs` (including `--no-renames` moves, `runtime-feature-matrix.md` as code, and fail-closed `ci` checks) and `scripts/release/next-due.mjs` (including newest-completed-run precedence). |

## How are the release binaries compiled, and what is the AOT trial?

`scripts/release/compile-binaries.mjs` compiles `frun`, `fbin`, `fservice`, `fnode` and `fnet`
from `dist/`. Two lines in it decide how:

| Constant | Today | What it does |
| --- | --- | --- |
| `RELEASE_TRIM` | `true` | Bun's `--trim`: leaves out the APIs the program does not use. `--no-trim` or `FNET_RELEASE_TRIM=0` turns it off for one run. |
| `RELEASE_AOT` | `true` | Bun's `--aot`: machine code at build time and no JIT in the binary. `--no-aot` turns it off for one run. It compiles only for the system it runs on; with `--target` add `--no-aot`. |

**The released binaries are compiled ahead of time (`fnetai/cli#611`).** A command starts 2.5 to 5
times faster than with a JIT and a small `fnet build` takes about half the time; a build of 300
steps takes about as long as before. `fnet` and `fnode` are 3 to 9 MB larger.

- **Every target is compiled on a machine of its own** (`release-binaries.yml`), because `--aot`
  cannot compile for another system. The job stops when the machine is not the target, and runs
  every binary before it is packed.
- **`.env` is loaded as before.** With `--aot` Bun leaves the `.env` of the folder alone unless
  `compile.autoloadDotenv` is set. The script sets it: `frun` hands those variables to the
  commands it starts.
- **The binaries do not depend on the processor of the build machine.** Six x64 processors, with
  and without AVX-512, compiled the same bytes. What a binary needs is what Bun itself needs.
- **The way back is one line:** `RELEASE_AOT = false`.

To compare the two on the machine you are on:

```bash
bun run build
bun scripts/release/try-aot.mjs
```

It compiles the five both ways and compares size, `--version` and `--help`, the files
`fnet build` writes, and time. It exits with 1 when a binary does not compile, does not run or
writes something else; times are only shown. The workflow `.github/workflows/aot-trial.yml` runs
the same script on a machine of each release target (`gh workflow run aot-trial.yml`). It is
started by hand only, publishes nothing and reads no secret.

### How do I run the tests against the compiled binaries?

`FNET_TEST_CLI_BIN_DIR` names a folder with the five binaries; the templates lie beside it. The
tests then start `fnet`, `fnode`, `frun`, `fbin` and `fservice` from there instead of from `src/`:

```bash
bun run build
bun scripts/release/compile-binaries.mjs --outdir /tmp/fnet-aot/bin
cp -R template /tmp/fnet-aot/template
export FNET_TEST_CLI_BIN_DIR=/tmp/fnet-aot/bin
bun scripts/conformance/run.mjs --runtime bun      # and --runtime rust
bun scripts/process-corpus/run.mjs --runtime bun --mode all
bun test --preload ./test/helpers/swap-cli.js test/cli-strict-commands.test.js
```

The preload switches the starts of the CLI in the test files and prints how many it switched and
which files had none: those did not test the binaries.

## Installing the nightly `next` channel

Nightly `next` builds publish to npm only (no GitHub Release native binaries and no Homebrew tap
updates), so `bin/*` runs via `#!/usr/bin/env bun` — **Bun is required** to run `@fnet/cli@next`:

```bash
bun install -g @fnet/cli@next
# or (with Bun on PATH):
npm install -g @fnet/cli@next
```

## Related

- `check-and-update-the-flownet-cli.md`
- `install-the-flownet-cli.md`
- `reference/runtime-feature-matrix.md`
