import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import logger, { createLogger, createCategoryLogger, treeLogger, bpmnLogger, isLogEnabled } from '../src/builder/common/logger.js';

const LOGGER_URL = new URL('../src/builder/common/logger.js', import.meta.url).href;
const ROOT = path.resolve(import.meta.dir, '..');

function runLogger(code, envOverrides = {}) {
  const env = { ...process.env };
  delete env.FNET_LOG_LEVEL;
  delete env.FNET_LOG_CATEGORIES;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
}

describe('createLogger formatting and levels', () => {
  const fixedDate = () => new Date(2026, 0, 2, 9, 5, 7, 42);

  test('matches winston treeFormat (timestamp, level color, category, depth, metadata)', () => {
    const lines = [];
    const log = createLogger({ level: 'debug', write: (l) => lines.push(l), now: fixedDate });

    log.debug('dbg', { category: 'tree' });
    log.info('plain');
    log.info('nested', { category: 'tree', depth: 2 });
    log.warn('with meta', { category: 'bpmn', depth: 1, foo: 'bar', n: 42 });
    log.error('boom', { category: 'tree' });

    expect(lines).toEqual([
      '09:05:07.042 \x1b[34mdebug\x1b[39m [tree] dbg',
      '09:05:07.042 \x1b[32minfo\x1b[39m  plain',
      '09:05:07.042 \x1b[32minfo\x1b[39m [tree]     nested',
      '09:05:07.042 \x1b[33mwarn\x1b[39m [bpmn]   with meta\n    {\n  "foo": "bar",\n  "n": 42\n}',
      '09:05:07.042 \x1b[31merror\x1b[39m [tree] boom',
    ]);
  });

  test('filters by npm log level hierarchy and ignores unknown levels', () => {
    const lines = [];
    const log = createLogger({ level: 'warn', write: (l) => lines.push(l), now: fixedDate });

    log.error('e');
    log.warn('w');
    log.info('i');
    log.debug('d');

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('error');
    expect(lines[1]).toContain('warn');

    const bogusLines = [];
    const bogus = createLogger({ level: 'bogus', write: (l) => bogusLines.push(l), now: fixedDate });
    bogus.error('e');
    bogus.info('i');
    expect(bogusLines).toEqual([]);
  });

  test('handles null/undefined metadata gracefully', () => {
    const lines = [];
    const log = createLogger({ level: 'info', write: (l) => lines.push(l), now: fixedDate });
    log.info('m1');
    log.info('m2', null);
    expect(lines).toEqual([
      '09:05:07.042 \x1b[32minfo\x1b[39m  m1',
      '09:05:07.042 \x1b[32minfo\x1b[39m  m2',
    ]);
  });

  test('exports expected API surface', () => {
    expect(typeof logger.info).toBe('function');
    expect(typeof createCategoryLogger).toBe('function');
    expect(typeof treeLogger.info).toBe('function');
    expect(typeof bpmnLogger.info).toBe('function');
    expect(typeof isLogEnabled).toBe('function');
  });
});

describe('subprocess env behavior (stdout, FNET_LOG_LEVEL, FNET_LOG_CATEGORIES)', () => {
  test('writes all levels to stdout (nothing to stderr) and defaults to info', () => {
    const res = runLogger(`
      import { treeLogger } from ${JSON.stringify(LOGGER_URL)};
      treeLogger.debug("d");
      treeLogger.info("i");
      treeLogger.warn("w");
      treeLogger.error("e");
    `);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const lines = res.stdout.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \x1b\[32minfo\x1b\[39m \[tree\] i$/);
    expect(lines[1]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \x1b\[33mwarn\x1b\[39m \[tree\] w$/);
    expect(lines[2]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \x1b\[31merror\x1b\[39m \[tree\] e$/);
  }, 60_000);

  test('honors FNET_LOG_LEVEL=debug', () => {
    const res = runLogger(`
      import { bpmnLogger } from ${JSON.stringify(LOGGER_URL)};
      bpmnLogger.debug("d");
      bpmnLogger.info("i");
    `, { FNET_LOG_LEVEL: 'debug' });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const lines = res.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \x1b\[34mdebug\x1b\[39m \[bpmn\] d$/);
  }, 60_000);

  test('honors FNET_LOG_CATEGORIES filtering', () => {
    const code = `
      import { isLogEnabled } from ${JSON.stringify(LOGGER_URL)};
      process.stdout.write(JSON.stringify({
        tree: isLogEnabled('tree'),
        bpmn: isLogEnabled('bpmn'),
        other: isLogEnabled('other'),
      }));
    `;

    expect(JSON.parse(runLogger(code).stdout)).toEqual({ tree: false, bpmn: false, other: false });
    expect(JSON.parse(runLogger(code, { FNET_LOG_CATEGORIES: 'tree,bpmn' }).stdout)).toEqual({ tree: true, bpmn: true, other: false });
    expect(JSON.parse(runLogger(code, { FNET_LOG_CATEGORIES: 'tree' }).stdout)).toEqual({ tree: true, bpmn: false, other: false });
  }, 60_000);
});
