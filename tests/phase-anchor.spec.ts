// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import fs from 'node:fs';
import initSqlJs from 'sql.js';
import {
  YGOProMsgResponseBase,
  YGOProMsgNewPhase,
  YGOProMsgNewTurn,
} from 'ygopro-msg-encode';
import { createOcgcoreWrapper } from '../src/create-ocgcore-wrapper';
import { createDuelFromYrp } from '../src/play-yrp';
import { SqljsCardReader } from '../src/card-reader';
import { DirScriptReader } from '../src/script-reader';
import { getReplayFixturePaths } from './helpers/ygopro-resources';
import { createDryrunRuntime, type DryrunRuntime } from '../src/dryrun/runtime';
import { runDryrun } from '../src/dryrun/dryrun';
import {
  newFlowState,
  peek,
  phaseAnchorMatches,
  tryExecute,
} from '../src/dryrun/flow-engine';
import { phaseNameOf } from '../src/dryrun/observation';
import type { DryrunInput } from '../src/dryrun/types';

let FIXTURE: ReturnType<typeof getReplayFixturePaths>;
let runtime: DryrunRuntime;
const AUTO = {
  select_card: { count: 'min' },
  select_option: { index: 0 },
  select_effect_yn: { yes: true },
  select_position: { position: 'face_up_attack' },
};

interface Grab {
  snapshot: Uint8Array;
  pending: Uint8Array;
  context: { view_player: 0; phase: string; turn_player: number; turn: number };
}

type GrabKind = 'our_idle' | 'opp_idle' | 'opp_draw_chain';

async function grabAtPrompt(kind: GrabKind): Promise<Grab> {
  const SQL = await initSqlJs();
  const wrapper: any = await createOcgcoreWrapper();
  wrapper.setScriptReader(DirScriptReader(FIXTURE.scriptDir));
  wrapper.setCardReader(SqljsCardReader(SQL, fs.readFileSync(FIXTURE.cardsPath)));
  wrapper.setMessageHandler((_d: any, message: any) => { throw new Error('unexpected message handler ' + message); });
  const replay = createDuelFromYrp(wrapper, fs.readFileSync(FIXTURE.yrpPath));
  const responses = replay.yrp.responses.slice();
  let phase: string | undefined;
  let turnPlayer: number | undefined;
  let turn = 0;
  for (let step = 0; step < 20000; step++) {
    const result = replay.duel.process();
    if (result.status === 2) break;
    for (const m of result.messages ?? []) {
      if (m instanceof YGOProMsgNewPhase) phase = phaseNameOf(m.phase);
      if (m instanceof YGOProMsgNewTurn) { turn += 1; turnPlayer = m.player & 1; }
      if (m instanceof YGOProMsgResponseBase) {
        const nm = m.constructor.name;
        const who = (m as any).player;
        let hit = false;
        if (kind === 'our_idle') hit = nm === 'YGOProMsgSelectIdleCmd' && who === 0;
        else if (kind === 'opp_idle') hit = nm === 'YGOProMsgSelectIdleCmd' && who === 1;
        else if (kind === 'opp_draw_chain') {
          hit = nm === 'YGOProMsgSelectChain' && who === 0 && turnPlayer === 1 && phase === 'Draw';
        }
        if (hit) {
          return {
            snapshot: replay.duel.snapshot(),
            pending: m.toPayload(),
            context: { view_player: 0, phase: phase as string, turn_player: turnPlayer as number, turn },
          };
        }
        const r = responses.shift();
        if (!r) throw new Error('replay ran out of responses before ' + kind);
        replay.duel.setResponse(r);
      }
    }
  }
  throw new Error('replay fixture did not reach ' + kind);
}

function flowOf(steps: any[], extra?: any): any {
  return { schema: 'ygo-flow/1', id: 'phase-anchor', deck: 'test', auto: AUTO, steps, ...(extra || {}) };
}

let ourGrab: Grab;
let oppGrab: Grab;
let oppDrawChainGrab: Grab;

beforeAll(async () => {
  FIXTURE = getReplayFixturePaths();
  runtime = await createDryrunRuntime({ cardsPath: FIXTURE.cardsPath, scriptDir: FIXTURE.scriptDir });
  ourGrab = await grabAtPrompt('our_idle');
  oppGrab = await grabAtPrompt('opp_idle');
  oppDrawChainGrab = await grabAtPrompt('opp_draw_chain');
});

afterAll(() => {
  try { runtime.close(); } catch { /* ignore */ }
});

function inputAt(g: Grab, flow: any): DryrunInput {
  return {
    schema: 'ygo-dryrun-request/1',
    snapshot: g.snapshot,
    pending_message: g.pending,
    flow,
    context: { ...(g.context as any) },
  } as unknown as DryrunInput;
}

const CHAIN_OFFERS: any[] = [
  { id: 'chain:0', kind: 'chain', card_id: 23434538,
    card: { known: true, id: 23434538, name: 'test card' }, label: '连锁 1: test card' },
  { id: 'no', kind: 'no', label: '不连锁' },
];

test('phase anchor unit: own Draw matches select_chain, runs the direct card chain as an action', () => {
  const flow = flowOf([
    { op: 'phase', phase: 'Draw' },
    { op: 'chain', card_id: 23434538, follow: [{ op: 'option', index: 0 }] },
  ]);
  const st = newFlowState(flow);
  const obs: any = { turn: 1, phase: 'Draw', turn_player: 'you', chain: [] };
  const r: any = tryExecute(st, 'select_chain', {}, CHAIN_OFFERS, obs);
  expect(r.kind).toBe('step');
  expect(r.choice).toEqual(['chain:0']);
  expect(r.phase_anchored).toBe(true);
  expect(st.steps_executed).toBe(1);
  const r2: any = tryExecute(st, 'select_option', {},
    [{ id: 'option:0', kind: 'option', label: 'x' }], obs);
  expect(r2).toMatchObject({ kind: 'step', choice: ['option:0'] });
  expect(tryExecute(st, 'select_card', {}, [], obs).kind).toBe('done');
});

test('phase anchor unit: surface/strict-order rules (own phase, auto coverage, no match detail)', () => {
  // 2027-01-01 instant phase: phase = time point; siblings are in-phase steps.
  const draw: any = { turn: 1, phase: 'Draw', turn_player: 'you', chain: [] };
  const main1: any = { turn: 1, phase: 'Main1', turn_player: 'you', chain: [] };
  const flow = flowOf([
    { op: 'phase', phase: 'Main1' },
    { op: 'phase', phase: 'End' },
    { op: 'end' },
  ]);
  const st = newFlowState(flow);
  const w: any = tryExecute(st, 'select_chain', {}, CHAIN_OFFERS, draw);
  expect(w.kind).toBe('wait');
  const t: any = tryExecute(st, 'select_idle', { can_end_phase: true },
    [{ id: 'end', kind: 'end' }], main1);
  expect(t).toMatchObject({ kind: 'step', choice: ['end'] });
  const done: any = tryExecute(st, 'select_chain', {}, [{ id: 'no', kind: 'no' }],
    { turn: 1, phase: 'End', turn_player: 'you', chain: [] });
  expect(done.kind).toBe('done');
  // pre-transition braces: chain runs BEFORE the transition; already in the
  // declared phase -> the pre window is gone (located error instead of silently
  // running the chain inside the phase).
  const pre = flowOf([
    { op: 'phase', phase: 'Main1', pre_steps: [
      { op: 'chain', card_id: 23434538, follow: [{ op: 'option', index: 0 }] },
    ] },
  ]);
  const stPre = newFlowState(pre);
  const r: any = tryExecute(stPre, 'select_idle', {}, [{ id: 'end', kind: 'end' }], main1);
  expect(r.kind).toBe('interrupt');
  expect(r.reason).toBe('phase_pre_window_missed');
  const stPre2 = newFlowState(pre);
  const r2: any = tryExecute(stPre2, 'select_chain', {}, CHAIN_OFFERS,
    { turn: 1, phase: 'Standby', turn_player: 'you', chain: [] });
  expect(r2).toMatchObject({ kind: 'step', choice: ['chain:0'] });
  expect(r2.phase_anchored).toBe(true);
});

test('phase anchor unit: opp phase matches the phase_enter observation only, and chain_pass is not an action', () => {
  const opp = flowOf([
    { op: 'phase', phase: 'Battle', owner: 'opponent' },
    { op: 'chain_pass' },
  ]);
  const prev: any = { turn: 2, phase: 'Main1', turn_player: 'opponent', chain: [] };
  const cur: any = { turn: 2, phase: 'BattleStart', turn_player: 'opponent', chain: [] };
  expect(phaseAnchorMatches(opp.steps[0], cur, 'select_chain', prev)).toBe(true);
  expect(phaseAnchorMatches(opp.steps[0], cur, 'select_chain', null)).toBe(true);
  expect(phaseAnchorMatches(opp.steps[0], cur, 'select_chain', cur)).toBe(true);
  expect(phaseAnchorMatches(opp.steps[0], { ...cur, turn_player: 'you' }, 'select_chain', prev)).toBe(false);
  const st = newFlowState(opp);
  const r: any = tryExecute(st, 'select_chain', {},
    [{ id: 'no', kind: 'no' }], cur, { prompt: 'select_chain', previousObs: prev });
  expect(r).toMatchObject({ kind: 'step', choice: ['no'] });
  expect(r.phase_anchored).toBeUndefined();
});

test('chain step answers an engine select_effect_yn window for its own card (implicit activation)', () => {
  // 2027-01-01 user ruling: `chain <card>` declares activation intent; the
  // engine may present the optional summon trigger as a yes/no window.  The
  // chain step must answer yes for its own card, and must not answer a yn
  // window that names another card.
  const flow = flowOf([{ op: 'chain', card_id: 76072561, follow: [{ op: 'select_card', card_id: 63166095 }] }]);
  const offers: any[] = [
    { id: 'yes', kind: 'yes', label: '发动（是）' },
    { id: 'no', kind: 'no', label: '不发动（否）' },
  ];
  const obs: any = { turn: 1, phase: 'Main1', turn_player: 'you', chain: [] };
  const st = newFlowState(flow);
  const r: any = tryExecute(st, 'select_effect_yn',
    { card: { id: 76072561, name: '闪刀姬=零露' } }, offers, obs);
  expect(r).toMatchObject({ kind: 'step', choice: ['yes'] });
  expect(st.steps_executed).toBe(1);
  // explicit chain step wins over an auto select_effect_yn mapping too
  const st3 = newFlowState({ ...flow, auto: { select_effect_yn: { yes: false } } });
  const r3: any = tryExecute(st3, 'select_effect_yn',
    { card: { id: 76072561, name: '闪刀姬=零露' } }, offers, obs);
  expect(r3).toMatchObject({ kind: 'step', choice: ['yes'] });
  // 2027-01-02 user ruling: an ACTIVE flow answers an optional trigger yn
  // window it did not declare with an explicit plan-driven no (the global
  // mechanic default yes only applies when no flow covers the window).
  const st2 = newFlowState({ ...flow, auto: {} });
  const r2: any = tryExecute(st2, 'select_effect_yn',
    { card: { id: 99999999, name: 'other card' } }, offers, obs);
  expect(r2).toMatchObject({ kind: 'auto', choice: ['no'], auto: 'plan_effect_no' });
  expect(st2.steps_executed).toBe(0);
});

test('phase anchor real engine: phase Main1 { summon } anchors at our select_idle and completes', async () => {
  jest.setTimeout(180000);
  expect(ourGrab.context.phase).toBe('Main1');
  const flow = flowOf([
    { op: 'phase', phase: 'Main1' },
    { op: 'summon', card_id: 23401839 },
  ]);
  const out = await runDryrun(inputAt(ourGrab, flow), runtime);
  expect(out.ok).toBe(true);
  expect(out.baseline.status).toBe('flow_completed');
  const tr: any[] = out.baseline.trace as any[];
  expect(tr[0]).toMatchObject({ event: 'phase_anchor', phase: 'Main1', owner: 'you' });
  const steps = tr.filter((t) => t.event === 'step');
  expect(steps[0]).toMatchObject({ op: 'summon', path: 'steps[1]', prompt: 'select_idle' });
  expect((out.baseline as any).stats.phase_anchors).toBe(1);
  expect((out.baseline.steps || []).every((s: any) => s.outcome === 'executed')).toBe(true);
});

test('phase anchor real engine: opp phase Battle drives the opponent Main1->Battle (no our decision in Battle => runtime parity)', async () => {
  jest.setTimeout(180000);
  expect(oppGrab.context.phase).toBe('Main1');
  expect(oppGrab.context.turn_player).toBe(1);
  const flow = flowOf([
    { op: 'phase', phase: 'Battle', owner: 'opponent' },
    { op: 'chain', card_id: 23434538 },
  ]);
  const out = await runDryrun(inputAt(oppGrab, flow), runtime);
  const tr: any[] = out.baseline.trace as any[];
  const drive = tr.find((t) => t.event === 'opponent' && t.op === 'phase_drive');
  expect(drive).toBeTruthy();
  expect(drive.choice).toEqual(['battle']);
  expect(String(drive.detail)).toContain('Battle');
  // The live controller only sees its own prompts, so the opponent's phase
  // change is matched only when OUR next decision is in that phase.  This
  // replay gives us no decision during the opponent's Battle phase: the
  // anchor must NOT fire at the opponent's own chain/battle prompts.
  expect(tr.find((t) => t.event === 'phase_anchor')).toBeUndefined();
  expect(out.baseline.status).toBe('opponent_decision');
  expect(tr[tr.length - 1]).toMatchObject({ event: 'stop', prompt: 'select_battle' });
  expect((out.baseline.steps || [])[0]).toMatchObject({ op: 'chain', outcome: 'not_reached' });
});

test('phase anchor real engine: opp phase Draw matches at our select_chain in the opponent Draw phase', async () => {
  jest.setTimeout(180000);
  expect(oppDrawChainGrab.context.phase).toBe('Draw');
  expect(oppDrawChainGrab.context.turn_player).toBe(1);
  const flow = flowOf([
    { op: 'phase', phase: 'Draw', owner: 'opponent' },
    { op: 'chain_pass' },
  ]);
  const out = await runDryrun(inputAt(oppDrawChainGrab, flow), runtime);
  const tr: any[] = out.baseline.trace as any[];
  const anchor = tr.find((t) => t.event === 'phase_anchor');
  expect(anchor).toBeTruthy();
  expect(anchor).toMatchObject({ phase: 'Draw', owner: 'opponent', turn_player: 'opponent', prompt: 'select_chain' });
  const step = tr.find((t) => t.event === 'step' && t.op === 'chain_pass');
  expect(step).toMatchObject({ prompt: 'select_chain', choice: ['no'] });
  // After our chain_pass the engine moves on to the opponent's next prompt,
  // which stops the passive dryrun (all our steps already executed).
  expect(['flow_completed', 'opponent_decision']).toContain(out.baseline.status);
  expect((out.baseline.steps || []).every((s: any) => s.outcome === 'executed')).toBe(true);
  expect((out.baseline as any).stats.phase_anchors).toBe(1);
});

test('flow-only decisions: explicit chain_pass runs at an opponent-turn select_chain window without a phase anchor', async () => {
  jest.setTimeout(180000);
  // 2027-01-01 user ruling: opponent-turn LLM decisions are flows too.  An
  // explicit chain/chain_pass step applies to EVERY our select_chain window,
  // including the opponent's turn, with no phase anchor needed.  Before this
  // change the dryrun ignored the written step and only mechanic-passed.
  const flow = flowOf([{ op: 'chain_pass' }]);
  const out = await runDryrun(inputAt(oppDrawChainGrab, flow), runtime);
  // ok=false is expected when the passive dryrun hands the turn back at the
  // opponent's next decision; the step/execution trace is the proof here.
  expect(out.baseline.errors || []).toEqual([]);
  const tr = (out.baseline.trace as any[]) || [];
  const step = tr.find((t) => t.event === 'step' && t.op === 'chain_pass');
  expect(step).toMatchObject({ prompt: 'select_chain', choice: ['no'] });
  expect(['flow_completed', 'opponent_decision']).toContain(out.baseline.status);
});

test('2027-01-02 explicit chain pre-window miss reports phase_pre_window_missed, not step_no_legal_mapping (real Draw snapshot)', async () => {
  jest.setTimeout(180000);
  expect(oppDrawChainGrab.context.phase).toBe('Draw');
  // `phase Draw { chain ... }` compiles to phase.pre_steps.  The snapshot is
  // already at our select_chain in the Draw phase: the pre-transition window
  // is gone.  The chain offer itself is not the problem, so the dryrun error
  // must keep the root cause and the fix hint instead of claiming that no
  // chain offer matches the window.
  const flow = flowOf([
    { op: 'phase', phase: 'Draw', pre_steps: [
      { op: 'chain', card_id: 20508881, follow: [{ op: 'option', index: 0 }] },
    ] },
  ]);
  const out = await runDryrun(inputAt(oppDrawChainGrab, flow), runtime);
  const errs: any[] = (out.baseline.errors as any[]) || [];
  expect(errs.length).toBeGreaterThan(0);
  expect(errs[0].code).toBe('phase_pre_window_missed');
  expect(errs[0].reason).toBe('phase_pre_window_missed');
  expect(String(errs[0].message)).toContain('平级 chain');
  expect(String(errs[0].message)).not.toContain('no matching chain offer');
  expect(out.baseline.status).toBe('flow_interrupted');
});

test('2027-01-02 flat `phase Draw` + sibling chain is the legal in-phase form (unit)', () => {
  const flow = flowOf([
    { op: 'phase', phase: 'Draw' },
    { op: 'chain', card_id: 20508881, follow: [{ op: 'option', index: 0 }] },
  ]);
  const st = newFlowState(flow);
  const obs: any = { turn: 1, phase: 'Draw', turn_player: 'you', chain: [] };
  const offers: any[] = [
    { id: 'chain:0', kind: 'chain', card_id: 20508881,
      card: { known: true, id: 20508881, name: '绚岚之见神' }, label: '连锁 1: 绚岚之见神' },
    { id: 'no', kind: 'no', label: '不连锁' },
  ];
  const r: any = tryExecute(st, 'select_chain', {}, offers, obs);
  expect(r.kind).toBe('step');
  expect(r.choice).toEqual(['chain:0']);
  expect(r.phase_anchored).toBe(true);
  expect(st.steps_executed).toBe(1);
});
