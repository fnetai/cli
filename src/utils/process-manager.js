import { spawn } from 'node:child_process';

let isExiting = false;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isProcessGroupAlive(pid) {
  if (process.platform === 'win32') {
    return isPidAlive(pid);
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return isPidAlive(pid);
  }
}

/**
 * Terminate a process (and, when it leads its own process group, its descendants) without
 * `tree-kill`:
 * - On POSIX (macOS/Linux): signals the process group `-pid`. The whole process tree
 *   (children and grandchildren) is ONLY reached when the child was spawned with
 *   `detached: true` (making `pid` a process-group leader). For a child spawned with
 *   `detached: false` (sharing the caller's process group), `-pid` fails with `ESRCH` and
 *   this falls back to signaling `pid` alone — grandchildren survive. Callers that spawn
 *   interactive `detached: false` children and need full-tree cleanup (e.g. `@fnet/shell-flow`)
 *   must walk the ppid tree instead (such as `tree-kill`).
 * - On Windows: runs `taskkill /PID <pid> /T /F`, which terminates the full process tree
 *   regardless of `detached`.
 */
export async function killProcessTree(pid, signal = 'SIGTERM') {
  if (!pid || typeof pid !== 'number') return;

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
    });
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err?.code !== 'ESRCH') throw err;
    try {
      process.kill(pid, signal);
    } catch (innerErr) {
      if (innerErr?.code !== 'ESRCH') throw innerErr;
    }
  }
}

/**
 * Gracefully terminate `subprocess` (`SIGTERM`, wait 500 ms, then `SIGKILL` if still alive)
 * and exit with the corresponding signal status (`130` for `SIGINT`, `143` for `SIGTERM`,
 * `1` otherwise).
 *
 * On POSIX, this reaches the whole process tree (including grandchildren) ONLY when
 * `subprocess` was spawned with `detached: true` (process-group leader); for `detached: false`
 * only `subprocess.pid` is signalled and descendants survive.
 */
export async function terminateSubprocess(subprocess, signal) {
  if (isExiting) return;
  isExiting = true;

  // console.log(`Terminating subprocess (signal: ${signal || 'none'})...`);

  if (!subprocess.killed && subprocess.pid) {
    try {
      await killProcessTree(subprocess.pid, 'SIGTERM').catch(() => {
        // Ignore errors from SIGTERM - we'll try SIGKILL next if needed
      });

      await new Promise(resolve => setTimeout(resolve, 500));

      if (!subprocess.killed && isProcessGroupAlive(subprocess.pid)) {
        // console.log('Process still running, forcing termination...');
        await killProcessTree(subprocess.pid, 'SIGKILL').catch(() => {
          // Ignore errors - process might already be gone
        });
      }
    } catch (err) {
      // console.error(`Failed to terminate subprocess: ${err.message}`);
    }
  }

  await new Promise(resolve => setTimeout(resolve, 100));

  const exitCode = signal === 'SIGINT' ? 130 : (signal === 'SIGTERM' ? 143 : 1);
  process.exit(exitCode);
}

export function setupSignalHandlers(subprocess) {
  ['SIGINT', 'SIGTERM', 'SIGQUIT'].forEach(signal => {
    process.once(signal, async () => {
      await terminateSubprocess(subprocess, signal);
    });
  });

  process.on('uncaughtException', async (err) => {
    // console.error('Uncaught exception:', err);
    await terminateSubprocess(subprocess);
  });

  process.on('unhandledRejection', async (reason) => {
    // console.error('Unhandled promise rejection:', reason);
    await terminateSubprocess(subprocess);
  });

  subprocess.on('close', (code) => {
    if (!isExiting) {
      process.exit(code);
    }
  });
}

export function setupGlobalErrorHandlers() {
  process.on('uncaughtException', (err) => {
    // console.error('Uncaught exception at global level:', err);
    if (!isExiting) {
      isExiting = true;
      // console.log('Terminating due to uncaught exception...');
      setTimeout(() => process.exit(1), 500);
    }
  });

  process.on('unhandledRejection', (reason) => {
    // console.error('Unhandled promise rejection at global level:', reason);
    if (!isExiting) {
      isExiting = true;
      // console.log('Terminating due to unhandled promise rejection...');
      setTimeout(() => process.exit(1), 500);
    }
  });
}

export function isProcessExiting() {
  return isExiting;
}

export function setProcessExiting(value) {
  isExiting = value;
}
