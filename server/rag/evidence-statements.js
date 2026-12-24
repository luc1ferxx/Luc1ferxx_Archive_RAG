// What the excerpts of a document say, sentence by sentence, and where two
// documents part. The comparison calls two documents the same only by this
// text (comparison-engine.js), and quotes the places where it is not the same
// (answer-writer.js).
import { isStructuralSectionHeading, joinWrappedLines } from "./self-check/attribution.js";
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

// joinWrappedLines joins a line that starts in lowercase onto any previous
// line without final punctuation, a heading included ("Notice Period" / "the
// supplier must ..."). A bare heading line is therefore kept apart before the
// soft wraps around it are rejoined, so it is never glued onto the sentence
// under it (nor that sentence dropped with it).
const joinEvidenceSoftWraps = (text = "") => {
  const blocks = [];
  let wrappedLines = [];
  const flush = () => {
    if (wrappedLines.length > 0) {
      blocks.push(joinWrappedLines(wrappedLines.join("\n")));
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
    .findLast((text) => previous.content.endsWith(text));

  return { start: content.length - body.length + (repeated ?? "").length, overlaps: Boolean(repeated) };
};

const withoutSpace = (text) => text.replace(/\s+/g, "");

// The sentences of a document's excerpts in the order of the document, each
// with the excerpt it stands in.
export const listStatements = (results = []) => {
  const excerpts = results
    .map(({ document, rank }) => ({ ...document.metadata, content: document.pageContent, rank }))
    .sort((left, right) => (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0));
  // Excerpts that overlap are read as one text: a sentence can start in one
  // and end in the next.
  const texts = [];

  excerpts.forEach((excerpt, index) => {
    const { start, overlaps } = index > 0 ? findNewText(excerpt, excerpts[index - 1]) : { start: 0 };
    const part = { ...excerpt, newText: excerpt.content.slice(start) };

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

    return listEvidenceSentences(parts.map(({ newText }) => newText).join("\n")).map((text) => {
      const first = parts[partEnds.findIndex((position) => position > end)];

      end += withoutSpace(text).length;

      const last = parts[partEnds.findIndex((position) => position >= end)];

      return {
        text,
        ranks: withoutSpace(last.content).includes(withoutSpace(text)) ? [last.rank] : [first.rank, last.rank],
        chunkIndex: last.chunkIndex,
        sectionHeading: last.sectionHeading,
        comparable: toComparableText(text),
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

// Whether excerpts are missing between a statement and the one before it.
export const followsGap = (statements, index) =>
  index > 0 && index < statements.length && statements[index].chunkIndex > statements[index - 1].chunkIndex + 1;

// Whether nothing is left out before this statement: from the start of the
// document, from the statement before it, to the end of the document.
const adjoins = ({ statements, chunkCount }, index) => {
  if (index === 0) return statements[0]?.chunkIndex === 0;
  if (index === statements.length) return statements.at(-1).chunkIndex === chunkCount - 1;
  return !followsGap(statements, index);
};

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

// The statements of a place that hold what is not the same. The two sides can
// have other line or page breaks: then most of their text is the same.
const narrowPlace = (documents, place) => {
  const texts = place.map(([start, end], side) =>
    documents[side].statements.slice(start, end).map(({ text }) => text)
  );

  if (toComparableText(texts[0].join(" ")) === toComparableText(texts[1].join(" "))) {
    return null;
  }

  const [left, right] = texts.map((side) => withoutSpace(side.join("")));
  const limit = Math.min(left.length, right.length);
  let before = 0;
  let after = 0;

  while (before < limit && left[before] === right[before]) before += 1;
  while (after < limit - before && left.at(-1 - after) === right.at(-1 - after)) after += 1;

  return left === right
    ? place
    : place.map(([start], side) => {
        const changedEnd = [left, right][side].length - after;
        let position = 0;
        let first = null;
        let last = start;

        texts[side].forEach((text, offset) => {
          const next = position + withoutSpace(text).length;

          if (next > before) first ??= start + offset;
          if (position < changedEnd) last = start + offset + 1;
          position = next;
        });

        return [first ?? last, Math.max(first ?? last, last)];
      });
};

const MAX_PLACES = 6;
const MAX_STATEMENTS_PER_PLACE = 6;
const MAX_STATEMENTS_AROUND = 4;

// Whether a statement can be a line of the answer: the claim check must be able
// to judge it, and must not read it as a heading of the answer itself.
export const isQuotable = ({ text }) => !isUncheckableClaimText(text) && !isStructuralSectionHeading(text);

const LIST_NUMBER = /^[（(]?\d+(?:\.\d+)*[.)）、]$/;

// Not after "Acme Inc.", which is cut off from the "shall pay" that follows it.
const startsSentence = (statements, index) =>
  index === 0 ||
  followsGap(statements, index) ||
  (ENDS_SENTENCE.test(statements[index - 1].text) && !/^\p{Ll}/u.test(statements[index].text));

// What to quote of one place: its statements, the rest of their sentence, the
// sentence before it and the heading they stand under, which say what they are
// about. A statement can be a line of a PDF, a cell or a list item, so a
// sentence can be long: its start is quoted, and what is next to the place.
const listQuoted = (statements, [start, end]) => {
  const findStart = (from) =>
    statements.findLastIndex((_, index) => index <= from && startsSentence(statements, index));
  const ownStart = start < statements.length ? findStart(start) : start;
  const first = ownStart > 0 && !followsGap(statements, ownStart) ? findStart(ownStart - 1) : ownStart;
  // Nothing stands in this place: the sentence after it.
  let last = start === end && !followsGap(statements, end) ? end + 1 : end;

  while (last < statements.length && last < end + MAX_STATEMENTS_AROUND && !startsSentence(statements, last)) {
    last += 1;
  }

  const { sectionHeading } = statements[start] ?? statements.at(-1);

  return [
    statements.slice(0, start).findLastIndex(({ text }) => text === sectionHeading),
    ...statements.keys().filter((index) =>
      index >= start && index < end
        ? index < start + MAX_STATEMENTS_PER_PLACE
        : index >= first &&
          index < last &&
          (index === ownStart || index >= start - MAX_STATEMENTS_AROUND) &&
          !LIST_NUMBER.test(statements[index].text)
    ),
  ];
};

// What to quote of versions of one text ({ statements, chunkCount }), the
// first against each of the others, at every place where they are not the
// same. A place counts only where both have the text next to it: what the
// excerpts of one lack may still stand in the document. Null when there is no
// such place.
export const findOtherWording = (documents) => {
  const [first, ...others] = documents;
  const comparisons = others.map((other) => {
    const { matches, places } = listPlaces(first, other);
    const changed = places.flatMap((place) => {
      const isKnown = [0, 1].some((side) => adjoins(first, place[0][side]) && adjoins(other, place[1][side]));
      const narrowed = narrowPlace([first, other], place);

      return narrowed ? [{ isKnown, place: narrowed }] : [];
    });

    return { changed, matches, other };
  });
  const getRank = ({ other, place: [[left], [right]] }) =>
    Math.min(first.statements[left]?.ranks[0] ?? Infinity, other.statements[right]?.ranks[0] ?? Infinity);
  // The excerpts that fit the question best first.
  const quoted = comparisons
    .flatMap(({ changed, other }) => changed.filter(({ isKnown }) => isKnown).map(({ place }) => ({ other, place })))
    .sort((one, next) => getRank(one) - getRank(next))
    .slice(0, MAX_PLACES);

  if (quoted.length === 0) {
    return null;
  }

  const firstIndexes = quoted.flatMap(({ place }) => listQuoted(first.statements, place[0]));
  const sort = ({ statements }) => statements.map(({ comparable }) => comparable).sort().join("\n");

  return {
    isComplete:
      quoted.length === comparisons.flatMap(({ changed }) => changed).length &&
      quoted.every(({ place }) => place.every(([start, end]) => end - start <= MAX_STATEMENTS_PER_PLACE)),
    isReordered: others.every((other) => sort(other) === sort(first)),
    // The statements of each document to quote, by their place in it. A
    // document that is the same at a place shows its own text there.
    quotes: documents.map(({ statements }, index) => {
      const { matches, other } = comparisons[index - 1] ?? {};
      const indexes = other
        ? [
            ...quoted.filter((entry) => entry.other === other).flatMap(({ place }) => listQuoted(statements, place[1])),
            ...firstIndexes.map((position) => matches.get(position)),
          ]
        : firstIndexes;

      return [...new Set(indexes)]
        .filter((position) => statements[position] && isQuotable(statements[position]))
        .sort((one, next) => one - next);
    }),
  };
};
