import { Router } from "express";
import { z } from "zod";

import { getRequestAccessScope } from "../auth.js";
import {
  getChatMaxDocIds,
  getChatMaxIdChars,
  getChatMaxQuestionChars,
} from "../rag/config.js";
import { describeAgentRequestFailure } from "../rag/dependency-outage.js";
import { streamAgentRun, toAgentStreamFrame } from "../rag/langgraph/agent-stream.js";
import { toDatabaseTenant } from "../rag/postgres-tenant.js";
import {
  DEFAULT_CHAT_TIMEOUT_MS,
  isAgentCancelOnDisconnectEnabled,
  runAgentRequestWithCancellation,
} from "../rag/request-deadline.js";
import { recordTenantUsage, TENANT_USAGE_METRICS } from "../rag/tenant-usage.js";

import { parseDocIds, resolveScopedUserId, serializeError, toErrorStatus } from "./helpers.js";
import {
  boundedIdList,
  boundedRequiredTrimmedString,
  optionalBoundedString,
  parseOrRespond,
} from "./validation.js";

// Every field parseChatRequest reads, bounded (CHAT_MAX_QUESTION_CHARS,
// CHAT_MAX_DOC_IDS, CHAT_MAX_ID_CHARS) and type-checked: a docIds entry or a
// sessionId that is not a string used to throw before the handler's try
// block, an unhandled rejection that ended the process.
const chatRequestSchema = z.object({
  question: boundedRequiredTrimmedString("Question is required.", {
    field: "Question",
    maxLength: getChatMaxQuestionChars,
  }),
  docIds: boundedIdList("docIds", {
    maxCount: getChatMaxDocIds,
    maxLength: getChatMaxIdChars,
  }),
  docId: optionalBoundedString("docId", { maxLength: getChatMaxIdChars }),
  sessionId: optionalBoundedString("sessionId", { maxLength: getChatMaxIdChars }),
  // The page's Stop button closes the connection: true makes that end the run.
  cancelOnDisconnect: z.boolean("cancelOnDisconnect must be true or false.").optional(),
});

/**
 * The /chat and /chat/stream request check: the question, docIds / docId and
 * sessionId from the JSON body. Answers 400 and returns null when it fails.
 * Exported so the public edge of a split deployment
 * (rag/agent-service/edge-router.js) refuses the same requests before
 * forwarding them to the agent tier.
 */
export const validateChatRequest = (req, res) => parseOrRespond(chatRequestSchema, req.body, res);

/**
 * The answer for an agent request that failed: a cancellation (the deadline
 * passed: 504 AGENT_DEADLINE_EXCEEDED; the client left: 499) or a dependency
 * outage (503 AGENT_DEPENDENCY_UNAVAILABLE / 504 AGENT_DEPENDENCY_TIMEOUT
 * with Retry-After) gets its stable code and retryable flag
 * (rag/dependency-outage.js); any other error answers { error } as every
 * route does (helpers.js serializeError and toErrorStatus). Shared by /chat,
 * /chat/stream and the agent-run action route.
 */
export const describeAgentRouteError = (error, fallbackMessage) =>
  describeAgentRequestFailure(error) ?? {
    body: { error: serializeError(error, fallbackMessage) },
    headers: {},
    status: toErrorStatus(error),
  };

export const sendAgentRouteError = (res, error, fallbackMessage) => {
  const { body, headers, status } = describeAgentRouteError(error, fallbackMessage);

  if (res.headersSent || res.destroyed) {
    return res.end?.();
  }

  return res.status(status).set(headers).json(body);
};

export const createChatRouter = (services) => {
  const router = Router();
  const {
    agentBudget,
    agentRunService,
    arxivImportService,
    buildChatResponse,
    capabilityRegistry,
    dagPlannerAdapter,
    executionPlannerAdapter,
    intentPlannerAdapter,
    ragService,
    replanAdapter,
    skillRegistry,
    webChatService,
  } = services;

  // Shared by /chat and /chat/stream: validation, scope, and the one agent entry
  // point, so the two responses can never disagree about what was answered.
  const parseChatRequest = (req, res) => {
    const payload = req.body;
    const parsed = validateChatRequest(req, res);
    if (!parsed) return null;
    const accessScope = getRequestAccessScope(req);

    return {
      accessScope,
      cancelOnDisconnect: parsed.cancelOnDisconnect === true,
      docIds: parseDocIds(payload.docIds, payload.docId),
      question: parsed.question,
      sessionId: payload.sessionId?.trim() || null,
      userId: resolveScopedUserId(req, payload.userId) || null,
    };
  };

  // One chat request in the tenant usage ledger (rag/tenant-usage.js; in
  // memory, flushed later), whatever the answer was.
  const answer = (request) => {
    recordTenantUsage(toDatabaseTenant(request.accessScope), {
      [TENANT_USAGE_METRICS.chatRequests]: 1,
    });

    return answerRequest(request);
  };

  const answerRequest = ({ cancelOnDisconnect, ...request }) =>
    buildChatResponse({
      agentBudget,
      agentRunService,
      arxivImportService,
      capabilityRegistry,
      ragService,
      webChatService,
      ...request,
      dagPlannerAdapter,
      executionPlannerAdapter,
      intentPlannerAdapter,
      replanAdapter,
      skillRegistry,
    });

  // Each request runs under its deadline (the calling tier's, in a split
  // deployment, AGENT_REQUEST_TIMEOUT_MS, or five minutes) and is cancelled
  // when its client leaves if the client asked for that or
  // AGENT_CANCEL_ON_DISCONNECT is on (rag/request-deadline.js).
  const runBound = (req, res, request, work) =>
    runAgentRequestWithCancellation(req, res, work, {
      cancelOnDisconnect: request.cancelOnDisconnect || isAgentCancelOnDisconnectEnabled(),
      defaultTimeoutMs: DEFAULT_CHAT_TIMEOUT_MS,
    });

  const handleChatRequest = async (req, res) => {
    const request = parseChatRequest(req, res);
    if (!request) return;

    try {
      const response = await runBound(req, res, request, () => answer(request));

      return res.status(response.status).json(response.body);
    } catch (error) {
      return sendAgentRouteError(res, error, "Failed to answer the question.");
    }
  };

  // Server-sent events: one trace_step event per agent step as it is recorded,
  // then a result event carrying exactly the /chat status and body, then done.
  // A run that ends in a cancellation or a dependency outage sends an error
  // event with the stable code (and retryable, retryAfterSeconds for an
  // outage) instead, then done. A client that disconnects stops receiving
  // events; the run itself finishes, or with cancelOnDisconnect stops at its
  // next safe point and ends canceled -- never half-written, since every step
  // it started settles first.
  const handleChatStreamRequest = async (req, res) => {
    const request = parseChatRequest(req, res);
    if (!request) return;

    res.status(200).set({
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
      // Stops reverse proxies such as nginx from buffering the stream.
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    let open = true;
    // The response's close, not the request's: current Node emits close on the
    // request as soon as its body has been read, so a listener there either
    // never fires or fires before the run starts, depending on how many async
    // hops the middleware took. The response closes when the client goes away
    // (or once it has ended).
    res.on("close", () => {
      open = false;
    });
    const send = (event, data) => {
      if (open) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    // A comment line every 15 s keeps idle proxies from closing a slow run.
    const heartbeat = setInterval(() => {
      if (open) res.write(": keep-alive\n\n");
    }, 15000);
    const fallbackMessage = "Failed to answer the question.";
    let doneSent = false;

    try {
      // The events, the result (or the error) and done come out of one
      // generator (rag/langgraph/agent-stream.js): it binds the event sink
      // around the whole run, so the planner steps, the steps of the outer
      // plan (and of a custom-Skill DAG inside it) and the finalizer step
      // reach the client in emission order, and it refuses a LangSmith tracer
      // before the run exists. The outer plan graph relays its stages' events
      // (a custom-Skill DAG's among them) through LangGraph's custom stream
      // into that sink.
      await runBound(req, res, request, async () => {
        const events = streamAgentRun({
          answer: () => answer(request),
          describeError: describeAgentRouteError,
          fallbackMessage,
        });

        for await (const event of events) {
          const frame = toAgentStreamFrame(event);

          send(frame.event, frame.data);
          doneSent ||= frame.event === "done";
        }
      });
    } catch (error) {
      const { body, status } = describeAgentRouteError(error, fallbackMessage);

      send("error", { ...body, status });
    } finally {
      clearInterval(heartbeat);

      if (!doneSent) {
        send("done", {});
      }

      res.end();
    }
  };

  // POST only: asking starts an agent run (a run record, session and memory
  // writes, model calls), and any page can make a browser send a GET, with no
  // Origin, from an <img> tag.
  router.post("/chat", handleChatRequest);
  router.post("/chat/stream", handleChatStreamRequest);

  return router;
};
