<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# ygo-flow-dryrun — entry points and semantics

> **2027-01-02 同步。** 本文件描述本仓库当前入口与语义；代码已同步到上游 fork `85d043f`（`src/dryrun/` 15 文件，11 个 dryrun 测试文件 / 100 tests；全套 23 suites / 140 tests），设计见 [docs/design-20270101.md](docs/design-20270101.md)。2027-01-01/02 DSL 语义变化：`phase` 瞬时转阶段、`phase End`/`end` 分离、`flow.auto` 移除（机械默认无条件）、`spsummon` 改名、`chain` 可无块、`effect=N`（`effect_desc` 装饰/fail-closed）、plan 驱动的 effect-yn no、未走分支 `skipped` verdict，见下方。

Snapshot dry-run for `ygo-flow/1`: restore an ocgcore duel snapshot into a
fresh WASM module and step a flow through the real engine.  This complements
the cheap static `flow_check` (the separate `ygo-flow` repository).

## Entry points

- Library: `src/dryrun/{types,flow-engine,offers,observation,mechanic-defaults,dryrun,runtime,cards,server,assertions,premises,resolution,process-listeners,selfplay,endgame}.ts`
- HTTP sidecar: `dryrun-server.ts`; build with `node scripts/build-dryrun.js` → `dist-dryrun/`.
- Tests: 11 dryrun spec files (100 tests; full suite 23 suites / 140 tests); run the full suite with `npx jest --runInBand`
  (needs `YGOPRO_DIR` with `cards.cdb` and `script/`).
- Image: `Dockerfile.dryrun` (built from a local `ygo-srvpro2:aa4311f` image;
  `NODE_PATH=/usr/src/app/node_modules`).
- Full contract: [docs/core-dryrun-contract.md](docs/core-dryrun-contract.md).
- srvpro2 snapshot-channel patch: [patches/srvpro2-core-dryrun.patch](patches/srvpro2-core-dryrun.patch)
  (base ElderLich/srvpro2 `aa4311f`).

## Environment

- `CORE_DRYRUN_HOST` (default `0.0.0.0`), `CORE_DRYRUN_PORT` (default `7924`).
- `CORE_DRYRUN_TOKEN` or `CORE_DRYRUN_TOKEN_FILE` — shared token for `POST /dryrun`.
  The server warns if none is configured; keep it on a private network in any case.
- `YGOPRO_DIR` (default `/app/ygopro`) — must contain `cards.cdb` and `script/`;
  `CORE_DRYRUN_CARDS` / `CORE_DRYRUN_SCRIPTS` override the two paths.
- `CORE_DRYRUN_MAX_BODY_BYTES` (default 128 MiB), `CORE_DRYRUN_VERBOSE=1`.
- `CORE_DRYRUN_MAX_CONCURRENT` (default 1) — simultaneous `/dryrun`/`/counterfactual` executions.
- `CORE_DRYRUN_MAX_QUEUE` (default 8) — waiters allowed before `503 busy`.

## Semantics (same as the Python ygo-flow/1 engine)

- Step matching: `peek` / `advance` / `try_execute` / `execute_step` and the
  tri-state state conditions are ported 1:1 from the `ygo-flow` Python engine;
  step ordinals are 1-based pre-order primitive steps. `mechanicAuto` mirrors
  `flow.py::mechanic_auto`.
- `flow.auto` is gone (2027-01-01): `newFlowState` ignores any legacy `auto`
  field and the L1 compiler rejects it (`text_auto_removed` / `auto_removed`).
  Mechanic defaults are unconditional: `select_card` `count=min`, `select_option`
  index 0, `select_position` face-up attack, `select_place` first legal place,
  `select_yesno` default `yes`. An active flow that does not declare an optional
  `select_effect_yn` answers `no` with `auto='plan_effect_no'`; a free window
  (no active flow coverage) keeps the mechanic `yes` default.
- `phase X` is an instant transition declaration: plain sibling steps after it
  are the in-phase actions and braces hold only pre-transition chain steps
  (`chain`/`chain_pass`/`opp chain`). The engine waits for the engine phase to
  arrive (a `wait` result; reached at the wrong prompt →`phase_not_reached`
  interrupt); intermediate `select_chain` windows are mechanically passed while
  the flow stays installed. `phase End` enters the End phase; `end` ends the
  turn, and a bare `end` expands to `[phase End, end]`. When `end` immediately
  follows the End transition, the trailing end closes the End phase frame and
  anchors its parent so following siblings (e.g. an `opp` scope) are not blocked.
- `select_chain` windows (both players): explicit `chain`/`chain_pass` steps apply
  on all our windows; otherwise response-plan / phase-plan / default overrides
  are tried, then a mechanical pass (or first forced offer with warning
  `forced_chain_assumed_first`). The End-phase own `select_chain` window is
  mechanically passed too.
- `chain <card>` also answers a same-card `select_effect_yn`/`select_yesno`
  window with `yes` (when a `yes` offer exists and `params.card` matches the
  step's card selector), ahead of the mechanic default; a window for another
  card is left to the mechanic default / normal path.  `chain <card> { }` (or a
  bare `chain <card>`) activates with no explicit resolution steps (`effect { }`
  may be omitted); to decline an optional trigger use `chain_pass`, or an
  empty/`pass`/`effect_no` body in the `spsummon` macro.
- Prompts WindBot answers without the controller (`select_place` etc.) get a
  deterministic legal default + warning `mechanic_auto_default`; explicit
  `place`, mechanic-prompt mapping and the default-override chain are supported.
- `select_unselect_card` is answered by an existing `select_card` step: the
  engine toggles the strict target set (cancel extra selections, then select
  missing ones), emits `finish` after `min`/the requested `count`, and treats
  `count=0` as a cancel/empty selection. Too few candidates interrupt with
  `step_no_legal_mapping`. After the last toggle a completed toggle plan is
  consumed as `auto_done` before the next `select_chain` window is evaluated, so
  an explicit `chain`/`chain_pass` step written after the `select_card` answers
  that chain gate directly; if no flow step can answer
  the residual `select_unselect_card` prompt, the interrupt is
  `resolution_incomplete` with an actionable message (add `select_card` inside
  the action's `effect{}`), not `unsupported_prompt`.
  `prompt_mismatch` details name the canonical step op first and then the engine
  prompts it answers (e.g. `select_card` answers both `select_card` and
  `select_unselect_card` prompts).
- `effect=N`: chain steps carry `effect_desc`/`effect_trigger`/`effect_descs`
  (or `effect_unresolved`). The sidecar filters `select_chain` offers by
  `effect_desc` and fails closed when it is missing (never the first offer).
  `effect=N` without a resolved contract desc is unmatchable.
- `if`/`else`/`branch`/loop/scope steps that are not taken on this run report
  `outcome='skipped'` (never `not_reached`); the verdict judges only the taken
  path. A failed run always carries actionable errors.
- An explicit chain pre-step of a `phase X { chain ... }` block whose window has
  passed reports `phase_pre_window_missed` (the hint suggests the sibling chain
  after `phase X`). Chain offer labels use the same desc-segmented effect text
  as the runtime (`tests/chain-label-parity.spec.ts`).
- `assert` checkpoints, `phase` / `opp phase` anchors, `opp` scopes, per-action
  resolution tracking, optimistic unknown classification and the L4 self-play /
  single-turn endgame helpers are included; see the 2027-01-01/02 design brief
  and [docs/core-dryrun-contract.md](docs/core-dryrun-contract.md) §13.
- Opponent non-chain auto prompts: deterministic passive default + warning
  `opponent_auto_default`.
- A flow whose steps run out is `flow_completed`; reaching an opponent own-turn
  decision stops with `opponent_decision`; engine end stops with `duel_end`.
- Hypothesis branches re-enter from the same snapshot and fire on a specific
  opponent `select_chain` window (see the contract, §6).

## Boundaries

- The snapshot (~16.7 MB of WASM linear memory) does not contain the pending
  ResponseBase message or the phase/turn: the snapshot channel / `duel_context`
  supplies those separately.
- No full general response-policy engine: support is limited to explicit
  steps, response/phase plans, default overrides and mechanical defaults.
  No opponent model beyond one hypothesis, `opp` scope driving and greedy
  stand-ins; no hypothetical hand injection; no `select_sum` / `announce_*` /
  `select_counter`; `select_card` hint_name is unavailable.
  (`select_unselect_card` is no longer unsupported: it is modeled by the
  one-shot `select_card` toggle plan and consumed at the chain gate.)
- Live pending snapshots were exercised in a 2026-12-27 test-bypass integration
  run (five calls, all available and ok); the error-feedback loop and
  hypothesis branches were not triggered live (unit tests only).
- Licence: AGPL-3.0-or-later for the fork additions, as decided on 2026-12-27;
  the bundled ocgcore WASM provenance uncertainty is documented in README and
  THIRD_PARTY_NOTICES.md. The 2027-01-01/02 design is described in
  docs/design-20270101.md; the field-level contract (including effect
  decoration, default overrides, assert, phase, sub-flow/control probe inputs
  and verdict) is in docs/core-dryrun-contract.md §13.

## Base image build (Docker)

`Dockerfile.dryrun` uses `ygo-srvpro2:aa4311f` as its base image (that image's
`node_modules` already contains the koishipro-core dependencies). Full steps to
build that base image from upstream srvpro2 + this repository's public patch
(moved here from the README on 2027-01-02):

```bash
# 1) Upstream srvpro2 (ElderLich/srvpro2, MIT) at aa4311f; card data is BYO
git clone https://github.com/ElderLich/srvpro2.git /tmp/srvpro2
cd /tmp/srvpro2
git checkout aa4311f
git apply --check /path/to/ygo-flow-dryrun/patches/srvpro2-core-dryrun.patch
git apply /path/to/ygo-flow-dryrun/patches/srvpro2-core-dryrun.patch
# Do not bundle game resources (cards.cdb / Lua / card images are user-mounted)
docker build --build-arg NO_RESOURCE=1 -t ygo-srvpro2:aa4311f .

# 2) Back in this repository, build the sidecar image
cd /path/to/ygo-flow-dryrun
npm ci && node scripts/build-dryrun.js
docker build -f Dockerfile.dryrun -t ygo-core-dryrun:local .
```

The patch itself is MIT; it is a separate work from the AGPL dry-run library.
Image builds need network access to fetch npm/upstream sources; do not bake
downloaded scripts/card databases into the image. The snapshot channel must run
on a private container network — never publish its port. Node: tested on
18.18.2; the container uses Node 24.
