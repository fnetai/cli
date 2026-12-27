import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolve a `CARGO_TARGET_DIR` for a Rust e2e test file (fnetai/cli#357).
 *
 * When `FNET_TEST_CARGO_TARGET_DIR` is set (e.g. in CI's `unit tests (rust e2e 1/3 to 3/3)` jobs),
 * all Rust e2e test files share that single target directory so heavy crates (`tokio`,
 * `serde`, `axum`, `rmcp`, `jsonschema`, ...) compile once per job rather than once per
 * file. In shared mode `owned` is `false` and `cleanup()` is a no-op so earlier files'
 * `afterAll` hooks do not wipe the cache for later files.
 *
 * When unset (local runs), creates an isolated temp directory (`owned: true`) that
 * `cleanup()` removes in `afterAll`.
 */
export function resolveTestCargoTargetDir(prefix) {
  const shared = process.env.FNET_TEST_CARGO_TARGET_DIR?.trim();
  if (shared) {
    const resolved = path.resolve(shared);
    fs.mkdirSync(resolved, { recursive: true });
    return { dir: fs.realpathSync(resolved), owned: false, cleanup: () => {} };
  }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return {
    dir,
    owned: true,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}
