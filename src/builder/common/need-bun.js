import which from './which.js';

/**
 * The bun a build runs its tools with: formatting (bun fmt), declarations, the build script and
 * packing. Flownet builds on Bun alone; there is no npm, npx or node to fall back to (fnetai/cli#470).
 */
export default function needBun(what) {
  const bun = which('bun');
  if (bun) return bun;
  throw new Error(`Building needs Bun (${what}), and bun is not on the PATH. Install it: https://bun.com (curl -fsSL https://bun.com/install | bash)`);
}
