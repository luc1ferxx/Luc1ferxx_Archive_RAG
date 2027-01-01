import { translateServerText } from "../serverText";
import { formatStatusLabel, formatStepLabel, translateCode } from "./workbenchFormatters";

export const list = (value) => (Array.isArray(value) ? value : []);
const unique = (values) => [...new Set(values.filter(Boolean))];

// Do not fill gaps in the comparison with the document-wide confidence flag.
// Even an included term match is weaker than a checked field value.
const buildMatrix = (plan, answer, t) => {
  const evidence = list(plan?.evidence);
  const summary = answer.ragEvidenceSummary;
  const coverage = list(summary?.requirementCoverage);
  const names = new Map(list(answer.ragSources).map((source) => [source.docId, source.fileName]));

  if (evidence.length) {
    const fields = new Map();
    const rows = new Map();
    for (const cell of evidence) {
      if (!cell?.docId || !cell.field) continue;
      fields.set(cell.field, translateCode("field", cell.field, t) ?? cell.label ?? cell.field);
      if (!rows.has(cell.docId)) {
        rows.set(cell.docId, {
          docId: cell.docId,
          name: cell.fileName || names.get(cell.docId) || cell.docId,
          cells: new Map(),
        });
      }
      rows.get(cell.docId).cells.set(cell.field, cell);
    }
    return { fields, rows: [...rows.values()] };
  }

  if (!coverage.length) return null;

  const labels = new Map(list(summary.requirements).map((item) => [item.id, item.label]));
  const fields = new Map(coverage.map(({ requirementId: id }) => [id, labels.get(id) || id]));
  const ids = unique([
    ...list(summary.docCoverage?.selectedDocIds),
    ...coverage.flatMap((entry) => [
      ...list(entry.coveredDocIds),
      ...list(entry.missingDocIds),
      ...list(entry.omittedDocIds),
    ]),
  ]);
  const rows = ids.map((docId) => {
    const cells = new Map();
    for (const item of coverage) {
      if (list(item.omittedDocIds).includes(docId)) cells.set(item.requirementId, { status: "omitted" });
      else if (list(item.missingDocIds).includes(docId))
        cells.set(item.requirementId, { status: "unmatched" });
      else if (list(item.coveredDocIds).includes(docId))
        cells.set(item.requirementId, { status: "matched" });
    }
    return { docId, name: names.get(docId) || docId, cells };
  });
  return { fields, rows, termMatches: true };
};

const buildNodes = (plan, graph, steps, t) => {
  if (list(plan?.goals).length) {
    return plan.goals.map((goal) => ({
      ...goal,
      label: translateCode("goal", goal.kind, t) ?? goal.label ?? goal.id,
    }));
  }

  const declared = list(graph?.graph?.nodes);
  const executions = list(graph?.nodeRuns);
  if (declared.length || executions.length) {
    const byId = new Map(steps.map((step) => [step.id, step]));
    const byNode = new Map(executions.map((node) => [node.nodeId, node]));
    return (declared.length ? declared : executions).map((node) => {
      const execution = byNode.get(node.nodeId);
      const step = byId.get(execution?.stepId);
      const skill = node.skillId ?? execution?.skillId;
      const savedEmptyRead = execution?.status === "reused" && execution.citationCount === 0 &&
        list(graph?.replans).some(change => change.observation?.nodeId === node.nodeId);
      const summary = step?.summary || (execution?.reason && formatStatusLabel(execution.reason, t));
      return {
        id: node.nodeId,
        label: (step && formatStepLabel(step, t)) || translateCode("goal", skill, t) || translateCode("mode", skill, t) || skill || node.nodeId,
        status: execution?.status ?? (graph.executed === false ? "not_run" : "unknown"),
        dependsOn: node.dependsOn ?? execution?.dependsOn,
        summary: savedEmptyRead ? t("replay.savedEmptyRead")
          : / completed with \d+ citations?\.?$/.test(summary) ? null : translateServerText(summary, t),
        citationCount: execution?.citationCount,
      };
    });
  }

  // Legacy linear traces have no DAG. Never infer dependencies from adjacency.
  return steps.map((step, index) => ({
    id: step.id || String(index + 1),
    label: formatStepLabel(step, t),
    summary: translateServerText(step.summary, t),
    status: step.status,
    dependsOn: unique([step.parentStepId, step.retryOfStepId]),
  }));
};

export const getReplayModel = ({ answer = {}, run, t }) => {
  const observed = answer.agentObservability;
  const result = run?.result;
  const plan = answer.agentTaskPlan ?? observed?.taskPlan ?? result?.agentTaskPlan;
  const graph =
    observed?.executionGraph ??
    list(run?.events).findLast((event) => event.type === "skill_graph_planned")?.payload;
  const steps =
    run?.steps ?? (list(answer.agentRunSteps).length ? answer.agentRunSteps : answer.agentTrace);
  const nodes = buildNodes(plan, graph, list(steps), t);
  const status = run?.status ?? answer.agentRunStatus ?? plan?.status;
  // Canceling a waiting run leaves the persisted gate pending and its step
  // paused. Do not present it as a live request for approval.
  if (status === "canceled") {
    for (const node of nodes) {
      if (["paused", "waiting_for_user", "needs_input"].includes(node.status)) {
        node.status = "canceled";
        node.summary = null;
      }
    }
  }
  const indexById = new Map(nodes.map((node, index) => [node.id, index]));
  const edges = nodes.flatMap((node, to) =>
    unique(list(node.dependsOn))
      .map((id) => ({ from: indexById.get(id), to }))
      .filter(({ from }) => from !== undefined && from !== to)
  );

  return {
    nodes,
    edges,
    indexById,
    status,
    budget: observed?.budget?.run ?? result?.budget?.run,
    condition: plan?.condition,
    matrix: buildMatrix(plan, answer, t),
    replans: [
      ...list(plan?.replans),
      ...list(graph?.replans).filter((item) => item.reasonCode !== "replan_not_triggered"),
    ],
    gates: list(run?.approvalGates ?? answer.approvalGates).map((gate) => ({
      id: gate.id,
      label: formatStepLabel({ label: gate.capabilityLabel ?? gate.capabilityId ?? gate.label ?? t("run.capability") }, t),
      status: gate.status,
      calls: list(steps)
        .filter((step) => gate.id && step.approvalGateId === gate.id && step.type === "capability_call")
        .map((step) => step.status),
    })),
    recovery: result?.recovery ?? answer.agentRunRecovery,
  };
};
