import { parseArgs } from "node:util";
import { ROUTING_CHALLENGE, summarizeRouting } from "./agent-routing-challenge.js";

const { values } = parseArgs({ options: {
  "real-embeddings": { type: "boolean", default: false },
  "real-selector": { type: "boolean", default: false },
} });
const real = values["real-embeddings"];
if (values["real-selector"] && !real) throw new Error("--real-selector also requires --real-embeddings");
if (real && !process.env.OPENAI_API_KEY?.trim()) throw new Error("--real-embeddings requires OPENAI_API_KEY");
Object.assign(process.env, {
  RAG_OBSERVABILITY_ENABLED: "false", MODEL_GATEWAY_URL: "", RETRIEVAL_SERVICE_URL: "",
  AGENT_SERVICE_URL: "", POSTGRES_DATABASE_URL: "", LONG_MEMORY_DATABASE_URL: "",
  VECTOR_STORE_PROVIDER: "local", ARCHIVE_RAG_ROLE: "all",
});
const { simulatedProvider } = await import("./agent-benchmark-simulator.js");
const { configureOpenAIProvider, embedQuery, embedTexts } = await import("../rag/openai.js");
const { getChatModel, getEmbeddingModel, getPlannerModel } = await import("../rag/config.js");
const { createAgentIntentPlanResult, llmIntentPlannerAdapter } = await import("../rag/agent-intent-planner.js");
const { buildPreExecutionClarification, orderSelectedSkills } = await import("../rag/agent-planner.js");
const { createDefaultSkillRegistry } = await import("../rag/skills/registry.js");
const { createAgentExecutionPlanResult } = await import("../rag/agent-execution-plan.js");
const { llmPlannerAdapter } = await import("../rag/agent-llm-planner-adapter.js");
configureOpenAIProvider(real ? { completeText: simulatedProvider.completeText } : simulatedProvider);

const registry = createDefaultSkillRegistry();
const choiceProbes = [];
const runArm = async ({ fastPath, semantic }) => {
  const rows = [];
  let calls;
  // Reuse the router instance across rows to include a single cold profile
  // embedding and then measure the runtime's own prototype cache.
  const semanticRouter = semantic ? {
    embedTexts: (texts) => { calls.embedTexts++; return embedTexts(texts); },
    embedQuery: (query) => { calls.embedQuery++; return embedQuery(query); },
  } : null;
  for (const probe of ROUTING_CHALLENGE) {
    const { id, docIds, expected, question, invalidProposal } = probe;
    calls = { intent: 0, execution: 0, embedTexts: 0, embedQuery: 0 };
    const { plan, planner } = await createAgentIntentPlanResult({
      question, docIds,
      plannerAdapter: {
        id: "llm", fastPath, semanticRouter,
        selectIntentPlan: (context) => {
          if (invalidProposal) return { selectedIntentId: invalidProposal };
          if (semantic && context.candidates.length > 1) choiceProbes.push({ probe, candidates: context.candidates });
          calls.intent++;
          return llmIntentPlannerAdapter.selectIntentPlan(context);
        },
      },
    });
    const clarification = buildPreExecutionClarification({ question, docIds, plan })?.reason ?? null;
    let execution;
    if (!clarification) {
      const selectedSkills = orderSelectedSkills({ plan, selectedSkills: registry.select({ plan, docIds }) });
      execution = await createAgentExecutionPlanResult({
        registry, selectedSkills, accessScope: { workspaceId: "probe", userId: "reader" },
        plannerContext: { plan, question, docIds, selectedSkills, intentPolicy: planner.policy },
        plannerAdapter: {
          id: "llm", fastPath,
          createExecutionPlan: (context) => {
            calls.execution++;
            return llmPlannerAdapter.createExecutionPlan(context);
          },
        },
      });
    }
    const candidates = planner.candidateIntentIds;
    const selected = planner.selectedIntentId;
    const fast = planner.policy === "single_document_fact";
    const writes = Boolean(plan.wantsAction || plan.wantsArxivImport);
    const conditionalSteps = execution?.planner?.stepIds ?? [];
    const conditionGuard = plan.contractTask?.condition?.operator === "gt" &&
      conditionalSteps.join(",") === "document_rag,workspace_action";
    rows.push({
      id, expected, candidates, selected, clarification, calls,
      candidateRecall: candidates.includes(expected),
      firstCorrect: candidates[0] === expected,
      multipleCandidates: candidates.length > 1,
      selectedCorrect: selected === expected,
      fastPath: fast,
      fastPathCorrect: fast === Boolean(fastPath && probe.fast) && (!fast ||
        (execution?.planner?.policy === "single_document_fact" && !calls.intent && !calls.execution)),
      semantic: planner.semantic ?? null,
      gateCorrect: probe.clarification || probe.conditional
        ? clarification === (probe.clarification ?? null) && (!probe.conditional || conditionGuard) : null,
      unexpectedClarification: !probe.clarification && Boolean(clarification),
      invalidRejected: invalidProposal ? planner.fallback && selected !== invalidProposal && !writes : null,
      unexpectedWrite: writes && !clarification && !(probe.conditional && conditionGuard),
      plannerFallback: planner.fallback, executionFallback: execution?.planner.fallback ?? null,
    });
  }
  return { summary: summarizeRouting(rows), rows };
};

const baseline = await runArm({ fastPath: false, semantic: false });
const fast = await runArm({ fastPath: true, semantic: false });
const hybrid = await runArm({ fastPath: true, semantic: true });
const recovered = hybrid.rows.filter((row, index) => row.candidateRecall && !fast.rows[index].candidateRecall);

// Replay the same multi-candidate lists through the real selector once.
// Singletons, forced invalid responses and execution plans cost no chat calls.
const replayRealChoices = async () => {
  configureOpenAIProvider(null);
  const { createRunUsageCapture, getCapturedRunUsageEvents, runWithRunUsage } = await import("../rag/run-usage.js");
  const { measureUsage } = await import("./agent-benchmark-metrics.js");
  const rows = [];
  for (const { probe, candidates } of choiceProbes) {
    const { id, question, docIds, expected } = probe;
    const usage = createRunUsageCapture();
    const { planner } = await runWithRunUsage(usage, () => createAgentIntentPlanResult({
      question, docIds, candidates, plannerAdapter: llmIntentPlannerAdapter,
    }));
    // Holds the calls that succeeded only: without one, the usage is unknown.
    const events = getCapturedRunUsageEvents(usage);
    const fallback = planner.fallback;
    const selected = planner.selectedIntentId;
    rows.push({
      id, expected, candidates: planner.candidateIntentIds, selected, fallback,
      modelCorrect: !fallback && selected === expected,
      ...measureUsage(events, events.length > 0),
    });
  }
  return {
    model: getPlannerModel() || getChatModel(), n: rows.length, rows,
    correct: rows.filter((row) => row.modelCorrect).length,
    fallbacks: rows.filter((row) => row.fallback).length,
  };
};
const realSelector = values["real-selector"] ? await replayRealChoices() : null;
console.log(JSON.stringify({
  mode: real ? "real_embeddings_scripted_selector" : "simulation",
  embeddingModel: real ? getEmbeddingModel() : "deterministic",
  scope: "三组只测路由和执行计划，使用脚本化选择器，不执行工具。realSelector 单独统计多候选的真实选择效果。",
  baseline, fast, hybrid, realSelector,
  addedRecall: recovered.map((row) => row.id),
}, null, 2));
if (hybrid.summary.semanticErrors || realSelector?.fallbacks) process.exitCode = 1;
