import {
  getClaimJudgeMode,
  isClaimSourceInheritanceEnabled,
} from "../config.js";
import { judgeClaimSupport } from "./claim-judge.js";
import { filterCitationsToSourceRanks } from "../source-labels.js";
import { attachRetrievedEvidence } from "../citations.js";
import {
  getCitationDocIds,
  getCitationIdentity,
  getExplicitlyAttributedCitationIdentities,
  hasCheckableCitationText,
} from "./attribution.js";
import { splitAnswerClaims } from "./claims.js";
import { readListsOut } from "./list-reading.js";
import { writeClaimLikeSources, writeInOneNotation } from "./notation.js";
import {
  combineRelationSupportChecks,
  evaluateAgreementClaimSupport,
  evaluateClaimAgainstCitations,
  evaluateContrastClaimSupport,
  evaluateDifferenceSectionSupport,
  evaluateExclusiveClaimSupport,
  evaluateNoDifferenceClaimSupport,
} from "./support.js";
import {
  haveSameValues,
  normalizeEvidenceText,
  uniqueValues,
} from "./text.js";
import { buildEvidenceGaps, getBlockingClaims } from "./gaps.js";
import { getName, isSaidInSameWords } from "./wording.js";
import {
  buildClaimSupportContentKey,
  copyStructured,
  createSelfCheckEvidenceContext,
  getActiveSelfCheckEvidenceContext,
  getClaimSupportInputId,
  isSelfCheckEvidenceContext,
  memoizeInEvidenceContext,
  notifyClaimSupportObserver,
  runWithSelfCheckEvidenceContext,
} from "./evidence-context.js";

// The result of the word check for a claim put together from several lines
// (list-reading.js): only the claim judge can say whether it holds.
const NOT_BY_WORDS = { anchors: [], missingAnchors: [], supported: false, tokenOverlap: 0 };

/**
 * "5 percent" where the source has "5%": what the word check refuses as written is read again in the notation of the source.
 * That can hide a figure ("叁万元"), so it has to hold with both in one notation as well.
 */
const evaluateClaimInAnyNotation = (input) => {
  const asWritten = evaluateClaimAgainstCitations(input);

  if (asWritten.supported) {
    return asWritten;
  }

  const likeSources = writeClaimLikeSources(input);

  if (likeSources.claimText === input.claimText && likeSources.wholeSentence === (input.wholeSentence ?? input.claimText)) {
    return asWritten;
  }

  const support = evaluateClaimAgainstCitations(likeSources);

  return support.supported && evaluateClaimAgainstCitations(writeInOneNotation(input)).supported
    ? {
        ...support,
        anchors: asWritten.anchors,
        // The whole claim says whose sentence it is: file names keep their own notation.
        copyIntroduction: support.copyIntroduction === null ? null : input.claimText,
      }
    : asWritten;
};

/**
 * The words of a claim can all be in its source and the claim be wrong. With a judge to ask (`isLeftToJudge`), it holds
 * for its words only where a source says it in the same words (wording.js).
 */
const evaluateClaimWords = ({ isLeftToJudge, ...input }) => {
  const support = evaluateClaimInAnyNotation(input);

  return !support.supported || !isLeftToJudge || isSaidInSameWords(input)
    ? support
    : { ...support, missingAnchors: ["wording"], supported: false };
};

/**
 * `evidenceContext` (self-check/evidence-context.js) shares exact memos across
 * calls that belong to one /chat, or to one streamed answer's drafts; without
 * one, each call gets its own. With the same content key (answer text,
 * citations with their evidence, comparison summary, flags) a context returns
 * a copy of the earlier result, and a claim it has checked before against the
 * same citations, summary and flags -- same text, section and source ranks --
 * is not checked again.
 *
 * The answer is checked as it is written, line by line. When a claim in it
 * blocks, it is checked once more with its lists read out as sentences
 * (list-reading.js). That result counts only if no claim in it blocks, and
 * brings the text to deliver: `listText`. `nodes`: where its claims stand
 * between the headings, for what is left of it when it does not hold.
 */
export const evaluateClaimSupport = ({ evidenceContext = null, ...answer } = {}) => {
  const input = { ...answer, evidenceContext: getEvidenceContext(evidenceContext) };
  const asWritten = evaluateWrittenClaims(input);
  const readOut = holds(asWritten) ? null : evaluateReadOutClaims(input);

  return readOut && holds(readOut) ? readOut : asWritten;
};

const getEvidenceContext = (evidenceContext) =>
  isSelfCheckEvidenceContext(evidenceContext)
    ? evidenceContext
    : getActiveSelfCheckEvidenceContext() ?? createSelfCheckEvidenceContext();

const holds = ({ checked, claims }) => checked && getBlockingClaims(claims).length === 0;

// RAG_CLAIM_SOURCE_INHERITANCE applies to answers that are not comparisons; a
// comparison answer is checked as before.
const inheritsSourceLabels = (comparisonAnalysisSummary) =>
  !comparisonAnalysisSummary && isClaimSourceInheritanceEnabled();

/** The check of an answer whose lists are read out; null for one that has no such reading. */
const evaluateReadOutClaims = ({ answerText, citations, comparisonAnalysisSummary, evidenceContext, isJudged }) => {
  // Comparisons have checks of their own.
  const reading = comparisonAnalysisSummary
    ? null
    : readListsOut({ answerText, citations, isJudged, shareLabels: inheritsSourceLabels(comparisonAnalysisSummary) });

  return (
    reading && {
      ...evaluateWrittenClaims({ citations, claims: reading.claims, evidenceContext, isJudged }),
      listText: reading.text,
      nodes: reading.nodes,
    }
  );
};

/**
 * evaluateClaimSupport without the second reading, for an answer that is still
 * being written. `claims`: check these, not the ones of a text. `isJudged`: the
 * claim judge reads what is refused here, so a claim in other words than its
 * source is left to it.
 */
export const evaluateWrittenClaims = ({
  answerText = "",
  citations = [],
  claims = null,
  comparisonAnalysisSummary = null,
  evidenceContext = null,
  isJudged = false,
} = {}) => {
  const context = getEvidenceContext(evidenceContext);
  const result = runWithSelfCheckEvidenceContext(context, () => {
    const inheritSourceLabels = inheritsSourceLabels(comparisonAnalysisSummary);
    const inputId = getClaimSupportInputId({
      citations,
      comparisonAnalysisSummary,
      flags: [inheritSourceLabels, isJudged],
    });

    return memoizeInEvidenceContext(
      "claimSupport",
      buildClaimSupportContentKey(inputId, claims ?? answerText),
      () =>
        computeClaimSupport({
          citations,
          claims: claims ?? splitAnswerClaims(answerText, citations, { inheritSourceLabels, isJudged }),
          comparisonAnalysisSummary,
          inputId,
          isJudged,
        }),
      copyStructured
    );
  });

  notifyClaimSupportObserver(
    { answerText, citations, claims, comparisonAnalysisSummary, evidenceContext, isJudged },
    result
  );

  return result;
};

const computeClaimSupport = ({ citations, claims, comparisonAnalysisSummary, inputId, isJudged }) => {
  const citationRankEntries = citations.map((citation, index) => {
    const explicitRank = Number(citation?.rank);
    const rank =
      Number.isInteger(explicitRank) && explicitRank > 0
        ? explicitRank
        : index + 1;

    return { citation, rank };
  });
  const citationRankCounts = citationRankEntries.reduce((counts, entry) => {
    counts.set(entry.rank, (counts.get(entry.rank) ?? 0) + 1);
    return counts;
  }, new Map());
  const citationByRank = new Map();

  for (const entry of citationRankEntries) {
    if (!citationByRank.has(entry.rank)) {
      citationByRank.set(entry.rank, entry.citation);
    }
  }

  if (claims.length === 0) {
    return {
      checked: false,
      supportedClaimCount: 0,
      unsupportedClaimCount: 0,
      claims: [],
    };
  }

  // One claim's check reads the claim as split from the answer (its text,
  // section and source ranks) and the input behind inputId, never the claims
  // around it: the Differences pairing below is what reads its neighbours.
  const checkClaim = (claim) => {
    const {
      text: claimText,
      isJoined = false,
      isOnly = false,
      itemCounts,
      opener,
      section,
      sectionId,
      sectionLabel,
      sourceRanks,
      sourceRanksInherited,
      wholeSentence,
    } = claim;
    // The judge takes no claim of a Differences section, and can say nothing of "1". But "2:1" is not "1:2".
    const isLeftToJudge = isJudged && section !== "differences" && /\p{L}|\d\s*[:/]\s*\d|\d\.\d+\.\d/u.test(claimText);
    const missingSourceRanks = sourceRanks.filter(
      (rank) => !citationByRank.has(rank)
    );
    const ambiguousSourceRanks = sourceRanks.filter(
      (rank) => (citationRankCounts.get(rank) ?? 0) > 1
    );
    const scopedCitations =
      sourceRanks.length > 0
        ? sourceRanks
            .map((rank) => citationByRank.get(rank))
            .filter(Boolean)
        : citations;
    const scopedCitationIdentities = new Set(
      scopedCitations.map((citation, index) =>
        getCitationIdentity(citation, index)
      )
    );
    const checkAgainst = (evidence) =>
      isJoined
        ? NOT_BY_WORDS
        : evaluateClaimWords({
            claimText,
            wholeSentence,
            citations: evidence,
            documentLabelCitations: citations,
            // The quotes of a comparison are cut at semicolons.
            // shortcut: a part of "... does not mean that: ...; ..." then holds
            // without the words that open the list. Check the parts of one sentence
            // together if comparison answers turn out to leave those words out.
            allowCopiedParts: Boolean(comparisonAnalysisSummary),
            isLeftToJudge,
            isOnly,
          });
    const defaultSupport = checkAgainst(scopedCitations);
    const supportByRank = new Map(
      sourceRanks
        .filter((rank) => citationRankCounts.get(rank) === 1)
        // With one scoped citation this is the defaultSupport call again, with
        // the same arguments: reuse its answer.
        .map((rank) => [
          rank,
          scopedCitations.length === 1 ? defaultSupport : checkAgainst([citationByRank.get(rank)]),
        ])
    );
    // Every source it cites has this sentence word for word, so it holds
    // whatever it names or relates ("All contracts ...", "... in 2026"). Only
    // the words before it ("contract-b states") say whose sentence it is.
    const isCopy =
      sourceRanks.length > 0 &&
      sourceRanks.every((rank) => (supportByRank.get(rank)?.copyIntroduction ?? null) !== null);
    const explicitlyAttributedCitationIdentities =
      getExplicitlyAttributedCitationIdentities({
        claimText: isCopy ? defaultSupport.copyIntroduction : claimText,
        citations,
      });
    const explicitlyAttributedCitationIdentitySet = new Set(
      explicitlyAttributedCitationIdentities
    );
    const misattributedCitationIdentities =
      explicitlyAttributedCitationIdentities.filter(
        (identity) => !scopedCitationIdentities.has(identity)
      );
    const noDifferenceSupport = evaluateNoDifferenceClaimSupport({
      claimText,
      comparisonAnalysisSummary,
      scopedCitations,
      sourceRanks,
    });
    // What relates several documents is in the words of none of them.
    const relationSupport = combineRelationSupportChecks([
      noDifferenceSupport,
      ...(isCopy || isJoined || isLeftToJudge
        ? []
        : [
            evaluateContrastClaimSupport({ claimText, scopedCitations, sourceRanks }),
            evaluateAgreementClaimSupport({ claimText, scopedCitations, sourceRanks }),
            evaluateExclusiveClaimSupport({
              allCitations: citations,
              claimText,
              scopedCitations,
              sourceRanks,
            }),
          ]),
    ]);
    const tokenOverlap =
      relationSupport?.tokenOverlap ?? defaultSupport.tokenOverlap;
    const missingAnchors =
      relationSupport?.missingAnchors ?? defaultSupport.missingAnchors;
    const individuallySupportedSourceRanks = sourceRanks.filter((rank) => {
      const citation = citationByRank.get(rank);

      return (
        Boolean(supportByRank.get(rank)?.supported) &&
        (explicitlyAttributedCitationIdentitySet.size === 0 ||
          explicitlyAttributedCitationIdentitySet.has(
            getCitationIdentity(citation, citations.indexOf(citation))
          ))
      );
    });
    const verifiedSourceRanks = (relationSupport
      ? uniqueValues([
          ...relationSupport.supportedSourceRanks,
          ...individuallySupportedSourceRanks,
        ])
      : individuallySupportedSourceRanks
    ).sort((left, right) => left - right);
    const explicitSourcesArePrecise =
      sourceRanks.length === 0 || haveSameValues(sourceRanks, verifiedSourceRanks);
    const supported =
      sourceRanks.length > 0 &&
      missingSourceRanks.length === 0 &&
      ambiguousSourceRanks.length === 0 &&
      misattributedCitationIdentities.length === 0 &&
      explicitSourcesArePrecise &&
      (relationSupport?.supported ?? defaultSupport.supported);
    const supportedSourceRanks = supported ? verifiedSourceRanks : [];
    const supportedCitedDocIds = uniqueValues(
      supportedSourceRanks.map(
        (rank) => normalizeEvidenceText(citationByRank.get(rank)?.docId)
      )
    );

    const checkedClaim = {
      text: claimText,
      ...(itemCounts ? { itemCounts, opener } : {}),
      section,
      sectionId,
      sectionLabel,
      supported,
      tokenOverlap,
      anchors: relationSupport?.anchors ?? defaultSupport.anchors,
      sourceRanks,
      ...(sourceRanksInherited ? { sourceRanksInherited: true } : {}),
      citedDocIds: [...getCitationDocIds(scopedCitations)],
      verifiedSourceRanks,
      supportedSourceRanks,
      supportedCitedDocIds,
      missingSourceRanks,
      ambiguousSourceRanks,
      misattributedCitationIdentities,
      missingAnchors,
    };

    return {
      checkedClaim,
      noDifferenceSupported: Boolean(noDifferenceSupport?.supported),
    };
  };
  const supportedNoDifferenceClaimIndexes = new Set();
  // So a context keeps a claim's check for a later one that splits the same
  // claim from the same input, such as the next prefix of a streamed answer.
  let checkedClaims = claims.map((splitClaim, claimIndex) => {
    const isOnly = claims.length === 1 && !splitClaim.sectionLabel && getName(splitClaim.text);
    const claim = isOnly ? { ...splitClaim, isOnly: true } : splitClaim;
    const { checkedClaim, noDifferenceSupported } = memoizeInEvidenceContext(
      "claimCheck",
      buildClaimSupportContentKey(inputId, claim),
      () => checkClaim(claim),
      copyStructured
    );

    if (noDifferenceSupported) {
      supportedNoDifferenceClaimIndexes.add(claimIndex);
    }

    return checkedClaim;
  });
  const differenceClaimIndexesBySection = new Map();

  claims.forEach((claim, index) => {
    if (
      claim.section !== "differences" ||
      supportedNoDifferenceClaimIndexes.has(index)
    ) {
      return;
    }

    const sectionKey = claim.sectionId ?? "legacy-differences";
    const sectionIndexes =
      differenceClaimIndexesBySection.get(sectionKey) ?? [];

    sectionIndexes.push(index);
    differenceClaimIndexesBySection.set(sectionKey, sectionIndexes);
  });

  const invalidDifferenceClaimIndexes = new Set();

  for (const sectionIndexes of differenceClaimIndexesBySection.values()) {
    const sectionSupported =
      sectionIndexes.every((index) => checkedClaims[index]?.supported) &&
      evaluateDifferenceSectionSupport({
        claims: sectionIndexes.map((index) => claims[index]),
        citations,
      });

    if (!sectionSupported) {
      sectionIndexes.forEach((index) =>
        invalidDifferenceClaimIndexes.add(index)
      );
    }
  }

  if (invalidDifferenceClaimIndexes.size > 0) {
    checkedClaims = checkedClaims.map((claim, index) =>
      invalidDifferenceClaimIndexes.has(index)
        ? {
            ...claim,
            supported: false,
            supportedSourceRanks: [],
            supportedCitedDocIds: [],
            missingAnchors: uniqueValues([
              ...claim.missingAnchors,
              "substantive_contrast",
            ]),
          }
        : claim
    );
  }
  const unsupportedClaimCount = checkedClaims.filter((claim) => !claim.supported).length;

  return {
    checked: true,
    supportedClaimCount: checkedClaims.length - unsupportedClaimCount,
    unsupportedClaimCount,
    claims: checkedClaims,
  };
};

export const evaluateAnswerEvidence = ({
  answerLabel = "Document answer",
  answerText = "",
  citations = [],
  comparisonAnalysisSummary = null,
  docIds = [],
  emptyAnswerReason = `${answerLabel} is empty.`,
  initialReasons = [],
  missingCheckableCitationReason = `${answerLabel} citations do not include checkable evidence text.`,
  missingCitationReason = `${answerLabel} has no citations.`,
  normalizeClaimSupport = (claimSupport) => claimSupport,
  requireCheckableCitationText = false,
  requireDocCoverage = true,
  // The most documents the citations must cover (fewer when docIds has fewer).
  maxRequiredDocCoverage = 2,
  retryRecommended = false,
  unsupportedClaimReason = (claimCount) =>
    `${claimCount} answer claim${claimCount === 1 ? "" : "s"} lacks citation support.`,
  // Precomputed support, e.g. after the claim judge; evaluated here otherwise.
  claimSupport: precomputedClaimSupport = null,
  evidenceContext = null,
} = {}) => {
  const safeCitations = Array.isArray(citations) ? citations : [];
  const safeDocIds = Array.isArray(docIds) ? docIds : [];
  const requiredDocCoverage = requireDocCoverage
    ? Math.min(Math.max(safeDocIds.length, 1), maxRequiredDocCoverage)
    : 0;
  // The text is for the finalizer; this result goes into traces.
  const { listText: _listText, nodes: _nodes, ...claimSupport } = normalizeClaimSupport(
    precomputedClaimSupport ??
      evaluateClaimSupport({
        answerText,
        citations: safeCitations,
        comparisonAnalysisSummary,
        evidenceContext,
      })
  );
  const answerCitations = filterCitationsToSourceRanks({
    sourceRanks: claimSupport.claims.flatMap(
      (claim) => claim.supportedSourceRanks ?? []
    ),
    citations: safeCitations,
  });
  const citedDocIds = getCitationDocIds(answerCitations);
  const reasons = [...initialReasons];

  if (!normalizeEvidenceText(answerText)) {
    reasons.push(emptyAnswerReason);
  }

  if (safeCitations.length === 0) {
    reasons.push(missingCitationReason);
  }

  if (requireCheckableCitationText && !hasCheckableCitationText(safeCitations)) {
    reasons.push(missingCheckableCitationReason);
  }

  if (requiredDocCoverage > 0 && citedDocIds.size < requiredDocCoverage) {
    reasons.push(
      `Citations cover ${citedDocIds.size} of ${requiredDocCoverage} required documents.`
    );
  }

  const blockingClaimCount = getBlockingClaims(claimSupport.claims).length;

  if (blockingClaimCount > 0) {
    reasons.push(unsupportedClaimReason(blockingClaimCount));
  }

  const result = {
    answerLabel,
    citationCount: safeCitations.length,
    citedDocCount: citedDocIds.size,
    claimSupport,
    passed: reasons.length === 0,
    reasons,
    requiredCitationCount: 1,
    requiredDocCoverage,
    retryRecommended,
  };

  return {
    ...result,
    gaps: buildEvidenceGaps(result),
  };
};

export const evaluateDocumentEvidence = ({
  ragResult,
  docIds = [],
  maxRequiredDocCoverage = 2,
  claimSupport = null,
  evidenceContext = null,
} = {}) => {
  if (!ragResult?.ok) {
    return {
      passed: false,
      retryRecommended: false,
      reasons: ["Document RAG failed."],
      citationCount: 0,
      citedDocCount: 0,
      requiredCitationCount: 1,
      requiredDocCoverage: Math.min(Math.max(docIds.length, 1), maxRequiredDocCoverage),
      gaps: [
        {
          type: "skill_failure",
          severity: "blocking",
          message: "Document RAG failed.",
        },
      ],
    };
  }

  const value = ragResult.value ?? {};
  const verificationCitations = attachRetrievedEvidence({
    citations: value.citations ?? [],
    retrievedContexts: value.retrievedContexts ?? [],
  });
  const result = evaluateAnswerEvidence({
    answerLabel: "Document answer",
    answerText: value.text,
    citations: verificationCitations,
    claimSupport,
    comparisonAnalysisSummary: value.comparisonAnalysisSummary,
    docIds,
    emptyAnswerReason: "Document answer is empty.",
    evidenceContext,
    initialReasons: value.abstained
      ? ["Document RAG explicitly reported insufficient evidence."]
      : [],
    maxRequiredDocCoverage,
    missingCitationReason: "Document answer has no citations.",
    requireDocCoverage: true,
    retryRecommended: false,
  });
  const retryRecommended = !result.passed && !value.abstained && ragResult.ok;

  return {
    ...result,
    retryRecommended,
  };
};

/**
 * evaluateClaimSupport with the claim judge. An answer with lists is judged as it is read out: an item can stand in the
 * source and still not belong below its line, so what holds as written need not hold. When the reading does not hold
 * either, the statements of it that do are what is left, and there is no text to deliver.
 */
export const judgeAnswerClaims = async (answer = {}) => {
  const { citations, comparisonAnalysisSummary } = answer;

  if (getClaimJudgeMode() !== "llm") {
    return evaluateClaimSupport(answer);
  }

  // A comparison has checks of its own. The judge reads one that they do not confirm.
  const asComparison = comparisonAnalysisSummary && evaluateClaimSupport(answer);

  if (asComparison && holds(asComparison)) {
    return asComparison;
  }

  const input = { ...answer, evidenceContext: getEvidenceContext(answer.evidenceContext), isJudged: true };
  const asWritten = evaluateWrittenClaims(input);
  const readOut = evaluateReadOutClaims(input);
  const { listText, nodes, ...judged } = await judgeClaimSupport({
    citations,
    // Where both hold, the claims as written stay: the trace shows the section of each.
    claimSupport: readOut && !(holds(asWritten) && holds(readOut)) ? readOut : asWritten,
  });

  if (holds(judged)) {
    return listText === undefined ? judged : { ...judged, listText, nodes };
  }

  // The claim that is the whole answer, the last one and the only one of several lines, says nothing more once a part of
  // it falls. Where only it falls, a line above a list is what is wrong: "Both are old:", "There are two conditions:".
  const claims = judged.claims.filter(({ text }) => !text.includes("\n"));
  const isWholeWrong = getBlockingClaims(claims).length === 0;
  const placed = nodes?.map((node) => {
    const claim = claims[node.claimIndex];

    if (!claim?.itemCounts || (claim.supported && !claim.isCounted && !isWholeWrong)) {
      return node;
    }

    // An item that a source has by itself stays, whatever the line above it says.
    const item = asWritten.claims.find(({ supported, text }) => supported && claim.text.endsWith(`: ${text.replace(/^[-*]\s+/, "")}`));

    claims[node.claimIndex] = { ...claim, supported: false };
    return item ? { ...node, claimIndex: claims.push(item) - 1 } : node;
  });
  const supportedClaimCount = claims.filter(({ supported }) => supported).length;

  return {
    ...judged,
    ...(placed && { nodes: placed }),
    claims,
    supportedClaimCount,
    unsupportedClaimCount: claims.length - supportedClaimCount,
  };
};

/**
 * evaluateDocumentEvidence with the claim judge. With the judge off this is
 * exactly evaluateDocumentEvidence.
 */
export const evaluateDocumentEvidenceWithJudge = async ({
  ragResult,
  docIds = [],
  maxRequiredDocCoverage,
  evidenceContext = null,
} = {}) => {
  if (getClaimJudgeMode() !== "llm" || !ragResult?.ok) {
    return evaluateDocumentEvidence({
      docIds,
      evidenceContext,
      maxRequiredDocCoverage,
      ragResult,
    });
  }

  const value = ragResult.value ?? {};
  const citations = attachRetrievedEvidence({
    citations: value.citations ?? [],
    retrievedContexts: value.retrievedContexts ?? [],
  });
  const claimSupport = await judgeAnswerClaims({
    answerText: value.text,
    citations,
    comparisonAnalysisSummary: value.comparisonAnalysisSummary,
    evidenceContext,
  });

  return evaluateDocumentEvidence({
    claimSupport,
    docIds,
    evidenceContext,
    maxRequiredDocCoverage,
    ragResult,
  });
};

