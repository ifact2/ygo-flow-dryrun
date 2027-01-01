// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Minimal per-action resolution completeness (2026-12-31; upgraded to
 * per-action tracking).
 *
 * * Every high-level action a flow commits to (activate / summon / spsummon)
 *   must reach its own settlement completion before the flow may end, and
 *   before the next sequential action may start.  A flow report is per-action:
 *   an action is settled when the engine returns to a free own decision prompt
 *   (select_idle / select_battle) or the duel ends; the chain containing it has
 *   resolved and its trigger/response prompts have been drained.
 * * Ending while any action is still unsettled and no unknown information was
 *   introduced is an error (resolution_incomplete, one error per action).
 * * Exception (legal cut): if an unsettled action already introduced unknown
 *   information (a draw -> drawn card identities; an opponent's hidden choice
 *   -> opponent_unknown_choice) and that operation actually executed, the flow
 *   may stop there.  The runtime will know the values at that point and can
 *   continue the resolution (manager flow_continue / replan).
 * * resolution_fallback / flow.auto are NOT proofs of completion: this
 *   classifier runs on the real engine result, so a fallback declaration alone
 *   cannot hide a pending action.
 */

/** Own prompts emitted while an effect/action/chain is resolving (not a new action). */
export const RESOLUTION_PROMPTS: readonly string[] = [
  'select_card',
  'select_option',
  'select_effect_yn',
  'select_yesno',
  'select_position',
  'select_tribute',
  'select_unselect_card',
  'select_place',
];

/** Prompts that prove the engine returned to a free decision point. */
export const SETTLE_PROMPTS: readonly string[] = ['select_idle', 'select_battle'];

/** High-level actions whose settlement must reach completion before a flow may end. */
export const RESOLUTION_ACTION_OPS: readonly string[] = [
  'activate',
  'summon',
  'spsummon',
];

/** Flow step ops that answer a resolution prompt / follow a host action. */
export const RESOLUTION_CONTINUATION_OPS: readonly string[] = [
  'option',
  'select_card',
  'effect_yes',
  'effect_no',
  'position',
  'announce',
];

export interface ResolutionActionInput {
  /** 1-based ordinal among the actions the flow touches (in progress action = 1). */
  ordinal: number;
  op?: string | null;
  step?: number | null;
  path?: string | null;
  settled?: boolean;
  settle_prompt?: string | null;
  unknown_types?: string[] | null;
}

export interface ResolutionActionInfo {
  ordinal: number;
  action_op: string;
  step: number | null;
  path: string | null;
  settled: boolean;
  settle_prompt: string | null;
  /** unsettled at flow end and the flow ended (flow_completed/opponent_decision) */
  pending: boolean;
  /** unknown info was introduced while this action was resolving */
  unknown_introduced: boolean;
  unknown_types: string[];
  /** prompt the engine was asking when the flow ended (only while pending) */
  prompt: string | null;
  /** pending with unknown introduced -> the action may legally be cut here */
  legal_cut: boolean;
}

export interface ResolutionInfo {
  /** the flow ended while at least one action was still resolving */
  pending: boolean;
  /** pending and every pending action introduced unknown info -> legal cut */
  continuation_required: boolean;
  /** unknown info was introduced during a pending action */
  unknown_introduced: boolean;
  /** premise types introduced (drawn_card_identity / opponent_unknown_choice) */
  unknown_types: string[];
  /** action op whose resolution is pending: activate / summon / spsummon / in_progress */
  action_op: string | null;
  /** the action step whose resolution is pending (1-based ordinal + JSON path) */
  action_step: number | null;
  action_path: string | null;
  /** legacy alias of action_step/action_path (kept for existing consumers) */
  activate_step: number | null;
  activate_path: string | null;
  /** prompt that was pending when the flow ended */
  prompt: string | null;
  /** final branch status (flow_completed / opponent_decision / duel_end / ...) */
  final_status: string | null;
  /** per-action report (ordered by ordinal) */
  actions: ResolutionActionInfo[];
  /** unsettled actions without unknown info -> resolution_incomplete errors */
  incomplete_actions: ResolutionActionInfo[];
  /** unsettled actions that introduced unknown info -> legal cuts */
  unknown_actions: ResolutionActionInfo[];
}

export function emptyResolution(): ResolutionInfo {
  return {
    pending: false, continuation_required: false, unknown_introduced: false,
    unknown_types: [], action_op: null, action_step: null, action_path: null,
    activate_step: null, activate_path: null,
    prompt: null, final_status: null,
    actions: [], incomplete_actions: [], unknown_actions: [],
  };
}

export function isResolutionActionStep(op: unknown): boolean {
  return RESOLUTION_ACTION_OPS.includes(String(op || ''));
}

export function isResolutionContinuationStep(op: unknown, path?: string | null): boolean {
  if (path && String(path).includes('.follow')) return true;
  return RESOLUTION_CONTINUATION_OPS.includes(String(op || ''));
}

export function classifyResolution(input: {
  finalStatus?: string | null;
  finalPrompt?: string | null;
  lastAction?: { step: number | null; path: string; op?: string | null } | null;
  lastActivate?: { step: number | null; path: string } | null;
  unknownTypes?: string[] | null;
  /** per-action records (new); when absent the legacy single-action path is used */
  actions?: ResolutionActionInput[] | null;
}): ResolutionInfo {
  const status = input.finalStatus || null;
  const prompt = input.finalPrompt || null;

  if (!Array.isArray(input.actions)) {
    // --- legacy single-action path (kept for existing callers/tests) ---------
    const active = input.lastAction || input.lastActivate || null;
    const pending = status === 'flow_completed' && !!active && !!prompt
      && RESOLUTION_PROMPTS.includes(prompt);
    const types: string[] = [];
    if (pending) {
      for (const t of (input.unknownTypes || [])) {
        if (t && !types.includes(t)) types.push(t);
      }
    }
    const unknown = types.length > 0;
    return {
      pending,
      continuation_required: pending && unknown,
      unknown_introduced: pending && unknown,
      unknown_types: types,
      action_op: active ? ((active as any).op ?? null) : null,
      action_step: active ? (active.step ?? null) : null,
      action_path: active ? (active.path || null) : null,
      activate_step: active ? (active.step ?? null) : null,
      activate_path: active ? (active.path || null) : null,
      prompt: pending ? prompt : null,
      final_status: status,
      actions: [], incomplete_actions: [], unknown_actions: [],
    };
  }

  // --- per-action path ------------------------------------------------------
  // Only a terminal flow status is judged; an interrupted run already reports
  // its own interruption error and must not be duplicated as a pending action.
  const terminal = status === 'flow_completed' || status === 'opponent_decision'
    || status === 'duel_end';
  const actions: ResolutionActionInfo[] = [];
  for (const a of input.actions) {
    if (!a || typeof a !== 'object') continue;
    const types: string[] = [];
    for (const t of (a.unknown_types || [])) {
      if (t && !types.includes(t)) types.push(t);
    }
    const settled = status === 'duel_end' ? true : !!a.settled;
    const pending = terminal && !settled;
    actions.push({
      ordinal: Number(a.ordinal) || (actions.length + 1),
      action_op: String(a.op || 'in_progress'),
      step: (a.step === undefined ? null : a.step),
      path: a.path || null,
      settled,
      settle_prompt: a.settle_prompt || null,
      pending,
      unknown_introduced: pending && types.length > 0,
      unknown_types: pending ? types : [],
      prompt: pending ? prompt : null,
      legal_cut: pending && types.length > 0,
    });
  }
  const unsettled = actions.filter((a) => a.pending);
  const incomplete = unsettled.filter((a) => !a.unknown_introduced);
  const unknownActs = unsettled.filter((a) => a.unknown_introduced);
  const types: string[] = [];
  for (const a of unsettled) {
    for (const t of a.unknown_types) {
      if (!types.includes(t)) types.push(t);
    }
  }
  const pending = unsettled.length > 0;
  const continuation = pending && incomplete.length === 0 && unknownActs.length > 0;
  const lead = incomplete[0] || unsettled[0] || null;
  const lastAny = actions.length ? actions[actions.length - 1] : null;
  const ref = lead || lastAny;
  return {
    pending,
    continuation_required: continuation,
    unknown_introduced: pending && unknownActs.length > 0,
    unknown_types: types,
    action_op: ref ? ref.action_op : (input.lastAction ? ((input.lastAction as any).op ?? null) : null),
    action_step: ref ? ref.step : (input.lastAction ? (input.lastAction as any).step ?? null : null),
    action_path: ref ? ref.path : (input.lastAction ? (input.lastAction as any).path || null : null),
    activate_step: ref ? ref.step : (input.lastAction ? (input.lastAction as any).step ?? null : null),
    activate_path: ref ? ref.path : (input.lastAction ? (input.lastAction as any).path || null : null),
    prompt: pending ? (lead && lead.prompt ? lead.prompt : prompt) : null,
    final_status: status,
    actions,
    incomplete_actions: incomplete,
    unknown_actions: unknownActs,
  };
}
