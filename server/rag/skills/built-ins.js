import { consumeBudget } from "../agent-budget.js";
import {
  buildResearchPlan,
  formatResearchBrief,
} from "../research-brief.js";
import { readActionOrder, readLinks, readPaperRequest, readTaskText } from "../action-request.js";
import { normalizeArxivMaxResults } from "../arxiv-client.js";
import { isAgentRunInterrupt } from "../agent-interrupts.js";
import { toDependencyOutageError } from "../dependency-outage.js";
import { CAPABILITY_IDS } from "../capabilities/index.js";
import { attachRetrievedEvidence } from "../citations.js";
import { getDocumentFormatForMimeType } from "../document-formats.js";
import { getLanguage } from "../query-translation.js";
import { OTHER_WORDING_CLAIMS } from "../self-check/patterns.js";
import { rebaseEvidenceResults } from "../source-labels.js";
import { serializeError } from "../../lib/error-text.js";
import { normalizeTrimmedText as normalizeText } from "../../lib/normalize-text.js";
import {
  SKILL_EFFECTS,
  SKILL_IDEMPOTENCY,
  describeSkillReplayContract,
} from "./skill-contract.js";

export const AGENT_SKILL_IDS = {
  arxivImport: "arxiv_import",
  documentRag: "document_rag",
  webSearch: "web_search",
  inventory: "inventory",
  documentDiscovery: "document_discovery",
  researchBrief: "research_brief",
  workspaceAction: "workspace_action",
};

export const BUILT_IN_SKILL_VERSION = "1.0.0";

// A Chinese title takes no period; the sentence that names it adds its own.
const toTitle = (value) => {
  const text = normalizeText(value).replace(/\s+/g, " ");
  const capitalized = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

  return /\p{Script=Han}/u.test(text) || /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
};

const buildInterruptStepDetail = (error = {}) => ({
  approvalGate: error.detail?.approvalGate ?? null,
  interruptType: error.type ?? null,
});

export const buildArxivImportSkillInput = (question) => {
  const { count, topic } = readPaperRequest(question);

  return { maxResults: normalizeArxivMaxResults(count), question: normalizeText(question), topic };
};

/**
 * The action a request orders, with its input: from `plan.actionInput` when it was drafted (agent-action-draft.js:
 * the text of a summary, what "this" stands for), else what the request says by itself.
 */
export const buildWorkspaceActionSkillInput = ({
  docIds = [],
  plan = {},
  question = "",
} = {}) => {
  const capabilityId = plan.actionCapabilityId ?? readActionOrder(question)?.action ?? null;
  const request = normalizeText(question);

  if (capabilityId === CAPABILITY_IDS.taskCreate) {
    const { description, title } = (plan.contractTask ? plan.taskDraft : plan.actionInput) ?? {
      description: request,
      title: readTaskText(request) || request,
    };

    return { capabilityId, input: { description, title: plan.contractTask ? title : toTitle(title) } };
  }

  if (plan.actionInput) {
    return { capabilityId, input: plan.actionInput };
  }

  if (capabilityId === CAPABILITY_IDS.documentOrganize) {
    return {
      capabilityId,
      input: {
        docIds,
        strategy: "profile_tags",
        title: getLanguage(request) === "zh" ? "工作区文档整理" : "Workspace Document Organization",
      },
    };
  }

  if (capabilityId === CAPABILITY_IDS.externalImport) {
    const [sourceUrl = ""] = readLinks(request);

    return { capabilityId, input: { provider: "url", sourceUrl, title: sourceUrl } };
  }

  // The text of a summary is written first; without it the Capability refuses the input.
  return { capabilityId, input: capabilityId ? { docIds } : {} };
};

const requireCapabilityRegistry = (capabilityRegistry, capabilityId) => {
  if (!capabilityRegistry?.execute) {
    throw new Error(
      `Capability registry is required to execute ${capabilityId}.`
    );
  }

  return capabilityRegistry;
};

// The Capabilities of the arXiv import, workspace action, Web search and
// discovery Skills ask the user first (approvalPolicy user_confirmation), and
// a request carries no approval: the call throws the approval interrupt and
// the run pauses at the gate, or the policy refuses the input before that.
// Once the gate is approved, the capability_call step runs the Capability and
// answers (agent-run-step-handlers/capability-steps.js). A call that returns
// anyway fails the Skill; nothing here answers from its result.
const executeGatedCapability = async (capabilityRegistry, capabilityId, payload) => {
  await requireCapabilityRegistry(capabilityRegistry, capabilityId).execute(
    capabilityId,
    payload
  );

  throw new Error(
    `${capabilityId} requires approval and runs only from the approved capability_call step.`
  );
};

// What an Office document's pageCount counts: rag/document-loader.js makes a
// page per section, slide or visible sheet. A PDF, or a document of no known
// type, keeps the page wording it always had.
const OFFICE_PAGE_UNITS = Object.freeze({
  docx: ["section", "sections"],
  pptx: ["slide", "slides"],
  xlsx: ["sheet", "sheets"],
});

const OFFICE_PAGE_UNITS_ZH = Object.freeze({
  docx: "节",
  pptx: "页幻灯片",
  xlsx: "个工作表",
});

const formatPageCount = (document, pageCount, language = "en") => {
  const format = getDocumentFormatForMimeType(document?.mimeType);

  if (language === "zh") {
    const unit = OFFICE_PAGE_UNITS_ZH[format] ?? "页";
    return `${pageCount} ${unit}`;
  }

  const units = OFFICE_PAGE_UNITS[format];

  return units ? `${pageCount} ${pageCount === 1 ? units[0] : units[1]}` : `${pageCount} pages`;
};

const getDocumentLabel = (document, language = "en") => {
  const pageCount = Number.parseInt(document?.pageCount ?? "0", 10);
  const chunkCount = Number.parseInt(document?.chunkCount ?? "0", 10);
  const stats = [
    Number.isFinite(pageCount) && pageCount > 0 ? formatPageCount(document, pageCount, language) : null,
    Number.isFinite(chunkCount) && chunkCount > 0
      ? language === "zh"
        ? `${chunkCount} 个分块`
        : `${chunkCount} chunks`
      : null,
  ].filter(Boolean);

  return `${document.fileName ?? (language === "zh" ? "未命名文档" : "Untitled document")}${
    stats.length > 0 ? ` (${stats.join(language === "zh" ? "，" : ", ")})` : ""
  }`;
};

const buildInventoryAnswer = (documents, question = "") => {
  const language = getLanguage(question);

  if (!documents.length) {
    return language === "zh"
      ? "当前工作区尚未索引任何文档。"
      : "No documents are currently indexed in this workspace.";
  }

  if (language === "zh") {
    return [
      `当前工作区共有 ${documents.length} 份已索引文档：`,
      ...documents.map((document, index) => `${index + 1}. ${getDocumentLabel(document, "zh")}`),
    ].join("\n");
  }

  return [
    `The workspace currently has ${documents.length} indexed document${
      documents.length === 1 ? "" : "s"
    }:`,
    ...documents.map((document, index) => `${index + 1}. ${getDocumentLabel(document)}`),
  ].join("\n");
};

const isRecord = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Refuses a RAG result whose evidence fields have the wrong type, so a
// malformed result fails the Skill call (a failed Skill result) instead of
// reaching the document loop and the finalizer, which read these fields from
// the result's `value`. A missing field is allowed. (It also used to project
// the fields into a typed `evidence` output that only the removed v3 unified
// graph read; ADR 0001 phases 10 and 11.)
const assertDocumentRagResultTypes = (value) => {
  if (!isRecord(value) || (value.text != null && typeof value.text !== "string")) {
    throw new Error("Document evidence must contain answer text.");
  }

  if (
    value.citations != null &&
    (!Array.isArray(value.citations) || !value.citations.every(isRecord))
  ) {
    throw new Error("Document evidence citations must be an object array.");
  }

  if (value.abstained != null && typeof value.abstained !== "boolean") {
    throw new Error("Document evidence abstained flag must be boolean.");
  }

  if (
    value.retrievedContexts != null &&
    (!Array.isArray(value.retrievedContexts) ||
      !value.retrievedContexts.every(isRecord))
  ) {
    throw new Error("Document evidence retrieved contexts must be an object array.");
  }

  if (
    value.comparisonAnalysisSummary !== undefined &&
    value.comparisonAnalysisSummary !== null &&
    !isRecord(value.comparisonAnalysisSummary)
  ) {
    throw new Error("Document evidence comparison analysis must be an object.");
  }
};

const createDocumentRagSkill = () => ({
  id: AGENT_SKILL_IDS.documentRag,
  version: BUILT_IN_SKILL_VERSION,
  label: "Document RAG",
  kind: "built_in",
  budgetKey: "documentRagCalls",
  requiresAccessScope: true,
  // ragService.chat runs with the live session/user identity. It is asked not
  // to write memory, but nothing proves an injected ragService honours that,
  // and a replay could append such writes again without an idempotency key.
  effects: SKILL_EFFECTS.workspaceWrite,
  idempotency: SKILL_IDEMPOTENCY.adapterDefined,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsDocumentRag),
  plannerActions: ({ docIds }) => [
    {
      id: "document_rag",
      label: "Run document RAG",
      summary: `Search ${docIds.length} selected document${
        docIds.length === 1 ? "" : "s"
      }.`,
    },
    {
      id: "self_check",
      label: "Verify evidence",
      summary: "Check citation count and document coverage before synthesis.",
    },
  ],
  execute: async ({
    ragService,
    docIds,
    question,
    sessionId,
    userId,
    accessScope,
    retrievalPlan,
    evidenceOnly = false,
  }) => {
    const value = await ragService.chat(docIds, question, {
      ...(evidenceOnly ? { evidenceOnly: true } : {}),
      sessionId,
      userId,
      includeRetrievedContexts: true,
      accessScope,
      retrievalPlan,
      // Neither answer is final yet (a follow-up or the finalizer may replace
      // it): the agent records the user's exchange once, after finalizing.
      memoryWrites: false,
    });
    assertDocumentRagResultTypes(value);

    return {
      value,
      text: value.text,
      citations: value.citations ?? [],
      abstained: Boolean(value.abstained),
      traceDetail: {
        citations: value.citations?.length ?? 0,
        abstained: Boolean(value.abstained),
        retrievalPlan,
      },
    };
  },
});

const createArxivImportSkill = () => ({
  id: AGENT_SKILL_IDS.arxivImport,
  version: BUILT_IN_SKILL_VERSION,
  label: "arXiv Import",
  kind: "built_in",
  budgetKey: "arxivPaperFetches",
  requiresAccessScope: true,
  // The capability searches externally and ingests PDFs into the workspace.
  effects: SKILL_EFFECTS.workspaceWrite,
  idempotency: SKILL_IDEMPOTENCY.adapterDefined,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsArxivImport),
  plannerActions: () => [
    {
      id: "arxiv_import",
      label: "Import arXiv papers",
      summary: "Search arXiv for the requested topic and ingest matching PDFs.",
    },
  ],
  execute: async ({
    accessScope,
    arxivInput,
    capabilityRegistry,
    question,
  }) => {
    const { maxResults, topic } = arxivInput ?? buildArxivImportSkillInput(question);

    return executeGatedCapability(
      capabilityRegistry,
      CAPABILITY_IDS.arxivImportTopic,
      {
        accessScope,
        input: {
          maxResults,
          topic,
        },
      }
    );
  },
});

const createWorkspaceActionSkill = () => ({
  id: AGENT_SKILL_IDS.workspaceAction,
  version: BUILT_IN_SKILL_VERSION,
  label: "Workspace Action",
  kind: "built_in",
  budgetKey: null,
  requiresAccessScope: true,
  // The selected capability can create tasks, artifacts, or imported sources.
  effects: SKILL_EFFECTS.workspaceWrite,
  idempotency: SKILL_IDEMPOTENCY.adapterDefined,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsAction),
  plannerActions: ({ plan }) => [
    {
      id: "workspace_action",
      label: "Run workspace action",
      summary: `Execute ${plan.actionCapabilityId ?? "a workspace action"} through the capability registry.`,
    },
  ],
  execute: async ({
    accessScope,
    capabilityRegistry,
    docIds,
    plan,
    question,
  }) => {
    const actionInput = buildWorkspaceActionSkillInput({
      docIds,
      plan,
      question,
    });

    if (!actionInput.capabilityId) {
      throw new Error("Workspace action capability could not be resolved.");
    }

    return executeGatedCapability(
      capabilityRegistry,
      actionInput.capabilityId,
      {
        accessScope,
        // The policy hashes this private field together with the action,
        // while the public preview and workspace-action trace omit it.
        input: plan?.contractTask ? {
          ...actionInput.input,
          contractAuthorization: plan.taskDraft?.contractAuthorization ?? null,
        } : actionInput.input,
      }
    );
  },
});

const createWebSearchSkill = () => ({
  id: AGENT_SKILL_IDS.webSearch,
  version: BUILT_IN_SKILL_VERSION,
  label: "Web Search",
  kind: "built_in",
  budgetKey: "webSearchCalls",
  requiresAccessScope: false,
  // This is an external, nondeterministic call even though it does not write
  // workspace data; replay still goes through the capability policy.
  effects: SKILL_EFFECTS.externalRead,
  idempotency: SKILL_IDEMPOTENCY.nondeterministic,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsWeb),
  plannerActions: () => [
    {
      id: "web_search",
      label: "Use web fallback",
      summary: "Use web context only after document evidence is checked.",
    },
  ],
  execute: async ({ accessScope, capabilityRegistry, question }) =>
    executeGatedCapability(capabilityRegistry, CAPABILITY_IDS.webSearch, {
      accessScope,
      input: {
        question,
      },
    }),
});

const createInventorySkill = () => ({
  id: AGENT_SKILL_IDS.inventory,
  version: BUILT_IN_SKILL_VERSION,
  label: "Workspace Inventory",
  kind: "built_in",
  budgetKey: null,
  requiresAccessScope: true,
  // listDocuments is a scoped, local metadata read. It neither calls RAG nor
  // writes a session, so it is safe to replay.
  effects: SKILL_EFFECTS.readOnly,
  idempotency: SKILL_IDEMPOTENCY.readOnlyRag,
  parallelSafe: false,
  replaySafe: true,
  retryable: true,
  match: ({ plan }) => Boolean(plan.wantsInventory),
  plannerActions: () => [
    {
      id: "workspace_metadata",
      label: "Inspect workspace metadata",
      summary: "Use indexed document metadata without running document RAG.",
    },
  ],
  execute: async ({ ragService, accessScope, question }) => {
    const documents = ragService.listDocuments?.(accessScope) ?? [];
    const text = buildInventoryAnswer(documents, question);

    return {
      value: {
        text,
        documents,
      },
      text,
      citations: [],
      abstained: false,
      traceDetail: {
        documentCount: documents.length,
      },
    };
  },
});

const createDocumentDiscoverySkill = () => ({
  id: AGENT_SKILL_IDS.documentDiscovery,
  version: BUILT_IN_SKILL_VERSION,
  label: "Document Discovery",
  kind: "built_in",
  budgetKey: null,
  requiresAccessScope: true,
  // Metadata search itself is read-only, but its capability requires user
  // confirmation.
  effects: SKILL_EFFECTS.readOnly,
  idempotency: SKILL_IDEMPOTENCY.adapterDefined,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsDiscovery),
  plannerActions: () => [
    {
      id: "workspace_metadata",
      label: "Inspect workspace metadata",
      summary: "Use indexed document metadata without running document RAG.",
    },
  ],
  execute: async ({
    accessScope,
    capabilityRegistry,
    docIds,
    question,
  }) =>
    executeGatedCapability(
      capabilityRegistry,
      CAPABILITY_IDS.documentDiscovery,
      {
        accessScope,
        input: {
          docIds,
          question,
        },
      }
    ),
});

// The sentence the server puts above the quotes of a comparison holds only by
// the summary of that comparison. Not when a lookup was no comparison: with a
// summary, the final check gives no sentence the source label of its line.
const findComparisonSummary = (results) =>
  results.every((result) => result.comparisonAnalysisSummary)
    ? results.find(({ text }) => Object.values(OTHER_WORDING_CLAIMS).some((claim) => text?.includes(claim)))
        ?.comparisonAnalysisSummary ?? null
    : null;

const createResearchBriefSkill = () => ({
  id: AGENT_SKILL_IDS.researchBrief,
  version: BUILT_IN_SKILL_VERSION,
  label: "Research Brief",
  kind: "built_in",
  budgetKey: "researchQuestions",
  requiresAccessScope: true,
  // The questions call ragService.chat with the live session/user identity
  // and memoryWrites: false, which nothing proves an injected ragService
  // honours. A restarted worker cannot infer from an in-flight run whether
  // such a write landed.
  effects: SKILL_EFFECTS.workspaceWrite,
  idempotency: SKILL_IDEMPOTENCY.adapterDefined,
  parallelSafe: false,
  replaySafe: false,
  retryable: false,
  match: ({ plan }) => Boolean(plan.wantsResearch),
  plannerActions: () => [
    {
      id: "research_questions",
      label: "Run research questions",
      summary: "Break the request into deterministic document-grounded questions.",
    },
  ],
  createPlan: ({ question, documents }) =>
    buildResearchPlan({
      question,
      documents,
    }),
  execute: async ({
    accessScope,
    budgetState,
    docIds,
    question,
    ragService,
    researchPlan,
    sessionId,
    stepLifecycle,
    userId,
  }) => {
    const documents = ragService.listDocuments?.(accessScope) ?? [];
    const selectedDocuments = documents.filter((document) => docIds.includes(document.docId));
    const plan = researchPlan ?? buildResearchPlan({
      question,
      documents: selectedDocuments,
    });
    const results = [];
    const evidenceResults = [];
    // The outages behind failed questions (dependency-outage.js); a finding
    // keeps only its message.
    const outages = [];

    for (const entry of plan.questions) {
      const budget = consumeBudget(budgetState, "researchQuestions");

      if (!budget.ok) {
        results.push({
          id: entry.id,
          question: entry.question,
          status: "skipped",
          text: "",
          citations: [],
          abstained: false,
          abstainReason: null,
          resolvedQuery: entry.question,
          error: budget.reason,
        });
        continue;
      }

      const researchQuestionStepId = `research_question:${entry.id}`;
      const researchQuestionInput = {
        docIds,
        question: entry.question,
        researchQuestionId: entry.id,
        // A research question uses the live RAG chat path and may append
        // session/long-memory writes before an interrupted step settles.
        ...describeSkillReplayContract({
          effects: SKILL_EFFECTS.workspaceWrite,
          idempotency: SKILL_IDEMPOTENCY.adapterDefined,
          replaySafe: false,
        }),
        sessionId: sessionId ?? null,
        skillId: AGENT_SKILL_IDS.researchBrief,
        skillVersion: BUILT_IN_SKILL_VERSION,
        userId: userId ?? null,
      };

      await stepLifecycle?.startStep?.({
        id: researchQuestionStepId,
        input: researchQuestionInput,
        label: "Research Question",
        type: "research_question",
      });

      try {
        // A research question is text this skill composed around the user's
        // topic, not the user's message: it reads session memory but writes
        // none. The agent records the user's exchange once, after finalizing.
        const value = await ragService.chat(docIds, entry.question, {
          sessionId: sessionId ?? null,
          userId: userId ?? null,
          includeRetrievedContexts: true,
          accessScope,
          memoryWrites: false,
        });
        const citations = value.citations ?? [];
        const result = {
          id: entry.id,
          question: entry.question,
          status: "completed",
          text: value.text,
          citations,
          abstained: Boolean(value.abstained),
          abstainReason: value.abstainReason ?? null,
          resolvedQuery: value.resolvedQuery ?? entry.question,
        };

        await stepLifecycle?.completeStep?.({
          id: researchQuestionStepId,
          output: {
            abstained: result.abstained,
            citationCount: citations.length,
            researchQuestionId: entry.id,
            resolvedQuery: result.resolvedQuery,
            text: result.text ?? "",
          },
        });

        results.push(result);
        evidenceResults.push({
          ...result,
          comparisonAnalysisSummary: value.comparisonAnalysisSummary,
          citations: attachRetrievedEvidence({
            citations,
            retrievedContexts: value.retrievedContexts ?? [],
          }),
        });
      } catch (error) {
        if (isAgentRunInterrupt(error)) {
          await stepLifecycle?.pauseStep?.({
            detail: buildInterruptStepDetail(error),
            id: researchQuestionStepId,
          });
          throw error;
        }

        await stepLifecycle?.failStep?.({
          error,
          id: researchQuestionStepId,
        });

        const outage = toDependencyOutageError(error);

        if (outage) {
          outages.push(outage);
        }

        results.push({
          id: entry.id,
          question: entry.question,
          status: "failed",
          text: "",
          citations: [],
          abstained: false,
          abstainReason: null,
          resolvedQuery: entry.question,
          error: serializeError(error, "Research lookup failed."),
        });
      }
    }

    // Every question that ran failed because a dependency is down: the brief
    // could only say the evidence was missing. The stage fails with the outage
    // instead, and the run ends with it (agent-built-in-skill-runners.js).
    const ran = results.filter((result) => result.status !== "skipped");

    if (ran.length > 0 && outages.length === ran.length) {
      throw outages[0];
    }

    const brief = formatResearchBrief({
      question,
      documents: selectedDocuments,
      plan,
      results,
    });
    const evidenceCitations = rebaseEvidenceResults(evidenceResults).citations;

    return {
      value: {
        ...brief,
        evidenceCitations,
        comparisonAnalysisSummary: findComparisonSummary(evidenceResults),
      },
      text: brief.text,
      citations: brief.citations ?? [],
      abstained: brief.findings?.some((finding) => finding.abstained) ?? false,
      traceDetail: {
        questionCount: plan.questions.length,
      },
    };
  },
});

export const createBuiltInSkills = () => [
  createArxivImportSkill(),
  createWorkspaceActionSkill(),
  createDocumentRagSkill(),
  createWebSearchSkill(),
  createInventorySkill(),
  createDocumentDiscoverySkill(),
  createResearchBriefSkill(),
];
