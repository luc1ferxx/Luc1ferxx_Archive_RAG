import { createStructuralClaimLabelTest, getCitationDocIds } from "./attribution.js";
import { isUncheckableClaimText, splitIntoSentences } from "./claims.js";
import {
  extractSourceRanks,
  hasNegativePolarity,
  normalizeGroupedSourceLabels,
  NUMBER_FORM_SOURCE,
  parseNumberForm,
  restoreProtectedPeriods,
  stripSourceLabels,
} from "./text.js";

// The claim check reads an answer line by line, and a list takes that apart:
// its numbers are in no document, and only the line above it says what the
// items are. This module reads such a list out as the sentences it stands for:
//
//   The baselines used are:        The baselines used are: SVM [Source 1]
//   1. SVM                    ->   The baselines used are: BERT [Source 1]
//   2. BERT [Source 1]
//
// evaluate.js asks for the reading only when the check of the answer as written
// fails, and puts it through the same check. So a reading leaves out only what
// states nothing, and a layout that could be read in two ways has none (null):
// a list inside a list, text between the items, numbers that do not count on.

// "1." "2)" "3、" "(4)" "五、" "（六）" "⑦" "h)", each counted in its own style.
const COUNTERS = "一二三四五六七八九十①②③④⑤⑥⑦⑧⑨⑩abcdefghij";
const COUNTER_SOURCE = "(?:\\d{1,2}|[一二三四五六七八九十a-j])";
const NUMBER_SOURCE = `(?:${COUNTER_SOURCE}(?:[.)](?!\\w)|．(?!\\d)|[）、])|[(（]${COUNTER_SOURCE}[)）]|[①-⑩])`;
const ITEM_PATTERN = new RegExp(
  `^(?<indent>\\s*)(?:(?<bullet>[-–—*+•·●▪◦])\\s+|(?<emphasis>\\*\\*|__)?(?<number>${NUMBER_SOURCE})(?<closing>\\*\\*|__)?)\\s*(?<text>.*)$`,
  "u"
);
const INLINE_NUMBER_PATTERN = new RegExp(
  `(?<=(?<stop>[:：;；,，、。.\\]])\\s?(?:(?:and|or|以及|和|及)\\s?)?)(?:\\*\\*|__)?(?<number>${NUMBER_SOURCE})`,
  "gu"
);
// With one of these words the number of an item is its place, which is a fact.
const RANKING_PATTERN =
  /\btop\b|\brank|\b(?:a|de)scending\b|\border of\b|\b(?:following|this|chronological) order\b|排名|排序|名次|依次|顺序|先后|前\s*[一二两三四五六七八九十\d]+\s*[名位大强]/i;

const readNumber = (number) => {
  const [counter] = /\d+|[一二三四五六七八九十①-⑩a-j]/u.exec(number);
  const index = COUNTERS.indexOf(counter);

  return index < 0
    ? { position: Number(counter), style: number.replace(counter, "1") }
    : { position: (index % 10) + 1, style: number.replace(counter, COUNTERS[index - (index % 10)]) };
};

// "1、2号楼" and "一、二线城市" are enumerations, no first item.
const goesOnCounting = (number, text) =>
  number.endsWith("、") &&
  /^(?:\d+|[一二三四五六七八九十])/.test(text) &&
  readNumber(text).position === readNumber(number).position + 1;

// "...; and" at the end of an item joins it to the next one.
const JOINT_PATTERN = /[\s;；,，、]{1,3}(?:and|or|以及|和|及|或者?|并?且)?$/i;

const getIndent = (line) => /^\s*/.exec(line)[0].length;

const readItem = (line) => {
  const { bullet, closing = "", emphasis = "", indent, number, text } =
    ITEM_PATTERN.exec(line)?.groups ?? {};

  if (indent === undefined || (number && goesOnCounting(number, text))) {
    return null;
  }

  return {
    indent: indent.length,
    // "**1. Payment** ..." keeps the emphasis of its words.
    text: (closing ? text : emphasis + text).trimEnd().replace(JOINT_PATTERN, ""),
    ...(bullet ? { style: bullet } : readNumber(number)),
  };
};

const hasLabel = (text) => extractSourceRanks(text).length > 0;
const getLabels = (text) => extractSourceRanks(text).map((rank) => `[Source ${rank}]`).join(" ");
const hasWords = (text) => /[\p{L}\p{N}]/u.test(stripSourceLabels(text));
// "[Source 1] [Source 2]", "(Source: [Source 1])"
const isOnlyLabels = (line) =>
  hasLabel(line) &&
  !hasWords(line.replace(/^[^\p{L}\p{N}[]*(?:sources?|references?|citations?|来源|出处)\s*[*_]*\s*[:：]/iu, ""));
const endsWithColon = (text) => /[:：][\s*_~`]*$/.test(stripSourceLabels(text));

/** "The baselines are: (1) SVM, (2) BERT" on lines of their own. */
const breakInlineList = (line) => {
  const own = readItem(line);
  const items = own?.position === 1 ? [{ ...own, index: 0 }] : [];

  for (const { groups, index } of line.matchAll(INLINE_NUMBER_PATTERN)) {
    const { position, style } = readNumber(groups.number);
    const last = items.at(-1);

    if (
      last
        ? style === last.style &&
          // "sites 1, 2." and "section 4.2." hold no list numbers.
          (!/[.．、]$/.test(groups.number) || /[;；。\]]/.test(groups.stop))
        : !own && position === 1 && /[:：]/.test(groups.stop)
    ) {
      items.push({ index, position, style });
    }
  }

  return items.length < 2
    ? [line]
    : [
        ...(own ? [] : [line.slice(0, items[0].index)]),
        ...items.map(({ index }, place) => line.slice(index, items[place + 1]?.index).trimEnd()),
      ];
};

/** The lines of an answer, each with the list below it, or null for a list that can be read in two ways. */
const readBlocks = (lines) => {
  const blocks = [];
  let afterBlank = false;

  for (const line of lines) {
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }

    const last = blocks.at(-1)?.items.at(-1);
    const item = readItem(line);

    if (last && isOnlyLabels(line)) {
      blocks.at(-1).labels += getLabels(line);
    } else if (item) {
      const goesOn = last
        ? !blocks.at(-1).labels &&
          item.style === last.style &&
          Math.abs(item.indent - last.indent) < 2 &&
          (!item.position || item.position === last.position + 1)
        : !(item.position > 1);

      // An item without words, or one that opens a list of its own.
      if (!goesOn || !hasWords(item.text) || endsWithColon(item.text)) {
        return null;
      }

      if (blocks.length === 0) {
        blocks.push({ items: [], labels: "", text: "" });
      }

      blocks.at(-1).items.push(item);
    } else if (last && (getIndent(line) > 1 || !(afterBlank || endsWithColon(line)))) {
      return null;
    } else {
      blocks.push({ items: [], labels: "", text: line.trim() });
    }

    afterBlank = false;
  }

  // One number alone counts nothing.
  return blocks.some(({ items }) => items.length === 1 && items[0].position) ? null : blocks;
};

// Words that only point at the source: "According to the contract, ...", "The
// policy states that ...", "根据合同第八条，...", "合同约定：...". The clause they
// name is kept.
const KIND_SOURCE = "contract|agreement|policy|handbook|manual|report|paper";
const CHINESE_KIND_SOURCE = "合同|协议|政策|手册|报告|论文";
const KIND_PATTERNS = [
  /contract|agreement|合同|协议/i,
  /policy|handbook|manual|政策|手册|制度/i,
  /report|audit|paper|报告|审计|论文|纪要/i,
];
// With two documents cited, "The documents state that ..." says it of both.
const DOCUMENT_PATTERN = new RegExp(`《|文档|文件|原文|文中|\\b(?:documents?|text)\\b|${KIND_SOURCE}|${CHINESE_KIND_SOURCE}`, "i");
const TEXT_SOURCE = `(?:the|this|these) (?:(?:provided|cited|given|retrieved|uploaded) )?(?:(?:(?:${KIND_SOURCE}) )?documents?|sources?|texts?|evidence|excerpts?|passages?|files?|context|information|${KIND_SOURCE})`;
// "按照来源，数据分为……": without "该" or "提供的" such a word may be a criterion.
const CHINESE_TEXT_SOURCE = `(?:(?:该|本|此|这份|上述)?(?:《[^》]{1,60}》|文档|文件|资料|原文|上下文|${CHINESE_KIND_SOURCE})|(?:该|本|此|这份|上述|(?<=的))(?:材料|文本|来源|信息|内容))[中里]?`;
const CLAUSE_SOURCE = "(第[\\d零〇一二两三四五六七八九十百]+[章节条款项])?";
const SENTENCE_START_SOURCE = "(?<=^|[.!?。！？;；\\]]\\s*)";
const POINTER_PATTERNS = [
  `${SENTENCE_START_SOURCE}(?:according to|(?:as )?per|as (?:stated|specified|described|mentioned|noted|set out) in|based on|under|in) ${TEXT_SOURCE}(?: provided)? ?, ?()`,
  `${SENTENCE_START_SOURCE}${TEXT_SOURCE} (?:states?|says?|specif(?:y|ies)|mentions?|notes?|indicates?) that ()`,
  `${SENTENCE_START_SOURCE}(?:根据|按照|依照|依据|在)(?:[所您你]?(?:提供|给出|上传|检索到)的)?${CHINESE_TEXT_SOURCE}${CLAUSE_SOURCE}[中里]?的?(?:相关)?(?:约定|规定|内容|条款|记载|说明|显示)? ?[，,：:] ?`,
  `${SENTENCE_START_SOURCE}${CHINESE_TEXT_SOURCE}${CLAUSE_SOURCE}(?:明确)?(?:约定|规定|载明|写明|指出|提到|说明|显示|表明) ?[，,：:] ?`,
].map((source) => new RegExp(source, "giu"));

// "The main terms of the contract are:", "合同的主要条款如下：". A line of such
// words alone only says that a list follows; any other word says something
// about the items: "The baselines used are:", "The policy covers:".
const LIST_FOLLOWS_PATTERN = new RegExp(
  `^(?:[\\s,，:：'’]|\\b(?:here|there|below|what|an?|the|this|these|its|main|key|major|important|relevant|terms?|points?|details?|provisions?|clauses?|findings?|information|summary|answer|following|as|follows?|is|are|s|of|in|from|states?|says?|specif(?:y|ies)|sets? out|lists?|contains?|includes?|provides?|documents?|text|${KIND_SOURCE})\\b|《[^》]{1,60}》|该|本|此|这份|的|了|主要|关键|重要|核心|具体|相关|条款|内容|要点|信息|规定|约定|说明|答案|回答|总结|概括|归纳|综上|所述|如下|以下|下列|几?[点项条个]|方面|是|为|有|包括|包含|指出|提到|文档|文件|原文|文中|中|${CHINESE_KIND_SOURCE})+$`,
  "iu"
);
// "The three main terms are:" and "以下三点：" only count the items below,
// "within the following two weeks:" and "以下3个月内：" do not.
const COUNT_PATTERN = new RegExp(
  `(?<=\\b(?:following|these) )${NUMBER_FORM_SOURCE}(?!\\w| (?:\\w+ )?(?:hours?|days?|nights?|weeks?|months?|quarters?|semesters?|years?|periods?|cycles?|percent|times)\\b| ?%)|(?<=以下|下列)${NUMBER_FORM_SOURCE}(?=[点项条种类]|个(?!月|工作日|自然日|小时|星期|季度)|方面|部分)|(?<!\\w)${NUMBER_FORM_SOURCE}(?= (?:main|key|major|important|relevant)\\b|[个点项条]?(?:主要|关键|重要|核心))`,
  "gi"
);
// Such a line belongs to the list below it, whether it ends in a colon or not.
const ANNOUNCING_PATTERN = /\b(?:following|these|below)\b|以下|下列|如下|这些/i;

// "The buyer pays within 45 days" says the same with or without the line above
// it. "60 days payment term", "Use of subcontractors" and "Damage that is caused
// by misuse" do not, and a verb that is also a noun or a participle proves
// nothing.
const VERB_SOURCE =
  "is|are|was|were|has|have|had|may|must|can(?:not|['’]t)?|will|shall|should|does|do|did|(?<!\\bto )(?:receives?|appl(?:y|ies)|requires?|includes?|provides?|contains?|allows?|prohibits?|specif(?:y|ies)|delivers?|expires?|exists?)|pays|bears|lasts|keeps|gives|gets";
const SENTENCE_PATTERN = new RegExp(
  `^(?:(?:the|an?|this|these|its|each|any|all|no)\\s+)?[\\p{L}\\p{N}]\\S*\\s(?:.*\\s)?(?:${VERB_SOURCE})\\b`,
  "iu"
);
const SUBORDINATE_PATTERN = /\b(?:that|which|who|whose|where|when|if|unless|while|because|what|how|whether)\b.*$/i;
const CHINESE_VERB_SOURCE =
  "(?:应(?=当|在|于|按|向|支付|承担|提前|及时|赔偿)|必须|须(?!知)|不得|可以|可(?=提前|随时|向|要求|解除)|不能|承担|负责|支付|提供|享有|有权|无权|属于|禁止|允许|需要|需(?=在|经|提前)|是(?!否)|为(?=[\\d一二三四五六七八九十每]))(?!的)";
const CHINESE_SENTENCE_PATTERN = new RegExp(`^.{2,}${CHINESE_VERB_SOURCE}`, "u");
const CHINESE_NAME_PATTERN = /(?:条款|义务|责任|费用|期限|方式|条件|标准|要求|权利|情形)[。！？]?$/;
const isSentence = (text) => {
  const words = stripSourceLabels(text).replace(/[*_`]/g, "").trim();

  return (
    SENTENCE_PATTERN.test(words.replace(SUBORDINATE_PATTERN, "")) ||
    (CHINESE_SENTENCE_PATTERN.test(words) && !CHINESE_NAME_PATTERN.test(words))
  );
};
// "These models serve as a comparison" speaks of the list above it.
const CLOSING_PATTERN = /^(?:(?:these|this|they|it)\b|这些|以上|上述)/i;
// "The warranty does not apply if:" goes on in its items, "Not covered:" does not.
const OPEN_PATTERN =
  /(?:\b(?:if|when|where|that|unless|because|to|by|cannot|can['’]t|(?:may|must|shall|should|will|do|does|did|can) not)|情形|情况|条件|如果|若|当|时)[\s,，:：]*$/i;
// The check reads one "not" for a whole claim, so the one above a list would
// cover "Battery defects are covered."
const hidesTheOpposite = (opener, text) =>
  hasNegativePolarity(opener) &&
  !OPEN_PATTERN.test(opener) &&
  isSentence(text) &&
  !hasNegativePolarity(text);

// A long line above hundreds of items would be checked once for each of them.
const LONGEST_READING = 100_000;

/**
 * The answer with its lists read out as sentences, or null when that changes
 * nothing or cannot be done for certain. `shareLabels`: a source given once for
 * a whole list, beside the line above it, on its last item, on a line below it
 * or in the next paragraph, is the source of every item. `keepPointers`: leave
 * "According to the contract, ..." in, for a reader that knows such words.
 */
export const readListsOut = ({
  answerText = "",
  citations = [],
  keepPointers = false,
  shareLabels = false,
} = {}) => {
  const text = normalizeGroupedSourceLabels(answerText).replace(/(?<=\S)[^\S\n]+/g, " ");
  const lines = text.split("\n");
  const blocks = readBlocks(lines.flatMap(breakInlineList));

  if (!blocks || (RANKING_PATTERN.test(text) && blocks.some(({ items }) => items[0]?.position))) {
    return null;
  }

  const isHeading = createStructuralClaimLabelTest(citations);
  const name = String(citations[0]?.fileName ?? "").replace(/\.\w+$/, "");
  // "The contract" is the cited document when that is the only one, unless its
  // name says that it is a report.
  const isTheDocument = (words) => {
    const title = /《([^》]+)》/.exec(words)?.[1];
    const kind = KIND_PATTERNS.find((pattern) => pattern.test(words));

    return (
      getCitationDocIds(citations).size === 1 &&
      (title
        ? name === title
        : !kind || kind.test(name) || !KIND_PATTERNS.some((pattern) => pattern.test(name)))
    );
  };
  const readWords = (value) =>
    keepPointers
      ? value
      : POINTER_PATTERNS.reduce(
          (rest, pattern) =>
            rest.replace(pattern, (pointer, clause) =>
              isTheDocument(pointer) ? (clause ? `${clause} ` : "") : pointer
            ),
          value
        );
  const readSentences = (value) =>
    splitIntoSentences(value).map((sentence) => sentence.trim()).filter(Boolean);
  let hasOpener = false;

  /** The lines of a block read out, or null when they can be read in two ways. */
  const readBlock = ({ items, labels, text: written }, index) => {
    const words = readWords(written);
    const sentences = readSentences(words);

    if (items.length === 0) {
      // What does it open? And "Fire damage" below a list may be a further item of it.
      return (endsWithColon(words) && !isHeading(words)) ||
        (hasOpener && !sentences.every((it) => isSentence(it) || CLOSING_PATTERN.test(it)))
        ? null
        : [words];
    }

    const texts = items.map((item) => readWords(item.text));
    const areSentences = texts.every((value) => readSentences(value).every(isSentence));
    // "Yes." and "They are:" say nothing by themselves.
    const statements = sentences.filter((sentence) => !isUncheckableClaimText(sentence));
    const line = statements.pop() ?? "";
    // Names need the line above them, "The policy has two exclusions." as well.
    const isOpener =
      Boolean(line) &&
      !isHeading(words) &&
      (endsWithColon(words) || ANNOUNCING_PATTERN.test(line) || !isSentence(line) || !areSentences);
    const opener = `${stripSourceLabels(line)
      .replace(/^#+\s*|\*\*|__|`/g, "")
      .replace(/[\s.。:：]+$/, "")
      .replace(COUNT_PATTERN, (form) => (parseNumberForm(form) === items.length ? "" : form))
      .replace(/ {2,}/g, " ")}:`;
    const onlyAnnounces =
      LIST_FOLLOWS_PATTERN.test(opener) &&
      (!DOCUMENT_PATTERN.test(opener) || isTheDocument(opener));
    const needsOpener = (sentence, place) =>
      isOpener && !(isSentence(sentence) && (onlyAnnounces || place > 0));
    const isUncertain = isOpener
      ? // Below an opener "Yes" is no fact.
        texts.some(
          (value) =>
            isUncheckableClaimText(value) ||
            readSentences(value).some(
              (sentence, place) => needsOpener(sentence, place) && hidesTheOpposite(opener, sentence)
            )
        ) ||
        // "Two fees are not refunded. The fees are:" says it before the opener.
        (statements.length > 0 &&
          (!areSentences || statements.some((sentence) => ANNOUNCING_PATTERN.test(sentence))))
      : // Without one a name is only that: of a section, or of a further item of the list before.
        texts.some((value) => isHeading(value)) || (hasOpener && !areSentences);

    if (isUncertain) {
      return null;
    }

    hasOpener ||= isOpener;

    const openerLabels = shareLabels && isOpener ? getLabels(line) : "";
    const next = blocks[index + 1];
    const sharedLabels =
      openerLabels ||
      labels ||
      (texts.slice(0, -1).some(hasLabel)
        ? ""
        : getLabels(texts.at(-1)) || (next?.items.length === 0 ? getLabels(next.text) : ""));
    const read = texts.map((value) => {
      const reading = isOpener
        ? readSentences(value)
            .map((sentence, place) =>
              needsOpener(sentence, place)
                ? [opener, openerLabels, sentence].filter(Boolean).join(" ")
                : sentence
            )
            .join("; ")
        : value;

      return shareLabels && !hasLabel(reading) ? `${reading} ${sharedLabels}`.trimEnd() : reading;
    });
    const above = isOpener ? sentences.filter((sentence) => sentence !== line).join("; ") : words;
    // A sentence above the items without a source of its own has that of the first item.
    const joinsFirst = above && !isHeading(words) && !hasLabel(above);
    // As it is written, so that a verdict of the judge on an item serves for both texts.
    const mark = items[0].position ? "" : "- ";

    return [
      joinsFirst ? "" : above,
      `${mark}${joinsFirst ? `${above}; ` : ""}${read[0]}`,
      ...read.slice(1).map((it) => mark + it),
    ].filter(Boolean);
  };

  const read = blocks.map(readBlock);
  const reading = read.flat().join("\n");
  const asWritten = lines.map((line) => line.trim()).filter(Boolean).join("\n");

  return !read.includes(null) && reading !== asWritten && reading.length < LONGEST_READING
    ? restoreProtectedPeriods(reading)
    : null;
};
