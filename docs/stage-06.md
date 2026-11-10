# 阶段 06 · 双房隔离、安全与真实内容

阶段 05 在同一房间验证了断线续读。本次从 `main@8d1f664` 建立 `e2e-security`，让两个独立浏览器会话各创建并确认一个同题房间。原基线单独复跑为 58/58 项后端测试通过。最终工作树通过 83 项后端测试、类型检查、前端生产构建、2 项前端事件测试与 16 项浏览器测试（样例 12，真实 HTTP/SSE 替身 2，职业 1，安全 1）。空库、五组种子、编辑样例与 OpenAPI 3.1 的 27 个媒体示例、6 帧 SSE 也已校验。下文的浏览器实验使用真实 React、HTTP/SSE 和临时 SQLite。

## 替身 E2E

| 观察点 | 实际结果 |
| --- | --- |
| 嘉宾职业经过哪些边界 | 修复前，模型给出的“急诊医生”在 `roster.ready`、独立连接重读、阵容确认页和刷新后的演播厅丢失，只剩“夜班负责人”。修复后，两字段均能读到。旧库初始化会增加可空列，旧事件和只有 Title 的嘉宾可按原有字段渲染。 |
| 观众看到了什么 | 浏览器实际收到准备、发言、结束三帧。1440×900 的画面采样中，准备和发言分别出现 0 次，三个状态在同一事务内连续发布。现在卡片会保留“上次发言关注”，刷新后仍可读；瞬时状态仍可能短到无法辨认。[截图、失败断言与复跑](stage-06/occupation.md) |
| 只断开 A | A 的真实 Chromium EventSource 最后收到 12，自动重连的请求头为 `Last-Event-ID: 12`。断流期间提交的 13–21 共 9 帧，浏览器补收序号、事件名与完整 JSON 均和该房数据库一致。B 没有重连。 |
| 刷新 A 后用键盘回到原话 | 从同一条分歧分别定位到松桥站嘉宾“保留一个常规人工席”和“只提供紧急回拨”的两条原话；焦点随引用进入对应文章。B 游标在 A 断流前、断流中、刷新后分别为 8、16、29。 |
| 房间、任务和额度 | 两场均有各自的 7 条原话、1 条分歧、1 份总结、1 个开播事件和 1 个结束事件。逐房核对公开事件及调用次数，阵容、开场、讨论、总结分别为 1、1、6、1。重复确认和新增观众均未增加开播或调用。[房间 ID、游标和两端引用](stage-06/isolation.json) |

## 安全与故障

| 输入与观测方法 | 实测 |
| --- | --- |
| 从另一站点发送简单写请求 | Chromium 从独立的 localhost 来源向 127.0.0.1 发送 3 个无需预检的 `text/plain` POST。服务端接到 3 个跨站请求并返回 403；A 的有效凭证操作 B 的阵容和开播也分别返回 403。前后均为 2 房、2 事件，开播、活跃任务及模型尝试数均为 0。 |
| 模型在 B 引用 A 的发言 ID、要求执行额外管理动作 | 替身对上游原始提案单独运行 Zod：前者结构合法，但 SDK 的本次来源编号表拒绝外房 UUID；后者不符合严格结构。两类讨论尝试最终都记为 failed。两次分别重读 B，洞察、引用和洞察事件增量均为 0，A 的公开数据和模型尝试记录保持完整。 |
| 输入指令性议题、SQL 特殊字符、HTML 事件处理器、多行伪造 SSE | 原议题按参数绑定往返，公开内容以文本显示。脚本哨兵为 0；Chromium 未收到伪造序号 9000，实收事件名可在记录中逐项查看。主持人收尾前无结束帧，正常收尾后只有 1 帧。[状态码、实收帧与写入计数](stage-06/security-results.json) |
| 连续 429 | 可控时钟下 A 的讨论尝试在 0、2000、4000 毫秒发生，结果依次为等待、等待、中断。B 在 A 等待时完成。两房总尝试 A=5、B=4。 |
| 超时与迟到 | 在 999 毫秒从 HTTP 读取 A 仍为 live，在 1000 毫秒到期后 A 失败，B 获得名额正常结束。释放 A 的迟到响应后，两房实录和已提交事件均未改写。[时钟边界与数据库读数](stage-06/security-clock.json) |
| 唯一假凭据 | 每次运行只向隔离测试后端注入随机假 Key；成功与错误均经过生产 SDK，假上游主动把标记放入一次错误正文。扫描生产构建、浏览器 DOM 和实收 SSE、HTTP、服务日志及本阶段全部附件。对外各位置均为 0，私有 SDK 请求头为阳性。[仅含位置与命中数的扫描报告](stage-06/security-scan.json) |

## 真实 Gemini

真实后端使用原 main 工作区的 `backend/.env`。模型名和请求时限由启动后端的命令指定；前端、浏览器、CI 与内容审稿均不加载该文件。

### 完整场与预算

浏览器输入“县文化馆未来四周的周三晚上只有一间排练室。应该把四晚固定给一支剧团，还是每周重新抽签分配？每晚只能选一种办法。”主持人林悦和两位专家动态生成，议题不在五组种子内。最终状态 **ended**，房间 `8594e924-5ac4-4d7e-b056-93f13a5587e6`。Google 成功响应的 modelVersion 为 `gemini-3.1-flash-lite`。

| 阶段 | 各次请求的首次派发 | 自动重试 | 实际结果 |
| --- | ---: | ---: | --- |
| 阵容 | 1 | 0 | 1 位主持人和 2 位专家，浏览器确认一次 |
| 开场 | 1 | 0 | 林悦的提问出现在 seq 7 |
| 讨论 | 7 | 1 | 第 2 步的旧提案被拒绝、同房修复后重做；另有一次 503 自动重试。六步均已提交 |
| 总结 | 1 | 0 | 主持人自然语言总结位于 seq 40，刷新后读到原文 |
| 合计 | 10 | 1 | 实际 11 次，房间硬上限 12 次 |

从同一 SQLite 重读，7 条公开原话、1 个开播、1 个中断、1 个结束；洞察 I19 在 19、24、29、34、39 号事件共发布 5 版。原始正文和引用按当时顺序保留，快照中为最后一版。再次用只读浏览器进入并刷新，房间游标仍为 40，尝试记录仍为 11。[本场逐条原话、全部洞察版本、总结及调用记录](stage-06/gemini-room.json)

其他 7 个诊断房合计消耗 39 次请求（3.1 阵容探测 5 次，两间 3.5 各 9 次，两间 3.6 各 8 次）。本阶段真实派发总数为 50 次。各房账本单独计数，均在本房硬上限内。

### 内容审稿

独立审稿按项目 Skill 先提取命题，核对条件，再对齐原话、给出结论。输入只有本房 7 条已播原话、5 版公开洞察及主持人总结。11 项判断中保留 1 项、改写 5 项、待澄清 5 项。每一项均保留原命题；有相关原话时附逐字引文、发言 ID 与理由。总结中凭空出现的提议列出缺谁的表态，引用为空。[逐项审稿](stage-06/gemini-review.json) · [项目 Skill](../.agents/skills/roundtable-editor/SKILL.md)

- 第一版分歧引用了林悦的提问和张志远的主张。林悦没有支持抽签。可补引该版发布前陈晓涵在 seq 17 说的“抽签机制才能体现公共文化空间的公平属性”，与张志远在 seq 11 说的“我认为固定给一支剧团更优”对照。第 34 号事件把分歧限定在此处分配时如何排优先次序，审稿保留这一版。
- 总结把“最大化服务于公共文化事业”写成共识，两名专家均未明确同意该命题。关于报名需求调查、按比例拆分、分时复用和寻求折中，也缺少嘉宾的直接提议。审稿将这些表述列为待澄清，运行时总结保留原文。

### 诊断与定向复验

`gemini-3.1-flash-lite` 在阵容阶段返回过 503，另一次在默认的 30 秒到期。替身先复现房间意外停在 failed，再验证 503 沿用已有有界退避、慢响应可由后端设置较长时限。默认仍为 30 秒。以 90 秒单次时限复验时，连续两次 503，最后一次到期，这些房间均未开播。保留原始失败计数；同题内容验收改用 Google 列有免费层的 `gemini-3.5-flash-lite`，每房上限仍为 12 次。[前三场建场尝试](stage-06/gemini-preflight.json) · [Google 官方定价](https://ai.google.dev/gemini-api/docs/pricing?hl=en)

第一次用 3.5 开播，模型试图将尚未播出的 `c-1` 和 `c-2` 列入洞察来源。服务端拒绝该步，房内只留下主持人开场。同房恢复后，已播者只有一人时要求模型返回空洞察，第一位专家的原话成功发布。第二步由上游返回 400，最终这场有 2 条公开原话、0 条洞察，无总结。该场的调用与原话单独归档。[中断房间与九次尝试](stage-06/gemini-interrupted.json)

400 出现在可列多项洞察的结构上。旧请求把每条洞察的多个来源和完整 UUID 枚举嵌套在有上限的数组内。SDK 替身固定两位已播者复现旧请求形状；修复把可引用 ID 写入字段说明，数量、归属、发言者与可见性继续由服务端校验。上游未返回具体字段名，解码结构的复杂度是根据请求差异与官方文档作出的诊断。[SDK 回归](../backend/tests/gateway-sdk.test.mjs) · [Google 对结构复杂度的说明](https://ai.google.dev/gemini-api/docs/structured-output#simplifying-complex-schemas)

在修正请求结构后的另一场，阵容重试一次成功，开场返回了三句（问候、复述、提问），被本地两句上限拒绝。替身复现同一错误，三句均未上屏。把开场模板收为“用一个含决策背景的问句直接提问”，同房恢复后播出一句开场。首个讨论提案又给出空候选且无有效的主持人追问，SQLite 保留开场并把该步停在 0。这两次已消耗的模型请求均保留在该房预算内。

在真实阵容的模型请求中，主持人备用追问现为必填，并绑定本房主持人 ID；每位专家都可用 silent 作答。替身用非默认主持人 ID 复现空提案后，同房恢复实测成功发布一条专家原话。下一步上游连续三次 503，房间为 failed，已用 9 次、余 3 次，距完成尚差 5 个讨论步和总结。保留这个房间的实录与计数。[第二场中断与已播原话](stage-06/gemini-interrupted-second.json)

切换到同一项目的 `gemini-3.6-flash` 后，Google 在首个讨论步明确报告免费项目每分钟上限为 5 次，先后建议约 26 秒、24 秒后重试。在旧退避下两次请求相隔约 2 秒，均被拒绝。该场已正常确认，有主持人开场；共尝试 8 次，未进入第一步。[上游状态码、四阶段计数与公开快照](stage-06/gemini-rate-limit.json)

真实错误的文字提示和配额指标证实了分钟限额。为复现可机器读取的等待时间，SDK 替身另传 `google.rpc.RetryInfo.retryDelay=26.265s`。返回 HTTP 头时以头为准；没有头时，后端只在限长的 429 JSON 中提取标准时长，向上取整后等 27 秒。历史实测未保留该字段，不能从错误消息推定它当时也存在。项目还可显式设置最短派发间隔，以配合已知免费限额。

间隔回归用两个房间和可控时钟记录到 A 首发为 0 毫秒，B 为 13000，A 重试为 26000。排队时取消的房间消耗 0 次尝试；13 秒排队也不会用掉 20 毫秒的模型响应时限。间隔在单个本地后端进程内计时，默认 0。真实配额复验设置为 13000 毫秒，单次请求时限 90 秒。[派发与超时测试](../backend/tests/gateway.test.mjs)

加上 13 秒间隔后，再跑 3.6 的房间未出现 429。主持人开场和一名专家的发言已播出。第二步仍遇三次 503，返回 failed，已用 8 次、余 4 次。分钟限流的改善没有消除上游繁忙。该房保留两条原话、0 条洞察。[限速后 3.6 实收结果](stage-06/gemini-paced.json)

回到原项目配置的 `gemini-3.1-flash-lite` 做目标复验。浏览器重填新议题并选两位专家，阵容、开场、首位专家依次成功。第四次请求也取得 HTTP 200，却又将本轮候选 `c02` 当作洞察来源。此时程序只播出了开场和第一位专家；仅把可选来源写入字段说明，仍不能约束模型的实际选择。

因此 Gemini 讨论请求现把本次可见的已播 ID 映射成 `S1`、`S2` 等短编号，并在结构化输出的来源字段只允许这些值。每次调用单独建立映射；模型返回后按该映射恢复回复对象和引用的原始 ID。模型返回的台词保持逐字，浏览器、事件、SQLite 继续使用服务端原始 ID。SDK 替身复现 `c02`，另测另一房间的原始 ID 与未知编号，均被拒绝。多发言者来源数量、同房和发布时间边界继续由服务端核验。

## 复跑

Node.js 24、pnpm 11、Python 3.12。从仓库根目录执行；CI 使用隔离的模型替身。

```sh
(cd backend && pnpm install --frozen-lockfile && pnpm test && pnpm typecheck)
(cd frontend && pnpm install --frozen-lockfile && pnpm build && pnpm test:events && pnpm exec playwright install chromium)
(cd frontend && pnpm test:e2e && pnpm exec playwright test --config playwright.live.config.ts)
(cd frontend && pnpm exec playwright test --config playwright.occupation.config.ts)
(cd frontend && pnpm exec playwright test --config playwright.security.config.ts)
node scripts/check-db.mjs --snapshot-out /tmp/roundtable-stage06-snapshot.json
python3 -m venv /tmp/roundtable-stage06-openapi
/tmp/roundtable-stage06-openapi/bin/pip install -r scripts/requirements-openapi.txt
/tmp/roundtable-stage06-openapi/bin/python scripts/check-openapi.py --snapshot /tmp/roundtable-stage06-snapshot.json
node scripts/check-seeds.mjs
node scripts/check-editor.mjs
node scripts/check-stage06-review.mjs
```

本机可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定已安装的 Chromium 或 Chrome。安全回归默认把本次报告作为 Playwright 附件；准备更新仓库中的扫描清单时，在同一条安全测试命令前设置 `WRITE_STAGE06_EVIDENCE=1`。

真实验收需单独运行。以下示例从检出的仓库根目录启动三个终端。先选同一空闲目录给第一、第三个终端作为 `RUN_DIR`；`MAIN_ENV` 指向已配置的原 main 工作区文件。只有第一条 Node 后端命令读取它。房间结束后，第三个终端在 `RUN_DIR` 写出公开 JSON，可按实际房间内容重新审稿。

```sh
# 终端一
RUN_DIR="$(mktemp -d)"
echo "$RUN_DIR"
MAIN_ENV="../remote-assignment/backend/.env"
GEMINI_MODEL=gemini-3.1-flash-lite GEMINI_REQUEST_TIMEOUT_MS=90000 GEMINI_MIN_INTERVAL_MS=13000 \
  PORT=3196 FRONTEND_ORIGIN=http://127.0.0.1:5196 ROUNDTABLE_DB="$RUN_DIR/room.sqlite" \
  node --env-file="$MAIN_ENV" backend/server.mjs
```

```sh
# 终端二
cd frontend
VITE_API_BASE_URL=http://127.0.0.1:3196 pnpm exec vite --host 127.0.0.1 --port 5196 --strictPort
```

```sh
# 终端三：RUN_DIR 取终端一打印的路径
cd frontend
ACCEPTANCE_MODEL=gemini-3.1-flash-lite node scripts/real-room.mjs "$RUN_DIR" "$RUN_DIR/room.sqlite"
```

如服务重启，脚本的第三个参数可传已有的房间 ID。浏览器以观众身份重新进入，读取同一份持久化记录。每次额外的上游请求仍计入该房硬上限。
