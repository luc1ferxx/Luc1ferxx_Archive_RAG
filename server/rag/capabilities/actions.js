import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";

import {
  createTaskService,
  TASK_STATUSES,
} from "../tasks.js";
import {
  BUILT_IN_CAPABILITY_VERSION,
  CAPABILITY_IDS,
  normalizeText,
  normalizeTextList,
  toArray,
} from "./shared.js";
import { ARTIFACT_TYPES } from "../workspace-artifacts/index.js";
import { persistCapabilityArtifact } from "./artifacts.js";
import { validateExternalUrl } from "../safe-url-fetch.js";

const CJK_PATTERN = /[\u3400-\u9fff]/;
const SUMMARY_GENERATION_TIMEOUT_MS = 90_000;

export const ACTION_TASK_TYPE = "agent_action";

const normalizeRecord = (value, fallback = {}) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value
    : fallback;

const normalizeActionId = (value, fallback) =>
  normalizeText(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || fallback;

const slugify = (value, fallback = "artifact") =>
  normalizeText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || fallback;

const compactDocument = (document = {}) => ({
  docId: normalizeText(document.docId),
  fileName: normalizeText(document.fileName),
  tags: normalizeTextList(document.profile?.tags ?? document.tags),
});

const buildActionTaskId = ({ action, taskId }) =>
  normalizeText(taskId) ||
  `${ACTION_TASK_TYPE}:${normalizeActionId(action, "action")}:${randomUUID()}`;

export const createActionTaskService = ({
  taskService = createTaskService(),
} = {}) => ({
  async getActionTask({ accessScope, taskId }) {
    return taskService.getTask?.({ accessScope, taskId });
  },
  async createActionTask({
    accessScope = {},
    action = "",
    input = {},
    label = "",
    result = {},
    status = TASK_STATUSES.completed,
    subject = null,
    summary = "",
    taskId = "",
  } = {}) {
    return taskService.upsertTask({
      accessScope,
      task: {
        action: normalizeText(action),
        id: buildActionTaskId({
          action,
          taskId,
        }),
        input: normalizeRecord(input),
        label: normalizeText(label) || normalizeText(action),
        result: normalizeRecord(result),
        status,
        subject: normalizeRecord(subject, null),
        summary: normalizeText(summary),
        type: ACTION_TASK_TYPE,
      },
    });
  },
});

export const createInMemoryActionTaskService = (options = {}) =>
  createActionTaskService({
    taskService: createTaskService(),
    ...options,
  });

const persistActionTask = async ({
  accessScope,
  action,
  actionTaskService,
  input,
  label,
  result,
  status,
  subject,
  summary,
  taskId = "",
} = {}) => {
  if (!actionTaskService?.createActionTask) {
    throw new Error("Action task service is required for action capabilities.");
  }

  return actionTaskService.createActionTask({
    accessScope,
    action,
    input,
    label,
    result,
    status,
    subject,
    summary,
    taskId: taskId || input.taskId,
  });
};

// Names the task by its label (the title): this sentence ends the answer after
// an approval, and there the id is an idempotency key of up to 180 characters.
// The action Skill's titles already end their sentence (normalizeSentence): no second period.
const buildTaskText = ({ action, label, language = "en", task } = {}) => {
  const name = task?.label || task?.id || "unknown";
  const punctuation = /[.!?。！？]$/.test(name) ? "" : language === "zh" ? "。" : ".";

  if (language === "zh") {
    return `已记录${label || action}：${name}${punctuation}`;
  }

  return `${label || action} recorded: ${name}${punctuation}`;
};

const detectLanguage = (text) => (CJK_PATTERN.test(String(text ?? "")) ? "zh" : "en");

const createActionError = (message, status = 400, code = "ACTION_CAPABILITY_ERROR") => {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.expose = true;
  return error;
};

const runWithTimeout = async (work, timeoutMs, message) => {
  const controller = new AbortController();
  let timer = null;

  try {
    return await Promise.race([
      work(controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(createActionError(message, 504, "ACTION_TIMEOUT"));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

const generateSummaryFromDocuments = async ({
  accessScope,
  docIds,
  ragService,
  request,
  timeoutMs = SUMMARY_GENERATION_TIMEOUT_MS,
}) => {
  if (typeof ragService?.chat !== "function") {
    throw createActionError(
      "Document summarization service is unavailable.",
      503,
      "SUMMARY_SERVICE_UNAVAILABLE"
    );
  }

  if (docIds.length === 0) {
    throw createActionError(
      detectLanguage(request) === "zh"
        ? "请先选择至少一份要生成摘要的文档。"
        : "Select at least one document before creating a summary.",
      400,
      "SUMMARY_DOCUMENTS_REQUIRED"
    );
  }

  if (typeof ragService.getDocument === "function") {
    const missingDocIds = docIds.filter((docId) => !ragService.getDocument(docId, accessScope));

    if (missingDocIds.length > 0) {
      throw createActionError(
        detectLanguage(request) === "zh"
          ? "所选文档不存在或当前无权访问。"
          : "One or more selected documents could not be found or accessed.",
        404,
        "SUMMARY_DOCUMENT_NOT_FOUND"
      );
    }
  }

  const language = detectLanguage(request);
  const summaryPrompt =
    language === "zh"
      ? `请基于所选文档生成简洁、准确、带页码引用的摘要。用户需求：${request || "总结关键内容、结论和重要条款。"}`
      : `Generate a concise, accurate, cited summary grounded strictly in the selected documents. Request: ${request || "Summarize the key points, findings, and obligations."}`;

  const result = await runWithTimeout(
    (signal) =>
      ragService.chat(docIds, summaryPrompt, {
        accessScope,
        includeRetrievedContexts: false,
        memoryWrites: false,
        signal,
      }),
    timeoutMs,
    language === "zh"
      ? "生成文档摘要超时，未保存任何内容。"
      : "Document summary generation timed out before anything was saved."
  );
  const generatedText = normalizeText(result?.text);

  if (!generatedText || result?.abstained === true) {
    throw createActionError(
      generatedText ||
        (language === "zh"
          ? "未能从所选文档中生成有依据的摘要，未保存任何内容。"
          : "Could not generate a grounded summary from the selected documents."),
      422,
      "SUMMARY_NOT_GROUNDED"
    );
  }

  return {
    citations: toArray(result?.citations),
    text: generatedText,
  };
};

export const createTaskCreateCapability = ({ actionTaskService } = {}) => ({
  id: CAPABILITY_IDS.taskCreate,
  version: BUILT_IN_CAPABILITY_VERSION,
  label: "Create Task",
  inputSchema: {
    type: "object",
    required: ["title"],
    properties: {
      assignee: {
        type: "string",
      },
      description: {
        type: "string",
      },
      dueDate: {
        type: "string",
      },
      priority: {
        type: "string",
      },
      tags: {
        type: "array",
      },
      taskId: {
        type: "string",
      },
      title: {
        type: "string",
      },
    },
  },
  accessScope: {
    required: true,
  },
  approvalPolicy: {
    mode: "user_confirmation",
    writesWorkspace: true,
    userConfirmationRequired: true,
  },
  privacyPolicy: {
    externalCall: false,
    sanitizedInputFields: [
      "taskId",
      "title",
      "description",
      "priority",
      "dueDate",
      "assignee",
      "tags",
    ],
    storesResult: true,
  },
  execute: async ({ accessScope, input: approvedInput, services }) => {
    // Execution metadata binds the approval, never the persisted task.
    const { contractAuthorization, ...input } = approvedInput;
    const task = await persistActionTask({
      accessScope,
      action: CAPABILITY_IDS.taskCreate,
      actionTaskService,
      input,
      label: input.title,
      result: {
        assignee: normalizeText(input.assignee),
        dueDate: normalizeText(input.dueDate),
        priority: normalizeText(input.priority),
        tags: normalizeTextList(input.tags),
        title: normalizeText(input.title),
      },
      status: TASK_STATUSES.pending,
      subject: {
        type: "task",
        title: normalizeText(input.title),
      },
      summary: normalizeText(input.description) || normalizeText(input.title),
      taskId:
        normalizeText(input.taskId) ||
        normalizeText(services?.artifactExecution?.idempotencyKey),
    });

    const language = detectLanguage(input.title || input.description);

    return {
      task,
      text: buildTaskText({
        action: CAPABILITY_IDS.taskCreate,
        label: language === "zh" ? "待办任务" : "Task",
        language,
        task,
      }),
    };
  },
});

const groupDocumentsByTags = (documents = []) => {
  const groups = new Map();

  for (const document of documents.map(compactDocument)) {
    const label = document.tags[0] || "untagged";
    const group = groups.get(label) ?? {
      docIds: [],
      documents: [],
      label,
    };

    group.docIds.push(document.docId);
    group.documents.push(document);
    groups.set(label, group);
  }

  return [...groups.values()].sort((left, right) =>
    left.label.localeCompare(right.label)
  );
};

export const createDocumentOrganizeCapability = ({
  actionTaskService,
  ragService,
  workspaceArtifactService,
} = {}) => ({
  id: CAPABILITY_IDS.documentOrganize,
  version: BUILT_IN_CAPABILITY_VERSION,
  label: "Organize Documents",
  inputSchema: {
    type: "object",
    required: ["title"],
    properties: {
      docIds: {
        type: "array",
      },
      strategy: {
        type: "string",
      },
      taskId: {
        type: "string",
      },
      title: {
        type: "string",
      },
    },
  },
  accessScope: {
    required: true,
  },
  approvalPolicy: {
    mode: "user_confirmation",
    writesWorkspace: true,
    userConfirmationRequired: true,
  },
  privacyPolicy: {
    externalCall: false,
    sanitizedInputFields: ["taskId", "title", "docIds", "strategy"],
    storesResult: true,
  },
  execute: async ({ accessScope, input, services }) => {
    const selectedDocIds = new Set(normalizeTextList(input.docIds));
    const documents = toArray(ragService?.listDocuments?.(accessScope)).filter(
      (document) => selectedDocIds.size === 0 || selectedDocIds.has(document.docId)
    );
    const organization = {
      documentCount: documents.length,
      groups: groupDocumentsByTags(documents),
      strategy: normalizeText(input.strategy) || "profile_tags",
      title: normalizeText(input.title),
    };
    const { reference } = await persistCapabilityArtifact({
      accessScope,
      artifact: {
        artifactType: ARTIFACT_TYPES.documentCollection,
        content: "",
        docIds: documents.map((document) => document.docId),
        fileName: `${slugify(organization.title, "document-collection")}.json`,
        format: "json",
        mimeType: "application/json",
        payload: {
          documentCount: organization.documentCount,
          groups: organization.groups.map((group) => ({
            docIds: group.docIds,
            label: group.label,
          })),
          strategy: organization.strategy,
        },
        title: organization.title,
      },
      capabilityId: CAPABILITY_IDS.documentOrganize,
      input,
      services,
      workspaceArtifactService,
    });
    const task = await persistActionTask({
      accessScope,
      action: CAPABILITY_IDS.documentOrganize,
      actionTaskService,
      input,
      label: input.title,
      result: {
        organization,
      },
      status: TASK_STATUSES.completed,
      subject: {
        docIds: normalizeTextList(input.docIds),
        type: "documents",
      },
      summary: `Organized ${documents.length} document${documents.length === 1 ? "" : "s"}.`,
      taskId:
        normalizeText(input.taskId) ||
        `artifact-action:${reference.artifactId}`,
    });

    return {
      artifact: reference,
      organization,
      task,
      text: buildTaskText({
        action: CAPABILITY_IDS.documentOrganize,
        label: "Document organization",
        task,
      }),
    };
  },
});

export const createSummaryCreateCapability = ({
  actionTaskService,
  ragService,
  summaryTimeoutMs = SUMMARY_GENERATION_TIMEOUT_MS,
  workspaceArtifactService,
} = {}) => ({
  id: CAPABILITY_IDS.summaryCreate,
  version: BUILT_IN_CAPABILITY_VERSION,
  label: "Create Summary",
  inputSchema: {
    type: "object",
    required: ["title"],
    properties: {
      citations: {
        type: "array",
      },
      docIds: {
        type: "array",
      },
      metadata: {
        type: "object",
      },
      request: {
        type: "string",
      },
      summary: {
        type: "string",
      },
      taskId: {
        type: "string",
      },
      title: {
        type: "string",
      },
    },
  },
  accessScope: {
    required: true,
  },
  approvalPolicy: {
    mode: "user_confirmation",
    writesWorkspace: true,
    userConfirmationRequired: true,
  },
  privacyPolicy: {
    externalCall: false,
    sanitizedInputFields: [
      "taskId",
      "title",
      "request",
      "summary",
      "docIds",
      "citations",
      "metadata",
    ],
    storesResult: true,
  },
  execute: async ({ accessScope, input, services }) => {
    const docIds = normalizeTextList(input.docIds);
    const requestText = normalizeText(input.request);
    const explicitSummary = normalizeText(input.summary);
    const hasDistinctExplicitSummary =
      Boolean(explicitSummary) && explicitSummary !== requestText;
    const generated = hasDistinctExplicitSummary
      ? {
          citations: toArray(input.citations),
          text: explicitSummary,
        }
      : await generateSummaryFromDocuments({
          accessScope,
          docIds,
          ragService,
          request: requestText,
          timeoutMs: summaryTimeoutMs,
        });
    const summary = {
      citations: generated.citations,
      docIds,
      metadata: normalizeRecord(input.metadata),
      text: generated.text,
      title: normalizeText(input.title),
    };
    const { reference } = await persistCapabilityArtifact({
      accessScope,
      artifact: {
        artifactType: ARTIFACT_TYPES.summary,
        citationManifest: summary.citations,
        content: summary.text,
        docIds: summary.docIds,
        fileName: `${slugify(summary.title, "summary")}.md`,
        format: "markdown",
        mimeType: "text/markdown",
        payload: {
          metadata: summary.metadata,
        },
        title: summary.title,
      },
      capabilityId: CAPABILITY_IDS.summaryCreate,
      input,
      services,
      workspaceArtifactService,
    });
    const task = await persistActionTask({
      accessScope,
      action: CAPABILITY_IDS.summaryCreate,
      actionTaskService,
      input,
      label: input.title,
      result: {
        summary,
      },
      status: TASK_STATUSES.completed,
      subject: {
        docIds: summary.docIds,
        type: "summary",
      },
      summary: summary.text,
      taskId:
        normalizeText(input.taskId) ||
        `artifact-action:${reference.artifactId}`,
    });
    const language = detectLanguage(requestText || summary.title);
    const header = buildTaskText({
      action: CAPABILITY_IDS.summaryCreate,
      label: language === "zh" ? "摘要" : "Summary",
      language,
      task,
    });

    return {
      artifact: reference,
      citations: summary.citations,
      summary,
      task,
      text: hasDistinctExplicitSummary ? header : `${header}\n\n${summary.text}`,
    };
  },
});

export const createExternalImportCapability = ({
  actionTaskService,
  externalImportService,
} = {}) => ({
  id: CAPABILITY_IDS.externalImport,
  version: BUILT_IN_CAPABILITY_VERSION,
  label: "External Import",
  inputSchema: {
    type: "object",
    required: ["provider", "title"],
    properties: {
      metadata: {
        type: "object",
      },
      provider: {
        type: "string",
      },
      sourceUrl: {
        type: "string",
      },
      taskId: {
        type: "string",
      },
      title: {
        type: "string",
      },
    },
  },
  accessScope: {
    required: true,
  },
  approvalPolicy: {
    mode: "user_confirmation",
    writesWorkspace: true,
    userConfirmationRequired: true,
  },
  privacyPolicy: {
    externalCall: true,
    sanitizedInputFields: [
      "taskId",
      "provider",
      "sourceUrl",
      "title",
      "metadata",
    ],
    storesResult: true,
  },
  execute: async ({ accessScope, input, services }) => {
    const idempotencyKey = normalizeText(services?.artifactExecution?.idempotencyKey);
    const taskId = normalizeText(input.taskId) || idempotencyKey;
    const importRequest = {
      metadata: normalizeRecord(input.metadata),
      provider: normalizeText(input.provider),
      sourceUrl: normalizeText(input.sourceUrl),
      title: normalizeText(input.title),
    };
    const language = detectLanguage(importRequest.title);

    if (importRequest.provider === "url" || importRequest.sourceUrl) {
      validateExternalUrl(importRequest.sourceUrl);
    }

    if (typeof externalImportService?.importExternal !== "function") {
      throw createActionError(
        language === "zh"
          ? "外部链接导入服务未配置。"
          : "External import service is not configured.",
        503,
        "EXTERNAL_IMPORT_UNAVAILABLE"
      );
    }

    // The task write may have committed before the previous attempt lost
    // its acknowledgement. Never repeat that import or reuse an unrelated ID.
    const existing = taskId && await actionTaskService?.getActionTask?.({ accessScope, taskId });
    if (existing) {
      if (existing.action !== CAPABILITY_IDS.externalImport ||
          !isDeepStrictEqual(existing.result?.importRequest, importRequest)) {
        const error = new Error("Task ID already belongs to a different request.");
        error.status = 409;
        throw error;
      }
      const existingQueued = existing.status === TASK_STATUSES.queued;
      return {
        importRequest,
        importResult: existing.result.importResult,
        task: existing,
        text: existingQueued
          ? language === "zh"
            ? `外部链接导入已加入队列：${existing.label || importRequest.title}。`
            : `External import queued: ${existing.label || importRequest.title}.`
          : buildTaskText({
              action: CAPABILITY_IDS.externalImport,
              label: language === "zh" ? "外部链接导入" : "External import",
              language,
              task: existing,
            }),
      };
    }
    const importResult = await externalImportService.importExternal({
      accessScope,
      request: importRequest,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    if (!importResult) {
      throw createActionError(
        language === "zh"
          ? "外部链接导入未返回结果。"
          : "External import did not return a result.",
        502,
        "EXTERNAL_IMPORT_EMPTY_RESULT"
      );
    }

    const isQueued = Boolean(
      importResult.queued === true ||
        importResult.status === TASK_STATUSES.queued ||
        (importResult.ingestJobId && !importResult.docId && !importResult.documentId)
    );
    const label = normalizeText(importResult.fileName) || input.title;
    const jobSuffix = importResult.ingestJobId ? ` (job ${importResult.ingestJobId})` : "";
    const task = await persistActionTask({
      accessScope,
      action: CAPABILITY_IDS.externalImport,
      actionTaskService,
      taskId,
      input,
      label,
      result: {
        importRequest,
        importResult,
      },
      status: isQueued ? TASK_STATUSES.queued : TASK_STATUSES.completed,
      subject: {
        ...(importResult.docId ? { docId: importResult.docId } : {}),
        ...(importResult.ingestJobId ? { ingestJobId: importResult.ingestJobId } : {}),
        provider: importRequest.provider,
        sourceUrl: importResult.finalUrl || importRequest.sourceUrl,
        type: "external_import",
      },
      summary: isQueued
        ? `Queued external import for ${label}${jobSuffix}.`
        : importResult.duplicate
          ? `Already indexed ${label}.`
          : `Imported ${label}.`,
    });
    const text = isQueued
      ? language === "zh"
        ? `外部链接已加入导入队列：${label}${jobSuffix}。`
        : `External import queued for indexing: ${label}${jobSuffix}.`
      : importResult.duplicate
        ? language === "zh"
          ? `该文档已存在于知识库中：${label}。`
          : `External document already indexed: ${label}.`
        : language === "zh"
          ? `已导入外部链接文档：${label}。`
          : `External import completed: ${label}.`;

    return {
      importRequest,
      importResult,
      task,
      text,
    };
  },
});
