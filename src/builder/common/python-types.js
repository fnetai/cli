import fs from 'node:fs';

const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

function isValidPyIdent(name) {
  return PY_IDENT_RE.test(name) && !PY_KEYWORDS.has(name);
}

function jsonSchemaTypeToPython(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'Any';
  const t = schema.type;
  if (Array.isArray(t)) {
    const parts = t.map((one) => jsonSchemaTypeToPython({ ...schema, type: one }));
    return [...new Set(parts)].join(' | ') || 'Any';
  }
  switch (t) {
    case 'string':
      return 'str';
    case 'integer':
      return 'int';
    case 'number':
      return 'float';
    case 'boolean':
      return 'bool';
    case 'null':
      return 'None';
    case 'array': {
      const itemTy = schema.items ? jsonSchemaTypeToPython(schema.items) : 'Any';
      return `list[${itemTy}]`;
    }
    case 'object':
      return 'dict[str, Any]';
    default:
      return 'Any';
  }
}

function detectAsyncPythonCore(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return false;
  try {
    const src = fs.readFileSync(coreFilePath, 'utf8');
    return /^\s*async\s+def\s+default\s*\(/m.test(src);
  } catch {
    return false;
  }
}

/**
 * Generate a PEP 484 / PEP 561 `.pyi` stub for a Python Flownet node from its
 * `input:` / `output:` schemas and runtime metadata.
 */
export function generatePythonStub({
  inputSchema = null,
  outputSchema = null,
  coreFilePath = null,
  includeFlownetExports = true,
  secretsEnabled = false,
  hasOutputSchema = false,
} = {}) {
  const isAsync = detectAsyncPythonCore(coreFilePath);
  const hasOutputProps = Boolean(
    outputSchema &&
    typeof outputSchema === 'object' &&
    !Array.isArray(outputSchema) &&
    outputSchema.properties &&
    typeof outputSchema.properties === 'object' &&
    Object.keys(outputSchema.properties).length > 0
  );

  const lines = [
    'from typing import Any, Callable, TypedDict',
    '',
  ];

  let returnType = 'Any';
  if (hasOutputProps) {
    const required = new Set(Array.isArray(outputSchema.required) ? outputSchema.required : []);
    const allValidIdents = Object.keys(outputSchema.properties).every((k) => isValidPyIdent(k));
    if (allValidIdents) {
      lines.push('class Output(TypedDict, total=False):');
      for (const [k, prop] of Object.entries(outputSchema.properties)) {
        const pyTy = jsonSchemaTypeToPython(prop);
        const comment = required.has(k) ? '  # required' : '';
        lines.push(`    ${k}: ${pyTy}${comment}`);
      }
      lines.push('');
      returnType = 'Output';
    } else {
      returnType = 'dict[str, Any]';
    }
  } else if (outputSchema && typeof outputSchema === 'object') {
    returnType = jsonSchemaTypeToPython(outputSchema);
  }

  const reqParams = [];
  const optParams = [];
  if (
    inputSchema &&
    typeof inputSchema === 'object' &&
    !Array.isArray(inputSchema) &&
    inputSchema.properties &&
    typeof inputSchema.properties === 'object'
  ) {
    const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
    for (const [k, prop] of Object.entries(inputSchema.properties)) {
      if (!isValidPyIdent(k)) continue;
      const pyTy = jsonSchemaTypeToPython(prop);
      if (required.has(k)) {
        reqParams.push(`${k}: ${pyTy}`);
      } else {
        optParams.push(`${k}: ${pyTy} = ...`);
      }
    }
  }
  const params = [...reqParams, ...optParams, '**kwargs: Any'];

  const prefix = isAsync ? 'async def' : 'def';
  lines.push(`${prefix} default(${params.join(', ')}) -> ${returnType}: ...`);
  lines.push('def main() -> None: ...');

  if (includeFlownetExports) {
    lines.push('');
    lines.push('class FlowError(Exception):');
    lines.push('    message: str');
    lines.push('    name: str | None');
    lines.push('    code: str | int | None');
    lines.push('    status: int | None');
    lines.push('    def __init__(self, message: str, *, name: str | None = ..., code: str | int | None = ..., status: int | None = ...) -> None: ...');
    if (hasOutputSchema) {
      lines.push('');
      lines.push('OUTPUT_SCHEMA_JSON: str');
      lines.push('def output_schema() -> dict[str, Any]: ...');
    }
    if (secretsEnabled) {
      lines.push('');
      lines.push('SECRETS: tuple[str, ...]');
      lines.push('SECRETS_SAID: tuple[tuple[str, str], ...]');
      lines.push('class Context:');
      lines.push('    def __init__(self, secret_provider: Callable[[str], str | None] | None = ...) -> None: ...');
      lines.push('    def secret(self, name: str) -> str: ...');
      lines.push('    def redact(self, text: str) -> str: ...');
      lines.push('def secret(name: str) -> str: ...');
      lines.push('def redact(text: str) -> str: ...');
    }
  }

  lines.push('');
  return lines.join('\n');
}
