import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { planners, prepareRuntime, readEvents, scope } from "./agent-eval-runtime.js";
import { measureUsage } from "./agent-benchmark-metrics.js";
import { count, errorCategory, flag } from "./agent-benchmark-diagnostics.js";
import { PAPER_KINDS, paperTasks, measurePaperTask } from "./agent-paper-metrics.js";
import { robustEvalSuite } from "./eval-suite.js";
import { verifyPinnedCorpus } from "./pinned-corpus-validation.js";
import { describeEvaluationCheckout } from "./eval-run-config.js";

const { values } = parseArgs({ options: {
  real: { type: "boolean", default: false }, output: { type: "string" },
  arms: { type: "string" }, pair: { type: "string" }, kinds: { type: "string" },
} });
const choose = (arg, options) => {
  if (arg === undefined) return options;
  const entries = arg.split(",");
  if (entries.some(v => !options.includes(v)) || new Set(entries).size !== entries.length) {
    throw new Error("Expected a unique subset of " + options.join(","));
  }
  return entries;
};
const arms = choose(values.arms, ["rules", "llm", "llm-replan"]);
const kinds = choose(values.kinds, PAPER_KINDS);
const spec = robustEvalSuite.reports.find(r => r.id === "arxiv-real-paper-rerank");
const filePath = fileURLToPath(new URL("../" + spec.corpusPath, import.meta.url));
const corpus = await verifyPinnedCorpus({ filePath, expected: spec.corpusIntegrity });
const data = JSON.parse(await readFile(filePath, "utf8"));
const all = paperTasks(data.cases);
const pairs = choose(values.pair, [...new Set(all.map(t => t.pair))]);
const tasks = all.filter(t => pairs.includes(t.pair) && kinds.includes(t.kind));
if (!tasks.length) throw new Error("No paper comparisons selected");
if (values.output) {
  await access(path.dirname(values.output));
  await access(values.output).then(() => { throw new Error("Report already exists"); }, error => {
    if (error.code !== "ENOENT") throw error;
  });
}

const evaluate = async (directory, runtime, task, arm) => {
  const { rag, services, runAgentRag, createAgentRunService, createInMemoryAgentRunStore } = runtime;
  const sessionId = task.id + "-" + arm;
  const file = path.join(directory, sessionId + ".jsonl");
  process.env.RAG_OBSERVABILITY_EVENTS_PATH = file;
  const agentRunService = createAgentRunService({ agentRunStore: createInMemoryAgentRunStore() });
  const reads = [];
  let injected = false;
  const chat = async (ids, query, options) => {
    const read = { docIds: ids, phase: options?.retrievalPlan?.phase ?? null, pages: [] };
    reads.push(read);
    const isFirst = reads.length === 1;
    if (ids.some(id => !task.docIds.includes(id))) throw new Error("Read outside the selected paper pair");
    if (task.kind === "interrupted" && isFirst) {
      injected = true;
      Object.assign(read, { injected: true, abstained: true });
      return { abstained: true, text: "", citations: [], retrievedContexts: [], resolvedQuery: query };
    }
    let result = await rag.default(ids, query, { ...options, includeRetrievedContexts: true });
    if (task.kind === "refused" && isFirst) {
      injected = true;
      result = { ...result, abstained: true, text: "I do not have enough citation-backed evidence to identify a concrete difference reliably." };
    }
    read.pages = (result.retrievedContexts ?? []).map(({ docId, pageNumber }) => ({ docId, pageNumber }));
    read.abstained = Boolean(result.abstained);
    read.retrieved = count(result.evidenceSummary?.retrievedCount);
    read.usable = count(result.evidenceSummary?.usableCount);
    read.confident = flag(result.evidenceSummary?.confident);
    return result;
  };
  let body, status, error = null;
  const start = performance.now();
  const adapters = planners(arm, services);
  // Only "llm-replan" asks the model whether to read again. In the other arms
  // the rules decide, as in the product with AGENT_PLANNER_ROLLOUT=deterministic.
  if (arm !== "llm-replan") adapters.replanAdapter = services.createReplanAdapter(null);
  try {
    ({ body, status } = await runAgentRag({
      ...adapters, agentRunService, accessScope: scope, userId: scope.userId,
      question: task.question, docIds: task.docIds, sessionId,
      ragService: { chat, getDocument: rag.getDocument, listDocuments: rag.listDocuments },
      webChatService: async () => { throw new Error("External actions disabled"); },
    }));
  } catch (cause) {
    // Only the category: the message can quote a document.
    error = errorCategory(cause.code) ?? "runtime_error";
    status = cause.status ?? 500;
  }
  const latencyMs = Math.round(performance.now() - start);
  // Each request has a store of its own, so its run is found even when it threw.
  const run = (await agentRunService.listRuns({ accessScope: scope })).runs[0];
  if (run?.steps?.some(s => s.type === "capability_call")) throw new Error("Unexpected external action");
  const graph = run?.events?.find(e => e.type === "skill_graph_planned")?.payload;
  const events = await readEvents(file);
  return { arm, error, ...measurePaperTask({ task, body, graph, reads, status, injected, events }), latencyMs,
    ...measureUsage(events, values.real) };
};

const directory = await mkdtemp(path.join(tmpdir(), "agent-papers-"));
try {
  const runtime = await prepareRuntime(directory, values.real);
  const config = await import("../rag/config.js");
  const report = {
    version: 2, mode: values.real ? "real" : "simulated", startedAt: new Date().toISOString(),
    corpus, git: await describeEvaluationCheckout(), arms, pairs, kinds,
    embeddingModel: values.real ? config.getEmbeddingModel() : "deterministic",
    chatModel: values.real ? config.getChatModel() : "simulated",
    plannerModel: values.real ? process.env.OPENAI_PLANNER_MODEL || config.getChatModel() : "simulated",
    definition: "Citations to observed annotated pages from both papers, a non-abstaining comparison and, when requested, its non-abstaining dependent review. Does not assess semantic accuracy.",
    rows: [], summary: [],
  };
  const selected = new Set(tasks.flatMap(t => t.docIds));
  for (const doc of data.documents.filter(d => selected.has(d.key))) {
    console.error("Indexing", doc.key);
    const source = path.join(directory, doc.key + ".txt");
    await writeFile(source, doc.pages.join("\n\n"));
    await runtime.rag.ingestDocumentPages({
      docId: doc.key, fileName: doc.fileName, filePath: source, ownerUserId: scope.userId,
      workspaceId: scope.workspaceId, pages: doc.pages.map((text, i) => ({ text, pageNumber: i + 1 })),
    });
  }
  for (const task of tasks) {
    for (const arm of arms) {
      console.error("Running", task.id, arm);
      report.rows.push(await evaluate(directory, runtime, task, arm));
    }
  }
  for (const arm of arms) for (const kind of kinds) {
    const rows = report.rows.filter(row => row.arm === arm && row.kind === kind);
    const count = name => rows.filter(row => row[name]).length;
    const both = name => rows.filter(row => row[name]?.length === 2).length;
    report.summary.push({ arm, kind, n: rows.length, errors: count("error"),
      candidateTraces: rows.filter(row => row.candidateHits !== null).length,
      bothCandidates: both("candidateHits"), bothContexts: both("contextHits"), bothCited: both("citedHits"),
      executedChain: count("executedChain"), chain: count("chain"), grounded: count("grounded"),
      injected: count("injected"), replanApplied: count("replanApplied"), evidenceAndSteps: count("evidenceAndSteps") });
  }
  report.finishedAt = new Date().toISOString();
  if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ mode: report.mode, summary: report.summary }, null, 2));
  if (report.rows.some(row => row.error)) process.exitCode = 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
