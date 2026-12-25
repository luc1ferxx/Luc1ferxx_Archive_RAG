import {
  createStructuralClaimLabelTest,
  getCitationDocIds,
  isStructuralSectionHeading,
} from "./attribution.js";
import {
  getClaimAnchors,
  hasClaimPredicate,
  isUncheckableClaimText,
  splitIntoSentences,
} from "./claims.js";
import {
  extractSourceRanks,
  normalizeGroupedSourceLabels,
  NUMBER_FORM_SOURCE,
  parseNumberForm,
  restoreProtectedPeriods,
  stripSourceLabels,
} from "./text.js";

// What an answer says when its lists are read out. "The baselines used are:
// 1. SVM 2. BERT [Source 1]" is the two sentences "The baselines used are: SVM
// [Source 1]" and "The baselines used are: BERT [Source 1]". The claim check
// reads an answer line by line, so as written the list numbers are numbers that
// no document has and the first line is a claim without a source.
//
// evaluate.js checks an answer as it is written first and this reading only
// when that fails, with the same check. So a reading may only leave out what
// states nothing, and gives up (null) on a layout it does not know for sure.

// "1." "2)" "3、" "(4)" "五、" "（六）" "⑦" "h)", each counted in its own style.
const COUNTERS = "一二三四五六七八九十①②③④⑤⑥⑦⑧⑨⑩abcdefghij";
const COUNTER_SOURCE = "(?:\\d{1,2}|[一二三四五六七八九十a-j])";
const NUMBER_SOURCE = `(?:${COUNTER_SOURCE}(?:[.)](?!\\w)|．(?!\\d)|[）、])|[(（]${COUNTER_SOURCE}[)）]|[①-⑩])`;
const ITEM_PATTERN = new RegExp(
  `^(?<indent>\\s*)(?:(?<bullet>[-–—*+•·●▪◦])\\s+|(?<emphasis>\\*\\*|__)?(?<number>${NUMBER_SOURCE})(?<closing>\\*\\*|__)?)\\s*(?<text>.*)$`,
  "u"
);
const INLINE_NUMBER_PATTERN = new RegExp(
  `(?<=(?<stop>[:：;；,，、。.!！?？\\]])\\s?(?:(?:and|or|以及|和|及)\\s?)?)(?:\\*\\*|__)?(?<number>${NUMBER_SOURCE})`,
  "gu"
);
// Under these words the number of an item is its place, which is a fact.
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
    children: [],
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

/** "The baselines are: (1) SVM; (2) BERT" on lines of their own. */
const breakInlineList = (line, nextLine = "") => {
  const own = readItem(line);
  const marks = [...line.matchAll(INLINE_NUMBER_PATTERN)].map(({ groups, index }) => ({
    ...readNumber(groups.number),
    index,
    isAfterColon: /[:：]/.test(groups.stop),
  }));

  // A number has two digits, so no list has more of them.
  if (marks.length > 99) {
    return [line];
  }

  const follows = (mark, previous) =>
    mark?.style === previous.style && mark.position === previous.position + 1;
  // The list this line is an item of goes on, or one opens after a colon.
  const list = [{ ...own, index: 0 }, ...marks.filter((mark) => mark.isAfterColon && mark.position === 1)]
    .map((first) =>
      marks.reduce((run, mark) => (mark.index > first.index && follows(mark, run.at(-1)) ? [...run, mark] : run), [first])
    )
    .find((run) => run.length > 1 || (run[0].index > 0 && follows(readItem(nextLine), run[0])));

  if (!list) {
    return [line];
  }

  const opener = line.slice(0, list[0].index);
  const indent = " ".repeat(getIndent(line) + (own && opener ? 4 : 0));

  return [
    ...(opener ? [opener] : []),
    ...list.flatMap(({ index }, place) => breakInlineList(indent + line.slice(index, list[place + 1]?.index).trim())),
  ];
};

// An answer made of "1." lines, or of lines with a colon, would nest without end.
const DEEPEST_LIST = 9;

/** The paragraphs of an answer, with the items of a list below the line that opens it. */
const readOutline = (lines, isHeading) => {
  const paragraphs = [];
  // From the paragraph down to the item that was read last.
  let path = [];
  let afterBlank = false;
  const startParagraph = (text) => {
    path = [{ children: [], indent: -1, text }];
    paragraphs.push(path[0]);
  };

  for (const line of lines) {
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }

    const text = isOnlyLabels(line) ? getLabels(line) : line.trim();
    const item = isOnlyLabels(line) ? null : readItem(line);
    const last = path.at(-1);

    if (item) {
      const sibling = path.findLastIndex(
        (node) =>
          node.style === item.style &&
          Math.abs(node.indent - item.indent) < 2 &&
          (!item.position || node.position === item.position - 1)
      );

      if (path[0]?.labels || path.length > DEEPEST_LIST) {
        return null;
      }

      if (sibling > 0) {
        path = path.slice(0, sibling);
      } else if (item.position > 1) {
        return null;
      } else if (path.length < 2) {
        if (!last || isHeading(last.text)) {
          startParagraph("");
        }
      }

      path.at(-1).children.push(item);
      path.push(item);
    } else if (
      path.length > 1 &&
      (!afterBlank || getIndent(line) > 1) &&
      // "**purchase.pdf**" ends the list below "**lease.pdf**".
      (path[0].text || !isHeading(text))
    ) {
      // Right below an item, or indented like one, it is still that item.
      last.text += ` ${text}`;
    } else if (last && isOnlyLabels(line)) {
      // The sources of the whole list, which ends here.
      path[0].labels = `${path[0].labels ?? ""}${text}`;
      path.length = 1;
    } else {
      startParagraph(text);
    }

    afterBlank = false;
  }

  return paragraphs;
};

// Words that only point at the source: "According to the contract, ...", "The
// policy states that ...", "根据合同第八条，...", "合同约定：...". The clause they
// name is kept. A kind of document says which one is meant, unless the answer
// has one document only.
const KIND_SOURCE = "contract|agreement|policy|handbook|manual|report|paper";
const CHINESE_KIND_SOURCE = "合同|协议|政策|手册|报告|论文";
const KIND_PATTERN = new RegExp(`\\b(?:${KIND_SOURCE})\\b|${CHINESE_KIND_SOURCE}`, "i");
const NOUN_SOURCE = `(?:(?:(?:${KIND_SOURCE}) )?documents?|sources?|texts?|evidence|excerpts?|passages?|files?|context|information|${KIND_SOURCE})`;
const TEXT_SOURCE = `(?:the|this|these) (?:(?:provided|cited|given|retrieved|uploaded) )?${NOUN_SOURCE}`;
const CHINESE_NOUN_SOURCE = `(?:该|本|此|这份|上述)?(?:《[^》]{1,60}》|文档|文件|材料|资料|原文|文本|来源|上下文|信息|内容|${CHINESE_KIND_SOURCE})[中里]?`;
const CLAUSE_SOURCE = "(第[\\d零〇一二两三四五六七八九十百]+[章节条款项])?";
const SENTENCE_START_SOURCE = "(?<=^|[.!?。！？;；\\]]\\s*)";
const POINTER_PATTERNS = [
  `${SENTENCE_START_SOURCE}(?:according to|(?:as )?per|as (?:stated|specified|described|mentioned|noted|set out) in|based on|under|in) ${TEXT_SOURCE}(?: provided)? ?, ?()`,
  `${SENTENCE_START_SOURCE}${TEXT_SOURCE} (?:states?|says?|specif(?:y|ies)|mentions?|notes?|indicates?) that ()`,
  `${SENTENCE_START_SOURCE}(?:根据|按照|依照|依据|在)(?:[所您你]?(?:提供|给出|上传|检索到)的)?${CHINESE_NOUN_SOURCE}${CLAUSE_SOURCE}[中里]?的?(?:相关)?(?:约定|规定|内容|条款|记载|说明|显示)? ?[，,：:] ?`,
  `${SENTENCE_START_SOURCE}${CHINESE_NOUN_SOURCE}${CLAUSE_SOURCE}(?:明确)?(?:约定|规定|载明|写明|指出|提到|说明|显示|表明) ?[，,：:] ?`,
].map((source) => new RegExp(source, "giu"));

const dropPointers = (text, isTheDocument) =>
  POINTER_PATTERNS.reduce(
    (rest, pattern) =>
      rest.replace(pattern, (pointer, clause) =>
        isTheDocument(pointer) ? `${clause ? `${clause} ` : ""}` : pointer
      ),
    text
  );

// The forms of a line that only says that a list follows: "The main terms of the
// contract are:", "The policy states the following:", "合同的主要条款如下：",
// "文中提到以下几点：". A line of any other form says something about the items:
// "The baselines used are:", "The contract excludes:", "主要材料包括：".
const TERMS_SOURCE = `(?:following )?(?:${NUMBER_FORM_SOURCE} )?(?:(?:main|key|major|important|relevant|specific|principal) )*(?:(?:${KIND_SOURCE}) )?(?:terms?|points?|details?|provisions?|clauses?|findings?|information)`;
const CHINESE_TEXT_SOURCE = `(?:该|本|此|这份|上述|各)?(?:《[^》]{1,60}》|文档|文件|原文|文本|来源|文|${CHINESE_KIND_SOURCE})[中里]?`;
const CHINESE_TERMS_SOURCE = `(?:以下|下列)?(?:(?:${NUMBER_FORM_SOURCE}|几)[点项条]|(?:(?:${NUMBER_FORM_SOURCE}|几)[个点项条种类大])?(?:(?:具体|主要|关键|重要|核心|基本|相关)的?)*(?:条款|内容|要点|信息|方面|规定|约定))`;
const LIST_FOLLOWS_PATTERN = new RegExp(
  `^(?:(?:in summary|overall) ?,? ?|综上(?:所述)?[，,]?)?(?:${[
    `(?:(?:here(?:['’]s| (?:is|are))|(?:below|these|there|the following) (?:is|are)) )?(?:(?:a )?summary(?: of ${TEXT_SOURCE})?|(?:(?:a )?summary of )?(?:${TEXT_SOURCE}['’]s |(?:the|its|some) )?${TERMS_SOURCE}(?: (?:of|in|from|under) ${TEXT_SOURCE})?)(?: (?:is|are|includes?))?(?: (?:as follows|the following|below))?`,
    `${TEXT_SOURCE} (?:states?|says?|specif(?:y|ies)|lists?|mentions?|describes?|outlines?|covers?|sets? out)(?: (?:that|as follows|the following|(?:(?:the|these) )?${TERMS_SOURCE}))?`,
    `${TEXT_SOURCE} (?:provides?|contains?|includes?) (?:(?:the|these) )?${TERMS_SOURCE}`,
    "answer|as follows|the following",
    `(?:以下[是为])?(?:${CHINESE_TEXT_SOURCE}的?|其)?${CHINESE_TERMS_SOURCE}(?:分别)?(?:[是为有]|包括|包含)?(?:如下|${CHINESE_TERMS_SOURCE})?`,
    `(?:${CHINESE_TEXT_SOURCE})?(?:主要|明确)?(?:约定|规定|指出|提到|说明|列明|载明|写明)了?(?:如下|以下|${CHINESE_TERMS_SOURCE})?`,
    `(?:${CHINESE_TEXT_SOURCE})?(?:主要)?(?:包括|包含|有)了?${CHINESE_TERMS_SOURCE}`,
    "(?:答案|回答|总结|概括|归纳|具体)(?:如下|是)?|如下",
  ].join("|")})? ?[:：]?$`,
  "iu"
);
const NUMBER_FORM_PATTERN = new RegExp(`(?<!\\w)${NUMBER_FORM_SOURCE}(?!\\w)`, "gi");
// A long line above hundreds of items would be checked once for each of them.
const LONGEST_READING = 100_000;
const ANNOUNCING_PATTERN = /\b(?:following|these|below)\b|以下|下列|如下|这些/i;
// "Non-compete." is no sentence, "The supplier delivers the goods." is one.
const SENTENCE_PATTERN = /(?:(?:\S+\s+){3}|\p{Script=Han}.{5}).*[.!?。！？]$/u;
// The counterpart of CLAIM_PREDICATE_PATTERN: "买方承担运费", not "保密条款".
const CHINESE_PREDICATE_PATTERN = /^(?=.{6}).*(?:应当|必须|不得|可以|不能|承担|负责|支付|提供|享有|有权|无权|属于|禁止|允许|需要)/u;
const hasPredicate = (words) => hasClaimPredicate(words) || CHINESE_PREDICATE_PATTERN.test(stripSourceLabels(words));

const hasNumbers = (nodes) => nodes.some(({ children, position }) => position || hasNumbers(children));

/**
 * The answer with every list read out as sentences, or null when it has none,
 * when that changes nothing, or when the layout has no certain reading.
 * `shareLabels`: a source given once for a whole list, beside the line that
 * opens it, below it or on its last item, is the source of every item.
 */
export const readListsOut = ({ answerText = "", citations = [], shareLabels = false } = {}) => {
  const text = normalizeGroupedSourceLabels(answerText).replace(/(?<=\S)[^\S\n]+/g, " ");
  const lines = text.split("\n");
  const isHeading = createStructuralClaimLabelTest(citations);
  const paragraphs = readOutline(
    lines.flatMap((line, index) => breakInlineList(line, lines[index + 1])),
    isHeading
  );

  if (!paragraphs || (RANKING_PATTERN.test(text) && hasNumbers(paragraphs))) {
    return null;
  }

  let certain = true;
  const isTheDocument = (words) => {
    const title = /《([^》]+)》/.exec(words)?.[1];

    return title || KIND_PATTERN.test(words)
      ? getCitationDocIds(citations).size === 1 && (!title || String(citations[0]?.fileName).includes(title))
      : true;
  };
  const readWords = (value) => dropPointers(value, isTheDocument);
  const readOpener = (value, count, isSentence = false) => ({
    count,
    isSentence,
    labels: shareLabels && !isSentence ? getLabels(value) : "",
    words: `${stripSourceLabels(value).replace(/^#+\s*|\*\*|__|`/g, "").replace(/[\s.。:：]+$/, "")}:`,
  });
  const onlySaysThatAListFollows = ({ count, words }) =>
    LIST_FOLLOWS_PATTERN.test(words) &&
    isTheDocument(words) &&
    // "The two main terms are:" counts the items.
    (words.match(NUMBER_FORM_PATTERN) ?? []).every((form) => parseNumberForm(form) === count);
  // "Non-compete" under "The contract contains the following clauses:" states
  // nothing without that line, "The buyer pays within 45 days" does.
  const isStatement = (words) =>
    !isHeading(words) &&
    (hasPredicate(words) ||
      getClaimAnchors(stripSourceLabels(words)).length > 0 ||
      SENTENCE_PATTERN.test(stripSourceLabels(words)));
  const say = (openers, words, isLabelled) => {
    const kept = openers.filter(
      (opener) => !(isStatement(words) && (opener.isSentence || onlySaysThatAListFollows(opener)))
    );

    return [
      ...kept.map((opener) => opener.words),
      // A line that says nothing has a source for the items without one only.
      ...(isLabelled ? kept : openers).map((opener) => opener.labels),
      words,
    ]
      .filter(Boolean)
      .join(" ");
  };
  // "delays; defects" below "The supplier is not liable for:" are two things
  // it is not liable for.
  const sayAll = (openers, words, sentences) =>
    openers.length === 0
      ? sentences.join("; ")
      : sentences
          .map((sentence, index) =>
            say(index > 0 && hasPredicate(sentence) ? [] : openers, sentence, hasLabel(words))
          )
          .join("; ");
  const addLabels = (sentences, labels) =>
    shareLabels && labels
      ? sentences.map((sentence) => (hasLabel(sentence) ? sentence : `${sentence} ${labels}`))
      : sentences;
  const readOut = ({ children, position, style, text: written }, openers) => {
    const words = readWords(written);

    // "Differences:" above a list stays a heading, and so does the name of a
    // document on a line of its own. A bullet keeps it inside its section.
    if (style ? children.length > 0 && isStructuralSectionHeading(words) : isHeading(words)) {
      return [style ? `- ${words}` : words, ...children.flatMap((child) => readOut(child, openers))];
    }

    const sentences = splitIntoSentences(words).filter((sentence) => sentence.trim());

    if (children.length === 0) {
      // A line that opens nothing, and an item that is a name, a verdict or empty.
      certain &&= !(
        endsWithColon(words) ||
        (style && !hasWords(words)) ||
        (openers.length > 0 && isUncheckableClaimText(words)) ||
        (openers.length === 0 && position && isHeading(words))
      );

      return [openers.length > 0 ? sayAll(openers, words, sentences) : words];
    }

    const opener = sentences.at(-1) ?? "";
    // "Yes." and "The buyer pays within 45 days. [Source 1]" above a list are
    // sentences of their own.
    const isSentence =
      /[.!?。！？]$/.test(stripSourceLabels(opener).trim()) &&
      (isUncheckableClaimText(opener) ||
        (hasLabel(opener) && !ANNOUNCING_PATTERN.test(opener)));

    if (!isSentence) {
      sentences.pop();
    }

    // One number alone counts nothing, unless a line announces its list.
    certain &&= !(children[0].position && children.length === 1 && !endsWithColon(opener));

    const items = children.flatMap((child) =>
      readOut(child, [...openers, ...(hasWords(opener) ? [readOpener(opener, children.length, isSentence)] : [])])
    );
    const read = items.slice(0, -1).some(hasLabel) ? items : addLabels(items, getLabels(items.at(-1)));

    if (sentences.length === 0) {
      return read;
    }

    const before = sayAll(openers, words, sentences);

    // A sentence beside the opener shares its line, and so the source there.
    return isSentence ? [before, ...read] : [`${before}; ${read[0]}`, ...read.slice(1)];
  };

  // A line with a colon and no list right below it, "Here is a summary of the
  // documents:" above "**lease.pdf**", opens all that follows.
  const announced = [];
  let opensNothing = false;
  const reading = paragraphs
    .flatMap((paragraph, index) => {
      if (!certain) {
        return [];
      }

      if (
        paragraph.children.length === 0 &&
        endsWithColon(paragraph.text) &&
        !hasLabel(paragraph.text) &&
        !isHeading(paragraph.text)
      ) {
        certain &&= announced.push(readOpener(readWords(paragraph.text), 0)) <= DEEPEST_LIST;
        opensNothing = true;
        return [];
      }

      const next = paragraphs[index + 1];
      const sentences = addLabels(readOut(paragraph, announced), paragraph.labels);

      opensNothing &&= isHeading(paragraph.text);

      // "... These are the baselines of the paper. [Source 1]"
      return paragraph.children.length > 0 && next?.children.length === 0 && !sentences.some(hasLabel)
        ? addLabels(sentences, getLabels(next.text))
        : sentences;
    })
    .join("\n");
  const getLines = (value) => value.replace(/[^\S\n]+/g, "").replace(/\n+/g, "\n").trim();

  return certain && !opensNothing && reading.length < LONGEST_READING && getLines(reading) !== getLines(text)
    ? restoreProtectedPeriods(reading)
    : null;
};
