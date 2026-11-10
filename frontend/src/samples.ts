import seeds from '../../content/seeds/rooms.json'
import { turns as shortTurns } from '../../content/fixtures/weekend-short.json'
import { roomId as weekendRoomId, notice as weekendNotice, turns as longTurns } from '../../content/fixtures/weekend-long.json'
import { applyEvent, publicGuest } from './discussion'
import type { Guest, GuestState, Insight, RoomEvent, Snapshot } from './discussion'

export interface SampleGuest extends Guest {
  occupation: string
}

export interface SampleRoom {
  id: string
  topic: string
  expertCount: number
  notice: string
  hostQuestion: string
  guests: SampleGuest[]
}

export interface Replay {
  initial: Snapshot
  events: RoomEvent[]
}

export const sampleRooms: SampleRoom[] = seeds.map((seed) => ({
  id: seed.id,
  topic: seed.topic,
  expertCount: seed.guests.length - 1,
  notice: seed.id === weekendRoomId ? weekendNotice : '虚构讨论样例。' + seed.fictionNotice,
  hostQuestion: seed.hostQuestion,
  guests: seed.guests.map((g) => ({
    guestId: g.id,
    role: g.role === 'host' ? 'host' : 'expert',
    name: g.name,
    occupation: g.occupation,
    title: g.title,
    stance: g.stance,
    color: g.color,
    state: 'idle',
    focus: null,
  })),
}))

interface Turn {
  id: string
  speakerId: string
  focus: string
  text: string
}

interface Finding {
  after: string
  kind: Insight['kind']
  text: string
  sources: string[]
}

interface Script {
  turns: Turn[]
  findings: Finding[]
  openAfter: string
  joinAfter: string
}

function turn(id: string, speakerId: string, focus: string, text: string): Turn {
  return { id, speakerId, focus, text }
}

function weekendScript(sample: SampleRoom): Script {
  const hasMerchant = sample.guests.some((g) => g.guestId === 'merchant')
  const hasReviewer = sample.guests.some((g) => g.guestId === 'reviewer')
  const opening = [
    turn(
      'T01',
      'host',
      '下一张周末排班表',
      '周五就要排接下来两个周末的班了。六个人的团队如果继续轮流值守，谁来补工作日的缺口，如果撤掉席位，周六进来的工单又交给谁？',
    ),
    turn(
      'T02',
      'manager',
      '客服轮班与工作日补休',
      '一线同事周末上一天，工作日就要排一天补休。现在我最想弄清楚，哪些求助真的等不到周一，需要为它留一个当班的人。',
    ),
    turn(
      'T03',
      'engineer',
      '无法登录时如何报失',
      '先想一个人已经进不了账号的情形，客服入口如果藏在登录后的菜单里，他连第一条求助都发不过来。我们试排班时，得有人拿一部退出登录的手机走一遍。',
    ),
    hasMerchant
      ? turn(
          'T04',
          'merchant',
          '周六出货前的求助',
          '我周六早上给客人包花，快递员在门口等着收货。补一张发票我能等到周一，可要是我已经看不到订单，自动回复得告诉我当下能找谁。',
        )
      : turn(
          'T04',
          'manager',
          '把周末工单按紧急程度拆开',
          '排班时我会把发票补寄单单独放一列，再抽出周六要发货却看不到订单的留言。后面这种单子等到周一才读，客服即使回了电也赶不上出货。',
        ),
    hasReviewer
      ? turn(
          'T05',
          'reviewer',
          '普通队列中漏掉的急件',
          '质检平时看的是已经转给人工的单子，最怕漏掉另一批。有人写的只是“收款名字变了”，如果被分进普通咨询，值班表做得再细也没人知道有这张单。',
        )
      : turn(
          'T05',
          'engineer',
          '普通队列中的异常收款信息',
          '留言写的是“我的收款名字变了”，这几个字未必会被标成紧急。我希望排班前找出这种工单，让值班的人看看它实际进了哪个队列。',
        ),
    turn('T06', 'host', '被误分的报失如何到人', sample.hostQuestion),
    turn(
      'T07',
      'manager',
      '把待回电和报失单拆开',
      '我可以把后台的普通留言和安全报失分成两列。周末没人盯着第一列的时候，我得先跟安全班确认，第二列发出去的提醒能送到当班人手里。',
    ),
    turn(
      'T08',
      'engineer',
      '一次完整的报失演练',
      '可以从店主发现收款账号变动那一刻演一遍，把报失时间和安全值班台收到通知的时间分别记下来。中途如果要重新登录，就把卡住的那一页留下来。',
    ),
    hasMerchant
      ? turn(
          'T09',
          'merchant',
          '店主接到回电要确认什么',
          '如果值班员回了电话，先跟我核对是哪家店、哪个订单出了问题。只告诉我“已收到留言”，我还得一直守着手机，不知道这批花能不能发走。',
        )
      : turn(
          'T09',
          'host',
          '商户需要哪一种回执',
          '假设电话已经回到店里，收到了留言和找到了出问题的订单，是两件不同的事。两位排演时能否分别记下这两个时刻，让店主知道事情走到了哪一步？',
        ),
    hasReviewer
      ? turn(
          'T10',
          'reviewer',
          '旧工单盲测怎么留底',
          '我会先把两个周末的旧工单抹掉原来的标签，再让系统重新分一遍。只要有急件排到周一，我就把当时那句提问和队列位置留给值班的人复查。',
        )
      : turn(
          'T10',
          'manager',
          '安排一次工单回放',
          '我可以抽出前两个周末的留言，先遮住当时客服给的标签，看看换成自动分流后会落在哪一栏。被留到周一的那批也要逐条读，才知道排班表漏了谁。',
        ),
    turn(
      'T11',
      'host',
      '请两位说清接首问的人',
      '我们先把两个动作拆开说。一个是接到商户的第一句话，另一个是听出账号可能被盗以后接手处置，林岚先说说周末的第一步打算交给谁。',
    ),
  ]

  const turns = [...shortTurns, ...longTurns.slice(shortTurns.length)]
  const focus = ['周末谁接首问', '疑似盗号的冻结时限', '向主管核对最迟冻结时间', '周末冻结能否延后']
  const followup = [
    turn(
      'T16',
      'host',
      '周六还有订单在收款',
      '咱们沿着周六早上这张订单往下走，商户打电话时下一位客人正要付款。假如报失已经记下、账户还在使用，电话里该怎样跟商户说明当下的情况？',
    ),
    hasMerchant
      ? turn(
          'T17',
          'merchant',
          '柜台前怎么答复客人',
          '客人已经扫过码，我不能只凭一句“在处理”就让他再付一遍。我想让接电话的人帮我核对这笔钱到了哪里，再决定要不要把柜台上的收款码收起来。',
        )
      : turn(
          'T17',
          'manager',
          '把商户的问题交接给当班人',
          '这通电话里还有一件很实际的事，下一位客人马上要付钱。转给安全值班时，我希望工单上有人写下商户需要核对的那笔收款，免得又从店名问起。',
        ),
    turn(
      'T18',
      'engineer',
      '接通电话后的身份核对',
      '我接到报失时要先核对店铺和来电人，商户已经登不进去，就得用预留的联系方式跟他核实。演练时请让扮店主的人把应用关掉，看看电话这条路能否独立走完。',
    ),
    hasReviewer
      ? turn(
          'T19',
          'reviewer',
          '用普通措辞重新试报失',
          '我想再换一种说法试一次。店主不一定会说“疑似盗号”，他可能只问“昨天的钱为什么进了别人的账户”，我要看这句原话最终有没有送到安全值班台。',
        )
      : turn(
          'T19',
          'engineer',
          '报失的人没有用安全术语',
          '演练的第二通电话可以只说“昨天的钱进了别人的账户”，看这名商户能不能找到同一个值班人。来报失的店主不需要知道客服系统用哪几个字给工单贴标签。',
        ),
    turn(
      'T20',
      'manager',
      '补休怎样落到下周的班表上',
      '我会用同一张工作日班表算两遍，周六留一名接线员就给那位同事排一天补休，撤掉席位就把人排回工作日。两个方案都得另外写上，周末谁负责读被错分的留言。',
    ),
    turn(
      'T21',
      'host',
      '工单里要留给商户哪句话',
      '到这里我们已经分清了打进电话、核对身份和处理账户这几个时刻。现在请大家回到周六那家还在营业的店，店主听到什么才知道下一步该做什么，事后复核的人又要查哪一栏？',
    ),
  ]
  const closing = [
    hasMerchant
      ? turn(
          'T22',
          'merchant',
          '报失以后给商户什么回音',
          '按刚才两位的说法，我在周六打通电话之后，账号究竟会不会在当天冻结，还没有定下来。值班的人回我电话时，请把处理到哪一步说清楚，我才知道要不要先停下收款。',
        )
      : turn(
          'T22',
          'engineer',
          '把报失和冻结分别记时',
          '我希望值班单上分开记两行，一行写何时收到报失，另一行写何时实际冻结。店主回电话核对时，至少知道账号是已经停用，还是仍在等人处置。',
        ),
    hasReviewer
      ? turn(
          'T23',
          'reviewer',
          '复核错分与等待时间',
          '我会在这次演练里记两张单，一张是分进普通队列的报失，另一张是已经有人接听却还在等冻结的报失。看漏接要翻第一张，看延误要翻第二张，两边都得留下原话和时间。',
        )
      : turn(
          'T23',
          'manager',
          '在排班前查一次交接',
          '我会在周五排班前演一遍，分别记下普通留言由谁查看、安全报失由谁接电话。讨论里还有两个不同的冻结时限，新的值班表上要留出这项决定。',
        ),
    turn(
      'T24',
      'host',
      '主持人总结',
      '林岚和程砚都同意周末让 AI 接首问，在冻结时限上还有分歧。商户疑似被盗号时，程砚要求有人马上冻结，林岚认为可以等到周一，这个时限要在排下两个周末的班前敲定。',
    ),
  ]

  const findings: Finding[] = [
    { after: 'T13', kind: 'consensus', text: '同意 AI 接首问', sources: ['T12', 'T13'] },
    {
      after: 'T15',
      kind: 'disagreement',
      text: '周末疑似盗号时，工程师要求马上冻结，主管认为可以等到周一',
      sources: ['T13', 'T15'],
    },
  ]
  return {
    turns: [
      ...opening,
      ...turns.map((t, i) => turn(t.id, t.speakerId, focus[i], t.text)),
      ...followup,
      ...closing,
    ],
    findings,
    openAfter: 'T11',
    joinAfter: 'T21',
  }
}

interface ScenarioNotes {
  agreeing: [string, string]
  shared: string
  answer: string
  summary: string
}

const notes: Record<string, ScenarioNotes> = {
  'demo-library-seats': {
    agreeing: ['librarian', 'analyst'],
    shared: '冯苗和吕真都支持先试十个预约席。',
    answer:
      '六点十分，我会请现场读者先登记，在旁边写明下一次放座是六点十五分。等候的人如果已经走了，我也会记下来，免得记录里只剩顺利入座的那些人。',
    summary:
      '这次要排的是同一间阅览室的四十个座位。十席试行给借阅台留出核验的工夫，二十席预约能让换车赶来的读者提前确定有座，决定名额之前，得把六点到六点十五分的等候记下来。',
  },
  'demo-workshop-phones': {
    agreeing: ['apprentice', 'technician'],
    shared: '梁夏和何彤都支持分段寄存手机，上机前交存。',
    answer:
      '讲解一结束，我就要去机床旁看第一组学生操作。若选在这时收手机，柜子的位置要让我看得见交存的人，也看得见正要开机的人。',
    summary:
      '今天讨论的是一节课里手机在哪里交、什么时候还。入场一次收齐能让教师专心看护机器，保留示范时拍照的机会方便学生复看，决定之前要在教室里走一遍从工作台到寄存柜的路线。',
  },
  'demo-daytime-parking': {
    agreeing: ['resident', 'guard'],
    shared: '柳禾和韩秋都赞成先开放四个车位试行。',
    answer:
      '我得卸一车工具，临时车位要写清位置，也要能把手推车推到门口。若出门前还得和门岗逐个打电话问，我就没法向下一户说准几点到。',
    summary:
      '住户临时提前回家和店员超时未走，各需要一套处理办法。四个车位的短试能缩小调度范围，十六点清场又会让还在出炉的店员用不上，试行前要定下替代车位和实际能用的时段。',
  },
  'demo-design-hiring': {
    agreeing: ['lead', 'recruiter'],
    shared: '卢珂和顾琳都主张在终面现场改稿。',
    answer:
      '我会记下他删的是哪个字段、先问了谁、怎样解释保留或删掉的后果，再单列界面的完成程度。这样另一位考官看记录时，能知道这分给在什么行动上。',
    summary:
      '先确认我们要观察哪一次设计取舍，再决定用什么材料。现场改稿能记下候选人的提问，已有作品能呈现真正做过的决定，还要给六位候选人各自留出向面试官提问的时间。',
  },
}

function scenarioScript(sample: SampleRoom): Script {
  const details = notes[sample.id]
  const experts = sample.guests.filter((g) => g.role === 'expert')
  const host = sample.guests.find((g) => g.role === 'host')!
  const turnId = (number: number) => 'T' + String(number).padStart(2, '0')
  const statements = experts.map((g, i) => turn(turnId(i + 2), g.guestId, g.occupation + '的主张', g.stance))
  const sources = details.agreeing.flatMap((id) =>
    statements.filter((t) => t.speakerId === id).map((t) => t.id),
  )
  const joinAfter = statements[statements.length - 1].id
  const findings: Finding[] =
    sources.length === 2 ? [{ after: joinAfter, kind: 'consensus', text: details.shared, sources }] : []
  return {
    turns: [
      turn('T01', host.guestId, '主持人开场', host.stance),
      ...statements,
      turn(turnId(experts.length + 2), host.guestId, '追问现场细节', sample.hostQuestion),
      turn(turnId(experts.length + 3), experts[0].guestId, '回应主持人的追问', details.answer),
      turn(turnId(experts.length + 4), host.guestId, '主持人总结', details.summary),
    ],
    findings,
    openAfter: 'T01',
    joinAfter,
  }
}

function replayFrom(sample: SampleRoom, roomId: string, joined: boolean): Replay {
  const script = sample.id === weekendRoomId ? weekendScript(sample) : scenarioScript(sample)
  const splitAfter = joined ? script.joinAfter : script.openAfter

  // Stage 02 seeds already have creation, roster generation and roster-ready events (1–3).
  const roster: Snapshot = {
    roomId,
    topic: sample.topic,
    expertCount: sample.guests.length - 1,
    stepLimit: 6,
    state: 'awaiting_confirmation',
    startSeq: null,
    summary: null,
    failure: null,
    cursor: 3,
    guests: sample.guests.map(publicGuest),
    speeches: [],
    insights: [],
  }
  const started = applyEvent(roster, { id: 4, event: 'room.started', data: { roomId, startSeq: 4 } })
  const frames: RoomEvent[] = []
  const nextId = () => started.cursor + frames.length + 1
  let prefixLength = 0

  function guestState(guestId: string, state: GuestState, focus: string | null) {
    frames.push({ id: nextId(), event: 'guest.state', data: { roomId, guestId, state, focus } })
  }

  for (const t of script.turns) {
    guestState(t.speakerId, 'ready', t.focus)
    guestState(t.speakerId, 'speaking', t.focus)
    const seq = nextId()
    frames.push({
      id: seq,
      event: 'speech.published',
      data: {
        roomId,
        speech: { speechId: t.id, guestId: t.speakerId, text: t.text, seq },
      },
    })
    guestState(t.speakerId, 'finished', null)
    for (const finding of script.findings.filter((f) => f.after === t.id)) {
      const seq = nextId()
      frames.push({
        id: seq,
        event: 'insight.published',
        data: {
          roomId,
          insight: {
            insightId: finding.kind + '-' + t.id,
            kind: finding.kind,
            text: finding.text,
            citations: finding.sources.map((speechId) => ({ speechId })),
            seq,
          },
        },
      })
    }
    if (t.id === splitAfter) prefixLength = frames.length
  }
  const summary = script.turns[script.turns.length - 1].text
  frames.push({ id: nextId(), event: 'room.ended', data: { roomId, summary } })
  const initial = frames.slice(0, prefixLength).reduce(applyEvent, started)
  return { initial, events: frames.slice(prefixLength) }
}

export function makeReplay(sample: SampleRoom, roomId: string): Replay {
  return replayFrom(sample, roomId, false)
}

export function joinedReplay(sample: SampleRoom, roomId: string): Replay {
  return replayFrom(sample, roomId, true)
}
