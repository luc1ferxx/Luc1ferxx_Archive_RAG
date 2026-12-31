import test from "node:test";
import assert from "node:assert/strict";
import { buildIntentPlanCandidates, buildPlan, detectPlanSignals } from "../rag/agent-intent-rules.js";
import { classifyAgentQueryIntent } from "../rag/agent-query-planner.js";
import { buildPreExecutionClarification } from "../rag/agent-planner.js";
import { routeQuery } from "../rag/query-router.js";

test("comparison terms agree across candidates, planner and retrieval", () => {
  for (const term of ["差别", "区别", "异同", "不一样", "相较", "differs", "similarities"]) {
    const question = `两份政策的年假天数有什么${term}？`;
    const docIds = ["a", "b"];
    const input = { question, docIds };
    assert.ok(buildIntentPlanCandidates(input).some(({ id }) => id === "compare_documents"), term);
    assert.equal(buildPlan(input).mode, "compare_documents", term);
    assert.equal(classifyAgentQueryIntent(input), "comparison", term);
    assert.equal(routeQuery({ query: question, docIds }).mode, "compare", term);
  }
  const question = "文中的两种方法有什么区别？";
  assert.equal(buildPlan({ question, docIds: ["a"] }).mode, "document");
  assert.equal(routeQuery({ query: question, docIds: ["a"] }).mode, "qa");
});

test("between, across, 之间 and 类似 alone leave a fact question a fact question", () => {
  const docIds = ["a", "b"];
  for (const question of [
    "How many days must pass between the invoice date and payment?",
    "What is the confidentiality obligation between the supplier and the customer?",
    "Is the discount applied across all orders?",
    "What is stored between the two firewalls?",
    "甲方和乙方之间的付款期限是多少天？",
    "合同里有没有不可抗力或类似的免责情形？",
    "买卖双方之间的保密期限是多久？",
  ]) {
    assert.equal(routeQuery({ query: question, docIds }).mode, "qa", question);
    assert.equal(detectPlanSignals({ question, docIds }).wantsCompareDocuments, false, question);
    assert.equal(buildPlan({ question, docIds }).mode, "document", question);
    assert.notEqual(classifyAgentQueryIntent({ question, docIds }), "comparison", question);
  }
  // Nine documents: the comparison source limit must not stop a fact question.
  const fact = "买卖双方之间的保密期限是多久？";
  const nine = Array.from({ length: 9 }, (_, i) => String(i));
  const plan = buildPlan({ question: fact, docIds: nine });
  assert.equal(buildPreExecutionClarification({ plan, docIds: nine, question: fact }), null);

  for (const question of [
    "What are the payment terms across the three contracts?",
    "How does the liability cap vary across these agreements?",
    "两份合同之间的付款期限有何出入？",
    "这两个版本之间改了什么？",
  ]) {
    assert.equal(routeQuery({ query: question, docIds }).mode, "compare", question);
    assert.equal(detectPlanSignals({ question, docIds }).wantsCompareDocuments, true, question);
    assert.equal(classifyAgentQueryIntent({ question, docIds }), "comparison", question);
  }
});

test("Chinese requests for a task or a research brief survive question phrasing", () => {
  assert.equal(buildPlan({ question: "帮我建个待办" }).wantsAction, true);
  assert.equal(buildPlan({ question: "加个待办：周五交周报" }).actionCapabilityId, "task.create");
  assert.equal(buildPlan({ question: "提醒我周五开会" }).actionCapabilityId, "task.create");
  assert.equal(buildPlan({ question: "帮我记一下联系法务" }).actionCapabilityId, "task.create");
  assert.equal(buildPlan({ question: "把续签合同加到待办" }).actionCapabilityId, "task.create");
  assert.equal(buildPlan({ question: "能写一份研究简报吗？", docIds: ["a"] }).mode, "research_brief");
  assert.equal(buildPlan({ question: "这份研究简报的结论是什么？", docIds: ["a"] }).mode, "document");
});

test("ordinary questions, negations, and document-scoped web/inventory wording route accurately", () => {
  const docIds = ["a", "b"];

  // #5 False-positive action triggers
  assert.equal(buildPlan({ question: "这篇论文的检索方法是什么？", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "不要创建待办，直接告诉我付款日期", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "Don't create a task, just tell me the payment date.", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "这个提醒条款怎么写？", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "导入 arXiv 2005.11401", docIds }).mode, "arxiv_import");

  // #6 Excess web search approvals
  assert.equal(buildPlan({ question: "现在的违约金比例是多少？", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "当前合同的网络延迟指标是什么？", docIds }).mode, "document");
  assert.equal(buildPlan({ question: "联网搜索今天的最新新闻", docIds }).mode, "document_web");
  assert.equal(buildPlan({ question: "search the web for latest release notes" }).mode, "web");

  // #7 Inventory works even when documents are selected by default
  assert.equal(buildPlan({ question: "有哪些文件？", docIds }).mode, "inventory");
  assert.equal(buildPlan({ question: "有哪些文档？", docIds: [] }).mode, "inventory");
  assert.equal(buildPlan({ question: "列出所有已上传的文件", docIds }).mode, "inventory");
});

test("preparation asks to narrow a comparison before retrieval uses the source budget", (t) => {
  const before = process.env.RAG_MAX_COMPARISON_SOURCES;
  t.after(() => {
    if (before === undefined) delete process.env.RAG_MAX_COMPARISON_SOURCES;
    else process.env.RAG_MAX_COMPARISON_SOURCES = before;
  });
  const question = "Compare these policies.";
  for (const [cap, count] of [[8, 8], [8, 9], [8, 12], [9, 9], [3, 4], [16, 13]]) {
    process.env.RAG_MAX_COMPARISON_SOURCES = String(cap);
    const docIds = Array.from({ length: count }, (_, i) => String(i));
    const plan = buildPlan({ question, docIds });
    const limit = Math.min(cap, 12);
    for (const candidate of [plan, { requiresDocuments: true, wantsDocumentRag: true }]) {
      const result = buildPreExecutionClarification({ plan: candidate, docIds, question });
      if (count <= limit) assert.equal(result, null);
      else assert.equal(result?.detail.maxDocumentCount, limit);
    }
  }
});
