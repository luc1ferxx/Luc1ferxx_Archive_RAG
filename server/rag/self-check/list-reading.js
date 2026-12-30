import { createStructuralClaimLabelTest, isLabelOfSources, isStructuralSectionHeading } from "./attribution.js";
import { SAYS_SOMETHING_PATTERN, isUncheckableClaimText, splitAnswerStructure, splitIntoSentences } from "./claims.js";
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
//   2. BERT [Source 1]             The baselines used are: - SVM - BERT [Source 1]
//
// The last claim is the whole answer. The ones before it look at one item each,
// and cannot see what the items say of each other ("Both are old").
//
// evaluate.js always checks the reading where the claim judge can be asked, and
// otherwise only when the check of the answer as written fails. A reading leaves
// out the numbers of the items and nothing else, however little a word seems to
// say: "two", "main" and "according to the contract" can all be what is wrong. A
// list that is not laid out plainly has none (null): numbers that do not count on
// and, where no judge reads it, a list inside a list or text right below an item.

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

const getIndent = (line) => /^\s*/.exec(line)[0].replace(/[\t\u3000]/g, "  ").length;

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
    indent: getIndent(line),
    joint,
    number,
    numbered: line.trim().replace(JOINT_PATTERN, ""),
    // "**1. Payment** ..." keeps the emphasis of its words.
    text: (closing ? text : emphasis + text).trimEnd().replace(JOINT_PATTERN, ""),
    ...(bullet ? { style: bullet } : readNumber(number)),
  };
};

const hasLabel = (text) => extractSourceRanks(text).length > 0;
const toLabels = (ranks = []) => ranks.map((rank) => ` [Source ${rank}]`).join("");
// Without its sources and the spaces they leave behind.
const toPlainLines = (text) => stripSourceLabels(text).replace(/(?<=\S) +(?=[ \n]|$)/g, "");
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

  const [bold = ""] = /^\s*(\*\*|__)[^*_]+[。！？]\1/.exec(line) ?? [];
  let rest = line;

  for (const sentence of [bold, ...splitIntoSentences(line.slice(bold.length).trimStart())].filter(Boolean)) {
    if (
      !isVerdict(sentence) ||
      // "What not to do" is a heading, and "E." the start of "E. coli".
      !/(?:\p{L}{2}|\p{Script=Han}).*[.!?。！？][*_\s]*$/su.test(sentence) ||
      hasLabel(sentence) ||
      sentence.split(/\*\*|__/).length % 2 === 0 ||
      !rest.startsWith(sentence)
    ) {
      break;
    }

    verdicts.push(sentence);
    rest = rest.slice(sentence.length).trimStart();
  }

  return { rest, verdicts };
};

// "(2) under clause (1)": more numbers in the style of the list than the one of the item. "(Table 1)" is none.
const holdsNumber = (item, style) =>
  (item.replace(/[(（][^()（）]{3,}[)）]/gu, "").match(new RegExp(NUMBER_SOURCE, "gu")) ?? []).filter(
    (number) => readNumber(number).style === style
  ).length > 1;

/** "The baselines are: (1) SVM, (2) BERT" on lines of their own. */
const breakInlineList = (line) => {
  const own = readItem(line);
  const items = own?.position === 1 ? [{ ...own, index: 0 }] : [];

  for (const { groups, index } of line.matchAll(INLINE_NUMBER_PATTERN)) {
    const { position, style } = readNumber(groups.number);
    const last = items.at(-1);

    if (last ? style !== last.style : own || position !== 1 || !/[:：]/.test(groups.stop)) {
      continue;
    }
    if (last && !/[;；。\]]/.test(groups.stop)) {
      // "sites 1, 2.", "section 4.2." and "under clauses (1), (2)" go on with the item.
      last.goesOn ||= /[.．、]$/.test(groups.number) || holdsNumber(line.slice(last.index, index), style);

      if (last.goesOn) {
        continue;
      }
    }

    items.push({ index, position, style });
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

/** The lines of an answer, each with the list below it, or null for a list that is not laid out plainly. */
const readBlocks = (lines, isJudged) => {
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
      const items = blocks.at(-1)?.items ?? [];
      const parent = isJudged ? items.findLast(({ indent }) => indent < item.indent - 1) : undefined;
      const before = items.findLast((other) => other.parent === parent);
      const goesOn = before
        ? blocks.at(-1).ranks.length === 0 &&
          item.style === before.style &&
          Math.abs(item.indent - before.indent) < 2 &&
          (!item.position || item.position === before.position + 1)
        : !(item.position > 1);

      if (!goesOn) {
        return null;
      }

      if (blocks.length === 0) {
        blocks.push({ items: [], ranks: [], text: "" });
      }

      blocks.at(-1).items.push({ ...item, line, parent });
    } else if (last && isJudged && getIndent(line) > 1) {
      // The item above goes on.
      const whole = `${last.line.trimEnd()} ${line.trim()}`;
      const longer = readItem(whole);

      if (!longer) {
        return null;
      }

      Object.assign(last, longer, { line: whole });
    } else if (last && !isJudged && (getIndent(line) > 1 || !(afterBlank || endsWithColon(line)))) {
      return null;
    } else {
      blocks.push({ items: [], ranks: [], text: line.trim() });
    }

    afterBlank = false;
  }

  const isIncomplete = (item, _, items) =>
    // One number alone counts nothing, and a colon opens something.
    (item.position && !items.some((other) => other !== item && other.parent === item.parent)) ||
    (endsWithColon(item.text) && !hasOwnList(item, items));

  return blocks.some(({ items }) => items.some(isIncomplete)) ? null : blocks;
};

const hasOwnList = (item, items) => items.some(({ parent }) => parent === item);
// "There are two duties:" can count the points or all that stands below them.
const countItems = (items) => [
  items.filter(({ parent }) => !parent).length,
  items.filter((item) => !hasOwnList(item, items)).length,
];
// What a line says of the list below it.
const toOpener = (line) => toPlainLines(line).replace(/^#+\s*|\*\*|__|`/g, "").replace(/[\s.。:：]+$/, "");
/** "Hardware: screens" for "  - screens" below "- Hardware:". */
const readNested = ({ parent, text }, shareLabels) =>
  parent
    ? `${toOpener(readNested(parent))}: ${text}${shareLabels && !hasLabel(text) ? toLabels(extractSourceRanks(parent.text)) : ""}`
    : text;

// "（1）班由王老师代课": numbers that the source uses too, or writes before the
// same word ("一班"), are part of what the items say, and stay.
const keepNumbersOfSource = (items, citations) => {
  const marked = items.filter(({ number }) => /^[(（①-⑩]/.test(number ?? ""));

  if (marked.length === 0) {
    return;
  }

  const toPlain = (value) =>
    value
      .replace(/[！-～]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
      .replace(/\s+/g, "");
  const source = toPlain(
    citations.flatMap((citation) => CHECKABLE_CITATION_FIELDS.map((field) => citation?.[field] ?? "")).join("\n")
  );
  const isInSource = ({ number, position, text }) => {
    const word = /\p{Script=Han}|[\p{L}\p{N}]+/u.exec(text)?.[0];
    const writings = [position, ...(position > 10 ? [] : [COUNTERS[position - 1], COUNTERS[position + 9]])];

    return (
      source.includes(toPlain(number)) ||
      writings.some((writing) => source.includes(writing + word) || source.includes(`${writing})${word}`))
    );
  };

  if (marked.some(isInSource)) {
    marked.forEach((item) => {
      item.text = item.numbered;
    });
  }
};

// A long line above hundreds of items would be checked once for each of them.
const LONGEST_READING = 20_000;
// shortcut: the word check looks at a sentence once for each source that is given
// for the whole list, about 10 ms each time. More than this many are not read.
// Raise it when that check is faster.
const MOST_SOURCE_CHECKS = 60;

/**
 * The claims of an answer whose lists are read out as sentences, and the text to
 * deliver when they hold: the answer as it is written, without the verdicts
 * ("Yes.") that nothing can support. Null for an answer with no list, or with one
 * that is not laid out plainly. A claim put together from several lines is marked
 * `isJoined`: words that each stand in the source say nothing about the whole.
 *
 * `shareLabels`: a source given once for a whole list, beside the line above it,
 * on its last item, on a line below it or in the next paragraph, is the source
 * of every item.
 */
export const readListsOut = ({ answerText = "", citations = [], isJudged = false, shareLabels = false } = {}) => {
  const lines = String(answerText ?? "").split("\n").map(cutVerdicts);
  const text = lines.map(({ rest }) => rest).join("\n").trim();
  const read = normalizeGroupedSourceLabels(text).replace(/(?<=\S)[^\S\n]+/g, " ");
  const blocks = read.length > LONGEST_READING ? null : readBlocks(read.split("\n").flatMap(breakInlineList), isJudged);
  const items = blocks?.flatMap((block) => block.items) ?? [];

  if (
    items.length === 0 ||
    (RANKING_PATTERN.test(read) && items.some(({ position }) => position)) ||
    // The section that states differences has a check of its own.
    [...blocks, ...items].some((line) => /^[^\p{L}]*(?:differences?|差异)[^\p{L}]*$/iu.test(stripSourceLabels(line.text)))
  ) {
    return null;
  }
  keepNumbersOfSource(items, citations);

  const isLabel = createStructuralClaimLabelTest(citations);
  const readLines = (text, section) => splitAnswerStructure(text, citations, { inheritSourceLabels: shareLabels, isJudged, section });
  let section;
  // The headings of each block, and the section that it stands in.
  const headings = blocks.map((block) => {
    const { nodes, section: own } = readLines(block.text, section);

    section = own;
    return { nodes: nodes.filter(({ type }) => type !== "claim"), section };
  });
  const join = (value, sourceRanks, itemCounts, opener) => ({
    isJoined: true,
    // "There are two conditions:": the list itself is what counts them (claim-judge.js).
    itemCounts,
    opener,
    section: "",
    sectionId: null,
    sectionLabel: "",
    sourceRanks,
    text: value,
  });
  let size = read.length;

  /** The claims of a block, or null for one that is not laid out plainly. */
  const readBlock = ({ items: lines, ranks, text: above }, index) => {
    const { section } = headings[index];
    const items = lines
      // "- Hardware:" says nothing without the items below it.
      .filter((item) => hasLabel(item.text) || !hasOwnList(item, lines))
      .map((item) => ({ ...item, text: readNested(item, shareLabels) }));
    const readLine = (line) => readLines(line, isJudged ? section : undefined).claims;
    const isOpener = !isLabel(above) && hasWords(above);

    if (
      (isOpener && splitIntoSentences(above).some(isVerdict)) ||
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

    const heading = isJudged && SAYS_SOMETHING_PATTERN.test(section.label) ? `${section.label}: ` : "";
    const opener = isOpener ? heading + toOpener(above) : "";
    const next = blocks[index + 1];
    // "(1) screens, (2) hinges and (3) batteries are not covered" is one sentence. So is
    // "1. ...; or 2. ..." with no line above, as no other claim would hold the "or".
    const isOneSentence = items.some(
      ({ joint }, place) =>
        (!opener && /\p{L}/u.test(joint)) || (joint && !/[;；]/.test(joint) && place < items.length - 1)
    );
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

    size += parts.flat().length * opener.length + texts.join("").length - lines.map((item) => item.text).join("").length;

    if (
      size > LONGEST_READING ||
      (aboveRanks.length > 0 && !shareLabels) ||
      // "No" or "the same" as an item, or in one, says something that the check has no words for.
      lines.some((item) => !hasWords(item.text)) ||
      [...items.map((item) => item.text), ...parts.flat()].some(isVerdict) ||
      // "（1）班、（2）班": only the numbers tell these apart.
      new Set(items.map((item) => stripSourceLabels(item.text).replace(/[.。]$/, ""))).size < items.length ||
      (!opener &&
        parts.filter((_, place) => !hasLabel(texts[place])).flat().length * (sharedRanks?.length ?? 0) > MOST_SOURCE_CHECKS)
    ) {
      return null;
    }

    if (!opener) {
      return texts.flatMap((value) =>
        readLine(`- ${value}${shareLabels && !hasLabel(value) ? toLabels(sharedRanks) : ""}`)
      );
    }

    // Only the last sentence above introduces the items. One before it answers for its own source.
    const before = splitIntoSentences(above).slice(0, -1).join(" ");
    const earlier = before && aboveRanks.length > 0 ? readLine(before + (hasLabel(before) ? "" : toLabels(aboveRanks))) : [];

    // The source above must not vouch for an item that names another one.
    const alone = texts
      .filter((value) => hasLabel(value) && aboveRanks.some((rank) => !extractSourceRanks(value).includes(rank)))
      .flatMap((value) => readLine(`- ${value}`))
      .map((claim) => ({ ...claim, isAlone: true }));

    return earlier.concat(alone, texts.flatMap((value, place) => {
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
          ? join(
              `${opener}: ${restoreProtectedPeriods(stripSourceLabels(statement)).replace(/[.!?。！？]+$/, "").trim()}`,
              uniqueValues([...aboveRanks, ...ranks[index]]),
              countItems(lines),
              opener
            )
          : []
      );
    }));
  };

  const claimsByBlock = blocks.map(readBlock);
  const claims = claimsByBlock.flat();
  let heading = "";

  if (
    claims.includes(null) ||
    // "... and it is.": nothing vouches for it, and it cannot be cut out of its sentence.
    claims.some((claim) => !claim.isJoined && isVerdict(claim.text)) ||
    // The name of a document above what another one says.
    blocks.some((block, index) => {
      heading = isLabel(block.text) ? block.text : heading;
      return (
        heading &&
        claimsByBlock[index]
          .flatMap(({ sourceRanks }) => sourceRanks)
          .some((rank) => !isLabelOfSources({ citations, label: heading, sourceRanks: [rank] }))
      );
    })
  ) {
    return null;
  }
  if (claims.some(({ isJoined }) => isJoined) && claims.length + blocks.length > 2) {
    const written = blocks.flatMap((block) => [
      // No source says the name of its document.
      isLabel(block.text) && !isStructuralSectionHeading(block.text) ? "" : block.text,
      ...block.items.map((item) => `${" ".repeat(item.indent)}- ${item.text}${item.joint}`),
    ]);

    claims.push(join(toPlainLines(written.filter(Boolean).join("\n")), extractSourceRanks(read), blocks.flatMap((block) => countItems(block.items))));
  }

  const verdicts = lines.flatMap((line) => line.verdicts.flatMap((verdict) => readLines(verdict).claims));
  const nodes = blocks.flatMap((_, index) => [
    ...headings[index].nodes,
    // An item that is checked alone as well stands there once, with the line above it.
    ...claimsByBlock[index]
      .filter(({ isAlone }) => !isAlone)
      .map((claim) => ({ type: "claim", claimIndex: verdicts.length + claims.indexOf(claim) })),
  ]);

  return { claims: [...verdicts, ...claims], nodes, text };
};
