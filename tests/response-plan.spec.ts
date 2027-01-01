// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import { evaluatePhasePlan, evaluateResponsePlan } from '../src/dryrun/endgame';

function chainOffer(id: string, name: string) {
  return { id, kind: 'chain', label: '连锁: ' + name, card: { known: true, name, controller: 'you' } };
}

const NO = { id: 'no', kind: 'no', label: '不连锁' };
const OBS: any = { turn: '1', phase: 'Main1', turn_player: 'you', chain: [],
  you: { hand: [] }, opponent: { hand: [] } };

function plan(windows: any[], extra?: any) {
  return { schema: 'ygo-response-plan/1', mode: 'auto_pass', windows, ...(extra || {}) };
}

describe('response/phase plan parity for compile dryrun (R4-2)', () => {
  test('own-combo response plan responds with the whitelisted chain offer', () => {
    // SkyStriker deck default: own-combo includes 旋风; the runtime
    // response_policy chained it at the first window while compile used to pass.
    const offers: any[] = [chainOffer('chain:0', '旋风'), NO];
    const p = plan([{ id: 'own-combo', action: 'respond', cards: ['旋风'],
      when: { turn_player: 'you' } }]);
    const out = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers, OBS);
    expect(out).toBeTruthy();
    expect(out.decision).toBe('respond');
    expect(out.choice).toEqual(['chain:0']);
    expect(out.rule_id).toBe('own-combo');
  });

  test('pass window wins when its card is among the offers', () => {
    const offers: any[] = [chainOffer('chain:0', '禁忌的圣冠'),
      chainOffer('chain:1', '闪刀机-黑寡妇抓锚'), NO];
    const p = plan([
      { id: 'own-crown', action: 'pass', cards: ['禁忌的圣冠'], when: { turn_player: 'you' } },
      { id: 'own-ask', action: 'ask', cards: ['闪刀机-黑寡妇抓锚'], when: { turn_player: 'you' } },
    ]);
    const out = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers, OBS);
    expect(out.decision).toBe('pass');
    expect(out.choice).toEqual(['no']);
    expect(out.rule_id).toBe('own-crown');
  });

  test('ask window asks instead of silently passing', () => {
    const offers: any[] = [chainOffer('chain:0', '闪刀起动-连刀'), NO];
    const p = plan([{ id: 'own-ask', action: 'ask', cards: ['闪刀起动-连刀'],
      when: { turn_player: 'you' } }]);
    const out = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers, OBS);
    expect(out.decision).toBe('ask');
  });

  test('self-chain handtrap guard (F5) mirrors the live observation chain_owners', () => {
    const offers: any[] = [chainOffer('chain:0', '幽鬼兔'), NO];
    const p = plan([{ id: 'own-combo', action: 'respond', cards: ['幽鬼兔'],
      when: { turn_player: 'you' } }]);
    const own = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers,
      { ...OBS, chain_owners: ['you'] });
    expect(own.decision).toBe('pass');
    expect(own.rule_id).toBe('unlisted_auto_pass');
    const opp = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers,
      { ...OBS, chain_owners: ['opponent'] });
    expect(opp.decision).toBe('respond');
    expect(opp.choice).toEqual(['chain:0']);
    // training-worker observations have no chain_owners: legacy behaviour
    const legacy = evaluateResponsePlan(p, 'select_chain', { any_forced: false }, offers, OBS);
    expect(legacy.decision).toBe('respond');
    expect(legacy.choice).toEqual(['chain:0']);
  });

  test('phase policy auto-pass only in own Draw/Standby windows', () => {
    const offers: any[] = [chainOffer('chain:0', '旋风'), NO];
    const p = { schema: 'ygo-phase-policy/1', mode: 'auto_pass', windows: [
      { id: 'premain-cyclone', action: 'respond', phase_in: ['Draw', 'Standby'],
        cards: ['旋风'], when: { turn_player: 'you' } },
    ] };
    const main = evaluatePhasePlan(p, 'select_chain', { any_forced: false }, offers, OBS);
    expect(main).toBeNull();
    const draw = evaluatePhasePlan(p, 'select_chain', { any_forced: false }, offers,
      { ...OBS, phase: 'Draw' });
    expect(draw.decision).toBe('respond');
    expect(draw.choice).toEqual(['chain:0']);
  });
});