import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runFnet(cwd, args, env = {}) {
  return spawnSync(process.execPath, [FNET_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

function runFnode(cwd, args, env = {}) {
  return spawnSync(process.execPath, [FNODE_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 8c: Rust flow MCP resources, main.params schema, --json, drain_detached & fnet create (#253)', () => {
  test('MCP cli.mcp.resources: true on Rust flow includes readme/input/flows/bpmn with flows & bpmn byte-identical to Bun', () => {
    const flowsYaml = `main:
  params:
    - name
    - greeting: Hello
  steps:
    - greet:
        return:
          msg: v::greeting
          who: v::name
`;
    const readmeMd = '# Demo Flow\n\nA shared Bun/Rust flow project.\n';
    const makeProj = (runtime) => makeTempDir(`fnet-8c-mcp-res-${runtime}-`, {
      'fnet.yml': `name: demo-mcp-res
features:
  s::runtime.type: ${runtime}
  app: false
  cli:
    mcp:
      resources: true
flows: g::file://./src/index.yml
`,
      'src/index.yml': flowsYaml,
      'readme.md': readmeMd,
    });

    const rsDir = makeProj('rust');
    const bnDir = makeProj('bun');

    const rsBuild = runFnet(rsDir, ['build', '--mode', 'file']);
    expect(rsBuild.status).toBe(0);
    expect(rsBuild.stderr).not.toContain('which a node project does not have');

    const bnBuild = runFnet(bnDir, ['build', '--mode', 'file']);
    expect(bnBuild.status).toBe(0);

    const rsCli = fs.readFileSync(path.join(rsDir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    const bnTools = fs.readFileSync(path.join(bnDir, '.workspace', 'src', 'cli', 'index.js'), 'utf8');

    // Rust cli.rs registers all 4 project resources (readme, input, flows, bpmn)
    expect(rsCli).toContain('flownet://demo-mcp-res/readme');
    expect(rsCli).toContain('flownet://demo-mcp-res/input');
    expect(rsCli).toContain('flownet://demo-mcp-res/flows');
    expect(rsCli).toContain('flownet://demo-mcp-res/bpmn');

    // Extract embedded flows & bpmn strings from both Rust cli.rs and Bun cli/index.js and prove byte-identity
    const extractRustResource = (name) => {
      const re = new RegExp(`name:\\s*"${name}",[\\s\\S]*?text:\\s*("(?:\\\\.|[^"\\\\])*"),`);
      const m = rsCli.match(re);
      expect(m).toBeTruthy();
      return JSON.parse(m[1]);
    };
    const extractBunResource = (name) => {
      const re = new RegExp(`name:\\s*["']${name}["'],[\\s\\S]*?text:\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`);
      const m = bnTools.match(re);
      expect(m).toBeTruthy();
      return Function(`return (${m[1]})`)();
    };

    expect(extractRustResource('project-flows')).toBe(extractBunResource('project-flows'));
    expect(extractRustResource('project-bpmn')).toBe(extractBunResource('project-bpmn'));
    expect(extractRustResource('project-readme').trim()).toBe(extractBunResource('project-readme').trim());
  });

  test('cli.mcp.resources: [flows, bpmn] warns zero times on Rust flow (no node-project warning)', () => {
    const dir = makeTempDir('fnet-8c-mcp-subset-', {
      'fnet.yml': `name: subset-res
features:
  s::runtime.type: rust
  cli:
    mcp:
      resources:
        - flows
        - bpmn
flows: g::file://./src/index.yml
`,
      'src/index.yml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
    });
    const res = runFnet(dir, ['build', '--mode', 'file']);
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('which a node project does not have');
    const rsCli = fs.readFileSync(path.join(dir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(rsCli).toContain('flownet://subset-res/flows');
    expect(rsCli).toContain('flownet://subset-res/bpmn');
    expect(rsCli).not.toContain('flownet://subset-res/readme');
    expect(rsCli).not.toContain('flownet://subset-res/input');
  });

  test('main.params schema marks no-default params optional, infers homogeneous array items, and skips jsonschema bloat without explicit input:', () => {
    const dir = makeTempDir('fnet-8c-params-schema-', {
      'fnet.yml': `name: params-schema-check
features:
  s::runtime.type: rust
  s::runtime.validate_input: true
  cli:
    mcp:
      enabled: true
flows: g::file://./src/index.yml
`,
      'src/index.yml': `main:
  params:
    - name
    - greeting: Hello
    - times: 2
    - ratio: 1.5
    - enabled: true
    - tags:
        - flow
        - params
    - nums:
        - 1
        - 2
    - mixed:
        - a
        - 1
  steps:
    - finish:
        return:
          name: v::name
          greeting: v::greeting
`,
    });

    const res = runFnet(dir, ['build', '--mode', 'file']);
    expect(res.status).toBe(0);

    const rsCli = fs.readFileSync(path.join(dir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    const cargo = fs.readFileSync(path.join(dir, '.workspace', 'Cargo.toml'), 'utf8');

    // Synthesized schema must NOT put no-default param `name` in `required`
    const mSchema = rsCli.match(/const MCP_TOOL_INPUT_SCHEMA_JSON: &str = ("(?:\\.|[^"\\])*");/);
    expect(mSchema).toBeTruthy();
    const schema = JSON.parse(JSON.parse(mSchema[1]));
    expect(schema.required).toBeUndefined();
    expect(schema.properties.name).toEqual({});
    expect(schema.properties.greeting).toEqual({ type: 'string', default: 'Hello' });
    expect(schema.properties.times).toEqual({ type: 'number', default: 2 });
    expect(schema.properties.ratio).toEqual({ type: 'number', default: 1.5 });
    expect(schema.properties.enabled).toEqual({ type: 'boolean', default: true });
    expect(schema.properties.tags).toEqual({ type: 'array', items: { type: 'string' }, default: ['flow', 'params'] });
    expect(schema.properties.nums).toEqual({ type: 'array', items: { type: 'number' }, default: [1, 2] });
    expect(schema.properties.mixed).toEqual({ type: 'array', default: ['a', 1] });

    // `schema_item_type` is populated for homogeneous arrays
    expect(rsCli).toContain('"tags" => Some("string")');
    expect(rsCli).toContain('"nums" => Some("number")');

    // Synthesized params schema does NOT trigger validate_input_value/apply_defaults
    expect(rsCli).not.toContain('fn validate_input_value(');
    // MCP itself uses jsonschema, so check a non-MCP flow with validate_input: true has NO jsonschema crate at all
    const dirNoMcp = makeTempDir('fnet-8c-params-nomcp-', {
      'fnet.yml': `name: params-nomcp
features:
  s::runtime.type: rust
  s::runtime.validate_input: true
flows: g::file://./src/index.yml
`,
      'src/index.yml': `main:\n  params:\n    - name\n    - count: 1\n  steps:\n    - ok:\n        return: v::count\n`,
    });
    expect(runFnet(dirNoMcp, ['build', '--mode', 'file']).status).toBe(0);
    const cargoNoMcp = fs.readFileSync(path.join(dirNoMcp, '.workspace', 'Cargo.toml'), 'utf8');
    expect(cargoNoMcp).not.toContain('jsonschema');
    expect(cargo).toContain('rmcp');
  });

  test('params: [json] / input.properties.json disables --json object hijack; flows without json param keep --json', () => {
    const dirWithJsonParam = makeTempDir('fnet-8c-json-param-', {
      'fnet.yml': `name: json-param-flow\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n`,
      'src/index.yml': `main:\n  params:\n    - json: '{"a": 1}'\n  steps:\n    - ok:\n        return: v::json\n`,
    });
    expect(runFnet(dirWithJsonParam, ['build', '--mode', 'file']).status).toBe(0);
    const cliWithJson = fs.readFileSync(path.join(dirWithJsonParam, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliWithJson).not.toContain('if arg == "--json"');
    expect(cliWithJson).not.toContain('arg.strip_prefix("--json=")');
    expect(cliWithJson).not.toContain('--json <json>');
    expect(cliWithJson).toContain('let json_override: Option<Value> = None;');

    const dirNormal = makeTempDir('fnet-8c-normal-param-', {
      'fnet.yml': `name: normal-param-flow\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n`,
      'src/index.yml': `main:\n  params:\n    - name: world\n  steps:\n    - ok:\n        return: v::name\n`,
    });
    expect(runFnet(dirNormal, ['build', '--mode', 'file']).status).toBe(0);
    const cliNormal = fs.readFileSync(path.join(dirNormal, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(cliNormal).toContain('if arg == "--json"');
    expect(cliNormal).toContain('let mut json_override: Option<Value> = None;');
    expect(cliNormal).toContain('--json <json>');
  });

  test('run_call_mode drains detached tasks on Rust flows and stays untouched on Rust nodes', () => {
    const flowDir = makeTempDir('fnet-8c-call-drain-', {
      'fnet.yml': `name: call-drain-flow\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n`,
      'src/index.yml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
    });
    expect(runFnet(flowDir, ['build', '--mode', 'file']).status).toBe(0);
    const flowCli = fs.readFileSync(path.join(flowDir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    const callModeMatch = flowCli.match(/async fn run_call_mode\(\) \{[\s\S]*?\n\}/);
    expect(callModeMatch).toBeTruthy();
    expect(callModeMatch[0]).toContain('::core::flow_engine::drain_detached().await;');

    const nodeDir = makeTempDir('fnode-8c-no-drain-', {
      'fnode.yml': `name: node-no-drain\nfeatures:\n  s::runtime.type: rust\n`,
      'src/index.rs': `pub async fn default(_args: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(serde_json::json!(1)) }\n`,
    });
    expect(runFnode(nodeDir, ['build', '--mode', 'file']).status).toBe(0);
    const nodeCli = fs.readFileSync(path.join(nodeDir, '.workspace', 'src', 'bin', 'cli.rs'), 'utf8');
    expect(nodeCli).not.toContain('drain_detached');
  });

  test('fnet create --runtime rust scaffolds Rust flow while bun & node stay byte-identical', () => {
    const parent = makeTempDir('fnet-8c-create-');

    const rRust = runFnet(parent, ['create', '--name', 'rs-app', '--runtime', 'rust', '--no-build', '--no-git']);
    expect(rRust.status).toBe(0);
    const rsYml = fs.readFileSync(path.join(parent, 'rs-app', 'fnet.yml'), 'utf8');
    expect(rsYml).toContain('name: rs-app');
    expect(rsYml).toContain('flows: g::file://./src/index.yml');
    expect(rsYml).toContain('s::runtime.type: rust');
    expect(rsYml).toContain('s::runtime.validate_input: true');
    expect(rsYml).toContain('s::cli.host: 127.0.0.1');
    expect(rsYml).not.toContain('npm-default');
    expect(fs.readFileSync(path.join(parent, 'rs-app', 'src', 'index.yml'), 'utf8')).toContain('Hello World!');

    // Byte-identical checks for bun and node runtimes (matching origin/main template)
    const rBun = runFnet(parent, ['create', '--name', 'bun-app', '--runtime', 'bun', '--no-build', '--no-git']);
    expect(rBun.status).toBe(0);
    expect(fs.readFileSync(path.join(parent, 'bun-app', 'fnet.yml'), 'utf8')).toBe(
      `name: bun-app\n\nflows: g::file://./src/index.yml\n\nfeatures:\n  s::runtime.type: bun\n  s::cli.host: 127.0.0.1\n\ntargets:\n  npm-default:\n    type: npm\n    enabled: false\n    version: "0.1.0"\n    params:\n      # bin: some-bin-name\n      name: "@fnet/bun-app"\n`
    );

    const rNode = runFnet(parent, ['create', '--name', 'node-app', '--runtime', 'node', '--no-build', '--no-git']);
    expect(rNode.status).toBe(0);
    expect(fs.readFileSync(path.join(parent, 'node-app', 'fnet.yml'), 'utf8')).toBe(
      `name: node-app\n\nflows: g::file://./src/index.yml\n\nfeatures:\n  s::runtime.type: node\n\ntargets:\n  npm-default:\n    type: npm\n    enabled: false\n    version: "0.1.0"\n    params:\n      # bin: some-bin-name\n      name: "@fnet/node-app"\n`
    );
  });

  test('install-project reports fnet build for unbuilt Rust flows and fnode build for unbuilt Rust nodes', () => {
    const flowDir = makeTempDir('fnet-8c-unbuilt-flow-', {
      'fnet.yml': `name: unbuilt-flow\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n`,
      'src/index.yml': `main:\n  steps:\n    - ok:\n        return: 1\n`,
    });
    const rFlow = runFnet(flowDir, ['install', '--yes']);
    expect(rFlow.status).not.toBe(0);
    expect(`${rFlow.stdout}\n${rFlow.stderr}`).toContain("Run 'fnet build' first.");
    expect(`${rFlow.stdout}\n${rFlow.stderr}`).not.toContain("Run 'fnode build' first.");

    const nodeDir = makeTempDir('fnode-8c-unbuilt-node-', {
      'fnode.yml': `name: unbuilt-node\nfeatures:\n  s::runtime.type: rust\n`,
      'src/index.rs': `pub fn default(_args: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(serde_json::json!(1)) }\n`,
    });
    const rNode = runFnode(nodeDir, ['install', '--yes']);
    expect(rNode.status).not.toBe(0);
    expect(`${rNode.stdout}\n${rNode.stderr}`).toContain("Run 'fnode build' first.");
  });
});
