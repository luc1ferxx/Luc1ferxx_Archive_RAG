import { normalizeTrimmedText as normalizeText } from "../../../lib/normalize-text.js";
import {
  CUSTOM_RAG_SKILL_CONTRACT,
  buildPriorFindingsSection,
  buildSelectedDocumentsSection,
  executeCustomRag,
  takeStepRequest,
} from "./custom-skill-contract.js";

export const COMPARE_DOCUMENTS_SKILL_ID = "compare_documents";

const CUSTOM_SKILL_VERSION = "1.0.0";

const getSelectedDocuments = ({ ragService, docIds = [], accessScope }) => {
  const selectedDocIds = new Set(docIds);
  const documents = ragService.listDocuments?.(accessScope) ?? [];

  return documents.filter((document) => selectedDocIds.has(document.docId));
};

const buildCompareQuestion = ({ question, documents = [], priorFindings }) => {
  return [
    "Create a concise citation-backed document comparison across the selected documents.",
    "Use only document evidence. Do not infer common ground, differences, conflicts, or missing terms.",
    "Organize the answer as Document Comparison, Common Ground, Differences, Conflicts, Missing Terms, and Evidence Limits.",
    "End every bullet with the sources that say it, as in [Source 2]. If a category is not supported, say it is not specified.",
    buildSelectedDocumentsSection(documents),
    buildPriorFindingsSection(priorFindings),
    `Original request: ${normalizeText(question)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const createCompareDocumentsSkill = () => ({
  id: COMPARE_DOCUMENTS_SKILL_ID,
  version: CUSTOM_SKILL_VERSION,
  label: "Compare Documents",
  kind: "custom",
  budgetKey: "customSkillCalls",
  requiresAccessScope: true,
  ...CUSTOM_RAG_SKILL_CONTRACT,
  plannerSummary:
    "Compares the selected documents and reports common ground, differences, conflicts, and missing terms with per-document citations.",
  match: ({ plan }) => Boolean(plan.wantsCompareDocuments),
  plannerActions: ({ docIds }) => [
    {
      id: "compare_documents",
      label: "Compare documents",
      summary: `Compare common ground, differences, conflicts, and missing terms across ${docIds.length} selected document${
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
    const comparisonRequest = takeStepRequest(question, "comparison");
    const compareQuestion = buildCompareQuestion({
      question: comparisonRequest,
      documents: selectedDocuments,
      priorFindings,
    });
    const value = await executeCustomRag({
      ragService,
      docIds,
      question: comparisonRequest,
      prompt: compareQuestion,
      accessScope,
      retrievalPlan: retrievalPlan && {
        ...retrievalPlan,
        retrievalQueries: retrievalPlan.retrievalQueries?.map((planned) => ({
          ...planned,
          query: planned.query.replace(question, () => comparisonRequest),
        })),
      },
      forceComparison: true,
      isComparison: true,
    });

    return {
      value: {
        ...value,
        compareQuestion,
        selectedDocumentCount: selectedDocuments.length,
      },
      text: value.text,
      citations: value.citations ?? [],
      abstained: Boolean(value.abstained),
      traceDetail: {
        selectedDocumentCount: selectedDocuments.length,
        citations: value.citations?.length ?? 0,
        abstained: Boolean(value.abstained),
        compareQuestion,
        retrievalPlan,
        usedPriorFindings: Boolean(normalizeText(priorFindings)),
      },
    };
  },
});
