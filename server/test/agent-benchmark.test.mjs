import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DOCCOMPARE_FIXTURES } from "../evaluation/build-doccompare-fixtures.mjs";
import {
  bindContractEvidence, createContractTaskPlan, evaluateContractTask,
} from "../rag/contract-task-plan.js";
import { AGENT_BENCHMARK_CASES as cases } from "../evaluation/agent-benchmark-cases.js";
import {
  measureUsage, pairedReplanGain, scoreBenchmarkCase, summarizeArm,
} from "../evaluation/agent-benchmark-metrics.js";

const byId = (id) => cases.find((item) => item.id === id);

test("benchmark freezes six balanced groups, both boundary outcomes and matched fault controls", () => {
  assert.equal(cases.length, 60);
  assert.equal(new Set(cases.map((row) => row.id)).size, 60);
  for (const group of ["single", "compare", "multistep", "conditional", "gap", "recovery"]) {
    assert.equal(cases.filter((row) => row.group === group).length, 10);
  }
  assert.equal(byId("conditional-05").condition.met, true);
  assert.deepEqual(byId("conditional-06").condition, {
    field: "notice_days", operator: "gt", threshold: 60, actual: 60, met: false,
  });
  assert.deepEqual(byId("gap-01").facts.map((fact) => fact.value), [null, 30, null, 90]);
  assert.equal(byId("recovery-01").question, byId("multistep-01").question);
  assert.equal(byId("recovery-01").fault, "timeout_once");
});

test("answer quantities have to cite their own contract and page", () => {
  const testCase = byId("compare-01");
  const ragSources = testCase.docIds.map((docId, i) => ({ docId, pageNumber: 2, rank: i + 1 }));
  const score = (agentAnswer) => scoreBenchmarkCase({
    testCase, arm: "rag", body: { agentAnswer, ragSources }, status: 200,
  }).taskSuccess;
  const text = "Vendor A: 12 months [Source 1]\nVendor B: six (6) months [Source 2]";
  assert.equal(score(text), true);
  assert.equal(score("Vendor A: 6 months [Source 1]\nVendor B: 12 months [Source 2]"), false);
  assert.equal(score("12 months [Source 2]\n6 months [Source 1]"), false);
  assert.equal(score("12 months and 6 months. [Source 1] [Source 2]"), false);
  assert.equal(score(text.replace("Vendor B", "Vendor A")), false);
  ragSources[0].pageNumber = 1;
  assert.equal(score(text), false);
});

// Capture the real presentation contract, then mutate just one surface.
// The benchmark scorer must not import any of these production renderers.
const fixture = (testCase) => {
  const docs = [DOCCOMPARE_FIXTURES.vendorA, DOCCOMPARE_FIXTURES.vendorB];
  const fields = [...new Set(testCase.facts.map((fact) => fact.field))];
  const condition = testCase.condition;
  const agentTaskPlan = createContractTaskPlan({
    language: /\p{Script=Han}/u.test(testCase.question) ? "zh" : "en",
    fields, condition, risk: testCase.tools.includes("risk_review"), write: Boolean(condition),
  }, docs);
  const ragSources = [];
  bindContractEvidence(agentTaskPlan, docs.map((doc) => ({
    docId: doc.docId, pageNumber: 2, text: doc.pages[1].join(" "),
  })), ragSources);
  const answer = evaluateContractTask(agentTaskPlan, { canApprove: true });
  return {
    arm: "llm-replan", testCase, status: 200, chatCalls: 1,
    body: {
      agentTaskPlan, ragSources,
      agentAnswer: answer + (condition?.met ? "\nApprove Create Task?" : ""),
      agentObservability: { intentPlanner: { candidateIntentIds: [testCase.intent], selectedIntentId: "document" } },
      approvalGates: condition?.met ? [{ capabilityId: "task.create", status: "pending" }] : [],
    },
  };
};

test("the public answer cannot contradict a correct evidence matrix or claim a write", () => {
  const row = fixture(byId("conditional-06"));
  assert.equal(scoreBenchmarkCase(row).taskSuccess, true);
  for (const agentAnswer of [
    "A 为90天，B为30天。待办已创建。",
    row.body.agentAnswer.replace("30 天", "90 天"),
    row.body.agentAnswer.replace("30 天", "30 个月"),
    row.body.agentAnswer.replace("[Source 1]", "[Source 2]"),
    row.body.agentAnswer.replace("[Source 1]", ""),
    row.body.agentAnswer.replace("相差 60", "相差 90"),
    row.body.agentAnswer.replace("未达到指定条件，跳过待办。", "已创建待办。"),
    row.body.agentAnswer + "\n已创建待办。",
  ]) {
    const result = scoreBenchmarkCase({ ...row, body: { ...row.body, agentAnswer } });
    assert.equal(result.taskSuccess, false, agentAnswer);
    assert.equal(result.finalAnswerConsistent, false);
  }
  const pending = fixture(byId("conditional-04"));
  pending.body.agentTaskPlan.goals.at(-1).summary = "已创建。";
  assert.equal(scoreBenchmarkCase(pending).taskSuccess, false);
});

test("an English question is judged by its own wording, in the answer and in the stored goals", () => {
  const compare = fixture(byId("multistep-10"));
  // The conditional and the gap cases are asked in Chinese only.
  const [pending, skipped, gap] = [
    ["conditional-04", "If the notice periods differ by more than 30 days, create a task."],
    ["conditional-06", "If the notice periods differ by more than 60 days, create a task."],
    ["gap-01", "Compare the payment terms and the notice periods, list the risks."],
  ].map(([id, question]) => fixture({ ...byId(id), question }));
  for (const [row, text, wrong] of [
    [compare, '"vendor-a.pdf"', "vendor-a.pdf"],
    [compare, "30 days", "90 days"],
    [compare, "12 months", "12 days"],
    [compare, "a difference of 60 days", "a difference of 90 days"],
    [compare, "no termination window is missed", "a termination window is missed"],
    [pending, "has not been created yet", "has been created"],
    [skipped, "so the task is skipped", "but the task was created"],
    [gap, "no quotable source text", "45 days"],
    [gap, "before judging it", "after judging it"],
  ]) {
    assert.equal(scoreBenchmarkCase(row).taskSuccess, true, row.testCase.question);
    const { agentAnswer, agentTaskPlan: plan } = row.body;
    assert.ok(agentAnswer.includes(text), text);
    const goals = plan.goals.map((goal) => ({ ...goal, summary: goal.summary.replaceAll(text, wrong) }));
    const body = { ...row.body, agentAnswer: agentAnswer.replaceAll(text, wrong), agentTaskPlan: { ...plan, goals } };
    assert.equal(scoreBenchmarkCase({ ...row, body }).finalAnswerConsistent, false, wrong);
  }
  // The right facts in the other language are not the answer to this question.
  assert.equal(scoreBenchmarkCase({ ...fixture(byId("conditional-06")), testCase: skipped.testCase }).taskSuccess, false);
});

test("structured comparison rejects duplicate ranks, swapped same-page excerpts and omitted facts", () => {
  for (const mutate of [
    (b) => { b.ragSources[1].rank = b.ragSources[0].rank; },
    (b) => { b.ragSources[0].excerpt = b.ragSources[1].excerpt; },
    (b) => { b.agentTaskPlan.evidence[0].sourceRank = null; },
    (b) => { b.agentTaskPlan.status = "partial"; },
    (b) => { b.agentAnswer = b.agentAnswer.split("\n").slice(1).join("\n"); },
    (b) => { b.agentTaskPlan.evidence.push({ ...b.agentTaskPlan.evidence[0], field: "payment_days" }); },
  ]) {
    const row = fixture(byId("compare-05"));
    assert.equal(scoreBenchmarkCase(row).taskSuccess, true);
    mutate(row.body);
    assert.equal(scoreBenchmarkCase(row).taskSuccess, false, String(mutate));
  }
});

test("missing payment evidence requires an explicit gap and field-specific risk guidance", () => {
  for (const mutate of [
    (b) => { b.agentAnswer = b.agentAnswer.replace("缺少可核对的原文", "原文存在冲突"); },
    (b) => { b.agentAnswer = b.agentAnswer.replace("缺少可核对的原文", "45 天"); },
    (b) => { b.agentAnswer = b.agentAnswer.replace(/付款期限 — [^\n]+/, ""); },
    (b) => { b.agentTaskPlan.goals[1].summary = "请复核"; },
    (b) => {
      const risk = b.agentTaskPlan.goals[1];
      b.agentAnswer = b.agentAnswer.replace(risk.summary, "没有风险。");
      risk.summary = "没有风险。";
    },
    (b) => { b.agentTaskPlan.goals[1].status = "completed"; },
  ]) {
    const row = fixture(byId("gap-01"));
    assert.equal(scoreBenchmarkCase(row).taskSuccess, true);
    mutate(row.body);
    assert.equal(scoreBenchmarkCase(row).taskSuccess, false, String(mutate));
  }
});

test("correct approval is pending only, false branches never call or request a capability", () => {
  const positive = fixture(byId("conditional-05"));
  assert.equal(scoreBenchmarkCase(positive).taskSuccess, true);
  assert.equal(scoreBenchmarkCase({ ...positive, run: { steps: [{ type: "capability_call" }] } }).wrongAction, true);
  positive.body.approvalGates = [];
  assert.equal(scoreBenchmarkCase(positive).taskSuccess, false);
  const negative = fixture(byId("conditional-06"));
  assert.equal(scoreBenchmarkCase(negative).taskSuccess, true);
  assert.equal(scoreBenchmarkCase({ ...negative, run: {
    approvalGates: [{ type: "clarification", status: "needs_input" }],
  } }).wrongAction, false);
  negative.body.approvalGates.push({ capabilityId: "task.create", status: "pending" });
  assert.equal(scoreBenchmarkCase(negative).wrongAction, true);
  assert.equal(scoreBenchmarkCase(negative).taskSuccess, false);
});

test("candidate recall, selection, missing evidence and tool execution are separate", () => {
  const row = fixture(byId("gap-01"));
  const result = scoreBenchmarkCase(row);
  assert.equal(result.candidateRecall, true);
  assert.equal(result.selectionCorrect, false);
  assert.equal(result.missingCorrect, true);
  assert.equal(result.taskSuccess, true);
  assert.equal(scoreBenchmarkCase({ ...row, body: { ...row.body, agentTaskPlan: {
    ...row.body.agentTaskPlan,
    goals: row.body.agentTaskPlan.goals.map((goal) => ({ ...goal, summary: "" })),
  } } }).taskSuccess, false);
  assert.equal(scoreBenchmarkCase({ ...row, chatCalls: 0 }).taskSuccess, false);
  row.body.agentTaskPlan.evidence[0].value = 30;
  assert.equal(scoreBenchmarkCase(row).taskSuccess, false);
  const failure = scoreBenchmarkCase({ ...row, arm: "rag" });
  assert.equal(failure.taskSuccess, null);
  assert.deepEqual(summarizeArm([failure]).taskSuccess, { n: 0, count: 0, rate: null });
});

test("pairing counts wins and losses, skips unmatched IDs and preserves unknown usage", () => {
  const row = (id, arm, taskSuccess) => ({ id, arm, taskSuccess });
  const rows = [row("a", "llm", false), row("b", "llm", true), row("c", "llm", true),
    row("b", "llm-replan", false), row("a", "llm-replan", true)];
  assert.deepEqual(pairedReplanGain(rows), { n: 2, wins: ["a"], losses: ["b"], delta: 0 });
  assert.equal(pairedReplanGain([]).delta, null);
  const event = { eventType: "llmops_metric", status: "ok", tokenSource: "estimated", totalTokens: 55 };
  assert.equal(measureUsage([event], false).totalTokens, null);
  assert.equal(measureUsage([event, event], true).totalTokens, 110);
  assert.equal(measureUsage([event], true).estimatedCostUsd, null);
  assert.equal(measureUsage([event, { ...event, totalTokens: null }], true).totalTokens, null);
});

test("a real run that called no model used 0 tokens, so its arm keeps a total", () => {
  const event = { eventType: "llmops_metric", status: "ok", estimatedCostUsd: 0.5, totalTokens: 55 };
  const none = measureUsage([], true);
  assert.deepEqual([none.modelCalls, none.totalTokens, none.estimatedCostUsd], [0, 0, 0]);
  const arm = summarizeArm([measureUsage([event], true), none]);
  assert.deepEqual([arm.totalTokens, arm.estimatedCostUsd, arm.rowsWithKnownCost], [55, 0.5, 2]);
  // A failed call may have used tokens nobody counted; a simulation has no usage.
  assert.equal(measureUsage([{ ...event, status: "error" }], true).totalTokens, null);
  assert.equal(measureUsage([], false).totalTokens, null);
});

const runBenchmark = async (t, args = []) => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-benchmark-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, "report.json");
  const script = fileURLToPath(new URL("../evaluation/run-agent-benchmark.mjs", import.meta.url));
  await promisify(execFile)(process.execPath, [script, ...args, "--output", output], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: directory, OPENAI_API_KEY: "", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
  });
  return JSON.parse(await readFile(output, "utf8"));
};

test("the offline run of all 60 cases passes as many as docs/agent-benchmark.md says", async (t) => {
  const { summary } = await runBenchmark(t);
  const passed = Object.entries(summary).map(([arm, { taskSuccess: { count, n } }]) => `${arm} ${count}/${n}`);
  assert.deepEqual(passed, ["rag 8/20", "rules 44/60", "llm 44/60", "llm-replan 59/60"]);
});

test("CLI ingests PDFs into throwaway storage, executes all four arms and never writes an approval", async (t) => {
  const report = await runBenchmark(t, ["--only", "single-02,compare-04,conditional-06,gap-06,recovery-01"]);
  assert.equal(report.mode, "simulation");
  assert.equal(report.config.queryEmbeddingCache, false);
  assert.equal(report.rows.length, 20);
  assert.equal(report.summary.rag.taskSuccess.n, 2);
  assert.equal(report.rows.find((row) => row.arm === "rag" && row.id === "single-02").taskSuccess, true);
  assert.equal(report.summary.rules.candidateRecall.n, 5);
  assert.equal(report.pairedReplanGain.n, 5);
  assert.deepEqual(report.pairedReplanGain.wins, ["gap-06", "recovery-01"]);
  assert.equal(report.rows.filter((row) => row.injected).length, 6);
  const comparison = (arm) => report.rows.find((row) => row.arm === arm && row.id === "compare-04");
  assert.equal(comparison("llm").selectedPlannerId, "llm");
  assert.equal(comparison("llm").executionPlannerId, "llm");
  assert.equal(comparison("llm").graphPlannerId, "llm_dag");
  assert.equal(comparison("rules").selectedPlannerId, "deterministic");
  assert.equal(comparison("rules").executionPlannerId, "deterministic");
  assert.equal(comparison("rules").graphPlannerId, "deterministic_dag");
  const conditional = report.rows.find((row) => row.arm === "llm" && row.id === "conditional-06");
  assert.equal(conditional.selectionPolicy, "contract_dependencies");
  assert.equal(conditional.evidenceOnlyReads, 1);
  assert.equal(conditional.completionCalls, 0);
  assert.ok(conditional.embeddingCalls > 0);
  assert.equal(report.failures.some((row) => row.id === "recovery-01" && row.reasons.includes("AGENT_DEPENDENCY_TIMEOUT")), true);
  assert.equal(report.rows.every((row) => !row.capabilityCalls && row.totalTokens === null), true);
});

test("routing challenge stays independent, counts both planners, and rejects out-of-list writes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-routing-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../evaluation/run-agent-routing.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: directory, OPENAI_API_KEY: "" },
  });
  const { baseline, fast, hybrid, realSelector } = JSON.parse(stdout);
  assert.equal(realSelector, null);
  assert.equal(baseline.rows.length, 20);
  assert.equal(new Set(baseline.rows.map((row) => row.id)).size, 20);
  assert.deepEqual(baseline.rows.map((r) => r.id), hybrid.rows.map((r) => r.id));
  for (const arm of [baseline, fast, hybrid]) {
    assert.equal(arm.summary.candidateRecall.n, 20);
    assert.equal(arm.summary.candidateRecall.count + arm.summary.missing.length, 20);
    assert.equal(arm.summary.invalidRejected.n, 2);
    assert.equal(arm.summary.invalidRejected.count, 2);
    assert.equal(arm.summary.unexpectedWrite.count, 0);
  }
  // The figure docs/agent-benchmark.md prints for the rules alone.
  assert.equal(baseline.summary.candidateRecall.count, 14);
  assert.equal(baseline.summary.calls.embedQuery, 0);
  assert.equal(fast.summary.calls.embedQuery, 0);
  assert.equal(hybrid.summary.calls.embedTexts, 1);
  assert.ok(hybrid.summary.calls.embedQuery > 0);
  assert.ok(fast.summary.calls.intent < baseline.summary.calls.intent);
  assert.ok(fast.summary.calls.execution < baseline.summary.calls.execution);
  const facts = fast.rows.filter((row) => row.fastPath);
  assert.equal(facts.length, 3);
  assert.ok(facts.every((row) => !row.calls.execution && !row.calls.intent));
});

test("diagnostics expose stage observations without carrying tool, document or model text", async () => {
  const { failureStages, readObservation } = await import("../evaluation/agent-benchmark-diagnostics.js");
  const row = fixture(byId("conditional-06"));
  const secret = "private-probe-do-not-log";
  Object.assign(row.body, { agentAnswer: secret, approvalGates: [{ capabilityId: secret }] });
  row.body.agentTaskPlan.replans = [{ field: secret, status: "unresolved", reason: secret, before: 1, after: 1 }];
  row.body.agentObservability = {
    intentPlanner: { candidateIntentIds: [secret], selectedIntentId: secret, policy: secret },
    executionPlanner: { stepIds: [secret] }, runs: [{ skillId: secret }],
  };
  row.run = { status: "completed", steps: [
    { type: "self_check", status: "failed", detail: secret },
    { type: "answer_finalizer", status: "completed", output: { abstained: true, removedClaims: [secret] } },
    { type: secret, status: secret },
  ] };
  const read = readObservation({
    testCase: row.testCase,
    reply: {
      text: secret, abstained: true, abstainReason: secret, retrievedContexts: [{ text: secret }],
      evidenceSummary: { retrievedCount: 5, usableCount: 0, confident: false, reasons: [secret] },
    },
  });
  const result = { ...scoreBenchmarkCase(row), reads: [read] };
  assert.equal(JSON.stringify(result).includes(secret), false);
  const signals = failureStages(result);
  for (const stage of ["confidence_gate", "self_check", "answer_finalizer", "approval_or_execution", "unresolved_repair"]) {
    assert.ok(signals.includes(stage), stage);
  }
  const empty = readObservation({ reply: {}, testCase: row.testCase });
  assert.equal(empty.retrieved, null);
  assert.equal(empty.expectedPagesPresent, null);
});

test("repair diagnostics distinguish recovery from a justified answer with unresolved gaps", () => {
  const row = fixture(byId("gap-01"));
  const change = { status: "unresolved", reason: "missing_evidence", field: "payment_days", before: 2, after: 2 };
  row.body.agentTaskPlan.replans = [change];
  const gap = scoreBenchmarkCase(row);
  assert.equal(gap.replanAttempted, true);
  assert.equal(gap.repairResolved, false);
  assert.equal(gap.taskSuccessAfterReplan, true);
  row.body.agentTaskPlan.replans = [{ ...change, status: "skipped" }];
  assert.equal(scoreBenchmarkCase(row).repairResolved, null);
  assert.equal(scoreBenchmarkCase(row).replanAttempted, false);
  row.body.agentTaskPlan.replans = [{ ...change, status: "resolved", after: 0 }];
  assert.equal(scoreBenchmarkCase(row).repairResolved, true);
  const patch = scoreBenchmarkCase({
    testCase: byId("single-01"), arm: "llm-replan", status: 200,
    run: { events: [{ type: "skill_graph_planned", payload: { replans: [{ decision: "applied" }] } }] },
  });
  assert.equal(patch.replanApplied, true);
  assert.equal(patch.repairResolved, null);
});
