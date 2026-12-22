import { runWithAnswerDraftChannel } from "./answer-drafts.js";
import { consumeBudget } from "./agent-budget.js";
import {
  checkDocumentAnswer,
  publicDocumentAnswer,
  publicDocumentCheck,
} from "./agent-document-evidence.js";
import { buildAgentRetrievalPlan } from "./agent-query-planner.js";
import { serializeError } from "../lib/error-text.js";
import { buildEvidenceClarification } from "./agent-response-builder.js";
import {
  buildEvidenceGaps,
  buildFollowUpQuestion,
} from "./agent-self-check.js";
import {
  buildGapAnalysisSummary,
  buildSelfCheckSummary,
} from "./agent-trace.js";
import { toDependencyOutageError } from "./dependency-outage.js";
import {
  bindSelfCheckEvidenceContext,
  createSelfCheckEvidenceContext,
} from "./self-check/evidence-context.js";
import { buildSkippedSkillResult } from "./skills/registry.js";
import {
  SKILL_EFFECTS,
  SKILL_IDEMPOTENCY,
  describeSkillReplayContract,
} from "./skills/skill-contract.js";

const noop = () => {};

// answerTruncated appears only when an output limit cut the answer model's
// reply off, so with no reply cut the step output keeps its shape.
const buildRagStepOutput = (result, check) =>
  result.ok
    ? {
        abstained: Boolean(result.value?.abstained),
        citationCount: result.value?.citations?.length ?? 0,
        text: check.passed ? result.value.text : "",
        ...(!check.passed ? { verified: false } : {}),
        ...(result.value?.answerTruncated === true ? { answerTruncated: true } : {}),
      }
    : null;

const buildRagStepError = (result = {}, fallbackMessage) =>
  result.ok
    ? null
    : {
        message: serializeError(result.error, fallbackMessage),
        name: result.error?.name ?? "Error",
      };

const DOCUMENT_RAG_PRIMARY_STEP_ID = "document_rag:primary";

// Both phases call ragService.chat with the live session/user identity and
// memoryWrites: false (the agent records the user's exchange once, after
// finalizing), but keep a conservative declaration: an injected legacy Skill
// may ignore the flag, so a stored input must not claim a replay-safe RAG read.
const buildDocumentRagStepInput = ({
  docIds,
  documentRagSkill,
  question,
  retrievalPlan,
  sessionId,
  userId,
}) => ({
  docIds,
  question,
  retrievalPlan,
  sessionId,
  skillId: documentRagSkill.id,
  skillVersion: documentRagSkill.version,
  userId,
  ...describeSkillReplayContract({
    ...documentRagSkill,
    effects: SKILL_EFFECTS.workspaceWrite,
    idempotency: SKILL_IDEMPOTENCY.adapterDefined,
    replaySafe: false,
  }),
});

export const runDocumentRagLoop = async ({
  accessScope,
  addBudgetLimitTrace = noop,
  addTraceStep = noop,
  budgetState,
  buildSkillTraceDetail = (result, detail = {}) => ({
    skillId: result?.skillId,
    skillVersion: result?.skillVersion,
    ...detail,
  }),
  docIds = [],
  documentRagSkill,
  executeObservedSkill,
  executionLoop,
  plan,
  question,
  ragService,
  recordExecutionGaps = () => [],
  recordSkippedSkill = noop,
  recordSkillResult = noop,
  recordWorkingMemoryClaimSupport = noop,
  recordWorkingMemoryGaps = noop,
  resolveWorkingMemoryGaps = noop,
  retrievalPlan,
  sessionId,
  stepLifecycle,
  userId,
} = {}) => {
  if (!documentRagSkill) {
    return {
      documentEvidenceClarification: null,
      ragResult: null,
    };
  }

  let documentEvidenceClarification = null;
  let ragResult = null;
  // The follow-up and finalizer reuse earlier checks of the same evidence.
  const evidenceContext = createSelfCheckEvidenceContext();
  const claimLabels = new Map();
  const primaryInput = buildDocumentRagStepInput({
    docIds,
    documentRagSkill,
    question,
    retrievalPlan,
    sessionId,
    userId,
  });
  const primaryBudget = consumeBudget(budgetState, documentRagSkill.budgetKey);
  let primaryRagResult = null;
  let primaryCheck;

  if (primaryBudget.ok) {
    await stepLifecycle?.startStep?.({
      id: DOCUMENT_RAG_PRIMARY_STEP_ID,
      input: primaryInput,
      label: "Document RAG",
      type: "document_rag",
    });

    try {
      // The primary answer is the one a streaming client waits for, so its
      // verified sentences may be sent as drafts (answer-drafts.js). Follow-up
      // retrieval is not streamed: if it replaces the answer, the result event
      // replaces the drafts.
      primaryRagResult = await runWithAnswerDraftChannel(() =>
        executeObservedSkill(
          documentRagSkill,
          {
            ...primaryInput,
            accessScope,
            ragService,
          },
          {
            phase: "primary",
            budget: primaryBudget,
          }
        )
      );
      // Check before completing the step: its output is visible even while
      // a second lookup or a web approval is still pending.
      primaryCheck = await checkDocumentAnswer({
        ragResult: primaryRagResult, docIds, evidenceContext, retrievalPlan,
      });
    } catch (error) {
      await stepLifecycle?.failStep?.({
        error,
        id: DOCUMENT_RAG_PRIMARY_STEP_ID,
      });
      throw error;
    }

    if (primaryRagResult.ok) {
      await stepLifecycle?.completeStep?.({
        id: DOCUMENT_RAG_PRIMARY_STEP_ID,
        output: buildRagStepOutput(primaryRagResult, primaryCheck),
      });
    } else {
      await stepLifecycle?.failStep?.({
        error: buildRagStepError(
          primaryRagResult,
          "Unable to answer from the document."
        ),
        id: DOCUMENT_RAG_PRIMARY_STEP_ID,
        output: null,
      });

      // No answer because a dependency is down (retrieval, the model, the
      // database): the run ends with the outage (dependency-outage.js). Going
      // on would hand the question to the Web stage, which asks the user to
      // approve a Web search as if the documents lacked the evidence.
      const outage = toDependencyOutageError(primaryRagResult.error);

      if (outage) {
        throw outage;
      }
    }
  } else {
    primaryRagResult = buildSkippedSkillResult(documentRagSkill, primaryBudget.reason);
  }

  ragResult = primaryRagResult;
  recordSkillResult(primaryRagResult);

  if (!primaryBudget.ok) {
    recordSkippedSkill({
      skill: documentRagSkill,
      result: primaryRagResult,
      phase: "primary",
      budget: primaryBudget,
    });
    addBudgetLimitTrace({
      tool: "Document RAG",
      reason: primaryBudget.reason,
    });
  } else {
    addTraceStep({
      id: DOCUMENT_RAG_PRIMARY_STEP_ID,
      type: "document_rag",
      label: "Document RAG",
      status: primaryRagResult.ok ? "completed" : "failed",
      summary: primaryRagResult.ok
        ? primaryRagResult.value.abstained
          ? "Document RAG ran but reported insufficient evidence."
          : `Document RAG returned ${
              primaryRagResult.value.citations?.length ?? 0
            } citation${
              primaryRagResult.value.citations?.length === 1 ? "" : "s"
            }.`
        : `Document RAG failed: ${serializeError(
            primaryRagResult.error,
            "Unable to answer from the document."
          )}`,
      input: primaryInput,
      output: buildRagStepOutput(primaryRagResult, primaryCheck),
      error: buildRagStepError(
        primaryRagResult,
        "Unable to answer from the document."
      ),
      detail: buildSkillTraceDetail(
        primaryRagResult,
        primaryRagResult.traceDetail ?? {}
      ),
    });
  }

  const visiblePrimaryCheck = primaryCheck && publicDocumentCheck(primaryCheck, claimLabels);
  if (primaryBudget.ok) {
    recordWorkingMemoryClaimSupport({
      skill: documentRagSkill,
      phase: "primary",
      check: primaryCheck,
    });

    addTraceStep({
      type: "self_check",
      label: "Self Check",
      status: primaryCheck.passed ? "completed" : "failed",
      summary: buildSelfCheckSummary(primaryCheck),
      detail: visiblePrimaryCheck,
    });
  }

  if (
    primaryCheck?.retryRecommended &&
    executionLoop.followUpsRun < executionLoop.maxFollowUps
  ) {
    const gaps = recordExecutionGaps({
      skill: documentRagSkill,
      check: visiblePrimaryCheck,
    });

    executionLoop.stoppedReason = "follow_up_planned";

    addTraceStep({
      type: "gap_analysis",
      label: "Gap Analysis",
      status: gaps.length > 0 ? "completed" : "skipped",
      summary: buildGapAnalysisSummary(gaps),
      detail: {
        skillId: documentRagSkill.id,
        skillVersion: documentRagSkill.version,
        followUpRecommended: gaps.length > 0,
        gaps,
      },
    });

    const resolvedQuestion = primaryRagResult?.ok
      ? primaryRagResult.value?.resolvedQuery
      : null;
    const followUpQuestion = buildFollowUpQuestion({
      question,
      resolvedQuestion,
    });
    const followUpRequest = {
      question: followUpQuestion,
      plan,
      docIds,
      phase: "follow_up",
      focus: {
        originalQuestion: resolvedQuestion || question,
        reasons: primaryCheck.reasons,
        gaps,
      },
    };
    // Only the live lookup needs the rejected text. Persist the same question,
    // issue types and options for a retry without saving a copy of the claim.
    const followUpRetrievalPlan = buildAgentRetrievalPlan(followUpRequest);
    const followUpBudget = consumeBudget(
      budgetState,
      documentRagSkill.budgetKey
    );

    if (!followUpBudget.ok) {
      executionLoop.stoppedReason = "budget_exhausted";
      documentEvidenceClarification = buildEvidenceClarification({
        reason: "document_follow_up_budget_exhausted",
        check: primaryCheck,
        gaps,
      });
      recordSkippedSkill({
        skill: documentRagSkill,
        result: buildSkippedSkillResult(documentRagSkill, followUpBudget.reason),
        phase: "follow_up",
        budget: followUpBudget,
      });
      addBudgetLimitTrace({
        tool: "Document follow-up",
        reason: followUpBudget.reason,
      });
    } else {
      const followUpInput = buildDocumentRagStepInput({
        docIds,
        documentRagSkill,
        question: followUpQuestion,
        retrievalPlan: followUpRetrievalPlan,
        sessionId,
        userId,
      });
      const followUpStepId = `follow_up_retrieval:${
        executionLoop.followUpsRun + 1
      }`;

      await stepLifecycle?.startStep?.({
        id: followUpStepId,
        input: followUpInput,
        label: "Follow-up Retrieval",
        type: "follow_up_retrieval",
      });

      let followUpRagResult = null;
      let followUpCheck;

      try {
        const lookupPlan = buildAgentRetrievalPlan({
          ...followUpRequest,
          focus: {
            ...followUpRequest.focus,
            // A bare verdict ("Yes") holds nothing to search for.
            unsupportedClaims: primaryCheck.claimSupport.claims
              .filter((claim) => !claim.supported && !(claim.missingAnchors ?? []).includes("substantive_claim"))
              .map((claim) => claim.text),
          },
        });
        followUpRagResult = await executeObservedSkill(
          documentRagSkill,
          {
            ...followUpInput,
            retrievalPlan: lookupPlan,
            accessScope,
            ragService,
          },
          {
            phase: "follow_up",
            budget: followUpBudget,
            observedRetrievalPlan: followUpRetrievalPlan,
          }
        );
        if (followUpRagResult.ok) {
          followUpCheck = await checkDocumentAnswer({
            ragResult: followUpRagResult,
            docIds,
            evidenceContext,
            retrievalPlan: followUpRetrievalPlan,
          });
        }
      } catch (error) {
        await stepLifecycle?.failStep?.({
          error,
          id: followUpStepId,
        });
        throw error;
      }

      if (followUpRagResult.ok) {
        await stepLifecycle?.completeStep?.({
          id: followUpStepId,
          output: buildRagStepOutput(followUpRagResult, followUpCheck),
        });
      } else {
        await stepLifecycle?.failStep?.({
          error: buildRagStepError(
            followUpRagResult,
            "Unable to run follow-up document evidence lookup."
          ),
          id: followUpStepId,
          output: null,
        });
      }

      executionLoop.followUpsRun += 1;
      executionLoop.stoppedReason = "follow_up_completed";
      recordSkillResult(followUpRagResult);

      addTraceStep({
        id: followUpStepId,
        type: "follow_up_retrieval",
        label: "Follow-up Retrieval",
        status: followUpRagResult.ok ? "completed" : "failed",
        summary: followUpRagResult.ok
          ? `Focused follow-up returned ${
              followUpRagResult.value.citations?.length ?? 0
            } citation${
              followUpRagResult.value.citations?.length === 1 ? "" : "s"
            }.`
          : `Focused follow-up failed: ${serializeError(
              followUpRagResult.error,
              "Unable to run follow-up document evidence lookup."
            )}`,
        input: followUpInput,
        output: buildRagStepOutput(followUpRagResult, followUpCheck),
        error: buildRagStepError(
          followUpRagResult,
          "Unable to run follow-up document evidence lookup."
        ),
        detail: buildSkillTraceDetail(followUpRagResult, {
          followUpQuestion,
          retrievalPlan: followUpRetrievalPlan,
          gaps,
        }),
      });

      if (followUpRagResult.ok) {
        const visibleFollowUpCheck = publicDocumentCheck(followUpCheck, claimLabels);
        recordWorkingMemoryClaimSupport({
          skill: documentRagSkill,
          phase: "follow_up",
          check: followUpCheck,
        });

        addTraceStep({
          type: "self_check",
          label: "Follow-up Self Check",
          status: followUpCheck.passed ? "completed" : "failed",
          summary: buildSelfCheckSummary(followUpCheck),
          detail: visibleFollowUpCheck,
        });

        executionLoop.stoppedReason = followUpCheck.passed
          ? "follow_up_resolved"
          : "follow_up_unresolved";

        if (followUpCheck.passed) {
          // A rejected primary answer can have more citations but cannot
          // displace a verified follow-up.
          ragResult = followUpRagResult;
          resolveWorkingMemoryGaps({
            skill: documentRagSkill,
            phase: "follow_up",
          });
        }

        if (!followUpCheck.passed) {
          const followUpGaps = (visibleFollowUpCheck.gaps?.length
            ? visibleFollowUpCheck.gaps
            : buildEvidenceGaps(visibleFollowUpCheck)).map((gap) => ({
              ...gap,
              skillId: documentRagSkill.id,
              skillVersion: documentRagSkill.version,
            }));

          recordWorkingMemoryGaps({
            gaps: followUpGaps,
            phase: "follow_up",
          });
          documentEvidenceClarification = buildEvidenceClarification({
            reason: "document_evidence_unresolved_after_follow_up",
            check: followUpCheck,
            gaps: followUpGaps,
          });
        }
      } else {
        executionLoop.stoppedReason = "follow_up_failed";
        documentEvidenceClarification = buildEvidenceClarification({
          reason: "document_evidence_unresolved_after_follow_up",
          check: primaryCheck,
          gaps,
        });
      }
    }
  } else if (primaryCheck?.retryRecommended) {
    executionLoop.stoppedReason = "follow_up_limit_reached";
    documentEvidenceClarification = buildEvidenceClarification({
      reason: "document_follow_up_limit_reached",
      check: primaryCheck,
      gaps: visiblePrimaryCheck.gaps?.length
        ? visiblePrimaryCheck.gaps
        : buildEvidenceGaps(visiblePrimaryCheck),
    });
  }

  if (documentEvidenceClarification) {
    const value = publicDocumentAnswer(primaryRagResult.value, primaryCheck);
    ragResult = { ...primaryRagResult, ...value, value };
  }

  return {
    documentEvidenceClarification,
    ragResult: bindSelfCheckEvidenceContext(ragResult, evidenceContext),
  };
};
