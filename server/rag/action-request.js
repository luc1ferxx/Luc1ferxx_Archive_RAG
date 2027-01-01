import { extractArxivIds } from "./arxiv-client.js";
import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { normalizeEnglishNumberWords, parseChineseIntegerWords } from "./self-check/text.js";

// Which action a message orders, and what a to-do says.
//
// An action is an order: a clause that opens with its verb, after at most polite and linking words ("请帮我", "然后",
// "can you"). A question about tasks, files or papers has the verb elsewhere ("谁负责创建任务？", 附加任务的准确率), and so
// has "不要创建待办", so neither needs a list of exceptions. What the rules miss is answered from the documents; what
// they take wrongly still waits for the user's approval.
export const ARXIV_IMPORT_ACTION = "arxiv_import";

const CLAUSE_START = String.raw`(?:^|[,，;；:：]|(?<=[a-z\d])\.\s|\b(?:and|then|but|also)\b|然后|接着|最后|并且?|再|顺便|同时)\s*`;
// At most eight of them: without a bound, a message that is one long run of them held the server for seconds.
const POLITE = String.raw`(?:(?:请问?|麻烦|劳烦|[你您]好?|帮忙|帮我|给我|替我|为我|能不能|能否|可不可以|可否|可以|能|先|再|也|那?就|那|则|然后|接着|最后|并且?|顺便|同时|直接|现在|到时候?|我想要?|我要|我?需要|我?希望|记得|务必|一定要?|(?:不要|别)忘[了记]?|hi|hello|hey|please|kindly|just|now|also|ok|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like)(?: you)? to|(?:i|we)['’]d like(?: you)? to|(?:don['’]?t|do not) forget to|remember to|make sure to|help me(?: to)?|let['’]s)[\s,，]*){0,8}`;
// "根据这份合同创建一个待办": what the to-do starts from. Without a count ("根据纪要生成待办事项") it asks for the
// to-dos a document holds, and the documents answer that.
const BASIS = String.raw`(?:(?:根据|基于|按照?|针对|关于|围绕|就|为|给)[^,，。]{1,24}?)`;

const ZH_TASK = "(?:待办(?:事项|任务)?|任务|事项|提醒(?:事项)?|备忘录?|日程|to-?do)(?![的书量数流类]|列表里)";
const ZH_COUNT = String.raw`一?\s*[个条项份则]`;
const EN_TASK = String.raw`(?:tasks?|to-?dos?|follow[-\s]?ups?(?:\s+(?:tasks?|items?|actions?|reminders?))?|reminders?)\b(?!\s+(?:lists?|models?|forces?|sets?|types?|names?|descriptions?)\b)`;
const MY_LIST = String.raw`(?:my|the|our)\s+(?:to-?dos?|tasks?|reminders?)(?:\s+lists?)?\b`;
// The part before "提醒我" is when to remind, unless it tells what someone or something else does.
const BEFORE_REMIND = String.raw`(?<it>(?:(?!(?<!开|聚|例|年|晨)会(?!议)|能|谁|哪|什么|是否|怎|如何|系统|软件|程序|不)[^,，。!！?？;；:：]){0,24}?(?<![须应否要]))`;

const RULES = [
  [CAPABILITY_IDS.taskCreate, [
    String.raw`[把将](?<it>[^。!！?？]{1,80}?)(?:加|放|添|写|记|列|存|设|转|做|变)(?:到|进|入|在|成|为|个|一个)*[^,，。]{0,4}?${ZH_TASK}(?:清单|列表)?(?:里面?|中|上|去)*`,
    String.raw`(?:${BASIS})?(?:创建|生成|新增|增加|添加|新建|建立|设置|设定|安排|登记|建|加|添|记|写|列|设|开|弄|做|来)${ZH_COUNT}(?<it>[^,，。:：]{0,24}?)${ZH_TASK}`,
    String.raw`(?:创建|生成|新增|增加|添加|新建|建立|设置|设定|安排|登记)(?<it>[^,，。:：的]{0,6}?)${ZH_TASK}`,
    String.raw`(?:建|加|添|记|写|列|设)[个新]?${ZH_TASK}`,
    String.raw`(?:添加|加|放|记|写|存)(?:到|进|入)(?:我的)?${ZH_TASK}(?:清单|列表)?(?:里面?|中|上)?`,
    String.raw`(?:记一下|记下来?|记录一下|记录下来)(?!的)`,
    String.raw`待办(?:事项)?(?:里|中|上)?\s*(?:[:：]|(?:再?加|添|记)(?:上|${ZH_COUNT})?)`,
    String.raw`${BEFORE_REMIND}提醒我(?![们方司])(?:一下|一声)?`,
    String.raw`(?:put|add|move|place|include|save|write|note|log|record|stick|get)\s+(?<it>(?:[^.?!\n]|\.(?=\d)){1,160}?)\s+(?:down\s+)?(?:on|to|in|into|onto)\s+${MY_LIST}`,
    String.raw`(?:create|add|generate|make(?! sure)|schedule|set(?:\s+up)?|open|file|write|note|jot|log|record|draft)\b(?:(?!\b(?:from|of|in|with|about|for|to|and)\b)[^.?!,:\n]){0,60}?\b${EN_TASK}`,
    String.raw`remind me\b(?!\s+(?:what|who|whom|whose|which|where|why|how)\b)`,
    String.raw`(?:new\s+)?(?:to-?do|task|reminder)\s*[:：]`,
    String.raw`i (?:need|want) (?:an?|another) (?:\w+\s+){0,2}?${EN_TASK}`,
    String.raw`(?:don['’]?t|do not) let me forget\b`,
  ]],
  [CAPABILITY_IDS.documentOrganize, [
    String.raw`[把将给对][^,，。]{0,12}?(?:文档|文件|资料)[^,，。的中里内]{0,10}?(?:整理|分类|归类|归档)`,
    String.raw`(?:按照?[^,，。]{1,8}?)?(?:整理|归类|归档)(?:一?下)?[^,，。]{0,10}?(?:文档|文件|资料|工作区)(?=\s*(?:$|[,，。;；!！?？]|按|分|成|吧|吗|好吗|行吗|可以吗))`,
    String.raw`(?:organi[sz]e|arrange|group|cluster|sort)\s+(?:(?:all|my|the|these|those|our|of)\s+){0,3}(?:\w+\s+){0,2}?(?:documents?|files?|workspace)\b`,
  ]],
  [CAPABILITY_IDS.summaryCreate, [
    String.raw`(?:${BASIS})?(?:创建|新建|保存|记录|存|生成并保存)(?!的)[^,，。]{0,20}?(?:摘要|总结|概要)(?!数据)`,
    String.raw`[把将][^,，。]{0,20}?(?:摘要|总结|概要)[^,，。]{0,6}?(?:保存|记录|存)`,
    // "总结这份文档并保存": the summary is asked for first. "存在哪些风险" keeps nothing.
    String.raw`(?:${BASIS})?(?:[把将][^,，。]{1,20}?)?(?:总结|概括|(?:写|生成|做|整理)[^,，。]{0,20}?(?:摘要|总结|概要))[^。!！?？]{0,30}?(?:[,，]\s*)?(?:(?:并且?|然后|再)\s*|(?<=[,，]\s*))(?:[把将](?:它|其|这?[个份]?(?:结果|摘要|总结|内容)))?(?:保存(?![期的])|存(?:[下起档到入进好]|一[下份]))`,
    String.raw`(?:create|save|record|store)\b[^.?!\n]{0,60}?\b(?:summary|summaries)\b`,
    String.raw`(?:summari[sz]e|(?:write|draft|make|generate|prepare|produce|give|get)\b[^.?!\n]{0,60}?\bsummar(?:y|ies))\b[^.?!\n]{0,80}?(?:,|\b(?:and|then))\s+(?:save|store|record)\s+(?:it|this|that|the (?:result|summary))\b`,
  ]],
  [CAPABILITY_IDS.externalImport, [
    String.raw`(?:导入|抓取|拉取|下载|收录|添加|加入|保存|入库)[^,，。]{0,20}?(?:外部|链接|网址|网页|https?:\/\/|www\.)`,
    String.raw`[把将][^,，。]{0,10}?(?:链接|网址|网页|(?:https?:\/\/|www\.)\S+)[^,，。]{0,10}?(?:导入|入库|抓取|下载|保存|加)`,
    String.raw`(?:import|ingest|add|fetch|download|save|index|pull)\b[^?!\n]{0,60}?(?:https?:\/\/|\b(?:www\.|urls?|links?|external|web ?pages?|websites?|web document)\b)`,
  ]],
].map(([action, bodies]) => ({
  action,
  patterns: bodies.map((body) => new RegExp(`${CLAUSE_START}${POLITE}(?:${body})`, "iu")),
}));

const ARXIV_ID = String.raw`(?<![\d.])\d{4}\.\d{4,5}(?:v\d+)?(?!\d)`;
const ARXIV_NAMED = new RegExp(String.raw`arxiv|${ARXIV_ID}`, "i");
const OTHER_LINK = /(?:https?:\/\/|www\.)(?!(?:www\.|export\.)?arxiv\.org)/i;
// "Find", "查" and "add" also look something up in the selected documents ("查一下这篇论文的 arXiv 编号") and add
// to-dos: they order an import only of arXiv papers, or of an id that ends the clause. They come first, because
// "Search arXiv for X and import the top 3" names its topic before the import.
const NAMED_ID = String.raw`arxiv\s*:?\s*${ARXIV_ID}\s*(?=$|[,，.。!！?？]|并|和|and\b|(?:in)?to\b)`;
const ARXIV_PATTERNS = [
  String.raw`(?:从|在|到|去)?\s*arxiv\s*(?:上|里|中)?\s*(?:导入|下载|抓取|拉取|收集|搜索|检索|搜|查|找)`,
  String.raw`(?:搜索|检索|搜|查|找)[^,，。]{0,4}?(?:${NAMED_ID}|arxiv\s*(?:上|里|中|论文)(?![^,，。]{0,12}(?:编号|链接|引用)))`,
  String.raw`(?:搜索|检索|搜|查|找)[^,，。]{0,24}?arxiv\s*(?:上的?|的)?[^,，。]{0,12}?(?:论文|预印本)(?![里中的内])`,
  String.raw`(?:add|get|find|search|look(?: for| up)?)\s+(?:(?!(?:tasks?|to-?dos?|reminders?|what|which|who|where|how|in|from|this|that|these|those|says?)\b)[\w/&+-]+\s+){0,6}?(?:(?:papers|preprints)\s+(?:on|from|in)\s+arxiv\b|arxiv\s+(?:papers|preprints|pdfs|for)\b|an?\s+(?:[\w-]+\s+){0,2}?arxiv\s+(?:paper|preprint)\b|${NAMED_ID})`,
  String.raw`(?:导入|下载|抓取|拉取|收集)`,
  String.raw`[把将][^,，。]{1,60}?(?:导入|下载|抓取|拉取|收集)`,
  String.raw`(?:fetch|download|import|ingest|collect|pull|grab)\b`,
  String.raw`arxiv\s+(?:papers?|preprints?|pdfs?)\b`,
  String.raw`(?:https?:\/\/)?(?:www\.|export\.)?arxiv(?:\.org\/|\s*:?\s*\d)`,
].map((body) => new RegExp(`${CLAUSE_START}${POLITE}(?:${body})`, "iu"));
// Without the word arXiv or an id: papers, not what stands in this one ("下载论文里的数据").
const PAPERS_PATTERNS = [
  String.raw`(?:导入|下载|抓取|拉取|收集|搜索|检索)(?![^,，。]{0,20}?[这该本那上述]篇?[论预])[^,，。]{0,20}?(?:论文|预印本)(?![里中的内])`,
  String.raw`(?:fetch|download|import)\s+(?:(?!this|that|the|these|those)\w+\s+){0,3}(?:papers|preprints)\b`,
].map((body) => new RegExp(`${CLAUSE_START}${POLITE}(?:${body})`, "iu"));

const SENTENCE_END = /(?<=[。!！?？\n])/;
const ASKS = /(?:[?？]|[吗呢])\s*$/;
// A question that is an order all the same: "能帮我创建待办吗？", "Hi, can you add a task?", "创建一个待办，行吗？".
const ASKS_FOR_AN_ACT = /(?:^|[,，;；:：.。]|\b(?:hi|hello|hey|and|then|but)\b|[你您]好)[\s,，]*(?:请问)?\s*(?:你|您)?\s*(?:(?:please\s+)?(?:can|could|would|will) you\b|能不能|能否|可不可以|可否|可以|能|麻烦|帮我|请(?!问)|please\b)/i;
const ENDS_ASKING_FOR_IT = /(?:好吗|行吗|可以吗|好不好|行不行|\b(?:ok(?:ay)?|please|(?:can|could|would|will) you))\s*[?？]\s*$/i;
const QUESTION_WORD = /什么|多少|哪|谁|怎么|怎样|如何|为何|是否|有没有|是不是|几(?=[个条项天份种次年月人])/;
// "提醒我周五问一下谁签字": the question word belongs to what is to be done.
const TO_FIND_OUT = /问|确认|核实|核对|检查|弄清|了解|讨论|决定|看看/;

const findOrder = (question, patterns) => {
  let offset = 0;

  for (const sentence of question.split(SENTENCE_END)) {
    for (const pattern of patterns) {
      const match = pattern.exec(sentence);

      if (match) {
        const rest = sentence.slice(match.index + match[0].length);
        // "提醒我一下付款期限是多少" asks for the term; "创建待办：确认谁签字？" is a to-do that asks.
        const named = /[:：]\s*$/.test(match[0]) || /^\s*[:：]/.test(rest);
        const said = /提醒我|记一下/.test(match[0]) ? rest : rest.split(/[,，]/)[0];
        const asks = ASKS.test(sentence) || (QUESTION_WORD.test(said) && !TO_FIND_OUT.test(said));

        const ordered = ASKS_FOR_AN_ACT.test(sentence.slice(0, match.index + match[0].length)) || ENDS_ASKING_FOR_IT.test(sentence);

        if (named || !asks || (ASKS.test(sentence) && ordered)) {
          return { it: match.groups?.it ?? "", before: question.slice(0, offset + match.index), after: question.slice(offset + match.index + match[0].length) };
        }
      }
    }

    offset += sentence.length;
  }

  return null;
};

/** The action the message orders and the texts around the order: { action, it, before, after }, or null. */
export const readActionOrder = (question) => {
  const text = String(question ?? "").replace(/[^\S\n]+/g, " ");
  const arxiv = !OTHER_LINK.test(text) && findOrder(text, ARXIV_NAMED.test(text) ? ARXIV_PATTERNS : PAPERS_PATTERNS);
  let order = null;

  for (const { action, patterns } of RULES) {
    const found = order ? null : findOrder(text, patterns);

    order ??= found && { action, ...found };
  }

  // "创建待办：导入 arXiv 2005.11401" is a to-do; "导入 arXiv 2005.11401，再创建待办" begins with the import.
  return arxiv && !(order?.action === CAPABILITY_IDS.taskCreate && order.before.length <= arxiv.before.length)
    ? { action: ARXIV_IMPORT_ACTION, ...arxiv }
    : order;
};

// An address in an address ("https://web.archive.org/web/https://…") begins no new one.
const BEFORE_LINK = /(?<![/=])(?=https?:\/\/)|(?<![/=.@\w-])(?=www\.)/i;
// An address has at most 2,000 characters.
const LINK = /^(?:https?:\/\/|www\.)[^\s<>"“”‘’，。；！？、（）`]{1,2000}/i;
// "把https://example.com/a.pdf导入工作区": text without spaces ends the address, unless the path goes on after it
// ("/2026年报告.pdf") or it is a name of its own there ("/wiki/北京").
const CJK = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]`;
const TEXT_AFTER_LINK = new RegExp(String.raw`(?<!${CJK})(?:(?<![/=])|(?=导入|抓取|拉取|下载|收录|添加|加入|加到|保存|入库|到|并|这|然后|吧))${CJK}+(?!${CJK})(?![\w%-]*(?:\.[a-z\d]{2,5}(?![a-z\d])|/)).*`, "iu");
const PUNCTUATION_AFTER_LINK = /[.,;:!?'*\](]+$/;

/** The addresses in the message, each once, without the text and the punctuation around them. */
export const readLinks = (question) => {
  const links = String(question ?? "").split(BEFORE_LINK).map((part) => {
    let link = part.match(LINK)?.[0].replace(TEXT_AFTER_LINK, "").replace(PUNCTUATION_AFTER_LINK, "") ?? "";

    while (link.endsWith(")") && link.split("(").length < link.split(")").length) {
      link = link.slice(0, -1).replace(PUNCTUATION_AFTER_LINK, "");
    }

    return /^www/i.test(link) ? `https://${link}` : link;
  });

  return [...new Set(links.filter(Boolean))];
};

const trimEdges = (text) => text.replace(/^[\s,，:：;；、。.!！?？~\-—]+|[\s,，:：;；、。.!！~\-—]+$/g, "");
// What says nothing about the to-do itself.
const FILLER = /^(?:(?:for (?:me|it|this|that)|now|please|thanks?(?: you)?|right away|asap|ok(?:ay)?|yes|sure|great|perfect|got it|hi|hello|hey|一下|一声|吧|呗|哈|啊|呀|了|吗|谢谢你?|多谢|好吗|好不好|可以吗?|行吗?|好的?|嗯|没问题|明白了?|知道了|[你您]好|新的?|相应的?|对应的?|相关的?|[一二两三四五六七八九十几\d]+\s?[个条项份])[\s,，.。!！?？]*)*$/i;
const LAST_WORDS = /(?:吧|呗|哈|啊|呀|哦|谢谢你?|多谢|好吗|好不好|可以吗|行吗|,? ?(?:please|thanks|thank you|ok(?:ay)?|(?:can|could|would|will) you))[。.!！?？~]*$/i;
const CONDITION = /^\s*(?:if|when|once|after|as soon as|如果|若|假如|要是|当|等|一旦)/i;
const EN_INTRODUCTION = /^\s*(?::|(?:to|about|that|saying|called|titled)\b)/i;
// Only after the noun: "一个待办来跟进付款", but "提醒我来宾名单", "提醒我叫张伟".
const ZH_INTRODUCTION = /^\s*[,，:：]?\s*(?:来|关于|(?:内容|标题)(?:是|为)?|叫做?|(?:是|为)(?=\s*[:：]))/;
const ENDS_WITH_NOUN = new RegExp(`${ZH_TASK}$`, "i");

/**
 * What a to-do says, in the words of the message: "周五前交报告" of "提醒我周五前交报告", "call Bob" of "Create a task to
 * call Bob". The whole message where nothing introduces it ("Create a task for John to sign"), "" when the message
 * orders a to-do and says nothing else.
 */
export const readTaskText = (question) => {
  const message = String(question ?? "").replace(/[^\S\n]+/g, " ").trim();
  const order = readActionOrder(message);

  if (!order) {
    return message;
  }

  // What is to happen first belongs to the to-do: "如果合同到期，提醒我续签".
  if (CONDITION.test(order.before.split(SENTENCE_END).at(-1)) || CONDITION.test(order.it)) {
    return message;
  }

  const ordered = message.slice(order.before.length, message.length - order.after.length);
  const isZh = /\p{Script=Han}/u.test(ordered);
  const after = order.after.replace(LAST_WORDS, "").replace(/^\s*吗\s*(?=[,，:：])/, "");
  const introduction = isZh ? (ENDS_WITH_NOUN.test(ordered) ? ZH_INTRODUCTION : /^$/) : EN_INTRODUCTION;
  const isIntroduced = /[:：]\s*$/.test(ordered) || introduction.test(after);
  const it = isZh ? trimEdges(order.it).replace(/的$/, "") : trimEdges(order.it);
  const said = trimEdges(after.replace(introduction, ""));
  // The question mark of "Can you remind me to call Bob?" is not Bob's.
  const rest = isZh || ASKS_FOR_AN_ACT.test(ordered) ? said.replace(/[?？]+$/, "") : said;

  if (!FILLER.test(it)) {
    const joint = isIntroduced || /^\s*[,，:：;；]/.test(after) ? (isZh ? "，" : ": ") : isZh ? "" : " ";

    return FILLER.test(rest) ? it : `${it}${joint}${rest}`;
  }

  if (!FILLER.test(rest)) {
    return isZh || isIntroduced ? rest : message;
  }

  // "周五交报告，提醒我一下", but not "好的，加到待办里"
  const before = trimEdges(order.before);

  return FILLER.test(before) ? "" : before;
};

const COUNT = String.raw`(?<count>\d{1,3}|[一二两三四五六七八九十]{1,3})`;
const PAPERS = String.raw`(?:papers?|preprints?|pdfs?|publications?|articles?|论文|文章|预印本)`;
const RECENT = String.raw`(?:top|first|latest|newest|recent|most recent|new|some|several|a few|(?:a )?couple|前|最新的?|最近的?|近期的?|一些|几)`;
const PAPER_COUNTS = [
  new RegExp(String.raw`(?<![\d.\-\w])${COUNT}\s*(?:of the\s+)?(?:${RECENT}\s*|arxiv\s*){0,2}(?:篇|${PAPERS})`, "iu"),
  new RegExp(String.raw`(?:\b(?:top|first)\s+|前\s*)${COUNT}(?![\d.\-\w])`, "iu"),
  /\b(?<count>an?) (?:arxiv )?(?:paper|preprint)\b/iu,
];
// What frames the topic is cut from its two ends only: "image search" and "检索增强生成" are topics.
const PAPER_COMMAND = new RegExp(String.raw`${CLAUSE_START}${POLITE}(?:(?:从|在|到|去)?\s*(?:arxiv)?\s*(?:上|里|中)?\s*(?:导入|下载|抓取|拉取|收集|搜索|检索|搜|查|找)|(?:fetch|download|import|ingest|collect|pull|grab|add|get|find|search|look)\b)`, "iu");
// One character of punctuation at a time: a repeated class inside a repeated group backtracks without end.
const BEFORE_TOPIC = new RegExp(String.raw`^(?:[\s,，:："“'‘]|(?:me|the|of|up(?: to)?|at most|from|in|on|for|about|regarding|concerning|topic(?: of|(?=\s*[:：]))|arxiv|${RECENT}|${PAPERS})(?![\p{L}\d-])|(?:关于|有关|[把将](?=\s*arxiv)|主题(?:为|是)?|上|里|中|的)|(?:${COUNT}|one|two|three|four|five|six|seven|eight|nine|ten|an?)\s*(?:篇|(?=\s(?:of the|${RECENT}|arxiv|${PAPERS})))|(?:最新的?|最近的?|近期的?|一些|几篇?|论文|文章|预印本))+`, "iu");
// Cut one at a time (trimTopicEnd): as one repeated group these overlap, and a hostile message would never end.
const AFTER_TOPIC = new RegExp(String.raw`(?:[\s,，.。!！?？;；"”'’]|(?<![\p{L}\d-])(?:from|on|in|arxiv|please|and|then|${PAPERS})|(?:的|相关|有关|方面|方向|领域|最新|最近|论文|文章|预印本|吧|谢谢|并|然后)|(?<=论文|文章|预印本)(?:导入|下载|抓取|拉取|收集)(?:进来|下来|到工作区)?|(?:[\s,，;；并后]|\band )(?:导入|下载|抓取|import|download|fetch|ingest|add)\s?(?:it|them|进来|(?:the )?(?:${RECENT}\s?)?(?:\d{1,3}|[a-z]{3,5}|[一二两三四五六七八九十]{1,3})\s?[篇个]?(?: of them)?\s?${PAPERS}?)?)$`, "iu");
const trimTopicEnd = (topic) => {
  const end = topic.search(AFTER_TOPIC);

  return end < 0 ? topic : trimTopicEnd(topic.slice(0, end));
};

/** What an arXiv import asks for: the ids it names, else the topic in the user's words ("" for none), and how many papers. */
export const readPaperRequest = (question) => {
  const message = String(question ?? "").replace(/[^\S\n]+/g, " ").trim();
  const ids = extractArxivIds(message);

  if (ids.length > 0) {
    return { count: ids.length, ids, topic: ids.join(" ") };
  }

  const numbers = normalizeEnglishNumberWords(message);
  const count = PAPER_COUNTS.map((pattern) => pattern.exec(numbers)?.groups.count).find(Boolean)
    // "两三篇": up to three.
    ?.replace(/^[一二两三四五六七八九](?=[二三四五六七八九]$)/, "") ?? null;
  // The words of a search, not a page of pasted text.
  const ordered = message.slice(readActionOrder(message)?.before.length ?? 0).slice(0, 300).replace(PAPER_COMMAND, "");

  return {
    count: /^an?$/i.test(count ?? "") ? 1 : Number(count) || (count && parseChineseIntegerWords(count)) || null,
    ids,
    topic: trimTopicEnd(ordered.replace(BEFORE_TOPIC, "")),
  };
};
