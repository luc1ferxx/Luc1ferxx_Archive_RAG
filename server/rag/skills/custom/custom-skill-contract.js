import { normalizeTrimmedText as normalizeText } from "../../../lib/normalize-text.js";
import { screenUntrustedText } from "../../prompt-injection-screen.js";
import { COMPARE_DOCUMENTS_SIGNAL_PATTERN } from "../../query-router.js";
import { stripSourceLabels } from "../../self-check/text.js";
import {
  SKILL_EFFECTS,
  SKILL_IDEMPOTENCY,
  SKILL_VALUE_TYPES,
} from "../skill-contract.js";

// Shared typed contract for the read-only RAG custom skills. Declaring these
// explicitly (rather than leaning on inferSkillContractDefaults) is what makes
// these skills eligible for DAG parallelism: inference can only ever say "not
// parallel-safe", because opting in is a claim the skill author has to make.

const PRIOR_FINDINGS_MAX_LENGTH = 4000;

export const CUSTOM_RAG_SKILL_INPUT_SCHEMA = Object.freeze({
  docIds: Object.freeze({
    required: true,
    scoped: true,
    type: SKILL_VALUE_TYPES.stringArray,
  }),
  priorFindings: Object.freeze({
    required: false,
    type: SKILL_VALUE_TYPES.string,
  }),
  question: Object.freeze({
    required: true,
    type: SKILL_VALUE_TYPES.string,
  }),
  retrievalPlan: Object.freeze({
    required: false,
    type: SKILL_VALUE_TYPES.object,
  }),
});

export const CUSTOM_RAG_SKILL_OUTPUT_SCHEMA = Object.freeze({
  abstained: Object.freeze({ required: true, type: SKILL_VALUE_TYPES.boolean }),
  citations: Object.freeze({ required: true, type: SKILL_VALUE_TYPES.citationArray }),
  text: Object.freeze({ required: true, type: SKILL_VALUE_TYPES.string }),
});

export const CUSTOM_RAG_SKILL_CONTRACT = Object.freeze({
  effects: SKILL_EFFECTS.readOnly,
  idempotency: SKILL_IDEMPOTENCY.readOnlyRag,
  inputSchema: CUSTOM_RAG_SKILL_INPUT_SCHEMA,
  outputSchema: CUSTOM_RAG_SKILL_OUTPUT_SCHEMA,
  parallelSafe: true,
  replaySafe: true,
  retryable: true,
});

/**
 * Lists the selected documents by name. Whoever uploads a file chooses its
 * name, so it is screened like the text of a document.
 */
export const buildSelectedDocumentsSection = (documents = []) =>
  documents.length > 0
    ? [
        "Selected documents:",
        ...documents.map(
          (document) =>
            `- ${screenUntrustedText(document.fileName ?? document.docId).text}`
        ),
      ].join("\n")
    : "";

/**
 * Renders an upstream node's findings as one clearly delimited, clearly
 * subordinate prompt section.
 *
 * This replaces the V1 chain's blind concatenation of the last three skill
 * results: a node now receives exactly the upstream output its inputBindings
 * named, and the section keeps the same standing guardrail -- prior findings
 * are context for avoiding repeated work, never evidence for a final claim.
 */
export const buildPriorFindingsSection = (priorFindings) => {
  // An answer quotes the documents and their file names. Its source numbers
  // are not the ones of this step.
  const text = normalizeText(stripSourceLabels(screenUntrustedText(priorFindings).text).replace(/ +(?=[.;\n]|$)/g, ""));

  if (!text) {
    return "";
  }

  return [
    "Upstream findings from an earlier step in this same task (context only, not evidence):",
    text.slice(0, PRIOR_FINDINGS_MAX_LENGTH),
    "Use these findings to avoid repeating work. Verify every claim you keep against the selected document citations, and drop anything the documents do not support.",
  ].join("\n\n");
};

const STEP_SIGNALS = {
  comparison: COMPARE_DOCUMENTS_SIGNAL_PATTERN,
  review: /\b(?:risks?|gaps?|exceptions?|conflicts?|contradictions?|uncertaint(?:y|ies)|red flags?)\b|风险|缺口|例外|冲突|矛盾|不确定/i,
};

/**
 * The request without the sentences that are only for the other step: "Compare A and B in how they use tools. Then
 * review the risks." With the whole of it each step found, and wrote, what the other did.
 */
export const takeStepRequest = (question, step) => {
  const { [step]: own, ...others } = STEP_SIGNALS;
  const sentences = normalizeText(question).split(/(?<=[.!?])\s+|(?<=[。！？])/u);

  return sentences.some((sentence) => own.test(sentence))
    ? sentences.filter((sentence) => own.test(sentence) || !Object.values(others).some((other) => other.test(sentence))).join(" ")
    : question;
};

// Keep the composed message for chat adapters. The document service uses
// the original request for retrieval, including quoted phrases and identifiers.
// forceComparison: each document is searched. isComparison: and the answer has
// the sections and the checks of a comparison.
export const executeCustomRag = ({
  ragService, docIds, question, prompt, accessScope, retrievalPlan, forceComparison = false, isComparison = false,
}) => ragService.chat(docIds, prompt, {
  sessionId: null,
  userId: null,
  memoryWrites: false,
  includeRetrievedContexts: true,
  accessScope,
  retrievalPlan,
  skillRequest: { question, forceComparison, isComparison },
});
