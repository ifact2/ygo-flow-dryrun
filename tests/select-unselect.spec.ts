// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import {
  executeAuto,
  executeStep,
  newFlowState,
  tryExecute,
  validateStructure,
} from '../src/dryrun/flow-engine';

function offer(id: string, cid: number, name: string, kind = 'card', location = 4, seq = 0) {
  return { id, kind, label: name,
    card: { known: true, id: cid, name, controller: 'you', location, seq },
    card_id: cid } as any;
}

function state(steps: any[]) {
  return newFlowState({ schema: 'ygo-flow/1', id: 't', deck: 'SkyStriker2026', steps } as any);
}

const OBS: any = { turn: 1, phase: 'Main1', turn_player: 'you', you: { lp: 8000, hand: [], monster_zones: [], spell_zones: [], graveyard: [], banished: [], extra_deck: [] }, opponent: { lp: 8000 } };
const UNSELECT_PARAMS = { min: 1, max: 1, finishable: false, cancelable: true, selected: 0 };
function unselectOffers() {
  return [offer('u:0', 87746184, '闪刀姬-阿泽莉娅', 'card', 4, 5), { id: 'cancel', kind: 'cancel', label: '取消' } as any];
}

describe('select_card names ints + select_unselect_card one-shot mapping', () => {
  test('select_card/auto names accept integer card_id (mixed with names)', () => {
    const offers = [offer('c0', 87746184, '闪刀姬-阿泽莉娅'), offer('c1', 14558127, '灰流丽')];
    const r = executeStep({ op: 'select_card', names: [87746184], count: 1 } as any,
      'select_card', { min: 1, max: 1 }, offers, OBS);
    expect(r.ok).toBe(true);
    expect(r.choice).toEqual(['c0']);
    const rr = executeStep({ op: 'select_card', names: [999999, 14558127], count: 1 } as any,
      'select_card', { min: 1, max: 1 }, offers, OBS);
    expect(rr.choice).toEqual(['c1']);
    const auto = executeAuto({ select_card: { names: [87746184], count: 1 } } as any,
      'select_card', { min: 1, max: 1 }, offers, OBS);
    expect(auto && auto.ok).toBe(true);
    expect(auto && auto.choice).toEqual(['c0']);
    const chain = [{ id: 'chain:0', kind: 'chain', label: '连锁 1: x', card: { id: 87746184, name: 'x' } }] as any;
    const ac = executeAuto({ select_chain: { names: [87746184] } } as any, 'select_chain',
      { any_forced: false }, chain, OBS);
    expect(ac && ac.choice).toEqual(['chain:0']);
    expect(validateStructure({ schema: 'ygo-flow/1', id: 't', deck: 'SkyStriker2026',
      steps: [{ op: 'select_card', names: [87746184], count: 1 }] } as any)).toEqual([]);
  });

  test('r11 sky-12: select_card answers select_unselect_card then engine auto-proceeds', () => {
    const st = state([{ op: 'select_card', names: [87746184], count: 1 }]);
    const r = tryExecute(st, 'select_unselect_card', UNSELECT_PARAMS, unselectOffers(), OBS);
    expect(r.kind).toBe('step');
    expect((r as any).choice).toEqual(['u:0']);
    expect(st.stack[0].i).toBe(0);
    expect((st as any).unselect_plan).toBeTruthy();
    // engine auto-proceeded to select_place: the select_card step is consumed
    const r2 = tryExecute(st, 'select_place', { count: 1 },
      [{ id: 'place:0', kind: 'place', label: 'x' } as any], OBS);
    expect(r2.kind).toBe('done');
    expect((st as any).unselect_plan).toBeFalsy();
    expect(st.stack.length).toBe(0);
  });

  test('r12 follow-up: completed plan auto-consumes before explicit chain_pass at select_chain', () => {
    const st = state([{ op: 'select_card', names: [87746184], count: 1 }, { op: 'chain_pass' }]);
    const r = tryExecute(st, 'select_unselect_card', UNSELECT_PARAMS, unselectOffers(), OBS);
    expect(r.kind).toBe('step');
    expect((st as any).unselect_plan).toBeTruthy();
    const chain = [{ id: 'chain:0', kind: 'chain', label: '连锁 1', card: { id: 9726840, name: '闪刀起动-连刀' } },
      { id: 'no', kind: 'no', label: '不连锁' }] as any;
    const r2 = tryExecute(st, 'select_chain', { any_forced: false }, chain, OBS);
    expect(r2.kind).toBe('step');
    expect((r2 as any).choice).toEqual(['no']);
    expect((st as any).unselect_plan).toBeFalsy();
    expect(st.steps_executed).toBe(2);
    expect(st.stack[0].i).toBe(2);
  });

  test('r12 follow-up: completed plan auto-consumes before an explicit chain card step', () => {
    const st = state([{ op: 'select_card', names: [87746184], count: 1 },
      { op: 'chain', card: '闪刀起动-连刀' }]);
    const r = tryExecute(st, 'select_unselect_card', UNSELECT_PARAMS, unselectOffers(), OBS);
    expect(r.kind).toBe('step');
    expect((st as any).unselect_plan).toBeTruthy();
    const chain = [{ id: 'chain:0', kind: 'chain', label: '连锁 1', card: { id: 9726840, name: '闪刀起动-连刀' } },
      { id: 'no', kind: 'no', label: '不连锁' }] as any;
    const r2 = tryExecute(st, 'select_chain', { any_forced: false }, chain, OBS);
    expect(r2.kind).toBe('step');
    expect((r2 as any).choice).toEqual(['chain:0']);
    expect((st as any).unselect_plan).toBeFalsy();
  });

  test('multi-select toggles then finish (one flow step)', () => {
    const st = state([{ op: 'select_card', names: [87746184, 14558127], count: 2 }]);
    const o1 = [offer('u:0', 87746184, '闪刀姬-阿泽莉娅'), offer('u:1', 14558127, '灰流丽'),
      { id: 'cancel', kind: 'cancel', label: '取消' } as any];
    let r = tryExecute(st, 'select_unselect_card',
      { min: 1, max: 2, finishable: false, cancelable: true, selected: 0 }, o1, OBS);
    expect((r as any).choice).toEqual(['u:0']);
    const o2 = [offer('u:0', 14558127, '灰流丽'),
      offer('us:0', 87746184, '闪刀姬-阿泽莉娅', 'unselect'),
      { id: 'finish', kind: 'finish', label: '完成选择' } as any,
      { id: 'cancel', kind: 'cancel', label: '取消' } as any];
    r = tryExecute(st, 'select_unselect_card',
      { min: 1, max: 2, finishable: true, cancelable: true, selected: 1 }, o2, OBS);
    expect((r as any).choice).toEqual(['u:0']);
    const o3 = [offer('us:0', 87746184, '闪刀姬-阿泽莉娅', 'unselect'),
      offer('us:1', 14558127, '灰流丽', 'unselect'),
      { id: 'finish', kind: 'finish', label: '完成选择' } as any];
    r = tryExecute(st, 'select_unselect_card',
      { min: 1, max: 2, finishable: true, cancelable: false, selected: 2 }, o3, OBS);
    expect(r.kind).toBe('step');
    expect((r as any).choice).toEqual(['finish']);
    expect((st as any).unselect_plan).toBeFalsy();
    expect(st.steps_executed).toBe(1);
    expect(st.stack[0].i).toBe(1);
  });

  test('selected>0 computes the diff and unselects extras first', () => {
    const st = state([{ op: 'select_card', names: [87746184, 14558127], count: 2 }]);
    const offers = [offer('u:0', 87746184, '闪刀姬-阿泽莉娅'),
      offer('us:0', 14558127, '灰流丽', 'unselect'),
      { id: 'finish', kind: 'finish', label: '完成选择' } as any];
    const r = tryExecute(st, 'select_unselect_card',
      { min: 1, max: 2, finishable: true, cancelable: true, selected: 1 }, offers, OBS);
    expect((r as any).choice).toEqual(['u:0']);
    const st2 = state([{ op: 'select_card', names: [87746184], count: 1 }]);
    const offers2 = [offer('u:0', 87746184, '闪刀姬-阿泽莉娅'),
      offer('us:0', 14558127, '灰流丽', 'unselect'),
      { id: 'finish', kind: 'finish', label: '完成选择' } as any];
    const r2 = tryExecute(st2, 'select_unselect_card',
      { min: 1, max: 2, finishable: true, cancelable: true, selected: 1 }, offers2, OBS);
    expect((r2 as any).choice).toEqual(['us:0']);
  });

  test('missing target / invalid count interrupt without faking finish', () => {
    const obsParams = { min: 1, max: 1, finishable: false, cancelable: true, selected: 0 };
    const st = state([{ op: 'select_card', names: [87746184], count: 1 }]);
    const r = tryExecute(st, 'select_unselect_card', obsParams,
      [offer('u:0', 14558127, '灰流丽'), { id: 'cancel', kind: 'cancel', label: '取消' } as any], OBS);
    expect(r.kind).toBe('interrupt');
    expect((r as any).reason).toBe('step_no_legal_mapping');
    expect((r as any).detail).toContain('no offers match');
    const st2 = state([{ op: 'select_card', names: [87746184], count: 3 }]);
    const r2 = tryExecute(st2, 'select_unselect_card',
      { min: 1, max: 2, finishable: true, cancelable: true, selected: 0 },
      [offer('u:0', 87746184, '闪刀姬-阿泽莉娅'), { id: 'finish', kind: 'finish', label: 'f' } as any], OBS);
    expect(r2.kind).toBe('interrupt');
    expect((r2 as any).reason).toBe('step_no_legal_mapping');
    expect((r2 as any).detail).toContain('outside engine [min,max]');
  });

  test('count=0 is an empty selection: cancel if offered, else finish', () => {
    const st = state([{ op: 'select_card', count: 0 }]);
    const r = tryExecute(st, 'select_unselect_card', UNSELECT_PARAMS, unselectOffers(), OBS);
    expect(r.kind).toBe('step');
    expect((r as any).choice).toEqual(['cancel']);
    expect((st as any).unselect_plan).toBeFalsy();
    const st2 = state([{ op: 'select_card', count: 0 }]);
    const r2 = tryExecute(st2, 'select_unselect_card',
      { min: 1, max: 1, finishable: true, cancelable: false, selected: 0 },
      [offer('u:0', 87746184, '闪刀姬-阿泽莉娅'), { id: 'finish', kind: 'finish', label: 'f' } as any], OBS);
    expect((r2 as any).choice).toEqual(['finish']);
  });
});
