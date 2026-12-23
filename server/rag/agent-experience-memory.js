import { createHash } from "node:crypto";
import {
  getAgentExperienceMemoryConfigStatus,
  isAgentExperienceMemoryEnabled,
} from "./config.js";
import {
  deleteLongMemory,
  listLongMemories,
  rememberLongMemory,
} from "./long-memory.js";
import { serializeError } from "../lib/error-text.js";
import { AGENT_INTENT_IDS } from "./agent-intent-planner.js";
import { SKILL_CHAIN_MODE } from "./agent-planner.js";
import { CUSTOM_SKILL_IDS } from "./skills/registry.js";
import { extractMeaningfulTokens, normalizeWhitespace } from "./text-utils.js";

export const AGENT_EXPERIENCE_MEMORY_CATEGORY = "agent_experience";

const DEFAULT_LIST_LIMIT = 50;
const MAX_PLANNING_HINTS = 6;
const MAX_STORED_EXPERIENCE_MEMORIES_PER_SCOPE = 40;
const RETENTION_SCAN_LIMIT = 500;
const RETENTION_MAX_PASSES = 10;
const MIN_CONFIDENCE = 0.45;
const MAX_EXPERIENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const HINT_TEXT = new Map([
  ["successful_plan", "Consider this previously successful read-only plan if the current request warrants it."],
  ["resolved_gap", "Use focused follow-up retrieval for missing citation support."],
  ["negative_feedback", "This path received negative feedback. Recheck individual claims before answering."],
]);
const KNOWN_INTENTS = new Set(Object.values(AGENT_INTENT_IDS));
const KNOWN_SKILLS = new Set(Object.values(CUSTOM_SKILL_IDS));
const HINT_ACTIONS = new Set(["claim_support_check", "gap_analysis", "follow_up_retrieval"]);
const NEGATIVE_FEEDBACK_TYPES = new Set([
  "citation_error",
  "hallucination",
  "incomplete",
]);
const WRITE_STATUSES = Object.freeze({
  error: "error",
  skipped: "skipped",
  stored: "stored",
});
export const AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS = Object.freeze({
  approvalPending: "approval_pending",
  clarificationPending: "clarification_pending",
  disabled: "disabled",
  feedbackNotNegative: "feedback_not_negative",
  missingQuestion: "missing_question",
  missingUser: "missing_user",
  noEvidence: "no_evidence",
  noRecords: "no_records",
  responseError: "response_error",
  unverifiedOutcome: "unverified_outcome",
  storeRejected: "store_rejected",
});

let configuredAgentExperienceMemoryStore = null;

const createExperienceMemoryContext = ({
  enabled = false,
  error = null,
  hitCount = null,
  memories = [],
  memoryApplied = false,
  plannerBlock = "",
  planningHints = [],
  reason = null,
  status = "disabled",
} = {}) => ({
  enabled,
  error,
  hitCount: Number.isFinite(Number(hitCount))
    ? Number(hitCount)
    : planningHints.length,
  memories,
  memoryApplied,
  plannerBlock,
  planningHints,
  reason,
  status,
});

export const createAgentExperienceMemoryUnavailableContext = ({
  error = null,
  reason = null,
  status = "disabled",
} = {}) => {
  const configStatus = getAgentExperienceMemoryConfigStatus();

  return createExperienceMemoryContext({
    enabled: Boolean(configStatus.enabled),
    error,
    reason: reason ?? configStatus.reason,
    status,
  });
};

const sanitizePlanningHint = (hint = {}) => ({
  confidence: hint.confidence,
  gapTypes: hint.gapTypes ?? [],
  intentId: hint.intentId ?? "",
  memoryId: hint.memoryId ?? "",
  mode: hint.mode ?? "",
  retrievalProfile: hint.retrievalProfile ?? "",
  score: hint.score,
  skillChain: hint.skillChain ?? [],
  suggestedActions: hint.suggestedActions ?? [],
  type: hint.type ?? "",
});

const sanitizeStoredRecord = (record = {}) => ({
  confidence: record.confidence,
  gapTypes: record.gapTypes ?? [],
  intentId: record.intentId ?? "",
  memoryId: record.memoryId ?? "",
  mode: record.mode ?? "",
  retrievalProfile: record.retrievalProfile ?? "",
  skillChain: record.skillChain ?? [],
  suggestedActions: record.suggestedActions ?? [],
  type: record.type ?? "",
});

const createWriteResult = ({
  enabled = false,
  error = null,
  prunedCount = 0,
  recordCount = 0,
  records = [],
  skippedReason = null,
  status = WRITE_STATUSES.skipped,
  storedCount = 0,
  storedRecords = [],
  writeAttempted = false,
} = {}) => {
  const normalizedStoredRecords = toArray(storedRecords).map(
    normalizeExperienceRecord
  );
  const normalizedRecords = toArray(records);
  const safeRecordCount = Number.isFinite(Number(recordCount))
    ? Number(recordCount)
    : normalizedRecords.length;
  const safeStoredCount = Number.isFinite(Number(storedCount))
    ? Number(storedCount)
    : normalizedStoredRecords.length;

  const result = {
    enabled: Boolean(enabled),
    error,
    prunedCount: Math.max(0, Number(prunedCount) || 0),
    recordCount: safeRecordCount,
    records: normalizedRecords,
    skippedReason,
    status,
    storedCount: safeStoredCount,
    storedRecords: normalizedStoredRecords,
    writeAttempted: Boolean(writeAttempted),
  };

  return {
    ...result,
    observability: buildAgentExperienceMemoryWriteObservability(result),
  };
};

export const buildAgentExperienceMemoryWriteObservability = (result = {}) => {
  const safeResult = result ?? {};
  const storedRecords = toArray(safeResult.storedRecords).map(sanitizeStoredRecord);
  const recordTypes = [
    ...new Set(
      [
        ...toArray(safeResult.records).map((record) => record.type),
        ...storedRecords.map((record) => record.type),
      ]
        .map(normalizeText)
        .filter(Boolean)
    ),
  ];
  const skippedReason =
    safeResult.skippedReason ??
    (safeResult.writeAttempted ? null : "not_attempted");

  return {
    enabled: Boolean(safeResult.enabled),
    error: safeResult.error ?? null,
    prunedCount: Math.max(0, Number(safeResult.prunedCount) || 0),
    recordCount: Number.isFinite(Number(safeResult.recordCount))
      ? Number(safeResult.recordCount)
      : toArray(safeResult.records).length,
    recordTypes,
    skippedReason,
    status: safeResult.status ?? WRITE_STATUSES.skipped,
    storedCount: Number.isFinite(Number(safeResult.storedCount))
      ? Number(safeResult.storedCount)
      : storedRecords.length,
    storedRecords,
    writeAttempted: Boolean(safeResult.writeAttempted),
  };
};

export const buildAgentExperienceMemoryObservability = (context = {}) => {
  const safeContext = context ?? {};
  const sanitizedHints = toArray(safeContext.planningHints).map(
    sanitizePlanningHint
  );
  const write = buildAgentExperienceMemoryWriteObservability(safeContext.write);

  return {
    applied: Boolean(safeContext.memoryApplied),
    enabled: Boolean(safeContext.enabled),
    error: safeContext.error ?? null,
    hintCount: sanitizedHints.length,
    hints: sanitizedHints,
    hitCount: Number.isFinite(Number(safeContext.hitCount))
      ? Number(safeContext.hitCount)
      : sanitizedHints.length,
    planningHints: sanitizedHints,
    reason: safeContext.reason ?? null,
    status: safeContext.status ?? (safeContext.enabled ? "ready" : "disabled"),
    storedCount: write.storedCount,
    write,
    writeAttempted: write.writeAttempted,
    writeSkippedReason: write.skippedReason,
  };
};

export const createAgentExperienceMemoryWriteErrorResult = (error) =>
  createWriteResult({
    enabled: getAgentExperienceMemoryConfigStatus().enabled,
    error: serializeError(error, "write_failed"),
    status: WRITE_STATUSES.error,
    writeAttempted: true,
  });

const normalizeText = (value = "") =>
  normalizeWhitespace(String(value ?? "")).replace(/\s+/g, " ").trim();

const toArray = (value) => (Array.isArray(value) ? value : []);

const parseJsonRecord = (value, fallback = {}) => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }

  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(value);

    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : fallback;
  } catch {
    return fallback;
  }
};

const getScopedUserId = ({ accessScope = {}, userId } = {}) =>
  normalizeText(accessScope.userId) || normalizeText(userId);

const getScopedWorkspaceId = ({ accessScope = {}, workspaceId } = {}) =>
  normalizeText(accessScope.workspaceId) || normalizeText(workspaceId);

const getSkillIds = (skills = []) =>
  toArray(skills)
    .map((skill) => normalizeText(skill?.skillId ?? skill?.id))
    .filter(Boolean);

const getAgentModeIntentId = ({ agentMode, skillChain = [] } = {}) => {
  const chainIds = getSkillIds(skillChain);

  if (
    agentMode === SKILL_CHAIN_MODE &&
    chainIds[0] === CUSTOM_SKILL_IDS.summarizeContract &&
    chainIds[1] === CUSTOM_SKILL_IDS.riskReview
  ) {
    return AGENT_INTENT_IDS.contractReviewChain;
  }

  if (
    agentMode === SKILL_CHAIN_MODE &&
    chainIds[0] === CUSTOM_SKILL_IDS.compareDocuments &&
    chainIds[1] === CUSTOM_SKILL_IDS.riskReview
  ) {
    return AGENT_INTENT_IDS.compareRiskChain;
  }

  if (
    agentMode === SKILL_CHAIN_MODE &&
    chainIds[0] === CUSTOM_SKILL_IDS.extractTimeline &&
    chainIds[1] === CUSTOM_SKILL_IDS.compareDocuments
  ) {
    return AGENT_INTENT_IDS.projectChangeChain;
  }

  if (Object.values(AGENT_INTENT_IDS).includes(agentMode)) {
    return agentMode;
  }

  return "";
};

// The tokenizer gives one token per Han character, so two unrelated Chinese
// questions share two terms as soon as both say 这份. Overlapping pairs of
// characters stand for words here.
const getQuestionTerms = (question = "") =>
  (question.match(/\p{Script=Han}+|\P{Script=Han}+/gu) ?? []).flatMap((run) => {
    const pairs = [...run.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(([, pair]) => pair);
    return pairs.length > 0 ? pairs : extractMeaningfulTokens(run);
  });

const getQuestionSignatureTerms = (question) => getQuestionTerms(question).slice(0, 10);

// Keys also serve as ids in the memory store. Do not expose question terms
// through them, or merge workspaces whose ids differ only in case.
const getHintKey = ({ intentId, question, type, workspaceId }) =>
  "agent_experience:" + createHash("sha256")
    .update(JSON.stringify([workspaceId, type, intentId, getQuestionSignatureTerms(question)]))
    .digest("hex");

// The planner only gets fixed instructions. In particular, neither a stored
// text field, a previous question, nor the user's feedback note is a prompt.
const buildPlanningHintText = ({ type }) =>
  HINT_TEXT.get(type) + " Planning hint only. Never use this memory as document evidence.";

const normalizeExperienceRecord = (record = {}) => {
  const value = parseJsonRecord(record.memoryValue ?? record.value);
  const intentId = normalizeText(value.intentId ?? record.intentId);
  const mode = normalizeText(value.mode ?? record.mode);
  const confidence = Number(record.confidence ?? value.confidence ?? 1);

  return {
    memoryId: normalizeText(record.memoryId ?? record.id),
    userId: normalizeText(record.userId),
    workspaceId: normalizeText(value.workspaceId ?? record.workspaceId),
    type: normalizeText(value.type ?? record.type),
    intentId: KNOWN_INTENTS.has(intentId) ? intentId : "",
    mode: mode === SKILL_CHAIN_MODE || KNOWN_INTENTS.has(mode) ? mode : "",
    skillChain: getSkillIds(value.skillChain ?? record.skillChain)
      .filter((skillId) => KNOWN_SKILLS.has(skillId)).map((skillId) => ({ skillId })),
    suggestedActions: toArray(value.suggestedActions ?? record.suggestedActions)
      .map(normalizeText)
      .filter((action) => HINT_ACTIONS.has(action)),
    retrievalProfile: normalizeText(value.retrievalProfile ?? record.retrievalProfile),
    gapTypes: toArray(value.gapTypes ?? record.gapTypes)
      .map(normalizeText)
      .filter(Boolean),
    signatureTerms: toArray(value.signatureTerms ?? record.signatureTerms)
      .map(normalizeText)
      .filter(Boolean),
    text: normalizeText(record.text ?? value.text),
    source: normalizeText(record.source ?? value.source),
    confidence: Number.isFinite(confidence) ? confidence : 0,
    observedAt: value.observedAt ?? record.observedAt ?? record.updatedAt ?? record.createdAt,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
  };
};

// Experience lives in long-term memory, so LONG_MEMORY_SCOPE=workspace stores
// and reads it in one workspace (rag/long-memory.js): each call hands long
// memory the user and workspace this module resolved from the caller's scope
// (getScopedUserId / getScopedWorkspaceId), and long memory derives the row's
// workspace from them the way it does for every caller. Under the default
// `user` scope the scope is ignored and the calls are those of before. The
// workspace filter on the record values below stays either way.
const toExperienceAccessScope = ({ userId, workspaceId } = {}) => ({
  userId: normalizeText(userId),
  workspaceId: normalizeText(workspaceId),
});

const createLongMemoryBackedAgentExperienceStore = () => ({
  async list({ userId, workspaceId, limit = DEFAULT_LIST_LIMIT } = {}) {
    if (!isAgentExperienceMemoryEnabled() || !normalizeText(userId)) {
      return [];
    }

    return listLongMemories({
      accessScope: toExperienceAccessScope({ userId, workspaceId }),
      categories: [AGENT_EXPERIENCE_MEMORY_CATEGORY],
      limit,
      userId,
    });
  },

  async remember(record = {}) {
    if (!isAgentExperienceMemoryEnabled() || !normalizeText(record.userId)) {
      return null;
    }

    const value = {
      gapTypes: record.gapTypes ?? [],
      intentId: record.intentId ?? "",
      mode: record.mode ?? "",
      observedAt: new Date().toISOString(),
      retrievalProfile: record.retrievalProfile ?? "",
      signatureTerms: record.signatureTerms ?? [],
      skillChain: record.skillChain ?? [],
      suggestedActions: record.suggestedActions ?? [],
      type: record.type ?? "planning_hint",
      workspaceId: record.workspaceId ?? "",
    };

    return rememberLongMemory({
      accessScope: toExperienceAccessScope(record),
      category: AGENT_EXPERIENCE_MEMORY_CATEGORY,
      confidence: record.confidence ?? 1,
      memoryKey: record.memoryKey,
      memoryValue: JSON.stringify(value),
      source: "agent_experience",
      text: record.text,
      userId: record.userId,
    });
  },

  async delete({ memoryId, userId, workspaceId } = {}) {
    if (
      !isAgentExperienceMemoryEnabled() ||
      !normalizeText(userId) ||
      !normalizeText(memoryId)
    ) {
      return null;
    }

    return deleteLongMemory({
      accessScope: toExperienceAccessScope({ userId, workspaceId }),
      memoryId,
      userId,
    });
  },
});

export const createInMemoryAgentExperienceStore = ({
  now = () => new Date().toISOString(),
} = {}) => {
  const records = [];

  return {
    async list({ userId, workspaceId = "", limit = DEFAULT_LIST_LIMIT } = {}) {
      const normalizedUserId = normalizeText(userId);
      const normalizedWorkspaceId = normalizeText(workspaceId);

      return records
        .filter(
          (record) =>
            record.userId === normalizedUserId &&
            record.workspaceId === normalizedWorkspaceId
        )
        .sort((left, right) =>
          String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
        )
        .slice(0, Math.max(1, Math.min(DEFAULT_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT)));
    },

    async remember(record = {}) {
      const normalizedUserId = normalizeText(record.userId);
      const normalizedText = normalizeText(record.text);

      if (!normalizedUserId || !normalizedText) {
        return null;
      }

      const timestamp = now();
      const normalizedRecord = normalizeExperienceRecord({
        ...record,
        confidence: record.confidence ?? 1,
        memoryId: record.memoryId ?? record.memoryKey,
        source: record.source ?? "agent_experience",
        text: normalizedText,
        updatedAt: timestamp,
      });
      const existingIndex = records.findIndex(
        (entry) =>
          entry.userId === normalizedRecord.userId &&
          entry.workspaceId === normalizedRecord.workspaceId &&
          entry.memoryId === normalizedRecord.memoryId
      );
      const storedRecord = {
        ...normalizedRecord,
        createdAt: existingIndex === -1
          ? timestamp
          : records[existingIndex].createdAt,
        updatedAt: timestamp,
      };

      if (existingIndex === -1) {
        records.push(storedRecord);
      } else {
        records[existingIndex] = storedRecord;
      }

      return storedRecord;
    },

    async delete({ memoryId, userId, workspaceId } = {}) {
      const normalizedUserId = normalizeText(userId);
      const normalizedMemoryId = normalizeText(memoryId);
      const index = records.findIndex(
        (record) =>
          record.userId === normalizedUserId &&
          record.workspaceId === normalizeText(workspaceId) &&
          record.memoryId === normalizedMemoryId
      );

      if (index === -1) {
        return null;
      }

      const [deleted] = records.splice(index, 1);
      return deleted;
    },

    snapshot() {
      return [...records];
    },
  };
};

const getAgentExperienceMemoryStore = () =>
  configuredAgentExperienceMemoryStore ??
  createLongMemoryBackedAgentExperienceStore();

export const configureAgentExperienceMemoryStore = (store) => {
  configuredAgentExperienceMemoryStore = store ?? null;
};

export const resetAgentExperienceMemoryStore = () => {
  configuredAgentExperienceMemoryStore = null;
};

const recordAgentExperience = async (record = {}) => {
  const store = getAgentExperienceMemoryStore();

  if (!store.remember) return null;
  // Feedback may carry client-supplied skill labels. Persist only known ids.
  const { mode, skillChain } = normalizeExperienceRecord(record);
  return store.remember({ ...record, mode, skillChain });
};

const hasPendingApprovalGate = (body = {}) => {
  const approvalGates = [
    ...toArray(body.approvalGates),
    ...toArray(body.clarification?.detail?.approvalGates),
  ];

  return approvalGates.some((gate) => gate?.status === "pending");
};

const getWorkingMemory = (body = {}, agentObservability = {}) =>
  body.agentWorkingMemory ?? agentObservability.workingMemory ?? {};

const hasEvidenceSupport = (body = {}, agentObservability = {}) => {
  if (
    [
      body.ragSources,
      body.citations,
      body.sources,
    ].some((sources) => toArray(sources).length > 0)
  ) {
    return true;
  }

  if (
    [...toArray(agentObservability.runs), ...toArray(agentObservability.skills)]
      .some((entry) => Number(entry?.citationCount ?? 0) > 0)
  ) {
    return true;
  }

  const workingMemory = getWorkingMemory(body, agentObservability);

  return (
    toArray(workingMemory.supportedClaims).length > 0 ||
    toArray(workingMemory.resolvedGaps).length > 0
  );
};

const buildRunWritePolicy = (input = {}) => {
  const configStatus = getAgentExperienceMemoryConfigStatus();
  const response = input.response ?? {};
  const body = response.body ?? {};
  const agentObservability = body.agentObservability ?? {};
  const effectiveUserId = getScopedUserId(input);

  if (!configStatus.enabled) {
    return {
      allowed: false,
      enabled: false,
      reason: configStatus.reason ?? AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.disabled,
      records: [],
    };
  }

  if (!effectiveUserId) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.missingUser,
      records: [],
    };
  }

  if (response.status >= 400) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.responseError,
      records: [],
    };
  }

  if (hasPendingApprovalGate(body)) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.approvalPending,
      records: [],
    };
  }

  if (body.clarification?.needed) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.clarificationPending,
      records: [],
    };
  }

  const records = buildPositiveRunRecords(input);

  if (records.length === 0) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.noRecords,
      records,
    };
  }

  const memory = getWorkingMemory(body, agentObservability);
  if (
    body.ragAbstained || body.answerTruncated ||
    toArray(memory.unsupportedClaims).length || toArray(memory.unresolvedGaps).length ||
    toArray(agentObservability.executionGraph?.nodeRuns).some((node) => node?.status === "failed")
  ) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.unverifiedOutcome,
      records: [],
    };
  }

  if (!hasEvidenceSupport(body, agentObservability)) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.noEvidence,
      records,
    };
  }

  return {
    allowed: true,
    enabled: true,
    reason: null,
    records,
  };
};

const pruneExperienceMemoryScope = async ({
  userId,
  workspaceId,
  limit = MAX_STORED_EXPERIENCE_MEMORIES_PER_SCOPE,
} = {}) => {
  const store = getAgentExperienceMemoryStore();

  if (!store.list || !store.delete || !normalizeText(userId)) {
    return 0;
  }

  let prunedCount = 0;
  const normalizedLimit = Math.max(
    1,
    Number(limit) || MAX_STORED_EXPERIENCE_MEMORIES_PER_SCOPE
  );
  const scanLimit = Math.max(normalizedLimit + 1, RETENTION_SCAN_LIMIT);

  for (let pass = 0; pass < RETENTION_MAX_PASSES; pass += 1) {
    const records = (await store.list({
      limit: scanLimit,
      userId,
      workspaceId,
    }))
      .map(normalizeExperienceRecord)
      .filter(
        (record) =>
          record.userId === userId && record.workspaceId === normalizeText(workspaceId)
      )
      .sort((left, right) =>
        String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
      );
    const extras = records.slice(normalizedLimit);

    if (extras.length === 0) {
      break;
    }

    for (const record of extras) {
      if (!record.memoryId) {
        continue;
      }

      const deleted = await store.delete({
        memoryId: record.memoryId,
        userId,
        // The scope's workspace, so a workspace-scoped long memory
        // (LONG_MEMORY_SCOPE=workspace) prunes the row it listed.
        workspaceId,
      });

      if (deleted) {
        prunedCount += 1;
      }
    }
  }

  return prunedCount;
};

const buildPositiveRunRecords = ({
  accessScope = {},
  question,
  response = {},
  userId,
} = {}) => {
  const body = response.body ?? {};
  const agentObservability = body.agentObservability ?? {};
  const effectiveUserId = getScopedUserId({
    accessScope,
    userId,
  });
  const workspaceId = getScopedWorkspaceId({
    accessScope,
  });
  const agentMode = normalizeText(body.agentMode);
  const skillChain = toArray(agentObservability.skillChain);
  const intentId = getAgentModeIntentId({
    agentMode,
    skillChain,
  });
  const records = [];

  if (!effectiveUserId || response.status >= 400 || body.clarification?.needed) {
    return [];
  }

  if (agentMode === SKILL_CHAIN_MODE && intentId) {
    const type = "successful_plan";
    const text = buildPlanningHintText({ type });

    records.push({
      confidence: 0.78,
      intentId,
      memoryKey: getHintKey({
        intentId,
        question,
        type,
        workspaceId,
      }),
      mode: agentMode,
      question,
      signatureTerms: getQuestionSignatureTerms(question),
      skillChain,
      text,
      type,
      userId: effectiveUserId,
      workspaceId,
    });
  }

  const resolvedGaps = toArray(
    body.agentWorkingMemory?.resolvedGaps ??
      agentObservability.workingMemory?.resolvedGaps
  );

  if (resolvedGaps.length > 0) {
    const gapTypes = [
      ...new Set(resolvedGaps.map((gap) => normalizeText(gap.type)).filter(Boolean)),
    ];
    const type = "resolved_gap";
    const text = buildPlanningHintText({ type });

    records.push({
      confidence: 0.68,
      gapTypes,
      intentId,
      memoryKey: getHintKey({
        intentId: intentId || "resolved_gap",
        question,
        type,
        workspaceId,
      }),
      mode: agentMode,
      question,
      retrievalProfile: "focused_follow_up",
      signatureTerms: getQuestionSignatureTerms(question),
      skillChain,
      suggestedActions: ["follow_up_retrieval", "claim_support_check"],
      text,
      type,
      userId: effectiveUserId,
      workspaceId,
    });
  }

  return records;
};

export const recordAgentExperienceFromRun = async (input = {}) => {
  const policy = buildRunWritePolicy(input);

  if (!policy.allowed) {
    return createWriteResult({
      enabled: policy.enabled,
      recordCount: policy.records.length,
      records: policy.records,
      skippedReason: policy.reason,
      status: WRITE_STATUSES.skipped,
      writeAttempted: false,
    });
  }

  const records = policy.records;
  const storedRecords = [];

  for (const record of records) {
    const storedRecord = await recordAgentExperience(record);

    if (storedRecord) {
      storedRecords.push(normalizeExperienceRecord(storedRecord));
    }
  }

  const workspaceId = getScopedWorkspaceId(input);
  const userId = getScopedUserId(input);
  const prunedCount =
    storedRecords.length > 0
      ? await pruneExperienceMemoryScope({
          userId,
          workspaceId,
        })
      : 0;

  return createWriteResult({
    enabled: true,
    prunedCount,
    recordCount: records.length,
    records,
    skippedReason:
      storedRecords.length > 0
        ? null
        : AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.storeRejected,
    status:
      storedRecords.length > 0
        ? WRITE_STATUSES.stored
        : WRITE_STATUSES.skipped,
    storedCount: storedRecords.length,
    storedRecords,
    writeAttempted: true,
  });
};

const buildNegativeFeedbackRecord = ({ feedback } = {}) => {
  const feedbackType = normalizeText(feedback?.feedbackType);

  if (!NEGATIVE_FEEDBACK_TYPES.has(feedbackType)) {
    return null;
  }

  const userId = normalizeText(feedback.userId);
  const workspaceId = normalizeText(feedback.workspaceId);

  if (!userId) {
    return null;
  }

  const agentObservability = feedback.agentObservability ?? {};
  const skillChain = toArray(agentObservability.skillChain);
  const agentMode = normalizeText(feedback.agentMode || agentObservability.agentMode);
  const intentId = getAgentModeIntentId({
    agentMode,
    skillChain,
  });
  const claimChecks = toArray(feedback.claimChecks);
  const gapTypes = [
    ...new Set(
      claimChecks
        .flatMap((check) => toArray(check.claims))
        .filter((claim) => claim && claim.supported === false)
        .map(() => "unsupported_claim")
    ),
  ];
  const type = "negative_feedback";
  const text = buildPlanningHintText({ type });
  return {
    confidence: 0.6,
    gapTypes,
    intentId,
    memoryKey: getHintKey({
      intentId: intentId || "negative_feedback",
      question: feedback.question,
      type,
      workspaceId,
    }),
    mode: agentMode,
    question: feedback.question,
    retrievalProfile: "strict_claim_support",
    signatureTerms: getQuestionSignatureTerms(feedback.question),
    skillChain,
    suggestedActions: ["claim_support_check", "gap_analysis"],
    text,
    type,
    userId,
    workspaceId,
  };
};

const buildFeedbackWritePolicy = ({ feedback } = {}) => {
  const configStatus = getAgentExperienceMemoryConfigStatus();
  const feedbackType = normalizeText(feedback?.feedbackType);
  const userId = normalizeText(feedback?.userId);
  const question = normalizeText(feedback?.question);

  if (!configStatus.enabled) {
    return {
      allowed: false,
      enabled: false,
      reason: configStatus.reason ?? AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.disabled,
      records: [],
    };
  }

  if (!NEGATIVE_FEEDBACK_TYPES.has(feedbackType)) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.feedbackNotNegative,
      records: [],
    };
  }

  if (!userId) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.missingUser,
      records: [],
    };
  }

  if (!question) {
    return {
      allowed: false,
      enabled: true,
      reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.missingQuestion,
      records: [],
    };
  }

  const record = buildNegativeFeedbackRecord({ feedback });

  return record
    ? {
        allowed: true,
        enabled: true,
        reason: null,
        records: [record],
      }
    : {
        allowed: false,
        enabled: true,
        reason: AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.noRecords,
        records: [],
      };
};

export const recordAgentExperienceFromFeedback = async ({ feedback } = {}) => {
  const policy = buildFeedbackWritePolicy({ feedback });

  if (!policy.allowed) {
    return createWriteResult({
      enabled: policy.enabled,
      recordCount: policy.records.length,
      records: policy.records,
      skippedReason: policy.reason,
      status: WRITE_STATUSES.skipped,
      writeAttempted: false,
    });
  }

  const storedRecords = [];

  for (const record of policy.records) {
    const storedRecord = await recordAgentExperience(record);

    if (storedRecord) {
      storedRecords.push(normalizeExperienceRecord(storedRecord));
    }
  }

  const prunedCount =
    storedRecords.length > 0
      ? await pruneExperienceMemoryScope({
          userId: normalizeText(feedback.userId),
          workspaceId: normalizeText(feedback.workspaceId),
        })
      : 0;

  return createWriteResult({
    enabled: true,
    prunedCount,
    recordCount: policy.records.length,
    records: policy.records,
    skippedReason:
      storedRecords.length > 0
        ? null
        : AGENT_EXPERIENCE_MEMORY_WRITE_SKIP_REASONS.storeRejected,
    status:
      storedRecords.length > 0
        ? WRITE_STATUSES.stored
        : WRITE_STATUSES.skipped,
    storedCount: storedRecords.length,
    storedRecords,
    writeAttempted: true,
  });
};

const scoreExperience = (experience, queryTerms, now) => {
  const observed = typeof experience.observedAt === "number"
    ? experience.observedAt : Date.parse(experience.observedAt);
  const age = now - observed;
  if (!Number.isFinite(age) || age < 0 || age >= MAX_EXPERIENCE_AGE_MS ||
      experience.confidence < MIN_CONFIDENCE || experience.confidence > 1 ||
      experience.source !== "agent_experience" || !HINT_TEXT.has(experience.type)) return 0;

  // Only request signatures count. Template words like "evidence" used to
  // match every record, and confidence alone gave unrelated rows a hit.
  const terms = new Set(experience.signatureTerms);
  const overlap = [...terms].filter((term) => queryTerms.has(term)).length;
  if (!overlap || overlap < Math.max(Math.min(2, terms.size), terms.size / 2)) return 0;
  return overlap + experience.confidence * (1 - age / MAX_EXPERIENCE_AGE_MS);
};

const rankExperience = (records, queryTerms, now) => {
  const candidates = records.map((experience) => ({
    ...experience,
    score: scoreExperience(experience, queryTerms, now),
  })).filter((item) => item.score > 0).sort((a, b) => b.score - a.score);

  // Apply feedback before top-K. A high-scoring prior success must not crowd
  // its correction out. One hint per type and intent prevents score stacking.
  const corrections = candidates.filter((item) => item.type === "negative_feedback");
  const disputed = new Set(corrections.map((item) => item.intentId).filter(Boolean));
  // A feedback payload may have no skill chain. Suppress only the exact
  // signature in that case, so a vague correction cannot veto all plans.
  const disputedSignatures = new Set(corrections.filter((item) => !item.intentId)
    .map((item) => JSON.stringify(item.signatureTerms)));
  const seen = new Set();
  return candidates.filter((item) => {
    if (item.type === "successful_plan" && (
      disputed.has(item.intentId) || disputedSignatures.has(JSON.stringify(item.signatureTerms))
    )) return false;
    const key = JSON.stringify([item.type, item.intentId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_PLANNING_HINTS).map((item) => ({
    ...item,
    score: Number(item.score.toFixed(4)),
    text: buildPlanningHintText(item),
  }));
};

const buildPlannerBlock = (planningHints = []) => {
  if (planningHints.length === 0) {
    return "";
  }

  return [
    "Agent experience memory (planning hints only; never use as document evidence):",
    ...planningHints.map((hint) => `- ${hint.text}`),
  ].join("\n");
};

export const getAgentExperienceMemoryContext = async ({
  accessScope = {},
  docIds = [],
  question,
  userId,
} = {}) => {
  const configStatus = getAgentExperienceMemoryConfigStatus();

  if (!configStatus.enabled) {
    return createExperienceMemoryContext({
      enabled: false,
      reason: configStatus.reason,
      status: "disabled",
    });
  }

  const effectiveUserId = getScopedUserId({
    accessScope,
    userId,
  });
  const workspaceId = getScopedWorkspaceId({
    accessScope,
  });

  if (!effectiveUserId) {
    return createExperienceMemoryContext({
      enabled: true,
      reason: "missing_user",
      status: "skipped",
    });
  }

  const store = getAgentExperienceMemoryStore();
  const records = store.list
    ? await store.list({
        docIds,
        limit: DEFAULT_LIST_LIMIT,
        question,
        userId: effectiveUserId,
        workspaceId,
      })
    : [];
  const queryTerms = new Set(getQuestionTerms(question));
  const scoped = records.map(normalizeExperienceRecord)
    .filter((item) => item.userId === effectiveUserId && item.workspaceId === workspaceId);
  const ranked = rankExperience(scoped, queryTerms, Date.now());

  const planningHints = ranked.map((experience) => ({
    confidence: experience.confidence,
    gapTypes: experience.gapTypes,
    intentId: experience.intentId,
    memoryId: experience.memoryId,
    mode: experience.mode,
    retrievalProfile: experience.retrievalProfile,
    score: experience.score,
    skillChain: experience.skillChain,
    suggestedActions: experience.suggestedActions,
    text: experience.text,
    type: experience.type,
  }));

  return createExperienceMemoryContext({
    enabled: true,
    hitCount: ranked.length,
    memories: ranked,
    memoryApplied: ranked.length > 0,
    plannerBlock: buildPlannerBlock(ranked),
    planningHints,
    reason: ranked.length > 0 ? "matched_planning_hints" : "no_matching_hints",
    status: "ready",
  });
};
