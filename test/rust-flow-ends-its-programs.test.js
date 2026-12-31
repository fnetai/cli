// Rust side of #515: a flow leaves none of its own programs running.
// Bun side lives in `test/flow-ends-its-programs.test.js`.
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';
import { registerFlowEndsItsProgramsTests } from './helpers/flow-ends-its-programs.js';

registerFlowEndsItsProgramsTests('rust', {
  cargoTarget: resolveTestCargoTargetDir('fnet-ends-its-target-'),
});
