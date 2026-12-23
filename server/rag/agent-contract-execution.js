import { consumeBudget } from "./agent-budget.js";
import { buildContractAuthorization } from "./contract-task-authorization.js";
import {
  bindContractEvidence,
  contractQuery,
  contractTexts,
  createContractTaskPlan,
  describeCondition,
  evaluateContractTask,
} from "./contract-task-plan.js";
import { throwIfRequestCancelled } from "./request-deadline.js";
import { stampChunkDocumentVersion } from "./vector-store.js";

const temporary = error => error?.code === "ETIMEDOUT" || [429, 502, 503, 504].includes(error?.status);
const missing = plan => plan.evidence.filter(row => row.status === "missing");
const unique = array => [...new Set(array)];

// The comparison and risk nodes consume document evidence, not a prior
// generated answer. Reserve the second document call for a scoped repair;
// neither a global budget increase nor a second pair of custom Skills is needed.
export const executeContractRead = async ({
  accessScope, addBudgetLimitTrace, addTraceStep, budgetState, docIds, documentRagSkill,
  executeObservedSkill, plan, ragService, replanAdapter, stepLifecycle, userId,
}) => {
  const scopedDocuments = () => docIds.map(docId => {
    const doc = ragService.getDocument?.(docId, accessScope);
    if (!doc || doc.docId !== docId) throw Object.assign(new Error("Selected document unavailable."), { status: 404 });
    return doc;
  });
  const documents = scopedDocuments();
  const authorization = buildContractAuthorization(documents);
  const taskPlan = createContractTaskPlan(plan.contractTask, documents);
  const citations = [];
  const contexts = [];
  const read = async (targets, retry) => {
    throwIfRequestCancelled();
    const budget = consumeBudget(budgetState, "documentRagCalls");
    if (!budget.ok) {
      addBudgetLimitTrace({ reason: budget.reason, tool: "document_rag" });
      return { skipped: true };
    }
    const docs = unique(targets.map(t => t.docId));
    const fields = unique(targets.map(t => t.field));
    const question = contractQuery(fields, retry, docs.length);
    const id = retry ? "contract:repair" : "contract:read";
    const label = retry ? "Targeted evidence lookup" : "Compare contract clauses";
    const input = { docIds: docs, fields };
    // A read alone must never be replayed as an independently answerable QA step.
    await stepLifecycle?.startStep?.({ id, input, label, type: "contract_evidence" });
    let result;
    try {
      result = await executeObservedSkill(documentRagSkill, {
        accessScope, ragService, docIds: docs, question, userId, sessionId: null, evidenceOnly: true,
      }, { phase: retry ? "follow_up" : "primary", budget,
        // The Skill plans no query on this path: the read reports the one it runs.
        observedRetrievalPlan: { retrievalQueries: [{ id, label, query: question, primary: !retry }] } });
      throwIfRequestCancelled();
      if (buildContractAuthorization(scopedDocuments()) !== authorization) {
        throw Object.assign(new Error("The selected contracts changed. Please compare them again."), { status: 409 });
      }
      if (!result.ok) throw result.error;
      contexts.push(...(result.value.retrievedContexts ?? []).filter(c => docs.includes(c.docId)));
      bindContractEvidence(taskPlan, contexts, citations);
      // As on every other citation: without the file path the preview opens no page, and the
      // path of a replaced document names its version, so it never opens a newer PDF.
      for (const citation of citations) {
        const document = documents.find(d => d.docId === citation.docId);
        citation.filePath = stampChunkDocumentVersion(document, document?.version).publicFilePath ?? "";
      }
    } catch (error) {
      await stepLifecycle?.failStep?.({ id, error });
      if (!temporary(error)) throw error;
      return { error };
    }
    const output = { verified: targets.filter(t => t.status === "verified").length, requested: targets.length };
    await stepLifecycle?.completeStep?.({ id, output });
    addTraceStep({ id, type: "contract_evidence", label, input, output,
      summary: `Verified ${output.verified} of ${output.requested} requested clause values.` });
    return {};
  };

  const first = await read(taskPlan.evidence, false);
  const gaps = missing(taskPlan);
  if (gaps.length && replanAdapter && !first.skipped) {
    const repair = await read(gaps, true);
    if (repair.error && first.error) throw repair.error;
    if (repair.skipped && first.error) throw first.error;
    for (const field of unique(gaps.map(row => row.field))) {
      const targets = gaps.filter(row => row.field === field);
      const after = targets.filter(row => row.status !== "verified").length;
      const change = {
        goalId: "compare", reason: repair.skipped ? "budget_exhausted" : first.error ? "transient_error" : "missing_evidence",
        docIds: targets.map(row => row.docId), field, before: targets.length, after,
        strategy: "focused_clause_query", status: repair.skipped ? "skipped" : after ? "unresolved" : "resolved",
      };
      taskPlan.replans.push(change);
      // The failed-steps panel shows this line: a sentence, not the bare status word.
      const name = field.replaceAll("_", " ");
      const summary = repair.skipped ? `No document call was left to look for ${name} again.`
        : after ? `${after} of ${targets.length} requested ${name} values are still missing after the focused lookup.`
        : `The focused lookup found the missing ${name} evidence.`;
      addTraceStep({ type: "gap_analysis", label: "Evidence repair", summary, detail: change,
        status: { resolved: "completed", skipped: "skipped" }[change.status] ?? "failed" });
    }
  } else if (first.error) {
    throw first.error;
  }
  const text = evaluateContractTask(taskPlan, { canApprove: Boolean(authorization) });
  // A step has no "partial" status. A goal that fell short is a failed check,
  // as on the document path, never a completed one.
  for (const goal of taskPlan.goals.filter(goal => goal.id !== "task")) {
    addTraceStep({ type: "self_check", label: goal.label, summary: goal.summary, detail: { goalId: goal.id, status: goal.status },
      status: goal.status === "completed" ? "completed" : "failed" });
  }
  // Citations also carry the quotes of a conflict, so they are not a count of verified values.
  const verifiedCount = taskPlan.evidence.filter(row => row.status === "verified").length;
  const value = { text, citations, abstained: verifiedCount === 0, evidenceSummary: {
    verifiedCount, requiredCount: taskPlan.evidence.length,
    // Read by the evidence panel: every value verified, and the contracts the citations come from.
    confident: verifiedCount === taskPlan.evidence.length,
    docCoverage: { selectedDocIds: docIds, coveredDocIds: unique(citations.map(c => c.docId)) },
  } };
  const { name, title } = contractTexts(taskPlan);
  // The condition goes first: the approval card shows only the start of this text.
  const draft = taskPlan.status === "waiting_for_user"
    ? { title, contractAuthorization: authorization,
        description: describeCondition(taskPlan) + "\n"
        + taskPlan.goals.filter(g => g.id !== "task").map(g => g.summary).join("\n")
        + "\n" + citations.map(c => `[Source ${c.rank}] ${name(c.fileName)} p.${c.pageNumber}`).join(" / ") }
    : null;
  return { taskPlan, draft, ragResult: { ok: true, citations, value } };
};
