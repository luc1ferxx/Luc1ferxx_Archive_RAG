import {
  buildGroundedAbstention,
  finalizeAgentAnswer,
  GROUNDED_ABSTENTION_TEXT,
  normalizeClaimSupportForHeadings,
} from "./agent-finalizer.js";
import {
  buildEvidenceGaps,
  evaluateAnswerEvidence,
  hasCheckableCitationText,
  judgeAnswerClaims,
} from "./agent-self-check.js";
import {
  buildFinalizerSummary,
  buildGapAnalysisSummary,
  buildSelfCheckSummary,
} from "./agent-trace.js";
import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { throwIfRequestCancelled } from "./request-deadline.js";

export { hasCheckableCitationText };

export const evaluateFinalAnswerEvidence = ({
  answerText = "",
  citations = [],
  evidenceCitations = citations,
  claimSupport = null,
  comparisonAnalysisSummary = null,
  docIds = [],
  requireDocCoverage = false,
} = {}) =>
  evaluateAnswerEvidence({
    answerLabel: "Final answer",
    answerText,
    citations: evidenceCitations,
    claimSupport,
    comparisonAnalysisSummary,
    docIds,
    emptyAnswerReason: "Final answer is empty.",
    missingCheckableCitationReason:
      "Final answer citations do not include checkable evidence text.",
    missingCitationReason: "Final answer has no citations.",
    normalizeClaimSupport: normalizeClaimSupportForHeadings,
    requireCheckableCitationText: true,
    requireDocCoverage,
    retryRecommended: false,
    unsupportedClaimReason: (claimCount) =>
      `${claimCount} final answer claim${
        claimCount === 1 ? "" : "s"
      } lacks citation support.`,
  });

const getPrimaryVerificationSkill = ({
  agentMode,
  documentRagSkill,
  primaryCustomResult,
  researchBrief,
} = {}) => {
  if (primaryCustomResult) {
    return primaryCustomResult;
  }

  if (agentMode === "research_brief" && researchBrief) {
    return {
      id: "research_brief",
      version: researchBrief.version ?? "1.0.0",
      label: "Research Brief",
    };
  }

  if (documentRagSkill) {
    return documentRagSkill;
  }

  return {
    id: "answer_finalizer",
    version: "1.0.0",
    label: "Answer Finalizer",
  };
};

const buildFinalizedResearchBriefText = ({ finalizer } = {}) => [
  "Executive Summary",
  finalizer.abstained
    ? GROUNDED_ABSTENTION_TEXT
    : "The research brief was finalized to citation-backed findings.",
  "",
  "Key Findings",
  finalizer.text,
].join("\n");

// No Web answer reaches this verification: Web search answers only from its
// approved capability_call step, never inside the outer plan
// (agent-web-runner.js).
export const shouldRunFinalAnswerVerification = ({
  agentMode,
  primaryCustomResult,
  researchBrief,
} = {}) =>
  Boolean(
    primaryCustomResult ||
      agentMode === SKILL_CHAIN_MODE ||
      researchBrief
  );

export const runFinalAnswerVerification = async ({
  addTraceStep,
  agentMode,
  answerText,
  citations = [],
  evidenceCitations = citations,
  comparisonAnalysisSummary = null,
  docIds = [],
  documentRagSkill,
  primaryCustomResult,
  recordWorkingMemoryClaimSupport,
  recordWorkingMemoryGaps,
  researchBrief,
} = {}) => {
  if (
    !shouldRunFinalAnswerVerification({
      agentMode,
      primaryCustomResult,
      researchBrief,
    })
  ) {
    return {
      check: null,
      finalizer: null,
    };
  }

  const verificationSkill = getPrimaryVerificationSkill({
    agentMode,
    documentRagSkill,
    primaryCustomResult,
    researchBrief,
  });
  const findingsText =
    agentMode === "research_brief" && Array.isArray(researchBrief?.findings)
      ? researchBrief.findings
          .filter((finding) => finding?.status === "completed")
          .map((finding) => finding.text)
          .filter(Boolean)
          // Each a paragraph: a line right below a list could belong to it.
          .join("\n\n")
      : "";
  const checkedText = findingsText || answerText;
  // As in the document loop: words alone do not tell a wrong statement from a right one.
  const claimSupport = await judgeAnswerClaims({
    answerText: checkedText,
    citations: evidenceCitations,
    comparisonAnalysisSummary,
  });
  // For the judge a cancelled call is one that failed: what holds without it would go out as the answer.
  throwIfRequestCancelled();
  const check = evaluateFinalAnswerEvidence({
    answerText: checkedText,
    citations,
    evidenceCitations,
    claimSupport,
    comparisonAnalysisSummary,
    docIds,
    requireDocCoverage:
      agentMode === SKILL_CHAIN_MODE || Boolean(primaryCustomResult || researchBrief),
  });

  recordWorkingMemoryClaimSupport?.({
    skill: verificationSkill,
    phase: "final",
    check,
  });

  addTraceStep?.({
    type: "self_check",
    label: "Final Self Check",
    status: check.passed ? "completed" : "failed",
    summary: buildSelfCheckSummary(check),
    detail: {
      ...check,
      finalAnswer: true,
    },
  });

  if (!check.passed) {
    const gaps = (check.gaps?.length ? check.gaps : buildEvidenceGaps(check)).map(
      (gap) => ({
        ...gap,
        skillId: verificationSkill.id ?? verificationSkill.skillId,
        skillVersion: verificationSkill.version ?? verificationSkill.skillVersion,
      })
    );

    recordWorkingMemoryGaps?.({
      gaps,
      phase: "final",
    });

    addTraceStep?.({
      type: "gap_analysis",
      label: "Final Gap Analysis",
      status: gaps.length > 0 ? "completed" : "skipped",
      summary: buildGapAnalysisSummary(gaps),
      detail: {
        finalAnswer: true,
        followUpRecommended: false,
        gaps,
        skillId: verificationSkill.id ?? verificationSkill.skillId,
        skillVersion: verificationSkill.version ?? verificationSkill.skillVersion,
      },
    });
  }

  if (!hasCheckableCitationText(evidenceCitations)) {
    // A Skill that refuses without sources gives the server's own reason, and
    // what to do about it ("Select fewer documents ..."): nothing to check.
    const refusal = primaryCustomResult?.abstained && citations.length === 0 ? primaryCustomResult.text : "";
    const finalizer = {
      ...buildGroundedAbstention({ answerText, claimSupport: check.claimSupport }),
      ...(refusal ? { text: refusal, changed: refusal !== answerText, removedClaims: [] } : {}),
    };

    addTraceStep?.({
      type: "answer_finalizer",
      label: "Answer Finalizer",
      status: "completed",
      summary: buildFinalizerSummary(finalizer),
      detail: {
        changed: finalizer.changed,
        abstained: finalizer.abstained,
        removedClaims: finalizer.removedClaims,
        claimSupport: finalizer.claimSupport,
        reason: "missing_checkable_citation_text",
      },
    });

    return {
      check,
      finalizer,
    };
  }

  if (agentMode === "research_brief") {
    const researchFinalizer = finalizeAgentAnswer({
      answerText: checkedText,
      citations,
      claimSupport,
      evidenceCitations,
      comparisonAnalysisSummary,
    });
    const finalizer = researchFinalizer.changed
      ? {
          ...researchFinalizer,
          text: buildFinalizedResearchBriefText({
            finalizer: researchFinalizer,
          }),
        }
      : null;

    addTraceStep?.({
      type: "answer_finalizer",
      label: "Answer Finalizer",
      summary: finalizer
        ? buildFinalizerSummary(finalizer)
        : check.passed
        ? "Research brief findings passed claim-level citation finalization."
        : "Research brief finalizer kept the structured brief and recorded unsupported finding gaps.",
      detail: {
        changed: Boolean(finalizer?.changed),
        abstained: Boolean(finalizer?.abstained),
        removedClaims: finalizer?.removedClaims ?? [],
        claimSupport: finalizer?.claimSupport ?? check.claimSupport,
        finalizedScope: "research_findings",
      },
    });

    return {
      check,
      finalizer,
    };
  }

  const finalizer = finalizeAgentAnswer({
    answerText,
    citations,
    claimSupport,
    evidenceCitations,
    comparisonAnalysisSummary,
  });

  addTraceStep?.({
    type: "answer_finalizer",
    label: "Answer Finalizer",
    summary: buildFinalizerSummary(finalizer),
    detail: {
      changed: finalizer.changed,
      abstained: finalizer.abstained,
      removedClaims: finalizer.removedClaims,
      claimSupport: finalizer.claimSupport,
    },
  });

  return {
    check,
    finalizer,
  };
};
