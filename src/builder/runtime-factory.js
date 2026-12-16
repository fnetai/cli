/**
 * Creates the builder of a project from its kind and runtime.
 *
 * kind     'fnode' (a node project, fnode.yml) or 'fnet' (a flow project, fnet.yml)
 * runtime  project.runtime.type: bun, node (deprecated, #196), python, rust
 *
 * Each runtime has its folder, src/builder/runtimes/<runtime>/, with node-builder.js (fnode)
 * and flow-builder.js (fnet) where it builds that kind, and api/ for steps only it has. What
 * every runtime uses is in src/builder/common/. The imports below are literal so that the
 * bundler and compiled binaries carry every builder.
 */
const builders = {
  fnode: {
    bun: () => import('./runtimes/bun/node-builder.js'),
    node: () => import('./runtimes/node/node-builder.js'),
    python: () => import('./runtimes/python/node-builder.js'),
    rust: () => import('./runtimes/rust/node-builder.js'),
  },
  fnet: {
    bun: () => import('./runtimes/bun/flow-builder.js'),
    node: () => import('./runtimes/node/flow-builder.js'),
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
    // If no project is provided, default to node runtime
    if (!context.project) {
      console.warn('No project provided, defaulting to node runtime');
      const BuilderClass = await this.loadBuilderClass('node', kind);
      return new BuilderClass(context);
    }

    const runtimeType = context.project?.runtime?.type || 'node';

    try {
      const BuilderClass = await this.loadBuilderClass(runtimeType, kind);
      return new BuilderClass(context);
    } catch (error) {
      throw new Error(`Failed to create builder for runtime '${runtimeType}': ${error.message}`);
    }
  }

  /**
   * Load the builder class for a runtime and a kind of project.
   * @param {string} runtimeType - Runtime type (bun, node, python, rust)
   * @param {'fnode'|'fnet'} [kind='fnode'] - The kind of project
   * @returns {Promise<Function>} Builder class
   */
  static async loadBuilderClass(runtimeType, kind = 'fnode') {
    const ofKind = Object.hasOwn(builders, kind) ? builders[kind] : undefined;
    if (!ofKind) throw new Error(`Unknown kind of project: ${kind}`);
    let runtime = String(runtimeType).toLowerCase();
    // Rust enforces strict runtime isolation (#196): refuse flow projects explicitly rather than
    // falling back to the JavaScript flow builder.
    if (kind === 'fnet' && runtime === 'rust') {
      throw new Error('The rust runtime does not support flow projects (fnet) yet; use fnode for Rust nodes.');
    }
    // Python flows do not have a native flow builder yet: warn on stderr while preserving
    // the existing fallback to the deprecated node (JavaScript/Rollup) flow builder (refusal is a 2.0 decision, #253).
    if (kind === 'fnet' && runtime === 'python') {
      process.stderr.write(
        `Warning: flow projects (fnet) with features.runtime.type: python do not have a native Python flow builder yet; building with the deprecated node (JavaScript/Rollup) runtime for now.\n` +
        `  This fallback is deprecated and may be refused in Flownet 2.0 (fnetai/cli#253). Set \`features.runtime.type: bun\` for JS flows or use \`fnode\` for Python nodes.\n`
      );
    }
    // A flow project has always been built by the JavaScript flow builder whatever its
    // runtime.type said: as bun when it said bun, otherwise as node. That stays; a runtime that
    // builds flows its own way adds its flow-builder.js above.
    if (kind === 'fnet' && !Object.hasOwn(ofKind, runtime)) runtime = 'node';
    const load = Object.hasOwn(ofKind, runtime) ? ofKind[runtime] : undefined;
    if (!load) throw new Error(`Unsupported runtime type: ${runtimeType}`);
    return (await load()).default;
  }
}

export default RuntimeFactory;
