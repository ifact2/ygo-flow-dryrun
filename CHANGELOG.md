<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Changelog

本仓库的变更记录。仓库处于**高频开发状态**：main 直推、无版本化发布、无稳定性保证；API/DSL 可能随时变化。设计/文档与代码的时间差请先读 README 顶部说明。

## 2027-01-02 — 首页 README 精简重构：简述/示例/数据，更新历史迁入 CHANGELOG

- README 收敛为「顶部固定声明横幅 + 简述 / 示例 / 数据」：顶部声明块（SPDX 头、标题、高频开发/main 直推警告、文档状态与 2027-01-01/02 更新注记、许可/BYO/无游戏数据声明，原第 1–13 行）**逐字保留**（与修改前 HEAD 字节级一致）；横幅下方移除设计速览、代码现状表、构建长文、安全说明、已知限制、许可与 WASM 长文、出处与公开范围等冗余章节，改为指向 `docs/`、`DRYRUN.md`、`tests/`、`LICENSE`、`THIRD_PARTY_NOTICES.md`。
- 原 README 的更新历史/发行说明、出处与真机证据迁入本文件（见文末「历史记录（2027-01-02 自 README 迁入）」）；既有 CHANGELOG 条目与 as-of 注记原样保留，不丢失信息。横幅内的日期性更新注记按红线原字保留，其内容已在本文件既有同步条目中覆盖。
- Docker 基础镜像构建步骤自 README 移入 `DRYRUN.md`（Base image build）；`docs/design-20270101.md` 与 `docs/core-dryrun-contract.md` 中指向 README 旧章节的两处指针同步更新。横幅内 `#许可与-wasm-说明` 锚点由「数据」章节的显式锚点承接。
- 上层集成方统一表述为「可选集成宿主（optional integrating host）」，数据统一表述为「upstream-licensed BYO」；依赖方向单向（宿主 → ygo-flow-dryrun），本仓库完全自包含，不以任何私有上层仓库为使用前提。
- 仅文档变更，无代码/测试改动。验证：`npx tsc --noEmit` 与 `node scripts/build-dryrun.js` 通过；`public_repo_check.py` 本仓库 0 命中、README 顶部声明块六要点齐全。全套 jest 需自备 `YGOPRO_DIR`（本次环境未设置，跳过）。
## 2027-01-02 — 同步 fork `85d043f`：if/else verdict、`phase_pre_window_missed`、chain label parity、`effect=N` + plan yn no（L2）

> 历史条目中的「私有 fork/主仓」「私有测试」等措辞是当时口径；按 2027-01-02 口径，这些是上游 fork / 上层业务或 BYO 数据。历史条目中的测试数保留为当时实测。

### 代码（fork `85d043f`）

- `src/dryrun/dryrun.ts`、`src/dryrun/flow-engine.ts`、`src/dryrun/offers.ts`：未走的 if/else/branch/loop/scope 步骤记 `outcome='skipped'`（不是 `not_reached`），verdict 只判实际路径，失败推演总有可执行 errors；保留显式 chain pre-steps 的 `phase_pre_window_missed` 并提示同阶段平级 chain；chain offer label 与运行期一致（desc 分段 effect text）；`effect=N` 按 `effect_desc` 过滤 `select_chain` offer（无 `effect_desc` fail-closed，绝不取首个 offer）；plan 驱动的可选 `select_effect_yn` 答 `no`（`plan_effect_no`）。
- 注释/文档按依赖单向性口径中性化：控制器/authoring/默认候选源/复盘属于集成宿主（YgoPlayer 等，可选）；内部宿主路径泛化为 `ygo_flow/...` 或宿主描述；移除内部成本字段。

### 测试

- 新增 `tests/chain-label-parity.spec.ts`、`tests/effect-number.spec.ts`；更新 `tests/dryrun.spec.ts`、`tests/phase-anchor.spec.ts`。全套 **23 suites / 140 tests** 通过（dryrun 相关 **11 suites / 100 tests**；`YGOPRO_DIR` 使用本地素材）；`npx tsc --noEmit`、`node scripts/build-dryrun.js` 通过。
- `effect-number.spec.ts` 保留真实卡号/卡名/desc 字面量（与仓库既有真实卡测试先例一致；D11 裁定）。

### 文档

- `docs/core-dryrun-contract.md` 补 §11–§14（同步状态、2027-01-02 语义、§13 字段级契约：effect 装饰、default override/events、assert、phase、子 flow/控制流探测输入、resolution/verdict）；README/`DRYRUN.md`/`docs/design-20270101.md` 更新测试数、fork 提交链、Docker 基础镜像构建步骤（upstream srvpro2 + 公开补丁）与依赖单向性口径；README 顶部声明块保持不变。

## 2027-01-02 — 同步 fork `2be396e`：phase 瞬时语义 / `flow.auto` 移除 / `phase End` 与 `end` 分离 / `spsummon` 改名（L2）

### 破坏性更新（DSL 语义，与 L1 `ygo-flow` 对齐）

- `phase X` 改为**瞬时转阶段声明**：平级后续步骤是该阶段行动；`phase X { ... }` 花括号只允许转入前连锁（`chain`/`chain_pass`/`opp chain`）。dryrun 在阶段确认前 `wait`，错误 prompt 提前到达报 `phase_not_reached` 中断；旧 `phase.steps` 容器报 `phase_legacy_steps`，花括号内阶段行动报 `phase_pre_stmt_invalid`。
- `phase End` = 进入结束阶段；`end` = 回合真正结束；裸 `end` 自动展开为 `[phase End, end]`，`end { ... }` 不再接受。End 阶段己方 `select_chain` 窗口机械 pass；`phase End` 后紧跟 `end` 时，尾随 `end` 关闭 End phase frame 并锚定父层（`2be396e`），避免阻塞后续 sibling / `opp` scope。
- `flow.auto` 完全移除：`newFlowState` 忽略遗留 `auto` 字段，推演改走无条件机械默认 `mechanicAuto`（`select_card` count=min / `select_option` 0 / `select_position` face_up_attack / `select_place` 首个合法 / `select_effect_yn`、`select_yesno` 默认 yes）；L1 编译器对 `auto` 报 `text_auto_removed` / `auto_removed`。`executeAuto`/`selectChainAutoOffer` 仅保留导出、不再被推演路径调用。
- `spsummon_effect` 改名 `spsummon`：effect{} 内为宏（L1 展开），顶层为原语，由 dryrun 执行 canonical 的 `spsummon`。
- `chain <卡名>` / `opp chain <卡名>` 可省略花括号（无块=只声明发动/对手动作）；`chain` 对同名卡的 `select_effect_yn`/`select_yesno` 窗口仍隐含 `yes`，优先级高于机械默认。

### 代码（fork `3464f84` + `2be396e`）

- `src/dryrun/flow-engine.ts`：phase 帧（`pre_steps`/等待确认/transition）、`phase End`/`end` 分离、裸 `end` sugar（`expandEndSugarSteps`）、`mechanicAuto`、`validateStructure` 对旧 phase 容器/`pre_steps` 的校验、尾随 `end` 关闭 End frame。
- `src/dryrun/dryrun.ts`：chain gate 消费尾随 `end`（`_end_consumed_step`）并记录 `end` step trace；`wait` 结果在错误 prompt 报 `phase_not_reached`；移除 chain gate 的 `auto.select_chain` 依赖。
- `src/dryrun/endgame.ts`、`selfplay.ts`：移除 `flow.auto` 依赖。
- `tests/phase-anchor.spec.ts`、`tests/dryrun.spec.ts`：迁移到 phase 瞬时/`phase End`/`end`/无 `auto` 语义；全套 **21 suites / 124 tests** 通过，dryrun 相关 **9 suites / 84 tests**（2027-01-02，需自备 `YGOPRO_DIR`）。

### 文档

- README（状态/设计速览/默认决策链/能力与测试数，fork `2be396e`）、`DRYRUN.md`、`docs/design-20270101.md`、`docs/core-dryrun-contract.md`（快照注记与 2027-01-01 破坏性更新说明）同步；修正 `spsummon_effect` → `spsummon` 的遗留表述。

## 2027-01-01 — 文档澄清：chain 空块 vs 宏内不发动

- 澄清 `chain <卡> { }` 空块 = 只声明发动、不写显式结算步骤（`effect { }` 可省略）；要表示不发动登场诱发用 `chain_pass`，或在 `spsummon` 宏里写空块/`pass`/`effect_no`。README、`docs/design-20270101.md`、`DRYRUN.md` 同步（不改代码/测试）。

## 2027-01-01 — 同步 fork `1e81713`（chain 对同名卡 effect_yn 隐含 yes）

### 代码

- `src/dryrun/flow-engine.ts`（fork `1e81713`）：`chain <卡> { effect { ... } }` 声明“发动这张卡的效果”时，若引擎把可选登场诱发推成 `select_effect_yn`/`select_yesno`（`params.card` 指向该卡）而不是 `select_chain` offer，chain 步骤在存在 `yes` offer 且 `params.card` 命中该卡时答 `yes`（detail `chain implies effect_yes (engine yn adapter)`）；该应答优先于 `auto.select_effect_yn`（即使 auto 写 `yes=false`）。窗口指向别的卡时 chain 不应答，交回 auto / 正常路径。规则与 L1 `ygo_flow/flow.py::execute_step` 同源。

### 测试

- `tests/phase-anchor.spec.ts` 新增 1 个用例（chain 对同名卡 yn 应答 yes / 胜过 auto yes=false / 别的卡不答）；全套 **21 suites / 124 tests** 通过（dryrun 9 suites / 84 tests；`YGOPRO_DIR` 使用本地素材，2027-01-01 实测）。

### 文档

- README、`DRYRUN.md`、`docs/design-20270101.md`、`docs/core-dryrun-contract.md`（快照注记）、`THIRD_PARTY_NOTICES.md` 同步 fork `1e81713` 与 chain→yn 语义、测试数。

## 2027-01-01 — 同步 fork `c314713`（prompt_mismatch 文案与 unselect chain gate）

### 代码

- `src/dryrun/flow-engine.ts`（fork `b5fc858`）：`prompt_mismatch` 的 detail 改为先列出规范步骤 op，再注明它回答的引擎 prompt（`select_card` 回答 `select_card`/`select_unselect_card`），不再把内部 prompt 别名当成可写的下一步列表。
- `src/dryrun/dryrun.ts`（fork `c314713`）：`select_unselect_card` 的最后一次 toggle 后若引擎直接给出 `select_chain`，chain gate 先用 `auto_done` 消费已完成的 unselect plan，再评估 flow 的显式 `chain`/`chain_pass`（或 `auto.select_chain`）；动作记录/`markStep` 使用 plan 消费后的实际步骤。flow 无法回答残留的 `select_unselect_card` 时改为 `resolution_incomplete`（提示在当前动作的 `effect{}` 内补 `select_card [目标卡...] count=N`），不再报 `unsupported_prompt`/“not modeled”。

### 测试

- `tests/select-unselect.spec.ts` 新增 2 个用例（完成的 plan 在显式 `chain_pass` / 显式 `chain` 前自动消费）。全套 **21 suites / 123 tests 通过**；dryrun 相关 **9 suites / 83 tests**；`node scripts/build-dryrun.js` 成功（需自备 `YGOPRO_DIR`）。

### 文档

- README、`DRYRUN.md`、`docs/design-20270101.md`、`docs/core-dryrun-contract.md` 同步到 fork `c314713`：补充 `select_unselect_card` 合并回答与 chain gate 自动消费说明，更新 `prompt_mismatch` 文案口径、移除过时的 `gift_block` 同源描述，更新测试数与 fork 提交链。`docs/core-dryrun-contract.md` 仍为 2026-12-27 脱敏摘要（§13+ 待同步）。

## 2027-01-01 — 同步 fork `680d680` 的 dry-run 代码（L2 增量）

### 代码

- `src/dryrun/` 从私有 fork `dsh/duel-snapshot`（`680d680`）同步：新增 `assertions.ts`、`premises.ts`、`resolution.ts`、`process-listeners.ts`、`selfplay.ts`、`endgame.ts`；更新 `dryrun.ts`、`flow-engine.ts`、`offers.ts`、`observation.ts`、`types.ts`、`cards.ts`、`server.ts`、`runtime.ts`、`mechanic-defaults.ts`（共 15 文件）。
- `select_unselect_card` 现在由现有 `select_card` 步骤一次性映射（严格目标集、`count` 默认 `min`、先取消多余已选再选缺项、`finish`/`cancel`/`count=0` 处理；候选不足中断）；`select_card`/`auto`/`chain` 的 `names` 支持整数 card_id。
- `dryrun-server.ts` 增加 `CORE_DRYRUN_MAX_CONCURRENT` / `CORE_DRYRUN_MAX_QUEUE` 背压配置。
- 公开副本清理：移除内部成本计数字段与内部路径注释；`dryrun-assert` 的 fixture 写入目录改为 `YGO_ASSERT_FIXTURE_DIR`（默认 `test-fixtures/`）。

### 测试

- 新增/更新 `dryrun-assert`、`dryrun-premises`、`dryrun-resolution`、`dryrun-static`、`phase-anchor`、`response-plan`、`select-unselect`、`selfplay` 与 `dryrun.spec.ts`；全套 **21 suites / 121 tests 通过**，dryrun 相关 **9 suites / 81 tests**；`node scripts/build-dryrun.js` 成功（需自备 `YGOPRO_DIR`）。

### 文档

- README 顶部加入高频开发/无稳定性保证警告（中英双语）；代码现状、构建/测试、已知限制、出处与“当前公开范围与后续同步”同步到 `680d680`。
- `DRYRUN.md`、`docs/design-20270101.md` 顶部状态与相关陈述同步；`docs/core-dryrun-contract.md` 仍为 2026-12-27 脱敏摘要（§13+ 待同步）。

## 2027-01-01 — 公开前文档更新（历史；代码随后已同步）

### 文档

- README 重写为中文，顶部显著标注“文档反映 2027-01-01 设计；仓库代码为 2026-12-27 骨架，同步进行中”；补充快照链路、`compile` = 证明、同源、默认决策链、2026-12-31/2027-01-01 推演能力（当前 fork，未同步）与代码同步缺口。
- 新增 `docs/design-20270101.md`（快照通道/HTTP 契约/推演语义/逐行动结算/乐观未知/assert/默认链/L4 self-play 与残局回归/边界）与 `CHANGELOG.md`。
- `DRYRUN.md` 与 `docs/core-dryrun-contract.md` 顶部加“2026-12-27 快照文档”说明。

### 许可状态说明更新

- 按维护者 2026-12-27 的裁定，明确本仓库以 **AGPL-3.0-or-later** 发布（此前文档写的“许可未解决、发布阻塞”已过时）；上游 koishipro-core.js 包装层保持 MIT，bundled `libocgcore` WASM 的构建来源/许可不确定性如实保留，按 GPL-2.0-or-later 保守处理；srvpro2 补丁保持 MIT。
- `THIRD_PARTY_NOTICES.md` 更新为：已决定发布（不再写“发布阻塞”）、列出当前 fork 尚未同步进骨架的新增文件。

### 历史

- 本仓库原有唯一根提交（2026-12-27 抽取，原 `1b4359d`）未包含非公开数据/凭据/内网信息，保留不变；2027-01-01 文档更新为在其上的新提交。

### 代码

- 未变：仍是 2026-12-27 从 fork `eded99f` 抽取的骨架（`src/dryrun/` 9 文件、`dryrun-server.ts`、8 个 dryrun 测试、全套 48 测试）。当前私有 fork 已到 `7bf01f3`（2026-12-31/2027-01-01 增量：22 文件变化，+7014/−148，jest 115 通过），尚未同步进本仓库。

## 2026-12-27 — Phase 0 骨架

- 从 purerosefallen/koishipro-core.js v1.5.5（`ffbc5d4`）的 fork `dsh/duel-snapshot`（`eded99f`）抽取骨架：上游包装层源码/测试 + `src/dryrun/` 快照推演库 9 文件 + `dryrun-server.ts` + `tests/dryrun.spec.ts`（8 测试）+ `DRYRUN.md` + 脱敏英文 `docs/core-dryrun-contract.md` + `Dockerfile.dryrun` + srvpro2 快照通道补丁（MIT）。
- 许可：根 LICENSE = AGPL-3.0-or-later；保留上游 MIT / GPL-2.0 / srvpro2 MIT 文本与 `THIRD_PARTY_NOTICES.md`（当时把 WASM 许可列为发布阻塞；2026-12-27 稍后维护者裁定按 AGPL 发布）。
- 验证：dryrun 8/8、全套 48/48（需要 YGOPRO_DIR），构建 sidecar 成功。

## 历史记录（2027-01-02 自 README 迁入）

> 以下内容为原 README 中的历史/出处/证据与设计注记，2027-01-02 首页精简时迁入；上层集成方按当前口径统一称「可选集成宿主」（原文曾直呼宿主产品名），数据称 upstream-licensed BYO。测试数/时延为当时实测。

### 2026-12-27 时的真机证据

- 骨架抽取后，可选集成宿主报告了一次 test 旁路集成运行：两局、5 次真实 pending 快照，`core_dryrun` 调用全部可用且 ok（快照 GET 163–174 ms，sidecar 31–99 ms）。这验证了真实 pending 快照通道，但纠错回轮（dryrun error → 回喂 → 修订 → 安装）与 hypothesis 分支**没有在真机触发**（只有单测）。把那时的状态当作实验性证据，不是稳定结果。
- 更广的可选集成宿主 agent 实验是负结果（0 胜 4 负）；这一层是基础设施，不是强玩家。

### Fork 出处与提交链

- Fork 基底：purerosefallen/koishipro-core.js v1.5.5，commit `ffbc5d4`。
- Fork 提交链：`eded99f`（`dsh/duel-snapshot`，2026-12-27 首次抽取）→ `680d680`（2027-01-01 同步；`select_unselect_card` 的 `select_card` 映射、整数 card_id names）→ `b5fc858`（`prompt_mismatch` 文案：先列规范步骤 op，再注明它回答的引擎 prompt）→ `c314713`（chain gate 消费完成的 unselect plan；`select_unselect_card` 的 `resolution_incomplete` 可行动消息）→ `1e81713`（`chain` 步骤对同名卡的 `select_effect_yn`/`select_yesno` 隐含 yes；`phase-anchor.spec.ts` 新增 1 个用例）→ `3464f84`（2027-01-01 phase 瞬时语义、`phase End`/`end` 分离、`flow.auto` 移除、`spsummon` 改名、chain 无块）→ `2be396e`（2027-01-02 尾随 `end` 关闭 End phase frame）→ `e2d5b28`（`if/else/branch/loop/scope` 未走分支 `skipped`；verdict 只看实际路径；失败 dryrun 总有可执行 errors）→ `cf86ea6`（显式 chain pre-steps 的 `phase_pre_window_missed`）→ `4cd280e`（chain offer label 与运行期一致）→ `85d043f`（`effect=N` 按 `effect_desc` 过滤 offer；plan 驱动的 effect-yn no；无 `effect_desc` fail-closed；新增 `effect-number.spec.ts`）。
- 本仓库是全新 git 历史：不包含上游/fork 的提交历史。
- 相对基线的 16 个上游删除文件都是 `src/dryrun` 新增、`dryrun-server.ts`、dryrun 测试/构建文件与文档。
- 内部笔记/报告、部署备注与本地测试快照不随本仓库分发。

### 公开范围与依赖方向（补充上方各同步条目）

- 控制器、authoring loop、默认决策候选源、经验/策略脚本运行库、复盘/评审（P6）与卡牌契约数据属于可选集成宿主或使用者自备数据（upstream-licensed BYO）；本仓库不 import 它们，缺少它们仍可构建/测试/推演。
- 上游 fork 的增量补丁/bundle、内部报告与本地测试快照不随本仓库分发。
- `Dockerfile.dryrun` 仍需 `ygo-srvpro2:aa4311f` 基础镜像；从 upstream srvpro2 + 公开补丁构建的完整步骤见 `DRYRUN.md`（Base image build，2027-01-02 自 README 移入）。`dist-dryrun/` 不提交。
- 卡牌契约校准脚本/数据不在本仓库；侧车只负责真实快照推演，校准由使用者自己的流程完成。
- `srvpro2` 补丁在本仓库独立维护；应用前按 `patches/README.md` 做 `git apply --check`，更新后跑 `tsc --noEmit`、启动与鉴权检查。
- 所有 dryrun 测试以真实 OCGCore WASM 运行，需自备 `cards.cdb` 与 `script/`；合成/结构类测试见各 spec。尺寸/内存/CPU 边界与威胁模型在公开 demo 服务前仍需正式审查；sidecar 是可信对等方工具，不是互联网服务。

### 设计注记（原 README「2027-01-01 设计速览」§5–§6）

- **与卡牌契约库的关系**：上层业务/BYO 的卡牌行为契约库（Lua 静态提取 + 真实推演校准，数据不在本仓库）可以使用本 sidecar 的真实快照推演来校准：真实引擎观测到的 prompt 序列与静态契约对照并标记 verified / corrected / static_only。契约是辅助，真实 OCGCORE 仍是事实层。详见 `ygo-flow` 仓库的 `docs/card-contracts.md`。
- **flow 自进化 RFC（愿景，未实现）**：2027-01-01 的 flow 自进化愿景把「中断」视为 flow 长出新分支的契机（把对手实际动作用 `opp` 写回、资源变化用 `if` 分支、复盘后沉淀进 flow 库）。这是愿景 / 待观察验证，不是实现承诺或语法规范，也不在本仓库代码中；该愿景尚未形成本仓库发布的公开规范，复盘/策略演进由集成宿主自行实现。
