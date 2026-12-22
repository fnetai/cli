// Static guard for G9: every non-interactive CLI subprocess goes through src/utils/run-process.js.
// Written alongside Design I; run once after maintainer review.
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const SRC = path.join(ROOT, 'src');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const ALLOWED_RAW_SPAWN = new Set([
  path.join(SRC, 'utils', 'run-process.js'),
]);

describe('CLI one door guard (G9, GAP-5, GAP-6)', () => {
  test('no @fnet/shelljs or src/utils/process-manager.js remains', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.dependencies?.['@fnet/shelljs']).toBeUndefined();
    expect(pkg.devDependencies?.['@fnet/shelljs']).toBeUndefined();
    expect(fs.existsSync(path.join(SRC, 'utils', 'process-manager.js'))).toBe(false);
    for (const file of walk(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, path.relative(ROOT, file)).not.toContain('@fnet/shelljs');
      expect(text, path.relative(ROOT, file)).not.toContain('process-manager.js');
    }
  });

  test('no bare child_process spawn/exec outside run-process.js and declared pass-throughs', () => {
    for (const file of walk(SRC)) {
      if (ALLOWED_RAW_SPAWN.has(file)) continue;
      const rel = path.relative(ROOT, file);
      if (rel.startsWith(`src${path.sep}fservice-cli${path.sep}`)) continue;
      const text = fs.readFileSync(file, 'utf8');
      // create-package-json.js emits a package.json script string (not a CLI spawn).
      if (rel.endsWith(path.join('rust', 'api', 'create-package-json.js'))) continue;
      expect(text, rel).not.toMatch(/from\s+['"]node:child_process['"]/);
      expect(text, rel).not.toMatch(/from\s+['"]child_process['"]/);
      expect(text, rel).not.toMatch(/\bBun\.spawn(?:Sync)?\b/);
      expect(text, rel).not.toMatch(/\bBun\.\$\b/);
      expect(text, rel).not.toMatch(/from\s+['"]bun['"]/);
    }
  });
});
