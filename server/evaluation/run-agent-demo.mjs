// CLI only. Use an empty archive, no developer .env, and no remote model.
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: { "api-only": apiOnly, "interrupt-comparison": interrupt } } = parseArgs({
  options: { "api-only": { type: "boolean" }, "interrupt-comparison": { type: "boolean" } },
});
const root = fileURLToPath(new URL("../../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "archive-agent-demo-"));
const previous = process.cwd();
// npm passes a terminal's Ctrl+C on, so one press arrives here twice within milliseconds.
// Only a signal more than a second later is a second press: it ends the process without the cleanup.
let stoppedAt;
const stopping = new Promise(resolve => {
  const stop = () => {
    stoppedAt ??= Date.now();
    if (Date.now() - stoppedAt > 1000) process.exit(1);
    resolve();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
});
let app, server;
try {
  process.chdir(directory);
  for (const key of Object.keys(process.env)) {
    if (!/^(PATH|HOME|TMPDIR|TEMP|TMP|LANG|SystemRoot|USERPROFILE|NODE_V8_COVERAGE)$/i.test(key)) delete process.env[key];
  }
  const uploadsDirectory = join(directory, "uploads");
  const uploadSessionDirectory = join(directory, "sessions");
  Object.assign(process.env, {
    VITE_DOMAIN: "same-origin",
    RAG_DATA_DIRECTORY: join(directory, "rag"),
    RAG_OBSERVABILITY_EVENTS_PATH: join(directory, "events.jsonl"),
    RAG_OBSERVABILITY_ENABLED: "true",
    RAG_SEMANTIC_CACHE: "off",
    RAG_EMBEDDING_CACHE_ENABLED: "false",
    RAG_RERANK_PROVIDER: "heuristic",
    PDF_PARSER: "pdfjs",
    DOCCOMPARE_STANDALONE: "1",
    ARCHIVE_RAG_ROLE: "all",
    VECTOR_STORE_PROVIDER: "local",
    RAG_CLAIM_JUDGE: "off",
    AGENT_PLANNER_ROLLOUT: "llm",
    UPLOADS_DIRECTORY: uploadsDirectory,
    UPLOAD_SESSION_DIRECTORY: uploadSessionDirectory,
    FEEDBACK_DIRECTORY: join(directory, "feedback"),
  });
  if (!apiOnly) {
    console.log("正在构建网页，请稍候。此时按 Ctrl+C，要等启动结束才会退出并清除演示数据。过一秒再按一次会立即退出，但不清除数据。");
    const { build } = await import("vite");
    process.env.FRONTEND_BUILD_DIRECTORY = join(directory, "build");
    await build({
      root, envDir: false, cacheDir: join(directory, "cache"), configLoader: "runner",
      build: { outDir: process.env.FRONTEND_BUILD_DIRECTORY }, logLevel: "error",
    }).catch(error => {
      // The terminal's Ctrl+C also ends esbuild, so an interrupted build fails: that is no error here.
      if (!stoppedAt) throw error;
    });
  }

  const { useEvaluationDataDirectory } = await import("./eval-data-directory.mjs");
  useEvaluationDataDirectory(process.env.RAG_DATA_DIRECTORY);
  (await import("../standalone-profile.js")).applyStandaloneProfile();
  const { simulatedProvider } = await import("./agent-benchmark-simulator.js");
  (await import("../rag/openai.js")).configureOpenAIProvider(simulatedProvider);
  const { createApp } = await import("../app.js");
  const { createTaskService, createInMemoryTaskStore } = await import("../rag/tasks.js");
  const { createCapabilityRegistry } = await import("../rag/capabilities/registry.js");
  const { createActionTaskService, createTaskCreateCapability } = await import("../rag/capabilities/actions.js");
  const taskService = createTaskService({ taskStore: createInMemoryTaskStore() });
  const unavailable = async () => { throw new Error("Network tools are disabled in this demo."); };
  const { ingestDocument, default: chat } = await import("../chat.js");
  // Only the isolated CLI can drop a read. Retain the original PDF index,
  // approvals and graph runtime, and let every subsequent read run normally.
  let interruptNextCompare = interrupt;
  const demoChat = async (ids, query, options) => {
    if (interruptNextCompare && options?.skillRequest?.forceComparison) {
      interruptNextCompare = false;
      console.log("演示故障已注入，首次跨文档比较返回空证据。后续请求恢复正常。");
      return { abstained: true, text: "", citations: [], retrievedContexts: [], resolvedQuery: query };
    }
    return chat(ids, query, options);
  };
  console.log("演示不连接真实的模型服务，下面的启动检查会报告 openai=error，这是正常的。");
  app = await createApp({
    uploadsDirectory, uploadSessionDirectory, taskService,
    ragService: { chat: demoChat },
    chatMcp: unavailable,
    arxivService: { search: unavailable, downloadPdf: unavailable },
    capabilityRegistry: createCapabilityRegistry([
      createTaskCreateCapability({ actionTaskService: createActionTaskService({ taskService }) }),
    ]),
  });
  const { writeDocCompareFixtures } = await import("./build-doccompare-fixtures.mjs");
  for (const { docId, filePath, fileName } of await writeDocCompareFixtures(uploadsDirectory)) {
    if (docId.startsWith("verify-vendor-")) await ingestDocument({ docId, filePath, fileName });
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  console.log("离线演示使用模拟模型和临时数据。" + (apiOnly ? "请向此地址 POST " + url + "/chat" : "请打开 " + url));
  if (apiOnly) console.log('docIds = ["verify-vendor-a", "verify-vendor-b"]');
  if (interrupt) console.log("演示一次空结果，先发「比较两份合同的主要差异，再审查风险。」查看计划如何变化。");
  console.log("选中两份合同，试试「比较两份合同的责任上限和解约通知期，找出风险。如果解约通知期相差超过 30 天，就生成一条法务复核待办。」");
  console.log("把 30 改成 60 验证跳过，再加上付款期限验证缺证。按 Ctrl+C 退出并清除演示数据。");
  await stopping;
} finally {
  try {
    if (server?.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await app?.locals.stop();
  } finally {
    process.chdir(previous);
    await rm(directory, { recursive: true, force: true });
  }
}
