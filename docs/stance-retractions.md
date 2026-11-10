# 嘉宾改口后，观众看到哪一版

场馆讨论里，甲说“我支持场馆提前开门。”乙赞成同一方案。随后甲说“我收回刚才的意见。我反对场馆提前开门。”下表中的模型替身刻意继续引用最初的两句话。每场都从正常建场、生成阵容、确认开播走到主持人总结。

| 模型何时提议共识 | 修复前（`3b37ca4`） | 修复后 |
| --- | --- | --- |
| 甲改口后首次提议 | 出现一条共识发布事件。SQLite 快照和主持人总结均保留旧共识。 | 零条旧共识发布事件；快照中没有这条洞察，旧共识和甲已撤回的赞成原话也不能入选总结。甲的改口仍在实录里。 |
| 先发表当时有依据的共识，甲随后改口 | 事件日志只有初版。原观众和刷新页面仍显示“共识”，总结仍称双方一致。 | 改口当轮给同一洞察 ID 追加一版，标明“共识已撤回”，包含改口发言 ID。初版事件和引用仍可回放。此时没有自动生成分歧。 |
| 模型再用甲的改口和乙仍有效的赞成原话提议分歧 | 浏览器仍显示旧共识。 | 观众看到有据分歧，直播页和刷新页显示同一总结。按 Enter 可定位甲、乙原话，也可从历史卡分别找回初始依据和改口原话。 |

一次 Chromium 实收记录中，场馆房间的序号 21 发布共识 `I21`，26 给 `I21` 标记撤回。直到 35 收到引用改口原话的新分歧 `I35`，36 才结束。报告房间只收到序号 33 的分歧 `I33`，34 结束，整场没有共识事件。Playwright 的 `published-versions` 附件包含当次真实发言 ID、各版有序来源及总结。

在“是否推迟提交报告”的第二个房间复跑了改口后迟报旧共识的顺序。其他 Vitest 对照包括追问、另一项行动、同一行动的不同条件、只撤回支持但尚未反对，以及甲再次赞同。即使重新表态与最初的发言逐字相同，新共识也必须引用这次发言的新 ID。关闭前从旧版本留下的直播数据库恢复时，只追加一次缺失的修订。[业务回归](../backend/tests/retracted-positions.test.mjs) · [Chromium 回归](../frontend/integration/retraction.spec.ts)

公开快照与 SSE 都采用 `insight.published` 的版本语义。撤回版沿用原洞察的 ID、正文和引用，另带 `withdrawnBy`。同房序号决定哪一版是当前版本。数据库在同一事务里保存当轮发言、修订和通过校验的提案；观众加入、刷新与回放读取已提交数据。只有仍然有效的洞察才作为模型后续讨论的依据。[公开契约](openapi.yaml) · [更新洞察的事务](../backend/insights.mjs)

程序按说话人、发言顺序、行动及可识别的限定语核对明确立场。指代不清或需要解释的转述仍需回看原话。本次测试使用模型替身；已结束房间保留当时实际播出的历史记录。

从仓库根目录复跑，使用 Node.js 24 与锁定的 pnpm。前后端依赖与浏览器安装步骤见 [README](../README.md)。

```sh
pnpm --dir backend exec vitest run tests/retracted-positions.test.mjs
pnpm --dir frontend exec playwright test --config playwright.live.config.ts retraction.spec.ts
pnpm --dir backend test
pnpm --dir backend typecheck
pnpm --dir frontend build
pnpm --dir frontend test:events
CI=1 PLAYWRIGHT_TEST_PORT=5284 pnpm --dir frontend test:e2e
pnpm --dir frontend exec playwright test --config playwright.live.config.ts
pnpm --dir frontend exec playwright test --config playwright.occupation.config.ts
pnpm --dir frontend exec playwright test --config playwright.security.config.ts
```

同一份 18 项时序 Vitest 在原基线上为 13 红、5 绿，修复后为 18 绿。两项原生 SSE 浏览器用例从 2 红变为 2 绿。初次红灯提交为 `90fe95b`。
