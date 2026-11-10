import { z } from 'zod';

const id = z.string().trim().min(1).max(100);
const plainText = z.string().trim().min(1).max(1200).refine(value => !/^[{\[`]|[\u0000-\u0008]/u.test(value));
const utterance = plainText.refine(value =>
  value.split(/[。！？!?]+|\.(?=\s|$)/u).filter(part => part.trim()).length <= 2
);
const speech = z.strictObject({ id, speakerId: id, text: utterance });
const candidate = z.strictObject({
  id, speakerId: id, intent: z.enum(['jump_in', 'supplement', 'rebut', 'silent']),
  replyTo: id.nullable(), text: z.union([utterance, z.literal('')]),
}).refine(({ intent, text }) => intent === 'silent' ? text === '' : text.length > 0);

const insight = z.strictObject({
  kind: z.enum(['consensus', 'disagreement']), text: plainText, sourceIds: z.array(id).min(2).max(12),
  revisesId: id.nullable().optional(),
});
const member = z.strictObject({
  id, role: z.enum(['host', 'expert']), name: plainText, title: plainText, stance: plainText,
  color: z.string().regex(/^#[0-9a-f]{6}$/iu), occupation: plainText.optional(), changeCondition: plainText.optional(),
});

export const proposalSchemas = {
  roster: z.array(member).min(1).max(7),
  opening: speech,
  discussion: z.strictObject({ candidates: z.array(candidate).max(7), hostFollowUp: speech.nullable(), insights: z.array(insight).max(6) }),
  summary: plainText,
};

// Local validation remains stricter than the JSON Schema subset accepted by Gemini.
export function geminiSchema(phase) {
  const schema = z.toJSONSchema(proposalSchemas[phase], { io: 'input', target: 'draft-7' });
  function supported(shape) {
    const subset = {};
    for (const key of ['type','enum','required','additionalProperties','minItems','maxItems']) {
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
  return supported(schema);
}
