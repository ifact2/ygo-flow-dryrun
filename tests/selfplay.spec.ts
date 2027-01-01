// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import fs from 'node:fs';
import { YGOProMsgResponseBase, YGOProMessages } from 'ygopro-msg-encode';
import { createOcgcoreWrapper } from '../src/create-ocgcore-wrapper';
import { createDuelFromYrp } from '../src/play-yrp';
import { createDryrunRuntime, type DryrunRuntime } from '../src/dryrun/runtime';
import { getReplayFixturePaths } from './helpers/ygopro-resources';
import {
  applyMessageToTurnState,
  buildObs,
  type TurnState,
} from '../src/dryrun/observation';
import { promptOfMessage } from '../src/dryrun/offers';
import {
  publicObsDigest,
  runCounterfactual,
  viewPendingFor,
} from '../src/dryrun/selfplay';
import type {
  CounterfactualRequest,
  CounterfactualResult,
  DryrunObs,
} from '../src/dryrun/types';

let FIXTURE: ReturnType<typeof getReplayFixturePaths>;
let runtime: DryrunRuntime;
let YRP: Buffer;
let TARGET: any;

async function grabFirstOwnSelectIdle() {
  const wrapper: any = await createOcgcoreWrapper();
  wrapper.setScriptReader(runtime.scriptReader);
  wrapper.setCardReader(runtime.cardReader);
  wrapper.setMessageHandler(() => {});
  const created: any = createDuelFromYrp(wrapper, fs.readFileSync(FIXTURE.yrpPath));
  const responses = created.yrp.responses.slice();
  const ts: TurnState = {};
  try {
    for (let step = 0; step < 100000; step++) {
      const r = created.duel.process();
      for (const m of r.messages ?? []) {
        applyMessageToTurnState(ts, m);
        if (m instanceof YGOProMsgResponseBase) {
          const prompt = promptOfMessage(m);
          if (prompt === 'select_idle' && m.responsePlayer() === 0) {
            const clone = YGOProMessages.getInstanceFromPayload(m.toPayload());
            const apv = viewPendingFor(clone, 0, runtime.cardDb);
            const obs: DryrunObs = buildObs(created.duel.queryFieldInfo().field, 0, ts);
            return {
              target: {
                decision_id: 'fixture-first-select-idle',
                obs_seq: 1,
                state_version: 0,
                prompt,
                offer_ids: apv.offers.map((o) => o.id),
                observation: publicObsDigest(obs),
              },
              recordChoice: ['sset:0'],
            };
          }
          const resp = responses.shift();
          if (!resp) throw new Error('ran out of responses');
          created.duel.setResponse(resp);
        }
      }
      if (r.status === 2) break;
    }
    throw new Error('no first own select_idle in fixture');
  } finally {
    try { created.duel.endDuel(); } catch {}
    try { wrapper.finalize(); } catch {}
  }
}

function baseRequest(over?: any): CounterfactualRequest {
  return {
    schema: 'ygo-counterfactual-request/1',
    proposal_id: 'alt-1',
    duel_id: 'fixture-duel',
    checkpoint: {
      kind: 'replay',
      duel_id: 'fixture-duel',
      response_index: -1,
      yrp_b64: YRP.toString('base64'),
    },
    target: TARGET,
    view_player: 0,
    alternative: { choice: ['end'] },
    actual_result: 'lose',
    selfplay: {
      enabled: true,
      full_information: true,
      actor_mode: 'responder',
      max_decisions: 1200,
      max_llm_calls: 0,
      max_branches: 1,
    },
    options: { max_decisions: 1200, max_llm_calls: 0 },
    ...(over || {}),
  };
}

beforeAll(async () => {
  FIXTURE = getReplayFixturePaths();
  YRP = fs.readFileSync(FIXTURE.yrpPath);
  runtime = await createDryrunRuntime({ cardsPath: FIXTURE.cardsPath, scriptDir: FIXTURE.scriptDir });
  TARGET = (await grabFirstOwnSelectIdle()).target;
  jest.setTimeout(600000);
});

afterAll(() => {
  try { runtime.close(); } catch {}
});

test('alternative end: restore equality, both seats act, reaches duel_end (not_better fixture)', async () => {
  const out: CounterfactualResult = await runCounterfactual(baseRequest(), runtime);
  expect(out.ok).toBe(true);
  expect(out.full_information).toBe(true);
  expect(out.restore!.obs_equal).toBe(true);
  expect(out.restore!.seat_private_equal).toBe(true);
  expect((out.restore!.hands as any)['0'].length).toBeGreaterThan(0);
  expect((out.restore!.hands as any)['1'].length).toBeGreaterThan(0);
  const b: any = out.branch;
  expect(b.alternative_legal).toBe(true);
  expect(b.termination).toBe('duel_end');
  expect(b.winner).toBe(1);
  expect(b.policy).toBe('greedy-standin-v1');
  expect(b.policy_capability).toBe('greedy-standin-v1');
  expect(b.opponent_had_choice).toBe(false);
  expect(typeof b.opponent_had_choice_structural).toBe('boolean');
  expect(b.llm_calls).toBe(0);
  expect(b.engine_errors).toEqual([]);
  expect(b.by_actor['0']).toBeGreaterThan(0);
  expect(b.by_actor['1']).toBeGreaterThan(0);
  expect(b.decisions).toBeGreaterThan(100);
  expect(b.decisions).toBeLessThanOrEqual(1200);
  expect(out.trace_digest).toMatch(/^[0-9a-f]{64}$/);
  expect(out.replay!.exact_matches).toBe(1);
});

test('alternative activate:1 with max_decisions 24 is a bounded uncertain branch', async () => {
  const out = await runCounterfactual(baseRequest({
    alternative: { choice: ['activate:1'] },
    options: { max_decisions: 24, max_llm_calls: 0 },
  }), runtime);
  expect(out.ok).toBe(true);
  expect(out.restore!.obs_equal).toBe(true);
  expect(out.restore!.seat_private_equal).toBe(true);
  expect(out.branch!.alternative_legal).toBe(true);
  expect(out.branch!.termination).toBe('max_decisions');
  expect(out.branch!.decisions).toBe(24);
  expect(out.branch!.winner).toBeNull();
});

test('the recorded choice is rejected as a non-alternative', async () => {
  const out = await runCounterfactual(baseRequest({ alternative: { choice: ['sset:0'] } }), runtime);
  expect(out.ok).toBe(false);
  expect(out.errors![0].code).toBe('alternative_equals_recorded');
  expect(out.restore!.obs_equal).toBe(true);
});

test('an illegal offer id is invalid, not a branch', async () => {
  const out = await runCounterfactual(baseRequest({ alternative: { choice: ['bogus:9'] } }), runtime);
  expect(out.ok).toBe(false);
  expect(out.errors![0].code).toBe('alternative_not_legal_at_target');
  expect(out.branch!.termination).toBe('invalid');
});

test('a non-matching target observation is checkpoint_not_found', async () => {
  const bad = JSON.parse(JSON.stringify(TARGET));
  bad.observation.you.lp = 123;
  const out = await runCounterfactual(baseRequest({ target: bad }), runtime);
  expect(out.ok).toBe(false);
  expect(out.errors![0].code).toBe('checkpoint_not_found');
});

test('wrong view_player is rejected before rollout', async () => {
  const out = await runCounterfactual(baseRequest({ view_player: 1 }), runtime);
  expect(out.ok).toBe(false);
  expect(out.errors![0].code).toBe('checkpoint_not_found');
});

test('flow alternative drives view_player steps in selfplay (0.7.13)', async () => {
  const out = await runCounterfactual(baseRequest({
    alternative: { flow: { schema: 'ygo-flow/1', id: 'selfplay-end', steps: [{ op: 'end' }] } },
  }), runtime);
  expect(out.ok).toBe(true);
  const flow = (out.branch as any).flow;
  expect(flow.used).toBe(true);
  expect(flow.flow_id).toBe('selfplay-end');
  expect(flow.steps_executed).toBeGreaterThanOrEqual(1);
  expect(out.target!.alternative).toEqual(['end']);
});

test('malformed request schemas are rejected with invalid results', async () => {
  const out = await runCounterfactual({ ...baseRequest(), schema: 'what' } as any, runtime);
  expect(out.ok).toBe(false);
  expect(out.errors![0].code).toBe('bad_request');
  const out2 = await runCounterfactual(baseRequest({ checkpoint: { kind: 'snapshot' } }), runtime);
  expect(out2.errors![0].code).toBe('checkpoint_kind_unsupported');
});

test('WASM module process listeners are removed (no sidecar memory leak)', async () => {
  const before = process.listenerCount('uncaughtException');
  const out = await runCounterfactual(baseRequest({ alternative: { choice: ['end'] } }), runtime);
  expect(out.ok).toBe(true);
  expect(out.branch!.termination).toBe('duel_end');
  expect(process.listenerCount('uncaughtException')).toBe(before);
  expect(process.listenerCount('unhandledRejection')).toBeLessThanOrEqual(
    process.listenerCount('uncaughtException') + 10,
  );
});
