import {
  apiDelete,
  apiDownload,
  apiGet,
  apiPost,
  withForbiddenMessage,
} from "./apiClient";
import { API_DOMAIN, buildApiRequestConfig } from "./config";
import { handleUnauthorizedResponse, hasOidcAccessToken } from "./auth/tokenStore";
import { getActiveWorkspaceId } from "./auth/workspaceSelection";

export const fetchDocuments = async () => {
  return apiGet("/documents");
};

export const requestDocumentDelete = async (docId) => {
  return apiDelete(`/documents/${docId}`);
};

export const requestDocumentClear = async () => {
  return apiPost("/documents/clear", undefined, { timeout: 0 });
};

export const fetchDocumentFile = async (docId, requestConfig) => {
  const normalizedDocId = String(docId ?? "").trim();

  if (!normalizedDocId) {
    throw new Error("A document ID is required to fetch its file.");
  }

  return apiDownload(
    `/documents/${encodeURIComponent(normalizedDocId)}/file`,
    requestConfig
  );
};

export const fetchWorkspaceArtifacts = async ({
  artifactType,
  limit,
  offset,
  status = "active",
} = {}) => {
  const params = new URLSearchParams();

  if (artifactType) {
    params.set("artifactType", artifactType);
  }
  if (limit !== undefined) {
    params.set("limit", String(limit));
  }
  if (offset !== undefined) {
    params.set("offset", String(offset));
  }
  if (status) {
    params.set("status", status);
  }

  const query = params.toString();

  return apiGet(`/artifacts${query ? `?${query}` : ""}`);
};

export const fetchWorkspaceArtifact = async (artifactId) =>
  apiGet(`/artifacts/${encodeURIComponent(artifactId)}`);

export const downloadWorkspaceArtifact = async (artifactId) =>
  apiDownload(`/artifacts/${encodeURIComponent(artifactId)}/download`);

export const requestWorkspaceArtifactArchive = async (artifactId) =>
  apiPost(`/artifacts/${encodeURIComponent(artifactId)}/archive`, {});

export const fetchTasks = async (type) => {
  const query = type ? `?type=${encodeURIComponent(type)}` : "";

  return apiGet(`/tasks${query}`);
};

export const requestTaskAction = async (taskId, action, payload = {}) => {
  return apiPost(
    `/tasks/${encodeURIComponent(taskId)}/actions/${encodeURIComponent(action)}`,
    payload,
    { timeout: 0 }
  );
};

export const fetchAgentRuns = (signal) => apiGet("/agent-runs?view=summary", { signal });

export const fetchAgentRun = async (runId, signal) => {
  const path = `/agent-runs/${encodeURIComponent(runId)}`;
  return signal ? apiGet(path, { signal }) : apiGet(path);
};

export const requestAgentRunAction = async (runId, action, payload = {}) => {
  return apiPost(
    `/agent-runs/${encodeURIComponent(runId)}/actions/${encodeURIComponent(
      action
    )}`,
    payload,
    { timeout: 0 }
  );
};

export const requestAgentRunStepRetry = async (runId, stepId) => {
  return apiPost(
    `/agent-runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(
      stepId
    )}/actions/retry`,
    {},
    { timeout: 0 }
  );
};

export const fetchAgentRunRecoveryRuns = async () => {
  return apiGet("/agent-runs/recovery");
};

export const requestAgentRunRecoveryAction = async (
  runId,
  action,
  payload = {}
) => {
  return apiPost(
    `/agent-runs/${encodeURIComponent(
      runId
    )}/recovery/actions/${encodeURIComponent(action)}`,
    payload,
    { timeout: 0 }
  );
};

export const fetchDocumentArxivSuggestions = async (docId, maxResults = 3) => {
  return apiGet(
    `/documents/${docId}/arxiv/suggestions?maxResults=${encodeURIComponent(
      maxResults
    )}`
  );
};

export const fetchSavedArxivSuggestions = async () => {
  return apiGet("/documents/arxiv/suggestions");
};

export const fetchSavedDocumentArxivSuggestion = async (docId) => {
  return apiGet(`/documents/${docId}/arxiv/suggestions/saved`);
};

export const requestDocumentArxivImport = async (
  docId,
  selectionToken,
  selectedArxivIds
) => {
  const payload = {
    selectionToken,
  };

  if (Array.isArray(selectedArxivIds)) {
    payload.selectedArxivIds = selectedArxivIds;
  }

  return apiPost(`/documents/${docId}/arxiv/import`, payload, { timeout: 0 });
};

export const requestSessionClear = async (sessionId) => {
  if (!sessionId) {
    return;
  }

  await apiDelete(`/sessions/${sessionId}`);
};

export const fetchLatestQualityReport = async () => {
  return apiGet("/quality/latest");
};

export const fetchQualityHistory = async () => {
  return apiGet("/quality/history");
};

export const requestSyntheticQualityRun = async () => {
  await apiPost(
    "/admin/actions/quality-refresh",
    {
      corpusId: "near-duplicate",
    },
    { timeout: 0 }
  );

  return fetchLatestQualityReport();
};

export const requestAnswerFeedback = async (payload) => {
  return apiPost("/feedback", payload);
};

// Parses a server-sent-events buffer into complete events plus the unparsed tail.
export const parseServerSentEvents = (buffer) => {
  const blocks = buffer.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? "";
  const events = blocks.flatMap((block) => {
    let event = "message";
    const dataLines = [];

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }

    if (dataLines.length === 0) return [];

    try {
      return [{ event, data: JSON.parse(dataLines.join("\n")) }];
    } catch {
      return [];
    }
  });

  return { events, rest };
};

/**
 * POST /chat/stream. Calls onEvent for every agent progress event (trace_step)
 * as the run records it, and resolves with the same { status, body } that
 * /chat returns once the verified answer is ready.
 */
export const streamChat = async ({ docIds, question, sessionId, signal, onEvent }) => {
  // Read once: the retry after a 401 asks the same workspace even if the tab
  // switched while the token was refreshed (only Authorization is rebuilt).
  const workspaceId = getActiveWorkspaceId();
  const openStream = () =>
    fetch(`${API_DOMAIN}/chat/stream`, {
      // A page that closes the connection (Stop, New chat, a reload) reads no
      // answer: the run ends with it.
      body: JSON.stringify({ cancelOnDisconnect: true, question, docIds: docIds.join(","), sessionId }),
      headers: buildApiRequestConfig({
        headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
        workspaceId,
      }).headers,
      method: "POST",
      signal,
    });
  const usedBearer = hasOidcAccessToken();
  let response = await openStream();

  // Same 401 rule as apiClient: refresh once and retry, else re-login.
  if (response.status === 401 && usedBearer && (await handleUnauthorizedResponse())) {
    response = await openStream();
  }

  if (!response.ok || !response.body) {
    // Validation and auth failures answer with plain JSON before any stream starts.
    const error = new Error(`Chat stream failed with status ${response.status}.`);
    error.status = response.status;
    error.body = await response.json().catch(() => null);
    if (response.status === 403) {
      error.body = withForbiddenMessage(error.body);
      error.permissionDenied = true;
    }
    // Same shape as an axios error, so callers read it like any other API error.
    error.response = { data: error.body, status: response.status };
    throw error;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result = null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseServerSentEvents(buffer);
    buffer = parsed.rest;

    for (const { event, data } of parsed.events) {
      if (event === "result") {
        result = data;
      } else if (event === "error") {
        const error = new Error(data?.error?.message ?? "Chat stream failed.");
        error.status = data?.status ?? 500;
        error.response = { data: { error: data?.error }, status: error.status };
        throw error;
      } else if (event !== "done") {
        onEvent?.({ event, data });
      }
    }
  }

  if (!result) {
    throw new Error("Chat stream ended without a result.");
  }

  return result;
};

/**
 * The chat UI's request: streams progress and verified answer drafts to
 * onEvent, and resolves with the /chat body or rejects the way an axios POST
 * /chat would. Drafts are provisional; only the resolved body is the answer.
 */
export const streamChatAnswer = async (options) => {
  const { status, body } = await streamChat(options);

  if (status >= 400) {
    const error = new Error(body?.error?.message ?? `Chat failed with status ${status}.`);
    error.status = status;
    error.response = { data: body, status };
    throw error;
  }

  return body;
};
