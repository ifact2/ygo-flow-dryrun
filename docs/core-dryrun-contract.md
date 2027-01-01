<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Core dry-run contract: snapshot → local ocgcore restore → step-wise dry run

> **Snapshot note (2027-01-02).** 本文档是 2026-12-27 契约的英文版；本仓库代码此后已同步到 fork `2be396e`（包含 §4.1 之后的引擎能力，见 [design-20270101.md](design-20270101.md)），但本文档尚未补入私有主仓契约文档的 §13–§19 及后续字段级追加。字段级契约的权威仍在私有主仓；本文件保留作快照通道/HTTP 传递层的早期契约参考。`select_unselect_card` is now modeled by the one-time `select_card` toggle plan (no longer a mechanic default or an unsupported prompt); a completed plan is auto-consumed before the `select_chain` gate, and a missing `select_card` step yields `resolution_incomplete` with an actionable message. `prompt_mismatch` details name the canonical step op first and then the engine prompts it answers. **2027-01-01 DSL breaking update (supersedes older `auto`/`phase` wording below):** `flow.auto` is removed — the dryrun engine's mechanic defaults are unconditional (`select_card count=min`, `select_option index=0`, `select_position face_up_attack`, `select_place first legal`, `select_yesno`/`select_effect_yn` default yes), and `newFlowState` ignores legacy `auto`; `phase X` is an instant transition declaration with `pre_steps` for pre-transition chains only; `phase End` enters the End phase while `end` ends the turn (bare `end` expands to `[phase End, end]`); `spsummon_effect` is renamed `spsummon`; `chain <card>` / `opp chain <card>` may omit braces. Sections below that still mention `flow.auto` or old phase blocks describe the historical 2026-12-27 contract.

Status: **experimental (2026-12-27 snapshot)**.  The library, sidecar and the
srvpro2 snapshot-channel patch exist and were exercised on replay snapshots in
local / staging environments (dry-run spec 8/8; full fork suite 48/48,
2026-12-27).  After this skeleton was extracted, the YgoPlayer integration
report recorded a test_bypass run of two games with five live pending snapshots:
all five dry-runs were available and ok (snapshot GET 163–174 ms, sidecar
31–99 ms).  The L3 error→revise loop and hypothesis branches were **not**
triggered in live play (unit tests only), so the contract below remains an
early experimental contract.

This document is the sanitized English contract for the snapshot dry-run
layer.  It assumes the reader knows `ygo-flow/1` (see the separate `ygo-flow`
repository).  No credentials, host paths or deployment-specific addresses are
part of the contract.

## 1. Layers

| Layer | Name | Depends on | What it does |
| --- | --- | --- | --- |
| L1 | write-time checker | no engine; card db + observation | `validate_flow` + `flow_check.analyze_flow`: schema / card / type / structure / cheap resource checking. Never blocks a flow. |
| L2 | dry-run tool | srvpro2 live snapshot + this Node sidecar + ocgcore | Restore the snapshot, step a `ygo-flow/1` plan through the real engine, return errors / warnings / trace; optional single-point opponent-response hypotheses. |
| L3 | LLM tool loop | L1 + L2 | Candidate flow → dry-run → feed a summary back → revise → retry, within round and latency budgets. Failure degrades to L1. |

L1 is always the first, cheap, stateless gate.  L2 is only called when a real
snapshot from a pending response is available.  L3 is an orchestration loop,
not another executor.  **Any L2/L3 failure, timeout or missing snapshot is a
warning only** and must not reject a flow.

## 2. End-to-end path

```
srvpro2 room (lastResponseRequestMsg = pending YGOProMsgResponseBase)
   |  GET /core-dryrun/snapshot?room=<name>&name=<player>   (patched channel)
   v
controller: {snapshot_b64, pending_message_b64, seat, phase, turn_player, turn, prompt}
   |  POST http://<sidecar>/dryrun
   v
Node sidecar: createOcgcoreDuelFromSnapshot -> attach readers -> pending message
              -> ygo-flow engine -> baseline + hypothesis branches
   |  ygo-dryrun-result/1 (errors / warnings / baseline / branches / comparison)
   v
L3: candidate -> dryrun -> summarize back to the LLM -> revise -> install
```

## 3. srvpro2 snapshot channel (patch)

The patch is `patches/srvpro2-core-dryrun.patch` (base: ElderLich/srvpro2 at
`aa4311f`, MIT).  It adds:

1. `OcgcoreWorker.snapshotDuel(): Promise<Uint8Array>` (a worker method) →
   `this.duel.snapshot()` in `src/ocgcore-worker/ocgcore-worker.ts`.
2. A new module `src/core-dryrun/`: `CoreDryrunSnapshotService` (its own
   `node:http` listener, independent of the legacy API port) and
   `CoreDryrunModule`, wired in `app.ts`.
3. Config: `CORE_DRYRUN_PORT` (default `0` = disabled), `CORE_DRYRUN_HOST`,
   `CORE_DRYRUN_TOKEN` / `CORE_DRYRUN_TOKEN_FILE`, and `config.example.yaml`.

### 3.1 Request

`GET /core-dryrun/snapshot?room=<URL-encoded room name>&name=<URL-encoded player name>`
(or `seat=<client.pos 0|1>` instead of `name`).

- Auth: header `X-Core-Dryrun-Token: <token>` (or `Authorization: Bearer ...`).
  Missing / wrong → 401.
- Precondition: that player is currently the pending-response responder
  (`room.lastResponseRequestMsg.responsePlayer() === room.getIngameDuelPos(client)`).
- **Read-only**: the handler only reads the pending request, phase, turn and
  snapshot bytes.  It must be called while the worker is idle (after
  `advance()` returned at ResponseBase).

200 response (`ygo-core-snapshot/1`):

```json
{
  "schema": "ygo-core-snapshot/1",
  "ok": true,
  "room": "<room name>",
  "player": "<player name>",
  "client_pos": 0,
  "seat": 0,
  "pending_player": 0,
  "pending_message": "YGOProMsgSelectIdleCmd",
  "prompt": "select_idle",
  "phase": 4,
  "turn_player": 0,
  "turn": 1,
  "snapshot_b64": "<base64 of the ~16.7 MB WASM linear-memory snapshot>",
  "snapshot_bytes": 16777494,
  "snapshot_sha256": "<hex>",
  "pending_message_b64": "<base64 of the player-view pending ResponseBase>",
  "taken_at": "2026-12-27T06:05:00.000Z"
}
```

Errors: 400 `room_required` / `name_or_seat_required`; 401 `unauthorized`;
404 `room_not_found` / `player_not_found` / other paths; 405 non-GET;
409 `no_pending_decision` / `not_your_decision` / `no_ocgcore`; 500
`snapshot_failed`.

`phase` is an ocgcore phase bit (0x04 = Main1, 0x100 = Main2, 0x80 = Battle...),
`turn_player` is the ingame player index (room turn position), `seat` is the
ocgcore player index = the `view_player` for dry-run.  `pending_message_b64` is
serialized from `pending.playerView(seat)` — the same view the client already
sees, so it does not add exposure.

### 3.2 Why the snapshot must be taken at a pending response

- After restoring a snapshot, `duel.process()` alone returns `MSG_RETRY` (1
  byte): the engine is waiting for a response.  **The pending prompt is not in
  the snapshot memory**, so it must be carried by `pending_message_b64`.
- Measured: at a `select_idle` pending point the snapshot was 16,777,494 B;
  restoring into a fresh WASM module, setting the original response and calling
  `process()` produced 15 subsequent raw messages byte-identical to the
  uninterrupted original engine (`tests/dryrun.spec.ts`, first test).
- `duel.snapshot()` must not be called from inside an ocgcore callback (the
  core guards this).  The channel only calls it at the room pending point,
  while the worker is idle.

## 4. Sidecar HTTP contract

### 4.1 `POST /dryrun`

Request `ygo-dryrun-request/1`:

| field | required | meaning |
| --- | --- | --- |
| `snapshot_b64` | yes | srvpro2 snapshot (standard base64; URL-safe also accepted) |
| `pending_message_b64` | yes | base64 ResponseBase payload pending at snapshot time — the snapshot itself does not contain it |
| `flow` | yes (or `flow_steps`) | the same `ygo-flow/1` document (`steps`/`when`/`require`/`auto`); `flow_steps` is an alias (optionally with `flow_auto`/`flow_when`/`flow_require`/`flow_id`) |
| `duel_context.view_player` | yes | 0 or 1 — the "you" inside the snapshot (= snapshot channel `seat`) |
| `duel_context.phase` | recommended | WindBot phase name ("Main1"...) or numeric bit; absent → phase condition unknown → false + warning |
| `duel_context.turn_player` | recommended | ingame index of the turn player |
| `duel_context.turn` | optional | display only |
| `duel_context.disruptions` | optional | interface slot, echoed only (see §9) |
| `hypotheses` | optional | single-point opponent response hypotheses (see §6) |
| `options` | optional | `max_decisions=200`, `max_step_executions=2000`, `max_processes=5000` |

Body limit: 128 MiB.  A standard 16.7 MB snapshot becomes a ~22.37 MB base64
JSON request.  HTTP status: 200 = a dry-run result (possibly `ok:false` for a
flow error); 400 `bad_request` / `invalid_json`; 401 `unauthorized`; 404/405
path/method; 413 too large; 500 `internal_error`.

Response `ygo-dryrun-result/1` top level:

```json
{
  "schema": "ygo-dryrun-result/1",
  "ok": false,
  "snapshot": {"bytes": 16777494, "sha256": "..."},
  "view_player": 0,
  "baseline": { "...BranchResult..." },
  "branches": [ { "...BranchResult (hypothesis)..." } ],
  "comparison": [ { "...BranchSummary..." } ],
  "errors": [ {"step": 2, "path": "steps[1]", "code": "step_no_legal_mapping",
               "reason": "step_no_legal_mapping", "message": "no legal offer maps to this step",
               "op": "battle", "prompt": "select_idle"} ],
  "warnings": [ {"step": null, "code": "mechanic_auto_default", "message": "..."} ],
  "latency_ms": 124,
  "disruptions": { "...echo of duel_context.disruptions, or null..." }
}
```

- Top-level `errors` / `warnings` are the baseline's; each branch has its own.
- `errors[].step` is a **1-based pre-order primitive step ordinal** (same as
  `flow_check._index_steps`); `path` is a JSON path such as
  `steps[1].then[0]`; `code` and `reason` carry the same value.
- Flow-level error codes: `step_no_legal_mapping`, `prompt_mismatch`,
  `step_precondition_false`, `require_changed`, `unsupported_prompt`,
  `engine_retry`, `engine_stuck`, `choice_encode_error`, `flow_engine_error`,
  `invalid_flow`, `invalid_snapshot`, `invalid_pending_message`, `internal_error`.
- Warning codes: `start_when_false`, `condition_unknown`, `mechanic_auto_default`,
  `opponent_auto_default`, `forced_chain_assumed_first`, `hypothesis_triggered`,
  `hypothesis_not_reached`, `context_phase_missing`, `context_turn_player_missing`,
  `field_info_failed`.
- `ok=true` iff the baseline `status` is `flow_completed` or `duel_end`.

`BranchResult` fields: `branch`, `kind` (`baseline` | `hypothesis`), `ok`,
`status`, `steps_executed`, `auto_executed`, `error_step`, `error_code`,
`errors`, `warnings`, `trace`, `steps`, `final_obs`, `hypothesis`, `trigger`,
`stats`, `latency_ms`.

- `status`: `flow_completed` | `duel_end` | `flow_interrupted` |
  `opponent_decision` | `engine_limit` | `hypothesis_not_applicable` |
  `hypothesis_not_reached` | `engine_error`.
- `trace`: ordered events `step / auto / skip / chain / mechanic_auto /
  opponent_auto / hypothesis_trigger / interrupt / stop` (with step ordinal,
  path, choice, prompt, ...); at most 2000 entries.
- `steps`: static report per primitive step
  `{step, path, op, outcome: "executed|skipped|failed|not_reached", times}`.
- `final_obs`: observation subset at the last decision point (phase, turn_player,
  lp, hand_count, monster/spell/chain lengths).
- `comparison[]`: per-branch summary with `triggered`, `verdict`,
  `first_divergence_seq`, `first_divergence_event`.

`GET /healthz` (or `/health`) needs no auth and returns `{ok:true, service,
version, uptime_s, auth_required, max_body_bytes}`.  The token is required on
`/dryrun` when configured (`x-core-dryrun-token` header or Bearer token).
Concurrency is limited to one in-flight dry run by default.

## 5. Dry-run semantics

- **Interpreter**: `peek/advance/try_execute/execute_step/execute_auto` and the
  tri-state `check_when` were ported 1:1 from the Python flow engine into
  `src/dryrun/flow-engine.ts`.  The same step at the same prompt+offers yields
  the same `optional` skip / interrupt decision and the same ordinal.
- **Offers**: built from ocgcore select_idle / select_battle / select_card /
  select_effect_yn / select_option / select_position messages in the WindBot
  shape `{id,label,kind,card,desc}`; `prepareResponse` encodes the chosen index
  back to bytes.  The pending `select_card` message is first `playerView(view_player)`.
- **Our actions**: follow the next flow (+ flow.auto) step strictly; when the
  flow is exhausted → `flow_completed`; after the last step `peek` is checked
  immediately, as the controller does.
- **flow auto**: `select_card` (count/names), `select_option` (index),
  `select_effect_yn` (yes), `select_position` — same semantics as the Python
  engine.
- **select_chain (both players)**: the flow has no chain primitive, so the
  default is **pass** (`prepareResponse(null)`).  If `any_forced` is true, pass
  is illegal → the first forced offer is assumed with warning
  `forced_chain_assumed_first`.  The response-policy `respond` behaviour is not
  modelled in v1.
- **Conditions**: the 13 state conditions are evaluated against the *current*
  restored engine state (queryFieldInfo: lp, hand count, zone occupancy, chain)
  plus turn/phase context — not against the snapshot-moment static values; they
  are recomputed at each decision point.  Missing phase / turn_player / fields →
  unknown → false (safe side) and a `condition_unknown` warning.  A false
  `doc.when` is only a `start_when_false` warning; it does not stop the dry run.
- **Mechanic prompts** (WindBot prompts that do not reach the controller):
  `select_place` etc. use a deterministic legal default (first available place)
  with warning `mechanic_auto_default`; prompts with `defaultResponse()` use
  it.  Prompts without a default (`select_sum`, `announce_*`, `select_counter` ...)
  → `unsupported_prompt` interrupt.
- **Opponent prompts**: opponent `select_chain` is pass/forced as above;
  opponent select_card / select_option / select_effect_yn / select_position use
  a passive default (min cards / option 0 / no / first position) with warning
  `opponent_auto_default`.  An opponent own-turn idle/battle → `opponent_decision`
  (no opponent policy is guessed).
- **End**: `process` status 2 / MSG_WIN → `duel_end`.  `MSG_RETRY` (engine
  rejects our response) → `engine_retry` error.
- **Step ordinals**: only primitive ops, pre-order (if then/else, loop steps),
  starting at 1; `steps[].path` is the JSON path.

## 6. L2 hypothesis branches (opponent response)

Each `hypotheses[]` entry is **one independent replay from the same snapshot**
(one branch per hypothesis; deterministic, no shared state).  v1 does single
point hypotheses only.

```json
{
  "id": "opp-uses-card-x",
  "description": "opponent interrupts at the 1st select_chain window with card X",
  "at": {"window": 1, "after_step": 1},
  "action": {"kind": "activate", "card_id": 12345678}
}
```

- `at.window`: 1-based ordinal of opponent `select_chain` windows across the
  whole replay (including windows that pass).
- `at.after_step`: only fire once at least this many of **our** primitive steps
  have executed successfully (`after_step: N` = after step N).
- Both given = both must hold (the first window satisfying them); neither =
  scan windows until the action matches an actual legal chain offer.
- `action`: `{kind:"activate", card_id?, card?, name_contains?, desc?, index?}`
  or `{kind:"pass"}`.  It may only choose from the engine's legal `chains[]`.
- The window is reached but the card is not legal → stop with
  `status="hypothesis_not_applicable"` and return `available[]` (the actual
  chain codes/names/indexes at that window).  `at` was not given and the action
  never matches → the branch continues normally and ends `hypothesis_not_reached`.
- After the trigger the opponent is passive again (remaining windows pass/forced
  as usual).  The branch may still end `flow_completed` (`verdict:
  "survives_changed"`) or interrupt later (`verdict: "breaks"` + `error_step` +
  `error_code`).
- **Only real legal offers**: a hypothetical card that is not in the snapshot
  cannot be injected as a chain offer → `hypothesis_not_applicable`.  Injecting
  a hypothetical hand is out of scope for v1.
- Branch verdicts: `survives` (same trace as baseline and ok), `survives_changed`
  (ok but diverged), `breaks` (bad), `not_applicable`, `not_reached`;
  `first_divergence_seq` points at the first differing trace event.

## 7. L3: LLM multi-round tool-call protocol (contract)

**Where**: only after an LLM-authored or replanned `flow` has passed L1, before
installing the flow.  It does not change the runtime of an installed flow.  An
L1 failure still goes through the existing rejection / retry flow.

**Per round** (suggested max_rounds=3, hard cap 5):

1. New context for the LLM (on top of the existing decision / flow-authoring
   context):
   ```json
   {"dryrun_context": {"round": 1, "max_rounds": 3, "snapshot_available": true,
                       "prompt": "select_idle", "phase": "Main1", "turn": 1,
                       "you_lp": 8000, "opponent_lp": 8000},
    "dryrun_result": null}
   ```
   From round 2, include the previous candidate flow and a **compressed**
   result (no snapshot / base64 / full trace):
   ```json
   {"round": 2, "max_rounds": 3,
    "flow_candidate": {"schema":"ygo-flow/1","id":"...","steps":[...]},
    "dryrun_result": {"ok": false, "errors": [{"step":2,"path":"steps[1]","code":"step_no_legal_mapping","message":"no legal offer maps to this step"}],
                       "warnings": [...], "comparison": [...],
                       "baseline": {"status":"flow_interrupted","steps_executed":1}}}
   ```
2. The LLM still returns the same JSON shape: `{"choice": [...], "flow": {...}}`.
   The new round's flow replaces the previous candidate.
3. Controller: `flow.validate_flow` (L1) → if it passes, `POST /dryrun` →
   result.  If `ok` and `errors` is empty → finish and install the flow.
   Otherwise, if rounds remain → feed the summary back; if exhausted → install
   the **last candidate that passed L1** (recording a `flow_dryrun_rounds_exhausted`
   warning), or keep the old flow / let runtime replanning proceed.
4. Trust only `errors` (engine-proven impossibility); `warnings` are assumptions
   and must not directly change the flow.  On `verdict=breaks`, show the LLM the
   `error_step` + hypothesis so it can choose another line; the next candidate
   is dry-run against the same snapshot.
5. Any failure / timeout / unavailable snapshot → **warning only**; install on
   the L1 result (`flow_dryrun_degraded`).  Never reject a flow because dry-run
   is unavailable.

**Round / latency budget (suggested)**: `max_rounds=3` default; one dry-run HTTP
timeout 5s; measured dry-run cost <1s.  The dominant latency is the LLM call.
Keep the L3 rounds inside the existing flow-replan deadline (e.g. 50s total);
check the remaining time before each LLM round (<2s → stop), and use a ~30s
per-round LLM timeout.  Suggested stats counters: `flow_dryrun_calls /
flow_dryrun_rounds / flow_dryrun_errors / flow_dryrun_degraded /
flow_dryrun_verdicts`; they do not consume `flow_replans` / `flow_interrupts`.

**Relationship to the existing replan retry chain**: L3 is a pre-install filter.
Runtime `flow_interrupt` → LLM replan stays the only runtime fallback.  A flow
returned by a runtime replan also passes L1 and then L3 when a live snapshot is
available — i.e. L3 is an additional write-time step for any newly generated
flow, not a new state machine.

### 7.1 Measured latency (replay snapshot, local Node 18 / staging container)

| item | measured |
| --- | --- |
| snapshot at replay select_idle point | 16,777,494 B (16 MB) → ~22.4 MB base64 JSON |
| `createOcgcoreDuelFromSnapshot` restore | ~9 ms |
| dry-run baseline only (one summon step) | ~20 ms in-process including restore |
| `duel.snapshot()` (16.7 MB) / snapshot→base64 | 5–12 ms / 17 ms local (a production pending snapshot HTTP call has not yet been measured) |
| baseline + 1 hypothesis | ~69 ms local / 124 ms staging container |
| local HTTP round trip (22.4 MB POST) | wall ~97–149 ms (server latency_ms 21–76) |
| staging HTTP round trip | wall 224 ms, server latency_ms 124 ms |
| tests | dryrun 8/8; fork suite 48/48 (needs real YGOPRO_DIR) |

One dry-run takes ~0.1–0.2s; three rounds ≤ ~0.7s.  A 16.7 MB snapshot upload
is ~100 ms on a local network.  This is acceptable inside a 50s replan budget.

## 8. Disruptions interface slot

- Input: optional object `duel_context.disruptions` (suggested fields
  `own_remaining: [...]`, `opponent_known: [...]`; other keys accepted).  In v1
  the entries are **not interpreted** — the object is passed through as JSON.
- Output: `DryrunResult.disruptions` echoes it (or null).
- The "opponent interrupts at step N" use case is
  `hypotheses[].at.after_step = N` plus `action: {kind:"activate", ...}`; the
  chain offer must actually exist.  Our own remaining interruptions are not
  automatically consumed or simulated in v1.

## 9. Fidelity findings and known boundaries

Established:

- `snapshot` is the whole `snapshotHeap()` WASM linear memory (~16.7 MB) plus
  wrapper/duel pointer metadata.  Identity test: pending-point snapshot → new
  wrapper restore → setResponse → process gives 15 raw messages byte-identical
  to the original engine.
- `duel.snapshot()` is only safe outside an ocgcore callback; the worker is idle
  after `advance()` returns ResponseBase.
- The ocgcore registry is C-side state and is covered by the memory snapshot.
  After restore the script reader, card reader and message handler must be
  re-attached (the snapshot constructor does not attach them).
- The snapshot contains **no** turn/phase; `duel_context` must supply them
  (from the room).  It contains **no** pending response request; send
  `pending_message_b64` (the channel does).
- After restore, `queryFieldInfo()` works (lp / handCount / mzone / szone / chains)
  and is used to build the observation subset.  Extra script patches such as
  `./script/patches/entry.lua` do not need re-preloading: Lua state is in memory.
- Deterministic: restoring the same snapshot and running the same flow twice
  gives the same result (same hash across local and container runs).

Boundaries (v1):

- `select_card` hint / `hint_name` is unavailable (WindBot owns that hint state);
  a step/auto with `hint_name` fails to match (an error, not a silent wrong step).
- `select_place` and other WindBot-answered prompts use a deterministic default
  (first legal place), which may differ from the real WindBot script choice.
- Response policy (select_chain pass/ask/respond rules) is not modelled: pass,
  unless forced (then the first forced offer).  Use a hypothesis to test whether
  an opponent chain would break the line.
- Opponent policy is not modelled beyond a single-point hypothesis; opponent
  sub-decisions use the passive default.
- Hypothetical hand cards cannot be injected.
- `select_sum`, `announce_*`, `select_counter`, etc. → `unsupported_prompt`.
- `select_unselect_card` is no longer unmodeled: it is answered by the existing one-shot `select_card` toggle plan (and a completed plan is auto-consumed before the `select_chain` gate).
- A snapshot is only meaningful at "our pending response"; otherwise 409.
- The pending-message path supports ResponseBase (select_* etc.), not MSG_RETRY.
- Even when `ok=true`, this is a bounded single-line dry run, not a proof about
  the whole duel.

## 10. Remaining work

1. End-to-end validation with a snapshot taken from a real live pending
   response (currently only health/auth/404, replay snapshots and staging timings
   are verified).
2. srvpro2 unit tests for `snapshotDuel` / `CoreDryrunSnapshotService` (today:
   tsc + staging startup + HTTP auth checks only).
3. `hint_name` / select_place default alignment with WindBot; test `select_sum`,
   `select_counter`, `announce_*`.
4. Multi-point / tree hypotheses, hypothetical hand injection, and interpreting
   `disruptions` (structures, counting, visibility).
5. An L3 controller implementation (outside this repository) and its tests.
