import test from "node:test";
import assert from "node:assert/strict";
import { createAgentIntentPlanResult, buildIntentPlanCandidates } from "../rag/agent-intent-planner.js";
import { createAgentExecutionPlanResult } from "../rag/agent-execution-plan.js";
import { createDefaultSkillRegistry } from "../rag/skills/registry.js";
import { createOpenAIModelProviderSpec } from "../rag/model-providers/built-ins/openai.js";
import { classifyAgentQueryIntent } from "../rag/agent-query-planner.js";

const docIds = ["A", "B"];
const select = async (question, options = {}) => {
  const calls = [];
  const plannerAdapter = { id: "llm", fastPath: true, selectIntentPlan: ({ candidates }) => {
    calls.push(candidates.map(c => c.id));
    return { selectedIntentId: candidates[0].id };
  }, ...options };
  const result = await createAgentIntentPlanResult({ question, docIds: ["A"], plannerAdapter });
  return { calls, ...result };
};

test("colloquial signals reach comparison, risk and timeline, while negation suppresses extra Skills", () => {
  const question = "帮我对照一下这两家，最多赔几个月费用、解约前要提前几天通知，各自有什么坑？标一下出处。";
  const [first] = buildIntentPlanCandidates({ question, docIds });
  assert.equal(first.id, "compound_contract");
  assert.deepEqual(first.plan.contractTask.fields, ["notice_days", "liability_months"]);
  assert.equal(classifyAgentQueryIntent({ question, plan: first.plan, docIds }), "comparison");
  assert.equal(buildIntentPlanCandidates({ question: "按日期排好这些事件", docIds })[0].id, "extract_timeline");
  assert.equal(buildIntentPlanCandidates({ question: "这份协议有什么坑？", docIds: ["A"] })[0].id, "risk_review");
  assert.equal(buildIntentPlanCandidates({ question: "请并排看一下两份文件，不用分析风险。", docIds })[0].id, "compare_documents");
});

test("an ordinary to-do is not a contract task, whatever everyday words it holds", () => {
  for (const [question, selected] of [
    ["When the build finishes, create a task to notify QA", []],
    ["Create a task to compare prices of two laptops", []],
    ["如果老板回复了，帮我创建一个待办去订会议室", []],
    ["新增待办：金额超过一万就上报", []],
    ["Create a task: refund the customer if the amount is above 100 dollars", []],
    ["Add a task: buy more paper", docIds],
    ["帮我创建一个待办：如果周五前没收到回复就催一下供应商", docIds],
    // It names a clause and both parties, but asks for no comparison.
    ["Create a to-do: remind both vendors about the payment terms.", docIds],
    ["创建一个待办：提醒双方确认付款期限。", docIds],
    ["If the client wants a different date, create a to-do to call them", docIds],
    // "contractor" and "disagreement" only contain a contract word.
    ["Add a task: pay the contractor when the invoice arrives", []],
    ["Add a todo: escalate if there is a disagreement between the two teams", docIds],
  ]) {
    const [first] = buildIntentPlanCandidates({ question, docIds: selected });
    assert.equal(first.id, "workspace_action", question);
    assert.equal(first.plan.contractTask, undefined, question);
    assert.equal(first.plan.actionCapabilityId, "task.create", question);
  }
  // A to-do about two contracts still is one, and so is a bare "if …, create a to-do" beside two selected documents:
  // nothing checks such a condition, so it is asked about instead of offered for approval.
  for (const [question, ambiguous] of [
    ["对比两份合同，然后创建一条复核待办。", true],
    ["If the two agreements differ, create a review task.", true],
    ["If the two MSAs have different governing law, create a to-do.", true],
    ["如果两份文件的保密期限不同，就创建待办", true],
    ["Create a to-do if the two MSAs differ.", true],
    ["如果两份文件不同，就创建一个跟进待办", true],
    // A named clause of both documents needs no word such as "compare".
    ["Check the notice periods across both vendors and create a to-do.", false],
    ["看一下双方的通知期，再建个待办。", false],
  ]) {
    const [first] = buildIntentPlanCandidates({ question, docIds });
    assert.equal(first.id, "compound_contract", question);
    assert.equal(first.plan.contractTask.ambiguous, ambiguous, question);
  }
  // With no documents selected the same words are an ordinary to-do.
  assert.equal(buildIntentPlanCandidates({ question: "If the build fails, create a task.", docIds: [] })[0].id, "workspace_action");
});

test("opted-in fact fast path runs both validators without spending planner calls", async () => {
  const { calls, planner, plan } = await select("这份合同的违约金是多少？");
  assert.deepEqual(calls, []);
  assert.equal(planner.policy, "single_document_fact");
  assert.equal(planner.fallback, false);
  const registry = createDefaultSkillRegistry();
  const result = await createAgentExecutionPlanResult({
    plannerAdapter: { id: "llm", fastPath: true, createExecutionPlan() { calls.push("execution"); } },
    plannerContext: { plan, intentPolicy: planner.policy }, registry, selectedSkills: registry.select({ plan }),
  });
  assert.deepEqual(calls, []);
  assert.equal(result.planner.policy, planner.policy);
  assert.equal(result.planner.selectedPlannerId, "deterministic");
  assert.ok(result.planner.stepIds.includes("document_rag"));
  for (const q of ["请分析这份协议并给出建议", "请建个待办", "那它呢？", "请联网查最新价格"]) {
    assert.equal((await select(q)).calls.length, 1);
  }
});

test("semantic recall uses positive and negative prototypes and cannot introduce a write", async () => {
  const semanticRouter = { embedQuery: async () => [1, 0], embedTexts: async texts =>
    texts.map(text => text.includes("pitfalls") ? [1, 0] : [0, 1]) };
  const positive = await select("帮忙把把关", { semanticRouter });
  assert.ok(positive.calls[0].includes("risk_review"));
  assert.ok(!positive.calls[0].includes("workspace_action"));
  assert.deepEqual(positive.planner.semantic.intentIds, ["risk_review"]);
  const negative = await select("帮忙把把关", { semanticRouter: { ...semanticRouter, embedTexts: async texts => texts.map(() => [1, 0]) } });
  assert.deepEqual(negative.calls[0], ["document"]);
  const outage = await select("帮忙把把关", { semanticRouter: { ...semanticRouter, embedTexts: async () => { throw new Error("hidden provider details"); } } });
  assert.deepEqual(outage.calls[0], ["document"]);
  assert.equal(outage.planner.semantic.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(outage), /hidden provider/);
});

test("the optional planning tier selects a distinct model without changing the answer route", () => {
  const spec = createOpenAIModelProviderSpec({ chatModel: "answer", plannerModel: "planner", chatFallbackModel: "backup" });
  const model = id => spec.models.find(m => m.id === spec.routes.find(r => r.id === id).primaryModelId).modelName;
  assert.equal(model("chat.default"), "answer");
  for (const id of ["planner.intent.default", "planner.execution.default"]) assert.equal(model(id), "planner");
});
