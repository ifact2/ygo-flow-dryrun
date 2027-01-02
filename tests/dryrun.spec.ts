// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import fs from 'node:fs';
import http from 'node:http';
import initSqlJs from 'sql.js';
import { createHash } from 'node:crypto';
import {
  YGOProMsgResponseBase,
  YGOProMsgNewPhase,
  YGOProMsgNewTurn,
} from 'ygopro-msg-encode';
import { createOcgcoreWrapper, createOcgcoreDuelFromSnapshot } from '../src/create-ocgcore-wrapper';
import { createDuelFromYrp } from '../src/play-yrp';
import { SqljsCardReader } from '../src/card-reader';
import { DirScriptReader } from '../src/script-reader';
import { getReplayFixturePaths } from './helpers/ygopro-resources';
import { createDryrunRuntime, type DryrunRuntime } from '../src/dryrun/runtime';
import { runDryrun } from '../src/dryrun/dryrun';
import { executeStep, newFlowState, resolvePlaceChoice, tryExecute } from '../src/dryrun/flow-engine';
import { startDryrunServer } from '../src/dryrun/server';
import { runEndgameTurn } from '../src/dryrun/endgame';
import { phaseNameOf } from '../src/dryrun/observation';
import type { DryrunInput, DryrunResult } from '../src/dryrun/types';

let FIXTURE: ReturnType<typeof getReplayFixturePaths>;
const AUTO = {
  select_card: { count: 'min' },
  select_option: { index: 0 },
  select_effect_yn: { yes: true },
  select_position: { position: 'face_up_attack' },
};

let runtime: DryrunRuntime;

interface Grabbed {
  snapshot: Uint8Array;
  pending: Uint8Array;
  context: { view_player: 0; phase: string; turn_player: number; turn: number };
  responsesAfter: Uint8Array[];
  originalDuel: any;
}

let grabbed: Grabbed;

async function grabAtFirstOurSelectIdle(): Promise<Grabbed> {
  const SQL = await initSqlJs();
  const cardsBytes = fs.readFileSync(FIXTURE.cardsPath);
  const wrapper: any = await createOcgcoreWrapper();
  wrapper.setScriptReader(DirScriptReader(FIXTURE.scriptDir));
  wrapper.setCardReader(SqljsCardReader(SQL, cardsBytes));
  wrapper.setMessageHandler((_d: any, message: any) => { throw new Error('unexpected message handler ' + message); });
  const replay = createDuelFromYrp(wrapper, fs.readFileSync(FIXTURE.yrpPath));
  const responses = replay.yrp.responses.slice();
  let phase: string | undefined;
  let turnPlayer: number | undefined;
  let turn = 0;

  for (let step = 0; step < 10000; step++) {
    const result = replay.duel.process();
    if (result.status === 2) break;
    for (const m of result.messages ?? []) {
      if (m instanceof YGOProMsgNewPhase) phase = phaseNameOf(m.phase);
      if (m instanceof YGOProMsgNewTurn) { turn += 1; turnPlayer = m.player & 1; }
      if (m instanceof YGOProMsgResponseBase) {
        if (m.constructor.name === 'YGOProMsgSelectIdleCmd' && (m as any).player === 0) {
          // Snapshot BEFORE the response is set: this is the live decision point.
          return {
            snapshot: replay.duel.snapshot(),
            pending: m.toPayload(),
            context: { view_player: 0, phase: phase as string, turn_player: turnPlayer as number, turn },
            responsesAfter: responses.slice(),
            originalDuel: replay.duel,
          };
        }
        const r = responses.shift();
        if (!r) throw new Error('replay ran out of responses');
        replay.duel.setResponse(r);
      }
    }
  }
  throw new Error('no select_idle prompt for player 0 in replay fixture');
}

function continueWithRecorded(duel: any, responses: Uint8Array[], maxSteps = 12): Uint8Array[] {
  const raw: Uint8Array[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const r = duel.process();
    raw.push(r.raw);
    for (const m of r.messages ?? []) {
      if (m instanceof YGOProMsgResponseBase) {
        const resp = responses.shift();
        if (!resp) return raw;
        duel.setResponse(resp);
      }
    }
    if (r.status === 2) break;
  }
  return raw;
}

function baseFlow(steps: any[], extra?: any): any {
  return { schema: 'ygo-flow/1', id: 'test-flow', deck: 'test', auto: AUTO, steps, ...(extra || {}) };
}

function input(flow: any, extra?: Partial<DryrunInput>): DryrunInput {
  return {
    snapshot: grabbed.snapshot,
    pending_message: grabbed.pending,
    flow,
    context: { ...(grabbed.context as any) },
    ...(extra || {}),
  } as DryrunInput;
}

function serverPayload(flow: any): any {
  return {
    schema: 'ygo-dryrun-request/1',
    snapshot_b64: Buffer.from(grabbed.snapshot).toString('base64'),
    pending_message_b64: Buffer.from(grabbed.pending).toString('base64'),
    flow,
    duel_context: { ...(grabbed.context as any) },
  };
}

function postDryrun(port: number, payload: any): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const req = http.request({
      host: '127.0.0.1', port, path: '/dryrun', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': data.length, connection: 'close' },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

beforeAll(async () => {
  FIXTURE = getReplayFixturePaths();
  grabbed = await grabAtFirstOurSelectIdle();
  runtime = await createDryrunRuntime({ cardsPath: FIXTURE.cardsPath, scriptDir: FIXTURE.scriptDir });
});

afterAll(() => {
  try { runtime.close(); } catch { /* ignore */ }
});

test('snapshot taken at a pending prompt restores and continues identically', async () => {
  jest.setTimeout(180000);
  const original = continueWithRecorded(grabbed.originalDuel, grabbed.responsesAfter.slice(), 15);

  const duel2 = await createOcgcoreDuelFromSnapshot(grabbed.snapshot);
  const w2 = duel2.ocgcoreWrapper;
  w2.setScriptReader(DirScriptReader(FIXTURE.scriptDir));
  w2.setCardReader(SqljsCardReader(SQLfromCards(), fs.readFileSync(FIXTURE.cardsPath)));
  w2.setMessageHandler((_d: any, message: any) => { throw new Error('unexpected message handler2 ' + message); });
  try {
    const restored = continueWithRecorded(duel2, grabbed.responsesAfter.slice(), 15);
    expect(restored.length).toBe(original.length);
    for (let i = 0; i < original.length; i++) {
      expect(Buffer.from(restored[i]).equals(Buffer.from(original[i]))).toBe(true);
    }
    expect(original.length).toBeGreaterThan(2);
  } finally {
    duel2.endDuel();
    w2.finalize();
  }
});

// SQL.js static is only needed to build the comparison card reader; lazily init.
let _sql: any;
function SQLfromCards() { return _sql; }
beforeAll(async () => { _sql = await initSqlJs(); });

test('baseline: summon executes and the flow completes with step/path reporting', async () => {
  const flow = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  const out: DryrunResult = await runDryrun(input(flow), runtime);
  expect(out.ok).toBe(true);
  expect(out.baseline.status).toBe('flow_completed');
  expect(out.baseline.steps_executed).toBe(1);
  expect(out.baseline.errors).toEqual([]);
  expect(out.baseline.trace[0]).toMatchObject({ event: 'step', step: 1, path: 'steps[0]', op: 'summon', prompt: 'select_idle', choice: ['summon:0'] });
  expect(out.baseline.steps).toEqual([{ step: 1, path: 'steps[0]', op: 'summon', outcome: 'executed', times: 1 }]);
  expect(out.snapshot.bytes).toBe(grabbed.snapshot.byteLength);
  expect(out.snapshot.sha256).toBe(createHash('sha256').update(grabbed.snapshot).digest('hex'));
});

test('explicit place/chain steps resolve by real offer semantics (unit)', () => {
  const offers: any[] = [0, 1, 2, 3, 4].map((i) => ({
    id: 'place:' + i, kind: 'place', label: '选择区域 玩家0 位置8 格' + i,
  }));
  expect(resolvePlaceChoice({ zone: 'spell', column: 2 }, { count: 1 }, offers)).toEqual(['place:2']);
  expect(resolvePlaceChoice({ place: 1 }, { count: 1 }, offers)).toEqual(['place:1']);
  expect(resolvePlaceChoice({ places: [{ column: 0 }, { zone: 8, column: 3 }] }, { count: 2 }, offers))
    .toEqual(['place:0', 'place:3']);
  expect(executeStep({ op: 'place', zone: 'spell', column: 2 } as any, 'select_place',
    { count: 1 }, offers).ok).toBe(true);
  expect(executeStep({ op: 'place', zone: 'monster', column: 2 } as any, 'select_place',
    { count: 1 }, offers).ok).toBe(false);
  const chain: any[] = [
    { id: 'chain:0', kind: 'chain', card_id: 9726840, label: '连锁 1: 闪刀起动-连刀 desc=0' },
    { id: 'no', kind: 'no', label: '不连锁（放弃这次连锁机会）' },
  ];
  expect(executeStep({ op: 'chain', card: '闪刀起动-连刀' } as any, 'select_chain', {}, chain).choice)
    .toEqual(['chain:0']);
  expect(executeStep({ op: 'chain_pass' } as any, 'select_chain', { any_forced: false }, chain).choice)
    .toEqual(['no']);
  expect(executeStep({ op: 'chain_pass' } as any, 'select_chain', { any_forced: true },
    [{ id: 'chain:0', kind: 'chain', card_id: 9726840, label: '连锁 1: 闪刀起动-连刀 desc=0', forced: true }]).ok)
    .toBe(false);
});

test('explicit place step picks the written column on a real engine prompt', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([
    { op: 'summon', card_id: 23401839 },
    { op: 'place', zone: 'monster', column: 1 },
    { op: 'end' },
  ]);
  const out = await runDryrun(input(flow), runtime);
  expect(out.baseline.status).toBe('opponent_decision');
  const steps = (out.baseline.trace || []).filter((t: any) => t.event === 'step');
  const place = steps.find((t: any) => t.op === 'place');
  expect(place).toBeTruthy();
  expect((place as any).choice).toEqual(['place:1']);
  // step object identity survives the chain/place handling: every authored
  // step (including end after the place step) is reported executed.
  expect((out.baseline.steps || []).every((s: any) => s.outcome === 'executed')).toBe(true);
});

test('2026-12-31 default chain: select_place override is applied and event is tracked', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  const base = await runDryrun(input(flow, { options: { track_defaults: true } as any }), runtime);
  expect(base.ok).toBe(true);
  const events: any[] = (base.baseline as any).default_events || [];
  expect(events.length).toBeGreaterThanOrEqual(1);
  const ev = events[0];
  expect(ev.prompt).toBe('select_place');
  expect(ev.source).toBe('mechanic');
  expect(ev.mechanical_choice).toEqual(['place:0']);
  expect(ev.offers.length).toBeGreaterThanOrEqual(2);
  const chosen = String(ev.offers[ev.offers.length - 1].id);
  const out = await runDryrun(input(flow, { options: {
    track_defaults: true,
    default_overrides: [{ occurrence: 0, prompt: 'select_place', source: 'exp_default',
      choice: [chosen], script: 'test.place', confidence: 0.9 }],
  } as any }), runtime);
  expect(out.ok).toBe(true);
  const ev2: any[] = (out.baseline as any).default_events || [];
  expect(ev2[0].source).toBe('exp_default');
  expect(ev2[0].override.script).toBe('test.place');
  expect(ev2[0].override.choice).toEqual([chosen]);
  const stepPlace = (out.baseline.trace || []).find((t: any) => t.event === 'exp_default');
  expect(stepPlace).toMatchObject({ prompt: 'select_place', source: 'exp_default', choice: [chosen], script: 'test.place' });
  // the flow still completes; the overridden place is a real engine answer
  expect(out.baseline.status).toBe('flow_completed');
});

test('2026-12-31 default chain: an illegal override fails closed (default_override_invalid)', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  const out = await runDryrun(input(flow, { options: {
    track_defaults: true,
    default_overrides: [{ occurrence: 0, prompt: 'select_place', source: 'exp_default',
      choice: ['place:999'], script: 'bad', confidence: 0.9 }],
  } as any }), runtime);
  expect(out.ok).toBe(false);
  expect(out.baseline.status).toBe('flow_interrupted');
  expect((out.baseline as any).error_code).toBe('default_override_invalid');
  expect((out.baseline.errors || []).some((e: any) => e.code === 'default_override_invalid')).toBe(true);
});

test('2026-12-31 forced single offer is auto-answered without a written step', () => {
  // 2027-01-01 phase End / end split: `end` needs the End Phase; use a neutral
  // step here so the forced-unique auto path is what is under test.
  const st = newFlowState({ schema: 'ygo-flow/1', id: 'f', deck: 'd', steps: [{ op: 'chain_pass' }] } as any);
  const r = tryExecute(st as any, 'select_option', {}, [{ id: '7', kind: 'option', label: '选项 0' }] as any, {} as any);
  expect(r).toMatchObject({ kind: 'auto', choice: ['7'], auto: 'mechanic_select_option' });
  const r2 = tryExecute(newFlowState({ schema: 'ygo-flow/1', id: 'f', deck: 'd', steps: [{ op: 'chain_pass' }] } as any) as any,
    'select_option', {}, [{ id: '7', kind: 'option' }, { id: '8', kind: 'option' }] as any, {} as any);
  // 2027-01-01 flow.auto removed: select_option defaults to index 0 mechanically.
  expect(r2).toMatchObject({ kind: 'auto', choice: ['7'], auto: 'mechanic_select_option' });
  // flow.auto is gone: an old auto field is ignored and the mechanic default applies
  const st3 = newFlowState({ schema: 'ygo-flow/1', id: 'f', deck: 'd',
    auto: { select_option: { index: 3 } }, steps: [{ op: 'chain_pass' }] } as any);
  const r3 = tryExecute(st3 as any, 'select_option', {}, [{ id: '7', kind: 'option' }] as any, {} as any);
  expect(r3).toMatchObject({ kind: 'auto', choice: ['7'], auto: 'mechanic_select_option' });
});

test('2026-12-31 parameter omission: written select_card count is a strict assertion', () => {
  const offers: any[] = [
    { id: 'c0', kind: 'card', card: { name: 'a' } },
    { id: 'c1', kind: 'card', card: { name: 'b' } },
  ];
  // count omitted: engine-exact count when fixed (min=max=1)
  expect(executeStep({ op: 'select_card', names: ['a'] } as any, 'select_card',
    { min: 1, max: 1 }, offers).choice).toEqual(['c0']);
  // written count=2 against a fixed 1-card engine offer fails instead of clamping
  expect(executeStep({ op: 'select_card', names: ['a', 'b'], count: 2 } as any, 'select_card',
    { min: 1, max: 1 }, offers).ok).toBe(false);
  // min/max keywords keep the engine-derived count
  expect(executeStep({ op: 'select_card', names: ['a', 'b'], count: 'max' } as any, 'select_card',
    { min: 1, max: 2 }, offers).choice).toEqual(['c0', 'c1']);
});

test('an optional step is never skipped: an inapplicable step interrupts the flow; condition branches work', async () => {
  const optional = baseFlow([
    { op: 'battle', optional: true },
    { op: 'summon', card_id: 23401839 },
  ]);
  const out = await runDryrun(input(optional), runtime);
  expect(out.ok).toBe(false);
  expect(out.baseline.status).toBe('flow_interrupted');
  expect(out.baseline.error_code).toBe('step_no_legal_mapping');
  expect(out.baseline.steps[0].outcome).toBe('failed');
  expect(out.baseline.steps[1].outcome).toBe('not_reached');

  const cond = baseFlow([
    { op: 'if', when: { you_lp_gte: 8000 }, then: [{ op: 'summon', card_id: 23401839 }], else: [{ op: 'battle' }] },
  ]);
  const out2 = await runDryrun(input(cond), runtime);
  expect(out2.ok).toBe(true);
  // 2027-01-02: the untaken else branch is skipped on this path, never an
  // unexecuted ('not_reached') step of the flow.
  expect(out2.baseline.steps.map((s) => [s.step, s.op, s.outcome])).toEqual([
    [1, 'summon', 'executed'], [2, 'battle', 'skipped'],
  ]);

  const condFalse = baseFlow([
    { op: 'if', when: { you_lp_gte: 9000 }, then: [{ op: 'battle' }], else: [{ op: 'summon', card_id: 23401839 }] },
  ]);
  const out3 = await runDryrun(input(condFalse), runtime);
  expect(out3.ok).toBe(true);
  expect(out3.baseline.steps.find((s) => s.step === 2)!.outcome).toBe('executed');
});

test('2027-01-02 if/else taken path only: untaken branch steps are skipped; end -> opponent_decision has no unexecuted step', async () => {
  jest.setTimeout(180000);
  // Taken then: summon + nested if (its untaken else is skipped recursively).
  // Untaken outer else: a nested branch with several steps, all skipped.
  const flow = baseFlow([
    { op: 'if', when: { you_lp_gte: 8000 },
      then: [
        { op: 'summon', card_id: 23401839 },
        { op: 'if', when: { you_lp_gte: 1 },
          then: [], else: [{ op: 'battle' }, { op: 'end' }] },
      ],
      else: [
        { op: 'if', when: { you_lp_lte: 0 },
          then: [{ op: 'battle' }], else: [{ op: 'mp2' }] },
        { op: 'end' },
      ] },
    { op: 'end' },
  ]);
  const out = await runDryrun(input(flow), runtime);
  expect(out.ok).toBe(false);  // sidecar: end -> opponent decision, not flow_completed
  expect(out.baseline.status).toBe('opponent_decision');
  expect(out.errors).toEqual([]);
  const steps = out.baseline.steps || [];
  expect(steps.filter((s) => s.outcome === 'not_reached')).toEqual([]);
  expect(steps.filter((s) => s.outcome === 'skipped').length).toBeGreaterThanOrEqual(4);
  expect(steps.every((s) => s.outcome === 'executed' || s.outcome === 'skipped')).toBe(true);
  // the taken outer then branch really executed (summon + trailing end)
  expect(steps.filter((s) => s.outcome === 'executed').map((s) => s.op)).toEqual(
    expect.arrayContaining(['summon', 'end']));
});

test('2027-01-02 branch cases: only the chosen case executes; other cases + default are skipped', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([
    { op: 'branch', cases: [
      { when: { you_lp_gte: 9000 }, steps: [{ op: 'battle' }] },
      { when: { you_lp_gte: 1 }, steps: [{ op: 'summon', card_id: 23401839 }] },
      { when: { you_lp_gte: 1 }, steps: [{ op: 'mp2' }] },
    ], default: [{ op: 'battle' }] },
    { op: 'end' },
  ]);
  const out = await runDryrun(input(flow), runtime);
  expect(out.baseline.status).toBe('opponent_decision');
  const steps = out.baseline.steps || [];
  expect(steps.find((s) => s.op === 'summon')!.outcome).toBe('executed');
  expect(steps.filter((s) => s.outcome === 'skipped').length).toBe(3);
  expect(steps.filter((s) => s.outcome === 'not_reached')).toEqual([]);
});

test('2027-01-02 while condition false at entry: body steps are skipped, not unreached', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([
    { op: 'while', when: { you_lp_gte: 9000 }, max_iters: 2, steps: [{ op: 'battle' }] },
    { op: 'end' },
  ]);
  const out = await runDryrun(input(flow), runtime);
  expect(out.baseline.status).toBe('opponent_decision');
  const steps = out.baseline.steps || [];
  expect(steps.find((s) => s.op === 'battle')!.outcome).toBe('skipped');
  expect(steps.find((s) => s.op === 'end')!.outcome).toBe('executed');
  expect(steps.filter((s) => s.outcome === 'not_reached')).toEqual([]);
});

test('interrupt reports the exact 1-based step ordinal and path (nested)', async () => {
  const flow = baseFlow([
    { op: 'summon', card_id: 23401839 },
    { op: 'if', when: { you_lp_gte: 1 }, then: [{ op: 'battle' }], else: [] },
  ]);
  const out = await runDryrun(input(flow), runtime);
  expect(out.ok).toBe(false);
  expect(out.baseline.status).toBe('flow_interrupted');
  expect(out.baseline.errors[0]).toMatchObject({ step: 2, path: 'steps[1].then[0]', code: 'step_no_legal_mapping' });
  expect(out.baseline.error_step).toBe(2);
  expect(out.baseline.error_code).toBe('step_no_legal_mapping');
  expect(out.baseline.steps[1].outcome).toBe('failed');
});

test('require_changed and unknown conditions are reported conservatively', async () => {
  const req = baseFlow([{ op: 'summon', card_id: 23401839 }], { require: { you_lp_gte: 9000 } });
  const out = await runDryrun(input(req), runtime);
  expect(out.ok).toBe(false);
  expect(out.baseline.errors[0]).toMatchObject({ step: null, code: 'require_changed' });

  const unknownCtx = { view_player: 0 as const };
  const withWhen = baseFlow([{ op: 'summon', card_id: 23401839 }], { when: { phase_in: ['Main1'] } });
  const out2 = await runDryrun({ snapshot: grabbed.snapshot, pending_message: grabbed.pending, flow: withWhen, context: unknownCtx } as any, runtime);
  expect(out2.ok).toBe(true);
  expect(out2.warnings.some((w) => w.code === 'condition_unknown')).toBe(true);
  expect(out2.warnings.some((w) => w.code === 'start_when_false')).toBe(true);
});

test('hypothesis: opponent interrupts at window 1 -> comparison reports survives_changed and trigger details', async () => {
  const flow = baseFlow([
    { op: 'set_spell', card_id: 51452091 },
    { op: 'summon', card_id: 23401839 },
  ]);
  const hyps = [{ id: 'opp-1', at: { window: 1 }, action: { kind: 'activate', card_id: 56713174 } as any }];
  const out = await runDryrun(input(flow, { hypotheses: hyps }), runtime);
  expect(out.baseline.status).toBe('flow_completed');
  expect(out.baseline.steps_executed).toBe(2);
  // m33: the flow no longer stops the instant its last step's response is submitted;
  // the post-summon opponent windows are now simulated too (window 1 is still the first).
  // 2027-01-02 user ruling: the unwritten optional select_effect_yn during the
  // summon's settlement is now answered with a plan-driven NO instead of the old
  // mechanic yes; the summon trigger therefore no longer activates and one extra
  // opponent chain window is reached (2 -> 3).
  expect(out.baseline.stats!.opponent_chain_windows).toBe(3);
  expect(out.branches).toHaveLength(1);
  const br = out.branches[0];
  expect(br.trigger).toMatchObject({ window: 1, after_step: 1, chain_index: 0, code: 56713174 });
  expect(br.warnings.some((w) => w.code === 'hypothesis_triggered')).toBe(true);
  expect(out.comparison[1].triggered).toBe(true);
  expect(out.comparison[1].verdict).toBe('survives_changed');
  expect(out.comparison[1].first_divergence_seq).not.toBeNull();
});

test('hypothesis not offered at the reached window -> hypothesis_not_applicable; never reached -> hypothesis_not_reached', async () => {
  const flow = baseFlow([
    { op: 'set_spell', card_id: 51452091 },
    { op: 'summon', card_id: 23401839 },
  ]);
  const na = await runDryrun(input(flow, { hypotheses: [{ id: 'bad-card', at: { window: 1 }, action: { kind: 'activate', card_id: 123456789 } }] }), runtime);
  expect(na.branches[0].status).toBe('hypothesis_not_applicable');
  expect(na.branches[0].errors[0].code).toBe('hypothesis_not_applicable');
  expect(na.comparison[1].verdict).toBe('not_applicable');

  const short = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  // m33: window 1 is now reached after the last step (its chain windows are simulated);
  // use a window ordinal that the (finite) line never reaches for the not_reached case.
  const nr = await runDryrun(input(short, { hypotheses: [{ id: 'too-late', at: { window: 99 }, action: { kind: 'activate', card_id: 56713174 } }] }), runtime);
  expect(nr.branches[0].status).toBe('hypothesis_not_reached');
  expect(nr.comparison[1].verdict).toBe('not_reached');
});

test('disruptions interface slot is accepted and echoed; malformed flow yields invalid_flow', async () => {
  const disruptions = { own_remaining: [{ id: 'ash', count: 1 }], opponent_known: [{ card_id: 14558127, count: 2 }], note: 'integration-shape-placeholder' };
  const flow = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  const out = await runDryrun(input(flow, { context: { ...(grabbed.context as any), disruptions } } as any), runtime);
  expect(out.ok).toBe(true);
  expect(out.disruptions).toEqual(disruptions);

  const bad = await runDryrun(input({ schema: 'ygo-flow/1', id: 'bad', deck: 'x', steps: [{ op: 'nonsense' }] }), runtime);
  expect(bad.ok).toBe(false);
  expect(bad.errors[0].code).toBe('invalid_flow');
});

test('m43: dryrun baseline+hypothesis branches remove their Emscripten process listeners', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([
    { op: 'set_spell', card_id: 51452091 },
    { op: 'summon', card_id: 23401839 },
  ]);
  const hyps = [{ id: 'opp-1', at: { window: 1 }, action: { kind: 'activate', card_id: 56713174 } as any }];
  const listenerCount = () => process.listenerCount('uncaughtException') + process.listenerCount('unhandledRejection');
  const before = listenerCount();
  for (let i = 0; i < 2; i++) {
    const out = await runDryrun(input(flow, { hypotheses: hyps }), runtime);
    expect(out.ok).toBe(true);
    expect(out.branches).toHaveLength(1);
  }
  // Each simulateBranch created a 16.7MB Emscripten module; before m43 each left two
  // process listeners (and the module closure) behind, so this grew by 8 here.
  expect(listenerCount()).toBe(before);
});

test('m43: endgame turn removes its Emscripten process listeners too', async () => {
  jest.setTimeout(180000);
  const flow = baseFlow([{ op: 'summon', card_id: 23401839 }]);
  const listenerCount = () => process.listenerCount('uncaughtException') + process.listenerCount('unhandledRejection');
  const before = listenerCount();
  const out = await runEndgameTurn({
    snapshot: grabbed.snapshot,
    pending_message: grabbed.pending,
    view_player: 0,
    context: { ...(grabbed.context as any) },
    flow,
  }, runtime);
  expect(out.ok).toBe(true);
  expect(listenerCount()).toBe(before);
});

test('m45: server gate survives a concurrent burst and a follow-up request (handoff does not leak a slot)', async () => {
  jest.setTimeout(300000);
  const srv = await startDryrunServer({
    port: 0, token: '', cardsPath: FIXTURE.cardsPath, scriptDir: FIXTURE.scriptDir,
    maxConcurrent: 1, maxQueue: 8,
  });
  try {
    const payload = serverPayload(baseFlow([{ op: 'summon', card_id: 23401839 }]));
    const burst = await Promise.all([0, 1, 2, 3].map(() => postDryrun(srv.port, payload)));
    for (const r of burst) {
      expect(r.status).toBe(200);
      expect(r.json && r.json.ok).toBe(true);
    }
    // Before m45 the handoff left inFlight > 0 forever: this request would hang.
    const after = await postDryrun(srv.port, payload);
    expect(after.status).toBe(200);
    expect(after.json && after.json.ok).toBe(true);
  } finally {
    await srv.close();
  }
});

test('m45: bounded queue rejects overflow with 503 busy and recovers after drain', async () => {
  jest.setTimeout(300000);
  const srv = await startDryrunServer({
    port: 0, token: '', cardsPath: FIXTURE.cardsPath, scriptDir: FIXTURE.scriptDir,
    maxConcurrent: 1, maxQueue: 2,
  });
  try {
    const payload = serverPayload(baseFlow([{ op: 'summon', card_id: 23401839 }]));
    const burst = await Promise.all(Array.from({ length: 8 }, () => postDryrun(srv.port, payload)));
    const ok = burst.filter((r) => r.status === 200);
    const busy = burst.filter((r) => r.status === 503);
    expect(ok.length).toBeGreaterThan(0);
    expect(busy.length).toBeGreaterThan(0);
    expect(ok.length + busy.length).toBe(8);
    for (const r of ok) expect(r.json && r.json.ok).toBe(true);
    for (const r of busy) expect(r.json && r.json.error && r.json.error.code).toBe('busy');
    const after = await postDryrun(srv.port, payload);
    expect(after.status).toBe(200);
    expect(after.json && after.json.ok).toBe(true);
  } finally {
    await srv.close();
  }
});

test('m45: concurrent runDryrun calls serialize capture windows and leave no process listeners', async () => {
  jest.setTimeout(300000);
  const flow = baseFlow([
    { op: 'set_spell', card_id: 51452091 },
    { op: 'summon', card_id: 23401839 },
  ]);
  const hyps = [{ id: 'opp-1', at: { window: 1 }, action: { kind: 'activate', card_id: 56713174 } as any }];
  const listenerCount = () => process.listenerCount('uncaughtException') + process.listenerCount('unhandledRejection');
  const before = listenerCount();
  const outs = await Promise.all([0, 1, 2, 3].map(() => runDryrun(input(flow, { hypotheses: hyps }), runtime)));
  for (const out of outs) {
    expect(out.ok).toBe(true);
    expect(out.branches).toHaveLength(1);
  }
  // Without the serialized capture window the overlapping captures chained
  // process.on wrappers and left listeners (and their 16.7MB modules) behind.
  expect(listenerCount()).toBe(before);
});
