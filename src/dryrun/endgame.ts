// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * ygo-endgame-regression: single-turn fork regression from a recorded snapshot.
 *
 * The fork restores the real ocgcore snapshot (same primitive as
 * runCounterfactual: createOcgcoreDuelFromSnapshot), answers the pending
 * decision, then plays ONLY the current turn:
 *   - our seat: the current live default flow (the private controller per-deck flow)
 *     through the same flow-engine tryExecute/peek gates as the live manager,
 *     plus the flow's response plan / phase policy and the current live
 *     response policy (the private controller per-deck response policy);
 *   - the opponent: the fork's existing deterministic greedy-standin-v1
 *     (the only opponent policy the fork implements; no LLM, zero cost).
 *
 * When the live flow/policy is silent ("ask" / no flow step) the deterministic
 * greedy stand-in takes over for that decision (counted as "standin").
 * The loop stops at duel_end, when the turn number advances / turn player
 * flips (turn_over), at a flow interrupt (stuck step), or at the decision cap.
 */
import {
  IndexResponse,
  YGOProMsgResponseBase,
  YGOProMsgRetry,
  YGOProMessages,
  YGOProMsgWin,
  YGOProMsgDamage,
} from 'ygopro-msg-encode';
import { createOcgcoreDuelFromSnapshot } from '../create-ocgcore-wrapper';
import {
  checkWhen,
  cloneFlowState,
  conditionStatus,
  executeStep,
  nameEntryMatchesOffer,
  newFlowState,
  offerName,
  peek,
  tryExecute,
  type FlowState,
} from './flow-engine';
import { mechanicDefaultResponse } from './mechanic-defaults';
import { removeCapturedOn, withProcessOnCapture } from './process-listeners';
import { applyMessageToTurnState, buildObs, type TurnState } from './observation';
import { encodeActorChoice, greedyStandinChoice, viewPendingFor } from './selfplay';
import type { DryrunInfra } from './dryrun';
import type { ActorPendingView, DryrunObs, FlowDoc, Offer } from './types';

export interface EndgameTurnInput {
  snapshot: Uint8Array;
  pending_message: Uint8Array;
  view_player: 0 | 1;
  context: { turn?: number; phase?: string; turn_player?: number };
  flow: FlowDoc;
  /** live ygo-response-policy/1 document (optional; flow.response alone still works) */
  policy?: any;
  options?: { max_decisions?: number; max_processes?: number };
}

export interface EndgameStuck {
  reason: string;
  detail?: string;
  step?: number | null;
  path?: string | null;
  op?: string | null;
  prompt?: string | null;
}

export interface EndgameTurnResult {
  ok: boolean;
  we_won: boolean | null;
  winner: number | null;
  win_reason: number | null;
  termination: string;
  damage_dealt: number;
  damage_events: number;
  opp_lp_start: number | null;
  opp_lp_end: number | null;
  opp_lp_delta: number | null;
  you_lp_start: number | null;
  you_lp_end: number | null;
  start_turn: number | null;
  end_turn: number | null;
  start_phase: string | null;
  end_phase: string | null;
  decisions: number;
  via_counts: Record<string, number>;
  flow_steps_executed: number;
  flow_auto_executed: number;
  flow_completed: boolean;
  stuck: EndgameStuck | null;
  errors: string[];
  latency_ms: number;
  trace: Array<Record<string, any>>;
}

interface FlowMeta { step: number; path: string; op: string }

/** annotate every primitive step with its 1-based preorder ordinal (same as P5 indexFlowSteps) */
function annotateSteps(doc: FlowDoc): Map<any, FlowMeta> {
  const map = new Map<any, FlowMeta>();
  let n = 0;
  const walk = (steps: any, prefix: string) => {
    if (!Array.isArray(steps)) return;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const path = prefix + '[' + i + ']';
      const op = step.op;
      if (op === 'if') { walk(step.then, path + '.then'); walk(step.else, path + '.else'); }
      else if (op === 'while' || op === 'repeat') { walk(step.steps, path + '.steps'); }
      else if (op === 'branch') {
        const cases: any[] = Array.isArray(step.cases) ? step.cases : [];
        for (let ci = 0; ci < cases.length; ci++) walk(cases[ci]?.steps, path + '.cases[' + ci + '].steps');
        walk(step.default, path + '.default');
      } else if (op === 'normalize') { /* no-op join marker */ }
      else {
        n += 1;
        const meta = { step: n, path, op: String(op) };
        map.set(step, meta);
        try { (step as any).__eg_step = n; (step as any).__eg_path = path; } catch { /* frozen */ }
      }
    }
  };
  walk(doc.steps, 'steps');
  return map;
}

function stepMeta(step: any, fallback?: Map<any, FlowMeta>): FlowMeta | null {
  if (!step || typeof step !== 'object') return null;
  if (typeof step.__eg_step === 'number') return { step: step.__eg_step, path: String(step.__eg_path || ''), op: String(step.op || '') };
  const m = fallback?.get(step);
  return m || null;
}

/* ---------------- flow.py::evaluate_response_plan (port) ------------------ */

function responseWindowCards(w: any): string[] {
  if (!w || typeof w !== 'object') return [];
  let cards = w.cards;
  if (cards === undefined && typeof w.card === 'string') cards = [w.card];
  if (!Array.isArray(cards)) return [];
  return cards.filter((c: any) => typeof c === 'string' && c).map(String);
}

function chainOffers(offers: Offer[]): Offer[] {
  return offers.filter((o) => String(o.kind || '') === 'chain' && String(o.id) !== 'no');
}

/* 0.7.44b: default own-chain handtrap guard list (port of
 * flow.py DEFAULT_HANDTRAP_NAMES).  Used when the plan has no explicit
 * handtrap_names.  A response plan must never answer our own chain link with
 * one of our handtraps (F5); the runtime applies this only when the live
 * observation carries chain_owners, so the dryrun does the same. */
const DEFAULT_HANDTRAP_NAMES = [
  '灰流丽', '增殖的G', '小丑与锁鸟', '幽鬼兔', '屋敷童', '欢聚友伴·茸茸长尾山雀',
];

function matchedChainOffers(cards: string[], offers: Offer[]): Offer[] {
  const out: Offer[] = [];
  for (const o of chainOffers(offers)) {
    const nm = offerName(o);
    if (nm && cards.some((c) => nm === c || nm.includes(c))) out.push(o);
  }
  return out;
}

export function evaluateResponsePlan(plan: any, prompt: string, params: any, offers: Offer[], obs: DryrunObs): any | null {
  if (!plan || typeof plan !== 'object' || prompt !== 'select_chain') return null;
  params = params || {};
  if (Boolean(params.any_forced)) return null;
  const ids = new Set(offers.map((o) => String(o.id)));
  for (const w of (plan.windows || [])) {
    if (!w || typeof w !== 'object') continue;
    const when = w.when || {};
    if (when && Object.keys(when).length && !checkWhen(when, obs)) continue;
    if (w.responds_to) {
      const chain = Array.isArray((obs as any).chain) ? (obs as any).chain.map(String) : [];
      if (!chain.some((c: string) => (w.responds_to || []).some((s: any) => c.includes(String(s))))) continue;
    }
    if (w.trigger === 'on_attack') {
      if (obs.turn_player !== 'opponent' || !String(obs.phase || '').toLowerCase().includes('battle')) continue;
    } else if (w.trigger === 'on_targeted') {
      if (obs.turn_player !== 'opponent' || !(Array.isArray(obs.chain) && obs.chain.length)) continue;
    }
    const cards = responseWindowCards(w);
    if (!cards.length) continue;
    let matched = matchedChainOffers(cards, offers);
    if (!matched.length) continue;
    const action = w.action || 'respond';
    if (['respond', 'dodge', 'block'].includes(action) && matched.length) {
      const owners = (obs as any).chain_owners;
      const htPlan = plan.handtrap_names;
      let ht: string[] = [...DEFAULT_HANDTRAP_NAMES];
      if (Array.isArray(htPlan)) {
        ht = Array.from(new Set([...htPlan.map((x: any) => String(x)), ...ht]));
      }
      if (Array.isArray(owners) && owners.length && String(owners[owners.length - 1] || '') === 'you') {
        matched = matched.filter((o) => {
          const nm = offerName(o);
          return !(nm && ht.some((h) => nm === h || nm.includes(h)));
        });
        if (!matched.length) continue;
      }
    }
    if (action === 'pass') {
      if (ids.has('no')) return { decision: 'pass', choice: ['no'], rule_id: w.id || null };
      continue;
    }
    if (action === 'ask') return { decision: 'ask', choice: null, rule_id: w.id || null };
    return { decision: 'respond', choice: [String(matched[0].id)], rule_id: w.id || null };
  }
  if (String(plan.mode || 'auto_pass') === 'auto_pass' && ids.has('no')) {
    return { decision: 'pass', choice: ['no'], rule_id: 'unlisted_auto_pass' };
  }
  return null;
}

/* ---------------- flow.py::evaluate_phase_plan (port) --------------------- */

export function evaluatePhasePlan(plan: any, prompt: string, params: any, offers: Offer[], obs: DryrunObs): any | null {
  if (!plan || typeof plan !== 'object' || prompt !== 'select_chain') return null;
  if (obs.turn_player !== 'you') return null;
  const phase = obs.phase;
  if (phase !== 'Draw' && phase !== 'Standby') return null;
  if (Boolean((params || {}).any_forced)) return null;
  const ids = new Set(offers.map((o) => String(o.id)));
  const chains = chainOffers(offers);
  for (const w of (plan.windows || [])) {
    if (!w || typeof w !== 'object') continue;
    if (!(w.phase_in || []).includes(phase)) continue;
    const when = w.when || {};
    if (when && Object.keys(when).length && !checkWhen(when, obs)) continue;
    const cards = responseWindowCards(w);
    const matched = cards.length
      ? chains.filter((o) => { const nm = offerName(o); return nm && cards.some((c) => nm === c || nm.includes(c)); })
      : chains.slice();
    if (!matched.length) continue;
    const action = w.action || 'ask';
    if (action === 'pass') {
      if (ids.has('no')) return { decision: 'pass', choice: ['no'], rule_id: w.id || null };
      continue;
    }
    if (action === 'ask') return { decision: 'ask', choice: null, rule_id: w.id || null };
    return { decision: 'respond', choice: [String(matched[0].id)], rule_id: w.id || null };
  }
  if (String(plan.mode || 'auto_pass') === 'auto_pass' && ids.has('no')) {
    return { decision: 'pass', choice: ['no'], rule_id: 'phase_auto_pass' };
  }
  return null;
}

/* ---------------- ygo_flow/policy.py::_cond (subset) + evaluate ----------- */

function condForKey(key: string, spec: any, prompt: string, params: any, offers: Offer[], obs: DryrunObs): boolean | null {
  if (key === 'prompt') return prompt === spec;
  if (key === 'any_forced') return Boolean(params && params.any_forced) === Boolean(spec);
  if (key === 'offer_count_gte') return chainOffers(offers).length >= spec;
  if (key === 'offer_count_lte') return chainOffers(offers).length <= spec;
  if (key === 'offer_names_any' || key === 'offer_name_contains_any' || key === 'offer_name_contains_none') {
    const names = chainOffers(offers).map(offerName).filter(Boolean);
    if (!Array.isArray(spec)) return null;
    if (key === 'offer_names_any') return names.some((n) => spec.includes(n));
    const hit = names.some((n) => (spec as string[]).some((s) => n.includes(String(s))));
    return key === 'offer_name_contains_any' ? hit : !hit;
  }
  if (key === 'offer_kinds_all') {
    const ch = chainOffers(offers);
    if (!ch.length) return null;
    return ch.every((o) => (spec || []).includes(String(o.kind || '')));
  }
  // state conditions share flow-engine conditionStatus through checkWhen below
  return undefined as any;
}

function evaluatePolicy(policy: any, prompt: string, params: any, offers: Offer[], obs: DryrunObs): any {
  if (!policy || typeof policy !== 'object') return { decision: 'ask', rule_id: null };
  if (prompt !== 'select_chain') return { decision: 'ask', rule_id: null };
  if (params && params.any_forced) return { decision: 'ask', rule_id: null, reason: 'any_forced' };
  for (const rule of (policy.rules || [])) {
    const when = rule.when || {};
    let all = true;
    for (const [k, spec] of Object.entries(when)) {
      let st: boolean | null;
      if (['prompt', 'any_forced', 'offer_count_gte', 'offer_count_lte', 'offer_names_any', 'offer_name_contains_any',
        'offer_name_contains_none', 'offer_kinds_all'].includes(k)) {
        st = condForKey(k, spec, prompt, params, offers, obs);
      } else {
        st = conditionStatus(k, spec, obs);
      }
      if (st !== true) { all = false; break; }
    }
    if (!all) continue;
    return { decision: rule.action || 'ask', rule_id: rule.id || null };
  }
  return { decision: policy.default_action || 'ask', rule_id: null };
}

/* --------------------------------- driver --------------------------------- */

export async function runEndgameTurn(input: EndgameTurnInput, infra: DryrunInfra): Promise<EndgameTurnResult> {
  const started = Date.now();
  const viewPlayer = input.view_player;
  const trace: Array<Record<string, any>> = [];
  const errors: string[] = [];
  const viaCounts: Record<string, number> = {};
  let duel: any = null;
  // m43: Emscripten adds process listeners per WASM instance; remove ours in finally.
  let capturedListeners: Array<[string, any]> = [];

  let weWon: boolean | null = null;
  let winner: number | null = null;
  let winReason: number | null = null;
  let termination = 'engine_error';
  let damageDealt = 0;
  let damageEvents = 0;
  let oppLpStart: number | null = null;
  let oppLpEnd: number | null = null;
  let youLpStart: number | null = null;
  let youLpEnd: number | null = null;
  let startTurn: number | null = null;
  let endTurn: number | null = null;
  let startPhase: string | null = null;
  let endPhase: string | null = null;
  let decisions = 0;
  let flowSteps = 0;
  let flowAutos = 0;
  let flowCompleted = false;
  let stuck: EndgameStuck | null = null;

  const maxDecisions = Math.max(1, Number(input.options?.max_decisions ?? 200) || 200);
  const maxProcesses = Math.max(100, Number(input.options?.max_processes ?? 20000) || 20000);

  try {
    // m45: serialized capture window (process.on is process-global).
    await withProcessOnCapture(async () => {
      duel = await createOcgcoreDuelFromSnapshot(input.snapshot);
    }, capturedListeners);
    duel.ocgcoreWrapper.setScriptReader(infra.scriptReader);
    duel.ocgcoreWrapper.setCardReader(infra.cardReader);
    duel.ocgcoreWrapper.setMessageHandler(() => { /* messages come from duel.process() */ });

    const turnState: TurnState = {
      turn: typeof input.context?.turn === 'number' ? input.context!.turn : undefined,
      phase: input.context?.phase,
      turnPlayer: input.context?.turn_player,
    };
    startTurn = turnState.turn ?? null;
    startPhase = turnState.phase ?? null;

    let pendingRaw: any = YGOProMessages.getInstanceFromPayload(input.pending_message);
    if (!pendingRaw) throw new Error('pending_message decode failed');

    const initObs = (): DryrunObs => {
      try {
        return buildObs(duel.queryFieldInfo().field, viewPlayer, turnState, { duel, cardDb: infra.cardDb });
      } catch {
        return {};
      }
    };
    const obs0 = initObs();
    oppLpStart = obs0.opponent?.lp ?? null;
    youLpStart = obs0.you?.lp ?? null;

    const stepMetaMap = annotateSteps(input.flow);
    let flowState: FlowState | null = null;
    if (checkWhen(input.flow.when, obs0)) flowState = newFlowState(input.flow);

    let processes = 0;
    for (;;) {
      if (decisions >= maxDecisions) { termination = 'max_decisions'; break; }
      if (!pendingRaw) { termination = 'engine_error'; errors.push('no_pending'); break; }
      let actor = -1;
      try { actor = pendingRaw.responsePlayer(); } catch { actor = -1; }
      if (actor !== 0 && actor !== 1) { termination = 'engine_error'; errors.push('bad_actor'); break; }
      let apv: ActorPendingView;
      try { apv = viewPendingFor(pendingRaw, actor, infra.cardDb); } catch (e) {
        termination = 'engine_error'; errors.push('view_failed:' + msg(e)); break;
      }
      const prompt = apv.prompt;
      const params: any = apv.params || {};
      const offers: Offer[] = (apv.offers || []) as Offer[];
      const obs = initObs();
      oppLpEnd = obs.opponent?.lp ?? oppLpEnd;
      youLpEnd = obs.you?.lp ?? youLpEnd;

      if (apv.unsupported) {
        let mresp: Uint8Array | null = null;
        try { mresp = unsupportedResponse(apv); } catch { mresp = null; }
        if (!mresp) { termination = 'unsupported_prompt'; errors.push('unsupported:' + prompt); break; }
        viaCounts.mechanic_auto = (viaCounts.mechanic_auto || 0) + 1;
        decisions += 1;
        trace.push({ seq: decisions, event: 'mechanic_auto', actor, prompt, via: 'mechanic_auto',
          turn: turnState.turn ?? null, phase: turnState.phase ?? null });
        const dr = apply(duel, mresp, turnState, viewPlayer);
        if (dr.damage) damageDealt += dr.damage;
        damageEvents += dr.damageN;
        if (dr.error) { errors.push('process_exception:' + dr.error); termination = 'engine_error'; break; }
        if (dr.retry) { termination = 'engine_retry'; break; }
        if (dr.win) { termination = 'duel_end'; winner = dr.win.player ?? null; winReason = dr.win.type ?? null; break; }
        if (dr.pending) { pendingRaw = dr.pending; continue; }
        termination = 'engine_stuck'; break;
      }

      let choice: string[] = [];
      let via = '';
      let stepOp: string | null = null;

      if (actor === viewPlayer) {
        if (!flowState && checkWhen(input.flow.when, obs)) flowState = newFlowState(input.flow);
        if (prompt === 'select_chain') {
          let handled = false;
          if (flowState) {
            let gate = false;
            try {
              const nxt = peek(flowState, obs, { prompt: 'select_chain' });
              if (nxt) {
                const r0 = executeStep(nxt, 'select_chain', params, offers, obs);
                gate = !!(r0 && r0.ok);
              }
              if (!gate) gate = !!selectChainAutoOffer(flowState.auto, offers);
            } catch { gate = false; }
            if (gate) {
              let trial: FlowState | null = null;
              try { trial = cloneFlowState(flowState); } catch { trial = null; }
              if (trial) {
                try {
                  const fr: any = tryExecute(trial, prompt, params, offers, obs);
                  if (fr.kind === 'step' || fr.kind === 'auto') {
                    flowState = trial;
                    choice = fr.choice || [];
                    via = 'flow';
                    stepOp = fr.kind === 'step' && fr.step ? String(fr.step.op) : null;
                    handled = true;
                    if (fr.kind === 'step' && fr.step) {
                      const m = stepMeta(fr.step, stepMetaMap); if (m) stepOp = m.op;
                    }
                  }
                } catch { /* fall through */ }
              }
            }
          }
          if (!handled) {
            const pp = evaluatePhasePlan((input.flow as any).phase_policy, prompt, params, offers, obs);
            if (pp && (pp.decision === 'respond' || pp.decision === 'pass')) {
              choice = pp.choice || []; via = 'phase_policy'; stepOp = String(pp.rule_id || ''); handled = true;
            }
          }
          if (!handled) {
            const rp = evaluateResponsePlan((input.flow as any).response, prompt, params, offers, obs);
            if (rp && (rp.decision === 'respond' || rp.decision === 'pass')) {
              choice = rp.choice || []; via = 'response_plan'; stepOp = String(rp.rule_id || ''); handled = true;
            }
          }
          if (!handled && input.policy) {
            const pol = evaluatePolicy(input.policy, prompt, params, offers, obs);
            if (pol.decision === 'respond' || pol.decision === 'pass') {
              // find the offer matching rule.recommend_names for respond
              if (pol.decision === 'pass') { choice = ['no']; via = 'policy'; stepOp = String(pol.rule_id || ''); handled = true; }
              else {
                const rule = (input.policy.rules || []).find((r: any) => r.id === pol.rule_id) || {};
                const names: string[] = rule.recommend_names || [];
                const hit = chainOffers(offers).find((o) => names.includes(offerName(o)));
                if (hit) { choice = [String(hit.id)]; via = 'policy'; stepOp = String(pol.rule_id || ''); handled = true; }
              }
            }
          }
          if (!handled) { choice = greedyStandinChoice(apv); via = 'standin'; }
          else if (choice.length === 1 && choice[0] !== 'no') {
            // flow/plan choices must be legal; if not, fall back to standin
            if (!offers.some((o) => o.id === choice[0])) { choice = greedyStandinChoice(apv); via = 'standin'; }
          }
        } else {
          let handled = false;
          if (flowState) {
            let fr: any;
            try { fr = tryExecute(flowState, prompt, params, offers, obs); }
            catch (e) { fr = { kind: 'interrupt', reason: 'flow_engine_error', detail: msg(e) }; }
            if (fr.kind === 'step' || fr.kind === 'auto') {
              choice = fr.choice || [];
              via = 'flow';
              if (fr.kind === 'step' && fr.step) {
                const m = stepMeta(fr.step, stepMetaMap);
                stepOp = m ? m.op : String(fr.step.op || '');
              }
              handled = true;
            } else if (fr.kind === 'done') {
              flowState = null; flowCompleted = true; // plan exhausted -> standin continues
            } else if (fr.kind === 'interrupt') {
              const m = stepMeta(fr.step, stepMetaMap);
              stuck = {
                reason: String(fr.reason || 'interrupt'), detail: String(fr.detail || '').slice(0, 300),
                step: m ? m.step : null, path: m ? m.path : null, op: m ? m.op : (fr.step ? String(fr.step.op || '') : null),
                prompt,
              };
              trace.push({ seq: decisions + 1, event: 'interrupt', ...stuck });
              termination = 'flow_interrupted';
              break;
            }
          }
          if (!handled) { choice = greedyStandinChoice(apv); via = 'standin'; }
        }
      } else {
        // opponent: the fork's existing deterministic greedy-standin-v1 (unchanged)
        choice = greedyStandinChoice(apv);
        via = 'opponent_standin';
      }

      if (!choice || !choice.length) {
        // an empty legal choice is only acceptable for select_card min=0 (standin handles that)
        if (prompt !== 'select_card') { termination = 'policy_error'; errors.push('empty_choice:' + prompt); break; }
      }
      viaCounts[via] = (viaCounts[via] || 0) + 1;
      decisions += 1;
      flowSteps = flowState ? (flowState.steps_executed || 0) : flowSteps;
      flowAutos = flowState ? (flowState.auto_executed || 0) : flowAutos;
      trace.push({
        seq: decisions, event: 'decision', actor, prompt, via, step_op: stepOp,
        choice: choice.slice(0, 8),
        choice_label: choice.map((id) => {
          const o = offers.find((x) => String(x.id) === String(id));
          return o ? String(o.label || '').slice(0, 110) : id;
        }).join('; ').slice(0, 260),
        turn: turnState.turn ?? null, phase: turnState.phase ?? null,
        you_lp: obs.you?.lp ?? null, opp_lp: obs.opponent?.lp ?? null,
      });

      let response: Uint8Array;
      try { response = encodeActorChoice(apv, choice); } catch (e) {
        termination = 'encode_error'; errors.push('encode_failed:' + msg(e)); break;
      }
      const dr = apply(duel, response, turnState, viewPlayer);
      if (dr.damage) damageDealt += dr.damage;
      damageEvents += dr.damageN;
      if (dr.error) { errors.push('process_exception:' + dr.error); termination = 'engine_error'; break; }
      if (dr.retry) { termination = 'engine_retry'; break; }
      if (dr.win) { termination = 'duel_end'; winner = dr.win.player ?? null; winReason = dr.win.type ?? null; break; }
      if (!dr.pending) { termination = 'engine_stuck'; errors.push('no_pending_after_process'); break; }
      pendingRaw = dr.pending;

      if (turnState.turn !== undefined && startTurn !== null && turnState.turn !== startTurn) {
        termination = 'turn_over'; break;
      }
      if (turnState.turnPlayer !== undefined && turnState.turnPlayer !== viewPlayer) {
        termination = 'turn_over'; break;
      }
      if (processes > maxProcesses) { termination = 'max_processes'; break; }
    }

    const lastObs = initObs();
    oppLpEnd = lastObs.opponent?.lp ?? oppLpEnd;
    youLpEnd = lastObs.you?.lp ?? youLpEnd;
    endTurn = turnState.turn ?? null;
    endPhase = turnState.phase ?? null;
    if (termination === 'duel_end') {
      weWon = winner !== null ? winner === viewPlayer : ((oppLpEnd ?? 1) <= 0);
    } else {
      weWon = false;
    }
    if (!stuck && (termination === 'turn_over' || termination === 'max_decisions')) {
      stuck = null;
    }
    return {
      ok: true,
      we_won: weWon,
      winner, win_reason: winReason,
      termination,
      damage_dealt: damageDealt,
      damage_events: damageEvents,
      opp_lp_start: oppLpStart, opp_lp_end: oppLpEnd,
      opp_lp_delta: (oppLpStart !== null && oppLpEnd !== null) ? oppLpStart - oppLpEnd : null,
      you_lp_start: youLpStart, you_lp_end: youLpEnd,
      start_turn: startTurn, end_turn: endTurn,
      start_phase: startPhase, end_phase: endPhase,
      decisions, via_counts: viaCounts,
      flow_steps_executed: flowSteps, flow_auto_executed: flowAutos, flow_completed: flowCompleted,
      stuck, errors, latency_ms: Date.now() - started, trace,
    };

    function apply(d: any, response: Uint8Array, ts: TurnState, vp: 0 | 1): ApplyOutcome {
      const out: ApplyOutcome = { pending: null, win: null, damage: 0, damageN: 0, retry: false, error: null };
      try { d.setResponse(response); } catch (e) { out.error = msg(e); return out; }
      for (let k = 0; k < 400; k++) {
        let r: any;
        try { r = d.process(); } catch (e) { out.error = msg(e); return out; }
        processes += 1;
        if (processes > maxProcesses) { out.error = 'max_processes'; return out; }
        const msgs = r.messages || [];
        for (const m of msgs) {
          applyMessageToTurnState(ts, m);
          if (m instanceof YGOProMsgRetry) out.retry = true;
          if (m instanceof YGOProMsgDamage) {
            if (m.player === 1 - vp) { out.damage += Number(m.value) || 0; out.damageN += 1; }
          }
          if (m instanceof YGOProMsgWin) out.win = { player: m.player, type: m.type };
          if (m instanceof YGOProMsgResponseBase) out.pending = m;
        }
        if (out.retry) return out;
        if (out.pending) return out;
        if (r.status === 2) return out;
        if ((!msgs || msgs.length === 0) && r.raw && r.raw.length === 0 && k > 50) break;
      }
      return out;
    }
  } catch (e) {
    errors.push('exception:' + msg(e));
    termination = 'engine_error';
    return {
      ok: false, we_won: false, winner, win_reason: winReason, termination,
      damage_dealt: damageDealt, damage_events: damageEvents,
      opp_lp_start: oppLpStart, opp_lp_end: oppLpEnd,
      opp_lp_delta: (oppLpStart !== null && oppLpEnd !== null) ? oppLpStart - oppLpEnd : null,
      you_lp_start: youLpStart, you_lp_end: youLpEnd,
      start_turn: startTurn, end_turn: endTurn, start_phase: startPhase, end_phase: endPhase,
      decisions, via_counts: viaCounts,
      flow_steps_executed: flowSteps, flow_auto_executed: flowAutos, flow_completed: flowCompleted,
      stuck, errors, latency_ms: Date.now() - started, trace,
    };
  } finally {
    try { if (duel) duel.endDuel(); } catch { /* ignore */ }
    removeCapturedOn(capturedListeners);
  }
}

interface ApplyOutcome {
  pending: any; win: { player: number | null; type: number | null } | null;
  damage: number; damageN: number; retry: boolean; error: string | null;
}

/** mirrors selfplay.deterministicUnsupportedResponse (non-flow WindBot prompts) */
function unsupportedResponse(apv: ActorPendingView): Uint8Array | null {
  const m: any = apv.msg;
  if (apv.prompt === 'select_unselect_card') {
    const selected = Number(m.unselectableCount) || 0;
    const minMet = selected >= (Number(m.min) || 0);
    if (m.finishable && minMet) return m.prepareResponse(null);
    if ((Number(m.selectableCount) || 0) > 0) return m.prepareResponse(IndexResponse(0));
    if (m.cancelable) return m.prepareResponse(null);
    return null;
  }
  if (apv.prompt === 'select_tribute') {
    const cards = Array.isArray(m.cards) ? m.cards : [];
    const n = Math.max(1, Number(m.min) || 1);
    if (cards.length >= n) return m.prepareResponse(cards.slice(0, n).map((_: any, i: number) => IndexResponse(i)));
    return null;
  }
  return mechanicDefaultResponse(m, apv.prompt);
}

function nameVia(v: string): string { return v; }
function msg(e: unknown): string { const s = e instanceof Error ? e.message : String(e); return s.length > 300 ? s.slice(0, 300) + '...' : s; }

/** flow.py::select_chain_auto_offer — chain offer whose name matches auto.select_chain.names */
export function selectChainAutoOffer(auto: any, offers: Offer[]): Offer | null {
  if (!auto || typeof auto !== 'object') return null;
  const spec = auto.select_chain;
  if (!spec || typeof spec !== 'object') return null;
  const names = spec.names || [];
  if (!Array.isArray(names)) return null;
  for (const nm of names) {
    for (const o of offers) {
      if (!o || String(o.kind || '') !== 'chain') continue;
      if (nameEntryMatchesOffer(nm, o)) return o;
    }
  }
  return null;
}
