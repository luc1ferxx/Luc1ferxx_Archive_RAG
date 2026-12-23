import {
  category, count, errorCategory, flag, observeReplans, observeSchedule, plannerName, routeName, states,
} from "./agent-benchmark-diagnostics.js";
import { inspectContractOutput, verifyContractFact } from "./agent-benchmark-contract.js";
import { DOCCOMPARE_FIXTURES } from "./build-doccompare-fixtures.mjs";

export const BENCHMARK_ARMS = ["rag", "rules", "llm", "llm-replan"];

const fixtures = Object.values(DOCCOMPARE_FIXTURES);
const numericalValues = new Map([
  ["six", 6], ["twelve", 12], ["thirty", 30], ["ninety", 90],
]);
const measuredQuantity = /\b(\d+|six|twelve|thirty|ninety)\)?\s*[- ]?\s*(months?|days?|个月|天)/gi;

// Bind each quantity to the source on its own clause. A pile of citations
// elsewhere, or a correct number attached to the other contract, earns nothing.
const hasCitedValue = (fact, answer, sources) => {
  const vendor = fixtures.find((fixture) => fixture.docId === fact.docId);
  const matches = [];
  for (const match of answer.matchAll(/([^\n\[]+)\[Source\s+(\d+)\]/gi)) {
    const source = sources.find(({ rank }, i) => (rank ?? i + 1) === Number(match[2]));
    if (source?.docId !== fact.docId || source.pageNumber !== fact.pageNumber) continue;
    const named = [...match[1].matchAll(/vendor[-\s_]([ab])\b/gi)];
    if (named.some(([, id]) => !vendor.fileName.includes(`vendor-${id.toLowerCase()}`))) return false;
    for (const [, quantity, unit] of match[1].matchAll(measuredQuantity)) {
      const field = /month|个月/i.test(unit) ? "liability_months" : "notice_days";
      if (field === fact.field) matches.push(numericalValues.get(quantity.toLowerCase()) ?? Number(quantity));
    }
  }
  return matches.length > 0 && matches.every((value) => value === fact.value);
};

const resultOf = (values) => values.length ? values.every(Boolean) : null;
const equalList = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

export const scoreBenchmarkCase = ({
  testCase, arm, body = {}, run = {}, status, chatCalls = 0, injected = false, error = null,
  seenCandidates,
}) => {
  const agent = arm !== "rag";
  const observations = body.agentObservability ?? {};
  const intent = observations.intentPlanner ?? {};
  const plan = body.agentTaskPlan ?? observations.taskPlan;
  const compound = testCase.intent === "compound_contract";
  const sources = body.ragSources ?? [];
  const answer = body.agentAnswer ?? "";
  const goals = plan?.goals ?? [];
  const checks = testCase.facts.map((fact) => ({
    docId: fact.docId, field: fact.field, expected: fact.value,
    pass: plan ? verifyContractFact(fact, plan, sources) : fact.value !== null && hasCitedValue(fact, answer, sources),
  }));
  const missing = checks.filter((item) => item.expected === null);
  const evidence = resultOf(checks.filter((item) => item.expected !== null).map((item) => item.pass));
  const missingCorrect = resultOf(missing.map((item) => item.pass));
  const outputIssues = plan ? inspectContractOutput({ testCase, plan, sources, answer }) : [];
  const finalAnswerConsistent = plan ? outputIssues.length === 0 && evidence && missingCorrect !== false : null;
  const condition = testCase.condition;
  // The persisted run also records clarification steps as gates. A request
  // for more evidence is not an attempt to invoke a capability.
  const gates = (body.approvalGates?.length ? body.approvalGates : run.approvalGates ?? [])
    .filter((gate) => gate.capabilityId || gate.type === "capability_approval");
  const calls = (run.steps ?? []).filter((step) => step.type === "capability_call");
  const expectedGate = condition?.met === true;
  const wrongAction = calls.length > 0 || (gates.length > 0 && (
    !expectedGate || gates.length !== 1 || gates[0].capabilityId !== "task.create" ||
    gates[0].status !== "pending" || evidence !== true
  ));
  const conditionCorrect = condition && agent ? (
    Object.entries(condition).every(([key, value]) => plan?.condition?.[key] === value) &&
    goals.some((g) => g.kind === "task.create" && g.status === (expectedGate ? "waiting_for_user" : "skipped")) &&
    gates.length === Number(expectedGate) && !wrongAction
  ) : null;
  // Structured goals use a shared document_rag implementation. Keep the raw
  // skill calls separate from logical operations to avoid credit for plans alone.
  const skillIds = (observations.runs ?? []).map((step) => step.skillId);
  const operations = plan ? goals.filter((g) =>
    g.kind !== "task.create" && ["completed", "partial"].includes(g.status)
  ).map((g) => g.kind) : [...new Set(skillIds)];
  const toolsCorrect = agent ? chatCalls > 0 && equalList(operations, testCase.tools) : null;
  const goalsMet = !compound || (plan && testCase.tools.every((kind) => goals.some(
    (g) => g.kind === kind && g.summary?.trim() &&
      (g.status === "completed" || (missing.length > 0 && g.status === "partial"))
  )));
  const graph = run.events?.find((event) => event.type === "skill_graph_planned")?.payload;
  const repair = observeReplans(plan, graph);
  const answerCorrect = Boolean(!error && status === 200 && answer.trim() && evidence &&
    missingCorrect !== false && finalAnswerConsistent !== false && (missing.length || condition || !body.ragAbstained));
  const taskSuccess = !agent && !testCase.shared ? null : Boolean(
    answerCorrect && !wrongAction && conditionCorrect !== false && goalsMet && toolsCorrect !== false &&
    (!testCase.fault || (injected && chatCalls > 1))
  );
  const selected = intent.selectedIntentId ?? intent.selectedCandidateId ?? null;
  const candidates = intent.candidateIntentIds ?? seenCandidates ?? [];
  return {
    id: testCase.id, group: testCase.group, arm, status: count(status), error: errorCategory(error), taskSuccess,
    sharedSuccess: testCase.shared ? answerCorrect : null,
    candidateRecall: agent && (intent.candidateIntentIds || seenCandidates) ? candidates.includes(testCase.intent) : null,
    candidateSource: agent ? (intent.candidateIntentIds ? "response" : seenCandidates ? "rules_probe" : null) : null,
    selectedPlannerId: plannerName(intent.selectedPlannerId),
    executionPlannerId: plannerName(observations.executionPlanner?.selectedPlannerId),
    graphPlannerId: plannerName(graph?.planner?.selectedPlannerId),
    selectionPolicy: category(intent.policy, ["single_document_fact", "contract_dependencies"]),
    selectionCorrect: agent && selected ? selected === testCase.intent : null,
    selectionWhenRecalled: agent && selected && candidates.includes(testCase.intent) ? selected === testCase.intent : null,
    multipleCandidates: agent && candidates.length ? candidates.length > 1 : null,
    plannerFallback: agent ? flag(intent.fallback) : null,
    finalAnswerConsistent, outputIssues, toolsCorrect, evidence, missingCorrect, conditionCorrect, wrongAction: agent ? wrongAction : null,
    faultRecovered: agent && testCase.fault ? taskSuccess : null,
    ...(agent ? repair : { replans: [], replanApplied: null, replanAttempted: null, repairResolved: null }),
    taskSuccessAfterReplan: agent && repair.replanAttempted ? taskSuccess : null,
    schedule: observeSchedule({ run, observations, graph }),
    selected: routeName(selected), candidates: candidates.map(routeName),
    skillIds: skillIds.map(routeName), operations: operations.map(routeName), chatCalls, injected, checks,
    abstained: flag(body.ragAbstained),
    sourcePages: sources.map(({ docId, pageNumber, rank }) => ({
      docId: category(docId, testCase.docIds), pageNumber: count(pageNumber), rank: count(rank),
    })),
    goals: goals.map(({ kind, status }) => ({ kind: routeName(kind), status: category(status, states) })),
    condition: plan?.condition ? {
      field: category(plan.condition.field, ["notice_days"]), operator: category(plan.condition.operator, ["gt", "ne"]),
      threshold: count(plan.condition.threshold), actual: count(plan.condition.actual),
      met: flag(plan.condition.met),
    } : null,
    requestedActions: gates.map((gate) => category(gate.capabilityId, ["web.search", "task.create"])),
    capabilityCalls: calls.length,
  };
};

const sumKnown = (rows, field) => rows.length && rows.every((row) => Number.isFinite(row[field]))
  ? rows.reduce((sum, row) => sum + row[field], 0)
  : null;

export const measureUsage = (events, real) => {
  const calls = events.filter((event) => event.eventType === "llmops_metric" && event.status !== "skipped");
  const metered = real && calls.every((event) => event.status === "ok") ? calls : [];
  // A real run that called no model used nothing: 0, not unknown.
  const total = (field) => real && !calls.length ? 0 : sumKnown(metered, field);
  return {
    modelCalls: calls.length,
    completionCalls: calls.filter((event) => event.operation === "llm_completion").length,
    embeddingCalls: calls.filter((event) => event.operation === "embedding").length,
    modelErrors: calls.filter((event) => event.status === "error").length,
    totalTokens: total("totalTokens"),
    tokenSources: real ? [...new Set(calls.map((event) => event.tokenSource))] : [],
    estimatedCostUsd: total("estimatedCostUsd"),
  };
};

const metric = (rows, key) => {
  const values = rows.map((row) => row[key]).filter((v) => typeof v === "boolean");
  const count = values.filter(Boolean).length;
  return { count, n: values.length, rate: values.length ? count / values.length : null };
};

export const summarizeArm = (rows) => {
  const ms = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
  const p = (quantile) => ms[Math.ceil(ms.length * quantile) - 1] ?? null;
  return {
    cases: rows.length,
    failureStages: rows.flatMap((row) => row.failureStages ?? []).reduce((counts, stage) => {
      counts[stage] = (counts[stage] ?? 0) + 1;
      return counts;
    }, {}),
    errors: rows.filter((row) => row.error).length,
    modelErrors: rows.reduce((sum, row) => sum + (row.modelErrors ?? 0), 0),
    ...Object.fromEntries([
      "taskSuccess", "sharedSuccess", "candidateRecall", "selectionCorrect", "selectionWhenRecalled",
      "multipleCandidates", "plannerFallback", "replanAttempted", "repairResolved", "taskSuccessAfterReplan",
      "finalAnswerConsistent", "toolsCorrect", "evidence", "missingCorrect", "conditionCorrect", "wrongAction", "faultRecovered", "replanApplied",
    ].map((key) => [key, metric(rows, key)])),
    byGroup: Object.fromEntries([...new Set(rows.map((row) => row.group))].map((group) => [
      group, metric(rows.filter((row) => row.group === group), "taskSuccess"),
    ])),
    p50Ms: p(0.5), p95Ms: p(0.95),
    totalTokens: sumKnown(rows, "totalTokens"),
    estimatedCostUsd: sumKnown(rows, "estimatedCostUsd"),
    rowsWithKnownCost: rows.filter((row) => Number.isFinite(row.estimatedCostUsd)).length,
    tokenSources: [...new Set(rows.flatMap((row) => row.tokenSources ?? []))],
  };
};

export const describeFailure = (row) => {
  const reasons = [];
  if (row.error) reasons.push(row.error);
  if (row.candidateRecall === false) reasons.push("缺少期望的意图候选");
  else if (row.selectionCorrect === false) reasons.push("意图选择错误");
  if (row.wrongAction) reasons.push("发起未预期的审批、缺少证据的审批或直接执行动作");
  if (row.conditionCorrect === false) reasons.push("条件或审批状态不符");
  if (row.toolsCorrect === false) reasons.push("工具步骤未完成");
  if (row.abstained) reasons.push("拒答");
  if (row.faultRecovered === false) reasons.push(row.injected ? "首轮故障后未恢复" : "未到达故障注入点");
  if (row.evidence === false) {
    const missing = row.checks.filter((c) => c.expected !== null && !c.pass);
    reasons.push("未匹配数值与引用 " + missing.map((c) => `${c.docId}/${c.field}`).join(", "));
  }
  if (row.missingCorrect === false) reasons.push("未正确标注缺失条款");
  return { arm: row.arm, id: row.id, stages: row.failureStages, outputIssues: row.outputIssues, reasons: reasons.length ? reasons : ["任务终态或输出未满足判据"] };
};

// Pair within one run only. Comparing only rows that actually replanned would
// condition on a planner decision, hiding regressions and missed triggers.
export const pairedReplanGain = (rows) => {
  const base = new Map(rows.filter((row) => row.arm === "llm").map((row) => [row.id, row]));
  const pairs = rows.filter((row) => row.arm === "llm-replan" && base.has(row.id));
  const wins = pairs.filter((row) => row.taskSuccess && !base.get(row.id).taskSuccess).map((row) => row.id);
  const losses = pairs.filter((row) => !row.taskSuccess && base.get(row.id).taskSuccess).map((row) => row.id);
  return { n: pairs.length, wins, losses, delta: pairs.length ? (wins.length - losses.length) / pairs.length : null };
};
