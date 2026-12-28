#!/usr/bin/env bun
/**
 * Front-door zero-byte & branch-coverage proof harness for Design II template refactors (fnetai/cli#531).
 *
 * Strictly invokes the real CLI (`src/fnode-cli/index.js`, `src/fnet-cli/index.js`) — never
 * calls builder helpers directly — so the yardstick never shares code with the refactor target.
 *
 * Modes:
 *   --base <git-ref>   Compare two checkouts (detached worktree at <git-ref> vs current tree)
 *                      over the exact same fixture suite. Requires ZERO_DIFF on exitCode,
 *                      normalized stdout/stderr, and every emitted file (bytes + sha256).
 *   --base-dir <dir>   Same as --base, using an already extracted base checkout directory
 *                      instead of creating a detached git worktree (never deletes <dir>).
 *   --coverage         Run the full fixture suite inside a temporary clone whose
 *                      node_modules/nunjucks is instrumented with scripts/tpl-cov-mark.cjs
 *                      (never modifies worktree node_modules). Measures entry of every
 *                      template plus BOTH sides of every `if` (including `if` without `else`).
 *                      Fails on any unlisted miss or stale entry in
 *                      scripts/templates-coverage-exceptions.json.
 *
 * Options:
 *   --code-only        Also hash JS files after whitespace-only transpilation and pass on
 *                      CODE_ONLY: ZERO_DIFF while still printing byte-level differences.
 *   --no-fail-on-diff  Report diffs and base expectation failures without exiting non-zero
 *                      (head expectation failures still fail). Omits the ZERO_DIFF line when
 *                      diffs exist so preflight can flag the compare as differing.
 *   --expect-depth     Verify line-by-line that every changed file differs ONLY by one extra
 *                      workspace depth level (`../` -> `../../`, `..` -> `../..`,
 *                      `.workspace` -> `.workspace/<runtime>`, or minified/map `debugId`).
 *   --write-diff <f>   Optional file path to write the full ungrouped diff list when diffs exist
 *                      (defaults to a temp file path printed on stdout).
 *   --concurrency <n>  Parallel build workers (default: 8)
 *   --write-miss <dir> Optional directory to write miss.txt / files-miss.txt during --coverage
 *   --skip-real        Skip optional ~/Desktop/flownet/* projects
 *   --init-exceptions  Print JSON skeleton of current misses (does not modify files)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dir, '..');
const HOME = os.homedir();
const EXCEPTIONS_PATH = path.join(ROOT, 'scripts', 'templates-coverage-exceptions.json');
const MARKER_PATH = path.join(ROOT, 'scripts', 'tpl-cov-mark.cjs');

const BASE_SKIP_DIRS = new Set(['node_modules', 'target', '.bin', '.git', '.fnet', '.workspace', '.package']);
const SKIP_FILES = new Set(['bun.lock', 'bun.lockb', 'Cargo.lock', 'package-lock.json']);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const DEFAULT_TIMEOUT_MS = 120_000;

function parseArgs(argv) {
  const opts = {
    base: '',
    baseDir: '',
    coverage: false,
    codeOnly: false,
    expectDepth: false,
    noFailOnDiff: false,
    writeDiff: '',
    concurrency: 8,
    writeMiss: '',
    skipReal: false,
    initExceptions: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (a === '--base-dir' && argv[i + 1]) opts.baseDir = path.resolve(argv[++i]);
    else if (a === '--coverage') opts.coverage = true;
    else if (a === '--code-only') opts.codeOnly = true;
    else if (a === '--expect-depth') opts.expectDepth = true;
    else if (a === '--no-fail-on-diff') opts.noFailOnDiff = true;
    else if (a === '--write-diff' && argv[i + 1]) opts.writeDiff = path.resolve(argv[++i]);
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 8);
    else if (a === '--write-miss' && argv[i + 1]) opts.writeMiss = path.resolve(argv[++i]);
    else if (a === '--skip-real') opts.skipReal = true;
    else if (a === '--init-exceptions') opts.initExceptions = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.base && opts.baseDir) {
    throw new Error('Specify at most one of --base <git-ref> or --base-dir <dir>');
  }
  if (opts.baseDir && !fs.existsSync(opts.baseDir)) {
    throw new Error(`--base-dir does not exist: ${opts.baseDir}`);
  }
  if (!opts.base && !opts.baseDir && !opts.coverage) {
    throw new Error('Specify --base <git-ref>, --base-dir <dir>, and/or --coverage');
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelPath(rel, normalizeUuid = false) {
  let out = rel.split(path.sep).join('/');
  if (normalizeUuid) out = out.replace(UUID_RE, '<UUID>');
  return out;
}

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx']);
const JS_TRANSPILERS = {
  js: new Bun.Transpiler({ loader: 'js', minifyWhitespace: true, deadCodeElimination: false }),
  jsx: new Bun.Transpiler({ loader: 'jsx', minifyWhitespace: true, deadCodeElimination: false }),
};

function hashJsCodeOnly(buf, ext) {
  const src = buf.toString('utf8');
  const primary = ext === '.jsx' ? 'jsx' : 'js';
  try {
    return { codeSha256: sha256(Buffer.from(JS_TRANSPILERS[primary].transformSync(src), 'utf8')), unparsed: false };
  } catch {
    if (primary === 'js') {
      try {
        return { codeSha256: sha256(Buffer.from(JS_TRANSPILERS.jsx.transformSync(src), 'utf8')), unparsed: false };
      } catch {}
    }
    return { codeSha256: sha256(buf), unparsed: true };
  }
}

function snapshotDir(dir, { includeOut = false, normalizeUuid = false, codeOnly = false, keepText = false } = {}) {
  const files = {};
  if (!fs.existsSync(dir)) return files;
  const skipDirs = new Set(BASE_SKIP_DIRS);
  if (!includeOut) skipDirs.add('.out');

  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
        const rel = normalizeRelPath(path.relative(dir, full), normalizeUuid);
        let buf = fs.readFileSync(full);
        if (normalizeUuid && path.basename(full) === 'Dockerfile') {
          buf = Buffer.from(buf.toString('utf8').replace(UUID_RE, '<UUID>'), 'utf8');
        }
        const rawSha = sha256(buf);
        const rec = { bytes: buf.length, sha256: rawSha };
        if (keepText && !buf.includes(0)) {
          rec.text = buf.toString('utf8');
        }
        if (codeOnly) {
          const ext = path.extname(full).toLowerCase();
          if (JS_EXTS.has(ext)) {
            const { codeSha256, unparsed } = hashJsCodeOnly(buf, ext);
            rec.codeSha256 = codeSha256;
            rec.unparsed = unparsed;
          } else {
            rec.codeSha256 = rawSha;
            rec.unparsed = false;
          }
        }
        files[rel] = rec;
      }
    }
  };
  walk(dir);
  return files;
}

export function normalizeText(text, replacers = []) {
  let out = String(text || '').replace(/\r\n/g, '\n');
  for (const [needle, sub] of replacers) {
    if (!needle) continue;
    try {
      const real = fs.realpathSync(needle);
      if (real !== needle) out = out.split(real).join(sub);
    } catch {}
    out = out.split(needle).join(sub);
  }
  // Concurrent `bun install` runs inside deploy/project-update fixtures intermittently emit
  // progress/lockfile status lines on stderr depending on cache timing while all output files
  // stay byte-identical. Cargo similarly emits right-aligned progress/status lines
  // (Compiling, Finished, Fresh, Checking, Locking, etc.) that vary with cache warmth.
  // Drop only those nondeterministic status lines; real warnings and errors stay verbatim.
  out = out.replace(/^Saved lockfile\r?\n?/gm, '');
  out = out.replace(/^No packages! Deleted empty lockfile\r?\n?/gm, '');
  out = out.replace(/^Resolving dependencies\r?\n?/gm, '');
  out = out.replace(/^Resolved, downloaded and extracted \[\d+\]\r?\n?/gm, '');
  out = out.replace(
    /^[ ]+(?:Blocking waiting for file lock on|Locking|Updating|Adding|Removing|Downloading|Downloaded|Checking|Compiling|Fresh|Finished|Scraping|Packaging|Archiving)\s+[^\n]*\r?\n?/gm,
    ''
  );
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

function copyProjectClean(srcDir, destDir, { keepDotFnet = false } = {}) {
  const skip = new Set(BASE_SKIP_DIRS);
  if (keepDotFnet) skip.delete('.fnet');
  skip.add('.out');
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyProjectClean(src, dst, { keepDotFnet });
    else if (entry.isFile()) fs.copyFileSync(src, dst);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
  }
}

function runCommandAsync(cmd, args, { cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        signal: null,
        timedOut,
        spawnError: err.message,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        spawnError: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

function extractTagsFromFile(ymlPath) {
  if (!fs.existsSync(ymlPath)) return [];
  const txt = fs.readFileSync(ymlPath, 'utf8');
  return [...new Set([...txt.matchAll(/t::([A-Za-z0-9_.-]+)::/g)].map((m) => m[1]))].sort();
}

function findProjectFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (cur, depth) => {
    if (depth > 5) return;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (BASE_SKIP_DIRS.has(entry.name) || entry.name === '.out') continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === 'fnet.yml' || entry.name === 'fnode.yml') out.push(full);
    }
  };
  walk(rootDir, 0);
  return out.sort();
}

// ---------------------------------------------------------------------------
// Fixture corpus (100% front-door CLI; explicit expectations)
// ---------------------------------------------------------------------------
const NODE_INDEX_JS = `export default function main(input) { return { echo: input }; }\n`;
const NODE_INDEX_RS = `use serde_json::{json, Value};\npub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> { Ok(json!({ "echo": input })) }\n`;
const SIMPLE_FLOW_YAML = `main:\n  params:\n    - name: world\n  steps:\n    - greet:\n        assign:\n          - msg: e::\`hello \${v.name}\`\n        return:\n          msg: v::msg\n`;

function buildDockerConfigYaml(extra = {}) {
  return [
    `env:`,
    `  FOO: bar`,
    `args:`,
    `  ARG1: val1`,
    `files:`,
    `  - path: /app/a.txt`,
    `    content: hello`,
    `  - path: /app/b.txt`,
    `    base64: aGVsbG8=`,
    `  - path: /app/c.txt`,
    `    srcfile: package.json`,
    `scripts:`,
    `  start:`,
    `    - echo start`,
    `  end:`,
    `    - echo end`,
    ...(extra.gcloud ? [`gcloud:`, `  project_id: demo-project`, `  compute_zone: us-central1-a`] : []),
    '',
  ].join('\n');
}

function buildFixtures({ skipReal = false } = {}) {
  const fixtures = [];
  const realStatus = [];

  const addSynth = (id, kind, files, opts = {}) => {
    fixtures.push({
      id: `S:${id}`,
      source: 'synth',
      kind,
      files,
      command: opts.command || 'build',
      args: opts.args ?? ['--mode', 'file'],
      outSubdir: opts.outSubdir || '.workspace',
      includeOut: Boolean(opts.includeOut),
      normalizeUuid: Boolean(opts.normalizeUuid),
      expectedExit: opts.expectedExit ?? 0,
      expectedRuntime: opts.expectedRuntime ?? null,
      mustExist: opts.mustExist || [],
      mustExistDir: opts.mustExistDir || [],
      mustContain: opts.mustContain || {},
      mustNotContain: opts.mustNotContain || {},
      mustContainStderr: opts.mustContainStderr || [],
      emptyDirs: opts.emptyDirs || [],
      extraEnv: opts.extraEnv || {},
    });
  };

  const addRef = (id, kind, relDir, tags = [], opts = {}) => {
    const abs = path.join(ROOT, relDir);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required in-repo project: ${relDir} (fixture ${id})`);
    }
    const args = ['--mode', 'file'];
    for (const tag of tags) args.push('--ftag', tag);
    fixtures.push({
      id,
      source: 'repo',
      kind,
      srcDirRel: relDir,
      command: 'build',
      args,
      outSubdir: '.workspace',
      expectedExit: opts.expectedExit ?? 0,
      expectedRuntime: opts.expectedRuntime ?? null,
      mustExist: opts.mustExist || [],
      mustExistDir: opts.mustExistDir || [],
      mustContain: opts.mustContain || {},
      mustNotContain: opts.mustNotContain || {},
      mustContainStderr: opts.mustContainStderr || [],
      emptyDirs: opts.emptyDirs || [],
      extraEnv: opts.extraEnv || {},
    });
  };

  // --- 1. ALL fnet-reference and fnode-reference tags ---
  const fnetRefTags = extractTagsFromFile(path.join(ROOT, 'fnet-reference', 'fnet.yml'));
  const fnodeRefTags = extractTagsFromFile(path.join(ROOT, 'fnode-reference', 'fnode.yml'));
  if (fnetRefTags.length === 0 || fnodeRefTags.length === 0) {
    throw new Error('Failed to discover tags from fnet-reference/fnet.yml or fnode-reference/fnode.yml');
  }

  addRef('REF:fnet-reference@default', 'fnet', 'fnet-reference', [], {
    expectedRuntime: 'bun',
    mustExist: ['package.json'],
  });
  for (const tag of fnetRefTags) {
    const isRust = tag.startsWith('rust-');
    addRef(`REF:fnet-reference@${tag}`, 'fnet', 'fnet-reference', [tag], {
      expectedRuntime: isRust ? 'rust' : 'bun',
      mustExist: isRust ? ['Cargo.toml'] : ['package.json'],
    });
  }

  addRef('REF:fnode-reference@default', 'fnode', 'fnode-reference', [], {
    expectedRuntime: 'rust',
    mustExist: ['Cargo.toml'],
  });
  for (const tag of fnodeRefTags) {
    const isRust = tag.includes('rust');
    addRef(`REF:fnode-reference@${tag}`, 'fnode', 'fnode-reference', [tag], {
      expectedRuntime: isRust ? 'rust' : 'bun',
      mustExist: isRust ? ['Cargo.toml'] : ['package.json'],
    });
  }

  // --- 2. ALL conformance/** and test/fixtures/** projects ---
  const inRepoFiles = [
    ...findProjectFiles(path.join(ROOT, 'conformance')),
    ...findProjectFiles(path.join(ROOT, 'test', 'fixtures')),
  ];
  if (inRepoFiles.length === 0) {
    throw new Error('No conformance/ or test/fixtures/ projects found');
  }
  for (const ymlAbs of inRepoFiles) {
    const relYml = path.relative(ROOT, ymlAbs).split(path.sep).join('/');
    const relDir = path.posix.dirname(relYml);
    const kind = path.posix.basename(relYml) === 'fnode.yml' ? 'fnode' : 'fnet';
    const isRefuse = false; // conformance/flows/refuse-* build cleanly on Bun; Rust refuses them.
    // Check if it builds as rust or bun by scanning yml (don't assume, check non-refuse cases)
    const ymlTxt = fs.readFileSync(ymlAbs, 'utf8');
    const isRust = /runtime\.type:\s*rust\b|type:\s*rust\b/.test(ymlTxt);
    addRef(`REPO:${relDir}`, kind, relDir, [], {
      expectedExit: 0,
      expectedRuntime: isRust ? 'rust' : 'bun',
      mustExist: isRust ? ['Cargo.toml'] : ['package.json'],
    });
  }

  // --- 3. Targeted synthetic front-door fixtures (Bun, Rust, Docker, rust-warp, scaffolds, refused) ---
  // Bun Node profiles
  addSynth('bn-min', 'fnode', {
    'fnode.yml': `name: bn-min\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bn-cjs-all', 'fnode', {
    'fnode.yml': `name: bn-cjs\nauthor: Flownet Test\ndescription: CJS lib test\nnpm::author: Flownet Author\nnpm::description: NPM Desc\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: cjs\n  cjs: true\n  dts: true\n  css:\n    enabled: true\n    options:\n      extract: true\n  sourcemap: true\n  copy:\n    enabled: true\n    options:\n      targets:\n        - src: assets/a.txt\n          dest: dist/a.txt\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'assets/a.txt': 'hello\n',
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bn-host', 'fnode', {
    'fnode.yml': `name: bn-host\nfeatures:\n  runtime:\n    type: bun\n  host: true\n  css: true\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/host/index.js'] });

  addSynth('bn-app-basic', 'fnode', {
    'fnode.yml': `name: bn-app\nfeatures:\n  runtime:\n    type: bun\n  css:\n    enabled: true\n    options:\n      extract: true\n  app:\n    enabled: true\n    export: true\n    extend: true\n    format: iife\n    props:\n      title: Demo\n  app_icon:\n    from: assets/icon.svg\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'app/index.js': `export default function App() { return null; }\n`,
    'assets/icon.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bn-app-noext-esm', 'fnode', {
    'fnode.yml': `name: bn-app-noext\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    extend: false\n    format: esm\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bn-app-react18', 'fnode', {
    'fnode.yml': `name: bn-r18\nfeatures:\n  runtime:\n    type: bun\n  react_version: 18\n  react_app_state: true\n  multiple: false\n  app:\n    enabled: true\n    react: true\n    extend: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js'] });

  addSynth('bn-app-react17-ext', 'fnode', {
    'fnode.yml': `name: bn-r17\nfeatures:\n  runtime:\n    type: bun\n  react_version: 17\n  react_app_state: false\n  app:\n    enabled: true\n    react: true\n    extend: true\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'app/index.js': `export default function App() { return null; }\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js'] });

  addSynth('bn-app-react17-quoted', 'fnode', {
    'fnode.yml': `name: bn-r17q\nfeatures:\n  runtime:\n    type: bun\n  react_version: "17"\n  app:\n    enabled: true\n    react: true\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, {
    expectedRuntime: 'bun',
    mustExist: ['src/app/index.js'],
    mustContain: { 'src/app/index.js': 'ReactDOM.render' },
    mustNotContain: { 'src/app/index.js': 'react-dom/client' },
  });

  addSynth('bn-app-react18-multi', 'fnode', {
    'fnode.yml': `name: bn-rmul\nfeatures:\n  runtime:\n    type: bun\n  react_version: 18\n  multiple: true\n  app:\n    enabled: true\n    react: true\n    extend: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js'] });

  addSynth('bn-cli-extend-fargs-tags', 'fnode', {
    'fnode.yml': `name: bn-ext\ninput:\n  type: object\n  properties:\n    name:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    port: 4123\n    host: 127.0.0.1\n    serves:\n      port_env: BN_EXT_PORT\n      host_env: BN_EXT_HOST\n    fargs:\n      enabled: true\n      default: dev\n      tags:\n        - dev\n        - prod\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
    'cli/index.js': `export default async function run(args, { Node }) { return Node(args); }\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js', 'src/default/input.args.js'] });

  addSynth('bn-mcp-v1-stdio', 'fnode', {
    'fnode.yml': `name: bn-mcp1\ninput:\n  type: object\n  properties:\n    q:\n      type: string\noutput:\n  type: object\n  properties:\n    echo:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n      http: false\n      ws: false\n      tool:\n        name: bn_mcp1\n        title: BN MCP 1\n        description: Node MCP v1\n        annotations:\n          readOnlyHint: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp-v1-http-ws', 'fnode', {
    'fnode.yml': `name: bn-mcp1-hw\ninput:\n  type: object\n  properties:\n    q:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n      ws: true\n      resources: true\n      tool:\n        name: bn_mcp1_hw\n        description: Node MCP v1 http ws\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp-v2-full', 'fnode', {
    'fnode.yml': `name: bn-mcp2\ninput:\n  type: object\n  properties:\n    q:\n      type: string\noutput:\n  type: object\n  properties:\n    echo:\n      type: string\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 2\n      http: true\n      ws: true\n      resources: true\n      tool:\n        name: bn_mcp2\n        title: BN MCP 2\n        description: Node MCP v2\n        annotations:\n          readOnlyHint: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-secrets-cli', 'fnode', {
    'fnode.yml': `name: bn-sec\nsecrets:\n  api_key:\n    description: Test secret\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n`,
    'src/index.js': `export default function main(_i, { secret }) { return secret('api_key'); }\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // Bun Flow profiles
  addSynth('bf-cjs-app-iife', 'fnet', {
    'fnet.yml': `name: bf-cjs-app\nauthor: Flownet\ndescription: Flow desc\nnpm::author: Flow Author\nnpm::description: Flow NPM Desc\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: cjs\n  css:\n    enabled: true\n    options:\n      extract: true\n  copy:\n    enabled: true\n    options:\n      targets:\n        - src: assets/a.txt\n          dest: dist/a.txt\n  host: true\n  app:\n    enabled: true\n    export: true\n    extend: true\n    format: iife\n    props:\n      foo: bar\n  cli:\n    enabled: true\n    fargs:\n      enabled: true\n      default: dev\n      tags:\n        - dev\n        - prod\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
    'app/index.js': `export default function App() { return null; }\n`,
    'assets/a.txt': 'hi\n',
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html', 'src/app/index.js', 'src/default/input.args.js'] });

  addSynth('bf-dts-copy', 'fnet', {
    'fnet.yml': `name: bf-dts-copy\nrepo:\n  url: https://example.invalid/bf.git\nfeatures:\n  runtime:\n    type: bun\n  dts: true\n  copy:\n    enabled: true\n    options:\n      targets:\n        - src: assets/a.txt\n          dest: dist/a.txt\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
    'assets/a.txt': 'hi\n',
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bf-dynamic-steps', 'fnet', {
    'fnet.yml': `name: bf-dyn\nfeatures:\n  runtime:\n    type: bun\n  print_runners: true\n  app: false\n  cli: true\n`,
    'fnet/flows.yaml': `main:
  steps:
    - s_for:
        for:
          in: e::[1, 2]
          as: item
          steps:
            - fi:
                dynamic: true
                assign:
                  - last: e::c.for.item
    - s_par:
        parallel:
          - pa:
              dynamic: true
              assign:
                - a: 1
    - s_retry:
        retry:
          max: 2
          delay: 10
        dynamic: true
        assign:
          - r: 1
    - s_try:
        try:
          dynamic: true
          assign:
            - t: 1
        except:
          dynamic: true
          assign:
            - ex: 1
    - s_sw:
        switch:
          - condition: e::true
            dynamic: true
            assign:
              - sw: 1
    - s_steps:
        steps:
          - inner:
              dynamic: true
              assign:
                - n: 1
    - s_sched:
        schedule: "* * * * * *"
        dynamic: true
        assign:
          - sc: 1
    - done:
        dynamic: true
        return: ok
`,
  }, { expectedRuntime: 'bun', mustExist: ['src/default/index.js'] });

  addSynth('bf-truthy-print-flags', 'fnet', {
    'fnet.yml': `name: bf-truthy-print\nfeatures:\n  runtime:\n    type: bun\n  print_runners: "yes"\n  print_steps: "yes"\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['src/default/index.js'] });

  addSynth('bf-cli-extend-all', 'fnet', {
    'fnet.yml': `name: bf-ext-all\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    host: 127.0.0.1\n    serves:\n      port_env: BF_EXT_PORT\n      host_env: BF_EXT_HOST\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    pipeline:\n      enabled: true\n    a2a:\n      enabled: true\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - r:\n        receive:\n          message: enter_name\n          as: ans\n          ask:\n            of: person\n            say: Name?\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // Step 4a 100%-coverage fixtures: cjs+esm+dts+mcp+peerDeps (fnet & fnode), app.icon string path, empty Rust readme without description
  addSynth('bf-cjs-dts-esm-mcp-peers', 'fnet', {
    'fnet.yml': `name: bf-cdem\ndependencies:\n  - package: peer-a\n    version: "1.0.0"\n    peer: true\n  - package: peer-b\n    version: "1.0.0"\n    peer: true\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: cjs\n  esm: true\n  dts: true\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bn-cjs-mcp', 'fnode', {
    'fnode.yml': `name: bn-cm\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: cjs\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bn-app-icon-str', 'fnode', {
    'fnode.yml': `name: bn-ais\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    icon: assets/icon.svg\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'assets/icon.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html', 'build.js'] });

  addSynth('rn-empty-readme-nodesc', 'fnode', {
    'fnode.yml': `name: rn-ern\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/index.rs': NODE_INDEX_RS,
    'readme.md': ``,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('bf-cjs-no-esm', 'fnet', {
    'fnet.yml': `name: bf-cne\nfeatures:\n  runtime:\n    type: bun\n    target: bun\n  project:\n    format: cjs\n  esm: false\n  dts: true\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bn-cjs-no-esm', 'fnode', {
    'fnode.yml': `name: bn-cne\nfeatures:\n  runtime:\n    type: bun\n    target: bun\n  project:\n    format: cjs\n  esm: false\n  dts: true\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['package.json', 'build.js'] });

  addSynth('bf-app-min-props', 'fnet', {
    'fnet.yml': `name: bf-amp\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: false\n    extend: false\n    format: esm\n    props:\n      a: 1\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bf-app-ext-noexport', 'fnet', {
    'fnet.yml': `name: bf-aen\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: false\n    extend: true\n    format: esm\n    icon:\n      from: assets/icon.svg\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
    'app/index.js': `export default function App() { return null; }\n`,
    'assets/icon.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bn-app-icon', 'fnode', {
    'fnode.yml': `name: bn-ai\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: true\n    extend: false\n    format: esm\n    icon:\n      from: assets/icon.svg\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'assets/icon.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bf-mcp-v1-plain', 'fnet', {
    'fnet.yml': `name: bf-m1p\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: false\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n      ws: false\n      tool:\n        name: bf_plain\n        description: Plain tool\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp-v1-ext-norecv', 'fnet', {
    'fnet.yml': `name: bf-m1en\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n      ws: false\n      tool:\n        name: bf_en\n        description: Ext no recv\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('rn-empty-readme-full', 'fnode', {
    'fnode.yml': `name: rn-er\ndescription: Empty readme fallback\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/index.rs': NODE_INDEX_RS,
    'readme.md': ``,
    'fnet/how-to.md': `Run it.\n`,
    'fnet/input.yaml': `type: object\nproperties:\n  a:\n    type: string\n`,
    'fnet/output.yaml': `type: object\nproperties:\n  b:\n    type: string\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rn-mcp-only-no-http', 'fnode', {
    'fnode.yml': `name: rn-mo\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      ws: false\n      tool:\n        name: rn_mo\n        description: MCP only\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('bf-mcp-v2-min', 'fnet', {
    'fnet.yml': `name: bf-mcp2-min\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: false\n    mcp:\n      enabled: true\n      sdk: 2\n      http: false\n      ws: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp-v2-min', 'fnode', {
    'fnode.yml': `name: bn-mcp2-min\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    fargs:\n      enabled: true\n    serves:\n      port_env: BN_MIN_PORT\n      host_env: BN_MIN_HOST\n    mcp:\n      enabled: true\n      sdk: 2\n      http: false\n      ws: false\n      tool:\n        name: bn_min_tool\n        description: Minimal tool\n`,
    'cli/index.js': `export default async function run(args, { Node }) { return Node(args); }\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-app-noext-noexport', 'fnode', {
    'fnode.yml': `name: bn-app-ne\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: false\n    extend: false\n    format: esm\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bn-app-ext-noexport', 'fnode', {
    'fnode.yml': `name: bn-app-ene\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    export: false\n    extend: true\n    format: esm\n  cli: false\n`,
    'app/index.js': `export default function App() { return null; }\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js', 'src/app/index.html'] });

  addSynth('bn-cjs-cli-engine', 'fnode', {
    'fnode.yml': `name: bn-cjs-cli\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: cjs\n  app: false\n  cli:\n    enabled: true\n    fargs:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js', 'src/default/input.args.js'] });

  addSynth('bf-app-noext-esm', 'fnet', {
    'fnet.yml': `name: bf-app-noext\nfeatures:\n  runtime:\n    type: bun\n  app:\n    enabled: true\n    extend: false\n    format: esm\n  cli:\n    enabled: true\n    fargs:\n      enabled: true\n      default: dev\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html', 'src/app/index.js'] });

  addSynth('bf-steps-kitchen-sink', 'fnet', {
    'fnet.yml': `name: bf-sink\nsecrets:\n  flow_tok:\n    description: Test flow secret\nfeatures:\n  runtime:\n    type: bun\n  print_runners: true\n  print_module_final_next: true\n  print_form_mounts: true\n  back: true\n  app: false\n  cli: true\n`,
    'fnet/flows.yaml': `main:
  params:
    - name: world
  steps:
    - s_dbg:
        debugger: true
        sleep: 1
        print: v::name
        assert: e::true
        assign:
          - x: 1
    - s_pipe:
        pipeline: echo
        args: ["hi"]
        format: text
        isolate: true
        env:
          K: v
        cwd: /tmp
        error: e::"dyn err"
        result: p_res
    - s_call_bin:
        call: bin:echo
        args:
          msg: ok
        maxBytes: 1024
        env:
          K: v
        cwd: /tmp
        result: b_res
    - s_http:
        http:
          url: https://example.invalid/ping
          method: POST
          body:
            a: 1
        result: h_res
    - s_retry:
        retry:
          max: 2
          delay: 10
        assign:
          - r: true
    - s_for:
        for:
          in: e::[1, 2]
          as: item
          steps:
            - fi:
                assign:
                  - last: e::c.for.item
    - s_par_race:
        strategy: race
        parallel:
          - a:
              assign:
                - pa: 1
          - b:
              assign:
                - pb: 2
    - s_par_any:
        strategy: any
        parallel:
          - a:
              assign:
                - pa: 1
    - s_par_settled:
        strategy: allsettled
        parallel:
          - a:
              assign:
                - pa: 1
    - s_par_empty:
        parallel:
          - disabled_branch:
              enabled: false
              assign:
                - pd: 1
    - s_try:
        try:
          switch:
            - condition: e::v.x === 1
              return: ok
            - default:
                assign:
                  - k: other
        except:
          assign:
            - em: e::error.message
    - s_nested:
        steps:
          - inner:
              assign:
                - n: 1
    - s_sched:
        schedule: "* * * * * *"
        assign:
          - tick: 1
    - s_recv:
        receive:
          message: enter_name
          as: ans
          ask:
            of: person
            say: Name?
    - s_form:
        form: npm:@fnet/form-dialog
        props:
          title: Test Form
        page:
          title: My Page
        result: form_res
    - s_done:
        return:
          ok: true
sub:
  steps:
    - ok:
        return: 1
`,
  }, { expectedRuntime: 'bun', mustExist: ['src/default/index.js'] });

  addSynth('bf-mcp-v1-stdio', 'fnet', {
    'fnet.yml': `name: bf-mcp1\nsecrets:\n  ftok:\n    description: token\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: false\n    mcp:\n      enabled: true\n      sdk: 1\n      http: false\n      ws: false\n      tool:\n        name: bf_root\n        title: BF Root\n        description: Root tool\n        annotations:\n          readOnlyHint: true\n`,
    'fnet/flows.yaml': `main:\n  output:\n    type: object\n    properties:\n      ok:\n        type: boolean\n  steps:\n    - r:\n        receive:\n          message: hi\n          as: ans\n    - done:\n        return:\n          ok: true\ntool_a:\n  tool:\n    name: tool_a\n    title: Tool A\n    description: Sub tool\n    annotations:\n      readOnlyHint: true\n  output:\n    type: object\n  steps:\n    - d:\n        return:\n          ok: true\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp-v1-http-ws-ext', 'fnet', {
    'fnet.yml': `name: bf-mcp1-hw\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n      ws: true\n      resources: true\n      tool:\n        name: bf_root\n        description: Root\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - r:\n        receive:\n          message: hi\n          as: ans\n    - done:\n        return: ok\ntool_b:\n  tool:\n    name: tool_b\n    description: Sub tool B\n  steps:\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp-v2-ext', 'fnet', {
    'fnet.yml': `name: bf-mcp2-ext\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    mcp:\n      enabled: true\n      sdk: 2\n      http: true\n      ws: true\n      resources: true\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  tool:\n    name: bf_m2\n    title: BF M2\n    description: Flow MCP v2\n    annotations:\n      readOnlyHint: true\n  output:\n    type: object\n  steps:\n    - d:\n        return:\n          ok: true\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // Rust Node profiles
  addSynth('rn-meta-license', 'fnode', {
    'fnode.yml': `name: rn-lic\nlicense: MIT\ndescription: Rust node with license\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    host: 127.0.0.1\n    port: 8787\n    http:\n      enabled: true\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rn-pipeline-disabled', 'fnode', {
    'fnode.yml': `name: rn-no-pipe\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    pipeline: false\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-pipeline-disabled', 'fnet', {
    'fnet.yml': `name: rf-no-pipe\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    pipeline:\n      enabled: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return:\n          ok: true\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rn-max-body', 'fnode', {
    'fnode.yml': `name: rn-max-body\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    max_body: 4mb\n    http:\n      enabled: true\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });
  addSynth('rn-mcp-ws-output', 'fnode', {
    'fnode.yml': `name: rn-mcp-ws\ninput:\n  type: object\n  properties:\n    tags:\n      type: array\n      items:\n        type: string\noutput:\n  type: object\n  properties:\n    ok:\n      type: boolean\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      ws: true\n      resources: true\n      tool:\n        name: rn_mcp_ws\n        description: Rust node MCP ws\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Rust Flow profiles (MCP resources/prompts/completions/subscriptions/updates + blocks)
  addSynth('rf-blocks-full', 'fnet', {
    'fnet.yml': `name: rf-blocks\nsecrets:\n  rf_sec:\n    description: Test secret\nfeatures:\n  s::runtime.type: rust\n  print_steps_timestamp: true\n  app: false\n  cli:\n    http:\n      enabled: true\n    pipeline:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:
  steps:
    - s_for:
        for:
          in: e::[1, 2]
          as: x
          steps:
            - fi:
                assign:
                  - last: e::c.for.x
    - s_par_empty:
        parallel:
          - disabled_branch:
              enabled: false
              assign:
                - pd: 1
    - s_par_race:
        strategy: race
        parallel:
          - a:
              assign:
                - pa: 1
          - b:
              assign:
                - pb: 2
    - s_par_any:
        strategy: any
        parallel:
          - a:
              assign:
                - pa: 1
    - s_par_settled:
        strategy: allsettled
        parallel:
          - a:
              assign:
                - pa: 1
    - s_retry:
        retry:
          max: 2
          delay: 10
          maxDelay: 50
          onRetry: e::"retrying"
        assign:
          - r: true
    - s_try:
        try:
          switch:
            - condition: e::v.r === true
              assign:
                - k: yes
            - default:
                return: no
        except:
          assign:
            - em: e::error.message
    - s_nested:
        steps:
          - inner:
              assign:
                - n: 1
    - s_pipe:
        pipeline: echo
        args: ["hi"]
        error: e::"pipe failed"
        result: pres
    - s_http:
        http:
          url: https://example.invalid/ping
          method: GET
        result: hres
    - s_call_bin:
        call: bin:echo
        args:
          msg: hi
        result: bres
    - done:
        return:
          ok: true
`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-full', 'fnet', {
    'fnet.yml': `name: rf-mcp-full\nsecrets:\n  rf_sec:\n    description: Test secret\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      ws: true\n      resources: true\n`,
    'fnet/flows.yaml': `main:
  tool:
    name: rf_main
    description: Main tool
  changes:
    - "item://{id}"
    - "memo://status"
  params:
    - id: "1"
  output:
    type: object
    properties:
      ok:
        type: boolean
  steps:
    - b:
        call: bin:echo
        args:
          msg: hi
        result: bres
    - done:
        return:
          ok: true
res_static:
  resource:
    uri: "memo://status"
    title: Status Memo
    description: Current status
    mimeType: text/plain
    annotations:
      audience: ["assistant"]
    updates:
      every: 5000
      watch:
        - "items/"
  steps:
    - done:
        return:
          text: ok
res_tmpl:
  resource:
    uri: "item://{id}"
    title: Item Resource
    description: Item by id
    mimeType: application/json
    list: list_items
    updates:
      every: 5000
    complete:
      id: complete_id
  params:
    - id: ""
  steps:
    - done:
        return:
          text: "{}"
list_items:
  steps:
    - done:
        return:
          - id: "1"
            title: one
complete_id:
  params:
    - value: ""
    - arguments: {}
  steps:
    - done:
        return:
          values: ["1", "2"]
          total: 2
          hasMore: false
prompt_a:
  prompt-template:
    name: prompt_a
    title: Prompt A
    description: Test prompt
    arguments:
      topic:
        description: Topic name
        complete:
          - rust
          - bun
      plain_arg: Plain argument
      flow_arg:
        description: Flow completed
        complete: complete_id
  params:
    - topic: rust
    - plain_arg: x
    - flow_arg: "1"
  steps:
    - done:
        return:
          - role: user
            text: hello
prompt_b:
  prompt-template: Minimal prompt
  steps:
    - done:
        return:
          - role: user
            text: hi
`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Scaffolds
  for (const kind of ['fnode', 'fnet']) {
    for (const rt of ['bun', 'rust']) {
      addSynth(`scaffold-${kind}-${rt}`, kind, {}, {
        command: 'create',
        args: ['--name', `proj-${kind}-${rt}`, '--runtime', rt, '--git', 'false', '--build', 'false'],
        outSubdir: `proj-${kind}-${rt}`,
        expectedRuntime: null,
        mustExist: [kind === 'fnode' ? 'fnode.yml' : 'fnet.yml'],
      });
    }
  }

  // Deploy (front-door `fnode deploy` with dryRun: true)
  for (const variant of ['aws', 'docker', 'gcloud', 'podman']) {
    for (const withCfg of [false, true]) {
      const cfgFiles = withCfg
        ? {
            '.fnet/dk-cfg.fnet': buildDockerConfigYaml({ gcloud: variant === 'gcloud' }),
          }
        : {};
      const params = {
        name: `dk-${variant}-${withCfg ? 'cfg' : 'min'}`,
        template: variant,
        ...(withCfg
          ? {
              dev: true,
              push: true,
              ...(variant === 'aws'
                ? {
                    aws: {
                      access_key: 'AKIAEXAMPLE',
                      secret_access_key: 'SECRETEXAMPLE',
                      session_token: 'TOKENEXAMPLE',
                      profile: 'default',
                    },
                    env: { P_ENV: '1' },
                    args: { P_ARG: '2' },
                    files: [
                      { path: '/app/p1.txt', content: 'phello' },
                      { path: '/app/p2.txt', base64: 'aGVsbG8=' },
                      { path: '/app/p3.txt', srcfile: 'package.json' },
                    ],
                    scripts: { start: ['echo pstart'], end: ['echo pend'] },
                  }
                : {}),
            }
          : {}),
      };
      const yamlLines = [
        `name: dk-${variant}`,
        `features:`,
        `  runtime:`,
        `    type: bun`,
        `  app: false`,
        withCfg
          ? `  cli:\n    enabled: true\n    host: 0.0.0.0\n    serves:\n      host_env: DK_HOST\n      port_env: DK_PORT`
          : `  cli: false`,
        `targets:`,
        `  dk:`,
        `    enabled: true`,
        `    type: docker`,
        `    dryRun: true`,
        ...(withCfg ? [`    config: dk-cfg`] : []),
        `    params: ${JSON.stringify(params)}`,
        '',
      ];
      addSynth(`deploy-docker-${variant}-${withCfg ? 'cfg' : 'min'}`, 'fnode', {
        'fnode.yml': yamlLines.join('\n'),
        'src/index.js': NODE_INDEX_JS,
        ...cfgFiles,
      }, {
        command: 'deploy',
        args: [],
        outSubdir: '.workspace/.out',
        includeOut: true,
        normalizeUuid: true,
        expectedRuntime: null,
        ...(variant === 'gcloud' && !withCfg
          ? {
              expectedExit: 1,
              mustExist: [],
              mustContainStderr: ['dk-gcloud-min', 'gcloud.project_id', 'deploy config'],
            }
          : {
              mustExist: [`${params.name}/Dockerfile`, `${params.name}/build.sh`],
              ...(variant === 'gcloud' && withCfg
                ? {
                    mustContain: { [`${params.name}/build.sh`]: 'gcr.io/demo-project/dk-gcloud-cfg' },
                    mustNotContain: { [`${params.name}/build.sh`]: 'BUILD_ARGS }}' },
                  }
                : {}),
            }),
      });
    }
  }

  // Keep all 10 false branches of deploy/to-docker/gcloud/{Dockerfile,build.sh}.njk covered
  // now that deploy-docker-gcloud-min refuses missing gcloud.project_id before rendering.
  addSynth('deploy-docker-gcloud-min-pid', 'fnode', {
    'fnode.yml': [
      `name: dk-gcloud-min-pid`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    config: dk-gcloud-min-pid`,
      `    params: {"name":"dk-gcloud-min-pid","template":"gcloud"}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    '.fnet/dk-gcloud-min-pid.fnet': `gcloud:\n  project_id: demo-project\n`,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    mustExist: ['dk-gcloud-min-pid/Dockerfile', 'dk-gcloud-min-pid/build.sh'],
  });

  // Rust Flow `call: use:m::` and `use:e::` / `use:v::` (covers call/function.rs.njk — 380/380 templates)
  addSynth('rf-call-function', 'fnet', {
    'fnet.yml': `name: rf-call-fn\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
    'fnet/flows.yaml': `main:
  params:
    - cb: null
  steps:
    - define:
        modules:
          double0:
            export: true
            return: e::21 * 2
          add2:
            export: true
            return: 1
    - m0:
        call: use:m::double0
        result: r0
    - m2:
        call: use:m::add2
        args: [1, 2]
        result: r1
    - e_raw:
        call: "use:e::|a: serde_json::Value, b: serde_json::Value| Ok::<_, String>(a)"
        args: [1, 2]
        result: r2
    - e_val:
        call: "use:v::cb"
        args: [1, 2]
        result: r3
    - done:
        return:
          r0: v::r0
`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Rust Flow single-tool MCP with subscriptions + process + secrets (hits server.rs.njk)
  addSynth('rf-single-mcp-sub-proc-sec', 'fnet', {
    'fnet.yml': `name: rf-single-mcp\nsecrets:\n  rs_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      ws: false\n`,
    'fnet/flows.yaml': `main:
  steps:
    - b:
        call: bin:echo
        args:
          msg: hi
        result: bres
    - d:
        return: ok
res_sub:
  resource:
    uri: "memo://live"
    updates:
      every: 5000
  steps:
    - d:
        return: "ok"
`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Rust Flow minimal MCP + print_steps_timestamp + disableJsonFlag + minimal resource/prompt
  addSynth('rf-min-mcp-ts-nojson', 'fnet', {
    'fnet.yml': `name: rf-min-mcp\nfeatures:\n  s::runtime.type: rust\n  print_steps:\n    enabled: true\n    timestamp: true\n  app: false\n  cli:\n    mcp:\n      enabled: true\n      http: true\n      ws: false\n`,
    'fnet/flows.yaml': `main:
  params:
    - json: ""
  tool: Main tool
  steps:
    - done:
        return: ok
res_plain:
  resource:
    uri: "plain://one"
    complete:
      x: [a, b]
  params:
    - x: a
  steps:
    - done:
        return: "ok"
prompt_plain:
  prompt-template: Plain prompt
  steps:
    - done:
        return: "hi"
`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // #563 MCP resource:/prompt-template: elicitation + completions-without-prompts branch coverage
  addSynth('rf-mcp-single-elicit-res-prompt', 'fnet', {
    'fnet.yml': `name: rf-mcp-serp\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Main? }\n        result: ans\n    - done:\n        return: ok\nres_ask:\n  resource:\n    uri: "demo://ask/{id}"\n  params:\n    - id: x\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Res? }\n        result: ans\n    - done:\n        return: ok\nprompt_ask:\n  prompt-template: Asking prompt\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Prompt? }\n        result: ans\n    - done:\n        return: hi\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-multi-elicit-res-prompt', 'fnet', {
    'fnet.yml': `name: rf-mcp-merp\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  tool: Main tool\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Main? }\n        result: ans\n    - done:\n        return: ok\nres_ask:\n  resource:\n    uri: "demo://ask"\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Res? }\n        result: ans\n    - done:\n        return: ok\nprompt_ask:\n  prompt-template: Asking prompt\n  steps:\n    - q:\n        prompt: { type: input, name: a, message: Prompt? }\n        result: ans\n    - done:\n        return: hi\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-complete-no-prompts', 'fnet', {
    'fnet.yml': `name: rf-mcp-cnp\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - done:\n        return: ok\nres_tpl:\n  resource:\n    uri: "demo://items/{id}"\n    complete:\n      id: [a, b]\n  params:\n    - id: a\n  steps:\n    - done:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Flow READMEs with howto + input + output (covers fnet/bun & fnet/rust readme.md.njk per-file)
  addSynth('bf-readme-full', 'fnet', {
    'fnet.yml': `name: bf-readme\ndescription: Bun flow readme\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
    'readme.md': `# Bun Flow Readme\n`,
    'fnet/how-to.md': `Run it.\n`,
    'fnet/input.yaml': `type: object\nproperties:\n  a:\n    type: string\n`,
    'fnet/output.yaml': `type: object\nproperties:\n  b:\n    type: string\n`,
  }, { expectedRuntime: 'bun', mustExist: ['package.json'] });

  addSynth('bf-no-parallel-wait-signal', 'fnet', {
    'fnet.yml': `name: bf-npws\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        signal: go\n        assign:\n          - y: 1\n    - g:\n        wait: go\n        steps:\n          - inner:\n              assign:\n                - z: 1\n    - after:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['package.json'] });

  addSynth('bf-parallel-cancel', 'fnet', {
    'fnet.yml': `name: bf-pcancel\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n`,
    'src/helper.js': `export default async function(x) { return x ?? 'ok'; }\n`,
    'fnet/flows.yaml': [
      'main:',
      '  steps:',
      '    - p:',
      '        strategy: race',
      '        cancel: true',
      '        parallel:',
      '          - a:',
      '              http:',
      '                url: "http://127.0.0.1:9/slow"',
      '                timeout: 100',
      '          - b:',
      '              try:',
      '                sleep: 50',
      '                return: 1',
      '              except:',
      '                return: 2',
      '          - c:',
      '              prompt:',
      '                type: input',
      '                name: who',
      '                message: "Who?"',
      '              result: ans',
      '          - d:',
      '              call: src:helper',
      '              args: "hi"',
      '              result: r1',
      '          - e:',
      '              call: src:helper',
      '              result: r2',
      '          - f:',
      '              call: src:helper',
      '              context: "e::({ k: 1 })"',
      '              args: [1]',
      '          - g:',
      '              call: src:helper',
      '              context: "e::({ k: 2 })"',
      '          - h:',
      '              new: ""',
      '              call: use:e::Date',
      '          - i:',
      '              import: use:e::Date',
      '              new: [0]',
      '              call: toISOString',
      '              args: []',
      '          - j:',
      '              call: npm:@fnet/ai',
      '              subtype: flow',
      '              args: { prompt: hi }',
      '          - k:',
      '              parallel:',
      '                - k0:',
      '                    return: 1',
      '          - l:',
      '              for:',
      '                as: item',
      '                in: [1]',
      '                steps:',
      '                  - l0:',
      '                      assign: [{ _i: 1 }]',
      '          - mmod:',
      '              modules:',
      '                work:',
      '                  export: true',
      '                  assign: [{ _m: 1 }]',
      '              assign: [{ _md: 1 }]',
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('bf-parallel-cancel-form', 'fnet', {
    'fnet.yml': `name: bf-pcancel-form\nfeatures:\n  runtime:\n    type: bun\n  app: true\n  cli: false\n  form: true\n`,
    'src/myform.js': `export default function MyForm() { return null; }\n`,
    'fnet/flows.yaml': [
      'main:',
      '  features:',
      '    back: true',
      '  steps:',
      '    - p:',
      '        strategy: race',
      '        cancel: true',
      '        parallel:',
      '          - a:',
      '              return: fast',
      '          - b:',
      '              form: src:myform',
      '              modules:',
      '                - m1:',
      '                    assign: [{ ok: true }]',
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('bf-parallel-cancel-form-noback', 'fnet', {
    'fnet.yml': `name: bf-pcancel-form-nb\nfeatures:\n  runtime:\n    type: bun\n  app: true\n  cli: false\n  form: true\n`,
    'src/myform.js': `export default function MyForm() { return null; }\n`,
    'fnet/flows.yaml': [
      'main:',
      '  steps:',
      '    - p:',
      '        strategy: race',
      '        cancel: true',
      '        parallel:',
      '          - a:',
      '              return: fast',
      '          - b:',
      '              form: src:myform',
      '              modules:',
      '                - m1:',
      '                    assign: [{ ok: true }]',
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('rf-parallel-unordered-signals', 'fnet', {
    'fnet.yml': `name: rf-pus\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p_all:\n        unordered: true\n        parallel:\n          - a: { assign: [ { x: 1 } ], signal: go }\n          - b: { assign: [ { y: 1 } ], wait: go }\n    - p_race:\n        unordered: true\n        strategy: race\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n    - p_any:\n        unordered: true\n        strategy: any\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n    - p_settled:\n        unordered: true\n        strategy: allsettled\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-parallel-unordered-nosig', 'fnet', {
    'fnet.yml': `name: rf-pun\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p_all:\n        unordered: true\n        parallel:\n          - a: { assign: [ { x: 1 } ] }\n          - b: { assign: [ { y: 1 } ] }\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-parallel-cancel-full', 'fnet', {
    'fnet.yml': `name: rf-pc-full\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/helpers.rs': `pub async fn work_unit() {}\npub async fn work_async() -> i64 { 1 }\npub fn work_sync() -> i64 { 2 }\n`,
    'fnet/flows.yaml': [
      'main:',
      '  steps:',
      '    - p_ord:',
      '        strategy: race',
      '        cancel: true',
      '        parallel:',
      '          - a:',
      '              steps:',
      '                - s1: { sleep: 5, assign: [ { x: 1 } ], signal: go }',
      '                - s2: { import: "src:helpers", call: work_unit }',
      '                - s3: { import: "src:helpers", call: work_async, result: av }',
      '                - s4: { import: "src:helpers", call: work_sync, result: sv }',
      '          - b:',
      '              wait: go',
      '              next: done',
      '              parallel:',
      '                - b1: { http: "https://example.com" }',
      '                - b2:',
      '                    try:',
      '                      steps:',
      '                        - t1: { retry: { attempts: 2, delay: 5 }, assign: [ { r: 1 } ] }',
      '                    except:',
      '                      assign: [ { caught: true } ]',
      '    - p_unord:',
      '        unordered: true',
      '        strategy: any',
      '        cancel: true',
      '        parallel:',
      '          - u1: { assign: [ { ok: 1 } ] }',
      '          - u2:',
      '              switch:',
      '                - condition: e::true',
      '                  assign: [ { sw: 1 } ]',
      '              wait: go',
      '              assign: [ { end_sw: 1 } ]',
      '    - done:',
      '        return: ok',
      '',
    ].join('\n'),
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-parallel-cancel-nosig', 'fnet', {
    'fnet.yml': `name: rf-pc-ns\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p_ord:\n        strategy: race\n        cancel: true\n        parallel:\n          - a: { assign: [ { x: 1 } ] }\n          - b: { assign: [ { y: 1 } ] }\n    - p_unord:\n        unordered: true\n        strategy: race\n        cancel: true\n        parallel:\n          - a: { assign: [ { x: 1 } ] }\n          - b: { assign: [ { y: 1 } ] }\n    - done:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-plain-http-sleep', 'fnet', {
    'fnet.yml': `name: rf-phs\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - h:\n        http: "https://example.com"\n    - s:\n        sleep: 5\n        assign:\n          - x: 1\n    - done:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-unordered-cancel', 'fnet', {
    'fnet.yml': `name: rf-muc\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p_all:\n        unordered: true\n        parallel:\n          - a: { assign: [ { x: 1 } ] }\n          - b: { assign: [ { y: 1 } ] }\n    - p_race:\n        unordered: true\n        strategy: race\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n    - p_any:\n        unordered: true\n        strategy: any\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n    - p_settled:\n        unordered: true\n        strategy: allsettled\n        parallel:\n          - a: { return: 1 }\n          - b: { return: 2 }\n    - done:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-retry-plain', 'fnet', {
    'fnet.yml': `name: rf-rp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s_retry:\n        retry:\n          attempts: 2\n          delay: 10\n        assign:\n          - r: true\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-retry-parallel', 'fnet', {
    'fnet.yml': `name: rf-rpar\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p:\n        parallel:\n          - a: { assign: [ { x: 1 } ] }\n          - b: { assign: [ { y: 1 } ] }\n    - s_retry:\n        retry:\n          attempts: 2\n          delay: 10\n        assign:\n          - r: true\n    - d:\n        return: ok\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-prompt-pause', 'fnet', {
    'fnet.yml': `name: rf-spp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    http:\n      enabled: true\n    webhook:\n      enabled: true\n    websocket:\n      enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - prompt::confirm::ok: "Proceed?"\n            - prompt::text::who: "Name?"\n            - pause: "Press enter"\n        result: out\n    - d:\n        return: v::out\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-pause-only', 'fnet', {
    'fnet.yml': `name: rf-spo\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - pause: true\n        result: out\n    - d:\n        return: v::out\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-prompt-plain', 'fnet', {
    'fnet.yml': `name: rf-pplain\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ask:\n        prompt:\n          -\n            - type: input\n              name: who\n              message: "Who?"\n              validate: "e::|v| !v.as_str().unwrap_or(\\"\\").is_empty()"\n              skip: "e::|_name, _val| false"\n            - type: confirm\n              name: ok\n              message: "OK?"\n              skip: "e::|| true"\n            - type: text\n              name: note\n              message: "Note?"\n              skip: "e::|_name| false"\n        result: ans\n    - d:\n        return: v::ans\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-prompt-secret-dyn', 'fnet', {
    'fnet.yml': `name: rf-psec\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n`,
    'fnet/flows.yaml': `main:\n  params:\n    - qs\n  steps:\n    - ask_pw:\n        prompt:\n          type: password\n          name: pw\n          message: "Password?"\n        result: pw_ans\n    - ask_dyn:\n        call: npm:@fnet/prompt\n        args: v::qs\n        result: dyn_ans\n    - d:\n        return: v::dyn_ans\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-a2a-plain', 'fnet', {
    'fnet.yml': `name: rf-a2a-plain\ndescription: Plain A2A flow\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n`,
    'fnet/flows.yaml': `main:\n  skill:\n    name: Echo\n    description: Echoes input\n  params:\n    - text: ""\n  steps:\n    - r:\n        return: v::text\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-a2a-secrets-full', 'fnet', {
    'fnet.yml': `name: rf-a2a-sec\nsecrets:\n  a2a_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n      url: https://agent.example/a2a\n      provider:\n        organization: Acme\n        url: https://acme.example\n      hosts: [agent.example]\n      origins: [https://ui.example]\n`,
    'fnet/flows.yaml': `main:\n  agent:\n    description: Front desk\n    steps: false\n  steps:\n    - w:\n        wait: go\n        signal: go\n    - p:\n        parallel:\n          - a:\n              assign: [{ pa: 1 }]\n          - b:\n              assign: [{ pb: 2 }]\n    - route:\n        call: echo\n        result: res\n        return: v::res\necho:\n  skill:\n    name: Echo\n    steps: false\n  steps:\n    - s:\n        shell:\n          commands:\n            - echo ok\n        return: "done"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-a2a-secrets-min', 'fnet', {
    'fnet.yml': `name: rf-a2a-smin\nsecrets:\n  a2a_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  skill: Minimal secret skill\n  steps:\n    - r:\n        return: "ok"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-a2a-prompt', 'fnet', {
    'fnet.yml': `name: rf-a2a-prompt\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  skill:\n    name: Ask\n  params:\n    - qs: []\n  steps:\n    - q:\n        prompt:\n          type: select\n          name: size\n          message: "Size?"\n          choices: [small, large]\n        result: ans\n    - qd:\n        call: npm:@fnet/prompt\n        args: v::qs\n        result: dans\n    - r:\n        return: v::ans\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-a2a-mcp-combo', 'fnet', {
    'fnet.yml': `name: rf-a2a-mcp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      ws: true\n`,
    'fnet/flows.yaml': `main:\n  tool: true\n  skill: true\n  steps:\n    - w:\n        wait: go\n        signal: go\n    - r:\n        return: "both"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-prompt', 'fnet', {
    'fnet.yml': `name: rf-mcp-prompt\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  tool: true\n  steps:\n    - q:\n        prompt:\n          type: select\n          name: size\n          message: "Size?"\n          choices: [small, large]\n        result: ans\n    - r:\n        return: v::ans\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-prompt-single', 'fnet', {
    'fnet.yml': `name: rf-mcp-prompt-single\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - q:\n        prompt:\n          type: input\n          name: x\n          message: "X?"\n        result: ans\n    - r:\n        return: v::ans\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-prompt-single-res', 'fnet', {
    'fnet.yml': `name: rf-mcp-prompt-single-res\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      tool:\n        output:\n          type: object\n          properties:\n            x: { type: string }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - q:\n        prompt:\n          type: input\n          name: x\n          message: "X?"\n        result: ans\n    - r:\n        return: v::ans\ninfo:\n  resource:\n    uri: demo://info\n    description: Static info\n  steps:\n    - r:\n        return: "static-info"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-mcp-prompt-sub-sec', 'fnet', {
    'fnet.yml': `name: rf-mcp-prompt-sub-sec\nsecrets:\n  mp_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  tool:\n    description: Asking tool that changes resource\n  changes:\n    - "item://status"\n  steps:\n    - q:\n        prompt:\n          type: input\n          name: val\n          message: "Val?"\n        result: ans\n    - r:\n        return: v::ans\nstatus:\n  resource:\n    uri: item://status\n    description: Status resource\n    updates: true\n  steps:\n    - r:\n        return: "ok"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-receive-ask-cli-sec', 'fnet', {
    'fnet.yml': `name: rf-rcv-cli-sec\nsecrets:\n  rcv_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - approval:\n        receive:\n          message: approve\n          tell:\n            run: "r1"\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: approve, label: Approve }\n    - r:\n        return: "ok"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-receive-ask-mcp', 'fnet', {
    'fnet.yml': `name: rf-rcv-mcp\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  tool: true\n  steps:\n    - approval:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: approve, label: Approve }\n              - { name: reject, label: Reject }\n          until: "2099-01-01T00:00:00.000Z"\n          as: decision\n    - r:\n        return: v::decision\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-receive-ask-a2a', 'fnet', {
    'fnet.yml': `name: rf-rcv-a2a\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  skill: true\n  steps:\n    - approval:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: approve, label: Approve }\n          until: "2099-01-01T00:00:00.000Z"\n          as: decision\n    - r:\n        return: v::decision\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-receive-ask-both', 'fnet', {
    'fnet.yml': `name: rf-rcv-both\nsecrets:\n  rb_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n    a2a:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  tool: true\n  skill: true\n  steps:\n    - q:\n        prompt:\n          type: input\n          name: note\n          message: "Note?"\n        result: note\n    - approval:\n        receive:\n          ask:\n            of: finance\n            say: "Approve?"\n            answers:\n              - { name: approve, label: Approve }\n          as: decision\n    - r:\n        return: v::decision\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-prompt-secrets', 'fnet', {
    'fnet.yml': `name: rf-sps\nsecrets:\n  sp_tok:\n    description: token\nfeatures:\n  s::runtime.type: rust\n  app: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - prompt::text::who: "Name?"\n        result: out\n    - d:\n        return: v::out\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-regress', 'fnet', {
    'fnet.yml': `name: rf-spr\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - json::parse::obj: '{"a":"hello"}'\n            - txt::replace::out:\n                input: "{{$.obj.a}}"\n                search: "l"\n                replace: "L"\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-json', 'fnet', {
    'fnet.yml': `name: rf-spj\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - json::parse::obj: '{"a":1}'\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-txt', 'fnet', {
    'fnet.yml': `name: rf-spt\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - txt::upper::out: 'hi'\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-all', 'fnet', {
    'fnet.yml': `name: rf-spa\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - encode::base64::e: 'hi'\n            - hash::sha256::h1: 'hi'\n            - hash::md5::h2: 'hi'\n            - time::now::t: ''\n            - assert::truthy::a: 'ok'\n            - env::get::ev: 'HOME'\n            - file::exists::f: 'fnet.yml'\n            - http::get::ht: 'http://127.0.0.1:1'\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-sha-only', 'fnet', {
    'fnet.yml': `name: rf-spso\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::sha256::h: 'hi'\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-shell-proc-md5-only', 'fnet', {
    'fnet.yml': `name: rf-spmo\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        shell:\n          commands:\n            - hash::md5::h: 'hi'\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  addSynth('rf-readme-full', 'fnet', {
    'fnet.yml': `name: rf-readme\ndescription: Rust flow readme\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - d:\n        return: ok\n`,
    'readme.md': `# Rust Flow Readme\n`,
    'fnet/how-to.md': `Run it.\n`,
    'fnet/input.yaml': `type: object\nproperties:\n  a:\n    type: string\n`,
    'fnet/output.yaml': `type: object\nproperties:\n  b:\n    type: string\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Rust Node README with description + howto + input + output
  addSynth('rn-readme-full', 'fnode', {
    'fnode.yml': `name: rn-readme\ndescription: Rust readme full\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/index.rs': NODE_INDEX_RS,
    'readme.md': `# Custom Readme\n`,
    'fnet/how-to.md': `Run it.\n`,
    'fnet/input.yaml': `type: object\nproperties:\n  a:\n    type: string\n`,
    'fnet/output.yaml': `type: object\nproperties:\n  b:\n    type: string\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // Rust Node README minimal (no description)
  addSynth('rn-readme-min', 'fnode', {
    'fnode.yml': `name: rn-readme-min\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/index.rs': NODE_INDEX_RS,
    'readme.md': `# Min\n`,
  }, { expectedRuntime: 'rust', mustExist: ['Cargo.toml'] });

  // aws profile-only variant (no access_key/secret_access_key)
  addSynth('deploy-docker-aws-profile', 'fnode', {
    'fnode.yml': [
      `name: dk-aws-prof`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    params: ${JSON.stringify({ name: 'dk-aws-prof', template: 'aws', aws: { profile: 'default' } })}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    mustExist: ['dk-aws-prof/Dockerfile', 'dk-aws-prof/build.sh'],
  });

  // aws creds without session_token
  addSynth('deploy-docker-aws-nosess', 'fnode', {
    'fnode.yml': [
      `name: dk-aws-nosess`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    params: ${JSON.stringify({ name: 'dk-aws-nosess', template: 'aws', aws: { access_key: 'AKIAEXAMPLE', secret_access_key: 'SECRETEXAMPLE' } })}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    mustExist: ['dk-aws-nosess/Dockerfile', 'dk-aws-nosess/build.sh'],
  });

  // rust-warp deploy (front-door `fnode deploy` with dryRun: true)
  addSynth('deploy-rust-warp', 'fnode', {
    'fnode.yml': [
      `name: rw-test`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  css:`,
      `    enabled: true`,
      `    options:`,
      `      extract: true`,
      `  app: true`,
      `  cli: false`,
      `targets:`,
      `  rw:`,
      `    enabled: true`,
      `    type: rust-warp`,
      `    dryRun: true`,
      `    params:`,
      `      name: rw-test`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    'app/index.js': `export default function App() { return null; }\n`,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    expectedRuntime: null,
    mustExist: ['rw-test/Cargo.toml'],
  });

  // Refused / warning builds
  addSynth('refused-python-flow', 'fnet', {
    'fnet.yml': `name: b-py\nfeatures:\n  s::runtime.type: python\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        return: ok\n`,
  }, { expectedExit: 'nonzero' });

  addSynth('warn-removed-rollup', 'fnode', {
    'fnode.yml': `name: b-rollup\nfeatures:\n  runtime:\n    type: bun\n  rollup: true\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedExit: 0, expectedRuntime: 'bun', mustExist: ['package.json'] });

  addSynth('refused-invalid-cli-serves', 'fnode', {
    'fnode.yml': `name: b-serves\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    serves:\n      port_env: 123-BAD\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedExit: 'nonzero' });

  addSynth('current-rust-host-app', 'fnode', {
    'fnode.yml': `name: b-rs-host\nfeatures:\n  s::runtime.type: rust\n  host: true\n  app: true\n`,
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedExit: 1, mustContainStderr: ['features.host', 't::rust::s::features.host: false'] });

  // Capability-table guarded refused/warned builds (exact exitCode + stderr locked vs fdeed827)
  addSynth('bun-warn-copy-transform', 'fnode', {
    'fnode.yml': `name: b-cp-tr\nfeatures:\n  runtime:\n    type: bun\n  copy:\n    enabled: true\n    options:\n      targets:\n        - src: assets/a.txt\n          dest: dist/a.txt\n          transform: x\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'assets/a.txt': 'hi\n',
  }, { expectedExit: 0, expectedRuntime: 'bun', mustExist: ['package.json'] });

  addSynth('rust-refuse-form', 'fnet', {
    'fnet.yml': `name: r-form\nfeatures:\n  s::runtime.type: rust\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - f:\n        form: npm:@fnet/form-dialog\n        props:\n          title: Hi\n`,
  }, { expectedExit: 'nonzero' });

  addSynth('rust-refuse-new', 'fnet', {
    'fnet.yml': `name: r-new\nfeatures:\n  s::runtime.type: rust\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - n:\n        call: npm:some-pkg\n        new: true\n`,
  }, { expectedExit: 'nonzero' });

  addSynth('rust-refuse-receive', 'fnet', {
    'fnet.yml': `name: r-recv\nfeatures:\n  s::runtime.type: rust\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - r:\n        receive:\n          message: ping\n          as: p\n`,
  }, { expectedExit: 'nonzero' });

  addSynth('rust-schedule', 'fnet', {
    'fnet.yml': `name: r-sched\nsecrets:\n  sched_key:\n    description: test secret\nfeatures:\n  s::runtime.type: rust\n  s::cli.enabled: true\n  s::cli.mcp.enabled: true\n  s::cli.mcp.transport: stdio\n`,
    'fnet/flows.yaml': [
      `main:`,
      `  params:`,
      `    - tz: UTC`,
      `  steps:`,
      `    - s_simple:`,
      `        schedule: "* * * * * *"`,
      `        assign:`,
      `          - x: 1`,
      `    - s_full:`,
      `        schedule:`,
      `          cron: "0 * * * *"`,
      `          timezone: v::tz`,
      `          enabled: e::true`,
      `        parallel:`,
      `          - a:`,
      `              assign: [{ pa: 1 }]`,
      `          - b:`,
      `              assign: [{ pb: 2 }]`,
      `    - s_wait:`,
      `        schedule: "0 0 * * *"`,
      `        wait: go`,
      `        signal: go`,
      `        return: scheduled`,
      `    - done:`,
      `        return: ok`,
      ``,
    ].join('\n'),
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/flows/mod.rs'] });

  addSynth('bun-schedule-tz', 'fnet', {
    'fnet.yml': `name: b-sched-tz\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': [
      `main:`,
      `  params:`,
      `    - tz: UTC`,
      `  steps:`,
      `    - s_tz:`,
      `        schedule:`,
      `          cron: "0 9 * * *"`,
      `          timezone: v::tz`,
      `          enabled: false`,
      `        assign: [{ x: 1 }]`,
      `    - done:`,
      `        return: ok`,
      ``,
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('rust-schedule-plain', 'fnet', {
    'fnet.yml': `name: r-sched-plain\nfeatures:\n  s::runtime.type: rust\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - s:\n        schedule: "* * * * * *"\n        assign:\n          - x: 1\n`,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/flows/mod.rs'] });

  addSynth('rust-refuse-page', 'fnet', {
    'fnet.yml': `name: r-page\nfeatures:\n  s::runtime.type: rust\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - p:\n        page:\n          title: Hi\n        assign:\n          - x: 1\n`,
  }, { expectedExit: 'nonzero' });

  // --- Existing-files contract fixtures (fnetai/cli#531) ---
  // Guard against destructive overwrites on create/project --update, confirm .workspace
  // and Docker deploy overwrite stale outputs, and exercise empty dirs/dotfiles/subtemplates
  // in additional_template_dir.
  const RUST_MIN_LIB_RS = `// USER_CUSTOM_RUST_SRC
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {}

#[derive(Serialize)]
pub struct Output {
    pub ok: bool,
}

pub fn default(_input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output { ok: true })
}
`;

  addSynth('exist-fnode-project-update-bun', 'fnode', {
    'fnode.yml': `# USER_CUSTOM_FNODE_BUN\nname: exist-fn-bun\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n`,
    '.gitignore': `# USER_CUSTOM_GITIGNORE\nnode_modules\n`,
    'readme.md': `# USER_CUSTOM_README\n`,
    'src/index.js': `// USER_CUSTOM_SRC\nexport default async () => ({ ok: true });\n`,
    'fnet/targets.yaml': `# USER_CUSTOM_TARGETS\n{}\n`,
  }, {
    command: 'project',
    args: ['--update'],
    outSubdir: '.',
    expectedRuntime: null,
    mustExist: ['fnode.yml', '.gitignore', 'readme.md', 'src/index.js', 'fnet/targets.yaml'],
    mustContain: {
      'fnode.yml': 'USER_CUSTOM_FNODE_BUN',
      '.gitignore': 'USER_CUSTOM_GITIGNORE',
      'readme.md': 'USER_CUSTOM_README',
      'src/index.js': 'USER_CUSTOM_SRC',
      'fnet/targets.yaml': 'USER_CUSTOM_TARGETS',
    },
  });

  addSynth('exist-fnode-project-update-rust', 'fnode', {
    'fnode.yml': `# USER_CUSTOM_FNODE_RUST\nname: exist-fn-rust\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    '.gitignore': `# USER_CUSTOM_GITIGNORE\ntarget\n`,
    'readme.md': `# USER_CUSTOM_README\n`,
    'src/lib.rs': RUST_MIN_LIB_RS,
  }, {
    command: 'project',
    args: ['--update'],
    outSubdir: '.',
    expectedRuntime: null,
    extraEnv: { CARGO_BUILD_JOBS: '1' },
    mustExist: ['fnode.yml', '.gitignore', 'readme.md', 'src/lib.rs', 'fnet/targets.yaml'],
    mustContain: {
      'fnode.yml': 'USER_CUSTOM_FNODE_RUST',
      '.gitignore': 'USER_CUSTOM_GITIGNORE',
      'readme.md': 'USER_CUSTOM_README',
      'src/lib.rs': 'USER_CUSTOM_RUST_SRC',
    },
  });

  addSynth('exist-fnet-project-update-bun', 'fnet', {
    'fnet.yml': `# USER_CUSTOM_FNET_BUN\nname: exist-fl-bun\nflows: g::file://./src/index.yml\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n`,
    '.gitignore': `# USER_CUSTOM_GITIGNORE\nnode_modules\n`,
    'readme.md': `# USER_CUSTOM_README\n`,
    'src/index.yml': `# USER_CUSTOM_FLOW_BUN\nmain:\n  steps:\n    - ok:\n        return: 1\n`,
  }, {
    command: 'project',
    args: ['--update'],
    outSubdir: '.',
    expectedRuntime: null,
    mustExist: ['fnet.yml', '.gitignore', 'readme.md', 'src/index.yml'],
    mustContain: {
      'fnet.yml': 'USER_CUSTOM_FNET_BUN',
      '.gitignore': 'USER_CUSTOM_GITIGNORE',
      'readme.md': 'USER_CUSTOM_README',
      'src/index.yml': 'USER_CUSTOM_FLOW_BUN',
    },
  });

  addSynth('exist-fnet-project-update-rust', 'fnet', {
    'fnet.yml': `# USER_CUSTOM_FNET_RUST\nname: exist-fl-rust\nflows: g::file://./src/index.yml\nfeatures:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    '.gitignore': `# USER_CUSTOM_GITIGNORE\ntarget\n`,
    'readme.md': `# USER_CUSTOM_README\n`,
    'src/index.yml': `# USER_CUSTOM_FLOW_RUST\nmain:\n  steps:\n    - ok:\n        return: 1\n`,
  }, {
    command: 'project',
    args: ['--update'],
    outSubdir: '.',
    expectedRuntime: null,
    extraEnv: { CARGO_BUILD_JOBS: '1' },
    mustExist: ['fnet.yml', '.gitignore', 'readme.md', 'src/index.yml'],
    mustContain: {
      'fnet.yml': 'USER_CUSTOM_FNET_RUST',
      '.gitignore': 'USER_CUSTOM_GITIGNORE',
      'readme.md': 'USER_CUSTOM_README',
      'src/index.yml': 'USER_CUSTOM_FLOW_RUST',
    },
  });

  addSynth('exist-fnode-create-nonempty', 'fnode', {
    'myproj/fnode.yml': `# PREEXISTING_FNODE_YML\nname: myproj\n`,
    'myproj/.gitignore': `# PREEXISTING_GITIGNORE\n`,
    'myproj/notes.txt': `# PREEXISTING_NOTE\n`,
  }, {
    command: 'create',
    args: ['--name', 'myproj', '--runtime', 'bun', '--no-build', '--no-git'],
    outSubdir: 'myproj',
    expectedRuntime: null,
    mustExist: ['fnode.yml', '.gitignore', 'notes.txt', 'fnet/targets.yaml'],
    mustContain: {
      'fnode.yml': 'PREEXISTING_FNODE_YML',
      '.gitignore': 'PREEXISTING_GITIGNORE',
      'notes.txt': 'PREEXISTING_NOTE',
    },
  });

  addSynth('exist-fnet-create-nonempty', 'fnet', {
    'myproj/fnet.yml': `# PREEXISTING_FNET_YML\nname: myproj\n`,
    'myproj/.gitignore': `# PREEXISTING_GITIGNORE\n`,
    'myproj/src/index.yml': `# PREEXISTING_FLOW\n`,
    'myproj/notes.txt': `# PREEXISTING_NOTE\n`,
  }, {
    command: 'create',
    args: ['--name', 'myproj', '--runtime', 'bun', '--no-build', '--no-git'],
    outSubdir: 'myproj',
    expectedRuntime: null,
    mustExist: ['fnet.yml', '.gitignore', 'src/index.yml', 'notes.txt'],
    mustContain: {
      'fnet.yml': 'PREEXISTING_FNET_YML',
      '.gitignore': 'PREEXISTING_GITIGNORE',
      'src/index.yml': 'PREEXISTING_FLOW',
      'notes.txt': 'PREEXISTING_NOTE',
    },
  });

  addSynth('exist-fnode-rebuild-workspace', 'fnode', {
    'fnode.yml': `name: exist-fn-re\nfeatures:\n  s::runtime.type: bun\n  app:\n    enabled: true\n  host: true\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    '.workspace/bun/src/app/index.js': `STALE_WORKSPACE_SENTINEL\n`,
    '.workspace/bun/src/app/index.html': `STALE_WORKSPACE_SENTINEL\n`,
    '.workspace/bun/src/host/index.js': `STALE_WORKSPACE_SENTINEL\n`,
  }, {
    command: 'build',
    args: ['--mode', 'file'],
    outSubdir: '.workspace',
    expectedRuntime: 'bun',
    mustExist: ['src/app/index.js', 'src/app/index.html', 'src/host/index.js'],
    mustNotContain: {
      'src/app/index.js': 'STALE_WORKSPACE_SENTINEL',
      'src/app/index.html': 'STALE_WORKSPACE_SENTINEL',
      'src/host/index.js': 'STALE_WORKSPACE_SENTINEL',
    },
  });

  addSynth('exist-fnet-rebuild-workspace', 'fnet', {
    'fnet.yml': `name: exist-fl-re\nfeatures:\n  s::runtime.type: bun\n  app:\n    enabled: true\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
    '.workspace/bun/src/app/index.js': `STALE_WORKSPACE_SENTINEL\n`,
    '.workspace/bun/src/app/index.html': `STALE_WORKSPACE_SENTINEL\n`,
  }, {
    command: 'build',
    args: ['--mode', 'file'],
    outSubdir: '.workspace',
    expectedRuntime: 'bun',
    mustExist: ['src/app/index.js', 'src/app/index.html'],
    mustNotContain: {
      'src/app/index.js': 'STALE_WORKSPACE_SENTINEL',
      'src/app/index.html': 'STALE_WORKSPACE_SENTINEL',
    },
  });

  addSynth('exist-deploy-docker-overwrite', 'fnode', {
    'fnode.yml': [
      `name: dk-over`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    params: ${JSON.stringify({ name: 'dk-over', template: 'docker', additional_template_dir: './extra-tpl' })}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    '.workspace/bun/.out/dk-over/Dockerfile': `STALE_DOCKERFILE_SENTINEL\n`,
    'extra-tpl/.extra-dot': `EXTRA_DOT\n`,
    'extra-tpl/static.txt': `EXTRA_STATIC\n`,
    'extra-tpl/root-part.njk': `FROM_ROOT_PART`,
    'extra-tpl/sub/custom.txt.njk': `custom={{ atom.doc.name }}:{% include "./root-part.njk" %}\n`,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    emptyDirs: ['extra-tpl/empty-sub'],
    mustExist: ['dk-over/Dockerfile', 'dk-over/build.sh', 'dk-over/.extra-dot', 'dk-over/static.txt', 'dk-over/sub/custom.txt'],
    mustExistDir: ['dk-over/empty-sub'],
    mustNotContain: {
      'dk-over/Dockerfile': 'STALE_DOCKERFILE_SENTINEL',
    },
    mustContain: {
      'dk-over/sub/custom.txt': 'custom=dk-over:FROM_ROOT_PART',
    },
  });

  // Regression: a user project holding its own `template/common/` directory + readme.md
  // must not shadow the CLI's `template/common/readme.md.njk`.
  addSynth('bn-shadow-template-common', 'fnode', {
    'fnode.yml': `name: bn-shadow-tc\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
    'readme.md': `# My Readme\n`,
    'template/common/x.txt': `user file\n`,
  }, { expectedRuntime: 'bun', mustExist: ['README.md', 'package.json'] });

  // Fixture exercising cli.node_options and non-true sourcemap (inline)
  addSynth('bn-cli-nodeopts-sourcemap', 'fnode', {
    'fnode.yml': `name: bn-nodeopts-sm\nfeatures:\n  s::runtime.type: bun\n  sourcemap: inline\n  app: false\n  cli:\n    enabled: true\n    node_options: "--smol"\n`,
    'src/index.js': NODE_INDEX_JS,
  }, {
    expectedRuntime: 'bun',
    mustExist: ['package.json', 'build.js'],
    mustContain: {
      'package.json': '--smol',
      'build.js': '"inline"',
    },
  });

  // --- Step 4b coverage fixtures (fargs without default, app icon:false/props/iife, react_app_state) ---
  addSynth('bf-fargs-nodefault', 'fnet', {
    'fnet.yml': `name: bf-fargs-nd\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    fargs:\n      enabled: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/default/input.args.js'] });

  addSynth('bf-app-esm-props-noicon', 'fnet', {
    'fnet.yml': `name: bf-app-esm-p\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app:\n    enabled: true\n    format: esm\n    icon: false\n    props:\n      hello: world\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html'] });

  addSynth('bf-app-iife-noprops', 'fnet', {
    'fnet.yml': `name: bf-app-iife\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app:\n    enabled: true\n    format: iife\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html'] });

  addSynth('bn-app-esm-props-noicon', 'fnode', {
    'fnode.yml': `name: bn-app-esm-p\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app:\n    enabled: true\n    format: esm\n    icon: false\n    props:\n      hello: world\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html'] });

  addSynth('bn-app-iife-noprops', 'fnode', {
    'fnode.yml': `name: bn-app-iife\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app:\n    enabled: true\n    format: iife\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.html'] });

  addSynth('bn-react-app-state', 'fnode', {
    'fnode.yml': `name: bn-ras\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app:\n    enabled: true\n  react_app_state_enabled: true\n`,
    'src/index.jsx': `import React from 'react';\nexport default function Comp() { return <div />; }\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/app/index.js'] });

  // --- Step 4c Rule 1 coverage fixtures (secrets+cli.extend, mcp v1 http serves with/without port) ---
  addSynth('bn-secrets-cli-extend', 'fnode', {
    'fnode.yml': `name: bn-sec-ext\nsecrets:\n  api_key:\n    description: Test secret\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n`,
    'src/index.js': NODE_INDEX_JS,
    'cli/index.js': `export default async function (input) { return input; }\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // --- #593 coverage fixtures (Bun secrets + websocket / MCP v2 subscriptions+resources+flow-tools) ---
  addSynth('bn-ws-secrets', 'fnode', {
    'fnode.yml': `name: bn-ws-sec\nsecrets:\n  api_key:\n    description: Test secret\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    websocket:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp2-sub-sec', 'fnet', {
    'fnet.yml': `name: bf-mcp2-sub-sec\nsecrets:\n  mp_tok:\n    description: Test secret\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 2\n`,
    'fnet/flows.yaml': `main:\n  tool:\n    description: Tool that changes resource\n  changes:\n    - "item://status"\n  steps:\n    - r:\n        return: "ok"\nstatus:\n  resource:\n    uri: item://status\n    description: Status resource\n    updates:\n      every: 5000\n  steps:\n    - r:\n        return: "ok"\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp1-http-serves-port', 'fnode', {
    'fnode.yml': `name: bn-mcp1-sp\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    port: 4123\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n    serves:\n      port_env: MY_PORT\n      host_env: MY_HOST\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp1-http-serves-noport', 'fnode', {
    'fnode.yml': `name: bn-mcp1-snp\nfeatures:\n  s::runtime.type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n    serves:\n      port_env: MY_PORT\n      host_env: MY_HOST\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // --- False coverage exception turned into fixture (engine.js.njk#1:F, project.format: umd) ---
  addSynth('bn-format-umd', 'fnode', {
    'fnode.yml': `name: bn-umd\nfeatures:\n  runtime:\n    type: bun\n  project:\n    format: umd\n  app: false\n  cli: false\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedExit: 1, mustContainStderr: ['features.project.format', 'umd', 'esm, cjs'] });

  // --- features.symlinks regression fixture (fnetai/cli#484 Step 3b) ---
  addSynth('bf-symlinks', 'fnet', {
    'fnet.yml': `name: bf-symlinks\nfeatures:\n  runtime:\n    type: bun\n  symlinks: true\n  app: false\n  cli: false\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
    'src/helper.js': `export const helper = true;\n`,
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  // --- keys a runtime does not take (capabilities.json) ---
  addSynth('bn-cli-a2a-ignored', 'fnode', {
    'fnode.yml': `name: bn-a2a-ign\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    a2a:\n      enabled: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, {
    expectedRuntime: 'bun',
    expectedExit: 0,
    mustExist: ['src/cli/index.js'],
    mustNotContain: { 'src/cli/index.js': "cliMode === 'a2a'" },
    mustContainStderr: ['features.cli.a2a has no effect on a node project'],
  });

  addSynth('rn-host-ignored', 'fnode', {
    'fnode.yml': `name: rn-host-ign\nfeatures:\n  runtime:\n    type: rust\n  host: true\n`,
    'src/lib.rs': NODE_INDEX_RS,
  }, { expectedExit: 1, mustContainStderr: ['features.host', 't::rust::s::features.host: false'] });

  addSynth('rn-app-ignored', 'fnode', {
    'fnode.yml': `name: rn-app-ign\nfeatures:\n  runtime:\n    type: rust\n  app: true\n`,
    'src/lib.rs': NODE_INDEX_RS,
  }, { expectedExit: 1, mustContainStderr: ['features.app', 't::rust::s::features.app: false'] });

  addSynth('rn-deploy-atom-refused', 'fnode', {
    'fnode.yml': [
      `name: rn-atom-ref`,
      `features:`,
      `  runtime:`,
      `    type: rust`,
      `targets:`,
      `  at:`,
      `    enabled: true`,
      `    type: atom`,
      `    dryRun: true`,
      '',
    ].join('\n'),
    'src/lib.rs': NODE_INDEX_RS,
  }, {
    command: 'deploy',
    args: [],
    expectedExit: 1,
    mustContainStderr: ['atom', 'rust'],
  });

  addSynth('rn-removed-node-feat', 'fnode', {
    'fnode.yml': `name: rn-rem-nf\nfeatures:\n  runtime:\n    type: rust\n  rollup: true\n`,
    'src/lib.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', expectedExit: 0 });

  addSynth('rn-copy-ignored', 'fnode', {
    'fnode.yml': `name: rn-copy-ign\nfeatures:\n  runtime:\n    type: rust\n  copy:\n    options:\n      targets:\n        - src: a.txt\n          dest: b.txt\n`,
    'src/lib.rs': NODE_INDEX_RS,
    'a.txt': `hello\n`,
  }, { expectedExit: 1, mustContainStderr: ['features.copy', 't::rust::s::features.copy: false'] });

  // --- Step 4d Commit 0: close all 12 Bun MCP OPTIONAL COMBO coverage exceptions ---
  addSynth('bf-mcp1-project-tool-ask', 'fnet', {
    'fnet.yml': `name: bf-m1-pta\noutput:\n  type: object\n  properties:\n    ok:\n      type: boolean\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: false\n    mcp:\n      enabled: true\n      sdk: 1\n      http: true\n      ws: true\n      tool:\n        name: proj_tool\n        title: Proj Title\n        description: Desc\n        output: true\n        annotations:\n          readOnlyHint: true\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - r:\n        receive:\n          message: enter_name\n          as: ans\n          ask:\n            of: person\n            say: Name?\n    - done:\n        return:\n          ok: true\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp1-extend-ask', 'fnet', {
    'fnet.yml': `name: bf-m1-ea\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    mcp:\n      enabled: true\n      sdk: 1\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - r:\n        receive:\n          message: enter_name\n          as: ans\n          ask:\n            of: person\n            say: Name?\n    - done:\n        return: ok\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp2-ws-noext', 'fnet', {
    'fnet.yml': `name: bf-m2-wsne\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: false\n    mcp:\n      enabled: true\n      sdk: 2\n      ws: true\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp2-extend-res-prompts', 'fnet', {
    'fnet.yml': `name: bf-m2-erp\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    extend: true\n    mcp:\n      enabled: true\n      sdk: 2\n`,
    'cli/index.js': `export default async function run(args, { Engine }) { return new Engine().run(args); }\n`,
    'fnet/flows.yaml': `main:\n  steps:\n    - d:\n        return: ok\nres_one:\n  resource:\n    uri: "demo://r"\n  steps:\n    - d:\n        return: ok\nprompt_one:\n  prompt-template: Minimal prompt\n  steps:\n    - d:\n        return: hello\n`,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp1-tool-output', 'fnode', {
    'fnode.yml': `name: bn-m1-out\noutput:\n  type: object\n  properties:\n    ok:\n      type: boolean\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n      tool:\n        output: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bn-mcp2-tool-output', 'fnode', {
    'fnode.yml': `name: bn-m2-out\noutput:\n  type: object\n  properties:\n    ok:\n      type: boolean\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 2\n      tool:\n        output: true\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // --- MCP v1 fixtures with no description at all (proving jsTemplateString(undefined) === jsTemplateString('')) ---
  addSynth('bn-mcp1-nodesc', 'fnode', {
    'fnode.yml': `name: bn-m1-nd\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n`,
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  addSynth('bf-mcp1-nodesc', 'fnet', {
    'fnet.yml': `name: bf-m1-nd\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      sdk: 1\n`,
    'fnet/flows.yaml': SIMPLE_FLOW_YAML,
  }, { expectedRuntime: 'bun', mustExist: ['src/cli/index.js'] });

  // --- Strict-undefined boundary fixtures (null YAML values, missing Rust heading, user Docker templates) ---
  addSynth('deploy-docker-null-values', 'fnode', {
    'fnode.yml': [
      `name: dk-null`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    config: dk-null`,
      `    params:`,
      `      name: dk-null`,
      `      template: aws`,
      `      env:`,
      `        P_ENV:`,
      `      args:`,
      `        P_ARG:`,
      `      scripts:`,
      `        start:`,
      `          -`,
      `          - echo pstart`,
      `        end:`,
      `          - echo pend`,
      `          -`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    '.fnet/dk-null.fnet': [
      `env:`,
      `  NPM_TOKEN:`,
      `  SET_VAR: ok`,
      `args:`,
      `  COMMIT:`,
      `  SET_ARG: val`,
      `scripts:`,
      `  start:`,
      `    - echo start`,
      `    -`,
      `  end:`,
      `    -`,
      `    - echo end`,
      '',
    ].join('\n'),
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    mustExist: ['dk-null/Dockerfile', 'dk-null/build.sh'],
    mustContain: {
      'dk-null/build.sh': [
        "--build-arg NPM_TOKEN=''",
        "--build-arg COMMIT=''",
        "--build-arg P_ENV=''",
        "--build-arg P_ARG=''",
      ],
    },
  });

  addSynth('bn-dep-null-version', 'fnode', {
    'fnode.yml': [
      `name: bn-dep-null-ver`,
      `dependencies:`,
      `  - package: fake-empty-ver`,
      `    version:`,
      `  - package: fake-dev-empty-ver`,
      `    version:`,
      `    dev: true`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, {
    expectedRuntime: 'bun',
    mustExist: ['package.json'],
    mustContain: {
      'package.json': ['"fake-empty-ver": ""', '"fake-dev-empty-ver": ""'],
    },
  });

  addSynth('rn-empty-readme-noname', 'fnode', {
    'fnode.yml': `features:\n  s::runtime.type: rust\n  app: false\n  cli: false\n`,
    'src/index.rs': NODE_INDEX_RS,
    'readme.md': ``,
  }, {
    expectedRuntime: 'rust',
    mustExist: ['Cargo.toml', 'README.md'],
    mustContain: { 'README.md': '# \n' },
  });

  addSynth('deploy-docker-user-template', 'fnode', {
    'fnode.yml': [
      `name: dk-user-tpl`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    params: {"name":"dk-user-tpl","template":"my-custom"}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    'template/deploy/to-docker/my-custom/Dockerfile.njk': `FROM alpine\n# {{ missing_user_var }}|{{ missing_user_var | safe }}\n`,
    'template/deploy/to-docker/my-custom/build.sh.njk': `#!/bin/bash\necho "{{ also_missing }}"\n`,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    mustExist: ['dk-user-tpl/Dockerfile', 'dk-user-tpl/build.sh', 'dk-user-tpl/.gitignore'],
    mustContain: { 'dk-user-tpl/Dockerfile': 'FROM alpine\n# |\n' },
  });

  addSynth('deploy-docker-user-gcloud', 'fnode', {
    'fnode.yml': [
      `name: dk-user-gcloud`,
      `features:`,
      `  runtime:`,
      `    type: bun`,
      `  app: false`,
      `  cli: false`,
      `targets:`,
      `  dk:`,
      `    enabled: true`,
      `    type: docker`,
      `    dryRun: true`,
      `    params: {"name":"dk-user-gcloud","template":"gcloud"}`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
    'template/deploy/to-docker/gcloud/Dockerfile.njk': `FROM alpine\n# {{ custom_opt }}\n`,
    'template/deploy/to-docker/gcloud/build.sh.njk': `#!/bin/bash\necho USER_GCLOUD_OK {{ custom_opt }}\n`,
  }, {
    command: 'deploy',
    args: [],
    outSubdir: '.workspace/.out',
    includeOut: true,
    normalizeUuid: true,
    expectedRuntime: null,
    expectedExit: 0,
    mustExist: ['dk-user-gcloud/Dockerfile', 'dk-user-gcloud/build.sh', 'dk-user-gcloud/.gitignore'],
    mustContain: { 'dk-user-gcloud/build.sh': 'USER_GCLOUD_OK' },
  });

  // --- #536: close last Rust node coverage gap (Cargo.toml.njk#4:F, cli.trim: false) ---
  addSynth('rn-cli-trim-false', 'fnode', {
    'fnode.yml': `name: rn-cli-trim-false\nfeatures:\n  s::runtime.type: rust\n  cli:\n    enabled: true\n    trim: false\n`,
    'src/index.rs': `pub fn default(_input: serde_json::Value) -> serde_json::Value { serde_json::json!({ "ok": true }) }\n`,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['Cargo.toml'] });

  // --- #536 Step (a): Bun flow block branch-coverage fixtures ---
  addSynth('bf-cov-536-calls', 'fnet', {
    'fnet.yml': [
      `name: bf-cov-536-calls`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: false`,
      `  print_module_final_next: true`,
      '',
    ].join('\n'),
    'src/helper.js': `export default function helper(x) { return { x, self: this }; }\n`,
    'fnet/flows.yaml': [
      `main:`,
      `  steps:`,
      `    - bin_noargs:`,
      `        call: bin:echo`,
      `    - pipe_noargs:`,
      `        pipeline: cat`,
      `    - pipe_dyn:`,
      `        pipeline: v::binName`,
      `    - ctx_with_args:`,
      `        call: src:helper`,
      `        context: "e::({ k: 1 })"`,
      `        args: [1]`,
      `    - ctx_no_args:`,
      `        call: src:helper`,
      `        context: "e::({ k: 2 })"`,
      `    - new_noargs:`,
      `        new: ""`,
      `        call: use:e::Date`,
      `    - new_standalone_empty:`,
      `        import: use:e::Date`,
      `        new: ""`,
      `    - call_use_plain:`,
      `        call: use:e::Date`,
      `    - call_new_no_method:`,
      `        import: use:e::Date`,
      `        call: ""`,
      `        new: [0]`,
      `    - mod_dyn:`,
      `        modules:`,
      `          - dyn_m:`,
      `              dynamic: true`,
      `              assign: { a: 1 }`,
      `        assign: { b: 1 }`,
      `    - ai_subflow:`,
      `        call: npm:@fnet/ai`,
      `        subtype: flow`,
      `        args: { prompt: hi }`,
      `    - done:`,
      `        return: ok`,
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('bf-cov-536-containers', 'fnet', {
    'fnet.yml': [
      `name: bf-cov-536-cont`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: false`,
      `  back: true`,
      '',
    ].join('\n'),
    'fnet/flows.yaml': [
      `main:`,
      `  features:`,
      `    back: true`,
      `  steps:`,
      `    - for_empty_own:`,
      `        for:`,
      `          in: [1]`,
      `          as: x`,
      `          steps:`,
      `            - off:`,
      `                enabled: false`,
      `                assign: { a: 1 }`,
      `    - retry_back_onretry:`,
      `        retry:`,
      `          attempts: 2`,
      `          delay: 10`,
      `          onRetry: "e::(0)"`,
      `        steps:`,
      `          - body:`,
      `              assign: { r: 1 }`,
      `    - retry_empty:`,
      `        retry: 2`,
      `        steps:`,
      `          - off:`,
      `              enabled: false`,
      `              assign: { a: 1 }`,
      `    - steps_empty:`,
      `        steps:`,
      `          - off:`,
      `              enabled: false`,
      `              assign: { a: 1 }`,
      `    - outer_ends:`,
      `        steps:`,
      `          - inner_ends:`,
      `              steps:`,
      `                - jump:`,
      `                    assign: { j: 1 }`,
      `              assign: { i: 1 }`,
      `        assign: { o: 1 }`,
      `    - sw_ret:`,
      `        switch:`,
      `          - condition: v::flag`,
      `            assign: { s: 1 }`,
      `          - default:`,
      `              assign: { s: 2 }`,
      `        return: 1`,
      `    - after_all:`,
      `        assign: { z: 1 }`,
      `    - sched_empty_last:`,
      `        schedule:`,
      `          cron: "* * * * *"`,
      `          enabled: false`,
      `        steps:`,
      `          - off:`,
      `              enabled: false`,
      `              assign: { a: 1 }`,
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  addSynth('bf-cov-536-form-noprops', 'fnet', {
    'fnet.yml': [
      `name: bf-cov-536-form`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: true`,
      `  cli: false`,
      `  form: true`,
      '',
    ].join('\n'),
    'src/myform.js': `export default function MyForm() { return null; }\n`,
    'fnet/flows.yaml': [
      `main:`,
      `  steps:`,
      `    - ask_plain:`,
      `        form: src:myform`,
      `    - done:`,
      `        return: ok`,
      '',
    ].join('\n'),
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/index.js'] });

  // Coverage fixtures for Flownet's own Bun schema validator + Ajv fallback (#612)
  addSynth('bn-cov-612-own-full', 'fnode', {
    'fnode.yml': [
      `name: bn-cov-612-own-full`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: true`,
      `input:`,
      `  type: object`,
      `  $defs:`,
      `    tag: { type: string, minLength: 1, maxLength: 8, pattern: "^[a-z]+$", format: email }`,
      `  minProperties: 1`,
      `  maxProperties: 10`,
      `  required: [a]`,
      `  dependentRequired:`,
      `    a: [b]`,
      `  allOf:`,
      `    - { not: true }`,
      `    - { not: { type: "null" } }`,
      `    - { anyOf: [{ const: { k: 1 } }, { enum: [1, 2] }] }`,
      `    - { oneOf: [{ type: number, multipleOf: 0.5 }, { type: integer }] }`,
      `    - { if: { type: object }, then: { required: [a] }, else: false }`,
      `  properties:`,
      `    a: { $ref: "#/$defs/tag", default: "ok" }`,
      `    b: { type: array, minItems: 1, maxItems: 5, uniqueItems: true, prefixItems: [{ type: string }], items: false, contains: { type: string } }`,
      `    bm: { type: array, contains: { type: number }, minContains: 0, maxContains: 2 }`,
      `    bmi: { type: array, contains: { type: number }, minContains: 3, maxContains: 1 }`,
      `    c: { type: object, additionalProperties: { type: string }, patternProperties: { "^x": { type: number } }, propertyNames: { minLength: 1 } }`,
      `    d: { type: array, items: { type: string } }`,
      `    e: { if: { type: object }, then: { required: [a] } }`,
      `    f: { if: { type: object }, else: { required: [a] } }`,
      `    n: { type: string, nullable: true, minLength: 1 }`,
      `    rx: { type: string, format: regex }`,
      `    la: { type: string, pattern: "(?=.*\\\\d)[a-z\\\\d]+" }`,
      `  dependentSchemas: { a: { required: [b] } }`,
      `  dependencies: { a: [c], d: { required: [a] } }`,
      `  additionalProperties: false`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/validate_input.js'] });

  addSynth('bn-cov-612-own-min', 'fnode', {
    'fnode.yml': [
      `name: bn-cov-612-own-min`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: true`,
      `input:`,
      `  type: string`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/validate_input.js'] });

  addSynth('bn-cov-612-lib-nofmt', 'fnode', {
    'fnode.yml': [
      `name: bn-cov-612-lib-nofmt`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: true`,
      `input:`,
      `  type: object`,
      `  unevaluatedProperties: false`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/validate_input.js'] });

  addSynth('bn-cov-612-lib-fmt', 'fnode', {
    'fnode.yml': [
      `name: bn-cov-612-lib-fmt`,
      `features:`,
      `  s::runtime.type: bun`,
      `  app: false`,
      `  cli: true`,
      `input:`,
      `  type: object`,
      `  unevaluatedProperties: false`,
      `  properties:`,
      `    d: { type: string, format: date }`,
      '',
    ].join('\n'),
    'src/index.js': NODE_INDEX_JS,
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/validate_input.js'] });

  // Coverage fixtures for Flownet's own Rust schema validator + jsonschema fallback (#612)
  addSynth('rn-cov-612-own-full', 'fnode', {
    'fnode.yml': [
      `name: rn-cov-612-own-full`,
      `features:`,
      `  s::runtime.type: rust`,
      `input:`,
      `  type: object`,
      `  $defs:`,
      `    tag: { $anchor: "tagA", type: string, minLength: 1, maxLength: 8, pattern: "^[a-z]+$", format: email }`,
      `  required: [a]`,
      `  minProperties: 1`,
      `  maxProperties: 10`,
      `  dependentRequired: { a: [b] }`,
      `  dependentSchemas: { a: { required: [b] } }`,
      `  dependencies: { a: [c], d: { required: [a] } }`,
      `  propertyNames: { minLength: 1 }`,
      `  properties:`,
      `    a: { $ref: "#tagA", default: "a@b.co" }`,
      `    b: { type: integer, minimum: 0, maximum: 9, exclusiveMinimum: -1, exclusiveMaximum: 10, multipleOf: 0.5, format: int32 }`,
      `    c: { type: "null", const: null }`,
      `    d: { enum: [x, { k: 1 }] }`,
      `    n: { type: string, nullable: true, minLength: 1 }`,
      `    rx: { type: string, format: regex }`,
      `    la: { type: string, pattern: "(?=.*\\\\d)[a-z\\\\d]+" }`,
      `    arr: { type: array, minItems: 0, maxItems: 5, prefixItems: [{ type: string }], items: { type: number }, contains: { type: number }, uniqueItems: true }`,
      `    arrm: { type: array, contains: { type: number }, minContains: 0, maxContains: 2 }`,
      `    arrm2: { type: array, contains: { type: number }, minContains: 2, maxContains: 3 }`,
      `    arrmi: { type: array, contains: { type: number }, minContains: 3, maxContains: 1 }`,
      `    tup: { type: array, prefixItems: [{ type: boolean }], items: false }`,
      `    m: { type: object, additionalProperties: { type: string }, patternProperties: { "^x": { type: number }, "(?=.*y)[a-z]+": { type: string } } }`,
      `  allOf:`,
      `    - { type: object, not: false }`,
      `    - { not: {} }`,
      `    - { anyOf: [{ type: object }, { not: { type: string } }] }`,
      `    - { oneOf: [{ type: object }, { type: "null" }] }`,
      `    - { if: { type: object }, then: { required: [a] } }`,
      `    - { if: { type: object }, else: { required: [a] } }`,
      `  additionalProperties: false`,
      '',
    ].join('\n'),
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/bin/cli.rs'] });

  addSynth('rn-cov-612-own-min', 'fnode', {
    'fnode.yml': [
      `name: rn-cov-612-own-min`,
      `features:`,
      `  s::runtime.type: rust`,
      `input:`,
      `  type: string`,
      '',
    ].join('\n'),
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/bin/cli.rs'] });

  addSynth('rn-cov-612-own-memo', 'fnode', {
    'fnode.yml': [
      `name: rn-cov-612-own-memo`,
      `features:`,
      `  s::runtime.type: rust`,
      `input:`,
      `  $defs:`,
      `    b1:`,
      `      type: object`,
      `      properties:`,
      `        op: { const: not }`,
      `        arg: { $ref: "#/$defs/e" }`,
      `        tag: { default: x }`,
      `        arr: { type: array, prefixItems: [{ type: string }], items: { type: number }, contains: { type: number } }`,
      `        m: { type: object, propertyNames: { minLength: 1 }, additionalProperties: { type: string }, patternProperties: { "^x": { type: number } }, dependentSchemas: { a: { type: object } } }`,
      `      allOf: [{ type: object }]`,
      `      anyOf: [{ type: object }, { not: { type: string } }]`,
      `      if: { type: object }`,
      `      then: { type: object }`,
      `      else: { type: object }`,
      `    b2: { type: object, properties: { op: { const: neg }, arg: { $ref: "#/$defs/e" } } }`,
      `    e:`,
      `      oneOf: [{ $ref: "#/$defs/b1" }, { $ref: "#/$defs/b2" }]`,
      `  $ref: "#/$defs/e"`,
      '',
    ].join('\n'),
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/bin/cli.rs'] });

  addSynth('bn-cov-612-own-memo', 'fnode', {
    'fnode.yml': [
      `name: bn-cov-612-own-memo`,
      `features:`,
      `  s::runtime.type: bun`,
      `input:`,
      `  $defs:`,
      `    b1:`,
      `      type: object`,
      `      properties:`,
      `        op: { const: not }`,
      `        arg: { $ref: "#/$defs/e" }`,
      `        tag: { default: x }`,
      `        arr: { type: array, prefixItems: [{ type: string }], items: { type: number }, contains: { type: number } }`,
      `        m: { type: object, propertyNames: { minLength: 1 }, additionalProperties: { type: string }, patternProperties: { "^x": { type: number } }, dependentSchemas: { a: { type: object } } }`,
      `      allOf: [{ type: object }]`,
      `      anyOf: [{ type: object }, { not: { type: string } }]`,
      `      if: { type: object }`,
      `      then: { type: object }`,
      `      else: { type: object }`,
      `    b2: { type: object, properties: { op: { const: neg }, arg: { $ref: "#/$defs/e" } } }`,
      `    e:`,
      `      oneOf: [{ $ref: "#/$defs/b1" }, { $ref: "#/$defs/b2" }]`,
      `  $ref: "#/$defs/e"`,
      '',
    ].join('\n'),
    'src/index.js': 'export default async function () { return true; }\n',
  }, { expectedRuntime: 'bun', expectedExit: 0, mustExist: ['src/default/validate_input.js'] });

  addSynth('rn-cov-612-lib', 'fnode', {
    'fnode.yml': [
      `name: rn-cov-612-lib`,
      `features:`,
      `  s::runtime.type: rust`,
      `input:`,
      `  type: object`,
      `  unevaluatedProperties: false`,
      '',
    ].join('\n'),
    'src/index.rs': NODE_INDEX_RS,
  }, { expectedRuntime: 'rust', expectedExit: 0, mustExist: ['src/bin/cli.rs'] });

  // --- 4. Optional real fnetai/* repos in ~/Desktop/flownet/ ---
  const realProjects = [
    { id: 'REAL:end-tree', abs: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'end-tree'), kind: 'fnode', tags: [] },
    { id: 'REAL:shell-flow', abs: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'shell-flow'), kind: 'fnode', tags: ['dev'] },
    { id: 'REAL:agent-board', abs: path.join(HOME, 'Desktop', 'flownet', 'fnet', 'agent-board'), kind: 'fnet', tags: [] },
    { id: 'REAL:lib-parse-imports-js', abs: path.join(HOME, 'Desktop', 'flownet', 'node', 'lib-parse-imports-js'), kind: 'fnode', tags: [] },
    { id: 'REAL:form-text', abs: path.join(HOME, 'Desktop', 'flownet', 'form', 'form-text'), kind: 'fnode', tags: ['dev'] },
    { id: 'REAL:form-choice', abs: path.join(HOME, 'Desktop', 'flownet', 'form', 'form-choice'), kind: 'fnode', tags: ['dev'] },
    { id: 'REAL:react-app', abs: path.join(HOME, 'Desktop', 'flownet', 'form', 'react-app'), kind: 'fnode', tags: ['dev'] },
  ];

  for (const p of realProjects) {
    if (skipReal || !fs.existsSync(p.abs)) {
      realStatus.push({ id: p.id, status: 'NOT RUN', path: p.abs });
      continue;
    }
    const args = ['--mode', 'file'];
    for (const tag of p.tags) args.push('--ftag', tag);
    fixtures.push({
      id: p.id,
      source: 'real',
      kind: p.kind,
      srcDirAbs: p.abs,
      command: 'build',
      args,
      outSubdir: '.workspace',
      expectedExit: 0,
      expectedRuntime: 'bun',
      mustExist: ['package.json'],
    });
    realStatus.push({ id: p.id, status: 'RUN', path: p.abs });
  }

  return { fixtures, realStatus };
}

function assertExpectations(fixture, result, files, outDir) {
  const errs = [];
  if (result.timedOut) {
    errs.push(`TIMEOUT after ${DEFAULT_TIMEOUT_MS}ms`);
  }
  if (result.signal) {
    errs.push(`SIGNAL ${result.signal}`);
  }
  if (result.spawnError) {
    errs.push(`SPAWN_ERROR ${result.spawnError}`);
  }
  if (fixture.expectedExit === 'nonzero') {
    if (result.exitCode === 0) errs.push(`expected non-zero exit, got 0`);
  } else if (result.exitCode !== fixture.expectedExit) {
    errs.push(`expected exit ${fixture.expectedExit}, got ${result.exitCode}`);
  }
  if (fixture.expectedRuntime === 'rust') {
    if (!files['Cargo.toml']) errs.push(`expected rust runtime (Cargo.toml missing)`);
    if (files['build.js']) errs.push(`expected rust runtime (unexpected build.js)`);
  } else if (fixture.expectedRuntime === 'bun') {
    if (files['Cargo.toml']) errs.push(`expected bun runtime (unexpected Cargo.toml)`);
    if (!files['package.json'] && fixture.command !== 'create') {
      errs.push(`expected bun runtime (package.json missing)`);
    }
  }
  for (const rel of fixture.mustExist || []) {
    if (!files[rel]) errs.push(`required output missing: ${rel}`);
  }
  for (const needle of fixture.mustContainStderr || []) {
    if (!String(result.stderr || '').includes(needle)) {
      errs.push(`stderr missing required text: ${JSON.stringify(needle)}`);
    }
  }
  for (const rel of fixture.mustExistDir || []) {
    const full = path.join(outDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) {
      errs.push(`required directory missing: ${rel}`);
    }
  }
  for (const [rel, expected] of Object.entries(fixture.mustContain || {})) {
    const full = path.join(outDir, rel);
    if (!fs.existsSync(full)) {
      errs.push(`mustContain file missing: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const needles = Array.isArray(expected) ? expected : [expected];
    for (const needle of needles) {
      if (!text.includes(needle)) {
        errs.push(`mustContain missing ${JSON.stringify(needle)} in ${rel}`);
      }
    }
  }
  for (const [rel, forbidden] of Object.entries(fixture.mustNotContain || {})) {
    const full = path.join(outDir, rel);
    if (!fs.existsSync(full)) {
      errs.push(`mustNotContain file missing: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const needles = Array.isArray(forbidden) ? forbidden : [forbidden];
    for (const needle of needles) {
      if (text.includes(needle)) {
        errs.push(`mustNotContain found ${JSON.stringify(needle)} in ${rel}`);
      }
    }
  }
  return errs;
}

async function runSuiteAgainstCli({ cliRoot, fixtures, workDir, concurrency, covDir = '', codeOnly = false, keepText = false }) {
  const fnodeCli = path.join(cliRoot, 'src', 'fnode-cli', 'index.js');
  const fnetCli = path.join(cliRoot, 'src', 'fnet-cli', 'index.js');
  fs.mkdirSync(workDir, { recursive: true });
  if (covDir) fs.mkdirSync(covDir, { recursive: true });

  const t0 = Date.now();
  const results = await runPool(fixtures, concurrency, async (fixture, idx) => {
    const safeName = `${String(idx).padStart(3, '0')}-${fixture.id.replace(/[^\w@.-]/g, '_')}`;
    const projDir = path.join(workDir, safeName);
    if (fixture.source === 'synth') {
      writeFiles(projDir, fixture.files);
      for (const rel of fixture.emptyDirs || []) {
        fs.mkdirSync(path.join(projDir, rel), { recursive: true });
      }
    } else if (fixture.source === 'repo') {
      const srcAbs = path.join(ROOT, fixture.srcDirRel);
      if (!fs.existsSync(srcAbs)) {
        throw new Error(`Missing required in-repo project in ${ROOT}: ${fixture.srcDirRel}`);
      }
      copyProjectClean(srcAbs, projDir, { keepDotFnet: true });
    } else if (fixture.source === 'real') {
      copyProjectClean(fixture.srcDirAbs, projDir, { keepDotFnet: false });
    }

    const cliEntry = fixture.kind === 'fnet' ? fnetCli : fnodeCli;
    const env = { ...process.env, NO_COLOR: '1', ...(fixture.extraEnv || {}) };
    if (covDir) {
      env.TPL_ROOT = path.join(cliRoot, 'template');
      env.TPL_USER_ROOT = projDir;
      env.TPL_OUT = path.join(covDir, `${idx}.hit`);
    }

    const res = await runCommandAsync(process.execPath, [cliEntry, fixture.command, ...fixture.args], {
      cwd: projDir,
      env,
    });
    const resolveOutDir = (baseDir, outSubdir) => {
      if (outSubdir === '.workspace' || outSubdir === '.workspace/.out') {
        const suffix = outSubdir === '.workspace/.out' ? ['.out'] : [];
        for (const rt of ['bun', 'rust']) {
          const nested = path.join(baseDir, '.workspace', rt, ...suffix);
          if (fs.existsSync(nested)) return nested;
        }
      }
      return path.join(baseDir, outSubdir);
    };
    const outDir = resolveOutDir(projDir, fixture.outSubdir);
    const files = snapshotDir(outDir, {
      includeOut: fixture.includeOut,
      normalizeUuid: fixture.normalizeUuid,
      codeOnly,
      keepText,
    });
    const replacers = [
      [projDir, '<PROJ>'],
      [workDir, '<WORK>'],
      [cliRoot, '<CLI_ROOT>'],
    ];
    const expectationErrors = assertExpectations(fixture, res, files, outDir);
    return {
      id: fixture.id,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      stdout: normalizeText(res.stdout, replacers),
      stderr: normalizeText(res.stderr, replacers),
      files,
      expectationErrors,
    };
  });

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  return { results, elapsedSec };
}

function firstLineDiff(a, b) {
  const al = String(a || "").split("\n");
  const bl = String(b || "").split("\n");
  const n = Math.max(al.length, bl.length);
  for (let i = 0; i < n; i++) {
    if (al[i] !== bl[i]) return `line ${i + 1}: ${JSON.stringify(al[i] ?? "<EOF>")} -> ${JSON.stringify(bl[i] ?? "<EOF>")}`;
  }
  return "diff";
}

function compareSuites(baseResults, headResults, { codeOnly = false } = {}) {
  const bMap = new Map(baseResults.map((f) => [f.id, f]));
  const hMap = new Map(headResults.map((f) => [f.id, f]));
  const diffs = [];
  const entries = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  const push = (fixture, kind, rel, delta, line) => {
    diffs.push(line);
    entries.push({ fixture, kind, rel, delta, line });
  };

  for (const [id, bf] of bMap) {
    if (!hMap.has(id)) {
      removed++;
      push(id, 'MISSING_FIXTURE', id, '', `MISSING fixture ${id}`);
      continue;
    }
    const hf = hMap.get(id);
    if (bf.exitCode !== hf.exitCode) {
      changed++;
      push(id, 'EXIT', 'exitCode', `${bf.exitCode}->${hf.exitCode}`, `${id}: exitCode ${bf.exitCode} -> ${hf.exitCode}`);
    }
    if (bf.stdout !== hf.stdout) {
      changed++;
      push(id, 'STDOUT', 'stdout', '', `${id}: stdout changed (${firstLineDiff(bf.stdout, hf.stdout)})`);
    }
    if (bf.stderr !== hf.stderr) {
      changed++;
      push(id, 'STDERR', 'stderr', '', `${id}: stderr changed (${firstLineDiff(bf.stderr, hf.stderr)})`);
    }
    const allPaths = new Set([...Object.keys(bf.files), ...Object.keys(hf.files)]);
    for (const rel of [...allPaths].sort()) {
      const bFile = bf.files[rel];
      const hFile = hf.files[rel];
      if (!bFile) {
        added++;
        push(id, 'ADDED', rel, `+${hFile.bytes}B`, `${id}: ADDED ${rel} (${hFile.bytes}B)`);
      } else if (!hFile) {
        removed++;
        push(id, 'REMOVED', rel, `-${bFile.bytes}B`, `${id}: REMOVED ${rel} (${bFile.bytes}B)`);
      } else if (codeOnly ? bFile.codeSha256 !== hFile.codeSha256 : (bFile.bytes !== hFile.bytes || bFile.sha256 !== hFile.sha256)) {
        const diffBytes = hFile.bytes - bFile.bytes;
        const delta = `${diffBytes >= 0 ? '+' : ''}${diffBytes}B`;
        changed++;
        push(id, 'CHANGED', rel, delta, `${id}: CHANGED ${rel} (${bFile.bytes}B -> ${hFile.bytes}B)`);
      }
    }
  }
  for (const id of hMap.keys()) {
    if (!bMap.has(id)) {
      added++;
      push(id, 'NEW_FIXTURE', id, '', `NEW fixture ${id}`);
    }
  }
  return { added, removed, changed, diffs, entries };
}

function formatGroupedDiffs(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = `${e.kind}\0${e.rel}\0${e.delta}`;
    let g = groups.get(key);
    if (!g) {
      g = { kind: e.kind, rel: e.rel, delta: e.delta, fixtures: new Set(), example: e.fixture };
      groups.set(key, g);
    }
    g.fixtures.add(e.fixture);
  }
  const sorted = [...groups.values()].sort((a, b) => {
    if (b.fixtures.size !== a.fixtures.size) return b.fixtures.size - a.fixtures.size;
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    if (a.rel !== b.rel) return a.rel.localeCompare(b.rel);
    return a.delta.localeCompare(b.delta);
  });
  return sorted.map(
    (g) => `  ${g.fixtures.size}x  ${g.kind} ${g.rel}${g.delta ? ` ${g.delta}` : ''}  (e.g. ${g.example})`
  );
}

/**
 * Check whether `headLine` equals `baseLine` modulo strictly allowed nested-workspace shifts:
 * - inserting exactly ONE `../` into an existing `../` or `..` path run
 * - expanding `.workspace` to `.workspace/<runtime>` (bun or rust)
 * - regenerated `debugId` UUID in minified bundles / source maps
 */
function isDepthOnlyLinePair(baseLine, headLine) {
  if (baseLine === headLine) return true;
  const normDebug = (s) => s
    .replace(/"debugId"\s*:\s*"[0-9a-fA-F-]{8,}"/g, '"debugId":"<DEBUG_ID>"')
    .replace(/\/\/#\s*debugId=[0-9a-fA-F-]{8,}/g, '//# debugId=<DEBUG_ID>');
  const a = normDebug(baseLine);
  const b = normDebug(headLine);
  if (a === b) return true;

  // Walk both strings together, allowing at most one depth insertion per `../` run in `b`.
  let i = 0;
  let j = 0;
  let insertedInRun = false;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      if (a[i] !== '.' && a[i] !== '/') insertedInRun = false;
      i++;
      j++;
      continue;
    }
    // Allowed: `.workspace` -> `.workspace/bun` or `.workspace/rust`
    if (a.slice(Math.max(0, i - 10), i) === '.workspace') {
      const m = /^\/(?:bun|rust)(?=$|\/|["'`\s,);\]}])/.exec(b.slice(j));
      if (m) {
        j += m[0].length;
        continue;
      }
    }
    if (a.slice(Math.max(0, i - 11), i) === '.workspace/') {
      const m = /^(?:bun|rust)\//.exec(b.slice(j));
      if (m) {
        j += m[0].length;
        continue;
      }
    }
    if (!insertedInRun) {
      // Case 1: `base` matched preceding `../` and `head` has one extra `../` right after.
      if (i >= 3 && a.slice(i - 3, i) === '../' && b.startsWith('../', j)) {
        insertedInRun = true;
        j += 3;
        continue;
      }
      // Case 2: `base` has `..` and `head` has `../..` (first `..` matched before diverging at end vs `/..`).
      if (i >= 2 && a.slice(i - 2, i) === '..' && b.startsWith('/..', j) && (a[i] === undefined || /["'`\s,);\]}]/.test(a[i]))) {
        insertedInRun = true;
        j += 3;
        continue;
      }
      // Case 3: `head` inserts `../` immediately before `..` at the start of a run.
      if (b.startsWith('../', j) && (b.startsWith('../../', j) || b.startsWith('../..', j))) {
        insertedInRun = true;
        j += 3;
        continue;
      }
    }
    return false;
  }
  return i === a.length && j === b.length;
}

function checkDepthOnly(baseResults, headResults) {
  const bMap = new Map(baseResults.map((f) => [f.id, f]));
  const hMap = new Map(headResults.map((f) => [f.id, f]));
  const unexpected = [];
  const uniquePairs = new Set();
  let changedFiles = 0;

  for (const [id, bf] of bMap) {
    if (!hMap.has(id)) {
      unexpected.push(`${id}: MISSING fixture`);
      continue;
    }
    const hf = hMap.get(id);
    if (bf.exitCode !== hf.exitCode) {
      unexpected.push(`${id}: exitCode ${bf.exitCode} -> ${hf.exitCode}`);
    }
    const allPaths = new Set([...Object.keys(bf.files), ...Object.keys(hf.files)]);
    for (const rel of [...allPaths].sort()) {
      const bFile = bf.files[rel];
      const hFile = hf.files[rel];
      if (!bFile) {
        unexpected.push(`${id}: ADDED ${rel}`);
        continue;
      }
      if (!hFile) {
        unexpected.push(`${id}: REMOVED ${rel}`);
        continue;
      }
      if (bFile.bytes === hFile.bytes && bFile.sha256 === hFile.sha256) continue;
      changedFiles++;
      if (typeof bFile.text !== 'string' || typeof hFile.text !== 'string') {
        unexpected.push(`${id}: BINARY diff in ${rel} (${bFile.bytes}B -> ${hFile.bytes}B)`);
        continue;
      }
      const bLines = bFile.text.split('\n');
      const hLines = hFile.text.split('\n');
      if (bLines.length !== hLines.length) {
        unexpected.push(`${id}: ${rel} line count changed (${bLines.length} -> ${hLines.length})`);
        continue;
      }
      for (let ln = 0; ln < bLines.length; ln++) {
        if (bLines[ln] === hLines[ln]) continue;
        uniquePairs.add(`${bLines[ln]}\0${hLines[ln]}`);
        if (!isDepthOnlyLinePair(bLines[ln], hLines[ln])) {
          unexpected.push(`${id}: ${rel}:${ln + 1}: ${JSON.stringify(bLines[ln])} -> ${JSON.stringify(hLines[ln])}`);
        }
      }
    }
  }
  for (const id of hMap.keys()) {
    if (!bMap.has(id)) unexpected.push(`${id}: NEW fixture`);
  }
  return { changedFiles, uniquePairs: uniquePairs.size, unexpected };
}

function writeFullDiffFile(sections, writeDiffPath) {
  const nonEmpty = sections.filter((s) => s.diffs.length > 0);
  if (nonEmpty.length === 0) return null;
  const outPath = writeDiffPath || path.join(os.tmpdir(), `fnet-tpl-diff-${Date.now()}-${process.pid}.txt`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const body = nonEmpty
    .map((s) => `=== ${s.label} (${s.diffs.length} entries) ===\n${s.diffs.join('\n')}\n`)
    .join('\n');
  fs.writeFileSync(outPath, body, 'utf8');
  return outPath;
}

function createCovClone(tmpRoot) {
  const cloneRoot = path.join(tmpRoot, 'cov-cli');
  fs.mkdirSync(cloneRoot, { recursive: true });
  for (const item of ['package.json', 'src', 'template', 'fnet-reference', 'fnode-reference', 'conformance', 'test']) {
    const src = path.join(ROOT, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(cloneRoot, item), { recursive: true });
  }
  // Symlink every node_modules entry EXCEPT nunjucks, which we copy and patch for coverage.
  const srcNm = path.join(ROOT, 'node_modules');
  const dstNm = path.join(cloneRoot, 'node_modules');
  fs.mkdirSync(dstNm, { recursive: true });
  for (const entry of fs.readdirSync(srcNm)) {
    const src = path.join(srcNm, entry);
    const dst = path.join(dstNm, entry);
    if (entry === 'nunjucks') {
      fs.cpSync(src, dst, { recursive: true });
    } else {
      fs.symlinkSync(src, dst);
    }
  }

  // Patch nunjucks/src/compiler.js inside clone ONLY
  const compilerPath = path.join(dstNm, 'nunjucks', 'src', 'compiler.js');
  let compilerSrc = fs.readFileSync(compilerPath, 'utf8');
  const sig = 'compile: function compile(src, asyncFilters, extensions, name, opts) {';
  if (!compilerSrc.includes(sig)) throw new Error('Unexpected nunjucks compiler.js signature');
  compilerSrc = compilerSrc.replace(
    sig,
    `${sig}\n    src = require(${JSON.stringify(MARKER_PATH)})(src, name);`
  );
  fs.writeFileSync(compilerPath, compilerSrc, 'utf8');

  // Register __cov in nunjucks/src/globals.js inside clone ONLY
  const globalsPath = path.join(dstNm, 'nunjucks', 'src', 'globals.js');
  let globalsSrc = fs.readFileSync(globalsPath, 'utf8');
  const joinerAnchor = 'joiner: function joiner(sep) {';
  if (!globalsSrc.includes(joinerAnchor)) throw new Error('Unexpected nunjucks globals.js signature');
  globalsSrc = globalsSrc.replace(
    joinerAnchor,
    `__cov: function __cov(id) { return typeof globalThis.__cov === 'function' ? globalThis.__cov(id) : ''; },\n    ${joinerAnchor}`
  );
  fs.writeFileSync(globalsPath, globalsSrc, 'utf8');

  return cloneRoot;
}

function summarizeCoverage({ cliRoot, covDir, writeMiss, initExceptions }) {
  const mark = require(MARKER_PATH);
  const tplRoot = path.join(cliRoot, 'template');
  const hit = new Set();
  const unmatched = [];

  for (const name of fs.readdirSync(covDir)) {
    const full = path.join(covDir, name);
    if (name.endsWith('.hit')) {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        if (!line) continue;
        const hashIdx = line.lastIndexOf('#');
        if (hashIdx === -1) continue;
        const filesPart = line.slice(0, hashIdx);
        const keyPart = line.slice(hashIdx);
        for (const f of filesPart.split('|')) {
          hit.add(f + keyPart);
        }
      }
    } else if (name.endsWith('.unmatched')) {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        if (line.trim()) unmatched.push(line.trim());
      }
    }
  }

  const allNjk = mark.walkFiles(tplRoot).filter((f) => f.endsWith('.njk'));
  const byGroup = {};
  const missed = []; // { id, loc, tag, kind }
  const filesNeverRendered = [];
  const validIds = new Set();
  let totalPts = 0;
  let hitPts = 0;

  for (const full of allNjk) {
    const rel = path.relative(tplRoot, full).split(path.sep).join('/');
    const src = fs.readFileSync(full, 'utf8');
    const { points } = mark.analyze(src);
    const opened = [...hit].some((k) => k.startsWith(`${rel}#`));
    if (!opened) filesNeverRendered.push(`${rel} (${points.length})`);
    const group = rel.split('/').slice(0, 3).join('/');
    byGroup[group] = byGroup[group] || { hit: 0, total: 0 };

    for (const p of points) {
      const id = `${rel}#${p.key}`;
      validIds.add(id);
      totalPts++;
      byGroup[group].total++;
      if (hit.has(id)) {
        hitPts++;
        byGroup[group].hit++;
      } else {
        missed.push({ id, rel, line: p.line, kind: p.kind, tag: p.tag });
      }
    }
  }

  console.log(
    `COVERAGE: templates ${allNjk.length - filesNeverRendered.length}/${allNjk.length} rendered ` +
    `(${filesNeverRendered.length} never), branches ${hitPts}/${totalPts} (${((100 * hitPts) / totalPts).toFixed(1)}%), ` +
    `unmatched ${unmatched.length}`
  );
  console.table(
    Object.fromEntries(
      Object.entries(byGroup)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, { hit: v.hit, total: v.total, miss: v.total - v.hit }])
    )
  );

  if (writeMiss) {
    fs.mkdirSync(writeMiss, { recursive: true });
    fs.writeFileSync(
      path.join(writeMiss, 'miss.txt'),
      missed.map((m) => `${m.id} ${m.rel}:${m.line} ${m.tag}`).join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(writeMiss, 'files-miss.txt'),
      filesNeverRendered.join('\n') + '\n',
      'utf8'
    );
  }

  if (initExceptions) {
    const obj = {};
    for (const m of missed) obj[m.id] = `TODO: reason (${m.rel}:${m.line} ${m.tag})`;
    console.log(JSON.stringify(obj, null, 2));
  }

  const exceptions = fs.existsSync(EXCEPTIONS_PATH)
    ? JSON.parse(fs.readFileSync(EXCEPTIONS_PATH, 'utf8'))
    : {};
  const missedSet = new Set(missed.map((m) => m.id));
  const unlisted = missed.filter((m) => !exceptions[m.id] || !String(exceptions[m.id]).trim());
  const stale = Object.keys(exceptions).filter((id) => !missedSet.has(id));

  return {
    totalTemplates: allNjk.length,
    neverRendered: filesNeverRendered,
    hitPts,
    totalPts,
    unmatched: unmatched.length,
    missed,
    unlisted,
    stale,
  };
}

function reportRealStatus(realStatus) {
  const ran = realStatus.filter((r) => r.status === 'RUN').map((r) => r.id.replace('REAL:', ''));
  const skipped = realStatus.filter((r) => r.status !== 'RUN').map((r) => r.id.replace('REAL:', ''));
  console.log(`REAL PROJECTS: RUN [${ran.join(', ') || 'none'}] | NOT RUN [${skipped.join(', ') || 'none'}]`);
}

function reportExpectationErrors(label, results) {
  const bad = results.filter((r) => r.expectationErrors.length > 0);
  if (bad.length > 0) {
    console.error(`[${label}] ${bad.length} fixture expectation failure(s):`);
    for (const r of bad.slice(0, 40)) {
      console.error(`  ${r.id}: ${r.expectationErrors.join('; ')}`);
    }
    if (bad.length > 40) console.error(`  ... (${bad.length - 40} more)`);
    return true;
  }
  return false;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { fixtures, realStatus } = buildFixtures({ skipReal: opts.skipReal });
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-tpl-harness-')));
  let baseWorktree = '';
  let failed = false;

  try {
    console.log(`Fixtures: ${fixtures.length} (concurrency=${opts.concurrency})`);
    reportRealStatus(realStatus);

    if (opts.coverage) {
      const cloneRoot = createCovClone(tmpRoot);
      const covDir = path.join(tmpRoot, 'cov-hits');
      const { results, elapsedSec } = await runSuiteAgainstCli({
        cliRoot: cloneRoot,
        fixtures,
        workDir: path.join(tmpRoot, 'cov-work'),
        concurrency: opts.concurrency,
        covDir,
      });
      console.log(`Coverage run finished in ${elapsedSec}s`);
      if (reportExpectationErrors('coverage', results)) failed = true;
      const cov = summarizeCoverage({
        cliRoot: cloneRoot,
        covDir,
        writeMiss: opts.writeMiss,
        initExceptions: opts.initExceptions,
      });
      if (cov.unmatched > 0) {
        console.error(`COVERAGE FAIL: ${cov.unmatched} unmatched template compile(s)`);
        failed = true;
      }
      if (cov.unlisted.length > 0) {
        console.error(`COVERAGE FAIL: ${cov.unlisted.length} unlisted missed branch(es)`);
        for (const m of cov.unlisted.slice(0, 40)) {
          console.error(`  ${m.id} (${m.rel}:${m.line}) ${m.tag}`);
        }
        if (cov.unlisted.length > 40) console.error(`  ... (${cov.unlisted.length - 40} more)`);
        failed = true;
      }
      if (cov.stale.length > 0) {
        console.error(`COVERAGE FAIL: ${cov.stale.length} stale exception(s)`);
        for (const id of cov.stale.slice(0, 40)) console.error(`  ${id}`);
        failed = true;
      }
      if (cov.unlisted.length === 0 && cov.stale.length === 0 && cov.unmatched === 0) {
        console.log('COVERAGE_OK: 0 unlisted missed branches, 0 stale exceptions.');
      }
    }

    if (opts.base || opts.baseDir) {
      let baseRoot;
      let baseLabel;
      if (opts.baseDir) {
        baseRoot = opts.baseDir;
        baseLabel = opts.baseDir;
      } else {
        baseWorktree = path.join(tmpRoot, 'base-cli');
        execFileSync('git', ['worktree', 'add', '--detach', baseWorktree, opts.base], {
          cwd: ROOT,
          stdio: 'inherit',
        });
        fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(baseWorktree, 'node_modules'));
        baseRoot = baseWorktree;
        baseLabel = opts.base;
      }

      const [baseRun, headRun] = await Promise.all([
        runSuiteAgainstCli({
          cliRoot: baseRoot,
          fixtures,
          workDir: path.join(tmpRoot, 'base-work'),
          concurrency: Math.max(1, Math.floor(opts.concurrency / 2)),
          codeOnly: opts.codeOnly,
          keepText: opts.expectDepth,
        }),
        runSuiteAgainstCli({
          cliRoot: ROOT,
          fixtures,
          workDir: path.join(tmpRoot, 'head-work'),
          concurrency: Math.max(1, Math.ceil(opts.concurrency / 2)),
          codeOnly: opts.codeOnly,
          keepText: opts.expectDepth,
        }),
      ]);

      console.log(`Two-checkout run: base=${baseLabel} (${baseRun.elapsedSec}s), head=WORKTREE (${headRun.elapsedSec}s)`);
      if (reportExpectationErrors(`base:${baseLabel}`, baseRun.results) && !opts.noFailOnDiff) failed = true;
      if (reportExpectationErrors('head', headRun.results)) failed = true;

      const totalFiles = headRun.results.reduce((s, f) => s + Object.keys(f.files).length, 0);
      if (opts.expectDepth) {
        const depth = checkDepthOnly(baseRun.results, headRun.results);
        console.log(`Fixtures: ${headRun.results.length}, Files: ${totalFiles}`);
        if (depth.unexpected.length > 0) {
          console.error(`DEPTH_ONLY FAIL: ${depth.unexpected.length} non-depth diff(s) across ${depth.changedFiles} changed file(s):`);
          for (const line of depth.unexpected.slice(0, 40)) console.error(`  ${line}`);
          if (depth.unexpected.length > 40) console.error(`  ... (${depth.unexpected.length - 40} more)`);
          const diffFile = writeFullDiffFile([{ label: 'DEPTH_UNEXPECTED', diffs: depth.unexpected }], opts.writeDiff);
          if (diffFile) console.log(`Full unexpected diff list: ${diffFile}`);
          if (!opts.noFailOnDiff) failed = true;
        } else {
          console.log(`DEPTH_ONLY_OK: ${depth.changedFiles} changed files (${depth.uniquePairs} unique line pairs), 0 unexpected file diffs.`);
        }
      } else if (opts.codeOnly) {
        const byteCmp = compareSuites(baseRun.results, headRun.results, { codeOnly: false });
        const codeCmp = compareSuites(baseRun.results, headRun.results, { codeOnly: true });
        const countUnparsed = (results) =>
          results.reduce((s, f) => s + Object.values(f.files).filter((x) => x.unparsed).length, 0);
        const baseUnparsed = countUnparsed(baseRun.results);
        const headUnparsed = countUnparsed(headRun.results);
        console.log(`Fixtures: ${headRun.results.length}, Files: ${totalFiles}`);
        console.log(`BYTES: Added: ${byteCmp.added}, Removed: ${byteCmp.removed}, Changed: ${byteCmp.changed}`);
        if (byteCmp.diffs.length > 0) {
          const groups = formatGroupedDiffs(byteCmp.entries);
          console.log(`BYTES groups (${groups.length}, most frequent first):`);
          for (const line of groups) console.log(line);
        }
        console.log(`CODE_ONLY: Added: ${codeCmp.added}, Removed: ${codeCmp.removed}, Changed: ${codeCmp.changed}`);
        console.log(`Code-only unparsed JS files: ${baseUnparsed}/${headUnparsed}`);
        if (codeCmp.diffs.length > 0) {
          const groups = formatGroupedDiffs(codeCmp.entries);
          console.error(`CODE_ONLY groups (${groups.length}, most frequent first):`);
          for (const line of groups) console.error(line);
          if (!opts.noFailOnDiff) failed = true;
        } else {
          console.log('CODE_ONLY: ZERO_DIFF (exact match on transpiled JS, non-JS files, exitCode, stdout, and stderr).');
        }
        const diffFile = writeFullDiffFile(
          [
            { label: 'BYTES', diffs: byteCmp.diffs },
            { label: 'CODE_ONLY', diffs: codeCmp.diffs },
          ],
          opts.writeDiff
        );
        if (diffFile) {
          console.log(`Full diff list (${byteCmp.diffs.length} byte / ${codeCmp.diffs.length} code-only entries): ${diffFile}`);
        }
      } else {
        const cmp = compareSuites(baseRun.results, headRun.results);
        console.log(`Fixtures: ${headRun.results.length}, Files: ${totalFiles}, Added: ${cmp.added}, Removed: ${cmp.removed}, Changed: ${cmp.changed}`);
        if (cmp.diffs.length > 0) {
          const groups = formatGroupedDiffs(cmp.entries);
          console.error(`Diff groups (${groups.length}, most frequent first):`);
          for (const line of groups) console.error(line);
          const diffFile = writeFullDiffFile([{ label: 'BYTES', diffs: cmp.diffs }], opts.writeDiff);
          if (diffFile) console.log(`Full diff list (${cmp.diffs.length} entries): ${diffFile}`);
          if (!opts.noFailOnDiff) failed = true;
        } else {
          console.log('ZERO_DIFF: exact match on files, exitCode, stdout, and stderr.');
        }
      }
    }

    if (failed) process.exitCode = 1;
  } finally {
    if (baseWorktree) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', baseWorktree], { cwd: ROOT, stdio: 'ignore' });
      } catch {}
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
