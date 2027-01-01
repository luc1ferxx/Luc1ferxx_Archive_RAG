import { runDocumentRagLoop } from "./agent-document-loop.js";
import { documentBoundQuestion } from "./agent-clause-fact.js";
import { draftArxivImport, draftWorkspaceAction } from "./agent-action-draft.js";
import { asksForWeb } from "./agent-intent-rules.js";
import { buildEvidenceClarification } from "./agent-response-builder.js";
import { executeContractRead } from "./agent-contract-execution.js";
import { isAgentRunInterrupt } from "./agent-interrupts.js";
import {
  AGENT_EXECUTION_CONDITIONS,
  AGENT_EXECUTION_STEP_IDS,
  createDeterministicAgentExecutionPlan,
  validateAgentExecutionPlan,
} from "./agent-execution-plan.js";
import {
  runArxivImportSkill,
  runDocumentDiscoverySkill,
  runInventorySkill,
  runResearchBriefSkill,
  runWorkspaceActionSkill,
} from "./agent-built-in-skill-runners.js";
import { runCustomSkillStage } from "./agent-custom-skill-stage.js";
import { runWebSearchSkill } from "./agent-web-runner.js";
import { toDependencyOutageError } from "./dependency-outage.js";
import { AGENT_SKILL_IDS } from "./skills/registry.js";

// The V1 outer execution plan: the fixed stages (built-in Skills, custom
// Skills, the document loop, the Web fallback) in the order the validated plan
// lists them. One scheduler walks them: the LangGraph Pregel graph of
// rag/langgraph/execution-plan-graph.js, which runAgentExecutionPlan below
// hands every plan to. The stages, their closure-owned state and the two
// decisions made between them (the safe point before a stage, the end of the
// plan once a stage produced the response) are defined here, and the graph
// calls them unchanged; it never re-derives the plan.
//
// Until phase 7 of docs/adr/0001-langgraph-runtime.md a native loop in this
// file was the production scheduler and the graph an opt-in behind
// AGENT_OUTER_PLAN_RUNTIME (the phase-3 and phase-5 load tests measured the
// graph at about +1 ms of CPU per /chat and kept the loop). Phase 7 removed
// the loop and the dial on the owner's decision that the agent has one
// runtime: the variable is now only checked for removed values
// (assertAgentRuntimeSupported in config.js), and the loop's results are the
// goldens under test/fixtures/graph-goldens/ that the graph is held to.

const getCustomSkills = (selectedSkills = []) =>
  selectedSkills.filter((skill) => skill.kind === "custom");

// A stage whose every Skill failed because a dependency is down produced
// nothing to answer with: the run ends with that outage (dependency-outage.js)
// instead of finalizing an empty answer.
const findWholeStageOutage = (results = []) => {
  if (results.length === 0 || results.some((result) => result?.ok !== false)) {
    return null;
  }

  const outages = results.map((result) => toDependencyOutageError(result.error));

  return outages.every(Boolean) ? outages[0] : null;
};

/** The loop's one routing decision: a stage set the response, so the plan ends. */
export const hasAgentExecutionPlanResponse = (state) => Boolean(state?.response);

// The built-in stages whose body, without its selected Skill, is a
// getSelectedSkill lookup and a runner whose first statement is
// `if (!skill) return null` (agent-built-in-skill-runners.js): stage id -> the
// Skill id that stage body looks up. custom_skills, document_rag and
// web_search are deliberately absent: each decides at run time (the custom
// stage may run authorized Skills the intent did not select, the document
// loop runs without a selected Skill, the Web stage is the document result's
// fallback). test/agent-execution-plan-pruning.test.mjs runs each of these
// stage bodies with every collaborator wired to a tripwire and pins that the
// body looks up exactly this Skill id and touches nothing else.
const SELECTED_SKILL_ONLY_STAGE_SKILL_IDS = Object.freeze({
  [AGENT_EXECUTION_STEP_IDS.arxivImport]: AGENT_SKILL_IDS.arxivImport,
  [AGENT_EXECUTION_STEP_IDS.workspaceAction]: AGENT_SKILL_IDS.workspaceAction,
  [AGENT_EXECUTION_STEP_IDS.researchBrief]: AGENT_SKILL_IDS.researchBrief,
  [AGENT_EXECUTION_STEP_IDS.inventory]: AGENT_SKILL_IDS.inventory,
  [AGENT_EXECUTION_STEP_IDS.documentDiscovery]: AGENT_SKILL_IDS.documentDiscovery,
});

/**
 * True exactly when the stage body of `step` would return without any effect
 * (no step, run event, trace step, budget charge, agent event or state
 * change): one of the five built-in stages above, under its `selected_skill`
 * condition, whose Skill `getSelectedSkill` -- the same lookup, over the same
 * options, the stage body makes -- does not return. A scheduler may skip such
 * a stage; the only thing it then leaves out is the safe point before it,
 * which the next stage's safe point (or the end of the plan) stands in for,
 * because the skipped body could not have changed anything in between.
 * Anything it cannot decide (no lookup, a lookup that throws) is not inert,
 * so the stage is scheduled and fails as its body fails.
 */
export const isAgentExecutionPlanStageStaticallyInert = (step, { getSelectedSkill } = {}) => {
  const skillId = Object.hasOwn(SELECTED_SKILL_ONLY_STAGE_SKILL_IDS, step?.id)
    ? SELECTED_SKILL_ONLY_STAGE_SKILL_IDS[step.id]
    : null;

  if (
    !skillId ||
    step.condition !== AGENT_EXECUTION_CONDITIONS.selectedSkill ||
    typeof getSelectedSkill !== "function"
  ) {
    return false;
  }

  try {
    return !getSelectedSkill(skillId);
  } catch {
    return false;
  }
};

/**
 * An error a stage threw, as the run rethrows it: an approval interrupt
 * carries the execution state so far (agent.js answers the clarification
 * with the document result already in hand); every other error is unchanged.
 */
export const tagAgentExecutionPlanError = (error, state) => {
  if (isAgentRunInterrupt(error)) {
    error.agentExecutionState = state;
  }

  return error;
};

/**
 * Validates the plan and builds its stages over one shared state object:
 * `{ executionPlan, getStage, state }`, where `getStage(step)` returns the
 * stage body of a validated step (and throws for an unknown one). Each stage
 * decides for itself whether its Skill was selected (a built-in stage without
 * its Skill returns null, the custom stage may run authorized Skills the
 * intent did not select, and the Web stage reads the document result), so the
 * scheduler enters the stages of the plan in order and reads the two
 * decisions above between them, leaving out only a stage
 * isAgentExecutionPlanStageStaticallyInert proves inert.
 */
export const createAgentExecutionPlanStages = ({
  accessScope,
  addBudgetLimitTrace,
  addTraceStep,
  authorizedCustomSkills = null,
  arxivImportService,
  budgetState,
  buildSkillTraceDetail,
  capabilityRegistry,
  dagPlannerAdapter = null,
  docIds,
  executeObservedSkill,
  executionLoop,
  executionPlan = createDeterministicAgentExecutionPlan(),
  getSelectedSkill,
  loadExecutionGraphCheckpoint = null,
  plan,
  question,
  ragService,
  recordExecutionGaps,
  recordExecutionGraph,
  recordSkippedSkill,
  recordSkillResult,
  recordWorkingMemoryClaimSupport,
  recordWorkingMemoryGaps,
  registry,
  replanAdapter = null,
  resolveWorkingMemoryGaps,
  retrievalPlan,
  returnClarification,
  selectedSkills = [],
  sessionId,
  saveExecutionGraphCheckpoint = null,
  stepLifecycle,
  taskMemory = null,
  userId,
  webChatService,
} = {}) => {
  const validatedExecutionPlan = validateAgentExecutionPlan({
    accessScope,
    authorizedCustomSkills: authorizedCustomSkills ?? [],
    executionPlan,
    registry,
    selectedSkills,
  });
  const documentsOnly = () => Boolean(docIds?.length && documentBoundQuestion(question));
  const state = {
    arxivImportAnswer: null,
    actionAnswer: null,
    actionDraft: null,
    customSkillResults: [],
    customSkillGraphExecuted: false,
    customSkills: getCustomSkills(selectedSkills),
    discoveryAnswer: null,
    documentEvidenceClarification: null,
    documentRagSkill: null,
    inventoryAnswer: null,
    ragResult: null,
    researchBrief: null,
    response: null,
    shouldRunWeb: false,
    skippedWebBecauseBudget: false,
    webResult: null,
  };

  const stepHandlers = {
    [AGENT_EXECUTION_STEP_IDS.arxivImport]: async () => {
      const arxivImportSkill = getSelectedSkill(AGENT_SKILL_IDS.arxivImport);
      if (!arxivImportSkill) return;

      const { clarification, input: arxivInput } = await draftArxivImport({ question });
      if (clarification) {
        state.response = await returnClarification(clarification);
        return;
      }

      state.arxivImportAnswer = await runArxivImportSkill({
        accessScope,
        addBudgetLimitTrace,
        addTraceStep,
        arxivImportService,
        arxivImportSkill,
        arxivInput,
        budgetState,
        buildSkillTraceDetail,
        capabilityRegistry,
        executeObservedSkill,
        question,
        recordSkippedSkill,
        recordSkillResult,
        stepLifecycle,
      });
    },

    [AGENT_EXECUTION_STEP_IDS.workspaceAction]: async () => {
      const workspaceActionSkill = getSelectedSkill(
        AGENT_SKILL_IDS.workspaceAction
      );
      if (!workspaceActionSkill || (plan.contractTask && !state.contract?.draft)) return;

      if (!state.contract) {
        state.actionDraft = await draftWorkspaceAction({
          accessScope,
          addTraceStep,
          budgetState,
          docIds,
          plan,
          question,
          ragService,
          sessionId,
          stepLifecycle,
        });
        state.ragResult = state.actionDraft.ragResult ?? null;

        if (state.actionDraft.clarification) {
          state.response = await returnClarification(state.actionDraft.clarification);
          return;
        }
      }

      state.actionAnswer = await runWorkspaceActionSkill({
        accessScope,
        addTraceStep,
        buildSkillTraceDetail,
        capabilityRegistry,
        docIds,
        executeObservedSkill,
        plan: state.contract
          ? { ...plan, taskDraft: state.contract.draft }
          : { ...plan, actionInput: state.actionDraft.input },
        question,
        recordSkillResult,
        workspaceActionSkill,
      });
    },

    [AGENT_EXECUTION_STEP_IDS.researchBrief]: async () => {
      const researchSkill = getSelectedSkill(AGENT_SKILL_IDS.researchBrief);

      state.researchBrief = await runResearchBriefSkill({
        accessScope,
        addBudgetLimitTrace,
        addTraceStep,
        budgetState,
        buildSkillTraceDetail,
        docIds,
        executeObservedSkill,
        question,
        ragService,
        recordSkillResult,
        researchSkill,
        sessionId,
        stepLifecycle,
        userId,
      });
    },

    [AGENT_EXECUTION_STEP_IDS.inventory]: async () => {
      const inventorySkill = getSelectedSkill(AGENT_SKILL_IDS.inventory);

      state.inventoryAnswer = await runInventorySkill({
        accessScope,
        addTraceStep,
        buildSkillTraceDetail,
        capabilityRegistry,
        executeObservedSkill,
        inventorySkill,
        question,
        ragService,
        recordSkillResult,
        stepLifecycle,
      });
    },

    [AGENT_EXECUTION_STEP_IDS.documentDiscovery]: async () => {
      const discoverySkill = getSelectedSkill(AGENT_SKILL_IDS.documentDiscovery);

      state.discoveryAnswer = await runDocumentDiscoverySkill({
        accessScope,
        addTraceStep,
        buildSkillTraceDetail,
        capabilityRegistry,
        discoverySkill,
        docIds,
        executeObservedSkill,
        question,
        ragService,
        recordSkillResult,
        stepLifecycle,
      });
    },

    [AGENT_EXECUTION_STEP_IDS.customSkills]: async () => {
      // One stage, custom_skill steps, a flat result array. How the Skills
      // are planned and scheduled as a graph is runCustomSkillStage's business.
      state.customSkillResults = await runCustomSkillStage({
        accessScope,
        addBudgetLimitTrace,
        addTraceStep,
        budgetState,
        buildSkillTraceDetail,
        authorizedCustomSkills,
        customSkills: state.customSkills,
        docIds,
        executeObservedSkill,
        loadExecutionGraphCheckpoint,
        plan,
        plannerAdapter: dagPlannerAdapter,
        question,
        ragService,
        recordExecutionGraph: (event) => {
          state.customSkillGraphExecuted =
            event?.mode === "guarded" && event?.executed === true;
          return recordExecutionGraph?.(event);
        },
        recordSkippedSkill,
        recordSkillResult,
        registry,
        replanAdapter,
        retrievalPlan,
        saveExecutionGraphCheckpoint,
        sessionId,
        stepLifecycle,
        taskMemory,
        userId,
      });

      const outage = findWholeStageOutage(state.customSkillResults);

      if (outage) {
        throw outage;
      }
    },

    [AGENT_EXECUTION_STEP_IDS.documentRag]: async () => {
      state.documentRagSkill = getSelectedSkill(AGENT_SKILL_IDS.documentRag);
      if (plan.contractTask) {
        state.contract = await executeContractRead({
          accessScope, addBudgetLimitTrace, addTraceStep, budgetState, docIds,
          documentRagSkill: state.documentRagSkill, executeObservedSkill, plan, ragService,
          replanAdapter, stepLifecycle, userId,
        });
        state.ragResult = state.contract.ragResult;
        return;
      }

      const documentLoopResult = await runDocumentRagLoop({
        accessScope,
        addBudgetLimitTrace,
        addTraceStep,
        budgetState,
        buildSkillTraceDetail,
        docIds,
        documentRagSkill: state.documentRagSkill,
        executeObservedSkill,
        executionLoop,
        plan,
        question,
        ragService,
        recordExecutionGaps,
        recordSkippedSkill,
        recordSkillResult,
        recordWorkingMemoryClaimSupport,
        recordWorkingMemoryGaps,
        resolveWorkingMemoryGaps,
        retrievalPlan,
        sessionId,
        stepLifecycle,
        userId,
      });

      state.ragResult = documentLoopResult.ragResult;
      state.documentEvidenceClarification =
        documentLoopResult.documentEvidenceClarification;
      if (!state.documentEvidenceClarification &&
          state.ragResult?.ok && state.ragResult.value.abstained && documentsOnly()) {
        state.documentEvidenceClarification = buildEvidenceClarification({ reason: "document_scope_insufficient_evidence" });
        state.response = await returnClarification(state.documentEvidenceClarification);
        return;
      }

      if (state.documentEvidenceClarification && !plan.wantsWeb) {
        state.response = await returnClarification(
          state.documentEvidenceClarification
        );
      }
    },

    [AGENT_EXECUTION_STEP_IDS.webSearch]: async () => {
      const plannedWebSearchSkill = getSelectedSkill(AGENT_SKILL_IDS.webSearch);
      const webSearchSkill =
        plannedWebSearchSkill ??
        registry?.get?.(AGENT_SKILL_IDS.webSearch) ??
        null;

      // "What is the current rate?" may be planned with a Web search. Once the documents have answered it, only a
      // request that names the Web still goes there: the approval would cover an answer that is already complete.
      const answered = state.ragResult?.ok === true && !state.ragResult.value.abstained;
      state.shouldRunWeb =
        Boolean(webSearchSkill) &&
        !documentsOnly() &&
        (answered ? Boolean(plannedWebSearchSkill) && asksForWeb(question) : Boolean(plannedWebSearchSkill || state.ragResult));

      const webSearchResult = await runWebSearchSkill({
        accessScope,
        addBudgetLimitTrace,
        addTraceStep,
        budgetState,
        buildSkillTraceDetail,
        capabilityRegistry,
        executeObservedSkill,
        plannedWebSearchSkill,
        // "What about the second one?" as the document search read it: the Web does not know the conversation.
        question: state.ragResult?.value?.resolvedQuery || question,
        recordSkippedSkill,
        recordSkillResult,
        shouldRunWeb: state.shouldRunWeb,
        stepLifecycle,
        webChatService,
        webSearchSkill,
      });

      state.webResult = webSearchResult.webResult;
      state.skippedWebBecauseBudget = webSearchResult.skippedWebBecauseBudget;
    },
  };

  const getStage = (step) => {
    const runStep = stepHandlers[step.id];

    if (!runStep) {
      throw new Error(`Unknown AgentRAG execution step: ${step.id}.`);
    }

    return runStep;
  };

  return { executionPlan: validatedExecutionPlan, getStage, state };
};

/**
 * Runs the validated outer plan and resolves to its execution state (the
 * `state` of createAgentExecutionPlanStages), or throws the run's error: a
 * stage's own error object, an approval interrupt with `agentExecutionState`
 * attached, or the request's cancellation.
 *
 * The plan is scheduled on LangGraph (rag/langgraph/execution-plan-graph.js:
 * one Pregel node per scheduled stage, a safe point for a cancelled request
 * at every node's entry, the plan ending at the stage that set the response).
 * That module is imported on first use, so a process that does not host the
 * agent tier (the api edge of a split deployment, the ingest worker, the
 * retrieval and model-gateway roles) never loads LangGraph. A process that
 * does host it imports the module right after it listens
 * (warmAgentExecutionPlanRuntime), so the first agent request does not pay
 * for it.
 */
const importExecutionPlanGraph = () => import("./langgraph/execution-plan-graph.js");

export const runAgentExecutionPlan = async (options = {}) => {
  const { runAgentExecutionPlanOnLangGraph } = await importExecutionPlanGraph();

  return runAgentExecutionPlanOnLangGraph(options);
};

/**
 * Loads LangGraph (the outer plan's graph module) ahead of the first agent
 * request, which would otherwise pay for it (about 100-180 ms) after its run
 * is created and while its deadline runs. Only the import: no graph is
 * compiled or run, and no storage, model, tenant or run is touched. Called,
 * without awaiting, by the processes that host the agent tier once they
 * listen (server.js, rag/agent-service/role-server.js).
 *
 * Never rejects: a failure is logged as a warning and the first agent request
 * imports the module itself, as before. A request that arrives meanwhile
 * waits for the same import rather than starting a second one.
 * Resolves to { ok: true, ms } or { ok: false, ms, error }; a load that
 * resolves to a module without runAgentExecutionPlanOnLangGraph counts as a
 * failure. `load` is for tests.
 */
export const warmAgentExecutionPlanRuntime = async ({
  load = importExecutionPlanGraph,
  logger = console,
} = {}) => {
  const startedAt = performance.now();

  try {
    const graphModule = await load();

    // The module the request path runs plans with, not just any module.
    if (typeof graphModule?.runAgentExecutionPlanOnLangGraph !== "function") {
      throw new Error("the loaded module does not export runAgentExecutionPlanOnLangGraph");
    }
  } catch (error) {
    const ms = Math.round(performance.now() - startedAt);

    logger.warn?.(
      `[agent] Loading LangGraph ahead of the first agent request failed after ${ms} ms; ` +
        `the first agent request will load it: ${error?.message ?? error}`
    );

    return { error, ms, ok: false };
  }

  const ms = Math.round(performance.now() - startedAt);

  logger.log?.(`[agent] LangGraph loaded ahead of the first agent request (${ms} ms).`);

  return { ms, ok: true };
};
