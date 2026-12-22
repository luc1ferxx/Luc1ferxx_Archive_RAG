import { planners, prepareRuntime, readUsage, scope } from "./agent-eval-runtime.js";
import { errorCategory, failureStages, readObservation } from "./agent-benchmark-diagnostics.js";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { AGENT_BENCHMARK_CASES as cases } from "./agent-benchmark-cases.js";
import { BENCHMARK_ARMS, describeFailure, pairedReplanGain, scoreBenchmarkCase, summarizeArm } from "./agent-benchmark-metrics.js";
import { DOCCOMPARE_FIXTURES, writeDocCompareFixtures } from "./build-doccompare-fixtures.mjs";

const { values } = parseArgs({
  options: {
    real: { type: "boolean", default: false },
    output: { type: "string" },
    only: { type: "string" },
    arms: { type: "string" },
  },
});

const select = (option, allowed) => {
  if (option === undefined) return allowed;
  const requested = option.split(",");
  if (new Set(requested).size !== requested.length || requested.some((id) => !allowed.includes(id))) {
    throw new Error(`Expected a comma-separated subset of ${allowed.join(",")}`);
  }
  return requested;
};
const arms = select(values.arms, BENCHMARK_ARMS);
const ids = select(values.only, cases.map((row) => row.id));
const selected = cases.filter((row) => ids.includes(row.id));
const prepare = async (directory) => {
  const runtime = await prepareRuntime(directory, values.real);
  const { rag } = runtime;
  const fixtures = await writeDocCompareFixtures(path.join(directory, "pdfs"));
  const requiredDocs = new Set(cases.flatMap((row) => row.docIds));
  for (const { docId, fileName, filePath, pageCount } of fixtures.filter((doc) => requiredDocs.has(doc.docId))) {
    const doc = await rag.ingestDocument({
      docId, filePath, fileName, ownerUserId: scope.userId, workspaceId: scope.workspaceId,
    });
    if (doc.pageCount !== pageCount) throw new Error(`Unexpected page count for ${fileName}`);
  }
  return runtime;
};

const execute = async (runtime, directory, arm, testCase) => {
  const { rag, services, runAgentRag, createAgentRunService, createInMemoryAgentRunStore } = runtime;
  const { question, docIds, fault } = testCase;
  const sessionId = `${arm}-${testCase.id}`;
  const file = path.join(directory, `${sessionId}.jsonl`);
  process.env.RAG_OBSERVABILITY_EVENTS_PATH = file;
  const agentRunService = createAgentRunService({ agentRunStore: createInMemoryAgentRunStore() });
  const reads = [];
  let chatCalls = 0;
  let evidenceOnlyReads = 0;
  const chat = async (...args) => {
    chatCalls += 1;
    if (args[2]?.evidenceOnly === true) evidenceOnlyReads++;
    if (arm !== "rag" && fault && chatCalls === 1) {
      reads.push({ status: fault === "timeout_once" ? "injected_timeout" : "injected_empty" });
      if (fault === "timeout_once") {
        const timeout = new Error("Simulated retrieval timeout");
        timeout.code = "ETIMEDOUT";
        timeout.stack = `Expected timeout injection (${sessionId})`;
        throw timeout;
      }
      return { text: "", abstained: true, citations: [], retrievedContexts: [], resolvedQuery: args[1] };
    }
    try {
      const reply = await rag.default(...args);
      reads.push(readObservation({ reply, testCase }));
      return reply;
    } catch (cause) {
      reads.push({ status: "error", code: errorCategory(cause.code) });
      throw cause;
    }
  };
  let body, status, error = null;
  const start = performance.now();
  try {
    if (arm === "rag") {
      // No agent, planner, fault harness or approval path on this surface.
      const result = await chat(docIds, question, { accessScope: scope, sessionId, includeRetrievedContexts: true });
      body = { agentAnswer: result.text, ragSources: result.citations, ragAbstained: result.abstained };
      status = 200;
    } else {
      ({ status, body } = await runAgentRag({
        ...planners(arm, services),
        question, docIds, sessionId, accessScope: scope, userId: scope.userId, agentRunService,
        ragService: { chat, getDocument: rag.getDocument, listDocuments: rag.listDocuments },
        webChatService: async () => { throw new Error("No web tools in the contract benchmark"); },
      }));
    }
  } catch (cause) {
    error = errorCategory(cause.code) ?? "runtime_error";
    status = cause.status ?? 500;
  }
  const latencyMs = Math.round((performance.now() - start) * 100) / 100;
  const run = arm === "rag" ? undefined : (await agentRunService.listRuns({ accessScope: scope })).runs[0];
  // When a tool timeout aborts the response, probe the candidate layer alone.
  // Never infer which intent the planner selected from this probe.
  const seenCandidates = arm !== "rag" && !body?.agentObservability?.intentPlanner?.candidateIntentIds
    ? runtime.buildIntentPlanCandidates({ question, docIds }).map(({ id }) => id) : undefined;
  const row = {
    ...scoreBenchmarkCase({
      arm, testCase, body, run, status, chatCalls, seenCandidates,
      injected: Boolean(fault && arm !== "rag" && chatCalls), error,
    }),
    reads, latencyMs, evidenceOnlyReads, ...await readUsage(file, values.real),
  };
  return { ...row, failureStages: failureStages(row) };
};

const main = async () => {
  if (values.output) {
    // Refuse an existing report before spending on an endpoint. Keep wx at
    // publication as another process may write the path during the run.
    try {
      await access(values.output);
      throw new Error(`Report already exists at ${values.output}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await access(path.dirname(values.output));
  }
  const directory = await mkdtemp(path.join(tmpdir(), "agent-benchmark-"));
  try {
    const runtime = await prepare(directory);
    const { describeEvaluationCheckout, describeRetrievalConfig, describeChunkingConfig } = await import("./eval-run-config.js");
    const config = await import("../rag/config.js");
    const report = {
      version: 2, startedAt: new Date().toISOString(),
      mode: values.real ? "real" : "simulation",
      usageScope: values.real
        ? "统计每题处理期间的模型调用，排除 PDF 入库。tokenSources 标记实际值与估算值。任一调用无定价、出错或无计量时整题费用为 null。费用为配置估算，不能代替服务商账单。"
        : "使用脚本化模型输出，未访问外部模型。token 和费用为 null。计时仅供排查执行开销。",
      config: {
        git: await describeEvaluationCheckout(), arms, ids,
        queryEmbeddingCache: config.isQueryEmbeddingCacheEnabled(),
        corpusSha256: createHash("sha256").update(JSON.stringify([DOCCOMPARE_FIXTURES, cases])).digest("hex"),
        embeddingModel: values.real ? config.getEmbeddingModel() : "deterministic",
        chatModel: values.real ? config.getChatModel() : "evidence-extraction",
        claimJudge: config.getClaimJudgeMode(),
        answerTemperature: config.getAnswerTemperature(), answerMaxTokens: config.getAnswerMaxTokens(),
        retrieval: await describeRetrievalConfig(), chunking: await describeChunkingConfig(),
      },
      summary: {}, rows: [],
    };
    console.error(values.real ? "Real provider. No actions will be approved." :
      "SIMULATION. The llm arms validate scripted provider responses. Only llm-replan enables repair. No model-quality claims.");
    for (const testCase of selected) {
      for (const arm of arms) {
        if (values.real) console.error(`Running ${testCase.id} / ${arm}`);
        report.rows.push(await execute(runtime, directory, arm, testCase));
      }
    }
    for (const arm of arms) {
      report.summary[arm] = summarizeArm(report.rows.filter((row) => row.arm === arm));
    }
    report.pairedReplanGain = pairedReplanGain(report.rows);
    if (report.rows.some((row) => row.evidenceOnlyReads)) {
      report.contractScope = values.real
        ? "合同比较走 evidenceOnly 时，实际向量模型参与检索，抽取、差值、风险提示和审批条件由规则计算，不调用答案模型。故障注入可能在检索前终止。"
        : "合同比较走 evidenceOnly 时，使用模拟向量检索和确定性条款规则，不调用答案模型。";
    }
    report.failures = report.rows.filter((row) => row.taskSuccess === false).map(describeFailure);
    report.completedAt = new Date().toISOString();
    if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ mode: report.mode, summary: report.summary, pairedReplanGain: report.pairedReplanGain }, null, 2));
    // A deliberately injected timeout reaching the surface is a failed task,
    // but still a valid measurement. Unexpected runtime errors fail the CLI.
    if (report.rows.some((row) => row.error && !(row.injected &&
      ["ETIMEDOUT", "AGENT_DEPENDENCY_TIMEOUT"].includes(row.error)))) process.exitCode = 1;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

await main();
