import { evaluateClaimSupport } from "./agent-self-check.js";
import { filterCitationsToSourceRanks } from "./source-labels.js";
import { createStructuralClaimLabelTest, isStructuralSectionHeading } from "./self-check/attribution.js";
import { splitAnswerStructure, splitIntoSentences } from "./self-check/claims.js";
import { normalizeStructuralClaimLabel, restoreProtectedPeriods } from "./self-check/text.js";

const SOURCE_LABEL_PATTERN = /\[(?:source|来源)\s*\d+\]/gi;
const SENTENCE_END_PATTERN = /[.!?。！？]$/;
// The full stop of a sentence that has none, by the script of its last letter.
export const fullStopFor = (value) => (/\p{Script=Han}[^\p{L}]*$/u.test(value) ? "。" : ".");

export const GROUNDED_ABSTENTION_TEXT =
  "I do not have enough citation-backed evidence to answer reliably.";

const hasText = (value) => typeof value === "string" && value.trim().length > 0;

export const buildGroundedAbstention = ({
  answerText = "",
  claimSupport,
} = {}) => ({
  text: GROUNDED_ABSTENTION_TEXT,
  changed: String(answerText ?? "").trim() !== GROUNDED_ABSTENTION_TEXT,
  abstained: true,
  removedClaims: (claimSupport?.claims ?? [])
    .filter((claim) => !claim.supported && !claim.heading)
    .map((claim) => claim.text)
    .filter(Boolean),
  claimSupport,
});

const normalizeSourceLabel = (citation, index) => {
  const rank = Number.isFinite(Number(citation?.rank))
    ? Number(citation.rank)
    : Math.max(index, 0) + 1;

  return `[Source ${rank}]`;
};

const buildSourceLabelSuffix = (citations = [], allCitations = citations) =>
  citations
    .map((citation) =>
      normalizeSourceLabel(citation, allCitations.indexOf(citation))
    )
    .filter(Boolean)
    .join(" ");

const stripSourceLabels = (value = "") =>
  String(value ?? "").replace(SOURCE_LABEL_PATTERN, "").trim();

const normalizeHeadingText = (value = "") => normalizeStructuralClaimLabel(value);

const isPreservedHeading = (value = "") =>
  isStructuralSectionHeading(normalizeHeadingText(value));

export const normalizeGroundedClaimSupportForHeadings = (claimSupport) => {
  const claims = (claimSupport.claims ?? []).map((claim) =>
    !claim.supported && isPreservedHeading(claim.text)
      ? {
          ...claim,
          supported: true,
          heading: true,
          missingAnchors: [],
        }
      : claim
  );
  const unsupportedClaimCount = claims.filter((claim) => !claim.supported).length;

  return {
    ...claimSupport,
    supportedClaimCount: claims.filter(
      (claim) => claim.supported && !claim.heading
    ).length,
    unsupportedClaimCount,
    claims,
  };
};

export const normalizeClaimSupportForHeadings =
  normalizeGroundedClaimSupportForHeadings;

const ensureTerminalPunctuation = (value = "") =>
  SENTENCE_END_PATTERN.test(value)
    ? value
    : value + fullStopFor(value);

// Exported for answer drafts, so a streamed sentence reads exactly as the
// finalizer would write it.
export const formatSupportedClaim = ({ claim, citations }) => {
  const stripped = stripSourceLabels(claim.text)
    .replace(/^[-*]\s+/, "")
    .trim();

  if (!hasText(stripped)) {
    return "";
  }

  // A sentence cut at ", and" ends in the comma.
  const sentence = ensureTerminalPunctuation(stripped.replace(/[,;:，；：、]+$/u, ""));
  const verifiedSourceRanks = claim.supportedSourceRanks ?? [];
  const supportingCitations = filterCitationsToSourceRanks({
    sourceRanks: verifiedSourceRanks,
    citations,
  });
  const sourceLabelSuffix = buildSourceLabelSuffix(supportingCitations, citations);

  return sourceLabelSuffix ? `${sentence} ${sourceLabelSuffix}` : sentence;
};

const buildFinalizedText = ({ claimSupport, citations, nodes = [] }) => {
  const supportedClaims = claimSupport.claims.filter((claim) => claim.supported);
  const supportedEvidenceClaims = supportedClaims.filter((claim) => !claim.heading);
  const supportedDifferenceSectionIds = new Set(
    supportedEvidenceClaims
      .filter((claim) => claim.section === "differences")
      .map((claim) => claim.sectionId)
  );

  if (supportedEvidenceClaims.length === 0) {
    return GROUNDED_ABSTENTION_TEXT;
  }

  if (nodes.length === 0) {
    return supportedEvidenceClaims
      .map((claim) => formatSupportedClaim({ claim, citations }))
      .filter(Boolean)
      .join("\n");
  }

  const finalizedLines = [];
  // The name of a document, and the claims kept below it so far.
  let label = null;
  const placeLabel = () => {
    const names = ({ supportedSourceRanks: sourceRanks }) =>
      createStructuralClaimLabelTest(filterCitationsToSourceRanks({ sourceRanks, citations }))(label.text);

    // Not above a claim about another document.
    if (label?.claims.length > 0 && label.claims.every(names)) {
      finalizedLines.splice(label.index, 0, label.text);
    }
  };

  for (const node of nodes) {
    if (node.type === "label") {
      placeLabel();
      label = { claims: [], index: finalizedLines.length, text: node.text };
      continue;
    }

    if (node.type === "heading") {
      placeLabel();
      label = null;

      if (
        node.section !== "differences" ||
        supportedDifferenceSectionIds.has(node.sectionId)
      ) {
        finalizedLines.push(node.text);
      }

      continue;
    }

    const claim = claimSupport.claims[node.claimIndex];

    if (!claim?.supported || claim.heading) {
      continue;
    }

    const formattedClaim = formatSupportedClaim({ claim, citations });

    if (formattedClaim) {
      finalizedLines.push(formattedClaim);
      label?.claims.push(claim);
    }
  }

  placeLabel();

  return finalizedLines.join("\n");
};

/** The answer as it is written, without the sentences of these claims. */
const leaveOutClaims = (text, claims) => {
  const left = new Set(claims.map((claim) => claim.text));

  return text
    .split("\n")
    .map((line) => {
      const sentences = splitIntoSentences(line);
      const kept = sentences.filter(
        (sentence) => !left.has(stripSourceLabels(sentence).replace(/[.!?。！？]+$/, "").trim())
      );

      return kept.length === sentences.length ? line : restoreProtectedPeriods(kept.join(" "));
    })
    .join("\n")
    .trim();
};

export const finalizeGroundedAnswer = ({
  answerText = "",
  citations = [],
  evidenceCitations = citations,
  comparisonAnalysisSummary = null,
  // Precomputed support for the same text and evidence, e.g. after the claim
  // judge (self-check/claim-judge.js); evaluated here otherwise.
  claimSupport: precomputedClaimSupport = null,
} = {}) => {
  const text = String(answerText ?? "").trim();
  // The claims of an answer that holds with its lists read out are those of the reading.
  const { reading = text, ...claimSupport } =
    precomputedClaimSupport ??
    evaluateClaimSupport({
      answerText: text,
      citations: evidenceCitations,
      comparisonAnalysisSummary,
    });
  const structure = splitAnswerStructure(reading, evidenceCitations);

  if (!hasText(text) || citations.length === 0) {
    return {
      text,
      changed: false,
      abstained: false,
      removedClaims: [],
      claimSupport,
    };
  }

  if (!claimSupport.checked) {
    const containsOnlyHeadings =
      structure.claims.length === 0 &&
      structure.nodes.some((node) => node.type === "heading");

    return containsOnlyHeadings
      ? {
          text: GROUNDED_ABSTENTION_TEXT,
          changed: true,
          abstained: true,
          removedClaims: [],
          claimSupport,
        }
      : {
          text,
          changed: false,
          abstained: false,
          removedClaims: [],
          claimSupport,
        };
  }

  const normalizedClaimSupport =
    normalizeGroundedClaimSupportForHeadings(claimSupport);
  const structureNodes =
    structure.claims.length === normalizedClaimSupport.claims.length
      ? structure.nodes
      : [];
  const unsupportedClaims = normalizedClaimSupport.claims.filter(
    (claim) => !claim.supported
  );
  const supportedEvidenceClaimCount = normalizedClaimSupport.claims.filter(
    (claim) => claim.supported && !claim.heading
  ).length;

  if (unsupportedClaims.length === 0) {
    if (
      normalizedClaimSupport.claims.length > 0 &&
      supportedEvidenceClaimCount === 0
    ) {
      return {
        text: buildFinalizedText({
          claimSupport: normalizedClaimSupport,
          citations,
          nodes: structureNodes,
        }),
        changed: true,
        abstained: true,
        removedClaims: [],
        claimSupport: normalizedClaimSupport,
      };
    }

    return {
      text,
      changed: false,
      abstained: false,
      removedClaims: [],
      claimSupport: normalizedClaimSupport,
    };
  }

  // Only a "Yes." can be left over in a reading, and the list below it can stay a list.
  const listText = reading === text ? text : leaveOutClaims(text, unsupportedClaims);

  return {
    text:
      listText === text
        ? buildFinalizedText({
            claimSupport: normalizedClaimSupport,
            citations,
            nodes: structureNodes,
          })
        : listText,
    changed: true,
    abstained: supportedEvidenceClaimCount === 0,
    removedClaims: unsupportedClaims.map((claim) => claim.text),
    claimSupport: normalizedClaimSupport,
  };
};

export const finalizeAgentAnswer = finalizeGroundedAnswer;
