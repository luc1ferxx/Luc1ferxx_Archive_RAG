// Project observations immediately. Never persist prompts, model text,
// passages, provider messages, approval inputs or unbounded trace details.
export const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
export const flag = (value) => typeof value === "boolean" ? value : null;
export const category = (value, allowed) => value == null ? null : allowed.includes(value) ? value : "other";
export const routeName = (value) => category(value, [
  "document", "document_web", "document_rag", "workspace_action", "arxiv_import", "inventory",
  "summarize_contract", "compound_contract", "compare_documents", "risk_review", "task.create",
  "skill_chain_compare_risk", "skill_chain_contract_review", "skill_chain_project_change",
  "extract_timeline", "research_brief", "document_discovery", "web", "web_search",
]);
export const plannerName = (value) => category(value, ["deterministic", "llm", "deterministic_dag", "llm_dag"]);
export const errorCategory = (code) => category(code, [
  "AGENT_DEPENDENCY_TIMEOUT", "ETIMEDOUT", "AGENT_DEPENDENCY_UNAVAILABLE",
  "AGENT_REQUEST_TIMEOUT", "AGENT_RUN_CANCELLED", "ABORT_ERR", "ECONNREFUSED", "ECONNRESET", "runtime_error",
]);
export const readObservation = ({ reply, testCase }) => {
  const summary = reply.evidenceSummary;
  const hits = reply.retrievedContexts;
  const expected = testCase.facts.filter((fact) => fact.pageNumber != null);
  return {
    status: "returned",
    retrieved: count(summary?.retrievedCount), usable: count(summary?.usableCount),
    confident: flag(summary?.confident), abstained: flag(reply.abstained),
    contexts: count(hits?.length), citations: count(reply.citations?.length),
    expectedPagesPresent: Array.isArray(hits) && expected.length ? expected.every((fact) =>
      hits.some((hit) => hit.docId === fact.docId && hit.pageNumber === fact.pageNumber)
    ) : null,
  };
};

export const states = [
  "pending", "running", "completed", "failed", "interrupted", "skipped", "paused", "canceled",
  "waiting_for_user", "needs_input", "blocked", "partial", "retrying",
];
const stepTypes = [
  "plan", "query_planner", "document_rag", "web_search", "contract_evidence", "capability_call",
  "custom_skill", "custom_skills", "self_check", "gap_analysis", "synthesis", "answer_finalizer",
  "workspace_action", "capability_approval_gate", "clarification_gate", "skill_chain",
];
export const observeSchedule = ({ run, observations, graph }) => ({
  runStatus: category(run.status, states),
  // An allowed conditional step in a plan is not proof that it ran.
  planned: observations.executionPlanner?.stepIds?.map((id) => category(id, stepTypes)) ?? null,
  recorded: run.steps?.map(({ type, status, output }) => ({
    type: category(type, stepTypes), status: category(status, states),
    ...(type === "answer_finalizer" ? {
      abstained: flag(output?.abstained), removedClaims: count(output?.removedClaimCount),
    } : {}),
  })) ?? null,
  nodeStates: graph?.nodeRuns?.map((node) => category(node.status, states)) ?? null,
});

export const observeReplans = (plan, graph) => {
  const records = [
    ...(plan?.replans ?? []).map((item) => ({
      reason: category(item.reason, ["budget_exhausted", "transient_error", "missing_evidence"]),
      field: category(item.field, ["payment_days", "liability_months", "notice_days"]),
      status: category(item.status, ["resolved", "unresolved", "skipped"]),
      before: count(item.before), after: count(item.after),
    })),
    ...(graph?.replans ?? []).filter((r) => r.reasonCode !== "replan_not_triggered")
      .map((r) => ({
        status: category(r.decision, ["applied", "abstain"]),
        reason: category(r.trigger, ["insufficient_evidence", "missing_input", "output_schema_failure",
          "retryable_failure", "unmet_success_criterion"]),
      })),
  ];
  const repairs = records.filter((r) => r.status === "resolved" || r.status === "unresolved");
  return {
    replans: records,
    replanAttempted: records.some((r) => ["resolved", "unresolved", "applied", "abstain"].includes(r.status)),
    replanApplied: repairs.length > 0 || records.some((r) => r.status === "applied"),
    // Graph patches only say that a plan changed. Only bounded contract
    // repairs record a measured before/after for each missing field.
    repairResolved: repairs.length && repairs.every((r) => r.after !== null)
      ? repairs.every((r) => r.status === "resolved" && r.after === 0) : null,
  };
};

// Multiple observations can coexist. No claim that the first or last one
// caused another. An unknown stage is more useful than a guessed root cause.
export const failureStages = (row) => {
  if (row.taskSuccess !== false) return [];
  const stages = new Set();
  if (row.candidateRecall === false) stages.add("candidate_generation");
  else if (row.selectionCorrect === false) stages.add("intent_selection");
  if (row.modelErrors > 0) stages.add("model_call");
  if (row.toolsCorrect === false && !row.error) stages.add("tool_sequence");
  for (const step of row.schedule.recorded ?? []) {
    if (step.status === "failed" && step.type === "self_check") stages.add("self_check");
    if (step.type === "answer_finalizer" && (step.status === "failed" || step.abstained)) stages.add("answer_finalizer");
    if (step.status === "failed" && ["contract_evidence", "document_rag", "custom_skill"].includes(step.type)) {
      stages.add("document_tool_error");
    }
  }
  for (const read of row.reads) {
    if (read.status === "injected_empty" || read.status === "injected_timeout") stages.add(read.status);
    if (read.status === "error") stages.add("document_tool_error");
    if (read.retrieved === 0) stages.add("empty_retrieval");
    if (read.confident === false) stages.add("confidence_gate");
    if (read.expectedPagesPresent === false) stages.add("missing_context_page");
    if (read.abstained) stages.add("document_abstention");
  }
  if (row.error) stages.add("run_error");
  if (row.abstained) stages.add("final_abstention");
  if (row.evidence === false && !row.abstained && !row.error) stages.add("unsupported_fact_or_citation");
  if (row.outputIssues.length) stages.add("contract_output");
  if (row.conditionCorrect === false) stages.add("condition");
  if (row.wrongAction) stages.add("approval_or_execution");
  if (row.repairResolved === false) stages.add("unresolved_repair");
  return stages.size ? [...stages] : ["unknown"];
};
