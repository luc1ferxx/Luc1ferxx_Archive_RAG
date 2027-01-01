import { CAPABILITY_IDS } from "./capabilities/shared.js";
import { getComparisonSourceBudget } from "./comparison-coverage.js";
import { routeQuery } from "./query-router.js";
import { getLanguage } from "./query-translation.js";
import { contractTaskClarification } from "./contract-task-plan.js";

export const SKILL_CHAIN_MODE = "skill_chain";

const MAX_CLARIFICATION_DOCUMENTS = 12;

export const buildPreExecutionClarification = ({ plan, docIds = [], question = "" } = {}) => {
  if (plan.contractTask) return contractTaskClarification(plan.contractTask, docIds);
  const zh = getLanguage(question) === "zh";

  if (plan.wantsCompareDocuments && docIds.length < 2) {
    return {
      reason: "comparison_requires_multiple_documents",
      summary: zh
        ? "对比请求至少需要选择两份文档。"
        : "The comparison request needs at least two selected documents.",
      question: zh
        ? "你想对比哪两份或更多文档？请先在左侧选择文档，然后重新发送对比请求。"
        : "Which two or more documents should I compare? Select the documents, then send the comparison request again.",
      detail: {
        selectedDocumentCount: docIds.length,
        requiredDocumentCount: 2,
      },
    };
  }

  if (plan.requiresDocuments && docIds.length === 0) {
    return {
      reason: "missing_required_documents",
      summary: zh
        ? "该请求需要先选择文档上下文。"
        : "The request needs selected document context before the agent can answer.",
      question: zh
        ? "请先选择至少一份要使用的文档，然后重新发送请求。"
        : "Which document should I use for this request? Select at least one document, then send the request again.",
      detail: {
        selectedDocumentCount: 0,
        requiredDocumentCount: 1,
      },
    };
  }

  // A summary of several documents reads each of them, as a comparison does.
  const comparing = plan.wantsCompareDocuments ||
    (plan.actionCapabilityId === CAPABILITY_IDS.summaryCreate && docIds.length > 1) ||
    (plan.requiresDocuments && routeQuery({ query: question, docIds }).mode === "compare");
  const budget = comparing ? getComparisonSourceBudget(docIds) : null;
  if (budget?.exceeded && budget.limit <= MAX_CLARIFICATION_DOCUMENTS) {
    return {
      reason: "too_many_documents",
      summary: zh
        ? "对比请求需要为每份文档至少保留一个来源片段。"
        : "The comparison needs at least one source per document.",
      question: zh
        ? `当前选择了 ${budget.required} 份文档，最多可以对比 ${budget.limit} 份。请少选几份，或分几组对比。`
        : budget.reason,
      detail: { selectedDocumentCount: budget.required, maxDocumentCount: budget.limit },
    };
  }

  if (plan.requiresDocuments && docIds.length > MAX_CLARIFICATION_DOCUMENTS) {
    return {
      reason: "too_many_documents",
      summary: zh
        ? "已选文档数量过多，请先缩小范围以保证回答质量。"
        : "The request has too many selected documents to answer reliably without narrowing scope.",
      question: zh
        ? `当前共选择了 ${docIds.length} 份文档。请将范围缩小到 ${MAX_CLARIFICATION_DOCUMENTS} 份以内后重试。`
        : `You selected ${docIds.length} documents. Which ${MAX_CLARIFICATION_DOCUMENTS} or fewer should I focus on for this request?`,
      detail: {
        selectedDocumentCount: docIds.length,
        maxDocumentCount: MAX_CLARIFICATION_DOCUMENTS,
      },
    };
  }

  return null;
};

export const orderSelectedSkills = ({ selectedSkills = [], plan = {} } = {}) => {
  if (!Array.isArray(plan.skillChain) || plan.skillChain.length === 0) {
    return selectedSkills;
  }

  const byId = new Map(selectedSkills.map((skill) => [skill.id, skill]));
  const chainSkills = plan.skillChain
    .map((skillId) => byId.get(skillId))
    .filter(Boolean);
  const chainIds = new Set(chainSkills.map((skill) => skill.id));
  const remainingSkills = selectedSkills.filter((skill) => !chainIds.has(skill.id));

  return [...chainSkills, ...remainingSkills];
};

export const buildSkillChainSummary = ({ chainSkills = [] } = {}) =>
  `Chained ${chainSkills.length} skill${chainSkills.length === 1 ? "" : "s"}: ${
    chainSkills.map((skill) => skill.label).join(" -> ")
  }.`;

export const buildPlannerActions = ({ plan, docIds, skills }) => {
  const actions = [
    {
      id: "classify_request",
      label: "Classify request",
      summary: plan.summary,
    },
  ];

  for (const skill of skills) {
    actions.push(...(skill.plannerActions?.({
      plan,
      docIds,
    }) ?? []));
  }

  actions.push({
    id: "synthesis",
    label: "Synthesize answer",
    summary: "Compose the final response from verified tool results.",
  });

  return actions;
};
