import { readFile } from "node:fs/promises";
import path from "node:path";
import { measureUsage } from "./agent-benchmark-metrics.js";

export const scope = { userId: "benchmark", workspaceId: "isolated" };

// CLI process only. Pin all paths and service choices before importing storage,
// the vector index or any dependency that could capture either on import.
export const prepareRuntime = async (directory, real) => {
  if (real && !process.env.OPENAI_API_KEY?.trim()) throw new Error("--real requires OPENAI_API_KEY");
  Object.assign(process.env, {
    RAG_DATA_DIRECTORY: path.join(directory, "rag"),
    RAG_OBSERVABILITY_EVENTS_PATH: path.join(directory, "ingest.jsonl"),
    RAG_OBSERVABILITY_ENABLED: "true", RAG_SEMANTIC_CACHE: "off", RAG_EMBEDDING_CACHE_ENABLED: "false",
    RAG_RERANK_PROVIDER: "heuristic",
    PDF_PARSER: "pdfjs", DOCCOMPARE_STANDALONE: "1", ARCHIVE_RAG_ROLE: "all",
    RETRIEVAL_SERVICE_URL: "", MODEL_GATEWAY_URL: "", AGENT_SERVICE_URL: "",
    VECTOR_STORE_PROVIDER: "local", POSTGRES_DATABASE_URL: "", LONG_MEMORY_DATABASE_URL: "",
    ...(!real ? { OPENAI_API_KEY: "", RAG_CLAIM_JUDGE: "off" } : {}),
  });
  const { useEvaluationDataDirectory } = await import("./eval-data-directory.mjs");
  useEvaluationDataDirectory(process.env.RAG_DATA_DIRECTORY);
  const { applyStandaloneProfile } = await import("../standalone-profile.js");
  applyStandaloneProfile();
  if (!real) {
    const { configureOpenAIProvider } = await import("../rag/openai.js");
    const { simulatedProvider } = await import("./agent-benchmark-simulator.js");
    configureOpenAIProvider(simulatedProvider);
  }
  const rag = await import("../chat.js");
  await rag.initializeDocumentRegistry();
  const { createAgentRunService, createInMemoryAgentRunStore } = await import("../rag/agent-runs.js");
  const { runAgentRag } = await import("../rag/agent.js");
  const { buildIntentPlanCandidates } = await import("../rag/agent-intent-rules.js");
  return { rag, services: await import("../app-services.js"), createAgentRunService,
    createInMemoryAgentRunStore, runAgentRag, buildIntentPlanCandidates };
};

export const planners = (arm, services) => {
  process.env.AGENT_PLANNER_ROLLOUT = arm !== "rules" ? "llm" : "deterministic";
  const dagPlannerAdapter = services.createDagPlannerAdapter();
  return {
    dagPlannerAdapter,
    executionPlannerAdapter: services.createExecutionPlannerAdapter(),
    intentPlannerAdapter: services.createIntentPlannerAdapter(),
    replanAdapter: arm !== "llm-replan" ? null : services.createReplanAdapter(dagPlannerAdapter),
  };
};

export const readEvents = async file => {
  const log = await readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  return log.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
};

export const readUsage = async (file, real) => measureUsage(await readEvents(file), real);
