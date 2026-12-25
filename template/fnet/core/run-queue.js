/**
 * Deterministic single-FIFO-queue scheduler for Bun `parallel:` runs (fnetai/cli#468).
 *
 * Pure JS (no `node:*` imports) so generated browser bundles remain valid.
 * Zero allocation for flows without `parallel:` or `AbortSignal`.
 */

const CALLED_BY = Symbol.for('fnet.calledBy');
const BRANCH_OF = new WeakMap();
const WAIT_ABORT = new WeakMap();

let activeQueueCount = 0;

const scheduleMacrotask =
  typeof setImmediate === 'function'
    ? (fn) => setImmediate(fn)
    : (fn) => setTimeout(fn, 0);

const cancelMacrotask =
  typeof clearImmediate === 'function'
    ? (id) => clearImmediate(id)
    : (id) => clearTimeout(id);

export function makeStoppedError() {
  return Object.assign(new Error('The run was stopped.'), { code: 'RUN_STOPPED' });
}

export function attachWaitAbort(wait, signal, onAbort) {
  if (!signal) return;
  if (signal.aborted) {
    onAbort();
    return;
  }
  const listener = () => {
    WAIT_ABORT.delete(wait);
    onAbort();
  };
  WAIT_ABORT.set(wait, { signal, listener });
  signal.addEventListener('abort', listener, { once: true });
}

export function detachWaitAbort(wait) {
  const rec = WAIT_ABORT.get(wait);
  if (!rec) return;
  WAIT_ABORT.delete(wait);
  rec.signal.removeEventListener('abort', rec.listener);
}

function rootFlowOf(flow) {
  let f = flow;
  const seen = new Set();
  while (f && f[CALLED_BY] && !seen.has(f)) {
    seen.add(f);
    f = f[CALLED_BY];
  }
  return f;
}

/**
 * Find the nearest branch or unordered scope owning `block`, or null if no queue is active.
 */
function findOwner(block, flow) {
  if (activeQueueCount === 0) return null;

  let cur = block;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (BRANCH_OF.has(cur)) {
      return BRANCH_OF.get(cur);
    }
    cur = cur.context?.parent;
  }

  let f = flow;
  while (f && !seen.has(f)) {
    seen.add(f);
    if (BRANCH_OF.has(f)) {
      return BRANCH_OF.get(f);
    }
    f = f[CALLED_BY];
  }
  return null;
}

export function resolveBranch(block, flow) {
  if (activeQueueCount === 0) return null;
  const owner = findOwner(block, flow);
  if (!owner) return null;
  if (owner.unorderedScope) return owner.branch;
  return owner;
}

export function bindClosureBranch(c, block, branch) {
  if (!branch) return;
  BRANCH_OF.set(block, branch);
  if (c) BRANCH_OF.set(c, branch);
}

export function registerChildBranch(block, branchOrScope) {
  if (!branchOrScope) return;
  BRANCH_OF.set(block, branchOrScope);
}

export function inheritBranch(workflow, context) {
  if (activeQueueCount === 0 || !context?.caller) return;
  const owner = BRANCH_OF.get(context.caller);
  if (owner) BRANCH_OF.set(workflow, owner);
}

export function finishRootFlow(workflow) {
  if (activeQueueCount === 0 || !workflow || workflow[CALLED_BY]) return;
  const owner = BRANCH_OF.get(workflow);
  const branch = owner?.unorderedScope ? owner.branch : owner;
  if (branch?.queue) {
    branch.queue.finishBranch(branch);
  }
}

export function nextWaitSeq(flow) {
  if (activeQueueCount > 0) {
    const owner = findOwner(null, flow);
    const branch = owner?.unorderedScope ? owner.branch : owner;
    if (branch?.queue) {
      return ++branch.queue.waitSeq;
    }
  }
  // Fallback monotonic counter when no queue is active
  return ++globalWaitSeq;
}

let globalWaitSeq = 0;

class RunQueue {
  constructor(engine, signal) {
    this.engine = engine || null;
    this.signal = signal || engine?.signal || null;
    this.ready = [];
    this.active = null;
    this.parkedCount = 0;
    this.microStreak = 0;
    this.yieldEvery = 64;
    this.pumpScheduled = false;
    this.waitSeq = 0;
    this.parkedCleanups = new Set();
    this.aborted = false;
    this.cleaned = false;
    this.liveBranches = 0;
    this.onAbort = null;

    activeQueueCount++;

    if (this.signal) {
      if (this.signal.aborted) {
        this.abort();
      } else {
        this.onAbort = () => this.abort();
        this.signal.addEventListener('abort', this.onAbort, { once: true });
      }
    }
  }

  get readyCount() {
    return this.ready.length;
  }

  get hasAbortListener() {
    return this.onAbort !== null;
  }

  createBranch() {
    this.liveBranches++;
    return {
      queue: this,
      turn: null,
      ticket: null,
      didSignal: false,
      done: false,
    };
  }

  finishBranch(branch) {
    if (!branch || branch.done) return;
    branch.done = true;
    this.cancelTicket(branch);
    if (branch.turn && !branch.turn.done) {
      this.releaseTurn(branch.turn, branch, false);
    }
    this.liveBranches = Math.max(0, this.liveBranches - 1);
    this.maybeCleanup();
  }

  maybeCleanup() {
    if (this.cleaned) return;
    if (
      this.liveBranches === 0 &&
      this.parkedCount === 0 &&
      this.ready.length === 0 &&
      !this.active
    ) {
      this.cleaned = true;
      if (this.onAbort && this.signal) {
        this.signal.removeEventListener('abort', this.onAbort);
        this.onAbort = null;
      }
      activeQueueCount = Math.max(0, activeQueueCount - 1);
    }
  }

  enqueue(branch, waited = false) {
    if (this.aborted) return Promise.reject(makeStoppedError());
    return new Promise((resolve, reject) => {
      const entry = {
        branch,
        turn: null,
        resolve,
        reject,
        cancelled: false,
        waited,
      };
      this.ready.push(entry);
      this.schedulePump();
    });
  }

  acquireTurn(branch) {
    if (this.aborted) return Promise.reject(makeStoppedError());

    // Already holding an active turn (transparent container handoff or Rule 2 kept turn).
    if (branch.turn && !branch.turn.done && !branch.turn.parked) {
      return Promise.resolve(branch.turn);
    }

    // Claim a previously reserved ticket placed synchronously on releaseTurn.
    if (branch.ticket) {
      const ticket = branch.ticket;
      branch.ticket = null;
      if (ticket.cancelled) {
        return this.enqueue(branch, false);
      }
      if (ticket.turn) {
        const turn = ticket.turn;
        ticket.turn = null;
        if (!turn.done) {
          branch.turn = turn;
          this.armWatcher(turn);
          return Promise.resolve(turn);
        }
        return this.enqueue(branch, false);
      }
      return new Promise((resolve, reject) => {
        ticket.resolve = resolve;
        ticket.reject = reject;
      });
    }

    return this.enqueue(branch, false);
  }

  armWatcher(turn) {
    if (!turn || turn.watcher !== null || turn.done || turn.parked) return;
    turn.watcher = scheduleMacrotask(() => {
      turn.watcher = null;
      if (turn.done || turn.parked || this.active !== turn) return;
      if (turn.branch?.done) {
        this.releaseTurn(turn, turn.branch, false);
        return;
      }
      this.parkNow(turn);
    });
  }

  clearWatcher(turn) {
    if (turn && turn.watcher !== null) {
      cancelMacrotask(turn.watcher);
      turn.watcher = null;
    }
  }

  parkNow(turn) {
    if (!turn || turn.done || turn.parked) return;
    this.clearWatcher(turn);
    turn.parked = true;
    this.parkedCount++;
    if (this.active === turn) {
      this.active = null;
    }
    this.schedulePump();
  }

  reenter(branch, { waited = true } = {}) {
    if (this.aborted) return Promise.reject(makeStoppedError());
    const oldTurn = branch.turn;
    if (oldTurn) {
      this.clearWatcher(oldTurn);
      if (oldTurn.parked && !oldTurn.reentered) {
        oldTurn.reentered = true;
        oldTurn.done = true;
        this.parkedCount = Math.max(0, this.parkedCount - 1);
      } else if (!oldTurn.done) {
        oldTurn.done = true;
        if (this.active === oldTurn) this.active = null;
      }
      branch.turn = null;
    }
    this.cancelTicket(branch);
    return this.enqueue(branch, waited);
  }

  releaseTurn(turn, branch, reserveNext = true) {
    if (!turn || turn.done) return;
    this.clearWatcher(turn);
    turn.done = true;
    if (turn.parked && !turn.reentered) {
      turn.reentered = true;
      this.parkedCount = Math.max(0, this.parkedCount - 1);
    }
    if (this.active === turn) {
      this.active = null;
    }
    if (branch && branch.turn === turn) {
      branch.turn = null;
    }

    if (reserveNext && branch && !branch.done && !this.aborted) {
      const ticket = {
        branch,
        turn: null,
        resolve: null,
        reject: null,
        cancelled: false,
        waited: false,
      };
      this.ready.push(ticket);
      branch.ticket = ticket;
    }

    this.schedulePump();
    this.maybeCleanup();
  }

  cancelTicket(branch) {
    const ticket = branch?.ticket;
    if (!ticket) return;
    branch.ticket = null;
    ticket.cancelled = true;
    if (ticket.turn && !ticket.turn.done) {
      this.releaseTurn(ticket.turn, null, false);
    }
  }

  schedulePump() {
    if (this.pumpScheduled || this.active || this.aborted || this.ready.length === 0) {
      return;
    }
    this.pumpScheduled = true;
    const run = () => {
      this.pumpScheduled = false;
      this.pump();
    };
    if (this.parkedCount > 0 || this.microStreak >= this.yieldEvery) {
      this.microStreak = 0;
      scheduleMacrotask(run);
    } else {
      this.microStreak++;
      queueMicrotask(run);
    }
  }

  pump() {
    while (!this.active && !this.aborted && this.ready.length > 0) {
      const entry = this.ready.shift();
      if (entry.cancelled || entry.branch?.done) {
        continue;
      }
      const turn = {
        branch: entry.branch,
        done: false,
        parked: false,
        reentered: false,
        waited: entry.waited === true,
        watcher: null,
      };
      this.active = turn;

      if (entry.resolve) {
        entry.branch.turn = turn;
        this.armWatcher(turn);
        entry.resolve(turn);
        break;
      } else {
        // Reserved placeholder ticket not yet claimed by the next step.
        entry.turn = turn;
        this.armWatcher(turn);
        break;
      }
    }
    this.maybeCleanup();
  }

  sleep(delay, branch) {
    if (this.aborted) return Promise.reject(makeStoppedError());

    let extraPark = false;
    if (branch.turn && !branch.turn.done && !branch.turn.parked) {
      this.parkNow(branch.turn);
    } else if (!branch.turn?.parked) {
      this.cancelTicket(branch);
      this.parkedCount++;
      extraPark = true;
    }

    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.parkedCleanups.delete(cleanup);
        if (extraPark) {
          extraPark = false;
          this.parkedCount = Math.max(0, this.parkedCount - 1);
        }
        reject(makeStoppedError());
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.parkedCleanups.delete(cleanup);
        if (extraPark) {
          extraPark = false;
          this.parkedCount = Math.max(0, this.parkedCount - 1);
        }
        if (this.aborted) {
          reject(makeStoppedError());
          return;
        }
        // Rule 2: waking from sleep clears didSignal so the step keeps its turn into the next step.
        branch.didSignal = false;
        this.reenter(branch, { waited: true }).then(resolve, reject);
      }, delay);

      this.parkedCleanups.add(cleanup);
    });
  }

  parkForWait(branch, wait) {
    if (this.aborted) {
      wait.left = true;
      wait.flow?.stopWaiting?.(wait);
      return Promise.reject(makeStoppedError());
    }

    // Rule 2: a step that both signalled and parked on wait clears didSignal so wakeup keeps its turn.
    branch.didSignal = false;

    let extraPark = false;
    if (branch.turn && !branch.turn.done && !branch.turn.parked) {
      this.parkNow(branch.turn);
    } else if (!branch.turn?.parked) {
      this.cancelTicket(branch);
      this.parkedCount++;
      extraPark = true;
    }

    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        this.parkedCleanups.delete(cleanup);
        wait._onSignal = null;
        wait.left = true;
        wait.flow?.stopWaiting?.(wait);
        if (extraPark) {
          extraPark = false;
          this.parkedCount = Math.max(0, this.parkedCount - 1);
        }
        reject(makeStoppedError());
      };

      wait._onSignal = () => {
        if (done) return;
        done = true;
        this.parkedCleanups.delete(cleanup);
        wait._onSignal = null;
        wait.signalled = true;
        if (extraPark) {
          extraPark = false;
          this.parkedCount = Math.max(0, this.parkedCount - 1);
        }
        // Synchronously enqueue onto ready in exact waitSeq order ahead of the signaller.
        this.reenter(branch, { waited: true }).then(resolve, reject);
      };

      this.parkedCleanups.add(cleanup);
    });
  }

  abort() {
    if (this.aborted) return;
    this.aborted = true;

    if (this.active) {
      this.clearWatcher(this.active);
      this.active.done = true;
      this.active = null;
    }

    const pending = this.ready.splice(0, this.ready.length);
    for (const entry of pending) {
      if (entry.reject) {
        entry.reject(makeStoppedError());
      }
    }

    const cleanups = Array.from(this.parkedCleanups);
    this.parkedCleanups.clear();
    for (const fn of cleanups) {
      fn();
    }
    this.parkedCount = 0;

    if (!this.cleaned) {
      this.cleaned = true;
      if (this.onAbort && this.signal) {
        this.signal.removeEventListener('abort', this.onAbort);
        this.onAbort = null;
      }
      activeQueueCount = Math.max(0, activeQueueCount - 1);
    }
  }
}

function trackDetached(detached, p) {
  if (!detached) return p;
  let t;
  t = p.then(
    () => {
      detached.delete(t);
    },
    () => {
      detached.delete(t);
    }
  );
  detached.add(t);
  return p;
}

async function applyStrategy(strategy, promises) {
  if (strategy === 'race') {
    return [await Promise.race(promises)];
  }
  if (strategy === 'any') {
    return [await Promise.any(promises)];
  }
  if (strategy === 'allsettled') {
    const settled = await Promise.allSettled(promises);
    return settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
  }
  return await Promise.all(promises);
}

export async function runParallel({
  block,
  flow,
  engine,
  unordered = false,
  strategy = 'all',
  detached,
  makeRunners,
}) {
  if (!makeRunners.length) {
    return [];
  }

  if (unordered) {
    const promises = makeRunners.map((fn) => {
      const scope = { unorderedScope: true, branch: null };
      return trackDetached(detached, fn(scope));
    });
    return await applyStrategy(strategy, promises);
  }

  const owner = findOwner(block, flow);
  let parentBranch = owner?.unorderedScope ? owner.branch : owner;
  let queue;
  const isNewQueue = !parentBranch;

  if (isNewQueue) {
    queue = new RunQueue(engine, engine?.signal);
    parentBranch = queue.createBranch();
    if (owner?.unorderedScope) {
      owner.branch = parentBranch;
    } else {
      const root = rootFlowOf(flow);
      if (root) BRANCH_OF.set(root, parentBranch);
    }
    if (block) BRANCH_OF.set(block, parentBranch);
    await queue.acquireTurn(parentBranch);
  } else {
    queue = parentBranch.queue;
  }

  if (queue.aborted) {
    throw makeStoppedError();
  }

  // Create child branches and enqueue their initial turns in written order before parking parent.
  const childBranches = makeRunners.map(() => queue.createBranch());
  const childStarts = childBranches.map((childBranch) => queue.enqueue(childBranch, false));

  // Park parent immediately so siblings behind it in the queue keep their order (Rule 1, Row 3).
  if (parentBranch.turn && !parentBranch.turn.done && !parentBranch.turn.parked) {
    queue.parkNow(parentBranch.turn);
  }

  const promises = makeRunners.map((fn, idx) => {
    const childBranch = childBranches[idx];
    const startTurn = childStarts[idx];
    return trackDetached(
      detached,
      (async () => {
        try {
          await startTurn;
          return await fn(childBranch);
        } finally {
          queue.finishBranch(childBranch);
        }
      })()
    );
  });

  let result;
  let err;
  let failed = false;
  try {
    result = await applyStrategy(strategy, promises);
  } catch (e) {
    failed = true;
    err = e;
  }

  if (!queue.aborted) {
    // Re-enter at back behind remaining siblings (Q3/Q5: Rows 16, 24, 25, 26).
    // When this call created the queue, the outer block's captured `_qBranch` is null so its
    // `finally` will not consume `waited`; pass `waited: false` so the next step / except:
    // yields cleanly after its single turn (Rows 25, 26). For nested parallels, the outer
    // block's `finally` consumes `waited: true` and hands the turn straight to the next step.
    await queue.reenter(parentBranch, { waited: !isNewQueue });
  }

  if (failed) throw err;
  return result;
}

export { RunQueue };

export function sleep(delay, signal, branch) {
  if (branch?.queue) {
    return branch.queue.sleep(delay, branch);
  }
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, delay));
  }
  if (signal.aborted) {
    return Promise.reject(makeStoppedError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeStoppedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
