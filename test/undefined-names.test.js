import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkUndefinedNames } from '../scripts/check-undefined-names.mjs';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

describe('undefined names check (TypeScript allowJs/checkJs)', () => {
  test('all source files under src/ and scripts/ have zero unallowlisted undefined names and no stale allowlist entries', () => {
    const result = checkUndefinedNames({ rootDir: REPO_ROOT });
    expect(result.fileCount).toBeGreaterThanOrEqual(200);
    expect(result.errors).toEqual([]);
    expect(result.staleAllowlist).toEqual([]);
  }, 60_000);

  test('detects both TS2304 undefined identifiers and TS18004 undefined shorthand properties', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-undef-check-'));
    try {
      const sample = path.join(tmpDir, 'bad.js');
      fs.writeFileSync(
        sample,
        `export const a = totallyUndefinedSymbol;\nexport const b = { missingShorthand };\n`,
        'utf8'
      );
      const result = checkUndefinedNames({
        rootDir: tmpDir,
        files: [sample],
        allowlist: new Set(),
      });
      expect(result.fileCount).toBe(1);
      expect(result.errors.map((e) => `${e.code}:${e.name}`).sort()).toEqual([
        'TS18004:missingShorthand',
        'TS2304:totallyUndefinedSymbol',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
