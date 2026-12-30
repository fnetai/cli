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

## 2. What `type: image` does not do

`type: image` intentionally builds and optionally pushes a container image — nothing else.
Run these steps yourself when you need them:

| Old `type: docker` feature | What to do instead |
| --- | --- |
| Building in Google Cloud (`template: gcloud`, Cloud Build / Cloud Run) | Build and push with `type: image` (e.g. `params.name: REGION-docker.pkg.dev/PROJECT/REPO/my-flow`, `push: true`), then run `gcloud run deploy my-flow --image REGION-docker.pkg.dev/PROJECT/REPO/my-flow:0.1.1`. |
| Logging in to AWS / ECR (`template: aws`) | Log in before deploying: `aws ecr get-login-password --region REGION \| docker login --username AWS --password-stdin ACCOUNT.dkr.ecr.REGION.amazonaws.com`, then run `fnet deploy` with `params.name: ACCOUNT.dkr.ecr.REGION.amazonaws.com/my-flow` and `push: true`. |
| Custom `Dockerfile`, `build.sh`, `params.scripts`, or local `template/deploy/to-docker/` | `type: image` does not read `template/deploy/to-docker/` or run custom build scripts. If a project has `template/deploy/to-docker/`, the refusal message calls it out. Keep your own `Dockerfile` and build script using `fnet build` / `fnet cli:compile` or `type: binary`. |
| Putting `config:` values into the image | `type: image` ignores `config:` (with a warning) so secrets are not baked into layers. Put non-secret defaults in `params.env` and pass secrets at container start (`docker run -e ...` or `--env-file`). |

## 3. What replaces `type: rust-warp` and `type: rust`

The removed `type: rust-warp` target (and its alias `type: rust`) wrapped a JavaScript
web-app bundle (`dist/app/esm`) in a legacy Rust `warp` static server. It was unrelated to
the Rust runtime (`features.runtime.type: rust`).

- **To ship a program with an embedded browser page:** enable `features.cli.app` and deploy
  with **`type: binary`** (standalone archives) or **`type: image`** (container image).
- **To publish a native Rust node to crates.io:** use **`type: crates`**.

## 4. Disabling an old target without deleting it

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
- The migrated `type: image` example (`greeter-flow`) built and served HTTP requests in Docker.

## Related

- `put-a-flow-into-a-container-image.md`
- `give-a-compiled-program-to-someone-without-bun-or-rust.md`
- `reference/deploy.md`
