import { readTaskText } from "./action-request.js";
import { screenUntrustedText } from "./prompt-injection-screen.js";
import { removeFileNames } from "./text-utils.js";

// Building blocks of the `extract` patterns. Group 1 is always the figure. Any
// later group is a unit the row cannot carry (30 business days are not 30
// days): such a clause is seen, never read, so no other clause can stand in for it.
const enDays = String.raw`(?:(?:calendar\s+)?days?|((?:business|working)\s+days?|weeks?|months?))`;
const zhDays = String.raw`(?:个?(?:自然)?[天日]|(个?工作日|周|个?月))`;
// "30", "(30)", "thirty (30)" or "30 (thirty)". A figure in words alone is not converted.
const inWords = String.raw`(?:\s*\([a-z-]+\))?`;
const figure = String.raw`(?:[a-z-]+\s+(?=\())?\(?(\d{1,4})\)?${inWords}`;
const zhNumeral = "[一二三四五六七八九十百两]";
// Not after 月 or 第: 当月 15 日, 每月的第 15 日 and 每月十五（15）日 are dates, not periods.
// Eight numerals at most: an uploaded page that is one long run of them held the event loop for 0.2 s.
const noDate = String.raw`(?<!(?:月的?|第)\s?${zhNumeral}{0,8}\(?)`;
const zhFigure = String.raw`${noDate}(?:${zhNumeral}{0,8}\(?(\d{1,4})\)?|${zhNumeral}{1,8})`;
// A period that hangs on a breach or a failure is a cure period, not the contract's notice period: it is not read.
// The breach is a condition before the verb ("If Supplier fails to …, Customer may terminate", "the non-breaching
// party", 逾期付款的), or stands between the verb and the figure, or follows the notice ("30 days' notice of a breach").
// "Without prejudice to its other remedies" and a "Remedies" heading state no condition.
const cause = String.raw`\b(?:breach|cure|remed|default|fail|violat|infring(?!ing (?:cop(?:y|ies)|materials?|products?|items?|content|goods)\b)|delinquen|(?:is|are|falls?|remains?) in(?:to)? arrears|insolven|bankrupt|for (?:good |just )?cause\b|non-?(?:pay|compl)|(?:do(?:es)?|is|are|has|have) not (?:been )?(?:pay(?:ing)?|paid|compl(?:y|ying|ied)|perform(?:ing|ed)?)\b)`;
const zhCause = "(?<!(?<![解扣免清删消])除[^，,。；]{0,40})(?:(?:下列|以下|如下)(?:任一|任何)?情[形况]|守约方|逾期|催告|拖欠|(?<!清|偿|还|付|部|无|没有|所有)欠(?:(?:款|费)(?:的|时|超过|达)|付)|破产|不(?:履行|付款(?!项)|符)|(?<![在且并而互可以权])不支付|(?<!不)违反|未(?:能|按|及时|履行|支付|结清|付清|偿还|清偿|缴[纳付清]|改正|纠正)|违约(?:的|后|时|情形|行为)|(?<!是否|不(?:视为|构成|属于|算))违约[，,])";
const onCause = String.raw`(?:${zhCause}|\b(?:(?:non-?)?(?:breach|default)ing\b|(?:if|when|where|should|once|after|upon|following|(?<!except |than )in (?:the )?(?:event|case))\b[^。.;；]{0,80}${cause}))`;
const boilerplate = String.raw`(?<!\b(?:without (?:prejudice|limiting|affecting)|other than)\b[^,。.;；]{0,80})`;
// How far a condition reaches: to the end of its sentence, or to a right both sides also have ("…，双方也可提前60日…").
const reach = "(?:(?!(?:任[何一意]一?方|双方)[也亦]可|除此之外)[^。.;；]){0,130}";
// 120: "…, in whole or in part, for any reason or for no reason, at its sole discretion, upon" is 107.
// The lookbehinds stand behind the word they depend on: tried at every character, they held the event loop for 0.5 s on a page of 终止.
const termination = String.raw`(?:\bterminat(?:e|ion)|解约|解除|终止)(?<!${onCause}${reach})(?:(?!(?=${cause})${boilerplate})[^。.;；\d]){0,120}`;
const pattern = source => new RegExp(source, "gi");

// A bounded vocabulary for comparable *units*. An amount in dollars is not a
// fee lookback in months. Unknown predicates must never degrade to task.create.
const clauses = {
  notice_days: {
    unit: "days",
    ask: /通知期|提前.{0,12}通知|解约通知|终止通知|termination notice|notice period|notice.{0,16}terminat/i,
    query: "termination notice written days terminate",
    focus: "written notice days to terminate the agreement",
    extract: [
      // The figure is optional here: "upon twenty days' written notice" is seen, "on the day notice is received" is no period.
      // "…notice of a material breach" is a cure period again; "…notice, or at once if …" and "… even if …" are not.
      pattern(String.raw`${termination}(?:\(?(\d{1,4})\)?${inWords}\s*|(?!(?:\w+\s)?day\s))${enDays}(?:['’]s?)?\s+(?:(?:prior|advance|written)\s+)*notice(?!(?: to (?:(?!\bor\b)[^,.;]){0,40}|,? without [^,.;]{0,40})?,? (?:if|where|when|should|provided|in the event|in case)\b[^.;]{0,160}${cause})(?!(?:(?!\b(?:or|without|even|whether|except|and immediately (?:if|upon|in|where|when)|and may|and shall pay|and such termination shall not)\b|\((?:b|c|ii|iii|2|3)\))[^.;]){0,120}${cause})`),
      pattern(String.raw`${termination}${zhFigure}\s*${zhDays}(?:前)?(?:以?书面(?:形式)?)?通知`),
      pattern(String.raw`(?:termination notice(?: period)?|解约通知期|终止通知期|通知期限?)\s*(?:is|shall be|为|[:：]|of)?\s*${figure}\s*(?:${enDays}\b|${zhDays})`),
      pattern(String.raw`提前(?<!${onCause}${reach})\s*${zhFigure}\s*${zhDays}(?:以?书面(?:形式)?)?通知[^。；]{0,18}(?:解约|解除|终止)`),
    ],
  },
  liability_months: {
    unit: "months",
    ask: /责任上限|赔偿上限|最多赔|liability (?:cap|limit)|limitation of liability/i,
    query: "limitation of liability fees paid months preceding claim",
    focus: "total liability shall not exceed fees paid months",
    extract: [
      // The sentence names the money: "Warranty liability is limited to 12 months from delivery" is a warranty period,
      // and so is "repair within 24 months or refund of the price", so price, value and revenue count only before the figure or right behind it.
      // Months after an event ("… for 12 months after termination") are a duration, and insurance cover is no cap.
      /liability(?!\s+(?:insurance|cover))(?=[^.;]{0,160}\b(?:fees?|amounts?|charges|paid|payable)\b|[^.;\d]{0,120}(?:\(?\d+\)?\s*months?['’]?\s+)?\b(?:payments?|price|value|revenues?)\b)[^.;\d]{0,75}(?:fees|amounts?|capped|limited|cap)[^.;\d]{0,45}\(?(\d{1,3})\)?\s*(?:months?|(years?))\b(?!\s+(?:after|from|following)\b(?!\s+the (?:effective|commencement) date))/gi,
      /(?:责任上限|赔偿上限|最多赔)[^。；\d]{0,30}\(?(\d{1,3})\)?\s*(?:个?月|(年))[^。；\d]{0,20}?(?:费|价款|款项|金额)/g,
      // The same in Chinese, with the money before 为限: 保修责任以交付后12个月为限 names none.
      /责任(?=[^。；，,]{0,50}(?:费|价款|款项|金额)[^。；，,]{0,30}为上?限)[^。；\d]{0,30}\(?(\d{1,3})\)?\s*(?:个?月|(年))[^。；，,\d]{0,20}?为上?限/g,
    ],
  },
  payment_days: {
    unit: "days",
    ask: /付款条[件款]|付款期|账期|payment (?:term|period|deadline)/i,
    query: "payment terms due invoice days",
    focus: "invoice payment due within days",
    extract: [
      pattern(String.raw`(?:payment (?:is )?due|payable|pay (?:the |each |all |an? )?invoices?)\s*(?:within|in)?\s*${figure}\s*${enDays}\b`),
      // "net 45" is a count of days by trade usage.
      pattern(String.raw`(?:payment terms?[: ]+|\b(?:due|payable)\s+)net\s*${figure}(?:\s*${enDays})?\b`),
      pattern(String.raw`(?:付款期限?|账期)\s*(?:为|[:：])?\s*\(?(\d{1,4})\)?\s*${zhDays}`),
      pattern(String.raw`(?:发票|收票)[^。；\d]{0,20}${noDate}\(?(\d{1,4})\)?\s*${zhDays}内(?:完成)?(?:付款|支付)(?!违约金|滞纳金)`),
    ],
  },
};

// What a person reads, in the language of the question. Whoever uploads a file chooses its name, so `name` drops what
// would end the quote or the line, or reverse the figure behind it: a name does not easily pass for a verified value.
const texts = {
  zh: {
    fields: {
      notice_days: { label: "解约通知期", review: "核对最早通知截止日，避免错过解约窗口" },
      liability_months: { label: "责任上限（费用月数）", review: "核对赔偿责任覆盖的费用周期和例外条款" },
      payment_days: { label: "付款期限", review: "核对账期起算点及逾期付款责任" },
    },
    goals: {
      compare: ["逐项比较", "每份合同的每项数值均有可定位且一致的原文"],
      risk: ["核对风险", "按已验证差异列出复核事项，明确资料缺口"],
      task: ["创建复核待办", "证据齐全，满足条件且用户批准后创建一次"],
    },
    comma: "，",
    stop: "。",
    name: name => `「${name.replace(/[「」『』｢｣\p{Bidi_C}\r\n\u2028\u2029]/gu, "")}」`,
    amount: (count, unit) => `${count} ${unit === "days" ? "天" : "个月"}`,
    difference: amount => `相差 ${amount}`,
    conflict: "原文存在冲突",
    missing: "缺少可核对的原文",
    unconditional: "条件：无，按无条件创建。",
    condition: (label, amount) => `条件：${label}${amount ? `相差超过 ${amount}` : "不一致"}。`,
    reviews: "建议复核 ",
    unclear: label => `补齐或澄清${label}原文后再判断`,
    equal: "所核对的数值一致，仍需核对各自的适用条件。",
    incomplete: "证据不完整，未提交待办审批。",
    unmet: "未达到指定条件，跳过待办。",
    unbound: "无法绑定合同版本，未提交待办审批。",
    waiting: "待办尚未创建，等待确认。",
    approval: { completed: "已创建复核待办。", skipped: "已拒绝，未创建待办。", blocked: "待办执行失败。", pending: "已批准，等待执行。" },
    title: "合同条款复核",
    askPair: "请选择两份不同的合同，再发起这次比较。",
    askTask: "请明确需要比较的条款和待办条件。当前支持解约通知期、责任上限的费用月数和付款期限，条件支持通知期不一致或相差超过指定天数。",
  },
  en: {
    fields: {
      notice_days: { label: "Termination notice period", review: "check the earliest notice deadline so that no termination window is missed" },
      liability_months: { label: "Liability cap (months of fees)", review: "check the fee period the liability cap covers and its exceptions" },
      payment_days: { label: "Payment term", review: "check when the payment term starts and the liability for late payment" },
    },
    goals: {
      compare: ["Compare clause by clause", "Every value in every contract has source text that can be located and does not conflict"],
      risk: ["Review the risks", "Lists what to review for each verified difference and names the missing evidence"],
      task: ["Create a review task", "Created once, after the evidence is complete, the condition is met and the user approves"],
    },
    comma: ", ",
    stop: ".",
    name: name => `"${name.replace(/["“”„‟″＂\p{Bidi_C}\r\n\u2028\u2029]/gu, "")}"`,
    amount: (count, unit) => `${count} ${unit === "days" ? "day" : "month"}${count === 1 ? "" : "s"}`,
    difference: amount => `a difference of ${amount}`,
    conflict: "conflicting source text",
    missing: "no quotable source text",
    unconditional: "Condition: none, the task is created without one.",
    condition: (label, amount) => `Condition: the ${label.toLowerCase()} differs${amount ? ` by more than ${amount}` : ""}.`,
    reviews: "Suggested review: ",
    unclear: label => `find or clarify the source text of the ${label.toLowerCase()} before judging it`,
    equal: "The compared values are equal, but the conditions that apply to each still need a check.",
    incomplete: "The evidence is incomplete, so no task was submitted for approval.",
    unmet: "The condition is not met, so the task is skipped.",
    unbound: "The contract versions are not known, so no task was submitted for approval.",
    waiting: "The task has not been created yet, pending your confirmation.",
    approval: { completed: "The review task was created.", skipped: "Denied, so no task was created.", blocked: "Creating the task failed.", pending: "Approved, waiting to run." },
    title: "Contract clause review",
    askPair: "Select two different contracts, then ask for this comparison again.",
    // conditionFor reads only this condition in English.
    askTask: "Name the clauses to compare and the condition for the task. Supported clauses are the termination notice period, the liability cap in months of fees and the payment term. The supported condition is that the notice periods differ by more than a number of days.",
  },
};
// A plan stored before it carried a language is Chinese.
export const contractTexts = ({ language = "zh" }) => texts[language];

const conditionalMarker = /如果|若|只要|一旦|只有|除非|当.{0,50}时|\b(?:if|unless|when|provided that)\b/i;
const taskVerb = /(?:建(?:立|一?个|一?条)|创建|添加|生成|新增|加个).{0,24}(?:待办|任务|事项)|加一[个条项].{0,24}待办|(?:create|make|add|generate|ask me before (?:creating|adding)).{0,25}(?:task|to-?do)/i;
const otherClause = /适用法律|管辖|保密|违约金|续约|生效|金额|币种|违约责任|付款方式|退款|定金|仲裁|governing law|renewal|privacy|confidential|currency|arbitration|effective date|amount|dollars?|caps? in (?:usd|eur)/i;
const conditionHint = /(?:时|才|就|则)(?:帮我|请|给我)?(?:创|生|建|加|记|添)|相差|差值|差距|不一致|相同|不足|少于|超过|大于|小于|低于|高于|至少|至多|满足|[><=]|\b(?:only|matching|differ by|less|more|above|below|otherwise|except)\b/i;
const negated = /(?:供应商|双方)先?(?:核对|审阅|审查|检查|说明|给出)(?!的)|不要|别(?:帮|再|给|建|创)|无需|不用|不必|不(?:要|应|创建|生成|建立)|除非|或|(?<!并)且|否则|\b(?:not|unless|or|and if)\b/i;
// Require the *entire* action suffix to be understood. Never take only the
// first predicate in "if X, and also Y, create ...".
const create = "(?:请)?(?:帮我|给我|为我)?(?:创建|生成|添加|新增|新建|建|加)";
const action = new RegExp(`^(?:就|则|再|然后|最后|并且?)*(?:${create}(?:一?[个条项])?(?:法务)?(?:合同)?(?:复核|审查|审核)?(?:待办|任务|事项)(?:事项)?|提醒我(?:一下)?(?:复核|审查|审核)?(?:一下)?)$`);
const englishAction = /^(?:then )?(?:please )?(?:(?:create|add|make) (?:a )?(?:(?:legal|review|follow-?up) )*(?:task|to-?do)(?: for me)?|remind me(?: to review (?:it|them))?)$/i;
const supportedAction = text => action.test(text.replace(/\s/g, "")) || englishAction.test(text.trim());
const partBoundary = new RegExp(`[,，。；;]|\\.\\s|\\b(?:and|then)\\b|(?=(?:并且?|再|然后)${create})`, "i");
// The approval always comes before the write, so "等我确认" and "ask me first" ask for nothing more:
// they are taken out before the request is read. With more words in them ("等我确认金额") they stay,
// and so does the 不 of "不用问我": both are asked about.
const confirmation = new RegExp([
  // Not right behind another party or a contract: "供应商和我确认后" and "合同经我批准后" ask for more than my OK.
  "(?<!(?:供应商|双方|两[边家份]|合同|协议)(?:[\\s、和与及请先再并且]|分别){0,4})" +
    `(?:并且?|且|就|则|但是?|不过)?(?:(?:在?${create})?(?:之|以)?前)?(?:请|需要?|必须|要)?先?` +
    "(?:问(?:一下|一声)?我(?:一下|一声)?|(?:让|给|由|经|在|等|待|征得|需要?|要|跟|和|与|向)?我的?先?(?:确认|同意|批准|审批)(?:一下)?)(?:(?:之|以)?后)?" +
    `(?:(?:[再才]${create})?(?=\\s*(?:[,，。；;.!！)）]|$))|[再才就]?(?=${create}))`,
  "(?:\\b(?:and|but)\\s+)?\\b(?:(?:please|only)\\s+)?(?:ask me(?: first| before (?:creating|adding|you create|you add)(?: it| the task| the to-?do)?)" +
    "|let me (?:confirm|approve)(?: it)?(?: first)?|(?:after|once) i (?:confirm|approve)(?: it)?" +
    "|(?:with|after|wait for|get|ask for) my (?:approval|confirmation)(?: first)?)(?=\\s*(?:[,;.!)]|$))",
].join("|"), "gi");
// What a plain "compare, then create" request may say before the action. Text
// left after removing these may be a condition in other words, so it is asked
// about. The `ask` patterns cannot do this: they leave pieces of names behind.
// shortcut: a whitelist, so a plain request with a word outside it gets the question; add the word when a normal phrasing is refused.
const clauseNames = /(?:解约|终止)?通知期限?|termination notice(?: periods?)?|notice periods?|责任上限|赔偿上限|limitation of liability|liability (?:caps?|limits?)|付款条[件款]|付款期限?|账期|payment (?:terms?|periods?|deadlines?)/gi;
const requestWords = /帮我|请|先|再|然后|最后|并且?|分别|看看|看一下|一下|比较|对比|对照|核对|审阅|审查|检查|这?两份|这?两家|供应商|合同|协议|的|中|和|与|及|找出|列出|说明|给出|指出|其中|风险|\b(?:compare|the|these|two|both|contracts?|agreements?|vendors?|and|of|in|for|across|between|review|assess|list|flag|risks?|then|please|check)\b|双方|两边|之间|['’]s?|[\s、]/gi;

const conditionFor = question => {
  const parts = question.split(conditionalMarker);
  // The same list holds before the condition: an earlier condition in other words is asked about, not dropped.
  if (parts.length !== 2 || conditionHint.test(parts[0]) ||
      parts[0].replace(clauseNames, "").replace(requestWords, "").replace(/\p{P}/gu, "")) return null;
  const match = parts[1].trim().match(/^([^,，;；。]+?)(?:[,，;；]|(?=就|则|\bthen\b))[,，;；\s]*(.+)$/);
  if (!match || !supportedAction(match[2])) return null;
  const clause = match[1].trim();
  const days = clause.match(/^(?:这?(?:两份|两家|双方|两份供应商)?(?:合同|协议)?的?)?(?:解约|终止)?通知期(?:的)?(?:相差|差值|差距|差异)\s*(?:超过|大于|>)\s*(\d{1,4})\s*天$/)
    ?? clause.match(/^(?:the )?(?:termination )?notice periods? differ(?:s)? by (?:more than|over) (\d{1,4}) days?$/i);
  const unequal = /^(?:这?两份(?:合同|协议)的?)?(?:解约|终止)?通知期(?:不一样|不同|不一致)$/.test(clause);
  if (!days && !unequal) return null;
  return { field: "notice_days", operator: days ? "gt" : "ne", threshold: days ? Number(days[1]) : null, actual: null, met: null };
};

export const detectContractTask = ({ question, signals, docIds }) => {
  const fields = Object.keys(clauses).filter(key => clauses[key].ask.test(question));
  // Up to the last letter or digit: a closing mark says nothing.
  const [request] = question.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "").replace(confirmation, "，").match(/^.*[\p{L}\p{N}]/su) ?? [""];
  const conditional = conditionalMarker.test(request) || conditionHint.test(request);
  const compare = signals.wantsCompareDocuments || /比较|对比|对照|相差|两份|两家|compare/i.test(question);
  const risk = signals.wantsRiskReview || /\brisks?\b|有(?:什么|哪些)坑/i.test(question);
  const unsupported = otherClause.test(question);
  const parts = request.split(partBoundary);
  const directAction = parts.pop();
  // Without a condition only an order counts: "比较两份合同，不要创建待办" and "谁负责创建任务" hold the same words.
  // "Remind me when the contract expires" and "create a task to renew the contract when it expires" are to-dos in the
  // user's own words, whatever is selected: the condition is theirs to watch. Not "比较两份合同的解约通知期，并提醒我复核":
  // there the comparison is asked for first.
  const compareAt = question.search(/比较|对比|对照|\bcompare\b/i);
  const comparesFirst = compareAt >= 0 && compareAt < question.search(/提醒我|\bremind me\b|待办|任务|\btask\b|\bto-?do\b/i);
  const ownWords = signals.actionCapabilityId === "task.create" &&
    !(fields.length && (docIds.length === 2 ? compare : comparesFirst)) &&
    (/提醒我|\bremind me\b/i.test(question) || conditionalMarker.test(readTaskText(question)) && readTaskText(question) !== question.trim());
  const write = !ownWords && (signals.actionCapabilityId === "task.create" || supportedAction(directAction) || (conditional && taskVerb.test(question)));
  // "if", "more", "两个" are everyday words: a to-do that names no clause and
  // no contract is an ordinary to-do, whatever else it says. Whole words only:
  // "contractor" and "disagreement" name no contract. Beside two documents, a bare "if …, create a to-do"
  // and a to-do that depends on the two of them differing are asked about: nothing here checks it.
  if (write && !fields.length && !/合同|协议|\b(?:contract|agreement)s?\b/i.test(question) &&
      !(conditional && docIds.length === 2 && (supportedAction(directAction) ||
        signals.wantsCompareDocuments && /\bthe two\b|\bboth\b|两[份个家]/i.test(question)))) return null;
  if (!write) {
    // Keep open-ended comparisons on the usual Skill path. This reader is
    // only for two-document, unit-bearing clause requests.
    if (docIds.length !== 2 || !compare || !fields.length || unsupported ||
        signals.wantsWeb || signals.wantsTimeline || signals.wantsAction || signals.wantsArxivImport ||
        /(?:不用|不要|无需)|\b(?:without|not)\b/i.test(question)) return null;
  } else if (!conditional && !compare &&
      // "Check the notice periods across both vendors and create a to-do" compares without the word;
      // "Create a to-do: remind both vendors about the payment terms" does not.
      !(fields.length && docIds.length === 2 && supportedAction(directAction) &&
        /双方|两边|之间|\b(?:both|across|between)\b/i.test(question))) {
    return null;
  }
  const condition = write && conditional ? conditionFor(request) : null;
  const unknown = parts.join(" ").replace(clauseNames, "").replace(requestWords, "");
  const ambiguous = write && (!fields.length || negated.test(question) || unsupported ||
    (conditional ? !condition : !(supportedAction(directAction) && !unknown)));
  // An English request may name a Chinese file. "对比甲.pdf和乙.pdf" without its names has no letter left: Chinese.
  // A name takes the Chinese words that touch it along: what is left counts as English only with a word beside "vs" and the clause.
  const words = removeFileNames(question);
  const han = /\p{Script=Han}/u;
  const language = han.test(words) ||
    (han.test(question) && !/[a-z]/i.test(words.replace(clauseNames, "").replace(/\b(?:vs|versus|and)\b/gi, ""))) ? "zh" : "en";
  return { language, fields, risk, write, condition, ambiguous };
};

export const contractTaskClarification = (spec, docIds) => {
  const invalidDocs = docIds.length !== 2 || new Set(docIds).size !== 2;
  if (!invalidDocs && !spec.ambiguous) return null;
  const question = contractTexts(spec)[invalidDocs ? "askPair" : "askTask"];
  return { reason: invalidDocs ? "contract_pair_required" : "unsupported_task_condition", summary: question, question };
};

const goal = (id, kind, [label, criterion], dependsOn, inputBindings, requiredEvidence) => ({
  id, kind, label, dependsOn, inputBindings, successCriteria: [criterion], requiredEvidence, status: "pending", summary: "",
});

export const createContractTaskPlan = ({ language, fields, risk, write, condition }, documents) => {
  const t = contractTexts({ language });
  const goals = [goal("compare", "compare_documents", t.goals.compare, [], { docIds: documents.map(d => d.docId) }, fields)];
  if (risk) goals.push(goal("risk", "risk_review", t.goals.risk, ["compare"], { facts: "compare.evidence" }, fields));
  if (write) goals.push(goal("task", "task.create", t.goals.task, goals.map(g => g.id),
    { facts: "compare.evidence", ...(risk ? { review: "risk.summary" } : {}), ...(condition ? { predicate: "condition.met" } : {}) }, fields));
  const evidence = documents.flatMap(({ docId, fileName }) => fields.map(field => ({
    docId, fileName: fileName || docId, field, label: t.fields[field].label, unit: clauses[field].unit,
    status: "missing", value: null, sourceRank: null, pageNumber: null,
  })));
  return { version: 1, language, status: "pending", goals, evidence, condition: condition && { ...condition }, replans: [] };
};

export const contractQuery = (fields, followUp, docCount) =>
  (docCount > 1 ? "Compare " : "") + fields.map(key => followUp ? clauses[key].focus : clauses[key].query).join(" and ");

// Only recognize a local number and its unit in a clause in the requested
// document. Neither model prose nor an excerpt supplied as a citation is input.
export const bindContractEvidence = (plan, contexts, sources) => {
  // A later page can contradict an earlier value, even if it was retrieved
  // for another field. Rebuild from the union, including citation ranks.
  sources.length = 0;
  const cite = (row, { context, excerpt }) => {
    const rank = sources.length + 1;
    sources.push({ rank, docId: row.docId, fileName: row.fileName, pageNumber: context.pageNumber,
      chunkIndex: context.chunkIndex ?? null, excerpt });
    return rank;
  };
  for (const row of plan.evidence) {
    Object.assign(row, { status: "missing", value: null, sourceRank: null, pageNumber: null });
    delete row.conflictRanks;
    const matches = new Map();
    for (const context of contexts) {
      if (context.docId !== row.docId || !Number.isSafeInteger(context.pageNumber) || context.pageNumber < 1) continue;
      const text = screenUntrustedText(context.text).text.normalize("NFKC").replace(/\s+/g, " ");
      for (const expression of clauses[row.field].extract) {
        for (const [excerpt, digits, ...otherUnits] of text.matchAll(expression)) {
          // NaN stands for a clause that is seen but not read as a value.
          matches.set(digits && !otherUnits.some(Boolean) ? Number(digits) : NaN, { context, excerpt });
        }
      }
    }
    if (matches.size > 1) {
      // The reader cannot tell which clause governs: it shows the quotes and decides nothing. Five are
      // enough to see that; a page that lists figures would add a thousand sources to the answer.
      row.status = "conflict";
      row.conflictRanks = [...matches.values()].slice(0, 5).map(match => cite(row, match));
    } else if (matches.size === 1 && !matches.has(NaN)) {
      // shortcut: a side clause that is the only clause a pattern sees still gives the value, read clause scope (headings, order forms) before real contracts depend on it.
      const [value, match] = matches.entries().next().value;
      Object.assign(row, { value, status: "verified", pageNumber: match.context.pageNumber, sourceRank: cite(row, match) });
    }
  }
};

const describeItem = (row, t) => t.name(row.fileName) + " " + (row.status === "verified"
  ? `${t.amount(row.value, row.unit)} [Source ${row.sourceRank}]`
  : row.status === "conflict" ? t.conflict + row.conflictRanks.map(rank => ` [Source ${rank}]`).join("") : t.missing);

// What the approver reads first: the condition that was applied, or that none was.
export const describeCondition = (plan) => {
  const t = contractTexts(plan);
  const { condition } = plan;
  return !condition ? t.unconditional
    : t.condition(t.fields[condition.field].label, condition.operator === "gt" && t.amount(condition.threshold, "days"));
};

export const evaluateContractTask = (plan, { canApprove = false } = {}) => {
  const t = contractTexts(plan);
  const { evidence, condition, goals } = plan;
  const compare = goals[0];
  const risk = goals.find(g => g.id === "risk");
  const task = goals.find(g => g.id === "task");
  const complete = evidence.every(row => row.status === "verified");
  const reviews = [];
  const facts = compare.requiredEvidence.map(field => {
    const rows = evidence.filter(row => row.field === field);
    const verified = rows.every(row => row.status === "verified");
    const delta = verified ? Math.abs(rows[0].value - rows[1].value) : null;
    if (condition?.field === field && verified) {
      condition.actual = delta;
      condition.met = condition.operator === "gt" ? delta > condition.threshold : delta !== 0;
    }
    if (risk && delta > 0) reviews.push(t.fields[field].review);
    if (risk && !verified) reviews.push(t.unclear(t.fields[field].label));
    return rows[0].label + " — " + rows.map(row => describeItem(row, t)).join(t.comma)
      + (verified ? t.comma + t.difference(t.amount(delta, rows[0].unit)) : "") + t.stop;
  });
  compare.status = complete ? "completed" : "partial";
  compare.summary = facts.join("\n");
  if (risk) {
    risk.status = compare.status;
    risk.summary = reviews.length ? t.reviews + reviews.join(t.comma) + t.stop : t.equal;
  }
  plan.status = compare.status;
  if (task) {
    if (!complete || (condition && condition.met === null)) {
      task.status = "blocked";
      task.summary = t.incomplete;
    } else if (condition?.met === false) {
      task.status = "skipped";
      task.summary = t.unmet;
    } else if (!canApprove) {
      task.status = "blocked";
      plan.status = "partial";
      task.summary = t.unbound;
    } else {
      task.status = plan.status = "waiting_for_user";
      task.summary = t.waiting;
    }
  }
  return goals.map(g => g.summary).join("\n");
};

export const resolveContractApproval = (plan, status) => {
  if (!plan?.goals?.some(g => g.kind === "task.create")) return null;
  const summary = contractTexts(plan).approval[status];
  return { ...plan, status: status === "skipped" ? "completed" : status,
    goals: plan.goals.map(g => g.kind === "task.create" ? { ...g, status, summary } : g) };
};
