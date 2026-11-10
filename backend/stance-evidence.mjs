import { publicChoice, questionChoices, quotedChoiceDispute } from './choice-evidence.mjs';

// Treat the action and its qualifications as one literal. Overlap on a noun such
// as “售票” cannot turn “暂停售票” into “恢复售票”.
const stance = /^(?:但(?:是)?|不过|所以|因此)?(?:我(?:们)?|本人)?(?:个人|也|更|仍然|仍|现在|重新|再次|转而|改为|坚决|明确|强烈|坚定地?){0,2}(不(?:赞成|赞同|支持|同意|主张|建议|应当|应该)|反对|拒绝|赞同|赞成|支持|同意|主张|建议|倾向于?|选择|坚持|认为|应当|应该|必须)(.+)$/u;
const collective = /^(?:双方|两方|两人|两位(?:专家|嘉宾)?|两名(?:专家|嘉宾))(?:一致|共同|均|都)?/u;
const qualifier = /如果|倘若|只有|除非|若|仅|前提|一旦|只要|只在|只限|限于|为限|除外|例外|必须|条件|上周|先前|原先|过去|曾经|现在|改口|撤回|更正|收回|改为|其实/u;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const words = text => Array.from(segmenter.segment(text), token => token.segment).filter(token => token.length >= 2);
const compact = text => text.replace(/\s+/gu, '').replace(/[。！？!?]+$/u, '');

// Preserve quoted titles as opaque literals, including any internal question
// marks. They cannot introduce a first-person declaration on someone else's behalf.
function maskQuotes(text) {
  return text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|《[^》]*》|"[^"]*"/gu,
    match => '〈' + Buffer.from(match.slice(1, -1)).toString('hex') + '〉');
}

const literal = text => compact(maskQuotes(text));

// A named withdrawal identifies its own scope. In “我收回刚才的意见。我反对 X。”
// the second sentence identifies X; without a second sentence the referent
// must be resolved from this speaker's preceding, unambiguous position.
function withdrawal(text) {
  const first = maskQuotes(text).trim().match(/^([^，,。；;！？!?]+)(?:[，,。；;！!]\s*|$)(.*)$/su);
  if (!first) return;
  const [, sentence, remainder] = first;
  if (/^我(?:改(?:变)?(?:了)?主意了?|改口了)$/u.test(sentence)) return { remainder };
  if (/^我(?:原先|原本|原来|之前|此前|以前|曾经|过去)/u.test(sentence)) {
    const current = remainder.match(/^(?:但(?:是)?|不过)?(?:我(?:现在|如今|目前)|(?:现在|如今|目前)(?:我)?)(.+)$/u);
    if (current) return { remainder: '我' + current[1] };
  }
  const target = sentence.match(/^我(?:们)?(?:现在|正式)?(?:撤回|收回)(?:了)?(?:我)?(?:刚才|之前|此前|先前|原来)?(?:的)?(.*)$/u)?.[1];
  if (target !== undefined) {
    if (/^(?:看法|立场|意见|观点|主张|表态|建议|说法)$/u.test(target)) return { remainder };
    const named = target.match(/^(?:对|关于)?(.+?)的(支持|赞成|赞同|反对|意见|立场|建议|主张|表态)$/u);
    if (named) return { action: named[1], sign: named[2] === '反对' ? -1 : /意见|立场|表态/u.test(named[2]) ? 0 : 1, remainder };
  }
  const ceased = sentence.match(/^我(?:现在)?不再(支持|赞成|赞同|反对)(.+?)了?$/u);
  if (ceased) return { action: ceased[2], sign: ceased[1] === '反对' ? -1 : 1, remainder };
}

function position(clause) {
  const match = clause.match(stance);
  if (!match) return null;
  const verb = match[1];
  const force = /^(?:必须|应当|应该|坚持)$/u.test(verb) ? 3 : verb.startsWith('倾向') ? 1 : 2;
  return { action: match[2], sign: /^(?:不|反对|拒绝)/u.test(verb) ? -1 : 1, force };
}

function positions(text, topic) {
  const statements = [];
  const words = withdrawal(text)?.remainder ?? maskQuotes(text);
  // Keep a terminal question mark: a tentative “我反对 X？” is not a vote.
  const raw = words.replace(/\s+/gu, '').replace(/[。！!]+$/u, '');
  if (!raw) return statements;
  // A condition before the comma is part of the action. Preserve it verbatim
  // so that “周六，我赞成开门” can only support a claim scoped to 周六.
  const scoped = raw.match(/^([^，,。；;！？!?]+)[，,]((?:我(?:们)?|本人)[^，,。；;！？!?]+)$/u);
  if (scoped && /^(?:在|当|如果|若|只有|仅|除非|一旦)|时$|期间$|季$|假$|周[一二三四五六日天末]$|星期[一二三四五六日天]$/u.test(scoped[1])) {
    const vote = position(scoped[2]);
    if (vote) statements.push({ ...vote, action: scoped[1] + vote.action });
  }
  // A qualification can precede or follow the declaration. Only the single
  // inline form is unambiguous here; leave multi-clause qualifications to the speakers.
  const complete = position(raw);
  if (complete && !/[？?]/u.test(raw)) statements.push(complete);
  if (/[，,。；;]/u.test(raw) && (qualifier.test(raw) || /[，,。](?:但|不过)/u.test(raw))) {
    const offer = raw.match(/^([^，,。；;]+)可以。([^，,。；;]+)(?:必须|应当|应该).+$/u);
    if (offer && !qualifier.test(offer[1]) && !offer[2].includes(offer[1])) statements.push({ action: offer[1], sign: 1, force: 2 });
    // An abstention about a different matter may introduce an independent stand.
    const after = raw.match(/^我对[^，,。]+没有意见[，,]但(.+)$/u);
    const independent = after && position(after[1]);
    if (independent) statements.push(independent);
    return statements;
  }
  const sentences = raw.split(/[。；;]/u).filter(Boolean);
  // A separate sentence can narrow the preceding decision without a marker
  // (“周六上午有效”). Split only declarations and recognizable questions.
  if (sentences.length > 1 && !sentences.every(sentence => position(sentence)
    || /(?:谁|哪位|是否|请问|请教|看法|怎么办|[？?])/u.test(sentence))) return statements;
  for (const sentence of sentences) {
    if (/还是|[?？]/u.test(sentence) && !/[，,](?:你|您|各位|大家|两位|请)/u.test(sentence)) continue;
    for (const [index, clause] of sentence.split(/[，,]/u).entries()) {
      const declared = position(clause);
      if (declared) {
        const tail = sentence.slice(clause.length).replace(/^[，,]/u, '');
        const reason = /^(?:让|以便|因为|这样|是否|请|你|您)|也可以|才不会/u.test(tail);
        if (index === 0 && (!tail || reason)) statements.push(declared);
        continue;
      }
      // An offered arrangement (“可以让…”, “…可以”) also expresses assent.
      const offer = clause.match(/^(.*?)可以让(.+)$/u);
      if (offer && (!offer[1] || topic.includes(offer[1]))) statements.push({ action: offer[2], sign: 1, force: 2 });
      const accepted = clause.match(/^(.+)可以$/u);
      if (accepted) statements.push({ action: accepted[1], sign: 1, force: 2 });
    }
  }
  return statements;
}

function sameAction(action, target, topic) {
  if (action === target) return true;
  // The proposal may omit the grammatical subject named at the start of the
  // room question. Never strip a time, condition, negation or arbitrary prefix.
  const noun = topic.match(/^([^，,。？！?]{2,10}?)(?:的|是否|能否|应当|应该|要不要|何时)/u)?.[1];
  return noun?.length >= 2 && !/时|前|后|若|不|周|日|月|季|期|节/u.test(noun)
    && (action === noun + target || target === noun + action);
}

// A whole sentence and its reason can both be recognized by the publication
// parser. For chronology use the independently stated actions when available.
function distinctVotes(text, topic) {
  const votes = positions(text, topic);
  const clauses = votes.filter(vote => !/[，,。；;！？!?]/u.test(vote.action));
  return [...new Map((clauses.length ? clauses : votes).map(vote => [vote.sign + ':' + vote.action, vote])).values()];
}

function citedVotes(insight, source, topic) {
  const votes = distinctVotes(source.text, topic);
  if (!insight) return votes;
  const claim = literal(insight.text);
  if (insight.kind === 'consensus') {
    const body = claim.replace(collective, '');
    const action = position(body)?.action ?? body;
    return votes.filter(vote => sameAction(vote.action, action, topic));
  }
  if (votes.length === 1) return votes;
  const mentioned = claim.match(disagreement)?.[1]?.replace(/是否|要不要/u, '');
  return votes.filter(vote => (mentioned && sameAction(vote.action, mentioned, topic)) || claim.includes(vote.action));
}

// A published source stays superseded after the speaker returns to the old
// position. Only a citation to the later endorsement can establish it anew.
export function supersedingSpeech(insight, sources, speeches, topic) {
  const options = questionChoices(topic);
  const tracksChoice = !insight || (insight.kind === 'disagreement' && quotedChoiceDispute(sources, options) === insight.text);
  const references = sources.map(source => {
    const choice = tracksChoice && publicChoice(source.text, options);
    const votes = citedVotes(insight, source, topic);
    if (choice) votes.push({ action: choice.action, sign: 1, force: 2 });
    return { source, votes, choice };
  });
  const previousBySpeaker = new Map();
  for (const speech of speeches) {
    const referencesBySpeaker = references.filter(({ source }) => source.guestId === speech.guestId);
    if (!referencesBySpeaker.length) continue;
    const votes = distinctVotes(speech.text, topic);
    const change = withdrawal(speech.text);
    let withdrawn = [];
    if (change?.action) {
      withdrawn = [{ action: change.action, sign: change.sign }];
    } else if (change) {
      if (change.remainder) {
        withdrawn = votes.map(vote => ({ action: vote.action, sign: 0 }));
      } else {
        const previous = previousBySpeaker.get(speech.guestId);
        if (previous?.length === 1) withdrawn = previous;
      }
    }
    for (const reference of referencesBySpeaker) {
      // A bare withdrawal is itself a historical quote. Once its speaker
      // takes a new stand on that action it must leave the closing shortlist.
      if (!insight && speech.seq === reference.source.seq && change && !votes.length) {
        reference.votes = withdrawn.map(vote => ({ action: vote.action, sign: 0, force: 0 }));
      }
      if (speech.seq <= reference.source.seq) continue;
      if (reference.choice) {
        const laterChoice = publicChoice(speech.text, options);
        if (laterChoice && laterChoice.index !== reference.choice.index) return speech;
      }
      for (const old of reference.votes) {
        const latest = votes.filter(vote => sameAction(vote.action, old.action, topic));
        const reversed = latest.length && latest.every(vote => vote.sign !== old.sign);
        const revoked = withdrawn.some(vote => (!vote.sign || vote.sign === old.sign) && sameAction(vote.action, old.action, topic));
        if (reversed || revoked) return speech;
      }
    }
    const choice = tracksChoice && publicChoice(speech.text, options);
    if (choice && votes.every(vote => vote.action.includes(choice.action))) {
      previousBySpeaker.set(speech.guestId, [{ action: choice.action, sign: 1 }]);
    } else if (change || votes.length) {
      previousBySpeaker.set(speech.guestId, votes);
    }
  }
}

function groups(sources) {
  const bySpeaker = new Map();
  for (const source of sources) {
    const group = bySpeaker.get(source.guestId) ?? [];
    group.push(source.text);
    bySpeaker.set(source.guestId, group);
  }
  return [...bySpeaker.values()];
}

function actionVotes(action, sources, topic, minForce = 0) {
  return groups(sources).map(speeches => {
    const ballots = speeches.map(speech => positions(speech, topic)
      .filter(vote => sameAction(vote.action, action, topic) && vote.force >= minForce));
    if (ballots.some(votes => !votes.length)) return 0;
    const signs = ballots.flat().map(vote => vote.sign);
    return signs.every(sign => sign === signs[0]) ? signs[0] : 0;
  });
}

const disagreement = /^(?:双方|两方|两人|两位(?:专家|嘉宾)?)(?:对|就)(.+?)(?:持不同意见|意见不同|存在分歧|有分歧)$/u;

export function supportsFinding({ kind, text }, sources, topic, questions) {
  if (kind === 'disagreement' && text === quotedChoiceDispute(sources, questionChoices(topic))) return true;
  const claim = literal(text);
  if (kind === 'consensus') {
    const body = claim.replace(collective, '');
    const declared = position(body) ?? { action: body, sign: 1, force: 2 };
    return actionVotes(declared.action, sources, topic, declared.force).every(sign => sign === declared.sign);
  }
  const mentioned = claim.match(disagreement)?.[1];
  if (mentioned) {
    const action = mentioned.replace(/是否|要不要/u, '');
    const votes = actionVotes(action, sources, topic);
    if (!votes.includes(0) && votes.includes(1) && votes.includes(-1)) return true;
  }
  return supportsAlternatives(text, sources, topic, questions);
}

// A named deadline dispute requires both the same operation and incompatible
// deadlines, each attributed to its actual speaker. A preceding question can
// supply the object of an elliptical reply (“可以等到…”).
function deadlineDispute(text, sources, topic, questions) {
  const claim = compact(text).match(/^([^，,]+)时[，,]([^，,]+?)(?:要求|主张)((?:立即|马上|立刻)(.+?))[，,]([^，,]+?)(?:认为|主张)(可以等到(.+))$/u);
  if (!claim || sources.length !== 2) return false;
  const [, condition, whoNow, now, action, whoLater, defer] = claim;
  const speaker = (who, source) => source.name === who || source.title?.endsWith(who) || source.occupation?.endsWith(who);
  const immediate = sources.find(source => speaker(whoNow, source));
  const delayed = sources.find(source => speaker(whoLater, source));
  if (!immediate || !delayed || immediate.guestId === delayed.guestId) return false;
  const scope = phrase => phrase.replace(/遇到|出现|发生/gu, '');
  return [topic, ...questions].some(question => scope(question).includes(scope(condition)) && question.includes(action))
    && immediate.text.split(/[。；;]/u).some(sentence => {
      const assertion = compact(sentence).split(/(?:必须|应该|应当)(?:有人)?/u);
      return assertion.length === 2 && assertion[1] === now && scope(condition).endsWith(scope(assertion[0]));
    })
    && compact(delayed.text) === action + defer;
}

function chooseDifferent(options, sources, topic) {
  const choicesBySpeaker = groups(sources).map(speeches => options.filter(option =>
    speeches.some(s => positions(s, topic).some(vote => vote.sign === 1 && vote.action === option))));
  return choicesBySpeaker.every(votes => votes.length === 1) && new Set(choicesBySpeaker.flat()).size === 2;
}

function binaryDispute(mentioned, sources, topic, questions) {
  if (!mentioned?.includes('还是')) return false;
  const pair = mentioned.split('还是');
  if (pair.length !== 2 || pair[0] === pair[1]) return false;
  const explicitlyAsked = [topic, ...questions].map(questionChoices)
    .some(options => options.length === 2 && pair.every(option => options.includes(option)));
  if (explicitlyAsked && chooseDifferent(pair, sources, topic)) return true;

  // In “雨伞最迟应在当晚还是次日归还”, both deadlines qualify the same action.
  const dates = /^(当晚|当日|当天|次日|次晚|翌日|今日|明天|今天|周[一二三四五六日天])(.+)$/u;
  const deadline = pair[1].match(dates);
  const earlier = pair[0].match(/^(.*?)(当晚|当日|当天|次日|次晚|翌日|今日|明天|今天|周[一二三四五六日天])$/u);
  if (!deadline || !earlier || earlier[2] === deadline[1]) return false;
  const subject = earlier[1].replace(/(?:最迟)?(?:应在)?$/u, '');
  if (!topic.includes(subject)) return false;
  return chooseDifferent([earlier[2] + deadline[2], pair[1]], sources, topic);
}

// A priority comparison needs an observable trade-off in addition to a match
// on the two named values. One speaker calls the same option necessary while a
// different speaker names the harm that option causes.
function priorityDispute(text, sources, topic, questions) {
  const claim = compact(text).match(/^(?:在([^，,]+)上[，,])?(?:双方|专家们|两位嘉宾)对“([^”]+)”与“([^”]+)”的优先(?:排序|顺序)存在(?:根本性)?分歧$/u);
  if (!claim) return false;
  const [, context, first, second] = claim;
  const issue = [topic, ...questions].join('。');
  if (context && !words(context.replace(/的逻辑$/u, '')).every(term => issue.includes(term))) return false;
  const parties = groups(sources).map(speeches => speeches.join('。'));
  if (parties.length !== 2) return false;
  const ranking = parties.map(speech => {
    const declared = speech.split(/[。；;]/u).map(sentence =>
      sentence.match(/^我(?:们)?(?:也)?(?:主张|建议|坚持)?把(.+)排在(.+)之前$/u));
    const prefers = (higher, lower) => declared.some(order => order?.[1] === higher && order[2] === lower);
    return Number(prefers(first, second)) - Number(prefers(second, first));
  });
  if (ranking.some(Boolean)) return ranking[0] * ranking[1] === -1;
  const valueSupport = (value, speech, other) => {
    if (/低|不|无|非|反对|取消|减少|限制|禁止|放弃|削弱|降低/u.test(value)) return false;
    const terms = words(value.replace(/产出$|目标$|原则$/u, ''));
    const reasons = speech.split(/[，,。；;]/u).filter(clause =>
      /(?:确保|保障|应当|才能|优先|维护|损耗|受损)/u.test(clause)).join('。');
    return terms.length >= 2 && terms.every(term => reasons.includes(term)) && terms.some(term => !other.includes(term));
  };
  function opposed(affirmed, challenged) {
    const clauses = affirmed.split(/[，,。；;]/u);
    return clauses.some(clause => {
      const key = clause.match(/^(.+?)(?:机制|方案|办法|措施)?(?:才(?:能|可)|是唯一)/u)?.[1];
      if (!key || key.length < 2) return false;
      return challenged.split(/[，,。；;]/u).some(part => {
        const [before, after] = part.split(/(?:可能|将会|会)?导致/u);
        return before.endsWith(key) && after && /无法|不能|难以|受损|不足/u.test(after);
      });
    });
  }
  return (valueSupport(first, parties[0], parties[1]) && valueSupport(second, parties[1], parties[0])
      || valueSupport(second, parties[0], parties[1]) && valueSupport(first, parties[1], parties[0]))
    && (opposed(parties[0], parties[1]) || opposed(parties[1], parties[0]));
}

function supportsAlternatives(text, sources, topic, questions) {
  const mentioned = compact(text).match(disagreement)?.[1];
  return deadlineDispute(text, sources, topic, questions)
    || binaryDispute(mentioned, sources, topic, questions)
    || priorityDispute(text, sources, topic, questions);
}
