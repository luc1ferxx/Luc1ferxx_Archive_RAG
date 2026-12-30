import { extractMeaningfulTokens, normalizeSearchText } from "../text-utils.js";
import {
  CLAIM_PREDICATE_PATTERN,
  CLAIM_SPLIT_PATTERN,
  SENTENCE_SPLIT_PATTERN,
  CODE_PATTERN,
  COMPARISON_SCAFFOLD_TERMS,
  DATE_PATTERN,
  DOCUMENT_ATTRIBUTION_PREPOSITIONS,
  DOCUMENT_IDENTITY_TERMS,
  MODALITY_CLAIM_TERMS,
  MONTH_PATTERN,
  SOURCE_AFTER_PUNCTUATION_PATTERN,
} from "./patterns.js";
import {
  extractFactTerms,
  extractNumericOccurrences,
  extractSourceRanks,
  normalizeGroupedSourceLabels,
  normalizeNumericSyntax,
  normalizeStructuralClaimLabel,
  protectDottedAbbreviations,
  restoreProtectedPeriods,
  stripClaimLeadLabel,
  stripSourceLabels,
  uniqueValues,
} from "./text.js";
import {
  createStructuralClaimLabelTest,
  getGenericDocumentAttributionTerms,
  isStructuralSectionHeading,
} from "./attribution.js";
import { stripClauseConnectives } from "./modality.js";

export const hasClaimPredicate = (value = "") =>
  CLAIM_PREDICATE_PATTERN.test(stripSourceLabels(value));

export const extractClaimAnchors = (claimText = "") => {
  const normalizedNumericText = normalizeNumericSyntax(claimText);
  const numericAnchors = extractNumericOccurrences(normalizedNumericText).map(
    (occurrence, occurrenceIndex) => ({
      occurrenceIndex,
      text: occurrence.text,
      type: occurrence.type,
      normalized: occurrence.normalized,
    })
  );
  const nonNumericAnchors = [
    ...(normalizedNumericText.match(MONTH_PATTERN) ?? []).map((text) => ({
      text,
      type: "month",
    })),
    ...(normalizedNumericText.match(DATE_PATTERN) ?? []).map((text) => ({
      text,
      type: "date",
    })),
    ...(normalizedNumericText.match(CODE_PATTERN) ?? []).map((text) => ({
      text,
      type: "code",
    })),
  ].reduce((anchors, anchor) => {
    const normalized = normalizeSearchText(anchor.text);
    const key = `${anchor.type}:${normalized}`;

    if (!anchors.has(key)) {
      anchors.set(key, {
        ...anchor,
        normalized,
      });
    }

    return anchors;
  }, new Map()).values();

  return [...numericAnchors, ...nonNumericAnchors];
};

export const getClaimAnchors = (claimText = "") => [
  ...extractClaimAnchors(claimText),
];

export const splitCoordinatedClaim = (value = "") => {
  const parts = String(value ?? "").split(/\s+\band\b\s+/i);

  if (parts.length < 2) {
    return [value];
  }

  const claims = [];
  let current = parts[0];

  for (const part of parts.slice(1)) {
    if (hasClaimPredicate(current) && hasClaimPredicate(part)) {
      claims.push(current);
      current = part;
      continue;
    }

    current = `${current} and ${part}`;
  }

  claims.push(current);
  return claims;
};

// "If the tenant pays late, the deposit is forfeited and the lease is over", "The seller denies that the car is old and the
// brakes are worn", "The following is false: the pool is closed; the sauna is open": alone, the second part says something
// else. Not so behind a label that says nothing.
const HOLDS_TOGETHER_PATTERN =
  /^[^\p{L}\p{N}]*(?:(?:in|on|at|for|with|without|under|by|during|given|as|among|per|according to)\b|如|若|当|除非|只有|虽|尽管|因|由于|在|经|对|根据|按照|依据|凡)|\b(?:if|unless|until|when|whenever|while|whereas|although|though|because|since|provided|assuming|except|only|once|before|after|that|whether)\b|声称|否认|认为|主张|(?<!^[^\p{L}]*(?:comparison|summary|note|answer|result|risk|finding|对比|比较|总结|结论|注)[\s*_]*)[:：](?!\d)/iu;
const holdsTogether = (sentence) => HOLDS_TOGETHER_PATTERN.test(sentence) || !hasClaimPredicate(sentence.split(",")[0]);

export const moveTrailingSourceLabelsBeforePunctuation = (value = "") =>
  String(value ?? "").replace(
    SOURCE_AFTER_PUNCTUATION_PATTERN,
    (_match, punctuation, labels) => `${labels.trim()}${punctuation} `
  );

/** The sentences of one line, each with the source labels right after it. A semicolon ends one too, unless `pattern` says else. */
export const splitIntoSentences = (line = "", pattern = CLAIM_SPLIT_PATTERN) =>
  moveTrailingSourceLabelsBeforePunctuation(
    protectDottedAbbreviations(normalizeGroupedSourceLabels(line))
  ).split(pattern);

// RAG_CLAIM_SOURCE_INHERITANCE: within one line, a sentence without a source
// label takes the labels of the next labelled sentence, else of the previous
// one ("A. B [Source 1]." and "A [Source 1]. B."). Never across lines, so a
// list item or a paragraph without labels stays unsourced (list-reading.js
// writes out a source given once for a whole list). The inherited labels are
// checked exactly like written ones.
// Verdicts without a proposition stay in the claim list but cannot borrow
// a label. Chinese verdicts need an explicit check because the tokenizer
// retains individual characters, including 是 and 的.
const BARE_CHINESE_VERDICT = /^(?:是的?|不是|否|对|不对|有|没有|可以|不可以|能|不能)$/u;
export const isUncheckableClaimText = (rawText = "") => {
  const text = stripSourceLabels(rawText);

  return (
    (extractMeaningfulTokens(text).length === 0 && getClaimAnchors(text).length === 0) ||
    BARE_CHINESE_VERDICT.test(normalizeSearchText(text))
  );
};

const inheritLineSourceRanks = (lineNodes = []) => {
  for (const [index, node] of lineNodes.entries()) {
    if (node.sourceRanks.length > 0 || isUncheckableClaimText(node.rawText)) {
      continue;
    }

    const donor =
      lineNodes.slice(index + 1).find((candidate) => candidate.ownSourceRanks.length > 0) ??
      lineNodes.slice(0, index).reverse().find((candidate) => candidate.ownSourceRanks.length > 0);

    if (donor) {
      node.sourceRanks = [...donor.ownSourceRanks];
      node.sourceRanksInherited = true;
    }
  }
};

// "A. Delivery takes ...", "- B. Payment is ...": letters that count the lines, no
// initials. "I." and "II." too.
const LETTERED_LINES_PATTERNS = [["A", "B"], ["I", "II"]].map((marks) =>
  marks.map((mark) => new RegExp(`^(?:[^\\S\\n]|[>#*_-])*${mark}\\.\\s`, "m"))
);
const LINE_LETTER_PATTERN = /^((?:\s|[>#*_-])*)(?:[A-J]|[IVX]+)\.\s+(?!\p{Ll})/u;

// "Missing Terms" says something of what stands below it, and "Key Terms" does not.
export const SAYS_SOMETHING_PATTERN = /\b(?:missing|unknowns?|gaps?|exceptions?|conflicts?|common|agreements?)\b|共同点|缺口/i;
// "## Payment", "**Payment:**", "Payment": a heading that is not known here. No source says it, so it falls.
const OTHER_HEADING_PATTERN = /^\s*(?:#|(\*\*|__)[^*_]+\1\s*[:：]?\s*$|[^-+•*\d\s][^.!?。！？:：\]]{0,80}$)/u;

/**
 * `isJudged`: the claim judge reads what the words of a source do not confirm. It sees a claim and no heading, so
 * "Missing Terms" goes with each claim below it. `section`: the heading above the text, as the call for the text before
 * it has returned it.
 */
export const splitAnswerStructure = (
  answerText = "",
  citations = [],
  { inheritSourceLabels = false, isJudged = false, section = { depth: 0, label: "" } } = {}
) => {
  let currentSection = "";
  let currentSectionDepth = section.depth;
  let currentSectionId = null;
  let currentSectionLabel = section.label;
  let opensParagraph = false;
  let nextSectionId = 1;
  const rawNodes = [];
  const isStructuralClaimLabel = createStructuralClaimLabelTest(citations);
  const hasLetteredLines = LETTERED_LINES_PATTERNS.some((marks) => marks.every((mark) => mark.test(answerText)));

  for (const line of String(answerText ?? "").split("\n")) {
    if (!line.trim()) {
      opensParagraph = true;
      continue;
    }

    const headingDepth = line.match(/^\s*(#{1,6})\s+/)?.[1]?.length ?? 0;

    if (isStructuralSectionHeading(line)) {
      const headingLabel = normalizeStructuralClaimLabel(line);
      const normalizedSectionLabel = normalizeSearchText(headingLabel);
      const listHeading = /^\s*[-*+]\s+/.test(String(line ?? ""));
      const nestedDifferenceHeading =
        currentSection === "differences" &&
        (headingDepth > currentSectionDepth || listHeading);

      if (nestedDifferenceHeading) {
        rawNodes.push({
          type: "heading",
          text: headingLabel,
          section: currentSection,
          sectionId: currentSectionId,
        });
        continue;
      }

      currentSection = /^(?:differences?|差异)$/.test(
        normalizedSectionLabel
      )
        ? "differences"
        : normalizedSectionLabel;
      currentSectionDepth = headingDepth;
      currentSectionId = nextSectionId;
      currentSectionLabel = headingLabel;
      nextSectionId += 1;

      if (!isJudged || !SAYS_SOMETHING_PATTERN.test(headingLabel)) {
        rawNodes.push({
          type: "heading",
          text: headingLabel,
          section: currentSection,
          sectionId: currentSectionId,
        });
      }
      continue;
    }

    const isLabel = isStructuralClaimLabel(line);

    // "### lease.pdf" stands below "## Missing Terms", and "## lease.pdf" behind it.
    if (
      isJudged &&
      currentSection !== "differences" &&
      (isLabel ? headingDepth > 0 && headingDepth <= (currentSectionDepth || 6) : OTHER_HEADING_PATTERN.test(line))
    ) {
      currentSectionLabel = "";
    }
    if (isLabel) {
      rawNodes.push({ type: "label", text: line.trim() });
      continue;
    }

    const lineNodes = [];
    const sentences = hasLetteredLines ? line.replace(LINE_LETTER_PATTERN, "$1") : line;
    const isOneClaim = isJudged && currentSection !== "differences" ? holdsTogether : () => false;
    const rawClaims = splitIntoSentences(sentences, isJudged ? SENTENCE_SPLIT_PATTERN : CLAIM_SPLIT_PATTERN).flatMap(
      (sentence) => (!isJudged || isOneClaim(sentence) ? sentence : sentence.split(/[;；]+/))
    );

    for (const rawClaim of rawClaims) {
      const sourceRanks = extractSourceRanks(rawClaim);

      for (const coordinatedClaim of isOneClaim(rawClaim) ? [rawClaim] : splitCoordinatedClaim(rawClaim)) {
        const rawNode = {
          type: "raw_claim",
          rawText: restoreProtectedPeriods(coordinatedClaim).trim(),
          wholeSentence: restoreProtectedPeriods(rawClaim).trim(),
          section: currentSection,
          sectionId: currentSectionId,
          sectionLabel: currentSectionLabel,
          sourceRanks,
          // Not the next item of a list.
          opensParagraph: opensParagraph && !/^\s*(?:[-+•*]|\d{1,2}[.)])\s/.test(line),
        };

        rawNodes.push(rawNode);
        lineNodes.push(rawNode);
      }
    }

    opensParagraph = false;

    if (inheritSourceLabels) {
      // A donor must carry labels of its own, and must be a sentence that
      // survives as a claim (not an empty fragment).
      inheritLineSourceRanks(
        lineNodes
          .filter((node) => stripSourceLabels(node.rawText).trim() || node.sourceRanks.length > 0)
          .map((node) => Object.assign(node, { ownSourceRanks: node.sourceRanks }))
      );
    }
  }

  const claims = [];
  const nodes = [];

  for (const node of rawNodes) {
    if (node.type !== "raw_claim") {
      nodes.push(node);
      continue;
    }

    if (isStructuralClaimLabel(node.rawText)) {
      continue;
    }

    const text = stripSourceLabels(node.rawText)
      .replace(/[.!?。！？]+$/g, "")
      .trim();
    const isPartOfHeading = isJudged && SAYS_SOMETHING_PATTERN.test(node.sectionLabel);
    const claim = {
      text: isPartOfHeading ? `${node.sectionLabel}: ${text.replace(/^[-*]\s+/, "")}` : text,
      section: node.section,
      sectionId: node.sectionId,
      sectionLabel: node.sectionLabel,
      sourceRanks: node.sourceRanks,
      ...(node.sourceRanksInherited ? { sourceRanksInherited: true } : {}),
      // The sentence that was cut at "and" into this claim and others.
      ...(node.wholeSentence !== node.rawText
        ? { wholeSentence: stripSourceLabels(node.wholeSentence).trim() }
        : {}),
    };
    // Skip formatting fragments, not words removed by the retrieval stop
    // list. Otherwise "It is not." survives verbatim beside a supported fact.
    if (!text || (!claim.sourceRanks.length && !/[\p{L}\p{N}]/u.test(text))) {
      continue;
    }

    const claimIndex = claims.length;

    claims.push(claim);
    nodes.push({
      type: "claim",
      claimIndex,
      opensParagraph: node.opensParagraph,
      section: claim.section,
      sectionId: claim.sectionId,
    });
  }

  return { claims, nodes, section: { depth: currentSectionDepth, label: currentSectionLabel } };
};

export const splitAnswerClaims = (answerText = "", citations = [], options = {}) =>
  splitAnswerStructure(answerText, citations, options).claims;

export const getClaimBindingTerms = ({
  claimText = "",
  documentAttributionTerms = new Set(),
  forceComparisonClaim = false,
} = {}) => {
  if (forceComparisonClaim) {
    return [];
  }

  const factualClaim = stripClaimLeadLabel(claimText);
  const predicateMatch = CLAIM_PREDICATE_PATTERN.exec(factualClaim);

  if (!predicateMatch || predicateMatch.index === 0) {
    return [];
  }

  const genericDocumentAttributionTerms = getGenericDocumentAttributionTerms(
    factualClaim
  );

  return uniqueValues(
    extractFactTerms(
      stripClauseConnectives(factualClaim.slice(0, predicateMatch.index))
    )
  ).filter(
    (term) =>
      !documentAttributionTerms.has(term) &&
      !genericDocumentAttributionTerms.has(term) &&
      !DOCUMENT_IDENTITY_TERMS.has(term) &&
      !DOCUMENT_ATTRIBUTION_PREPOSITIONS.has(term) &&
      !COMPARISON_SCAFFOLD_TERMS.has(term)
  );
};

export const getAdditiveDetailTermGroups = ({
  claimText = "",
  documentAttributionTerms = new Set(),
} = {}) =>
  [
    ...String(claimText ?? "").matchAll(
      /\b(?:and|with|plus|including|along with|as well as)\b\s+([^,;.!?。！？]+)/gi
    ),
  ]
    .map((match) =>
      // Read as the evidence side reads its terms (extractFactTerms, whose
      // aliases make "references" "reference" there too), without the
      // connectives the evidence clause split consumes.
      extractFactTerms(stripClauseConnectives(match[1])).filter(
        (term) =>
          !documentAttributionTerms.has(term) &&
          !COMPARISON_SCAFFOLD_TERMS.has(term) &&
          !MODALITY_CLAIM_TERMS.has(term)
      )
    )
    .filter((terms) => terms.length > 0);
