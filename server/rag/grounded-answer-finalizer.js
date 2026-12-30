import { evaluateClaimSupport } from "./agent-self-check.js";
import { filterCitationsToSourceRanks } from "./source-labels.js";
import { isLabelOfSources, isStructuralSectionHeading } from "./self-check/attribution.js";
import { splitAnswerStructure } from "./self-check/claims.js";
import { normalizeStructuralClaimLabel } from "./self-check/text.js";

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

/**
 * Whether the name of a document stands above a claim that does not cite it. Behind the first claims below it, a new
 * paragraph or a heading can close the answer.
 */
const hasWrongLabel = ({ citations, claims, nodes }) => {
  let label = null;
  let isEmpty = true;

  return nodes.some((node) => {
    if (node.type === "label") {
      [label, isEmpty] = [node.text, true];
      return false;
    }
    if (!isEmpty && (node.type === "heading" || node.opensParagraph)) {
      label = null;
    }
    if (node.type === "heading") {
      return false;
    }

    const { supported, supportedSourceRanks: sourceRanks } = claims[node.claimIndex];

    isEmpty = false;
    return label !== null && supported && !isLabelOfSources({ citations, label, sourceRanks });
  });
};

// "Gaps: The size of a passage is not defined": the judged reading gives such a heading to each claim below it.
const hasOwnHeading = ({ sectionLabel, text }) => Boolean(sectionLabel) && text.startsWith(`${sectionLabel}: `);

/**
 * The claims to write. A sentence cut at "and" whose parts all hold with the same sources is one sentence again:
 * "limits them to two sites" alone has no subject. `written`: the claims as splitAnswerStructure has cut them.
 */
const joinSentenceParts = (claims, written) => {
  const joined = [...claims];

  for (let start = 0, end; start < claims.length; start = end) {
    const { wholeSentence } = written[start];

    for (end = start + 1; wholeSentence && written[end]?.wholeSentence === wholeSentence; end += 1);

    const parts = claims.slice(start, end);

    const hasOneSource = ({ heading, supported, supportedSourceRanks }) =>
      supported && !heading && String(supportedSourceRanks) === String(parts[0].supportedSourceRanks);

    if (parts.length > 1 && parts.every(hasOneSource)) {
      joined.fill({ supported: false }, start, end);
      joined[start] = {
        ...parts[0],
        text: `${hasOwnHeading(parts[0]) ? `${parts[0].sectionLabel}: ` : ""}${wholeSentence.replace(/^[-*]\s+|\s*[.!?。！？]+$/g, "")}`,
      };
    }
  }

  return joined;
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
      isLabelOfSources({ citations, label: label.text, sourceRanks });

    // Not above a claim about another document.
    if (label?.claims.length > 0 && label.claims.every(names)) {
      finalizedLines.splice(label.index, 0, { text: label.text });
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
        // "Contract Summary" above "Parties" is the title of the answer.
        finalizedLines.push({ isHeading: node !== nodes[0] || nodes[1]?.type !== "heading", text: node.text });
      }

      continue;
    }

    const claim = claimSupport.claims[node.claimIndex];

    if (!claim?.supported || claim.heading) {
      continue;
    }

    const formattedClaim = formatSupportedClaim({ claim, citations });

    if (formattedClaim) {
      finalizedLines.push({ hasOwnHeading: hasOwnHeading(claim), text: formattedClaim });
      label?.claims.push(claim);
    }
  }

  placeLabel();

  // A heading stays only where something is left below it.
  return finalizedLines
    .filter(({ isHeading }, index) => {
      const below = finalizedLines[index + 1];

      return !isHeading || (below && !below.isHeading && !below.hasOwnHeading);
    })
    .map(({ text }) => text)
    .join("\n");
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
  // listText: this answer holds with its lists read out, and nodes: where the claims of
  // that reading stand (self-check/list-reading.js).
  const { listText, nodes, ...claimSupport } =
    precomputedClaimSupport ??
    evaluateClaimSupport({
      answerText: text,
      citations: evidenceCitations,
      comparisonAnalysisSummary,
    });
  const structure = splitAnswerStructure(text, evidenceCitations, { isJudged: Boolean(claimSupport.judge) });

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
  const allNodes =
    nodes ??
    (structure.claims.length === normalizedClaimSupport.claims.length
      ? structure.nodes
      : []);
  const written =
    allNodes === structure.nodes
      ? { ...normalizedClaimSupport, claims: joinSentenceParts(normalizedClaimSupport.claims, structure.claims) }
      : normalizedClaimSupport;
  const isMislabelled = Boolean(claimSupport.judge) && hasWrongLabel({ citations, claims: normalizedClaimSupport.claims, nodes: allNodes });
  // Without the wrong name, its claims would stand below the one before: no name stays.
  const structureNodes = isMislabelled ? allNodes.filter(({ type }) => type !== "label") : allNodes;
  const unsupportedClaims = normalizedClaimSupport.claims.filter(
    (claim) => !claim.supported
  );
  const supportedEvidenceClaimCount = normalizedClaimSupport.claims.filter(
    (claim) => claim.supported && !claim.heading
  ).length;

  if (unsupportedClaims.length === 0) {
    const hasNoEvidence =
      normalizedClaimSupport.claims.length > 0 &&
      supportedEvidenceClaimCount === 0;

    if (hasNoEvidence || isMislabelled) {
      return {
        text: buildFinalizedText({
          claimSupport: written,
          citations,
          nodes: structureNodes,
        }),
        changed: true,
        abstained: hasNoEvidence,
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

  return {
    text:
      listText ??
      buildFinalizedText({
        claimSupport: written,
        citations,
        nodes: structureNodes,
      }),
    changed: true,
    abstained: supportedEvidenceClaimCount === 0,
    // The claim that is a whole answer with lists has several lines: each statement of it is a claim as well.
    removedClaims: unsupportedClaims.map((claim) => claim.text).filter((claimText) => !claimText.includes("\n")),
    claimSupport: normalizedClaimSupport,
  };
};

export const finalizeAgentAnswer = finalizeGroundedAnswer;
