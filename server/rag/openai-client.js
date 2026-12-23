import { getLlmMaxTokensField, getLlmRequestTimeoutMs } from "./config.js";
import { guardModelCall, MODEL_CALL_LANES } from "./model-call-guard.js";

export const EMBEDDING_BATCH_SIZE = 512;

// Exported for evaluation/probe-output-limit.mjs, which names the host it probed.
export const resolveBaseUrl = () => {
  const envUrl = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE;
  if (envUrl) return envUrl.replace(/\/+$/, "");
  return "https://api.openai.com/v1";
};

// Replica pools for the chat and embedding backends (rag/model-gateway/
// upstream-pool.js), configured only by the model gateway process. Without one
// every request goes to OPENAI_BASE_URL under the guard key it always had.
let upstreamPools = { chat: null, embedding: null };

export const configureModelUpstreamPools = ({ chat = null, embedding = null } = {}) => {
  upstreamPools = { chat, embedding };
};

export const resetModelUpstreamPools = () => configureModelUpstreamPools();

// `send(baseUrl)` performs one request; the pool (or the single endpoint)
// passes it through the model-call guard. `signal` (the caller's) takes a
// request still waiting for a guard slot out of the queue when it aborts.
// `lane` requests the single endpoint's guard lane (MODEL_CALL_LANES):
// document embeddings get their own only when RAG_LLM_INGEST_MAX_CONCURRENCY
// is set (resolveModelCallLane), else they share the default guard. A gateway upstream pool keeps one guard per
// replica and model for every lane (its keys and health output are unchanged).
const sendToUpstream = (kind, model, send, { lane = MODEL_CALL_LANES.default, signal } = {}) => {
  const pool = upstreamPools[kind];

  if (pool) {
    return pool.run({ model, send, signal });
  }

  const baseUrl = resolveBaseUrl();

  return guardModelCall(`${baseUrl}|${model}`, () => send(baseUrl), { lane, signal });
};

// The request timeout, plus the caller's signal when it has one (the gateway
// passes one that fires when its caller goes away or its deadline passes).
const buildRequestSignal = (timeoutMs, signal) => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  // The composite holds it: before Node 22.16 AbortSignal.any keeps it only weakly.
  return signal ? Object.assign(AbortSignal.any([timeoutSignal, signal]), { timeoutSignal }) : timeoutSignal;
};

const parseErrorBody = (body) => {
  try {
    const parsed = JSON.parse(body);
    return parsed?.error?.message || parsed?.message || body;
  } catch {
    return body;
  }
};

// How long the server asked us to wait, from retry-after-ms (milliseconds) or
// retry-after (seconds or an HTTP date). Null when it did not say.
export const parseRetryAfterMs = (headers, now = Date.now()) => {
  // Presence first: Number(null) is 0, which would read a missing header as
  // "retry immediately".
  const rawMilliseconds = String(headers?.get?.("retry-after-ms") ?? "").trim();
  const milliseconds = rawMilliseconds ? Number(rawMilliseconds) : NaN;

  if (Number.isFinite(milliseconds) && milliseconds >= 0) {
    return milliseconds;
  }

  const retryAfter = String(headers?.get?.("retry-after") ?? "").trim();

  if (!retryAfter) {
    return null;
  }

  const seconds = Number(retryAfter);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const date = Date.parse(retryAfter);

  return Number.isFinite(date) ? Math.max(0, date - now) : null;
};

// Tagged like a socket timeout so the retry policy treats it as transient
// (withRetry in openai.js sends it again only inside its 60 s budget).
const toTimeoutError = (cause, timeoutMs) => {
  if (cause?.name !== "TimeoutError") {
    return cause;
  }

  const error = new Error(`Request timed out after ${timeoutMs} ms.`);
  error.code = "ETIMEDOUT";
  error.cause = cause;
  return error;
};

const toHttpError = (response, text) => {
  const error = new Error(parseErrorBody(text));
  error.status = response.status;
  // Marks an answer from the model backend itself, as opposed to an error
  // raised in this process with a status (the model gateway maps the two
  // differently).
  error.upstreamStatus = response.status;
  error.retryAfterMs = parseRetryAfterMs(response.headers);
  return error;
};

const fetchJson = async (url, { signal, ...options }) => {
  const timeoutMs = getLlmRequestTimeoutMs();
  let response;
  let text;

  try {
    response = await fetch(url, {
      ...options,
      signal: buildRequestSignal(timeoutMs, signal),
    });
    // The same signal also bounds reading the body.
    text = await response.text();
  } catch (cause) {
    throw toTimeoutError(cause, timeoutMs);
  }

  if (!response.ok) {
    throw toHttpError(response, text);
  }

  return JSON.parse(text);
};

// A stream that reports an error, or ends before the model or the server said
// it finished, failed like a 5xx before it: the same retriable shape (withRetry
// in openai.js), marked as the backend's own answer so the model gateway
// reports it as unavailable. What it streamed so far is part of an answer.
const toStreamError = (message) => {
  const error = new Error(message);
  error.status = 502;
  error.upstreamStatus = 502;
  error.retryAfterMs = null;
  return error;
};

/**
 * Reads an OpenAI-style chat completion stream (server-sent `data:` lines,
 * ending with `data: [DONE]`), calling onDelta with each piece of content as it
 * arrives, and resolves with the same shape a non-streaming call returns. The
 * request timeout bounds the whole stream, not just the first byte.
 */
const fetchChatStream = async (url, { signal, ...options }, onDelta) => {
  const timeoutMs = getLlmRequestTimeoutMs();
  let content = "";
  let finishReason = null;
  let usage = null;
  let done = false;
  let reader = null;

  const handleLine = (line) => {
    const trimmed = line.trim();

    if (!trimmed.startsWith("data:")) {
      return;
    }

    const payload = trimmed.slice(5).trim();

    if (payload === "[DONE]") {
      done = true;
      return;
    }

    if (!payload) {
      return;
    }

    const chunk = JSON.parse(payload);

    if (chunk.error || chunk.object === "error") {
      throw toStreamError(
        chunk.error?.message || chunk.message || "The model's answer stream reported an error."
      );
    }

    const choice = chunk.choices?.[0];
    const delta = choice?.delta?.content;

    if (typeof delta === "string" && delta.length > 0) {
      content += delta;
      onDelta?.(delta);
    }

    finishReason = choice?.finish_reason ?? finishReason;
    usage = chunk.usage ?? usage;
  };

  try {
    const response = await fetch(url, {
      ...options,
      signal: buildRequestSignal(timeoutMs, signal),
    });

    if (!response.ok) {
      throw toHttpError(response, await response.text());
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done: ended, value } = await reader.read();

      if (ended) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      lines.forEach(handleLine);
    }

    handleLine(buffer + decoder.decode());
  } catch (cause) {
    // An error chunk stops the read with the body still open.
    await reader?.cancel().catch(() => {});
    throw toTimeoutError(cause, timeoutMs);
  }

  if (finishReason === null && !done) {
    throw toStreamError("The model's answer stream ended before the answer finished.");
  }

  return { content, finishReason, usage };
};

export const createEmbeddingsClient = ({ apiKey, model }) => {
  const requestEmbeddings = (input, signal, lane = MODEL_CALL_LANES.default) =>
    sendToUpstream(
      "embedding",
      model,
      (baseUrl) =>
        fetchJson(`${baseUrl}/embeddings`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ input, model }),
          signal,
        }),
      { lane, signal }
    );

  return {
    // Document embeddings (embedTexts: ingest, index builds, reindex) wait in
    // the ingest lane, so a large ingest never holds the slots a query
    // embedding (embedQuery, below) waits for.
    async embedDocuments(texts, { signal } = {}) {
      const allVectors = [];

      for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
        const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
        const result = await requestEmbeddings(batch, signal, MODEL_CALL_LANES.ingest);
        const sorted = result.data.sort((a, b) => a.index - b.index);
        for (const item of sorted) {
          allVectors.push(item.embedding);
        }
      }

      return allVectors;
    },

    async embedQuery(text, { signal } = {}) {
      const result = await requestEmbeddings(text, signal);
      return result.data[0].embedding;
    },
  };
};

const RAW_MESSAGE_ROLES = new Set(["assistant", "developer", "system", "tool", "user"]);

/**
 * A prompt that is already a list of OpenAI chat messages, sent as given (roles
 * other than the OpenAI ones become "user"). The model gateway uses it to pass
 * a caller's messages through unchanged; every other caller keeps the prompt
 * shapes below.
 */
export const createRawChatPrompt = (messages = []) => {
  const rawMessages = (Array.isArray(messages) ? messages : []).map((message) => ({
    role: RAW_MESSAGE_ROLES.has(message?.role) ? message.role : "user",
    content:
      typeof message?.content === "string" || Array.isArray(message?.content)
        ? message.content
        : String(message?.content ?? ""),
  }));

  return { rawMessages, toChatMessages: () => rawMessages };
};

export const toChatMessages = (prompt) => {
  if (Array.isArray(prompt?.rawMessages)) {
    return prompt.rawMessages;
  }

  if (typeof prompt === "string") {
    return [{ role: "user", content: prompt }];
  }

  if (Array.isArray(prompt?.messages)) {
    return prompt.messages.map((m) => ({
      role: m.role === "system" ? "system" : m.role === "human" ? "user" : "user",
      content: m.content,
    }));
  }

  if (Array.isArray(prompt)) {
    return prompt.map((m) => ({
      role: m.role === "system" ? "system" : m.role === "human" ? "user" : "user",
      content: typeof m.content === "string" ? m.content : "",
    }));
  }

  return [{ role: "user", content: String(prompt ?? "") }];
};

// A finite `temperature` is sent as given; without one the request carries
// none and the server's default applies (RAG_CLAIM_JUDGE_TEMPERATURE).
const toTemperatureField = (temperature) =>
  typeof temperature === "number" && Number.isFinite(temperature) ? { temperature } : {};

// A positive whole `maxTokens` (RAG_ANSWER_MAX_TOKENS on the document answer
// calls and the question rewrites) is sent in the field
// RAG_LLM_MAX_TOKENS_FIELD names; without one the request carries no output
// limit and the server's own applies. Resolved before the request enters the
// model-call guard: an invalid field refuses the call there, so it takes no
// slot and the circuit breaker never counts it.
const toMaxTokensField = (maxTokens) =>
  Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { [getLlmMaxTokensField()]: maxTokens } : {};

export const createChatClient = ({ apiKey, model }) => ({
  async invoke(prompt, { maxTokens, responseFormat, signal, temperature } = {}) {
    const messages = toChatMessages(prompt);
    const maxTokensField = toMaxTokensField(maxTokens);

    // Every request, including each retry, passes the endpoint's circuit and
    // concurrency cap; see model-call-guard.js.
    const result = await sendToUpstream(
      "chat",
      model,
      (baseUrl) =>
        fetchJson(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages,
            ...(responseFormat ? { response_format: responseFormat } : {}),
            ...toTemperatureField(temperature),
            ...maxTokensField,
          }),
          signal,
        }),
      { signal }
    );

    return {
      content: result.choices?.[0]?.message?.content ?? "",
      finishReason: result.choices?.[0]?.finish_reason ?? null,
      usage: result.usage ?? null,
    };
  },

  // Same request with `stream: true`. include_usage asks for a final usage
  // chunk; servers that ignore it leave usage null and LLMOps estimates it.
  async invokeStream(prompt, { maxTokens, onDelta, responseFormat, signal, temperature } = {}) {
    const maxTokensField = toMaxTokensField(maxTokens);

    return sendToUpstream(
      "chat",
      model,
      (baseUrl) =>
        fetchChatStream(
          `${baseUrl}/chat/completions`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages: toChatMessages(prompt),
              stream: true,
              stream_options: { include_usage: true },
              ...(responseFormat ? { response_format: responseFormat } : {}),
              ...toTemperatureField(temperature),
              ...maxTokensField,
            }),
            signal,
          },
          onDelta
        ),
      { signal }
    );
  },
});
