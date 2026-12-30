import { describe, test, expect } from 'bun:test';
import { generateRustFlowsFromIR, inspectRustFn } from '../src/builder/runtimes/rust/flow-codegen.js';
import { buildFlowView, buildModView, buildParentMap } from '../src/builder/runtimes/rust/flow-views.js';

function makeFlow(nodes, { name = 'main', codeKey = 'B_0_workflow', params = [], entryStep = null } = {}) {
  const flowKey = `/${name}`;
  const allNodes = {
    [flowKey]: {
      indexKey: flowKey,
      codeKey,
      name,
      kind: 'workflow',
      params,
      entryStep,
      children: Object.keys(nodes).filter((k) => !nodes[k]._parent),
    },
  };
  for (const [k, n] of Object.entries(nodes)) {
    const { _parent, ...rest } = n;
    allNodes[k] = {
      indexKey: k,
      codeKey: rest.codeKey || k.replace(/[^A-Za-z0-9_]/g, '_'),
      name: rest.name || k.split('/').pop(),
      children: [],
      common: {},
      ...rest,
    };
  }
  return {
    irVersion: 1,
    runtime: 'rust',
    flows: [flowKey],
    nodes: allNodes,
  };
}

describe('Rust flow views & Nunjucks flow templates (#356 Step 8)', () => {
  test('empty ir.flows = [] renders run_main Ok(None) and empty run_flow match', async () => {
    const ir = { irVersion: 1, runtime: 'rust', flows: [], nodes: {} };
    const { modRs, flowFiles } = await generateRustFlowsFromIR(ir);
    expect(flowFiles).toEqual([]);
    expect(modRs).toContain('pub async fn run_main(');
    expect(modRs).toContain('    Ok(None)');
    expect(modRs).toContain('other => Err(FlowStepError::new(format!("Unknown flow \'{other}\'")))');
    expect(buildModView([], new Map())).toEqual({
      rust: { flowNeedsParallel: false },
      flows: [],
      mainMod: null,
      cliMod: null,
    });
  });

  test('0-step flow omits wrap_step, uses underscore dispatch params, and sets cursor = None', async () => {
    const ir = makeFlow({}, { entryStep: null });
    const { modRs, flowFiles } = await generateRustFlowsFromIR(ir);
    expect(modRs).toContain('pub mod b_0_workflow;');
    expect(flowFiles).toHaveLength(1);
    const rs = flowFiles[0].content;
    expect(rs).not.toContain('fn wrap_step');
    expect(rs).toContain('fn dispatch<\'a>(key: &\'a str, _flow: &\'a mut FlowState');
    expect(rs).toContain('let mut cursor: Option<String> = None;');
    expect(rs).not.toContain('WrapValueFallback');
  });

  test('params (plain + e:: default triggering usesWrapValue), printSteps, sleep, assign, print, assert, return, next, HTML chars', async () => {
    const ir = makeFlow(
      {
        '/main/s1': {
          kind: 'assign',
          next: '/main/s2',
          ends: ['/main/outer'],
          common: {
            sleep: 25,
            assign: [
              { key: 'a', value: { $expr: 'e', source: '1 < 2 && 3 > 1' } },
              { key: 'quote', value: 'a"b\'c&<>' },
            ],
            print: 'hi',
            assert: true,
            output: 'payload',
          },
        },
        '/main/s2': {
          kind: 'return',
          common: { return: { $expr: 'v', path: 'a' } },
        },
        '/main/s3': { kind: 'output', common: { output: 'x' }, next: '/main/s2', ends: [] },
        '/main/s4': { kind: 'modules', next: '/main/s2', endsWithChildren: true },
        '/main/s5': { kind: 'next', next: '/main/s2', ends: [] },
      },
      {
        entryStep: '/main/s1',
        params: [
          { key: 'req', hasDefault: false },
          { key: 'opt', hasDefault: true, default: { $expr: 'e', source: '40 + 2' } },
        ],
      }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir, { printSteps: true });
    const rs = flowFiles[0].content;
    // HTML characters must never be escaped (autoescape: false)
    expect(rs).toContain('1 < 2 && 3 > 1');
    expect(rs).not.toContain('&lt;');
    expect(rs).not.toContain('&amp;');
    expect(rs).not.toContain('&quot;');
    expect(rs).toContain('WrapValueFallback');
    expect(rs).toContain('crate::core::flow_engine::print_step("/main/s1");');
    expect(rs).toContain('sleep_ms_opt(');
    expect(rs).toContain('print_value_opt(');
    expect(rs).toContain('assert_value_opt(');
    expect(rs).toContain('ends: vec!["/main/outer".to_string()]');
    expect(rs).toContain('flow.set_var("$params", Some(input.clone()))?;');
    // endsWithChildren: true produces Ok(StepOutcome::End)
    expect(rs).toContain('// STEP: /main/s4');
  });

  test('raise suppresses return: modifier while keeping assign/print/assert', async () => {
    const ir = makeFlow(
      {
        '/main/err': {
          kind: 'raise',
          payload: { value: 'boom' },
          common: {
            assign: [{ key: 'before_err', value: 1 }],
            print: 'raising',
            assert: true,
            return: 'ignored',
          },
        },
      },
      { entryStep: '/main/err' }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir);
    const rs = flowFiles[0].content;
    expect(rs).toContain('flow.set_var(&("before_err"),');
    expect(rs).toContain('print_value_opt(');
    expect(rs).toContain('assert_value_opt(');
    expect(rs).toContain('return Err(crate::core::flow_engine::value_to_flow_error_opt(__err_val));');
    expect(rs).not.toContain('return Ok(StepOutcome::Return(');
  });

  test('steps, switch, for, tryexcept, retry cover empty/end-modifiers/output/return/onRetry branches', async () => {
    const ir = makeFlow(
      {
        '/main/grp_empty': { kind: 'steps', hasEndModifiers: true, common: { output: 'out1' }, children: [] },
        '/main/grp_kids': {
          kind: 'steps',
          hasEndModifiers: true,
          common: { assign: [{ key: 'g', value: 1 }] },
          children: ['/main/grp_kids/a'],
        },
        '/main/grp_kids/a': { _parent: true, kind: 'assign' },

        '/main/sw_empty': { kind: 'switch', children: [], next: '/main/for_empty', ends: [] },
        '/main/sw_end': {
          kind: 'switch',
          hasEndModifiers: true,
          hasReturn: false,
          common: { output: 'sw_out' },
          children: ['/main/sw_end/c1', '/main/sw_end/c2'],
        },
        '/main/sw_end/c1': { _parent: true, kind: 'assign', branchCondition: true },
        '/main/sw_end/c2': { _parent: true, kind: 'assign' },
        '/main/sw_ret': {
          kind: 'switch',
          hasReturn: true,
          common: { return: 'done' },
          children: ['/main/sw_ret/c1'],
        },
        '/main/sw_ret/c1': { _parent: true, kind: 'assign' },

        '/main/for_empty': { kind: 'for', payload: { in: [1, 2], as: 'row' }, children: [] },
        '/main/for_kids': { kind: 'for', payload: { in: [1, 2] }, children: ['/main/for_kids/b'] },
        '/main/for_kids/b': { _parent: true, kind: 'assign' },

        '/main/te_try_only': {
          kind: 'tryexcept',
          hasEndModifiers: true,
          hasReturn: false,
          common: { output: 'te_out' },
          payload: { tryNode: '/main/te_try_only/t' },
          children: ['/main/te_try_only/t'],
        },
        '/main/te_try_only/t': { _parent: true, kind: 'assign' },
        '/main/te_both': {
          kind: 'tryexcept',
          hasEndModifiers: false,
          hasReturn: true,
          payload: { tryNode: '/main/te_both/t', exceptNode: '/main/te_both/e' },
          children: ['/main/te_both/t', '/main/te_both/e'],
        },
        '/main/te_both/t': { _parent: true, kind: 'assign' },
        '/main/te_both/e': { _parent: true, kind: 'assign' },

        '/main/rt_full': {
          kind: 'retry',
          payload: { attempts: 4, delay: 50, maxDelay: 200, backoff: 'linear', onRetry: 'tick' },
          children: ['/main/rt_full/c'],
        },
        '/main/rt_full/c': { _parent: true, kind: 'assign' },
        '/main/rt_empty': {
          kind: 'retry',
          payload: {},
          children: [],
          next: '/main/sw_empty',
          ends: [],
        },
      },
      { entryStep: '/main/grp_empty' }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir);
    const rs = flowFiles[0].content;
    expect(rs).toContain('let mut __ended: Option<StepOutcome> = None;');
    expect(rs).toContain('let mut __ended: Option<Option<StepOutcome>> = None;');
    expect(rs).toContain('Some(None) => return Ok(StepOutcome::End),');
    expect(rs).toContain('flow.push_for("row", __item);');
    expect(rs).toContain('flow.push_for("item", __item);');
    expect(rs).toContain('let mut __eflow = flow.with_error(&__caught);');
    expect(rs).toContain('let __max_delay = Some(');
    expect(rs).toContain('let __max_delay: Option<u64> = None;');
    expect(rs).toContain('compute_retry_delay_ms(__attempt, __base_delay, __max_delay, "linear")');
  });

  test('parallel strategies (empty, all, race, any, allsettled, camelCase allSettled fallback) and pipeline dynamicError', async () => {
    const ir = makeFlow(
      {
        '/main/p_empty': { kind: 'parallel', payload: { strategy: 'all' }, children: [] },
        '/main/p_race': { kind: 'parallel', payload: { strategy: 'race' }, children: ['/main/p_race/a'] },
        '/main/p_race/a': { _parent: true, kind: 'assign' },
        '/main/p_any': { kind: 'parallel', payload: { strategy: 'any' }, children: ['/main/p_any/a'] },
        '/main/p_any/a': { _parent: true, kind: 'assign' },
        '/main/p_settled': { kind: 'parallel', payload: { strategy: 'allsettled' }, children: ['/main/p_settled/a'] },
        '/main/p_settled/a': { _parent: true, kind: 'assign' },
        '/main/p_camel': { kind: 'parallel', payload: { strategy: 'allSettled' }, children: ['/main/p_camel/a'] },
        '/main/p_camel/a': { _parent: true, kind: 'assign' },
        '/main/pipe_err': {
          kind: 'pipeline',
          payload: { dynamicError: 'dynamic binary not allowed' },
          // Even if a dead return: has e::, dynamicError breaks before after/next so WrapValue stays false
          common: { return: { $expr: 'e', source: '1' } },
        },
        '/main/pipe_ok': {
          kind: 'pipeline',
          payload: {
            binaryName: 'jq',
            stepLabel: 'filter',
            format: 'text',
            stderr: 'forward',
            hasArgs: true,
            args: ['-r', '.'],
            hasInput: true,
            input: 'hi',
            timeout: '5s',
            isolate: true,
            env: { A: '1' },
            cwd: '/tmp',
          },
          common: { result: [{ key: 'out' }], assign: [{ key: 'copy', value: 'result' }] },
        },
      },
      { entryStep: '/main/p_empty' }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir);
    const rs = flowFiles[0].content;
    expect(rs).not.toContain('WrapValueFallback');
    expect(rs).toContain('ParallelStrategy::Race');
    expect(rs).toContain('ParallelStrategy::Any');
    expect(rs).toContain('ParallelStrategy::AllSettled');
    expect(rs).toContain('ParallelStrategy::All');
    expect(rs).toContain('INVALID_BINARY');
    expect(rs).toContain('stderr_forward: true,');
    expect(rs).toContain('flow.set_var(&("out"), __step_result.clone())?;');
    expect(rs).toContain('flow.set_var(&("copy"), __step_result.clone())?;');
  });

  test('call kinds: bin, shell, subworkflow (empty {} -> with_undef vs scalar), function (m:: & e::), and atom (all sig shapes + fallback + errors)', async () => {
    const srcCode = `
pub fn zero_fn() {}
pub async fn one_val(v: serde_json::Value) -> Result<serde_json::Value, crate::FlowError> { Ok(v) }
pub fn one_opt(x: Option<i64>) -> i64 { x.unwrap_or(0) }
pub fn one_typed(x: i64) -> i64 { x }
pub fn two_params(a: i64, b: serde_json::Value, ctx: &crate::Context) -> i64 { a }
`;
    const srcModules = new Map([
      ['my_mod', { relFile: 'src/my_mod.rs', rustModPath: 'crate::user_src::my_mod', source: srcCode }],
    ]);
    expect(inspectRustFn(srcCode, 'two_params')?.params).toHaveLength(3);

    const ir = {
      irVersion: 1,
      runtime: 'rust',
      flows: ['/main', '/helper'],
      nodes: {
        '/main': {
          indexKey: '/main',
          codeKey: 'B_0_workflow',
          name: 'main',
          kind: 'workflow',
          params: [],
          entryStep: '/main/c_bin',
          children: [
            '/main/mod_fn',
            '/main/c_bin',
            '/main/c_shell',
            '/main/c_sub_empty_obj',
            '/main/c_sub_scalar',
            '/main/c_mod_0',
            '/main/c_mod_2',
            '/main/c_expr_fn',
            '/main/c_atom_0',
            '/main/c_atom_1_arr',
            '/main/c_atom_1_scalar',
            '/main/c_atom_1_undef_opt',
            '/main/c_atom_1_undef_req',
            '/main/c_atom_2_arr',
            '/main/c_atom_2_dyn',
            '/main/c_crate_fallback',
          ],
        },
        '/helper': {
          indexKey: '/helper',
          codeKey: 'B_1_subworkflow',
          name: 'helper',
          kind: 'subworkflow',
          params: [],
          entryStep: null,
          children: [],
        },
        '/main/mod_fn': {
          indexKey: '/main/mod_fn',
          codeKey: 'B_0_m',
          name: 'double',
          kind: 'return',
          module: true,
          common: { export: true, return: 42 },
          children: [],
        },
        '/main/c_bin': {
          indexKey: '/main/c_bin',
          codeKey: 'B_0_0',
          name: 'c_bin',
          kind: 'call',
          payload: { callKind: 'bin', binName: 'tool', hasArgs: true, args: { a: 1 }, timeout: '5s', maxBytes: 1024 },
          common: {},
          children: [],
        },
        '/main/c_shell': {
          indexKey: '/main/c_shell',
          codeKey: 'B_0_1',
          name: 'c_shell',
          kind: 'call',
          payload: { callKind: 'atom', shorthand: 'shell', args: 'echo hi' },
          common: {},
          children: [],
        },
        '/main/c_sub_empty_obj': {
          indexKey: '/main/c_sub_empty_obj',
          codeKey: 'B_0_2',
          name: 'c_sub_empty_obj',
          kind: 'call',
          payload: { callKind: 'subworkflow', call: 'helper', args: {} },
          common: {},
          children: [],
        },
        '/main/c_sub_scalar': {
          indexKey: '/main/c_sub_scalar',
          codeKey: 'B_0_3',
          name: 'c_sub_scalar',
          kind: 'call',
          payload: { callKind: 'subworkflow', call: 'helper' },
          common: {},
          children: [],
        },
        '/main/c_mod_0': {
          indexKey: '/main/c_mod_0',
          codeKey: 'B_0_4',
          name: 'c_mod_0',
          kind: 'call',
          payload: { callKind: 'function', call: { $expr: 'm', path: 'double' }, args: [] },
          common: {},
          children: [],
        },
        '/main/c_mod_2': {
          indexKey: '/main/c_mod_2',
          codeKey: 'B_0_5',
          name: 'c_mod_2',
          kind: 'call',
          payload: { callKind: 'function', call: { $expr: 'm', path: 'double' }, args: [1, 2] },
          common: {},
          children: [],
        },
        '/main/c_expr_fn': {
          indexKey: '/main/c_expr_fn',
          codeKey: 'B_0_6',
          name: 'c_expr_fn',
          kind: 'call',
          payload: { callKind: 'function', call: { $expr: 'e', source: '|x| x' }, args: 7 },
          common: {},
          children: [],
        },
        '/main/c_atom_0': {
          indexKey: '/main/c_atom_0',
          codeKey: 'B_0_7',
          name: 'c_atom_0',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'zero_fn' },
          common: {},
          children: [],
        },
        '/main/c_atom_1_arr': {
          indexKey: '/main/c_atom_1_arr',
          codeKey: 'B_0_8',
          name: 'c_atom_1_arr',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'one_val', args: [1] },
          common: {},
          children: [],
        },
        '/main/c_atom_1_scalar': {
          indexKey: '/main/c_atom_1_scalar',
          codeKey: 'B_0_9',
          name: 'c_atom_1_scalar',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'one_typed', args: 5 },
          common: {},
          children: [],
        },
        '/main/c_atom_1_undef_opt': {
          indexKey: '/main/c_atom_1_undef_opt',
          codeKey: 'B_0_10',
          name: 'c_atom_1_undef_opt',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'one_opt' },
          common: {},
          children: [],
        },
        '/main/c_atom_1_undef_req': {
          indexKey: '/main/c_atom_1_undef_req',
          codeKey: 'B_0_11',
          name: 'c_atom_1_undef_req',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'one_typed' },
          common: {},
          children: [],
        },
        '/main/c_atom_2_arr': {
          indexKey: '/main/c_atom_2_arr',
          codeKey: 'B_0_12',
          name: 'c_atom_2_arr',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'two_params', args: [1, 'x'] },
          common: {},
          children: [],
        },
        '/main/c_atom_2_dyn': {
          indexKey: '/main/c_atom_2_dyn',
          codeKey: 'B_0_13',
          name: 'c_atom_2_dyn',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:my_mod' }, libMember: 'two_params', args: { a: 1, b: 2 } },
          common: {},
          children: [],
        },
        '/main/c_crate_fallback': {
          indexKey: '/main/c_crate_fallback',
          codeKey: 'B_0_14',
          name: 'c_crate_fallback',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'crate:', name: 'crate:ext_pkg::run' }, args: [1, 2] },
          common: {},
          children: [],
        },
      },
    };

    const { flowFiles } = await generateRustFlowsFromIR(ir, { srcModules, secretsEnabled: true });
    const rs = flowFiles[0].content;
    expect(rs).toContain('run_subflow_with_undef(__call_args, __explicit_undef, ctx).await?;');
    expect(rs).toContain('super::b_1_subworkflow::run_subflow(__call_args, ctx).await?;');
    expect(rs).toContain('mod_b_0_m(flow, ctx, Vec::new()).await?;');
    expect(rs).toContain('mod_b_0_m(flow, ctx, vec![');
    expect(rs).toContain('let () = crate::user_src::my_mod::zero_fn();');
    expect(rs).toContain('one_val(__arg_0_val).await.map_err(crate::core::flow_engine::IntoFlowStepError::into_flow_step_error)?');
    expect(rs).toContain('let __raw_arg_0 =');
    expect(rs).toContain('let __args_val =');
    expect(rs).toContain('let __secrets_ctx_ref: &crate::Context =');
    expect(rs).toContain('WrapValue(Some(ext_pkg::run(');
    expect(rs).toContain('WrapValueFallback');

    // Error paths in flow-views.js
    await expect(
      generateRustFlowsFromIR(ir, { srcModules, secretsEnabled: false })
    ).rejects.toThrow(/requires '&crate::Context', but 'secrets:' is not declared/);

    const badSub = makeFlow({
      '/main/bad': { kind: 'call', payload: { callKind: 'subworkflow', call: 'nope' } },
    });
    await expect(generateRustFlowsFromIR(badSub)).rejects.toThrow(/unknown subworkflow 'nope'/);

    const badMod = makeFlow({
      '/main/bad': { kind: 'call', payload: { callKind: 'function', call: { $expr: 'm', path: 'missing' } } },
    });
    await expect(generateRustFlowsFromIR(badMod)).rejects.toThrow(/use:m::missing/);

    const badKind = makeFlow({ '/main/bad': { kind: 'bogus_kind' } });
    await expect(generateRustFlowsFromIR(badKind)).rejects.toThrow(/unsupported kind 'bogus_kind'/);

    const badCallKind = makeFlow({
      '/main/bad': { kind: 'call', payload: { callKind: 'bogus_call' } },
    });
    await expect(generateRustFlowsFromIR(badCallKind)).rejects.toThrow(/Unsupported callKind 'bogus_call'/);

    // Direct buildFlowView check confirms pure-data view with no rendered Rust strings for wrapper
    const flowNameToMod = new Map([['main', 'b_0_workflow'], ['helper', 'b_1_subworkflow']]);
    const view = buildFlowView(ir, '/main', flowNameToMod, {
      srcModules,
      secretsEnabled: true,
      parentOf: buildParentMap(ir),
    });
    expect(view.usesWrapValue).toBe(true);
    expect(view.modules).toHaveLength(1);
    expect(view.steps).toHaveLength(15);
  });

  test('B2: WrapValue( in step name/comment does not import unused WrapValueFallback', async () => {
    const ir = makeFlow(
      {
        '/main/WrapValue(fake)': {
          kind: 'assign',
          codeKey: 'B_0_0_assign',
          common: {
            assign: [{ key: 'msg', value: 'hello' }],
          },
        },
      },
      { entryStep: '/main/WrapValue(fake)' }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir);
    const rs = flowFiles[0].content;
    expect(rs).toContain('// STEP: /main/WrapValue(fake)');
    expect(rs).not.toContain('WrapValueFallback');
    expect(rs).toContain('use crate::core::flow_engine::{FlowContext, FlowState, FlowStepError, StepOutcome};');
  });

  test('B1: lowering order matches base for steps, switch, tryexcept, and retry on multiple out-of-scope m:: errors', async () => {
    // steps: modifiers_after (assign) lowers before end-block output
    const stepsIr = makeFlow({
      '/main/g': {
        kind: 'steps',
        hasEndModifiers: true,
        common: {
          assign: [{ key: 'a', value: { $expr: 'e', source: 'm::after_err()' } }],
          output: { $expr: 'e', source: 'm::output_err()' },
        },
        children: [],
      },
    });
    await expect(generateRustFlowsFromIR(stepsIr)).rejects.toThrow(/after_err/);

    // switch: branch condition -> modifiers_after -> end-block output -> next_outcome
    const swIr = makeFlow({
      '/main/sw': {
        kind: 'switch',
        hasEndModifiers: true,
        hasReturn: false,
        common: {
          assign: [{ key: 'a', value: { $expr: 'e', source: 'm::sw_after_err()' } }],
          output: { $expr: 'e', source: 'm::sw_output_err()' },
        },
        children: [],
      },
    });
    await expect(generateRustFlowsFromIR(swIr)).rejects.toThrow(/sw_after_err/);

    // tryexcept: modifiers_after -> end-block output
    const teIr = makeFlow({
      '/main/te': {
        kind: 'tryexcept',
        hasEndModifiers: true,
        hasReturn: false,
        common: {
          assign: [{ key: 'a', value: { $expr: 'e', source: 'm::te_after_err()' } }],
          output: { $expr: 'e', source: 'm::te_output_err()' },
        },
        payload: {},
        children: [],
      },
    });
    await expect(generateRustFlowsFromIR(teIr)).rejects.toThrow(/te_after_err/);

    // retry: attempts -> delay -> maxDelay -> onRetry
    const rtIr = makeFlow({
      '/main/rt': {
        kind: 'retry',
        payload: {
          attempts: { $expr: 'e', source: 'm::rt_attempts_err()' },
          delay: { $expr: 'e', source: 'm::rt_delay_err()' },
          maxDelay: { $expr: 'e', source: 'm::rt_max_err()' },
          onRetry: { $expr: 'e', source: 'm::rt_onretry_err()' },
        },
        children: ['/main/rt/c'],
      },
      '/main/rt/c': { _parent: true, kind: 'assign' },
    });
    await expect(generateRustFlowsFromIR(rtIr)).rejects.toThrow(/rt_attempts_err/);

    const rtIr2 = makeFlow({
      '/main/rt': {
        kind: 'retry',
        payload: {
          attempts: 2,
          delay: { $expr: 'e', source: 'm::rt_delay_err()' },
          maxDelay: { $expr: 'e', source: 'm::rt_max_err()' },
        },
        children: [],
      },
    });
    await expect(generateRustFlowsFromIR(rtIr2)).rejects.toThrow(/rt_delay_err/);
  });

  test('#374: step key containing {, }, ", \\ is escaped via toRustStringLiteral and passed as format! arg in call/atom', async () => {
    const srcCode = `
pub fn one_typed(x: i64) -> i64 { x }
pub fn two_typed(a: i64, b: i64) -> i64 { a + b }
`;
    const srcModules = new Map([
      ['calc', { relFile: 'src/calc.rs', rustModPath: 'crate::user_src::calc', source: srcCode }],
    ]);
    const ir = makeFlow(
      {
        '/main/a{b}"c': {
          codeKey: 'B_0_0_call',
          name: 'a{b}"c',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:calc' }, libMember: 'one_typed', args: [1] },
        },
        '/main/x{y}"z': {
          codeKey: 'B_0_1_call',
          name: 'x{y}"z',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:calc' }, libMember: 'two_typed', args: [1, 2] },
        },
        '/main/d\\{e}"f': {
          codeKey: 'B_0_2_call',
          name: 'd\\{e}"f',
          kind: 'call',
          payload: { callKind: 'atom', lib: { protocol: 'src:', name: 'src:calc' }, libMember: 'two_typed', args: { a: 1, b: 2 } },
        },
      },
      { entryStep: '/main/a{b}"c' }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir, { srcModules });
    const rs = flowFiles[0].content;
    expect(rs).toContain('format!("{}: {e}", "Invalid argument for step /main/a{b}\\"c")');
    expect(rs).toContain('format!("{}: {e}", "Invalid argument 0 for step /main/x{y}\\"z")');
    expect(rs).toContain('format!("{}: {e}", "Invalid argument \'a\' for step /main/d\\\\{e}\\"f")');

    // Also verify line-break characters (\n, \r, \u2028, \u2029) cannot break out of `//` comments into live Rust code
    const evilIr = makeFlow(
      {
        '/main/a\nfn evil() {}': {
          codeKey: 'B_0_0_assign',
          name: 'a\nfn evil() {}',
          kind: 'assign',
        },
        '/main/m\r\u2028\u2029x': {
          codeKey: 'B_0_m',
          name: 'm\r\u2028\u2029x',
          kind: 'return',
          module: true,
          common: { export: true, return: 1 },
        },
      },
      { entryStep: '/main/a\nfn evil() {}' }
    );
    const { flowFiles: evilFiles } = await generateRustFlowsFromIR(evilIr);
    const evilRs = evilFiles[0].content;
    expect(evilRs).toContain('// STEP: /main/a\\nfn evil() {}');
    expect(evilRs).toContain('// MODULE: /main/m\\r\\u{2028}\\u{2029}x');
    expect(evilRs).not.toMatch(/^fn evil\(/m);
  });

  test('#383: Rust param codegen passes dot-prop keys unchanged to set_var and uses get_value_path for non-default path params', async () => {
    const ir = makeFlow(
      {
        '/main/done': {
          codeKey: 'B_0_0_return',
          name: 'done',
          kind: 'return',
          common: { return: 1 },
        },
      },
      {
        entryStep: '/main/done',
        params: [
          { key: 'plain', hasDefault: false },
          { key: 'x\\.y', hasDefault: false },
          { key: 'u\\\\v', hasDefault: false },
          { key: 'a\\[0\\]', hasDefault: true, default: 'ok' },
          { key: 'a.b', hasDefault: false },
        ],
      }
    );
    const { flowFiles } = await generateRustFlowsFromIR(ir);
    const rs = flowFiles[0].content;
    // Bare param stays byte-identical
    expect(rs).toContain('flow.set_var("plain", params_map.and_then(|m| m.get("plain")).cloned())?;');
    // Non-default path params read via get_value_path (matching Bun's this.getValue) and pass key unchanged to set_var
    expect(rs).toContain('flow.set_var("x\\\\.y", crate::core::flow_engine::get_value_path(&input, "x\\\\.y")?)?;');
    expect(rs).toContain('flow.set_var("u\\\\\\\\v", crate::core::flow_engine::get_value_path(&input, "u\\\\\\\\v")?)?;');
    expect(rs).toContain('flow.set_var("a.b", crate::core::flow_engine::get_value_path(&input, "a.b")?)?;');
    // With-default param reads literal params_map.get (matching Bun's Reflect.has) and passes key unchanged to set_var
    expect(rs).toContain('params_map.and_then(|m| m.get("a\\\\[0\\\\]")).cloned()');
    expect(rs).toContain('flow.set_var("a\\\\[0\\\\]", __param_val)?;');
  });

  test('rustComment filter throws on undefined and allows null in Rust flow codegen', async () => {
    const baseIr = makeFlow(
      {
        '/main/done': {
          codeKey: 'B_0_0_return',
          name: 'done',
          kind: 'return',
          common: { return: 1 },
        },
      },
      { entryStep: '/main/done', params: [] }
    );
    const undefIr = structuredClone(baseIr);
    undefIr.nodes['/main/done'].indexKey = undefined;
    await expect(generateRustFlowsFromIR(undefIr)).rejects.toThrow(/rustComment filter received undefined/);

    const nullIr = structuredClone(baseIr);
    nullIr.nodes['/main/done'].indexKey = null;
    const { flowFiles } = await generateRustFlowsFromIR(nullIr);
    expect(flowFiles[0].content).toContain('// STEP: \n');
  });
});
