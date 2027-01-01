import test from "node:test";
import assert from "node:assert/strict";
import { asksForWeb, buildIntentPlanCandidates, buildPlan, detectPlanSignals } from "../rag/agent-intent-rules.js";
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
  // Its own words name a contract and a condition: no comparison of two contracts.
  for (const docIds of [[], ["a"], ["a", "b"]]) {
    for (const question of ["Remind me when the contract expires", "如果合同到期，提醒我续签", "提醒我周五前比较两份合同", "Create a task to renew the contract when it expires"]) {
      const plan = buildPlan({ question, docIds });
      assert.deepEqual([plan.mode, plan.actionCapabilityId], ["workspace_action", "task.create"], question);
    }
  }
  // A comparison asked for first still needs its two contracts.
  const compared = { question: "比较两份合同的解约通知期，并提醒我复核", docIds: ["a"] };
  assert.equal(buildPreExecutionClarification({ ...compared, plan: buildPlan(compared) }).reason, "contract_pair_required");
  assert.equal(buildPlan({ question: "能写一份研究简报吗？", docIds: ["a"] }).mode, "research_brief");
  assert.equal(buildPlan({ question: "这份研究简报的结论是什么？", docIds: ["a"] }).mode, "document");
});

test("a question to the documents stays one, whatever words of an action, a list or the Web it holds", () => {
  const docIds = ["a"];
  const modeOf = (question, selected = docIds) => buildPlan({ question, docIds: selected }).mode;

  for (const question of [
    "这篇论文的检索方法是什么？", "这个提醒条款怎么写？", "谁负责创建任务？", "不要创建待办，直接告诉我付款日期",
    "Don't create a task, just tell me the payment date.", "What tasks does the paper evaluate?",
    // The words are what the document is about.
    "当前合同的网络延迟指标是什么？", "网络安全条款要求什么？", "What does the policy say about internet use? Do not search the web.",
    "Which documents must the tenant provide?", "列出文档里的付款条款", "合同要求提交哪些文件？",
    "Can I pay the rent online?", "合同允许网上付款吗？", "设备需要联网吗？", "新闻稿由谁批准？", "What does the web application do?",
  ]) {
    assert.notEqual(modeOf(question), "workspace_action", question);
    assert.notEqual(modeOf(question), "inventory", question);
    assert.equal(asksForWeb(question) && detectPlanSignals({ question, docIds }).wantsWeb, false, question);
  }

  for (const question of ["联网搜索今天的最新新闻", "上网查一下这家公司", "What is the notice period? Also search the web.", "Look it up online",
    "What is the monthly rent? Use the web to check the market rent too.", "Compare the monthly rent with web results", "Find the current market rent online",
    "Go online and check whether the monthly rent is still usual", "What is the latest news about this landlord?", "联网核实一下月租金是否合理",
    "月租金是多少？结合网络信息回答", "查询网络上的最新租金，和合同的月租金比较"]) {
    assert.equal(asksForWeb(question), true, question);
    assert.equal(modeOf(question), "document_web", question);
  }

  // The list of files, with documents selected as without.
  for (const question of ["有哪些文件？", "列出所有已上传的文件", "我一共上传了多少份文档？", "What files do I have?", "List my documents"]) {
    assert.equal(modeOf(question), "inventory", question);
    assert.equal(modeOf(question, []), "inventory", question);
  }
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
