/**
 * Direct unit tests for `template/fnet/core/run-queue.js` (no build required).
 * Checks internal queue counters (`readyCount`, `parkedCount`, `active`, `hasAbortListener`)
 * across turn order, park/wake, ending while parked, abort, and 10,000 branches.
 */
import { describe, test, expect } from 'bun:test';
import { RunQueue } from '../template/fnet/core/run-queue.js';

describe('RunQueue unit tests (#468)', () => {
  test('FIFO turn order and clean drain leave zero counters and no abort listener', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    const log = [];

    const a = q.createBranch();
    const b = q.createBranch();
    expect(q.hasAbortListener).toBe(true);

    const runA = (async () => {
      try {
        for (const tag of ['A1', 'A2', 'A3']) {
          const t = await q.acquireTurn(a);
          log.push(tag);
          q.releaseTurn(t, a, true);
        }
      } finally {
        q.finishBranch(a);
      }
    })();

    const runB = (async () => {
      try {
        for (const tag of ['B1', 'B2', 'B3']) {
          const t = await q.acquireTurn(b);
          log.push(tag);
          q.releaseTurn(t, b, true);
        }
      } finally {
        q.finishBranch(b);
      }
    })();

    await Promise.all([runA, runB]);
    expect(log).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3']);
    expect(q.readyCount).toBe(0);
    expect(q.parkedCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  });

  test('park and wake via sleep clears parkedCount and preserves FIFO order', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    const log = [];
    const a = q.createBranch();
    const b = q.createBranch();

    const runA = (async () => {
      try {
        const t = await q.acquireTurn(a);
        log.push('A1');
        await q.sleep(10, a);
        log.push('A2');
        q.releaseTurn(a.turn || t, a, false);
      } finally {
        q.finishBranch(a);
      }
    })();

    const runB = (async () => {
      try {
        for (const tag of ['B1', 'B2']) {
          const t = await q.acquireTurn(b);
          log.push(tag);
          q.releaseTurn(t, b, true);
        }
      } finally {
        q.finishBranch(b);
      }
    })();

    await Promise.all([runA, runB]);
    expect(log).toEqual(['A1', 'B1', 'B2', 'A2']);
    expect(q.readyCount).toBe(0);
    expect(q.parkedCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  });

  test('park and wake via sleep(0) re-enters FIFO behind siblings without a real timer', async () => {
    const origSetTimeout = globalThis.setTimeout;
    let timerCalls = 0;
    globalThis.setTimeout = (...args) => {
      timerCalls++;
      return origSetTimeout(...args);
    };
    try {
      const ac = new AbortController();
      const q = new RunQueue({}, ac.signal);
      const log = [];
      const a = q.createBranch();
      const b = q.createBranch();

      const runA = (async () => {
        try {
          const t = await q.acquireTurn(a);
          log.push('A1');
          await q.sleep(0, a);
          log.push('A2');
          q.releaseTurn(a.turn || t, a, false);
        } finally {
          q.finishBranch(a);
        }
      })();

      const runB = (async () => {
        try {
          for (const tag of ['B1', 'B2']) {
            const t = await q.acquireTurn(b);
            log.push(tag);
            q.releaseTurn(t, b, true);
          }
        } finally {
          q.finishBranch(b);
        }
      })();

      await Promise.all([runA, runB]);
      expect(log).toEqual(['A1', 'B1', 'A2', 'B2']);
      expect(timerCalls).toBe(0);
      expect(q.readyCount).toBe(0);
      expect(q.parkedCount).toBe(0);
      expect(q.active).toBeNull();
      expect(q.hasAbortListener).toBe(false);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test('finishing a branch while its turn is parked decrements parkedCount to 0', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    const a = q.createBranch();

    const t = await q.acquireTurn(a);
    q.parkNow(t);
    expect(q.parkedCount).toBe(1);
    expect(q.active).toBeNull();

    q.finishBranch(a);
    expect(q.parkedCount).toBe(0);
    expect(q.readyCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  });

  test('abort rejects queued and parked branches with RUN_STOPPED and removes listener', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    const a = q.createBranch();
    const b = q.createBranch();

    await q.acquireTurn(a);
    const sleepP = q.sleep(5000, a).catch((e) => e);
    const waitP = q.acquireTurn(b).catch((e) => e);

    expect(q.parkedCount).toBe(1);
    ac.abort();

    const [e1, e2] = await Promise.all([sleepP, waitP]);
    expect(e1?.code).toBe('RUN_STOPPED');
    expect(e2?.code).toBe('RUN_STOPPED');
    expect(q.readyCount).toBe(0);
    expect(q.parkedCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  });

  test('acquireTurn on a parked turn re-enters and clears parkedCount and abort listener', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    const a = q.createBranch();

    const t1 = await q.acquireTurn(a);
    q.parkNow(t1);
    expect(q.parkedCount).toBe(1);
    expect(q.hasAbortListener).toBe(true);

    const t2 = await q.acquireTurn(a);
    expect(t2).not.toBe(t1);
    expect(q.parkedCount).toBe(0);
    q.releaseTurn(t2, a, false);
    q.finishBranch(a);

    expect(q.readyCount).toBe(0);
    expect(q.parkedCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  });

  test('10,000 short branches drain with zero leaked tickets, parkedCount, or listeners', async () => {
    const ac = new AbortController();
    const q = new RunQueue({}, ac.signal);
    let done = 0;

    const runs = Array.from({ length: 10_000 }, async () => {
      const br = q.createBranch();
      try {
        const t = await q.acquireTurn(br);
        done++;
        // Reserve a next-step ticket like a block exiting its container, then immediately finish.
        q.releaseTurn(t, br, true);
      } finally {
        q.finishBranch(br);
      }
    });

    await Promise.all(runs);
    expect(done).toBe(10_000);
    expect(q.readyCount).toBe(0);
    expect(q.parkedCount).toBe(0);
    expect(q.active).toBeNull();
    expect(q.hasAbortListener).toBe(false);
  }, 15_000);
});
