/**
 * Regression test for fnetai/cli#601: two ordered `parallel:` steps inside a called flow
 * must reuse the single root RunQueue instead of creating a second queue and leaking the
 * first queue's AbortSignal listener.
 *
 * No diagnostic export is added to `run-queue.js`: each active RunQueue with a signal
 * registers exactly one `abort` listener in its constructor and removes it on cleanup/abort.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

function makeCountingAbort() {
  const ac = new AbortController();
  const counts = { added: 0, removed: 0, live: 0 };
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = (type, listener, opts) => {
    if (type === 'abort') {
      counts.added++;
      counts.live++;
    }
    return origAdd(type, listener, opts);
  };
  ac.signal.removeEventListener = (type, listener, opts) => {
    if (type === 'abort') {
      counts.removed++;
      counts.live = Math.max(0, counts.live - 1);
    }
    return origRemove(type, listener, opts);
  };
  return { ac, counts };
}

function twoGroups(prefix) {
  return [
    {
      [`${prefix}_p1`]: {
        parallel: [
          { a: { steps: [{ s1: { assign: [{ _t: 1 }] } }] } },
          { b: { steps: [{ s2: { assign: [{ _t: 2 }] } }] } },
        ],
      },
    },
    {
      [`${prefix}_p2`]: {
        parallel: [
          { c: { steps: [{ s3: { assign: [{ _t: 3 }] } }] } },
          { d: { steps: [{ s4: { assign: [{ _t: 4 }] } }] } },
        ],
      },
    },
  ];
}

let tmpDir;
let Engine;

beforeAll(async () => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-601-leak-')));
  fs.mkdirSync(path.join(tmpDir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'fnet.yml'),
    [
      'name: leak_601',
      'features:',
      '  s::runtime.type: bun',
      '  app: false',
      '  cli: false',
      '  print_steps: false',
      '',
    ].join('\n'),
    'utf8'
  );

  const flows = {
    main: {
      params: [{ mode: 'plain' }],
      steps: [
        {
          pick: {
            switch: [
              'plain',
              'nested',
              'called_one',
              'called_two',
              'called_module',
              'unordered_with_ordered',
              'called_fail_between',
              'called_outer_stop',
              'called_retry',
              'called_nested_two',
              'called_surviving_loser',
            ].map((mode) => ({
              condition: `e::v::mode === "${mode}"`,
              call: mode,
              return: 'result',
            })),
          },
        },
      ],
    },
    plain: {
      steps: [...twoGroups('pl'), { done: { return: 'ok' } }],
    },
    nested: {
      steps: [
        {
          outer: {
            parallel: [
              { a: { steps: [...twoGroups('ns')] } },
              { b: { steps: [{ s: { assign: [{ _t: 1 }] } }] } },
            ],
          },
        },
        { done: { return: 'ok' } },
      ],
    },
    sub_one: {
      steps: [twoGroups('so')[0], { done: { return: 'ok' } }],
    },
    called_one: {
      steps: [{ c: { call: 'sub_one' } }, { done: { return: 'ok' } }],
    },
    sub_two: {
      steps: [...twoGroups('st'), { done: { return: 'ok' } }],
    },
    called_two: {
      steps: [{ c: { call: 'sub_two' } }, { done: { return: 'ok' } }],
    },
    sub_mod: {
      steps: [
        {
          def_mod: {
            modules: {
              mod_par: {
                export: true,
                steps: [twoGroups('mp')[0], { done: { return: 'mod-ok' } }],
              },
            },
          },
        },
        twoGroups('sm')[0],
        { call_mod: { call: 'use:m::mod_par' } },
        { done: { return: 'ok' } },
      ],
    },
    called_module: {
      steps: [{ c: { call: 'sub_mod' } }, { done: { return: 'ok' } }],
    },
    unordered_with_ordered: {
      steps: [
        {
          u: {
            unordered: true,
            parallel: [
              { a: { steps: [{ c1: { call: 'sub_two' } }] } },
              { b: { steps: [{ c2: { call: 'sub_two' } }] } },
            ],
          },
        },
        { done: { return: 'ok' } },
      ],
    },
    sub_fail_between: {
      steps: [
        twoGroups('fb')[0],
        { boom: { raise: 'mid-fail' } },
        twoGroups('fb')[1],
      ],
    },
    called_fail_between: {
      steps: [
        {
          t: {
            try: { steps: [{ c: { call: 'sub_fail_between' } }] },
            except: { steps: [{ recover: { return: 'caught' } }] },
          },
        },
      ],
    },
    sub_outer_stop: {
      steps: [
        twoGroups('os')[0],
        {
          os_p2: {
            parallel: [
              { a: { steps: [{ sa: { sleep: 2000, assign: [{ _t: 1 }] } }] } },
              { b: { steps: [{ sb: { sleep: 2000, assign: [{ _t: 2 }] } }] } },
            ],
          },
        },
      ],
    },
    called_outer_stop: {
      steps: [{ c: { call: 'sub_outer_stop' } }, { done: { return: 'ok' } }],
    },
    sub_retry_once: {
      params: [{ attempt: 0 }],
      steps: [
        twoGroups('rt')[0],
        {
          check: {
            switch: [
              {
                condition: 'e::v::attempt < 2',
                raise: 'retry-me',
              },
            ],
          },
        },
        twoGroups('rt')[1],
        { done: { return: 'retried-ok' } },
      ],
    },
    called_retry: {
      steps: [
        { init: { assign: [{ n: 0 }] } },
        {
          c: {
            retry: { attempts: 2, delay: 0 },
            steps: [
              { bump: { assign: [{ n: 'e::v::n + 1' }] } },
              { go: { call: 'sub_retry_once', args: { attempt: 'v::n' }, return: 'result' } },
            ],
          },
        },
      ],
    },
    sub_outer_two: {
      steps: [
        twoGroups('nt1')[0],
        { inner_call: { call: 'sub_two' } },
        twoGroups('nt1')[1],
        { done: { return: 'ok' } },
      ],
    },
    called_nested_two: {
      steps: [{ c: { call: 'sub_outer_two' } }, { done: { return: 'ok' } }],
    },
    sub_surviving_loser: {
      steps: [
        {
          sl_p1: {
            strategy: 'race',
            parallel: [
              { winner: { return: 'win' } },
              {
                loser: {
                  steps: [
                    { ls: { sleep: 80, assign: [{ _t: 1 }] } },
                    { l2: { assign: [{ _t: 2 }] } },
                  ],
                },
              },
            ],
          },
        },
        twoGroups('sl')[1],
        { done: { return: 'ok' } },
      ],
    },
    called_surviving_loser: {
      steps: [{ c: { call: 'sub_surviving_loser' } }, { done: { return: 'ok' } }],
    },
  };

  fs.writeFileSync(path.join(tmpDir, 'fnet', 'flows.yaml'), JSON.stringify(flows), 'utf8');
  const build = spawnSync(process.execPath, [FNET_CLI, 'build'], {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect({ status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });
  const mod = await import(pathToFileURL(path.join(tmpDir, '.workspace', 'bun', 'src', 'default', 'index.js')).href);
  Engine = mod.default;
});

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('Bun run-queue leak & reuse across called flows (#601)', () => {
  const N = 50;

  for (const mode of [
    'plain',
    'nested',
    'called_one',
    'called_two',
    'called_module',
    'unordered_with_ordered',
    'called_fail_between',
    'called_retry',
    'called_nested_two',
  ]) {
    test(`${mode}: zero leaked AbortSignal listeners after ${N} runs`, async () => {
      const { ac, counts } = makeCountingAbort();
      for (let i = 0; i < N; i++) {
        await new Engine({ signal: ac.signal }).run({ mode });
      }
      expect(counts.added).toBeGreaterThan(0);
      expect({ mode, added: counts.added, removed: counts.removed, live: counts.live }).toEqual({
        mode,
        added: counts.added,
        removed: counts.added,
        live: 0,
      });
    });
  }

  test('called_outer_stop: outer abort during second group removes all AbortSignal listeners', async () => {
    for (let i = 0; i < 10; i++) {
      const { ac, counts } = makeCountingAbort();
      const timer = setTimeout(() => ac.abort(), 20);
      try {
        let stopped = false;
        try {
          await new Engine({ signal: ac.signal }).run({ mode: 'called_outer_stop' });
        } catch (err) {
          stopped = err?.code === 'RUN_STOPPED';
        }
        expect(stopped).toBe(true);
      } finally {
        clearTimeout(timer);
      }
      expect({ added: counts.added, removed: counts.removed, live: counts.live }).toEqual({
        added: counts.added,
        removed: counts.added,
        live: 0,
      });
    }
  });

  test('called_surviving_loser: listener is removed once surviving loser finishes', async () => {
    const { ac, counts } = makeCountingAbort();
    await new Engine({ signal: ac.signal }).run({ mode: 'called_surviving_loser' });
    const deadline = Date.now() + 2000;
    while (counts.live > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect({ added: counts.added, removed: counts.removed, live: counts.live }).toEqual({
      added: counts.added,
      removed: counts.added,
      live: 0,
    });
  });
});
