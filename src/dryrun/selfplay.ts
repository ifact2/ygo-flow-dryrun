// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * L4 counterfactual self-play (see the private design notes).
 *
 * Replays a captured YRP from the start to a target decision, snapshots +
 * restores that duel state, checks restore equivalence, injects an alternative
 * legal choice, then lets BOTH seats act from their own per-actor playerView
 * (readSeatPrivate reads each seat's real hand/field via queryFieldCard).
 *
 * Only the recorded, real state is used: no hypothetical cards are injected.
 * The deterministic policy is greedy-standin-v1: it is a MECHANIC probe and is
 * explicitly NOT eligible as an opponent's real choice for verified_better
 * (policy_capability='greedy-standin-v1', opponent_had_choice=false).
 */
import { createHash } from 'node:crypto';
import {
  IndexResponse,
  OcgcoreCommonConstants,
  OcgcoreScriptConstants,
  YGOProMsgResponseBase,
  YGOProMsgRetry,
  YGOProMessages,
} from 'ygopro-msg-encode';
import {
  createOcgcoreDuelFromSnapshot,
  createOcgcoreWrapper,
} from '../create-ocgcore-wrapper';
import { createDuelFromYrp } from '../play-yrp';
import { buildPromptView, encodeChoice, promptOfMessage } from './offers';
import { mechanicDefaultResponse } from './mechanic-defaults';
import { removeCapturedOn, withProcessOnCapture } from './process-listeners';
import { cloneFlowState, newFlowState, tryExecute as flowTryExecute, peek as flowPeek, executeStep as flowExecuteStep, nameEntryMatchesOffer, type FlowState } from './flow-engine';
import type { DryrunInfra } from './dryrun';
import {
  applyMessageToTurnState,
  buildObs,
  type TurnState,
} from './observation';
import type { CardDatabase } from './cards';
import type {
  ActorPendingView,
  CounterfactualBranch,
  CounterfactualRequest,
  CounterfactualResult,
  DryrunObs,
  FlowDoc,
  Offer,
  SeatPrivateCard,
  SeatPrivateView,
  TraceEvent,
} from './types';

export const COUNTERFACTUAL_SCHEMA = 'ygo-counterfactual-result/1';
export const STANDIN_POLICY = 'greedy-standin-v1';
export const DEFAULT_MAX_DECISIONS = 1200;
const MAX_DECISIONS_CAP = 1200;
const REPLAY_MAX_PROCESSES = 500000;
const DRAIN_MAX_LOOPS = 2000;
const MAX_TRACE = 2000;

function sha256Hex(b: Uint8Array | string): string {
  return createHash('sha256').update(b).digest('hex');
}

function safeMessage(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s.length > 300 ? s.slice(0, 300) + '...' : s;
}

function attachReaders(duel: any, infra: DryrunInfra): void {
  const w = duel.ocgcoreWrapper;
  w.setScriptReader(infra.scriptReader);
  w.setCardReader(infra.cardReader);
  w.setMessageHandler(() => {
    /* messages arrive from duel.process() */
  });
}

function safeDispose(duel: any, wrapper?: any): void {
  try {
    if (duel && typeof duel.endDuel === 'function') duel.endDuel();
  } catch {
    /* ignore */
  }
  try {
    const w = wrapper || (duel && duel.ocgcoreWrapper);
    if (w && typeof w.finalize === 'function') w.finalize();
  } catch {
    /* ignore */
  }
}

const SEAT_LOCATIONS: Array<[keyof SeatPrivateView, number]> = [
  ['hand', OcgcoreScriptConstants.LOCATION_HAND],
  ['mzone', OcgcoreScriptConstants.LOCATION_MZONE],
  ['szone', OcgcoreScriptConstants.LOCATION_SZONE],
  ['grave', OcgcoreScriptConstants.LOCATION_GRAVE],
  ['removed', OcgcoreScriptConstants.LOCATION_REMOVED],
  ['extra', OcgcoreScriptConstants.LOCATION_EXTRA],
];

/** Real per-seat private view: queryFieldCard(player=seat) bypasses the
 * playerView masking which is what lets the reviewer take over both hands. */
export function readSeatPrivate(duel: any, seat: 0 | 1): SeatPrivateView {
  const Q = OcgcoreCommonConstants;
  const flag =
    Q.QUERY_CODE | Q.QUERY_ATTACK | Q.QUERY_DEFENSE | Q.QUERY_LEVEL | Q.QUERY_POSITION;
  const out: any = { seat, hand: [], mzone: [], szone: [], grave: [], removed: [], extra: [] };
  for (const [name, loc] of SEAT_LOCATIONS) {
    const q = duel.queryFieldCard({ player: seat, location: loc, queryFlag: flag });
    const cards = (q && q.cards) || [];
    out[name] = cards
      .filter((c: any) => c && !c.empty)
      .map((c: any) => ({
        code: c.code,
        controller: c.controller,
        location: c.location,
        sequence: c.sequence,
        position: c.position,
        level: c.level,
        attack: c.attack,
        defense: c.defense,
      }));
  }
  return out as SeatPrivateView;
}

export function readBothSeatsPrivate(duel: any): Record<string, SeatPrivateView> {
  return { '0': readSeatPrivate(duel, 0), '1': readSeatPrivate(duel, 1) };
}

export function seatPrivateDigest(duel: any): string {
  return sha256Hex(JSON.stringify(readBothSeatsPrivate(duel)));
}

export function handsWithNames(
  priv: Record<string, SeatPrivateView>,
  cardDb: CardDatabase,
): Record<string, Array<{ code: number; name: string }>> {
  const out: any = { '0': [], '1': [] };
  for (const seat of ['0', '1']) {
    out[seat] = ((priv[seat] as SeatPrivateView).hand || []).map((c: SeatPrivateCard) => ({
      code: c.code,
      name: cardDb.name(c.code),
    }));
  }
  return out;
}

export function publicObsDigest(obs: DryrunObs): Record<string, any> {
  const handCount = (side: any) =>
    Array.isArray(side && side.hand) ? side.hand.length : (side && side.hand_count) ?? null;
  return {
    turn: obs.turn ?? null,
    phase: obs.phase ?? null,
    turn_player: obs.turn_player ?? null,
    you: {
      lp: (obs.you && obs.you.lp) ?? null,
      hand_count: handCount(obs.you),
      monster_count: Array.isArray(obs.you && obs.you.monster_zones)
        ? obs.you!.monster_zones!.length
        : null,
      spell_count: Array.isArray(obs.you && obs.you.spell_zones)
        ? obs.you!.spell_zones!.length
        : null,
    },
    opponent: {
      lp: (obs.opponent && obs.opponent.lp) ?? null,
      hand_count: (obs.opponent && obs.opponent.hand_count) ?? null,
      monster_count: Array.isArray(obs.opponent && obs.opponent.monster_zones)
        ? obs.opponent!.monster_zones!.length
        : null,
      spell_count: Array.isArray(obs.opponent && obs.opponent.spell_zones)
        ? obs.opponent!.spell_zones!.length
        : null,
    },
    chain_length: Array.isArray(obs.chain) ? obs.chain.length : 0,
  };
}

function canonDigest(d: any): string {
  const side = (s: any) => ({
    lp: (s && s.lp) ?? null,
    hand_count: (s && s.hand_count) ?? null,
    monster_count: (s && s.monster_count) ?? null,
    spell_count: (s && s.spell_count) ?? null,
  });
  return JSON.stringify({
    turn: (d && d.turn) ?? null,
    phase: (d && d.phase) ?? null,
    turn_player: (d && d.turn_player) ?? null,
    you: side(d && d.you),
    opponent: side(d && d.opponent),
    chain_length: (d && d.chain_length) ?? null,
  });
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function chainPromptView(viewed: any, actor: 0 | 1, cardDb: CardDatabase): ActorPendingView {
  const chains = Array.isArray(viewed.chains) ? viewed.chains : [];
  const anyForced = chains.some((c: any) => c && (c.forced === 1 || c.forced === true));
  const offers: Offer[] = chains.map((c: any, i: number) => ({
    id: 'chain:' + i,
    kind: 'chain',
    card_id: c.code ?? null,
    label: '连锁 ' + (i + 1) + ': ' + (c.code ? cardDb.name(c.code) : '?') + ' desc=' + (c.desc ?? ''),
    desc: c.desc,
    forced: !!(c && (c.forced === 1 || c.forced === true)),
  }));
  if (!anyForced) {
    offers.push({ id: 'no', kind: 'no', label: '不连锁（放弃这次连锁机会）' });
  }
  return {
    actor,
    prompt: 'select_chain',
    params: { any_forced: anyForced },
    offers,
    chains,
    any_forced: anyForced,
    msg: viewed,
  };
}

/** Build the actor-specific prompt view.  IMPORTANT: raw pending is never viewed
 * globally; the caller passes the raw message and this function calls
 * raw.playerView(actor) exactly once for the responder. */
export function viewPendingFor(
  rawPending: any,
  actor: 0 | 1,
  cardDb: CardDatabase,
  expanded = false,
): ActorPendingView {
  const viewed = rawPending.playerView(actor);
  const prompt = promptOfMessage(viewed);
  // ygopro-msg-encode playerView() masks select_card cards of the other
  // controller by zeroing their code (maskedView). In the practice path
  // (expanded=true) restore the raw code so face-up targets (e.g. the
  // opponent's 时械神) keep a name instead of "unknown [seq 0]".
  if (expanded && prompt === 'select_card' && Array.isArray(viewed.cards) && Array.isArray(rawPending.cards)) {
    for (let i = 0; i < viewed.cards.length && i < rawPending.cards.length; i++) {
      if (!viewed.cards[i].code && rawPending.cards[i]) viewed.cards[i].code = rawPending.cards[i].code;
    }
  }
  if (prompt === 'select_chain') return chainPromptView(viewed, actor, cardDb);
  let pv: any = null;
  try {
    pv = buildPromptView(viewed, cardDb, actor, expanded);
  } catch {
    pv = null;
  }
  if (!pv) {
    return { actor, prompt, params: {}, offers: [], unsupported: true, msg: viewed };
  }
  return { actor, prompt, params: pv.params || {}, offers: pv.offers || [], msg: viewed };
}

export function encodeActorChoice(apv: ActorPendingView, ids: string[]): Uint8Array {
  if (apv.prompt === 'select_chain') {
    const id = ids[0];
    if (id === 'no') return apv.msg.prepareResponse(null);
    const m = /^chain:(\d+)$/.exec(String(id));
    if (!m) throw new Error('bad select_chain choice ' + id);
    return apv.msg.prepareResponse(IndexResponse(parseInt(m[1], 10)));
  }
  return encodeChoice(apv.msg, apv.prompt, apv.offers, ids);
}

function offerIds(apv: ActorPendingView): string[] {
  return (apv.offers || []).map((o) => o.id);
}

/** Deterministic stand-in (mechanic probe only; not a strength claim). */
export function greedyStandinChoice(apv: ActorPendingView): string[] {
  const p = apv.prompt;
  const offers = apv.offers || [];
  if (p === 'select_idle') {
    const order = ['activate', 'spsummon', 'summon', 'repos', 'mset', 'sset'];
    for (const kind of order) {
      const o = offers.find((x) => x.kind === kind);
      if (o) return [o.id];
    }
    if (offers.find((x) => x.id === 'battle')) return ['battle'];
    if (offers.find((x) => x.id === 'end')) return ['end'];
  }
  if (p === 'select_battle') {
    const atk = offers.find((x) => x.kind === 'attack');
    if (atk) return [atk.id];
    if (offers.find((x) => x.id === 'mp2')) return ['mp2'];
    if (offers.find((x) => x.id === 'end')) return ['end'];
  }
  if (p === 'select_chain') {
    const chains = apv.chains || [];
    const forcedIdx = chains.findIndex((c: any) => c && (c.forced === 1 || c.forced === true));
    if (forcedIdx >= 0) return ['chain:' + forcedIdx];
    return ['no'];
  }
  if (p === 'select_effect_yn') return ['yes'];
  if (p === 'select_yesno') return ['yes'];
  if (p === 'select_option') return [offers[0] ? offers[0].id : '0'];
  if (p === 'select_position') return [offers[0] ? offers[0].id : 'p:0'];
  if (p === 'select_card') {
    const min = Number(apv.params && apv.params.min) || 0;
    const max = Number(apv.params && apv.params.max) || min;
    const cancelable = !!(apv.params && apv.params.cancelable);
    let n = min;
    if (min === 0 && !cancelable) n = Math.min(1, max);
    return offers.slice(0, n).map((o) => o.id);
  }
  // 0.7.47 offers audit: keep the old mechanic-default semantics for the
  // stand-in path (otherwise exposing these prompts changes the flow-side
  // endgame regression behaviour).
  if (p === 'select_place' || p === 'select_disfield') {
    const m: any = apv.msg || {};
    const places = typeof m.getSelectablePlaces === 'function' ? (m.getSelectablePlaces() || []) : [];
    const count = Math.max(1, Number(m.count) || 1);
    if (places.length) return places.slice(0, count).map((_: any, i: number) => 'place:' + i);
  }
  if (p === 'select_unselect_card') {
    const m: any = apv.msg || {};
    const selected = Number(m.unselectableCount) || 0;
    if (m.finishable && selected >= (Number(m.min) || 0)) return ['finish'];
    if ((Number(m.selectableCount) || 0) > 0) return ['u:0'];
    if (m.cancelable) return ['cancel'];
    return ['finish'];
  }
  if (p === 'select_tribute') {
    const m: any = apv.msg || {};
    const n = Math.max(1, Number(m.min) || 1);
    const cards = Array.isArray(m.cards) ? m.cards : [];
    if (cards.length >= n) return cards.slice(0, n).map((_: any, i: number) => 't:' + i);
  }
  if (offers.length) return [offers[0].id];
  return [];
}

function deterministicUnsupportedResponse(apv: ActorPendingView): Uint8Array | null {
  try {
    const m = apv.msg;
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
      if (cards.length >= n) {
        return m.prepareResponse(cards.slice(0, n).map((_: any, i: number) => IndexResponse(i)));
      }
      return null;
    }
    return mechanicDefaultResponse(m, apv.prompt);
  } catch {
    return null;
  }
}

interface DrainOutcome {
  pending?: any;
  ended?: boolean;
  winner?: number | null;
  winReason?: number | null;
  retry?: boolean;
  stuck?: boolean;
  error?: string;
}

function drainUntilResponse(
  duel: any,
  turnState: TurnState,
  budget: { processes: number },
  maxProcesses: number,
): DrainOutcome {
  let next: any = null;
  let winner: number | null = null;
  let winReason: number | null = null;
  for (let k = 0; k < DRAIN_MAX_LOOPS; k++) {
    budget.processes += 1;
    if (budget.processes > maxProcesses) return { stuck: true };
    let r: any;
    try {
      r = duel.process();
    } catch (e) {
      return { error: safeMessage(e) };
    }
    const msgs = (r && r.messages) || [];
    for (const m of msgs) {
      applyMessageToTurnState(turnState, m);
      const nm = m && m.constructor ? m.constructor.name : '';
      if (nm === 'YGOProMsgWin') {
        if (typeof m.player === 'number') winner = m.player;
        if (typeof m.type === 'number') winReason = m.type;
      }
      if (m instanceof YGOProMsgRetry) return { retry: true };
      if (m instanceof YGOProMsgResponseBase) next = m;
    }
    if (next) return { pending: next };
    if (winner !== null) return { ended: true, winner, winReason };
    if (r && r.status === 2) return { ended: true, winner, winReason };
    if (r && r.raw && r.raw.length === 0 && k > 200) break;
  }
  return { stuck: true };
}

interface RolloutCounters {
  decisions: number;
  byActor: [number, number];
  meaningful: number;
  opponentChoiceStructural: number;
  autoDefaults: number;
  processes: number;
}

function branchStub(termination: string, extra?: Record<string, unknown>): CounterfactualBranch {
  return {
    alternative_legal: false,
    termination,
    winner: null,
    win_reason: null,
    opponent_had_choice: false,
    opponent_had_choice_structural: false,
    policy: STANDIN_POLICY,
    policy_capability: STANDIN_POLICY,
    decisions: 0,
    by_actor: { '0': 0, '1': 0 },
    meaningful_decisions: 0,
    opponent_choice_windows: 0,
    opponent_policy_choice_windows: 0,
    auto_defaults: 0,
    llm_calls: 0,
    engine_errors: [],
    ...(extra || {}),
  };
}

function errorResult(
  base: Record<string, unknown>,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): CounterfactualResult {
  return {
    schema: COUNTERFACTUAL_SCHEMA,
    ok: false,
    ...base,
    restore: { obs_equal: false, seat_private_equal: false },
    branch: branchStub('invalid', { engine_errors: [] }),
    errors: [{ code, reason: code, message }],
    ...(extra || {}),
  };
}

export async function runCounterfactual(
  req: CounterfactualRequest,
  infra: DryrunInfra,
): Promise<CounterfactualResult> {
  const started = Date.now();
  const base: Record<string, unknown> = {
    proposal_id: req && req.proposal_id,
    duel_id: req && req.duel_id,
    view_player: req && req.view_player,
    actual_result: (req && req.actual_result) || null,
    full_information: req && req.selfplay ? !!req.selfplay.full_information : true,
  };
  if (!req || req.schema !== 'ygo-counterfactual-request/1') {
    return errorResult(base, 'bad_request', 'schema must be ygo-counterfactual-request/1');
  }
  const viewPlayer = req.view_player;
  if (viewPlayer !== 0 && viewPlayer !== 1) {
    return errorResult(base, 'bad_request', 'view_player must be 0 or 1');
  }
  const ck = req.checkpoint || ({} as any);
  if (ck.kind !== 'replay') {
    return errorResult(base, 'checkpoint_kind_unsupported', 'only checkpoint.kind=replay is implemented');
  }
  if (!ck.yrp_b64 || typeof ck.yrp_b64 !== 'string') {
    return errorResult(base, 'bad_request', 'checkpoint.yrp_b64 is required for replay');
  }
  let yrpBytes: Buffer;
  try {
    yrpBytes = Buffer.from(ck.yrp_b64, 'base64');
  } catch (e) {
    return errorResult(base, 'bad_request', 'bad yrp_b64');
  }
  if (!yrpBytes.length) return errorResult(base, 'bad_request', 'empty yrp');
  const yrpSha = sha256Hex(yrpBytes);
  if (ck.yrp_sha256 && ck.yrp_sha256 !== yrpSha) {
    return errorResult(base, 'yrp_sha_mismatch', 'yrp_sha256 does not match yrp_b64');
  }
  base.yrp_sha256 = yrpSha;
  const maxDecisions = Math.max(
    1,
    Math.min(
      MAX_DECISIONS_CAP,
      Number(req.options?.max_decisions ?? req.selfplay?.max_decisions ?? DEFAULT_MAX_DECISIONS) ||
        DEFAULT_MAX_DECISIONS,
    ),
  );
  const maxProcesses = REPLAY_MAX_PROCESSES;
  const target = req.target || {};
  const alt = req.alternative || {};

  let replayWrapper: any = null;
  let replayDuel: any = null;
  let match: any = null;
  let replayInfoOut: any = null;
  let replayListeners: Array<[string, any]> = [];
  try {
    replayWrapper = await withProcessOnCapture(() => createOcgcoreWrapper(), replayListeners);
    replayWrapper.setScriptReader(infra.scriptReader);
    replayWrapper.setCardReader(infra.cardReader);
    replayWrapper.setMessageHandler(() => {});
    const created = createDuelFromYrp(replayWrapper, new Uint8Array(yrpBytes));
    replayDuel = created.duel;
    const responses: any[] = (created.yrp.responses || []).slice();
    const totalResponses = responses.length;
    const turnState: TurnState = {};
    const budget = { processes: 0 };
    let responsesConsumed = 0;
    let baseMatches = 0;
    let exactMatches = 0;
    let firstBase: any = null;
    let firstExact: any = null;
    let sawDuelEnd = false;
    let offeredMatchIds: string | null = null;

    scan: for (let step = 0; step < maxProcesses; step++) {
      budget.processes += 1;
      let r: any;
      try {
        r = replayDuel.process();
      } catch (e) {
        break;
      }
      const msgs = (r && r.messages) || [];
      for (const m of msgs) {
        applyMessageToTurnState(turnState, m);
        const nm = m && m.constructor ? m.constructor.name : '';
        if (nm === 'YGOProMsgWin') sawDuelEnd = true;
        if (!(m instanceof YGOProMsgResponseBase)) continue;
        const prompt = promptOfMessage(m);
        let actor = -1;
        try {
          actor = m.responsePlayer();
        } catch {
          actor = -1;
        }
        const promptOk = !target.prompt || prompt === target.prompt;
        let obs: DryrunObs | null = null;
        let obsOk = true;
        if (target.observation) {
          try {
            obs = buildObs(replayDuel.queryFieldInfo().field, viewPlayer, turnState, { duel: replayDuel, cardDb: infra.cardDb });
            obsOk = canonDigest(publicObsDigest(obs)) === canonDigest(target.observation);
          } catch {
            obsOk = false;
          }
        }
        if (promptOk && obsOk) {
          // View a CLONE of the payload for the offer fingerprint; the original
          // response message must stay raw for the recorded answer / later use.
          let ids: string[] = [];
          try {
            const clone = YGOProMessages.getInstanceFromPayload(m.toPayload());
            const apv = viewPendingFor(clone, actor === 0 ? 0 : 1, infra.cardDb);
            ids = offerIds(apv);
          } catch {
            ids = [];
          }
          let offersOk = true;
          if (Array.isArray(target.offer_ids)) offersOk = sameIds(ids, target.offer_ids);
          if (offeredMatchIds === null) offeredMatchIds = ids.join(',');
          baseMatches += 1;
          if (!obs) {
            try {
              obs = buildObs(replayDuel.queryFieldInfo().field, viewPlayer, turnState);
            } catch {
              obs = null;
            }
          }
          if (offersOk) {
            exactMatches += 1;
            if (!firstExact) {
              let snapshot: Uint8Array;
              try {
                snapshot = replayDuel.snapshot();
              } catch (e) {
                snapshot = new Uint8Array();
              }
              let priv: any = null;
              try {
                priv = readBothSeatsPrivate(replayDuel);
              } catch {
                priv = null;
              }
              firstExact = {
                prompt,
                actor,
                responseIndex: responsesConsumed + 1,
                snapshot,
                payload: Buffer.from(m.toPayload()),
                turnState: { ...turnState },
                obsDigest: obs ? publicObsDigest(obs) : null,
                obsJson: obs ? JSON.stringify(obs) : null,
                privJson: priv ? JSON.stringify(priv) : null,
                priv,
                recordedResponse: responses.length ? Buffer.from(responses[0]) : null,
                offers: ids,
              };
            }
          } else if (!firstBase) {
            let snapshot: Uint8Array;
            try {
              snapshot = replayDuel.snapshot();
            } catch (e) {
              snapshot = new Uint8Array();
            }
            let priv: any = null;
            try {
              priv = readBothSeatsPrivate(replayDuel);
            } catch {
              priv = null;
            }
            firstBase = {
              prompt,
              actor,
              responseIndex: responsesConsumed + 1,
              snapshot,
              payload: Buffer.from(m.toPayload()),
              turnState: { ...turnState },
              obsDigest: obs ? publicObsDigest(obs) : null,
              obsJson: obs ? JSON.stringify(obs) : null,
              privJson: priv ? JSON.stringify(priv) : null,
              priv,
              offers: ids,
            };
          }
        }
        const resp = responses.shift();
        if (resp === undefined) {
          break scan;
        }
        responsesConsumed += 1;
        try {
          replayDuel.setResponse(resp);
        } catch (e) {
          break scan;
        }
      }
      if (sawDuelEnd) break;
      if (r && r.status === 2) break;
      if (r && r.raw && r.raw.length === 0 && step > 500) break;
    }

    const replayInfo = {
      processes: budget.processes,
      responses_consumed: responsesConsumed,
      total_responses: totalResponses,
      base_matches: baseMatches,
      exact_matches: exactMatches,
      response_index: firstExact ? firstExact.responseIndex : null,
      target_prompt: target.prompt || null,
      decision_id: target.decision_id || null,
      obs_seq: target.obs_seq ?? null,
      state_version: target.state_version ?? null,
    };
    replayInfoOut = replayInfo;
    if (exactMatches === 1) match = firstExact;
    else if (exactMatches === 0 && baseMatches === 1) match = firstBase;
    else if (exactMatches === 0 && baseMatches === 0) {
      return errorResult(base, 'checkpoint_not_found', 'no replay response window matched the target', {
        replay: replayInfo,
        target_offer_ids_seen: offeredMatchIds,
      });
    } else if (exactMatches > 1) {
      return errorResult(base, 'checkpoint_ambiguous', 'more than one replay window matched the target', {
        replay: replayInfo,
      });
    } else {
      return errorResult(base, 'checkpoint_ambiguous', 'base observation matched multiple windows', {
        replay: replayInfo,
      });
    }
    if (!match) return errorResult(base, 'checkpoint_not_found', 'no match');
    if (!match.snapshot || match.snapshot.length === 0) {
      return errorResult(base, 'snapshot_failed', 'snapshot of the matched point is empty', { replay: replayInfo });
    }
    if (match.actor !== viewPlayer) {
      return errorResult(base, 'target_actor_mismatch', 'target pending responder is not view_player', {
        replay: replayInfo,
        target_responder: match.actor,
      });
    }
  } finally {
    safeDispose(replayDuel, replayWrapper);
    removeCapturedOn(replayListeners);
  }

  // ---- restore from the matched snapshot and verify equivalence ----------
  let restored: any = null;
  let restoreListeners: Array<[string, any]> = [];
  let altLegal = false;
  let appliedAlternative = false;
  let alternativeReason: string | null = null;
  let restoreOut: Record<string, any> | null = null;
  try {
    try {
      restored = await withProcessOnCapture(
        () => createOcgcoreDuelFromSnapshot(match.snapshot),
        restoreListeners,
      );
      attachReaders(restored, infra);
    } catch (e) {
      return errorResult(base, 'restore_failed', safeMessage(e));
    }
    let restoredObs: any = null;
    let restoredPriv: any = null;
    try {
      restoredObs = buildObs(restored.queryFieldInfo().field, viewPlayer, { ...match.turnState }, { duel: restored, cardDb: infra.cardDb });
    } catch (e) {
      restoredObs = null;
    }
    try {
      restoredPriv = readBothSeatsPrivate(restored);
    } catch (e) {
      restoredPriv = null;
    }
    const obsEqual = !!restoredObs && JSON.stringify(restoredObs) === match.obsJson;
    const privEqual = !!restoredPriv && JSON.stringify(restoredPriv) === match.privJson;
    let hands: any = null;
    try {
      if (restoredPriv) hands = handsWithNames(restoredPriv, infra.cardDb);
    } catch {
      hands = null;
    }
    restoreOut = {
      obs_equal: obsEqual,
      seat_private_equal: privEqual,
      seat_private_sha256_before: match.privJson ? sha256Hex(match.privJson) : null,
      seat_private_sha256_after: restoredPriv ? sha256Hex(JSON.stringify(restoredPriv)) : null,
      obs_digest: match.obsDigest,
      method: 'replay_point_snapshot_then_restore',
      target_obs_matched: true,
      hands,
      full_information: true,
    };
    if (!obsEqual || !privEqual) {
      return {
        schema: COUNTERFACTUAL_SCHEMA,
        ok: false,
        ...base,
        restore: restoreOut,
        branch: branchStub('invalid'),
        errors: [{ code: obsEqual ? 'restore_private_mismatch' : 'restore_obs_mismatch' }],
        replay: {
          processes: 0,
          response_index: match.responseIndex,
          decision_id: target.decision_id || null,
          obs_seq: target.obs_seq ?? null,
        },
      };
    }

    // ---- the alternative is a legal offer at the target -----------------
    let raw: any;
    try {
      raw = YGOProMessages.getInstanceFromPayload(match.payload);
    } catch (e) {
      return errorResult(base, 'pending_decode_failed', safeMessage(e), { restore: restoreOut });
    }
    if (!raw || typeof raw.responsePlayer !== 'function') {
      return errorResult(base, 'pending_decode_failed', 'pending is not a response request', { restore: restoreOut });
    }
    const actor = raw.responsePlayer();
    let apv: ActorPendingView;
    try {
      apv = viewPendingFor(raw, actor, infra.cardDb);
    } catch (e) {
      return errorResult(base, 'pending_view_failed', safeMessage(e), { restore: restoreOut });
    }
    let choice = Array.isArray(alt.choice) ? alt.choice.map(String) : null;
    const idsAtTarget = offerIds(apv);
    let flowState: FlowState | null = null;
    let flowUsed = false;
    let flowSteps = 0;
    let flowAutos = 0;
    let flowCompleted = false;
    let flowInterrupted: string | null = null;
    let flowErrorDetail: string | null = null;
    let flowId: string | null = null;
    if ((!choice || !choice.length) && alt.flow && typeof alt.flow === 'object') {
      // 0.7.13: alternative.flow — the pre-written ygo-flow/1 drives view_player's
      // future choices (solitaire / prewritten-line validation), opponent stays greedy.
      try {
        flowUsed = true;
        flowId = typeof (alt.flow as any).id === 'string' ? (alt.flow as any).id : null;
        flowState = newFlowState(alt.flow as FlowDoc);
        const flowObs = match.obsJson ? JSON.parse(match.obsJson) : null;
        const ftr: any = flowTryExecute(flowState, apv.prompt, apv.params, (apv.offers || []) as Offer[], flowObs);
        flowSteps = flowState.steps_executed || 0;
        flowAutos = flowState.auto_executed || 0;
        if (ftr.kind === 'step' || ftr.kind === 'auto') {
          choice = ftr.choice || [];
        } else {
          return errorResult(base, 'alternative_flow_unmapped',
            'alternative.flow next step does not map at the target prompt (' + String(ftr.reason || ftr.kind) + ')',
            { restore: restoreOut });
        }
      } catch (e) {
        return errorResult(base, 'alternative_flow_invalid', safeMessage(e), { restore: restoreOut });
      }
    }
    if (!choice || !choice.length) {
      return errorResult(base, 'alternative_missing', 'alternative.choice (or alternative.flow) is required', { restore: restoreOut });
    }
    const unknown = choice.filter((x) => !idsAtTarget.includes(x));
    const dup = new Set(choice).size !== choice.length;
    let countOk = true;
    if (apv.prompt !== 'select_card') countOk = choice.length === 1;
    else {
      const mn = Number(apv.params?.min) || 0;
      const mx = Number(apv.params?.max) || 99;
      countOk = choice.length >= mn && choice.length <= mx;
    }
    if (unknown.length || dup || !countOk) {
      return {
        schema: COUNTERFACTUAL_SCHEMA,
        ok: false,
        ...base,
        restore: restoreOut,
        branch: branchStub('invalid'),
        target: { prompt: apv.prompt, actor, offers: idsAtTarget, requested: choice },
        errors: [{
          code: unknown.length ? 'alternative_not_legal_at_target' : (!countOk ? 'alternative_count_invalid' : 'alternative_duplicate_ids'),
          unknown,
        }],
      };
    }
    altLegal = true;
    let altResponse: Uint8Array;
    try {
      altResponse = encodeActorChoice(apv, choice);
    } catch (e) {
      return errorResult(base, 'alternative_encode_failed', safeMessage(e), { restore: restoreOut });
    }
    if (!flowUsed && match.recordedResponse && Buffer.compare(Buffer.from(altResponse), match.recordedResponse) === 0) {
      return {
        schema: COUNTERFACTUAL_SCHEMA,
        ok: false,
        ...base,
        restore: restoreOut,
        branch: branchStub('invalid', { alternative_legal: false }),
        target: { prompt: apv.prompt, actor, offers: idsAtTarget, requested: choice },
        errors: [{ code: 'alternative_equals_recorded' }],
      };
    }

    // ---- self-play both seats from the restored duel --------------------
    const counters: RolloutCounters = {
      decisions: 0,
      byActor: [0, 0],
      meaningful: 0,
      opponentChoiceStructural: 0,
      autoDefaults: 0,
      processes: 0,
    };
    const trace: TraceEvent[] = [];
    const pushTrace = (e: any) => {
      if (trace.length < MAX_TRACE) trace.push(e as TraceEvent);
    };
    const engineErrors: string[] = [];
    let termination = 'max_decisions';
    let winner: number | null = null;
    let winReason: number | null = null;
    let pending: any = null;
    let terminal = false;
    let unsupportedPrompt: string | null = null;
    const policyCapability: string = STANDIN_POLICY;

    const applyResponseAndDrain = (resp: Uint8Array): DrainOutcome => {
      try {
        restored.setResponse(resp);
      } catch (e) {
        engineErrors.push('set_response_exception:' + safeMessage(e));
        return { error: safeMessage(e) };
      }
      return drainUntilResponse(restored, match.turnState, counters, maxProcesses);
    };

    // 1) the injected alternative response at the target window
    appliedAlternative = true;
    counters.decisions = 1;
    counters.byActor[actor] = (counters.byActor[actor] || 0) + 1;
    counters.meaningful += idsAtTarget.length >= 2 ? 1 : 0;
    pushTrace({
      seq: 1,
      event: 'alternative',
      actor,
      prompt: apv.prompt,
      offered: idsAtTarget.slice(0, 20),
      choice,
      via: 'injected-alternative',
    });
    let dr: DrainOutcome = applyResponseAndDrain(altResponse);
    if (dr.error) {
      engineErrors.push('process_exception');
      termination = 'engine_error';
      terminal = true;
    } else if (dr.retry) {
      engineErrors.push('engine_retry');
      termination = 'engine_retry';
      terminal = true;
    } else if (dr.stuck) {
      engineErrors.push('engine_stuck');
      termination = 'engine_stuck';
      terminal = true;
    } else if (dr.ended) {
      termination = 'duel_end';
      winner = dr.winner ?? null;
      winReason = dr.winReason ?? null;
      terminal = true;
    } else {
      pending = dr.pending;
    }

    while (!terminal) {
      if (counters.decisions >= maxDecisions) {
        termination = 'max_decisions';
        break;
      }
      if (!pending) {
        engineErrors.push('no_pending');
        termination = 'engine_error';
        break;
      }
      let a: number;
      try {
        a = pending.responsePlayer();
      } catch {
        engineErrors.push('response_player_failed');
        termination = 'engine_error';
        break;
      }
      const ap: ActorPendingView = viewPendingFor(pending, a === 0 ? 0 : 1, infra.cardDb);
      let obsBrief: any = null;
      try {
        const ob = buildObs(restored.queryFieldInfo().field, viewPlayer, match.turnState, { duel: restored, cardDb: infra.cardDb });
        obsBrief = { phase: ob.phase, turn: ob.turn, my_lp: (ob.you || {}).lp, opp_lp: (ob.opponent || {}).lp,
          my_m: ((ob.you || {}).monster_zones || []).length, my_s: ((ob.you || {}).spell_zones || []).length };
      } catch { obsBrief = null; }
      const countBefore = counters.decisions;
      counters.decisions += 1;
      counters.byActor[a] = (counters.byActor[a] || 0) + 1;
      const forcedChain = ap.prompt === 'select_chain' && !!ap.any_forced;
      const meaningful = (ap.offers || []).length >= 2 && !forcedChain;
      if (meaningful) counters.meaningful += 1;
      if (ap.unsupported) {
        const mresp = deterministicUnsupportedResponse(ap);
        if (!mresp) {
          unsupportedPrompt = ap.prompt;
          termination = 'unsupported_prompt';
          break;
        }
        counters.autoDefaults += 1;
        pushTrace({
          seq: counters.decisions,
          event: 'mechanic_auto',
          actor: a,
          prompt: ap.prompt,
          via: 'mechanic_default',
        });
        dr = applyResponseAndDrain(mresp);
        if (dr.error) { engineErrors.push('process_exception'); termination = 'engine_error'; break; }
        if (dr.retry) { engineErrors.push('engine_retry'); termination = 'engine_retry'; break; }
        if (dr.stuck) { engineErrors.push('engine_stuck'); termination = 'engine_stuck'; break; }
        if (dr.ended) { termination = 'duel_end'; winner = dr.winner ?? null; winReason = dr.winReason ?? null; break; }
        pending = dr.pending;
        continue;
      }
      let chosen: string[] = [];
      let viaFlow = false;
      let flowStepOp: string | undefined;
      if (flowState && a === viewPlayer) {
        let fobs: any = null;
        try { fobs = buildObs(restored.queryFieldInfo().field, viewPlayer, match.turnState); } catch { fobs = null; }
        if (ap.prompt === 'select_chain') {
          // 0.7.19 fork gating = manager.internal_decide exactly:
          //   _nxt = peek(flow); _ok = select_chain_offer_for(_nxt, offers) != None
          //     or auto.select_chain names match.
          // Only then does the flow attempt tryExecute (no optional-step skipping
          // just because a chain window opened -> stops main1/battle-start drift).
          let _ok = false;
          try {
            const nxt = flowPeek(flowState, fobs);
            if (nxt) {
              const r0: any = flowExecuteStep(nxt as any, 'select_chain', ap.params, (ap.offers || []) as Offer[], fobs);
              if (r0 && r0.ok) _ok = true;
            }
            if (!_ok) {
              const names = ((flowState as any).auto && (flowState as any).auto.select_chain && (flowState as any).auto.select_chain.names) || [];
              if (Array.isArray(names) && names.length) {
                for (const o of ((ap.offers || []) as Offer[])) {
                  if (o && (o as any).kind === 'chain' && names.some((nm: unknown) => nameEntryMatchesOffer(nm, o as Offer))) { _ok = true; break; }
                }
              }
            }
          } catch { _ok = false; }
          if (_ok) {
            let trial: FlowState | null = null;
            try { trial = cloneFlowState(flowState); } catch { trial = null; }
            let fr: any = null;
            if (trial) {
              try { fr = flowTryExecute(trial, ap.prompt, ap.params, (ap.offers || []) as Offer[], fobs); }
              catch { fr = null; }
            }
            if (fr && (fr.kind === 'step' || fr.kind === 'auto')) {
              flowState = trial;
              chosen = fr.choice || [];
              viaFlow = true;
              if (fr.kind === 'step' && fr.step) flowStepOp = String(fr.step.op);
              flowSteps = flowState.steps_executed || flowSteps;
              flowAutos = flowState.auto_executed || flowAutos;
            }
          }
        } else {
          let fr: any = null;
          try { fr = flowTryExecute(flowState, ap.prompt, ap.params, (ap.offers || []) as Offer[], fobs); }
          catch (e) { fr = { kind: 'interrupt', reason: 'flow_engine_error', detail: safeMessage(e) }; }
          flowSteps = flowState.steps_executed || flowSteps;
          flowAutos = flowState.auto_executed || flowAutos;
          if (fr.kind === 'step' || fr.kind === 'auto') {
            chosen = fr.choice || [];
            viaFlow = true;
            if (fr.kind === 'step' && fr.step) flowStepOp = String(fr.step.op);
          } else if (fr.kind === 'done') {
            flowState = null;
            flowCompleted = true;
            // plan exhausted -> greedy standin continues the game to a verdict
          } else {
            flowInterrupted = String(fr.reason || 'interrupt');
            flowErrorDetail = String(fr.detail || '').slice(0, 200);
            termination = 'flow_interrupted';
            break;
          }
        }
      }
      if (!viaFlow) {
        try {
          chosen = greedyStandinChoice(ap);
          if (!chosen.length && ap.prompt !== 'select_card') throw new Error('no standin choice');
          const allLegal = chosen.every((id) => offerIds(ap).includes(id));
          if (!allLegal) throw new Error('standin chose illegal offer');
        } catch (e) {
          engineErrors.push('policy_choice_failed:' + safeMessage(e));
          termination = 'policy_error';
          break;
        }
      }
      let resp: Uint8Array;
      try {
        resp = encodeActorChoice(ap, chosen);
      } catch (e) {
        engineErrors.push('choice_encode_error');
        termination = 'encode_error';
        break;
      }
      if (a !== viewPlayer && meaningful) counters.opponentChoiceStructural += 1;
      const _choiceLabel = chosen.map((id) => {
        const oo: any = (ap.offers || []).find((o: any) => o.id === id);
        return oo ? String(oo.label || '').slice(0, 90) : id;
      }).join('; ');
      pushTrace({
        seq: counters.decisions,
        event: 'policy',
        actor: a,
        prompt: ap.prompt,
        offers_count: (ap.offers || []).length,
        offer_ids: offerIds(ap).slice(0, 20),
        choice: chosen,
        meaningful,
        any_forced: ap.prompt === 'select_chain' ? !!ap.any_forced : undefined,
        via: viaFlow ? 'flow' : 'standin',
        step_op: flowStepOp,
        obs_brief: obsBrief,
        choice_label: _choiceLabel,
      });
      dr = applyResponseAndDrain(resp);
      if (dr.error) { engineErrors.push('process_exception'); termination = 'engine_error'; break; }
      if (dr.retry) { engineErrors.push('engine_retry'); termination = 'engine_retry'; break; }
      if (dr.stuck) { engineErrors.push('engine_stuck'); termination = 'engine_stuck'; break; }
      if (dr.ended) { termination = 'duel_end'; winner = dr.winner ?? null; winReason = dr.winReason ?? null; break; }
      pending = dr.pending;
      void countBefore;
    }

    const structural = counters.opponentChoiceStructural > 0;
    const branch: CounterfactualBranch = {
      alternative_legal: altLegal,
      termination,
      winner,
      win_reason: winReason,
      opponent_had_choice: structural && policyCapability === 'llm-takeover',
      opponent_had_choice_structural: structural,
      policy: STANDIN_POLICY,
      policy_capability: policyCapability,
      decisions: counters.decisions,
      by_actor: { '0': counters.byActor[0], '1': counters.byActor[1] },
      meaningful_decisions: counters.meaningful,
      opponent_choice_windows: counters.opponentChoiceStructural,
      opponent_policy_choice_windows: counters.opponentChoiceStructural,
      auto_defaults: counters.autoDefaults,
      llm_calls: 0,
        engine_errors: engineErrors,
      processes: counters.processes,
      unsupported_prompt: unsupportedPrompt,
      full_information: true,
      ...(flowUsed ? { flow: { used: true, flow_id: flowId, steps_executed: flowSteps,
        auto_executed: flowAutos, completed: flowCompleted, interrupted: flowInterrupted,
        error_detail: flowErrorDetail } } : {}),
    };
    const traceDigest = sha256Hex(JSON.stringify(trace));
    return {
      schema: COUNTERFACTUAL_SCHEMA,
      ok: true,
      ...base,
      restore: restoreOut,
      branch,
      target: {
        decision_id: target.decision_id || null,
        obs_seq: target.obs_seq ?? null,
        state_version: target.state_version ?? null,
        prompt: apv.prompt,
        actor,
        response_index: match.responseIndex,
        offered_ids: idsAtTarget,
        alternative: choice,
        previous_choice_equals_alternative: false,
      },
      replay: replayInfoOut || {
        response_index: match.responseIndex,
        decision_id: target.decision_id || null,
        obs_seq: target.obs_seq ?? null,
      },
      trace_digest: traceDigest,
      trace,
      latency_ms: Date.now() - started,
      engine: { policy: STANDIN_POLICY, policy_capability: policyCapability, full_information: true },
    };
  } catch (e) {
    return errorResult(base, 'internal_error', safeMessage(e));
  } finally {
    safeDispose(restored);
    removeCapturedOn(restoreListeners);
  }
}
