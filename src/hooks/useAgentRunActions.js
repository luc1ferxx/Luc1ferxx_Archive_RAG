import { useCallback } from "react";
import { message } from "antd";
import {
  fetchAgentRun,
  requestAgentRunAction,
  requestAgentRunRecoveryAction,
  requestAgentRunStepRetry,
} from "../archiveApi";
import { getRecoveryActionSuccessMessage } from "../components/workbenchFormatters";

const getBackendMessage = (error, fallbackMessage) =>
  error.response?.data?.error ?? fallbackMessage;

// The document card of a plain to-do holds the approval question: it too must
// say how the approval ended. Beside a document answer it stays.
const replaceAnswer = (answer = {}, text) => ({
  ...answer,
  agentAnswer: text,
  ...(answer.ragAnswer && answer.ragAnswer === answer.clarification?.question && { ragAnswer: text }),
});

const buildAgentRunActionAnswer = (currentAnswer = {}, result = {}) => {
  const run = result?.run;
  const nextAnswer = result?.response
    ? {
        ...result.response,
      }
    : {
        ...currentAnswer,
      };

  // A contract task's approval reads no document again: it answers with its
  // plan's evidence rows, which hold no quote, and without the skills, queries
  // and evidence summary of the reading. The turn has them all.
  if (nextAnswer.agentTaskPlan && currentAnswer?.ragSources?.length) {
    Object.assign(nextAnswer, {
      agentObservability: {
        ...currentAnswer.agentObservability,
        ...nextAnswer.agentObservability,
      },
      agentSkills: currentAnswer.agentSkills,
      agentWorkingMemory: currentAnswer.agentWorkingMemory,
      ragEvidenceSummary: currentAnswer.ragEvidenceSummary,
      ragSources: currentAnswer.ragSources,
    });
  }

  // A web search answers beside the documents: their card keeps what it says.
  // While it only repeats the agent card, it holds no answer of its own.
  if (nextAnswer.agentMode === "web" && currentAnswer.ragAnswer !== currentAnswer.agentAnswer) {
    Object.assign(
      nextAnswer,
      Object.fromEntries(Object.entries(currentAnswer).filter(([key]) => key.startsWith("rag")))
    );
  }

  // A decision may return only the run. Both projections must then replace
  // the plan that was waiting for approval on the original turn, and so must
  // the answer, which is the plan's goals in every state: the comparison
  // stays, the to-do's line says how it ended.
  const plan = run?.result?.agentTaskPlan;
  const planAnswer = plan?.goals?.map((goal) => goal.summary).join("\n");

  return {
    ...nextAnswer,
    ...(plan && {
      agentTaskPlan: plan,
      agentObservability: { ...nextAnswer.agentObservability, taskPlan: plan },
    }),
    ...(planAnswer && { agentAnswer: planAnswer, ragAnswer: planAnswer }),
    agentRunRecovery: run?.recovery ?? nextAnswer.agentRunRecovery,
    agentRunStatus: run?.status ?? nextAnswer.agentRunStatus,
    agentRunSteps: run?.steps ?? nextAnswer.agentRunSteps,
    approvalGates: run?.approvalGates ?? nextAnswer.approvalGates,
  };
};

// A failed action can still have moved the run (an approved capability ran
// and failed, a gate was decided elsewhere, a failed retry added a failed
// step): show the run as the server holds it on the turn that holds it.
// Unread, the turn stays as it was.
const showRunAsServerHolds = async (
  runId,
  updateTurnByRunId,
  adjustAnswer = (answer) => answer
) => {
  const run = await fetchAgentRun(runId).catch(() => null);

  if (run) {
    updateTurnByRunId(runId, (currentTurn) => ({
      ...currentTurn,
      answer: adjustAnswer(
        buildAgentRunActionAnswer(currentTurn.answer, { run }),
        run
      ),
    }));
  }
};

export const useAgentRunActions = ({
  conversation,
  refreshAgentRunRecovery,
  refreshTaskLog,
  setIsLoading,
  setSelectedSource,
  updateTurnByRunId,
  t,
}) => {
  const handleAgentApprovalAction = useCallback(
    async ({ action, gate, turnIndex }) => {
      const turn = conversation[turnIndex];
      const runId = turn?.answer?.agentRunId;
      const approvalObjectHash =
        typeof gate?.approvalObjectHash === "string"
          ? gate.approvalObjectHash.trim()
          : "";
      const gateId = typeof gate?.id === "string" ? gate.id.trim() : "";

      if (!runId || !gateId || !approvalObjectHash) {
        message.error(t("app.approvalMissing"));
        return;
      }

      setIsLoading(true);

      try {
        const result = await requestAgentRunAction(runId, action, {
          approvalObjectHash,
          gateId,
        });

        // An approval that ran the Capability carries the run's answer. A
        // denial returns the run alone.
        if (action === "approve" && result?.response) {
          const nextAnswer = buildAgentRunActionAnswer(turn.answer, result);

          if (
            updateTurnByRunId(runId, {
              question: turn.question,
              answer: nextAnswer,
            })
          ) {
            setSelectedSource(nextAnswer?.ragSources?.[0] ?? null);
          }
          message.success(t("app.approvalRecorded"));
          return;
        }

        updateTurnByRunId(runId, (currentTurn) => ({
          ...currentTurn,
          answer: {
            ...buildAgentRunActionAnswer(
              replaceAnswer(currentTurn.answer, t("app.approvalDeniedAnswer")),
              { run: result?.run }
            ),
            agentRunSteps: result?.run?.steps ?? [],
            approvalGates: result?.run?.approvalGates ?? [],
            clarification: {
              ...(currentTurn.answer?.clarification ?? {}),
              needed: false,
            },
          },
        }));
        message.info(t("app.approvalDenied"));
      } catch (error) {
        const backendMessage =
          getBackendMessage(error, t("app.approvalMissing"));
        message.error(backendMessage);

        // Unread, the turn keeps its usable gate; a run no longer waiting no
        // longer asks for the approval.
        await showRunAsServerHolds(runId, updateTurnByRunId, (answer, run) =>
          run.status === "waiting_for_user"
            ? answer
            : {
                ...replaceAnswer(
                  answer,
                  // The first request went through and only its reply was lost:
                  // the run holds the answer.
                  (run.status === "completed" && !run.result?.approvalDenied && run.result?.answer) ||
                    [
                      run.result?.agentTaskPlan && answer.agentAnswer,
                      t("app.approvalNotCompletedAnswer", { reason: backendMessage }),
                    ]
                      .filter(Boolean)
                      .join("\n")
                ),
                clarification: { ...(answer.clarification ?? {}), needed: false },
              }
        );
      } finally {
        // Whether the decision went through or not, the run may have joined
        // or left the recovery list, and an approved step may have created a
        // to-do, which starts no task poll of its own.
        await Promise.all([refreshAgentRunRecovery(), refreshTaskLog?.()]);
        setIsLoading(false);
      }
    },
    [
      conversation,
      refreshAgentRunRecovery,
      refreshTaskLog,
      setIsLoading,
      setSelectedSource,
      updateTurnByRunId,
      t,
    ]
  );

  const handleAgentStepRetry = useCallback(
    async ({ step, turnIndex }) => {
      const turn = conversation[turnIndex];
      const runId = turn?.answer?.agentRunId;

      if (!runId || !step?.id) {
        message.error(t("app.retryMissing"));
        return;
      }

      setIsLoading(true);

      try {
        const result = await requestAgentRunStepRetry(runId, step.id);
        const nextAnswer = buildAgentRunActionAnswer(turn.answer, result);

        if (
          updateTurnByRunId(runId, {
            question: turn.question,
            answer: nextAnswer,
          })
        ) {
          setSelectedSource(nextAnswer?.ragSources?.[0] ?? null);
        }
        message.success(t("app.retryComplete"));
      } catch (error) {
        const backendMessage =
          getBackendMessage(error, t("app.retryFailed"));
        message.error(backendMessage);
        await showRunAsServerHolds(runId, updateTurnByRunId);
      } finally {
        // A failed retry adds a failed step, which the recovery card's Retry
        // must name next; a retried Capability may have created a task.
        await Promise.all([refreshAgentRunRecovery(), refreshTaskLog?.()]);
        setIsLoading(false);
      }
    },
    [
      conversation,
      refreshAgentRunRecovery,
      refreshTaskLog,
      setIsLoading,
      setSelectedSource,
      updateTurnByRunId,
      t,
    ]
  );

  const handleAgentRecoveryAction = useCallback(
    async ({ action, runId, stepId, turnIndex }) => {
      const resolvedRunId = runId?.trim();
      const resolvedTurnIndex = Number.isInteger(turnIndex)
        ? turnIndex
        : conversation.findIndex(
            (turn) => turn?.answer?.agentRunId === resolvedRunId
          );
      const turn =
        resolvedTurnIndex >= 0 ? conversation[resolvedTurnIndex] : null;

      if (!resolvedRunId || !action) {
        message.error(t("app.recoverMissing"));
        return;
      }

      setIsLoading(true);

      try {
        const payload = stepId
          ? {
              stepId,
            }
          : {};
        const result = await requestAgentRunRecoveryAction(
          resolvedRunId,
          action,
          payload
        );

        if (turn) {
          const nextAnswer = buildAgentRunActionAnswer(turn.answer, result);

          if (
            updateTurnByRunId(resolvedRunId, {
              question: turn.question,
              answer: nextAnswer,
            })
          ) {
            setSelectedSource(nextAnswer?.ragSources?.[0] ?? null);
          }
        }

        message.success(getRecoveryActionSuccessMessage(action, t));
      } catch (error) {
        const backendMessage =
          getBackendMessage(error, t("app.recoverFailed"));
        message.error(backendMessage);
        await showRunAsServerHolds(resolvedRunId, updateTurnByRunId);
      } finally {
        // As after a step retry: the card must name the run's new failed
        // step, and the retried Capability may have created a task.
        await Promise.all([refreshAgentRunRecovery(), refreshTaskLog?.()]);
        setIsLoading(false);
      }
    },
    [
      conversation,
      refreshAgentRunRecovery,
      refreshTaskLog,
      setIsLoading,
      setSelectedSource,
      updateTurnByRunId,
      t,
    ]
  );

  return {
    handleAgentApprovalAction,
    handleAgentRecoveryAction,
    handleAgentStepRetry,
  };
};
