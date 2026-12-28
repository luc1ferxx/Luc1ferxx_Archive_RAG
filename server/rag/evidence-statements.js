// What the excerpts of a document say, sentence by sentence, and where two
// documents part. The comparison calls two documents the same only by this
// text (comparison-engine.js), and quotes the places where it is not the same
// (answer-writer.js).
import { getChunkOverlap } from "./config.js";
import { isStructuralSectionHeading, joinWrappedLinesForQuotes } from "./self-check/attribution.js";
import { hasClaimPredicate, isUncheckableClaimText } from "./self-check/claims.js";
import { CJK_SENTENCE_SPLIT_SOURCE } from "./self-check/patterns.js";
import { protectDottedAbbreviations, restoreProtectedPeriods } from "./self-check/text.js";
import { NAIVE_SENTENCE_BOUNDARY, normalizeWhitespace } from "./text-utils.js";

// Cut where the claim check cuts: a Chinese paragraph or a list with semicolons
// quoted whole is several claims with one source label, and the gate refuses it.
const EVIDENCE_SENTENCE_BOUNDARY = new RegExp(
  `${NAIVE_SENTENCE_BOUNDARY.source}|(?<=[;；])(?![;；])\\s*|${CJK_SENTENCE_SPLIT_SOURCE}`
);

export const splitEvidenceSentences = (value = "") =>
  protectDottedAbbreviations(value ?? "")
    .split(EVIDENCE_SENTENCE_BOUNDARY)
    .map((sentence) => normalizeWhitespace(restoreProtectedPeriods(sentence)))
    .filter(Boolean);

// A line of evidence that is only a heading or a bare label ("Remote Work
// Policy", "Eligibility:", "## Scope"): no sentence-final punctuation, no claim
// predicate, and every word in Title Case. The fallback templates quote
// evidence sentences, and such a line quoted on its own states nothing.
// Chinese lines have no case and are never treated as headings here.
// A number is a heading word only as a leading enumerator ("2. Eligibility",
// "3.1) Scope"): a PDF table row such as "Notice Period 30 Days" reads like a
// heading, but its number is the fact a comparison quotes.
const BARE_HEADING_WORD_PATTERN = /^\p{Lu}[\p{L}'’/&.-]*$/u;
const BARE_HEADING_ENUMERATOR_PATTERN = /^\d{1,3}(?:\.\d+)*[.)]$/;
const BARE_HEADING_MINOR_WORDS = new Set([
  "a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to", "with",
]);
const MAX_BARE_HEADING_WORDS = 12;

export const isBareHeadingSentence = (sentence = "") => {
  const text = normalizeWhitespace(sentence);

  if (/^#{1,6}\s/.test(text) || isStructuralSectionHeading(text)) {
    return true;
  }

  if (/[.!?。！？]$/u.test(text) || hasClaimPredicate(text)) {
    return false;
  }

  const words = text.replace(/\s*[:：]$/u, "").split(/\s+/u).filter(Boolean);

  return (
    words.length > 0 &&
    words.length <= MAX_BARE_HEADING_WORDS &&
    words.some((word) => /\p{L}/u.test(word) && !BARE_HEADING_MINOR_WORDS.has(word.toLowerCase())) &&
    words.every(
      (word, index) =>
        BARE_HEADING_WORD_PATTERN.test(word) ||
        BARE_HEADING_MINOR_WORDS.has(word.toLowerCase()) ||
        (index === 0 && BARE_HEADING_ENUMERATOR_PATTERN.test(word))
    )
  );
};

// joinWrappedLinesForQuotes joins a line that starts in lowercase onto any previous
// line without final punctuation, a heading included ("Notice Period" / "the
// supplier must ..."). A bare heading line is therefore kept apart before the
// soft wraps around it are rejoined, so it is never glued onto the sentence
// under it (nor that sentence dropped with it).
const joinEvidenceSoftWraps = (text = "") => {
  const blocks = [];
  let wrappedLines = [];
  const flush = () => {
    if (wrappedLines.length > 0) {
      blocks.push(joinWrappedLinesForQuotes(wrappedLines.join("\n")));
      wrappedLines = [];
    }
  };

  for (const line of String(text ?? "").split(/\n+/)) {
    if (isBareHeadingSentence(line)) {
      flush();
      blocks.push(line.trim());
    } else {
      wrappedLines.push(line);
    }
  }

  flush();
  return blocks.filter(Boolean).join("\n");
};

const ENDS_SENTENCE = /\p{L}.*[.!?。！？]["'”’)）」』\]]*$/su;
const ENDS_PART = /[.!?。！？;；]["'”’)）」』\]]*$/u;

// PDF text keeps the page layout, so a sentence wrapped across lines arrives
// in pieces: the soft wraps are rejoined first, headings, list items and
// "Label:" lines keep their own lines. A piece that says nothing by itself (a
// mark alone in its cell, "and" after a semicolon) goes with the text next to it.
export const listEvidenceSentences = (text) => {
  const sentences = [];
  let loose = "";

  for (const piece of splitEvidenceSentences(joinEvidenceSoftWraps(text))) {
    if (/[\p{L}\p{N}]/u.test(piece) && (ENDS_PART.test(piece) || !isUncheckableClaimText(piece))) {
      sentences.push(loose ? `${loose} ${piece}` : piece);
      loose = "";
    } else if (!loose && sentences.length > 0 && !ENDS_PART.test(sentences.at(-1))) {
      sentences.push(`${sentences.pop()} ${piece}`);
    } else {
      loose = loose ? `${loose} ${piece}` : piece;
    }
  }

  return loose ? [...sentences, loose] : sentences;
};

// The form two texts are compared in: as written, except for the spaces a line
// break leaves next to a Chinese character, and "2.0", which is 2.
const WIDE_CHARACTER = "[\\p{Script=Han}\\u3000-\\u303f\\uff00-\\uffef]";
const SPACE_BY_WIDE_CHARACTER = new RegExp(`(?<=${WIDE_CHARACTER})\\s+|\\s+(?=${WIDE_CHARACTER})`, "gu");

const toComparableText = (text) =>
  text
    .replace(/\s+/g, " ")
    .replace(SPACE_BY_WIDE_CHARACTER, "")
    .replace(/(?<![\d.,])(\d+)\.0{1,2}(?!\d|[.,]\d)/g, "$1");

// "With approval, staff may travel." says what "Staff may travel with approval."
// says. Not where the part that moves could belong to something else in the
// sentence: "Before 1 May, the buyer must ask the supplier to deliver."
// shortcut: "Without a certificate, the buyer may reject goods." is still read
// as "The buyer may reject goods without a certificate."; only a parser can
// tell them apart. The answer quotes every sentence that was read this way.
const LEADING_PART_PATTERN = /^(\p{Lu})([^,]*), (\p{L}[^,]+?)([.!?]?)$/u;
const SECOND_PLACE_PATTERN =
  /\b(?:and|as|but|cannot|if|never|no|not|only|or|so|than|that|to|unless|until|wh\w+)\b/i;

const moveLeadingPart = (sentence) => {
  const [, first, lead, main, end] = sentence.match(LEADING_PART_PATTERN) ?? [];

  return !main || SECOND_PLACE_PATTERN.test(main)
    ? sentence
    : `${main[0].toUpperCase()}${main.slice(1)} ${first.toLowerCase()}${lead}${end}`;
};

// Where the text of an excerpt goes on from the excerpt before it. The chunker
// starts an excerpt with the heading of its section and with the last whole
// lines or sentences of the excerpt before (chunker.js); neither is said twice.
const findNewText = (excerpt, previous) => {
  const { content, sectionHeading } = excerpt;

  if (excerpt.chunkIndex !== previous.chunkIndex + 1 || excerpt.pageNumber !== previous.pageNumber) {
    return { start: 0, overlaps: false };
  }

  const heading =
    sectionHeading && sectionHeading === previous.sectionHeading && content.startsWith(sectionHeading)
      ? sectionHeading.length
      : 0;
  const body = content.slice(heading).trimStart();
  const repeated = [...body.matchAll(new RegExp(EVIDENCE_SENTENCE_BOUNDARY, "g"))]
    .map(({ index }) => body.slice(0, index))
    // Longer than the overlap, it is a line the document itself repeats.
    .findLast((text) => text.length <= getChunkOverlap() && previous.content.endsWith(text));

  return { start: content.length - body.length + (repeated ?? "").length, overlaps: Boolean(repeated) };
};

const withoutSpace = (text) => text.replace(/\s+/g, "");

// The sentences of a document's excerpts in the order of the document, each
// with the excerpt it stands in. followsGap: whether text of the document can
// be missing just before it, because the excerpt that holds it is not here.
export const listStatements = (results = []) => {
  const excerpts = results
    .map(({ document, rank }) => ({ ...document.metadata, content: document.pageContent, rank }))
    .sort((left, right) => (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0));
  // Excerpts that overlap are read as one text: a sentence can start in one
  // and end in the next.
  const texts = [];

  excerpts.forEach((excerpt, index) => {
    const { start, overlaps } = index > 0 ? findNewText(excerpt, excerpts[index - 1]) : { start: 0 };
    const followsGap = (excerpt.chunkIndex ?? Infinity) > (excerpts[index - 1]?.chunkIndex ?? -1) + 1;
    const part = { ...excerpt, followsGap, newText: excerpt.content.slice(start) };

    if (overlaps) {
      texts.at(-1).push(part);
    } else {
      texts.push([part]);
    }
  });

  return texts.flatMap((parts) => {
    let partEnd = 0;
    let end = 0;
    const partEnds = parts.map(({ newText }) => (partEnd += withoutSpace(newText).length));
    const text = parts.map(({ newText }) => newText).join("\n");
    const [{ followsGap, sectionHeading }] = parts;
    // Each excerpt of a section starts with its heading, so the text under the
    // heading can go on from an excerpt that is not here.
    const heading = sectionHeading && text.startsWith(sectionHeading) ? listEvidenceSentences(sectionHeading) : [];
    const sentences = [...heading, ...listEvidenceSentences(heading.length > 0 ? text.slice(sectionHeading.length) : text)];

    return sentences.map((sentence, index) => {
      const first = parts[partEnds.findIndex((position) => position > end)];

      end += withoutSpace(sentence).length;

      const last = parts[partEnds.findIndex((position) => position >= end)];

      return {
        text: sentence,
        ranks: withoutSpace(last.content).includes(withoutSpace(sentence)) ? [last.rank] : [first.rank, last.rank],
        chunkIndex: last.chunkIndex,
        sectionHeading: last.sectionHeading,
        isHeading: index < heading.length || sentence === last.sectionHeading,
        followsGap: followsGap && (index === 0 || index === heading.length),
        comparable: toComparableText(sentence),
      };
    });
  });
};

// A document's excerpts as one text, the way the comparison reads it.
export const describeStatedText = (results) => {
  const statements = listStatements(results).map(({ text }) => text);
  const plainOrder = statements.map(moveLeadingPart);

  return {
    comparableText: toComparableText(statements.join(" ")),
    plainOrderText: toComparableText(plainOrder.join(" ")),
    plainOrderStatements: new Set(plainOrder.map(toComparableText)),
  };
};

// Whether no text is missing before this statement, or after the last one.
const adjoins = ({ statements, chunkCount }, index) =>
  index < statements.length ? !statements[index].followsGap : statements.at(-1)?.chunkIndex === chunkCount - 1;

// The places where two lists of statements are not the same, as
// [[start, end], [start, end]] in each list: the most text they share stays,
// like in a diff. matches: the statements that are the same, left to right.
const listPlaces = (left, right) => {
  const [leftTexts, rightTexts] = [left, right].map(({ statements }) => statements.map(({ comparable }) => comparable));
  const shared = Array.from({ length: leftTexts.length + 1 }, () => new Uint32Array(rightTexts.length + 1));

  for (let row = leftTexts.length - 1; row >= 0; row -= 1) {
    for (let column = rightTexts.length - 1; column >= 0; column -= 1) {
      shared[row][column] =
        leftTexts[row] === rightTexts[column]
          ? shared[row + 1][column + 1] + leftTexts[row].length
          : Math.max(shared[row + 1][column], shared[row][column + 1]);
    }
  }

  const matches = new Map();
  const places = [];
  let place = null;
  let row = 0;
  let column = 0;

  while (row < leftTexts.length || column < rightTexts.length) {
    if (row < leftTexts.length && leftTexts[row] === rightTexts[column]) {
      place = null;
      matches.set(row, column);
      row += 1;
      column += 1;
      continue;
    }

    if (!place) {
      place = [[row, row], [column, column]];
      places.push(place);
    }

    if (column === rightTexts.length || (row < leftTexts.length && shared[row + 1][column] >= shared[row][column + 1])) {
      row += 1;
    } else {
      column += 1;
    }

    place[0][1] = row;
    place[1][1] = column;
  }

  return { matches, places };
};

// Where text can be missing inside a place, only what stands before the first
// gap and what stands after the last one can be set against the other side.
const splitAtGaps = (documents, place) => {
  const gaps = place.map(([start, end], side) =>
    documents[side].statements.keys().filter((index) =>
      index > start && index < end && documents[side].statements[index].followsGap).toArray()
  );

  return gaps.flat().length === 0
    ? [place]
    : [
        place.map(([start, end], side) => [start, gaps[side].at(0) ?? end]),
        place.map(([, end], side) => [gaps[side].at(0) ?? end, gaps[side].at(-1) ?? end]),
        place.map(([start, end], side) => [gaps[side].at(-1) ?? start, end]),
      ];
};

// The statements of a place that hold what is not the same. The two sides can
// have other line or page breaks: then most of their text is the same. Only
// whole statements are left out, the same text on both sides.
const narrowPlace = (documents, place) => {
  const texts = place.map(([start, end], side) =>
    documents[side].statements.slice(start, end).map(({ text }) => withoutSpace(text))
  );
  const [left, right] = texts.map((side) => side.join(""));
  const limit = Math.min(left.length, right.length);
  let before = 0;
  let after = 0;

  if (left === right) return place;

  while (before < limit && left[before] === right[before]) before += 1;
  while (after < limit - before && left.at(-1 - after) === right.at(-1 - after)) after += 1;

  const cuts = texts.map((side) => {
    let end = 0;

    return new Map([[0, 0], ...side.map((text, index) => [(end += text.length), index + 1])]);
  });

  while (!cuts.every((cut) => cut.has(before))) before -= 1;
  while (!(cuts[0].has(left.length - after) && cuts[1].has(right.length - after))) after -= 1;

  return place.map(([start], side) => [
    start + cuts[side].get(before),
    start + cuts[side].get([left, right][side].length - after),
  ]);
};

// What the two sides of a place say that is not the same, or null. isKnown:
// both documents have the text next to the place, so it can be quoted. isWhole:
// they have it at both ends. Where an excerpt ends inside the place, the rest
// may stand in the next one: a side that only stops earlier says nothing else,
// and the longer side is quoted as far as the shorter one goes.
const readPlace = (documents, place) => {
  const sides = place.map((range, side) => documents[side].statements.slice(...range));
  const [left, right] = sides.map((side) => side.map(({ text }) => text).join(" "));

  if (toComparableText(left) === toComparableText(right)) {
    return null;
  }

  const [startsKnown, endsKnown] = [0, 1].map((end) =>
    documents.every((document, side) => adjoins(document, place[side][end]))
  );
  const [long, short] = [left, right].map(withoutSpace).sort((one, other) => other.length - one.length);
  const isWhole = startsKnown && endsKnown;
  const isKnown =
    isWhole || (startsKnown && !long.startsWith(short)) || (endsKnown && !long.endsWith(short));
  const narrowed = narrowPlace(documents, place);
  const shorter = Math.min(...narrowed.map(([start, end]) => end - start));

  return {
    isKnown,
    isWhole,
    place:
      isWhole || !isKnown
        ? narrowed
        : narrowed.map(([start, end]) => (startsKnown ? [start, start + shorter] : [end - shorter, end])),
  };
};

const MAX_PLACES = 6;
const MAX_STATEMENTS_PER_PLACE = 6;
const MAX_STATEMENTS_AROUND = 4;

// A row of a table reads "Item: Desk; Price: 100 euros" (office/table-text.js),
// and the next row starts after its last cell, which ends no sentence.
const CELL = /^[^:]+: \S/;
const CELL_BEFORE_ANOTHER = /^[^:]+: \S.*;$/;
const MAX_CELLS_BEFORE = 2;

const isLastCell = (statements, index) =>
  CELL.test(statements[index].text) &&
  !CELL_BEFORE_ANOTHER.test(statements[index].text) &&
  CELL_BEFORE_ANOTHER.test(statements[index - 1]?.text);

// Not after "Acme Inc.", which is cut off from the "shall pay" that follows it.
const startsSentence = (statements, index) =>
  index === 0 ||
  statements[index].followsGap ||
  isLastCell(statements, index - 1) ||
  (ENDS_SENTENCE.test(statements[index - 1].text) && !/^\p{Ll}/u.test(statements[index].text));

// "1.", "(b)" or "-", before the text of a list item or cut off from it, and
// the mark that comes so many items later.
const LIST_MARK = /^(?:[-*•–]|[（(]?(?:\d+(?:\.\d+)*|[a-z]|[一二三四五六七八九十])[.)）、])(?=\s|$|\p{Script=Han})/u;
const COUNTERS = ["abcdefghijklmnopqrstuvwxyz", "一二三四五六七八九十"];
const moveMark = (mark, count) =>
  mark.replace(/\d+(?=\D*$)|[a-z]|[一二三四五六七八九十]/, (value) => {
    const counter = COUNTERS.find((values) => values.includes(value));

    return counter ? counter[counter.indexOf(value) + count] : Number(value) + count;
  });

export const isListMark = ({ text }) => text.match(LIST_MARK)?.[0] === text;

// The line that opens the list a statement stands in, "The supplier is not
// liable for:", or -1. Every statement in between must be the next item.
const findListOpening = (statements, index) => {
  const opening = statements.slice(0, index).findLastIndex(({ text }) => /[:：]$/.test(text));
  const items = statements.slice(opening + 1, index + 1);
  const marks = items.flatMap(({ text }) => text.match(LIST_MARK) ?? []);

  return marks.length > 0 &&
    marks.every((mark, count) => mark === moveMark(marks[0], count)) &&
    items.every(({ text }, position) => LIST_MARK.test(text) || (position > 0 && isListMark(items[position - 1])))
    ? opening
    : -1;
};

// What to quote of one place: its statements, the rest of their sentence, the
// sentence before it, and the first cells of its table row, the line that opens
// its list and the heading they stand under, which say what they are about. A
// statement can be a line of a PDF, a cell or a list item, so a sentence can be
// long: its start is quoted, and what is next to the place.
const listQuoted = (statements, [start, end]) => {
  const findStart = (from) =>
    statements.findLastIndex((_, index) => index <= from && startsSentence(statements, index));
  const ownStart = start < statements.length ? findStart(start) : start;
  const first = ownStart > 0 && !statements[ownStart]?.followsGap ? findStart(ownStart - 1) : ownStart;
  // Nothing stands in this place: the sentence after it.
  let last = start === end && !statements[end]?.followsGap ? end + 1 : end;

  while (last < statements.length && last < end + MAX_STATEMENTS_AROUND && !startsSentence(statements, last)) {
    last += 1;
  }

  const { sectionHeading } = statements[start] ?? statements.at(-1);
  const isInRow = CELL_BEFORE_ANOTHER.test(statements[ownStart]?.text);

  return [
    statements
      .slice(0, start)
      .findLastIndex((statement) => statement.isHeading && statement.sectionHeading === sectionHeading),
    findListOpening(statements, Math.min(start, statements.length - 1)),
    ...statements.keys().filter((index) =>
      index >= start && index < end
        ? index < start + MAX_STATEMENTS_PER_PLACE
        : index >= first &&
          index < last &&
          (index === ownStart ||
            index >= start - MAX_STATEMENTS_AROUND ||
            (isInRow && index > ownStart && index <= ownStart + MAX_CELLS_BEFORE)) &&
          !isListMark(statements[index])
    ),
  ];
};

// What to quote of versions of one text ({ statements, chunkCount }), the
// first against each of the others, at every place where they are not the
// same: per document the statements by their place in it, those that cannot be
// a line of the answer (canQuote) included. A place counts only where both
// have the text next to it: what the excerpts of one lack may still stand in
// the document. Where that is so of a passage quoted from the others, the quotes
// of the document hold a place between two statements (3.5). Null when there is
// nothing to quote.
export const findOtherWording = (documents, canQuote) => {
  const [first, ...others] = documents;
  const comparisons = others.map((other) => {
    const { matches, places } = listPlaces(first, other);
    const changed = places
      .flatMap((place) => splitAtGaps([first, other], place))
      .flatMap((place) => readPlace([first, other], place) ?? []);
    const getRank = ({ place: [[left], [right]] }) =>
      Math.min(first.statements[left]?.ranks[0] ?? Infinity, other.statements[right]?.ranks[0] ?? Infinity);
    const listShown = ({ place }) =>
      place.map(([start, end], side) =>
        [first, other][side].statements.slice(start, Math.min(end, start + MAX_STATEMENTS_PER_PLACE)).filter(canQuote)
      );
    // The excerpts that fit the question best first. Not "Is it allowed? Yes."
    // against "Is it allowed? No.": only the question can be quoted.
    const quoted = changed
      .filter(({ isKnown }) => isKnown)
      .sort((one, next) => getRank(one) - getRank(next))
      .values()
      .filter((entry) => {
        const [left, right] = listShown(entry).map((side) => side.map(({ comparable }) => comparable).join(" "));

        return left !== right;
      })
      .take(MAX_PLACES)
      .toArray();

    return {
      firstIndexes: quoted.flatMap(({ place }) => listQuoted(first.statements, place[0])),
      isComplete:
        quoted.length === changed.length &&
        quoted.every(
          (entry) =>
            entry.isWhole &&
            listShown(entry).every((side, index) => side.length === entry.place[index][1] - entry.place[index][0])
        ),
      matches,
      otherIndexes: quoted.flatMap(({ place }) => listQuoted(other.statements, place[1])),
      unknown: changed.filter(({ isKnown }) => !isKnown).map(({ place }) => place),
    };
  });

  if (comparisons.every(({ otherIndexes }) => otherIndexes.length === 0)) {
    return null;
  }

  // A document that is the same at a place shows its own text there.
  const firstIndexes = comparisons.flatMap(({ firstIndexes: indexes, matches, otherIndexes }) => [
    ...indexes,
    ...matches.entries().filter(([, column]) => otherIndexes.includes(column)).map(([row]) => row),
  ]);
  const sort = ({ statements }) => statements.map(({ comparable }) => comparable).sort().join("\n");

  return {
    isComplete: comparisons.every(({ isComplete }) => isComplete),
    isReordered: others.every((other) => sort(other) === sort(first)),
    quotes: documents.map(({ statements }, index) => {
      const { matches, otherIndexes, unknown } = comparisons[index - 1] ?? {};
      const indexes = matches
        ? [
            ...otherIndexes.filter((position) => statements[position]),
            ...firstIndexes.flatMap((position) => matches.get(position) ?? []),
            ...unknown
              .filter(([[start, end]]) => firstIndexes.some((position) => position >= start && position < end))
              .map(([, [start]]) => start - 0.5),
          ]
        : firstIndexes.filter((position) => statements[position]);

      return [...new Set(indexes)].sort((one, next) => one - next);
    }),
  };
};
