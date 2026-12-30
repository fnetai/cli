---
tags:
  - flownet
  - deploy
  - image
  - container
  - docker
  - podman
  - bun
  - rust
  - how-to

summary: |
  How to build and optionally push a container image for a Flownet flow or node (Bun or Rust)
  using deploy `type: image`. Covers `base` (`debian`, `alpine`, custom), `params.env` vs
  runtime secrets, writable `/app` as non-root `app` user (ephemeral without a volume),
  `params.args` and `docker run` replacing default `CMD`, plain `tini --` PID 1 and immediate
  shutdown within 7.5 s, `dryRun`/`dry_run`, `push: true`, tags, `platforms`, `podman`,
  `params.aot: false`, non-page `features.copy`, and approximate layer-sum sizes.

queries:
  - "How do I put my flow into a container image?"
  - "How do I put a Flownet node into a Docker image?"
  - "How do I build a container image with type: image?"
  - "How do I run a Flownet flow in Docker or Podman?"
  - "What does deploy type: image do?"
  - "How do I pass environment variables or secrets to a Flownet container?"
  - "Where can a Flownet program write files inside a container?"
  - "How do docker run arguments interact with params.args?"
  - "How do I build a small Alpine container image for a Rust flow?"
  - "Why does type: image refuse a version with +?"
  - "Why does type: image warn that config: is ignored?"
  - "type: image"
  - "params.args"
  - "params.env"
  - "params.base"
  - "params.push"
  - "params.tool podman"
---

# How do I put my flow into a container image?

Add a `type: image` target to `targets:` (or `fnet/targets.yaml`) and run `fnet deploy` (for
a flow) or `fnode deploy` (for a node). It builds a container image containing only the
compiled program, `tini`, CA certificates, and any non-page `features.copy` files — no Bun
or Rust toolchain in the final image. It works for all four project kinds: Bun node, Bun
flow, Rust node, and Rust flow.

## 1. Minimal example (Bun flow)

`fnet.yml`:

```yaml
name: greeter-flow
features:
  s::runtime.type: bun
  cli:
    enabled: true
    host: 127.0.0.1
    port: 8080
    http:
      enabled: true
targets:
  container:
    type: image
    enabled: true
    dryRun: true
    version: "0.1.0"
    params:
      name: greeter-flow
      base: debian
```

`src/index.yml`:

```yaml
main:
  params:
    - name: world
  steps:
    - greet:
        return:
          greeting: e::`Hello, ${v.name}!`
```

Build the image locally without pushing or bumping `version:`:

```bash
fnet deploy
```

Start it and call the HTTP endpoint:

```bash
docker run --rm -p 8080:8080 greeter-flow:0.1.1
```

In another terminal:

```bash
curl -s -X POST http://127.0.0.1:8080/greeter-flow \
  -H 'content-type: application/json' \
  -d '{"name":"Ada"}'
```

The container listens on `0.0.0.0:8080` automatically even though `fnet.yml` declares
`cli.host: 127.0.0.1`.

## 2. Rust flow example (small Alpine image)

Set `s::runtime.type: rust` in `fnet.yml` and `base: alpine` on the target:

```yaml
name: greeter-rust
features:
  s::runtime.type: rust
  cli:
    enabled: true
    host: 127.0.0.1
    port: 8080
    http:
      enabled: true
targets:
  container:
    type: image
    enabled: true
    dryRun: true
    version: "0.1.0"
    params:
      name: greeter-rust
      base: alpine
```

`src/index.yml` (Rust expressions differ from JavaScript; use a plain variable path such as
`v::name`, or a Rust `e::` expression):

```yaml
main:
  params:
    - name: world
  steps:
    - greet:
        return:
          greeting: v::name
```

`type: image` builds the Rust binary inside a multi-stage `rust:1-alpine` builder and copies
only the compiled binary into `alpine:3.21` with `tini` and `ca-certificates`.

## 3. Target parameters

| Key | Purpose |
| --- | --- |
| `params.name` | Image repository name (defaults to the binary name). |
| `params.base` | `debian` (default, `debian:trixie-slim`), `alpine` (`alpine:3.21`), or a custom base image reference (must have `tini`, or `apt-get`/`apk` to install it — the build fails if `command -v tini` fails). |
| `params.musl` | For a custom base image that uses musl libc (Alpine-like), set `musl: true`. Ignored for `debian` and `alpine`, which already know their libc. |
| `params.env` | Non-secret key/value map emitted as `ENV` directives in the Dockerfile. Values escape `\`, `"`, and `$`; line breaks (`\r`/`\n`) are refused by key name. |
| `params.args` | List (array) of strings used as the image's default `CMD` (never split on spaces). |
| `params.push` | `true` pushes both tags to the registry after building (ignored when `dryRun`/`dry_run` is `true`). |
| `params.platforms` | One or both of `linux/amd64`, `linux/arm64` (defaults to the host Linux architecture). Always passes `--platform` even for a single platform. |
| `params.tool` | `docker` or `podman` (defaults to `docker` if on `PATH`, else `podman`). |
| `params.aot` | Set `params.aot: false` on a Bun project with `features.cli.aot: true` to compile without AOT for this target (useful for cross-platform builds). |
| `params.bin` | Override the binary name (single name; scoped names and paths are refused). |
| `params.profile` | Rust Cargo profile (defaults to `dist`, or `release` when `features.cli.trim: false`). |

## 4. `params.env` can be read by whoever has the image

Every entry in `params.env` is written into the image as a Dockerfile `ENV` instruction.
**Anyone who can pull or inspect the image can read it** (for example with `docker inspect`
or `docker history`). Do **not** put secrets in `params.env`.

Pass secrets when the container starts instead:

```bash
docker run --rm -p 8080:8080 -e API_TOKEN="$API_TOKEN" greeter-flow:0.1.1
# or
docker run --rm -p 8080:8080 --env-file .env greeter-flow:0.1.1
```

If a target sets `config:`, `type: image` ignores it and prints a warning — `.fnet` config
files are never read into container images.

## 5. `/app` is writable, but gone when the container is removed

The image creates an unprivileged `app` user, sets `WORKDIR /app`, runs `chown app:app /app`,
and switches to `USER app`. Your flow can write files by relative path (for example
`note.txt` lands at `/app/note.txt`).

**Anything written inside `/app` lives only in the container's writable layer and is gone
when the container is removed.** Mount a volume for files that must survive restarts:

```bash
docker volume create greeter-data
docker run --rm -p 8080:8080 -v greeter-data:/app/data greeter-flow:0.1.1
```

When using a host bind mount instead of a named volume, make sure the host directory is
writable by the container's non-root `app` user.

Non-page `features.copy` files are staged into `/app/` owned by `app` beside the binary
(in-project symlinks are dereferenced; escaping symlinks, secret files inside copied folders
or wildcards such as `.env`, `*.fnet`, `.npmrc`, `.git`, and collisions with the binary name
are refused).

## 6. `params.args` and `docker run` arguments

The generated image sets:

- `ENTRYPOINT`: `["/usr/bin/tini", "--", "/app/<bin>"]` on Debian, or
  `["/sbin/tini", "--", "/app/<bin>"]` on Alpine.
- `CMD`: `params.args` when set, otherwise the project's detected server mode with
  `--cli-host 0.0.0.0` and `--cli-port <port>` (`cli.port` / `app.port`, defaulting to
  `8080`):
  - `app`, `http`, `a2a`, `webhook`, `websocket`:
    `["--cli-mode", "<mode>", "--cli-host", "0.0.0.0", "--cli-port", "<port>"]`
  - `mcp`:
    `["--cli-mode", "mcp", "--mcp-transport", "http", "--cli-host", "0.0.0.0", "--cli-port", "<port>"]`

**Arguments given to `docker run <image> ...` replace the default `CMD` arguments.** For
example, to run one invocation instead of starting the HTTP server:

```bash
docker run --rm greeter-flow:0.1.1 --name Ada
```

Or to run the HTTP server on a different port inside the container:

```bash
docker run --rm -p 9000:9000 greeter-flow:0.1.1 --cli-mode http --cli-host 0.0.0.0 --cli-port 9000
```

## 7. Signals and clean shutdown

The image uses plain `tini --` (without `-g`) as PID 1 so `SIGTERM` and `SIGINT` reach the
program cleanly and zombie processes are reaped. Flownet's own program shuts down child
processes it started (including `shell:` steps) immediately and within `7.5 s`, while
leaving `detached: true` children alone.

## 8. Tags, `dryRun`, `push`, and `platforms`

- **Tags:** every build produces `<name>:<version>` and `<name>:latest`. Versions come from
  `target.version` (patch-bumped on deploy) or the project version (`0.1.0` default). OCI
  tags do not allow `+`, so versions containing `+` are refused before building.
- **`dryRun` / `dry_run`:** builds the image locally, never pushes (even if `push: true`),
  and does not write back the bumped version. Works as `dryRun: true`, `dry_run: true`,
  `params.dryRun: true`, or `params.dry_run: true`.
- **`platforms`:** building for a different architecture than the host (for example
  `platforms: [linux/amd64]` on an arm64 Mac) with `docker` requires `docker buildx`
  (BuildKit) — the legacy Docker builder cannot cross-build platforms, so `type: image`
  refuses upfront when `buildx` is missing. Multi-platform builds
  (`[linux/amd64, linux/arm64]`) require `podman manifest` or a pre-configured
  `docker buildx` builder (with `push: true` for the `docker-container` driver or classic
  `docker` driver without containerd). The CLI never runs `docker buildx create --use`.
  For Rust flows, building on a matching native runner avoids slow emulated `cargo build`.

## 9. Approximate image sizes

Measured as the **sum of image layers** (not `docker images` containerd total):

| Runtime & Base | Approx. total | Breakdown |
| --- | --- | --- |
| Bun + Debian (`debian:trixie-slim`) | ~260 MB | `110 MB` base + `5.46 MB` tini/ca-certs + `145 MB` binary |
| Bun + Alpine (`alpine:3.21` + `libstdc++ libgcc`) | ~147 MB | `8.8 MB` base + `4.33 MB` pkgs + `134 MB` binary |
| Rust + Debian (`debian:trixie-slim`) | ~119 MB | `110 MB` base + `5.46 MB` tini/ca-certs + `3.18 MB` binary |
| Rust + Alpine (`alpine:3.21`) | ~13.6 MB | `8.8 MB` base + `1.43 MB` pkgs + `3.35 MB` binary |

## What it was checked with

Run verbatim against the built CLI (`dist/fnet/index.js`) with Docker (`linux/arm64`):

- `greeter-flow` (Bun flow, `base: debian`, `dryRun: true`): built `greeter-flow:0.1.1` and
  `greeter-flow:latest` with `User=app`, `ENTRYPOINT=["/usr/bin/tini","--","/app/greeter-flow"]`,
  `CMD=["--cli-mode","http","--cli-host","0.0.0.0","--cli-port","8080"]`; `POST /greeter-flow`
  returned `{"greeting":"Hello, Ada!"}`; `docker run --rm greeter-flow:0.1.1 --name Ada`
  replaced `CMD` and printed `{ greeting: "Hello, Ada!", }`; overriding with
  `--cli-mode http --cli-host 0.0.0.0 --cli-port 9000` answered on port `9000`.
- `greeter-rust` (Rust flow, `base: alpine`, `dryRun: true`): built `greeter-rust:0.1.1` with
  `User=app` and `ENTRYPOINT=["/sbin/tini","--","/app/greeter-rust"]`; `POST /greeter-rust`
  returned `{"greeting":"Ada"}`.
- Named volume (`docker volume create`) verified writable; host bind-mount permissions depend
  on matching the container's non-root `app` user.

## Related

- `what-to-use-instead-of-the-docker-deploy-target.md`
- `give-a-compiled-program-to-someone-without-bun-or-rust.md`
- `reference/deploy.md`
- `reference/program.md`
