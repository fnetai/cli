import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PROBES, loadMatrix } from '../scripts/matrix/run.mjs';
import { renderMatrixDoc } from '../scripts/matrix/generate-doc.mjs';

const ROOT = path.resolve(import.meta.dir, '..');
const DOC_PATH = path.join(ROOT, '.justai', 'expert', 'reference', 'runtime-feature-matrix.md');
const VALID_STATUSES = new Set(['yes', 'partial', 'no', 'n/a']);
const VALID_LEVELS = new Set(['run', 'file']);

describe('RUNTIME x FEATURE MATRIX integrity', () => {
  const matrix = loadMatrix();

  test('has expected runtimes (bun, rust, python, node), last_verified metadata, and non-empty features', () => {
    expect(matrix.runtimes.map((r) => r.id)).toEqual(['bun', 'rust', 'python', 'node']);
    expect(typeof matrix.last_verified?.date).toBe('string');
    expect(typeof matrix.last_verified?.commit).toBe('string');
    expect(matrix.features.length).toBeGreaterThanOrEqual(35);
  });

  test('every feature declares a registered shared probe; every cell has valid status, level, and note (override requires reason)', () => {
    const seen = new Set();
    const runtimeIds = matrix.runtimes.map((r) => r.id);

    for (const feat of matrix.features) {
      expect(typeof feat.id).toBe('string');
      expect(seen.has(feat.id)).toBe(false);
      seen.add(feat.id);

      expect(typeof feat.probe).toBe('string');
      expect(typeof PROBES[feat.probe]).toBe('function');

      for (const rt of runtimeIds) {
        const cell = feat.cells?.[rt];
        expect(cell).toBeDefined();
        expect(VALID_STATUSES.has(cell.status)).toBe(true);
        if (cell.status === 'n/a') {
          expect(typeof cell.note).toBe('string');
          expect(cell.note.length).toBeGreaterThan(0);
        } else {
          expect(VALID_LEVELS.has(cell.level)).toBe(true);
          if (cell.probe) {
            expect(typeof PROBES[cell.probe]).toBe('function');
            expect(typeof cell.override_reason).toBe('string');
            expect(cell.override_reason.length).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  test('committed .justai/expert/reference/runtime-feature-matrix.md matches generator output', () => {
    expect(fs.existsSync(DOC_PATH)).toBe(true);
    const committed = fs.readFileSync(DOC_PATH, 'utf8');
    expect(committed).toBe(renderMatrixDoc(matrix));
  });
});
