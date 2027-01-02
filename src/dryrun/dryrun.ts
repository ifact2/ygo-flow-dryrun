// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * ygo-core-dryrun: restore an ocgcore duel snapshot and step a ygo-flow/1 plan
 * against the real engine (no opponent responses baseline + single-point
 * interruption hypotheses).
 *
 * See docs/core-dryrun-contract.md for the HTTP/LLM-loop
 * contract this implementation backs.
 */
import { createHash } from 'node:crypto';
import {
  OcgcoreCommonConstants,
  OcgcoreScriptConstants,
  YGOProMsgResponseBase,
  YGOProMsgRetry,
  YGOProMessages,
} from 'ygopro-msg-encode';
import { createOcgcoreDuelFromSnapshot } from '../create-ocgcore-wrapper';
import { typeNames, type CardDatabase } from './cards';
import {
  advance as flowAdvance,
  autoDeclared,
  checkWhen,
  cloneFlowState,
  currentScope,
  executeStep,
  forcedSingleChoice,
  indexFlowSteps,
  newFlowState,
  peek,
  planDeclinesEffectYn,
  skipCurrentScope,
  stepTargetsPrompt,
  tryExecute,
  validateStructure,
  type FlowState,
  type StepIndexInfo,
  type TryHooks,
} from './flow-engine';
import { buildPromptView, chainOfferLabel, encodeChoice, promptOfMessage } from './offers';
import { mechanicDefaultResponse } from './mechanic-defaults';
import { evaluatePhasePlan, evaluateResponsePlan, selectChainAutoOffer } from './endgame';
import { removeCapturedOn, withProcessOnCapture } from './process-listeners';
import {
  addProductContains,
  addProductId,
  addProductName,
  choiceIsForced,
  collectFlowRefs,
  dependencyInfo,
  emptyProduct,
  findDependentRefs,
  productFromCards,
  type AssumptionKind,
  type FlowRefIndex,
  type PremiseProduct,
} from './premises';
import {
  applyMessageToTurnState,
  buildObs,
  phaseNameOf,
  summarizeObs,
  type TurnState,
} from './observation';
import type {
  BranchResult,
  BranchSummary,
  StaticEvidence,
  StaticWindow,
  DefaultEvent,
  DryrunInput,
  DryrunObs,
  DryrunResult,
  FlowStep,
  Hypothesis,
  Issue,
  StepReport,
  TraceEvent,
} from './types';
import {
  classifyResolution,
  isResolutionActionStep,
  isResolutionContinuationStep,
  RESOLUTION_PROMPTS,
  SETTLE_PROMPTS,
} from './resolution';
import { captureAssertBaseline } from './assertions';

export interface DryrunInfra {
  cardDb: CardDatabase;
  /** plain function: CardReaderFn (do not wrap a reader with finalize here) */
  cardReader: (cardId: number) => any;
  scriptReader: (path: string) => any;
}

const AUTO_PROMPTS = ['select_card', 'select_option', 'select_effect_yn', 'select_position'];
const MAX_TRACE = 2000;

function sha256Hex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

function metaOf(indexInfo: StepIndexInfo, step: FlowStep | null | undefined) {
  if (!step) return null;
  return indexInfo.map.get(step as unknown as object) || null;
}

function safeMessage(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s.length > 500 ? s.slice(0, 500) + '…' : s;
}

function emptyBranch(id: string, kind: 'baseline' | 'hypothesis', status: string, code: string, message: string): BranchResult {
  const issue: Issue = { step: null, path: null, code, reason: code, message };
  return {
    branch: id, kind, ok: false, status,
    steps_executed: 0, auto_executed: 0,
    error_step: null, error_code: code,
    errors: [issue], warnings: [], trace: [], steps: [],
    final_obs: null, hypothesis: null, trigger: null, stats: {}, latency_ms: 0,
  };
}

/** Decode the serialized pending response-request message. */
export function decodePendingMessage(payload: Uint8Array): any {
  if (!payload || payload.length < 2) throw new Error('pending_message payload is empty');
  const msg = YGOProMessages.getInstanceFromPayload(payload);
  if (!msg) throw new Error('pending_message could not be decoded');
  if (typeof (msg as any).responsePlayer !== 'function') {
    throw new Error('pending_message is not a YGOResponseBase (got ' + msg.constructor.name + ')');
  }
  return msg;
}

export function decodeFlowArg(flow: any): { flow?: any; errors?: string[] } {
  if (flow && typeof flow === 'object' && Array.isArray(flow.steps)) return { flow };
  if (flow && typeof flow === 'object' && flow.flow && Array.isArray(flow.flow.steps)) return { flow: flow.flow };
  return { errors: ['flow must be a ygo-flow/1 object with a steps array'] };
}

// 2026-12-31: flow `scope` / `opponent` support for the real-engine dryrun.
// The dryrun actually drives the opponent through its own legal offers.
function opponentChainMatches(match: any, chain: any, cardDb: CardDatabase): boolean {
  const kind = String((match && match.kind) || 'any');
  if (kind !== 'activate' && kind !== 'chain' && kind !== 'any') return false;
  const code = Number(chain && (chain.code ?? chain.card_id ?? (chain.card && chain.card.id)));
  if (!Number.isFinite(code)) return false;
  const name = cardDb.name(code);
  const desc = String((cardDb.get(code) || ({} as any)).desc || '');
  if (match && match.card_id !== undefined && match.card_id !== null && Number(match.card_id) !== code) return false;
  if (match && typeof match.card === 'string' && match.card !== 'any') {
    if (!name || !(name === match.card || name.toLowerCase().includes(match.card.toLowerCase()))) return false;
  }
  if (match && Array.isArray(match.name_contains)) {
    if (!match.name_contains.some((s: any) => typeof s === 'string' && name.includes(s))) return false;
  }
  if (match && match.text_contains) {
    const needle = String(match.text_contains);
    if (!name.includes(needle) && !desc.includes(needle)) return false;
  }
  return true;
}

function opponentKindToOp(kind: string, prompt: string): string | null {
  switch (kind) {
    case 'activate': return 'activate';
    case 'summon': return 'summon';
    case 'spsummon': return 'spsummon';
    case 'set_monster': return 'set_monster';
    case 'set_spell': return 'set_spell';
    case 'reposition': return 'reposition';
    case 'attack': return 'attack';
    case 'battle': return 'battle';
    case 'end_turn': return prompt === 'select_battle' ? 'end_battle' : 'end';
    default: return null;
  }
}

function executeOpponentStep(step: any, prompt: string, params: any, offers: any[], obs: any,
                             onUnknown?: (key: string) => void | boolean) {
  const m = step && step.match ? step.match : {};
  const kind = String(m.kind || 'any');
  if (m.when && !checkWhen(m.when, obs, onUnknown)) return null;
  const tryOps = (ops: string[]) => {
    for (const op of ops) {
      const fake: any = { op };
      for (const k of ['card', 'card_id', 'name_contains', 'text_contains']) {
        if (m[k] !== undefined) fake[k] = m[k];
      }
      const r = executeStep(fake, prompt, params, offers, obs);
      if (r && r.ok) return r;
    }
    return null;
  };
  if (kind === 'any') {
    if (prompt === 'select_idle') {
      return tryOps(['activate', 'summon', 'spsummon', 'set_spell', 'set_monster', 'reposition', 'battle', 'end']);
    }
    if (prompt === 'select_battle') return tryOps(['attack', 'activate', 'mp2', 'end_battle']);
    return null;
  }
  const op = opponentKindToOp(kind, prompt);
  if (!op) return null;
  return tryOps([op]);
}

function resolveAnnounceCode(step: any, cardDb: CardDatabase): number | null {
  if (step && step.card_id !== undefined && step.card_id !== null) {
    const n = Number(step.card_id);
    return Number.isFinite(n) ? n : null;
  }
  if (step && typeof step.card === 'string' && step.card !== 'any') {
    const info = cardDb.findByName(step.card);
    return info ? info.id : null;
  }
  return null;
}

interface BranchContext {
  input: DryrunInput;
  infra: DryrunInfra;
  indexInfo: StepIndexInfo;
  viewPlayer: 0 | 1;
  spec: { kind: 'baseline' | 'hypothesis'; hypothesis?: Hypothesis };
  initialPendingRaw: any;
}

export async function simulateBranch(ctx: BranchContext): Promise<BranchResult> {
  const { input, infra, indexInfo, viewPlayer, spec } = ctx;
  const t0 = Date.now();
  const warnings: Issue[] = [];
  const errors: Issue[] = [];
  const trace: TraceEvent[] = [];
  // 2026-12-31 default decision chain (flow-internal mechanical defaults):
  // ordered optional host-default overrides + default point events.  Both
  // may be supplied by the host candidate resolver, which validates each
  // suggested choice through this same dryrun.
  const _opts: any = (input.options || {}) as any;
  const trackDefaults = _opts.track_defaults === true || Array.isArray(_opts.default_overrides);
  const defaultOverrides: any[] = Array.isArray(_opts.default_overrides)
    ? (_opts.default_overrides as any[]).filter((x) => x && typeof x === 'object') : [];
  const defaultEvents: DefaultEvent[] = [];
  let defaultIndex = 0;
  type RecentDecision = { prompt?: string; label?: string };
  const recentDecisions: RecentDecision[] = Array.isArray(_opts.recent_decisions)
    ? (_opts.recent_decisions as any[]).filter((x) => x && typeof x === 'object')
      .map((x) => ({ prompt: x.prompt, label: x.label })).slice(-8) : [];
  const noteOurDecision = (prompt: string, offers: any[], choice: string[]) => {
    // mirror manager._note_success_locked: recent_decisions label = the chosen
    // offers' labels joined with '; ' (pilot.choice_label).
    const labels = new Map<string, string>();
    for (const o of offers || []) {
      if (o && o.id !== undefined && o.id !== null) labels.set(String(o.id), String(o.label ?? ''));
    }
    const label = (choice || []).map((c) => (labels.has(String(c)) ? labels.get(String(c)) : String(c))).join('; ');
    recentDecisions.push({ prompt, label });
    while (recentDecisions.length > 8) recentDecisions.shift();
  };
  const nextDefaultOverride = () => {
    const idx = defaultIndex++;
    const ov = defaultOverrides.length > idx ? defaultOverrides[idx] : null;
    return { idx, ov: (ov && typeof ov === 'object') ? ov as any : null };
  };
  const recordDefaultEvent = (ev: {
    index: number; prompt: string; kind: string; offers: any[]; params: any;
    observation: DryrunObs; mechanicalChoice: string[]; override: any | null;
  }) => {
    if (!trackDefaults) return;
    const source = ev.override && ev.override.source === 'exp_default'
      && Array.isArray(ev.override.choice) ? 'exp_default' : 'mechanic';
    defaultEvents.push({
      index: ev.index, prompt: ev.prompt, kind: ev.kind,
      offers: ev.offers || [], params: ev.params || {},
      observation: ev.observation || {}, mechanical_choice: ev.mechanicalChoice || [],
      source,
      override: ev.override ? { source: ev.override.source, choice: ev.override.choice,
        script: ev.override.script, confidence: ev.override.confidence } : null,
      recent_decisions: recentDecisions.slice(),
    });
  };
  // 2026-12-31: optimistic unknown-information mode (agent dryrun).  Unknown
  // conditions count as true, declared cards are assumed present in the
  // opponent deck, and opponent unknown choices take a favourable default.
  // Every such assumption is listed in `assumptions`; it is never a proof.
  const optimistic = !!(input.options && (input.options as any).optimistic_unknown === true);
  const assumptions: Issue[] = [];
  /** 2026-12-31 assert: every evaluated checkpoint (pass / fail / optimistic). */
  const asserts: Array<Record<string, unknown>> = [];
  // 2026-12-31: unknown values the engine/flow consumed while resolving prompts.
  // They are classified AFTER the simulation: only values that a later flow op
  // or condition actually references become optimistic assumptions; forced
  // choices become deterministic notes and un-dependable unknowns notes.
  const notes: Issue[] = [];
  const pendingPremises: Array<{
    seq: number; anchorPath: string | null; forced: boolean;
    product: PremiseProduct; issue: Issue;
  }> = [];
  const flowRefs: FlowRefIndex = collectFlowRefs(input.flow);
  const stepState = new Map<number, { outcome: StepReport['outcome']; times: number }>();
  for (let i = 1; i <= indexInfo.count; i++) stepState.set(i, { outcome: 'not_reached', times: 0 });
  let traceSeq = 1;
  const pushTrace = (e: Omit<TraceEvent, 'seq'>) => {
    if (trace.length < MAX_TRACE) trace.push({ seq: traceSeq++, ...e } as TraceEvent);
  };

  const markStep = (step: FlowStep | null | undefined, outcome: StepReport['outcome']) => {
    const m = metaOf(indexInfo, step);
    if (!m || m.step == null) return null;
    const rec = stepState.get(m.step)!;
    if (outcome === 'executed') { rec.times += 1; rec.outcome = 'executed'; }
    else if (rec.outcome === 'not_reached' || rec.outcome === 'skipped') rec.outcome = outcome;
    return m;
  };
  // 2027-01-02: steps of an untaken conditional branch / skipped scope are
  // deliberately NOT executed on this path.  Mark them outcome=skipped (never
  // overwrite executed/failed) so the whole-flow verdict (all indexed steps
  // executed|skipped) judges only the taken path; baseline.steps then never
  // reports an untaken if/else branch as an unexecuted step of the flow.
  const markSkippedSteps = (steps: any[] | undefined) => {
    const todo: any[] = Array.isArray(steps) ? steps.slice() : [];
    while (todo.length) {
      const s: any = todo.pop();
      if (!s || typeof s !== 'object') continue;
      markStep(s, 'skipped');
      if (s.op === 'if') {
        if (Array.isArray(s.then)) todo.push(...s.then);
        if (Array.isArray(s.else)) todo.push(...s.else);
      } else if (s.op === 'while' || s.op === 'repeat' || s.op === 'scope') {
        if (Array.isArray(s.steps)) todo.push(...s.steps);
      } else if (s.op === 'branch') {
        for (const c of (Array.isArray(s.cases) ? s.cases : [])) {
          if (c && Array.isArray(c.steps)) todo.push(...c.steps);
        }
        if (Array.isArray(s.default)) todo.push(...s.default);
      } else if (s.op === 'phase') {
        if (Array.isArray(s.pre_steps)) todo.push(...s.pre_steps);
      }
    }
  };
  const onBranchSkip = (steps: FlowStep[], _reason: string) => {
    markSkippedSteps(steps as any[]);
  };

  const warnKeys = new Set<string>();
  const warnOnce = (code: string, message: string, extra?: Record<string, unknown>) => {
    const key = code + '|' + message + '|' + JSON.stringify(extra || {});
    if (warnKeys.has(key)) return;
    warnKeys.add(key);
    warnings.push({ step: null, path: null, code, message, ...(extra || {}) });
  };
  const assumptionKeys = new Set<string>();
  const noteOptimistic = (a: Issue) => {
    if (!a.kind) a.kind = 'optimistic';
    // Include the source step/path so the same condition key at two different
    // flow lines is reported twice (each with its own line provenance).
    const key = [a.type || '', a.key || '', a.card || '', a.prompt || '', a.choice || '',
      a.step == null ? '' : String(a.step), a.path || ''].join('|');
    if (assumptionKeys.has(key)) return;
    assumptionKeys.add(key);
    assumptions.push(a);
    warnOnce('optimistic_unknown_used',
      'unknown information was assumed optimistically (not deterministic); see assumptions', {});
  };
  const onUnknownCondition = (key: string, step?: FlowStep | null, pathHint?: string): boolean => {
    const m = metaOf(indexInfo, step || null);
    const _path = (m && m.path) || (step ? flowRefs.pathByStep.get(step as unknown as object) : null) || pathHint || null;
    const _op = step ? step.op : null;
    if (optimistic) {
      noteOptimistic({
        code: 'optimistic_unknown', type: 'unknown_condition', key,
        step: m ? m.step : null, path: _path,
        op: _op,
        kind: 'optimistic',
        dependency: dependencyInfo(true,
          [{ order: 0, path: _path || '', op: _op, field: 'when', key }], false,
          'the flow condition could not be determined from known/public information; optimistic mode treats it as true and the guarded flow path depends on it'),
        message: 'condition ' + key + ' is unknown; optimistically assumed TRUE (not a deterministic fact)',
      });
      return true;
    }
    warnOnce('condition_unknown', 'condition ' + key + ' is unknown in the restored state; treated as false (safe side)', {
      condition: key, step: m ? m.step : null, path: _path,
    });
    return false;
  };

  const idx = indexInfo;
  let duel: any = null;
  let wrapper: any = null;
  // m43: Emscripten adds process listeners per WASM instance; remove ours in finally.
  let capturedListeners: Array<[string, any]> = [];
  let finalObs: DryrunObs | null = null;
  let status = 'engine_limit';
  let finalError: Issue | null = null;
  let winner: number | null = null;
  let winReason: number | null = null;
  let triggered = false;
  let trigger: BranchResult['trigger'] = null;
  let underlyingStatus: string | undefined;

  const stats = {
    decisions: 0, processes: 0, opponent_chain_windows: 0, own_chain_windows: 0,
    forced_chain_assumed_first: 0, opponent_auto_defaults: 0, steps_executed: 0,
    auto_executed: 0, hypothesis_triggered: 0, opponent_steps_executed: 0,
    optimistic_assumptions: 0, deterministic_notes: 0, informational_notes: 0,
    asserts_passed: 0, asserts_failed: 0, asserts_optimistic: 0,
  };

  // 2027-01-01 phase anchor: trace one event per entered block head.
  const onPhaseAnchor = (step: FlowStep, o: DryrunObs, prompt?: string | null) => {
    const m = metaOf(indexInfo, step as any);
    (stats as any).phase_anchors = Number((stats as any).phase_anchors || 0) + 1;
    pushTrace({
      event: 'phase_anchor', step: m ? m.step : null, path: m ? m.path : null,
      op: 'phase', phase: String((step as any).phase || ''),
      owner: String((step as any).owner || 'you'),
      obs_phase: String((o as any)?.phase || ''),
      turn_player: String((o as any)?.turn_player || ''),
      prompt: prompt || undefined,
    } as any);
  };

  // 2026-12-31: source provenance for optimistic assumptions.  Unknown opponent
  // choices happen while resolving the step just executed (e.g. the announce /
  // activate that led to the prompt); remember that step so the assumption can
  // be shown against the right card and flow line.
  let lastStepMeta: { step: number | null; path: string; op?: string; product?: PremiseProduct } | null = null;
  // 2026-12-31: per-action resolution tracking (minimal-flow completeness).
  // `activate` and summon-type actions (summon / spsummon) each open their own
  // action record whose triggered effects + opponent response chain must
  // settle before the flow may end or the next sequential action may start.
  // An action is settled only when the engine returns to a free own decision
  // prompt (select_idle / select_battle) or the duel ends; ending at any
  // resolution prompt (or an opponent decision during the resolution) leaves
  // it unsettled and is reported per action.
  type ActionRec = {
    ordinal: number; op: string; step: number | null; path: string;
    settled: boolean; settle_prompt: string | null; unknownTypes: string[];
  };
  const actionRecords: ActionRec[] = [];
  const openActions: ActionRec[] = [];
  let finalPrompt: string | null = null;
  const pushUnknownToOpen = (type: string) => {
    for (const a of openActions) {
      if (type && !a.unknownTypes.includes(type)) a.unknownTypes.push(type);
    }
  };
  const markActionsSettled = (prompt: string) => {
    for (const a of openActions) { a.settled = true; a.settle_prompt = prompt; }
    openActions.length = 0;
  };

  const stepProduct = (step: any): PremiseProduct => {
    const p = emptyProduct();
    if (!step || typeof step !== 'object') return p;
    if (typeof step.card === 'string' && step.card && step.card !== 'any') addProductName(p, step.card);
    if (step.card_id !== undefined && step.card_id !== null) {
      const n = Number(step.card_id);
      addProductId(p, n);
      try { const nm = infra.cardDb.name(n); if (nm) addProductName(p, nm); } catch { /* ignore */ }
    }
    if (Array.isArray(step.names)) {
      for (const nm of step.names) {
        if (typeof nm === 'number' && Number.isFinite(nm)) addProductId(p, nm);
        else addProductName(p, nm);
      }
    }
    return p;
  };
  const mergeProduct = (dst: PremiseProduct, src?: PremiseProduct | null): PremiseProduct => {
    if (!src) return dst;
    for (const n of src.names) addProductName(dst, n);
    for (const i of src.ids) addProductId(dst, i);
    for (const c of src.contains) addProductContains(dst, c);
    return dst;
  };

  // 2026-12-31: a draw is a deterministic engine result (count feasibility comes
  // from the public deck count / deck order); its card identity becomes an
  // optimistic assumption ONLY when a later flow op/condition references it.
  // The deterministic note never includes a hidden card identity.
  const recordDraw = (player: unknown, cards: unknown) => {
    const list = Array.isArray(cards)
      ? (cards as unknown[]).map((c) => Number(c)).filter((n) => Number.isFinite(n) && n > 0) : [];
    if (!list.length) return;
    const side = (typeof player === 'number' && player === viewPlayer) ? 'you' : 'opponent';
    pushUnknownToOpen('drawn_card_identity');
    const _last = lastStepMeta;
    const _step = _last ? _last.step : null;
    const _path = _last ? _last.path : null;
    const _op = _last ? (_last.op || null) : null;
    notes.push({
      code: 'deterministic_draw', type: 'draw_resolved', kind: 'deterministic',
      player: side, count: list.length, step: _step, path: _path, op: _op,
      message: 'the real engine resolved a draw of ' + list.length + ' card(s) for ' + side +
        ' using the deck count/order (a deterministic engine result, not an assumption)',
    });
    for (const code of list) {
      let name = '';
      try { name = infra.cardDb.name(code) || ''; } catch { /* ignore */ }
      const product = emptyProduct();
      addProductId(product, code);
      if (name) addProductName(product, name);
      const issue: Issue = {
        code: 'optimistic_unknown', type: 'drawn_card_identity',
        card: name || ('#' + code), card_id: code,
        player: side, step: _step, path: _path, op: _op,
        message: 'a later flow step/condition depends on the identity of the card drawn by ' + side +
          '; the dryrun used the snapshot deck order (that identity is not known to the player)',
      };
      if (name) issue.card_name = name;
      pendingPremises.push({ seq: traceSeq, anchorPath: _path, forced: false, product, issue });
    }
  };

  const hypothesis = spec.kind === 'hypothesis' ? spec.hypothesis || null : null;
  const ourSteps0: number = 0;

  // m33 static confidence (practice-only option, default OFF).  Every opponent
  // decision window is enumerated for LEGAL responses (never: did it actually fire).
  const staticTracking = !!(input.options && (input.options as any).static_confidence === true);
  const staticWindows: StaticWindow[] = [];
  let staticUnknownHand = 0;
  let staticHandKnown = false;
  const noteStaticUnknownHand = (o: DryrunObs | null | undefined) => {
    if (!staticTracking || staticHandKnown) return;
    const hc = o && o.opponent ? (o.opponent as any).hand_count : undefined;
    const n = (typeof hc === 'number' && Number.isFinite(hc)) ? hc : 1;
    if (n > staticUnknownHand) staticUnknownHand = n;
  };

  try {
    // m45: serialized capture window (process.on is process-global).
    await withProcessOnCapture(async () => {
      duel = await createOcgcoreDuelFromSnapshot(input.snapshot);
    }, capturedListeners);
    wrapper = duel.ocgcoreWrapper;
    wrapper.setScriptReader(infra.scriptReader);
    wrapper.setCardReader(infra.cardReader);
    wrapper.setMessageHandler(() => { /* messages come from duel.process() */ });

    let pending = ctx.initialPendingRaw.playerView(viewPlayer);
    // Raw pending message (un-redacted) is needed to build the opponent's own
    // prompt view when the flow drives an opponent action in a scope.
    let pendingRaw: any = ctx.initialPendingRaw;
    const turnState: TurnState = {
      phase: phaseNameOf(input.context?.phase),
      turnPlayer: input.context?.turn_player,
      turn: input.context?.turn,
    };
    if (turnState.phase === undefined) {
      warnOnce('context_phase_missing', 'duel_context.phase missing: phase_in conditions are unknown (treated as false)');
    }
    if (turnState.turnPlayer === undefined) {
      warnOnce('context_turn_player_missing', 'duel_context.turn_player missing: turn_player condition is unknown (treated as false)');
    }

    const flowState: FlowState = newFlowState(input.flow);
    // 2026-12-31: a flow may start at a resolution prompt (e.g. the LLM is
    // continuing an interrupted resolution after a legal unknown cut/replan).
    // The action that opened this resolution started before the snapshot, so
    // seed an in-progress action; otherwise a continuation flow that stops at
    // another resolution prompt would never be reported as pending.
    try {
      const _initialPrompt = promptOfMessage(ctx.initialPendingRaw);
      if (_initialPrompt && RESOLUTION_PROMPTS.includes(_initialPrompt)) {
        const _first = indexInfo.byOrdinal[1] || null;
        // An action that started before the snapshot is the first action the
        // continuation flow touches (ordinal 1); its error location moves to
        // the step that answers its resolution prompts.
        const _seed = {
          ordinal: 1, op: 'in_progress',
          step: _first ? 1 : null,
          path: _first ? _first.path : '',
          settled: false, settle_prompt: null, unknownTypes: [] as string[],
        };
        actionRecords.push(_seed); openActions.push(_seed);
      }
    } catch { /* ignore */ }
    const maxDecisions = input.options?.max_decisions ?? 200;
    const maxStepExecutions = input.options?.max_step_executions ?? 2000;
    const maxProcesses = input.options?.max_processes ?? 5000;

    let ourSteps = ourSteps0;
    let autoCount = 0;
    let oppWindows = 0;
    let ownWindows = 0;
    let processes = 0;
    let stopped = false;

    const obsNow = (): DryrunObs => {
      try {
        const info = duel.queryFieldInfo();
        return buildObs(info && info.field, viewPlayer, turnState, { duel, cardDb: infra.cardDb });
      } catch (e) {
        warnOnce('field_info_failed', 'queryFieldInfo failed: ' + safeMessage(e));
        return {};
      }
    };

    // Initial observations / start-when check.
    let obs = obsNow();
    finalObs = obs;
    // 2026-12-31 assert: `at:"flow_start"` / *_delta values compare against the
    // observation at the snapshot decision point (flow start).
    flowState.assert_baseline = captureAssertBaseline(obs);
    if (staticTracking) {
      try {
        const hc0 = Number(((obs as any).opponent || {}).hand_count) || 0;
        staticHandKnown = probeKnownOpponentHand(duel, viewPlayer, hc0);
      } catch { staticHandKnown = false; }
    }
    noteStaticUnknownHand(obs);
    if (input.flow.when && !checkWhen(input.flow.when, obs, (k) => onUnknownCondition(k, null, 'when'))) {
      warnOnce('start_when_false', 'flow.when does not hold at the snapshot decision point', { step: null });
    }

    // ---- engine stepping ----------------------------------------------------
    type Outcome =
      | { kind: 'next'; pending: any }
      | { kind: 'ended' }
      | { kind: 'retry' }
      | { kind: 'stuck' };

    const setResponseAndProcess = (response: Uint8Array | number): Outcome => {
      duel.setResponse(response);
      let sawResponse = false;
      let aRetry = false;
      let aEnded = false;
      let nextPending: any = null;
      for (let k = 0; k < 400; k++) {
        processes += 1;
        stats.processes = processes;
        if (processes > maxProcesses) return { kind: 'stuck' };
        const r = duel.process();
        let msgs: any[] | undefined = r.messages;
        if (!msgs && r.raw && r.raw.length) {
          try { msgs = YGOProMessages.getInstancesFromPayload(r.raw); } catch { msgs = undefined; }
        }
        if (msgs && msgs.length) {
          for (const m of msgs) {
            applyMessageToTurnState(turnState, m);
            const nm = m && m.constructor ? m.constructor.name : '';
            if (nm === 'YGOProMsgWin') {
              if (typeof m.player === 'number' && (m.player === 0 || m.player === 1)) winner = m.player;
              if (typeof m.type === 'number') winReason = m.type;
            }
            if (nm === 'YGOProMsgDraw') recordDraw((m as any).player, (m as any).cards);
            if (m instanceof YGOProMsgRetry) { aRetry = true; }
            if (m instanceof YGOProMsgResponseBase) {
              nextPending = m;
            }
          }
        }
        if (aRetry) return { kind: 'retry' };
        if (nextPending) {
          pendingRaw = nextPending;
          return { kind: 'next', pending: nextPending.playerView(viewPlayer) };
        }
        if (r.status === 2) { aEnded = true; break; }
        if (!msgs || msgs.length === 0) {
          // same shape as the worker's advance(): keep calling process()
          // until a response request or a status marker appears.
          if (r.raw && r.raw.length === 0 && k > 50) break;
        }
      }
      if (aEnded) return { kind: 'ended' };
      return { kind: 'stuck' };
    };

    const finishWith = (st: string, issue?: Issue | null) => {
      status = st;
      if (issue) {
        finalError = issue;
        errors.push(issue);
      }
      stopped = true;
    };

    // ---- chain helpers -----------------------------------------------------
    const forcedChainIndex = (p: any): number => {
      const chains = Array.isArray(p.chains) ? p.chains : [];
      let i = chains.findIndex((c: any) => c && (c.forced === 1 || c.forced === true));
      if (i < 0) i = 0;
      return i;
    };

    const passChainResponse = (p: any, side: 'opponent' | 'own'): Uint8Array => {
      const chains = Array.isArray(p.chains) ? p.chains : [];
      const anyForced = chains.some((c: any) => c && (c.forced === 1 || c.forced === true));
      if (!anyForced) return p.prepareResponse(null);
      const i = forcedChainIndex(p);
      stats.forced_chain_assumed_first += 1;
      warnOnce('forced_chain_assumed_first',
        'select_chain has mandatory effects; dry-run assumes the first forced offer (index ' + i + ') for the ' + side + ' player', {
          chain_index: i, code: chains[i] ? chains[i].code : null,
        });
      return p.prepareResponse({ index: i, [Symbol.for('__none')]: undefined } as any) as any;
    };

    const encodeChainIndex = (p: any, i: number): Uint8Array => {
      // use IndexResponse from ygopro-msg-encode via offers module's helper
      return encodeChainChoice(p, i);
    };

    // ---- main decision loop ------------------------------------------------
    // 2027-01-01: previous decision's observation (for opp phase_enter anchors).
    let prevObs: DryrunObs | null = null;
    for (let decision = 0; decision < maxDecisions && !stopped; decision++) {
      stats.decisions = decision + 1;
      const prompt = promptOfMessage(pending);
      // Any action still open when the engine sits at a free decision prompt
      // (either player's select_idle/select_battle) has fully settled: its
      // chain was cleared and all trigger/response prompts were drained.
      if (SETTLE_PROMPTS.includes(prompt)) markActionsSettled(prompt);
      let responder = -1;
      try { responder = pending.responsePlayer(); } catch { responder = -1; }
      obs = obsNow();
      finalObs = obs;
      noteStaticUnknownHand(obs);

      if (responder !== viewPlayer) {
        // 2027-01-01 opp phase anchor: drive the opponent into the target phase
        // (e.g. Main1 -> Battle) so the phase_enter anchor can be verified by
        // the real engine.  No flow step of ours executes here.
        try {
          // Neutral peek: opponent prompts never anchor a phase block (only
          // our decisions do, mirroring the live controller's observations).
          const _phNext = peek(flowState, obs,
            { onUnknownCondition, prompt: '__opponent_branch__', previousObs: obs, onBranchSkip });
          if (_phNext && _phNext.op === 'phase'
              && String((_phNext as any).owner || 'you') === 'opponent'
              && String((obs as any).turn_player || '') === 'opponent'
              && (prompt === 'select_idle' || prompt === 'select_battle')) {
            const _target = String((_phNext as any).phase || '');
            const _driveOp = (_target === 'Battle' && prompt === 'select_idle') ? 'battle'
              : (_target === 'Main2' && prompt === 'select_battle') ? 'mp2'
              : (_target === 'End' && prompt === 'select_battle') ? 'end_battle'
              : (_target === 'End' && prompt === 'select_idle') ? 'end'
              : null;
            if (_driveOp) {
              const oppMsg = pendingRaw ? pendingRaw.playerView(1 - viewPlayer) : null;
              const pvOpp = oppMsg ? buildPromptView(oppMsg, infra.cardDb, 1 - viewPlayer) : null;
              const rr = pvOpp ? executeStep({ op: _driveOp } as any, prompt,
                pvOpp.params, pvOpp.offers, obs) : null;
              if (rr && rr.ok) {
                const _resp = encodeChoice(oppMsg, prompt, pvOpp.offers, rr.choice || []);
                stats.opponent_steps_executed = (stats.opponent_steps_executed || 0) + 1;
                pushTrace({ event: 'opponent', op: 'phase_drive', prompt,
                  choice: rr.choice, detail: 'drive opponent into ' + _target + ' (' + _driveOp + ')' });
                const out = setResponseAndProcess(_resp);
                if (out.kind === 'ended') { finishWith('duel_end'); break; }
                if (out.kind === 'retry') {
                  finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected the opponent phase-drive response', step: null, prompt });
                  break;
                }
                if (out.kind === 'stuck') {
                  finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after the opponent phase-drive response', step: null, prompt });
                  break;
                }
                pending = out.pending;
                continue;
              }
            }
          }
        } catch (e) {
          warnOnce('opponent_phase_drive_error', 'opponent phase drive failed: ' + safeMessage(e), {});
        }
        // 2026-12-31: a flow `scope` whose first step is an `opponent`
        // statement.  The real engine drives the opponent through its legal
        // offers; if the matched action is not legal here, the scope's
        // on_mismatch rule applies (skip whole scope by default).
        try {
          const _oppNext = peek(flowState, obs,
            { onUnknownCondition, prompt: '__opponent_branch__', previousObs: obs, onBranchSkip });
          if (_oppNext && _oppNext.op === 'opponent') {
            const _m = (_oppNext as any).match || {};
            const _kind = String(_m.kind || 'any');
            let _matched = false;
            let _response: Uint8Array | null = null;
            let _choiceIds: string[] = [];
            let _detail = '';
            const _whenOk = !_m.when || checkWhen(_m.when, obs, (k) => onUnknownCondition(k, _oppNext as any));
            // Intermediate opponent chain/resolution windows are not the
            // expected action prompt: let the normal auto/pass handling run and
            // keep the scope pending.  A mismatch is only decided at the
            // relevant opponent action prompt (or when the chain chance passed).
            let _attempt = false;
            let _mismatchOnFail = false;
            if (prompt === 'select_chain') {
              if (_kind === 'activate' || _kind === 'chain' || _kind === 'any') {
                _attempt = true;
                _mismatchOnFail = _kind !== 'any';
              }
            } else if (prompt === 'select_idle' || prompt === 'select_battle') {
              _attempt = true;
              _mismatchOnFail = true;
              if (_kind === 'chain') _attempt = false;
            }
            if (_whenOk && _attempt && prompt === 'select_chain') {
              if (_kind === 'activate' || _kind === 'chain' || _kind === 'any') {
                const chains = Array.isArray(pending.chains) ? pending.chains : [];
                let idx = -1;
                for (let i = 0; i < chains.length; i++) {
                  if (opponentChainMatches(_m, chains[i], infra.cardDb)) { idx = i; break; }
                }
                if (_kind === 'any' && idx < 0 && chains.length) idx = 0;
                if (idx >= 0) {
                  _matched = true;
                  _choiceIds = ['chain:' + idx];
                  _detail = 'opponent chain ' + infra.cardDb.name(chains[idx].code);
                  _response = encodeChainIndex(pending, idx);
                }
              }
            } else if (_whenOk && _attempt && prompt !== 'select_chain') {
              const oppMsg = pendingRaw ? pendingRaw.playerView(1 - viewPlayer) : null;
              const pvOpp = oppMsg ? buildPromptView(oppMsg, infra.cardDb, 1 - viewPlayer) : null;
              if (pvOpp) {
                const rr = executeOpponentStep(_oppNext, prompt, pvOpp.params, pvOpp.offers, obs, onUnknownCondition);
                if (rr && rr.ok) {
                  _matched = true;
                  _choiceIds = rr.choice || [];
                  _detail = rr.detail || '';
                  _response = encodeChoice(oppMsg, prompt, pvOpp.offers, _choiceIds);
                }
              }
            }
            if (_matched && _response) {
              flowAdvance(flowState);
              const meta = metaOf(indexInfo, _oppNext);
              if (meta) markStep(_oppNext, 'executed');
              stats.opponent_steps_executed = (stats.opponent_steps_executed || 0) + 1;
              pushTrace({ event: 'opponent', step: meta ? meta.step : null,
                          path: meta ? meta.path : null, op: 'opponent', prompt,
                          choice: _choiceIds, detail: _detail });
              const out = setResponseAndProcess(_response);
              if (out.kind === 'ended') { finishWith('duel_end'); break; }
              if (out.kind === 'retry') {
                finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry',
                  message: 'engine rejected the opponent scope response', step: null }); break;
              }
              if (out.kind === 'stuck') {
                finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck',
                  message: 'engine did not settle after the opponent scope response', step: null }); break;
              }
              pending = out.pending;
              continue;
            }
            if (_mismatchOnFail) {
              const scope = currentScope(flowState);
              const mm = String((scope && (scope as any).on_mismatch) || 'skip');
              const meta = metaOf(indexInfo, _oppNext);
              if (mm === 'interrupt') {
                finishWith('flow_interrupted', {
                  step: meta ? meta.step : null, path: meta ? meta.path : null,
                  code: 'opponent_scope_not_matched', reason: 'opponent_scope_not_matched',
                  message: 'opponent action did not match match.kind=' + _kind, prompt,
                });
                break;
              }
              skipCurrentScope(flowState);
              if (meta) markStep(_oppNext, 'skipped');
              // 2027-01-02: the whole skipped scope is deliberately not run;
              // every remaining step of it is skipped (executed steps stay
              // executed), so a legally skipped opponent scope is not reported
              // as an unexecuted step of the flow.
              try { markSkippedSteps(((scope as any)?.steps || []) as any[]); } catch { /* ignore */ }
              pushTrace({ event: 'scope_skipped', step: meta ? meta.step : null,
                          path: meta ? meta.path : null, reason: 'opponent_scope_not_matched', prompt });
            }
          }
        } catch (e) {
          warnOnce('opponent_scope_error', 'opponent scope matching failed: ' + safeMessage(e));
        }
        if (staticTracking) {
          const pvStatic = prompt === 'select_chain' ? null
            : buildPromptView(pending, infra.cardDb, viewPlayer, true);
          const cls = classifyOpponentWindow(pending, prompt, pvStatic, infra.cardDb);
          staticWindows.push({
            window: staticWindows.length + 1, side: 'opponent', prompt,
            legal: cls.legal, cards: cls.cards, forced: cls.forced, reason: cls.reason,
          });
        }
        if (prompt === 'select_chain') {
          oppWindows += 1;
          stats.opponent_chain_windows = oppWindows;
          let usedHypothesis = false;

          if (hypothesis && !triggered) {
            const at = hypothesis.at || {};
            const timeOk =
              (at.window === undefined || oppWindows >= at.window) &&
              (at.after_step === undefined || ourSteps >= at.after_step);
            if (timeOk && hypothesis.action && hypothesis.action.kind === 'activate') {
              const chains = Array.isArray(pending.chains) ? pending.chains : [];
              const matches = chains
                .map((c: any, i: number) => ({ c, i }))
                .filter(({ c, i }: any) => {
                  const a = hypothesis.action;
                  if (a.index !== undefined && a.index !== null && a.index !== i) return false;
                  if (a.card_id !== undefined && a.card_id !== null && c.code !== a.card_id) return false;
                  if (a.desc !== undefined && a.desc !== null && c.desc !== a.desc) return false;
                  if (a.card || a.name_contains) {
                    const nm = infra.cardDb.name(c.code);
                    if (a.card && nm !== a.card && !nm.toLowerCase().includes(String(a.card).toLowerCase())) return false;
                    if (a.name_contains && !nm.includes(a.name_contains)) return false;
                  }
                  return true;
                });
              if (matches.length) {
                const mi = matches[0].i;
                const mc = chains[mi];
                triggered = true;
                usedHypothesis = true;
                stats.hypothesis_triggered = 1;
                trigger = {
                  window: oppWindows, after_step: ourSteps, chain_index: mi,
                  code: mc.code, name: infra.cardDb.name(mc.code), desc: mc.desc,
                };
                pushTrace({ event: 'hypothesis_trigger', window: oppWindows, after_step: ourSteps, chain_index: mi, code: mc.code, name: trigger.name });
                warnings.push({
                  step: null, path: null, code: 'hypothesis_triggered',
                  message: 'hypothesis ' + hypothesis.id + ' triggered at opponent chain window ' + oppWindows,
                });
                const out = setResponseAndProcess(encodeChainIndex(pending, mi));
                if (out.kind === 'ended') { finishWith('duel_end'); break; }
                if (out.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected the hypothesis chain response', step: null }); break; }
                if (out.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after hypothesis response', step: null }); break; }
                pending = out.pending;
                continue;
              } else if (hypothesis.at && (hypothesis.at.window !== undefined || hypothesis.at.after_step !== undefined)) {
                // The time was specified and reached, but the card is not a legal chain offer.
                const avail = chains.map((c: any, i: number) => ({ index: i, code: c.code, name: infra.cardDb.name(c.code), desc: c.desc, forced: !!c.forced }));
                finishWith('hypothesis_not_applicable', {
                  step: null, path: null, code: 'hypothesis_not_applicable', reason: 'hypothesis_not_applicable',
                  message: 'hypothesis ' + hypothesis.id + ' card is not among the legal opponent chain offers at window ' + oppWindows,
                  hypothesis_id: hypothesis.id, window: oppWindows, available: avail,
                });
                break;
              }
            } else if (timeOk && hypothesis.action && hypothesis.action.kind === 'pass') {
              triggered = true;
              stats.hypothesis_triggered = 1;
              trigger = { window: oppWindows, after_step: ourSteps, chain_index: -1 };
              pushTrace({ event: 'hypothesis_trigger', window: oppWindows, after_step: ourSteps, decision: 'pass' });
            }
          }

          if (!usedHypothesis) {
            const chains = Array.isArray(pending.chains) ? pending.chains : [];
            const anyForced = chains.some((c: any) => c && (c.forced === 1 || c.forced === true));
            let resp: Uint8Array;
            if (anyForced) {
              const i = forcedChainIndex(pending);
              stats.forced_chain_assumed_first += 1;
              warnOnce('forced_chain_assumed_first',
                'select_chain has mandatory effects; dry-run assumes the first forced offer (index ' + i + ') for the opponent', { chain_index: i });
              resp = encodeChainIndex(pending, i);
              pushTrace({ event: 'chain', side: 'opponent', decision: 'forced_first', chain_index: i, prompt });
            } else {
              resp = pending.prepareResponse(null);
              pushTrace({ event: 'chain', side: 'opponent', decision: 'pass', prompt });
            }
            const out = setResponseAndProcess(resp);
            if (out.kind === 'ended') { finishWith('duel_end'); break; }
            if (out.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected a pass chain response', step: null }); break; }
            if (out.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after chain response', step: null }); break; }
            pending = out.pending;
            continue;
          }
        }

        if (AUTO_PROMPTS.includes(prompt)) {
          // Passive-opponent default for choice prompts caused by our effects.
          const pv = buildPromptView(pending, infra.cardDb, viewPlayer);
          if (pv) {
            let ids: string[] = [];
            if (prompt === 'select_card') {
              const mn = Number(pv.params.min) || 0;
              const cancelable = !!pv.params.cancelable;
              const n = mn === 0 && cancelable ? 0 : mn;
              ids = pv.offers.filter((o) => o.kind === 'card').slice(0, n).map((o) => o.id);
            } else if (prompt === 'select_option') {
              ids = pv.offers.length ? [pv.offers[0].id] : [];
            } else if (prompt === 'select_effect_yn' || prompt === 'select_yesno') {
              // optimistic unknown choice: apply the effect (yes) instead of
              // the old passive 'no' when the unknown choice could help us.
              if (optimistic && pv.offers.some((o) => o.id === 'yes')) ids = ['yes'];
              else ids = [pv.offers[0] ? pv.offers[0].id : 'no'];
            } else if (prompt === 'select_position') {
              ids = pv.offers.length ? [pv.offers[0].id] : [];
            }
            pushUnknownToOpen('opponent_unknown_choice');
            if (optimistic) {
              // 2026-12-31: do NOT record this as an assumption yet.  The
              // choice is classified after the run: forced by the engine =>
              // deterministic; referenced by a later flow op/condition =>
              // optimistic; otherwise informational.
              const _last = lastStepMeta;
              const _lastProduct = _last && _last.product ? _last.product : null;
              let _product = emptyProduct();
              if (prompt === 'select_card') {
                _product = productFromCards(pv.offers.filter((o: any) => o && o.kind === 'card'));
                if (!_product.names.length && !_product.ids.length) mergeProduct(_product, _lastProduct);
              } else if (prompt === 'select_effect_yn') {
                _product = productFromCards([pv.params && pv.params.card].filter(Boolean));
                mergeProduct(_product, _lastProduct);
              } else if (prompt === 'select_position') {
                _product = productFromCards([{ id: pv.params && pv.params.card_id, name: pv.params && pv.params.card_name }]);
                mergeProduct(_product, _lastProduct);
              } else if (prompt === 'select_option') {
                for (const o of (pv.offers || [])) {
                  const _id = Number(o && o.id);
                  if (Number.isFinite(_id) && _id > 0) {
                    addProductId(_product, _id);
                    try { const nm = infra.cardDb.name(_id); if (nm) addProductName(_product, nm); } catch { /* ignore */ }
                  }
                }
                mergeProduct(_product, _lastProduct);
              } else {
                mergeProduct(_product, _lastProduct);
              }
              pendingPremises.push({
                seq: traceSeq,
                anchorPath: _last ? _last.path : null,
                forced: choiceIsForced(prompt, pv.params, pv.offers, ids),
                product: _product,
                issue: {
                  code: 'optimistic_unknown', type: 'opponent_unknown_choice',
                  prompt, choice: ids.join(','),
                  step: _last ? _last.step : null, path: _last ? _last.path : null,
                  op: _last ? (_last.op || null) : null,
                  message: 'opponent ' + prompt + ' choice: ' +
                    (ids.join(',') || '(none)') + ' (classified after the run; see assumptions/notes)',
                },
              });
            }
            try {
              const resp = encodeChoice(pending, prompt, pv.offers, ids);
              stats.opponent_auto_defaults += 1;
              warnOnce('opponent_auto_default',
                'opponent ' + prompt + ' prompt answered by the dryrun default (counter ' + stats.opponent_auto_defaults + '; classification in assumptions/notes)', { prompt });
              pushTrace({ event: 'opponent_auto', prompt, choice: ids });
              const out = setResponseAndProcess(resp);
              if (out.kind === 'ended') { finishWith('duel_end'); break; }
              if (out.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected opponent auto response', step: null }); break; }
              if (out.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after opponent auto response', step: null }); break; }
              pending = out.pending;
              continue;
            } catch (e) {
              finishWith('flow_interrupted', { code: 'opponent_auto_failed', reason: 'opponent_auto_failed', message: safeMessage(e), step: null });
              break;
            }
          }
        }

        // An opponent's own idle/battle/choice prompt: our plan cannot continue.
        status = 'opponent_decision';
        pushTrace({ event: 'stop', reason: 'opponent_decision', prompt });
        stopped = true;
        break;
      }

      // ---------------- our response window ---------------------------------
      // 2027-01-01 phase anchor parity with runtime: the previous observation a
      // phase_enter diff compares against is the previous OUR decision (the
      // live controller only observes its own prompts), never an opponent
      // prompt handled inside the dryrun.
      const previousObs = prevObs;
      prevObs = obs;
      if (prompt === 'select_chain') {
        ownWindows += 1;
        stats.own_chain_windows = ownWindows;
        const chains = Array.isArray(pending.chains) ? pending.chains : [];
        const anyForced = chains.some((c: any) => c && (c.forced === 1 || c.forced === true));
        // 2026-12-31 runtime alignment: the manager executes a flow step/auto
        // that targets a chain offer (e.g. [activate 交闪, activate 连刀] self
        // chain), then the flow's declared phase_policy/response plan, and only
        // then falls back to the mechanic pass / forced-first.  Dryrun used to
        // pass every own window, so its "proof" diverged from the runtime for
        // self-chain flows.  Same precedence as endgame.ts and the runtime here.
        // 2027-01-02 runtime label parity (WindBot ExternalPilot.TrySelectChain):
        // the chain offer label carries the card label, desc, the forced marker
        // and the DESC-SEGMENTED effect text.  Authors may therefore match an
        // effect with desc_contains/text_contains identically in dryrun and at
        // runtime; previously only the runtime label had the effect text.
        const chainOffers: any[] = chains.map((c: any, i: number) => {
          const forced = !!(c && (c.forced === 1 || c.forced === true));
          const card: any = {
            known: !!(c && c.code),
            id: c && c.code != null ? c.code : undefined,
            name: c && c.code ? infra.cardDb.name(c.code) : '',
            seq: c ? c.sequence : undefined,
            controller: c && c.controller === viewPlayer ? 'you' : 'opponent',
            location: c ? c.location : undefined,
          };
          const desc = c && c.desc != null ? c.desc : '';
          return {
            id: 'chain:' + i, kind: 'chain',
            card_id: c && c.code != null ? c.code : null,
            card,
            label: chainOfferLabel(i, card, desc, forced, infra.cardDb),
            desc: c ? c.desc : undefined,
            forced,
          };
        });
        if (!anyForced) chainOffers.push({ id: 'no', kind: 'no', label: '不连锁（放弃这次连锁机会）' });
        const chainParams: any = { any_forced: anyForced };
        let chainChoice: string[] | null = null;
        let chainVia = '';
        let explicitChainFailure: { step: any; detail: string; code?: string; reason?: string } | null = null;
        if (flowState) {
          try {
            let gate = false;
            const _nxt = peek(flowState, obs,
              { onUnknownCondition: (k, s) => onUnknownCondition(k, s, 'chain'),
                prompt, previousObs, onPhaseAnchor, onBranchSkip });
            const _endNext = !!(_nxt && (_nxt as any).op === 'end');
            const _explicitChain = !!(_nxt && ((_nxt as any).op === 'chain' || (_nxt as any).op === 'chain_pass'));
            if (_endNext) {
              // 2027-01-01 phase End / end split: `end` is a no-prompt turn-end
              // declaration.  Consume it (and any following no-prompt steps) on
              // the trial; a `done` result commits the flow state.  The current
              // End-phase chain window is still mechanically passed below.
              gate = true;
            } else if (_explicitChain) {
              // 2027-01-01 flow-only decisions (user ruling): an explicit
              // chain/chain_pass step applies to EVERY select_chain window of
              // ours, including the opponent's turn (handtrap / quick-effect
              // layers, active opp-phase anchors or plain opponent-response
              // flows).  Unwritten layers keep falling through to the
              // policy/mechanic pass below, so "written layers are played,
              // unwritten layers auto-pass" holds in dryrun and runtime alike.
              gate = true;
            } else if ((flowState as any).unselect_plan) {
              // 2027-01-01 r12 follow-up: after the last select_unselect_card
              // toggle the engine can jump straight to select_chain while the
              // select_card step is still on the stack (the completed toggle
              // plan is consumed via auto_done at a non-select_unselect prompt).
              // Let the trial below consume the plan and evaluate the following
              // explicit chain/chain_pass (or auto.select_chain) BEFORE the
              // mechanic pass.  If the post-plan step does not answer this
              // window the trial returns interrupt and gate falls through to
              // the policy / mechanic levels unchanged.
              gate = true;
            } else if (_nxt && stepTargetsPrompt(_nxt as any, 'select_chain')) {
              const r0: any = executeStep(_nxt as any, 'select_chain', chainParams, chainOffers, obs);
              gate = !!(r0 && r0.ok);
            }
            if (gate) {
              let trial: FlowState | null = null;
              try { trial = cloneFlowState(flowState); } catch { trial = null; }
              if (trial) {
                const fr: any = tryExecute(trial, 'select_chain', chainParams, chainOffers, obs,
                  { onUnknownCondition: (k, s) => onUnknownCondition(k, s, 'chain'),
                    previousObs, onPhaseAnchor, onBranchSkip });
                if (fr && (fr.kind === 'step' || fr.kind === 'auto')) {
                  Object.assign(flowState as any, trial);
                  if (fr && Array.isArray((fr as any).warnings)) {
                    const _wm = metaOf(indexInfo, _nxt as any);
                    for (const w of (fr as any).warnings) {
                      warnings.push({ ...w, step: _wm ? _wm.step : null, path: _wm ? _wm.path : null });
                    }
                  }
                  chainChoice = (fr.choice || []).map(String);
                  if (fr.kind === 'step') {
                    // The trial state is a JSON copy: metaOf/markStep/stepProduct
                    // are keyed by the ORIGINAL step object (indexInfo/_steps),
                    // so locate metadata from the pre-copy peek (_nxt), not fr.step.
                    // 2027-01-01 r12 follow-up: when a completed select_unselect
                    // plan was auto-consumed first, fr.step is the chain step
                    // AFTER the select_card step; bookkeeping must use that
                    // step, not the pre-plan peek (_nxt = select_card).
                    const _execStep: any = ((fr as any).step || _nxt) as any;
                    const m = metaOf(indexInfo, _execStep);
                    const _op = _execStep ? String((_execStep as any).op || '') : '';
                    if (_op && (isResolutionActionStep(_op)
                        || (_op === 'chain' && !!(fr as any).phase_anchored))) {
                      const _rec = {
                        ordinal: actionRecords.length + 1, op: _op,
                        step: m ? m.step : null, path: m ? (m.path || '') : '',
                        settled: false, settle_prompt: null, unknownTypes: [] as string[],
                      };
                      actionRecords.push(_rec); openActions.push(_rec);
                    }
                    lastStepMeta = m ? { step: m.step, path: m.path, op: _op, product: stepProduct(_execStep) } : null;
                    if (_execStep) markStep(_execStep, 'executed');
                    if (_nxt && _execStep !== _nxt) markStep(_nxt as any, 'executed');
                    ourSteps += 1; stats.steps_executed = ourSteps;
                    chainVia = 'flow';
                    pushTrace({ event: 'step', step: m ? m.step : null, path: m ? m.path : null,
                      op: _op, prompt: 'select_chain', choice: fr.choice, detail: fr.detail });
                  } else {
                    autoCount += 1; stats.auto_executed = autoCount;
                    chainVia = 'flow_auto';
                    pushTrace({ event: 'auto', auto: fr.auto || null, prompt: 'select_chain',
                      choice: fr.choice, detail: fr.detail });
                  }
                } else if (_explicitChain) {
                  // 2027-01-02 P1 (draw-chain audit §5): keep the root cause of
                  // the trial interrupt instead of collapsing every explicit
                  // chain failure into "no matching chain offer".  The typical
                  // case is a `phase X { chain ... }` pre-transition block when
                  // the engine is already in X: the chain offer exists, the
                  // pre_steps window is simply gone (phase_pre_window_missed).
                  const _frInterrupt = !!(fr && (fr as any).kind === 'interrupt');
                  const _frReason = _frInterrupt ? String((fr as any).reason || '') : '';
                  const _frDetail = _frInterrupt ? String((fr as any).detail || '') : '';
                  const _phaseMissed = _frReason === 'phase_pre_window_missed';
                  explicitChainFailure = {
                    step: _nxt,
                    code: _phaseMissed ? 'phase_pre_window_missed' : 'step_no_legal_mapping',
                    reason: _phaseMissed ? 'phase_pre_window_missed' : 'step_no_legal_mapping',
                    detail: _phaseMissed
                      ? (_frDetail ? _frDetail + ' ' : '') +
                        '阶段内请用平级 chain：写 `phase X` 换行 `chain 卡名 { ... }`；`phase X { chain ... }` 的花括号是转入 X 之前的连锁（pre_steps），当前已在 X 或已过 X 时窗口已错过。'
                      : (_frReason
                        ? 'no legal offer maps to this step: explicit chain step does not map this chain window (' + _frReason + ')'
                        : 'no legal offer maps to this step: explicit chain step does not map this chain window (no matching chain offer or any_forced blocks chain_pass)'),
                  };
                } else if (fr && fr.kind === 'done') {
                  Object.assign(flowState as any, trial);
                  if (_endNext) {
                    // `end` is a no-prompt declaration: mark it executed and
                    // record the turn-end step; the current chain window is
                    // still mechanically passed below.
                    try { markStep(_nxt as any, 'executed'); } catch { /* ignore */ }
                    const _em = metaOf(indexInfo, _nxt as any);
                    pushTrace({ event: 'step', step: _em ? _em.step : null,
                      path: _em ? _em.path : null, op: 'end', prompt, choice: [],
                      detail: 'turn end declared (end consumed)' });
                    ourSteps += 1; stats.steps_executed = ourSteps;
                    lastStepMeta = _em ? { step: _em.step, path: _em.path, op: 'end', product: null } : null;
                  }
                }
              }
            }
          } catch (e) {
            warnOnce('chain_flow_step_failed', 'flow chain step evaluation failed: ' + safeMessage(e));
          }
        }
        if (explicitChainFailure) {
          let mf: any = null;
          try { mf = metaOf(indexInfo, explicitChainFailure.step as any); } catch { mf = null; }
          const issue: Issue = {
            step: mf ? mf.step : null, path: mf ? mf.path : null,
            code: explicitChainFailure.code || 'step_no_legal_mapping',
            reason: explicitChainFailure.reason || 'step_no_legal_mapping',
            message: explicitChainFailure.detail, prompt,
            op: explicitChainFailure.step ? String((explicitChainFailure.step as any).op || '') : null,
          };
          try { markStep(explicitChainFailure.step as any, 'failed'); } catch { /* ignore */ }
          pushTrace({ event: 'interrupt', step: issue.step, path: issue.path,
            code: issue.code, detail: issue.message, prompt });
          finishWith('flow_interrupted', issue);
          break;
        }
        if (!chainChoice) {
          try {
            // 2027-01-01 compile/runtime parity (R4-2): the live runtime uses
            // the flow's own phase_policy when it declares one, otherwise the
            // session/deck-default effective phase plan.  Dryrun used to know
            // only the flow-level plan, so it could assume a pass where the
            // runtime auto-passed/responded differently (or vice versa).
            const _flowPP = (input.flow as any).phase_policy;
            const _ppPlan = (_flowPP && typeof _flowPP === 'object') ? _flowPP
              : ((_opts.session_phase_plan && typeof _opts.session_phase_plan === 'object')
                ? _opts.session_phase_plan : null);
            if (_ppPlan) {
              const pp = evaluatePhasePlan(_ppPlan, 'select_chain',
                chainParams, chainOffers, obs);
              if (pp && (pp.decision === 'respond' || pp.decision === 'pass')) {
                chainChoice = (pp.choice || []).map(String);
                chainVia = (_ppPlan === _flowPP) ? 'phase_policy' : 'session_phase_policy';
              }
            }
          } catch { /* ignore */ }
        }
        if (!chainChoice) {
          try {
            // Same parity rule for the response plan: flow.response when the
            // flow declares it, else the session/deck-default effective plan.
            // This is the exact source of the R4-2 first divergence: the
            // runtime deck response plan (own-combo) chained 旋风 at the first
            // select_chain window while the dryrun mechanic-passed, so compile
            // still had 旋风 in hand for a later set_spell step that the live
            // game could not offer (already in GY).
            const _flowRP = (input.flow as any).response;
            const _rpPlan = (_flowRP && typeof _flowRP === 'object') ? _flowRP
              : ((_opts.session_response_plan && typeof _opts.session_response_plan === 'object')
                ? _opts.session_response_plan : null);
            if (_rpPlan) {
              let _rpObs: any = obs;
              if (_opts.obs_chain_owners === true) {
                const _owners = chainOffers
                  .filter((o: any) => String(o.kind || '') === 'chain')
                  .map((o: any) => (o && o.card
                    && String((o.card as any).controller || '') === 'you') ? 'you' : 'opponent');
                _rpObs = { ...(obs as any), chain_owners: _owners };
              }
              const rp = evaluateResponsePlan(_rpPlan, 'select_chain',
                chainParams, chainOffers, _rpObs);
              if (rp && (rp.decision === 'respond' || rp.decision === 'pass')) {
                chainChoice = (rp.choice || []).map(String);
                chainVia = (_rpPlan === _flowRP) ? 'response_plan' : 'session_response_policy';
              }
            }
          } catch { /* ignore */ }
        }
        if (chainChoice && chainChoice.length && !chainOffers.some((o) => o.id === chainChoice![0])) {
          chainChoice = null; chainVia = '';
        }
        // 2026-12-31 default decision chain: an own select_chain window with no
        // flow step/auto and no policy/phase/response decision is the
        // flow-internal mechanical default point (non-forced pass / first
        // forced).  Experience default (override) > mechanical default: the
        // Python resolver writes occurrence-ordered overrides; a candidate only
        // gets here after it compiled against the real flow.
        if (!chainChoice) {
          const _def = nextDefaultOverride();
          const _forcedIdx = anyForced ? forcedChainIndex(pending) : -1;
          const _mechChoice = anyForced ? ['chain:' + _forcedIdx] : ['no'];
          const _ov = _def.ov;
          if (_ov && _ov.source === 'exp_default') {
            const _choice = Array.isArray(_ov.choice) ? (_ov.choice as any[]).map((x) => String(x)) : [];
            if (!_choice.length || String(_ov.prompt || '') !== 'select_chain'
                || !_choice.every((c) => chainOffers.some((o) => o.id === c))) {
              finishWith('flow_interrupted', {
                code: 'default_override_invalid', reason: 'default_override_invalid',
                message: 'default override is not a legal select_chain choice: ' + JSON.stringify(_choice),
                step: null,
              });
              break;
            }
            chainChoice = _choice; chainVia = 'exp_default';
          }
          recordDefaultEvent({ index: _def.idx, prompt: 'select_chain', kind: 'chain',
            offers: chainOffers, params: chainParams, observation: obs,
            mechanicalChoice: _mechChoice, override: _ov });
        }
        let resp: Uint8Array | null = null;
        if (chainChoice && chainChoice.length) {
          const _id = chainChoice[0];
          if (_id === 'no') {
            resp = pending.prepareResponse(null);
            pushTrace({ event: 'chain', side: 'own', decision: chainVia || 'pass', choice: chainChoice, prompt });
          } else {
            const _m = /^chain:(\d+)$/.exec(_id);
            if (_m) {
              resp = encodeChainIndex(pending, parseInt(_m[1], 10));
              pushTrace({ event: 'chain', side: 'own', decision: chainVia || 'respond', choice: chainChoice, prompt });
            } else {
              chainChoice = null; chainVia = '';
            }
          }
        }
        if (!resp) {
          if (anyForced) {
            const i = forcedChainIndex(pending);
            stats.forced_chain_assumed_first += 1;
            warnOnce('forced_chain_assumed_first',
              'select_chain has mandatory effects; dry-run assumes the first forced offer (index ' + i + ') for you', { chain_index: i });
            resp = encodeChainIndex(pending, i);
            pushTrace({ event: 'chain', side: 'own', decision: 'forced_first', chain_index: i, prompt });
          } else {
            resp = pending.prepareResponse(null);
            pushTrace({ event: 'chain', side: 'own', decision: 'pass', prompt });
          }
        }
        // remember our chain decision for the default-chain script context
        // (same recent_decisions label the manager records at runtime).
        {
          const _cid = (chainChoice && chainChoice.length) ? chainChoice.map(String)
            : (anyForced ? ['chain:' + forcedChainIndex(pending)] : ['no']);
          noteOurDecision('select_chain', chainOffers, _cid);
        }
        const out = setResponseAndProcess(resp);
        if (out.kind === 'ended') { finishWith('duel_end'); break; }
        if (out.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected our chain response', step: null }); break; }
        if (out.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after our chain response', step: null }); break; }
        pending = out.pending;
        continue;
      }

      let pv: any = null;
      if (prompt === 'announce_card') {
        // Dryrun-only declaration modeling.  The live controller never sees
        // announce_card (WindBot's own AI answers it); here the flow names the
        // card and optimistic mode assumes it exists in the opponent's deck.
        try {
          const _ann = peek(flowState, obs,
            { onUnknownCondition, prompt, previousObs, onPhaseAnchor, onBranchSkip });
          if (_ann && _ann.op === 'announce') {
            const _code = resolveAnnounceCode(_ann, infra.cardDb);
            if (_code) {
              if (optimistic) {
                const _am = metaOf(indexInfo, _ann as any);
                try {
                  const oppSeat = 1 - viewPlayer;
                  duel.newCard({
                    code: _code, owner: oppSeat, player: oppSeat,
                    location: OcgcoreScriptConstants.LOCATION_DECK, sequence: 0,
                    position: OcgcoreScriptConstants.POS_FACEDOWN_DEFENSE,
                  });
                  noteOptimistic({
                    code: 'optimistic_unknown', type: 'hidden_card_assumed',
                    key: 'opponent_deck:' + _code,
                    card: infra.cardDb.name(_code),
                    card_id: _code, card_name: infra.cardDb.name(_code),
                    step: _am ? _am.step : null, path: _am ? _am.path : null, op: 'announce',
                    kind: 'optimistic',
                    dependency: dependencyInfo(true,
                      [{ order: 0, path: _am ? _am.path : '', op: 'announce', field: 'announce',
                         names: [infra.cardDb.name(_code)], ids: [_code] }], false,
                      'the flow announce step declares this card; optimistic mode injects it into the opponent deck for this dryrun only'),
                    message: 'declared card ' + infra.cardDb.name(_code) +
                      ' is assumed present in the opponent deck (injected for this dryrun only; the real duel may differ)',
                  });
                } catch (e) {
                  warnOnce('optimistic_inject_failed',
                    'could not inject declared card into opponent deck: ' + safeMessage(e), { code: _code });
                }
              }
              const _name = infra.cardDb.name(_code);
              const _info = infra.cardDb.get(_code);
              pv = {
                prompt: 'announce_card', params: {},
                offers: [{
                  id: 'announce:' + _code, kind: 'card', label: _name, card_id: _code,
                  card: { known: true, id: _code, name: _name, types: _info ? typeNames(_info.type) : [] },
                }],
              };
            }
          }
        } catch (e) {
          warnOnce('announce_view_failed', 'announce prompt modeling failed: ' + safeMessage(e));
        }
      } else {
        let _placeExpanded = false;
        let _unselectExpanded = false;
        if (prompt === 'select_place') {
          try {
            // Inspect a copy so evaluating control nodes/conditions does not
            // mutate the live flow state before tryExecute runs.  When the
            // next step is an explicit place op the real offers are needed;
            // otherwise the mechanic default below stays in charge.
            let _copy: FlowState | null = null;
            try { _copy = cloneFlowState(flowState); } catch { _copy = null; }
            const _np = _copy ? peek(_copy, obs) : null;
            if (_np && (_np as any).op === 'place') _placeExpanded = true;
            // 2027-01-01 select_unselect_card one-shot plan: after the last
            // toggle the engine can jump straight to select_place while the
            // select_card step is still on the stack.  Let tryExecute consume
            // the completed plan and reach the following place step.
            if ((flowState as any).unselect_plan) _placeExpanded = true;
          } catch { _placeExpanded = false; }
        } else if (prompt === 'select_unselect_card') {
          // 2027-01-01: a select_card step answers this prompt via a one-shot
          // toggle plan; real offers are only built in expanded mode.  When the
          // next step is not select_card the mechanic default below stays in
          // charge (old behaviour).
          try {
            let _ucopy: FlowState | null = null;
            try { _ucopy = cloneFlowState(flowState); } catch { _ucopy = null; }
            const _unp = _ucopy ? peek(_ucopy, obs) : null;
            if (_unp && (_unp as any).op === 'select_card') _unselectExpanded = true;
          } catch { _unselectExpanded = false; }
        }
        pv = buildPromptView(pending, infra.cardDb, viewPlayer, _placeExpanded || _unselectExpanded);
      }
      if (!pv) {
        // Prompts WindBot's own AI handles without the controller (select_place
        // after a summon etc.): apply a deterministic legal default so the
        // simulation can reach the next flow-relevant decision.
        // 2026-12-31 default decision chain: select_place is a flow-internal
        // default point.  When the Python resolver wrote an experience-default
        // override for this occurrence it is substituted (validated against
        // the real place offers); otherwise the mechanic default stays.
        let _placeOverrideDone = false;
        if (prompt === 'select_place' && trackDefaults) {
          const _placePv = buildPromptView(pending, infra.cardDb, viewPlayer, true);
          const _offers = _placePv && Array.isArray(_placePv.offers) ? _placePv.offers : [];
          const _params = _placePv && _placePv.params ? _placePv.params : {};
          const _cnt = Math.max(1, Number(_params.count) || 1);
          const _mechChoice = _offers.slice(0, _cnt).map((o: any) => String(o.id));
          const _def = nextDefaultOverride();
          const _ov = _def.ov;
          if (_ov && _ov.source === 'exp_default') {
            const _choice = Array.isArray(_ov.choice) ? (_ov.choice as any[]).map((x) => String(x)) : [];
            const _okPop = _choice.length === _mechChoice.length
              && _choice.every((c) => _offers.some((o: any) => String(o.id) === c));
            if (!_okPop || String(_ov.prompt || '') !== 'select_place') {
              finishWith('flow_interrupted', {
                code: 'default_override_invalid', reason: 'default_override_invalid',
                message: 'default override is not a legal select_place choice: ' + JSON.stringify(_choice),
                step: null, prompt,
              });
              break;
            }
            let _defResp: Uint8Array | null = null;
            try {
              _defResp = encodeChoice(pending, 'select_place', _offers, _choice);
            } catch (e) {
              finishWith('flow_interrupted', {
                code: 'default_override_invalid', reason: 'default_override_invalid',
                message: 'default override encode failed: ' + safeMessage(e), step: null, prompt,
              });
              break;
            }
            recordDefaultEvent({ index: _def.idx, prompt, kind: 'place', offers: _offers,
              params: _params, observation: obs, mechanicalChoice: _mechChoice, override: _ov });
            pushTrace({ event: 'exp_default', prompt, source: 'exp_default', choice: _choice,
              script: _ov.script ?? null, confidence: _ov.confidence ?? null });
            noteOurDecision('select_place', _offers, _choice);
            const _mout = setResponseAndProcess(_defResp);
            if (_mout.kind === 'ended') { finishWith('duel_end'); break; }
            if (_mout.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected the default override response for ' + prompt, step: null, prompt }); break; }
            if (_mout.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after the default override response', step: null, prompt }); break; }
            pending = _mout.pending;
            _placeOverrideDone = true;
          } else {
            recordDefaultEvent({ index: _def.idx, prompt, kind: 'place', offers: _offers,
              params: _params, observation: obs, mechanicalChoice: _mechChoice, override: _ov });
          }
        }
        if (_placeOverrideDone) continue;
        const mresp = mechanicDefaultResponse(pending, prompt);
        if (mresp) {
          warnOnce('mechanic_auto_default',
            'non-controller prompt ' + prompt + ' answered with a deterministic WindBot-style default (not an optimistic assumption)', { prompt });
          pushTrace({ event: 'mechanic_auto', prompt });
          const mout = setResponseAndProcess(mresp);
          if (mout.kind === 'ended') { finishWith('duel_end'); break; }
          if (mout.kind === 'retry') { finishWith('flow_interrupted', { code: 'engine_retry', reason: 'engine_retry', message: 'engine rejected mechanic default response for ' + prompt, step: null }); break; }
          if (mout.kind === 'stuck') { finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after mechanic default response', step: null }); break; }
          pending = mout.pending;
          continue;
        }
        if (prompt === 'select_unselect_card') {
          // 2027-01-01 r12 follow-up (sky-12 x2): select_unselect_card is NOT
          // unmodeled anymore - one select_card step answers it via the toggle
          // plan.  This branch only happens when the next flow step is not a
          // select_card or the plan could not finish; report the real problem
          // (the in-flight action is not fully covered) with an actionable fix
          // instead of the stale 'not modeled by ygo-flow/1' text.
          const _lastOpen: any = openActions.length ? openActions[openActions.length - 1] : null;
          const _uStep = _lastOpen ? _lastOpen.step : (lastStepMeta ? lastStepMeta.step : null);
          const _uPath = _lastOpen ? _lastOpen.path : (lastStepMeta ? lastStepMeta.path : null);
          finishWith('flow_interrupted', {
            step: _uStep, path: _uPath || null, code: 'resolution_incomplete', reason: 'resolution_incomplete',
            op: _lastOpen ? _lastOpen.op : undefined,
            message: '真实引擎停在 select_unselect_card 结算提示，当前动作尚未结算完成：flow 下一步不是可回答它的 select_card 步骤。'
              + '请在当前动作的 effect{} 内补 select_card [目标卡...] count=N 步骤（合并回答，不新增 op；'
              + '运行时自动逐个 toggle（u:/us:）并在满足 min/max 后 finish）。',
            prompt,
          });
          break;
        }
        finishWith('flow_interrupted', {
          step: null, path: null, code: 'unsupported_prompt', reason: 'unsupported_prompt',
          message: 'engine prompt ' + prompt + ' is not modeled by ygo-flow/1 (flow cannot answer it)', prompt,
        });
        break;
      }

      if (!checkWhen(flowState.require, obs, (k) => onUnknownCondition(k, null, 'require'))) {
        finishWith('flow_interrupted', {
          step: null, path: null, code: 'require_changed', reason: 'require_changed',
          message: 'flow require condition no longer holds', prompt,
        });
        break;
      }

      const hooks: TryHooks = {
        prompt,
        previousObs,
        onPhaseAnchor,
        onBranchSkip,
        onSkip: (step, reason) => {
          const m = metaOf(indexInfo, step);
          markStep(step, 'skipped');
          pushTrace({ event: 'skip', step: m ? m.step : null, path: m ? m.path : null, op: step.op, reason, prompt });
        },
        onUnknownCondition,
        onAssert: (step, ev) => {
          const m = metaOf(indexInfo, step);
          const _path = m ? m.path : null;
          const _stepNo = m ? m.step : null;
          const base = {
            step: _stepNo, path: _path, op: 'assert',
            id: (step as any).id || null, label: ev.label,
            checks: ev.checks,
          };
          if (ev.status === 'pass') {
            markStep(step, 'executed');
            stats.asserts_passed += 1;
            asserts.push({ ...base, outcome: 'pass', message: ev.message });
            pushTrace({ event: 'assert', ...base, outcome: 'pass', message: ev.message });
            return 'pass';
          }
          if (ev.status === 'unknown' && optimistic) {
            // The assertion holds only under an optimistic assumption about
            // unknown information; record it as an optimistic premise.
            for (const c of ev.unknown) {
              noteOptimistic({
                code: 'optimistic_unknown', type: 'assert_unknown', kind: 'optimistic',
                key: 'assert:' + String((step as any).id || ev.label) + ':' + c.index + ':' + c.description,
                step: _stepNo, path: _path, op: 'assert',
                label: ev.label, check_index: c.index, description: c.description,
                expected: c.expected, actual: c.actual,
                dependency: dependencyInfo(true,
                  [{ order: 0, path: _path || '', op: 'assert', field: 'expect', key: c.description }], false,
                  'the assertion depends on information that is unknown in the dryrun; optimistic mode assumes it holds'),
                message: '断言「' + ev.label + '」的检查「' + c.description + '」所需信息未知；乐观模式按假定成立（仅推演，非确定）',
              });
            }
            markStep(step, 'executed');
            stats.asserts_optimistic += 1;
            asserts.push({ ...base, outcome: 'optimistic', message: ev.message });
            pushTrace({ event: 'assert', ...base, outcome: 'optimistic', message: ev.message });
            return 'pass';
          }
          stats.asserts_failed += 1;
          asserts.push({ ...base, outcome: 'fail', message: ev.message, failed: ev.failed });
          pushTrace({ event: 'assert', ...base, outcome: 'fail', message: ev.message });
          return 'fail';
        },
      };

      let res;
      try {
        res = tryExecute(flowState, pv.prompt, pv.params, pv.offers, obs, hooks);
      } catch (e) {
        finishWith('flow_interrupted', { code: 'flow_engine_error', reason: 'flow_engine_error', message: safeMessage(e), step: null });
        break;
      }

      // 2027-01-02 user ruling (parity with agent flow.py): an ACTIVE flow (or
      // an in-flight action settlement whose steps are exhausted) answers an
      // unwritten optional select_effect_yn with an explicit plan-driven no --
      // never the global mechanical default yes.  No active flow -> unchanged.
      if (pv.prompt === 'select_effect_yn' && planDeclinesEffectYn(pv.offers)) {
        const _auto = res && (res as any).kind === 'auto' ? String((res as any).auto || '') : '';
        if ((res as any).kind === 'done' && openActions.length > 0) {
          res = { kind: 'auto', choice: ['no'], auto: 'plan_effect_no',
            detail: 'active flow action settlement with no remaining step: unwritten optional select_effect_yn answered no (plan-driven)' } as any;
        } else if (_auto === 'mechanic_yes') {
          res = { kind: 'auto', choice: ['no'], auto: 'plan_effect_no',
            detail: 'active flow did not declare this optional effect: select_effect_yn answered no (plan-driven, not mechanic yes)' } as any;
        }
      }

      if (res.kind === 'step' && Array.isArray((res as any).warnings)) {
        const _wm = metaOf(indexInfo, res.step);
        for (const w of (res as any).warnings) {
          warnings.push({ ...w, step: _wm ? _wm.step : null, path: _wm ? _wm.path : null });
        }
      }

      if (res.kind === 'done') {
        status = 'flow_completed';
        finalPrompt = prompt;
        pushTrace({ event: 'stop', reason: 'flow_completed' });
        stopped = true;
        break;
      }

      if (res.kind === 'interrupt') {
        const m = metaOf(indexInfo, res.step);
        if (m) markStep(res.step, 'failed');
        const issue: Issue = {
          step: m ? m.step : null, path: m ? m.path : null,
          code: res.reason, reason: res.reason, message: res.detail, prompt,
          op: res.step ? res.step.op : null,
        };
        if (res.assert) {
          issue.assert = {
            label: res.assert.label, status: res.assert.status,
            checks: res.assert.checks, failed: res.assert.failed, unknown: res.assert.unknown,
          };
        }
        pushTrace({ event: 'interrupt', step: issue.step, path: issue.path, code: res.reason, detail: res.detail, prompt });
        finishWith('flow_interrupted', issue);
        break;
      }

      if (res.kind === 'wait') {
        // 2027-01-01 instant phase: the phase declaration is not reached at
        // this free prompt (intermediate chain windows never reach here: the
        // chain gate keeps the flow installed and mechanically passes).
        finishWith('flow_interrupted', {
          step: null, path: null, code: 'phase_not_reached', reason: 'phase_not_reached',
          message: res.detail || 'phase declaration not reached at this prompt', prompt,
        });
        break;
      }

      if (res.kind === 'step' || res.kind === 'auto') {
        let response: Uint8Array;
        try {
          response = encodeChoice(pending, pv.prompt, pv.offers, res.choice || []);
        } catch (e) {
          finishWith('flow_interrupted', { code: 'choice_encode_error', reason: 'choice_encode_error', message: safeMessage(e), step: null });
          break;
        }

        if (res.kind === 'step') {
          const m = metaOf(indexInfo, res.step);
          const _op = res.step ? res.step.op : null;
          const _path = m ? (m.path || '') : '';
          if (_op && (isResolutionActionStep(_op)
              || (_op === 'chain' && !!(res as any).phase_anchored))) {
            // A new action opens its own record (chained activations stay open
            // together until the shared chain resolves and the engine returns to
            // a free prompt).
            const _rec = {
              ordinal: actionRecords.length + 1, op: String(_op),
              step: m ? m.step : null, path: _path,
              settled: false, settle_prompt: null, unknownTypes: [] as string[],
            };
            actionRecords.push(_rec); openActions.push(_rec);
          } else if (isResolutionContinuationStep(_op, m ? m.path : null)) {
            // Continuing the same action's resolution (follow / prompt answer).
            // If the action started before the snapshot, keep the error
            // location pointed at the last step that answered a prompt.
            const _prog = openActions.find((a) => a.op === 'in_progress');
            if (_prog) {
              _prog.step = m ? m.step : _prog.step;
              _prog.path = _path || _prog.path;
            }
          }
          lastStepMeta = m ? { step: m.step, path: m.path, op: res.step.op, product: stepProduct(res.step) } : null;
          const ev: Omit<TraceEvent, 'seq'> = {
            event: 'step', step: m ? m.step : null, path: m ? m.path : null, op: res.step.op,
            prompt: pv.prompt, choice: res.choice, detail: res.detail,
          };
          markStep(res.step, 'executed');
          ourSteps += 1;
          stats.steps_executed = ourSteps;
          pushTrace(ev);
          {
            const _ec: any = (flowState as any)._end_consumed_step;
            if (_ec) {
              try { markStep(_ec, 'executed'); } catch { /* ignore */ }
              const _ecm = metaOf(indexInfo, _ec);
              pushTrace({ event: 'step', step: _ecm ? _ecm.step : null,
                path: _ecm ? _ecm.path : null, op: 'end', prompt: pv.prompt, choice: [],
                detail: 'turn end declared (phase End transition + trailing end)' });
              delete (flowState as any)._end_consumed_step;
            }
          }
          if (ourSteps > maxStepExecutions) {
            finishWith('engine_limit', { code: 'max_step_executions', reason: 'max_step_executions', message: 'step execution budget exceeded', step: m ? m.step : null });
            break;
          }
        } else {
          autoCount += 1;
          stats.auto_executed = autoCount;
          pushTrace({ event: 'auto', auto: res.auto || null, prompt: pv.prompt, choice: res.choice, detail: res.detail });
        }

        // default-chain script context: mirror the runtime's recent_decisions
        // entry for this own decision (choice labels of the offers).
        noteOurDecision(pv.prompt, pv.offers, (res.choice || []).map(String));
        // m33 fix (repeat flow): do NOT declare flow_completed right after the
        // last step's response is submitted.  The engine has only just received
        // the response; the attack/damage/chain resolution continues on later
        // loop iterations.  Let the loop keep auto-passing chain windows and
        // draining auto prompts; the next own decision prompt then reaches
        // tryExecute() -> peek()===null -> {kind:'done'} -> flow_completed with
        // the fully resolved post-line LP.
        const out = setResponseAndProcess(response);
        if (out.kind === 'ended') { finishWith('duel_end'); break; }
        if (out.kind === 'retry') {
          finishWith('flow_interrupted', {
            code: 'engine_retry', reason: 'engine_retry',
            message: 'engine rejected the response built from the flow choice', step: null,
          });
          break;
        }
        if (out.kind === 'stuck') {
          finishWith('engine_limit', { code: 'engine_stuck', reason: 'engine_stuck', message: 'engine did not settle after the flow response', step: null });
          break;
        }
        pending = out.pending;
        continue;
      }
    }

    // ---- optimistic-unknown classification (2026-12-31) -------------------
    // Every unknown value consumed during the run is classified here.  Only
    // values a later flow op/condition references (or that the flow itself
    // declares/guards on) are optimistic assumptions.
    if (optimistic) {
      const alsoPaths = (seq: number): string[] => {
        const out: string[] = [];
        for (const ev of trace) {
          if (typeof ev.seq === 'number' && ev.seq >= seq && typeof ev.path === 'string' && ev.path) {
            out.push(ev.path);
          }
        }
        return out;
      };
      const seenPremise = new Set<string>();
      for (const cand of pendingPremises) {
        const issue = cand.issue;
        const pkey = [issue.type || '', issue.key || '', issue.card || '', issue.prompt || '',
          issue.choice || '', issue.step == null ? '' : String(issue.step), issue.path || ''].join('|');
        if (seenPremise.has(pkey)) continue;
        seenPremise.add(pkey);
        const anchorOrder = cand.anchorPath != null ? (flowRefs.orderByPath.get(cand.anchorPath) ?? -1) : -1;
        const hits = findDependentRefs(flowRefs, anchorOrder, cand.product, alsoPaths(cand.seq));
        const depended = hits.length > 0;
        let kind: AssumptionKind = 'informational';
        let reason = 'no later flow op or condition references this unknown value; informational only (not an assumption about the flow conclusion)';
        if (cand.forced) {
          kind = 'deterministic';
          reason = 'the engine left only one legal choice (or all legal choices are equivalent), so the outcome is deterministic';
        } else if (depended) {
          kind = 'optimistic';
          reason = 'a later flow op/condition references this unknown value; the flow conclusion depends on it';
        }
        issue.kind = kind;
        issue.dependency = dependencyInfo(depended, hits, !!cand.forced, reason);
        if (kind !== 'optimistic' && issue.type === 'drawn_card_identity') {
          // A drawn card's identity is hidden information until the flow itself
          // references it.  Non-assumption notes must not reveal it.
          delete issue.card;
          delete issue.card_id;
          delete issue.card_name;
          issue.message = 'the identity of a card drawn by ' + (issue.player || 'a player') +
            ' is not referenced by any later flow op/condition (hidden card identity omitted); informational only';
        }
        if (kind === 'optimistic') {
          assumptions.push(issue);
          warnOnce('optimistic_unknown_used',
            'unknown information was assumed optimistically (not deterministic); see assumptions', {});
        } else {
          notes.push(issue);
        }
      }
      stats.optimistic_assumptions = assumptions.length;
      stats.deterministic_notes = notes.filter((n) => n.kind === 'deterministic').length;
      stats.informational_notes = notes.filter((n) => n.kind === 'informational').length;
    }

    if (!stopped) {
      if (status === 'engine_limit' && !finalError) {
        finalError = { step: null, path: null, code: 'max_decisions', reason: 'max_decisions', message: 'decision budget exceeded' };
        errors.push(finalError);
      }
    }

    // If a hypothesis never fired, say so explicitly.
    if (hypothesis && !triggered && status !== 'hypothesis_not_applicable') {
      underlyingStatus = status;
      if (status === 'flow_completed' || status === 'duel_end' || status === 'opponent_decision') {
        warnings.push({ step: null, path: null, code: 'hypothesis_not_reached', message: 'hypothesis ' + hypothesis.id + ' was never triggered' });
        status = 'hypothesis_not_reached';
      } else if (status === 'flow_interrupted' || status === 'engine_limit') {
        warnings.push({ step: null, path: null, code: 'hypothesis_not_reached', message: 'hypothesis ' + hypothesis.id + ' was never triggered before the flow stopped' });
        status = 'hypothesis_not_reached';
      }
    }
  } catch (e) {
    finalError = { step: null, path: null, code: 'internal_error', reason: 'internal_error', message: safeMessage(e) };
    errors.push(finalError);
    status = 'engine_error';
  } finally {
    try { if (duel) duel.endDuel(); } catch { /* ignore */ }
    try { if (wrapper) wrapper.finalize(); } catch { /* ignore */ }
    removeCapturedOn(capturedListeners);
  }

  // Final steps report.
  const steps: StepReport[] = [];
  for (let i = 1; i <= indexInfo.count; i++) {
    const r = stepState.get(i)!;
    steps.push({ step: i, path: indexInfo.byOrdinal[i].path, op: indexInfo.byOrdinal[i].op, outcome: r.outcome, times: r.times || undefined });
  }

  const ok = status === 'flow_completed' || status === 'duel_end';
  let staticRun: boolean | undefined;
  let staticEvidence: StaticEvidence | null = null;
  if (staticTracking) {
    const verdict = computeStaticVerdict(staticWindows, staticUnknownHand);
    staticRun = verdict.static_run;
    staticEvidence = { windows: staticWindows, unknown_hand: staticUnknownHand, static_reason: verdict.static_reason, hand_known: staticHandKnown };
  }
  const resolution = classifyResolution({
    finalStatus: status, finalPrompt,
    lastAction: (openActions.length ? openActions[openActions.length - 1]
      : (actionRecords.length ? actionRecords[actionRecords.length - 1] : null)) as any,
    unknownTypes: actionRecords.flatMap((a) => a.unknownTypes),
    actions: actionRecords.map((a) => ({
      ordinal: a.ordinal, op: a.op, step: a.step, path: a.path,
      settled: a.settled, settle_prompt: a.settle_prompt, unknown_types: a.unknownTypes,
    })),
  });
  const b: BranchResult = {
    branch: spec.kind === 'baseline' ? 'baseline' : (hypothesis ? hypothesis.id : 'hypothesis'),
    kind: spec.kind,
    ok,
    status,
    steps_executed: stats.steps_executed,
    auto_executed: stats.auto_executed,
    error_step: finalError && typeof finalError.step === 'number' ? finalError.step : null,
    error_code: finalError ? (finalError.code || null) : null,
    errors,
    warnings,
    trace,
    steps,
    final_obs: finalObs,
    resolution,
    hypothesis: hypothesis,
    trigger,
    stats,
    latency_ms: Date.now() - t0,
    ...(optimistic ? { optimistic_mode: true, assumptions, notes } : {}),
    ...(optimistic && assumptions.length ? { optimistic_unknown: true } : {}),
    ...(asserts.length ? { asserts } : {}),
    ...(defaultEvents.length ? { default_events: defaultEvents } : {}),
    ...(staticTracking ? { static_run: staticRun, static_evidence: staticEvidence } : {}),
  };
  return b;
}

// Encode a select_chain index response without leaking ygopro-msg-encode into
// the public signature (IndexResponse helper lives in offers/msg-encode).
import { IndexResponse } from 'ygopro-msg-encode';
function encodeChainChoice(p: any, i: number): Uint8Array {
  return p.prepareResponse(IndexResponse(i));
}

function staticCardName(c: any, cardDb: CardDatabase): string {
  if (!c) return '';
  if (typeof c.name === 'string' && c.name) return c.name;
  if (c.card && typeof c.card.name === 'string' && c.card.name) return c.card.name;
  const code = c.code ?? c.card_id ?? (c.card && c.card.id);
  if (code !== undefined && code !== null) {
    try { return String(cardDb.name(Number(code)) || ('card#' + code)); } catch { return 'card#' + code; }
  }
  return '';
}

/** m33: enumerate one opponent decision window into static evidence. */
export function classifyOpponentWindow(
  pending: any, prompt: string, pv: any, cardDb: CardDatabase,
): { legal: number; cards: string[]; forced: boolean; reason: string } {
  if (prompt === 'select_chain') {
    const chains = Array.isArray(pending && pending.chains) ? pending.chains : [];
    const cards = chains.map((c: any) => staticCardName(c, cardDb)).filter(Boolean).slice(0, 8);
    const forced = chains.some((c: any) => c && (c.forced === 1 || c.forced === true));
    if (!chains.length) return { legal: 0, cards: [], forced: false, reason: 'no legal chain offer' };
    return { legal: chains.length, cards, forced, reason: forced ? 'forced legal response exists' : 'legal response exists' };
  }
  if (pv && Array.isArray(pv.offers)) {
    const legalOffers = pv.offers.filter((o: any) => {
      const k = String(o.kind || '').toLowerCase();
      const id = String(o.id || '').toLowerCase();
      if (k === 'no' || k === 'cancel' || k === 'pass') return false;
      if (id === 'no' || id === 'cancel' || id === 'pass') return false;
      return true;
    });
    const cards = legalOffers.map((o: any) => staticCardName(o.card || { card_id: o.card_id }, cardDb))
      .filter(Boolean).slice(0, 8);
    if (!legalOffers.length) return { legal: 0, cards: [], forced: false, reason: 'no legal non-pass offer' };
    return { legal: legalOffers.length, cards, forced: false, reason: 'legal non-pass offer exists' };
  }
  // Prompt the offer builder cannot enumerate: a real opponent decision point exists,
  // so do NOT certify static.  Conservative: count it as one legal response.
  return { legal: 1, cards: [], forced: false, reason: 'unclassified opponent prompt' };
}

/** m33 (lead ruling D): the opponent hand is UNKNOWN only if we cannot read
 * specific card codes from the restored snapshot.  Practice seeded snapshots
 * carry concrete codes (practice cheat); live count-only hands stay unknown. */
export function probeKnownOpponentHand(duel: any, viewPlayer: number, handCount: number): boolean {
  try {
    const Q: any = OcgcoreCommonConstants;
    const flag = Q.QUERY_CODE | Q.QUERY_ATTACK | Q.QUERY_DEFENSE | Q.QUERY_LEVEL | Q.QUERY_POSITION;
    const q = duel.queryFieldCard({ player: 1 - viewPlayer, location: 2, queryFlag: flag });
    const cards = ((q && q.cards) || []).filter((c: any) => c && !c.empty);
    if (handCount <= 0) return true;
    const withCode = cards.filter((c: any) => typeof c.code === 'number' && c.code > 0).length;
    return withCode >= handCount;
  } catch {
    return false;
  }
}

/** m33: static_run only when EVERY opponent window had no legal response and the hand is empty/known. */
export function computeStaticVerdict(windows: StaticWindow[], unknownHand: number):
  { static_run: boolean; static_reason: string } {
  const anyLegal = windows.some((w) => w.legal > 0);
  let reason = 'all_opponent_windows_legal_0';
  if (unknownHand > 0) reason = 'unknown_hand';
  else if (anyLegal) reason = 'legal_response_exists';
  return { static_run: unknownHand === 0 && !anyLegal, static_reason: reason };
}

function traceFingerprint(e: TraceEvent | undefined): string {
  if (!e) return '';
  const { seq, ...rest } = e as any;
  return JSON.stringify(rest);
}

function summarize(b: BranchResult): BranchSummary {
  return {
    branch: b.branch, kind: b.kind, ok: b.ok, status: b.status,
    steps_executed: b.steps_executed, auto_executed: b.auto_executed,
    error_step: b.error_step ?? null, error_code: b.error_code ?? null,
    you_lp: b.final_obs?.you?.lp ?? null,
    opponent_lp: b.final_obs?.opponent?.lp ?? null,
    triggered: b.trigger ? true : (b.hypothesis ? false : undefined),
    ...(typeof b.static_run === 'boolean' ? { static_run: b.static_run } : {}),
  };
}

function compareWithBaseline(base: BranchResult, b: BranchResult): Pick<BranchSummary, 'verdict' | 'first_divergence_seq' | 'first_divergence_event'> {
  let firstIdx = -1;
  const n = Math.min(base.trace.length, b.trace.length);
  for (let i = 0; i < n; i++) {
    if (traceFingerprint(base.trace[i]) !== traceFingerprint(b.trace[i])) { firstIdx = i; break; }
  }
  if (firstIdx < 0 && base.trace.length !== b.trace.length) firstIdx = n;
  const first = firstIdx >= 0 ? b.trace[firstIdx] : undefined;
  let verdict: BranchSummary['verdict'];
  if (b.status === 'hypothesis_not_applicable') verdict = 'not_applicable';
  else if (b.status === 'hypothesis_not_reached') verdict = 'not_reached';
  else if (b.ok) verdict = firstIdx >= 0 ? 'survives_changed' : 'survives';
  else verdict = 'breaks';
  return {
    verdict,
    first_divergence_seq: firstIdx >= 0 ? firstIdx + 1 : null,
    first_divergence_event: first ? String(first.event) : null,
  };
}

export async function runDryrun(input: DryrunInput, infra: DryrunInfra): Promise<DryrunResult> {
  const started = Date.now();
  const viewPlayer = input.context?.view_player;
  const snapshotInfo = { bytes: input.snapshot ? input.snapshot.byteLength : 0, sha256: input.snapshot ? sha256Hex(input.snapshot) : '' };

  const wrapFail = (code: string, message: string): DryrunResult => {
    const b = emptyBranch('baseline', 'baseline', 'flow_interrupted', code, message);
    b.latency_ms = Date.now() - started;
    return {
      schema: 'ygo-dryrun-result/1', ok: false, snapshot: snapshotInfo,
      view_player: (viewPlayer === 0 || viewPlayer === 1) ? viewPlayer : 0,
      baseline: b, branches: [], comparison: [summarize(b)],
      errors: b.errors, warnings: b.warnings, latency_ms: Date.now() - started,
    };
  };

  if (viewPlayer !== 0 && viewPlayer !== 1) return wrapFail('bad_request', 'context.view_player must be 0 or 1');
  if (!input.snapshot || !input.snapshot.byteLength) return wrapFail('bad_request', 'snapshot is empty');
  if (!input.pending_message || !input.pending_message.byteLength) return wrapFail('bad_request', 'pending_message is required');

  const structural = validateStructure(input.flow);
  if (structural.length) {
    const res = wrapFail('invalid_flow', structural.join('; '));
    res.errors = structural.slice(0, 10).map((m) => ({ step: null, path: null, code: 'invalid_flow', reason: 'invalid_flow', message: m }));
    res.baseline.errors = res.errors;
    res.warnings = res.errors;
    res.comparison = [summarize(res.baseline)];
    return res;
  }

  let initialPendingRaw: any;
  try {
    initialPendingRaw = decodePendingMessage(input.pending_message);
  } catch (e) {
    return wrapFail('invalid_pending_message', safeMessage(e));
  }

  const indexInfo = indexFlowSteps(input.flow);
  const baseCtx: BranchContext = { input, infra, indexInfo, viewPlayer, spec: { kind: 'baseline' }, initialPendingRaw };
  const baseline = await simulateBranch(baseCtx);

  const branches: BranchResult[] = [];
  for (const h of input.hypotheses || []) {
    if (!h || typeof h !== 'object' || !h.id) continue;
    const ctx: BranchContext = { ...baseCtx, spec: { kind: 'hypothesis', hypothesis: h } };
    try {
      branches.push(await simulateBranch(ctx));
    } catch (e) {
      const b = emptyBranch(String(h.id), 'hypothesis', 'engine_error', 'internal_error', safeMessage(e));
      b.hypothesis = h;
      b.latency_ms = 0;
      branches.push(b);
    }
  }

  const baseSummary = summarize(baseline);
  const comparison: BranchSummary[] = [baseSummary];
  for (const b of branches) {
    const s = summarize(b);
    Object.assign(s, compareWithBaseline(baseline, b));
    comparison.push(s);
  }
  return {
    schema: 'ygo-dryrun-result/1',
    ok: baseline.ok,
    snapshot: snapshotInfo,
    view_player: viewPlayer,
    baseline,
    branches,
    comparison,
    errors: baseline.errors,
    warnings: baseline.warnings,
    latency_ms: Date.now() - started,
    disruptions: (input.context && (input.context as any).disruptions) || null,
    ...(baseline.optimistic_mode ? {
      optimistic_mode: true,
      assumptions: baseline.assumptions || [],
      notes: baseline.notes || [],
    } : {}),
    ...(baseline.optimistic_unknown ? {
      optimistic_unknown: true,
      assumptions: baseline.assumptions || [],
    } : {}),
    ...(baseline.resolution ? { resolution: baseline.resolution } : {}),
    ...(baseline.asserts ? { asserts: baseline.asserts } : {}),
    ...(baseline.default_events ? { default_events: baseline.default_events } : {}),
  };
}
