import { serializeError } from "../lib/error-text.js";
import { publicWorkingMemory } from "./agent-document-evidence.js";
import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { projectGroundedRankedContent } from "./grounded-answer-projection.js";
import { escapeRegExp } from "./self-check/reportive-claims.js";

const SOURCE_LABEL_PATTERN = /\[(?:source|来源)\s*\d+\]/gi;

// Keep the original claim keys in the live memory until all lookups finish:
// a later verified claim can resolve an earlier unsupported one.
const publicMemoryFields = (workingMemory, agentObservability) => {
  const memory = publicWorkingMemory(workingMemory);
  return {
    agentObservability: memory === workingMemory
      ? agentObservability
      : { ...agentObservability, workingMemory: memory },
    agentWorkingMemory: memory,
  };
};

const normalizeFindingText = (value) =>
  String(value ?? "")
    .replace(SOURCE_LABEL_PATTERN, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** An item of a list is removed as "the line above: the item". */
const hasListItem = (lines, removedText) => {
  const parts = removedText.split(": ").map(escapeRegExp);

  return parts.slice(1).some((_, index) =>
    new RegExp(`${parts.slice(0, index + 1).join(": ")}[ .。]*[:：\\n][^]*${parts.slice(index + 1).join(": ")}`).test(lines)
  );
};

const containsRemovedClaim = (finding, removedClaims = []) => {
  const findingText = normalizeFindingText(finding?.text);
  const lines = String(finding?.text ?? "").split("\n").map(normalizeFindingText).join("\n");

  return (
    findingText.length > 0 &&
    removedClaims.some((claim) => {
      const removedText = normalizeFindingText(claim);

      return removedText.length > 0 && (findingText.includes(removedText) || hasListItem(lines, removedText));
    })
  );
};

const projectResearchFinding = ({ finding, sourceRankMap }) => {
  const projection = projectGroundedRankedContent({
    text: finding?.text,
    citations: finding?.citations,
    sourceRankMap,
  });

  return {
    ...finding,
    ...(typeof finding?.text === "string" ? { text: projection.text } : {}),
    ...(Array.isArray(finding?.citations)
      ? { citations: projection.citations }
      : {}),
  };
};

const buildPublicResearchBrief = (
  researchBrief,
  finalizer,
  sourceRankMap = new Map()
) => {
  if (!researchBrief) {
    return researchBrief;
  }

  const {
    evidenceCitations: _evidenceCitations,
    comparisonAnalysisSummary: _comparisonAnalysisSummary,
    ...publicResearchBrief
  } = researchBrief;

  if (!finalizer) {
    return publicResearchBrief;
  }

  const citations = projectGroundedRankedContent({
    citations: publicResearchBrief.citations,
    sourceRankMap,
  }).citations;

  return {
    ...publicResearchBrief,
    text: finalizer.text,
    citations,
    findings: Array.isArray(publicResearchBrief.findings)
      ? publicResearchBrief.findings.filter(
          (finding) =>
            !containsRemovedClaim(finding, finalizer.removedClaims)
        ).map((finding) =>
          projectResearchFinding({ finding, sourceRankMap })
        )
      : publicResearchBrief.findings,
  };
};

export const buildEvidenceClarification = ({ reason, check, gaps = [] } = {}) => ({
  reason,
  summary:
    "The agent could not verify the answer from the selected document evidence.",
  question:
    "I could not verify the answer from the selected documents. Which specific section, term, date, or document should I focus on?",
  detail: {
    reasons: check?.reasons ?? [],
    gaps,
  },
});

export const buildClarificationResponse = ({
  clarification,
  agentMode = "clarification",
  trace,
  agentSkills,
  agentObservability,
  finalAnswerSourceRankMap,
  workingMemory,
  question,
  ragResult,
} = {}) => {
  const hasRagResult = ragResult?.ok;
  const ragValue = hasRagResult ? ragResult.value ?? {} : {};

  return {
    status: 200,
    body: {
      agentAnswer: clarification.question,
      agentMode,
      agentTrace: trace,
      agentSkills,
      ...publicMemoryFields(workingMemory, agentObservability),
      researchBrief: null,
      ragAnswer: hasRagResult ? ragValue.text : clarification.question,
      ragSources: hasRagResult
        ? ragResult.citations ?? ragValue.citations ?? []
        : [],
      ragResolvedQuestion: hasRagResult
        ? ragValue.resolvedQuery ?? question
        : question,
      ragMemoryApplied: hasRagResult ? Boolean(ragValue.memoryApplied) : false,
      ragAbstained: hasRagResult ? Boolean(ragValue.abstained) : true,
      ragAbstainReason: hasRagResult
        ? ragValue.abstainReason ?? null
        : clarification.summary,
      ragGapPlan: hasRagResult ? ragValue.gapPlan ?? null : null,
      ragEvidenceSummary: hasRagResult
        ? ragValue.evidenceSummary ?? null
        : null,
      mcpAnswer: "Web search not used.",
      approvalGates: clarification.detail?.approvalGates ?? [],
      clarification: {
        needed: true,
        reason: clarification.reason,
        question: clarification.question,
        detail: clarification.detail ?? null,
      },
      errors: {
        rag: null,
        mcp: null,
      },
    },
  };
};

export const buildAgentResponse = ({
  agentMode,
  baseAgentAnswer,
  customSkillGraphExecuted = false,
  directAnswerModes = new Set(),
  finalizer,
  finalAnswerSourceRankMap = new Map(),
  plan,
  primaryCustomResult,
  question,
  ragResult,
  ragSources,
  researchBrief,
  skippedWebBecauseBudget,
  trace,
  agentSkills,
  agentObservability,
  workingMemory,
  webResult,
} = {}) => {
  const publicResearchBrief = buildPublicResearchBrief(
    researchBrief,
    finalizer,
    finalAnswerSourceRankMap
  );
  const agentAnswer = finalizer?.text ?? baseAgentAnswer;
  const ragError = ragResult?.ok === false
    ? serializeError(ragResult.error, "Unable to answer from the document.")
    : null;
  const webError = webResult?.ok === false
    ? serializeError(webResult.error, "Unable to answer from web search.")
    : null;
  const rawRagAnswer = customSkillGraphExecuted && primaryCustomResult
    ? baseAgentAnswer
    : researchBrief
    ? researchBrief.text
    : ragResult?.ok
    ? ragResult.value.text
    : agentMode === SKILL_CHAIN_MODE
      ? baseAgentAnswer
    : primaryCustomResult?.text
      ? primaryCustomResult.text
    : ragError
      ? `RAG unavailable: ${ragError}`
      : "";
  const ragAnswer =
    finalizer &&
    (agentMode === "document" ||
      agentMode === SKILL_CHAIN_MODE ||
      customSkillGraphExecuted ||
      (primaryCustomResult && agentMode === primaryCustomResult.skillId))
      ? agentAnswer
      : rawRagAnswer;
  const rawRagAbstained = researchBrief
    ? researchBrief.findings.some((finding) => finding.abstained)
    : ragResult?.ok
      ? Boolean(ragResult.value.abstained)
      : primaryCustomResult
        ? Boolean(primaryCustomResult.abstained)
        : null;
  const ragAbstained = finalizer?.abstained ? true : rawRagAbstained;
  // The web line may say the document evidence was sufficient only over a
  // document answer that is there and complete: not a failed step, a refusal,
  // or a contract answer that verified fewer values than it needed.
  const documentEvidenceSufficient =
    ragResult?.ok &&
    !ragAbstained &&
    !(ragResult.value.evidenceSummary?.verifiedCount < ragResult.value.evidenceSummary?.requiredCount);
  // A Web result is a failed one or none: Web search answers only from its
  // approved capability_call step, never inside the outer plan
  // (agent-web-runner.js), so it never stands in for a failed document answer.
  const status =
    !directAnswerModes.has(plan.mode) && !ragResult?.ok ? 502 : 200;
  const finalizerAppliesToRagAnswer =
    finalizer &&
    (customSkillGraphExecuted ||
      agentMode === "document" ||
      agentMode === "document_web" ||
      agentMode === "research_brief" ||
      agentMode === SKILL_CHAIN_MODE ||
      (primaryCustomResult && agentMode === primaryCustomResult.skillId));

  return {
    status,
    body: {
      agentAnswer,
      agentMode,
      agentTrace: trace,
      agentSkills,
      ...publicMemoryFields(workingMemory, agentObservability),
      researchBrief: publicResearchBrief,
      ragAnswer: finalizerAppliesToRagAnswer ? agentAnswer : ragAnswer,
      ragSources,
      ragResolvedQuestion: ragResult?.ok ? ragResult.value.resolvedQuery ?? question : question,
      ragMemoryApplied: ragResult?.ok ? Boolean(ragResult.value.memoryApplied) : false,
      ragAbstained,
      ragAbstainReason: ragResult?.ok
        ? ragResult.value.abstainReason ?? null
        : null,
      ragGapPlan: ragResult?.ok ? ragResult.value.gapPlan ?? null : null,
      ragEvidenceSummary: ragResult?.ok
        ? ragResult.value.evidenceSummary ?? null
        : null,
      mcpAnswer: webResult?.ok === false
        ? `Web search unavailable: ${webError}`
        : skippedWebBecauseBudget
          ? "Web search not used: agent budget exhausted."
        : directAnswerModes.has(plan.mode)
          ? "Web search not used for this direct agent skill."
        : documentEvidenceSufficient
          ? "Web search not used: document evidence was sufficient."
          : "Web search not used.",
      errors: {
        rag: ragError,
        mcp: webError,
      },
    },
  };
};
