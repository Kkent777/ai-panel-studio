import { z } from 'zod';
import { maxPublicTextLength } from './public-text.mjs';

const id = z.string().trim().min(1).max(100);
const plainText = z.string().trim().min(1).max(maxPublicTextLength).refine(value => !/^[{\[`]|[\u0000-\u0008]/u.test(value));
export const utterance = plainText.refine(value =>
  value.split(/[。！？!?]+|\.(?=\s|$)/u).filter(part => part.trim()).length <= 2
);
const speech = z.strictObject({ id, speakerId: id, text: utterance.describe('主持人用一至两句中文，针对已播内容提出具体追问。') });
const candidate = z.strictObject({
  id, speakerId: id, intent: z.enum(['jump_in', 'supplement', 'rebut', 'silent']),
  replyTo: id.nullable(), text: z.union([utterance, z.literal('')]).describe('有发言时写一至两句中文，沉默时填写空字符串。'),
}).refine(({ intent, text }) => intent === 'silent' ? text === '' : text.length > 0);

const insight = z.strictObject({
  kind: z.enum(['consensus', 'disagreement']), text: plainText, sourceIds: z.array(id).min(2).max(12),
  revisesId: id.nullable().optional(),
});
const member = z.strictObject({
  id, role: z.enum(['host', 'expert']), name: plainText,
  occupation: plainText.describe('嘉宾从事的职业，主持人也须填写。'),
  title: plainText.describe('嘉宾的头衔或具体职责。'), stance: plainText,
  color: z.string().regex(/^#[0-9a-f]{6}$/iu), changeCondition: plainText.optional(),
});

export const proposalSchemas = {
  roster: z.array(member).min(1).max(7),
  opening: speech.extend({ text: utterance.describe('只写一句包含待决选择的中文问句，直接向专家提问，用问号收尾。') }),
  discussion: z.strictObject({ candidates: z.array(candidate).max(7), hostFollowUp: speech.nullable(), insights: z.array(insight).max(6) }),
  summary: plainText,
};

// Only the provider wire shape carries this field. Its values are actual lines
// a speaker may choose to say; public candidates contain their final text.
export const choiceStatements = options => options.map(option => '我选择' + option + '。');

// Local validation remains stricter than the JSON Schema subset accepted by Gemini.
export function geminiSchema(phase, input) {
  const schema = z.toJSONSchema(proposalSchemas[phase], { io: 'input', target: 'draft-7' });
  function supported(shape) {
    const subset = {};
    for (const key of ['type','enum','required','additionalProperties','minItems','maxItems','description']) {
      if (key in shape) subset[key] = shape[key];
    }
    if ('const' in shape) subset.enum = [shape.const];
    if (shape.properties) subset.properties = Object.fromEntries(
      Object.entries(shape.properties).map(([name, child]) => [name, supported(child)])
    );
    if (shape.items) subset.items = supported(shape.items);
    if (shape.anyOf) subset.anyOf = shape.anyOf.map(supported);
    return subset;
  }
  const wire = supported(schema);
  if (phase === 'discussion') {
    constrainSpeakers(wire.properties, input.guests ?? []);
    constrainSources(wire, input);
    constrainChoiceLine(wire.properties.candidates.items, input.decisionOptions ?? []);
  }
  return wire;
}

function constrainChoiceLine(candidate, options) {
  if (options.length !== 2) return;
  candidate.properties.choiceLine = {
    anyOf: [{ type: 'string', enum: choiceStatements(options) }, { type: 'null' }],
    description: '本人首次明确且无条件选边时，自愿选择一句将逐字播出的开头；也可为 null。选择后 text 用“因为”写一句本人理由。',
  };
  candidate.required.push('choiceLine');
}

function constrainSpeakers(fields, guests) {
  const host = guests.find(guest => guest.role === 'host');
  if (!host) return;
  const followUp = fields.hostFollowUp.anyOf.find(shape => shape.type === 'object');
  followUp.properties.speakerId.enum = [host.guestId];
  fields.hostFollowUp = followUp;

  const expertIds = guests.filter(guest => guest.role === 'expert').map(guest => guest.guestId);
  fields.candidates.minItems = fields.candidates.maxItems = expertIds.length;
  fields.candidates.description = '按以下专家 guestId 顺序每人填写一个候选，speakerId 对应本人。沉默也填写 silent：' + JSON.stringify(expertIds);
}

// A model can suggest which earlier words support a claim; it cannot mint published speech IDs.
function constrainSources(wire, { transcript = [], insights = [] }) {
  // A candidate replies to an on-air turn. Older citations attached to an
  // insight can support a revision but are outside the speaker's turn window.
  const turnIds = transcript.map(speech => speech.speechId);
  const noReply = { type: 'null' };
  wire.properties.candidates.items.properties.replyTo = turnIds.length
    ? { anyOf: [{ type: 'string', enum: turnIds }, noReply] }
    : noReply;
  const list = wire.properties.insights;
  const fields = list.items.properties;
  const visibleIds = new Set(turnIds);
  for (const insight of insights) {
    for (const source of insight.citations) visibleIds.add(source.speechId);
  }
  // Compact request-local aliases constrain sources without expanding nested
  // array bounds or repeating full UUIDs in Gemini's decoding grammar.
  const canCite = insights.length > 0 || new Set(transcript.map(speech => speech.guestId)).size >= 2;
  if (canCite) {
    delete list.maxItems;
    list.description = '最多 6 条有已播发言依据的要点。';
    fields.sourceIds = { type: 'array', items: { type: 'string', enum: [...visibleIds] },
      description: '选 2 至 12 个不同的已播发言编号，至少涵盖两名嘉宾。' };
  } else {
    list.maxItems = 0;
  }
  if (insights.length) {
    fields.revisesId.description = '修订时填写已有要点的 insightId：' + JSON.stringify(insights.map(item => item.insightId));
  } else {
    delete fields.revisesId;
  }
}
