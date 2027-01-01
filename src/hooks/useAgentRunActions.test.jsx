import { act, render, renderHook, screen } from "@testing-library/react";
import { vi } from "vitest";
import { createTranslator } from "../archiveI18n";
import { writeStoredChat } from "../archiveSession";
import RenderQA from "../components/RenderQA";
import { buildEvidenceSpineModel } from "../components/evidenceSpine";
import { useAgentRunActions } from "./useAgentRunActions";
import { useChatSession } from "./useChatSession";

const messageError = vi.fn();
const messageInfo = vi.fn();
const messageSuccess = vi.fn();

let fetchAgentRunMock;
let requestAgentRunActionMock;
let requestAgentRunRecoveryActionMock;
let requestAgentRunStepRetryMock;

vi.mock("antd", () => ({
  message: {
    error: (...args) => messageError(...args),
    info: (...args) => messageInfo(...args),
    success: (...args) => messageSuccess(...args),
  },
}));

vi.mock("../archiveApi", () => ({
  fetchAgentRun: (...args) => fetchAgentRunMock(...args),
  requestAgentRunAction: (...args) => requestAgentRunActionMock(...args),
  requestAgentRunRecoveryAction: (...args) =>
    requestAgentRunRecoveryActionMock(...args),
  requestAgentRunStepRetry: (...args) => requestAgentRunStepRetryMock(...args),
}));

const APPROVAL_OBJECT_HASH = `sha256:${"a".repeat(64)}`;

// The hook on the real chat session, whose conversation holds one turn with
// this answer, or none (the page after a reload).
const renderWithSession = (answer, owner = null) => {
  const refreshAgentRunRecovery = vi.fn().mockResolvedValue([]);
  const refreshTaskLog = vi.fn().mockResolvedValue([]);
  const setSelectedSource = vi.fn();
  const { result } = renderHook(() => {
    const session = useChatSession(owner);

    return {
      actions: useAgentRunActions({
        ...session,
        refreshAgentRunRecovery,
        refreshTaskLog,
        setSelectedSource,
        t: (key) => key,
      }),
      session,
    };
  });

  if (answer) {
    act(() => {
      result.current.session.addConversationTurn("Search the web.", answer);
    });
  }

  return { refreshAgentRunRecovery, refreshTaskLog, result, setSelectedSource };
};

const createHookDependencies = () => ({
  conversation: [
    {
      answer: {
        agentRunId: "run-1",
      },
      question: "Search the web.",
    },
  ],
  refreshAgentRunRecovery: vi.fn().mockResolvedValue([]),
  setIsLoading: vi.fn(),
  setSelectedSource: vi.fn(),
  t: (key) => key,
  updateTurnByRunId: vi.fn(),
});

beforeEach(() => {
  fetchAgentRunMock = vi.fn();
  requestAgentRunActionMock = vi.fn();
  requestAgentRunRecoveryActionMock = vi.fn();
  requestAgentRunStepRetryMock = vi.fn();
  messageError.mockReset();
  messageInfo.mockReset();
  messageSuccess.mockReset();
});

describe("useAgentRunActions capability approval binding", () => {
  it("sends the gate id and approval object hash when approving", async () => {
    requestAgentRunActionMock.mockResolvedValue({
      response: {
        agentAnswer: "Approved result.",
      },
      run: {
        approvalGates: [],
        status: "completed",
        steps: [],
      },
    });
    const dependencies = createHookDependencies();
    const { result } = renderHook(() => useAgentRunActions(dependencies));

    await act(async () => {
      await result.current.handleAgentApprovalAction({
        action: "approve",
        gate: {
          approvalObjectHash: APPROVAL_OBJECT_HASH,
          id: "approval:web.search:1.0.0",
        },
        turnIndex: 0,
      });
    });

    expect(requestAgentRunActionMock).toHaveBeenCalledWith(
      "run-1",
      "approve",
      {
        approvalObjectHash: APPROVAL_OBJECT_HASH,
        gateId: "approval:web.search:1.0.0",
      }
    );
  });

  it("sends the gate id and approval object hash when denying", async () => {
    requestAgentRunActionMock.mockResolvedValue({
      run: {
        approvalGates: [],
        status: "completed",
        steps: [],
      },
    });
    const dependencies = createHookDependencies();
    const { result } = renderHook(() => useAgentRunActions(dependencies));

    await act(async () => {
      await result.current.handleAgentApprovalAction({
        action: "deny",
        gate: {
          approvalObjectHash: APPROVAL_OBJECT_HASH,
          id: "approval:web.search:1.0.0",
        },
        turnIndex: 0,
      });
    });

    expect(requestAgentRunActionMock).toHaveBeenCalledWith("run-1", "deny", {
      approvalObjectHash: APPROVAL_OBJECT_HASH,
      gateId: "approval:web.search:1.0.0",
    });
  });

  it("shows the generic denial text: a denial returns the run alone", async () => {
    requestAgentRunActionMock.mockResolvedValue({
      run: { approvalGates: [], status: "completed", steps: [] },
    });
    const dependencies = createHookDependencies();
    const { result } = renderHook(() => useAgentRunActions(dependencies));

    await act(async () => {
      await result.current.handleAgentApprovalAction({
        action: "deny",
        gate: { approvalObjectHash: APPROVAL_OBJECT_HASH, id: "approval:web.search:1.0.0" },
        turnIndex: 0,
      });
    });

    const [, update] = dependencies.updateTurnByRunId.mock.calls[0];
    const nextTurn = update({ answer: { agentAnswer: "Approve Web Search?" }, question: "q" });
    expect(nextTurn.answer.agentAnswer).toBe("app.approvalDeniedAnswer");
    expect(nextTurn.answer.clarification.needed).toBe(false);
    expect(messageInfo).toHaveBeenCalledWith("app.approvalDenied");
  });

  it("replaces both plan snapshots on a run-only denial, and keeps the comparison", async () => {
    const plan = (status, summary) => ({
      goals: [
        { id: "compare", status: "completed", summary: "a.pdf 30 days, b.pdf 90 days." },
        { id: "task", status, summary },
      ],
    });
    const pending = plan("waiting_for_user", "Not created yet.");
    const skipped = plan("skipped", "Denied.");
    const gate = { approvalObjectHash: APPROVAL_OBJECT_HASH, id: "task-gate" };
    requestAgentRunActionMock.mockResolvedValue({
      run: { result: { agentTaskPlan: skipped }, status: "completed", steps: [] },
    });
    const { result } = renderWithSession({
      agentAnswer: "a.pdf 30 days, b.pdf 90 days.\nNot created yet.",
      agentRunId: "run-1",
      agentTaskPlan: pending,
      agentObservability: { taskPlan: pending, budget: { used: {} } },
      ragAnswer: "a.pdf 30 days, b.pdf 90 days.\nNot created yet.",
    });
    await act(async () => {
      await result.current.actions.handleAgentApprovalAction({ action: "deny", gate, turnIndex: 0 });
    });
    const answer = result.current.session.currentTurn.answer;
    expect(answer.agentTaskPlan).toEqual(skipped);
    expect(answer.agentObservability).toEqual({ taskPlan: skipped, budget: { used: {} } });
    expect(answer.agentAnswer).toBe("a.pdf 30 days, b.pdf 90 days.\nDenied.");
    expect(answer.ragAnswer).toBe(answer.agentAnswer);
  });

  it.each([
    ["ends the document card's question too", "Approve Create Task?", "app.approvalDeniedAnswer"],
    ["leaves a document answer as it is", "Payment is due in 30 days.", "Payment is due in 30 days."],
  ])("a denied to-do %s", async (_name, ragAnswer, expected) => {
    requestAgentRunActionMock.mockResolvedValue({ run: { status: "completed", steps: [] } });
    const { result } = renderWithSession({
      agentAnswer: "Approve Create Task?",
      agentRunId: "run-1",
      clarification: { needed: true, question: "Approve Create Task?" },
      ragAnswer,
    });
    await act(async () => {
      await result.current.actions.handleAgentApprovalAction({
        action: "deny",
        gate: { approvalObjectHash: APPROVAL_OBJECT_HASH, id: "task-gate" },
        turnIndex: 0,
      });
    });
    expect(result.current.session.currentTurn.answer).toMatchObject({
      agentAnswer: "app.approvalDeniedAnswer",
      ragAnswer: expected,
    });
  });

  it.each(["approve", "deny"])(
    "does not send a %s request when the approval object hash is missing",
    async (action) => {
      const dependencies = createHookDependencies();
      const { result } = renderHook(() => useAgentRunActions(dependencies));

      await act(async () => {
        await result.current.handleAgentApprovalAction({
          action,
          gate: {
            id: "approval:web.search:1.0.0",
          },
          turnIndex: 0,
        });
      });

      expect(requestAgentRunActionMock).not.toHaveBeenCalled();
      expect(dependencies.setIsLoading).not.toHaveBeenCalled();
      expect(messageError).toHaveBeenCalledWith("app.approvalMissing");
    }
  );
});

describe("useAgentRunActions with the chat session", () => {
  it("drops an approval that resolves after New chat, so the new turn at its old position is unchanged", async () => {
    let resolveApproval;
    requestAgentRunActionMock.mockReturnValue(
      new Promise((resolve) => {
        resolveApproval = resolve;
      })
    );
    const refreshAgentRunRecovery = vi.fn().mockResolvedValue([]);
    const setSelectedSource = vi.fn();
    const { result } = renderHook(() => {
      const session = useChatSession();

      return {
        actions: useAgentRunActions({
          ...session,
          refreshAgentRunRecovery,
          setSelectedSource,
          t: (key) => key,
        }),
        session,
      };
    });
    const newTurn = {
      answer: { agentAnswer: "New answer.", agentRunId: "run-2" },
      question: "A new question.",
    };
    let approval;

    act(() => {
      result.current.session.addConversationTurn("Search the web.", { agentRunId: "run-1" });
    });
    act(() => {
      approval = result.current.actions.handleAgentApprovalAction({
        action: "approve",
        gate: { approvalObjectHash: APPROVAL_OBJECT_HASH, id: "approval:web.search:1.0.0" },
        turnIndex: 0,
      });
    });
    // New chat empties the conversation; the next answer takes position 0.
    act(() => {
      result.current.session.resetConversation();
    });
    act(() => {
      result.current.session.addConversationTurn(newTurn.question, newTurn.answer);
    });
    await act(async () => {
      resolveApproval({
        response: {
          agentAnswer: "Approved result.",
          agentRunId: "run-1",
          ragSources: [{ docId: "doc-1" }],
        },
        run: { approvalGates: [], status: "completed", steps: [] },
      });
      await approval;
    });

    expect(result.current.session.conversation).toEqual([newTurn]);
    expect(setSelectedSource).not.toHaveBeenCalled();
    expect(messageSuccess).toHaveBeenCalledWith("app.approvalRecorded");
  });
});

describe("useAgentRunActions after a Capability ran", () => {
  // The approved capability_call step answers an approval and its own retry
  // alike (server/rag/agent-run-step-handlers/capability-steps.js).
  const RUN_ACTIONS = {
    approval: (actions) =>
      actions.handleAgentApprovalAction({
        action: "approve",
        gate: { approvalObjectHash: APPROVAL_OBJECT_HASH, id: "approval:task.create:1.0.0" },
        turnIndex: 0,
      }),
    "recovery retry": (actions) =>
      actions.handleAgentRecoveryAction({
        action: "retry_failed_step",
        runId: "run-1",
        stepId: "capability:task.create",
      }),
    "step retry": (actions) =>
      actions.handleAgentStepRetry({ step: { id: "capability:task.create" }, turnIndex: 0 }),
  };
  const run = async (action, { response = {}, turnAnswer = {} } = {}) => {
    const answered = {
      response: { agentAnswer: "The to-do was created.", agentRunId: "run-1", ...response },
      run: { approvalGates: [], status: "completed", steps: [] },
    };

    requestAgentRunActionMock.mockResolvedValue(answered);
    requestAgentRunRecoveryActionMock.mockResolvedValue(answered);
    requestAgentRunStepRetryMock.mockResolvedValue(answered);
    const rendered = renderWithSession({ agentRunId: "run-1", ...turnAnswer });

    await act(() => RUN_ACTIONS[action](rendered.result.current.actions));

    return rendered;
  };

  it.each(Object.keys(RUN_ACTIONS))(
    "asks for the task list again after the %s: the Capability may have created a to-do",
    async (action) => {
      const { refreshTaskLog } = await run(action);

      expect(refreshTaskLog).toHaveBeenCalledTimes(1);
    }
  );

  const QUOTED = [
    {
      chunkIndex: 3,
      docId: "doc-a",
      excerpt: "on thirty (30) days written notice",
      fileName: "a.pdf",
      pageNumber: 2,
      rank: 1,
    },
  ];
  // A contract task answers with its plan's evidence rows, which hold no quote.
  const PLAN_ROWS = [{ docId: "doc-a", fileName: "a.pdf", pageNumber: 2, rank: 1 }];

  it.each(Object.keys(RUN_ACTIONS))(
    "keeps the quotes behind a contract task's numbers after the %s",
    async (action) => {
      const { result, setSelectedSource } = await run(action, {
        response: { agentTaskPlan: { status: "completed" }, ragSources: PLAN_ROWS },
        turnAnswer: { ragSources: QUOTED },
      });

      expect(result.current.session.currentTurn.answer.ragSources).toEqual(QUOTED);
      expect(setSelectedSource).toHaveBeenLastCalledWith(QUOTED[0]);
    }
  );

  const SKILL = { label: "Document RAG", skillId: "document_rag", skillVersion: "1.0.0" };
  const WAITING_PLAN = { status: "waiting_for_user" };
  const COMPLETED_PLAN = { status: "completed" };
  const READ_ANSWER = {
    agentObservability: {
      budget: { used: { documentRagCalls: 1 } },
      executionLoop: { followUpsRun: 0 },
      executionPlanner: { selectedPlannerId: "deterministic", status: "selected" },
      selectedSkills: [SKILL],
      skills: [{ ...SKILL, attempts: 1, citationCount: 6, status: "completed" }],
      taskPlan: WAITING_PLAN,
    },
    agentSkills: [],
    agentTaskPlan: WAITING_PLAN,
    agentWorkingMemory: {
      checkedQueries: [{ label: "Compare contract clauses", queryId: "contract:read" }],
    },
    ragEvidenceSummary: {
      confident: true,
      docCoverage: { coveredDocIds: ["doc-a"], selectedDocIds: ["doc-a"] },
    },
    ragSources: QUOTED,
  };
  // What the approved step answers with in place of these fields.
  const THIN_EVIDENCE = {
    agentObservability: {
      agentMode: "capability",
      budget: { used: { documentRagCalls: 1 } },
      taskPlan: COMPLETED_PLAN,
    },
    agentSkills: [],
    agentWorkingMemory: {},
    ragEvidenceSummary: null,
    ragSources: PLAN_ROWS,
  };

  it.each(Object.keys(RUN_ACTIONS))(
    "shows a contract task's evidence as it was after the %s, with the server's plan and status",
    async (action) => {
      const evidencePanel = (answer) =>
        buildEvidenceSpineModel({
          answer,
          evidenceSummary: answer.ragEvidenceSummary,
          sourceCount: answer.ragSources.length,
          t: createTranslator("en"),
        });
      const { result } = await run(action, {
        response: { ...THIN_EVIDENCE, agentTaskPlan: COMPLETED_PLAN },
        turnAnswer: READ_ANSWER,
      });
      const { answer } = result.current.session.currentTurn;

      expect(evidencePanel(answer)).toEqual(evidencePanel(READ_ANSWER));
      expect(answer).toMatchObject({
        agentObservability: { agentMode: "capability", taskPlan: COMPLETED_PLAN },
        agentRunStatus: "completed",
        agentTaskPlan: COMPLETED_PLAN,
      });
    }
  );

  it("shows any other approved answer (an arXiv import) with the evidence it came with", async () => {
    const { result } = await run("approval", {
      response: THIN_EVIDENCE,
      turnAnswer: READ_ANSWER,
    });

    expect(result.current.session.currentTurn.answer).toMatchObject(THIN_EVIDENCE);
  });

  const WEB = { agentMode: "web", ragSources: [], ragEvidenceSummary: null };
  WEB.agentAnswer = WEB.mcpAnswer = WEB.ragAnswer = "Net 30 is usual.";

  it.each(Object.keys(RUN_ACTIONS))(
    "keeps the document answer and its sources beside the web answer after the %s",
    async (action) => {
      const read = { agentAnswer: "Approve Web Search?", ragAnswer: "45 days. [Source 1]", ragSources: QUOTED };
      const { result, setSelectedSource } = await run(action, { response: WEB, turnAnswer: read });

      expect(result.current.session.currentTurn.answer).toMatchObject({
        agentAnswer: WEB.agentAnswer,
        mcpAnswer: WEB.mcpAnswer,
        ragAnswer: read.ragAnswer,
        ragSources: QUOTED,
      });
      expect(setSelectedSource).toHaveBeenLastCalledWith(QUOTED[0]);
    }
  );

  it("fills the document card with the web answer when no document was read", async () => {
    const waiting = { agentAnswer: "Approve Web Search?", ragAnswer: "Approve Web Search?", ragSources: [] };
    const { result } = await run("approval", { response: WEB, turnAnswer: waiting });

    expect(result.current.session.currentTurn.answer).toMatchObject(WEB);
  });
});

describe("useAgentRunActions after a decision fails", () => {
  const PENDING_GATE = {
    approvalObjectHash: APPROVAL_OBJECT_HASH,
    capabilityLabel: "Web Search",
    id: "approval:web.search:1.0.0",
    status: "pending",
  };

  const renderWithPendingGate = () =>
    renderWithSession({
      agentAnswer: "Approve Web Search?",
      agentRunId: "run-1",
      agentRunStatus: "waiting_for_user",
      approvalGates: [PENDING_GATE],
    });

  it("shows the run as the server holds it: no gate to decide, the failed step and its reason", async () => {
    const reason = "Web search is not configured: SERPAPI_KEY is not set.";
    const failedStep = {
      error: { message: reason },
      id: "capability:web.search:approval:web.search:1.0.0",
      kind: "capability_call",
      label: "Web Search",
      status: "failed",
      type: "capability_call",
    };
    requestAgentRunActionMock.mockRejectedValue({
      response: { data: { error: reason }, status: 409 },
    });
    fetchAgentRunMock.mockResolvedValue({
      approvalGates: [{ ...PENDING_GATE, status: "approved" }],
      runId: "run-1",
      status: "failed",
      steps: [failedStep],
    });
    const { refreshAgentRunRecovery, result } = renderWithPendingGate();

    await act(async () => {
      await result.current.actions.handleAgentApprovalAction({
        action: "approve",
        gate: PENDING_GATE,
        turnIndex: 0,
      });
    });

    expect(messageError).toHaveBeenCalledWith(reason);
    expect(fetchAgentRunMock).toHaveBeenCalledWith("run-1");
    // The failed run joins the recovery list without a reload.
    expect(refreshAgentRunRecovery).toHaveBeenCalledTimes(1);

    render(
      <RenderQA
        conversation={result.current.session.conversation}
        onApprovalAction={vi.fn()}
        onStepRetry={vi.fn()}
      />
    );

    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    // The answer no longer asks for the approval it cannot take.
    expect(screen.queryByText("Approve Web Search?")).toBeNull();
    expect(result.current.session.conversation[0].answer.agentAnswer).toBe(
      "app.approvalNotCompletedAnswer"
    );
  });

  it("shows the finished run's answer when only the reply to the approval was lost", async () => {
    requestAgentRunActionMock.mockRejectedValue({
      response: { data: { error: "Agent run is not waiting for user input." }, status: 409 },
    });
    fetchAgentRunMock.mockResolvedValue({
      approvalGates: [{ ...PENDING_GATE, status: "approved" }],
      result: { answer: "Net 30 is usual." },
      runId: "run-1",
      status: "completed",
      steps: [],
    });
    const { result } = renderWithPendingGate();

    await act(() =>
      result.current.actions.handleAgentApprovalAction({ action: "approve", gate: PENDING_GATE, turnIndex: 0 })
    );

    expect(result.current.session.currentTurn.answer.agentAnswer).toBe("Net 30 is usual.");
  });

  it("keeps a contract task's comparison beside the reason its to-do failed", async () => {
    requestAgentRunActionMock.mockRejectedValue({
      response: { data: { error: "Storage failed." }, status: 500 },
    });
    fetchAgentRunMock.mockResolvedValue({
      result: {
        agentTaskPlan: {
          goals: [{ summary: "a.pdf 30 days, b.pdf 90 days." }, { summary: "Creating the task failed." }],
        },
        answer: "",
      },
      runId: "run-1",
      status: "failed",
      steps: [],
    });
    const { result } = renderWithPendingGate();

    await act(async () => {
      await result.current.actions.handleAgentApprovalAction({
        action: "approve",
        gate: PENDING_GATE,
        turnIndex: 0,
      });
    });

    expect(result.current.session.conversation[0].answer.agentAnswer).toBe(
      "a.pdf 30 days, b.pdf 90 days.\nCreating the task failed.\napp.approvalNotCompletedAnswer"
    );
  });

  it("offers no decision on a gate a canceled run left pending", async () => {
    requestAgentRunActionMock.mockRejectedValue({
      response: { data: { error: "Agent run is not waiting for user input." }, status: 409 },
    });
    // cancelRun (server/rag/agent-runs.js) sets the run's status and result
    // only: its gate stays pending.
    fetchAgentRunMock.mockResolvedValue({
      approvalGates: [PENDING_GATE],
      runId: "run-1",
      status: "canceled",
      steps: [],
    });
    const { result } = renderWithPendingGate();

    await act(async () => {
      await result.current.actions.handleAgentApprovalAction({
        action: "approve",
        gate: PENDING_GATE,
        turnIndex: 0,
      });
    });

    render(
      <RenderQA
        conversation={result.current.session.conversation}
        onApprovalAction={vi.fn()}
      />
    );

    expect(screen.getByText("Canceled")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  });

  it("keeps the gate usable while the run still waits, or cannot be read", async () => {
    requestAgentRunActionMock.mockRejectedValue(new Error("Network Error"));
    fetchAgentRunMock.mockResolvedValueOnce({
      approvalGates: [PENDING_GATE],
      runId: "run-1",
      status: "waiting_for_user",
      steps: [],
    });
    fetchAgentRunMock.mockRejectedValueOnce(new Error("Network Error"));
    const { refreshAgentRunRecovery, result } = renderWithPendingGate();

    for (const action of ["approve", "deny"]) {
      await act(async () => {
        await result.current.actions.handleAgentApprovalAction({
          action,
          gate: PENDING_GATE,
          turnIndex: 0,
        });
      });

      const { answer } = result.current.session.conversation[0];

      expect(answer.agentRunStatus).toBe("waiting_for_user");
      expect(answer.approvalGates).toEqual([PENDING_GATE]);
      expect(answer.agentAnswer).toBe("Approve Web Search?");
    }

    expect(messageError).toHaveBeenCalledWith("app.approvalMissing");
    expect(fetchAgentRunMock).toHaveBeenCalledTimes(2);
    expect(refreshAgentRunRecovery).toHaveBeenCalledTimes(2);
  });
});

describe("useAgentRunActions after a retry fails", () => {
  const reason = "Web search is not configured: SERPAPI_KEY is not set.";
  const FAILED_STEP = {
    error: { message: reason },
    id: "capability:web.search:approval:web.search:1.0.0",
    kind: "capability_call",
    label: "Web Search",
    status: "failed",
    type: "capability_call",
  };
  const FAILED_ANSWER = {
    agentAnswer: "",
    agentRunId: "run-1",
    agentRunStatus: "failed",
    agentRunSteps: [FAILED_STEP],
  };
  // The server's run after the refused retry: the retry added its own failed
  // step, which the recovery card's Retry names next.
  const RUN_AFTER_RETRY = {
    approvalGates: [],
    runId: "run-1",
    status: "failed",
    steps: [
      FAILED_STEP,
      { ...FAILED_STEP, id: `${FAILED_STEP.id}:retry:2`, retryOfStepId: FAILED_STEP.id },
    ],
  };
  const RETRIES = {
    // The recovery card in the sidebar names no turn.
    "recovery retry": (actions) =>
      actions.handleAgentRecoveryAction({
        action: "retry_failed_step",
        runId: "run-1",
        stepId: FAILED_STEP.id,
      }),
    // Retry in the chat turn's run panel.
    "step retry": (actions) =>
      actions.handleAgentStepRetry({ step: FAILED_STEP, turnIndex: 0 }),
  };

  beforeEach(() => {
    const refusal = { response: { data: { error: reason }, status: 409 } };

    requestAgentRunRecoveryActionMock.mockRejectedValue(refusal);
    requestAgentRunStepRetryMock.mockRejectedValue(refusal);
  });

  it.each(Object.keys(RETRIES))(
    "a failed %s shows the run's new failed step on the turn and refreshes the recovery list",
    async (retry) => {
      fetchAgentRunMock.mockResolvedValue(RUN_AFTER_RETRY);
      const { refreshAgentRunRecovery, result } = renderWithSession(FAILED_ANSWER);

      await act(() => RETRIES[retry](result.current.actions));

      expect(messageError).toHaveBeenCalledWith(reason);
      expect(messageSuccess).not.toHaveBeenCalled();
      expect(fetchAgentRunMock).toHaveBeenCalledWith("run-1");
      expect(result.current.session.conversation[0].answer.agentRunSteps).toEqual(
        RUN_AFTER_RETRY.steps
      );
      expect(refreshAgentRunRecovery).toHaveBeenCalledTimes(1);
    }
  );

  it.each(Object.keys(RETRIES))(
    "a failed %s whose run cannot be read leaves the turn as it was and still refreshes the recovery list",
    async (retry) => {
      fetchAgentRunMock.mockRejectedValue(new Error("Network Error"));
      const { refreshAgentRunRecovery, result } = renderWithSession(FAILED_ANSWER);

      await act(() => RETRIES[retry](result.current.actions));

      expect(messageError).toHaveBeenCalledWith(reason);
      expect(fetchAgentRunMock).toHaveBeenCalledWith("run-1");
      // The same object: nothing replaced the turn.
      expect(result.current.session.conversation[0].answer).toBe(FAILED_ANSWER);
      expect(refreshAgentRunRecovery).toHaveBeenCalledTimes(1);
    }
  );

  it("a failed recovery retry for a run no turn holds (the card after a reload) refreshes the recovery list and does not throw", async () => {
    fetchAgentRunMock.mockResolvedValue(RUN_AFTER_RETRY);
    const { refreshAgentRunRecovery, result } = renderWithSession();

    await act(() =>
      expect(RETRIES["recovery retry"](result.current.actions)).resolves.toBeUndefined()
    );

    expect(messageError).toHaveBeenCalledWith(reason);
    expect(result.current.session.conversation).toEqual([]);
    expect(refreshAgentRunRecovery).toHaveBeenCalledTimes(1);
  });
});

describe("a chat brought back by a reload, whose approval was waiting", () => {
  const WAITING_ANSWER = {
    agentAnswer: "Approve Create Task?",
    agentRunId: "run-1",
    agentRunStatus: "waiting_for_user",
    approvalGates: [{ approvalObjectHash: APPROVAL_OBJECT_HASH, id: "gate-1", status: "pending" }],
    clarification: { needed: true, question: "Approve Create Task?" },
    ragAnswer: "Approve Create Task?",
  };
  const reload = async () => {
    writeStoredChat("w1:alice", {
      conversation: [{ answer: WAITING_ANSWER, question: "Remind me to call Bob." }],
      sessionId: "session-1",
    });

    let view;
    await act(async () => {
      view = renderWithSession(undefined, "w1:alice");
    });

    return view.result.current.session.conversation[0].answer;
  };

  it.each([
    [
      "the answer of an approval given in another tab",
      { result: { answer: "Recorded: call Bob." }, status: "completed" },
      "Recorded: call Bob.",
    ],
    ["a denial", { result: { approvalDenied: true }, status: "completed" }, "app.approvalDeniedAnswer"],
    ["how the run ended", { status: "canceled" }, "app.approvalNotCompletedAnswer"],
  ])("shows %s and asks no longer", async (_, run, text) => {
    fetchAgentRunMock.mockResolvedValue({ approvalGates: [], runId: "run-1", steps: [], ...run });

    expect(await reload()).toMatchObject({
      agentAnswer: text,
      agentRunStatus: run.status,
      approvalGates: [],
      clarification: { needed: false },
      ragAnswer: text,
    });
  });

  it("says that an approved action is still running, then shows its result", async () => {
    vi.useFakeTimers();

    try {
      const approvalGates = [{ ...WAITING_ANSWER.approvalGates[0], status: "approved" }];
      fetchAgentRunMock.mockResolvedValue({ approvalGates, runId: "run-1", status: "running", steps: [] });
      writeStoredChat("w1:alice", {
        conversation: [{ answer: WAITING_ANSWER, question: "Import https://example.com/a.pdf" }],
        sessionId: "session-1",
      });
      let view;
      await act(async () => {
        view = renderWithSession(undefined, "w1:alice");
      });
      const answer = () => view.result.current.session.conversation[0].answer;
      const running = { agentAnswer: "app.approvalRunning", clarification: { needed: false }, ragAnswer: "app.approvalRunning" };

      expect(answer()).toMatchObject(running);

      // One failed read does not end the waiting.
      fetchAgentRunMock.mockRejectedValueOnce(new Error("Network Error"));
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(answer()).toMatchObject(running);

      fetchAgentRunMock.mockResolvedValue({
        approvalGates,
        result: { answer: "Imported a.pdf." },
        runId: "run-1",
        status: "completed",
        steps: [],
      });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(answer()).toMatchObject({ agentAnswer: "Imported a.pdf.", agentRunStatus: "completed", ragAnswer: "Imported a.pdf." });

      const reads = fetchAgentRunMock.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchAgentRunMock).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks no longer when the server has lost the run", async () => {
    fetchAgentRunMock.mockRejectedValue({ response: { status: 404 } });

    expect(await reload()).toMatchObject({
      agentAnswer: "app.approvalNotCompletedAnswer",
      agentRunStatus: "failed",
      clarification: { needed: false },
    });
  });

  it("leaves a question the assistant asked back as it was", async () => {
    const question = { ...WAITING_ANSWER, agentAnswer: "What should the to-do say?", approvalGates: [] };
    writeStoredChat("w1:alice", { conversation: [{ answer: question, question: "加个待办" }], sessionId: "session-1" });
    let view;
    await act(async () => {
      view = renderWithSession(undefined, "w1:alice");
    });

    expect(fetchAgentRunMock).not.toHaveBeenCalled();
    expect(view.result.current.session.conversation[0].answer).toEqual(question);
  });

  it("keeps its buttons while the run still waits, or cannot be read", async () => {
    fetchAgentRunMock.mockResolvedValue({
      approvalGates: WAITING_ANSWER.approvalGates,
      runId: "run-1",
      status: "waiting_for_user",
      steps: [],
    });
    expect(await reload()).toMatchObject(WAITING_ANSWER);

    fetchAgentRunMock.mockRejectedValue(new Error("Network Error"));
    expect(await reload()).toEqual(WAITING_ANSWER);
  });
});
