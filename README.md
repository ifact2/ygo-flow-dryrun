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

## 简述

`ygo-flow-dryrun` 是面向游戏王决斗 agent 的**实验性快照推演层（L2）**：把运行中的 OCGCore 对局快照恢复到新的 WASM 实例，再用**真实引擎**逐步执行 `ygo-flow/1` 计划，用真实结算证明「这个 flow 在真实决策时刻能否这样走」。它是廉价 L1 静态检查器（独立仓库 `ygo-flow`，MIT）下面的引擎层，提供快照 dry-run 库、HTTP sidecar、反事实 self-play 与单回合残局回归。

本仓库是 [purerosefallen/koishipro-core.js](https://github.com/purerosefallen/koishipro-core.js) **v1.5.5**（基线 `ffbc5d4`）的 fork（分支 `dsh/duel-snapshot`），完全自包含，可独立构建/测试/推演。控制器、authoring loop、默认决策候选源、经验/策略运行库、复盘/评审与卡牌契约数据属于**可选集成宿主（optional integrating host）**或使用者自备数据（**upstream-licensed BYO**），不在本仓库；依赖方向单向：**宿主 → ygo-flow-dryrun**。上游 README 保留为 [README.upstream.md](README.upstream.md)。

## 示例

最小 quickstart（Node 18+ 与标准 npm；测试于 18.18.2，容器用 Node 24）：

```bash
npm ci
npx tsc --noEmit                # 类型检查
node scripts/build-dryrun.js    # 构建 sidecar（CommonJS → dist-dryrun/）
YGOPRO_DIR=/path/to/ygopro node dist-dryrun/dryrun-server.js
```

运行测试（需自备 `YGOPRO_DIR`，见「数据」）：

```bash
YGOPRO_DIR=/path/to/ygopro npx jest --runInBand    # 全套 23 suites / 140 tests
```

更多用例见 [tests/](tests/)（dryrun 相关 11 个 spec / 100 tests）；入口、语义与环境变量见 [DRYRUN.md](DRYRUN.md)（含 Docker 基础镜像构建步骤）。字段级集成契约见 [docs/core-dryrun-contract.md](docs/core-dryrun-contract.md)，设计速览见 [docs/design-20270101.md](docs/design-20270101.md)。

sidecar 只应在私有网络使用、**不要发布端口**（快照包含对对手隐藏的信息）；共享 token 经 `CORE_DRYRUN_TOKEN` / `CORE_DRYRUN_TOKEN_FILE` 配置。

## 数据

<a id="许可与-wasm-说明"></a>

- **不随仓库打包任何 Konami 卡牌数据**：无 `cards.cdb`、Lua 脚本、卡文、卡图、禁限表或其他游戏素材。
- 使用者自备（**upstream-licensed BYO**）`YGOPRO_DIR`，其中包含 `cards.cdb` 与 `script/`；真实推演与测试依赖它（`CORE_DRYRUN_CARDS` / `CORE_DRYRUN_SCRIPTS` 可分别覆写两个路径）。
- **许可证：AGPL-3.0-or-later**（fork 新增代码，见 [LICENSE](LICENSE)）。上游 koishipro-core.js 包装层 MIT、srvpro2 补丁 MIT；bundled `libocgcore` WASM 构建来源未完全确认，按 GPL-2.0-or-later 保守处理，组合作品整体按 AGPL-3.0-or-later 分发——详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [LICENSES/](LICENSES/)。
- Yu-Gi-Oh! 是 Konami Digital Entertainment 的商标；本项目非官方，与 Konami 无关联、未获认可或赞助。
