import { routeQuery } from "./query-router.js";
import { clauseExpansion } from "./agent-clause-fact.js";
import { buildAgentRetrievalQueries } from "./agent-retrieval-queries.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";

const ANALYSIS_SIGNAL_PATTERN =
  /\b(analy[sz]e|analysis|risk|risks|gaps?|exceptions?|uncertaint(?:y|ies)|obligations?|findings?)\b|分析|风险|缺口|例外|不确定|义务|发现/i;

const INTENT_OPTIONS = {
  fact: {
    profile: "narrow",
    topKPerDoc: 2,
  },
  timeline: {
    profile: "timeline",
    topK: 9,
    topKPerDoc: 4,
  },
  comparison: {
    profile: "comparison",
    topK: 8,
    topKPerDoc: 4,
  },
  analysis: {
    profile: "broad",
    topK: 10,
    topKPerDoc: 4,
  },
};

export const classifyAgentQueryIntent = ({ question = "", plan = {}, docIds = [] } = {}) => {
  if (plan.wantsTimeline || plan.mode === CUSTOM_SKILL_IDS.extractTimeline) {
    return "timeline";
  }

  if (
    plan.wantsCompareDocuments ||
    plan.mode === CUSTOM_SKILL_IDS.compareDocuments ||
    routeQuery({ query: question, docIds }).mode === "compare"
  ) {
    return "comparison";
  }

  if (
    plan.wantsRiskReview ||
    plan.wantsContractSummary ||
    plan.wantsResearch ||
    plan.mode === CUSTOM_SKILL_IDS.riskReview ||
    plan.mode === CUSTOM_SKILL_IDS.summarizeContract ||
    plan.mode === "research_brief" ||
    ANALYSIS_SIGNAL_PATTERN.test(question)
  ) {
    return "analysis";
  }

  return "fact";
};

export const buildAgentRetrievalPlan = ({
  question = "",
  plan = {},
  docIds = [],
  phase = "primary",
  focus = null,
} = {}) => {
  const intent = classifyAgentQueryIntent({
    question,
    plan,
    docIds,
  });
  const retrievalQueries = buildAgentRetrievalQueries({
    question,
    intent,
    phase,
    focus,
  });
  const expansion = docIds.length === 1 && intent === "fact" && phase === "primary" && !plan.wantsWeb
    ? clauseExpansion(question) : null;
  if (expansion && retrievalQueries[1]?.id === "fact-citation") {
    retrievalQueries[1] = { id: "clause-evidence", label: "Clause wording and unit", query: expansion, primary: false };
  }

  return {
    source: "agent-query-planner",
    phase,
    intent,
    retrievalQueries,
    retrievalOptions: {
      ...INTENT_OPTIONS[intent],
      queryCount: retrievalQueries.length,
    },
  };
};
