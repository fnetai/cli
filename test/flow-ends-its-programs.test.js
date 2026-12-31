// Bun side of #515: a flow leaves none of its own programs running.
// Rust side lives in `test/rust-flow-ends-its-programs.test.js`.
import { registerFlowEndsItsProgramsTests } from './helpers/flow-ends-its-programs.js';

registerFlowEndsItsProgramsTests('bun');
