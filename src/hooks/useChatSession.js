import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { requestSessionClear } from "../archiveApi";
import { createSessionId } from "../archiveSession";
import { getActiveWorkspaceId } from "../auth/workspaceSelection";

const CHAT_SESSION_STORAGE_PREFIX = "archive-rag.chat-session:";
const MAX_PERSISTED_TURNS = 20;

const compactTurnForStorage = (turn = {}) => {
  const answer = turn.answer && typeof turn.answer === "object" ? turn.answer : {};
  const { retrievedContexts, ...rest } = answer;
  return {
    question: String(turn.question ?? ""),
    answer: rest,
  };
};

const readStoredSession = (storageKey) => {
  if (!storageKey || typeof window === "undefined" || !window.sessionStorage) {
    return null;
  }

  try {
    const raw = window.sessionStorage.getItem(`${CHAT_SESSION_STORAGE_PREFIX}${storageKey}`);
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw);
    const conversation = Array.isArray(parsed?.conversation)
      ? parsed.conversation.filter(
          (turn) => turn && typeof turn === "object" && typeof turn.question === "string"
        )
      : [];
    const sessionId =
      typeof parsed?.sessionId === "string" && parsed.sessionId.trim()
        ? parsed.sessionId.trim()
        : null;

    return sessionId ? { conversation, sessionId } : null;
  } catch {
    return null;
  }
};

const writeStoredSession = (storageKey, value) => {
  if (!storageKey || typeof window === "undefined" || !window.sessionStorage) {
    return;
  }

  try {
    if (!value || (!value.conversation?.length && !value.sessionId)) {
      window.sessionStorage.removeItem(`${CHAT_SESSION_STORAGE_PREFIX}${storageKey}`);
      return;
    }

    window.sessionStorage.setItem(
      `${CHAT_SESSION_STORAGE_PREFIX}${storageKey}`,
      JSON.stringify({
        conversation: (value.conversation ?? [])
          .slice(-MAX_PERSISTED_TURNS)
          .map(compactTurnForStorage),
        sessionId: value.sessionId,
      })
    );
  } catch {
    // Ignore storage quota or private-mode failures.
  }
};

const removeStoredSession = (storageKey) => {
  if (!storageKey || typeof window === "undefined" || !window.sessionStorage) {
    return;
  }

  try {
    window.sessionStorage.removeItem(`${CHAT_SESSION_STORAGE_PREFIX}${storageKey}`);
  } catch {
    // Ignore storage failures.
  }
};

export const useChatSession = ({ storageKey } = {}) => {
  const effectiveStorageKey = storageKey ?? (getActiveWorkspaceId() || "default");
  const initialStored = useMemo(() => readStoredSession(effectiveStorageKey), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [conversation, setConversation] = useState(
    () => initialStored?.conversation ?? []
  );
  const conversationRef = useRef(conversation);
  const [activeTurnIndex, setActiveTurnIndex] = useState(() =>
    initialStored?.conversation?.length ? initialStored.conversation.length - 1 : null
  );
  const [isLoading, setLoading] = useState(false);
  const [sessionId, setSessionId] = useState(
    () => initialStored?.sessionId ?? createSessionId()
  );
  const chatRequestRef = useRef(null);
  const currentSessionId = useRef(sessionId);
  const previousStorageKeyRef = useRef(effectiveStorageKey);

  conversationRef.current = conversation;

  useEffect(() => {
    if (previousStorageKeyRef.current === effectiveStorageKey) {
      return;
    }

    previousStorageKeyRef.current = effectiveStorageKey;
    const restored = readStoredSession(effectiveStorageKey);
    const nextSessionId = restored?.sessionId ?? createSessionId();
    const nextConversation = restored?.conversation ?? [];
    currentSessionId.current = nextSessionId;
    conversationRef.current = nextConversation;
    setSessionId(nextSessionId);
    setConversation(nextConversation);
    setActiveTurnIndex(nextConversation.length > 0 ? nextConversation.length - 1 : null);
  }, [effectiveStorageKey]);

  useEffect(() => {
    if (conversation.length === 0) {
      removeStoredSession(effectiveStorageKey);
      return;
    }

    writeStoredSession(effectiveStorageKey, { conversation, sessionId });
  }, [conversation, effectiveStorageKey, sessionId]);

  // An approval or retry can finish after the new session starts streaming.
  const setIsLoading = useCallback((value) => {
    if (currentSessionId.current === sessionId) setLoading(value);
  }, [sessionId]);

  // A question box that unmounts leaves this request running (Home, when the
  // workbench opens): it ends with the app, as on a workspace switch.
  useEffect(() => () => chatRequestRef.current?.abort(), []);

  useEffect(() => {
    if (conversation.length === 0) {
      setActiveTurnIndex(null);
      return;
    }

    if (activeTurnIndex === null || activeTurnIndex >= conversation.length) {
      setActiveTurnIndex(conversation.length - 1);
    }
  }, [activeTurnIndex, conversation]);

  const resetConversation = useCallback(() => {
    conversationRef.current = [];
    setConversation([]);
    setActiveTurnIndex(null);
    removeStoredSession(effectiveStorageKey);
  }, [effectiveStorageKey]);

  const rotateSession = useCallback(async () => {
    // Invalidate the stream synchronously, even before React commits the new
    // session. Clearing the old server memory can finish in any order.
    chatRequestRef.current?.abort();
    chatRequestRef.current = null;
    setLoading(false);
    const previousSessionId = currentSessionId.current;
    const nextSessionId = createSessionId();
    currentSessionId.current = nextSessionId;
    setSessionId(nextSessionId);
    removeStoredSession(effectiveStorageKey);

    try {
      await requestSessionClear(previousSessionId);
    } catch (error) {
      console.error("Failed to clear persisted session memory:", error);
    }
  }, [effectiveStorageKey]);

  const addConversationTurn = useCallback(
    (question, answer) => {
      setConversation((prev) => [...prev, { question, answer }]);
      setActiveTurnIndex(conversation.length);
    },
    [conversation.length]
  );

  const mergePendingApprovalTurns = useCallback((runs = []) => {
    if (!Array.isArray(runs) || runs.length === 0) {
      return;
    }

    setConversation((prev) => {
      let changed = false;
      const next = [...prev];

      for (const run of runs) {
        if (!run?.runId) {
          continue;
        }

        const pendingGates = (Array.isArray(run.approvalGates) ? run.approvalGates : []).filter(
          (gate) => (gate?.status ?? "pending") === "pending"
        );

        if (pendingGates.length === 0) {
          continue;
        }

        const existingIndex = next.findIndex(
          (turn) => turn.answer?.agentRunId === run.runId
        );
        const restoredAnswer = {
          agentAnswer: run.goal || "",
          agentMode: "clarification",
          agentRunId: run.runId,
          agentRunStatus: run.status ?? "waiting_for_user",
          agentRunSteps: Array.isArray(run.steps) ? run.steps : [],
          agentTrace: [],
          approvalGates: run.approvalGates ?? pendingGates,
          clarification: {
            needed: true,
            reason: "capability_approval_required",
            question: null,
            detail: {
              approvalGate: pendingGates[0],
              approvalGates: pendingGates,
            },
          },
          mcpAnswer: "",
          ragAnswer: "",
          ragGapPlan: null,
          ragSources: [],
        };

        if (existingIndex >= 0) {
          const existingTurn = next[existingIndex];
          if (existingTurn.answer?.agentRunStatus !== restoredAnswer.agentRunStatus) {
            next[existingIndex] = {
              ...existingTurn,
              answer: {
                ...existingTurn.answer,
                agentRunStatus: restoredAnswer.agentRunStatus,
                approvalGates: restoredAnswer.approvalGates,
              },
            };
            changed = true;
          }
          continue;
        }

        next.push({
          question: run.goal || "",
          answer: restoredAnswer,
        });
        changed = true;
      }

      return changed ? next : prev;
    });
  }, []);

  // A run's result lands after an await, when New chat, a removed document or
  // a cleared workspace may have emptied the conversation and a new question
  // taken the run's old position: the turn is found by run id, and false
  // means it is gone.
  const updateTurnByRunId = useCallback((runId, updater) => {
    const turnIndex = conversationRef.current.findIndex(
      (turn) => turn.answer?.agentRunId === runId
    );

    if (turnIndex < 0) {
      return false;
    }

    setConversation((prev) =>
      prev.map((turn) => {
        if (turn.answer?.agentRunId !== runId) {
          return turn;
        }

        return typeof updater === "function" ? updater(turn) : updater;
      })
    );
    setActiveTurnIndex(turnIndex);
    return true;
  }, []);

  const currentTurn = useMemo(
    () =>
      activeTurnIndex !== null && conversation[activeTurnIndex]
        ? conversation[activeTurnIndex]
        : conversation[conversation.length - 1] ?? null,
    [activeTurnIndex, conversation]
  );

  return {
    activeTurnIndex,
    addConversationTurn,
    chatRequestRef,
    conversation,
    currentTurn,
    isLoading,
    mergePendingApprovalTurns,
    resetConversation,
    rotateSession,
    sessionId,
    setActiveTurnIndex,
    setIsLoading,
    updateTurnByRunId,
  };
};
