import { consumeBudget } from "./agent-budget.js";
import { serializeError } from "../lib/error-text.js";
import { runLifecycleStep } from "./agent-step-lifecycle-runner.js";
import { buildStepError } from "./agent-step-io.js";
import { resolveQueryWithSessionMemory } from "./memory.js";
import { buildSkippedSkillResult } from "./skills/registry.js";

const noop = () => {};
const WEB_SEARCH_PRIMARY_STEP_ID = "web_search:primary";

export const runWebSearchSkill = async ({
  accessScope,
  addBudgetLimitTrace = noop,
  addTraceStep = noop,
  budgetState,
  buildSkillTraceDetail = (result) => result,
  capabilityRegistry,
  docIds = [],
  executeObservedSkill,
  plannedWebSearchSkill,
  question,
  ragService,
  recordSkippedSkill = noop,
  recordSkillResult = noop,
  sessionId,
  shouldRunWeb,
  stepLifecycle,
  webChatService,
  webSearchSkill,
} = {}) => {
  if (!shouldRunWeb) {
    return {
      skippedWebBecauseBudget: false,
      webResult: null,
    };
  }

  const webBudget = consumeBudget(budgetState, webSearchSkill.budgetKey);

  if (!webBudget.ok) {
    recordSkippedSkill({
      skill: webSearchSkill,
      result: buildSkippedSkillResult(webSearchSkill, webBudget.reason),
      phase: plannedWebSearchSkill ? "primary" : "fallback",
      budget: webBudget,
    });
    addBudgetLimitTrace({
      tool: "Web Search",
      reason: webBudget.reason,
    });

    return {
      skippedWebBecauseBudget: true,
      webResult: null,
    };
  }

  // Web search asks the user first, and a request carries no approval: the
  // Skill's approval interrupt pauses this step and the run (runLifecycleStep
  // rethrows it), and the approved capability_call step searches and answers
  // (agent-run-step-handlers/capability-steps.js). The result here is a failed
  // Skill: input the Capability's policy refused, no registry, or the Skill's
  // own invariant error (skills/built-ins.js).
  let resolvedQuestion = question;

  if (sessionId) {
    const documents =
      typeof ragService?.listDocuments === "function"
        ? (ragService.listDocuments(accessScope) ?? []).filter((doc) => docIds.includes(doc.docId))
        : [];
    const rewritten = await resolveQueryWithSessionMemory({
      accessScope,
      documents,
      query: question,
      sessionId,
    });
    if (rewritten?.resolvedQuery) {
      resolvedQuestion = rewritten.resolvedQuery;
    }
  }

  const webInput = {
    question: resolvedQuestion,
  };
  const webResult = await runLifecycleStep({
    buildError: (result) =>
      buildStepError(result, "Unable to answer from web search."),
    execute: () =>
      executeObservedSkill(
        webSearchSkill,
        {
          accessScope,
          capabilityRegistry,
          webChatService,
          question: resolvedQuestion,
        },
        {
          phase: plannedWebSearchSkill ? "primary" : "fallback",
          budget: webBudget,
        }
      ),
    id: WEB_SEARCH_PRIMARY_STEP_ID,
    input: webInput,
    label: "Web Search",
    persistedInput: null,
    stepLifecycle,
    type: "web_search",
  });
  recordSkillResult(webResult);

  addTraceStep({
    id: WEB_SEARCH_PRIMARY_STEP_ID,
    type: "web_search",
    label: "Web Search",
    status: "failed",
    summary: `Web search failed: ${serializeError(
      webResult.error,
      "Unable to answer from web search."
    )}`,
    input: webInput,
    output: null,
    error: buildStepError(webResult, "Unable to answer from web search."),
    detail: buildSkillTraceDetail(webResult),
  });

  return {
    skippedWebBecauseBudget: false,
    webResult,
  };
};
