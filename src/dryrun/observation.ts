// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Build the DryrunObs used by ygo-flow/1 conditions from a restored duel's
 * queryFieldInfo() (YGOProMsgReloadField) plus the room-level turn/phase context.
 *
 * The snapshot itself carries no turn/phase; the srvpro2 snapshot channel
 * provides room.phase / room.turnIngamePos / room.turnCount, which the caller
 * passes in duel_context. Messages observed while the dry-run advances
 * (NewTurn / NewPhase) update the context exactly like WindBot does.
 */
import { OcgcoreCommonConstants, OcgcoreScriptConstants } from 'ygopro-msg-encode';
import type { CardDatabase } from './cards';
import { positionName, typeNames } from './cards';
import type { DryrunObs, DryrunObsCard } from './types';

const PHASE_NAMES: Record<number, string> = {
  0x01: 'Draw', 0x02: 'Standby', 0x04: 'Main1', 0x08: 'BattleStart',
  0x10: 'BattleStep', 0x20: 'Damage', 0x40: 'DamageCal', 0x80: 'Battle',
  0x100: 'Main2', 0x200: 'End',
};

export function phaseNameOf(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (PHASE_NAMES[value]) return PHASE_NAMES[value];
    const keys = Object.keys(PHASE_NAMES).map(Number);
    for (const k of keys) if ((value & k) !== 0) return PHASE_NAMES[k];
    return 'Phase' + value;
  }
  if (typeof value === 'string' && value) return value;
  return undefined;
}

export interface TurnState {
  phase?: string;
  turnPlayer?: number;
  turn?: number;
}

export function applyMessageToTurnState(state: TurnState, msg: any): void {
  const name = msg && msg.constructor ? msg.constructor.name : '';
  if (name === 'YGOProMsgNewPhase') {
    const n = phaseNameOf(msg.phase);
    if (n) state.phase = n;
  } else if (name === 'YGOProMsgNewTurn') {
    if (state.turn === undefined) state.turn = 1;
    else state.turn += 1;
    const p = msg.player;
    if (typeof p === 'number') state.turnPlayer = p & 0x1;
  }
}

function occupied(zones: any): number {
  if (!Array.isArray(zones)) return 0;
  let n = 0;
  for (const z of zones) if (z && (z.occupied !== 0 && z.occupied !== false)) n += 1;
  return n;
}

function n(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface BuildObsOpts {
  /** When present, zh: enrich the count-only obs with card names/types/seq/atk
   * (the same fields policy._cond reads from the live observation). */
  duel?: any;
  cardDb?: CardDatabase;
  /** Practice-only: also query the opponent's field (their face-up cards are
   * public in a duel; the default path only queries the viewer's own zones). */
  opponentDetail?: boolean;
}

export function buildObs(field: any, viewPlayer: number, state: TurnState, opts?: BuildObsOpts): DryrunObs {
  const obs: DryrunObs = {};
  if (state.turn !== undefined) obs.turn = state.turn;
  if (state.phase !== undefined) obs.phase = state.phase;
  if (state.turnPlayer !== undefined) {
    obs.turn_player = state.turnPlayer === viewPlayer ? 'you' : 'opponent';
  }
  const players = field && Array.isArray(field.players) ? field.players : [];
  const you = players[viewPlayer];
  const opp = players[1 - viewPlayer];
  if (you) {
    const handCount = n(you.handCount) ?? 0;
    const mz = occupied(you.mzone);
    const sz = occupied(you.szone);
    obs.you = {
      lp: n(you.lp),
      deck_count: n(you.deckCount),
      hand: Array.from({ length: handCount }, () => ({})),
      hand_count: handCount,
      monster_zones: Array.from({ length: mz }, () => ({})),
      spell_zones: Array.from({ length: sz }, () => ({})),
    };
  }
  if (opp) {
    const handCount = n(opp.handCount) ?? 0;
    obs.opponent = {
      lp: n(opp.lp),
      deck_count: n(opp.deckCount),
      hand_count: handCount,
      hand: Array.from({ length: handCount }, () => ({})),
      monster_zones: Array.from({ length: occupied(opp.mzone) }, () => ({})),
      spell_zones: Array.from({ length: occupied(opp.szone) }, () => ({})),
    };
  }
  if (field && Array.isArray(field.chains)) {
    obs.chain = field.chains.map((c: any) => ({ code: c.code, desc: c.desc }));
  } else {
    obs.chain = [];
  }
  if (opts && opts.duel && opts.cardDb) {
    try {
      enrichObsWithCards(obs, field, opts.duel, viewPlayer, opts.cardDb, !!opts.opponentDetail);
    } catch {
      /* keep the count-only obs on any query error (same conservative fallback) */
    }
  }
  return obs;
}

/* ------------------------------------------------------------------------- */
/* Card-detail enrichment (parity with the live observation used by flow.py)  */
/* ------------------------------------------------------------------------- */

function _queryCards(duel: any, viewPlayer: number, location: number): any[] {
  const Q: any = OcgcoreCommonConstants;
  const flag = Q.QUERY_CODE | Q.QUERY_ATTACK | Q.QUERY_DEFENSE | Q.QUERY_LEVEL | Q.QUERY_POSITION;
  const q = duel.queryFieldCard({ player: viewPlayer, location, queryFlag: flag });
  return ((q && q.cards) || []).filter((c: any) => c && !c.empty);
}

function _obsCard(c: any, viewPlayer: number, cardDb: CardDatabase): DryrunObsCard {
  const info = cardDb.get(c.code);
  const out: DryrunObsCard = {
    known: true,
    seq: typeof c.sequence === 'number' ? c.sequence : undefined,
    position: positionName(typeof c.position === 'number' ? c.position : 0),
    controller: c.controller === viewPlayer ? 'you' : 'opponent',
    id: c.code,
    name: info ? info.name : 'card#' + c.code,
    types: info ? typeNames(info.type) : [],
  };
  if (typeof c.attack === 'number') out.atk = c.attack;
  if (typeof c.defense === 'number') out.def = c.defense;
  if (typeof c.level === 'number') out.level = c.level;
  return out;
}

function _fillZone(obs: DryrunObs, side: 'you' | 'opponent', key: 'monster_zones' | 'spell_zones', cards: any[], viewPlayer: number, cardDb: CardDatabase): void {
  const d: any = (obs as any)[side];
  if (!d || !Array.isArray(d[key])) return;
  // never change the count derived from queryFieldInfo: skip if the detailed query disagrees
  if (cards.length !== d[key].length) return;
  d[key] = cards.map((c) => _obsCard(c, viewPlayer, cardDb));
}

export function enrichObsWithCards(obs: DryrunObs, field: any, duel: any, viewPlayer: number, cardDb: CardDatabase, opponentDetail = false): void {
  const S: any = OcgcoreScriptConstants;
  const mz = _queryCards(duel, viewPlayer, S.LOCATION_MZONE);
  const sz = _queryCards(duel, viewPlayer, S.LOCATION_SZONE);
  const gy = _queryCards(duel, viewPlayer, S.LOCATION_GRAVE);
  if (obs.you) {
    _fillZone(obs, 'you', 'monster_zones', mz.filter((c) => c.controller === viewPlayer), viewPlayer, cardDb);
    _fillZone(obs, 'you', 'spell_zones', sz.filter((c) => c.controller === viewPlayer), viewPlayer, cardDb);
    const hand = _queryCards(duel, viewPlayer, S.LOCATION_HAND);
    if (Array.isArray(obs.you.hand) && hand.length === obs.you.hand.length) {
      obs.you.hand = hand.map((c) => _obsCard(c, viewPlayer, cardDb));
    }
    const extra = _queryCards(duel, viewPlayer, S.LOCATION_EXTRA);
    if (extra.length) obs.you.extra_deck = extra.map((c) => _obsCard(c, viewPlayer, cardDb));
    obs.you.graveyard = gy.filter((c) => c.controller === viewPlayer).map((c) => _obsCard(c, viewPlayer, cardDb));
  }
  if (obs.opponent) {
    _fillZone(obs, 'opponent', 'monster_zones', mz.filter((c) => c.controller !== viewPlayer), viewPlayer, cardDb);
    _fillZone(obs, 'opponent', 'spell_zones', sz.filter((c) => c.controller !== viewPlayer), viewPlayer, cardDb);
    obs.opponent.graveyard = gy.filter((c) => c.controller !== viewPlayer).map((c) => _obsCard(c, viewPlayer, cardDb));
    if (opponentDetail) {
      const omz = _queryCards(duel, 1 - viewPlayer, S.LOCATION_MZONE);
      const osz = _queryCards(duel, 1 - viewPlayer, S.LOCATION_SZONE);
      _fillZone(obs, 'opponent', 'monster_zones', omz.filter((c) => c.controller !== viewPlayer), viewPlayer, cardDb);
      _fillZone(obs, 'opponent', 'spell_zones', osz.filter((c) => c.controller !== viewPlayer), viewPlayer, cardDb);
    }
  }
}

export function summarizeObs(obs: DryrunObs | null): Record<string, unknown> | null {
  if (!obs) return null;
  return {
    phase: obs.phase ?? null,
    turn: obs.turn ?? null,
    turn_player: obs.turn_player ?? null,
    you_lp: obs.you?.lp ?? null,
    opponent_lp: obs.opponent?.lp ?? null,
    you_hand_count: obs.you?.hand ? obs.you.hand.length : null,
    opponent_hand_count: obs.opponent?.hand_count ?? null,
    you_monster_count: obs.you?.monster_zones ? obs.you.monster_zones.length : null,
    opponent_monster_count: obs.opponent?.monster_zones ? obs.opponent.monster_zones.length : null,
    you_spell_count: obs.you?.spell_zones ? obs.you.spell_zones.length : null,
    opponent_spell_count: obs.opponent?.spell_zones ? obs.opponent.spell_zones.length : null,
    chain_length: obs.chain ? obs.chain.length : null,
  };
}
