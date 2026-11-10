# 阶段 07 · 直播阅读与发布依据

基线 `6639ec4`。阶段 06 归档了排练室一场真实讨论的 7 条原话、同一条分歧的 5 个公开版本和主持人收尾。本次把当时的误判送回发布入口，比对浏览器实收 SSE、SQLite 快照和页面文字。[原始讨论](stage-06/gemini-room.json) · [逐字审稿](stage-06/gemini-review.json)

## 观众在直播中能读到什么

Chromium 记录了 `guest.state` 的准备、发言和完成三帧。基线逐帧采样中，嘉宾姓名、状态和公开关注点一起可见的时长为 0 毫秒（准备）、0 毫秒（发言）。新呈现层给两个状态各留约 1.5 秒；实录、洞察与总结在到达时即可读取。连续来帧时优先展示当前正在阅读和最新的一轮，避免嘉宾席与现场相隔多轮。[逐帧读数及恢复实验](stage-07/visibility.md)

## 发布回归

| 送入发布路径的材料 | 基线 | 修复后的公开结果 |
| --- | --- | --- |
| 历史分歧 I19@19。林悦问四晚固定还是每周抽签，张志远说“我认为固定给一支剧团更优” | 产生一条洞察、两条引用和一条发布事件 | 暂缓该项。提问和单方意见不足以代表两方，新的有效专家发言仍照常播出 |
| I19@34。张志远指出完全随机可能妨碍成剧，陈晓涵明确支持抽签并说明公平理由 | 已有四条来源 | 分歧保留，四条引用按提案顺序指向本房已播陈述 |
| 主持人曾说“各方已达成共识，即排练室资源应最大化服务于公共文化事业” | 原段直接写入总结 | 收尾保留有据的分歧。未经双方表态的共同目标和按比例拆分四晚的提议被省略 |
| 图书馆周五自习室如何分配 | 主持人二选一的提问也被算作一方 | 先等到两位嘉宾表态，再发布现场入座与提前预约的分歧。收尾省略没人提出的午夜闭馆安排 |

两组浏览器用例均从建场、确认走到结束。Chromium 实收到的洞察正文、引文顺序和总结与 SQLite 快照一致，整页刷新后仍能读到相同内容。后端另以冷库处置、混合陈述与设问、弃权和旧房恢复检查发布规则。[Vitest 发布用例](../backend/tests/editor-publication.test.mjs) · [浏览器回归](../frontend/integration/editorial.spec.ts)

项目 Skill 要求先提取命题，再核条件、对齐原话、给结论。程序核对同房已播、不同说话人及常见直接表态、提问与弃权句式；这些规则不能判定任意两句话在同一条件下是否相容，也不能证明每一处模型改写的力度都准确。历史已播事件保留原文。旧房恢复收尾时会按当前规则重查已发布洞察的来源。[审稿步骤](../.agents/skills/roundtable-editor/SKILL.md)

## 定向 Gemini 实测

修改了总结模板。主持人从本房有依据的分歧、共识和带姓名的逐字引文中选句并排序。程序从模型应答中采用能和供选句完整对上的内容；若整段都对不上，改用已核对的洞察或原话收尾。

在独立检出 `8924fdf` 的内存数据库中，用归档原话和审稿保留的第 34 号版本恢复到六步结束、等待总结的检查点。后端从**该检出自己的** `backend/.env` 读取凭据。实际模型 `gemini-3.1-flash-lite` 收到 8 条供选句，选中了一条有据分歧。系统保存该句并发布 1 个 `room.ended`。阵容、开场、讨论各 0 次，总结 1 次，重试 0 次。[模型选句与最终正文](stage-07/gemini-summary.json)

从仓库根目录在已配置的项目上复跑；这条命令会发起实际模型请求。

```sh
(cd backend && node --env-file=.env ../scripts/probe-editorial-summary.mjs)
```

## 新目录启动与回归

从本阶段的实现提交 `b46d463` 使用 `git clone --no-local` 独立检出，启动前确认两个 `node_modules`、`backend/.env` 和默认 SQLite 文件均不存在。Node.js v24.22.1、pnpm 11.25.0。按 README 分别执行锁文件安装，初始化 `backend/data/roundtable.sqlite`；种子首次导入 5 场，第二次新增 0 场。[安装、两种入口及复跑命令](../README.md)

| 检查 | 本机结果 |
| --- | --- |
| 无 Key、仅前端 | 390、1440、1920 三种宽度共 12 项通过。以 Tab/Enter 激活分歧的两侧来源，焦点先到程砚 T13，再到林岚 T15 |
| 同一前端连接真实本地 HTTP | 依 README 启动 API，`GET /rooms` 返回 200，列出五场已导入的待确认讨论。无 Key 的样例在三个宽度再跑 3/3 通过；选择自拟议题后可见“生成嘉宾阵容”。前端使用 5297，默认 5173 当时已有其他进程；后端使用 3001，允许来源与前端端口一致 |
| 后端与前端 | 99 项 Vitest 通过。后端类型检查、前端 TypeScript 检查及 Vite 生产构建、2 项事件测试均通过 |
| 端到端 | 真实 HTTP/SSE 的替身测试 4/4（含排练室、图书馆新题和双房隔离）；职业和逐帧恢复 1/1；原安全回归 1/1 |
| 附带契约 | 临时空库、外键与跨房拒绝、五组种子、三组编辑样例、阶段 06 的公开引文离线校验均通过 |

新检出的服务启动实验使用由示例复制出的空白凭据配置。上方真实总结实验则在独立检出中配置了仅由后端加载的真实凭据；CI 始终用替身。

## PR #3 追加验收

### 相反立场曾被写进公开共识

在 `539be9c` 的发布逻辑上，替身从建场、生成阵容和确认开播走到主持人收尾。甲说“我支持场馆提前开门。”乙说“我反对场馆提前开门。”模型仍提交“双方一致主张提前开门”。公开的 `insight.published` 和独立 SQLite 连接读出的快照都含有这条共识，两条引用已写入。结束事件及快照总结均为“本场共识：双方一致主张提前开门。”。这组失败断言保存在提交 `3bc6868`。

Chromium 的四组对照在这个提交上为 **1 绿、3 红**。仅双方赞成的正例通过。相反立场、条件不同、换题后表达异议三组均收到了错误共识，刷新后仍可读到。浏览器用例逐条比对网络帧、独立 SQLite 快照、实录、洞察卡与总结。主例另外让模型在下一轮提交引用相同两条原话的分歧，以区分拒绝错误共识和发布有据分歧。[业务入口回归](../backend/tests/editor-publication.test.mjs) · [真实 HTTP/SSE 与浏览器断言](../frontend/integration/stance.spec.ts)

修复后，同一条校验同时用于发布与收尾选句。它先核对本房已播来源及说话人，再把提案中的行动、方向和条件对回原话。原话只在满员时赞成暂停售票，就不能据此发布“设备故障时暂停售票”或“满员时恢复售票”。暂缓的提案不产生洞察、引用或发布事件；该轮其他有效发言正常提交。程序也不会替模型把被拒的共识改贴成分歧。[逐句核对](../backend/stance-evidence.mjs) · [发布事务](../backend/insights.mjs) · [收尾时重查证据](../backend/editorial.mjs)

真实排练室与黄金样例的逐字原话继续作为回归。另将数据库、实时传输及职业测试里用于触发洞察的虚构台词补足行动、立场或理由，使其在新规则下仍可验证跨房拒绝、原生续接、职业显示与引用顺序。历史观测文件保留当时台词。复杂暗示、同义转述与多重限定仍需逐句审稿。本轮保留了现有模型模板与响应格式，新增验证全部使用替身。

### 大厅与阵容确认页的实测尺寸

下表为默认 5 场大厅与 5 人确认页的文档高度。压力场景另用 13 场讨论、300 字议题和七人阵容，后两列给出容器从顶部滚到最后一项的实际位移，单位均为 CSS 像素。

| 视口 | 大厅修复前 → 后 | 确认页修复前 → 后 | 修复后 13 场列表内滚 | 修复后 7 人名单内滚 |
| --- | --- | --- | ---: | ---: |
| 390×844 | 1504 → 844 | 1101 → 844 | 2005 | 1283 |
| 1440×900 | 1056 → 900 | 900 → 900 | 697 | 347 |
| 1920×1080 | 1167 → 1080 | 1080 → 1080 | 697 | 173 |

三种视口中最后一张房卡和末位嘉宾的立场全文均能读到；滚动时页面偏移始终为 0。确认开播按钮留在首屏，按 Tab、Enter 后，观众在同房演播厅读到开场。桌面默认五人名单可以完整显示；七人长名单才需要滚动。[修复前原始尺寸与焦点](stage-07/layout-before.md) · [修复后容器尺寸与复跑命令](stage-07/layout-after.md)

### 追加验收的复跑结果

Node.js 24.22.1，pnpm 11.25.0，Chromium。本机 52 项内容发布用例全部通过，包含在全量 135 项 Vitest 中。后端类型检查、前端类型检查及生产构建、2 项前端事件测试通过。25 项 Playwright 分别为样例 12、区域滚动 3、真实 HTTP/SSE 8、职业与状态 1、安全回归 1。SQLite 暂存库与 OpenAPI 3.1 的 27 个媒体样例和 6 帧 SSE 同样通过。README 中列出了六个操作，以及由真实中断和逐帧读数得出的两项后续改进。

从仓库根目录执行。已有 Chrome 时可设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。新装浏览器、锁定依赖及空库契约的命令见 [README](../README.md)。

```sh
pnpm --dir backend exec vitest run tests/editor-publication.test.mjs
pnpm --dir frontend exec playwright test --config playwright.live.config.ts stance.spec.ts
CI=1 PLAYWRIGHT_TEST_PORT=5285 pnpm --dir frontend exec playwright test --config tests/layout.config.ts
pnpm --dir backend test
pnpm --dir backend typecheck
pnpm --dir frontend build
pnpm --dir frontend test:events
CI=1 PLAYWRIGHT_TEST_PORT=5284 pnpm --dir frontend test:e2e
pnpm --dir frontend exec playwright test --config playwright.live.config.ts
pnpm --dir frontend exec playwright test --config playwright.occupation.config.ts
pnpm --dir frontend exec playwright test --config playwright.security.config.ts
```
