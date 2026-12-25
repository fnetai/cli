/**
 * Conformance cases for the deterministic `parallel:` scheduling contract (fnetai/cli#468).
 *
 * Every expected trace is derived by hand from Q1–Q6 in fnetai/cli#468 — never recorded from a
 * runtime. Covers all 37 rows in the #468 table (1–33 plus 3b, 16b, 16c, 20b).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

let tmpDir;
let Engine;
let httpServer;
let httpBaseUrl;

function logStep(name, tag, extra = '') {
  return `    - ${name}:
        assign:
          - _t: e::v.log.push(${JSON.stringify(tag)})${extra ? `\n${extra}` : ''}`;
}

function makeBranches50Yaml() {
  const out = [];
  for (let i = 0; i < 50; i++) {
    out.push(`          - b${i}:
              steps:
                - t${i}:
                    try:
                      steps:
                        - l${i}:
                            assign:
                              - _t: "e::v.log.push(${`'B${i}'`})"
                    except:
                      steps:
                        - e${i}:
                            assign:
                              - _t: "e::v.log.push(${`'E${i}'`})"`);
  }
  return out.join('\n');
}

const FLOWS_YAML = `
main:
  steps:
    - ok:
        return: true

# 1. Q1 round-robin
q1_round_robin:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
                - a3: { assign: [ { _t: "e::v.log.push('A3')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 2. Q1 three branches
q1_three_branches:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
          - c:
              steps:
                - c1: { assign: [ { _t: "e::v.log.push('C1')" } ] }
                - c2: { assign: [ { _t: "e::v.log.push('C2')" } ] }
    - done:
        return: v::log

# 3. Q1 nested parallel (Rule 1: inner parallel starts only when A is at front)
q1_nested_parallel:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a0: { assign: [ { _t: "e::v.log.push('A0')" } ] }
                - inner:
                    parallel:
                      - i:
                          steps:
                            - i1: { assign: [ { _t: "e::v.log.push('I1')" } ] }
                            - i2: { assign: [ { _t: "e::v.log.push('I2')" } ] }
                      - j:
                          assign: [ { _t: "e::v.log.push('J1')" } ]
                - a_end: { assign: [ { _t: "e::v.log.push('A_end')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 3b. Rule 1: switch condition sees sibling assign from prior turn
q2_switch_sees_sibling_assign:
  params:
    - log
  steps:
    - init:
        assign: [ { x: 0 } ]
    - p:
        parallel:
          - a:
              steps:
                - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                - sw:
                    switch:
                      - condition: "e::v.x === 1"
                        assign: [ { _t: "e::v.log.push('A_yes')" } ]
                      - default:
                          assign: [ { _t: "e::v.log.push('A_no')" } ]
          - b:
              steps:
                - b1:
                    assign:
                      - _t: "e::v.log.push('B1')"
                      - x: 1
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 4. Q2 transparent steps:
q2_transparent_steps:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - grp:
                    steps:
                      - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                      - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
                - a3: { assign: [ { _t: "e::v.log.push('A3')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 5. Q2 transparent for: with 0 rounds
q2_transparent_for_empty:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - loop:
                    for:
                      as: item
                      in: []
                      steps:
                        - never: { assign: [ { _t: "e::v.log.push('NEVER')" } ] }
                - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 6. Q2 transparent for: with items
q2_transparent_for_items:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - loop:
                    for:
                      as: item
                      in: [1, 2]
                      steps:
                        - body: { assign: [ { _t: "e::v.log.push('A' + for::item)" } ] }
                - a_end: { assign: [ { _t: "e::v.log.push('A_end')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 7. Q2 transparent try/except; raise is a turn
q2_transparent_try_except:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - te:
                    try:
                      steps:
                        - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                        - ar:
                            assign: [ { _t: "e::v.log.push('A_raise')" } ]
                        - r:
                            raise: "boom"
                    except:
                      steps:
                        - ac: { assign: [ { _t: "e::v.log.push('A_catch')" } ] }
                - a_end: { assign: [ { _t: "e::v.log.push('A_end')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
                - b4: { assign: [ { _t: "e::v.log.push('B4')" } ] }
    - done:
        return: v::log

# 8. Q2 transparent switch:
q2_transparent_switch:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - sw:
                    switch:
                      - condition: "e::true"
                        assign: [ { _t: "e::v.log.push('A1')" } ]
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 9. Q2 transparent retry: + Q3 delay: 0
q2_transparent_retry:
  params:
    - log
  steps:
    - init:
        assign: [ { state: "e::({ n: 0 })" } ]
    - p:
        parallel:
          - a:
              retry:
                attempts: 2
                delay: 0
              call: fail-once
              args:
                log: v::log
                state: v::state
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 10. Q2 transparent subflow
sub_two_steps:
  params:
    - log
  steps:
    - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
    - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }

q2_transparent_subflow:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - call_sub:
                    call: sub_two_steps
                    args:
                      log: v::log
                - a3: { assign: [ { _t: "e::v.log.push('A3')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 11. Q2 container end modifier is 1 turn after inside steps
q2_container_end_modifier:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - grp:
                    steps:
                      - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                    assign: [ { _t: "e::v.log.push('A_mod')" } ]
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - done:
        return: v::log

# 12. Q2 return is a turn and exits branch
q2_return_turn:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a1: { assign: [ { _t: "e::v.log.push('A1')" } ] }
                - ret:
                    return: "e::(v.log.push('A_ret'), 7)"
                - dead: { assign: [ { _t: "e::v.log.push('A_dead')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
        result: res
    - done:
        return: "e::({ log: v.log, a: v.res[0]?.value })"

# 13. Q3 sleep: 0 leaves queue and re-enters at back
q3_sleep_zero:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a_pre: { assign: [ { _t: "e::v.log.push('A_pre')" } ] }
                - a_post:
                    sleep: 0
                    assign: [ { _t: "e::v.log.push('A_post')" } ]
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 14. Q3 empty parallel does not wait
q3_empty_parallel:
  params:
    - log
  steps:
    - p:
        parallel: []
        result: res
    - after:
        assign: [ { _t: "e::v.log.push('after')" } ]
    - done:
        return: "e::({ result: v.res, log: v.log })"

# 15. Q3 pending HTTP request leaves queue; waking branch re-enters at back
q3_pending_io:
  params:
    - log
    - url
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a_start: { assign: [ { _t: "e::v.log.push('A_start')" } ] }
                - req:
                    http: "e::v.url + '?ms=30'"
                    assign: [ { _t: "e::v.log.push('A_done')" } ]
                - a_after: { assign: [ { _t: "e::v.log.push('A_after')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 16. Q3 parent waits for last branch and does not run in a branch's turn
q3_parent_waits_for_last:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              assign: [ { _t: "e::v.log.push('A1')" } ]
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
                - b3: { assign: [ { _t: "e::v.log.push('B3')" } ] }
    - p_after:
        assign: [ { _t: "e::v.log.push('P_after')" } ]
    - done:
        return: v::log

# 16b. Rule 2 (Q3): step that waited on request keeps turn into next step
q3_wait_keeps_turn_request:
  params:
    - log
    - url
  steps:
    - p:
        parallel:
          - a:
              steps:
                - req:
                    http: "e::v.url + '?ms=2'"
                    assign: [ { _t: "e::v.log.push('A_done')" } ]
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
                - a3: { assign: [ { _t: "e::v.log.push('A3')" } ] }
          - b:
              for:
                as: i
                in: "e::Array.from({ length: 2000 }, (_, i) => i)"
                steps:
                  - bi: { assign: [ { _t: "e::v.log.push('B' + for::i)" } ] }
    - done:
        return: v::log

# 16c. Rule 2 (Q3): step that waited on sleep keeps turn into next step
q3_wait_keeps_turn_sleep:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - sl:
                    sleep: 0
                    assign: [ { _t: "e::v.log.push('A_done')" } ]
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
                - a3: { assign: [ { _t: "e::v.log.push('A3')" } ] }
          - b:
              for:
                as: i
                in: "e::Array.from({ length: 2000 }, (_, i) => i)"
                steps:
                  - bi: { assign: [ { _t: "e::v.log.push('B' + for::i)" } ] }
    - done:
        return: v::log

# 17. Q4 signal basic order
q4_signal_basic_order:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a_w:
                    wait: go
                    assign: [ { _t: "e::v.log.push('A_wait')" } ]
                - a_after: { assign: [ { _t: "e::v.log.push('A_after')" } ] }
          - b:
              steps:
                - b_w:
                    wait: go
                    assign: [ { _t: "e::v.log.push('B_wait')" } ]
                - b_after: { assign: [ { _t: "e::v.log.push('B_after')" } ] }
          - s:
              steps:
                - s_sig:
                    signal: go
                    assign: [ { _t: "e::v.log.push('S_sig')" } ]
                - s_after: { assign: [ { _t: "e::v.log.push('S_after')" } ] }
    - done:
        return: v::log

# 18. Q4 cross-flow wait order sorted globally across all flows
sub_w1:
  params:
    - log
  steps:
    - w1:
        wait: go
        assign: [ { _t: "e::v.log.push('W1_wait')" } ]
    - w1_after:
        assign: [ { _t: "e::v.log.push('W1_after')" } ]

q4_cross_flow_wait_order:
  params:
    - log
  steps:
    - p:
        parallel:
          - w1_branch:
              call: sub_w1
              args:
                log: v::log
          - w2_branch:
              steps:
                - w2:
                    wait: go
                    assign: [ { _t: "e::v.log.push('W2_wait')" } ]
                - w2_after:
                    assign: [ { _t: "e::v.log.push('W2_after')" } ]
          - s_branch:
              steps:
                - s_sig:
                    signal: go
                    assign: [ { _t: "e::v.log.push('S_sig')" } ]
                - s_after:
                    assign: [ { _t: "e::v.log.push('S_after')" } ]
    - done:
        return: v::log

# 19. Q4 no short way back
q4_no_short_way_back:
  params:
    - log
  steps:
    - p:
        parallel:
          - w1:
              steps:
                - w1_wait:
                    wait: go
                    assign: [ { _t: "e::v.log.push('W1_wait')" } ]
                - w1_ans:
                    signal: ack
                    assign: [ { _t: "e::v.log.push('W1_ans')" } ]
          - w2:
              steps:
                - w2_wait:
                    wait: go
                    assign: [ { _t: "e::v.log.push('W2_wait')" } ]
                - w2_after:
                    assign: [ { _t: "e::v.log.push('W2_after')" } ]
          - s:
              steps:
                - s_sig:
                    signal: go
                    wait: ack
                    assign: [ { _t: "e::v.log.push('S_sig')" } ]
                - s_after:
                    assign: [ { _t: "e::v.log.push('S_after')" } ]
    - done:
        return: v::log

# 20. Q4 ping-pong same step
q4_ping_pong_same_step:
  params:
    - log
  steps:
    - p:
        parallel:
          - bp:
              steps:
                - p_wait:
                    wait: ping
                    assign: [ { _t: "e::v.log.push('P_wait')" } ]
                - p_reply:
                    signal: pong
                    assign: [ { _t: "e::v.log.push('P_reply')" } ]
          - bq:
              steps:
                - q_sig:
                    signal: ping
                    wait: pong
                    assign: [ { _t: "e::v.log.push('Q_sig')" } ]
                - q_after:
                    assign: [ { _t: "e::v.log.push('Q_after')" } ]
    - done:
        return: v::log

# 20b. Q3+Q4 ping-pong with third branch (signal: + wait: clears didSignal on park)
q4_ping_pong_with_a_third:
  params:
    - log
  steps:
    - p:
        parallel:
          - bp:
              steps:
                - p_wait:
                    wait: ping
                    assign: [ { _t: "e::v.log.push('P_wait')" } ]
                - p_reply:
                    signal: pong
                    assign: [ { _t: "e::v.log.push('P_reply')" } ]
          - bq:
              steps:
                - q_sig:
                    signal: ping
                    wait: pong
                    assign: [ { _t: "e::v.log.push('Q_sig')" } ]
                - q_after:
                    assign: [ { _t: "e::v.log.push('Q_after')" } ]
          - bx:
              steps:
                - x1: { assign: [ { _t: "e::v.log.push('X1')" } ] }
                - x2: { assign: [ { _t: "e::v.log.push('X2')" } ] }
                - x3: { assign: [ { _t: "e::v.log.push('X3')" } ] }
    - done:
        return: v::log

# 21. Q4 documented trap: signal then next-step wait misses immediate reply
q4_signal_trap_next_step:
  params:
    - log
  steps:
    - p:
        parallel:
          - bp:
              steps:
                - p_wait:
                    wait: ping
                    assign: [ { _t: "e::v.log.push('P_wait')" } ]
                - p_reply:
                    signal: pong
                    assign: [ { _t: "e::v.log.push('P_reply')" } ]
          - bq:
              steps:
                - q_sig:
                    signal: ping
                    assign: [ { _t: "e::v.log.push('Q_sig')" } ]
                - q_wait:
                    wait: pong
                - q_after:
                    assign: [ { _t: "e::v.log.push('Q_after')" } ]
    - done:
        return: v::log

# 22. Q4 unheard signal is lost
q4_unheard_signal_lost:
  params:
    - log
  steps:
    - s:
        signal: nobody
        assign: [ { _t: "e::v.log.push('S_emitted')" } ]
    - w:
        wait: nobody
    - after_w:
        assign: [ { _t: "e::v.log.push('W_should_not_run')" } ]
    - done:
        return: v::log

# 23. Modifier timing: wait listens at start, runs work/assign/signal, then holds
q4_wait_at_start_modifier:
  params:
    - log
  steps:
    - p:
        parallel:
          - c:
              steps:
                - c_w:
                    wait: ack
                    assign: [ { _t: "e::v.log.push('C_wait')" } ]
                - c_after: { assign: [ { _t: "e::v.log.push('C_after')" } ] }
          - a:
              steps:
                - a_w:
                    wait: go
                    signal: ack
                    assign: [ { _t: "e::v.log.push('A_work')" } ]
                - a_after: { assign: [ { _t: "e::v.log.push('A_after')" } ] }
          - s:
              steps:
                - s_sig:
                    signal: go
                    assign: [ { _t: "e::v.log.push('S_sig')" } ]
                - s_after: { assign: [ { _t: "e::v.log.push('S_after')" } ] }
    - done:
        return: v::log

# 24. Q5 race early settle keeps losing branch in same queue
q5_race_early_settle:
  params:
    - log
  steps:
    - p:
        strategy: race
        parallel:
          - l:
              steps:
                - l1: { assign: [ { _t: "e::v.log.push('L1')" } ] }
                - l2: { assign: [ { _t: "e::v.log.push('L2')" } ] }
          - w:
              return: "e::(v.log.push('W1'), 'win')"
        result: res
    - p_after:
        assign: [ { _t: "e::v.log.push('P_after')" } ]
    - done:
        return: "e::({ result: [v.res[0]?.value], log: v.log })"

# 25. Q5 any early settle keeps remaining branches in same queue
q5_any_early_settle:
  params:
    - log
  steps:
    - p:
        strategy: any
        parallel:
          - f:
              steps:
                - fr: { assign: [ { _t: "e::v.log.push('F_raise')" } ] }
                - r: { raise: "e1" }
                - f2: { assign: [ { _t: "e::v.log.push('F2')" } ] }
          - w:
              return: "e::(v.log.push('W1'), 'ok')"
          - l:
              steps:
                - l1: { assign: [ { _t: "e::v.log.push('L1')" } ] }
                - l2: { assign: [ { _t: "e::v.log.push('L2')" } ] }
        result: res
    - p_after:
        assign: [ { _t: "e::v.log.push('P_after')" } ]
    - p_end:
        assign: [ { _t: "e::v.log.push('P_end')" } ]
    - done:
        return: "e::({ result: [v.res[0]?.value], log: v.log })"

# 26. Q5 caught all failure keeps sibling in same queue
q5_all_error_caught:
  params:
    - log
  steps:
    - te:
        try:
          steps:
            - p:
                strategy: all
                parallel:
                  - a:
                      steps:
                        - ar: { assign: [ { _t: "e::v.log.push('A_raise')" } ] }
                        - r: { raise: "boom" }
                  - b:
                      steps:
                        - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                        - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
        except:
          steps:
            - e: { assign: [ { _t: "e::v.log.push('E')" } ] }
    - p_end:
        assign: [ { _t: "e::v.log.push('P_end')" } ]
    - done:
        return: v::log

# 27. Q5/Q1 allsettled collects slots in written order
q5_allsettled_order:
  params:
    - log
  steps:
    - p:
        strategy: allsettled
        parallel:
          - a:
              return: "e::(v.log.push('A1'), 1)"
          - b:
              steps:
                - br: { assign: [ { _t: "e::v.log.push('B_raise')" } ] }
                - r: { raise: "boom" }
          - c:
              return: "e::(v.log.push('C1'), 3)"
        result: res
    - done:
        return: "e::({ result: v.res.map(x => x ? x.value : null), log: v.log })"

# 28. Q6 in-process work / 10 resolved awaits stays inside turn
q6_in_process_compute:
  params:
    - log
  steps:
    - p:
        parallel:
          - a:
              steps:
                - ten:
                    call: ten-awaits
                    args:
                      log: v::log
                - a2: { assign: [ { _t: "e::v.log.push('A2')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 29. Double-park: A_sleep_start is its own step before sleep: + HTTP request
double_park_sleep_then_io:
  params:
    - log
    - url
  steps:
    - p:
        parallel:
          - a:
              steps:
                - a_sleep_start: { assign: [ { _t: "e::v.log.push('A_sleep_start')" } ] }
                - req:
                    sleep: 5
                    http: "e::v.url + '?ms=15'"
                    assign: [ { _t: "e::v.log.push('A_req_done')" } ]
                - a_after: { assign: [ { _t: "e::v.log.push('A_after')" } ] }
          - b:
              steps:
                - b1: { assign: [ { _t: "e::v.log.push('B1')" } ] }
                - b2: { assign: [ { _t: "e::v.log.push('B2')" } ] }
    - done:
        return: v::log

# 30. 50 short nested branches leave queue empty
many_short_nested_branches:
  params:
    - log
  steps:
    - p:
        parallel:
${makeBranches50Yaml()}
    - done:
        return: v::log

# 31. unordered: true isolates inner ordered parallel with its own queue
unordered_nested_ordered:
  params:
    - log
    - innerLog
  steps:
    - p:
        unordered: true
        parallel:
          - o1:
              parallel:
                - a:
                    steps:
                      - a1: { assign: [ { _t: "e::v.innerLog.push('A1')" } ] }
                      - a2: { assign: [ { _t: "e::v.innerLog.push('A2')" } ] }
                - b:
                    steps:
                      - b1: { assign: [ { _t: "e::v.innerLog.push('B1')" } ] }
                      - b2: { assign: [ { _t: "e::v.innerLog.push('B2')" } ] }
          - o2:
              assign: [ { _t: "e::v.log.push('O2')" } ]
    - done:
        return: v::innerLog

# 33. Abort stops waiting/sleeping branches cleanly
abort_stops_waiters:
  params:
    - log
  steps:
    - p:
        parallel:
          - s:
              sleep: 5000
              assign: [ { _t: "e::v.log.push('NEVER_SLEEP')" } ]
          - w:
              steps:
                - w_hold:
                    wait: never_comes
                - w_after:
                    assign: [ { _t: "e::v.log.push('NEVER_WAIT')" } ]
    - done:
        return: v::log
`;

async function runFlow(name, params = {}, extra = {}) {
  const engine = new Engine(extra);
  return await engine.flow(name).run(params);
}

async function repeat5(name, paramsFactory, expected) {
  for (let i = 0; i < 5; i++) {
    const out = await runFlow(name, paramsFactory());
    expect(out, `${name} (run ${i + 1}/5)`).toEqual(expected);
  }
}

describe('#468 deterministic parallel ordering (Bun)', () => {
  beforeAll(async () => {
    httpServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const ms = Number(u.searchParams.get('ms') || '0');
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ms }));
      }, ms);
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    httpBaseUrl = `http://127.0.0.1:${httpServer.address().port}/wait`;

    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-468-bun-')));
    fs.mkdirSync(path.join(tmpDir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'fnet.yml'),
      'name: parallel-order-468\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  s::runtime.type: bun\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'fnet', 'flows.yaml'), FLOWS_YAML, 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'ten-awaits.js'),
      `export default async function ({ log }) { log.push('A_start'); for (let i = 0; i < 10; i++) await Promise.resolve(i); log.push('A_end'); }\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'fail-once.js'),
      `export default async function ({ log, state }) { state.n++; if (state.n === 1) { log.push('A_try1'); throw new Error('first'); } log.push('A_try2'); return 'ok'; }\n`,
      'utf8'
    );

    const built = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (built.status !== 0) {
      throw new Error(`fnet build failed (${built.status}):\n${built.stdout}\n${built.stderr}`);
    }
    const mod = await import(pathToFileURL(path.join(tmpDir, '.workspace', 'bun', 'dist', 'default', 'esm', 'index.js')).href);
    Engine = mod.default;
  }, 120_000);

  afterAll(async () => {
    if (httpServer) await new Promise((r) => httpServer.close(r));
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Rows 1–14
  test('1 q1_round_robin', () => repeat5('q1_round_robin', () => ({ log: [] }), ['A1', 'B1', 'A2', 'B2', 'A3', 'B3']));
  test('2 q1_three_branches', () => repeat5('q1_three_branches', () => ({ log: [] }), ['A1', 'B1', 'C1', 'A2', 'B2', 'C2']));
  test('3 q1_nested_parallel', () => repeat5('q1_nested_parallel', () => ({ log: [] }), ['A0', 'B1', 'B2', 'I1', 'J1', 'B3', 'I2', 'A_end']));
  test('3b q2_switch_sees_sibling_assign', () => repeat5('q2_switch_sees_sibling_assign', () => ({ log: [] }), ['A1', 'B1', 'A_yes', 'B2']));
  test('4 q2_transparent_steps', () => repeat5('q2_transparent_steps', () => ({ log: [] }), ['A1', 'B1', 'A2', 'B2', 'A3', 'B3']));
  test('5 q2_transparent_for_empty', () => repeat5('q2_transparent_for_empty', () => ({ log: [] }), ['A1', 'B1', 'B2']));
  test('6 q2_transparent_for_items', () => repeat5('q2_transparent_for_items', () => ({ log: [] }), ['A1', 'B1', 'A2', 'B2', 'A_end', 'B3']));
  test('7 q2_transparent_try_except', () => repeat5('q2_transparent_try_except', () => ({ log: [] }), ['A1', 'B1', 'A_raise', 'B2', 'A_catch', 'B3', 'A_end', 'B4']));
  test('8 q2_transparent_switch', () => repeat5('q2_transparent_switch', () => ({ log: [] }), ['A1', 'B1', 'A2', 'B2']));
  test('9 q2_transparent_retry', () => repeat5('q2_transparent_retry', () => ({ log: [] }), ['A_try1', 'B1', 'B2', 'A_try2']));
  test('10 q2_transparent_subflow', () => repeat5('q2_transparent_subflow', () => ({ log: [] }), ['A1', 'B1', 'A2', 'B2', 'A3', 'B3']));
  test('11 q2_container_end_modifier', () => repeat5('q2_container_end_modifier', () => ({ log: [] }), ['A1', 'B1', 'A_mod', 'B2', 'A2', 'B3']));
  test('12 q2_return_turn', () => repeat5('q2_return_turn', () => ({ log: [] }), { log: ['A1', 'B1', 'A_ret', 'B2', 'B3'], a: 7 }));
  test('13 q3_sleep_zero', () => repeat5('q3_sleep_zero', () => ({ log: [] }), ['A_pre', 'B1', 'B2', 'A_post']));
  test('14 q3_empty_parallel', () => repeat5('q3_empty_parallel', () => ({ log: [] }), { result: [], log: ['after'] }));

  // Rows 15–16c
  test('15 q3_pending_io', () => repeat5('q3_pending_io', () => ({ log: [], url: httpBaseUrl }), ['A_start', 'B1', 'B2', 'A_done', 'A_after']));
  test('16 q3_parent_waits_for_last', () => repeat5('q3_parent_waits_for_last', () => ({ log: [] }), ['A1', 'B1', 'B2', 'B3', 'P_after']));

  test('16b q3_wait_keeps_turn_request', async () => {
    const log = await runFlow('q3_wait_keeps_turn_request', { log: [], url: httpBaseUrl });
    const iDone = log.indexOf('A_done');
    const iA2 = log.indexOf('A2');
    const iA3 = log.indexOf('A3');
    expect(iDone).toBeGreaterThan(-1);
    expect(iA2).toBe(iDone + 1);
    expect(iA3).not.toBe(iA2 + 1);
  });

  test('16c q3_wait_keeps_turn_sleep', async () => {
    const log = await runFlow('q3_wait_keeps_turn_sleep', { log: [] });
    const iDone = log.indexOf('A_done');
    const iA2 = log.indexOf('A2');
    const iA3 = log.indexOf('A3');
    expect(iDone).toBeGreaterThan(-1);
    expect(iA2).toBe(iDone + 1);
    expect(iA3).not.toBe(iA2 + 1);
  });

  // Rows 17–23
  test('17 q4_signal_basic_order', () => repeat5('q4_signal_basic_order', () => ({ log: [] }), ['A_wait', 'B_wait', 'S_sig', 'A_after', 'B_after', 'S_after']));
  test('18 q4_cross_flow_wait_order', () => repeat5('q4_cross_flow_wait_order', () => ({ log: [] }), ['W1_wait', 'W2_wait', 'S_sig', 'W1_after', 'W2_after', 'S_after']));
  test('19 q4_no_short_way_back', () => repeat5('q4_no_short_way_back', () => ({ log: [] }), ['W1_wait', 'W2_wait', 'S_sig', 'W1_ans', 'W2_after', 'S_after']));
  test('20 q4_ping_pong_same_step', () => repeat5('q4_ping_pong_same_step', () => ({ log: [] }), ['P_wait', 'Q_sig', 'P_reply', 'Q_after']));
  test('20b q4_ping_pong_with_a_third', () => repeat5('q4_ping_pong_with_a_third', () => ({ log: [] }), ['P_wait', 'Q_sig', 'X1', 'P_reply', 'X2', 'Q_after', 'X3']));

  test('21 q4_signal_trap_next_step', async () => {
    const log = [];
    let timedOut = false;
    const ac = new AbortController();
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 150);
    try {
      await Promise.race([
        runFlow('q4_signal_trap_next_step', { log }, { signal: ac.signal }),
        new Promise((r) => setTimeout(() => { timedOut = true; ac.abort(); r('timeout'); }, 200)),
      ]);
    } catch {}
    clearTimeout(timer);
    expect(timedOut).toBe(true);
    expect(log).not.toContain('Q_after');
  });

  test('22 q4_unheard_signal_lost', async () => {
    const log = [];
    let timedOut = false;
    const ac = new AbortController();
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 150);
    try {
      await Promise.race([
        runFlow('q4_unheard_signal_lost', { log }, { signal: ac.signal }),
        new Promise((r) => setTimeout(() => { timedOut = true; ac.abort(); r('timeout'); }, 200)),
      ]);
    } catch {}
    clearTimeout(timer);
    expect(timedOut).toBe(true);
    expect(log).toEqual(['S_emitted']);
  });

  test('23 q4_wait_at_start_modifier', () => repeat5('q4_wait_at_start_modifier', () => ({ log: [] }), ['C_wait', 'A_work', 'S_sig', 'C_after', 'A_after', 'S_after']));

  // Rows 24–28
  test('24 q5_race_early_settle', () => repeat5('q5_race_early_settle', () => ({ log: [] }), { result: ['win'], log: ['L1', 'W1', 'L2', 'P_after'] }));
  test('25 q5_any_early_settle', () => repeat5('q5_any_early_settle', () => ({ log: [] }), { result: ['ok'], log: ['F_raise', 'W1', 'L1', 'P_after', 'L2', 'P_end'] }));
  test('26 q5_all_error_caught', () => repeat5('q5_all_error_caught', () => ({ log: [] }), ['A_raise', 'B1', 'E', 'B2', 'P_end']));
  test('27 q5_allsettled_order', () => repeat5('q5_allsettled_order', () => ({ log: [] }), { result: [1, null, 3], log: ['A1', 'B_raise', 'C1'] }));
  test('28 q6_in_process_compute', () => repeat5('q6_in_process_compute', () => ({ log: [] }), ['A_start', 'A_end', 'B1', 'A2', 'B2']));

  // Rows 29–33
  test('29 double_park_sleep_then_io', () => repeat5('double_park_sleep_then_io', () => ({ log: [], url: httpBaseUrl }), ['A_sleep_start', 'B1', 'B2', 'A_req_done', 'A_after']));

  test('30 many_short_nested_branches', async () => {
    const log = await runFlow('many_short_nested_branches', { log: [] });
    expect(log).toHaveLength(50);
    expect(log[0]).toBe('B0');
    expect(log[49]).toBe('B49');
  });

  test('31 unordered_nested_ordered', async () => {
    const inner = await runFlow('unordered_nested_ordered', { log: [], innerLog: [] });
    expect(inner).toEqual(['A1', 'B1', 'A2', 'B2']);
  });

  test('32 two_concurrent_runs', async () => {
    const [r1, r2] = await Promise.all([
      runFlow('q1_round_robin', { log: [] }),
      runFlow('q1_round_robin', { log: [] }),
    ]);
    expect(r1).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3']);
    expect(r2).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3']);
  });

  test('33 abort_stops_waiters', async () => {
    const log = [];
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    let caught = null;
    try {
      await runFlow('abort_stops_waiters', { log }, { signal: ac.signal });
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).toBe('RUN_STOPPED');
    expect(log).toEqual([]);
  });
});
