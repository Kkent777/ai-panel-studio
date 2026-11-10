const conjuncts = option => option.split(/并且?|同时/u).map(part => part.replace(/^在/u, ''));

// A room's own either/or question supplies two alternatives, never a speaker's
// position. Keep any compound wording so changing a condition cannot match it.
export function questionChoices(question) {
  const parts = question.replace(/[，,]\s*还是/gu, '还是').split(/[，,。！？!?；;]/u);
  const clause = parts.find(part => part.includes('还是'));
  if (!clause) return [];
  const pair = clause.trim().split('还是');
  if (pair.length !== 2) return [];
  const prefix = pair[0].match(/^(.{0,12}?)(?:应该|应当|应否|应|是|要)(.+)$/u);
  if (prefix && !/[不无仅限只若时后前]|除外/u.test(prefix[1])) pair[0] = prefix[2];
  if (pair.some(option => option.length < 2) || pair[0] === pair[1]) return [];
  // A and A+B may both be true. Their affirmative declarations alone do not
  // show that the first speaker opposes adding B, even in an either/or question.
  if (pair.some((option, index) => conjuncts(option).includes(pair[1 - index]))) return [];
  return pair;
}

const qualified = /[？?“”「」『』《》"]|如果|假如|倘若|除非|前提|除外|仅在|只有|只在|的话|不一定|不代表|尚未|曾经|改口|转述|[，,。]但/u;
const compatible = /不冲突|不矛盾|兼顾|并行|兼容|(?:两者|二者|两项|两种|两个).*(?:都|同时|并用|一起)/u;
const preference = /^(?:我(?:们)?|本人)?(?:个人|也|更|仍然|仍|现在|坚决|明确|优先){0,2}(?:选择|支持|赞成|赞同|主张|建议|倾向于?|优先考虑|推荐|坚持)(.+)$/u;
const favorable = /^(?:更(?:为)?(?:合理|合适|可行|稳妥|可取|有效)(?:一些)?|(?:才是|是)(?:一个)?(?:更(?:加|为)?(?:合理|合适|稳妥|可行|全面|有效)|最佳|首选)(?:的(?:选择|做法|方案|办法|安排|途径|方式|服务覆盖))?)$/u;

function affirmedAction(clause, option, otherOption) {
  const declaration = clause.match(preference)?.[1];
  if (declaration === option) return option;
  const subject = declaration ?? clause.replace(/^我(?:们)?(?:认为|觉得|看)/u, '');
  if (subject.startsWith(option) && favorable.test(subject.slice(option.length))) return option;

  // “维持第一个安排并做 B 才是更全面的方案” is a choice to retain the first
  // arrangement. Quote the speaker's wording without claiming agreement to B.
  const kept = option.match(/^((?:维持|保持|保留|沿用|继续).+?)并(.+)$/u);
  if (!kept || otherOption.includes(kept[1])) return;
  const [, baseline, service] = kept;
  // With a change to A versus retaining A and adding B, B names the service
  // unique to the second alternative. Both the shared operation and the
  // additional action must be literal; arbitrary parts of a package do not vote.
  const addition = service.replace(/^在/u, '');
  if (declaration === addition && !otherOption.includes(addition) && conjuncts(service).length === 1) {
    const retainedOperation = baseline.replace(/^(?:维持|保持|保留|沿用|继续)(?:原有|原定|现有|现行|既有|当前|原)?/u, '')
      .replace(/(?:时段|时间|时长|安排|规则|流程|方式|计划)$/u, '');
    if (retainedOperation.length >= 2 && otherOption.includes(retainedOperation)) return addition;
  }
  if (!subject.startsWith(baseline + '并')) return;
  const extension = subject.slice(baseline.length).match(/^并([^，,。；;]{1,22}?)(才是.+)$/u);
  if (extension && !/不|取消|放弃|拒绝|禁止|反对|避免/u.test(extension[1]) && favorable.test(extension[2])) return baseline;
}

function givesReason(clause) {
  return /^(?:因为|由于|这样|以便|便于|有助于|(?:也|还|并)?能(?:够)?|这能|可以让|避免|有利于)/u.test(clause)
    || /^[^但若仅只否]{1,20}(?:能更|能够|可以)(?:有效|高效|提前|减少|缓解|让|使|满足|保障|覆盖)/u.test(clause)
    || /(?:忽视|忽略)了.+|(?:普遍|明显)[较偏][高低多少]$/u.test(clause);
}

export function publicChoice(text, options) {
  if (options.length !== 2 || qualified.test(text) || compatible.test(text)) return;
  // An independently spoken choice can be followed by one causal sentence.
  // Commas inside the explanation don't create additional votes.
  const explained = text.trim().match(/^(我选择(.+?))。因为([^。！？!?；;]+)。?$/u);
  if (explained) {
    const [, quote, action, reason] = explained;
    const index = options.indexOf(action);
    if (index < 0 || /假设|假定|引用|复述|举例|例句|反话|玩笑|转述|并非|其实|实际|改变主意|改选|撤回|收回|取决于|只要|只限|仅限|必须|要是|才能|不过|然而|支持|选择|赞成|反对|同意|主张/u.test(reason)
      || reason.includes(options[1 - index])) return;
    return { index, action, quote };
  }
  const clauses = text.trim().split(/[，,。！!；;]/u).map(clause => clause.trim()).filter(Boolean);
  let choice;
  for (const clause of clauses) {
    const votes = options.map((option, index) => affirmedAction(clause, option, options[1 - index]));
    const index = votes.findIndex(Boolean);
    if (index === -1) {
      // A declaration embedded in an unrecognized condition, quotation or
      // qualification cannot be used as a standalone choice.
      if (!givesReason(clause)) return;
      continue;
    }
    if ((choice && choice.index !== index) || votes[1 - index]) return;
    choice = { index, action: votes[index], quote: clause };
  }
  return choice;
}

export function quotedChoiceDispute(sources, options) {
  if (sources.length !== 2 || sources[0].guestId === sources[1].guestId) return;
  const [left, right] = sources.map(source => source.role === 'expert' && publicChoice(source.text, options));
  if (!left || !right || left.index === right.index) return;
  return sources[0].name + '说“' + left.quote + '”，' + sources[1].name + '说“' + right.quote + '”。';
}
