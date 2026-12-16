import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PROBES, loadMatrix } from '../scripts/matrix/run.mjs';
import { renderMatrixDoc } from '../scripts/matrix/generate-doc.mjs';

const ROOT = path.resolve(import.meta.dir, '..');
const DOC_PATH = path.join(ROOT, '.justai', 'expert', 'reference', 'runtime-feature-matrix.md');
const VALID_STATUSES = new Set(['yes', 'partial', 'no', 'n/a']);

describe('RUNTIME x FEATURE MATRIX integrity', () => {
  const matrix = loadMatrix();

  test('has expected runtimes (bun, rust, python, node) and non-empty features', () => {
    expect(matrix.runtimes.map((r) => r.id)).toEqual(['bun', 'rust', 'python', 'node']);
    expect(matrix.features.length).toBeGreaterThanOrEqual(30);
  });

  test('every feature has unique id, valid status per runtime, registered probe for non-n/a cells, and note for n/a cells', () => {
    const seen = new Set();
    const runtimeIds = matrix.runtimes.map((r) => r.id);

    for (const feat of matrix.features) {
      expect(typeof feat.id).toBe('string');
      expect(seen.has(feat.id)).toBe(false);
      seen.add(feat.id);

      for (const rt of runtimeIds) {
        const cell = feat.cells?.[rt];
        expect(cell).toBeDefined();
        expect(VALID_STATUSES.has(cell.status)).toBe(true);
        if (cell.status === 'n/a') {
          expect(typeof cell.note).toBe('string');
          expect(cell.note.length).toBeGreaterThan(0);
        } else {
          expect(typeof cell.probe).toBe('string');
          expect(typeof PROBES[cell.probe]).toBe('function');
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
