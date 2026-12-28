import Ajv from 'ajv/dist/2020.js';
import { _ } from 'ajv/dist/compile/codegen/index.js';
import standaloneCode from 'ajv/dist/standalone/index.js';
import addFormats from 'ajv-formats';

const AJV_RUNTIME_REQUIRE_RE =
  /^const\s+([A-Za-z_$][\w$]*)\s*=\s*require\("ajv\/dist\/runtime\/([A-Za-z0-9_]+)(?:\.js)?"\)\.([A-Za-z_$][\w$]*)\s*;$/gm;

/**
 * Rewrite Ajv standaloneCode's CommonJS `require("ajv/dist/runtime/*")` calls into static
 * ESM imports so Bun's compiler bundles every helper into single-file executables (#610).
 * Returns input unchanged byte-for-byte when no runtime require is present.
 */
export function rewriteAjvRuntimeRequires(code) {
  const modules = new Set();
  const rewritten = code.replace(AJV_RUNTIME_REQUIRE_RE, (_match, ident, modName, prop) => {
    modules.add(modName);
    const ns = `__ajvRt_${modName}`;
    if (prop === 'default') {
      return `const ${ident} = typeof ${ns}.default === 'function' ? ${ns}.default : (${ns}.default?.default ?? ${ns});`;
    }
    return `const ${ident} = ${ns}.${prop} ?? ${ns}.default?.${prop};`;
  });
  if (modules.size === 0) return code;
  const importsHeader = [...modules]
    .map((modName) => `import * as __ajvRt_${modName} from 'ajv/dist/runtime/${modName}.js';`)
    .join('\n') + '\n';
  return importsHeader + rewritten;
}

/**
 * Build the sealed `schemaView` for Bun `src/default/validate_input.js.njk`.
 *
 * Fixed keys, zero `undefined`, never mutates `schema`.
 *
 * @param {{ schema: object, decision: { mode: string, reason: string|null } }} params
 */
export function buildBunSchemaView({ schema, decision }) {
  if (decision.mode === 'library') {
    const ajv = new Ajv({
      allErrors: true,
      useDefaults: true,
      formats: {},
      strict: false,
      code: {
        esm: true,
        lines: true,
        optimize: false,
        source: true,
        formats: _`__ajvFormats`,
      },
    });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const code = rewriteAjvRuntimeRequires(standaloneCode(ajv, validate));
    return {
      mode: decision.mode,
      library: {
        needsFormats: code.includes('__ajvFormats'),
        code,
      },
    };
  }
  return {
    mode: decision.mode,
    library: null,
  };
}
