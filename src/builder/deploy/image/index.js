import fs from 'node:fs';
import path from 'node:path';
import { runProcess as sharedRunProcess } from '../../../utils/run-process.js';
import which from '../../common/which.js';
import { assertSingleDeployBin } from '../../common/deploy-bin.js';
import { splitCopyTargetsForApp } from '../../common/copy-targets.js';
import { buildCliView } from '../../common/views/cli.js';
import { findBun, compileBinary } from '../../../utils/fbin/compile.js';
import { checkName } from '../../../utils/fbin/install.js';
import { resolveProjectBinName, resolveCliEntry } from '../../../utils/fbin/install-project.js';
import { projectRootOf } from '../../../utils/workspace.js';
import { toCrateName } from '../../runtimes/rust/api/init-features.js';
import { resolveBinaryVersion } from '../binary/index.js';
import { stageCopiedFiles } from '../copied-files.js';
import { isTargetDryRun } from '../../common/deploy-dry-run.js';
import { stageRustBoxCrate } from '../rust-stage.js';

const DEFAULT_DEBIAN_BASE = 'debian:trixie-slim';
const DEFAULT_ALPINE_BASE = 'alpine:3.21';
const DEFAULT_RUST_DEBIAN_BUILDER = 'rust:1-slim-trixie';
const DEFAULT_RUST_ALPINE_BUILDER = 'rust:1-alpine';

const VALID_PLATFORMS = new Set(['linux/amd64', 'linux/arm64']);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const IMAGE_REPO_RE = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]+)?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function runProcess(cmd, args, { cwd, env, streamStderr = false } = {}) {
  return sharedRunProcess(cmd, args, { cwd, env, stdio: 'capture', streamStderr });
}

function hostLinuxArch() {
  return process.arch === 'arm64' ? 'arm64' : 'amd64';
}

function bunTargetForPlatform(platform, musl) {
  const [, arch] = platform.split('/');
  const bunArch = arch === 'amd64' ? 'x64' : 'arm64';
  return `bun-linux-${bunArch}${musl ? '-musl' : ''}`;
}

function isHostPlatformMatch(platform, musl) {
  if (process.platform !== 'linux') return false;
  if (platform !== `linux/${hostLinuxArch()}`) return false;
  if (musl) {
    return fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1');
  }
  return true;
}

/**
 * Validate an OCI image repository name (lowercase, no `:tag`, no whitespace or control characters).
 */
export function validateImageName(raw, targetName = 'image') {
  const name = String(raw ?? '').trim();
  if (!name || /[\s\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`The target '${targetName}' (image) needs a valid params.name (no whitespace or control characters).`);
  }
  const lastSlash = name.lastIndexOf('/');
  const afterSlash = lastSlash >= 0 ? name.slice(lastSlash + 1) : name;
  if (afterSlash.includes(':')) {
    throw new Error(
      `The target '${targetName}' (image) refuses tag in params.name ('${name}'). ` +
      `Use the repository name only; tags come from target version (:<version>, :latest).`
    );
  }
  if (!IMAGE_REPO_RE.test(name)) {
    throw new Error(
      `The target '${targetName}' (image) has invalid params.name '${name}'. ` +
      `Use a lowercase OCI repository name (for example 'ghcr.io/org/app' or 'my-app').`
    );
  }
  return name;
}

/**
 * Escape a value for a double-quoted Dockerfile `ENV` directive (`\`, `"`, and `$`).
 */
export function escapeDockerfileEnvValue(val) {
  return String(val)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$');
}

/**
 * Normalize and validate `params.platforms` (defaults to current host Linux architecture).
 */
export function normalizeImagePlatforms(raw, targetName = 'image') {
  if (raw === undefined || raw === null) {
    return [`linux/${hostLinuxArch()}`];
  }
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const text = String(item ?? '').trim().toLowerCase();
    if (!text) continue;
    const normalized = text === 'linux/x86_64' || text === 'linux/x64'
      ? 'linux/amd64'
      : (text === 'linux/aarch64' ? 'linux/arm64' : text);
    if (!VALID_PLATFORMS.has(normalized)) {
      throw new Error(
        `The target '${targetName}' (image) refuses unsupported platform '${item}'. Supported: linux/amd64, linux/arm64.`
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  if (out.length === 0) {
    throw new Error(`The target '${targetName}' (image) needs at least one platform in params.platforms.`);
  }
  return out;
}

/**
 * Resolve runtime base image, Rust builder image, family (`debian` | `alpine` | `custom`),
 * musl flag, and tini path.
 */
export function resolveImageBase({ base, musl: explicitMusl, targetName = 'image' } = {}) {
  const raw = base === undefined || base === null || String(base).trim() === ''
    ? 'debian'
    : String(base).trim();
  if (/[\s\x00-\x1f\x7f]/.test(raw) || !SAFE_IMAGE_REF_RE.test(raw)) {
    throw new Error(`The target '${targetName}' (image) has invalid params.base '${raw}'.`);
  }
  if (raw === 'debian') {
    return {
      family: 'debian',
      runtimeImage: DEFAULT_DEBIAN_BASE,
      builderImage: DEFAULT_RUST_DEBIAN_BUILDER,
      musl: false,
      tiniPath: '/usr/bin/tini',
    };
  }
  if (raw === 'alpine') {
    return {
      family: 'alpine',
      runtimeImage: DEFAULT_ALPINE_BASE,
      builderImage: DEFAULT_RUST_ALPINE_BUILDER,
      musl: true,
      tiniPath: '/sbin/tini',
    };
  }
  const musl = explicitMusl === true || /alpine/i.test(raw);
  return {
    family: 'custom',
    runtimeImage: raw,
    builderImage: musl ? DEFAULT_RUST_ALPINE_BUILDER : DEFAULT_RUST_DEBIAN_BUILDER,
    musl,
    tiniPath: 'tini',
  };
}

function validateEnvMap(rawEnv, targetName = 'image') {
  if (rawEnv === undefined || rawEnv === null) return [];
  if (typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    throw new Error(`The target '${targetName}' (image) requires params.env to be a key/value map.`);
  }
  const entries = [];
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!ENV_KEY_RE.test(k)) {
      throw new Error(`The target '${targetName}' (image) has invalid params.env key '${k}'.`);
    }
    if (v === null || v === undefined || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) {
      throw new Error(`The target '${targetName}' (image) requires params.env.${k} to be a string, number, or boolean.`);
    }
    const text = String(v);
    if (/[\r\n]/.test(text)) {
      throw new Error(
        `The target '${targetName}' (image) refuses a line break in params.env.${k}. Pass multi-line values at container start (docker run -e / --env-file).`
      );
    }
    entries.push([k, text]);
  }
  return entries;
}

/**
 * Determine default container `EXPOSE` port and `CMD` arguments for the project's server mode.
 * `params.args` must be a list of strings (never split on spaces).
 */
export function resolveImageServerCmd({ atom, kind = 'node', params = {}, targetName = 'image' }) {
  const cliView = buildCliView(atom, { kind });
  let mode = null;
  if (cliView.appEnabled) mode = 'app';
  else if (cliView.httpEnabled) mode = 'http';
  else if (cliView.mcpEnabled) mode = 'mcp';
  else if (cliView.a2aEnabled) mode = 'a2a';
  else if (cliView.webhookEnabled) mode = 'webhook';
  else if (cliView.websocketEnabled) mode = 'websocket';

  const rawPort = cliView.app?.port ?? cliView.serves?.port ?? (mode ? 8080 : null);
  let port = null;
  if (rawPort !== null && rawPort !== undefined && rawPort !== '') {
    const n = Number(rawPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`Invalid cli.port '${rawPort}' on target '${targetName}' (expected integer 1..65535).`);
    }
    port = n;
  }

  let cmd = null;
  if (params.args !== undefined && params.args !== null) {
    if (!Array.isArray(params.args)) {
      throw new Error(
        `The target '${targetName}' (image) requires params.args to be a list (array) of arguments.`
      );
    }
    cmd = params.args.map(String);
  } else if (mode === 'mcp') {
    cmd = ['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '0.0.0.0', '--cli-port', String(port)];
  } else if (mode) {
    cmd = ['--cli-mode', mode, '--cli-host', '0.0.0.0', '--cli-port', String(port)];
  }

  return { mode, port, cmd };
}

/**
 * Render a Dockerfile compatible with both BuildKit and the legacy builder (`DOCKER_BUILDKIT=0`
 * for single-platform builds). Uses plain `tini --` (no `-g`) because P15 shuts down child
 * processes directly from the program itself.
 */
export function renderImageDockerfile({
  runtimeType,
  baseInfo,
  binName,
  workspaceBinName = binName,
  rustProfile = 'release',
  hasExtraFiles = false,
  multiPlatform = false,
  envEntries = [],
  port = null,
  cmd = null,
}) {
  const lines = [];

  if (runtimeType === 'rust') {
    lines.push(`FROM ${baseInfo.builderImage} AS builder`);
    if (baseInfo.musl) {
      lines.push('RUN apk add --no-cache musl-dev');
    }
    lines.push('WORKDIR /build');
    lines.push('COPY crate/ .');
    if (rustProfile === 'release') {
      lines.push('RUN cargo build --release');
    } else if (rustProfile === 'debug' || rustProfile === 'dev') {
      lines.push('RUN cargo build');
    } else {
      lines.push(`RUN cargo build --profile ${rustProfile}`);
    }
    lines.push('');
  }

  lines.push(`FROM ${baseInfo.runtimeImage}`);

  if (baseInfo.family === 'debian') {
    lines.push(
      'RUN DEBIAN_FRONTEND=noninteractive apt-get update && ' +
      'DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tini ca-certificates && ' +
      'rm -rf /var/lib/apt/lists/* && ' +
      'groupadd -r app && useradd -r -g app -d /app -s /usr/sbin/nologin app && ' +
      'mkdir -p /app && chown app:app /app'
    );
  } else if (baseInfo.family === 'alpine') {
    const pkgs = runtimeType === 'bun' ? 'tini ca-certificates libstdc++ libgcc' : 'tini ca-certificates';
    lines.push(
      `RUN apk add --no-cache ${pkgs} && ` +
      'addgroup -S app && adduser -S -G app -h /app -s /sbin/nologin app && ' +
      'mkdir -p /app && chown app:app /app'
    );
  } else {
    const apkPkgs = runtimeType === 'bun' ? 'tini ca-certificates libstdc++ libgcc' : 'tini ca-certificates';
    lines.push(
      'RUN (if command -v apt-get >/dev/null 2>&1; then ' +
      'DEBIAN_FRONTEND=noninteractive apt-get update && ' +
      'DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tini ca-certificates && ' +
      'rm -rf /var/lib/apt/lists/*; ' +
      `elif command -v apk >/dev/null 2>&1; then apk add --no-cache ${apkPkgs}; fi) && ` +
      '(command -v tini >/dev/null 2>&1 || { echo "tini is required in custom base image" >&2; exit 1; }) && ' +
      '(id -u app >/dev/null 2>&1 || ' +
      '(if command -v useradd >/dev/null 2>&1; then groupadd -r app && useradd -r -g app -d /app -s /usr/sbin/nologin app; ' +
      'else addgroup -S app && adduser -S -G app -h /app -s /sbin/nologin app; fi)) && ' +
      'mkdir -p /app && chown app:app /app'
    );
  }

  lines.push('WORKDIR /app');

  if (runtimeType === 'rust') {
    const profileDir = rustProfile === 'dev' ? 'debug' : rustProfile;
    lines.push(`COPY --from=builder --chown=app:app /build/target/${profileDir}/${workspaceBinName} /app/${binName}`);
  } else if (multiPlatform) {
    lines.push('ARG TARGETOS');
    lines.push('ARG TARGETARCH');
    lines.push(`COPY --chown=app:app bins/\${TARGETOS}/\${TARGETARCH}/${binName} /app/${binName}`);
  } else {
    lines.push(`COPY --chown=app:app ${binName} /app/${binName}`);
  }

  if (hasExtraFiles) {
    lines.push('COPY --chown=app:app extra/ /app/');
  }

  lines.push('USER app');

  for (const [k, v] of envEntries) {
    lines.push(`ENV ${k}="${escapeDockerfileEnvValue(v)}"`);
  }

  if (port !== null) {
    lines.push(`EXPOSE ${port}`);
  }

  lines.push(`ENTRYPOINT ${JSON.stringify([baseInfo.tiniPath, '--', `/app/${binName}`])}`);

  if (Array.isArray(cmd) && cmd.length > 0) {
    lines.push(`CMD ${JSON.stringify(cmd)}`);
  }

  lines.push('');
  return lines.join('\n');
}

function resolveContainerTool(requestedTool, targetName) {
  if (requestedTool !== undefined && requestedTool !== null && String(requestedTool).trim() !== '') {
    const tool = String(requestedTool).trim().toLowerCase();
    if (tool !== 'docker' && tool !== 'podman') {
      throw new Error(`The target '${targetName}' (image) refuses params.tool '${requestedTool}'. Supported: docker, podman.`);
    }
    if (!which(tool)) {
      throw new Error(`The target '${targetName}' (image) requires '${tool}', which was not found on the PATH.`);
    }
    return tool;
  }
  if (which('docker')) return 'docker';
  if (which('podman')) return 'podman';
  throw new Error(
    `The target '${targetName}' (image) requires 'docker' or 'podman' on the PATH. Install Docker or Podman, or set params.tool.`
  );
}

async function checkPlatformBuildSupport({ tool, platforms, shouldPush, isCrossArch, hostPlatform, targetName, cwd }) {
  if (platforms.length <= 1 && !isCrossArch) return;
  if (tool === 'podman') {
    if (platforms.length <= 1) return;
    const res = await runProcess('podman', ['manifest', '--help'], { cwd });
    if (res.code !== 0) {
      throw new Error(
        `The target '${targetName}' (image) needs 'podman manifest' to build multiple platforms (${platforms.join(', ')}), ` +
        `but this podman installation does not support it.`
      );
    }
    return;
  }
  const bv = await runProcess('docker', ['buildx', 'version'], { cwd });
  if (bv.code !== 0) {
    if (isCrossArch) {
      throw new Error(
        `The target '${targetName}' (image) needs 'docker buildx' (BuildKit) to build for '${platforms[0]}' on a '${hostPlatform}' host ` +
        `(the legacy Docker builder cannot cross-build platforms). Install docker-buildx, build on a '${platforms[0]}' host, or use podman.`
      );
    }
    throw new Error(
      `The target '${targetName}' (image) needs 'docker buildx' to build multiple platforms (${platforms.join(', ')}), ` +
      `but buildx is not available.`
    );
  }
  if (platforms.length <= 1) return;
  const insp = await runProcess('docker', ['buildx', 'inspect'], { cwd });
  if (insp.code !== 0) {
    throw new Error(
      `The target '${targetName}' (image) could not inspect the active docker buildx builder for multi-platform build ` +
      `(${platforms.join(', ')}). Configure a builder yourself (the CLI never runs 'docker buildx create --use').`
    );
  }
  const driverMatch = /^Driver:\s*(.+)$/m.exec(insp.stdout || '');
  const driver = (driverMatch ? driverMatch[1].trim() : '').toLowerCase();
  if (!shouldPush && driver === 'docker-container') {
    throw new Error(
      `The target '${targetName}' (image) cannot load multiple platforms (${platforms.join(', ')}) into the local Docker daemon ` +
      `with builder driver '${driver}' unless push: true is enabled (and not dryRun). ` +
      `Use a single platform locally or enable params.push: true.`
    );
  }
  if (!shouldPush && driver === 'docker' && !/containerd/i.test(insp.stdout || '')) {
    throw new Error(
      `The target '${targetName}' (image) cannot build multiple platforms (${platforms.join(', ')}) into a classic 'docker' driver ` +
      `without push: true. Use a single platform locally, or configure a multi-platform builder and set params.push: true ` +
      `(the CLI never runs 'docker buildx create --use').`
    );
  }
}

export default async function deployToImage({
  atom,
  target,
  onProgress,
  projectDir,
  context,
  deploymentProject,
  yamlTarget,
  dryRun: dryRunArg,
}) {
  const targetName = target?.name || 'image';
  const runtimeType = atom?.doc?.features?.runtime?.type || 'bun';
  if (runtimeType !== 'rust' && runtimeType !== 'bun') {
    throw new Error(
      `The target '${targetName}' (image) supports 'bun' and 'rust' runtimes; this project uses '${runtimeType}'.`
    );
  }
  if (atom?.doc?.features?.cli?.enabled === false || atom?.doc?.features?.cli === false) {
    throw new Error(
      `The target '${targetName}' (image) requires a CLI program (features.cli cannot be false).`
    );
  }

  const params = target?.params || {};
  assertSingleDeployBin(params.bin, targetName, 'image');

  if (target?.config !== undefined && target?.config !== null && target?.config !== '') {
    console.warn(
      `Warning: target '${targetName}' (image) ignores 'config:': image builds do not read .fnet config files. ` +
      `Put non-secret defaults in params.env and pass secrets at container start (docker run -e / --env-file).`
    );
  }

  const projectRootDir = context?.project?.projectDir || projectRootOf(projectDir) || projectDir;
  const rust = atom?.doc?.features?.rust || {};
  const crateName = rust.crateName || toCrateName(atom?.doc?.['cargo::name'] || atom?.doc?.name || atom?.id);
  const binContext = {
    projectDir,
    project: {
      runtime: { type: runtimeType },
      projectFileParsed: context?.project?.projectFileParsed || atom?.doc || {},
      projectDir: projectRootDir,
    },
  };
  const explicitBinName = typeof params.bin === 'string' && params.bin.trim() ? params.bin.trim() : undefined;
  const workspaceBinName = runtimeType === 'rust'
    ? (rust.binName || crateName)
    : resolveProjectBinName(binContext).binaryName;
  const binName = runtimeType === 'rust'
    ? (explicitBinName || workspaceBinName)
    : resolveProjectBinName(binContext, explicitBinName).binaryName;
  checkName(binName);

  const imageName = validateImageName(params.name || binName, targetName);
  const platforms = normalizeImagePlatforms(params.platforms, targetName);
  const baseInfo = resolveImageBase({ base: params.base, musl: params.musl, targetName });
  const envEntries = validateEnvMap(params.env, targetName);
  const { port, cmd } = resolveImageServerCmd({ atom, kind: context?.kind || 'node', params, targetName });

  const dryRun = typeof dryRunArg === 'boolean' ? dryRunArg : isTargetDryRun(target);
  const wantsPush = params.push === true;
  const shouldPush = wantsPush && !dryRun;
  const { version, tracksTargetVersion } = resolveBinaryVersion({ target, atom });
  if (!TAG_RE.test(version)) {
    throw new Error(
      `The target '${targetName}' (image) cannot use version '${version}' as an image tag (OCI tags allow letters, digits, '_', '.', and '-' only — no '+').`
    );
  }
  const tags = [`${imageName}:${version}`, `${imageName}:latest`];

  const aot = runtimeType === 'bun' && atom?.doc?.features?.cli?.aot === true && params.aot !== false;
  if (aot) {
    const mismatch = platforms.find((p) => !isHostPlatformMatch(p, baseInfo.musl));
    if (mismatch) {
      throw new Error(
        `The target '${targetName}' (image) has features.cli.aot: true, which compiles only for the system it runs on ` +
        `and cannot build '${mismatch}'${baseInfo.musl ? ' (musl)' : ''}. Set params.aot: false on this target to compile without AOT.`
      );
    }
  }

  const tool = resolveContainerTool(params.tool, targetName);
  const hostPlatform = `linux/${hostLinuxArch()}`;
  const isCrossArch = platforms.length === 1 && platforms[0] !== hostPlatform;
  await checkPlatformBuildSupport({ tool, platforms, shouldPush, isCrossArch, hostPlatform, targetName, cwd: projectDir });

  if (onProgress) {
    await onProgress({
      message: dryRun
        ? `Building container image ${tags[0]} with ${tool} (dry-run; no push, no version bumped).`
        : `Building container image ${tags[0]} with ${tool}.`,
    });
  }

  const defaultRustProfile = atom?.doc?.features?.cli?.trim === false ? 'release' : 'dist';
  const rustProfile = String(params.profile || defaultRustProfile);
  if (!/^[a-zA-Z0-9_-]+$/.test(rustProfile)) {
    throw new Error(`The target '${targetName}' (image) has invalid params.profile '${rustProfile}'.`);
  }

  const outRoot = path.resolve(projectDir, '.out');
  fs.mkdirSync(outRoot, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(outRoot, '.image-stage-'));

  try {
    const rawCopyTargets = atom?.doc?.features?.copy_enabled === true
      ? (Array.isArray(atom?.doc?.features?.copy_targets) ? atom.doc.features.copy_targets : [])
      : [];
    const appDir = atom?.doc?.features?.app?.dir || './dist/app/esm';
    const otherCopyTargets = rawCopyTargets.length > 0
      ? splitCopyTargetsForApp(rawCopyTargets, appDir).otherTargets
      : [];
    const extraDir = path.join(stageDir, 'extra');
    const extraFiles = await stageCopiedFiles({
      copyTargetsList: otherCopyTargets,
      workspaceDir: projectDir,
      projectRootDir,
      destDir: extraDir,
      archiveBinName: binName,
      targetName,
      targetType: 'image',
    });

    if (runtimeType === 'rust') {
      stageRustBoxCrate({
        atom,
        workspaceDir: projectDir,
        crateDir: path.join(stageDir, 'crate'),
        version,
        targetName,
      });
    } else {
      const bunEntry = resolveCliEntry(binContext);
      if (!fs.existsSync(bunEntry)) {
        throw new Error(
          `The target '${targetName}' (image) could not find the built Bun CLI entry at ${bunEntry}. Run build first.`
        );
      }
      findBun();
      const cfgTrim = atom?.doc?.features?.cli?.trim;
      for (const plat of platforms) {
        const [osPart, archPart] = plat.split('/');
        const bunTarget = bunTargetForPlatform(plat, baseInfo.musl);
        const outfile = platforms.length > 1
          ? path.join(stageDir, 'bins', osPart, archPart, binName)
          : path.join(stageDir, binName);
        fs.mkdirSync(path.dirname(outfile), { recursive: true });
        await compileBinary({
          entry: bunEntry,
          outfile,
          targets: bunTarget,
          cwd: projectDir,
          trim: cfgTrim,
          aot,
          define: { __FNET_VERSION__: JSON.stringify(version) },
          protocols: ['call/1'],
          runtime: 'bun',
          inherit: true,
        });
        fs.rmSync(`${outfile}.fbin.json`, { force: true });
        if (process.platform !== 'win32') {
          fs.chmodSync(outfile, 0o755);
        }
      }
    }

    const dockerfile = renderImageDockerfile({
      runtimeType,
      baseInfo,
      binName,
      workspaceBinName,
      rustProfile,
      hasExtraFiles: extraFiles.length > 0,
      multiPlatform: platforms.length > 1,
      envEntries,
      port,
      cmd,
    });
    fs.writeFileSync(path.join(stageDir, 'Dockerfile'), dockerfile, 'utf8');

    if ((platforms.length > 1 || isCrossArch) && tool === 'docker') {
      const args = [
        'buildx', 'build',
        '--platform', platforms.join(','),
        ...tags.flatMap((t) => ['-t', t]),
        ...(shouldPush ? ['--push'] : ['--load']),
        stageDir,
      ];
      const res = await runProcess('docker', args, { cwd: projectDir, streamStderr: true });
      if (res.code !== 0) {
        throw new Error(`docker buildx build failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
      }
    } else if (platforms.length > 1 && tool === 'podman') {
      const primary = tags[0];
      await runProcess('podman', ['manifest', 'rm', primary], { cwd: projectDir });
      const createRes = await runProcess('podman', ['manifest', 'create', primary], { cwd: projectDir, streamStderr: true });
      if (createRes.code !== 0) {
        throw new Error(`podman manifest create failed (exit ${createRes.code}): ${(createRes.stderr || createRes.stdout).trim()}`);
      }
      for (const plat of platforms) {
        const res = await runProcess(
          'podman',
          ['build', '--platform', plat, '--manifest', primary, stageDir],
          { cwd: projectDir, streamStderr: true }
        );
        if (res.code !== 0) {
          throw new Error(`podman build failed for ${plat} (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
        }
      }
      for (const extraTag of tags.slice(1)) {
        const tagRes = await runProcess('podman', ['tag', primary, extraTag], { cwd: projectDir, streamStderr: true });
        if (tagRes.code !== 0) {
          throw new Error(`podman tag failed for ${extraTag} (exit ${tagRes.code}): ${(tagRes.stderr || tagRes.stdout).trim()}`);
        }
      }
      if (shouldPush) {
        for (const t of tags) {
          const pushRes = await runProcess('podman', ['manifest', 'push', t], { cwd: projectDir, streamStderr: true });
          if (pushRes.code !== 0) {
            throw new Error(`podman manifest push failed for ${t} (exit ${pushRes.code}): ${(pushRes.stderr || pushRes.stdout).trim()}`);
          }
        }
      }
    } else {
      // Always pass --platform even for single-platform builds so remote daemons and
      // DOCKER_DEFAULT_PLATFORM never disagree with the compiled binary.
      const buildArgs = [
        'build',
        '--platform', platforms[0],
        ...tags.flatMap((t) => ['-t', t]),
        stageDir,
      ];
      const res = await runProcess(tool, buildArgs, { cwd: projectDir, streamStderr: true });
      if (res.code !== 0) {
        throw new Error(`${tool} build failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
      }
      if (shouldPush) {
        for (const t of tags) {
          const pushRes = await runProcess(tool, ['push', t], { cwd: projectDir, streamStderr: true });
          if (pushRes.code !== 0) {
            throw new Error(`${tool} push failed for ${t} (exit ${pushRes.code}): ${(pushRes.stderr || pushRes.stdout).trim()}`);
          }
        }
      }
    }

    if (dryRun) {
      console.log(
        `Dry run: built container image ${tags.join(', ')} (${platforms.join(', ')}) with ${tool}; ` +
        `no push performed and no version was bumped.`
      );
      return { dryRun: true, image: imageName, version, tags, platforms, tool, pushed: false };
    }

    console.log(
      `${shouldPush ? 'Built and pushed' : 'Built'} container image ${tags.join(', ')} (${platforms.join(', ')}) with ${tool}.`
    );

    if (tracksTargetVersion) {
      target.version = version;
      yamlTarget?.set('version', version);
      if (deploymentProject) deploymentProject.isDirty = true;
    }

    return { dryRun: false, image: imageName, version, tags, platforms, tool, pushed: shouldPush };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
