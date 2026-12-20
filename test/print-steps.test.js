import { describe, test, expect } from 'bun:test';
import { resolvePrintSteps } from '../src/builder/common/print-steps.js';
import { buildRustTemplateContext } from '../src/builder/runtimes/rust/api/template-context.js';

describe('resolvePrintSteps (#452)', () => {
  test('normalizes boolean, omitted, and object forms consistently', () => {
    expect(resolvePrintSteps(undefined)).toEqual({ enabled: false, timestamp: false });
    expect(resolvePrintSteps(null)).toEqual({ enabled: false, timestamp: false });
    expect(resolvePrintSteps(false)).toEqual({ enabled: false, timestamp: false });
    expect(resolvePrintSteps(true)).toEqual({ enabled: true, timestamp: false });
    expect(resolvePrintSteps({})).toEqual({ enabled: true, timestamp: false });
    expect(resolvePrintSteps({ timestamp: false })).toEqual({ enabled: true, timestamp: false });
    expect(resolvePrintSteps({ timestamp: true })).toEqual({ enabled: true, timestamp: true });
    expect(resolvePrintSteps({ enabled: false, timestamp: true })).toEqual({ enabled: false, timestamp: false });
    expect(resolvePrintSteps([])).toEqual({ enabled: false, timestamp: false });
    expect(resolvePrintSteps('true')).toEqual({ enabled: false, timestamp: false });
  });

  test('buildRustTemplateContext derives printSteps and printStepsTimestamp without mutating atom', () => {
    const atom = { doc: { features: { print_steps: { timestamp: true }, rust: {} } } };
    const ctx = buildRustTemplateContext(atom);
    expect(ctx.rust.printSteps).toBe(true);
    expect(ctx.rust.printStepsTimestamp).toBe(true);
    expect(atom.doc.features.rust).toEqual({});

    const atomBool = { doc: { features: { print_steps: true, rust: {} } } };
    const ctxBool = buildRustTemplateContext(atomBool);
    expect(ctxBool.rust.printSteps).toBe(true);
    expect(ctxBool.rust.printStepsTimestamp).toBe(false);
  });
});
