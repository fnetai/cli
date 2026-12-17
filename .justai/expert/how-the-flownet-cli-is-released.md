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

  # Noun/keyword phrases
  - "release trains"
  - "merge queue"
  - "fast tier"
  - "full tier"
  - "nightly next dist-tag"
  - "release-please"
  - "main-red issue"
  - "rules RT1 to RT12"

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
| RT1 | **One required check, `ci`, fast on a pull request.** `main`'s branch ruleset requires a single check, `ci`, turns on GitHub's merge queue (squash), and enables auto-merge. `ci` is an aggregator job in `.github/workflows/regression.yml` with `if: always()` that runs `bun scripts/ci/tier.mjs check-ci` and fails unless `plan` succeeded and every leg expected for the planned tier ended in `success` (any `failure` or `cancelled` leg always fails `ci`, and `skipped` is accepted only when `plan` excluded that leg). On `pull_request`, `plan` selects the fast tier (under ~5 minutes): `unit tests` (fast JS/Bun tests), `matrix doc check` (`bun scripts/matrix/generate-doc.mjs --check`), `compare-generated-rust`, and `compare-generated-python`. |
| RT2 | **Docs-only pull requests pass in seconds without third-party actions.** `plan` runs `bun scripts/ci/tier.mjs plan` on a `fetch-depth: 2` checkout (`git diff --name-only HEAD^1 HEAD`) with no third-party path-filter actions. If a `pull_request` changes only `.justai/**`, `docs/**`, `*.md`, or `LICENSE`, `plan` marks `docs_only=true`, skips the fast and full legs, and `ci` succeeds in seconds. Empty diff lists fail closed (treated as non-docs). |
| RT3 | **The merge queue and `main` run the full tier.** On `merge_group`, `push` to `main`, nightly `schedule`, and `workflow_dispatch`, `plan` selects `tier=full` (`run_fast=true`, `run_full=true`). In addition to the fast-tier legs, the full tier runs all five `play` groups (`all`, `probes`, `a2a`, `mcp`, `form`), the Bun `generated code against main` comparison (`compare-generated.sh`), `node packages against main` (`compare-generated-packages.sh`), `fnode-reference (bun, python, rust)`, live `runtime x feature matrix`, `unit tests (rust e2e)`, `unit tests (python e2e)`, `install & binaries without node`, and `fbin` across macOS (using `vars.RUNNER_MACOS` when set), Ubuntu, and Windows via `workflow_call` into `.github/workflows/fbin.yml`. |
| RT4 | **Main is checked nightly, and a red `main` opens `main-red`.** `.github/workflows/regression.yml` runs the full tier on `main` once a night (`02:00 UTC`) and on `workflow_dispatch`. If `ci` fails on `push` to `main`, `schedule`, or `workflow_dispatch`, the `main-red` job (which never runs on `pull_request` or `merge_group`) runs `scripts/ci/report-main-red.mjs` with `issues: write` to open or update an open `main-red` issue. |
| RT5 | **Pull requests land via auto-merge in the queue.** Once reviewed, authors and maintainers queue pull requests with `gh pr merge --auto --squash` instead of waiting on CI or bypassing the merge queue. |
| RT6 | **Run the fast tier locally before pushing.** `bun run test:fast` runs the matrix doc check and fast unit tests locally before pushing so CI confirms what is already known. |

### How `main` reaches users

| Rule | |
| --- | --- |
| RT7 | **Nightly previews publish to npm `next` only.** `.github/workflows/nightly-next.yml` runs once a night (`03:00 UTC`) and on `workflow_dispatch` (never on `pull_request` or `push`). `scripts/release/next-due.mjs` checks whether `main` moved since the latest `v*` tag and the last npm `next` `gitHead`, and whether a completed full-tier run of `regression.yml` on `HEAD` succeeded. When moved and green, it publishes `X.Y.(Z+1)-next.YYYYMMDD` to npm under dist-tag `next` using the same build, shim verification, and `npm publish --access public --tag next --ignore-scripts` steps as `release-binaries.yml` (npm only — no standalone binaries and no Homebrew tap update). If `main` is red, it does not publish and opens or updates the `main-red` issue instead. |
| RT8 | **Weekly `latest` train via `release-please`.** Stable `latest` releases are not published per phase or per PR. `.github/workflows/release-please.yml` (`release-type: node`) maintains a rolling Release PR on `main` that bumps `package.json`, `CHANGELOG.md`, and the two `.justai` version lines (`.justai/expert.md` and `.justai/expert/check-and-update-the-flownet-cli.md`, via `extra-files` and `<!-- x-release-please-version -->` markers). Merging the Release PR on a weekly cadence tags `vX.Y.Z`, creates the GitHub Release, and invokes `.github/workflows/release-binaries.yml` via `workflow_call` (because a tag pushed with `GITHUB_TOKEN` does not trigger other workflows) to build standalone binaries, upload them to the release, publish npm `latest`, update `fnetai/homebrew-tap`, and run install verification. |
| RT9 | **Manual emergency patches remain possible.** `.github/workflows/release-binaries.yml` still triggers on a pushed `v*` tag (`push: tags: ['v*']`), so maintainers can ship a security or data-loss patch release at any time without waiting for the weekly Release PR. |
| RT10 | **Conventional Commit squash titles build the changelog.** Every PR is squash-merged with a Conventional Commit title (`feat(python): ...`, `fix(rust): ...`, `docs: ...`). `release-please-config.json` groups user-visible types (`feat`, `fix`, `perf`, `revert`, `docs`, `refactor`) into `CHANGELOG.md` and hides internal types (`ci`, `chore`, `test`, `build`, `style`). |
| RT11 | **Cross-team dependencies use pre-releases only.** When `fnetai/atom` needs an unreleased `@fnet/cli` change, it installs from npm dist-tag `next` (`@fnet/cli@next`), never by forcing a `latest` release; likewise `fnetai/cli` takes unreleased Atom changes from Atom's `dev` nightly, never by forcing a stable Atom release. |
| RT12 | **A contract test holds the workflows to these rules.** `test/ci-workflows.test.js` parses `.github/workflows/*.yml`, `release-please-config.json`, `.release-please-manifest.json`, and the `.justai` version markers, and unit-tests `scripts/ci/tier.mjs` and `scripts/release/next-due.mjs`. It fails if `regression.yml` drops `merge_group`, `ci` drops `if: always()` or misses a leg, `main-red` can run on a PR or merge group, any credential-bearing publish workflow can trigger on `pull_request`, `release-binaries.yml` drops `workflow_call` or `v*` tag push, or the `.justai` `extra-files` markers drift. |

## Installing the nightly `next` channel

```bash
bun install -g @fnet/cli@next
# or
npm install -g @fnet/cli@next
```

Nightly `next` builds publish to npm only (no GitHub Release binaries or Homebrew tap updates), so
`postinstall` automatically falls back to the Bun JS shims in `bin/*`.

## Related

- `check-and-update-the-flownet-cli.md`
- `install-the-flownet-cli.md`
- `reference/runtime-feature-matrix.md`
