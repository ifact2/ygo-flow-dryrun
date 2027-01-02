// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
// 2027-01-02 card-text effect ordinal (effect=N) in the dryrun flow engine.
// Unit tests: contract-resolved effect_desc is transport decoration added by
// Python core_dryrun; the engine must filter select_chain offers by it and
// answer select_effect_yn windows plan-driven (own effect yes, other effect no).
import { executeStep, newFlowState, tryExecute } from '../src/dryrun/flow-engine';

const OBS: any = { turn: 1, phase: 'Battle', turn_player: 'you', chain: [] };
const YN: any[] = [
  { id: 'yes', kind: 'yes', label: '发动（是）' },
  { id: 'no', kind: 'no', label: '不发动（否）' },
];
const CARD = { id: 91810826, name: '天杯龙 中龙' };
const CHAIN_OFFERS: any[] = [
  { id: 'chain:0', kind: 'chain', card_id: 91810826, card: CARD, desc: 1468973217,
    label: '连锁 1: 天杯龙 中龙 desc=1468973217' },
  { id: 'chain:1', kind: 'chain', card_id: 91810826, card: CARD, desc: 1468973218,
    label: '连锁 2: 天杯龙 中龙 desc=1468973218' },
  { id: 'no', kind: 'no', label: '不连锁（放弃这次连锁机会）' },
];

function chainStep(effect: number, extra?: any): any {
  return { op: 'chain', card_id: 91810826, effect,
    effect_desc: effect === 2 ? 1468973217 : 1468973218,
    effect_trigger: effect === 2,
    effect_descs: [1468973216, 1468973217, 1468973218],
    follow: [{ op: 'select_card', card_id: 44508094 }], ...(extra || {}) };
}

function stateOf(step: any) {
  return newFlowState({ schema: 'ygo-flow/1', id: 't', deck: 'test', steps: [step] } as any);
}

test('effect=N selects the select_chain offer by contract desc, not offer order', () => {
  const st = stateOf(chainStep(3));
  const r: any = tryExecute(st, 'select_chain', { any_forced: false }, CHAIN_OFFERS, OBS);
  expect(r).toMatchObject({ kind: 'step', choice: ['chain:1'] });
  const st2 = stateOf(chainStep(2));
  const r2: any = tryExecute(st2, 'select_chain', { any_forced: false }, CHAIN_OFFERS, OBS);
  expect(r2).toMatchObject({ kind: 'step', choice: ['chain:0'] });
});

test('effect=N without resolved effect_desc fails closed (never first offer)', () => {
  const step = chainStep(3);
  delete step.effect_desc;
  delete step.effect_trigger;
  delete step.effect_descs;
  const st = stateOf(step);
  const r: any = tryExecute(st, 'select_chain', { any_forced: false }, CHAIN_OFFERS, OBS);
  expect(r.kind).toBe('interrupt');
  expect(r.reason).toBe('step_no_legal_mapping');
  expect(st.steps_executed).toBe(0);
});

test('effect=2 (trigger): generic yn desc=221 answers yes and consumes the chain step', () => {
  const st = stateOf(chainStep(2));
  const r: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 221 }, YN, OBS);
  expect(r).toMatchObject({ kind: 'step', choice: ['yes'] });
  expect(st.steps_executed).toBe(1);
});

test('effect=3 (quick): generic yn for the trigger answers no without consuming; later chain picks e3', () => {
  const st = stateOf(chainStep(3));
  const r: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 221 }, YN, OBS);
  expect(r).toMatchObject({ kind: 'auto', choice: ['no'], auto: 'plan_effect_no' });
  expect(st.steps_executed).toBe(0);
  const r2: any = tryExecute(st, 'select_chain', { any_forced: false }, CHAIN_OFFERS, OBS);
  expect(r2).toMatchObject({ kind: 'step', choice: ['chain:1'] });
});

test('yn desc matching the effect itself is yes; another effect desc is no', () => {
  const st = stateOf(chainStep(3));
  const own: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 1468973218 }, YN, OBS);
  expect(own).toMatchObject({ kind: 'step', choice: ['yes'] });
  expect(st.steps_executed).toBe(1);
  const st2 = stateOf(chainStep(3));
  const other: any = tryExecute(st2, 'select_effect_yn', { card: CARD, desc: 1468973217 }, YN, OBS);
  expect(other).toMatchObject({ kind: 'auto', choice: ['no'], auto: 'plan_effect_no' });
  expect(st2.steps_executed).toBe(0);
});

test('an active flow answers an undeclared optional trigger yn with plan no (not mechanic yes)', () => {
  const st = newFlowState({ schema: 'ygo-flow/1', id: 't', deck: 'test', steps: [
    { op: 'attack', card_id: 91810826 }, { op: 'end' }] } as any);
  const r: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 221 }, YN, OBS);
  expect(r).toMatchObject({ kind: 'auto', choice: ['no'], auto: 'plan_effect_no' });
  expect(st.steps_executed).toBe(0);
});

test('a unique-offer yn window is not plan-declined (forced single stays)', () => {
  const st = stateOf(chainStep(3));
  const r: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 221 },
    [{ id: 'yes', kind: 'yes', label: '发动（是）' }], OBS);
  expect(r).toMatchObject({ kind: 'auto', choice: ['yes'] });
  expect(String(r.auto || '')).not.toBe('plan_effect_no');
});

test('executeStep effect chain adapter reports effect_yn_no for the other effect', () => {
  const r: any = executeStep(chainStep(3), 'select_effect_yn', { card: CARD, desc: 221 }, YN, OBS);
  expect(r).toMatchObject({ ok: false, effect_yn_no: true });
});

test('no effect selector keeps the old chain-implies-yes adapter for its own card', () => {
  const st = stateOf({ op: 'chain', card_id: 91810826, follow: [{ op: 'select_card', card_id: 44508094 }] });
  const r: any = tryExecute(st, 'select_effect_yn', { card: CARD, desc: 221 }, YN, OBS);
  expect(r).toMatchObject({ kind: 'step', choice: ['yes'] });
  expect(st.steps_executed).toBe(1);
});
