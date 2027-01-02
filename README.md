<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# ygo-flow-dryrun

> **⚠️ Active development / 高频开发中 — main 直推，无稳定性保证。**
> This repository is under active development. Changes are pushed directly to `main`; breaking changes may land at any time. There are no stability guarantees and no versioned releases yet. The HTTP sidecar API and the `ygo-flow-dryrun` response contract may change without notice — do not depend on it in production. Versioning will be introduced once the design stabilises.
> **本仓库处于高频开发阶段**：所有修改直接推到 `main`，可能随时出现破坏性变更；**没有稳定性保证，也还没有版本化发布**，sidecar API 与推演契约可能随时变化，不建议用于生产依赖；稳定后再引入版本管理。

> **文档状态：文档反映 2027-01-01/02 设计；代码已同步上游 fork `85d043f`（`dsh/duel-snapshot`，2027-01-02）。**
> **2027-01-01 破坏性 DSL 更新（L2 已对齐）**：`phase X` 改为瞬时转阶段声明（平级后续步骤=该阶段行动；花括号只写转入前连锁 `chain`/`chain_pass`/`opp chain`）；`phase End` = 进入结束阶段、`end` = 回合真正结束（裸 `end` 自动展开为 `[phase End, end]`，`end { ... }` 不再接受）；`auto {}` 完全移除（`newFlowState` 忽略遗留 `auto`，机械默认无条件：`select_card` count=min / `select_option` 0 / `select_position` face_up_attack / `select_place` 首个合法 / `select_effect_yn`、`select_yesno` 默认 yes）；`spsummon_effect` 改名 `spsummon`（effect{} 内宏 / 顶层原语）；`chain 卡名`/`opp chain 卡名` 可无块。`phase End` 后紧跟 `end` 时尾随 `end` 关闭 End phase frame 并锚定父层（`2be396e`）。
> **2027-01-02 更新（L2 已对齐）**：`effect=N` 传输装饰 `effect_desc`/`effect_trigger`/`effect_descs`/`effect_unresolved`——sidecar 只按 `effect_desc` 过滤 `select_chain` offer，无 `effect_desc` 时 fail-closed（绝不取首个 offer）；plan 驱动的 `select_effect_yn`：活跃 flow 未声明/非本效果的可选诱发由计划答 `no`（`plan_effect_no`）；`if/else/branch/loop/scope` 未走分支记 `skipped`（不是 `not_reached`），verdict 只判实际路径；保留显式 chain pre-steps 的 `phase_pre_window_missed`；chain offer label 与运行期一致（按 desc 分段 effect text）。
> 本仓库代码已包含 2026-12-31 / 2027-01-01/02 的推演增量（真实快照 `compile`=证明、逐行动结算、`assert`、`phase` 瞬时转阶段 / `opp phase`、显式 `chain`/`chain_pass`、`chain` 对同名卡 `select_effect_yn`/`select_yesno` 隐含 yes、默认决策链 override、`select_unselect_card` 的一次性 `select_card` 合并回答及 chain gate 前的自动消费、L4 self-play、单回合残局）；在本仓库实测全套 **23 suites / 140 tests 通过**（dryrun 11 suites / 100 tests；需自备 `YGOPRO_DIR`），`npx tsc --noEmit` 与 sidecar 构建通过。控制器、authoring loop、默认决策候选源、经验/策略运行库、复盘/评审（P6）与卡牌契约数据等属于上层集成宿主/BYO，不在本仓库；字段级契约已补到 [docs/core-dryrun-contract.md](docs/core-dryrun-contract.md)（§13–§19+），设计速览见下文与 [docs/design-20270101.md](docs/design-20270101.md)。

> **许可证：AGPL-3.0-or-later。** 本 fork 新增代码按 AGPL-3.0-or-later 发布（维护者 2026-12-27 裁定）；上游 koishipro-core.js 包装层是 MIT，其自带的 `libocgcore` WASM 构建来源/许可未完全确认，按 GPL-2.0-or-later 保守处理（GPL-2.0-or-later 允许 “or later”，组合作品整体按 AGPL-3.0-or-later 分发）。详见 [许可与 WASM 说明](#许可与-wasm-说明)。本仓库不包含任何卡牌数据库、Lua 脚本、卡文、卡图、禁限表或其他游戏素材；测试需要使用者自备 `YGOPRO_DIR`。

**English brief.** The documentation reflects the 2027-01-01/02 design and the code here is synced with upstream fork `85d043f` (2027-01-02). Adopted 2027-01-01 DSL semantics: `phase X` is an instant transition declaration (siblings are the in-phase actions, braces hold pre-transition chains only); `phase End` enters the End phase while `end` ends the turn (bare `end` expands to `[phase End, end]`); `flow.auto` is removed and mechanic defaults are unconditional (`select_card` count=min, `select_option` 0, `select_position` face_up_attack, `select_place` first legal, yn default yes); `spsummon_effect` is renamed `spsummon`; `chain <card>`/`opp chain <card>` may omit braces. This tree adds per-action resolution checks, `assert` checkpoints, instant phase transitions, opponent scopes, optimistic-unknown classification, the default decision chain overrides, explicit chain handling (a `chain <card>` step answers a same-card `select_effect_yn`/`select_yesno` window with yes, ahead of the mechanic default), the `2be396e` fix that closes the End phase frame after a trailing `end`, and the one-shot `select_card` mapping for `select_unselect_card` (a completed toggle plan is auto-consumed before the `select_chain` gate) on top of the upstream snapshot dry-run. The full suite (23 suites / 140 tests; dryrun 11 suites / 100 tests) passes in this repository with a user-provided `YGOPRO_DIR`; `tsc --noEmit` and the sidecar build pass. Added 2027-01-02: `effect=N` offer filtering by `effect_desc` (fail closed when absent), plan-driven effect-yn no (`plan_effect_no`), `skipped` verdicts for untaken if/else branches (verdict judges only the taken path), `phase_pre_window_missed`, and chain-offer label parity. The controller, authoring loop, default-candidate provider, experience/strategy runtime, review workflow and card-contract data are upper-layer business or BYO data and are not included; the dependency direction is host → ygo-flow-dryrun. This tree is AGPL-3.0-or-later (fork additions) with the upstream koishipro-core.js wrapper under MIT; the bundled ocgcore WASM is conservatively treated as GPL-2.0-or-later.

`ygo-flow-dryrun` 是面向游戏王决斗 agent 的**实验性快照推演层（L2）**：把运行中的 OCGCore 对局快照恢复到新的 WASM 实例，再用**真实引擎**逐步执行 `ygo-flow/1` 计划。它是廉价 L1 静态检查器（独立仓库 `ygo-flow`，MIT）下面的引擎层。

本仓库是 [purerosefallen/koishipro-core.js](https://github.com/purerosefallen/koishipro-core.js) **v1.5.5**（基线 `ffbc5d4`）的 fork。fork 分支 `dsh/duel-snapshot` 在上游包装层之上增加了快照 dry-run 库、HTTP sidecar、反事实 self-play、单回合残局与测试；本树于 2026-12-27 首次抽取（`eded99f`），2027-01-02 同步到 fork `85d043f`。上游 README 保留为 [README.upstream.md](README.upstream.md)。

## 2027-01-01 设计速览

### 1. 快照链路

```text
patched srvpro2: GET /core-dryrun/snapshot?room=...&name=...   (token, read-only, private network)
   -> { snapshot_b64, pending_message_b64, seat, phase, turn_player, prompt }
            |
            v
POST /dryrun  { snapshot_b64, pending_message_b64, flow, duel_context, options?, hypotheses? }
            |
            v
ygo-dryrun-result/1 { ok, baseline, branches, comparison, errors, warnings, ... }
```

- 快照是整个 WASM 线性内存（约 16.7 MB；base64 后约 22.4 MB）。它**不包含**待回答的 pending response 消息或 turn/phase；这些由快照通道 / `duel_context` 提供。
- sidecar 只应在私有网络使用；快照包含对对手隐藏的信息，按秘密处理（见“安全说明”）。

### 2. `compile` = 证明：编译与运行期同源

有真实对局快照时，`compile` / `dryrun` 从**决策时刻的真实 OCGCORE 快照**恢复并逐步执行 flow，由真实引擎结算卡效。它不是静态建议，而是 “flow 能否这样走” 的证明门槛：

- 结果带 `simulation.level`：`core`（真实引擎）、`degraded`（引擎不可用）、`static`（未跑）；以及 `card_effects_verified`、`engine_ok`/`status`、快照来源/大小/sha。`static`/`degraded` 不当作卡效已验证。
- **逐行动最小结算**：每个 `activate` 必须推进到效果结算完成；每个 `summon`/`spsummon` 必须推进到召唤成功时点的全部触发效果 + 对方响应链 + 连锁清空（回到 `select_idle`/`select_battle` 或 `duel_end`）。行动停在结算提示且未引入未知 → `resolution_incomplete`（每个未结算行动一条，带 1-based 行号、`action_index/action_op/prompt`），`ok=false`；声明 `resolution_fallback` 不算过。
- **合法未知截断**：结算中实际引入未知（抽卡身份 `drawn_card_identity` / 对方隐藏选择 `opponent_unknown_choice`）并完成该操作后，可在 `return unknown` 处截断；结果带 `pending_resolution`/`continuation_required`、`card_effects_verified=false`，运行期未知变已知后可续写。
- **乐观未知**：dryrun 默认开启 `optimistic_unknown`（未知三态条件按 true、`announce` 的卡按对方卡组包含注入），但 `assumptions[]` 只放真正被后续 flow 依赖的乐观假设（带 `dependency`）；引擎已确定的抽卡/唯一合法选择等确定性结果与信息性说明进 `notes[]`。运行期永远使用安全三态（未知=false）。
- **同源**：compile/dryrun 与运行期共用同一默认决策链、同一 override 契约、同一响应/阶段计划的优先级；compile 传入运行期有效的 session/flow 级 `response_plan`/`phase_plan` 与 obs `chain_owners` 守卫。显式 `place`/`chain`/`chain_pass`、强制单 offer、省略 `count`、`when` 守卫等规则在两侧一致；显式 `chain <卡>` 对同名卡的 `select_effect_yn`/`select_yesno` 窗口隐含 `yes`（优先于机械默认），`chain <卡>`（无块）只表示发动、不写显式结算步骤（`effect { }` 可省略，由引擎/默认链处理）；要表示不发动登场诱发用 `chain_pass`，或在 `spsummon` 宏里写空块/`pass`/`effect_no`。（运行期策略 guard 如已移除的 `gift_block` 属集成宿主的策略层，不在编译器/推演层。）
- **不再有静默注入**：卡组默认 flow 的自动安装与 `auto.select_chain` 注入已删除（2027-01-01）；flow 只由宿主/Agent 显式提交或宿主策略层显式安装。compile 与运行期都只认 flow 自身 + session 级计划。

### 3. 默认决策链（dryrun 侧）

flow 内机械默认点（`select_place`、己方 `select_chain` 窗口、强制单 offer 自动）：**flow 显式步骤/response/phase_policy > 集成方可选默认候选（按置信度降序逐个试编译，第一个通过者接管）> 机械默认**。`flow.auto` 已移除（2027-01-01）。

- 请求（additive）：`options.default_overrides: [{occurrence, prompt, source, choice, script?, confidence?}]`（按 flow 内 default 事件出现顺序 0 基定位）、`track_defaults: true`（回传 `default_events`）、`recent_decisions`（可选宿主默认候选上下文的 recent 种子）。
- 响应（additive）：`default_events[]`（每个默认点的 prompt/kind/offers/params/observation/mechanical_choice/source/override/recent_decisions）；`exp_default` override 会先校验 choice 与真实 offers 一致，否则 `flow_interrupted` + `default_override_invalid`。
- 机械默认（无条件 `mechanicAuto`）：`select_card` count=min / `select_option` 0 / `select_position` face_up_attack / `select_place` 取首个合法 place / `select_effect_yn`、`select_yesno` 默认 yes；己方 `select_chain` 非 forced → pass、有 forced → 首个 forced。未写显式 `place` 时产生 warning `mechanic_auto_default`；其它 mechanic prompt 不进入默认链。

### 4. 2026-12-31 / 2027-01-01 的推演能力（已同步进本仓库）

- **`assert` 检查点**：在上一动作结算、回到自由决策点后，用真实引擎状态证伪模型预期；三值求值，确定失败 → `assert_failed`，乐观未知记 assumptions。
- **`phase` / `opp phase`（2027-01-01 瞬时语义）**：`phase X` 是瞬时转阶段声明，平级步骤为阶段行动，花括号 `pre_steps` 只允许转入前连锁（`chain`/`chain_pass`/`opp chain`）；dryrun 等待引擎阶段确认（`wait`；错误 prompt 提前到达报 `phase_not_reached`），并真实驱动对方转阶段；`phase End` = 进入结束阶段、`end` = 回合真正结束，裸 `end` 展开为 `[phase End, end]`；End 阶段己方 `select_chain` 机械 pass，尾随 `end` 关闭 End phase frame（`2be396e`）。
- **`opp` 对方作用域**：dryrun 用合法 offers 驱动对手执行匹配动作；`on_mismatch=skip|interrupt`；运行期只匹配、只执行我方步骤。
- **flow-only decisions**：显式 `chain` / `chain_pass` 在**所有**我方 `select_chain` 窗口生效（含对方回合）；未写时按 response·phase plan / 机械 pass·forced-first。顶层 `chain 卡名` / `chain_pass`-only 短 flow 在对方回合 `opponent_response` authoring 合法。
- **`chain` → effect_yn 适配（2027-01-01）**：`chain <卡>` 声明“发动这张卡的效果”。引擎可能把可选登场诱发推成 `select_effect_yn`/`select_yesno`（`params.card` 指向这张卡）而不是 `select_chain` offer；此时 chain 步骤对该卡的同名窗口隐含 `yes`（带 `yes` offer 才应答），且优先于机械默认；窗口指向别的卡时 chain 步骤不应答，交回机械默认/正常路径（`flow.auto` 已于 2027-01-01 移除）。规则与 L1 `ygo_flow/flow.py` 的 `execute_step` 同源。
- **`select_unselect_card` 合并回答与 chain gate**：`select_unselect_card` 由现有 `select_card` 一步回答——按目标卡逐个 toggle，满足 min/请求的 count 后 `finish`（`count=0` 为 cancel/finish）；完成后若引擎直接给出 `select_chain`，dryrun 先在 chain gate 用 `auto_done` 消费该 plan，再评估 flow 的显式 `chain`/`chain_pass`（显式步骤优先，不跳过）；flow 未回答该窗口时仍回退 policy / 机械 pass。flow 下一步不能回答 `select_unselect_card` 时，interrupt 为 `resolution_incomplete` 并提示在当前动作的 `effect{}` 内补 `select_card [目标卡...] count=N`，不再报“not modeled”。
- **L4 反事实 self-play**（`selfplay.ts`）：把录制的 YRP 回放到目标决策、快照+恢复并校验等价，再注入替代的合法选择，双方用各自 playerView 的贪心 stand-in 对弈（不使用假设卡；stand-in 是机械探针，不是对手真实选择）。
- **单回合残局回归**（`endgame.ts`）：从录制快照恢复，我方走当前 live flow/policy（与运行期同样的 flow-engine 门），对手用贪心 stand-in；用于改 flow/policy 后秒级回归。

### 5. 与卡牌契约库的关系

上层业务/BYO 的卡牌行为契约库（Lua 静态提取 + 真实推演校准，数据不在本仓库）可以使用本 sidecar 的真实快照推演来校准：真实引擎观测到的 prompt 序列与静态契约对照并标记 verified / corrected / static_only。契约是辅助，真实 OCGCORE 仍是事实层。详见 `ygo-flow` 仓库的 `docs/card-contracts.md`。

### 6. flow 自进化 RFC（愿景，未实现）

2027-01-01 的 flow 自进化愿景把“中断”视为 flow 长出新分支的契机（把对手实际动作用 `opp` 写回、资源变化用 `if` 分支、复盘后沉淀进 flow 库）。**这是愿景 / 待观察验证，不是实现承诺或语法规范**，也不在本仓库代码中；该愿景尚未形成本仓库发布的公开规范，复盘/策略演进由集成宿主自行实现。

## 本仓库代码现状（2027-01-02 同步）

| 路径 | 内容 | 许可 |
| --- | --- | --- |
| `src/dryrun/*.ts` | 15 个文件：快照 dry-run 库（flow engine、offers、observation、cards、mechanic defaults、runtime、assertions、premises、resolution、process-listeners、selfplay、endgame、HTTP server）。 | AGPL-3.0-or-later |
| `dryrun-server.ts` | sidecar 入口（`CORE_DRYRUN_HOST`、`CORE_DRYRUN_PORT`、`CORE_DRYRUN_TOKEN` / `CORE_DRYRUN_TOKEN_FILE`、`CORE_DRYRUN_MAX_CONCURRENT`、`CORE_DRYRUN_MAX_QUEUE`、`YGOPRO_DIR`）。 | AGPL-3.0-or-later |
| `tests/` | 11 个 dryrun 测试文件（100 tests，AGPL-3.0-or-later；含 `chain-label-parity.spec.ts`、`effect-number.spec.ts`）+ 上游包装层测试（MIT），全套 23 suites / 140 tests。需要 `YGOPRO_DIR`。 | AGPL-3.0-or-later / MIT |
| `DRYRUN.md` | 入口/语义简述。 | AGPL-3.0-or-later |
| `docs/design-20270101.md` | 2027-01-01 推演设计速览。 | AGPL-3.0-or-later |
| `docs/core-dryrun-contract.md` | 字段级契约：快照通道、HTTP 载荷、语义、限制 + §13–§19+（effect 装饰、默认 override、assert、phase、subflow/control 探测输入等）。 | AGPL-3.0-or-later |
| `Dockerfile.dryrun`、`scripts/build-dryrun.js`、`tsconfig.dryrun.json` | sidecar 镜像/构建。 | AGPL-3.0-or-later |
| `patches/srvpro2-core-dryrun.patch` | srvpro2 快照通道补丁（基线 ElderLich/srvpro2 `aa4311f`）。 | MIT |
| `src/...`、`package.json`、`build.js`、上游测试等 | koishipro-core.js v1.5.5 包装层。 | MIT — `LICENSES/MIT-koishipro-core.txt` |
| `src/vendor/wasm_cjs/`、`src/vendor/wasm_esm/` | 上游自带的 `libocgcore.{cjs,mjs,wasm}`。 | 上游许可未确认；本文按 GPL-2.0-or-later 保守处理（见下） |

### 构建与测试

需要 Node（测试于 18.18.2；容器用 Node 24）与标准 npm。

```bash
npm ci

# 需要你自己的 YGOPRO_DIR：cards.cdb 与 script/（本仓库不提供任何游戏数据）：
YGOPRO_DIR=/path/to/ygopro npx jest --runInBand
# 只跑 dryrun 相关（11 suites / 100 tests）：
YGOPRO_DIR=/path/to/ygopro npx jest tests/dryrun.spec.ts tests/dryrun-assert.spec.ts tests/dryrun-premises.spec.ts tests/dryrun-resolution.spec.ts tests/dryrun-static.spec.ts tests/phase-anchor.spec.ts tests/response-plan.spec.ts tests/select-unselect.spec.ts tests/selfplay.spec.ts tests/chain-label-parity.spec.ts tests/effect-number.spec.ts --runInBand

# 类型检查：
npx tsc --noEmit

# 构建 sidecar（CommonJS，输出 dist-dryrun/）：
node scripts/build-dryrun.js
node dist-dryrun/dryrun-server.js
```

`Dockerfile.dryrun` 以 `ygo-srvpro2:aa4311f` 为基础镜像（该镜像 `node_modules` 已包含 koishipro-core 依赖）。从上游 srvpro2 + 本仓库公开补丁构建该基础镜像的完整步骤：

```bash
# 1) 上游 srvpro2（ElderLich/srvpro2，MIT）在 aa4311f；卡数据由使用者自备
git clone https://github.com/ElderLich/srvpro2.git /tmp/srvpro2
cd /tmp/srvpro2
git checkout aa4311f
git apply --check /path/to/ygo-flow-dryrun/patches/srvpro2-core-dryrun.patch
git apply /path/to/ygo-flow-dryrun/patches/srvpro2-core-dryrun.patch
# 不要打包游戏资源（cards.cdb / Lua / 卡图等由使用者挂载）
docker build --build-arg NO_RESOURCE=1 -t ygo-srvpro2:aa4311f .

# 2) 回到本仓库，构建 sidecar 镜像
cd /path/to/ygo-flow-dryrun
npm ci && node scripts/build-dryrun.js
docker build -f Dockerfile.dryrun -t ygo-core-dryrun:local .
```

补丁本身是 MIT；它与 AGPL 的 dryrun 库是独立作品。镜像构建需联网拉取 npm/上游源码；不要把下载的脚本/卡库打进镜像；快照通道必须在私有容器网络运行，不要发布端口。

2027-01-02 同步验证（在本仓库实测，代码同步到 fork `85d043f`）：dryrun 相关 11 suites / 100 tests 通过；全套 23 suites / 140 tests 通过（`YGOPRO_DIR` 使用本地素材）；`npx tsc --noEmit` 与 `node scripts/build-dryrun.js` 通过。所有 dryrun 测试都以真实 OCGCore WASM 运行，需要使用者自备 `cards.cdb` 与 `script/`；合成/结构类测试见各 spec。

### 2026-12-27 时的真机证据

- 骨架抽取后，YgoPlayer 报告了一次 test 旁路集成运行：两局、5 次真实 pending 快照，`core_dryrun` 调用全部可用且 ok（快照 GET 163–174 ms，sidecar 31–99 ms）。这验证了真实 pending 快照通道，但纠错回轮（dryrun error → 回喂 → 修订 → 安装）与 hypothesis 分支**没有在真机触发**（只有单测）。把那时的状态当作实验性证据，不是稳定结果。
- 更广的 YgoPlayer agent 实验是负结果（0 胜 4 负）；这一层是基础设施，不是强玩家。

## 安全说明（重要）

- 快照是完整的对局内存，包含对对手隐藏的信息（手牌、盖卡等；可见视图里没有的牌序也仍在内存里）。把它当秘密，并视为很大的攻击面。
- `/dryrun` 必须只在私有网络（例如 compose 网络）；**不要发布端口**。快照通道同样不得暴露公网。
- 共享 token 从 `CORE_DRYRUN_TOKEN` 或 `CORE_DRYRUN_TOKEN_FILE` 读取；不要写进日志、URL 或源码。按现状，未配置 token 时服务器会警告但仍会启动（只适合网络隔离的容器）；公开部署前必须改掉。
- 请求体可达 128 MiB（22 MB 的 base64 快照是正常的）；默认同一时间只处理一个在途 dry-run（`CORE_DRYRUN_MAX_CONCURRENT` 默认 1，等待队列 `CORE_DRYRUN_MAX_QUEUE` 默认 8，满则返回 503 busy）。恶意或有 bug 的调用方可以让 sidecar 分配大量内存/CPU；请按部署加鉴权、限流与资源限制。sidecar 是可信对等方工具，不是互联网服务。
- 尺寸/内存/CPU 边界与威胁模型在公开 demo 服务前仍需正式审查。

## 已知限制

- `select_card` 的 hint / `hint_name` 不可得；使用它的步骤不会匹配。
- `select_place` 支持显式 `place` 步骤与自动默认链；未写显式步骤时最终回退确定性的首个合法默认。
- 响应策略未完整建模：`select_chain` 支持显式 `chain`/`chain_pass`、response plan/phase plan 与默认链 override，但仍不是通用响应策略引擎。
- 对手策略除单点 hypothesis（从真实合法 chain offers 中选）与 `opp` 作用域驱动外不建模；endgame/selfplay 的贪心 stand-in 仅用于回归/反事实，不是真实决策。
- 假设手牌不能注入；不支持的 prompt（`select_sum`、`announce_*`、`select_counter` 等）以 `unsupported_prompt` 结束。
- 快照在一方 pending response 时可用；设计也支持 record-room pending 快照。
- 快照精确重放是确定性的，但 dry run 是有界的单线探索，不是对整局决斗的证明。
- `docs/core-dryrun-contract.md` 已补 §13–§19+ 字段级契约；上游 `srvpro2` 补丁与 sidecar 的部署仍需使用者自行完成（见构建章节）。

## 许可与 WASM 说明

**本仓库新增代码**（`src/dryrun/`、`dryrun-server.ts`、测试、文档、Dockerfile）按 **AGPL-3.0-or-later** 发布——见 [LICENSE](LICENSE)（AGPL v3 全文；“or later” 在 README 与文件头声明）。上游 koishipro-core 包装层是 **MIT**（`LICENSES/MIT-koishipro-core.txt`，Copyright 2021 Nanahira），保持 MIT。srvpro2 补丁是 **MIT**（便于回馈上游）；目标 srvpro2 也是 MIT。

**WASM 部分**：上游 koishipro-core.js 作为包是 MIT，但仓库提交了 vendor 构建的 `libocgcore.{cjs,mjs,wasm}`；`scripts/download-vendor.js` 从 CDN 获取它们，维护者（Nanahira）指向 `code.moenext.com/nanahira/ygopro-core` 作为构建源——该仓库的 LICENSE 是 **GPL-2.0-or-later**，而非 MIT；确切 commit 与构建参数未确认。其它上游线许可不同（Fluorohydride/ygopro-core MIT、mycard/ygopro-core MIT、edo9300/ygopro-core AGPL-3.0-or-later）。在无法确认宽松许可的情况下，我们保守地把 bundled WASM 视为 **GPL-2.0-or-later**（全文 `LICENSES/GPL-2.0.txt`），组合作品整体按 **AGPL-3.0-or-later** 分发。GPL-2.0-or-later 允许 “or later”，这是保守选择。**这不是法律意见。**

**2026-12-27 维护者裁定**：接受 AGPL-3.0-or-later 作为本仓库的最终许可；询问函不发送；暂不做从 MIT 源重编。上游来源与不确定性如实保留在本说明与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 中。若重分发构建镜像/二进制，请按 GPL/AGPL 履行对应源码与许可义务：本仓库包含包装层源码与构建脚本；CDN WASM 的确切构建源仍待上游确认。

本仓库不包含 `cards.cdb`、Lua 脚本、`strings.conf`、`lflist.conf`、卡图、截图或其他游戏素材；`YGOPRO_DIR` 由使用者提供。Yu-Gi-Oh! 是 Konami Digital Entertainment 的商标；本项目非官方，与 Konami 无关联、未获认可或赞助。

## 出处

- Fork 基底：purerosefallen/koishipro-core.js v1.5.5，commit `ffbc5d4`。
- Fork 提交：`eded99f`（`dsh/duel-snapshot`，2026-12-27 首次抽取）→ `680d680`（2027-01-01 同步；`select_unselect_card` 的 `select_card` 映射、整数 card_id names）→ `b5fc858`（`prompt_mismatch` 文案：先列规范步骤 op，再注明它回答的引擎 prompt）→ `c314713`（chain gate 消费完成的 unselect plan；`select_unselect_card` 的 `resolution_incomplete` 可行动消息）→ `1e81713`（`chain` 步骤对同名卡的 `select_effect_yn`/`select_yesno` 隐含 yes；`phase-anchor.spec.ts` 新增 1 个用例）→ `3464f84`（2027-01-01 phase 瞬时语义、`phase End`/`end` 分离、`flow.auto` 移除、`spsummon` 改名、chain 无块）→ `2be396e`（2027-01-02 尾随 `end` 关闭 End phase frame）→ `e2d5b28`（`if/else/branch/loop/scope` 未走分支 `skipped`；verdict 只看实际路径；失败 dryrun 总有可执行 errors）→ `cf86ea6`（显式 chain pre-steps 的 `phase_pre_window_missed`）→ `4cd280e`（chain offer label 与运行期一致）→ `85d043f`（`effect=N` 按 `effect_desc` 过滤 offer；plan 驱动的 effect-yn no；无 `effect_desc` fail-closed；新增 `effect-number.spec.ts`）。
- 本仓库是全新 git 历史：不包含上游/fork 的提交历史。
- 相对基线的 16 个上游删除文件都是 `src/dryrun` 新增、`dryrun-server.ts`、dryrun 测试/构建文件与文档。
- 内部笔记/报告、部署备注与本地测试快照不随本仓库分发。

## 当前公开范围与后续同步

已随 fork `85d043f` 同步到本仓库：

- **`src/dryrun/`**（15 文件）：在 2026-12-27 的 9 文件基础上新增 `assertions.ts`、`premises.ts`、`resolution.ts`、`selfplay.ts`、`endgame.ts`、`process-listeners.ts`，并更新 `dryrun.ts`、`flow-engine.ts`、`offers.ts`、`observation.ts`、`types.ts`、`cards.ts`、`server.ts`、`runtime.ts`、`mechanic-defaults.ts`。
- **`dryrun-server.ts`**：新增 `CORE_DRYRUN_MAX_CONCURRENT` / `CORE_DRYRUN_MAX_QUEUE` 背压配置，使用 AGPL 头。
- **`tests/`**：新增 `dryrun-assert.spec.ts`、`dryrun-premises.spec.ts`、`dryrun-resolution.spec.ts`、`dryrun-static.spec.ts`、`phase-anchor.spec.ts`、`response-plan.spec.ts`、`select-unselect.spec.ts`、`selfplay.spec.ts`，并更新 `dryrun.spec.ts`；`b5fc858` 更新 `flow-engine.ts` 的 `prompt_mismatch` detail；`c314713` 在 `dryrun.ts` 的 chain gate 消费完成的 `unselect_plan`、给出可行动的 `resolution_incomplete`，并在 `tests/select-unselect.spec.ts` 新增 2 个用例；`1e81713` 在 `flow-engine.ts` 让 `chain` 步骤对同名卡 `select_effect_yn`/`select_yesno` 隐含 yes（有限定 `params.card` + `yes` offer），并在 `tests/phase-anchor.spec.ts` 新增 1 个用例；`3464f84` 更新 `flow-engine.ts`（phase 帧/`pre_steps`/`mechanicAuto`/尾随 end）、`dryrun.ts`（chain gate 消费尾随 end、wait → `phase_not_reached`）、`endgame.ts`/`selfplay.ts`（去 auto 依赖）及 `tests/{phase-anchor,dryrun}.spec.ts`（phase 瞬时/`phase End`/`end`/无 auto 语义）；`2be396e` 在 `flow-engine.ts` 的尾随 `end` 关闭 End phase frame 并锚定父层；`e2d5b28`/`cf86ea6`/`4cd280e`/`85d043f` 更新 `dryrun.ts`/`flow-engine.ts`/`offers.ts`，新增 `tests/chain-label-parity.spec.ts` 与 `tests/effect-number.spec.ts`（后者使用真实卡号/卡名/desc 字面量，与仓库既有真实卡测试先例一致），并扩展 `tests/{dryrun,phase-anchor}.spec.ts`。全套 23 suites / 140 tests（dryrun 11 suites / 100 tests）通过（2027-01-02 实测）。
- **文档**：`docs/design-20270101.md`、`docs/core-dryrun-contract.md`（§13–§19+ 字段级契约）、`CHANGELOG.md` 已随代码更新；README 顶部保留高频开发/无稳定性保证声明块。

不在本仓库（上层业务/BYO）与依赖方向：

- 控制器、authoring loop、默认决策候选源、经验/策略脚本运行库、复盘/评审（P6）与卡牌契约数据属于上层集成宿主或使用者自备数据；本仓库不 import 它们，缺少它们仍可构建/测试/推演。
- 上游 fork 的增量补丁/bundle、内部报告与本地测试快照不随本仓库分发。
- `Dockerfile.dryrun` 仍需 `ygo-srvpro2:aa4311f` 基础镜像；从 upstream srvpro2 + 公开补丁构建的步骤已写入构建章节。`dist-dryrun/` 不提交。
- 卡牌契约校准脚本/数据不在本仓库；侧车只负责真实快照推演，校准由使用者自己的流程完成。
- `srvpro2` 补丁在本仓库独立维护；应用前按 `patches/README.md` 做 `git apply --check`，更新后跑 `tsc --noEmit`、启动与鉴权检查。

字段级契约（含 §13–§19+）见 [docs/core-dryrun-contract.md](docs/core-dryrun-contract.md)；设计见 [docs/design-20270101.md](docs/design-20270101.md)；变更记录见 [CHANGELOG.md](CHANGELOG.md)。
