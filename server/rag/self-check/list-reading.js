import { createStructuralClaimLabelTest } from "./attribution.js";
import { isUncheckableClaimText, splitIntoSentences } from "./claims.js";
import {
  extractSourceRanks,
  hasNegativePolarity,
  normalizeGroupedSourceLabels,
  restoreProtectedPeriods,
  stripClaimLeadLabel,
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
// fails, and puts it through the same check. A reading leaves out the numbers
// of the items and nothing else, however little a word seems to say: "two",
// "main" and "according to the contract" can all be what is wrong. A layout
// that could be read in two ways has none (null): a list inside a list, text
// between the items, numbers that do not count on.

// "1." "2)" "3、" "(4)" "五、" "（六）" "⑦" "h)", each counted in its own style.
const COUNTERS = "一二三四五六七八九十①②③④⑤⑥⑦⑧⑨⑩abcdefghij";
const COUNTER_SOURCE = "(?:\\d{1,2}|[一二三四五六七八九十a-j])";
const NUMBER_SOURCE = `(?:${COUNTER_SOURCE}(?:[.)](?!\\w)|．(?!\\d)|[）、])|[(（]${COUNTER_SOURCE}[)）]|[①-⑩])`;
const ITEM_PATTERN = new RegExp(
  `^(?<indent>\\s*)(?:(?<bullet>[-–—*+•·●▪◦])\\s+|(?<emphasis>\\*\\*|__)?(?<number>${NUMBER_SOURCE})(?<closing>\\*\\*|__)?)\\s*(?<text>.*)$`,
  "u"
);
const INLINE_NUMBER_PATTERN = new RegExp(
  `(?<=(?<stop>[:：;；,，、。.\\]]|\\s(?:and|or)|以及|[和及或])\\s?(?:(?:and|or|以及|[和及或])\\s?)?)(?:\\*\\*|__)?(?<number>${NUMBER_SOURCE})`,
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
const hasInnerSemicolon = (item) => /[;；]/.test(item.trimEnd().replace(JOINT_PATTERN, ""));

const getIndent = (line) => /^\s*/.exec(line)[0].length;

const readItem = (line) => {
  const { bullet, closing = "", emphasis = "", indent, number, text } =
    ITEM_PATTERN.exec(line)?.groups ?? {};

  if (indent === undefined || (number && goesOnCounting(number, text))) {
    return null;
  }

  const [joint] = JOINT_PATTERN.exec(text.trimEnd()) ?? [""];

  return {
    indent: indent.length,
    joint,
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

  const parts = items.map(({ index }, place) => {
    const part = line.slice(index, items[place + 1]?.index).trimEnd();

    // "屏幕和（2）铰链", but no "和" of its own in an item that ends in "总和".
    return items[place + 1] ? part.replace(/(?<=\p{Script=Han})(?:以及|(?<!以)及|和|或)$/u, " $&") : part;
  });

  // "Covered: (1) screens, (2) batteries; not covered, (3) water damage."
  return parts.length < 2 || parts.slice(0, -1).some(hasInnerSemicolon)
    ? [line]
    : [...(own ? [] : [line.slice(0, items[0].index)]), ...parts];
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

      // Or an item that opens a list of its own.
      if (!goesOn || endsWithColon(item.text)) {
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

// The check reads one "not" for a whole claim, so the one of "They are not:"
// would cover an item that says "Battery defects are covered." It goes on in the
// items after "if" or "must not", and "damage that is caused by misuse" states
// nothing of its own.
const OPEN_PATTERN =
  /(?:\b(?:if|when|where|that|unless|because|cannot|can['’]t|(?:may|must|shall|should|will|do|does|did|can) not)|情形|情况|条件|如果|若|当|时)$/i;
const SUBORDINATE_PATTERN =
  /\b(?:that|which|who|whose|where|when|if|unless|while|because|how|why|what|whether|before|after|until|since)\b[^,;]*/gi;
const FINITE_VERB_PATTERN =
  /\b(?:is|are|was|were|has|have|had|may|must|can|cannot|will|shall|should|does|do|did)\b/i;
const hidesTheOpposite = (opener, sentence) =>
  hasNegativePolarity(opener) &&
  !OPEN_PATTERN.test(opener) &&
  FINITE_VERB_PATTERN.test(sentence.replace(SUBORDINATE_PATTERN, "")) &&
  !hasNegativePolarity(sentence);

// A long line above hundreds of items would be checked once for each of them.
const LONGEST_READING = 20_000;

/**
 * The answer with its lists read out as sentences, or null when that changes
 * nothing or cannot be done for certain. `shareLabels`: a source given once for
 * a whole list, beside the line above it, on its last item, on a line below it
 * or in the next paragraph, is the source of every item.
 */
export const readListsOut = ({ answerText = "", citations = [], shareLabels = false } = {}) => {
  const text = normalizeGroupedSourceLabels(answerText).replace(/(?<=\S)[^\S\n]+/g, " ");
  const lines = text.split("\n");
  const blocks = readBlocks(lines.flatMap(breakInlineList));

  if (!blocks || (RANKING_PATTERN.test(text) && blocks.some(({ items }) => items[0]?.position))) {
    return null;
  }

  const isHeading = createStructuralClaimLabelTest(citations);
  const readSentences = (value) =>
    splitIntoSentences(value).map((sentence) => sentence.trim()).filter(Boolean);
  // The finalizer takes "Yes." out of an answer, so it is no part of an item.
  const isVerdict = (sentence) => isUncheckableClaimText(sentence) && !endsWithColon(sentence);
  let size = text.length;

  /** The lines of a block read out, or null when they can be read in two ways. */
  const readBlock = ({ items, labels, text: above }, index) => {
    if (items.length === 0) {
      // What does a colon open here? And "Fire damage" below a list may be a further item of it.
      return isHeading(above) ||
        (!endsWithColon(above) && (index === 0 || /[.!?。！？]/.test(stripSourceLabels(above))))
        ? [above]
        : null;
    }

    const sentences = readSentences(above);
    const statements = sentences.filter((sentence) => !isVerdict(sentence));
    const opener = statements
      .map((sentence) =>
        stripSourceLabels(sentence).replace(/^#+\s*|\*\*|__|`/g, "").replace(/[\s.。:：]+$/, "")
      )
      .join(", ");
    const openerLabels = shareLabels && opener ? getLabels(above) : "";
    const next = blocks[index + 1];
    // "(1) screens, (2) hinges and (3) batteries are not covered" is one sentence.
    const isOneSentence = items.slice(0, -1).some(({ joint }) => joint && !/[;；]/.test(joint));
    const texts = isOneSentence
      ? [items.map(({ joint, text: item }) => `${item}${joint}`).join(" ")]
      : items.map((item) => item.text);
    const parts = texts.map((value) => (opener ? readSentences(value) : [value]));
    const sharedLabels =
      openerLabels ||
      labels ||
      (texts.slice(0, -1).some(hasLabel)
        ? ""
        : getLabels(texts.at(-1)) || (next?.items.length === 0 ? getLabels(next.text) : ""));

    size += parts.flat().length * (opener.length + openerLabels.length) + items.length * sharedLabels.length;

    if (
      size > LONGEST_READING ||
      // "Nothing else" as an item says something that the check cannot read.
      items.some((item) => isUncheckableClaimText(item.text)) ||
      // "（1）班、（2）班": only the numbers tell these apart.
      new Set(items.map((item) => stripSourceLabels(item.text).replace(/[.。]$/, ""))).size < items.length ||
      // "A and B pay, respectively:" leaves it to the order who pays what.
      /\brespective|[和与及、].*分别/i.test(opener) ||
      // "It does not cover wear. It covers:" would be one claim, with one "not".
      new Set(statements.map(hasNegativePolarity)).size > 1 ||
      parts.flat().some((sentence) => hidesTheOpposite(opener, sentence)) ||
      // The check would take "Unsupported:" for a label and read on without it.
      (opener && !isHeading(above) && stripClaimLeadLabel(`${opener}: x`) === "x")
    ) {
      return null;
    }

    // As it is written, so that a verdict of the judge on an item serves for both texts.
    const mark = items[0].position ? "" : "- ";

    return [
      isHeading(above) ? above : sentences.filter(isVerdict).join(" "),
      ...parts.map((part) => {
        const reading = opener
          ? part.map((sentence) => [`${opener}:`, openerLabels, sentence].filter(Boolean).join(" ")).join("; ")
          : part[0];

        return `${mark}${reading}${shareLabels && !hasLabel(reading) ? ` ${sharedLabels}` : ""}`.trimEnd();
      }),
    ].filter(Boolean);
  };

  const read = blocks.map(readBlock);
  const reading = read.flat().join("\n");
  const asWritten = lines.map((line) => line.trim()).filter(Boolean).join("\n");

  return read.includes(null) || reading === asWritten ? null : restoreProtectedPeriods(reading);
};
