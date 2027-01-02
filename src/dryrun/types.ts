// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import type { ResolutionInfo } from './resolution';

/**
 * ygo-dryrun/1 types — shared by the in-process library, the HTTP sidecar and
 * the integration contract (docs/20261227-core-dryrun-contract.md).
 */

export type JsonValue =
  | null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface OfferCard {
  known?: boolean;
  id?: number;
  name?: string;
  types?: string[];
  atk?: number;
  def?: number;
  level?: number;
  seq?: number;
  controller?: string;
  position?: string;
  /** engine location (deck=1 hand=2 mzone=4 szone=8 grave=16 banished=32 extra=64 fzone=256 pzone=512) */
  location?: number;
}

export interface Offer {
  id: string;
  kind: string;
  label?: string;
  card?: OfferCard;
  desc?: number;
  card_id?: number;
  [key: string]: unknown;
}

/**
 * Observation subset used by the ygo-flow/1 state conditions. Field names follow
 * the WindBot observation shape consumed by ygo_flow/policy.py::_cond.
 */
/** One card as the ygo-flow/1 state conditions see it (subset of the live observation). */
export interface DryrunObsCard {
  known?: boolean;
  id?: number;
  name?: string;
  types?: string[];
  atk?: number;
  def?: number;
  level?: number;
  seq?: number;
  position?: string;
  controller?: string;
  [key: string]: unknown;
}

export interface DryrunObsSide {
  lp?: number;
  hand?: DryrunObsCard[];
  hand_count?: number;
  monster_zones?: DryrunObsCard[];
  spell_zones?: DryrunObsCard[];
  graveyard?: DryrunObsCard[];
  extra_deck?: DryrunObsCard[];
  banished?: DryrunObsCard[];
  deck_count?: number;
  [key: string]: unknown;
}

export interface DryrunObs {
  turn?: number;
  phase?: string;
  turn_player?: 'you' | 'opponent';
  you?: DryrunObsSide;
  opponent?: DryrunObsSide;
  chain?: unknown[];
}

export type FlowCondition = Record<string, unknown>;

export interface FlowStep {
  op: string;
  optional?: boolean;
  when?: FlowCondition;
  then?: FlowStep[];
  else?: FlowStep[];
  steps?: FlowStep[];
  times?: number;
  max_iters?: number;
  card?: string;
  card_id?: number;
  name_contains?: string[];
  text_contains?: string;
  desc_contains?: string;
  prefer?: 'max_atk' | 'min_atk' | 'first';
  direct_only?: boolean;
  count?: 'min' | 'max' | number;
  names?: string[];
  hint_name?: string;
  index?: number;
  offer?: number;
  zone?: string | number;
  location?: string | number;
  position?: string;
  /** 2027-01-01 phase anchor (`phase <name> { ... }` / `opp phase <name>`). */
  phase?: string;
  owner?: 'you' | 'opponent';
  on_mismatch?: 'skip' | 'interrupt';
  [key: string]: unknown;
}

export interface FlowDoc {
  schema?: string;
  id?: string;
  deck?: string;
  description?: string;
  when?: FlowCondition;
  require?: FlowCondition;
  auto?: {
    select_card?: { count?: 'min' | 'max' | number; names?: string[]; hint_name?: string };
    select_option?: { index?: number };
    select_effect_yn?: { yes?: boolean };
    select_position?: { position?: string };
    [key: string]: unknown;
  };
  steps: FlowStep[];
  [key: string]: unknown;
}

/** Opponent interruption hypothesis (L2). All fields except id/action optional. */
export interface Hypothesis {
  id: string;
  description?: string;
  /**
   * WHEN. Both counters are measured from the snapshot moment.
   *  - window: 1-based ordinal of opponent select_chain windows
   *  - after_step: at least this many flow primitive steps executed (1-based)
   * With at omitted the hypothesis fires at the first opponent chain window
   * where the action matches an actual legal chain offer.
   */
  at?: { window?: number; after_step?: number };
  action: {
    kind: 'activate' | 'pass';
    card_id?: number;
    card?: string;
    name_contains?: string;
    desc?: number;
    index?: number;
  };
}

export interface DisruptionContext {
  /** 我方剩余回合外干扰清单（host-provided structure; dryrun only passes it through / echoes it） */
  own_remaining?: unknown[];
  /** 对方已知康清单（同上） */
  opponent_known?: unknown[];
  [key: string]: unknown;
}

export interface DuelContext {
  /** Ingame player index (0|1) of the flow owner ("you"). Required. */
  view_player: 0 | 1;
  /** WindBot phase name ("Main1"...) or numeric ocgcore phase bit. */
  phase?: string | number;
  /** Ingame player index of the turn player (room.turnIngamePos). */
  turn_player?: number;
  /** Optional room.turnCount for display only. */
  turn?: number;
  /** host-provided disruption context; dry-run only passes it through and echoes it without interpreting entries */
  disruptions?: DisruptionContext;
}

export interface DryrunOptions {
  /** max decisions (response requests) processed; safety valve */
  max_decisions?: number;
  /** max total primitive-flow step executions */
  max_step_executions?: number;
  /** max engine process() calls */
  max_processes?: number;
  /** m33: enumerate every opponent response window into static_evidence (default OFF). */
  static_confidence?: boolean;
  /** 2026-12-31: optimistic-unknown mode.  Unknown conditions are treated as
   * true and declared cards are assumed present in hidden decks.  Whether a
   * consumed unknown value becomes an actual assumption now depends on the
   * flow's later references (see premises.ts / assumptions + notes). */
  optimistic_unknown?: boolean;
  /** 2026-12-31 default decision chain: ordered overrides per flow-internal
   * default occurrence (select_place / own select_chain window).  An entry
   * {occurrence, prompt, source:'exp_default', choice:[...], script, confidence}
   * replaces the mechanical default at that occurrence; source:'mechanic' is a
   * frozen sentinel that keeps the program default for that occurrence. */
  default_overrides?: Array<{
    occurrence?: number; prompt?: string; source?: string; choice?: string[];
    script?: string; confidence?: number;
  }>;
  /** Report every flow-internal default point as baseline.default_events
   * (offers/params/observation/mechanical_choice) so the Python side can
   * resolve it with the same experience chain as runtime. */
  track_defaults?: boolean;
  /** Live session recent_decisions seed: lets compile-time script evaluation
   * see the same recent context as runtime. */
  recent_decisions?: Array<{ prompt?: string; label?: string }>;
  /** 2027-01-01 compile/runtime parity: the effective phase/response plans the
   * live session would apply at own select_chain windows when the compiled
   * flow itself does not declare one (session override > deck default).  The
   * dryrun evaluates them with the same evaluator/precedence as the runtime
   * (flow.auto/steps > flow.phase_policy/response > these plans >
   * experience/mechanical defaults).  Without them a compile proof could
   * assume a pass where the live response_policy responds (R4-2). */
  session_phase_plan?: Record<string, unknown> | null;
  session_phase_source?: string;
  session_response_plan?: Record<string, unknown> | null;
  session_response_source?: string;
  /** The live observation carries chain_owners (production WindBot): the
   * dryrun derives owners from the pending chain controllers and applies the
   * same self-chain handtrap guard as flow.evaluate_response_plan. */
  obs_chain_owners?: boolean;
}

/** One flow-internal mechanical default point (2026-12-31 default chain). */
export interface DefaultEvent {
  index: number;
  prompt: string;
  kind: string;
  offers: Offer[];
  params: Record<string, unknown>;
  observation: DryrunObs;
  mechanical_choice: string[];
  source: 'mechanic' | 'exp_default';
  override?: { source?: string; choice?: string[]; script?: string; confidence?: number } | null;
  recent_decisions?: Array<{ prompt?: string; label?: string }>;
}

export interface DryrunInput {
  snapshot: Uint8Array;
  /** Serialized payload of the YGOProMsgResponseBase pending at snapshot time. */
  pending_message: Uint8Array;
  flow: FlowDoc;
  context: DuelContext;
  hypotheses?: Hypothesis[];
  options?: DryrunOptions;
}

export interface Issue {
  step?: number | null;
  path?: string | null;
  code: string;
  reason?: string;
  message?: string;
  [key: string]: unknown;
}

export interface StepReport {
  step: number;
  path: string;
  op: string;
  outcome: 'executed' | 'skipped' | 'failed' | 'not_reached';
  times?: number;
}

export interface TraceEvent {
  seq: number;
  event: string;
  [key: string]: unknown;
}

/** One opponent response window observed by the engine (m33 static confidence). */
export interface StaticWindow {
  window: number;
  side: 'opponent';
  prompt: string;
  legal: number;
  cards: string[];
  forced: boolean;
  reason: string;
}

export interface StaticEvidence {
  windows: StaticWindow[];
  unknown_hand: number;
  static_reason: string;
  /** m33 ruling D: hand card codes were readable from the snapshot (practice known hand) */
  hand_known?: boolean;
}

export interface BranchSummary {
  branch: string;
  kind: 'baseline' | 'hypothesis';
  ok: boolean;
  status: string;
  steps_executed: number;
  auto_executed: number;
  error_step?: number | null;
  error_code?: string | null;
  you_lp?: number | null;
  opponent_lp?: number | null;
  triggered?: boolean;
  /** m33: engine enumerated every opponent window and found no legal response. */
  static_run?: boolean;
  /** L2 branch comparison vs the baseline branch (hypothesis branches only) */
  verdict?: 'survives' | 'survives_changed' | 'breaks' | 'not_applicable' | 'not_reached';
  first_divergence_seq?: number | null;
  first_divergence_event?: string | null;
}

export interface BranchResult extends BranchSummary {
  errors: Issue[];
  warnings: Issue[];
  trace: TraceEvent[];
  steps: StepReport[];
  final_obs?: DryrunObs | null;
  /** m33 practice-only static confidence evidence (only when options.static_confidence was set). */
  static_run?: boolean;
  static_evidence?: StaticEvidence | null;
  hypothesis?: Hypothesis | null;
  trigger?: {
    window: number;
    after_step: number;
    chain_index: number;
    code?: number;
    name?: string;
    desc?: number;
  } | null;
  stats?: Record<string, number>;
  latency_ms: number;
  /** Optimistic-unknown run: assumptions below are NOT deterministic facts. */
  optimistic_unknown?: boolean;
  assumptions?: Issue[];
  /** True when options.optimistic_unknown was enabled (even if nothing was assumed). */
  optimistic_mode?: boolean;
  /** Non-assumption dryrun notes: deterministic results / informational unknowns. */
  notes?: Issue[];
  /** 2026-12-31: activation resolution completeness (real-engine verdict). */
  resolution?: ResolutionInfo;
  /** 2026-12-31 assert: evaluated checkpoints (pass / fail / optimistic). */
  asserts?: AssertReport[];
  /** 2026-12-31 default decision chain: flow-internal default points. */
  default_events?: DefaultEvent[];
}

export interface AssertReport {
  step?: number | null;
  path?: string | null;
  op?: string;
  id?: string | null;
  label?: string;
  outcome?: 'pass' | 'fail' | 'optimistic';
  message?: string;
  checks?: unknown[];
  [key: string]: unknown;
}

export interface DryrunResult {
  schema: 'ygo-dryrun-result/1';
  ok: boolean;
  snapshot: { bytes: number; sha256: string };
  view_player: 0 | 1;
  baseline: BranchResult;
  branches: BranchResult[];
  comparison: BranchSummary[];
  errors: Issue[];
  warnings: Issue[];
  latency_ms: number;
  /** Echo of duel_context.disruptions (optional interface slot; not interpreted in v1) */
  disruptions?: DisruptionContext | null;
  engine?: Record<string, unknown>;
  /** 2026-12-31: mirrors baseline.optimistic_unknown (never a proof). */
  optimistic_unknown?: boolean;
  assumptions?: Issue[];
  /** 2026-12-31: mirrors baseline.optimistic_mode (mode on, maybe zero assumptions). */
  optimistic_mode?: boolean;
  /** 2026-12-31: mirrors baseline.notes (deterministic / informational, never assumptions). */
  notes?: Issue[];
  /** 2026-12-31: mirrors baseline.resolution (pending / legal unknown cut). */
  resolution?: ResolutionInfo;
  /** 2026-12-31: mirrors baseline.asserts. */
  asserts?: AssertReport[];
  /** 2026-12-31: mirrors baseline.default_events. */
  default_events?: DefaultEvent[];
}

/** ---------- L4 counterfactual self-play (ygo-counterfactual-request/1) ---------- */

export interface CounterfactualObsDigest {
  turn?: number | null;
  phase?: string | null;
  turn_player?: 'you' | 'opponent' | null;
  you?: { lp?: number | null; hand_count?: number | null; monster_count?: number | null; spell_count?: number | null };
  opponent?: { lp?: number | null; hand_count?: number | null; monster_count?: number | null; spell_count?: number | null };
  chain_length?: number | null;
}

export interface CounterfactualTarget {
  decision_id?: string;
  obs_seq?: number;
  state_version?: number;
  prompt?: string;
  offer_ids?: string[];
  observation?: CounterfactualObsDigest;
}

export interface CounterfactualSelfplayOptions {
  enabled?: boolean;
  full_information?: boolean;
  actor_mode?: string;
  max_decisions?: number;
  max_llm_calls?: number;
  max_branches?: number;
  opponent_policy?: { kind?: string; max_llm_calls?: number };
}

export interface CounterfactualRequest {
  schema: 'ygo-counterfactual-request/1';
  proposal_id: string;
  duel_id?: string;
  checkpoint: {
    kind: 'replay' | 'snapshot';
    duel_id?: string;
    response_index?: number;
    yrp_b64?: string;
    yrp_sha256?: string;
    snapshot_sha256?: string;
  };
  target: CounterfactualTarget;
  view_player: 0 | 1;
  alternative: { choice?: string[]; flow?: unknown };
  actual_result?: 'win' | 'lose' | 'draw' | null;
  context?: { turn?: number; phase?: string; turn_player?: number };
  selfplay?: CounterfactualSelfplayOptions;
  options?: { max_decisions?: number; max_llm_calls?: number };
}

export interface SeatPrivateCard {
  code: number;
  controller?: number;
  location?: number;
  sequence?: number;
  position?: number;
  level?: number;
  attack?: number;
  defense?: number;
}

export interface SeatPrivateView {
  seat: 0 | 1;
  hand: SeatPrivateCard[];
  mzone: SeatPrivateCard[];
  szone: SeatPrivateCard[];
  grave: SeatPrivateCard[];
  removed: SeatPrivateCard[];
  extra: SeatPrivateCard[];
}

export interface ActorPendingView {
  actor: 0 | 1;
  prompt: string;
  params: Record<string, any>;
  offers: Offer[];
  chains?: any[];
  any_forced?: boolean;
  unsupported?: boolean;
  /** the per-actor playerView message (never returned to clients) */
  msg?: any;
}

export interface CounterfactualBranch {
  alternative_legal: boolean;
  termination: string;
  winner: number | null;
  win_reason: number | null;
  opponent_had_choice: boolean;
  opponent_had_choice_structural: boolean;
  policy: string;
  policy_capability: string;
  decisions: number;
  by_actor: Record<string, number>;
  meaningful_decisions: number;
  opponent_choice_windows: number;
  opponent_policy_choice_windows: number;
  auto_defaults: number;
  llm_calls: number;
  engine_errors: string[];
  [key: string]: unknown;
}

export interface CounterfactualResult {
  schema: 'ygo-counterfactual-result/1';
  ok: boolean;
  verdict?: string;
  reasons?: string[];
  proposal_id?: string;
  duel_id?: string;
  view_player?: 0 | 1;
  actual_result?: string | null;
  full_information?: boolean;
  restore?: Record<string, unknown>;
  branch?: CounterfactualBranch;
  target?: Record<string, unknown>;
  replay?: Record<string, unknown>;
  trace_digest?: string;
  trace?: TraceEvent[];
  errors?: Issue[];
  engine?: Record<string, unknown>;
  [key: string]: unknown;
}
