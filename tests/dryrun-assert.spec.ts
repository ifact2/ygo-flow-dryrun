// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * 2026-12-31 ygo-flow/1 assert: pure evaluator tests + real-engine battle
 * scenarios (attacking a defense-position monster does not lower LP => the
 * post-attack assert fails; attacking an attack-position monster lowers LP =>
 * it passes).  The real-engine cases build a deterministic custom duel with
 * normal monsters, so they need the local ygopro script/card resources
 * (YGOPRO_DIR) like the other dryrun specs.
 */
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { YGOProYrp } from 'ygopro-yrp-encode';
import YGOProDeck from 'ygopro-deck-encode';
import {
  YGOProMsgResponseBase, YGOProMsgNewPhase, YGOProMsgNewTurn,
  YGOProMsgSelectPlaceCommon,
} from 'ygopro-msg-encode';
import {
  captureAssertBaseline, evaluateAssert, validateAssertStep,
} from '../src/dryrun/assertions';
import { newFlowState, tryExecute } from '../src/dryrun/flow-engine';
import { createOcgcoreWrapper } from '../src/create-ocgcore-wrapper';
import { createDuelFromYrp } from '../src/play-yrp';
import { SqljsCardReader } from '../src/card-reader';
import { DirScriptReader } from '../src/script-reader';
import { getReplayFixturePaths } from './helpers/ygopro-resources';
import { phaseNameOf } from '../src/dryrun/observation';
import { createDryrunRuntime, type DryrunRuntime } from '../src/dryrun/runtime';
import { runDryrun } from '../src/dryrun/dryrun';
import type { DryrunInput, DryrunObs } from '../src/dryrun/types';

const ATTACKER = 69247929; // 基因狼人 2000/100 L4 normal
const DEFENDER = 48305365; // 巨斧袭击者 1700/1150 L4 normal
const AUTO = {
  select_card: { count: 'min' }, select_option: { index: 0 },
  select_effect_yn: { yes: true }, select_position: { position: 'face_up_attack' },
};

function baseObs(): any {
  return {
    turn: 3, phase: 'BattleStart', turn_player: 'you',
    you: { lp: 8000, hand: [{ id: 1, name: 'A' }], hand_count: 1, monster_zones: [{ id: ATTACKER, name: '基因狼人', position: 'face_up_attack', known: true }], spell_zones: [], graveyard: [], deck_count: 30 },
    opponent: { lp: 8000, hand: [{}, {}], hand_count: 2, monster_zones: [{ id: DEFENDER, name: '巨斧袭击者', position: 'face_up_defense', known: true }], spell_zones: [], graveyard: [], deck_count: 30 },
  };
}

describe('assert predicate evaluator', () => {
  test('numeric comparisons incl. flow-start delta and before/after refs', () => {
    const o = baseObs(); const base = captureAssertBaseline(o);
    o.opponent.lp = 7700;
    expect(base.opponent_lp).toBe(8000);
    const ev = evaluateAssert({ op: 'assert', label: 'LP reduced', expect: [
      { stat: 'opponent_lp', cmp: 'eq', value: 7700 },
      { stat: 'opponent_lp', cmp: 'lt', value: { stat: 'opponent_lp', at: 'flow_start' } },
      { stat: 'opponent_lp_delta', cmp: 'eq', value: -300 },
    ] } as any, o, base);
    expect(ev.status).toBe('pass');
    expect(ev.checks.length).toBe(3);
    const fail = evaluateAssert({ op: 'assert', label: 'LP reduced', expect: [
      { stat: 'opponent_lp', cmp: 'eq', value: 8000 }] } as any, o, base);
    expect(fail.status).toBe('fail');
    expect(fail.message).toContain('断言失败');
    expect(fail.failed[0].expected).toBe('eq 8000');
    expect(fail.failed[0].actual).toBe('7700');
    const noBase = evaluateAssert({ op: 'assert', label: 'd', expect: [
      { stat: 'opponent_lp', cmp: 'lt', value: { stat: 'opponent_lp', at: 'flow_start' } }] } as any, o, null);
    expect(noBase.status).toBe('unknown');
  });

  test('card predicates: zones, selectors, position, counts and unknown cards', () => {
    const o = baseObs(); const base = captureAssertBaseline(o);
    const pass = evaluateAssert({ op: 'assert', label: 'defender', expect: [
      { side: 'opponent', zone: 'monster_zones', card_id: DEFENDER, position: 'face_up_defense', exists: true },
      { side: 'opponent', zone: 'monster_zones', card_id: ATTACKER, exists: false },
      { side: 'opponent', zone: 'field', card: '巨斧', count: { cmp: 'eq', value: 1 } },
    ] } as any, o, base);
    expect(pass.status).toBe('pass');
    const wrongPos = evaluateAssert({ op: 'assert', label: 'pos', expect: [
      { side: 'opponent', zone: 'monster_zones', card_id: DEFENDER, position: 'face_up_attack', exists: true },
    ] } as any, o, base);
    expect(wrongPos.status).toBe('fail');
    const hand = evaluateAssert({ op: 'assert', label: 'hand', expect: [
      { side: 'opponent', zone: 'hand', card_id: 14558127, exists: true },
    ] } as any, o, base);
    expect(hand.status).toBe('unknown');
    expect(hand.unknown[0].actual).toContain('未知卡');
    o.opponent.hand = [];
    const emptyHand = evaluateAssert({ op: 'assert', label: 'hand', expect: [
      { side: 'opponent', zone: 'hand', card_id: 14558127, exists: false },
    ] } as any, o, base);
    expect(emptyHand.status).toBe('pass');
    const missingZone = evaluateAssert({ op: 'assert', label: 'deck', expect: [
      { side: 'you', zone: 'deck', card_id: 1, exists: true },
    ] } as any, o, base);
    expect(missingZone.status).toBe('unknown');
  });

  test('groups (all/any/not) and structural validation', () => {
    const o = baseObs(); const base = captureAssertBaseline(o);
    const ev = evaluateAssert({ op: 'assert', label: 'group', expect: [
      { all: [{ stat: 'you_lp', cmp: 'eq', value: 8000 }, { any: [
        { stat: 'opponent_lp', cmp: 'eq', value: 8000 },
        { stat: 'you_monster_count', cmp: 'eq', value: 0 }] }] },
      { not: { stat: 'opponent_monster_count', cmp: 'eq', value: 0 } },
    ] } as any, o, base);
    expect(ev.status).toBe('pass');
    expect(validateAssertStep({ expect: [{ stat: 'opponent_lp', cmp: 'bogus', value: 1 }] })).not.toEqual([]);
    expect(validateAssertStep({ expect: [{ side: 'opponent', zone: 'hand', position: 'face_up_attack' }] })).not.toEqual([]);
    expect(validateAssertStep({ expect: [{ side: 'opponent', zone: 'hand', card: 'x', card_id: 1 }] })).not.toEqual([]);
    expect(validateAssertStep({ expect: [{ all: [{ stat: 'you_lp', cmp: 'eq', value: 1 }] }] })).toEqual([]);
  });

  test('flow-engine: pass consumes the checkpoint; fail interrupts with assert_failed', () => {
    const o = baseObs(); const base = captureAssertBaseline(o);
    const doc: any = { steps: [
      { op: 'assert', id: 'ok', label: 'lp is 8000', expect: [{ stat: 'opponent_lp', cmp: 'eq', value: 8000 }] },
      { op: 'assert', id: 'bad', label: 'lp dropped', expect: [{ stat: 'opponent_lp_delta', cmp: 'lt', value: 0 }] },
    ] };
    const st = newFlowState(doc); st.assert_baseline = base;
    const r = tryExecute(st, 'select_idle', {}, [], o, {});
    expect(r.kind).toBe('interrupt');
    if (r.kind === 'interrupt') {
      expect(r.reason).toBe('assert_failed');
      expect(r.detail).toContain('断言失败');
      expect((r.step as any).id).toBe('bad');
      expect(r.assert && r.assert.status).toBe('fail');
    }
  });

  test('flow-engine: assert is not evaluated while an AUTO resolution prompt is pending', () => {
    const o = baseObs(); const base = captureAssertBaseline(o);
    const doc: any = { auto: { select_option: { index: 0 } }, steps: [
      { op: 'assert', id: 'bad', label: 'lp dropped', expect: [{ stat: 'opponent_lp_delta', cmp: 'lt', value: 0 }] },
    ] };
    const st = newFlowState(doc); st.assert_baseline = base;
    const r = tryExecute(st, 'select_option', {}, [{ id: 'o0', kind: 'option' }], o, {});
    expect(r.kind).toBe('auto');
    const unknownHook = tryExecute((() => { const s = newFlowState(doc); s.assert_baseline = base; return s; })(),
      'select_idle', {}, [], o, { onAssert: () => 'pass' });
    expect(unknownHook.kind).toBe('done');
  });
});

async function buildBattleSnapshot(defense: boolean) {
  const F = getReplayFixturePaths();
  const SQL = await initSqlJs();
  const wrapper: any = await createOcgcoreWrapper();
  wrapper.setScriptReader(DirScriptReader(F.scriptDir));
  wrapper.setCardReader(SqljsCardReader(SQL, fs.readFileSync(F.cardsPath)));
  wrapper.setMessageHandler(() => {});
  const dummy = new YGOProYrp().fromYrp(fs.readFileSync(F.yrpPath));
  const header: any = (dummy as any).header;
  header.seedSequence = [1, 2, 3, 4, 5, 6, 7, 8];
  header.seed = 12345;
  const hostDeck = new YGOProDeck({ main: Array(40).fill(ATTACKER), extra: [] });
  const clientDeck = new YGOProDeck({ main: Array(40).fill(DEFENDER), extra: [] });
  const yrp: any = new YGOProYrp({ header, hostName: 't0', clientName: 't1', startLp: 8000,
    startHand: 5, drawCount: 1, opt: (5 << 16) >>> 0, hostDeck, clientDeck, responses: [] });
  const { duel } = createDuelFromYrp(wrapper, yrp);
  let phase: string | undefined; let turn = 0; let turnPlayer = 0;
  let snapshotAt: any = null;
  let p1Acted = false;
  try {
    for (let step = 0; step < 2000 && !snapshotAt; step++) {
      const result = duel.process();
      if (result.status === 2) break;
      for (const m of result.messages ?? []) {
        if (m instanceof YGOProMsgNewPhase) phase = phaseNameOf((m as any).phase);
        if (m instanceof YGOProMsgNewTurn) { turn += 1; turnPlayer = (m as any).player & 1; }
        if (!(m instanceof YGOProMsgResponseBase)) continue;
        const name = m.constructor.name;
        const player = (m as any).player;
        if (player === 0 && name === 'YGOProMsgSelectBattleCmd') {
          snapshotAt = { snapshot: duel.snapshot(), pending: m.toPayload(),
            context: { view_player: 0, phase, turn_player: turnPlayer, turn } };
          break;
        }
        if (name === 'YGOProMsgSelectIdleCmd') {
          const im: any = m; let resp: Uint8Array | null = null;
          if (player === 0) {
            if (turn === 1 && im.summonableCount > 0) resp = im.prepareResponse(0, { code: ATTACKER });
            else if (im.canBp) resp = im.prepareResponse(6);
            else if (im.canEp) resp = im.prepareResponse(7);
          } else if (turn === 2 && !p1Acted) {
            if (defense && im.msetableCount > 0) { resp = im.prepareResponse(3, { code: DEFENDER }); p1Acted = true; }
            else if (!defense && im.summonableCount > 0) { resp = im.prepareResponse(0, { code: DEFENDER }); p1Acted = true; }
            else if (im.canBp) resp = im.prepareResponse(6);
            else if (im.canEp) resp = im.prepareResponse(7);
          } else if (im.canBp && turn === 2) resp = im.prepareResponse(6);
          else if (im.canEp) resp = im.prepareResponse(7);
          if (!resp) throw new Error('no idle response');
          duel.setResponse(resp);
        } else if (name === 'YGOProMsgSelectBattleCmd') {
          duel.setResponse((m as any).prepareResponse(3));
        } else if (name === 'YGOProMsgSelectChain') {
          duel.setResponse((m as any).prepareResponse());
        } else if (m instanceof YGOProMsgSelectPlaceCommon) {
          const places = (m as any).getSelectablePlaces();
          duel.setResponse((m as any).prepareResponse([places[0]]));
        } else {
          throw new Error('unhandled prompt ' + name);
        }
        break;
      }
    }
  } finally {
    try { duel.endDuel(); } catch { /* ignore */ }
    try { wrapper.finalize(); } catch { /* ignore */ }
  }
  return snapshotAt;
}

function flowDoc(steps: any[]): any {
  return { schema: 'ygo-flow/1', id: 'assert-attack', deck: 'test', auto: AUTO, steps };
}
const ASSERT_LP_DROP = { op: 'assert', id: 'lp-drop', label: '攻击后对方LP应减少', expect: [
  { stat: 'opponent_lp_delta', cmp: 'lt', value: 0 }] };

async function runBattleCase(defense: boolean): Promise<{ snap: any; out: any }> {
  const snap = await buildBattleSnapshot(defense);
  if (!snap) throw new Error('could not build battle snapshot');
  if (process.env.WRITE_YGO_ASSERT_FIXTURES === '1') {
    const name = defense ? 'snap-battle-defense.json' : 'snap-battle-attack.json';
    const dst = path.resolve(process.cwd(), process.env.YGO_ASSERT_FIXTURE_DIR || 'test-fixtures', name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, JSON.stringify({
      snapshot_b64: Buffer.from(snap.snapshot).toString('base64'),
      pending_message_b64: Buffer.from(snap.pending).toString('base64'),
      meta: { ...snap.context, agent_seat: 0, prompt: 'select_battle',
        room: 'AssertBattle-' + (defense ? 'defense' : 'attack'),
        note: 'custom duel: P0 summoned 基因狼人 turn1, P1 ' + (defense ? 'set' : 'summoned') + ' 巨斧袭击者 turn2; snapshot at P0 turn3 select_battle' },
    }));
  }
  const F = getReplayFixturePaths();
  const runtime: DryrunRuntime = await createDryrunRuntime({ cardsPath: F.cardsPath, scriptDir: F.scriptDir });
  try {
    const input: DryrunInput = {
      snapshot: snap.snapshot, pending_message: snap.pending,
      flow: flowDoc([{ op: 'attack', prefer: 'first' }, ASSERT_LP_DROP]),
      context: snap.context, options: { optimistic_unknown: true },
    } as any;
    const out = await runDryrun(input, runtime);
    return { snap, out };
  } finally { runtime.close(); }
}

describe('real engine assert: attack scenarios', () => {
  jest.setTimeout(180000);
  test('attacking a defense-position monster keeps LP 8000 and the assert fails (with step/path)', async () => {
    const { out } = await runBattleCase(true);
    expect(out.ok).toBe(false);
    expect(out.baseline.status).toBe('flow_interrupted');
    const err = out.baseline.errors.find((e: any) => e.code === 'assert_failed');
    expect(err).toBeTruthy();
    expect(err.step).toBe(2);
    expect(err.path).toBe('steps[1]');
    expect(err.message).toContain('断言失败');
    expect(err.assert.failed[0].expected).toBe('lt 0');
    expect(err.assert.failed[0].actual).toBe('0');
    expect(out.baseline.final_obs.opponent.lp).toBe(8000);
    expect(out.asserts && out.asserts[0].outcome).toBe('fail');
  });
  test('attacking an attack-position monster lowers LP to 7700 and the assert passes', async () => {
    const { out } = await runBattleCase(false);
    expect(out.ok).toBe(true);
    expect(out.baseline.status).toBe('flow_completed');
    expect(out.baseline.errors).toEqual([]);
    expect(out.baseline.final_obs.opponent.lp).toBe(7700);
    expect(out.baseline.asserts && out.baseline.asserts[0].outcome).toBe('pass');
    expect(out.asserts && out.asserts[0].message).toContain('断言通过');
  });
});