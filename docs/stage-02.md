# 阶段 02 · 谁说了什么，在哪些条件下成立

六人客服团队准备调整周末排班。主管和安全工程师都同意让 AI 接首问。若要进一步写出两人对冻结账户的时限有分歧，就必须等主管自己谈到时限。下面的两份虚构逐字稿只差一问一答，供编辑检查一条洞察应在哪次发言后出现。

## 五场决策题

| 场次 | 谁要决定什么 | 主持人能追问什么 |
| --- | --- | --- |
| 周末客服 | 客服主管排接下来两个周末的班，在保留一线、留一人和撤常规席位三种方案中选择 | 商户周六报失，若被分进普通留言，谁能在周一前看到？ |
| 图书馆晚间自习 | 分馆馆长分配四十个座位，考虑全部到馆取座、开放二十席预约或先试十席 | 预约者还在十五分钟保留期内，馆员怎么向门口的读者解释空座？ |
| 木工实训课 | 教研组长决定下一轮四节课是全程寄存手机、上机时寄存还是静音放包 | 学生要拍示范，教师要看护上机操作，在哪一步收还手机？ |
| 社区车位 | 业主代表会决定十二个车位保留自用、全部对店员开放，还是先试靠出口的四个 | 住户提前回家，车位还在预约期内，临时停哪里？ |
| 设计岗终面 | 招聘负责人在带回家做题、三十分钟现场改稿和已有作品答辩之间选择 | 候选人能解释删字段的理由，没画完界面，应怎样评分？ |

每场有一位主持人和四位专家。每位嘉宾的人物卡列出姓名、职业、头衔、立场、专属色及改变判断的条件。例如安全工程师程砚负责账号安全值班，他愿意在商户退出登录后仍能接通报失电话的条件下试行撤席。这张卡供编排使用。可发布的共识或分歧只从本场已播发言提取。[五组完整种子](../content/seeds/rooms.json)

每场的 `fictionNotice` 标明虚构范围。两条真实资料分别限定了备用身份验证方式可用于安全报失、工作样本测试可模拟岗位任务。两条来源均与数值设定分列。六人编制、周末排班、面试时长及角色台词均属演练。[NIST 数字身份指南](https://pages.nist.gov/800-63-4/sp800-63b/events/) · [美国人事管理局工作样本说明](https://www.opm.gov/policy-data-oversight/assessment-and-selection/other-assessment-methods/work-samples-and-simulations/)

## 导入后能查到什么

使用 Node.js 24 在仓库根目录运行。下列命令初始化一个临时数据库，导入样例后列出主演示的五张人物卡。

```sh
demo_dir="$(mktemp -d)"
node db/seed.mjs "$demo_dir/samples.sqlite"
node db/seed.mjs "$demo_dir/samples.sqlite"
sqlite3 -header -column "$demo_dir/samples.sqlite" <<'SQL'
PRAGMA foreign_keys=ON;
SELECT g.name, p.occupation, g.title, p.change_condition
FROM guests AS g JOIN seed_guest_profiles AS p
  ON p.room_id = g.room_id AND p.guest_id = g.id
WHERE g.room_id = 'demo-weekend-support'
ORDER BY p.position;
SQL
node scripts/check-seeds.mjs
```

公开阵容写入 `rooms` 和 `guests`。决策人、可选行动、资源限制、利益相关方、主持人问题、虚构说明和来源存入 `seed_scenarios.brief_json`。职业和改变判断的条件存入 `seed_guest_profiles`。首次导入五场，重复导入新增零场。验收从独立连接逐项读回 25 张嘉宾卡和 15 条事件。遇到同 ID 的普通房间，整批回滚。[导入脚本](../db/seed.mjs) · [SQLite 验收](../scripts/check-seeds.mjs)

样例房间停在待确认，导入器不发放创建者凭证。导入后已播发言、洞察、引用均为零。用户要实际开一场时，提交自己的议题，生成本房阵容，再确认开播。运行时根据本房议题、已确认的嘉宾和已播实录生成下一段讨论。未来界面展示固定台词时，须显示 fixture 自带的「虚构讨论样例」说明。正常生成路径只读该用户房间的数据。这一阶段验证了数据分离，真实生成与界面标识将在后续实现时实测。[生成与开播接口](openapi.yaml)

## 台词与试审结果

| 独立输入 | 金标与实际判断 | 证据 |
| --- | --- | --- |
| [短版](../content/fixtures/weekend-short.json)，两次发言 | 唯一共识为「同意 AI 接首问」。主管只说疑似盗号时叫人，尚未规定何时冻结 | T12 主管、T13 工程师 |
| [长版](../content/fixtures/weekend-long.json)，沿用短版再加两次发言 | 保留首问共识，新增冻结时限分歧。工程师要求马上冻结，主管接受等到周一 | 首问引用 T12、T13。时限只引用 T13、T15，T14 提供问答语境 |
| 短版加候选摘要「周末遇到疑似盗号，主管反对立即冻结账户，工程师要求立即冻结，两人存在分歧。」 | 判为「待澄清」，撤回对主管的否定归因。应追问主管，叫人后是否必须立即冻结 | T12 说「再叫人」，T13 说「必须有人马上冻结」 |

2026-11-11，每次试审都在新上下文中进行。每位审稿者只收到当次 Skill 文件、同房逐字稿，以及该轮如有的候选摘要。对照金标时，逐条核对了命题含义、标签、来源和逐字摘录。实际输出和校准历史保存在同一份记录中。[完整试审记录](../content/reviews/weekend.json)

第一版在短版多报了一条「都支持由人工介入」。加上“逐一对照双方认可的动词和对象”后，短版达到金标。第二版审长版时把 T14 也列成分歧来源。随后将追问移至理由，证据栏只收直接表态的发言。第三版已认出错误摘要，但把回问写成“是否同意必须立即冻结”，额外加重了原命题。最终稿要求直接询问主管是否反对立即冻结。最终三轮试审均与上表相符。[项目 Skill](../.agents/skills/roundtable-editor/SKILL.md)

## 内容 Skill 使用记录

| Skill | 输入 | 实际改句与产物 |
| --- | --- | --- |
| `content-research-writer` | 五种需要有人拍板的场景、每场的资源限制及可用一手资料 | 把「设计招聘要不要布置作业」改成「设计岗终面要把带回家的作业换成三十分钟现场改稿吗」。原问之外补出了替代方案，主持人可以就一次具体删改追问评分依据。[五组议题和阵容](../content/seeds/rooms.json) |
| `chinese-prose-style` | 主管、工程师的给定原话，主持人的追问和主管的答句初稿 | T14 的「那怎么处理？」改为「周末遇到疑似盗号，最迟什么时候得冻结账户？」。T15 的「冻结要等到周一」改为「冻结可以等到周一」，保留主管允许延后的语气。另留「周六晚上有人报盗号，谁有权限冻结账户？」作虚构主持人台词，单独演示问权限。[逐句对照与理由](weekend-edit.md) |
| `roundtable-editor` | 两份去除金标的发言，以及短版加一条候选分歧 | 将候选摘要里的「主管反对立即冻结账户」改为待澄清的问题「周末遇到疑似盗号时，主管是否反对立即冻结账户？」。工程师明确表态的来源保留，主管缺失的时限交由下一问补足。[实际输出与引文](../content/reviews/weekend.json) |

## 复核与再次试审

```sh
node scripts/check-editor.mjs
node scripts/check-editor.mjs --input short
node scripts/check-editor.mjs --input long
node scripts/check-editor.mjs --input challenge
```

后三条命令输出各自的盲审材料，自动剔除标准答案和历次审稿结果。重新试审时，给新上下文提供项目 Skill 和其中一份输入，将输出保存为 JSON。以长版为例，可执行 `node scripts/check-editor.mjs --check-output long output.json` 核对行数、标签、来源 ID 和引文。命题是否偷换动作、是否保留「可以」与「必须」的区别，仍需逐句对照金标。脚本本身不会调用模型。
