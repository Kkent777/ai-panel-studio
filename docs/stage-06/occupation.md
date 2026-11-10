# 真实房间的职业与演播厅状态

在 Chromium 的 1440 × 900 视口，从“新建讨论”输入虚构议题“深夜社区接驳车应当整点发车还是随到随走？”，选择两位专家。HTTP 和 SSE 使用本地 Node 服务，模型替身给夏盈的 `occupation` 是“急诊医生”，`title` 是“夜班负责人”。另一位专家文舒只有 `title`“车队领班”。

| 观测点 | 修复前实际结果（8d1f664） | 修复后实际结果 |
| --- | --- | --- |
| 已提交的 `roster.ready`、另开只读 SQLite 连接取快照 | 两个断言都只读到 `title`，缺 `occupation` | 两处均读到“急诊医生”“夜班负责人” |
| 确认页的夏盈 | 只见“夜班负责人” | “急诊医生 · 夜班负责人” |
| 整页刷新后的直播嘉宾卡、实录署名 | 两处都缺“急诊医生” | 嘉宾卡分列职业和头衔，原话署名显示“夏盈 急诊医生” |
| 只有 Title 的嘉宾和历史数据 | 文舒可凭“车队领班”识别 | 同一场里文舒仍可识别；05 的无职业列表连续初始化两次后再次读取，与历史 `roster.ready` 从头归约所得快照一致 |

`occupation` 为可选公开字段。常规启动会为旧库的 `guests` 加上可为空的职业列；原有事件继续按原文回放。Vitest 先出现 1 个失败用例、1 个通过用例，浏览器职业／关注点用例也在 UI 断言失败。修复后 2 项 Vitest 和 1 项 Playwright 均通过。[存储回归](../../backend/tests/occupation.test.mjs) · [浏览器回归](../../frontend/occupation/occupation.spec.ts) · [确认页](occupation-confirmation.png) · [整页刷新后的演播厅](occupation-refresh.png)

## 观众能看见多久

等主持人的开场已出现在画面上，再放行夏盈的一条补充发言，同时用 Chromium 调试协议记录 EventSource 实收数据，在每次 `requestAnimationFrame` 采样嘉宾卡的 DOM 状态。测试等到至少 12 次采样，并将计数和卡片文字附到 Playwright 报告；下表为本机对应截图的一次实测。

| 实收事件／屏幕采样 | 修复前 | 修复后 |
| --- | --- | --- |
| 夏盈的三帧状态 | ready、speaking 各带“补充已有发言”，finished 的 focus 为空 | 三帧同序，finished 保留该次已公开的关注点 |
| 浏览器每帧采样 | 待机 1、准备 0、发言中 0、已发言 11 | 待机 2、准备 0、发言中 0、已发言 10 |
| 画面停下来后 | 只剩“已发言”和立场 | “已发言”下保留“上次发言关注　补充已有发言”，刷新后仍能查看 |

开场后的专家发言在一个事务里写入准备、发言、原话、完成，订阅者可能在绘制下一帧前收齐全部事件。**准备和发言中的瞬时状态仍来不及读清。** 保留下来的关注点明确属于刚播完的发言；本例的“补充已有发言”来自程序公开的发言意向，不代表医生的诊疗意见。本测试没有人为延迟 SSE 或改写原话。逐帧数量会随机器变化，回归断言针对有序实收事件、持久化关注点和实际可读的嘉宾卡。[修复前画面](occupation-before-live.png) · [修复后画面](occupation-after-live.png)

```sh
(cd backend && pnpm exec vitest run tests/occupation.test.mjs)
(cd frontend && pnpm exec playwright test --config playwright.occupation.config.ts)
```

独立服务位于回环端口 3193 和 5193。要保存当前机器的画面，可在运行浏览器测试时设置 `OCCUPATION_EVIDENCE_DIR` 指向临时目录。
