import test from "node:test";
import assert from "node:assert/strict";
import { buildIntentPlanCandidates, buildPlan } from "../rag/agent-intent-rules.js";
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

test("Chinese requests for a task or a research brief survive question phrasing", () => {
  assert.equal(buildPlan({ question: "帮我建个待办" }).wantsAction, true);
  assert.equal(buildPlan({ question: "能写一份研究简报吗？", docIds: ["a"] }).mode, "research_brief");
  assert.equal(buildPlan({ question: "这份研究简报的结论是什么？", docIds: ["a"] }).mode, "document");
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
