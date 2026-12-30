import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { validateRustFlowIR } from '../src/builder/runtimes/rust/flow-codegen.js';
import { supports } from '../src/builder/common/capabilities.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const EXPERT_DIR = path.join(REPO_ROOT, '.justai', 'expert');
const DOC_PATH = path.join(EXPERT_DIR, 'write-a-flow-in-rust.md');

function extractBackticks(line) {
  const body = line.includes(':**') ? line.slice(line.indexOf(':**') + 3) : line;
  return [...body.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

function findLine(lines, prefix) {
  const line = lines.find((l) => l.startsWith(prefix));
  if (!line) {
    throw new Error(`Could not find line starting with ${JSON.stringify(prefix)} in ${DOC_PATH}`);
  }
  return line;
}

function isRefusedByBuilder(ir) {
  try {
    validateRustFlowIR(ir, { warn: false });
    return false;
  } catch {
    return true;
  }
}

function makeStepIR(stepNode) {
  return {
    flows: ['main'],
    nodes: {
      main: { kind: 'workflow', name: 'main', triggers: {} },
      step0: stepNode,
    },
  };
}

function makeShellIR(entry) {
  return makeStepIR({
    kind: 'call',
    payload: {
      callKind: 'atom',
      shorthand: 'shell',
      lib: { protocol: 'npm:', name: '@fnet/shell-flow' },
      args: { commands: [entry] },
    },
  });
}

describe('write-a-flow-in-rust.md matches Rust builder refusals', () => {
  const docText = fs.readFileSync(DOC_PATH, 'utf8');
  const lines = docText.split('\n');

  test('refused block kinds and triggers match validateRustFlowIR', () => {
    const browserLine = findLine(lines, '- **Browser / JS-only steps:**');
    const notYetLine = findLine(lines, '- **Not yet supported in Rust flows:**');

    const docRefusedConstructs = new Set([
      ...extractBackticks(browserLine).filter((tok) => tok !== 'f::'),
      ...extractBackticks(notYetLine),
    ].map((tok) => tok.replace(/:$/, '')));

    const catalog = [
      ['form', makeStepIR({ kind: 'form', payload: {} })],
      ['new', makeStepIR({ kind: 'new', payload: {} })],
      ['receive', makeStepIR({ kind: 'receive', payload: {} })],
      ['schedule', makeStepIR({ kind: 'schedule', payload: { cron: '* * * * *' } })],
      ['skill', { flows: ['main'], nodes: { main: { kind: 'workflow', name: 'main', triggers: { skill: { name: 's' } } } } }],
      ['agent', { flows: ['main'], nodes: { main: { kind: 'workflow', name: 'main', triggers: { agentDesk: { name: 'a' } } } } }],
      ['prompt', makeStepIR({
        kind: 'call',
        payload: {
          callKind: 'atom',
          shorthand: 'prompt',
          lib: { protocol: 'npm:', name: '@fnet/prompt' },
          args: { type: 'input', name: 'x', message: 'hi' },
        },
      })],
    ];

    const actualRefused = new Set(
      catalog.filter(([, ir]) => isRefusedByBuilder(ir)).map(([name]) => name)
    );

    expect([...docRefusedConstructs].sort()).toEqual([...actualRefused].sort());
  });

  test('refused built-in shell: operations match validateRustFlowIR', () => {
    const shellLine = findLine(lines, '- **Built-in `shell:` operations not supported on Rust:**');
    const docRefusedShellOps = new Set(extractBackticks(shellLine));

    const shellCatalog = [
      ['json::', makeShellIR('json::parse::{}')],
      ['txt::', makeShellIR('txt::trim::hi')],
      ['file::', makeShellIR('file::exists::/tmp/x')],
      ['http::', makeShellIR('http::get::https://example.com')],
      ['encode::', makeShellIR('encode::base64::hi')],
      ['decode::', makeShellIR('decode::base64::aGk=')],
      ['hash::', makeShellIR('hash::sha256::hi')],
      ['time::', makeShellIR('time::now')],
      ['assert::', makeShellIR('assert::truthy::1')],
      ['env::', makeShellIR('env::get::PATH')],
      ['prompt::', makeShellIR('prompt::confirm::ok')],
      ['filemap:', makeShellIR({ filemap: { target: '/tmp' } })],
      ['pause:', makeShellIR({ pause: { message: 'ok' } })],
    ];

    const actualRefused = new Set(
      shellCatalog.filter(([, ir]) => isRefusedByBuilder(ir)).map(([name]) => name)
    );

    expect([...docRefusedShellOps].sort()).toEqual([...actualRefused].sort());
  });

  test('differences table row for shell: built-ins links to reference/rust.md and reflects supported families', () => {
    const row = findLine(lines, '| **Built-in `shell:` operations** |');
    expect(row).toContain('reference/rust.md');
    const [, rustCell = ''] = row.split('|').slice(1);
    const refusedClause = rustCell.includes('only ') ? rustCell.slice(rustCell.indexOf('only ')) : rustCell;
    const supportedFamilies = ['json::', 'txt::', 'encode::', 'decode::', 'hash::', 'time::', 'assert::', 'env::', 'file::', 'http::'];
    for (const fam of supportedFamilies) {
      expect(rustCell).toContain(`\`${fam}\``);
      expect(refusedClause).not.toContain(`\`${fam}\``);
    }
  });

  test('feature docs do not claim Bun-only once capabilities.json marks Rust flow yes', () => {
    const bunOnlyRe = /\b(?:needs|requires) the bun runtime\b|\bbun runtime only\b|\bit runs on the bun runtime\b/i;
    const docGroups = [
      ['cli-mode-a2a', ['reference/a2a.md', 'publish-a-flow-as-an-a2a-agent.md']],
      ['cli-mode-app', ['give-a-program-a-browser-page.md', 'reference/program.md']],
      ['ir-schedule', ['run-a-step-on-a-schedule.md']],
      ['ir-receive', ['ask-a-person-at-a-step-of-a-run.md']],
    ];
    for (const [capId, relPaths] of docGroups) {
      if (supports(capId, 'rust', 'flow') !== 'yes') continue;
      for (const rel of relPaths) {
        const text = fs.readFileSync(path.join(EXPERT_DIR, rel), 'utf8');
        expect(text, `${rel} still claims Bun-only while ${capId} is 'yes' on rust flow`).not.toMatch(bunOnlyRe);
      }
    }
  });
});
