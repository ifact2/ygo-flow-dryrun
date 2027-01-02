// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * ygo-flow/1 interpreter subset, ported 1:1 from
 * ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository) + policy.py::_cond.
 *
 * The Python executor evaluates the next step against the *current* legal
 * offers. This port reproduces that mapping (peek/advance/try_execute,
 * execute_step, execute_auto, tri-state conditions) so a dry-run has the same
 * interrupt reasons as the live controller for the same prompt+offers.
 */
import type {
  DryrunObs,
  FlowDoc,
  FlowStep,
  Offer,
  OfferCard,
} from './types';
import { evaluateAssert, validateAssertStep, type AssertEvaluation } from './assertions';

export const MAX_STEPS = 120;
export const MAX_DEPTH = 8;
export const MAX_LOOP = 20;

export const PRIMITIVE_OPS = new Set([
  'summon', 'spsummon', 'activate', 'set_monster', 'set_spell', 'reposition',
  'battle', 'attack', 'mp2', 'end_battle', 'end',
  'select_card', 'effect_yes', 'effect_no', 'option', 'position',
  // 2026-12-31 explicit choices (parity with ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository)).
  'place', 'chain', 'chain_pass',
  'opponent', 'announce', 'assert',
  // 2027-01-01 phase anchor: `phase <name> { ... }` / `opp phase <name> { ... }`.
  'phase',
]);
export const CONTROL_OPS = new Set(['if', 'while', 'repeat', 'branch', 'normalize', 'scope']);

// 2027-01-01 logical phase anchors (must match flow.py PHASE_ANCHOR_NAMES).
export const PHASE_ANCHOR_NAMES = ['Draw', 'Standby', 'Main1', 'Battle', 'Main2', 'End'] as const;
export const PHASE_OBS_NAMES: Record<string, string[]> = {
  Draw: ['Draw'],
  Standby: ['Standby'],
  Main1: ['Main1'],
  Battle: ['BattleStart', 'BattleStep', 'Damage', 'DamageCal', 'Battle', 'DamageCalculation', 'BattlePhase'],
  Main2: ['Main2'],
  End: ['End'],
};
export const PHASE_SURFACES: Record<string, string[]> = {
  Draw: ['select_chain'],
  Standby: ['select_chain'],
  Main1: ['select_idle'],
  Battle: ['select_battle', 'select_chain'],
  Main2: ['select_idle'],
  End: ['select_chain'],
};
// 2027-01-01 instant phase semantics (mirrors flow.py): phase is a time-point
// declaration, not a container; pre_steps (text braces) run BEFORE the
// transition, plain sibling steps after the declaration run in that phase.
export const PHASE_RANK: Record<string, number> = {
  Draw: 0, Standby: 1, Main1: 2, Battle: 3, Main2: 4, End: 5,
};
export const PHASE_TRANSITION_OP: Record<string, string> = {
  Battle: 'battle', Main2: 'mp2', End: 'end',
};
export const PHASE_TRANSITION_PROMPTS: Record<string, string[]> = {
  Battle: ['select_idle'],
  Main2: ['select_battle'],
  End: ['select_idle', 'select_battle'],
};

export function phaseAnchorOfObs(phase: unknown): string | null {
  const p = String(phase || '');
  if (!p) return null;
  for (const name of PHASE_ANCHOR_NAMES) {
    if (PHASE_OBS_NAMES[name].includes(p)) return name;
  }
  return null;
}

export const OP_PROMPTS: Record<string, string[]> = {
  summon: ['select_idle'], spsummon: ['select_idle'],
  set_monster: ['select_idle'], set_spell: ['select_idle'],
  reposition: ['select_idle'], battle: ['select_idle'],
  end: ['select_idle', 'select_battle'], activate: ['select_idle', 'select_battle', 'select_chain'],
  attack: ['select_battle'], mp2: ['select_battle'],
  end_battle: ['select_battle'],
  // 2027-01-01: one select_card step answers select_unselect_card via a
  // one-shot toggle->finish plan (tryExecute state machine).
  select_card: ['select_card', 'select_unselect_card'],
  effect_yes: ['select_effect_yn', 'select_yesno'],
  effect_no: ['select_effect_yn', 'select_yesno'], option: ['select_option'],
  position: ['select_position'],
  place: ['select_place'], chain: ['select_chain'], chain_pass: ['select_chain'],
  announce: ['announce_card'], opponent: [], assert: [],
  phase: [],
};

export const AUTO_PROMPTS = ['select_card', 'select_option', 'select_effect_yn', 'select_yesno', 'select_position', 'select_chain'];

export interface FlowFrame {
  k: 'seq' | 'loop' | 'scope' | 'phase';
  steps: FlowStep[];
  i: number;
  iter?: number;
  max?: number;
  when?: Record<string, unknown> | null;
  cond_checked?: boolean;
  on_mismatch?: string;
  /** 2027-01-01 phase-anchor frame: logical phase name + owner. */
  phase?: string;
  owner?: 'you' | 'opponent';
  /** 2027-01-01 instant phase frame bookkeeping. */
  pre?: boolean;
  step?: FlowStep;
  confirmed?: boolean;
  transitioned?: boolean;
  detail?: string;
  pre_missed?: boolean;
  phase_anchor?: { phase?: string; owner?: 'you' | 'opponent' };
}

export interface FlowState {
  stack: FlowFrame[];
  auto: FlowDoc['auto'];
  when: Record<string, unknown>;
  require: Record<string, unknown>;
  steps_executed: number;
  auto_executed: number;
  flow_id?: string;
  /** 2026-12-31 assert: numeric state at flow start (see assertions.ts). */
  assert_baseline?: Record<string, number | undefined>;
  /** 2027-01-01 one-shot plan for select_card answering select_unselect_card. */
  unselect_plan?: UnselectPlan;
}

/** 2027-01-01 phase End / end split sugar: a bare `end` (no preceding explicit
 *  `phase End` in the same top-level sequence) expands to [phase End, end].
 *  Mirrors flow.py::expand_end_sugar (the Python compiler applies it before
 *  dryrun; direct L2 callers get the same sugar here).  Never mutates doc. */
export function expandEndSugarSteps(steps: FlowStep[]): FlowStep[] {
  const out: FlowStep[] = [];
  let ctx: string | null = null;
  for (const st of (steps || [])) {
    if (st && st.op === 'phase' && String((st as any).owner || 'you') === 'you') {
      ctx = String((st as any).phase || '');
      out.push(st);
    } else if (st && st.op === 'end') {
      if (ctx !== 'End') {
        out.push({ op: 'phase', phase: 'End' } as FlowStep);
        ctx = 'End';
      }
      out.push(st);
    } else {
      out.push(st);
    }
  }
  return out;
}

export function newFlowState(doc: FlowDoc): FlowState {
  return {
    stack: [{ k: 'seq', steps: expandEndSugarSteps((doc.steps || []).slice()), i: 0 }],
    auto: {},
    when: doc.when || {},
    require: doc.require || {},
    steps_executed: 0,
    auto_executed: 0,
    flow_id: doc.id,
  };
}

/** Shallow trial copy: new frame objects, but the SAME step objects.
 * A JSON deep copy breaks the FlowStep object identity that indexFlowSteps /
 * metaOf use for step ordinals, line provenance and the baseline step report;
 * after a successful trial was assigned back, every later step (e.g. end
 * after a chain step) showed up as step:null / not_reached.  tryExecute only
 * mutates frame counters and pushes new frames referencing existing step
 * arrays, so shallow frames are enough for a safe trial. */
export function cloneFlowState(state: FlowState): FlowState {
  return {
    ...state,
    stack: (state.stack || []).map((f) => ({ ...f, steps: f.steps })),
  };
}

// ---------------------------------------------------------------------------
// Tri-state state conditions (mirrors policy.py::_cond for STATE_CONDITIONS)
// ---------------------------------------------------------------------------

function _side(obs: DryrunObs | undefined, which: 'you' | 'opponent') {
  return which === 'you' ? obs?.you : obs?.opponent;
}

function _num(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function _namesOf(cards: unknown[]): string[] {
  const out: string[] = [];
  for (const c of cards) {
    if (c && typeof c === 'object' && (c as any).name) out.push(String((c as any).name));
  }
  return out;
}

function _gySpellCount(obs: DryrunObs | undefined, side: 'you' | 'opponent'): number | null {
  // mirror policy._gy_spell_count: count list entries whose types include "spell";
  // an empty graveyard is a known 0, a non-empty graveyard with no typed card is unknown.
  const cards = _side(obs, side)?.graveyard;
  if (!Array.isArray(cards)) return null;
  if (cards.length === 0) return 0;
  let typed = 0;
  let count = 0;
  for (const c of cards) {
    if (!c || typeof c !== 'object') continue;
    const ts = (c as any).types;
    if (Array.isArray(ts)) {
      typed += 1;
      if (ts.map(String).includes('spell')) count += 1;
    }
  }
  return typed ? count : null;
}

function _namesIn(cards: unknown[], spec: unknown): boolean | null {
  if (!Array.isArray(spec)) return null;
  const want = spec.map(String);
  for (const c of cards) {
    if (!c || typeof c !== 'object') continue;
    const nm = (c as any).name;
    if (nm && want.includes(String(nm))) return true;
  }
  return false;
}

function _gySpellNamesIn(cards: unknown[], spec: unknown): boolean | null {
  if (!Array.isArray(spec)) return null;
  const want = spec.map(String);
  for (const c of cards) {
    if (!c || typeof c !== 'object') continue;
    const ts = (c as any).types;
    if (Array.isArray(ts) && ts.map(String).includes('spell') && (c as any).name) {
      if (want.includes(String((c as any).name))) return true;
    }
  }
  return false;
}

function _wallAtk(raw: unknown): number {
  // Python: try: int(m.get("atk") or 0) except Exception: 0
  if (raw === undefined || raw === null || raw === '' || raw === 0 || raw === false) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : 0;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return 0;
    const n = Number(t);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  return 0;
}

export function conditionStatus(
  key: string,
  spec: unknown,
  obs: DryrunObs | undefined,
): boolean | null {
  switch (key) {
    case 'turn_player': {
      const tp = obs?.turn_player;
      if (tp !== 'you' && tp !== 'opponent') return null;
      return tp === spec;
    }
    case 'phase_in': {
      const ph = obs?.phase;
      if (typeof ph !== 'string' || !Array.isArray(spec)) return null;
      return spec.includes(ph);
    }
    case 'you_field_empty':
    case 'opponent_field_empty': {
      const d = _side(obs, key.startsWith('you_') ? 'you' : 'opponent');
      if (!d || !Array.isArray(d.monster_zones)) return null;
      const sz = (d as any).spell_zones;
      if (sz !== undefined && !Array.isArray(sz)) return null;
      const empty = d.monster_zones.length === 0 && (sz === undefined || (sz as unknown[]).length === 0);
      return empty === Boolean(spec);
    }
    case 'you_main_monster_empty':
    case 'opponent_main_monster_empty': {
      // policy._cond: main zones are seq<=4 (or entries with no seq); EMZ seq 5/6 excluded.
      const d = _side(obs, key.startsWith('you_') ? 'you' : 'opponent');
      const mz = d?.monster_zones;
      if (!Array.isArray(mz)) return null;
      let main = 0;
      for (const m of mz) {
        if (!m || typeof m !== 'object') { main += 1; continue; }
        const seq = (m as any).seq;
        if (seq === undefined || seq === null) { main += 1; continue; }
        const n = typeof seq === 'number' ? seq : Number(seq);
        if (!Number.isFinite(n)) return null;
        if (Math.trunc(n) <= 4) main += 1;
      }
      return (main === 0) === Boolean(spec);
    }
    case 'opponent_wall_monster': {
      // policy._cond: any opponent monster whose name contains 时械神 or atk>=3000.
      const mz = obs?.opponent?.monster_zones;
      if (!Array.isArray(mz)) return null;
      let wall = false;
      for (const m of mz) {
        if (!m || typeof m !== 'object') continue;
        const nm = String((m as any).name ?? '');
        const atk = _wallAtk((m as any).atk);
        if (nm.includes('时械神') || atk >= 3000) {
          // 0.7.40: only a negated 0-ATK wall (米奇恩) becomes attackable; a
          // negated 桑达伊恩 (4000) is still lethal to attack into.
          if ((m as any).disabled === true && atk <= 0) continue;
          wall = true; break;
        }
      }
      return wall === Boolean(spec);
    }
    case 'opponent_nonwall_monster': {
      const mz = obs?.opponent?.monster_zones;
      if (!Array.isArray(mz)) return null;
      let nonwall = false;
      for (const m of mz) {
        if (!m || typeof m !== 'object') continue;
        const nm = String((m as any).name ?? '');
        const atk = _wallAtk((m as any).atk);
        const wall = (nm.includes('时械神') || atk >= 3000) && !((m as any).disabled === true && atk <= 0);
        if (!wall) { nonwall = true; break; }
      }
      return nonwall === Boolean(spec);
    }
    case 'chain_empty': {
      const ch = obs?.chain;
      if (!Array.isArray(ch)) return null;
      return (ch.length === 0) === Boolean(spec);
    }
    case 'you_lp_gte':
    case 'you_lp_lte':
    case 'opponent_lp_gte':
    case 'opponent_lp_lte': {
      const side = key.startsWith('you_') ? 'you' : 'opponent';
      const lp = _side(obs, side)?.lp;
      if (!_num(lp)) return null;
      return key.endsWith('_gte') ? lp >= (spec as number) : lp <= (spec as number);
    }
    case 'you_hand_count_gte':
    case 'you_hand_count_lte': {
      const hand = obs?.you?.hand;
      if (!Array.isArray(hand)) return null;
      return key.endsWith('_gte') ? hand.length >= (spec as number) : hand.length <= (spec as number);
    }
    case 'opponent_monster_count_gte':
    case 'opponent_monster_count_lte': {
      const mz = obs?.opponent?.monster_zones;
      if (!Array.isArray(mz)) return null;
      return key.endsWith('_gte') ? mz.length >= (spec as number) : mz.length <= (spec as number);
    }
    case 'you_gy_spell_count_gte':
    case 'you_gy_spell_count_lte': {
      const n = _gySpellCount(obs, 'you');
      if (n === null) return null;
      return key.endsWith('_gte') ? n >= (spec as number) : n <= (spec as number);
    }
    case 'you_gy_count_gte':
    case 'opponent_gy_count_gte': {
      const cards = _side(obs, key.startsWith('you_') ? 'you' : 'opponent')?.graveyard;
      if (!Array.isArray(cards)) return null;
      return cards.length >= (spec as number);
    }
    case 'you_deck_count_gte':
    case 'you_deck_count_lte': {
      const dc = obs?.you?.deck_count;
      if (typeof dc !== 'number' || !Number.isFinite(dc)) return null;
      return key.endsWith('_gte') ? dc >= (spec as number) : dc <= (spec as number);
    }
    case 'turn_gte':
    case 'turn_lte': {
      const t = obs?.turn;
      if (typeof t !== 'number' || !Number.isFinite(t)) return null;
      return key.endsWith('_gte') ? t >= (spec as number) : t <= (spec as number);
    }
    case 'you_gy_names_any':
    case 'opponent_gy_names_any': {
      const cards = _side(obs, key.startsWith('you_') ? 'you' : 'opponent')?.graveyard;
      if (!Array.isArray(cards)) return null;
      return _namesIn(cards, spec);
    }
    case 'you_gy_spell_names_any': {
      const cards = obs?.you?.graveyard;
      if (!Array.isArray(cards)) return null;
      return _gySpellNamesIn(cards, spec);
    }
    case 'you_hand_names_any': {
      const cards = obs?.you?.hand;
      if (!Array.isArray(cards)) return null;
      return _namesIn(cards, spec);
    }
    case 'you_hand_names_all': {
      // 0.7.43: AND semantics over hand names (flow.py policy._cond).
      const cards = obs?.you?.hand;
      if (!Array.isArray(cards)) return null;
      if (!Array.isArray(spec) || spec.length === 0) return null;
      const have = _namesOf(cards);
      return spec.map(String).every((n) => have.includes(n));
    }
    case 'you_extra_names_any': {
      const cards = (obs?.you as any)?.extra_deck;
      if (!Array.isArray(cards)) return null;
      return _namesIn(cards, spec);
    }
    case 'you_field_names_any':
    case 'opponent_field_names_any': {
      const d = _side(obs, key.startsWith('you_') ? 'you' : 'opponent');
      if (!d) return null;
      let got = false;
      const names: string[] = [];
      for (const zoneName of ['monster_zones', 'spell_zones'] as const) {
        const cards = (d as any)[zoneName];
        if (!Array.isArray(cards)) continue;
        got = true;
        names.push(..._namesOf(cards));
      }
      if (!got) return null;
      if (!Array.isArray(spec)) return null;
      const want = spec.map(String);
      return names.some((n) => want.includes(n));
    }
    default:
      return null;
  }
}

/** Same truth table as flow.check_when: unknown condition => false. */
export function checkWhen(
  when: Record<string, unknown> | undefined | null,
  obs: DryrunObs | undefined,
  onUnknown?: (key: string) => void | boolean,
): boolean {
  if (!when) return true;
  for (const [k, spec] of Object.entries(when)) {
    const st = conditionStatus(k, spec, obs);
    if (st !== true) {
      if (st === null) {
        // optimistic dryrun: a callback returning true treats unknown as true
        if (onUnknown?.(k) === true) continue;
      }
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Offer matching helpers (flow.py: _offer_card ... _match_kind_offer)
// ---------------------------------------------------------------------------

export function offerName(o: Offer): string {
  if (typeof (o as any).name === 'string' && (o as any).name) return (o as any).name;
  const c = o.card;
  if (c && typeof c.name === 'string' && c.name) return c.name;
  const label = String(o.label || '');
  const m = label.match(/^\s*连锁\s*\d+\s*[:：]\s*(.+?)(?:\s*\[|\s+desc=|\s*效果文本约:)/);
  return m ? m[1].trim() : '';
}

/** Password of the card behind an offer (card.id first, then offer.card_id). */
export function offerCardId(o: Offer): number | null {
  const c = o && o.card ? o.card : ({} as OfferCard);
  const raw = c.id !== undefined && c.id !== null ? c.id : (o as any).card_id;
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** `names` entry: string = exact card name, integer = card_id (2027-01-01). */
export function nameEntryMatchesOffer(nm: unknown, o: Offer): boolean {
  if (typeof nm === 'string') return offerName(o) === nm;
  if (typeof nm === 'number' && Number.isInteger(nm)) {
    const cid = offerCardId(o);
    return cid !== null && cid === nm;
  }
  return false;
}

function atkOf(o: Offer): number {
  const c = o.card;
  if (c && c.atk !== undefined && c.atk !== null) {
    const n = Number(c.atk);
    if (Number.isFinite(n)) return n;
  }
  const m = String(o.label || '').match(/atk\s*(-?\d+)/i);
  return m ? parseInt(m[1], 10) : 0;
}

// 2026-12-31 card-reference disambiguation (parity with ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository)).
// Priority: card_id > card (exact name, else legacy substring) > name_contains;
// optional zone/location narrows by engine location; index/offer picks a
// 0-based ordinal among the offers that survive the step's filters.
const CARD_ZONE_ALIASES: Record<string, number> = {
  deck: 1, hand: 2,
  monster: 4, monster_zone: 4, monster_zones: 4, mzone: 4,
  spell: 8, spell_zone: 8, spell_zones: 8, szone: 8, spell_trap: 8,
  field: 12, on_field: 12, onfield: 12,
  grave: 16, graveyard: 16, gy: 16,
  banished: 32, banish: 32, removed: 32,
  extra: 64, extra_deck: 64, extra_zone: 64,
  field_zone: 256, fzone: 256,
  pendulum: 512, pendulum_zone: 512, pzone: 512,
};
const CARD_ZONE_VALUES = [1, 2, 4, 8, 12, 16, 32, 64, 256, 512];

export function cardZoneMask(value: any): number | null {
  if (typeof value === 'boolean') return null;
  if (typeof value === 'number') return CARD_ZONE_VALUES.includes(value) ? value : null;
  if (typeof value === 'string') {
    const k = value.trim().toLowerCase();
    if (k in CARD_ZONE_ALIASES) return CARD_ZONE_ALIASES[k];
    if (/^\d+$/.test(k)) {
      const n = parseInt(k, 10);
      return CARD_ZONE_VALUES.includes(n) ? n : null;
    }
  }
  return null;
}

function offerZones(o: Offer, obs?: DryrunObs): Set<number> {
  const zones = new Set<number>();
  const card: any = (o && o.card) || {};
  for (const holder of [o as any, card]) {
    const loc = holder && holder.location;
    if (typeof loc === 'number' && Number.isFinite(loc)) {
      zones.add(loc);
      return zones;
    }
  }
  if (!obs) return zones;
  const cid = card.id !== undefined && card.id !== null ? card.id : (o as any).card_id;
  const seq = card.seq;
  const name = card.name;
  const ctrl = card.controller;
  const sides: string[] = (ctrl === 'you' || ctrl === 'opponent') ? [ctrl] : ['you', 'opponent'];
  const groups: Array<[string, number]> = [['hand', 2], ['monster_zones', 4], ['spell_zones', 8],
    ['graveyard', 16], ['banished', 32], ['extra_deck', 64]];
  for (const side of sides) {
    const d: any = (obs as any)[side];
    if (!d) continue;
    for (const [key, mask] of groups) {
      const arr = d[key];
      if (!Array.isArray(arr)) continue;
      for (const c of arr) {
        if (!c) continue;
        if (cid !== undefined && cid !== null && c.id !== undefined && c.id !== cid) continue;
        if ((cid === undefined || cid === null) && (!name || c.name !== name)) continue;
        if (seq !== undefined && seq !== null && c.seq !== undefined && c.seq !== seq) continue;
        zones.add(mask);
        break;
      }
    }
  }
  return zones;
}

function zoneFilterMatches(o: Offer, step: FlowStep, obs?: DryrunObs): boolean {
  const anyStep = step as any;
  const sel = (anyStep.zone !== undefined && anyStep.zone !== null) ? anyStep.zone
    : ((anyStep.location !== undefined && anyStep.location !== null) ? anyStep.location : null);
  if (sel === null || sel === undefined) return true;
  const mask = cardZoneMask(sel);
  if (mask === null) return false;
  for (const z of offerZones(o, obs)) {
    if (z & mask) return true;
  }
  return false;
}

function stepOfferIndex(step: any): number | null {
  for (const key of ['index', 'offer']) {
    const v = step ? step[key] : undefined;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  }
  return null;
}

function hasCardSelectorTs(step: any): boolean {
  if (!step) return false;
  if (step.card_id !== undefined && step.card_id !== null) return true;
  if (typeof step.card === 'string' && step.card !== '' && step.card !== 'any') return true;
  if (Array.isArray(step.name_contains) && step.name_contains.length) return true;
  if (Array.isArray(step.names) && step.names.length) return true;
  if (step.text_contains || step.desc_contains) return true;
  return false;
}

function ambiguityWarning(step: any, prompt: string, cands: Offer[], want: number, obs?: DryrunObs): any | null {
  if (!step || stepOfferIndex(step) !== null) return null;
  if (!hasCardSelectorTs(step)) return null;
  const n = Number.isFinite(want) ? Number(want) : 1;
  if (cands.length <= Math.max(1, n)) return null;
  const shown = cands.slice(0, 6).map((o) => {
    const nm = offerName(o) || '?';
    const zs = Array.from(offerZones(o, obs)).sort((a, b) => a - b);
    return nm + '(' + o.id + ')' + (zs.length ? '[' + zs.join(',') + ']' : '');
  });
  return {
    code: 'card_ref_ambiguous', kind: 'card', prompt,
    message: '卡指称命中 ' + cands.length + ' 个 offer（需要 ' + Math.max(1, n) + ' 个）：' +
      shown.join('、') + '；未写 zone/location 或 index/offer，按 offer 顺序取前 ' + Math.max(1, n) +
      ' 个（无限定=旧行为）。同名多张请加 zone=hand/field/grave... 或 index=N（0 基 offer 序号）消歧',
    candidates: cands.slice(0, 8).map((o) => String(o.id)),
  };
}

export function cardSelectorMatches(o: Offer, step: FlowStep, obs?: DryrunObs): boolean {
  const cid = step.card_id;
  const card: OfferCard = (o.card || {}) as OfferCard;
  if (cid !== undefined && cid !== null) {
    if (!(card.id === cid || (o as any).card_id === cid)) return false;
    return zoneFilterMatches(o, step, obs);
  }
  const name = step.card;
  const nm = offerName(o);
  if (typeof name === 'string' && name !== 'any') {
    // 3.0: `card` is an EXACT card name; use name_contains for substrings.
    return nm === name && zoneFilterMatches(o, step, obs);
  }
  if (Array.isArray(step.name_contains)) {
    const ok = step.name_contains.some((s) => typeof s === 'string' && nm.includes(s));
    return ok && zoneFilterMatches(o, step, obs);
  }
  return zoneFilterMatches(o, step, obs);
}

function matchKindOffer(step: FlowStep, prompt: string, offers: Offer[], obs?: DryrunObs): { offer: Offer | null; warning?: any } {
  const op = step.op;
  const allowed = OP_PROMPTS[op] || [];
  if (!allowed.includes(prompt)) return { offer: null };
  let kind = ({
    summon: 'summon', spsummon: 'spsummon', set_monster: 'mset',
    set_spell: 'sset', reposition: 'repos', battle: 'battle', end: 'end',
    activate: 'activate', chain: 'chain', attack: 'attack', mp2: 'mp2', end_battle: 'end',
  } as Record<string, string>)[op];
  // 0.7.13: select_chain offers use kind "chain" (chain:i) for an activate step.
  if (prompt === 'select_chain' && (op === 'activate' || op === 'chain')) kind = 'chain';
  let cands = (offers || []).filter((o) => o && o.kind === kind);
  if (['summon', 'spsummon', 'set_monster', 'set_spell', 'reposition', 'activate', 'chain', 'attack'].includes(op)) {
    cands = cands.filter((o) => cardSelectorMatches(o, step, obs));
  }
  if (op === 'activate' || op === 'chain') {
    const needle = (step.text_contains || step.desc_contains) as string | undefined;
    if (needle) {
      cands = cands.filter((o) => String(o.label || '').includes(needle) || String(o.card?.name || '').includes(needle));
    }
  }
  if (op === 'chain' && (step as any).effect !== undefined && (step as any).effect !== null) {
    // 2027-01-02: effect=N resolved to the contract description on the request
    // copy.  No effect_desc -> fail closed (never pick the first offer).
    const anyStep = step as any;
    if (anyStep.effect_desc === undefined || anyStep.effect_desc === null) return { offer: null };
    const ed = Number(anyStep.effect_desc);
    cands = cands.filter((o) => Number((o as any).desc) === ed);
  }
  if (op === 'attack') {
    if (step.direct_only) cands = cands.filter((o) => String(o.label || '').includes('可直接攻击'));
    const pref = step.prefer || 'max_atk';
    if (pref === 'max_atk') cands = cands.slice().sort((a, b) => atkOf(b) - atkOf(a));
    else if (pref === 'min_atk') cands = cands.slice().sort((a, b) => atkOf(a) - atkOf(b));
  }
  if (!cands.length) return { offer: null };
  const idx = stepOfferIndex(step);
  if (idx !== null) {
    return idx < cands.length ? { offer: cands[idx] } : { offer: null };
  }
  const warning = ambiguityWarning(step, prompt, cands, 1, obs);
  return warning ? { offer: cands[0], warning } : { offer: cands[0] };
}

function executeSelectCard(step: FlowStep, params: any, offers: Offer[], obs?: DryrunObs) {
  let cands = (offers || []).filter((o) => o && o.kind === 'card');
  if (!cands.length) return null;
  if (String((params || {}).hint_name || '') === 'Disable') {
    const opp = cands.filter((o) => o.card && String((o.card as any).controller || '') === 'opponent');
    if (!opp.length) return null;
    cands.length = 0; cands.push(...opp);
  }
  const hint = step.hint_name;
  if (hint && params.hint_name !== hint) return null;
  const anyStep = step as any;
  if ((anyStep.zone !== undefined && anyStep.zone !== null)
      || (anyStep.location !== undefined && anyStep.location !== null)) {
    cands = cands.filter((o) => zoneFilterMatches(o, step, obs));
    if (!cands.length) return null;
  }
  const names: Array<string | number> = Array.isArray(step.names) ? (step.names as Array<string | number>) : [];
  const singleSel = ['card', 'card_id', 'name_contains'].some((k) => anyStep[k] !== undefined);
  let pool: Offer[] = cands;
  if (singleSel) {
    const sel: any = {};
    for (const k of ['card', 'card_id', 'name_contains']) {
      if (anyStep[k] !== undefined) sel[k] = anyStep[k];
    }
    pool = cands.filter((o) => cardSelectorMatches(o, sel, obs));
    if (!pool.length) return null;
  }
  const mn = parseInt(String(params.min ?? 0), 10) || 0;
  const mxRaw = params.max;
  const mx = (mxRaw === undefined || mxRaw === null) ? mn : (parseInt(String(mxRaw), 10) || 0);
  const cnt = step.count === undefined ? 'min' : step.count;
  let n: number;
  if (cnt === 'min') n = mn;
  else if (cnt === 'max') n = mx;
  else {
    n = parseInt(String(cnt), 10);
    // 2026-12-31 parameter-omission family: a written count=N is an explicit
    // assertion.  N outside the engine's [min,max] fails the step (line-numbered
    // step_no_legal_mapping) instead of being silently clamped.  An omitted
    // count keeps the engine-exact count when fixed, else the mechanical min.
    if (!Number.isFinite(n) || n < mn || n > mx) return null;
  }
  n = Math.max(mn, Math.min(mx, n));
  const idx = stepOfferIndex(step);
  if (idx !== null) {
    if (n !== 1) return null;
    const selPool = names.length ? cands.filter((o) => names.some((nm) => nameEntryMatchesOffer(nm, o))) : pool;
    if (idx >= 0 && idx < selPool.length) {
      return { ok: true, choice: [selPool[idx].id], detail: 'select_card index=' + idx };
    }
    return null;
  }
  if (n === 0) {
    return params.cancelable ? { ok: true, choice: [] as string[], detail: 'select_card n=0' } : null;
  }
  let chosen: Offer[];
  if (singleSel) {
    chosen = pool.slice(0, n);
  } else {
    chosen = [];
    const used = new Set<unknown>();
    for (const nm of names) {
      for (const o of pool) {
        if (used.has(o.id)) continue;
        if (nameEntryMatchesOffer(nm, o)) { chosen.push(o); used.add(o.id); break; }
      }
    }
    for (const o of pool) {
      if (!used.has(o.id)) { chosen.push(o); used.add(o.id); }
    }
    chosen = chosen.slice(0, n);
  }
  const take = chosen;
  if (take.length < n) return null;
  const out: any = { ok: true, choice: take.map((o) => o.id), detail: 'select_card names=' + names.slice(0, 4).join(',') };
  let warn: any = null;
  if (names.length) {
    const sel = pool.filter((o) => names.some((nm) => nameEntryMatchesOffer(nm, o)));
    if (sel.length > n) warn = ambiguityWarning(step, 'select_card', sel, n, obs);
  } else if (singleSel && pool.length > n) {
    warn = ambiguityWarning(step, 'select_card', pool, n, obs);
  }
  if (warn) out.warnings = [warn];
  return out;
}

function unselectToggleOffers(offers: Offer[]): Offer[] {
  return (offers || []).filter((o) => {
    if (!o || !o.id) return false;
    const kind = String(o.kind || '');
    const oid = String(o.id);
    return kind === 'card' || kind === 'unselect' || oid.startsWith('u:') || oid.startsWith('us:');
  });
}

// 2027-01-01 select_unselect_card (Link material / SelectSubGroup): the engine
// re-asks this prompt after every toggle.  The flow still writes ONE select_card
// step (target cards + count); the runtime turns it into a one-shot toggle
// sequence (deselect extras, select missing targets) then finish.  Parity with
// ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository).

export interface UnselectPlan {
  empty: boolean;
  targets: string[];
  auto_ok: boolean;
}

function unselectIsSelected(o: Offer): boolean {
  return String((o as any).kind || '') === 'unselect' || String((o as any).id || '').startsWith('us:');
}

function unselectIdentity(o: Offer): string {
  const c: any = (o as any).card || {};
  const cid = offerCardId(o);
  const loc = c.location !== undefined && c.location !== null ? c.location : (o as any).location;
  const seq = c.seq !== undefined && c.seq !== null ? c.seq : (o as any).seq;
  const name = c.name || (o as any).name || '';
  return [
    cid === null ? '' : String(cid), String(c.controller || ''),
    loc === undefined || loc === null ? '' : String(loc),
    seq === undefined || seq === null ? '' : String(seq), String(name),
  ].join('|');
}

function finishCancelOffers(offers: Offer[]): { finish?: Offer; cancel?: Offer } {
  const out: { finish?: Offer; cancel?: Offer } = {};
  for (const o of offers || []) {
    if (!o || !o.id) continue;
    const oid = String(o.id);
    const kind = String((o as any).kind || '');
    if (!out.finish && (oid === 'finish' || kind === 'finish')) out.finish = o;
    if (!out.cancel && (oid === 'cancel' || kind === 'cancel')) out.cancel = o;
  }
  return out;
}

function buildUnselectPlan(step: FlowStep, params: any, offers: Offer[], obs?: DryrunObs):
  { plan: UnselectPlan | null; error?: string } {
  params = params || {};
  let mn = Math.max(0, parseInt(String(params.min ?? 0), 10) || 0);
  const mxRaw = params.max;
  let mx = (mxRaw === undefined || mxRaw === null) ? mn : (parseInt(String(mxRaw), 10) || 0);
  if (mx < mn) mx = mn;
  const anyStep = step as any;
  const cnt = anyStep.count === undefined ? 'min' : anyStep.count;
  let n: number;
  if (cnt === 'min') n = mn;
  else if (cnt === 'max') n = mx;
  else {
    if (typeof cnt === 'boolean') return { plan: null, error: '.count must be min, max or an int' };
    n = parseInt(String(cnt), 10);
    if (!Number.isFinite(n)) return { plan: null, error: '.count must be min, max or an int' };
    if (n === 0 && mn > 0) return { plan: { empty: true, targets: [], auto_ok: false } };
    if (n < mn || n > mx) return { plan: null, error: 'count=' + n + ' outside engine [min,max]=[' + mn + ',' + mx + ']' };
  }
  n = Math.max(mn, Math.min(mx, n));
  if (n === 0) return { plan: { empty: true, targets: [], auto_ok: false } };
  let toggles = unselectToggleOffers(offers || []);
  if (!toggles.length) return { plan: null, error: 'no selectable/unselectable card offers' };
  if ((anyStep.zone !== undefined && anyStep.zone !== null)
      || (anyStep.location !== undefined && anyStep.location !== null)) {
    toggles = toggles.filter((o) => zoneFilterMatches(o, step, obs));
    if (!toggles.length) return { plan: null, error: 'no select_unselect_card card offers in the requested zone' };
  }
  const names: Array<string | number> = Array.isArray(anyStep.names) ? anyStep.names : [];
  const singleSel = ['card', 'card_id', 'name_contains'].some((k) => anyStep[k] !== undefined);
  let pool: Offer[];
  if (singleSel) {
    const sel: any = {};
    for (const k of ['card', 'card_id', 'name_contains']) {
      if (anyStep[k] !== undefined) sel[k] = anyStep[k];
    }
    pool = toggles.filter((o) => cardSelectorMatches(o, sel, obs));
  } else if (names.length) {
    const priority = (o: Offer) => {
      for (let i = 0; i < names.length; i++) if (nameEntryMatchesOffer(names[i], o)) return i;
      return names.length;
    };
    pool = toggles.filter((o) => priority(o) < names.length).sort((a, b) => priority(a) - priority(b));
  } else {
    pool = toggles.slice();
  }
  if (!pool.length) return { plan: null, error: 'no offers match the step card selector' };
  const idx = stepOfferIndex(step);
  let targets: Offer[];
  if (idx !== null) {
    if (n !== 1) return { plan: null, error: 'index/offer selects exactly one card; count must be 1' };
    if (idx >= pool.length) return { plan: null, error: 'index=' + idx + ' outside ' + pool.length + ' matching card offers' };
    targets = [pool[idx]];
  } else {
    if (pool.length < n) return { plan: null, error: 'candidate shortage: need ' + n + ' selected card(s), only ' + pool.length + ' match' };
    targets = pool.slice(0, n);
  }
  return { plan: { empty: false, targets: targets.map((o) => unselectIdentity(o)), auto_ok: false } };
}

function unselectNextAction(plan: UnselectPlan, prompt: string, offers: Offer[]):
  { kind: string; offer?: Offer; auto_ok?: boolean; detail?: string } {
  if (prompt !== 'select_unselect_card') {
    if (plan.auto_ok) return { kind: 'auto_done' };
    return { kind: 'fail', detail: 'select_unselect_card ended before all planned toggles were applied' };
  }
  const fc = finishCancelOffers(offers || []);
  if (plan.empty) {
    if (fc.cancel) return { kind: 'cancel' };
    if (fc.finish) return { kind: 'finish' };
    return { kind: 'fail', detail: 'empty selection needs a cancel/finish offer' };
  }
  const targetSet = new Set(plan.targets);
  const toggles = unselectToggleOffers(offers || []);
  const selected = toggles.filter((o) => unselectIsSelected(o));
  const selectedKeys = new Set(selected.map((o) => unselectIdentity(o)));
  const extras = selected.filter((o) => !targetSet.has(unselectIdentity(o)));
  if (extras.length) {
    const o = extras[0];
    const ns = new Set(selectedKeys); ns.delete(unselectIdentity(o));
    const same = ns.size === targetSet.size && Array.from(ns).every((k) => targetSet.has(k));
    return { kind: 'toggle', offer: o, auto_ok: same };
  }
  const missing = plan.targets.filter((k) => !selectedKeys.has(k));
  if (missing.length) {
    for (const k of missing) {
      for (const o of toggles) {
        if (unselectIsSelected(o)) continue;
        if (unselectIdentity(o) === k) {
          const ns = new Set(selectedKeys); ns.add(k);
          const same = ns.size === targetSet.size && Array.from(ns).every((x) => targetSet.has(x));
          return { kind: 'toggle', offer: o, auto_ok: same };
        }
      }
    }
    return { kind: 'fail', detail: 'planned target card is not in the current selectable offers: ' + missing[0] };
  }
  if (fc.finish) return { kind: 'finish' };
  return { kind: 'fail', detail: 'selection already matches the plan but finishable=false (no finish offer)' };
}

// 2026-12-31 explicit select_place choice (parity with ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository)).
// Real place offers: {id:'place:N', kind:'place', label:'选择区域 玩家P 位置L 格S'}.
// location 4=monster zone, 8=spell/trap zone, 64=extra, 256=field, 512=pendulum.
const PLACE_ZONE_ALIASES: Record<string, number> = {
  monster: 4, monster_zone: 4, mzone: 4,
  spell: 8, spell_zone: 8, szone: 8, spell_trap: 8,
  field: 256, field_zone: 256, fzone: 256,
  pendulum: 512, pendulum_zone: 512, pzone: 512,
  extra: 64, extra_monster_zone: 64, extra_zone: 64,
};
const PLACE_ZONE_VALUES = [4, 8, 64, 256, 512];
const PLACE_SELECTOR_FIELDS = ['place', 'zone', 'location', 'column', 'sequence', 'player'];

export function placeZoneInt(value: any): number | null {
  if (typeof value === 'boolean') return null;
  if (typeof value === 'number') return PLACE_ZONE_VALUES.includes(value) ? value : null;
  if (typeof value === 'string') {
    const k = value.trim().toLowerCase();
    if (k in PLACE_ZONE_ALIASES) return PLACE_ZONE_ALIASES[k];
    if (/^\d+$/.test(k)) {
      const n = parseInt(k, 10);
      return PLACE_ZONE_VALUES.includes(n) ? n : null;
    }
  }
  return null;
}

export function placeOfferInfo(o: any): Record<string, number> {
  const m = /玩家\s*(\d+).*?位置\s*(\d+).*?格\s*(\d+)/.exec(String((o && o.label) || ''));
  if (!m) return {};
  return { player: parseInt(m[1], 10), location: parseInt(m[2], 10), sequence: parseInt(m[3], 10) };
}

function placeSelectorMatches(sel: any, info: Record<string, number>, ordinal: number): boolean {
  if (!sel || typeof sel !== 'object' || !info) return false;
  if ('place' in sel && Number(sel.place) !== ordinal) return false;
  for (const key of ['zone', 'location']) {
    if (key in sel) {
      const z = placeZoneInt(sel[key]);
      if (z === null || info.location !== z) return false;
    }
  }
  for (const key of ['column', 'sequence']) {
    if (key in sel && info.sequence !== Number(sel[key])) return false;
  }
  if ('player' in sel && info.player !== Number(sel.player)) return false;
  return true;
}

export function resolvePlaceChoice(step: any, params: any, offers: any[]): string[] | null {
  const places = (offers || []).filter((o) => o && o.kind === 'place' && o.id);
  if (!places.length) return null;
  let count = 1;
  try { count = Math.max(1, parseInt(String((params || {}).count || 1), 10) || 1); } catch { count = 1; }
  const sels = Array.isArray(step.places) ? step.places : null;
  if (sels) {
    if (sels.length !== count) return null;
    const chosen: string[] = []; const used = new Set<number>();
    for (const sel of sels) {
      let hit = -1;
      for (let i = 0; i < places.length; i++) {
        if (used.has(i)) continue;
        if (placeSelectorMatches(sel, placeOfferInfo(places[i]), i)) { hit = i; break; }
      }
      if (hit < 0) return null;
      used.add(hit); chosen.push(String(places[hit].id));
    }
    return chosen;
  }
  const hasStart = 'place' in step;
  const start = hasStart ? Number(step.place) : 0;
  const chosen: string[] = [];
  for (let i = 0; i < places.length; i++) {
    if (hasStart && i < start) continue;
    if (!placeSelectorMatches(step, placeOfferInfo(places[i]), i)) continue;
    chosen.push(String(places[i].id));
    if (chosen.length >= count) break;
  }
  if (chosen.length < count) return null;
  return chosen;
}

export interface StepResult { ok: boolean; choice?: string[]; detail?: string; warnings?: any[];
  /** 2027-01-02 plan-driven yn: an explicit chain effect=N did not match the
   *  asked effect -> answer no without consuming the pending chain step. */
  effect_yn_no?: boolean }

export function executeStep(step: FlowStep, prompt: string, params: any, offers: Offer[], obs?: DryrunObs): StepResult {
  const op = step.op;
  params = params || {};
  offers = offers || [];
  if (op === 'select_card') {
    if (prompt !== 'select_card') return { ok: false };
    const r = executeSelectCard(step, params, offers, obs);
    return r || { ok: false };
  }
  if (op === 'effect_yes' || op === 'effect_no') {
    if (prompt !== 'select_effect_yn' && prompt !== 'select_yesno') return { ok: false };
    const want = op === 'effect_yes' ? 'yes' : 'no';
    for (const o of offers) {
      if (o.id === want) return { ok: true, choice: [want], detail: op };
    }
    return { ok: false };
  }
  if (op === 'option') {
    if (prompt !== 'select_option') return { ok: false };
    const opts = offers.filter((o) => o && o.kind === 'option');
    const idx = parseInt(String(step.index ?? 0), 10) || 0;
    if (idx >= 0 && idx < opts.length) {
      return { ok: true, choice: [opts[idx].id], detail: 'option ' + idx };
    }
    return { ok: false };
  }
  if (op === 'position') {
    if (prompt !== 'select_position') return { ok: false };
    const want = step.position;
    for (const o of offers) {
      if (o.kind === 'position' && String(o.label || '').includes(String(want))) {
        return { ok: true, choice: [o.id], detail: String(want) };
      }
    }
    return { ok: false };
  }
  if (op === 'place') {
    if (prompt !== 'select_place' && prompt !== 'select_disfield') return { ok: false };
    const choice = resolvePlaceChoice(step, params, offers);
    if (!choice) return { ok: false };
    const sel: any = {};
    for (const k of PLACE_SELECTOR_FIELDS) if (k in (step as any)) sel[k] = (step as any)[k];
    if (Array.isArray((step as any).places)) sel.places = (step as any).places;
    return { ok: true, choice, detail: 'place ' + JSON.stringify(sel).slice(0, 120) };
  }
  if (op === 'chain_pass') {
    if (prompt !== 'select_chain') return { ok: false };
    if (params && params.any_forced) return { ok: false };
    if ((offers || []).some((o) => o && o.id === 'no')) return { ok: true, choice: ['no'], detail: 'chain_pass' };
    return { ok: false };
  }
  if (op === 'announce') {
    if (prompt !== 'announce_card') return { ok: false };
    const ao = (offers || []).find((o) => o && o.kind === 'card' && cardSelectorMatches(o, step, obs));
    if (ao) return { ok: true, choice: [ao.id], detail: 'announce ' + offerName(ao) };
    return { ok: false };
  }
  if (op === 'chain' && (prompt === 'select_effect_yn' || prompt === 'select_yesno')) {
    // 2027-01-01 user ruling: `chain <card>` declares "activate this card's
    // effect"; the engine may push the optional summon trigger as a yes/no
    // window (params.card names the card) instead of a select_chain offer.
    // Adapter: answer yes when the window names the chain step's card and a
    // yes offer exists.  A window for another card is left to flow.auto / the
    // normal path.  Same rule as ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository) execute_step.
    const pc = params && params.card;
    const anyStep = step as any;
    if (pc && typeof pc === 'object'
        && cardSelectorMatches({ kind: 'chain', card: pc } as any, step, obs)) {
      if (anyStep.effect !== undefined && anyStep.effect !== null) {
        // 2027-01-02 card-text effect ordinal (effect=N): plan-driven yn.
        // effect_desc / effect_trigger / effect_descs are transport decoration
        // added by core_dryrun from the card contract (never in the canonical
        // flow).  Same rules as ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository)::_chain_effect_yn_decision.
        const hasYes = (offers || []).some((o) => o && o.id === 'yes');
        const hasNo = (offers || []).some((o) => o && o.id === 'no');
        if (!(hasYes || hasNo)) return { ok: false };
        if (anyStep.effect_desc === undefined || anyStep.effect_desc === null) {
          // fail closed: an unresolvable effect selector declines when possible
          return hasNo
            ? { ok: false, effect_yn_no: true, detail: 'chain effect=' + String(anyStep.effect) + ': unresolved contract mapping -> plan declines (no)' }
            : { ok: false };
        }
        const ed = Number(anyStep.effect_desc);
        const raw = params && params.desc;
        const pd = (raw === undefined || raw === null || raw === '') ? null : Number(raw);
        const all = Array.isArray(anyStep.effect_descs) ? anyStep.effect_descs.map((x: any) => Number(x)) : [];
        if (pd !== null && Number.isFinite(pd) && pd === ed) {
          return { ok: true, choice: ['yes'], detail: 'chain effect=' + String(anyStep.effect) + ' plan effect_yes (yn desc matches)' };
        }
        if (pd !== null && Number.isFinite(pd) && pd !== ed && all.includes(pd)) {
          return hasNo
            ? { ok: false, effect_yn_no: true, detail: 'chain effect=' + String(anyStep.effect) + ': yn desc=' + String(pd) + ' is another effect of this card -> plan declines (no)' }
            : { ok: false };
        }
        if (anyStep.effect_trigger === true) {
          return hasYes
            ? { ok: true, choice: ['yes'], detail: 'chain effect=' + String(anyStep.effect) + ': system trigger question -> plan effect_yes' }
            : { ok: false };
        }
        return hasNo
          ? { ok: false, effect_yn_no: true, detail: 'chain effect=' + String(anyStep.effect) + ': engine asks a trigger effect but the plan selected a non-trigger effect -> plan declines (no)' }
          : { ok: false };
      }
      if ((offers || []).some((o) => o && o.id === 'yes')) {
        return { ok: true, choice: ['yes'], detail: 'chain implies effect_yes (engine yn adapter)' };
      }
    }
  }
  const m = matchKindOffer(step, prompt, offers, obs);
  if (!m.offer) return { ok: false };
  const out: StepResult = { ok: true, choice: [m.offer.id], detail: String(m.offer.label || '').slice(0, 120) };
  if (m.warning) out.warnings = [m.warning];
  return out;
}

function executeAutoSelectCard(spec: any, params: any, offers: Offer[]) {
  const cands = (offers || []).filter((o) => o && o.kind === 'card');
  if (!cands.length) return null;
  if (String((params || {}).hint_name || '') === 'Disable') {
    const opp = cands.filter((o) => o.card && String((o.card as any).controller || '') === 'opponent');
    if (!opp.length) return null;
    cands.length = 0; cands.push(...opp);
  }
  const hint = spec.hint_name;
  if (hint && params.hint_name !== hint) return null;
  const names: Array<string | number> = Array.isArray(spec.names) ? spec.names : [];
  const chosen: Offer[] = [];
  const used = new Set<unknown>();
  for (const nm of names) {
    for (const o of cands) {
      if (used.has(o.id)) continue;
      if (nameEntryMatchesOffer(nm, o)) { chosen.push(o); used.add(o.id); break; }
    }
  }
  for (const o of cands) {
    if (!used.has(o.id)) { chosen.push(o); used.add(o.id); }
  }
  const mn = parseInt(String(params.min ?? 0), 10) || 0;
  const mx = params.max === undefined || params.max === null ? mn : (parseInt(String(params.max), 10) || 0);
  const cnt = spec.count === undefined ? 'min' : spec.count;
  const n0 = cnt === 'min' ? mn : cnt === 'max' ? mx : parseInt(String(cnt), 10);
  // 2026-12-31: an explicit auto.select_card count is an assertion too.
  if (cnt !== 'min' && cnt !== 'max' && (!Number.isFinite(n0) || n0 < mn || n0 > mx)) return null;
  const n = Math.max(mn, Math.min(mx, n0));
  if (n === 0) return params.cancelable ? { ok: true, choice: [] as string[] } : null;
  if (chosen.length < n) return null;
  return { ok: true, choice: chosen.slice(0, n).map((o) => o.id), detail: 'auto select_card names=' + names.slice(0, 3).join(',') };
}

/** 2027-01-01 flow.auto removed: unconditional mechanic defaults (mirrors
 *  flow.py::mechanic_auto): select_card count=min / option 0 / position
 *  face_up_attack / yn default yes. */
export function mechanicAuto(prompt: string, params: any, offers: Offer[], obs?: DryrunObs): (StepResult & { auto?: string }) | null {
  if (prompt === 'select_card') {
    const r: any = executeAutoSelectCard({}, params, offers);
    if (r) { r.auto = 'mechanic_select_card'; return r; }
    return null;
  }
  if (prompt === 'select_option') {
    const opts = (offers || []).filter((o: any) => o && String(o.kind || '') === 'option');
    if (opts.length) return { ok: true, choice: [String(opts[0].id)], auto: 'mechanic_select_option', detail: 'mechanic option 0' };
    return null;
  }
  if (prompt === 'select_position') {
    for (const o of (offers || []) as any[]) {
      if (o && String(o.kind || '') === 'position' && String(o.label || '').includes('face_up_attack')) {
        return { ok: true, choice: [String(o.id)], auto: 'mechanic_select_position' };
      }
    }
    return null;
  }
  if (prompt === 'select_effect_yn' || prompt === 'select_yesno') {
    if ((offers || []).some((o: any) => o && String(o.id) === 'yes')) {
      return { ok: true, choice: ['yes'], auto: 'mechanic_yes' };
    }
    return null;
  }
  return null;
}

/** 2027-01-02 user ruling: an active flow answers an unwritten optional
 *  select_effect_yn window with an explicit plan-driven no.  Only a real
 *  yes/no decision window qualifies; a unique-offer window stays forced.
 *  Mirrors ygo_flow/flow.py (the L1 DSL engine in the ygo-flow repository)::plan_declines_effect_yn. */
export function planDeclinesEffectYn(offers: Offer[]): boolean {
  let hasYes = false;
  let hasNo = false;
  for (const o of (offers || [])) {
    if (!o || (o as any).id === undefined || (o as any).id === null) continue;
    const id = String((o as any).id);
    if (id === 'yes') hasYes = true;
    if (id === 'no') hasNo = true;
  }
  return hasYes && hasNo;
}

export function executeAuto(auto: any, prompt: string, params: any, offers: Offer[], obs?: DryrunObs): (StepResult & { auto?: string }) | null {
  auto = auto || {};
  params = params || {};
  offers = offers || [];
  if (prompt === 'select_chain') {
    const spec = (auto as any).select_chain;
    if (!spec || !Array.isArray(spec.names)) return null;
    for (const nm of spec.names) {
      for (const o of offers) {
        if (!o || o.kind !== 'chain') continue;
        if (nameEntryMatchesOffer(nm, o)) return { ok: true, choice: [o.id], detail: 'auto select_chain ' + String(nm), auto: 'select_chain' };
      }
    }
    return null;
  }
  if (prompt === 'select_card') {
    const spec = auto.select_card;
    if (!spec) return null;
    const r = executeAutoSelectCard(spec, params, offers);
    if (!r) return null;
    return { ...r, auto: 'select_card' };
  }
  if (prompt === 'select_option') {
    const spec = auto.select_option;
    if (!spec) return null;
    const opts = offers.filter((o) => o && o.kind === 'option');
    const idx = parseInt(String(spec.index ?? 0), 10) || 0;
    if (idx >= 0 && idx < opts.length) return { ok: true, choice: [opts[idx].id], auto: 'select_option' };
    return null;
  }
  if (prompt === 'select_effect_yn') {
    const spec = auto.select_effect_yn;
    if (!spec) return null;
    const want = spec.yes ? 'yes' : 'no';
    if (offers.some((o) => o.id === want)) return { ok: true, choice: [want], auto: 'select_effect_yn' };
    return null;
  }
  if (prompt === 'select_yesno') {
    const spec = auto.select_yesno || auto.select_effect_yn;
    if (!spec) return null;
    const want = spec.yes ? 'yes' : 'no';
    if (offers.some((o) => o.id === want)) return { ok: true, choice: [want], auto: 'select_yesno' };
    return null;
  }
  if (prompt === 'select_position') {
    const spec = auto.select_position;
    if (!spec) return null;
    const want = spec.position;
    for (const o of offers) {
      if (o.kind === 'position' && String(o.label || '').includes(String(want))) {
        return { ok: true, choice: [o.id], auto: 'select_position' };
      }
    }
    return null;
  }
  return null;
}

/** 2026-12-31 forced single-offer prompts (parameter-omission family). */
export const FORCED_SINGLE_PROMPTS = ['select_option', 'select_effect_yn', 'select_yesno'];

/** True when the flow's auto block explicitly declares a handler for prompt.
 *  A written auto mapping is an assertion: a failed mapping is never silently
 *  replaced by the forced-single / mechanic fallback. */
export function autoDeclared(auto: any, prompt: string): boolean {
  if (!auto || typeof auto !== 'object') return false;
  if (prompt === 'select_card') return !!(auto.select_card && typeof auto.select_card === 'object');
  if (prompt === 'select_option') return !!(auto.select_option && typeof auto.select_option === 'object');
  if (prompt === 'select_effect_yn' || prompt === 'select_yesno') {
    return !!((auto.select_effect_yn && typeof auto.select_effect_yn === 'object')
      || (auto.select_yesno && typeof auto.select_yesno === 'object'));
  }
  if (prompt === 'select_position') return !!(auto.select_position && typeof auto.select_position === 'object');
  if (prompt === 'select_chain') return !!(auto.select_chain && typeof auto.select_chain === 'object');
  return false;
}

/** The engine-unique answer for a forced single-offer prompt, or null.
 *  * select_option: exactly one legal option offer -> that offer id.
 *  * select_effect_yn / select_yesno: the offer list has exactly one choice
 *    (e.g. only 'yes', no 'no' offer) -> that choice. */
export function forcedSingleChoice(prompt: string, offers: Offer[]): string[] | null {
  if (!FORCED_SINGLE_PROMPTS.includes(prompt)) return null;
  const opts = (offers || []).filter((o) => o && o.id !== undefined && o.id !== null);
  if (opts.length !== 1) return null;
  const o = opts[0];
  if (prompt === 'select_option') {
    if (String(o.kind || '') !== 'option') return null;
    return [String(o.id)];
  }
  if (String(o.id) !== 'yes' && String(o.id) !== 'no') return null;
  return [String(o.id)];
}

export function stepTargetsPrompt(step: FlowStep, prompt: string): boolean {
  return (OP_PROMPTS[step.op] || []).includes(prompt);
}

export type TryResult =
  | { kind: 'done' }
  | { kind: 'step'; step: FlowStep; choice: string[]; detail: string; warnings?: any[];
      /** 2027-01-01: direct step of a phase-anchor block (anchored card chain). */
      phase_anchored?: boolean }
  | { kind: 'auto'; choice: string[]; detail: string; auto?: string }
  | { kind: 'wait'; reason: string; step: FlowStep | null; detail: string }
  | { kind: 'interrupt'; reason: string; step: FlowStep | null; detail: string;
      assert?: AssertEvaluation };

export interface TryHooks {
  onSkip?: (step: FlowStep, reason: string) => void;
  /** 2027-01-02 if/else dryrun verdict: steps of the branch(es) NOT taken are
   *  deliberately not executed (skipped), not 'not_reached'.  The dry-run reports
   *  them as outcome=skipped so the whole-flow verdict only judges the steps on
   *  the actually executed path.  Recursively collect nested branch steps. */
  onBranchSkip?: (steps: FlowStep[], reason: string) => void;
  /** Return true to treat the unknown condition as true (optimistic dryrun). */
  onUnknownCondition?: (key: string, step: FlowStep | null) => void | boolean;
  onControlEval?: (step: FlowStep, branch: 'if' | 'while', outcome: boolean) => void;
  /** 2026-12-31 assert: caller decides how an unknown evaluation is treated.
   * Return 'pass' to accept (optimistic dryrun must record an assumption) or
   * 'fail' to reject; absent hook = safe side (only a definite pass passes). */
  onAssert?: (step: FlowStep, evaluation: AssertEvaluation) => 'pass' | 'fail';
  /** 2027-01-01 phase anchor: current prompt / previous observation let the
   * anchor decide its phase surface (own) or the opponent phase_enter time
   * point (opp).  Absent prompt = no surface check (inspection only). */
  prompt?: string | null;
  previousObs?: DryrunObs | null;
  onPhaseAnchor?: (step: FlowStep, obs: DryrunObs, prompt?: string | null) => void;
}

/** Active phase-anchor context for the next step (2027-01-01 instant).
 *  A phase frame while its pre-transition chain / transition is in progress,
 *  or the phase/end declaration anchored on the enclosing top-level sequence
 *  for the PLAIN SIBLING steps that follow it. */
export function currentPhaseAnchor(state: FlowState): FlowFrame | null {
  const st = state.stack || [];
  const f = st.length ? st[st.length - 1] : null;
  if (!f) return null;
  if (f.k === 'phase') return f;
  if (f.k === 'seq' && f.phase_anchor) {
    return { k: 'phase', steps: [], i: 0, phase: f.phase_anchor.phase,
      owner: f.phase_anchor.owner || 'you' };
  }
  return null;
}

/** Top phase frame when its owner/phase still matches this observation. */
export function phaseAnchorActiveFor(state: FlowState, obs: DryrunObs): FlowFrame | null {
  const f = currentPhaseAnchor(state);
  if (!f) return null;
  const want = f.owner === 'opponent' ? 'opponent' : 'you';
  if (String((obs as any)?.turn_player || '') !== want) return null;
  if (phaseAnchorOfObs((obs as any)?.phase) !== f.phase) return null;
  return f;
}

/** 2027-01-01 instant phase confirmation rule (mirrors flow.py):
 *  own: our turn + obs.phase maps to the name (no prompt-surface requirement);
 *  opp: opponent's turn + obs.phase maps to the name.  Waiting for an
 *  automatic transition or a transition offer is handled by phaseStepStatus. */
export function phaseAnchorMatches(step: FlowStep, obs: DryrunObs, _prompt?: string | null,
                                   _previousObs?: DryrunObs | null): boolean {
  const name = String((step as any)?.phase || '');
  if (!name) return false;
  const owner = String((step as any)?.owner || 'you');
  const o: any = obs || {};
  const want = owner === 'opponent' ? 'opponent' : 'you';
  if (String(o.turn_player || '') !== want) return false;
  return phaseAnchorOfObs(o.phase) === name;
}

export type PhaseStepStatus = {
  status: 'confirm' | 'transition' | 'wait' | 'error';
  reason: string;
  detail: string;
  transitionOp: string | null;
};

/** Instant phase declaration status at the current decision (flow.py parity). */
export function phaseStepStatus(step: FlowStep, obs: DryrunObs, prompt?: string | null): PhaseStepStatus {
  const name = String((step as any)?.phase || '');
  const owner = String((step as any)?.owner || 'you');
  const o: any = obs || {};
  const tp = String(o.turn_player || '');
  const cur = phaseAnchorOfObs(o.phase);
  const raw = o.phase;
  if (owner === 'opponent') {
    if (tp !== 'opponent') {
      return { status: 'error', reason: 'phase_owner_mismatch',
        detail: 'opp phase ' + name + ' needs the opponent turn (turn_player=' + (tp || '?') + ', obs.phase=' + raw + ')',
        transitionOp: null };
    }
    if (cur === name) return { status: 'confirm', reason: '', detail: 'opponent entered ' + name + ' (obs.phase=' + raw + ')', transitionOp: null };
    if (cur !== null && (PHASE_RANK[cur] ?? -1) > (PHASE_RANK[name] ?? -1)) {
      return { status: 'error', reason: 'phase_already_passed',
        detail: 'opponent phase ' + name + ' already passed (current ' + cur + ')', transitionOp: null };
    }
    return { status: 'wait', reason: 'phase_not_reached',
      detail: 'waiting for the opponent to enter ' + name + ' (obs.phase=' + raw + ', prompt=' + prompt + ')', transitionOp: null };
  }
  if (tp !== 'you') {
    return { status: 'error', reason: 'phase_not_own_turn',
      detail: 'phase ' + name + ' can only be confirmed / entered on our turn (turn_player=' + (tp || '?') + ', obs.phase=' + raw + ')',
      transitionOp: null };
  }
  if (cur === name) return { status: 'confirm', reason: '', detail: 'phase ' + name + ' (obs.phase=' + raw + ')', transitionOp: null };
  if (cur === null) return { status: 'wait', reason: 'phase_not_reached', detail: 'waiting for engine phase ' + name + ' (obs.phase=' + raw + ')', transitionOp: null };
  if ((PHASE_RANK[cur] ?? -1) > (PHASE_RANK[name] ?? -1)) {
    return { status: 'error', reason: 'phase_already_passed',
      detail: 'target phase ' + name + ' already passed (current ' + cur + ', prompt=' + prompt + ')', transitionOp: null };
  }
  if (name === 'Draw' || name === 'Standby' || name === 'Main1') {
    return { status: 'wait', reason: 'phase_not_reached',
      detail: 'waiting for the engine to enter ' + name + ' (current ' + cur + ', prompt=' + prompt + ')', transitionOp: null };
  }
  if (name === 'Main2' && cur !== 'Battle') {
    return { status: 'error', reason: 'phase_transition_unavailable',
      detail: 'cannot enter Main2 directly from ' + cur + ' (write battle and reach select_battle, then phase Main2 plays the mp2 offer; or end)',
      transitionOp: null };
  }
  if ((name === 'Battle' || name === 'End') && (cur === 'Draw' || cur === 'Standby')) {
    return { status: 'wait', reason: 'phase_not_reached',
      detail: 'waiting for the engine to pass Main1 and enter ' + name + ' (current ' + cur + ', prompt=' + prompt + ')',
      transitionOp: null };
  }
  const _op = PHASE_TRANSITION_OP[name] || null;
  if ((PHASE_TRANSITION_PROMPTS[name] || []).includes(String(prompt || ''))) {
    return { status: 'transition', reason: '',
      detail: 'phase ' + name + ' transition via ' + _op + ' offer (current ' + cur + ', prompt=' + prompt + ')',
      transitionOp: _op };
  }
  return { status: 'wait', reason: 'phase_not_reached',
    detail: 'waiting for the ' + name + ' transition prompt (current ' + cur + ', prompt=' + prompt + ')',
    transitionOp: _op };
}

export function peek(state: FlowState, obs: DryrunObs, hooks?: TryHooks): FlowStep | null {
  const st = state.stack;
  let limit = 0;
  while (st.length && limit < 5000) {
    limit++;
    const f = st[st.length - 1];
    if (f.k === 'phase') {
      if (f.pre) {
        if ((f.i || 0) >= ((f.steps || []).length)) f.pre = false;
      }
      if (!f.pre) {
        if (f.confirmed) {
          st.pop();
          const _parent: any = st.length ? st[st.length - 1] : null;
          if (_parent && _parent.k === 'seq') {
            _parent.phase_anchor = { phase: f.phase, owner: f.owner || 'you' };
          }
          try { hooks?.onPhaseAnchor?.(f.step as any, obs, hooks?.prompt ?? null); } catch { /* ignore */ }
          continue;
        }
        const _pstep: any = f.step || ({ op: 'phase', phase: f.phase } as FlowStep);
        if (f.transitioned) {
          // Transition offer already played: wait for the engine to confirm the
          // phase (obs.phase); never play the transition again and never run the
          // following siblings early.
          const _pstT = phaseStepStatus(_pstep, obs, hooks?.prompt);
          if (_pstT.status === 'confirm') {
            st.pop();
            const _parentT: any = st.length ? st[st.length - 1] : null;
            if (_parentT && _parentT.k === 'seq') {
              _parentT.phase_anchor = { phase: f.phase, owner: f.owner || 'you' };
            }
            try { hooks?.onPhaseAnchor?.(_pstep, obs, hooks?.prompt ?? null); } catch { /* ignore */ }
            continue;
          }
          return _pstep;
        }
        const _pst = phaseStepStatus(_pstep, obs, hooks?.prompt);
        f.detail = _pst.detail;
        if (_pst.status === 'confirm') {
          st.pop();
          const _parent: any = st.length ? st[st.length - 1] : null;
          if (_parent && _parent.k === 'seq') {
            _parent.phase_anchor = { phase: f.phase, owner: f.owner || 'you' };
          }
          try { hooks?.onPhaseAnchor?.(_pstep, obs, hooks?.prompt ?? null); } catch { /* ignore */ }
          continue;
        }
        // transition / wait / error: return the original phase step; tryExecute
        // recomputes the status (no marker mutation, step identity is kept).
        return _pstep;
      }
    }
    if (f.k === 'loop') {
      if ((f.i || 0) === 0 && !f.cond_checked) {
        if (f.when) {
          const onUnknown = (k: string) => hooks?.onUnknownCondition?.(k, null);
          if (!checkWhen(f.when, obs, onUnknown)) {
            // 2027-01-02: a loop whose entry condition is false never executes
            // its body; those steps are skipped on this path (not unreached).
            try { hooks?.onBranchSkip?.((f.steps || []) as FlowStep[], 'while_condition_false'); } catch { /* ignore */ }
            st.pop(); continue;
          }
        }
        f.cond_checked = true;
      }
      if ((f.i || 0) >= ((f.steps || []).length)) {
        f.iter = (f.iter || 0) + 1;
        if (f.iter >= Number(f.max || 1)) { st.pop(); continue; }
        f.i = 0;
        f.cond_checked = false;
        continue;
      }
    } else if ((f.i || 0) >= ((f.steps || []).length)) {
      st.pop();
      continue;
    }
    const step = (f.steps || [])[f.i];
    const op = step?.op;
    if (op === 'phase') {
      // 2027-01-01 instant phase declaration: open a phase frame that runs the
      // pre-transition chain (pre_steps) first, then confirms the phase.
      const _pre: FlowStep[] = Array.isArray((step as any).pre_steps)
        ? ((step as any).pre_steps as FlowStep[]) : [];
      let _missed = false;
      if (_pre.length) {
        const _nm = String((step as any).phase || '');
        const _ow = String((step as any).owner || 'you');
        const _cur = phaseAnchorOfObs((obs as any)?.phase);
        const _tp = String((obs as any)?.turn_player || '');
        if (_ow === 'opponent') {
          _missed = !!(_cur === _nm || (_cur && (PHASE_RANK[_cur] ?? -1) > (PHASE_RANK[_nm] ?? -1)));
        } else {
          _missed = !!(_tp !== 'you' || (_cur && (PHASE_RANK[_cur] ?? -1) >= (PHASE_RANK[_nm] ?? -1)));
        }
      }
      f.i++;
      st.push({ k: 'phase', steps: _pre, i: 0,
                pre: _pre.length > 0, step: step as any, confirmed: false,
                pre_missed: _missed,
                phase: String((step as any).phase || ''),
                owner: String((step as any).owner || 'you') === 'opponent' ? 'opponent' : 'you' });
      continue;
    }
    if (op === 'if') {
      f.i++;
      const branch = checkWhen(step.when, obs, (k) => hooks?.onUnknownCondition?.(k, step)) ? step.then : step.else;
      // 2027-01-02 if/else verdict: the untaken branch is a skipped path.  Its
      // steps are reported outcome=skipped (never executed on this run); only
      // the taken branch's execution decides the flow verdict.
      const _untakenIf = (branch === step.then ? (step.else || []) : (step.then || [])) as FlowStep[];
      if (_untakenIf.length) {
        try { hooks?.onBranchSkip?.(_untakenIf, 'if_branch_not_taken'); } catch { /* ignore */ }
      }
      if (branch && branch.length) st.push({ k: 'seq', steps: branch, i: 0 });
      continue;
    }
    if (op === 'while') {
      f.i++;
      st.push({ k: 'loop', steps: step.steps || [], i: 0, iter: 0, max: Number(step.max_iters || 1), when: step.when || {}, cond_checked: false });
      continue;
    }
    if (op === 'repeat') {
      f.i++;
      if (!(Number((step as any).times || 1) > 0)) {
        try { hooks?.onBranchSkip?.(((step as any).steps || []) as FlowStep[], 'repeat_zero_times'); } catch { /* ignore */ }
      }
      st.push({ k: 'loop', steps: step.steps || [], i: 0, iter: 0, max: Number(step.times || 1), when: null, cond_checked: false });
      continue;
    }
    if (op === 'branch') {
      f.i++;
      let chosen: FlowStep[] | null = null;
      const cases: any[] = Array.isArray((step as any).cases) ? (step as any).cases : [];
      const _skippedCases: FlowStep[] = [];
      for (const c of cases) {
        if (checkWhen(c?.when, obs, (k) => hooks?.onUnknownCondition?.(k, step))) {
          chosen = (c?.steps || []) as FlowStep[];
          break;
        }
      }
      if (chosen === null) {
        chosen = ((step as any).default || []) as FlowStep[];
        for (const c of cases) _skippedCases.push(...(((c?.steps || []) as FlowStep[])));
      } else {
        // cases not taken (failed conditions or not evaluated) + the default
        // branch are skipped on this run.
        let _before = true;
        for (const c of cases) {
          const _cs = (c?.steps || []) as FlowStep[];
          if (_before && _cs === chosen) { _before = false; continue; }
          _skippedCases.push(..._cs);
        }
        _skippedCases.push(...(((step as any).default || []) as FlowStep[]));
      }
      if (_skippedCases.length) {
        try { hooks?.onBranchSkip?.(_skippedCases, 'branch_case_not_taken'); } catch { /* ignore */ }
      }
      if (chosen && chosen.length) st.push({ k: 'seq', steps: chosen, i: 0 });
      continue;
    }
    if (op === 'normalize') {
      f.i++;
      continue;
    }
    if (op === 'scope') {
      f.i++;
      if (step.when) {
        const ok = checkWhen(step.when, obs, (k) => hooks?.onUnknownCondition?.(k, step));
        if (!ok) {
          try { hooks?.onBranchSkip?.(((step as any).steps || []) as FlowStep[], 'scope_condition_false'); } catch { /* ignore */ }
          continue;
        }
      }
      st.push({ k: 'scope', steps: ((step as any).steps || []) as FlowStep[], i: 0,
                on_mismatch: String((step as any).on_mismatch || 'skip') });
      continue;
    }
    return step || null;
  }
  return null;
}

export function advance(state: FlowState): void {
  const st = state.stack;
  if (st.length) st[st.length - 1].i = (st[st.length - 1].i || 0) + 1;
}

/** Innermost enclosing `scope` frame (for on_mismatch semantics). */
export function currentScope(state: FlowState): FlowFrame | null {
  for (let i = state.stack.length - 1; i >= 0; i--) {
    if (state.stack[i].k === 'scope') return state.stack[i];
  }
  return null;
}

/** Skip the rest of the innermost scope (used when an opponent step mismatches). */
export function skipCurrentScope(state: FlowState): boolean {
  while (state.stack.length) {
    const f = state.stack.pop() as FlowFrame;
    if (f.k === 'scope') return true;
  }
  return false;
}

function completeFlowStep(state: FlowState, step: FlowStep, res: any, directPhase: boolean): TryResult {
  advance(state);
  // 2027-01-01 instant phase: completing the transition step (the phase step
  // itself, after it played battle/mp2/end) confirms the open phase frame; the
  // next peek pops it and anchors its plain siblings.
  try {
    const _top: any = state.stack.length ? state.stack[state.stack.length - 1] : null;
    if (_top && _top.k === 'phase' && step.op === 'phase') _top.transitioned = true;
  } catch { /* ignore */ }
  // 0.7.13 multi-prompt bundle: follow-up prompts are answered by follow steps.
  if (Array.isArray((step as any).follow) && (step as any).follow.length) {
    state.stack.push({ k: 'seq', steps: (step as any).follow as FlowStep[], i: 0 });
  }
  state.steps_executed = (state.steps_executed || 0) + 1;
  const _out: any = { kind: 'step', step, choice: res.choice || [], detail: res.detail || '' };
  if (directPhase && step.op === 'chain') _out.phase_anchored = true;
  if (res.warnings && res.warnings.length) _out.warnings = res.warnings;
  return _out;
}

/** Exact port of flow.try_execute. */
export function tryExecute(state: FlowState, prompt: string, params: any, offers: Offer[], obs: DryrunObs, hooks?: TryHooks): TryResult {
  let skipped = 0;
  // phase anchors need the current prompt (surface check) and, for opp phase,
  // the previous observation (phase_enter time point).
  const _hooks: TryHooks = { ...(hooks || {}), prompt };
  while (skipped <= MAX_STEPS) {
    const step = peek(state, obs, _hooks);
    if (step === null) return { kind: 'done' };
    const _directPhase = !!currentPhaseAnchor(state);
    const _top: any = state.stack.length ? state.stack[state.stack.length - 1] : null;
    if (_top && _top.k === 'phase' && _top.pre && _top.pre_missed) {
      return { kind: 'interrupt', reason: 'phase_pre_window_missed', step,
        detail: 'phase/end pre_steps (text braces) run BEFORE the transition; the engine is already in the declared phase or past it / not the right turn, so the pre-transition window is gone. Put in-phase actions after the declaration as plain sibling steps.' };
    }
    if (step.op === 'phase' && _top && _top.k === 'phase' && !_top.pre && !_top.confirmed) {
      const _pst = phaseStepStatus(step, obs, prompt);
      if (!_top.transitioned && _pst.status === 'transition' && _pst.transitionOp) {
        const _tstep: any = { ...(step as any), op: _pst.transitionOp };
        const _tres = executeStep(_tstep, prompt, params, offers, obs);
        if (_tres.ok) {
          const _det = 'phase ' + String((step as any).phase || '?') + ' transition (' + (_tres.detail || _pst.transitionOp) + ')';
          const _out: any = completeFlowStep(state, step, { ..._tres, detail: _det }, _directPhase);
          if (String((step as any).phase || '') === 'End') {
            // 2027-01-01 phase End / end split: after playing the End transition
            // offer, a following plain `end` sibling (no End-phase actions in
            // between) is the same "end the turn now" declaration; consume it
            // immediately so the flow completes and the End-phase chain windows
            // are mechanically passed.
            try {
              const _stk = state.stack;
              const _par: any = _stk.length >= 2 ? _stk[_stk.length - 2] : null;
              if (_par && _par.k === 'seq') {
                const _i = _par.i || 0;
                const _nx: any = (_par.steps || [])[_i];
                if (_nx && _nx.op === 'end') {
                  _par.i = _i + 1;
                  (state as any)._end_declared = true;
                  (state as any)._end_consumed_step = _nx;
                  // 2027-01-01: the trailing end declares "end the turn now".
                  // Close the End phase frame here: the engine can move from the
                  // End-phase chain windows straight to the opponent's turn with
                  // no own End-phase prompt, and a frame still waiting for
                  // obs.phase == End would block following siblings (e.g. an
                  // opponent scope) forever.
                  try {
                    const _phTop = state.stack[state.stack.length - 1];
                    if (_phTop && _phTop.k === 'phase' && String((_phTop as any).phase || '') === 'End') {
                      state.stack.pop();
                      const _phPar: any = state.stack.length ? state.stack[state.stack.length - 1] : null;
                      if (_phPar && _phPar.k === 'seq') {
                        _phPar.phase_anchor = { phase: 'End', owner: 'you' };
                      }
                    }
                  } catch { /* ignore */ }
                }
              }
            } catch { /* ignore */ }
          }
          return _out;
        }
        return { kind: 'interrupt', reason: 'phase_transition_unavailable', step,
          detail: 'phase ' + String((step as any).phase || '?') + ' needs the ' + _pst.transitionOp + ' offer at the current prompt (' + prompt + '), but no legal offer maps it' };
      }
      if (_pst.status === 'wait') {
      }
      if (_pst.status === 'error') {
        return { kind: 'interrupt', reason: _pst.reason || 'phase_transition_unavailable', step, detail: _pst.detail };
      }
      // status confirm: fall through (peek normally pops it already)
    }
    if (step.op === 'end') {
      const _tp = String((obs as any)?.turn_player || '');
      const _lc = phaseAnchorOfObs((obs as any)?.phase);
      if (_tp !== 'you' || _lc !== 'End') {
        return { kind: 'interrupt', reason: 'end_not_in_end_phase', step,
          detail: 'end = the turn really ends (to the opponent turn); it is only legal in our End Phase after phase End. Current turn_player=' + (_tp || '?') + ' obs.phase=' + String((obs as any)?.phase || '?') + '. Write phase End to enter the End Phase (a bare end with no phase End is sugar-expanded by the compiler).' };
      }
      advance(state);
      try { (state as any)._end_declared = true; } catch { /* ignore */ }
      skipped++;
      continue;
    }
    if (step.op === 'opponent') {
      // Dry-run drives the opponent in main loop; reaching this in our own
      // prompt means the expected opponent action did not happen.
      const scope = currentScope(state);
      if (String(scope?.on_mismatch || 'skip') === 'interrupt') {
        return { kind: 'interrupt', reason: 'opponent_scope_not_matched', step,
                 detail: 'opponent action did not match match.kind=' + String((step as any).match?.kind || 'any') };
      }
      skipCurrentScope(state);
      skipped++;
      continue;
    }
    if (step.when) {
      const unknown: string[] = [];
      const ok = checkWhen(step.when, obs, (k) => { unknown.push(k); hooks?.onUnknownCondition?.(k, step); });
      if (!ok) {
        // 2026-12-31 hard rule: no optional skipping.  A flow is a committed
        // plan; a primitive step whose condition is false interrupts the flow
        // (runtime/dryrun reports step_precondition_false -> replan), it never
        // silently skips ahead or declares the rest of the plan completed.
        return { kind: 'interrupt', reason: 'step_precondition_false', step, detail: 'step when condition is false' + (unknown.length ? ' (unknown: ' + unknown.join(',') + ')' : '') };
      }
    }
    const _po: any = (step as any).prompt_only;
    if (Array.isArray(_po) && _po.length && !_po.includes(prompt)) {
      return { kind: 'interrupt', reason: 'prompt_only_mismatch', step, detail: 'prompt_only: ' + _po.join(',') };
    }
    if (step.op === 'assert') {
      // 2026-12-31: an assert is a checkpoint, not a prompt answer.  It is
      // evaluated only once the previous action's resolution prompts have been
      // answered (an AUTO prompt is drained by flow.auto first).  Otherwise a
      // post-attack assert would fire before battle damage is applied and
      // report a false failure.  Pass -> consume and continue at the same
      // decision point; otherwise interrupt so runtime/dryrun reports
      // assert_failed (with expected vs actual).
      if (!AUTO_PROMPTS.includes(prompt)) {
        const ev = evaluateAssert(step, obs, state.assert_baseline || null);
        const verdict = hooks && hooks.onAssert
          ? hooks.onAssert(step, ev)
          : (ev.status === 'pass' ? 'pass' : 'fail');
        if (verdict === 'pass') {
          advance(state); skipped++;
          continue;
        }
        return { kind: 'interrupt', reason: 'assert_failed', step, detail: ev.message, assert: ev };
      }
      // AUTO prompt: fall through; the normal path below answers it with
      // flow.auto, or reports prompt_mismatch when no auto mapping exists.
    }
    // 2027-01-01 select_unselect_card: one select_card step answers the engine
    // toggle loop.  The plan state machine lives in the flow state; the
    // select_card step is consumed only when the target set is reached and the
    // engine accepted finish (or auto-proceeded after the last toggle).
    const _upan: any = (state as any).unselect_plan;
    if (_upan || (prompt === 'select_unselect_card' && step.op === 'select_card')) {
      let plan: UnselectPlan = _upan;
      if (!plan) {
        const built = buildUnselectPlan(step, params, offers, obs);
        if (!built.plan) {
          return { kind: 'interrupt', reason: 'step_no_legal_mapping', step,
            detail: 'select_unselect_card: ' + String(built.error || 'no plan') };
        }
        plan = built.plan;
        (state as any).unselect_plan = plan;
      }
      const act = unselectNextAction(plan, prompt, offers);
      if (act.kind === 'auto_done') {
        delete (state as any).unselect_plan;
        completeFlowStep(state, step, { choice: [] }, _directPhase);
        continue;
      }
      if (act.kind === 'fail') {
        delete (state as any).unselect_plan;
        return { kind: 'interrupt', reason: 'step_no_legal_mapping', step,
          detail: 'select_unselect_card: ' + String(act.detail || '') };
      }
      if (act.kind === 'finish' || act.kind === 'cancel') {
        delete (state as any).unselect_plan;
        return completeFlowStep(state, step,
          { choice: [act.kind], detail: 'select_card on select_unselect_card: ' + act.kind }, _directPhase);
      }
      (state as any).unselect_plan = { targets: plan.targets.slice(),
        empty: !!plan.empty, auto_ok: !!act.auto_ok };
      return { kind: 'step', step, choice: [String((act.offer as any).id)],
        detail: 'select_card on select_unselect_card: toggle ' + String((act.offer as any).id) };
    }
    const res = executeStep(step, prompt, params, offers, obs);
    if ((res as any).effect_yn_no) {
      // 2027-01-02 plan-driven yn (effect=N): the pending chain step is for a
      // different effect of the same card.  Decline this window without
      // consuming the chain step (parity with flow.py try_execute).
      return { kind: 'auto', choice: ['no'], auto: 'plan_effect_no',
        detail: String((res as any).detail || 'explicit chain effect plan declines this yn window') };
    }
    if (res.ok) {
      return completeFlowStep(state, step, res, _directPhase);
    }
    if (stepTargetsPrompt(step, prompt)) {
      return { kind: 'interrupt', reason: 'step_no_legal_mapping', step, detail: 'no legal offer maps to this step' };
    }
    if (prompt === 'select_effect_yn' && planDeclinesEffectYn(offers)) {
      // 2027-01-02 user ruling: an ACTIVE flow that did not declare this
      // optional trigger answers the window with an explicit plan-driven no
      // (never the global mechanic default yes).  Same rule as flow.py.
      state.auto_executed = (state.auto_executed || 0) + 1;
      return { kind: 'auto', choice: ['no'], auto: 'plan_effect_no',
        detail: 'active flow did not declare this optional effect: select_effect_yn answered no (plan-driven, not mechanic yes)' };
    }
    if (AUTO_PROMPTS.includes(prompt)) {
      const ar = mechanicAuto(prompt, params, offers, obs);
      if (ar && ar.ok) {
        state.auto_executed = (state.auto_executed || 0) + 1;
        return { kind: 'auto', choice: ar.choice || [], detail: ar.detail || '', auto: ar.auto };
      }
    }
    // 2026-12-31 forced single-offer auto: a unique option / a yes-no prompt
    // without a 'no' offer needs no written step.  An explicit flow.auto mapping
    // stays an assertion (a failed auto is not replaced).
    if (FORCED_SINGLE_PROMPTS.includes(prompt)) {
      const fc = forcedSingleChoice(prompt, offers);
      if (fc) {
        state.auto_executed = (state.auto_executed || 0) + 1;
        return { kind: 'auto', choice: fc, detail: 'forced unique offer (no step needed)', auto: 'forced_unique' };
      }
    }
    if (step.op === 'phase') {
      const _pst = phaseStepStatus(step, obs, prompt);
      if (_pst.status === 'wait' || (_top && _top.transitioned)) {
        return { kind: 'wait', reason: 'phase_not_reached', step, detail: _pst.detail };
      }
      return { kind: 'interrupt', reason: _pst.reason || 'phase_transition_unavailable',
        step, detail: _pst.detail };
    }
    // 2027-01-01 wording fix (parity with Python flow.py): list the canonical
    // step op first and make clear the parenthesised names are ENGINE PROMPTS
    // the step answers (select_card answers both select_card and
    // select_unselect_card prompts; select_unselect_card is not a writable op).
    const _answers = OP_PROMPTS[step.op] || [];
    return {
      kind: 'interrupt', reason: 'prompt_mismatch', step,
      detail: _answers.length
        ? ('next step is ' + step.op + ' (answers ' + _answers.join('/') + ' prompts), current prompt is ' + prompt)
        : ('next step is ' + step.op + ' (answers no engine prompt), current prompt is ' + prompt),
    };
  }
  return { kind: 'interrupt', reason: 'too_many_optional_skips', step: peek(state, obs, _hooks), detail: 'optional skip limit exceeded' };
}

// ---------------------------------------------------------------------------
// Step ordinal indexing (same numbering as P5 flow_check._index_steps)
// ---------------------------------------------------------------------------

export interface StepIndexInfo {
  /** FlowStep object -> {step ordinal (1-based preorder), path}. */
  map: Map<object, { step: number | null; path: string }>;
  byOrdinal: Record<number, { path: string; op: string }>;
  count: number;
}

export function indexFlowSteps(doc: FlowDoc): StepIndexInfo {
  const map = new Map<object, { step: number | null; path: string }>();
  const byOrdinal: Record<number, { path: string; op: string }> = {};
  let n = 0;
  const walk = (steps: any, prefix: string, count: boolean) => {
    if (!Array.isArray(steps)) return;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const path = prefix + '[' + i + ']';
      const op = step.op;
      if (op === 'if') {
        walk(step.then, path + '.then', count);
        walk(step.else, path + '.else', count);
      } else if (op === 'while' || op === 'repeat') {
        walk(step.steps, path + '.steps', count);
      } else if (op === 'branch') {
        const cases: any[] = Array.isArray((step as any).cases) ? (step as any).cases : [];
        for (let ci = 0; ci < cases.length; ci++) walk(cases[ci]?.steps, path + '.cases[' + ci + '].steps', count);
        walk((step as any).default, path + '.default', count);
      } else if (op === 'scope') {
        walk(step.steps, path + '.steps', count);
      } else if (op === 'phase') {
        // 2027-01-01 instant phase: pre-transition chains are primitives too.
        walk((step as any).pre_steps, path + '.pre_steps', count);
      } else if (PRIMITIVE_OPS.has(op)) {
        if (count) {
          n += 1;
          map.set(step, { step: n, path });
          byOrdinal[n] = { path, op };
        } else {
          // `follow` steps execute under their host step and are not part of
          // the ordinal sequence; keep their JSON path (step=null) so
          // assumption/line provenance works without changing numbering.
          map.set(step, { step: null, path });
        }
        if (Array.isArray((step as any).follow) && (step as any).follow.length) {
          walk((step as any).follow, path + '.follow', false);
        }
      }
    }
  };
  walk(doc.steps, 'steps', true);
  return { map, byOrdinal, count: n };
}

// ---------------------------------------------------------------------------
// Minimal structural validation (P5 validate_flow is the authority; this only
// protects the dry-run from crashing on obviously malformed LLM JSON)
// ---------------------------------------------------------------------------

export function validateStructure(doc: any): string[] {
  const errors: string[] = [];
  if (!doc || typeof doc !== 'object') return ['flow must be an object'];
  if (doc.schema !== undefined && doc.schema !== 'ygo-flow/1') errors.push('schema must be "ygo-flow/1"');
  if (!Array.isArray(doc.steps)) return errors.concat('steps must be an array');
  let count = 0;
  const allowedWhen = new Set([
    // mirrors flow.py STATE_CONDITIONS (kept in sync with conditionStatus + policy._cond)
    'turn_player', 'phase_in', 'you_field_empty', 'opponent_field_empty',
    'you_main_monster_empty', 'opponent_main_monster_empty', 'opponent_wall_monster', 'opponent_nonwall_monster',
    'chain_empty', 'you_lp_gte', 'you_lp_lte', 'opponent_lp_gte', 'opponent_lp_lte',
    'you_hand_count_gte', 'you_hand_count_lte', 'opponent_monster_count_gte', 'opponent_monster_count_lte',
    'you_gy_spell_count_gte', 'you_gy_spell_count_lte',
    'you_gy_count_gte', 'opponent_gy_count_gte', 'you_deck_count_gte', 'you_deck_count_lte', 'turn_gte', 'turn_lte',
    'you_gy_names_any', 'you_gy_spell_names_any', 'you_hand_names_any', 'you_extra_names_any',
    'you_hand_names_all',
    'you_field_names_any', 'opponent_field_names_any', 'opponent_gy_names_any',
  ]);
  const walk = (steps: any, depth: number, prefix: string) => {
    if (!Array.isArray(steps)) { errors.push(prefix + ' must be an array'); return; }
    if (depth > MAX_DEPTH) { errors.push(prefix + ': nesting deeper than ' + MAX_DEPTH); return; }
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const where = prefix + '[' + i + ']';
      if (!s || typeof s !== 'object') { errors.push(where + ' must be an object'); continue; }
      const op = s.op;
      if (op === 'if') {
        if (!('then' in s)) errors.push(where + ': if needs a then branch');
        if (s.when) for (const k of Object.keys(s.when)) if (!allowedWhen.has(k)) errors.push(where + ': unsupported condition ' + k);
        walk(s.then || [], depth + 1, where + '.then');
        walk(s.else || [], depth + 1, where + '.else');
        continue;
      }
      if (op === 'while' || op === 'repeat') {
        if (op === 'while') {
          if (!s.when || !Object.keys(s.when).length) errors.push(where + ': while needs a when condition');
          if (!Number.isInteger(s.max_iters) || s.max_iters < 1 || s.max_iters > MAX_LOOP) errors.push(where + ': while needs max_iters 1..' + MAX_LOOP);
        } else if (!Number.isInteger(s.times) || s.times < 1 || s.times > MAX_LOOP) {
          errors.push(where + ': repeat needs times 1..' + MAX_LOOP);
        }
        if (s.when) for (const k of Object.keys(s.when)) if (!allowedWhen.has(k)) errors.push(where + ': unsupported condition ' + k);
        walk(s.steps || [], depth + 1, where + '.steps');
        continue;
      }
      if (op === 'branch') {
        const cases: any[] = Array.isArray(s.cases) ? s.cases : [];
        if (!cases.length) errors.push(where + ': branch needs a non-empty cases list');
        for (let ci = 0; ci < cases.length; ci++) {
          const c = cases[ci];
          if (!c || typeof c !== 'object') { errors.push(where + '.cases[' + ci + '] must be an object'); continue; }
          if (c.when) for (const k of Object.keys(c.when)) if (!allowedWhen.has(k)) errors.push(where + '.cases[' + ci + '].when: unsupported condition ' + k);
          if (!Array.isArray(c.steps) || !c.steps.length) errors.push(where + '.cases[' + ci + '].steps must be a non-empty list');
          else walk(c.steps, depth + 1, where + '.cases[' + ci + '].steps');
        }
        if ('default' in s) walk(s.default || [], depth + 1, where + '.default');
        continue;
      }
      if (op === 'normalize') continue;
      if (op === 'scope') {
        if (!Array.isArray(s.steps) || !s.steps.length) errors.push(where + ': scope needs a non-empty steps list');
        if (s.on_mismatch !== undefined && !['skip', 'interrupt'].includes(s.on_mismatch)) {
          errors.push(where + ': on_mismatch must be skip or interrupt');
        }
        if (s.when) for (const k of Object.keys(s.when)) if (!allowedWhen.has(k)) errors.push(where + ': unsupported condition ' + k);
        walk(s.steps || [], depth + 1, where + '.steps');
        continue;
      }
      if (op === 'phase') {
        // 2027-01-01 instant phase declaration (mirrors flow.py _walk_steps).
        if (!(PHASE_ANCHOR_NAMES as readonly string[]).includes(String(s.phase || ''))) {
          errors.push(where + '.phase: phase_name_invalid: phase must be ' + PHASE_ANCHOR_NAMES.join('/'));
        }
        if (s.owner !== undefined && !['you', 'opponent'].includes(s.owner)) {
          errors.push(where + '.owner must be you/opponent');
        }
        if (s.on_mismatch !== undefined && !['skip', 'interrupt'].includes(s.on_mismatch)) {
          errors.push(where + '.on_mismatch must be skip or interrupt');
        }
        for (const k of Object.keys(s)) {
          if (!['op', 'phase', 'pre_steps', 'owner', 'on_mismatch', 'note'].includes(k)) {
            errors.push(where + ': field ' + k + ' not allowed for op phase');
          }
        }
        if ((s as any).steps !== undefined) {
          errors.push(where + '.steps: phase_legacy_steps: the old phase container steps field is removed (2027-01-01 instant semantics): phase is a transition declaration, in-phase actions are plain sibling steps after it, and the braces became pre_steps (chain before the transition)');
        }
        const _pre: any = (s as any).pre_steps;
        if (_pre !== undefined) {
          if (!Array.isArray(_pre) || !_pre.length) {
            errors.push(where + '.pre_steps must be a non-empty list of pre-transition chain steps');
          } else {
            for (let i = 0; i < _pre.length; i++) {
              const p = _pre[i] || {};
              const pop = p.op;
              const ok = pop === 'chain' || pop === 'chain_pass' || (pop === 'scope'
                && Array.isArray(p.steps) && p.steps[0] && p.steps[0].op === 'opponent'
                && p.steps[0].match && p.steps[0].match.kind === 'chain');
              if (!ok) {
                errors.push(where + '.pre_steps[' + i + ']: phase_pre_stmt_invalid: phase braces (pre_steps) may only hold chain / chain_pass / opp chain; in-phase actions (activate/summon/select_card/...) must be plain sibling steps after the phase declaration');
              }
            }
            walk(_pre, depth + 1, where + '.pre_steps');
          }
        }
        count += 1;
        continue;
      }
      if (op === 'opponent') {
        const m = s.match;
        if (!m || typeof m !== 'object') errors.push(where + ': opponent needs match');
        else {
          const kinds = ['activate', 'chain', 'summon', 'spsummon', 'set_monster', 'set_spell',
            'reposition', 'battle', 'attack', 'end_turn', 'any'];
          if (!kinds.includes(m.kind)) errors.push(where + ': unsupported opponent match.kind ' + JSON.stringify(m.kind));
          if (m.when) for (const k of Object.keys(m.when)) if (!allowedWhen.has(k)) errors.push(where + ': unsupported condition ' + k);
        }
        count += 1;
        continue;
      }
      if (!PRIMITIVE_OPS.has(op)) { errors.push(where + ': unknown op ' + JSON.stringify(op)); continue; }
      count += 1;
      if (op === 'assert') {
        for (const m of validateAssertStep(s)) errors.push(where + ': ' + m);
      }
      if (s.when) for (const k of Object.keys(s.when)) if (!allowedWhen.has(k)) errors.push(where + ': unsupported condition ' + k);
    }
  };
  walk(doc.steps, 0, 'steps');
  if (count === 0) errors.push('flow needs at least one primitive step');
  if (count > MAX_STEPS) errors.push('more than ' + MAX_STEPS + ' steps');
  if (doc.when) for (const k of Object.keys(doc.when)) if (!allowedWhen.has(k)) errors.push('when: unsupported condition ' + k);
  if (doc.require) for (const k of Object.keys(doc.require)) if (!allowedWhen.has(k)) errors.push('require: unsupported condition ' + k);
  return errors.slice(0, 30);
}
