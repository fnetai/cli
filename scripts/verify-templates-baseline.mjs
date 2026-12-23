#!/usr/bin/env bun
/**
 * Zero-byte & behavior proof harness for Design II template refactors (fnetai/cli#531).
 *
 * Captures and compares per fixture:
 *   - `exitCode`
 *   - `stdout` / `stderr` (only volatile temp paths and durations normalized)
 *   - `files`: `{ relPath -> { bytes, sha256 } }` for every emitted file under `.workspace/`
 *     (or output dir), excluding `node_modules/`, `bun.lock`, `target/`, `Cargo.lock`, `.bin/`.
 *
 * Groups:
 *   A - Synthetic `--mode file` builds (Bun Node, Bun Flow, Rust Node, Rust Flow)
 *   B - Refused and warning builds (locks exact exit codes, stdout, and stderr)
 *   C - Scaffolds (`fnode/fnet create --runtime bun|rust`) + Docker (4 variants) + `rust-warp` deploy
 *   D - Real `fnetai/*` projects (in-repo references + `~/Desktop/flownet/{fnet,node,form}/*`,
 *       copied to temp without `.fnet`/`.workspace`/`node_modules`/`.git`; read-only on originals)
 *   E - Direct combinatorial render sweep over builder render helpers
 *
 * Usage:
 *   bun scripts/verify-templates-baseline.mjs --record <baseline.json> [--group A,B,C,D,E]
 *   bun scripts/verify-templates-baseline.mjs --compare <baseline.json> [--group A,B,C,D,E]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import createBuildJs from '../src/builder/api/create-build-js/index.js';
import createCli from '../src/builder/api/create-cli/index.js';
import createApp from '../src/builder/api/create-app/index.js';
import createPlay from '../src/builder/api/create-play/index.js';
import createPackageJson from '../src/builder/api/create-package-json/index.js';
import createInputArgs from '../src/builder/api/create-input-args/index.js';
import createCargoToml from '../src/builder/runtimes/rust/api/create-cargo-toml.js';
import createPackageJsonRust from '../src/builder/runtimes/rust/api/create-package-json.js';
import dockerDeploy from '../src/builder/deploy/docker/deployer.js';
import rustWarpDeploy from '../src/builder/deploy/rust/deployer.js';
import { createPartialEnv } from '../src/builder/common/render-template.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HOME = os.homedir();

const SKIP_DIRS = new Set(['node_modules', 'target', '.bin', '.git', '.fnet', '.workspace', '.out', '.package']);
const SKIP_FILES = new Set(['bun.lock', 'bun.lockb', 'Cargo.lock', 'package-lock.json']);

function parseArgs(argv) {
  const opts = { record: '', compare: '', groups: new Set(['A', 'B', 'C', 'D', 'E']) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--record' && argv[i + 1]) opts.record = path.resolve(argv[++i]);
    else if (argv[i] === '--compare' && argv[i + 1]) opts.compare = path.resolve(argv[++i]);
    else if (argv[i] === '--group' && argv[i + 1]) {
      opts.groups = new Set(argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    }
  }
  if (Boolean(opts.record) === Boolean(opts.compare)) {
    throw new Error('Specify exactly one of --record <file> or --compare <file>');
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function snapshotDir(dir) {
  const files = {};
  if (!fs.existsSync(dir)) return files;
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        const buf = fs.readFileSync(full);
        files[rel] = { bytes: buf.length, sha256: sha256(buf) };
      }
    }
  };
  walk(dir);
  return files;
}

function normalizeText(text, replacers = []) {
  let out = String(text || '').replace(/\r\n/g, '\n');
  for (const [needle, sub] of replacers) {
    if (!needle) continue;
    out = out.split(needle).join(sub);
    try {
      const real = fs.realpathSync(needle);
      if (real !== needle) out = out.split(real).join(sub);
    } catch {}
  }
  out = out.replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g, '<TIME>');
  return out.trim();
}

function writeFiles(baseDir, fileMap) {
  fs.mkdirSync(baseDir, { recursive: true });
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function copyProjectClean(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyProjectClean(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
  }
}

function runCliFixture(id, cliEntry, args, projDir, tmpRoot, outSubdir = '.workspace') {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: projDir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const replacers = [
    [projDir, '<PROJ>'],
    [tmpRoot, '<TMP>'],
    [ROOT, '<CLI_ROOT>'],
  ];
  return {
    id,
    exitCode: res.status ?? 1,
    stdout: normalizeText(res.stdout, replacers),
    stderr: normalizeText(res.stderr, replacers),
    files: snapshotDir(path.join(projDir, outSubdir)),
  };
}

const NODE_INDEX_JS = `export default function main(input) { return { echo: input }; }\n`;
const NODE_INDEX_RS = `use serde_json::{json, Value};\npub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "echo": input })) }\n`;
const SIMPLE_FLOW_YAML = `main:\n  params:\n    - name: world\n  steps:\n    - greet:\n        assign:\n          - msg: e::\`hello \${v.name}\`\n        return:\n          msg: v::msg\n`;
const FULL_FLOW_YAML = `main:
  params:
    - name: world
  steps:
    - step_try:
        try:
          switch:
            - condition: e::v.name === 'x'
              assign:
                - kind: x
            - default:
                assign:
                  - kind: other
        except:
          assign:
            - err_msg: e::error.message
    - step_for:
        for:
          in: e::[1, 2]
          as: item
          steps:
            - inner:
                assign:
                  - last: e::c.for.item
    - step_par:
        parallel:
          - a:
              assign:
                - pa: 1
          - b:
              assign:
                - pb: 2
    - step_retry:
        retry:
          max: 2
          delay: 10
        assign:
          - retried: true
    - step_http:
        http:
          url: https://example.invalid/ping
          method: GET
        result: http_res
    - step_pipe:
        pipeline: echo
        args: ["hi"]
        format: text
        result: pipe_res
    - step_shell:
        shell:
          commands:
            - echo ok
        result: sh_res
    - done:
        return:
          kind: v::kind
          last: v::last
          retried: v::retried
`;

function collectGroupA(tmpRoot) {
  const out = [];
  const add = (id, kind, files, extraArgs = []) => {
    const dir = path.join(tmpRoot, 'A', id);
    writeFiles(dir, files);
    const cli = kind === 'fnet' ? FNET_CLI : FNODE_CLI;
    out.push(runCliFixture(`A:${id}`, cli, ['build', '--mode', 'file', ...extraArgs], dir, tmpRoot));
  };

  // Bun Node (8 profiles)
  add('bun-node-min', 'fnode', {
    'fnode.yml': `name: bn-min\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  });
  add('bun-node-lib-all', 'fnode', {
    'fnode.yml': `name: bn-lib\nfeatures:\n  runtime:\n    type: bun\n  cjs: true\n  dts: true\n  css: true\n  sourcemap: true\n  copy:\n    - from: assets/a.txt\n      to: dist/a.txt\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'assets/a.txt': 'hello\n',
  });
  add('bun-node-host', 'fnode', {
    'fnode.yml': `name: bn-host\nfeatures:\n  runtime:\n    type: bun\n  host: true\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  });
  add('bun-node-app', 'fnode', {
    'fnode.yml': `name: bn-app\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: true\n    extend: true\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'app/index.js': `export default function App() { return null; }\n`,
  });
  add('bun-node-secrets', 'fnode', {
    'fnode.yml': `name: bn-secrets\nsecrets:\n  api_key:\n    description: Test secret\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n`,
    'src/index.js': `export default function main(_i, { secret }) { return secret('api_key'); }\n`,
  });
  add('bun-node-cli-modes', 'fnode', {
    'fnode.yml': `name: bn-cli\ninput:\n  type: object\n  properties:\n    name:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
  });
  add('bun-node-cli-extend-serves-fargs', 'fnode', {
    'fnode.yml': `name: bn-ext\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    port: 4123\n    host: 127.0.0.1\n    serves:\n      port_env: BN_EXT_PORT\n      host_env: BN_EXT_HOST\n    fargs:\n      enabled: true\n      default: dev\n    http:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
    'cli/index.js': `export default async function run(args, { Node }) { return Node(args); }\n`,
  });
  add('bun-node-cli-mcp-v2', 'fnode', {
    'fnode.yml': `name: bn-mcp\ninput:\n  type: object\n  properties:\n    q:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 2\n      http: true\n      ws: true\n      resources: true\n      tool:\n        name: bn_mcp\n        description: Node MCP tool\n`,
    'src/index.js': NODE_INDEX_JS,
  });

  // Bun Flow (8 profiles)
  add('bun-flow-min', 'fnet', {
    'fnet.yml': `name: bf-min\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  });
  add('bun-flow-full-steps', 'fnet', {
    'fnet.yml': `name: bf-full\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n  back: true\n`,
    'fnet/flows.yaml': FULL_FLOW_YAML,
  });
  add('bun-flow-cli-modes', 'fnet', {
    'fnet.yml': `name: bf-cli\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n    a2a:\n      enabled: true\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
  });
  add('bun-flow-mcp-v2', 'fnet', {
    'fnet.yml': `name: bf-mcp\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 2\n      http: true\n      ws: true\n      resources: true\n`,
    'fnet/flows.yaml': `main:\n  tool:\n    name: say_hi\n    description: Say hi\n  steps:\n    - out:\n        return: ok\n`,
  });
  add('bun-flow-app', 'fnet', {
    'fnet.yml': `name: bf-app\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: true\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  });
  add('bun-flow-host', 'fnet', {
    'fnet.yml': `name: bf-host\nfeatures:\n  runtime:\n    type: bun\n  host: true\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  });
  add('bun-flow-play', 'fnet', {
    'fnet.yml': `name: bf-play\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n  play:\n    enabled: true\n`,
    'fnet/flows.yaml': `${SIMPLE_FLOW_YAML}\n$play:\n  steps:\n    - expect: ok\n`,
  });
  add('bun-flow-secrets', 'fnet', {
    'fnet.yml': `name: bf-secrets\nsecrets:\n  flow_token:\n    description: Test flow secret\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        assign:\n          - tok: s::flow_token\n        return:\n          ok: true\n`,
  });

  // Rust Node & Rust Flow (6 profiles)
  add('rust-node-min', 'fnode', {
    'fnode.yml': `name: rn-min\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
    'src/index.rs': NODE_INDEX_RS,
  });
  add('rust-node-cli-secrets', 'fnode', {
    'fnode.yml': `name: rn-cli\nsecrets:\n  rs_key:\n    description: Test Rust node secret\ninput:\n  type: object\n  properties:\n    name:\n      type: string\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n`,
    'src/index.rs': NODE_INDEX_RS,
  });
  add('rust-node-mcp', 'fnode', {
    'fnode.yml': `name: rn-mcp\ninput:\n  type: object\n  properties:\n    x:\n      type: string\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      resources: true\n      tool:\n        name: rn_mcp\n        description: Rust node MCP\n`,
    'src/index.rs': NODE_INDEX_RS,
  });
  add('rust-flow-min', 'fnet', {
    'fnet.yml': `name: rf-min\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return:\n          ok: true\n`,
  });
  add('rust-flow-cli-shell-http', 'fnet', {
    'fnet.yml': `name: rf-cli\nsecrets:\n  rf_secret:\n    description: Test Rust flow secret\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    http:\n      enabled: true\n    pipeline:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - h:\n        http:\n          url: https://example.invalid/ping\n          method: GET\n        result: hres\n    - sh:\n        shell:\n          commands:\n            - echo ok\n        result: sres\n    - done:\n        return:\n          ok: true\n`,
  });
  add('rust-flow-mcp', 'fnet', {
    'fnet.yml': `name: rf-mcp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      resources: true\n`,
    'fnet/flows.yaml': `main:\n  tool:\n    name: rf_hi\n    description: Rust flow MCP\n  steps:\n    - done:\n        return:\n          ok: true\n`,
  });

  return out;
}

function collectGroupB(tmpRoot) {
  const out = [];
  const add = (id, kind, files) => {
    const dir = path.join(tmpRoot, 'B', id);
    writeFiles(dir, files);
    const cli = kind === 'fnet' ? FNET_CLI : FNODE_CLI;
    out.push(runCliFixture(`B:${id}`, cli, ['build', '--mode', 'file'], dir, tmpRoot));
  };

  add('refused-python-flow', 'fnet', {
    'fnet.yml': `name: b-py\nfeatures:\n  s::runtime.type: python\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        return: ok\n`,
  });
  add('warn-removed-rollup-feature', 'fnode', {
    'fnode.yml': `name: b-rollup\nfeatures:\n  runtime:\n    type: bun\n  rollup: true\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  });
  add('refused-invalid-cli-serves', 'fnode', {
    'fnode.yml': `name: b-serves\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    serves:\n      port_env: 123-BAD\n`,
    'src/index.js': NODE_INDEX_JS,
  });
  add('current-rust-host-and-app', 'fnode', {
    'fnode.yml': `name: b-rs-host\nfeatures:\n  s::runtime.type: rust\n  host: true\n  app: true\n`,
    'src/index.rs': NODE_INDEX_RS,
  });
  return out;
}

async function collectGroupC(tmpRoot) {
  const out = [];
  for (const [kind, cli] of [['fnode', FNODE_CLI], ['fnet', FNET_CLI]]) {
    for (const rt of ['bun', 'rust']) {
      const id = `scaffold-${kind}-${rt}`;
      const dir = path.join(tmpRoot, 'C', id);
      fs.mkdirSync(dir, { recursive: true });
      const res = spawnSync(
        process.execPath,
        [cli, 'create', '--name', `proj-${kind}-${rt}`, '--runtime', rt, '--git', 'false', '--build', 'false'],
        {
          cwd: dir,
          encoding: 'utf8',
          timeout: 60_000,
          env: { ...process.env, NO_COLOR: '1' },
        }
      );
      const replacers = [[dir, '<PROJ>'], [tmpRoot, '<TMP>'], [ROOT, '<CLI_ROOT>']];
      out.push({
        id: `C:${id}`,
        exitCode: res.status ?? 1,
        stdout: normalizeText(res.stdout, replacers),
        stderr: normalizeText(res.stderr, replacers),
        files: snapshotDir(path.join(dir, `proj-${kind}-${rt}`)),
      });
    }
  }

  // Docker deploy (4 variants x 2 host configs)
  for (const variant of ['aws', 'docker', 'gcloud', 'podman']) {
    for (const withHost of [false, true]) {
      const id = `deploy-docker-${variant}-${withHost ? 'host' : 'nohost'}`;
      const base = path.join(tmpRoot, 'C', id);
      const src = path.join(base, 'src');
      const dest = path.join(base, 'dest');
      writeFiles(src, {
        'package.json': JSON.stringify({ name: 'dk-test', version: '0.1.0' }),
        'dist/index.js': 'export default 1;\n',
      });
      fs.mkdirSync(dest, { recursive: true });
      const atom = {
        doc: {
          name: 'dk-test',
          title: 'DK Test',
          features: {
            cli: withHost
              ? { host: '0.0.0.0', serves: { host_env: 'DK_HOST', port_env: 'DK_PORT' } }
              : {},
          },
        },
      };
      const dep = await dockerDeploy({
        atom,
        params: { name: 'dk-test', template: variant, version: '0.1.0' },
        config: {},
        src,
        dest,
        dryRun: true,
      });
      out.push({
        id: `C:${id}`,
        exitCode: 0,
        stdout: '',
        stderr: '',
        files: snapshotDir(dep.outDir),
      });
    }
  }

  // rust-warp deploy
  {
    const id = 'deploy-rust-warp';
    const base = path.join(tmpRoot, 'C', id);
    const src = path.join(base, 'src');
    const dest = path.join(base, 'dest');
    writeFiles(src, {
      'dist/app/esm/index.html': '<html></html>\n',
      'dist/app/esm/index.js': 'console.log(1);\n',
    });
    fs.mkdirSync(dest, { recursive: true });
    const dep = await rustWarpDeploy({
      atom: { doc: { name: 'rw-test', title: 'RW Test', features: { css_options: { extract: true } } } },
      params: { name: 'rw-test', version: '0.1.0' },
      config: {},
      src,
      dest,
      dryRun: true,
    });
    out.push({
      id: `C:${id}`,
      exitCode: 0,
      stdout: '',
      stderr: '',
      files: snapshotDir(dep.outDir),
    });
  }

  return out;
}

function collectGroupD(tmpRoot) {
  const out = [];
  const projects = [
    { id: 'fnet-reference-default', src: path.join(ROOT, 'fnet-reference'), cli: FNET_CLI, tags: [] },
    { id: 'fnet-reference-mcp01', src: path.join(ROOT, 'fnet-reference'), cli: FNET_CLI, tags: ['mcp-01'] },
    { id: 'fnet-reference-rust01', src: path.join(ROOT, 'fnet-reference'), cli: FNET_CLI, tags: ['rust-01'] },
    { id: 'fnet-reference-rust05', src: path.join(ROOT, 'fnet-reference'), cli: FNET_CLI, tags: ['rust-05'] },
    { id: 'fnode-reference-bun01', src: path.join(ROOT, 'fnode-reference'), cli: FNODE_CLI, tags: ['bun-01'] },
    { id: 'fnode-reference-mx-bun-mcp', src: path.join(ROOT, 'fnode-reference'), cli: FNODE_CLI, tags: ['mx-bun-mcp'] },
    { id: 'fnode-reference-rust01', src: path.join(ROOT, 'fnode-reference'), cli: FNODE_CLI, tags: ['rust-01'] },
    { id: 'fnode-reference-mx-rust-core', src: path.join(ROOT, 'fnode-reference'), cli: FNODE_CLI, tags: ['mx-rust-core'] },
    { id: 'real-end-tree', src: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'end-tree'), cli: FNODE_CLI, tags: [] },
    { id: 'real-shell-flow', src: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'shell-flow'), cli: FNODE_CLI, tags: ['dev'] },
    { id: 'real-agent-board', src: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'agent-board'), cli: FNET_CLI, tags: [] },
    { id: 'real-lib-parse-imports-js', src: path.join(HOME, 'Desktop', 'flownet', 'node', 'lib-parse-imports-js'), cli: FNODE_CLI, tags: [] },
    { id: 'real-form-text', src: path.join(HOME, 'Desktop', 'flownet', 'form', 'form-text'), cli: FNODE_CLI, tags: ['dev'] },
    { id: 'real-form-choice', src: path.join(HOME, 'Desktop', 'flownet', 'form', 'form-choice'), cli: FNODE_CLI, tags: ['dev'] },
    { id: 'real-react-app', src: path.join(HOME, 'Desktop', 'flownet', 'form', 'react-app'), cli: FNODE_CLI, tags: ['dev'] },
  ];

  for (const proj of projects) {
    if (!fs.existsSync(proj.src)) {
      console.warn(`[Group D] skipping absent project: ${proj.src}`);
      continue;
    }
    const dir = path.join(tmpRoot, 'D', proj.id);
    copyProjectClean(proj.src, dir);
    const args = ['build', '--mode', 'file'];
    for (const tag of proj.tags) args.push('-ftag', tag);
    out.push(runCliFixture(`D:${proj.id}`, proj.cli, args, dir, tmpRoot));
  }
  return out;
}

async function collectGroupE(tmpRoot) {
  const out = [];
  const noop = async () => {};
  const bunNodeDir = path.join(ROOT, 'template', 'fnode', 'bun');
  const bunFlowDir = path.join(ROOT, 'template', 'fnet', 'bun');
  const rustNodeDir = path.join(ROOT, 'template', 'fnode', 'rust');

  // Sweep package.json.njk + build.js.njk across format x esm x cjs x dts x cli x app x kind
  let idx = 0;
  for (const [kind, tplDir] of [['node', bunNodeDir], ['flow', bunFlowDir]]) {
    for (const format of ['esm', 'cjs']) {
      for (const cjs of [false, true]) {
        for (const dts of [false, true]) {
          for (const cliEnabled of [false, true]) {
            const id = `sweep-pkg-build-${kind}-${format}-${+cjs}-${+dts}-${+cliEnabled}`;
            const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
            fs.mkdirSync(projDir, { recursive: true });
            if (cliEnabled) {
              writeFiles(projDir, { 'src/cli/index.js': 'export default 0;\n' });
            }
            const atom = {
              type: kind === 'flow' ? 'workflow' : 'node',
              doc: {
                name: 'sw-proj',
                version: '0.1.0',
                repo: { url: 'https://example.invalid/repo.git' },
                features: {
                  project: { format },
                  project_format: format,
                  esm_enabled: true,
                  library_cjs: format === 'esm' && cjs,
                  dts_enabled: dts,
                  css_enabled: false,
                  copy_enabled: false,
                  host_enabled: false,
                  sourcemap_bun: 'none',
                  runtime: { type: 'bun', target: 'bun' },
                  app: { enabled: false, format: 'esm', output: { file: 'dist/app/esm/index.js' } },
                  cli: { enabled: cliEnabled, bin: 'sw-proj', output: { file: 'dist/cli/esm/index.js' } },
                  secrets_enabled: false,
                },
              },
            };
            const ctx = {
              projectDir: projDir,
              templateDir: tplDir,
              project: { projectDir: projDir },
            };
            await createPackageJson({ atom, context: ctx, packageDependencies: [], packageDevDependencies: [], setProgress: noop });
            await createBuildJs({ atom, context: ctx, packageDependencies: [], setProgress: noop });
            out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
          }
        }
      }
    }
  }

  // Sweep createCli across mode flags on both node & flow
  for (const [kind, tplDir] of [['node', bunNodeDir], ['flow', bunFlowDir]]) {
    for (const cliExtend of [false, true]) {
      for (const http of [false, true]) {
        for (const mcpSdk of [0, 2]) {
          for (const receiveAsk of [false, true]) {
            const id = `sweep-cli-${kind}-${+cliExtend}-${+http}-mcp${mcpSdk}-ask${+receiveAsk}`;
            const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
            fs.mkdirSync(projDir, { recursive: true });
            const atom = {
              type: kind === 'flow' ? 'workflow' : 'node',
              rootFromEntry: '../..',
              doc: {
                name: 'sw-cli',
                version: '0.1.0',
                features: {
                  project: { format: 'esm' },
                  secrets_enabled: false,
                  parallel_enabled: kind === 'flow',
                  receive_ask_enabled: receiveAsk,
                  cli_default_entry_file: 'index.js',
                  main_default_entry_file: 'index.js',
                  cli: {
                    enabled: true,
                    extend: cliExtend,
                    http: { enabled: http, path: '/run' },
                    webhook: { enabled: false },
                    websocket: { enabled: false },
                    pipeline: { enabled: true },
                    a2a: { enabled: false },
                    mcp: { enabled: mcpSdk > 0, sdk: mcpSdk, http: mcpSdk > 0, ws: false, tool: { name: 'sw_cli' } },
                    output: { file: 'dist/cli/esm/index.js' },
                  },
                },
              },
            };
            await createCli({
              atom,
              setProgress: noop,
              context: { projectDir: projDir, templateDir: tplDir },
              packageDependencies: [],
            });
            out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
          }
        }
      }
    }
  }

  // Sweep Rust Cargo.toml & package.json across cliEnabled x binName
  const rustEnv = createPartialEnv(rustNodeDir);
  for (const cliEnabled of [false, true]) {
    const id = `sweep-rust-meta-cli${+cliEnabled}`;
    const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
    fs.mkdirSync(projDir, { recursive: true });
    const atom = {
      doc: {
        name: 'sw-rs',
        version: '0.1.0',
        features: {
          cli: { enabled: cliEnabled, bin: 'sw-rs' },
          rust: {
            crateName: 'sw-rs',
            binName: 'sw-rs',
            packageName: 'sw-rs',
            cliEnabled,
            edition: '2021',
            asyncCore: false,
            deps: [],
            devDeps: [],
            features: [],
          },
        },
      },
    };
    const ctx = { projectDir: projDir, templateDir: rustNodeDir };
    await createCargoToml({ atom, context: ctx, njEnv: rustEnv, setProgress: noop });
    await createPackageJsonRust({ atom, context: ctx, njEnv: rustEnv, setProgress: noop });
    out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
  }

  // Sweep createInputArgs & createApp & createPlay
  for (const [kind, tplDir] of [['node', bunNodeDir], ['flow', bunFlowDir]]) {
    for (const hasInput of [false, true]) {
      const id = `sweep-inputargs-${kind}-${+hasInput}`;
      const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
      fs.mkdirSync(path.join(projDir, 'src', 'default'), { recursive: true });
      const njEnv = createPartialEnv(tplDir);
      const atom = {
        doc: {
          name: 'sw-args',
          input: hasInput ? { type: 'object', properties: { n: { type: 'integer' } } } : undefined,
          features: { cli: { enabled: true, fargs: false } },
        },
      };
      await createInputArgs({
        atom,
        setProgress: noop,
        context: { projectDir: projDir, templateDir: tplDir },
        njEnv,
        cliEntryFlowParams: [],
      });
      out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
    }
  }
  {
    const id = 'sweep-play';
    const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
    fs.mkdirSync(projDir, { recursive: true });
    const atom = {
      doc: {
        name: 'sw-play',
        features: {
          play: { enabled: true },
          app: { enabled: true, output: { file: 'dist/app/esm/index.js' } },
          cli: { enabled: true, output: { file: 'dist/cli/esm/index.js' }, mcp: { enabled: false } },
        },
      },
    };
    await createPlay({
      atom,
      setProgress: noop,
      context: { projectDir: projDir, templateDir: bunFlowDir },
      playLists: { play: { steps: [{ expect: 'ok' }] } },
    });
    out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
  }
  for (const [kind, tplDir] of [['node', bunNodeDir], ['flow', bunFlowDir]]) {
    const id = `sweep-app-${kind}`;
    const projDir = path.join(tmpRoot, 'E', `${++idx}-${id}`);
    fs.mkdirSync(projDir, { recursive: true });
    const atom = {
      rootFromEntry: '../..',
      doc: {
        name: 'sw-app',
        title: 'SW App',
        features: {
          app_default_entry_file: 'index.js',
          main_default_entry_file: 'index.js',
          app: { enabled: true, html: true, react: false, export: true, extend: false, format: 'esm', props: {} },
        },
      },
    };
    await createApp({
      atom,
      setProgress: noop,
      context: { projectDir: projDir, templateDir: tplDir },
      packageDependencies: [],
    });
    out.push({ id: `E:${id}`, exitCode: 0, stdout: '', stderr: '', files: snapshotDir(projDir) });
  }

  return out;
}

function compareResults(baseline, current) {
  const bMap = new Map(baseline.fixtures.map((f) => [f.id, f]));
  const cMap = new Map(current.fixtures.map((f) => [f.id, f]));
  const diffs = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const [id, bf] of bMap) {
    if (!cMap.has(id)) {
      removed++;
      diffs.push(`MISSING fixture ${id}`);
      continue;
    }
    const cf = cMap.get(id);
    if (bf.exitCode !== cf.exitCode) {
      changed++;
      diffs.push(`${id}: exitCode ${bf.exitCode} -> ${cf.exitCode}`);
    }
    if (bf.stdout !== cf.stdout) {
      changed++;
      diffs.push(`${id}: stdout changed`);
    }
    if (bf.stderr !== cf.stderr) {
      changed++;
      diffs.push(`${id}: stderr changed`);
    }
    const allPaths = new Set([...Object.keys(bf.files), ...Object.keys(cf.files)]);
    for (const rel of [...allPaths].sort()) {
      const bFile = bf.files[rel];
      const cFile = cf.files[rel];
      if (!bFile) {
        added++;
        diffs.push(`${id}: ADDED ${rel} (${cFile.bytes}B)`);
      } else if (!cFile) {
        removed++;
        diffs.push(`${id}: REMOVED ${rel} (${bFile.bytes}B)`);
      } else if (bFile.bytes !== cFile.bytes || bFile.sha256 !== cFile.sha256) {
        changed++;
        diffs.push(`${id}: CHANGED ${rel} (${bFile.bytes}B -> ${cFile.bytes}B)`);
      }
    }
  }
  for (const id of cMap.keys()) {
    if (!bMap.has(id)) {
      added++;
      diffs.push(`NEW fixture ${id}`);
    }
  }
  return { added, removed, changed, diffs };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-tpl-baseline-')));
  const fixtures = [];
  try {
    if (opts.groups.has('A')) fixtures.push(...collectGroupA(tmpRoot));
    if (opts.groups.has('B')) fixtures.push(...collectGroupB(tmpRoot));
    if (opts.groups.has('C')) fixtures.push(...await collectGroupC(tmpRoot));
    if (opts.groups.has('D')) fixtures.push(...collectGroupD(tmpRoot));
    if (opts.groups.has('E')) fixtures.push(...await collectGroupE(tmpRoot));

    fixtures.sort((a, b) => a.id.localeCompare(b.id));
    const unexpectedNonZero = fixtures
      .filter((f) => !f.id.startsWith('B:') && f.exitCode !== 0)
      .map((f) => `${f.id} (exit=${f.exitCode}): ${(f.stderr || f.stdout).slice(0, 200)}`);
    if (unexpectedNonZero.length > 0) {
      throw new Error(`Unexpected non-zero exit(s) in Groups A/C/D/E:\n  ${unexpectedNonZero.join('\n  ')}`);
    }
    const totalFiles = fixtures.reduce((s, f) => s + Object.keys(f.files).length, 0);
    const snapshot = {
      version: 1,
      groups: [...opts.groups].sort(),
      fixtureCount: fixtures.length,
      fileCount: totalFiles,
      fixtures,
    };

    if (opts.record) {
      fs.mkdirSync(path.dirname(opts.record), { recursive: true });
      fs.writeFileSync(opts.record, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
      console.log(`RECORDED ${fixtures.length} fixtures, ${totalFiles} files -> ${opts.record}`);
      return;
    }

    const baseline = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
    const { added, removed, changed, diffs } = compareResults(baseline, snapshot);
    console.log(`Fixtures: ${fixtures.length}, Files: ${totalFiles}, Added: ${added}, Removed: ${removed}, Changed: ${changed}`);
    if (diffs.length > 0) {
      for (const line of diffs.slice(0, 60)) console.error(`  ${line}`);
      if (diffs.length > 60) console.error(`  ... (${diffs.length - 60} more)`);
      process.exitCode = 1;
    } else {
      console.log('ZERO_DIFF: exact match on files, exitCode, stdout, and stderr.');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
