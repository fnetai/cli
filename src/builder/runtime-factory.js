/**
 * Creates the builder of a project from its kind and runtime.
 *
 * kind     'fnode' (a node project, fnode.yml) or 'fnet' (a flow project, fnet.yml)
 * runtime  project.runtime.type: bun, rust
 *
 * Each runtime has its folder, src/builder/runtimes/<runtime>/, with node-builder.js (fnode)
 * and flow-builder.js (fnet) where it builds that kind, and api/ for steps only it has. What
 * every runtime uses is in src/builder/common/. The imports below are literal so that the
 * bundler and compiled binaries carry every builder.
 */

const builders = {
  fnode: {
    bun: () => import('./runtimes/bun/node-builder.js'),
    rust: () => import('./runtimes/rust/node-builder.js'),
  },
  fnet: {
    bun: () => import('./runtimes/bun/flow-builder.js'),
    rust: () => import('./runtimes/rust/flow-builder.js'),
  },
};

class RuntimeFactory {
  /**
   * Create the builder for the project of the context.
   * @param {Object} context - Project context
   * @param {Object} [options]
   * @param {'fnode'|'fnet'} [options.kind='fnode'] - The kind of project
   * @returns {Promise<Object>} The builder
   */
  static async createBuilder(context, { kind = 'fnode' } = {}) {
    if (!context.project) {
      console.warn('No project provided, defaulting to bun runtime');
      const BuilderClass = await this.loadBuilderClass('bun', kind);
      return new BuilderClass(context);
    }

    const runtimeType = context.project?.runtime?.type || 'bun';

    try {
      const BuilderClass = await this.loadBuilderClass(runtimeType, kind);
      return new BuilderClass(context);
    } catch (error) {
      throw new Error(`Failed to create builder for runtime '${runtimeType}': ${error.message}`);
    }
  }

  /**
   * Validate that `runtimeType` is supported for `kind`, throwing a marked error if not.
   * @param {string} runtimeType - Runtime type (bun, rust)
   * @param {'fnode'|'fnet'} [kind='fnode'] - The kind of project
   * @returns {string} Normalized runtime type
   */
  static assertSupportedRuntime(runtimeType, kind = 'fnode') {
    const ofKind = Object.hasOwn(builders, kind) ? builders[kind] : undefined;
    if (!ofKind) throw new Error(`Unknown kind of project: ${kind}`);
    const runtime = String(runtimeType).toLowerCase();
    if (!Object.hasOwn(ofKind, runtime)) {
      const cli = kind === 'fnet' ? 'fnet' : 'fnode';
      const hint = runtime === 'node' ? `\nRun '${cli} migrate' to move the project to bun.` : '';
      const err = new Error(`Unsupported runtime type '${runtimeType}'. Supported: bun, rust.${hint}`);
      err.isRuntimeError = true;
      throw err;
    }
    return runtime;
  }

  /**
   * Load the builder class for a runtime and a kind of project.
   * @param {string} runtimeType - Runtime type (bun, rust)
   * @param {'fnode'|'fnet'} [kind='fnode'] - The kind of project
   * @returns {Promise<Function>} Builder class
   */
  static async loadBuilderClass(runtimeType, kind = 'fnode') {
    const runtime = this.assertSupportedRuntime(runtimeType, kind);
    return (await builders[kind][runtime]()).default;
  }
}

export default RuntimeFactory;
