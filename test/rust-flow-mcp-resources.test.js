import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

// Removing a Cargo target folder on a Windows runner can take longer than a hook's default
// time; a cleanup that is cut short fails a test that passed (seen on #488).
const CLEANUP_TIMEOUT_MS = 180_000;

const IS_WIN = process.platform === 'win32';
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-mcp-res-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeChildEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  return {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    ...extra,
  };
}

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function buildRustFlow(name, flowsYaml, { extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-mcpres-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const env = makeChildEnv({ CARGO_TARGET_DIR: SHARED_CARGO_TARGET });
  const gen = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'file', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    throw new Error(`rust fnet build --mode file failed (${name}):\n${gen.stdout}\n${gen.stderr}`);
  }

  const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', name], {
    cwd: path.join(dir, '.workspace', 'rust'),
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  if (cargo.status !== 0) {
    throw new Error(`cargo build failed (${name}):\n${cargo.stdout}\n${cargo.stderr}`);
  }

  const warnings = [];
  for (const line of (cargo.stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings).toEqual([]);

  const ext = process.platform === 'win32' ? '.exe' : '';
  return { dir, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${ext}`) };
}

function buildBunFlow(name, flowsYaml, { extraFeatures = '', extraArgs = [] } = {}) {
  const dir = makeTempDir(`fnet-mcpres-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');

  const build = spawnSync(process.execPath, [CLI_ENTRY, 'build', '--mode', 'build', ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bun fnet build failed (${name}):\n${build.stdout}\n${build.stderr}`);
  }
  return { dir, entry: path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js') };
}

function startMcpStdio(rt, built, { cwd = built.dir } = {}) {
  const cmd = rt === 'rust' ? built.binPath : process.execPath;
  const argv = rt === 'rust'
    ? ['--cli-mode', 'mcp', '--mcp-transport', 'stdio']
    : [built.entry, '--cli-mode', 'mcp', '--mcp-transport', 'stdio'];
  const proc = spawn(cmd, argv, { cwd, env: makeChildEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const queue = [];
  const waiters = [];
  const stderrChunks = [];
  proc.stderr.on('data', (c) => stderrChunks.push(c));
  proc.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (waiters.length > 0) {
        const w = waiters.shift();
        w(parsed);
      } else {
        queue.push(parsed);
      }
    }
  });

  const nextMsg = (timeoutMs = 10_000) => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for MCP message (${rt}). stderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`));
      }, timeoutMs);
      const onMsg = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  const send = (obj) => {
    proc.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  const request = async (id, method, params = {}) => {
    send({ jsonrpc: '2.0', id, method, params });
    const notifications = [];
    while (true) {
      const msg = await nextMsg();
      if (msg.id === id) return { response: msg, notifications };
      notifications.push(msg);
    }
  };

  const close = async () => {
    try { proc.stdin.end(); } catch {}
    const done = new Promise((r) => proc.once('close', r));
    await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
      await done;
    }
  };

  return { send, request, nextMsg, close, proc };
}

describe('Rust flow MCP resources, templates, completions, changes, and updates (#460 Step 2)', () => {
  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }, CLEANUP_TIMEOUT_MS);

  test('Bun and Rust twins match on resources/list, templates, read, percent-decoding, completions, changes, subscriptions, and BPMN', async () => {
    const flowsYaml = `main:
  steps:
    - hello:
        return: "counter"

place_order:
  tool: Places an order.
  changes:
    - "cafe://orders/{id}"
    - cafe://menu
  params:
    - id: ""
    - drink: ""
  steps:
    - place:
        return:
          id: v::id
          drink: v::drink
          state: placed

menu:
  tool: The menu, with prices.
  resource:
    uri: cafe://menu
    title: The menu
    description: The drinks of the counter.
  steps:
    - list:
        return:
          latte: 4.5
          tea: 3

about:
  resource:
    uri: cafe://about
    description: About the counter.
    mimeType: text/markdown
  steps:
    - write:
        return: "# Cafe Counter"

order:
  resource:
    uri: "cafe://orders/{id}"
    title: An order
    description: The state of an order.
    list: open_orders
    complete:
      id: order_ids
  params:
    - id: ""
  steps:
    - find:
        return:
          id: v::id
          state: ready

tag_view:
  resource:
    uri: "cafe://tags/{tag}"
    complete:
      tag: [espresso, earl-grey, latte]
  params:
    - tag: ""
  steps:
    - show:
        return:
          tag: v::tag

open_orders:
  steps:
    - find:
        return:
          - id: "42"
            title: A latte
          - "7"

order_ids:
  params:
    - value: ""
  steps:
    - all:
        return: ["41", "42", "51"]
`;

    const bb = buildBunFlow('mcpres-twin', flowsYaml, { extraArgs: ['--bpmn'] });
    const rb = buildRustFlow('mcpres-twin', flowsYaml, { extraArgs: ['--bpmn'] });

    // BPMN golden rule: identical BPMN diagram on Bun and Rust
    const bunBpmn = fs.readFileSync(path.join(bb.dir, 'fnet', 'flows.bpmn'), 'utf8');
    const rustBpmn = fs.readFileSync(path.join(rb.dir, 'fnet', 'flows.bpmn'), 'utf8');
    expect(rustBpmn).toBe(bunBpmn);

    const runSession = async (rt, built) => {
      const client = startMcpStdio(rt, built);
      try {
        const init = await client.request(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        });
        expect(init.response.result.capabilities.resources.subscribe).toBe(true);
        expect(init.response.result.capabilities.completions).toBeDefined();
        client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

        const list = (await client.request(2, 'resources/list')).response.result;
        const templates = (await client.request(3, 'resources/templates/list')).response.result;
        const readMenu = (await client.request(4, 'resources/read', { uri: 'cafe://menu' })).response.result;
        const readAbout = (await client.request(5, 'resources/read', { uri: 'cafe://about' })).response.result;
        const readOrderEncoded = (await client.request(6, 'resources/read', { uri: 'cafe://orders/a%20b' })).response.result;
        const readMissing = (await client.request(7, 'resources/read', { uri: 'cafe://nothing' })).response.error;

        const compStatic = (await client.request(8, 'completion/complete', {
          ref: { type: 'ref/resource', uri: 'cafe://tags/{tag}' },
          argument: { name: 'tag', value: 'E' },
        })).response.result.completion;
        const compFlow = (await client.request(9, 'completion/complete', {
          ref: { type: 'ref/resource', uri: 'cafe://orders/{id}' },
          argument: { name: 'id', value: '4' },
        })).response.result.completion;
        const compMissing = (await client.request(10, 'completion/complete', {
          ref: { type: 'ref/resource', uri: 'cafe://unknown/{x}' },
          argument: { name: 'x', value: '' },
        })).response.error;

        // Subscribe to cafe://orders/42 and cafe://menu, then invoke place_order tool
        await client.request(11, 'resources/subscribe', { uri: 'cafe://orders/42' });
        await client.request(12, 'resources/subscribe', { uri: 'cafe://menu' });
        const call1 = await client.request(13, 'tools/call', {
          name: 'place_order',
          arguments: { id: '42', drink: 'latte' },
        });
        // Unsubscribe from cafe://menu, then call place_order for order 7
        await client.request(14, 'resources/unsubscribe', { uri: 'cafe://menu' });
        const call2 = await client.request(15, 'tools/call', {
          name: 'place_order',
          arguments: { id: '7', drink: 'tea' },
        });

        return {
          uris: list.resources.map((r) => r.uri),
          templateUris: templates.resourceTemplates.map((t) => t.uriTemplate),
          readMenu,
          readAbout,
          readOrderEncoded,
          missingCode: readMissing.code,
          compStatic,
          compFlow,
          compMissingCode: compMissing.code,
          call1Notifs: call1.notifications.map((n) => ({ method: n.method, uri: n.params?.uri ?? null })),
          call2Notifs: call2.notifications.map((n) => ({ method: n.method, uri: n.params?.uri ?? null })),
        };
      } finally {
        await client.close();
      }
    };

    const bOut = await runSession('bun', bb);
    const rOut = await runSession('rust', rb);

    expect(rOut.uris).toEqual(bOut.uris);
    expect(rOut.uris).toEqual(['cafe://menu', 'cafe://about', 'cafe://orders/42', 'cafe://orders/7']);
    expect(rOut.templateUris).toEqual(bOut.templateUris);
    expect(rOut.templateUris).toEqual(['cafe://orders/{id}', 'cafe://tags/{tag}']);
    expect(rOut.readMenu).toEqual(bOut.readMenu);
    expect(rOut.readAbout).toEqual(bOut.readAbout);
    expect(rOut.readOrderEncoded).toEqual(bOut.readOrderEncoded);
    expect(JSON.parse(rOut.readOrderEncoded.contents[0].text)).toEqual({ id: 'a b', state: 'ready' });
    expect(rOut.missingCode).toBe(-32602);
    expect(rOut.compStatic).toEqual({ values: ['espresso', 'earl-grey'], total: 2, hasMore: false });
    expect(rOut.compStatic).toEqual(bOut.compStatic);
    expect(rOut.compFlow).toEqual({ values: ['41', '42', '51'], total: 3, hasMore: false });
    expect(rOut.compFlow).toEqual(bOut.compFlow);
    expect(rOut.compMissingCode).toBe(-32602);

    // Subscriptions: call1 notifies cafe://orders/42, cafe://menu, and resources/list_changed
    expect(rOut.call1Notifs).toEqual(bOut.call1Notifs);
    expect(rOut.call1Notifs).toEqual([
      { method: 'notifications/resources/updated', uri: 'cafe://orders/42' },
      { method: 'notifications/resources/updated', uri: 'cafe://menu' },
      { method: 'notifications/resources/list_changed', uri: null },
    ]);
    // After unsubscribing cafe://menu, order 7 only triggers list_changed (not updated for 42 or menu)
    expect(rOut.call2Notifs).toEqual(bOut.call2Notifs);
    expect(rOut.call2Notifs).toEqual([
      { method: 'notifications/resources/list_changed', uri: null },
    ]);

    // Item 1 (#859): unsubscribed 2025 client STILL receives notifications/resources/list_changed
    const runUnsubscribed2025 = async (rt, built) => {
      const client = startMcpStdio(rt, built);
      try {
        await client.request(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'unsub-2025', version: '1.0' },
        });
        client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        // Never calls resources/subscribe
        const call = await client.request(2, 'tools/call', {
          name: 'place_order',
          arguments: { id: '99', drink: 'tea' },
        });
        return call.notifications.map((n) => n.method);
      } finally {
        await client.close();
      }
    };
    const bUnsub = await runUnsubscribed2025('bun', bb);
    const rUnsub = await runUnsubscribed2025('rust', rb);
    expect(rUnsub).toEqual(['notifications/resources/list_changed']);
    expect(rUnsub).toEqual(bUnsub);

    // Items 8 & 10 (#859): 2026-07-28 subscriptions/listen receives updated + list_changed BEFORE tool response
    const runModern2026 = async (rt, built) => {
      const client = startMcpStdio(rt, built);
      const meta26 = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      try {
        // Open subscriptions/listen stream (id: 10); wait for notifications/subscriptions/acknowledged
        client.send({
          jsonrpc: '2.0',
          id: 10,
          method: 'subscriptions/listen',
          params: {
            notifications: {
              resourceSubscriptions: ['cafe://orders/42', 'cafe://menu'],
              resourcesListChanged: true,
            },
            _meta: meta26,
          },
        });
        const ack = await client.nextMsg(5000);
        expect(ack.method).toBe('notifications/subscriptions/acknowledged');

        // Call place_order; capture exact wire arrival order up through id: 11 response
        const call = await client.request(11, 'tools/call', {
          name: 'place_order',
          arguments: { id: '42', drink: 'latte' },
          _meta: meta26,
        });
        expect(call.response.error).toBeUndefined();
        return call.notifications.map((n) => ({
          method: n.method,
          uri: n.params?.uri ?? null,
        }));
      } finally {
        await client.close();
      }
    };
    const b2026 = await runModern2026('bun', bb);
    const r2026 = await runModern2026('rust', rb);
    expect(r2026).toEqual([
      { method: 'notifications/resources/updated', uri: 'cafe://orders/42' },
      { method: 'notifications/resources/updated', uri: 'cafe://menu' },
      { method: 'notifications/resources/list_changed', uri: null },
    ]);
    expect(r2026).toEqual(b2026);

    // Oversized URI (>1,000,000 chars): -32603 with exact message and NO echo of oversized URI
    const runOversizedUri = async (rt, built) => {
      const client = startMcpStdio(rt, built);
      try {
        await client.request(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'big-uri', version: '1.0' },
        });
        client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const hugeUri = `cafe://orders/${'a'.repeat(1_000_050)}`;
        const res = await client.request(2, 'resources/read', { uri: hugeUri });
        return res.response.error;
      } finally {
        await client.close();
      }
    };
    const bHuge = await runOversizedUri('bun', bb);
    const rHuge = await runOversizedUri('rust', rb);
    expect(rHuge.code).toBe(-32603);
    expect(rHuge.code).toBe(bHuge.code);
    expect(rHuge.message).toBe('URI exceeds maximum length of 1000000 characters (got 1000064)');
    expect(rHuge.message).toBe(bHuge.message);
    expect(JSON.stringify(rHuge).length).toBeLessThan(256);
  }, 240_000);

  test('Rust updates: { watch } emits notifications/resources/updated via notify without following symlink loops', async () => {
    const flowsYaml = `main:
  steps:
    - hello:
        return: "ok"

notes:
  resource:
    uri: notes://today
    description: Today's notes.
    updates:
      watch: watched-dir
  steps:
    - read:
        return: "notes"
`;
    const rb = buildRustFlow('mcpres-watch', flowsYaml);
    const watchDir = path.join(rb.dir, 'watched-dir');
    fs.mkdirSync(watchDir, { recursive: true });
    if (process.platform !== 'win32') {
      fs.symlinkSync('.', path.join(watchDir, 'self-loop'));
    }
    const noteFile = path.join(watchDir, 'note.txt');
    const client = startMcpStdio('rust', rb, { cwd: rb.dir });
    try {
      const init = await client.request(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'watch-test', version: '1.0' },
      });
      expect(init.response.result.capabilities.resources.subscribe).toBe(true);
      client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await client.request(2, 'resources/subscribe', { uri: 'notes://today' });

      // Give the OS watcher a moment to arm, then write a file inside the watched dir containing self-loop -> .
      await new Promise((r) => setTimeout(r, 200));
      fs.writeFileSync(noteFile, 'Buy beans.\n', 'utf8');

      const notif = await client.nextMsg(20_000);
      expect(notif.method).toBe('notifications/resources/updated');
      expect(notif.params?.uri).toBe('notes://today');
    } finally {
      await client.close();
    }
  }, 180_000);

  test('Rust static resource with updates: { every } and no templates/lists compiles with zero warnings', () => {
    const flowsYaml = `main:
  steps:
    - ok:
        return: "ok"

status:
  resource:
    uri: app://status
    description: Live status snapshot.
    updates:
      every: 5
  steps:
    - read:
        return:
          ready: true
`;
    const rb = buildRustFlow('mcpres-static-every', flowsYaml);
    const cliRs = fs.readFileSync(path.join(rb.dir, '.workspace', 'rust', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliRs).toContain('updates_every_ms: Some(5000)');
    expect(fs.existsSync(rb.binPath)).toBe(true);
  }, 180_000);
});
