import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnode(cwd, args) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PIPELINE_CORE_RS = `use crate::FlowError;
use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, FlowError> {
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err(FlowError::new("line boom"));
    }
    if input.get("echoRaw").and_then(Value::as_bool) == Some(true) {
        return Ok(input);
    }
    if let Some(kind) = input.get("returnKind").and_then(Value::as_str) {
        return match kind {
            "string" => Ok(Value::String("plain".to_string())),
            "null" => Ok(Value::Null),
            _ => Ok(json!({ "kind": kind })),
        };
    }
    if let Some(data) = input.get("data").and_then(Value::as_str) {
        if data == "RETURN_NULL" {
            return Ok(Value::Null);
        }
        if data == "RETURN_STRING" {
            return Ok(Value::String("plain".to_string()));
        }
        return Ok(json!({ "echo": data }));
    }
    Ok(json!({ "ok": input.get("name").cloned().unwrap_or(Value::Null) }))
}
`;

describe('Rust pipeline full/text modes and continue-on-error (fnetai/cli#253 Phase 2.3)', () => {
  test.if(HAS_CARGO)('supports lines/full/text modes, underscore flags, EISDIR/UTF-8/EPIPE safety, JSON/null output, and default-mode flag passthrough', () => {
    const dir = makeTempDir('fnet-rust-pipe-', {
      'fnode.yml': 'name: pipe-demo\nfeatures:\n  s::runtime.type: rust\n',
      'src/index.rs': PIPELINE_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', '.bin', `pipe-demo${EXE_EXT}`);

    // 1. lines mode: continues past invalid JSON AND Core errors, emitting valid lines in input order
    const lines = spawnSync(binPath, ['--cli-mode', 'pipeline'], {
      input: '{"name":"Ada"}\nnot-json\n{"name":"Oops","fail":true}\n{"name":"Grace"}\n',
      encoding: 'utf8',
    });
    expect(lines.status).toBe(0);
    const outLines = lines.stdout.trim().split('\n').map(l => JSON.parse(l));
    expect(outLines).toEqual([{ ok: 'Ada' }, { ok: 'Grace' }]);
    expect(lines.stderr).toContain('Error processing line:');
    expect(lines.stderr).toContain('line boom');

    // 2. full mode with multiline JSON (object, plain string, null)
    const full = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{\n  "name": "Multiline"\n}\n',
      encoding: 'utf8',
    });
    expect(full.status).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual({ ok: 'Multiline' });

    const fullStr = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{"returnKind":"string"}',
      encoding: 'utf8',
    });
    expect(fullStr.status).toBe(0);
    expect(fullStr.stdout.trim()).toBe('"plain"');

    const fullNull = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{"returnKind":"null"}',
      encoding: 'utf8',
    });
    expect(fullNull.status).toBe(0);
    expect(fullNull.stdout.trim()).toBe('null');

    // 3. full mode error exits 1 with "Error processing input:"
    const fullErr = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{"fail": true}',
      encoding: 'utf8',
    });
    expect(fullErr.status).toBe(1);
    expect(fullErr.stderr).toContain('Error processing input: line boom');

    // 4. text format in lines mode (object, null, string)
    const textLines = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      input: 'alpha\nRETURN_NULL\nRETURN_STRING\nbeta\n',
      encoding: 'utf8',
    });
    expect(textLines.status).toBe(0);
    expect(textLines.stdout).toContain('"echo": "alpha"');
    expect(textLines.stdout).toContain('\nnull\n');
    expect(textLines.stdout).toContain('\nplain\n');
    expect(textLines.stdout).toContain('"echo": "beta"');

    // 5. underscore flag aliases (--pipeline_mode, --pipeline_format) in both space and = forms
    const underscoreFull = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline_mode', 'full', '--pipeline_format', 'text'], {
      input: 'line1\nline2',
      encoding: 'utf8',
    });
    expect(underscoreFull.status).toBe(0);
    expect(JSON.parse(underscoreFull.stdout)).toEqual({ echo: 'line1\nline2' });

    const underscoreEq = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline_mode=full', '--pipeline_format=json'], {
      input: '{"name":"Eq"}',
      encoding: 'utf8',
    });
    expect(underscoreEq.status).toBe(0);
    expect(JSON.parse(underscoreEq.stdout)).toEqual({ ok: 'Eq' });

    // 6. Backward compat: --pipeline-mode / --pipeline-format still passed through to Core in default mode
    const passthrough = spawnSync(
      binPath,
      ['--echoRaw', '--pipeline-mode', 'full', '--pipeline-format', 'text', '--stdout-format', 'json'],
      { encoding: 'utf8' }
    );
    expect(passthrough.status).toBe(0);
    const passed = JSON.parse(passthrough.stdout);
    expect(passed['pipeline-mode']).toBe('full');
    expect(passed['pipeline-format']).toBe('text');

    // 7. Invalid UTF-8 bytes decoded lossily to U+FFFD in lines and full text mode (matching Bun)
    const badUtf8 = Buffer.from([0x68, 0x69, 0x2d, 0xff, 0xfe, 0x0a]);
    const utf8Lines = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      input: badUtf8,
      encoding: 'utf8',
    });
    expect(utf8Lines.status).toBe(0);
    expect(JSON.parse(utf8Lines.stdout)).toEqual({ echo: 'hi-\uFFFD\uFFFD' });

    // 8. Real stdin I/O error (EISDIR on reading a directory) exits 1 promptly without looping
    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(dir, 'r');
      try {
        const eisdir = spawnSync(binPath, ['--cli-mode', 'pipeline'], {
          stdio: [dirFd, 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 5000,
        });
        expect(eisdir.signal).toBeNull();
        expect(eisdir.status).toBe(1);
        expect(eisdir.stderr).toContain('Error reading stdin:');
      } finally {
        fs.closeSync(dirFd);
      }

      // 9. Broken pipe (| head -n 1) exits 0 quietly (no panic / exit 101)
      const manyLines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ name: `u${i}` })).join('\n') + '\n';
      const epipe = spawnSync('sh', ['-c', `"$1" --cli-mode pipeline | head -n 1; exit \${PIPESTATUS[0]:-$?}` , '_', binPath], {
        input: manyLines,
        encoding: 'utf8',
        timeout: 5000,
      });
      // Also check direct bash pipefail-style exit code of the rust process itself:
      const epipeBash = spawnSync('bash', ['-c', `"$1" --cli-mode pipeline | head -n 1 > /dev/null; echo "\${PIPESTATUS[0]}"`, '_', binPath], {
        input: manyLines,
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(epipe.status).toBe(0);
      expect(epipeBash.stdout.trim()).toBe('0');
      expect(epipeBash.stderr).not.toContain('panicked');
      expect(epipeBash.stderr).not.toContain('BrokenPipe');
    }

    // 10. unknown --pipeline-mode exits 1 clearly
    const badMode = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'bogus'], {
      input: '',
      encoding: 'utf8',
    });
    expect(badMode.status).toBe(1);
    expect(badMode.stderr).toContain('Unknown pipeline mode: bogus');
    expect(badMode.stderr).toContain('Supported modes: lines, full');
  }, 180_000);

  test.if(HAS_CARGO)('validates JSON payloads when validate_input: true (continues in lines, exits 1 in full, skips text format)', () => {
    const dir = makeTempDir('fnet-rust-pipe-val-', {
      'fnode.yml': `name: pipe-val-demo
features:
  s::runtime.type: rust
  s::runtime.validate_input: true
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer, minimum: 1, default: 1 }
`,
      'src/index.rs': PIPELINE_CORE_RS,
    });

    expect(runFnode(dir, ['build', '--dev']).status).toBe(0);
    const binPath = path.join(dir, '.workspace', '.bin', `pipe-val-demo${EXE_EXT}`);

    // lines + json: schema-invalid line reports "Error processing line:" and continues; valid lines succeed
    const lines = spawnSync(binPath, ['--cli-mode', 'pipeline'], {
      input: '{"name":"Ada"}\n{"name":"Bad","count":0}\n{"count":2}\n{"name":"Grace"}\n',
      encoding: 'utf8',
    });
    expect(lines.status).toBe(0);
    const outLines = lines.stdout.trim().split('\n').map(l => JSON.parse(l));
    expect(outLines).toEqual([{ ok: 'Ada' }, { ok: 'Grace' }]);
    expect(lines.stderr).toContain('Error processing line: Validation Errors:');

    // full + json: schema-invalid input reports "Error processing input:" and exits 1
    const fullBad = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-mode', 'full'], {
      input: '{"count": 2}',
      encoding: 'utf8',
    });
    expect(fullBad.status).toBe(1);
    expect(fullBad.stderr).toContain('Error processing input: Validation Errors:');

    // lines + text: passes { data } without failing on required: [name]
    const textOk = spawnSync(binPath, ['--cli-mode', 'pipeline', '--pipeline-format', 'text'], {
      input: 'hello-validated\n',
      encoding: 'utf8',
    });
    expect(textOk.status).toBe(0);
    expect(JSON.parse(textOk.stdout)).toEqual({ echo: 'hello-validated' });
  }, 180_000);
});
