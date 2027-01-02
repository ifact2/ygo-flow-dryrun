// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * ygo-flow/1 `assert` predicates (2026-12-31):
 * model expectations that the real engine can disprove.
 *
 * Syntax (see docs/20261227-flow-dsl.md):
 *   {"op":"assert","id":"...","label":"...","expect":[
 *      {"stat":"opponent_lp","cmp":"lt","value":{"stat":"opponent_lp","at":"flow_start"}},
 *      {"side":"opponent","zone":"monster_zones","card_id":89631139,
 *       "position":"face_up_defense","exists":true}
 *   ]}
 * expect is AND; a predicate is a numeric comparison (`stat`), a card-zone
 * predicate (`side`+`zone`), or a group (`all`/`any`/`not`).
 *
 * Evaluation is three-valued: pass / fail / unknown.  unknown means the
 * observation lacks the information the predicate needs (e.g. the opponent's
 * hand identity, a face-down card, a missing zone).  The caller decides what
 * unknown means (runtime/dryrun safe side = fail; optimistic dryrun = assume
 * true and record it as an optimistic assumption).
 */
import type { DryrunObs, DryrunObsCard, FlowStep } from './types';

export type AssertOutcome = 'pass' | 'fail' | 'unknown';

export interface AssertCheck {
  /** JSON-ish path inside expect, e.g. "0" or "1.all[2]". */
  index: string;
  kind: 'numeric' | 'card' | 'all' | 'any' | 'not';
  description: string;
  outcome: AssertOutcome;
  expected?: string;
  actual?: string;
}

export interface AssertEvaluation {
  status: AssertOutcome;
  label: string;
  /** Every leaf check evaluated (structural groups are not repeated). */
  checks: AssertCheck[];
  failed: AssertCheck[];
  unknown: AssertCheck[];
  message: string;
}

export type AssertBaseline = Record<string, number | undefined>;

export const ASSERT_SIDES = ['you', 'opponent'] as const;
export const ASSERT_ZONES = ['hand', 'monster_zones', 'spell_zones', 'graveyard',
  'banished', 'extra_deck', 'field', 'deck'] as const;
export const ASSERT_POSITIONS = ['face_up_attack', 'face_up_defense',
  'face_down_attack', 'face_down_defense'] as const;
export const ASSERT_CMPS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] as const;

const BASE_STATS = [
  'you_lp', 'opponent_lp',
  'you_hand_count', 'opponent_hand_count',
  'you_monster_count', 'opponent_monster_count',
  'you_spell_count', 'opponent_spell_count',
  'you_field_count', 'opponent_field_count',
  'you_graveyard_count', 'opponent_graveyard_count',
  'you_banished_count', 'opponent_banished_count',
  'you_deck_count', 'opponent_deck_count',
];
export const ASSERT_BASE_STATS = BASE_STATS;
export const ASSERT_STATS = BASE_STATS.concat(BASE_STATS.map((s) => s + '_delta'));

const SIDE_ZH: Record<string, string> = { you: '我方', opponent: '对方' };
const ZONE_ZH: Record<string, string> = {
  hand: '手牌', monster_zones: '怪兽区', spell_zones: '魔陷区', graveyard: '墓地',
  banished: '除外区', extra_deck: '额外卡组', field: '场上', deck: '卡组',
};
const POS_ZH: Record<string, string> = {
  face_up_attack: '表侧攻击表示', face_up_defense: '表侧守备表示',
  face_down_attack: '里侧攻击表示', face_down_defense: '里侧守备表示',
};

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function sideOf(obs: DryrunObs | undefined, side: string): any {
  if (!obs) return undefined;
  return side === 'you' ? (obs as any).you : (obs as any).opponent;
}

export function assertStatValue(obs: DryrunObs | undefined, stat: string, baseline?: AssertBaseline | null): number | undefined {
  if (typeof stat !== 'string' || !ASSERT_STATS.includes(stat)) return undefined;
  const delta = stat.endsWith('_delta');
  const base = delta ? stat.slice(0, -6) : stat;
  const m = /^(you|opponent)_(.+)$/.exec(base);
  if (!m) return undefined;
  const side = sideOf(obs, m[1]);
  const what = m[2];
  let current: number | undefined;
  if (what === 'lp') current = num(side && side.lp);
  else if (what === 'hand_count') {
    current = num(side && side.hand_count);
    if (current === undefined && side && Array.isArray(side.hand)) current = side.hand.length;
  } else if (what === 'monster_count') {
    current = side && Array.isArray(side.monster_zones) ? side.monster_zones.length : undefined;
  } else if (what === 'spell_count') {
    current = side && Array.isArray(side.spell_zones) ? side.spell_zones.length : undefined;
  } else if (what === 'field_count') {
    const mz = side && Array.isArray(side.monster_zones) ? side.monster_zones.length : undefined;
    const sz = side && Array.isArray(side.spell_zones) ? side.spell_zones.length : undefined;
    current = (mz === undefined || sz === undefined) ? undefined : mz + sz;
  } else if (what === 'graveyard_count') {
    current = side && Array.isArray(side.graveyard) ? side.graveyard.length : undefined;
  } else if (what === 'banished_count') {
    current = side && Array.isArray(side.banished) ? side.banished.length : undefined;
  } else if (what === 'deck_count') {
    current = num(side && side.deck_count);
    if (current === undefined && side && Array.isArray(side.deck)) current = side.deck.length;
  } else {
    return undefined;
  }
  if (!delta) return current;
  const b = baseline ? num(baseline[base]) : undefined;
  if (current === undefined || b === undefined) return undefined;
  return current - b;
}

/** Numeric state at flow start (the observation when the flow was installed). */
export function captureAssertBaseline(obs: DryrunObs | undefined): AssertBaseline {
  const out: AssertBaseline = {};
  for (const stat of BASE_STATS) out[stat] = assertStatValue(obs, stat, null);
  return out;
}

function cmpResult(cmp: string, a: number, b: number): boolean {
  switch (cmp) {
    case 'eq': return a === b;
    case 'ne': return a !== b;
    case 'lt': return a < b;
    case 'lte': return a <= b;
    case 'gt': return a > b;
    case 'gte': return a >= b;
    default: return false;
  }
}

function rangeCmp(cmp: string, lo: number, hi: number, b: number): AssertOutcome {
  const atLo = cmpResult(cmp, lo, b);
  const atHi = cmpResult(cmp, hi, b);
  if (atLo && atHi) return 'pass';
  if (!atLo && !atHi) return 'fail';
  return 'unknown';
}

function cardIdentityKnown(c: DryrunObsCard): boolean {
  return !!c && typeof c === 'object' && c.known !== false && typeof c.id === 'number' && c.id > 0 && !!c.name;
}

function cardMatchesSelector(c: DryrunObsCard, pred: any): boolean | null {
  const hasId = pred.card_id !== undefined && pred.card_id !== null;
  const hasCard = typeof pred.card === 'string' && pred.card && pred.card !== 'any';
  const hasContains = Array.isArray(pred.name_contains) && pred.name_contains.length > 0;
  if (!hasId && !hasCard && !hasContains) return true;
  if (!cardIdentityKnown(c)) return null;
  const name = String(c.name || '');
  if (hasId) return Number(c.id) === Number(pred.card_id);
  if (hasCard) {
    const want = String(pred.card);
    if (name === want) return true;
    return name.toLowerCase().includes(want.toLowerCase());
  }
  return pred.name_contains.some((s: unknown) => typeof s === 'string' && name.includes(s));
}

function cardMatchesPosition(c: DryrunObsCard, pred: any): boolean | null {
  if (!pred.position) return true;
  if (!c || typeof c !== 'object' || typeof c.position !== 'string' || !c.position) return null;
  return c.position === pred.position;
}

function zoneCards(obs: DryrunObs | undefined, side: string, zone: string): DryrunObsCard[] | null {
  const s = sideOf(obs, side);
  if (!s || typeof s !== 'object') return null;
  if (zone === 'field') {
    const mz = Array.isArray(s.monster_zones) ? s.monster_zones : null;
    const sz = Array.isArray(s.spell_zones) ? s.spell_zones : null;
    if (!mz && !sz) return null;
    return [...(mz || []), ...(sz || [])] as DryrunObsCard[];
  }
  const arr = s[zone];
  return Array.isArray(arr) ? arr as DryrunObsCard[] : null;
}

function selectorText(pred: any): string {
  if (pred.card_id !== undefined && pred.card_id !== null) return '卡号 ' + pred.card_id;
  if (typeof pred.card === 'string' && pred.card && pred.card !== 'any') return '卡名「' + pred.card + '」';
  if (Array.isArray(pred.name_contains) && pred.name_contains.length) {
    return '卡名含「' + pred.name_contains.join('/') + '」';
  }
  return '任意卡';
}

function evalCardPredicate(pred: any, obs: DryrunObs | undefined, index: string): AssertCheck {
  const side = String(pred.side || '');
  const zone = String(pred.zone || '');
  const parts = [SIDE_ZH[side] || side, ZONE_ZH[zone] || zone];
  if (pred.position) parts.push(POS_ZH[pred.position] || pred.position);
  parts.push(selectorText(pred));
  let countText = '';
  let cmp = 'gte';
  let want = 1;
  let expected = '';
  if (pred.count && typeof pred.count === 'object') {
    cmp = String(pred.count.cmp || 'eq');
    want = Number(pred.count.value);
    expected = '数量 ' + cmp + ' ' + want;
  } else if (pred.exists === false) {
    cmp = 'eq'; want = 0; expected = '不存在（数量 == 0）';
  } else {
    cmp = 'gte'; want = 1; expected = '存在（数量 >= 1）';
  }
  const desc = parts.join(' ') + ' ' + (pred.count ? '数量' : (pred.exists === false ? '不存在' : '存在'));
  const cards = zoneCards(obs, side, zone);
  if (cards === null) {
    return { index, kind: 'card', description: desc, outcome: 'unknown',
      expected, actual: '未知（观测缺少该区域）' };
  }
  let known = 0;
  let unknown = 0;
  for (const c of cards) {
    const m1 = cardMatchesSelector(c || ({} as DryrunObsCard), pred);
    if (m1 === false) continue;
    const m2 = cardMatchesPosition(c || ({} as DryrunObsCard), pred);
    if (m2 === false) continue;
    if (m1 === true && m2 === true) known += 1;
    else unknown += 1;
  }
  const outcome = rangeCmp(cmp, known, known + unknown, want);
  const actual = unknown > 0
    ? (known + '..' + (known + unknown) + '（含 ' + unknown + ' 张未知卡）')
    : String(known);
  return { index, kind: 'card', description: desc, outcome, expected, actual };
}

function evalNumericPredicate(pred: any, obs: DryrunObs | undefined, baseline: AssertBaseline | null | undefined, index: string): AssertCheck {
  const stat = String(pred.stat || '');
  const cmp = String(pred.cmp || '');
  const lhs = assertStatValue(obs, stat, baseline);
  let rhs: number | undefined;
  let rhsText = '';
  if (typeof pred.value === 'number') {
    rhs = pred.value;
    rhsText = String(pred.value);
  } else if (pred.value && typeof pred.value === 'object') {
    const vstat = String(pred.value.stat || '');
    const atStart = String(pred.value.at || '') === 'flow_start';
    rhs = atStart
      ? (baseline ? num(baseline[vstat]) : undefined)
      : assertStatValue(obs, vstat, baseline);
    rhsText = vstat + (atStart ? '@flow_start' : '') + (rhs === undefined ? '=? ' : '=' + rhs);
  }
  const desc = stat + ' ' + cmp + ' ' + (typeof pred.value === 'number' ? String(pred.value) : rhsText);
  const expected = cmp + ' ' + rhsText;
  if (lhs === undefined || rhs === undefined) {
    return { index, kind: 'numeric', description: desc, outcome: 'unknown', expected,
      actual: lhs === undefined ? '未知（' + stat + ' 不可得）' : String(lhs) };
  }
  return { index, kind: 'numeric', description: desc,
    outcome: cmpResult(cmp, lhs, rhs) ? 'pass' : 'fail', expected, actual: String(lhs) };
}

function combine(kind: 'all' | 'any', outcomes: AssertOutcome[]): AssertOutcome {
  if (kind === 'all') {
    if (outcomes.some((o) => o === 'fail')) return 'fail';
    if (outcomes.some((o) => o === 'unknown')) return 'unknown';
    return 'pass';
  }
  if (outcomes.some((o) => o === 'pass')) return 'pass';
  if (outcomes.some((o) => o === 'unknown')) return 'unknown';
  return 'fail';
}

function evalPredicate(pred: any, obs: DryrunObs | undefined, baseline: AssertBaseline | null | undefined,
                       index: string, leaves: AssertCheck[], depth: number): AssertOutcome {
  if (!pred || typeof pred !== 'object' || depth > 6) {
    leaves.push({ index, kind: 'numeric', description: '(invalid predicate)', outcome: 'fail',
      expected: '合法的断言谓词', actual: 'invalid' });
    return 'fail';
  }
  if (Array.isArray(pred.all) || Array.isArray(pred.any)) {
    const kind = Array.isArray(pred.all) ? 'all' : 'any';
    const arr = kind === 'all' ? pred.all : pred.any;
    const outs: AssertOutcome[] = [];
    for (let i = 0; i < arr.length; i++) {
      outs.push(evalPredicate(arr[i], obs, baseline, index + '.' + kind + '[' + i + ']', leaves, depth + 1));
    }
    return combine(kind, outs);
  }
  if (pred.not && typeof pred.not === 'object') {
    const o = evalPredicate(pred.not, obs, baseline, index + '.not', leaves, depth + 1);
    return o === 'pass' ? 'fail' : (o === 'fail' ? 'pass' : 'unknown');
  }
  let check: AssertCheck;
  if (typeof pred.stat === 'string') {
    check = evalNumericPredicate(pred, obs, baseline, index);
  } else {
    check = evalCardPredicate(pred, obs, index);
  }
  leaves.push(check);
  return check.outcome;
}

function checkLine(c: AssertCheck): string {
  return c.description + '（期望 ' + (c.expected || '?') + '，实际 ' + (c.actual || '?') + '）';
}

export function evaluateAssert(step: FlowStep, obs: DryrunObs | undefined,
                               baseline?: AssertBaseline | null): AssertEvaluation {
  const label = (typeof step.label === 'string' && step.label)
    || (typeof step.id === 'string' && step.id) || 'assert';
  const expect = Array.isArray((step as any).expect) ? (step as any).expect : [];
  const leaves: AssertCheck[] = [];
  const outcomes: AssertOutcome[] = [];
  for (let i = 0; i < expect.length; i++) {
    outcomes.push(evalPredicate(expect[i], obs, baseline, String(i), leaves, 0));
  }
  const status = expect.length ? combine('all', outcomes) : 'unknown';
  const failed = leaves.filter((c) => c.outcome === 'fail');
  const unknown = leaves.filter((c) => c.outcome === 'unknown');
  let message: string;
  if (!expect.length) {
    message = '断言「' + label + '」没有 expect 条件，无法验证';
  } else if (status === 'pass') {
    message = '断言通过：' + label + '（共 ' + leaves.length + ' 项检查）';
  } else if (status === 'fail') {
    const show = failed.slice(0, 3).map(checkLine);
    message = '断言失败：' + label + '；' + show.join('；')
      + (failed.length > 3 ? '；另有 ' + (failed.length - 3) + ' 项不成立' : '');
  } else {
    const show = (unknown.length ? unknown : leaves).slice(0, 3).map(checkLine);
    message = '断言无法验证：' + label + '；' + show.join('；')
      + '；所需信息在观测中未知（安全侧按不成立处理）';
  }
  return { status, label, checks: leaves, failed, unknown, message };
}

/** Validate an assert step's predicate tree (mirrors flow.py::_validate_assert_predicate). */
export function validateAssertStep(step: any): string[] {
  const errors: string[] = [];
  if (!Array.isArray(step.expect) || !step.expect.length) {
    errors.push('assert needs a non-empty expect list');
    return errors;
  }
  if (step.expect.length > 20) errors.push('assert expect has more than 20 items');
  const validate = (pred: any, where: string, depth: number) => {
    if (depth > 6) { errors.push(where + ': assertion nesting deeper than 6'); return; }
    if (!pred || typeof pred !== 'object' || Array.isArray(pred)) {
      errors.push(where + ' must be an object'); return;
    }
    const keys = Object.keys(pred).filter((k) => k !== 'note');
    const group = ['all', 'any', 'not'].filter((k) => pred[k] !== undefined);
    if (group.length) {
      if (group.length !== 1 || keys.length !== 1) {
        errors.push(where + ': a group predicate must have exactly one of all/any/not (plus optional note)');
      }
      for (const k of ['all', 'any']) {
        if (pred[k] !== undefined) {
          if (!Array.isArray(pred[k]) || !pred[k].length) errors.push(where + '.' + k + ' must be a non-empty list');
          else pred[k].forEach((x: any, i: number) => validate(x, where + '.' + k + '[' + i + ']', depth + 1));
        }
      }
      if (pred.not !== undefined) validate(pred.not, where + '.not', depth + 1);
      return;
    }
    if (pred.stat !== undefined) {
      for (const k of keys) if (!['stat', 'cmp', 'value'].includes(k)) errors.push(where + ': field ' + k + ' not allowed for a numeric predicate');
      if (!ASSERT_STATS.includes(pred.stat)) errors.push(where + '.stat is not a known assert stat');
      if (!ASSERT_CMPS.includes(pred.cmp)) errors.push(where + '.cmp must be one of ' + ASSERT_CMPS.join('/'));
      if (typeof pred.value === 'number') {
        if (!Number.isFinite(pred.value)) errors.push(where + '.value must be a finite int');
      } else if (pred.value && typeof pred.value === 'object' && !Array.isArray(pred.value)) {
        for (const k of Object.keys(pred.value)) {
          if (!['stat', 'at'].includes(k)) errors.push(where + '.value: field ' + k + ' not allowed for a value ref');
        }
        if (!ASSERT_BASE_STATS.includes(pred.value.stat)) errors.push(where + '.value.stat must be a base assert stat (no _delta)');
        if (pred.value.at !== undefined && pred.value.at !== 'flow_start') errors.push(where + ".value.at must be 'flow_start' when present");
      } else {
        errors.push(where + '.value must be an int or a {"stat":...,"at":"flow_start"} ref');
      }
      return;
    }
    if (pred.zone !== undefined || pred.side !== undefined) {
      for (const k of keys) if (!['side', 'zone', 'card', 'card_id', 'name_contains', 'position', 'exists', 'count'].includes(k)) {
        errors.push(where + ': field ' + k + ' not allowed for a card predicate');
      }
      if (!ASSERT_SIDES.includes(pred.side)) errors.push(where + '.side must be you/opponent');
      if (!ASSERT_ZONES.includes(pred.zone)) errors.push(where + '.zone must be one of ' + ASSERT_ZONES.join('/'));
      const sel = ['card', 'card_id', 'name_contains'].filter((k) => pred[k] !== undefined);
      if (sel.length > 1) errors.push(where + ': card/card_id/name_contains are mutually exclusive');
      if (pred.card !== undefined && (typeof pred.card !== 'string' || !pred.card)) errors.push(where + '.card must be a non-empty string');
      if (pred.card_id !== undefined && (!Number.isInteger(pred.card_id) || pred.card_id <= 0)) errors.push(where + '.card_id must be a positive int');
      if (pred.name_contains !== undefined && (!Array.isArray(pred.name_contains) || !pred.name_contains.length
          || !pred.name_contains.every((s: any) => typeof s === 'string' && s))) {
        errors.push(where + '.name_contains must be a non-empty list of non-empty strings');
      }
      if (pred.position !== undefined) {
        if (!ASSERT_POSITIONS.includes(pred.position)) errors.push(where + '.position is not a known position');
        if (pred.zone !== 'monster_zones' && pred.zone !== 'field') errors.push(where + '.position is only allowed for monster_zones/field');
      }
      if (pred.exists !== undefined && typeof pred.exists !== 'boolean') errors.push(where + '.exists must be a bool');
      if (pred.count !== undefined) {
        if (pred.exists !== undefined) errors.push(where + ': exists and count are mutually exclusive');
        if (!pred.count || typeof pred.count !== 'object' || Array.isArray(pred.count)) errors.push(where + '.count must be an object {cmp,value}');
        else {
          if (!ASSERT_CMPS.includes(pred.count.cmp)) errors.push(where + '.count.cmp must be one of ' + ASSERT_CMPS.join('/'));
          if (!Number.isInteger(pred.count.value) || pred.count.value < 0) errors.push(where + '.count.value must be a non-negative int');
          for (const k of Object.keys(pred.count)) if (!['cmp', 'value'].includes(k)) errors.push(where + '.count: field ' + k + ' not allowed');
        }
      }
      return;
    }
    errors.push(where + ': predicate must be numeric (stat), card (side+zone), or a group (all/any/not)');
  };
  step.expect.forEach((p: any, i: number) => validate(p, 'expect[' + i + ']', 0));
  return errors;
}
