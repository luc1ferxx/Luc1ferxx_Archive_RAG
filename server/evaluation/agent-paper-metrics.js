import { count, flag, observeReplans } from "./agent-benchmark-diagnostics.js";
import { EXECUTION_GRAPH_REASON_CODES } from "../rag/agent-execution-graph.js";

const allowedCodes = new Set(Object.values(EXECUTION_GRAPH_REASON_CODES));
const graphCodes = codes => [...new Set(codes.filter(code => allowedCodes.has(code)))];

// Two kinds put a fault into the first document answer: "interrupted" makes it
// empty, "refused" leaves its excerpts, as a comparison the check did not confirm.
const FAULT_KINDS = ["interrupted", "refused"];
export const PAPER_KINDS = ["compare", "review", ...FAULT_KINDS];

// Use only page annotations that existed before the new tasks. The annotation
// covers the comparison, not the added request for a review of limitations.
export const paperTasks = cases => cases.filter(c => c.docKeys.length === 2 && !c.shouldAbstain)
  .flatMap(c => PAPER_KINDS.map(kind => ({
    id: c.id + "-" + kind, pair: c.id, kind, docIds: c.docKeys, expected: c.expectedEvidence,
    question: kind === "compare" ? c.question : c.question + " Then review risks and limitations of these approaches. Cite both papers.",
  })));

const sourceKey = source => String(source.docId) + ":" + String(source.pageNumber);
const page = source => ({ docId: source.docId, pageNumber: source.pageNumber });
const uniquePages = sources => [...new Map(sources.map(s => [sourceKey(s), page(s)])).values()];
const hits = (task, pages) => task.docIds.filter(id =>
  task.expected.some(e => e.docKey === id && pages.some(p => p.docId === id && e.pages.includes(p.pageNumber)))
);

// Pool by task. Parallel reads can finish in any order, so never zip trace
// events to reads by index. Drop all snippets, query strings and completions.
const candidateHits = (task, events, reads) => {
  const candidates = events.flatMap(event => {
    if (event.perDocumentResults) return [Object.values(event.perDocumentResults).flat()];
    return Array.isArray(event.retrievalResults) ? [event.retrievalResults] : [];
  });
  const actual = reads.filter(read => !read.injected);
  if (!actual.length || candidates.length !== actual.length ||
      actual.some(read => !Number.isInteger(read.retrieved)) ||
      candidates.flat().length !== actual.reduce((sum, read) => sum + read.retrieved, 0)) return null;
  return hits(task, candidates.flat());
};

export const measurePaperTask = ({ task, body = {}, graph, reads, injected, status, events = [] }) => {
  const observations = body.agentObservability ?? {};
  const knownPages = uniquePages(reads.flatMap(read => read.pages));
  const labels = [...(body.agentAnswer ?? "").matchAll(/\[(?:source|来源)\s*(\d+)\]/gi)].map(m => Number(m[1]));
  const cited = [];
  let invalidLabels = 0;
  for (const rank of new Set(labels)) {
    const matching = (body.ragSources ?? []).filter((s, i) => (s.rank ?? i + 1) === rank);
    if (matching.length !== 1 || !task.docIds.includes(matching[0].docId) ||
        !knownPages.some(p => sourceKey(p) === sourceKey(matching[0]))) invalidLabels++;
    else cited.push(matching[0]);
  }
  const contextHits = hits(task, knownPages);
  const citedHits = hits(task, cited);
  const runs = graph?.nodeRuns ?? [];
  const states = runs.map(node => ({ skill: node.skillId, status: node.status, citations: count(node.citationCount),
    ok: flag(node.ok), abstained: flag(node.abstained) }));
  const completed = n => ["completed", "reused"].includes(n.status) && n.citationCount > 0;
  // Require an actual dependency path and real reads. A selected Skill, or a
  // completed graph with an empty comparison, does not establish execution.
  const answered = n => completed(n) && n.ok === true && n.abstained === false;
  const hasPath = accept => runs.some(review => {
    if (review.skillId !== "risk_review" || !accept(review)) return false;
    const ancestors = new Set(review.dependsOn ?? []);
    for (const id of ancestors) {
      const node = runs.find(n => n.nodeId === id);
      if (!node || !accept(node)) continue;
      if (node.skillId === "compare_documents") return true;
      for (const prior of node.dependsOn ?? []) ancestors.add(prior);
    }
    return false;
  });
  const executedChain = reads.length >= 2 && hasPath(completed);
  const chain = reads.filter(read => read.abstained === false && read.pages.length).length >= 2 && hasPath(answered);
  const comparisonAnswered = runs.some(node => node.skillId === "compare_documents" && answered(node));
  const askedForTool = (body.approvalGates ?? []).some(g => g.capabilityId);
  const grounded = status === 200 && body.ragAbstained === false && !askedForTool && !invalidLabels &&
    reads.every(read => read.docIds.every(id => task.docIds.includes(id)) &&
      read.pages.every(p => read.docIds.includes(p.docId))) &&
    citedHits.length === task.docIds.length;
  return {
    id: task.id, kind: task.kind, status, injected, reads, states, askedForTool,
    candidateHits: candidateHits(task, events, reads), contextHits, citedHits, cited: uniquePages(cited), invalidLabels,
    finalAbstained: flag(body.ragAbstained),
    patchRefusals: (graph?.replans ?? []).filter(r => r.decision === "abstain" && r.reasonCode !== "replan_not_triggered")
      .map(r => /^replan_[a-z_]{1,45}$/.test(r.reasonCode) ? r.reasonCode : "other"),
    intentPlanner: observations.intentPlanner?.selectedPlannerId ?? null,
    intent: observations.intentPlanner?.selectedIntentId ?? null,
    graphPlanner: graph?.planner?.selectedPlannerId ?? null,
    graphFallback: graph?.planner?.fallback ?? null,
    retryReadChosen: Boolean(graph?.replans?.some(r => r.decision === "applied" && r.choice === "retry_read")),
    graphFallbackCodes: graphCodes(graph?.planner?.fallbackReasonCodes ?? []),
    patchValidationCodes: graphCodes((graph?.replans ?? []).flatMap(r => r.errorCodes ?? [])),
    intervenedBeforeReview: Boolean(graph?.replans?.some(item => item.observation?.pendingNodeIds?.length)),
    ...observeReplans(null, graph),
    comparisonAnswered, executedChain, chain, grounded,
    evidenceAndSteps: grounded && (task.kind === "compare" ? comparisonAnswered : chain) && (!FAULT_KINDS.includes(task.kind) || injected),
  };
};
