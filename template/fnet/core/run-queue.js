/**
 * Deterministic single-FIFO-queue scheduler for Bun `parallel:` runs (fnetai/cli#468).
 *
 * Pure JS (no `node:*` imports) so generated browser bundles remain valid.
 * Zero allocation for flows without `parallel:` or `AbortSignal`.
 */

const CALLED_BY = Symbol.for('fnet.calledBy');
const MODULE_RUN = Symbol.for('fnet.moduleRun');
const BRANCH_OF = new WeakMap();
const WAIT_ABORT = new WeakMap();

let activeQueueCount = 0;
let activeUnorderedBranches = 0;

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
    signal.removeEventListener('abort', listener);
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
  if (activeQueueCount === 0 && activeUnorderedBranches === 0) return null;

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
  const branch = owner.unorderedScope ? owner.branch : owner;
  // A module callback (e.g. a form button's m::action) invoked while its enclosing step is
  // parked must not steal the parked turn or reserve a dangling ticket.
  if (block?.context?.module === true && branch?.turn?.parked) {
    return null;
  }
  return branch;
}

export function bindClosureBranch(c, block, branch, flow) {
  if (branch) {
    BRANCH_OF.set(block, branch);
    if (c) BRANCH_OF.set(c, branch);
    return;
  }
  if (activeUnorderedBranches === 0) return;
  const owner = findOwner(block, flow);
  if (owner) {
    BRANCH_OF.set(block, owner);
    if (c) BRANCH_OF.set(c, owner);
  }
}

export function registerChildBranch(block, branchOrScope) {
  if (!branchOrScope) return;
  BRANCH_OF.set(block, branchOrScope);
}

export function inheritBranch(workflow, context) {
  if ((activeQueueCount === 0 && activeUnorderedBranches === 0) || !context?.caller) return;
  let cur = context.caller;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (BRANCH_OF.has(cur)) {
      BRANCH_OF.set(workflow, BRANCH_OF.get(cur));
      return;
    }
    cur = cur.caller;
  }
}

export function finishRootFlow(workflow) {
  if (activeQueueCount === 0 || !workflow || workflow[CALLED_BY]) return;
  const owner = BRANCH_OF.get(workflow);
  const branch = owner?.unorderedScope ? owner.branch : owner;
  if (branch?.queue) {
    branch.queue.finishBranch(branch);
  }
}

let waitSeq = 0;

export function nextWaitSeq() {
  return ++waitSeq;
}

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

  /**
   * @param {AbortSignal|null} [signal]
   * @returns {{ queue: RunQueue, turn: any, ticket: any, didSignal: boolean, done: boolean, signal: AbortSignal|null, aborted: boolean, parkedCleanups: Set<Function>, onAbort: Function|null }}
   */
  createBranch(signal = null) {
    this.liveBranches++;
    const branch = {
      queue: this,
      turn: null,
      ticket: null,
      didSignal: false,
      done: false,
      signal: signal || null,
      aborted: false,
      parkedCleanups: new Set(),
      onAbort: null,
    };
    if (branch.signal && branch.signal !== this.signal) {
      if (branch.signal.aborted) {
        branch.aborted = true;
      } else {
        const onAbort = () => this.abortBranch(branch);
        branch.onAbort = onAbort;
        branch.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    return branch;
  }

  isBranchAborted(branch) {
    return Boolean(this.aborted || branch?.aborted || branch?.signal?.aborted);
  }

  abortBranch(branch) {
    if (!branch || branch.aborted || branch.done) return;
    branch.aborted = true;
    if (branch.onAbort && branch.signal) {
      branch.signal.removeEventListener('abort', branch.onAbort);
      branch.onAbort = null;
    }
    this.cancelTicket(branch);
    for (let i = this.ready.length - 1; i >= 0; i--) {
      const entry = this.ready[i];
      if (entry.branch === branch) {
        this.ready.splice(i, 1);
        entry.cancelled = true;
        if (entry.reject) entry.reject(makeStoppedError());
      }
    }
    const cleanups = Array.from(branch.parkedCleanups);
    branch.parkedCleanups.clear();
    for (const fn of cleanups) {
      this.parkedCleanups.delete(fn);
      fn();
    }
    if (branch.turn && !branch.turn.done) {
      this.releaseTurn(branch.turn, branch, false);
    }
    this.schedulePump();
    this.maybeCleanup();
  }

  finishBranch(branch) {
    if (!branch || branch.done) return;
    branch.done = true;
    if (branch.onAbort && branch.signal) {
      branch.signal.removeEventListener('abort', branch.onAbort);
      branch.onAbort = null;
    }
    if (branch.parkedCleanups?.size) {
      const cleanups = Array.from(branch.parkedCleanups);
      branch.parkedCleanups.clear();
      for (const fn of cleanups) {
        this.parkedCleanups.delete(fn);
      }
    }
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

  enqueue(branch) {
    if (this.isBranchAborted(branch)) return Promise.reject(makeStoppedError());
    return new Promise((resolve, reject) => {
      const entry = {
        branch,
        turn: null,
        resolve,
        reject,
        cancelled: false,
      };
      this.ready.push(entry);
      this.schedulePump();
    });
  }

  acquireTurn(branch) {
    if (this.isBranchAborted(branch)) return Promise.reject(makeStoppedError());

    // Already holding a turn: reuse if active, or re-enter cleanly if parked (e.g. a container
    // whose own expression awaited before entering its first child step).
    if (branch.turn && !branch.turn.done) {
      if (!branch.turn.parked) {
        return Promise.resolve(branch.turn);
      }
      return this.reenter(branch);
    }

    // Claim a previously reserved ticket placed synchronously on releaseTurn.
    if (branch.ticket) {
      const ticket = branch.ticket;
      branch.ticket = null;
      if (ticket.cancelled) {
        return this.enqueue(branch);
      }
      if (ticket.turn) {
        const turn = ticket.turn;
        ticket.turn = null;
        if (!turn.done) {
          branch.turn = turn;
          this.armWatcher(turn);
          return Promise.resolve(turn);
        }
        return this.enqueue(branch);
      }
      return new Promise((resolve, reject) => {
        ticket.resolve = resolve;
        ticket.reject = reject;
      });
    }

    return this.enqueue(branch);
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

  reenter(branch) {
    if (this.isBranchAborted(branch)) return Promise.reject(makeStoppedError());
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
    return this.enqueue(branch);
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

    if (reserveNext && branch && !branch.done && !this.isBranchAborted(branch)) {
      const ticket = {
        branch,
        turn: null,
        resolve: null,
        reject: null,
        cancelled: false,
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
      if (entry.cancelled || entry.branch?.done || entry.branch?.aborted) {
        continue;
      }
      const turn = {
        branch: entry.branch,
        done: false,
        parked: false,
        reentered: false,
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
    if (this.isBranchAborted(branch)) return Promise.reject(makeStoppedError());

    if (!(Number(delay) > 0)) {
      branch.didSignal = false;
      return branch.ticket ? this.acquireTurn(branch) : this.reenter(branch);
    }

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
        branch.parkedCleanups?.delete(cleanup);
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
        branch.parkedCleanups?.delete(cleanup);
        if (extraPark) {
          extraPark = false;
          this.parkedCount = Math.max(0, this.parkedCount - 1);
        }
        if (this.isBranchAborted(branch)) {
          reject(makeStoppedError());
          return;
        }
        // Rule 2: waking from sleep clears didSignal so the step keeps its turn into the next step.
        branch.didSignal = false;
        this.reenter(branch).then(resolve, reject);
      }, delay);

      this.parkedCleanups.add(cleanup);
      branch.parkedCleanups?.add(cleanup);
    });
  }

  parkWait(branch, onAbort) {
    if (this.isBranchAborted(branch)) {
      onAbort?.();
      return () => null;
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

    let ended = false;
    const cleanup = () => {
      if (ended) return;
      ended = true;
      this.parkedCleanups.delete(cleanup);
      branch.parkedCleanups?.delete(cleanup);
      if (extraPark) {
        extraPark = false;
        this.parkedCount = Math.max(0, this.parkedCount - 1);
      }
      onAbort?.();
    };

    this.parkedCleanups.add(cleanup);
    branch.parkedCleanups?.add(cleanup);

    // Idempotent release for every way out of a wait: signal, form answer/click, jump, back, error.
    return ({ reenter = false } = {}) => {
      if (ended) return null;
      ended = true;
      this.parkedCleanups.delete(cleanup);
      branch.parkedCleanups?.delete(cleanup);
      if (extraPark) {
        extraPark = false;
        this.parkedCount = Math.max(0, this.parkedCount - 1);
      }
      if (reenter && !this.isBranchAborted(branch)) {
        // Synchronously decrements parkedCount (if branch.turn.parked) and pushes branch onto ready.
        return this.reenter(branch);
      }
      if (branch.turn && !branch.turn.done) {
        this.releaseTurn(branch.turn, branch, false);
      } else {
        this.maybeCleanup();
      }
      return null;
    };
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

function normalizeParallelError(strategy, err, aborted) {
  if (strategy === 'any' && aborted && err?.name === 'AggregateError') {
    return makeStoppedError();
  }
  return err;
}

function createChildSignal(parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;
  return { controller, signal };
}

/**
 * Race a promise against an AbortSignal. On abort, rejects immediately with RUN_STOPPED and
 * swallows any late rejection of `promise` so unlistening async functions never hang a
 * cancelled branch or emit unhandled rejections.
 */
export function raceSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(makeStoppedError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      Promise.resolve(promise).catch(() => {});
      reject(makeStoppedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Wrap a flow module (`Symbol.for('fnet.moduleRun')`) so it runs with the calling step's
 * `engine` and parent `block`, releasing the caller's active turn first to match Rust's
 * `begin_leaf` -> `begin_container` yield boundary. Non-module targets are returned unchanged.
 */
export function forCaller(lib, engine, block) {
  const moduleRun = lib?.[MODULE_RUN];
  if (typeof moduleRun !== 'function') return lib;
  const run = function (...args) {
    const branch = resolveBranch(block, block?.context?.flow);
    if (branch?.turn && !branch.turn.done && !branch.turn.parked) {
      branch.queue.releaseTurn(branch.turn, branch, true);
    }
    return moduleRun(engine, block).apply(this, args);
  };
  run[MODULE_RUN] = moduleRun;
  return run;
}

/**
 * Race a non-module `call:` result against `signal`; flow modules already received the caller's
 * `engine` via `forCaller` so their inner steps observe cancellation and teardown is awaited.
 */
export function raceCall(callLib, result, signal) {
  return callLib?.[MODULE_RUN] ? result : raceSignal(result, signal);
}

/**
 * Iterate an async or sync iterable while racing each `next()` and yielded value against `signal`.
 * When `signal` is aborted, `iterator.return()` runs fire-and-forget (errors swallowed) so hanging
 * iterables never stall a cancelled `parallel:` branch. When uncancelled, `return()` is awaited
 * on early exit (body error or `return:`), and is not called when `next()` itself threw.
 */
export async function* iterateWithStop(iterable, signal) {
  const getIter = iterable?.[Symbol.asyncIterator] || iterable?.[Symbol.iterator];
  if (typeof getIter !== 'function') {
    for await (const item of iterable) yield item;
    return;
  }
  const iterator = getIter.call(iterable);
  let closed = false;
  const closeIterator = () => {
    if (closed) return;
    closed = true;
    let ret;
    try {
      ret = iterator?.return;
    } catch (e) {
      if (signal?.aborted) return;
      throw e;
    }
    if (typeof ret !== 'function') return;
    if (signal?.aborted) {
      try {
        Promise.resolve(ret.call(iterator)).catch(() => {});
      } catch {}
      return;
    }
    let retPromise;
    try {
      retPromise = ret.call(iterator);
    } catch (e) {
      if (signal?.aborted) return;
      throw e;
    }
    return raceSignal(retPromise, signal);
  };
  let completed = false;
  let nextThrew = false;
  try {
    while (true) {
      if (signal?.aborted) {
        closeIterator();
        throw makeStoppedError();
      }
      let step;
      try {
        step = await raceSignal(iterator.next(), signal);
      } catch (err) {
        if (signal?.aborted) {
          closeIterator();
        } else {
          nextThrew = true;
        }
        throw err;
      }
      if (step?.done) {
        completed = true;
        return;
      }
      let value;
      try {
        value = await raceSignal(step?.value, signal);
      } catch (err) {
        if (signal?.aborted) {
          closeIterator();
        }
        throw err;
      }
      yield value;
    }
  } finally {
    if (!completed && !nextThrew) {
      await closeIterator();
    }
  }
}

export async function runParallel({
  block,
  flow,
  engine,
  unordered = false,
  strategy = 'all',
  cancel = false,
  waitOnCancel = false,
  detached,
  makeRunners,
}) {
  if (!makeRunners.length) {
    return [];
  }

  const makeCancelCoordinator = (parentSignal) => {
    const childControls = cancel ? makeRunners.map(() => createChildSignal(parentSignal)) : null;
    let decided = false;
    const cancelSiblings = (winnerIdx) => {
      if (!cancel || decided) return;
      decided = true;
      for (let j = 0; j < childControls.length; j++) {
        if (j === winnerIdx) continue;
        childControls[j].controller.abort();
      }
    };
    const onBranchDone = (idx, isError) => {
      if (!cancel || decided) return;
      if (strategy === 'race') cancelSiblings(idx);
      else if (strategy === 'any') { if (!isError) cancelSiblings(idx); }
      else if (strategy === 'all') { if (isError) cancelSiblings(idx); }
    };
    const childEngineOf = (idx) => {
      if (!cancel) return engine;
      const sig = childControls[idx].signal;
      return typeof engine?.withSignal === 'function' ? engine.withSignal(sig) : engine;
    };
    return { childControls, onBranchDone, childEngineOf };
  };

  if (unordered) {
    const finishUnorderedScope = (scope) => {
      activeUnorderedBranches = Math.max(0, activeUnorderedBranches - 1);
      if (scope.branch?.queue) {
        scope.branch.queue.finishBranch(scope.branch);
      }
    };
    const runUnordered = (fn, scope) => {
      activeUnorderedBranches++;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        finishUnorderedScope(scope);
      };
      let p;
      try {
        p = fn(scope);
      } catch (e) {
        cleanup();
        throw e;
      }
      Promise.resolve(p).then(cleanup, cleanup);
      return p;
    };

    if (!cancel && !waitOnCancel) {
      const promises = makeRunners.map((fn) => {
        const scope = { unorderedScope: true, branch: null };
        return trackDetached(detached, runUnordered(fn, scope));
      });
      let result;
      try {
        result = await applyStrategy(strategy, promises);
      } catch (e) {
        throw normalizeParallelError(strategy, e, Boolean(engine?.signal?.aborted));
      }
      if (engine?.signal?.aborted) {
        throw makeStoppedError();
      }
      return result;
    }

    if (!cancel && waitOnCancel) {
      const promises = makeRunners.map((fn) => {
        const scope = { unorderedScope: true, branch: null };
        return trackDetached(detached, runUnordered(fn, scope));
      });
      let result;
      let err;
      let failed = false;
      try {
        result = await applyStrategy(strategy, promises);
      } catch (e) {
        failed = true;
        err = normalizeParallelError(strategy, e, Boolean(engine?.signal?.aborted));
      } finally {
        if (engine?.signal?.aborted) {
          await Promise.allSettled(promises);
        }
      }
      if (failed) throw err;
      if (engine?.signal?.aborted) throw makeStoppedError();
      return result;
    }

    const coord = makeCancelCoordinator(engine?.signal);
    const promises = makeRunners.map((fn, idx) => {
      const scope = { unorderedScope: true, branch: null };
      const childEngine = coord.childEngineOf(idx);
      activeUnorderedBranches++;
      return trackDetached(
        detached,
        (async () => {
          try {
            const val = await fn(scope, childEngine);
            coord.onBranchDone(idx, false);
            return val;
          } catch (branchErr) {
            coord.onBranchDone(idx, true);
            throw branchErr;
          } finally {
            finishUnorderedScope(scope);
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
      err = normalizeParallelError(strategy, e, Boolean(engine?.signal?.aborted));
    } finally {
      await Promise.allSettled(promises);
    }
    if (failed) throw err;
    if (engine?.signal?.aborted) throw makeStoppedError();
    return result;
  }

  const owner = findOwner(block, flow);
  let parentBranch = owner?.unorderedScope ? owner.branch : owner;
  let queue;

  if (!parentBranch) {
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

  if (queue.isBranchAborted(parentBranch)) {
    throw makeStoppedError();
  }

  const inheritedBranchSignal = parentBranch?.signal && parentBranch.signal !== queue.signal
    ? parentBranch.signal
    : null;
  const coord = makeCancelCoordinator(engine?.signal || inheritedBranchSignal);

  // Create child branches and enqueue their initial turns in written order before parking parent.
  const childBranches = makeRunners.map((_, idx) =>
    queue.createBranch(cancel ? coord.childControls[idx].signal : inheritedBranchSignal)
  );
  const childStarts = childBranches.map((childBranch) => queue.enqueue(childBranch));

  // Park parent immediately so siblings behind it in the queue keep their order (Rule 1, Row 3).
  if (parentBranch.turn && !parentBranch.turn.done && !parentBranch.turn.parked) {
    queue.parkNow(parentBranch.turn);
  }

  const promises = makeRunners.map((fn, idx) => {
    const childBranch = childBranches[idx];
    const startTurn = childStarts[idx];
    const childEngine = coord.childEngineOf(idx);
    return trackDetached(
      detached,
      (async () => {
        try {
          await startTurn;
          const val = await fn(childBranch, childEngine);
          coord.onBranchDone(idx, false);
          return val;
        } catch (branchErr) {
          coord.onBranchDone(idx, true);
          throw branchErr;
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
    err = normalizeParallelError(
      strategy,
      e,
      queue.isBranchAborted(parentBranch) || Boolean(engine?.signal?.aborted)
    );
  } finally {
    if (cancel || (waitOnCancel && (queue.isBranchAborted(parentBranch) || engine?.signal?.aborted))) {
      await Promise.allSettled(promises);
    }
  }

  if (!queue.isBranchAborted(parentBranch)) {
    // Re-enter at back behind remaining siblings (Q3/Q5: Rows 16, 24, 25, 26).
    await queue.reenter(parentBranch);
  } else if (!failed) {
    // When aborted during applyStrategy, aborted child promises normally cause applyStrategy
    // to reject with RUN_STOPPED (failed === true). If children settled right before abort,
    // reject explicitly here instead of re-entering an aborted queue.
    throw makeStoppedError();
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
