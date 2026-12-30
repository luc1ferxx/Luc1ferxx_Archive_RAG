import { normalizeTrimmedText as normalizeText } from "../../../lib/normalize-text.js";
import { routeQuery } from "../../query-router.js";
import {
  CUSTOM_RAG_SKILL_CONTRACT,
  buildPriorFindingsSection,
  buildSelectedDocumentsSection,
  executeCustomRag,
  takeStepRequest,
} from "./custom-skill-contract.js";

export const RISK_REVIEW_SKILL_ID = "risk_review";

export const RISK_REVIEW_SIGNAL_PATTERN =
  /\b(risk review|review risks?|risk analysis|gaps?|exceptions?|conflicts?|contradictions?|uncertaint(?:y|ies)|red flags?|missing terms?)\b|风险审查|风险|缺口|例外|冲突|矛盾|不确定|遗漏/i;

const CUSTOM_SKILL_VERSION = "1.0.0";

const getSelectedDocuments = ({ ragService, docIds = [], accessScope }) => {
  const selectedDocIds = new Set(docIds);
  const documents = ragService.listDocuments?.(accessScope) ?? [];

  return documents.filter((document) => selectedDocIds.has(document.docId));
};

const buildRiskQuestion = ({ question, documents = [], priorFindings }) => {
  return [
    "Perform a concise citation-backed risk review from the selected documents.",
    "Identify risks, gaps, contradictions, exceptions, missing terms, and uncertainty. Use only document evidence.",
    "Do not guess. If a risk, gap, or exception is not supported by the selected documents, say it is not specified.",
    "Return concise bullets grouped as Risks, Gaps, Conflicts Or Exceptions, and Evidence Limits. End every bullet with the sources that say it, as in [Source 2].",
    buildSelectedDocumentsSection(documents),
    buildPriorFindingsSection(priorFindings),
    `Original request: ${normalizeText(question)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const createRiskReviewSkill = () => ({
  id: RISK_REVIEW_SKILL_ID,
  version: CUSTOM_SKILL_VERSION,
  label: "Risk Review",
  kind: "custom",
  budgetKey: "customSkillCalls",
  requiresAccessScope: true,
  ...CUSTOM_RAG_SKILL_CONTRACT,
  plannerSummary:
    "Reviews the selected documents for risks, gaps, contradictions, and exceptions, with citations on every evidence-backed finding.",
  match: ({ plan }) => Boolean(plan.wantsRiskReview),
  plannerActions: ({ docIds }) => [
    {
      id: "risk_review",
      label: "Review risks",
      summary: `Review risks, gaps, and exceptions across ${docIds.length} selected document${
        docIds.length === 1 ? "" : "s"
      }.`,
    },
  ],
  execute: async ({
    ragService,
    question,
    docIds,
    accessScope,
    retrievalPlan,
    priorFindings,
  }) => {
    const selectedDocuments = getSelectedDocuments({
      ragService,
      docIds,
      accessScope,
    });
    const reviewQuestion = takeStepRequest(question, "review");
    const riskQuestion = buildRiskQuestion({
      question: reviewQuestion,
      documents: selectedDocuments,
      priorFindings,
    });
    const value = await executeCustomRag({
      ragService,
      docIds,
      question: reviewQuestion,
      prompt: riskQuestion,
      accessScope,
      retrievalPlan:
        retrievalPlan?.phase === "primary" && reviewQuestion !== question
          ? {
              ...retrievalPlan,
              // The whole request says what the risks are of.
              retrievalQueries: [reviewQuestion, question].map((query, index) => ({
                id: index === 0 ? "primary" : "whole-request",
                label: index === 0 ? "Review request" : "Whole request",
                query,
                primary: index === 0,
              })),
            }
          : retrievalPlan,
      // Each document is searched where the whole request compares them.
      forceComparison: routeQuery({ docIds, query: question }).mode === "compare",
    });

    return {
      value: {
        ...value,
        riskQuestion,
        selectedDocumentCount: selectedDocuments.length,
      },
      text: value.text,
      citations: value.citations ?? [],
      abstained: Boolean(value.abstained),
      traceDetail: {
        selectedDocumentCount: selectedDocuments.length,
        citations: value.citations?.length ?? 0,
        abstained: Boolean(value.abstained),
        riskQuestion,
        retrievalPlan,
        usedPriorFindings: Boolean(normalizeText(priorFindings)),
      },
    };
  },
});
