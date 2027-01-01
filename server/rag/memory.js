import { createHash } from "node:crypto";

import {
  createChatPromptTemplate,
  createPromptTemplate,
} from "../lib/prompt-template.js";
import { completeText } from "./openai.js";
import { packRewriteContext } from "./context-budget.js";
import { definePrompt, PROMPT_IDS } from "./prompt-registry.js";
import { getAnswerMaxTokens, getPromptVersion, getSessionMemoryPostgresTable } from "./config.js";
import { resolveConversationMemoryTenant } from "./conversation-memory-tenant.js";
import { runPostgresMigrations } from "./db-migrations.js";
import { isPostgresConfigured, queryPostgres } from "./postgres.js";
import { screenUntrustedText } from "./prompt-injection-screen.js";
import { createPostgresTenantRecordMethods } from "./tenant-records.js";
import { getActiveDatabaseTenant, runAsDatabaseSystem } from "./postgres-tenant.js";
import { tokenize } from "./text-utils.js";

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_RECENT_TURNS = 3;
export const MAX_RECENT_MESSAGES = MAX_RECENT_TURNS * 2;
const MAX_MESSAGE_CHARS = 700;
const FOLLOW_UP_PATTERNS = [
  /\b(it|they|them|this|that|these|those|same|former|latter)\b/i,
  /^\s*(and|also|then|what about|how about|same for|and for|what else)\b/i,
  /(?:\u4e0a\u4e00|\u4e0a\u4e2a|\u8fd9\u4e2a|\u90a3\u4e2a|\u8fd9\u4efd|\u90a3\u4efd|\u5b83|\u5b83\u4eec|\u4ed6\u4eec|\u524d\u8005|\u540e\u8005|\u540c\u6837|\u7ee7\u7eed|\u90a3|\u518d|\u7b2c\u4e8c\u4e2a|\u7b2c\u4e00\u4e2a)/,
];
const SESSION_CLEANUP_INTERVAL_MS = 60 * 1000;
const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

let configuredSessionMemoryStore = null;
let sessionMemoryInitialized = false;
let lastSessionCleanupAt = 0;

const rewritePromptV1 = createPromptTemplate(
  `You rewrite follow-up questions into standalone retrieval queries for a document-grounded RAG system.
Use the conversation only to resolve references, ellipsis, and document scope.
Use long-term memory only as user-provided preferences or stable notes, never as document evidence.
Do not add facts that were not already stated by the user or assistant.
Keep the rewritten question concise and in the same language as the user's latest question.
Return only the rewritten question with no explanation.

Active documents:
{documents}

Long-term memory:
{longTermMemory}

Recent conversation:
{recentConversation}

Latest user question:
{question}

Standalone retrieval question:`
);

const rewritePromptV2 = createChatPromptTemplate([
  [
    "system",
    `You rewrite follow-up questions into standalone retrieval queries for a document-grounded RAG system.
Follow these rules strictly:
- Use the conversation only to resolve references, ellipsis, and document scope.
- Use long-term memory only as user-provided preferences or stable notes, never as document evidence.
- Keep the rewritten question concise and in the same language as the user's latest question.
- Preserve ambiguity if the user was ambiguous.
- Do not add facts, constraints, dates, or policy details that were not already stated by the user or assistant.
- Return only the rewritten question with no explanation.`,
  ],
  [
    "human",
    `Active documents:
{documents}

Long-term memory:
{longTermMemory}

Recent conversation:
{recentConversation}

Latest user question:
{question}

Standalone retrieval question:`,
  ],
]);

const rewritePromptV3 = createChatPromptTemplate([
  [
    "system",
    `You rewrite follow-up questions into standalone retrieval queries for a document-grounded RAG system.
Follow these rules strictly:
- Use the conversation only to resolve references, ellipsis, and document scope.
- Use long-term memory only as user-provided preferences or stable notes, never as document evidence.
- Keep the rewritten question concise and in the same language as the user's latest question.
- Preserve ambiguity if the user was ambiguous.
- Do not add facts, constraints, dates, policy details, or comparisons that were not already stated by the user or assistant.
- Prefer concrete nouns from the recent conversation over pronouns when the referent is clear.
- Do not answer the question. Only rewrite it for retrieval.
- Return JSON only with this shape:
  {{"rewritten_query":"...","preserved_ambiguity":true|false}}`,
  ],
  [
    "human",
    `Active documents:
{documents}

Long-term memory:
{longTermMemory}

Recent conversation:
{recentConversation}

Latest user question:
{question}

Examples:
1.
Recent conversation:
User [docs: benefits-2025.pdf]: Tell me about remote work.
Assistant [docs: benefits-2025.pdf] [mode: qa]: Manager approval is required.
Latest user question:
And approval?
JSON:
{{"rewritten_query":"What is the remote work approval policy?","preserved_ambiguity":false}}

2.
Recent conversation:
User [docs: plan-a.pdf, plan-b.pdf]: 对比这两份文档的远程办公政策。
Assistant [docs: plan-a.pdf, plan-b.pdf] [mode: compare]: 两份文档都要求经理审批，但每周远程天数不同。
Latest user question:
那第二个呢？
JSON:
{{"rewritten_query":"第二份文档的远程办公政策是什么？","preserved_ambiguity":false}}

3.
Recent conversation:
User [docs: handbook.pdf]: Tell me about reimbursement and remote work.
Assistant [docs: handbook.pdf] [mode: qa]: The handbook covers both reimbursement and remote work.
Latest user question:
Which one is stricter?
JSON:
{{"rewritten_query":"Which one is stricter?","preserved_ambiguity":true}}

Now return JSON only.`,
  ],
]);

const ensureTableName = () => {
  const tableName = getSessionMemoryPostgresTable();

  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new Error(
      `SESSION_MEMORY_POSTGRES_TABLE must be a simple PostgreSQL identifier. Received "${tableName}".`
    );
  }

  return tableName;
};

const REWRITE_PROMPTS = {
  v1: {
    descriptor: definePrompt({
      id: PROMPT_IDS.memoryQueryRewrite,
      source: rewritePromptV1.source,
      version: "v1",
    }),
    render: (values) => rewritePromptV1.format(values),
  },
  v2: {
    descriptor: definePrompt({
      id: PROMPT_IDS.memoryQueryRewrite,
      source: rewritePromptV2.source,
      version: "v2",
    }),
    render: (values) => rewritePromptV2.invoke(values),
  },
  v3: {
    descriptor: definePrompt({
      id: PROMPT_IDS.memoryQueryRewrite,
      source: rewritePromptV3.source,
      version: "v3",
    }),
    render: (values) => rewritePromptV3.invoke(values),
  },
};

const selectRewritePrompt = () =>
  REWRITE_PROMPTS[getPromptVersion()] ?? REWRITE_PROMPTS.v2;

export const listRewritePromptDescriptors = () =>
  Object.values(REWRITE_PROMPTS).map(({ descriptor }) => descriptor);

export const getActiveRewritePromptDescriptor = () => selectRewritePrompt().descriptor;

const trimMemoryText = (value = "", maxLength = MAX_MESSAGE_CHARS) => {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();

  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, maxLength - 3)}...`;
};

const normalizeSessionId = (sessionId) => String(sessionId ?? "").trim();

// The session id is chosen by the client, so on its own it is no boundary
// between tenants: anyone who learns or guesses another tenant's id would
// read, extend or clear that conversation. With API auth on, a session is
// therefore stored under a key derived from the tenant and the id, in every
// session store; the PostgreSQL store adds the owner columns and the
// tenant_isolation policy of migration 031 on top.
//
// The tenant is the caller's access scope (chat, research brief, the session
// DELETE route) or, when a caller passes none or one without a user and
// workspace, the active database tenant. The key is derived only when the
// scope is authenticated or API auth is on (a task's stored scope carries no
// `authenticated` flag), so with auth off a session keeps its raw id: a client
// may name a user on a chat and not on the session DELETE, and both must name
// the same session. The rule lives in
// rag/conversation-memory-tenant.js, shared with LONG_MEMORY_SCOPE=workspace.
const TENANT_SESSION_KEY_PREFIX = "tenant:";

const resolveSessionTenant = resolveConversationMemoryTenant;

/**
 * The key a session is stored under: the trimmed client id when no tenant
 * applies, otherwise `tenant:` + sha256(userId \0 workspaceId \0 sessionId).
 * Empty when there is no session id, or when a tenant-less caller's id starts
 * with the reserved `tenant:` prefix.
 */
export const resolveSessionMemoryKey = (sessionId, accessScope = null) => {
  const normalizedSessionId = normalizeSessionId(sessionId);

  if (!normalizedSessionId) {
    return "";
  }

  const tenant = resolveSessionTenant(accessScope);

  if (!tenant) {
    // A raw id spelled like a derived key would reach that tenant's session
    // from a tenant-less caller (auth off, or a credential with neither a
    // user nor a workspace, whose statements run on the owner path past the
    // policy), so such an id names no session at all.
    return normalizedSessionId.startsWith(TENANT_SESSION_KEY_PREFIX)
      ? ""
      : normalizedSessionId;
  }

  const digest = createHash("sha256")
    .update(`${tenant.userId}\u0000${tenant.workspaceId}\u0000${normalizedSessionId}`)
    .digest("hex");

  return `${TENANT_SESSION_KEY_PREFIX}${digest}`;
};

// PostgreSQL raises insufficient_privilege (42501) when a tenant's upsert
// meets a row the tenant_isolation policy hides: a session written before
// migration 031 (no owner) or, with auth off, another client-named user's row
// under the same raw id. The turn is then not recorded rather than failing the
// answer; the hidden row is never read or changed.
const isRowLevelSecurityViolation = (error) => error?.code === "42501";

const sanitizeMessage = (message = {}) => {
  const role = message.role === "assistant" ? "assistant" : "user";
  const text = trimMemoryText(message.text ?? "", role === "user" ? 400 : MAX_MESSAGE_CHARS);
  const resolvedQuery = message.resolvedQuery
    ? trimMemoryText(message.resolvedQuery, 500)
    : null;
  const docLabels = Array.isArray(message.docLabels)
    ? message.docLabels
        .map((label) => trimMemoryText(label, 120))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  const routeMode = message.routeMode ? String(message.routeMode).trim() : null;

  return {
    role,
    text,
    resolvedQuery,
    docLabels,
    documentScope: message.documentScope ?? null,
    routeMode,
  };
};

const sanitizeSessionMessages = (messages = []) =>
  (Array.isArray(messages) ? messages : [])
    .map((message) => sanitizeMessage(message))
    .filter((message) => message.text)
    .slice(-MAX_RECENT_MESSAGES);

const mapRowToSession = (row = {}) => ({
  updatedAt: new Date(row.updated_at ?? Date.now()).getTime(),
  messages: sanitizeSessionMessages(row.messages ?? []),
});

const shouldRunCleanup = () =>
  Date.now() - lastSessionCleanupAt >= SESSION_CLEANUP_INTERVAL_MS;

const createDefaultStore = () => ({
  async initialize() {
    await runPostgresMigrations();
    return true;
  },

  async cleanupExpired() {
    if (!shouldRunCleanup()) {
      return 0;
    }

    const tableName = ensureTableName();
    lastSessionCleanupAt = Date.now();
    // The TTL purge is system-wide: as a tenant it would only ever expire the
    // tenant's own rows, and owner-less rows from before migration 031 would
    // never go.
    const result = await runAsDatabaseSystem(() =>
      queryPostgres(
        `
          DELETE FROM ${tableName}
          WHERE updated_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')
        `,
        [SESSION_TTL_MS]
      )
    );

    return Number(result.rowCount ?? 0);
  },

  async get(sessionId) {
    const normalizedSessionId = normalizeSessionId(sessionId);

    if (!normalizedSessionId) {
      return null;
    }

    await this.initialize();
    await this.cleanupExpired();

    const tableName = ensureTableName();
    const result = await queryPostgres(
      `
        SELECT session_id, updated_at, messages
        FROM ${tableName}
        WHERE session_id = $1
        LIMIT 1
      `,
      [normalizedSessionId]
    );

    return result.rows[0] ? mapRowToSession(result.rows[0]) : null;
  },

  // One statement appends and keeps the last MAX_RECENT_MESSAGES (the jsonpath
  // range; lax mode clamps it to a shorter array), so turns of one session
  // written at once all stay: ON CONFLICT DO UPDATE locks the row.
  async append({ sessionId, messages, updatedAt = Date.now() }) {
    const normalizedSessionId = normalizeSessionId(sessionId);

    if (!normalizedSessionId) {
      return null;
    }

    await this.initialize();
    await this.cleanupExpired();

    const tableName = ensureTableName();
    const sanitizedMessages = sanitizeSessionMessages(messages);
    // The owner columns are the active database tenant's, exactly the values
    // the tenant_isolation policy compares against; empty on the owner path.
    // An existing row keeps its owner.
    const tenant = getActiveDatabaseTenant();
    let result;

    try {
      result = await queryPostgres(
        `
          INSERT INTO ${tableName} (session_id, updated_at, messages, owner_user_id, workspace_id)
          VALUES ($1, $2, $3::jsonb, $4, $5)
          ON CONFLICT (session_id)
          DO UPDATE SET
            updated_at = EXCLUDED.updated_at,
            messages = jsonb_path_query_array(
              ${tableName}.messages || EXCLUDED.messages,
              '$[last - ${MAX_RECENT_MESSAGES - 1} to last]'
            )
          RETURNING session_id, updated_at, messages
        `,
        [
          normalizedSessionId,
          new Date(updatedAt).toISOString(),
          JSON.stringify(sanitizedMessages),
          tenant?.userId ?? "",
          tenant?.workspaceId ?? "",
        ]
      );
    } catch (error) {
      if (tenant && isRowLevelSecurityViolation(error)) {
        console.warn(
          "Session memory turn not recorded: the session id belongs to a row this tenant cannot see."
        );
        return null;
      }

      throw error;
    }

    return result.rows[0] ? mapRowToSession(result.rows[0]) : null;
  },

  async delete(sessionId) {
    const normalizedSessionId = normalizeSessionId(sessionId);

    if (!normalizedSessionId) {
      return false;
    }

    await this.initialize();
    const tableName = ensureTableName();
    const result = await queryPostgres(
      `
        DELETE FROM ${tableName}
        WHERE session_id = $1
      `,
      [normalizedSessionId]
    );

    return Number(result.rowCount ?? 0) > 0;
  },

  async clearAll() {
    await this.initialize();
    const tableName = ensureTableName();
    const result = await queryPostgres(`DELETE FROM ${tableName}`);
    return Number(result.rowCount ?? 0);
  },

  // The tenant erase and export (rag/tenant-records.js), by the owner columns
  // of migration 031. A session stored before that migration has empty owner
  // columns, so it belongs to no tenant here; the TTL purge removes it.
  ...createPostgresTenantRecordMethods({
    initialize: () => runPostgresMigrations(),
    query: queryPostgres,
    tables: () => [
      {
        keyColumns: ["session_id"],
        name: "session_memory",
        table: ensureTableName(),
        userColumn: "owner_user_id",
      },
    ],
  }),
});

const getSessionMemoryStore = () =>
  configuredSessionMemoryStore ?? createDefaultStore();

const initializeSessionMemoryStore = async () => {
  if (sessionMemoryInitialized) {
    return true;
  }

  const store = getSessionMemoryStore();

  if (store.initialize) {
    await store.initialize();
  }

  sessionMemoryInitialized = true;
  return true;
};

const getSession = async (sessionId, accessScope) => {
  const sessionKey = resolveSessionMemoryKey(sessionId, accessScope);

  if (!sessionKey) {
    return null;
  }

  await initializeSessionMemoryStore();
  const store = getSessionMemoryStore();
  return store.get ? store.get(sessionKey) : null;
};

// Document order matters for "the second one". A different id under the same
// filename, or a changed indexed version, starts a new conversational context.
// The fingerprint stays in the session store and never reaches the model.
const documentScopeOf = (documents) => createHash("sha256")
  .update(JSON.stringify(documents.map((doc) => [
    doc.docId, doc.fileName, doc.version, doc.contentSha256, doc.updatedAt,
  ])))
  .digest("hex");

const sameDocumentHistory = (messages, documents) => {
  const scope = documentScopeOf(documents);
  // Pre-fingerprint rows can only be matched in label-only callers. Never
  // downgrade an identified document to a filename match.
  const labels = documents.every((doc) => !doc.docId)
    ? JSON.stringify(documents.map((doc) => doc.fileName))
    : null;
  const recent = sanitizeSessionMessages(messages);
  const boundary = recent.findLastIndex((message) => message.documentScope
    ? message.documentScope !== scope
    : JSON.stringify(message.docLabels) !== labels
  );
  return recent.slice(boundary + 1);
};

const shouldRewriteQuestion = ({ query, session }) => {
  if (!session || session.messages.length === 0) {
    return false;
  }

  if (FOLLOW_UP_PATTERNS.some((pattern) => pattern.test(query))) {
    return true;
  }

  // The tokenizer gives one token per Han character; two of them are a word.
  const tokens = tokenize(query);
  const hanCount = tokens.filter((token) => /\p{Script=Han}/u.test(token)).length;

  return tokens.length - hanCount / 2 <= 5;
};

// The reply of a question rewrite (this one and rag/query-translation.js), or
// "" when an output limit cut it off: half a question searches for something
// else. RAG_ANSWER_MAX_TOKENS goes with the call only when it is set.
export const completeRewrite = async (prompt, promptTemplate) => {
  const maxTokens = getAnswerMaxTokens();
  let finishReason = null;
  const text = await completeText(prompt, {
    promptTemplate,
    ...(maxTokens === null ? {} : { maxTokens }),
    onFinishReason: (reason) => {
      finishReason = reason;
    },
  });

  return finishReason === "length" ? "" : text;
};

// One line of at most `maxLength` characters, else `fallbackQuery`; the
// cross-language rewrite (rag/query-translation.js) reads its reply the same
// way, with a longer bound.
export const sanitizeRewriteQueryText = (rewrittenQuery, fallbackQuery, maxLength = 500) => {
  const normalized = String(rewrittenQuery ?? "")
    .trim()
    .replace(/^(```(?:text)?|```)/gi, "")
    .replace(
      /^(standalone retrieval question|standalone question|rewritten question|translated question|question)\s*:\s*/i,
      ""
    )
    .trim();
  const finalQuery =
    normalized
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? "";

  if (!finalQuery || finalQuery.length > maxLength) {
    return fallbackQuery;
  }

  return finalQuery.replace(/^["'`]+|["'`]+$/g, "").trim() || fallbackQuery;
};

const parseRewriteJsonResponse = (rewrittenResponse) => {
  const normalized = String(rewrittenResponse ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const startIndex = normalized.indexOf("{");
  const endIndex = normalized.lastIndexOf("}");

  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    return null;
  }

  try {
    const parsed = JSON.parse(normalized.slice(startIndex, endIndex + 1));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
};

const sanitizeRewrittenQuery = (rewrittenResponse, fallbackQuery) => {
  const parsedResponse = parseRewriteJsonResponse(rewrittenResponse);

  if (parsedResponse) {
    if (parsedResponse.should_rewrite === false) {
      return fallbackQuery;
    }

    const structuredQuery =
      typeof parsedResponse.rewritten_query === "string"
        ? parsedResponse.rewritten_query
        : typeof parsedResponse.query === "string"
          ? parsedResponse.query
          : "";

    if (structuredQuery) {
      return sanitizeRewriteQueryText(structuredQuery, fallbackQuery);
    }
  }

  // A JSON reply that gave no question (a trailing comma or a reply cut off
  // mid-object does not parse) keeps the user's question: its last line would
  // be "}" or a fragment of the object.
  if (String(rewrittenResponse ?? "").includes("{")) {
    return fallbackQuery;
  }

  return sanitizeRewriteQueryText(rewrittenResponse, fallbackQuery);
};

export const initializeSessionMemory = async () => initializeSessionMemoryStore();

export const configureSessionMemoryStore = (store) => {
  configuredSessionMemoryStore = store ?? null;
  sessionMemoryInitialized = false;
  lastSessionCleanupAt = 0;
};

export const resolveQueryWithSessionMemory = async ({
  accessScope = null,
  sessionId,
  query,
  documents,
  longTermMemory = "",
}) => {
  const session = await getSession(sessionId, accessScope);

  if (!shouldRewriteQuestion({ query, session })) {
    return {
      resolvedQuery: query,
      memoryApplied: false,
    };
  }

  try {
    const rewritePrompt = selectRewritePrompt();
    const names = documents
      .map((doc) => trimMemoryText(screenUntrustedText(doc.fileName).text, 120))
      .join(", ") || "No active documents";
    const context = packRewriteContext({
      documents: names,
      messages: sameDocumentHistory(session.messages, documents),
      question: query,
      longTermMemory,
    });
    if (!context.recentConversation) return { resolvedQuery: query, memoryApplied: false };
    const prompt = rewritePrompt.render({ documents: names, question: query, ...context });
    const rewrittenQuery = sanitizeRewrittenQuery(
      await completeRewrite(prompt, rewritePrompt.descriptor),
      query
    );

    return {
      resolvedQuery: rewrittenQuery,
      memoryApplied: rewrittenQuery !== query,
    };
  } catch {
    return {
      resolvedQuery: query,
      memoryApplied: false,
    };
  }
};

/**
 * The conversation's last answer with its question: what "add this to my to-do list" points at. Turns whose question
 * `passOver` names do not count. Null when the last turn asked something back or waited for an approval: what the page
 * showed after that is not kept here, so an older answer would be the wrong one.
 */
export const readLastExchange = async ({ accessScope = null, passOver = () => false, sessionId }) => {
  const messages = (await getSession(sessionId, accessScope))?.messages ?? [];
  const index = messages.findLastIndex(({ role }, at) => role === "assistant" && !passOver(messages[at - 1]?.text ?? ""));

  return index < 0 || messages[index].routeMode === "clarification"
    ? null
    : { answer: messages[index].text, question: messages[index - 1]?.text ?? "" };
};

export const recordSessionTurn = async ({
  accessScope = null,
  sessionId,
  query,
  resolvedQuery,
  answer,
  documents,
  routeMode,
}) => {
  const sessionKey = resolveSessionMemoryKey(sessionId, accessScope);

  if (!sessionKey) {
    return null;
  }

  await initializeSessionMemoryStore();
  const store = getSessionMemoryStore();
  const docLabels = documents.map((document) => document.fileName);
  const documentScope = documentScopeOf(documents);
  const nextMessages = [
    {
      role: "user",
      text: trimMemoryText(query, 400),
      resolvedQuery:
        resolvedQuery && resolvedQuery !== query
          ? trimMemoryText(resolvedQuery, 500)
          : null,
      docLabels,
      documentScope,
    },
    {
      role: "assistant",
      text: trimMemoryText(answer),
      docLabels,
      documentScope,
      routeMode,
    },
  ];

  // One store call, not a read then a write: two turns of one session recorded
  // at once would otherwise keep only one.
  return store.append
    ? store.append({
        sessionId: sessionKey,
        messages: nextMessages,
        updatedAt: Date.now(),
      })
    : null;
};

export const clearSessionMemory = async (sessionId, accessScope = null) => {
  const sessionKey = resolveSessionMemoryKey(sessionId, accessScope);

  if (!sessionKey) {
    return false;
  }

  await initializeSessionMemoryStore();
  const store = getSessionMemoryStore();
  return store.delete ? store.delete(sessionKey) : false;
};

/**
 * The session store the tenant erase and export use (rag/tenant-records.js
 * calls), with why it may not be usable: `not_configured` when the default
 * PostgreSQL store has no database, `unsupported` when a configured store
 * keeps no owner for its sessions.
 */
export const getSessionMemoryTenantRecordStore = () => {
  if (configuredSessionMemoryStore) {
    return typeof configuredSessionMemoryStore.countTenantRecords === "function"
      ? { status: "ok", store: configuredSessionMemoryStore }
      : { status: "unsupported", store: null };
  }

  return isPostgresConfigured()
    ? { status: "ok", store: getSessionMemoryStore() }
    : { status: "not_configured", store: null };
};

export const resetSessionMemory = () => {
  sessionMemoryInitialized = false;
  lastSessionCleanupAt = 0;
};

export const resetSessionMemoryStore = async () => {
  const store = configuredSessionMemoryStore;

  if (store?.reset) {
    await store.reset();
  }

  configuredSessionMemoryStore = null;
  resetSessionMemory();
};
