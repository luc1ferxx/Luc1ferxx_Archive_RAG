import { createStructuralClaimLabelTest } from "./attribution.js";
import { isUncheckableClaimText, splitAnswerClaims, splitIntoSentences } from "./claims.js";
import { CHECKABLE_CITATION_FIELDS } from "./patterns.js";
import {
  extractSourceRanks,
  haveSameValues,
  normalizeGroupedSourceLabels,
  restoreProtectedPeriods,
  stripSourceLabels,
  uniqueValues,
} from "./text.js";

// The claim check reads an answer line by line, and a list takes that apart:
// its numbers are in no document, and only the line above it says what the
// items are. This module reads such a list out as the claims it stands for:
//
//   The baselines used are:        The baselines used are: SVM [Source 1]
//   1. SVM                    ->   The baselines used are: BERT [Source 1]
//   2. BERT [Source 1]
//
// evaluate.js asks for the reading only when the check of the answer as written
// fails. A reading leaves out the numbers of the items and nothing else, however
// little a word seems to say: "two", "main" and "according to the contract" can
// all be what is wrong. A layout that could be read in two ways has none (null):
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
  `(?<=(?<stop>[:：;；,，、。.\\]]|\\s(?:and|or)|以及|[和及或])\\s?(?:(?:and|or|以及|[和及或])\\s?)?)(?:\\*\\*|__)?(?<number>${NUMBER_SOURCE})`,
  "gu"
);
// "（1）和（2）", "①③" and "1、3号楼" are names, and count no item. "1、45天" does.
const NAMES_PATTERN = new RegExp(`^(?:(?:and|or|to|以及|[-–—~～、,，/&和或及与至到])\\s?)?${NUMBER_SOURCE}`, "u");
const NUMERAL_PATTERN = /^(?:\d+|[一二三四五六七八九十])(?![\d.%％十百千万亿个天元人次种倍]|小时|分钟|日内|年(?!级))/;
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

// "...; and" at the end of an item joins it to the next one.
const JOINT_PATTERN = /[\s;；,，、]{1,3}(?:and|or|以及|和|及|或者?|并?且)?$/i;
const hasInnerSemicolon = (item) => /[;；]/.test(item.trimEnd().replace(JOINT_PATTERN, ""));

const getIndent = (line) => /^\s*/.exec(line)[0].length;

const readItem = (line) => {
  const { bullet, closing = "", emphasis = "", indent, number, text } =
    ITEM_PATTERN.exec(line)?.groups ?? {};

  if (
    indent === undefined ||
    (number && (NAMES_PATTERN.test(text) || (number.endsWith("、") && NUMERAL_PATTERN.test(text))))
  ) {
    return null;
  }

  const [joint] = JOINT_PATTERN.exec(text.trimEnd()) ?? [""];

  return {
    indent: indent.length,
    joint,
    number,
    // "**1. Payment** ..." keeps the emphasis of its words.
    text: (closing ? text : emphasis + text).trimEnd().replace(JOINT_PATTERN, ""),
    ...(bullet ? { style: bullet } : readNumber(number)),
  };
};

const hasLabel = (text) => extractSourceRanks(text).length > 0;
const hasWords = (text) => /[\p{L}\p{N}]/u.test(stripSourceLabels(text));
// "[Source 1] [Source 2]", "(Source: [Source 1])"
const isOnlyLabels = (line) =>
  hasLabel(line) &&
  !hasWords(line.replace(/^[^\p{L}\p{N}[]*(?:sources?|references?|citations?|来源|出处)\s*[*_]*\s*[:：]/iu, ""));
const endsWithColon = (text) => /[:：][\s*_~`]*$/.test(stripSourceLabels(text));
// "Yes.", "It is not.": nothing that a source could vouch for.
const isVerdict = (sentence) => hasWords(sentence) && isUncheckableClaimText(sentence) && !endsWithColon(sentence);

/** A line without the verdicts it opens with. One with a source or half of a "**" of its own stays. */
const cutVerdicts = (line) => {
  const verdicts = [];

  if (readItem(line)) {
    return { rest: line, verdicts };
  }

  const [bold = ""] = /^\s*(\*\*|__)[^*_]+(?:[.!?]\1(?=\s)|[。！？]\1)/.exec(line) ?? [];
  let rest = line;

  for (const sentence of [bold, ...splitIntoSentences(line.slice(bold.length).trimStart())].filter(Boolean)) {
    if (
      !isVerdict(sentence) ||
      hasLabel(sentence) ||
      sentence.split(/\*\*|__/).length % 2 === 0 ||
      !rest.startsWith(sentence)
    ) {
      break;
    }

    verdicts.push(sentence);
    rest = rest.slice(sentence.length).replace(/^[\s;；]+/, "");
  }

  return { rest, verdicts };
};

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
      blocks.at(-1).ranks.push(...extractSourceRanks(line));
    } else if (item) {
      const goesOn = last
        ? blocks.at(-1).ranks.length === 0 &&
          item.style === last.style &&
          Math.abs(item.indent - last.indent) < 2 &&
          (!item.position || item.position === last.position + 1)
        : !(item.position > 1);

      // Or an item that opens a list of its own.
      if (!goesOn || endsWithColon(item.text)) {
        return null;
      }

      if (blocks.length === 0) {
        blocks.push({ items: [], ranks: [], text: "" });
      }

      blocks.at(-1).items.push(item);
    } else if (last && (getIndent(line) > 1 || !(afterBlank || endsWithColon(line)))) {
      return null;
    } else {
      blocks.push({ items: [], ranks: [], text: line.trim() });
    }

    afterBlank = false;
  }

  // One number alone counts nothing.
  return blocks.some(({ items }) => items.length === 1 && items[0].position) ? null : blocks;
};

// "（1）班由王老师代课": a number that the source uses too says something, unless
// the item stands behind that number in the source word for word.
const usesNumbersOfSource = (items, citations) => {
  const toPlain = (value) => value.replaceAll("（", "(").replaceAll("）", ")").replace(/\s+|\*\*|__/g, "");
  const marked = items.filter(({ number }) => /^[(（①-⑩]/.test(number ?? ""));
  const source =
    marked.length > 0 &&
    toPlain(citations.flatMap((citation) => CHECKABLE_CITATION_FIELDS.map((field) => citation?.[field] ?? "")).join("\n"));

  return marked.some(
    ({ number, text }) =>
      source.includes(toPlain(number)) &&
      !source.includes(toPlain(number + stripSourceLabels(text)).replace(/[.。]$/, ""))
  );
};

// A long line above hundreds of items would be checked once for each of them.
const LONGEST_READING = 20_000;

/**
 * The claims of an answer whose lists are read out as sentences, and the text to
 * deliver when they hold: the answer as it is written, without the verdicts
 * ("Yes.") that nothing can support. Null for an answer with no list, or with one
 * that cannot be read for certain. A claim put together from the line above a
 * list and an item is marked `isJoined`.
 *
 * `shareLabels`: a source given once for a whole list, beside the line above it,
 * on its last item, on a line below it or in the next paragraph, is the source
 * of every item.
 */
export const readListsOut = ({ answerText = "", citations = [], shareLabels = false } = {}) => {
  const lines = String(answerText ?? "").split("\n").map(cutVerdicts);
  const text = lines.map(({ rest }) => rest).join("\n").trim();
  const read = normalizeGroupedSourceLabels(text).replace(/(?<=\S)[^\S\n]+/g, " ");
  const blocks = readBlocks(read.split("\n").flatMap(breakInlineList));
  const items = blocks?.flatMap((block) => block.items) ?? [];

  if (
    items.length === 0 ||
    (RANKING_PATTERN.test(read) && items.some(({ position }) => position)) ||
    usesNumbersOfSource(items, citations)
  ) {
    return null;
  }

  const isHeading = createStructuralClaimLabelTest(citations);
  const readLine = (line) => splitAnswerClaims(line, citations, { inheritSourceLabels: shareLabels });
  let size = read.length;

  /** The claims of a block, or null when it can be read in two ways. */
  const readBlock = ({ items, ranks, text: above }, index) => {
    const isOpener = !isHeading(above) && hasWords(above);

    if (
      splitIntoSentences(above).some(isVerdict) ||
      // What does a colon open here? And "Fire damage" below a list may be a further item of it.
      (items.length === 0 &&
        isOpener &&
        (endsWithColon(above) || (index > 0 && !/[.!?。！？]/.test(stripSourceLabels(above)))))
    ) {
      return null;
    }
    if (items.length === 0) {
      return readLine(above);
    }

    const opener = isOpener
      ? stripSourceLabels(above).replace(/^#+\s*|\*\*|__|`/g, "").replace(/[\s.。:：]+$/, "")
      : "";
    const next = blocks[index + 1];
    // "(1) screens, (2) hinges and (3) batteries are not covered" is one sentence.
    const isOneSentence = items.slice(0, -1).some(({ joint }) => joint && !/[;；]/.test(joint));
    const texts = isOneSentence
      ? [items.map(({ joint, text: item }) => `${item}${joint}`).join(" ")]
      : items.map((item) => item.text);
    const parts = texts.map((value) => splitIntoSentences(value).map((sentence) => sentence.trim()).filter(Boolean));
    const aboveRanks = extractSourceRanks(above);
    const sharedRanks = [
      aboveRanks,
      ranks,
      texts.slice(0, -1).some(hasLabel) ? [] : extractSourceRanks(texts.at(-1)),
      texts.some(hasLabel) || next?.items.length !== 0 ? [] : extractSourceRanks(next.text),
    ].find(({ length }) => length > 0);

    size += parts.flat().length * opener.length;

    if (
      size > LONGEST_READING ||
      (aboveRanks.length > 0 && !shareLabels) ||
      // "No" or "the same" as an item, or in one, says something that the check has no words for.
      items.some((item) => !hasWords(item.text)) ||
      [...items.map((item) => item.text), ...parts.flat()].some(isVerdict) ||
      // "（1）班、（2）班": only the numbers tell these apart.
      new Set(items.map((item) => stripSourceLabels(item.text).replace(/[.。]$/, ""))).size < items.length ||
      // "A and B pay, respectively:" leaves it to the order who pays what.
      /\brespective|(?:[和与及、]|[双两三各]方).*分别/i.test(opener)
    ) {
      return null;
    }

    if (!opener) {
      return texts.flatMap((value) =>
        readLine(
          `- ${value}${shareLabels && !hasLabel(value) ? (sharedRanks ?? []).map((rank) => ` [Source ${rank}]`).join("") : ""}`
        )
      );
    }

    return texts.flatMap((value, place) => {
      const own = parts[place].map(extractSourceRanks);
      const isGiven = ({ length }) => length > 0;
      const ranks = own.map((given, index) =>
        isGiven(given) || !shareLabels
          ? given
          : own.slice(index).find(isGiven) ?? own.slice(0, index).findLast(isGiven) ?? sharedRanks ?? []
      );
      // An item is one statement ("SVM. It is old."), unless its sentences name different sources.
      const statements = ranks.every((given) => haveSameValues(given, ranks[0])) ? [value] : parts[place];

      return statements.flatMap((statement, index) =>
        hasWords(statement)
          ? {
              isJoined: true,
              section: "",
              sectionId: null,
              sectionLabel: "",
              sourceRanks: uniqueValues([...aboveRanks, ...ranks[index]]),
              text: `${opener}: ${restoreProtectedPeriods(stripSourceLabels(statement)).replace(/[.!?。！？]+$/, "").trim()}`,
            }
          : []
      );
    });
  };

  const claims = blocks.map(readBlock);

  // "... and it is.": nothing vouches for it, and it cannot be cut out of its sentence.
  return claims.includes(null) || claims.flat().some(({ isJoined, text }) => !isJoined && isVerdict(text))
    ? null
    : { claims: [...lines.flatMap(({ verdicts }) => verdicts.flatMap(readLine)), ...claims.flat()], text };
};
