import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

const AST_INSPECT_SCRIPT = `
import ast, json, sys
src = sys.stdin.read()
try:
    tree = ast.parse(src)
except SyntaxError:
    print("null")
    sys.exit(0)
def module_scope(stmts):
    # Every node evaluated in module scope: descend into if/try/with/for/while/match
    # blocks, but not into function, class or lambda bodies.
    stack = list(stmts)
    while stack:
        n = stack.pop()
        yield n
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            stack.extend(n.decorator_list)
            stack.extend(n.args.defaults)
            stack.extend(d for d in n.args.kw_defaults if d is not None)
            continue
        if isinstance(n, ast.ClassDef):
            stack.extend(n.decorator_list)
            stack.extend(n.bases)
            stack.extend(k.value for k in n.keywords)
            continue
        if isinstance(n, ast.Lambda):
            continue
        stack.extend(ast.iter_child_nodes(n))

defs = []
rebound = False
for node in module_scope(tree.body):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "default":
        defs.append(node)
    elif isinstance(node, ast.ClassDef) and node.name == "default":
        rebound = True
    elif isinstance(node, ast.Name) and node.id == "default" and isinstance(node.ctx, (ast.Store, ast.Del)):
        rebound = True
    elif isinstance(node, (ast.Import, ast.ImportFrom)):
        if any((alias.asname or alias.name.split(".")[0]) == "default" for alias in node.names):
            rebound = True
    elif not isinstance(node, ast.alias) and (getattr(node, "name", None) == "default" or getattr(node, "rest", None) == "default"):
        # except ... as default, match patterns binding default
        rebound = True
for node in ast.walk(tree):
    if isinstance(node, (ast.Global, ast.Nonlocal)) and "default" in node.names:
        rebound = True
# Use the signature only when there is exactly one top-level def and nothing else binds
# the name; anything else falls back to (*args, **kwargs), which never rejects a call.
target = defs[0] if len(defs) == 1 and defs[0] in tree.body and not rebound else None
if target is None or target.decorator_list:
    print("null")
    sys.exit(0)
a = target.args
print(json.dumps({
    "is_async": isinstance(target, ast.AsyncFunctionDef),
    "posonlyargs": [x.arg for x in a.posonlyargs],
    "args": [x.arg for x in a.args],
    "num_defaults": len(a.defaults),
    "vararg": a.vararg.arg if a.vararg else None,
    "kwonlyargs": [x.arg for x in a.kwonlyargs],
    "kw_defaults": [d is not None for d in a.kw_defaults],
    "kwarg": a.kwarg.arg if a.kwarg else None,
}))
`;

/**
 * Inspect the Core's real top-level `def default(...)` / `async def default(...)`
 * signature using Python's `ast` module. Returns `null` if Python is unavailable
 * or the signature cannot be parsed cleanly (caller falls back to `*args, **kwargs`).
 */
export function inspectPythonCoreSignature(coreFilePath) {
  if (!coreFilePath || !fs.existsSync(coreFilePath)) return null;
  let src;
  try {
    src = fs.readFileSync(coreFilePath, 'utf8');
  } catch {
    return null;
  }
  const safeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-pyast-'));
  try {
    for (const pyBin of ['python3', 'python']) {
      const res = spawnSync(pyBin, ['-I', '-c', AST_INSPECT_SCRIPT], {
        input: src,
        encoding: 'utf8',
        timeout: 5000,
        cwd: safeCwd,
      });
      if (res.error) continue;
      if (res.status !== 0) return null;
      try {
        const parsed = JSON.parse((res.stdout || '').trim());
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    fs.rmSync(safeCwd, { recursive: true, force: true });
  }
}

function buildParamsFromCoreSig(sig, inputSchema, secretsEnabled) {
  const schemaProps = (
    inputSchema &&
    typeof inputSchema === 'object' &&
    !Array.isArray(inputSchema) &&
    inputSchema.properties &&
    typeof inputSchema.properties === 'object'
  )
    ? inputSchema.properties
    : {};

  const typeForParam = (name, hasDefault) => {
    if (secretsEnabled && name === 'context') {
      return hasDefault ? 'Context | None' : 'Context';
    }
    if (Object.hasOwn(schemaProps, name)) {
      return jsonSchemaTypeToPython(schemaProps[name]);
    }
    return 'Any';
  };

  const posAll = [...(sig.posonlyargs || []), ...(sig.args || [])];
  const posonlyCount = (sig.posonlyargs || []).length;
  const numDefaults = Number(sig.num_defaults || 0);
  const firstDefaultIdx = posAll.length - numDefaults;

  const params = [];
  for (let i = 0; i < posAll.length; i++) {
    if (i === posonlyCount && posonlyCount > 0) {
      params.push('/');
    }
    const name = posAll[i];
    const hasDefault = i >= firstDefaultIdx;
    const pyTy = typeForParam(name, hasDefault);
    params.push(hasDefault ? `${name}: ${pyTy} = ...` : `${name}: ${pyTy}`);
  }
  if (posonlyCount > 0 && posonlyCount === posAll.length) {
    params.push('/');
  }

  if (sig.vararg) {
    params.push(`*${sig.vararg}: Any`);
  } else if ((sig.kwonlyargs || []).length > 0) {
    params.push('*');
  }

  const kwOnly = sig.kwonlyargs || [];
  const kwDefaults = sig.kw_defaults || [];
  for (let i = 0; i < kwOnly.length; i++) {
    const name = kwOnly[i];
    const hasDefault = Boolean(kwDefaults[i]);
    const pyTy = typeForParam(name, hasDefault);
    params.push(hasDefault ? `${name}: ${pyTy} = ...` : `${name}: ${pyTy}`);
  }

  if (sig.kwarg) {
    params.push(`**${sig.kwarg}: Any`);
  }

  return params;
}

/**
 * Generate a PEP 484 / PEP 561 `.pyi` stub for a Python Flownet PyPI package.
 * Parameter names/kinds/defaults come from the Core's real `def default` signature
 * (parsed with Python's `ast`), with parameter/return types refined from `input:` / `output:`.
 * Falls back to `(*args: Any, **kwargs: Any)` whenever the signature cannot be parsed,
 * ensuring the stub never rejects a call the real Core accepts.
 */
export function generatePythonStub({
  inputSchema = null,
  outputSchema = null,
  coreFilePath = null,
  includeFlownetExports = true,
  secretsEnabled = false,
  hasOutputSchema = false,
} = {}) {
  const sig = inspectPythonCoreSignature(coreFilePath);
  const isAsync = sig ? Boolean(sig.is_async) : detectAsyncPythonCore(coreFilePath);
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

  const params = sig
    ? buildParamsFromCoreSig(sig, inputSchema, secretsEnabled)
    : ['*args: Any', '**kwargs: Any'];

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
