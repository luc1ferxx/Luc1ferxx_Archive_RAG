import { buildDeterministicEvidenceAnswer } from "./deterministic-evidence-answer.js";
import { toDeterministicEmbedding } from "./eval-case-helpers.js";

// Simulate the provider boundary, not the orchestration. The same four model
// adapters build prompts, parse these strings and submit plans to the same
// validators as in a real run. This file has no access to cases or answers.
const node = (skillId, nodeId = skillId, prior = null) => ({
  nodeId, skillId,
  dependsOn: prior ? [prior] : [],
  failurePolicy: "continue",
  inputBindings: {
    docIds: { source: "request", field: "docIds" },
    question: { source: "request", field: "question" },
    ...(prior ? { priorFindings: { source: "node", nodeId: prior, output: "text" } } : {}),
  },
  rationale: "Use authorized document evidence.",
});

const plan = (input) => {
  if (input.repairOption && !input.graph) return { choice: "retry_read" };
  if (input.candidates) {
    const choice = input.candidates.find((candidate) =>
      input.documentCount > 1 && candidate.id === "compare_documents" &&
      !/风险|\brisk/i.test(input.question)
    ) ?? input.candidates[0];
    return { selectedIntentId: choice.id, reason: "Choose a compatible listed candidate." };
  }
  if (input.allowedSteps) {
    const selected = input.selectedSkills;
    const steps = input.allowedSteps.filter((step) =>
      selected.some((skill) => skill.id === step.skillId || skill.kind === step.skillGroup ||
        (step.id === "web_search" && skill.id === "document_rag"))
    );
    return { steps: steps.map(({ id, condition, skillId }) => ({
      id, condition, ...(skillId ? { skillId } : {}), reason: "Execute the selected skills.",
    })) };
  }
  if (input.nodeRuns) {
    const pending = input.observation?.pendingNodeIds ?? [];
    if (pending.length === 1 && input.observation.remainingCustomSkillCalls >= 2) {
      const root = input.graph.nodes.find(entry => entry.nodeId === input.observation.nodeId);
      const next = input.graph.nodes.find(entry => entry.nodeId === pending[0]);
      if (root && next) {
        return {
          removeNodeIds: pending,
          addNodes: [node(root.skillId, "retry"), node(next.skillId, "review_after_retry", "retry")],
          rationale: "Retry the missing evidence before running the dependent review.",
        };
      }
    }
    const retry = input.nodeRuns.find((run) => run.abstained || run.status === "failed");
    return { addNodes: retry ? [node(retry.skillId, "retry")] : [], removeNodeIds: [], rationale: "Retry an empty read." };
  }
  const mode = input.intentPlan.mode;
  const first = mode === "skill_chain" ? (input.documentCount > 1 ? "compare_documents" : "summarize_contract") : mode;
  const nodes = [node(first)];
  if (mode === "skill_chain") nodes.push(node("risk_review", "review", first));
  return { nodes };
};

export const simulatedProvider = {
  embedTexts: async (texts) => texts.map((text) => toDeterministicEmbedding(text)),
  embedQuery: async (query) => toDeterministicEmbedding(query),
  completeText: async (prompt) => {
    if (/^(?:You are (?:selecting|planning) a guarded AgentRAG|A guarded AgentRAG execution graph)/.test(prompt)) {
      return JSON.stringify(plan(JSON.parse(prompt.split("\nInput:\n").at(-1))));
    }
    return prompt.includes("preserved_ambiguity")
      ? JSON.stringify({ preserved_ambiguity: true, rewritten_query: "" })
      : buildDeterministicEvidenceAnswer(prompt);
  },
};
