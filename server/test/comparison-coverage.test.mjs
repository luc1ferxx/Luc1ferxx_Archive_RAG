import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { buildAgentRetrievalQueries } from "../rag/agent-retrieval-queries.js";
import { buildComparisonCoverage } from "../rag/comparison-coverage.js";
import { configureEmbeddingDimensions } from "../rag/config.js";
import {
  executeDocumentRag,
  mergeRetrievedResults,
  retrievePerDocumentContextForQueriesInProcess,
} from "../rag/document-rag-execution.js";
import { resetEmbeddingCache } from "../rag/embedding-cache.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { buildEvidenceRequirements, dropCiteRequest, readComparedTopic } from "../rag/query-decomposer.js";
import { createRunUsage, runWithRunUsage } from "../rag/run-usage.js";
import { configureRagDataDirectory, getRagDataDirectory } from "../rag/storage.js";
import { addDocumentsToIndex, resetVectorStore } from "../rag/vector-store.js";
import { configurePgvectorRuntime, resetPgvectorRuntime } from "../rag/vector-store-pgvector.js";
import { createFakeVersionDatabase } from "./pgvector-version-fake-database.mjs";

const env = {
  POSTGRES_POOL_MAX: "4",
  RAG_HYBRID_ENABLED: "false",
  RAG_MAX_COMPARISON_SOURCES: "8",
  RAG_PGVECTOR_ITERATIVE_SCAN: "off",
  RAG_QUERY_DECOMPOSITION_ENABLED: "true",
  RAG_RERANK_ENABLED: "false",
  RETRIEVAL_SERVICE_MAX_QUERIES: "32",
  VECTOR_STORE_PROVIDER: "local",
};
const originalDirectory = getRagDataDirectory();
let saved;
let tempRoot;
let queries;
const embed = (text) => /^(?:payment terms|employee benefits)/i.test(text) ? [0, 1, 0, 0] : [1, 0, 0, 0];
const chunk = (docId, chunkIndex, pageContent, documentVersion) => ({
  id: `${docId}:${chunkIndex}`,
  metadata: { docId, chunkIndex, documentVersion, fileName: `${docId}.pdf`, pageNumber: chunkIndex + 1 },
  pageContent,
});
const question = "Compare notice period and payment terms.";
const compare = (docIds, query = question, phase = "primary", retrievalQueries = [{ id: "primary", query, primary: true }]) =>
  executeDocumentRag({
    query,
    resolvedQuery: query,
    docIds,
    selectedDocuments: docIds.map((docId) => ({ docId, fileName: `${docId}.pdf` })),
    agentRetrievalPlan: phase && {
      phase,
      intent: "comparison",
      retrievalQueries,
      retrievalOptions: { topKPerDoc: 1 },
    },
  });
const splitDocuments = [
  chunk("a", 0, "Notice period is 10 days. Payment terms are 30 days."),
  chunk("b", 0, "Notice period is 30 days."),
  chunk("b", 1, "Payment terms are 60 days."),
];
beforeEach(async () => {
  saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "compare-coverage-"));
  configureRagDataDirectory(tempRoot);
  configureEmbeddingDimensions(4);
  resetEmbeddingCache();
  resetVectorStore();
  queries = [];
  configureOpenAIProvider({
    embedQuery: async (query) => {
      queries.push(query);
      return embed(query);
    },
    embedTexts: async (texts) => texts.map(embed),
    completeText: async () => "Compare the supplied evidence [Source 1].",
  });
});
afterEach(async () => {
  resetPgvectorRuntime();
  resetOpenAIProvider();
  resetEmbeddingCache();
  resetVectorStore();
  configureEmbeddingDimensions(null);
  configureRagDataDirectory(originalDirectory);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(tempRoot, { force: true, recursive: true });
});

test("a replacement between queries drops all earlier chunks and provenance for just that document", () => {
  const result = (document, score, queryId) => ({ document, score, provenance: { queries: [{ queryId }] } });
  const previous = [
    result(chunk("a", 0, "Old"), 1, "first"),
    result(chunk("a", 1, "Deleted", 1), 1, "first"),
    result(chunk("b", 0, "Same"), 0.7, "first"),
  ];
  const next = [
    result(chunk("a", 0, "Replacement", 2), 0.6, "second"),
    result(chunk("b", 0, "Same", 1), 0.8, "second"),
  ];
  for (const groups of [[previous, next], [next, previous]]) {
    const merged = mergeRetrievedResults(...groups).sort((a, b) => a.document.id.localeCompare(b.document.id));
    assert.deepEqual(merged.map(({ document }) => document.pageContent), ["Replacement", "Same"]);
    assert.deepEqual(merged[0].provenance.queries, [{ queryId: "second" }]);
    assert.equal(merged[1].provenance.queries.length, 2);
  }
});

test("nine documents cannot yield a silently partial comparison in either order", async () => {
  const ids = Array.from({ length: 9 }, (_, i) => `d${i}`);
  await addDocumentsToIndex({
    documents: ids.map((id, i) => chunk(id, 0, `The notice period is ${i === 8 ? 30 : 10} days. All employees submit written notice to human resources before termination.`)),
  });
  const run = (selection) => compare(selection, "Compare the notice period.");
  for (const selection of [ids, ids.toReversed()]) {
    const { response } = await run(selection);
    assert.equal(response.abstained, true);
    assert.match(response.abstainReason, /source.*8/i);
    assert.equal(response.citations.length, 0);
    assert.equal(response.evidenceSummary.sourceBudget.exceeded, true);
  }
  assert.deepEqual(queries, []);
  process.env.RAG_MAX_COMPARISON_SOURCES = "9";
  for (const selection of [ids, ids.toReversed()]) {
    const { response } = await run(selection);
    assert.deepEqual(response.retrievedContexts.map((entry) => entry.docId), selection);
    assert.equal(response.comparisonAnalysisSummary.explicitConflictPairs.length, 8);
  }
});

test("internal evidence reads preserve document scope and bypass both answer writers", async () => {
  await addDocumentsToIndex({ documents: splitDocuments });
  let completions = 0;
  configureOpenAIProvider({
    embedQuery: async (q) => embed(q),
    embedTexts: async texts => texts.map(embed),
    completeText: async () => { completions++; throw new Error("unexpected writer"); },
  });
  for (const docIds of [["a"], ["a", "b"]]) {
    const query = docIds.length === 1 ? "Notice period" : "Compare notice period.";
    const result = await executeDocumentRag({
      docIds, selectedDocuments: docIds.map(docId => ({ docId })), query, resolvedQuery: query,
      evidenceOnly: true, includeRetrievedContexts: true,
    });
    assert.equal(result.traceFields.evidenceOnly, true);
    assert.equal(result.response.text, "");
    assert.deepEqual(new Set(result.response.retrievedContexts.map(c => c.docId)), new Set(docIds));
  }
  assert.equal(completions, 0);
});

test("a step that is no comparison reads each document and writes an ordinary answer", async () => {
  await addDocumentsToIndex({ documents: splitDocuments });
  const review = (query) => executeDocumentRag({
    docIds: ["a", "b"],
    forceComparison: true,
    isComparison: false,
    query,
    resolvedQuery: query,
    selectedDocuments: [{ docId: "a" }, { docId: "b" }],
    skillPrompt: "Review the risks.",
  });
  const { response, routeMode } = await review("Review the risks of the notice period.");

  assert.equal(routeMode, "compare");
  assert.deepEqual(new Set(response.citations.map(({ docId }) => docId)), new Set(["a", "b"]));
  // With it the answer would be checked as a comparison.
  assert.equal("comparisonAnalysisSummary" in response, false);
  assert.equal(response.text, "Compare the supplied evidence [Source 1].");
  // Its refusal says nothing of the comparison that stands beside it.
  assert.equal(
    (await review('Review the risks of the "parking permit".')).response.abstainReason,
    "I couldn't find enough grounded evidence that specifically addresses parking permit in the selected documents."
  );
});

test("only a missing document/requirement pair is searched, preserving the first comparison evidence", async () => {
  await addDocumentsToIndex({ documents: splitDocuments });
  const { response, traceFields } = await compare(["a", "b"]);
  assert.deepEqual(queries, [question, "payment terms"]);
  assert.equal(response.retrieval.queryCount, 2);
  assert.deepEqual(traceFields.comparisonSearches, [{ requirementId: "requirement-2", docIds: ["b"] }]);
  assert.deepEqual(response.retrievedContexts.map(({ docId, chunkIndex }) => docId + chunkIndex).sort(), ["a0", "b0", "b1"]);
  assert.deepEqual(response.evidenceSummary.requirementCoverage.map((row) => row.coveredDocIds), [["a", "b"], ["a", "b"]]);
});

test("fully covered comparisons and follow-ups incur no additional query", async () => {
  await addDocumentsToIndex({ documents: [...splitDocuments, chunk("c", 0, "Notice period is 15 days. Payment terms are 20 days.")] });
  const full = await compare(["a", "c"]);
  assert.equal(full.response.retrieval.queryCount, 1);
  const followUp = await compare(["a", "b"], question, "follow_up");
  assert.equal(followUp.response.retrieval.queryCount, 1);
  const direct = await compare(["a", "b"], question, null);
  assert.equal(direct.response.retrieval.queryCount, 3);
});

test("supplemental searches share the primary plan's query ceiling and route counters", async () => {
  const plan = buildAgentRetrievalQueries({ question, intent: "comparison", phase: "primary" });
  await addDocumentsToIndex({ documents: splitDocuments });
  process.env.RETRIEVAL_SERVICE_MAX_QUERIES = "3";
  const capped = await compare(["a", "b"], question, "primary", plan);
  assert.equal(capped.response.retrieval.queryCount, 3);
  process.env.RETRIEVAL_SERVICE_MAX_QUERIES = "4";
  const { response, traceFields } = await compare(["a", "b"], question, "primary", plan);
  assert.equal(response.retrieval.queryCount, 4);
  assert.equal(response.retrieval.routes.dense.queryCount, 4);
  assert.equal(traceFields.retrievalQueries.length, 4);
  assert.deepEqual(traceFields.comparisonSearches, [{ requirementId: "requirement-2", docIds: ["b"] }]);
});

test("evidence omitted by the source cap is reported separately from a retrieval miss", async () => {
  process.env.RAG_MAX_COMPARISON_SOURCES = "2";
  await addDocumentsToIndex({ documents: splitDocuments });
  const { response } = await compare(["a", "b"]);
  assert.deepEqual(response.retrievedContexts.map(({ docId }) => docId), ["a", "b"]);
  assert.deepEqual(response.evidenceSummary.requirementCoverage[1].missingDocIds, []);
  assert.deepEqual(response.evidenceSummary.requirementCoverage[1].omittedDocIds, ["b"]);
});

test("three distinct items get space ahead of optional chunks under the shared cap", async () => {
  await addDocumentsToIndex({
    documents: ["a", "b"].flatMap((docId) => [
      chunk(docId, 0, "Notice period is 5 days."),
      chunk(docId, 1, "Payment terms are 10 days."),
      chunk(docId, 2, "Service credit is available."),
      chunk(docId, 3, "Unrelated text with numbers 30, 50 and 400."),
    ]),
  });
  process.env.RAG_MAX_COMPARISON_SOURCES = "6";
  const { response } = await compare(["a", "b"], "Compare notice period and payment terms and service credit.", null);
  assert.deepEqual(response.evidenceSummary.requirementCoverage.map((row) => row.coveredDocIds),
    [["a", "b"], ["a", "b"], ["a", "b"]]);
  assert.equal(response.retrievedContexts.length, 6);
  assert.ok(response.retrievedContexts.every(({ chunkIndex }) => chunkIndex < 3));
});

test("a missing comparison item never triggers repeated queries or a no-difference shortcut", async () => {
  await addDocumentsToIndex({ documents: ["a", "b"].map((id) => chunk(id, 0, "Notice period is 10 days.")) });
  const { response } = await compare(["a", "b"]);
  assert.equal(response.retrieval.queryCount, 2);
  assert.deepEqual(response.evidenceSummary.requirementCoverage[1].missingDocIds, ["a", "b"]);
  assert.equal(response.comparisonAnalysisSummary.shouldShortCircuitNoMaterialDifference, false);
});

test("the question's scope phrase is not part of the last comparison item", async () => {
  await addDocumentsToIndex({
    documents: ["a", "b"].map((id) => chunk(id, 0, "Notice period is 10 days. The termination fee is 500 dollars.")),
  });
  const stated = await compare(["a", "b"], "Compare the notice period and the termination fee in these two contracts");
  assert.deepEqual(stated.response.evidenceSummary.requirementCoverage.map((row) => row.missingDocIds), [[], []]);
  assert.equal(stated.response.retrieval.queryCount, 1);
  assert.equal(stated.response.comparisonAnalysisSummary.shouldShortCircuitNoMaterialDifference, true);
  const absent = await compare(["a", "b"], "Compare the notice period and the indemnity cap in both contracts");
  assert.deepEqual(absent.response.evidenceSummary.requirementCoverage[1].missingDocIds, ["a", "b"]);
});

const coveredBy = (query, texts) =>
  buildComparisonCoverage({
    requirements: buildEvidenceRequirements({ query, mode: "compare" }),
    resultsByDocument: new Map(Object.entries(texts).map(([docId, text]) => [docId, [{ document: chunk(docId, 0, text) }]])),
  }).map((row) => row.coveredDocIds);

test("a Chinese item needs its own character pairs, not single characters of another clause", () => {
  const texts = {
    a: "第三条 合同期限为三年。第五条 付款期限为收到发票后三十日，付款的方式为银行转账。",
    b: "第十条 保密。双方对商业秘密负有保密义务，保密期限为终止后三年，本条款继续有效。",
  };
  assert.deepEqual(coveredBy("对比两份合同的合同期限、付款期限以及付款方式", texts), [["a"], ["a"], ["a"]]);
  // Without 的 the item is 合同期限, never 期限 alone.
  assert.deepEqual(coveredBy("对比两份合同期限、保密期限", texts), [["a"], ["b"]]);
});

test("a Chinese question tail is not part of the last comparison item", () => {
  const texts = {
    a: "第五条 付款期限为三十日。第九条 违约金为合同总额的百分之十。",
    b: "第五条 付款期限为六十日。违反本合同约定的，承担相应责任；双方另有不同约定的除外。保密信息应妥善保管。",
  };
  for (const question of [
    "这两份合同的付款期限、违约金有什么不同？",
    "两份合同的付款期限、违约金分别是多少？",
    // The router's other comparison words, and 的区别 followed by 是什么.
    "两份合同的付款期限、违约金有什么不一样？",
    "两份合同的付款期限、违约金不同吗？",
    "两份合同的付款期限、违约金是否相似？",
    "两份合同的付款期限、违约金有哪些共同点？",
    "两份合同的付款期限、违约金的区别是什么？",
    // The same words with nothing in front, as English "compare" and "difference" are stop words.
    "两份合同的付款期限、违约金对比",
    "两份合同的付款期限、违约金的比较",
    "两份合同的付款期限、违约金差异",
    // 请问 opens the question as 请 does.
    "请问这两份合同的付款期限、违约金区别？",
  ]) {
    assert.deepEqual(coveredBy(question, texts), [["a", "b"], ["a"]], question);
  }
  // 是否 before anything but a comparison word (一致, 相同, 相似 …) belongs to the item: 保密信息 alone does not cover it.
  assert.deepEqual(coveredBy("对比付款期限、保密信息是否包括技术资料", texts), [["a", "b"], []]);
  // 变化 with nothing in front belongs to the item: stating a price is not stating how it changes.
  const price = { a: "付款期限三十日。价格变化须提前三十日通知。", b: "付款期限六十日。价格为每件一百元。" };
  assert.deepEqual(coveredBy("对比付款期限、价格变化", price), [["a", "b"], ["a"]]);
});

test("the scope phrase may name papers or reports, and in Chinese any noun between a count or 这些 and 的", () => {
  const en = { a: "We describe our methods. The datasets are SQuAD and NQ.", b: "Our methods differ. Datasets: MS MARCO." };
  assert.deepEqual(coveredBy("Compare the methods and the datasets in these two papers", en), [["a", "b"], ["a", "b"]]);
  assert.deepEqual(coveredBy("Compare the methods and the ablations in both reports", en), [["a", "b"], []]);
  const zh = { a: "本文提出了一种新的检索方法。我们在 SQuAD 数据集上进行实验。", b: "我们的方法基于图神经网络。实验使用 MS MARCO 数据集。" };
  assert.deepEqual(coveredBy("对比这两篇论文的方法、数据集", zh), [["a", "b"], ["a", "b"]]);
  assert.deepEqual(coveredBy("比较两份年报的方法、营收", zh), [["a", "b"], []]);
  // A listed noun without 的 keeps the item whole: 合同违约金的计算方式 is never 计算方式 alone.
  const fee = { a: "违约金的计算方式为按日千分之一。付款期限三十日。", b: "运费计算方式见附件。付款期限六十日。" };
  assert.deepEqual(coveredBy("对比两份合同违约金的计算方式、付款期限", fee), [["a"], ["a", "b"]]);
  // 这些文档里的 is "in these documents".
  assert.deepEqual(coveredBy("对比这些文档里的付款期限、违约金", fee), [["a", "b"], ["a"]]);
  // The wording of the project's own contract question (agent-compound-contract.test.mjs).
  assert.deepEqual(coveredBy("帮我比较这两份供应商合同的付款期限、违约金", fee), [["a", "b"], ["a"]]);
});

test("an appended topic stays in the retrieval query and out of the comparison item", () => {
  const query = "Compare the monthly data transfer limit and the notice period";
  const [, second] = buildEvidenceRequirements({ query, mode: "compare" });
  assert.match(second.query, /^the notice period for the .*monthly data transfer limit$/);
  assert.deepEqual(coveredBy(query, { a: "The notice period is 60 days." }), [[], ["a"]]);
});

test("an unrelated hit on a targeted search cannot replace or dilute earlier evidence", async () => {
  await addDocumentsToIndex({
    documents: [splitDocuments[0], splitDocuments[1], chunk("b", 1, "Employee benefits begin after 90 days.")],
  });
  const { response } = await compare(["a", "b"]);
  assert.deepEqual(response.evidenceSummary.requirementCoverage[1].missingDocIds, ["b"]);
  assert.deepEqual(response.retrievedContexts.map(({ text }) => text), splitDocuments.slice(0, 2).map((doc) => doc.pageContent));
});

test("an exhausted run budget skips supplemental comparison searches", async () => {
  await addDocumentsToIndex({ documents: splitDocuments });
  const usage = createRunUsage({ limits: { maxTokens: 1 } });
  usage.used.tokens = 1;
  const { response } = await runWithRunUsage(usage, () => compare(["a", "b"]));
  assert.equal(response.retrieval.queryCount, 1);
  assert.deepEqual(response.evidenceSummary.requirementCoverage[1].missingDocIds, ["b"]);
});

test("a replacement between subqueries leaves one version per document and is not searched again", async () => {
  process.env.VECTOR_STORE_PROVIDER = "pgvector";
  const { runtime } = createFakeVersionDatabase();
  const reads = [];
  configurePgvectorRuntime({
    ...runtime,
    query: async (sql, values) => {
      if (!/AS vector_score/.test(sql)) return runtime.query(sql, values);
      const [docId] = values[1];
      const chunkIndex = JSON.parse(values[0])[1];
      const documentVersion = docId === "a" ? 1 : reads.some((read) => read.docId === "b") ? 2 : 1;
      reads.push({ docId, chunkIndex, documentVersion });
      return { rows: [{
        chunk_id: docId + ":" + chunkIndex,
        chunk_index: chunkIndex,
        content: chunkIndex ? "Payment terms are 15 days." : "Notice period is 30 days.",
        doc_id: docId,
        metadata: { docId, documentVersion },
        vector_score: 1,
      }] };
    },
  });
  const { resultsByDocument, retrieval } = await retrievePerDocumentContextForQueriesInProcess({
    docIds: ["a", "b"],
    retrievalQueries: ["notice period", "payment terms"].map((query) => ({ query, id: query })),
    retrievalOptions: { topKPerDoc: 1 },
  });
  assert.equal(reads.length, 4);
  assert.equal(retrieval.queryCount, 2);
  assert.deepEqual(resultsByDocument.get("b").map(({ document }) => document.metadata.documentVersion), [2]);
  assert.equal(resultsByDocument.get("a").length, 2);
});

test("comparison search concurrency is shared across subqueries and preserves result order", async () => {
  process.env.VECTOR_STORE_PROVIDER = "pgvector";
  process.env.RAG_HYBRID_ENABLED = "true";
  const { runtime } = createFakeVersionDatabase();
  let active = 0;
  let peak = 0;
  let count = 0;
  configurePgvectorRuntime({
    ...runtime,
    query: async (sql, values) => {
      if (!/AS vector_score|_sparse_search\(|AS sparse_score/.test(sql)) return runtime.query(sql, values);
      count++;
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return runtime.query(sql, values);
    },
  });
  const docIds = ["c", "d", "a", "e", "b"];
  const { resultsByDocument } = await retrievePerDocumentContextForQueriesInProcess({
    docIds,
    retrievalQueries: ["fees", "terms", "interest"].map((query) => ({ query, id: query })),
  });
  assert.equal(count, 30);
  assert.ok(peak >= 2 && peak <= 4, `peak was ${peak}`);
  assert.deepEqual([...resultsByDocument.keys()], docIds);
});

// The workbench's Compare button sends one of these two drafts.
test("the app's own Compare drafts are one request, not a list of items to look up", async () => {
  const source = await readFile(new URL("../../src/archiveI18n.js", import.meta.url), "utf8");
  const drafts = [...source.matchAll(/"workflow\.compare\.draft": "([^"]+)"/g)].map((match) => match[1]);

  assert.equal(drafts.length, 2);

  for (const query of drafts) {
    assert.equal(buildEvidenceRequirements({ query, mode: "compare" }).length, 1, query);
  }
});

test("the names of the compared are no items, and what is asked about them is searched without them", async () => {
  const papers = ["2210.03629-react-reasoning-acting.pdf", "2302.04761-toolformer.pdf"];
  const contracts = ["Acme_MSA_2024.pdf", "globex-services.pdf"];
  // With what is asked in the names of the files.
  const agreements = ["Acme-Confidentiality-Agreement.pdf", "Globex-Services-Agreement.pdf"];
  const titles = ["ReAct Synergizing Reasoning and Acting in Language Models.pdf", "Toolformer Language Models Can Teach Themselves to Use Tools.pdf"];
  for (const [query, fileNames, topic, items] of [
    ["Compare ReAct and Toolformer in how they use tools.", papers, "in how they use tools.", []],
    ["how does react differ from toolformer in the use of tools?", papers, "how does in the use of tools?", []],
    ["Compare Acme and Globex Payment Terms and Liability Caps.", contracts, "Payment Terms and Liability Caps.", ["Payment Terms", "Liability Caps"]],
    ["Compare Acme and Globex. Termination and liability matter.", contracts, "Termination and liability matter.", ["Termination", "liability matter"]],
    ["Compare Acme and Globex on Confidentiality and Termination.", agreements, "on Confidentiality and Termination.", ["on Confidentiality", "Termination"]],
    ["Compare acme's and globex's fees and notice.", ["contract-acme.pdf", "contract-globex.pdf"], "fees and notice.", ["fees", "notice"]],
    ["对比甲方案和乙方案的付款、终止条款", ["甲方案.pdf", "乙方案.pdf"], "的付款、终止条款", ["的付款", "终止条款"]],
    ["Compare ReAct and Toolformer in how they rank queries and documents, citing both papers.", papers, "in how they rank queries and documents, citing both papers.", ["in how they rank queries", "documents, citing both papers"]],
    ["对比 ReAct 和 Toolformer 这两篇论文如何使用工具", papers, "如何使用工具", []],
    // One of them in a file name is enough when the other is written like a name.
    ["How do DPR and ColBERT differ in how they score a match?", ["dense-retrieval.pdf", "colbert.pdf"], "How do differ in how they score a match?", []],
    ["RAG与Self-RAG在检索控制上有什么不同？", ["rag-nlp.pdf", "self-rag.pdf"], "在检索控制上有什么不同？", []],
    ["What do the Acme agreement and the Globex agreement say on fees and termination?", contracts, "What do the say on fees and termination?", ["What do the say on fees", "termination"]],
    // Nothing but names, names that are not in a row, and names that no file name has.
    ["Compare ReAct and Toolformer.", papers, null, ["Compare ReAct", "Toolformer"]],
    ["What are the main differences between ReAct and Toolformer?", papers, null, ["What are the main differences between ReAct", "Toolformer"]],
    ["Compare fees in the Acme contract and notice in the Globex contract.", contracts, null, ["Compare fees in the Acme contract", "notice in the Globex contract"]],
    ["Compare Acme and Globex on liability.", ["contract-1.pdf", "contract-2.pdf"], null, ["Compare Acme", "Globex on liability"]],
    ["Compare Acme and Globex on liability.", undefined, null, ["Compare Acme", "Globex on liability"]],
    ["Summarize the key differences between ReAct and Toolformer in detail.", papers, null, ["Summarize the key differences between ReAct", "Toolformer in detail"]],
    ["总结ReAct和Toolformer的核心差异", papers, null, []],
    // Items, also when a file name has them.
    ["Compare GDPR and CCPA duties in both policies.", ["GDPR-policy.pdf", "retention-policy.pdf"], null, ["Compare GDPR", "CCPA duties in both policies"]],
    ["对比两份合同的SLA、KPI、违约金", ["云服务-SLA.pdf", "云服务-DPA.pdf"], null, ["对比两份合同的SLA", "KPI", "违约金"]],
    ["What are the differences in Confidentiality and Termination?", agreements, null, ["What are the differences in Confidentiality", "Termination"]],
    ["Compare how the papers handle reasoning and tools.", titles, null, ["Compare how the papers handle reasoning", "tools"]],
    ["Compare the Termination and Liability clauses in both.", contracts, null, ["Compare the Termination", "Liability clauses in both"]],
    ["Compare Payment and Termination in both.", ["payment-acme.pdf", "payment-globex.pdf"], null, ["Compare Payment", "Termination in both"]],
  ]) {
    assert.equal(readComparedTopic(query, fileNames), topic, query);
    assert.deepEqual(buildEvidenceRequirements({ fileNames, query, mode: "compare" }).flatMap(({ item }) => item ?? []), items, query);
  }

  await addDocumentsToIndex({
    documents: [chunk("acme", 0, "Notice period is 10 days."), chunk("globex", 0, "Notice period is 30 days.")],
  });
  const query = "Compare Acme and Globex on the notice period.";
  await compare(["acme", "globex"], query);
  assert.deepEqual(queries, [query, "on the notice period."]);
  // A follow-up keeps the queries it was planned with.
  const next = "Compare Acme and Globex on the payment terms.";
  await compare(["acme", "globex"], next, "follow_up", [{ id: "follow-up-evidence", query: next, primary: true }]);
  assert.deepEqual(queries.slice(2), [next]);

  const started = performance.now();
  for (const text of ["A,", "A and ", "Aa ", "A-", "react ", "react-", "react and the ", "react AA and "]) readComparedTopic(text.repeat(20_000), papers);
  // Many files that begin alike.
  const invoices = Array.from({ length: 2000 }, (_, index) => `${index % 2 ? "Acme" : "Globex"} invoice ${index}.pdf`);
  readComparedTopic("Compare acme and globex, ".repeat(300), invoices);
  assert.equal(readComparedTopic("Compare Acme and Globex on fees.", invoices), "on fees.");
  // It takes 2.5 s on a CI runner.
  assert.ok(performance.now() - started < 20_000);
});

test("a sentence that only asks to cite is not searched for", () => {
  for (const [question, searched] of [
    ["Review the risks of both approaches. Cite both papers.", "Review the risks of both approaches."],
    ["What is the notice period? Please cite the page.", "What is the notice period?"],
    ["违约金是多少？请注明出处。", "违约金是多少？"],
    ["Cite both papers.", null],
    ["Compare the contracts. Cite the clauses that limit liability.", null],
    ["Which cases does the memo cite?", null],
  ]) {
    assert.equal(dropCiteRequest(question), searched ?? question);
  }
});
