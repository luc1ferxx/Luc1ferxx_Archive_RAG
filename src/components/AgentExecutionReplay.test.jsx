import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { vi } from "vitest";
import { createTranslator } from "../archiveI18n";
import { fetchAgentRun, fetchAgentRuns } from "../archiveApi";
import AgentRunCenter from "./AgentRunCenter";
import { getReplayModel } from "./agentReplayModel";
import RenderQA from "./RenderQA";
import { formatStepLabel } from "./workbenchFormatters";

vi.mock("../archiveApi", () => ({ fetchAgentRun: vi.fn(), fetchAgentRuns: vi.fn() }));

const budget = {
  run: { limits: { maxDurationMs: 4000, maxTokens: 1024 }, used: { durationMs: 654, tokens: 123 } },
};
const source = { rank: 1, docId: "a", fileName: "A.pdf", pageNumber: 4, excerpt: "30 days" };
const plan = {
  version: 1,
  goals: [
    {
      id: "compare",
      kind: "compare_documents",
      status: "completed",
      dependsOn: [],
      summary: "Compared two contracts.",
    },
    {
      id: "risk",
      kind: "risk_review",
      status: "completed",
      dependsOn: ["compare"],
      summary: "Notice periods differ.",
    },
    { id: "task", kind: "task.create", status: "waiting_for_user", dependsOn: ["risk", "compare"] },
  ],
  evidence: [
    {
      docId: "a",
      fileName: "A.pdf",
      field: "notice_days",
      status: "verified",
      value: 30,
      unit: "days",
      pageNumber: 4,
      sourceRank: 1,
    },
    {
      docId: "a",
      fileName: "A.pdf",
      field: "payment_days",
      status: "conflict",
      value: 99,
      unit: "days",
    },
    {
      docId: "b",
      fileName: "B.pdf",
      field: "notice_days",
      status: "verified",
      value: 45,
      unit: "days",
    },
    { docId: "b", fileName: "B.pdf", field: "payment_days", status: "missing" },
  ],
  replans: [
    {
      goalId: "compare",
      field: "notice_days",
      docIds: ["b"],
      before: 1,
      after: 0,
      status: "resolved",
      reason: "missing_evidence",
    },
  ],
  condition: { field: "notice_days", operator: "gt", threshold: 10, actual: 15, met: true },
};
const gate = {
  id: "gate:1",
  capabilityId: "task.create",
  capabilityLabel: "Create Task",
  status: "pending",
  approvalObjectHash: "bound",
};
const answer = {
  agentAnswer: "Two notice periods.",
  agentTaskPlan: plan,
  agentRunId: "run-1",
  agentRunStatus: "waiting_for_user",
  approvalGates: [gate],
  agentObservability: { budget },
  ragSources: [source],
};

test("the Chinese chat replay navigates dependencies, opens exact evidence and leaves approval to the bound gate", async () => {
  const onSelectTurn = vi.fn();
  const onSelectSource = vi.fn();
  const onApprovalAction = vi.fn();
  const chat = (response, isLoading = false) => (
    <RenderQA
      conversation={[{ question: "合同对比", answer: response }]}
      t={createTranslator("zh")}
      onSelectSource={onSelectSource}
      onSelectTurn={onSelectTurn}
      onApprovalAction={onApprovalAction}
      isLoading={isLoading}
    />
  );
  const { rerender } = render(chat(answer));
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(screen.getByText("执行回放"));
  const graph = await screen.findByRole("region", { name: "依赖图" });
  expect(graph.querySelectorAll("svg path")).toHaveLength(3);
  expect(within(graph).getByRole("button", { name: "上一个节点" })).toBeDisabled();
  fireEvent.click(within(graph).getByRole("button", { name: "下一个节点" }));
  expect(within(graph).getByText("依赖 对比文档")).toBeInTheDocument();
  expect(within(graph).getByText("Notice periods differ.")).toBeInTheDocument();
  fireEvent.click(within(graph).getByRole("button", { name: /创建任务/ }));
  expect(within(graph).getByRole("button", { name: "下一个节点" })).toBeDisabled();
  expect(onApprovalAction).not.toHaveBeenCalled();
  expect(onSelectTurn).not.toHaveBeenCalled();
  const matrix = within(screen.getByRole("table", { name: "文档证据矩阵" }));
  expect(matrix.getByText("30 天")).toBeInTheDocument();
  expect(matrix.getByText("有冲突")).toBeInTheDocument();
  expect(matrix.queryByText("99 天")).toBeNull();
  fireEvent.click(matrix.getByRole("button", { name: /A.pdf/ }));
  expect(onSelectTurn).toHaveBeenCalledWith(0);
  expect(onSelectSource).toHaveBeenCalledWith(source);
  expect(screen.getByText("证据缺口数 · 调整前 1 → 调整后 0")).toBeInTheDocument();
  expect(screen.getByText(/B.pdf · 通知期 · 缺少证据/)).toBeInTheDocument();
  expect(screen.getByText(/差值 15 天 · 条件 > 10 天 · 满足条件/)).toBeInTheDocument();
  // The replay and the approval card name the Capability as its step does.
  expect(screen.getByText("创建任务 · 待处理")).toBeInTheDocument();
  expect(
    within(document.querySelector(".archive-approval-panel")).getByText("创建任务")
  ).toBeInTheDocument();
  expect(screen.getByText("123 / 1024")).toBeInTheDocument();
  expect(screen.getByText("654 ms / 4000 ms")).toBeInTheDocument();
  rerender(chat(answer, true));
  expect(screen.getByRole("button", { name: "批准" })).toBeDisabled();
  rerender(chat(answer));
  fireEvent.click(screen.getByRole("button", { name: "批准" }));
  expect(onApprovalAction).toHaveBeenCalledWith({ action: "approve", gate, turnIndex: 0 });
  rerender(
    chat({
      ...answer,
      agentRunStatus: "completed",
      approvalGates: [{ ...gate, status: "approved" }],
      agentTaskPlan: {
        ...plan,
        goals: plan.goals.map((item) => ({ ...item, status: "completed" })),
      },
    })
  );
  expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  expect(within(graph).getByRole("button", { name: /创建任务.*已完成/ })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
});

test("history is lazy, read only and scoped to the selected run, including a legacy Skill graph", async () => {
  const snapshots = [
    {
      runId: "first",
      goal: "Compare",
      result: { agentTaskPlan: plan, budget },
      status: "waiting_for_user",
      approvalGates: [gate],
    },
    {
      runId: "old",
      goal: "Previous run",
      status: "completed",
      result: { answer: "hidden raw answer" },
      events: [
        {
          type: "skill_graph_planned",
          payload: {
            nodeRuns: [
              { nodeId: "A", skillId: "search", status: "reused" },
              { nodeId: "B", skillId: "check", dependsOn: ["A"], status: "failed", stepId: "b" },
            ],
            replans: [{ reasonCode: "replan_not_triggered", decision: "abstain" }],
          },
        },
      ],
      steps: [
        { id: "b", summary: "No evidence in this file.", input: { query: "hidden raw input" } },
      ],
    },
  ];
  fetchAgentRuns.mockResolvedValueOnce({
    runs: snapshots.map(({ runId, goal, status }) => ({ runId, goal, status })),
  });
  fetchAgentRun.mockResolvedValueOnce(snapshots[0]).mockResolvedValueOnce(snapshots[1]);
  render(<AgentRunCenter />);
  expect(fetchAgentRuns).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Run history"));
  const picker = await screen.findByRole("combobox", { name: "Select a saved run" });
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.getByText("123 / 1024")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  fireEvent.change(picker, { target: { value: "old" } });
  expect(fetchAgentRun.mock.calls[0][1].aborted).toBe(true);
  await screen.findByRole("button", { name: "Next node" });
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getAllByText("Not recorded")).toHaveLength(2);
  expect(screen.queryByText("Plan changes")).toBeNull();
  expect(screen.queryByText(/hidden raw/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next node" }));
  expect(screen.getByText("Depends on search")).toBeInTheDocument();
  expect(screen.getByText("No evidence in this file.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Previous node" }));
  expect(screen.getByRole("button", { name: /search.*Reused/ })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  fireEvent.click(screen.getByText("Run history"));
  await waitFor(() => expect(fetchAgentRuns.mock.calls[0][0].aborted).toBe(true));
});

test("the run picker tells two runs of one question apart by time, and shows none for a missing or invalid date", async () => {
  const updatedAt = "2026-12-22T09:30:00.000Z";
  const run = { goal: "Review the contract", status: "completed" };
  fetchAgentRuns.mockResolvedValueOnce({
    runs: [
      { ...run, runId: "run-00000001", updatedAt },
      { ...run, runId: "run-00000002", updatedAt: null },
      { ...run, runId: "run-00000003", updatedAt: "not a date" },
    ],
  });
  fetchAgentRun.mockResolvedValueOnce({ ...run, runId: "run-00000001" });
  const { rerender } = render(<AgentRunCenter />);
  fireEvent.click(screen.getByText("Run history"));
  const picker = await screen.findByRole("combobox");
  expect(
    within(picker)
      .getAllByRole("option")
      .map((option) => option.textContent)
  ).toEqual([
    `Completed · ${new Date(updatedAt).toLocaleString("en-US")} · 00000001 · Review the contract`,
    "Completed · 00000002 · Review the contract",
    "Completed · 00000003 · Review the contract",
  ]);
  // The app's language decides, not the browser's.
  rerender(<AgentRunCenter locale="zh" />);
  expect(within(picker).getAllByRole("option")[0]).toHaveTextContent(
    new Date(updatedAt).toLocaleString("zh-CN")
  );
});

test("a late response for a prior selection cannot replace the selected snapshot", async () => {
  fetchAgentRuns.mockResolvedValueOnce({ runs: [{ runId: "a" }, { runId: "b" }] });
  let resolveFirst;
  fetchAgentRun
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      })
    )
    .mockResolvedValueOnce({ runId: "b", goal: "Second snapshot" });
  render(<AgentRunCenter />);
  fireEvent.click(screen.getByText("Run history"));
  const picker = await screen.findByRole("combobox");
  fireEvent.change(picker, { target: { value: "b" } });
  expect(await screen.findByText("Second snapshot")).toBeInTheDocument();
  resolveFirst({ runId: "a", goal: "Obsolete snapshot" });
  await waitFor(() => expect(screen.queryByText("Obsolete snapshot")).toBeNull());
  expect(screen.getByText("Second snapshot")).toBeInTheDocument();
});

test("a failed history read can be retried without displaying the backend payload", async () => {
  fetchAgentRuns
    .mockRejectedValueOnce(new Error("hidden backend details"))
    .mockResolvedValueOnce({ runs: [] });
  render(<AgentRunCenter />);
  fireEvent.click(screen.getByText("Run history"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load saved runs.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No saved runs.")).toBeInTheDocument();
});

test("comparison term matches remain distinct from verified evidence and a zero token count is preserved", async () => {
  render(
    <RenderQA
      conversation={[
        {
          question: "Compare",
          answer: {
            agentAnswer: "Comparison",
            agentRunId: "term-only",
            agentObservability: {
              budget: {
                run: {
                  limits: { maxTokens: 0 },
                  used: { tokens: 0, durationMs: null },
                },
              },
            },
            ragEvidenceSummary: {
              requirements: [{ id: "term", label: "Term" }],
              requirementCoverage: [
                {
                  requirementId: "term",
                  coveredDocIds: ["a"],
                  missingDocIds: ["b"],
                  omittedDocIds: ["c"],
                },
              ],
            },
          },
        },
      ]}
    />
  );
  fireEvent.click(screen.getByText("Execution replay"));
  const matrix = within(await screen.findByRole("table"));
  expect(matrix.getByText("Matched, omitted")).toBeInTheDocument();
  expect(matrix.getByText("Included")).toBeInTheDocument();
  expect(matrix.getByText("No match")).toBeInTheDocument();
  expect(matrix.queryByText("Verified")).toBeNull();
  expect(screen.getByText("Recorded tokens").nextSibling).toHaveTextContent(/^0$/);
  expect(screen.getByText("Elapsed time").nextSibling).toHaveTextContent("Not recorded");
});

test("the normal planner snapshot distinguishes declared nodes from recorded execution", async () => {
  const executionGraph = {
    graph: {
      nodes: [
        { nodeId: "A", skillId: "search" },
        { nodeId: "B", skillId: "verify", dependsOn: ["A"] },
      ],
    },
    nodeRuns: [{ nodeId: "A", status: "reused", citationCount: 0 }],
    replans: [
      {
        decision: "applied",
        trigger: "insufficient_evidence",
        beforeNodeIds: ["A", "C"],
        nodeIds: ["A", "B"],
        reason: "unreviewed model rationale",
      },
    ],
  };
  render(
    <RenderQA
      conversation={[
        {
          question: "Check",
          answer: { agentAnswer: "Unknown", agentObservability: { executionGraph } },
        },
      ]}
    />
  );
  fireEvent.click(screen.getByText("Execution replay"));
  const graph = await screen.findByRole("region", { name: "Dependency graph" });
  expect(graph.querySelectorAll("svg path")).toHaveLength(1);
  expect(within(graph).getByRole("button", { name: /verify.*Unknown/ })).toBeInTheDocument();
  expect(screen.getByText("Insufficient evidence")).toBeInTheDocument();
  expect(screen.getByText("Before · A, C")).toBeInTheDocument();
  expect(screen.getByText("After · A, B")).toBeInTheDocument();
  expect(screen.queryByText(/unreviewed model/)).toBeNull();
});

test("a Skill node has the name its step has in the step list", () => {
  const step = { id: "s1", label: "Risk Review", status: "completed", type: "skill" };
  const executionGraph = { nodeRuns: [{ nodeId: "A", skillId: "risk_review", stepId: "s1" }, { nodeId: "B", skillId: "risk_review" }] };
  const t = createTranslator("zh");
  const { nodes } = getReplayModel({ answer: { agentObservability: { executionGraph }, agentRunSteps: [step] }, t });

  // A node that never ran has no step.
  expect(nodes.map((node) => node.label)).toEqual([formatStepLabel(step, t), "评估风险"]);
  expect(nodes[0].label).toBe("风险审查");
});

test("a canceled approval cannot be mistaken for a pending user action", async () => {
  const canceled = { ...answer, agentRunStatus: "canceled" };
  render(
    <RenderQA
      conversation={[{ question: "Compare", answer: canceled }]}
      onApprovalAction={vi.fn()}
    />
  );
  fireEvent.click(screen.getByText("Execution replay"));
  const graph = await screen.findByRole("region", { name: "Dependency graph" });
  expect(within(graph).getByRole("button", { name: /Create task.*Canceled/ })).toBeInTheDocument();
  expect(screen.getByText(/Closed without a decision/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(plan.goals.at(-1).status).toBe("waiting_for_user");
});

const boundary = {
  nodeId: "private-root",
  missingDocIds: ["private-document"],
  pendingNodeIds: ["private-downstream"],
  remainingCustomSkillCalls: 2,
};

test("chat distinguishes accepting a graph change from filling the evidence gap", async () => {
  const executionGraph = {
    nodeRuns: [{ nodeId: boundary.nodeId, skillId: "compare_documents", status: "reused", citationCount: 0 }],
    replans: [
      {
        decision: "applied",
        trigger: "unmet_success_criterion",
        observation: boundary,
        reason: "private-model-rationale",
        beforeNodeIds: ["private-root", "private-downstream"],
        nodeIds: ["private-root", "private-search", "private-replacement"],
      },
    ],
  };
  render(
    <RenderQA
      t={createTranslator("zh")}
      conversation={[
        {
          question: "比较合同",
          answer: { agentAnswer: "已有部分引用", agentObservability: { executionGraph } },
        },
      ]}
    />
  );
  fireEvent.click(screen.getByText("执行回放"));
  const heading = await screen.findByText(/下游节点启动前/);
  expect(screen.getByText("对比文档 · 已复用")).toBeInTheDocument();
  expect(screen.getByText(/保留了首次查询记录/)).toBeInTheDocument();
  const decision = within(heading.parentElement);
  expect(
    decision.getByText("1 份文档缺少引用 · 1 个节点待执行 · 自定义技能剩余 2 次调用")
  ).toBeInTheDocument();
  expect(decision.getByText("计划变更已通过")).toBeInTheDocument();
  expect(
    decision.getByText(/计划节点数 2 → 3 · 证据是否补齐请查看后续执行结果/)
  ).toBeInTheDocument();
  expect(screen.queryByText(/private-|已补齐/)).toBeNull();
});

test("a refused change in history shows the original plan and preserves a zero budget", async () => {
  fetchAgentRuns.mockResolvedValueOnce({ runs: [{ runId: "declined", goal: "Review" }] });
  fetchAgentRun.mockResolvedValueOnce({
    runId: "declined",
    goal: "Review",
    status: "completed",
    events: [
      {
        type: "skill_graph_planned",
        payload: {
          replans: [
            {
              decision: "abstain",
              trigger: "insufficient_evidence",
              reasonCode: "replan_budget_exhausted",
              reason: "private-model-rationale",
              observation: {
                ...boundary,
                remainingCustomSkillCalls: 0,
                missingDocIds: ["private-a", "private-b"],
              },
            },
          ],
        },
      },
    ],
  });
  render(<AgentRunCenter />);
  fireEvent.click(screen.getByText("Run history"));
  await screen.findByText(/Before downstream steps started · Insufficient evidence/);
  expect(
    screen.getByText("2 documents without citations · 1 pending node · 0 custom Skill calls left")
  ).toBeInTheDocument();
  expect(
    screen.getByText(/Change declined. Original plan retained.*Insufficient budget/)
  ).toBeInTheDocument();
  expect(screen.queryByText(/private-|Plan change accepted/)).toBeNull();
});
