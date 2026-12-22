import { applyExperienceHintsToCandidates } from "./agent-intent-memory-hints.js";
import { isSimpleDocumentFact, recallSemanticIntents } from "./agent-semantic-routing.js";
import {
  deterministicIntentPlannerAdapter,
  llmIntentPlannerAdapter,
} from "./agent-intent-llm-adapter.js";
import {
  buildIntentPlanCandidate,
  buildIntentPlanCandidates,
} from "./agent-intent-rules.js";
import {
  buildPlannerSelection,
  normalizePlannerId,
  resolveSelectedCandidate,
  serializePlannerError,
} from "./agent-intent-validator.js";
import { getPlannerRolloutMode } from "./agent-planner-rollout.js";

export {
  applyExperienceHintsToCandidates,
  normalizeExperienceHints,
} from "./agent-intent-memory-hints.js";
export {
  buildIntentPlannerPrompt,
  deterministicIntentPlannerAdapter,
  llmIntentPlannerAdapter,
  parseIntentPlannerJson,
} from "./agent-intent-llm-adapter.js";
export {
  AGENT_INTENT_IDS,
  buildIntentPlanCandidate,
  buildIntentPlanCandidates,
  buildPlan,
  detectPlanSignals,
} from "./agent-intent-rules.js";
export {
  buildPlannerSelection,
  compactPlanCandidate,
  normalizeIntentSelection,
  normalizeIntentText,
  normalizePlannerId,
  resolveSelectedCandidate,
  serializePlannerError,
} from "./agent-intent-validator.js";

export const createAgentIntentPlanResult = async ({
  candidates: providedCandidates,
  docIds = [],
  experienceMemory = {},
  fallbackPlannerAdapter = deterministicIntentPlannerAdapter,
  plannerAdapter = fallbackPlannerAdapter,
  question,
  taskMemory = null,
} = {}) => {
  const initial = providedCandidates ?? buildIntentPlanCandidates({ docIds, question });
  const compound = initial.length === 1 && initial[0].plan?.contractTask;
  const candidates = compound ? initial : applyExperienceHintsToCandidates({
    candidates: initial,
    docIds,
    experienceMemory,
    question,
  });
  const fallbackPlannerId = normalizePlannerId(fallbackPlannerAdapter);
  const requestedPlannerId = normalizePlannerId(plannerAdapter);
  const rolloutMode = getPlannerRolloutMode(plannerAdapter);
  const weakMatch = !providedCandidates && !taskMemory && docIds.length && candidates.length === 1 &&
    candidates[0].id === "document" && !experienceMemory?.planningHints?.length;
  const fastPath = weakMatch && docIds.length === 1 && plannerAdapter?.fastPath && isSimpleDocumentFact(question);
  let semantic;
  if (weakMatch && !fastPath && plannerAdapter?.semanticRouter && question &&
      !/(?:不用|不要|无需|别帮)|\b(?:no|not|without)\b/i.test(question)) {
    semantic = await recallSemanticIntents({ router: plannerAdapter.semanticRouter, docIds, question });
    for (const intentId of semantic.intentIds) {
      candidates.push(buildIntentPlanCandidate({ intentId, reason: "Retrieved from Skill examples and counterexamples." }));
    }
  }
  const withRolloutMetadata = (planner = {}) =>
    rolloutMode
      ? {
          ...planner,
          rolloutMode,
        }
      : planner;
  const createFallbackResult = async () => {
    const selection = await fallbackPlannerAdapter.selectIntentPlan({
      candidates,
      docIds,
      question,
      taskMemory,
    });
    const fallbackSelection = resolveSelectedCandidate({
      candidates,
      selection,
    });

    return {
      plan: fallbackSelection.selectedCandidate.plan,
      planner: buildPlannerSelection({
        candidates,
        experienceMemory,
        modelRoute: fallbackSelection.modelRoute,
        promptTemplate: fallbackSelection.promptTemplate,
        requestedPlannerId: fallbackPlannerId,
        selectedCandidate: fallbackSelection.selectedCandidate,
        selectedPlannerId: fallbackPlannerId,
        selectionReason: fallbackSelection.selectionReason,
      }),
    };
  };
  const attachRolloutMode = ({ plan, planner }) => ({
    plan,
    planner: withRolloutMetadata(semantic ? { ...planner, semantic } : planner),
  });

  if (compound || fastPath) {
    const result = await createFallbackResult();
    return attachRolloutMode({ ...result, planner: {
      ...result.planner, requestedPlannerId, policy: compound ? "contract_dependencies" : "single_document_fact",
    } });
  }
  if (!plannerAdapter || plannerAdapter === fallbackPlannerAdapter) {
    return attachRolloutMode(await createFallbackResult());
  }

  try {
    const selection = await plannerAdapter.selectIntentPlan({
      candidates,
      docIds,
      experienceMemory,
      question,
      taskMemory,
    });
    const selected = resolveSelectedCandidate({
      candidates,
      selection,
    });

    return attachRolloutMode({
      plan: selected.selectedCandidate.plan,
      planner: buildPlannerSelection({
        candidates,
        experienceMemory,
        modelRoute: selected.modelRoute,
        promptTemplate: selected.promptTemplate,
        requestedPlannerId,
        selectedCandidate: selected.selectedCandidate,
        selectedPlannerId: requestedPlannerId,
        selectionReason: selected.selectionReason,
      }),
    });
  } catch (error) {
    const fallbackResult = await createFallbackResult();

    return attachRolloutMode({
      plan: fallbackResult.plan,
      planner: {
        ...fallbackResult.planner,
        fallback: true,
        fallbackReason: serializePlannerError(error),
        requestedPlannerId,
        selectedPlannerId: fallbackPlannerId,
        status: "fallback",
      },
    });
  }
};
