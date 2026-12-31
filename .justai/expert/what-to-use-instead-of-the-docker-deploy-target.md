---
tags:
  - flownet
  - deploy
  - docker
  - rust-warp
  - image
  - migration
  - removed

summary: |
  What replaced the removed `docker`, `rust-warp`, and `rust` deploy target types. Shows the
  before/after YAML for `type: image`, lists exactly what `type: image` does not do (Google
  Cloud Build / Cloud Run, AWS ECR login, custom Dockerfiles/scripts, `template/deploy/to-docker/`,
  and `config:` values baked into images), shows how to run those steps yourself, and explains
  what to use instead of `rust-warp` / `rust`.

queries:
  - "What do I use instead of the docker deploy target?"
  - "Why was type: docker removed?"
  - "How do I migrate from type: docker to type: image?"
  - "What replaces type: rust-warp or type: rust?"
  - "My project has template/deploy/to-docker/ — does type: image read it?"
  - "How do I deploy a Flownet container image to Google Cloud Run now?"
  - "How do I push a Flownet container image to AWS ECR now?"
  - "type: docker removed"
  - "type: rust-warp removed"
  - "template/deploy/to-docker"
---

# What do I use instead of the docker deploy target?

Use **`type: image`** instead of `type: docker`.

The legacy `type: docker` target (along with `type: rust-warp` and its alias `type: rust`)
has been removed from the Flownet CLI. If an enabled target still uses one of those types,
`fnet deploy` / `fnode deploy` stops **before any target runs** (even if an `npm` target
appears above it). A target with `enabled: false` is skipped and does not stop the deploy.

## 1. Before and after

Before (`type: docker`, removed):

```yaml
targets:
  container:
    type: docker
    enabled: true
    version: "0.1.0"
    params:
      name: my-flow
      template: docker
```

After (`type: image`):

```yaml
targets:
  container:
    type: image
    enabled: true
    version: "0.1.0"
    params:
      name: my-flow
      base: debian     # or alpine, or a custom base image
      push: true       # remove or set dryRun: true to build locally only
```

`type: image` works for Bun nodes, Bun flows, Rust nodes, and Rust flows, runs as a
non-root `app` user with `tini --` as PID 1, and produces a small image containing only the
compiled binary instead of `node_modules` and `npm run cli`. See
`put-a-flow-into-a-container-image.md` for all options.

## 2. Migrating `template: gcloud` (Google Cloud Artifact Registry / Cloud Run)

Before (`type: docker`, removed):

```yaml
targets:
  gcloud:
    type: docker
    enabled: true
    config: gcloud
    version: "0.1.0"
    params:
      name: my-flow
      template: gcloud
```

After (`type: image`):

```yaml
targets:
  gcloud:
    type: image
    enabled: true
    version: "0.1.0"
    params:
      name: us-central1-docker.pkg.dev/my-project/my-repo/my-flow
      base: debian
      platforms:
        - linux/amd64
      push: true
```

Log in once before pushing, then deploy (and update Cloud Run if you use it):

```bash
gcloud auth configure-docker us-central1-docker.pkg.dev
fnet deploy
gcloud run deploy my-flow --image us-central1-docker.pkg.dev/my-project/my-repo/my-flow:0.1.1 --region us-central1
```

## 3. Migrating `template: aws` (AWS ECR)

Before (`type: docker`, removed):

```yaml
targets:
  aws:
    type: docker
    enabled: true
    config: aws
    version: "0.1.0"
    params:
      name: my-flow
      template: aws
```

After (`type: image`):

```yaml
targets:
  aws:
    type: image
    enabled: true
    version: "0.1.0"
    params:
      name: 123456789012.dkr.ecr.us-east-1.amazonaws.com/my-flow
      base: debian
      platforms:
        - linux/amd64
      push: true
```

Log in before pushing, then deploy:

```bash
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com
fnet deploy
```

## 4. What changes with `type: image` (and what it does not do)

- **Built on your machine, not in Google Cloud:** on an arm64 Mac, Cloud Run and most AWS
  targets need `platforms: [linux/amd64]`. With `docker`, building for a different
  architecture than your host requires `docker buildx` (BuildKit); the legacy Docker builder
  cannot cross-build platforms and `type: image` refuses up front if `buildx` is missing.
  Install `docker-buildx`, use `podman`, or run `fnet deploy` on a `linux/amd64` CI runner.
  For Rust flows, building on a matching native runner also avoids slow emulated `cargo build`.
- **Compiled standalone program:** there is no Node.js, no `node_modules`, and no `image_base`
  in the final image.
- **No `config:` values baked into the image:** `type: image` ignores `config:` (with a
  warning) so secrets never enter image layers. Put non-secret defaults in `params.env` and
  pass secrets when the container starts (`docker run -e ...`, `--env-file`, or your cloud
  service's runtime environment variables).
- **No custom `Dockerfile`, `build.sh`, `params.scripts`, or local `template/deploy/to-docker/`:**
  if a project has a local `template/deploy/to-docker/` folder, the refusal message calls it
  out. Keep your own `Dockerfile` and build script using `fnet build` / `fnet cli:compile` or
  `type: binary`.

If you cannot migrate yet, stay on Flownet CLI `1.76.0`.

## 5. What replaces `type: rust-warp` and `type: rust`

The removed `type: rust-warp` target (and its alias `type: rust`) wrapped a JavaScript
web-app bundle (`dist/app/esm`) in a legacy Rust `warp` static server. It was unrelated to
the Rust runtime (`features.runtime.type: rust`).

- **To ship a program with an embedded browser page:** enable `features.cli.app` and deploy
  with **`type: binary`** (standalone archives) or **`type: image`** (container image).
- **To publish a native Rust node to crates.io:** use **`type: crates`**.

## 6. Disabling an old target without deleting it

If you are not ready to migrate a target yet, set `enabled: false`:

```yaml
targets:
  old-docker:
    type: docker
    enabled: false
```

Disabled targets are passed over before validation runs.

## What it was checked with

Run verbatim against the built CLI (`dist/fnet/index.js`):

- A flow project with `type: docker` and `enabled: false` built and deployed with exit `0`.
- A flow project with `type: docker`, `enabled: true`, and a local `template/deploy/to-docker/`
  folder exited `1` before any target ran, printing the `type: image` replacement message and
  calling out `template/deploy/to-docker/`.
- The `gcloud` (Artifact Registry) and `aws` (ECR) target examples were checked with
  `dryRun: true` (no live registry push was run): on an arm64 Mac without `docker buildx`,
  `platforms: [linux/amd64]` refuses upfront naming `docker buildx`.

## Related

- `put-a-flow-into-a-container-image.md`
- `give-a-compiled-program-to-someone-without-bun-or-rust.md`
- `reference/deploy.md`
