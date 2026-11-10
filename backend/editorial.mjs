import { maxPublicTextLength } from './public-text.mjs';
import { supportsFinding, supersedingSpeech } from './stance-evidence.mjs';

// Inspect the speaker's own words. Question marks in a quoted title and a
// third party's quoted "我支持…" do not describe this speaker's speech act.
function ownWords(text) {
  return text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|《[^》]*》|"[^"]*"/gu, '引文');
}

function isQuestion(text) {
  return /[？?]|(?:吗|么)[。！!]?$/u.test(text)
    || /请问|请教|请[^，。！？]{0,12}(?:说明|回答|谈谈|说说|介绍|分享)|是否|能否|何时|如何|哪(?:个|种|位|些)|谁来|为什么|怎么办/u.test(text)
    || /(?:^|[，,。！？!?；;])\s*我(?:们)?(?:只是|只|也)?(?:想|希望)(?:先)?(?:了解|听听|听取|确认|征求)[^，。！？]{0,20}(?:看法|意见|观点|立场)/u.test(text);
}

const withholdsPosition = /(?:不(?:知道|确定|清楚)|尚未(?:决定|表态)|还(?:没有|没|未)(?:决定|想好|形成意见)|暂(?:时)?不表态|不(?:便|予)表态|(?:没(?:有|什么)?|尚无|暂无)(?:明确的?|具体的?)?(?:意见|看法|立场))/u;
const statesPosition = /^(?:但(?:是)?|不过|所以|因此)?(?:我(?:们)?|本人)(?:个人|也|更|仍然|仍)?(?:认为|主张|建议|倾向|选择|赞成|同意|支持|反对|坚持|推荐)/u;

export function canCitePosition({ role, text }) {
  const words = ownWords(text);
  const sentences = words.match(/[^。！？!?]+[。！？!?]?/gu) ?? [];
  // In a question or abstention, even an expert may first state the background.
  // In that case count only an independent declaration of their own position.
  const needsDeclaration = role === 'host' || isQuestion(words) || withholdsPosition.test(words);
  return sentences.some(sentence => {
    const clauses = sentence.trim().split(/[，,；;]/u);
    // “我支持…，你怎么看？” contains a position; “我支持…，还是反对？”
    // presents alternatives. Only split a final question directed to someone.
    if (/[？?]$/u.test(sentence) && !/^(?:你|您|各位|大家|两位|请)/u.test(clauses.at(-1).trim())) return false;
    return clauses.some(part => {
      const clause = part.trim();
      return clause && clause !== '引文' && !isQuestion(clause) && !withholdsPosition.test(clause)
        && (!needsDeclaration || statesPosition.test(clause));
    });
  });
}

export function supportedInsight(insight, sources, topic, questions) {
  return sources.every(source => source && canCitePosition(source))
    && new Set(sources.map(source => source.guestId)).size >= 2
    && supportsFinding(insight, sources, topic, questions);
}

const endSentence = text => /[。！？!?…]$/u.test(text) ? text : text + '。';

// Recheck current sources when closing a room restored from an older database.
// Historical projections and replay remain an exact record of what was shown.
export function closingEvidence(snapshot) {
  const guests = new Map(snapshot.guests.map(guest => [guest.guestId, guest]));
  const published = new Map(snapshot.speeches.map(speech => [speech.speechId, speech]));
  const findings = snapshot.insights.filter(insight => {
    if (insight.withdrawnBy) return false;
    const sources = insight.citations.map(citation => {
      const speech = published.get(citation.speechId);
      return speech && { ...guests.get(speech.guestId), ...speech };
    });
    if (sources.some(source => !source)) return false;
    const last = Math.max(...sources.map(source => source.seq));
    const questions = snapshot.speeches.filter(speech => speech.seq < last && guests.get(speech.guestId)?.role === 'host')
      .map(speech => speech.text);
    return supportedInsight(insight, sources, snapshot.topic, questions)
      && !supersedingSpeech(insight, sources, snapshot.speeches, snapshot.topic);
  }).slice(-12).map(({ kind, text }) => {
    const label = kind === 'consensus' ? '共识' : '分歧';
    const line = '本场' + label + '：' + endSentence(text);
    if (line.length <= maxPublicTextLength) return line;
    // Long public attributions can exceed the model's limit once names are added.
    return text.length <= maxPublicTextLength ? text : '本场有一项' + label + '，双方原话见' + label + '卡。';
  });
  const successors = new Map();
  for (const speech of snapshot.speeches) {
    const next = supersedingSpeech(null, [speech], snapshot.speeches, snapshot.topic);
    if (next) successors.set(speech.speechId, next.speechId);
  }
  const current = snapshot.speeches.filter(speech => !successors.has(speech.speechId));
  const quote = speech => {
    const guest = guests.get(speech.guestId);
    const verb = guest.role === 'host' && isQuestion(ownWords(speech.text)) && !canCitePosition({ ...speech, role: guest.role }) ? '问' : '说';
    return guest.name + verb + '：“' + speech.text + '”';
  };
  const speeches = current.slice(-16).map(quote);
  const summaryLines = [...new Set([...findings, ...speeches])];
  const revision = snapshot.insights.findLast(insight => insight.withdrawnBy);
  const currentEvidenceIds = new Set();
  if (revision) {
    for (let id of [...revision.citations.map(citation => citation.speechId), revision.withdrawnBy]) {
      while (successors.has(id)) id = successors.get(id);
      currentEvidenceIds.add(id);
    }
  }
  const revisedQuotes = current.filter(speech => currentEvidenceIds.has(speech.speechId)).slice(-2).map(quote);
  const fallback = findings.length ? findings.slice(-3) : revisedQuotes.length ? revisedQuotes : speeches.slice(-2);
  return { summaryLines, findings, fallback };
}

export function publishableSummary(proposal, { summaryLines, findings, fallback }) {
  const matches = summaryLines.map(line => ({ line, index: proposal.indexOf(line) }))
    .filter(match => match.index >= 0).sort((a, b) => a.index - b.index);
  const lines = matches.length ? matches.map(match => match.line) : [...fallback];
  const finding = lines.find(line => findings.includes(line)) ?? findings.at(-1);
  if (finding && !lines.includes(finding)) lines.unshift(finding);

  // Reserve room for a verified finding while preserving the selected order.
  // Full lines keep attributions and quotations intact, including surrogate pairs.
  const keep = new Set(finding ? [finding] : []);
  let remaining = maxPublicTextLength - (finding?.length ?? 0);
  for (const line of lines) {
    if (keep.size < 3 && !keep.has(line) && line.length <= remaining) {
      keep.add(line);
      remaining -= line.length;
    }
  }
  const summary = [...new Set(lines)].filter(line => keep.has(line)).join('');
  return summary || (lines.length ? '本场的完整发言可在现场实录中查看。' : '本场尚无可供总结的已播发言。');
}
