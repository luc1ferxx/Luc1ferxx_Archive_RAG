import { fireEvent, render, screen, within } from "@testing-library/react";
import { vi } from "vitest";
import { createTranslator } from "../archiveI18n";
import RenderQA from "./RenderQA";

const citationTurn = (ragSources) => [
  {
    question: "Where is the revenue figure?",
    answer: {
      ragAnswer: "Revenue grew 12% [Source 1].",
      ragSources,
      mcpAnswer: "Web search not used.",
    },
  },
];

const getCitationLocations = () =>
  within(document.querySelector(".archive-source-list"))
    .getAllByRole("button")
    .map((citation) =>
      citation.querySelector(".archive-source-head span:last-child").textContent
    );

const MIXED_SOURCES = [
  {
    docId: "policy",
    fileName: "policy.pdf",
    filePath: "documents/policy/file",
    pageNumber: 4,
    chunkIndex: 2,
    rank: 1,
    excerpt: "Remote work requires manager approval.",
  },
  {
    docId: "deck",
    fileName: "review.pptx",
    filePath: "documents/deck/file",
    pageNumber: 3,
    chunkIndex: 5,
    rank: 2,
    locationUnit: "slide",
    locationLabel: "Q3 results",
    excerpt: "Revenue grew 12%.",
  },
  {
    docId: "budget",
    fileName: "budget.xlsx",
    filePath: "documents/budget/file",
    pageNumber: 2,
    chunkIndex: 0,
    rank: 3,
    locationUnit: "sheet",
    locationLabel: "Revenue",
    excerpt: "Sheet: Revenue",
  },
  {
    docId: "contract",
    fileName: "contract.docx",
    filePath: "documents/contract/file",
    pageNumber: 2,
    chunkIndex: 1,
    rank: 4,
    locationUnit: "section",
    locationLabel: "Scope",
    excerpt: "Scope",
  },
];

describe("RenderQA citation locations", () => {
  test("keeps the PDF page label and names slides, sheets and sections", () => {
    render(<RenderQA conversation={citationTurn(MIXED_SOURCES)} />);

    expect(getCitationLocations()).toEqual([
      "Page 4",
      "Slide 3 · Q3 results",
      "Sheet Revenue",
      "Section 2 · Scope",
    ]);
    // The PDF badge keeps its markup; only a slide title, sheet name or
    // section heading opts out of the upper-casing.
    expect(screen.getByText("Page 4")).not.toHaveAttribute("class");
    expect(screen.getByText("Slide 3 · Q3 results")).toHaveClass("archive-source-location");
  });

  test("renders a PDF citation exactly as before without a translator", () => {
    render(
      <RenderQA
        conversation={citationTurn([
          MIXED_SOURCES[0],
          { ...MIXED_SOURCES[0], chunkIndex: 3, pageNumber: null, rank: 2 },
        ])}
      />
    );

    expect(getCitationLocations()).toEqual(["Page 4", ""]);
    expect(screen.getByText("1. policy.pdf")).toBeInTheDocument();
    expect(screen.getByText("Rank #1")).toBeInTheDocument();
    expect(screen.getByText("Chunk 2")).toBeInTheDocument();
  });

  test("follows the app's locale", () => {
    render(
      <RenderQA
        conversation={citationTurn([
          ...MIXED_SOURCES,
          {
            ...MIXED_SOURCES[2],
            chunkIndex: 9,
            locationLabel: undefined,
            pageNumber: 5,
            rank: 5,
          },
        ])}
        t={createTranslator("zh")}
      />
    );

    expect(getCitationLocations()).toEqual([
      "第 4 页",
      "第 3 张幻灯片 · Q3 results",
      "工作表 Revenue",
      "第 2 节 · Scope",
      "第 5 个工作表",
    ]);
  });

  test("selects an Office citation like any other", () => {
    const handleSelectSource = vi.fn();

    render(
      <RenderQA
        conversation={citationTurn(MIXED_SOURCES)}
        onSelectSource={handleSelectSource}
      />
    );

    fireEvent.click(screen.getByText("Slide 3 · Q3 results"));

    expect(handleSelectSource).toHaveBeenCalledWith(MIXED_SOURCES[1]);
  });
});

describe("RenderQA", () => {
  test("renders agent trace details for plan, evidence checks, budgets, and retry", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "What does the archive say about renewal timing?",
            answer: {
              agentAnswer: "Renewals should be reviewed before the end date.",
              agentMode: "document",
              agentTrace: [
                {
                  id: "1-plan",
                  type: "plan",
                  label: "Plan",
                  status: "completed",
                  summary: "Use the document workflow.",
                  detail: {
                    mode: "document",
                    docIds: ["doc-1"],
                    actions: [
                      {
                        id: "document_rag",
                        label: "Run document RAG",
                        summary: "Answer from uploaded document chunks.",
                      },
                    ],
                    budget: {
                      limits: {
                        maxDocumentRagCalls: 2,
                        maxWebSearchCalls: 1,
                        maxResearchQuestions: 3,
                        maxCustomSkillCalls: 2,
                        maxTraceSteps: 12,
                      },
                      used: {
                        documentRagCalls: 0,
                        webSearchCalls: 0,
                        researchQuestions: 0,
                        customSkillCalls: 0,
                        traceSteps: 1,
                      },
                      traceTruncated: false,
                    },
                  },
                },
                {
                  id: "2-self-check",
                  type: "self_check",
                  label: "Self Check",
                  status: "failed",
                  summary: "Evidence check needs attention.",
                  detail: {
                    passed: false,
                    retryRecommended: true,
                    reasons: ["Document answer has no citations."],
                    citationCount: 0,
                    citedDocCount: 0,
                    requiredCitationCount: 1,
                    requiredDocCoverage: 1,
                    claimSupport: {
                      supportedClaimCount: 0,
                      unsupportedClaimCount: 1,
                      claims: [
                        {
                          text: "The satellite stipend is 500 dollars.",
                          supported: false,
                          missingAnchors: ["500"],
                        },
                      ],
                    },
                  },
                },
                {
                  id: "3-budget-limit",
                  type: "budget_limit",
                  label: "Budget Limit",
                  status: "skipped",
                  summary: "Skipped Document retry: document RAG budget exhausted.",
                  detail: {
                    tool: "Document retry",
                    reason: "document RAG budget exhausted.",
                  },
                },
                {
                  id: "4-document-retry",
                  type: "document_retry",
                  label: "Document Retry",
                  status: "completed",
                  summary: "Focused retry returned 1 citation.",
                  detail: {
                    retryQuestion:
                      "Re-check the uploaded documents for cited support before answering.",
                  },
                },
              ],
              ragAnswer: "Document answer",
              ragSources: [],
              mcpAnswer: "Web answer",
            },
          },
        ]}
      />
    );

    expect(screen.getByText("Run document RAG")).toBeInTheDocument();
    expect(screen.getByText("Doc RAG")).toBeInTheDocument();
    expect(screen.getByText("Custom")).toBeInTheDocument();
    expect(screen.getAllByText("0 / 2").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Citations")).toBeInTheDocument();
    expect(screen.getByText("Docs")).toBeInTheDocument();
    expect(screen.getAllByText("0 / 1").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Document answer has no citations.")).toBeInTheDocument();
    expect(screen.getByText("Unsupported claims")).toBeInTheDocument();
    expect(
      screen.getByText("The satellite stipend is 500 dollars.")
    ).toBeInTheDocument();
    expect(screen.getByText("Missing anchors: 500")).toBeInTheDocument();
    expect(screen.getByText("document RAG budget exhausted.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Re-check the uploaded documents for cited support before answering."
      )
    ).toBeInTheDocument();
  });

  test("renders agent trace overview for skills, queries, gaps, and finalizer removals", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "Review renewal risk.",
            answer: {
              agentAnswer: "The agent kept only citation-backed renewal claims.",
              agentMode: "document",
              agentSkills: [
                {
                  skillId: "document_rag",
                  skillVersion: "1.0.0",
                  label: "Document RAG",
                  status: "completed",
                },
              ],
              agentObservability: {
                executionPlanner: {
                  fallback: true,
                  fallbackReason: "Invalid AgentRAG execution plan.",
                  requestedPlannerId: "llm",
                  selectedPlannerId: "deterministic",
                  status: "fallback",
                  stepIds: ["document_rag"],
                },
                selectedSkills: [
                  {
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    label: "Document RAG",
                  },
                ],
                skillChain: [
                  {
                    skillId: "summarize_contract",
                    skillVersion: "1.0.0",
                    label: "Contract Summary",
                  },
                  {
                    skillId: "risk_review",
                    skillVersion: "1.0.0",
                    label: "Risk Review",
                  },
                ],
                skills: [
                  {
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    label: "Document RAG",
                    status: "completed",
                    attempts: 2,
                    retryCount: 1,
                    followUpCount: 1,
                    totalDurationMs: 35,
                    citationCount: 2,
                    budgetUsed: 2,
                    budgetLimit: 2,
                  },
                ],
                executionLoop: {
                  followUpsRun: 1,
                  gapsIdentified: 1,
                  stoppedReason: "follow_up_resolved",
                  gaps: [
                    {
                      type: "unsupported_claim",
                      claim: "Automatic renewal notice is 90 days.",
                      skillId: "document_rag",
                      skillVersion: "1.0.0",
                    },
                  ],
                },
              },
              agentWorkingMemory: {
                checkedQueries: [
                  {
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    phase: "primary",
                    queryId: "fact-citation",
                    label: "Exact citation evidence",
                    query: "Find exact cited evidence for renewal notice.",
                    primary: false,
                  },
                ],
                unsupportedClaims: [
                  {
                    text: "Automatic renewal notice is 90 days.",
                    missingAnchors: ["90"],
                  },
                ],
                unresolvedGaps: [
                  {
                    type: "unsupported_claim",
                    claim: "Automatic renewal notice is 90 days.",
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    phase: "gap_analysis",
                  },
                ],
                resolvedGaps: [
                  {
                    type: "missing_citation",
                    message: "Follow-up found renewal citation.",
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    phase: "follow_up",
                  },
                ],
              },
              agentTrace: [
                {
                  id: "1-query-planner",
                  type: "query_planner",
                  label: "Query Planner",
                  status: "completed",
                  summary: "Planned focused retrieval queries.",
                  detail: {
                    source: "agent-query-planner",
                    phase: "primary",
                    intent: "analysis",
                    retrievalQueries: [
                      {
                        id: "analysis-support",
                        label: "Supporting evidence",
                        query:
                          "Find source excerpts that support renewal risk analysis.",
                        primary: false,
                      },
                    ],
                    retrievalOptions: {
                      profile: "broad",
                      topK: 10,
                      topKPerDoc: 4,
                    },
                  },
                },
                {
                  id: "2-gap-analysis",
                  type: "gap_analysis",
                  label: "Gap Analysis",
                  status: "completed",
                  summary: "Identified one unsupported claim.",
                  detail: {
                    skillId: "document_rag",
                    skillVersion: "1.0.0",
                    followUpRecommended: true,
                    gaps: [
                      {
                        type: "unsupported_claim",
                        claim: "Automatic renewal notice is 90 days.",
                        skillId: "document_rag",
                        skillVersion: "1.0.0",
                        missingAnchors: ["90"],
                      },
                    ],
                  },
                },
                {
                  id: "3-answer-finalizer",
                  type: "answer_finalizer",
                  label: "Answer Finalizer",
                  status: "completed",
                  summary: "Removed unsupported claim from the final answer.",
                  detail: {
                    changed: true,
                    abstained: false,
                    removedClaims: ["Automatic renewal notice is 90 days."],
                    claimSupport: {
                      supportedClaimCount: 1,
                      unsupportedClaimCount: 1,
                      claims: [
                        {
                          text: "Automatic renewal notice is 90 days.",
                          supported: false,
                          missingAnchors: ["90"],
                        },
                      ],
                    },
                  },
                },
              ],
              ragAnswer: "Document answer",
              ragSources: [],
              mcpAnswer: "Web answer",
            },
          },
        ]}
      />
    );

    expect(screen.getByText("Evidence spine")).toBeInTheDocument();
    expect(screen.getAllByText("llm -> deterministic").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Selected skills").length).toBeGreaterThan(0);
    expect(screen.getByText("Document RAG@1.0.0")).toBeInTheDocument();
    expect(screen.getByText("Skill chain")).toBeInTheDocument();
    expect(screen.getByText("Contract Summary@1.0.0")).toBeInTheDocument();
    expect(screen.getAllByText("Retrieval queries").length).toBeGreaterThan(0);
    expect(screen.getByText("Exact citation evidence")).toBeInTheDocument();
    expect(
      screen.getByText(/Find exact cited evidence for renewal notice/)
    ).toBeInTheDocument();
    expect(screen.getAllByText("Evidence gaps").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText("Automatic renewal notice is 90 days.").length
    ).toBeGreaterThan(0);
    expect(screen.getByText("Resolved gaps")).toBeInTheDocument();
    expect(
      screen.getAllByText("Finalizer removed claims").length
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("Supporting evidence").length).toBeGreaterThan(0);
    expect(screen.getAllByText("10").length).toBeGreaterThan(0);
  });

  test("renders document evidence scoring summary", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "When does the refund policy take effect?",
            answer: {
              ragAnswer: "The refund policy takes effect on July 1, 2026.",
              ragSources: [],
              ragEvidenceSummary: {
                mode: "qa",
                confident: true,
                retrievedCount: 3,
                usableCount: 2,
                scoreRange: {
                  max: 0.91,
                },
                docCoverage: {
                  selectedDocIds: ["refund"],
                  coveredDocIds: ["refund"],
                  missingDocIds: [],
                },
                requirements: [
                  {
                    id: "requirement-1",
                    label: "When does the refund policy take effect",
                    query: "When does the refund policy take effect",
                  },
                  {
                    id: "requirement-2",
                    label: "which regions does the refund policy apply to",
                    query: "which regions does the refund policy apply to",
                  },
                ],
                reasons: ["Evidence passed with 2 usable sources."],
              },
              mcpAnswer: "Web search not used.",
            },
          },
        ]}
      />
    );

    expect(screen.getByText("Evidence")).toBeInTheDocument();
    expect(screen.getByText("Confident")).toBeInTheDocument();
    expect(screen.getByText("Retrieved")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("0.91")).toBeInTheDocument();
    expect(
      screen.getByText("which regions does the refund policy apply to")
    ).toBeInTheDocument();
    expect(
      screen.getByText("Evidence passed with 2 usable sources.")
    ).toBeInTheDocument();
  });

  test("a failed step gets a Retry button only when the server can retry its type", () => {
    const handleStepRetry = vi.fn();
    const failedDocumentStep = {
      error: { message: "Document step failed." },
      id: "document_rag:primary",
      kind: "tool_call",
      label: "Document RAG",
      status: "failed",
      type: "document_rag",
    };

    render(
      <RenderQA
        onStepRetry={handleStepRetry}
        conversation={[
          {
            question: "Review this contract for risks.",
            answer: {
              agentAnswer: "The run failed.",
              agentMode: "skill_chain",
              agentRunId: "run-failed-steps",
              agentRunStatus: "failed",
              agentRunSteps: [
                failedDocumentStep,
                {
                  // A graph node: a custom Skill runs only inside its graph,
                  // so the server refuses a retry of this step with 409.
                  error: { message: "Risk review failed." },
                  id: "custom_skill:risk_review",
                  kind: "tool_call",
                  label: "Risk Review",
                  status: "failed",
                  type: "custom_skill",
                },
                {
                  // An approval-capable primary step: also refused.
                  error: { message: "Web search failed." },
                  id: "web_search:primary",
                  kind: "tool_call",
                  label: "Web Search",
                  status: "failed",
                  type: "web_search",
                },
              ],
              ragAnswer: "",
              ragSources: [],
              mcpAnswer: "Web search not used.",
            },
          },
        ]}
      />
    );

    const retryPanel = document.querySelector(".archive-run-retry-panel");

    // Every failed step is still listed with its error ...
    expect(within(retryPanel).getByText("Document step failed.")).toBeInTheDocument();
    expect(within(retryPanel).getByText("Risk review failed.")).toBeInTheDocument();
    expect(within(retryPanel).getByText("Web search failed.")).toBeInTheDocument();

    // ... and only the document step can be retried.
    const retryButtons = within(retryPanel).getAllByRole("button", { name: "Retry" });

    expect(retryButtons).toHaveLength(1);
    fireEvent.click(retryButtons[0]);
    expect(handleStepRetry).toHaveBeenCalledTimes(1);
    expect(handleStepRetry).toHaveBeenCalledWith({
      runId: "run-failed-steps",
      step: failedDocumentStep,
      turnIndex: 0,
    });
  });

  test.each(["running", "waiting_for_user", "canceled"])(
    "does not offer a failed step retry while the run is %s",
    (agentRunStatus) => {
      render(
        <RenderQA
          onStepRetry={vi.fn()}
          conversation={[{
            question: "Review",
            answer: {
              agentAnswer: "Waiting",
              agentRunId: "run",
              agentRunStatus,
              agentRunSteps: [{ id: "a", type: "document_rag", status: "failed" }],
            },
          }]}
        />
      );
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    }
  );

  test("keeps old failures visible but offers retry only for the latest failed attempt", () => {
    const onStepRetry = vi.fn();
    const steps = [
      { id: "a", type: "capability_call", status: "failed", approvalGateId: "gate-a", summary: "First error" },
      { id: "b", type: "capability_call", status: "failed", approvalGateId: "gate-b" },
      { id: "c", type: "document_rag", status: "failed" },
      { id: "a2", type: "capability_call", status: "completed", approvalGateId: "gate-a" },
      { id: "a3", type: "capability_call", status: "failed", approvalGateId: "gate-a" },
      { id: "c2", type: "document_rag", status: "running", retryOfStepId: "c" },
      { id: "b2", type: "capability_call", status: "failed", approvalGateId: "gate-b" },
    ];
    render(
      <RenderQA
        onStepRetry={onStepRetry}
        conversation={[{
          question: "Review",
          answer: { agentAnswer: "Failed", agentRunId: "run", agentRunSteps: steps, agentRunStatus: "failed" },
        }]}
      />
    );
    const panel = within(document.querySelector(".archive-run-retry-panel"));
    expect(panel.getByText("First error")).toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    expect(onStepRetry).toHaveBeenCalledWith({ runId: "run", step: steps.at(-1), turnIndex: 0 });
  });

  test("renders persisted agent run steps in the timeline", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "Search the web for the current launch date.",
            answer: {
              agentAnswer: "Approved web answer.",
              agentMode: "web",
              agentRunSteps: [
                {
                  id: "1-plan",
                  type: "plan",
                  kind: "plan",
                  label: "Plan",
                  status: "completed",
                  summary: "Planned a web search.",
                },
                {
                  id: "2-approval",
                  type: "capability_approval_gate",
                  kind: "approval_gate",
                  label: "Capability Approval",
                  status: "completed",
                  summary: "Web Search was approved.",
                },
                {
                  id: "capability:web.search:approval:web.search:1.0.0",
                  type: "capability_call",
                  kind: "capability_call",
                  label: "Web Search",
                  status: "completed",
                  summary: "Capability call completed.",
                  attempt: 2,
                },
              ],
              ragAnswer: "Approved web answer.",
              ragSources: [],
              mcpAnswer: "Approved web answer.",
            },
          },
        ]}
      />
    );

    expect(screen.getByText("Run timeline")).toBeInTheDocument();
    expect(screen.getByText("Approval Gate")).toBeInTheDocument();
    expect(screen.getByText("Capability Call")).toBeInTheDocument();
    expect(screen.getByText("Attempt 2")).toBeInTheDocument();
    expect(screen.getByText("Capability call completed.")).toBeInTheDocument();
  });

  test("tells the approved capability call apart from the step that asked for it", () => {
    const conversation = [
      {
        question: "Search the web for the launch date.",
        answer: {
          agentAnswer: "Approve Web Search?",
          agentMode: "web",
          agentRunId: "run-web",
          agentRunStatus: "failed",
          agentRunSteps: [
            {
              id: "web_search:primary",
              kind: "tool_call",
              label: "Web Search",
              status: "skipped",
              summary: "Web Search was delegated to the approved capability call.",
              type: "web_search",
            },
            {
              error: { message: "Web search is not configured: SERPAPI_KEY is not set." },
              id: "capability:web.search:gate-1",
              kind: "capability_call",
              label: "Web Search",
              status: "failed",
              summary: "Capability call failed: Web search is not configured: SERPAPI_KEY is not set.",
              type: "capability_call",
            },
          ],
          ragAnswer: "",
          ragSources: [],
          mcpAnswer: "Web search not used.",
        },
      },
    ];
    const getStepRows = () =>
      within(document.querySelector(".archive-run-control-steps"));
    const { rerender } = render(<RenderQA conversation={conversation} />);

    expect(getStepRows().getByText("Web Search")).toBeInTheDocument();
    expect(getStepRows().getByText("Web Search (capability call)")).toBeInTheDocument();
    // The step rail clips a long label; its title keeps the whole of it.
    expect(
      document.querySelector('.archive-run-stage-label[title="Web Search (capability call)"]')
    ).not.toBeNull();
    expect(getStepRows().getByText("Skipped")).toBeInTheDocument();
    expect(getStepRows().getByText("Failed")).toBeInTheDocument();
    const runStatus = within(
      document.querySelector(".archive-run-control-metrics")
    ).getByText("Status").parentElement;

    expect(within(runStatus).getByText("Failed")).toBeInTheDocument();

    rerender(<RenderQA conversation={conversation} t={createTranslator("zh")} />);

    expect(getStepRows().getByText("网页搜索")).toBeInTheDocument();
    expect(getStepRows().getByText("网页搜索（能力调用）")).toBeInTheDocument();
    expect(getStepRows().getByText("已跳过")).toBeInTheDocument();
    expect(getStepRows().getByText("失败")).toBeInTheDocument();
  });

  test("renders pending capability approval gates without private raw input", () => {
    const handleApprovalAction = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "Search the web for the current launch date.",
            answer: {
              agentAnswer: "Approve Web Search?",
              agentMode: "clarification",
              agentTrace: [
                {
                  id: "approval:web.search:1.0.0",
                  type: "capability_approval_gate",
                  label: "Capability Approval",
                  status: "needs_input",
                  summary: "Web Search requires approval before execution.",
                  detail: {
                    approvalGates: [
                      {
                        id: "approval:web.search:1.0.0",
                        capabilityId: "web.search",
                        capabilityLabel: "Web Search",
                        status: "pending",
                        reason:
                          "User confirmation is required before this capability can execute.",
                        inputPreview: {
                          question: "Search the web for the current launch date.",
                        },
                        riskFlags: ["external_call"],
                      },
                    ],
                  },
                },
              ],
              approvalGates: [
                {
                  id: "approval:web.search:1.0.0",
                  capabilityId: "web.search",
                  capabilityLabel: "Web Search",
                  status: "pending",
                  reason:
                    "User confirmation is required before this capability can execute.",
                  inputPreview: {
                    question: "Search the web for the current launch date.",
                  },
                  riskFlags: ["external_call"],
                },
              ],
              clarification: {
                needed: true,
                reason: "capability_approval_required",
              },
              ragAnswer: "Approve Web Search?",
              ragSources: [],
              mcpAnswer: "Web search not used.",
            },
          },
        ]}
        onApprovalAction={handleApprovalAction}
      />
    );

    expect(screen.getByText("Pending approval")).toBeInTheDocument();
    // The server cuts a long value at 240 characters.
    expect(
      screen.getByText(/Long values and lists may be truncated or hidden/)
    ).toBeInTheDocument();
    expect(screen.getByText("Web Search")).toBeInTheDocument();
    expect(screen.getByText("Question")).toBeInTheDocument();
    expect(
      screen.getAllByText("Search the web for the current launch date.").length
    ).toBeGreaterThan(0);
    expect(screen.getByText("External call")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(handleApprovalAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "approve",
        gate: expect.objectContaining({
          id: "approval:web.search:1.0.0",
        }),
        turnIndex: 0,
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(handleApprovalAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "deny", turnIndex: 0 })
    );
  });

  test("submits answer feedback with type and optional note", () => {
    const handleFeedback = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "What does the policy say about remote work?",
            answer: {
              agentAnswer: "Remote work is allowed with manager approval.",
              agentMode: "document",
              ragAnswer: "Remote work is allowed with manager approval.",
              ragSources: [
                {
                  docId: "doc-1",
                  fileName: "policy.pdf",
                  pageNumber: 4,
                  chunkIndex: 2,
                  excerpt: "Remote work requires manager approval.",
                },
              ],
              mcpAnswer: "Web search not used.",
            },
          },
        ]}
        onFeedback={handleFeedback}
      />
    );

    fireEvent.change(screen.getByPlaceholderText("Optional feedback note"), {
      target: {
        value: "The cited page points to the wrong section.",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Citation error" }));

    expect(handleFeedback).toHaveBeenCalledWith(
      expect.objectContaining({
        turnIndex: 0,
        feedbackType: "citation_error",
        note: "The cited page points to the wrong section.",
        question: "What does the policy say about remote work?",
        answer: expect.objectContaining({
          agentAnswer: "Remote work is allowed with manager approval.",
        }),
      })
    );
  });

  test("keyboard Enter on turn article triggers onSelectTurn", () => {
    const handleSelectTurn = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "First question about policy",
            answer: {
              ragAnswer: "Document answer.",
              ragSources: [],
              mcpAnswer: "Web answer.",
            },
          },
          {
            question: "Second question about billing",
            answer: {
              ragAnswer: "Document answer two.",
              ragSources: [],
              mcpAnswer: "Web answer two.",
            },
          },
        ]}
        activeTurnIndex={0}
        onSelectTurn={handleSelectTurn}
      />
    );

    const articles = screen.getAllByRole("article");
    fireEvent.keyDown(articles[1], { key: "Enter" });
    expect(handleSelectTurn).toHaveBeenCalledWith(1);
  });

  test("keyboard Space on turn article triggers onSelectTurn and prevents default", () => {
    const handleSelectTurn = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "Question about scheduling",
            answer: {
              ragAnswer: "Document answer.",
              ragSources: [],
              mcpAnswer: "Web answer.",
            },
          },
        ]}
        activeTurnIndex={0}
        onSelectTurn={handleSelectTurn}
      />
    );

    const article = screen.getByRole("article");
    const event = fireEvent.keyDown(article, { key: " " });
    expect(handleSelectTurn).toHaveBeenCalledWith(0);
    expect(event).toBe(false);
  });

  test("keydown on nested button does not trigger turn selection", () => {
    const handleSelectTurn = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "Question about refunds",
            answer: {
              ragAnswer: "Document answer.",
              ragSources: [],
              mcpAnswer: "Web answer.",
            },
          },
        ]}
        activeTurnIndex={0}
        onSelectTurn={handleSelectTurn}
        onFeedback={vi.fn()}
      />
    );

    const feedbackButton = screen.getByRole("button", { name: "Helpful" });
    fireEvent.keyDown(feedbackButton, { key: "Enter" });
    expect(handleSelectTurn).not.toHaveBeenCalled();
  });

  test("renders the article without tabIndex when onSelectTurn is not given", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "Read-only question",
            answer: {
              ragAnswer: "Document answer.",
              ragSources: [],
              mcpAnswer: "Web answer.",
            },
          },
        ]}
      />
    );

    const article = screen.getByRole("article");
    expect(article).not.toHaveAttribute("tabindex");
  });

  test("aria-current is set on active turn and absent on inactive turns", () => {
    const handleSelectTurn = vi.fn();

    render(
      <RenderQA
        conversation={[
          {
            question: "Active turn question",
            answer: {
              ragAnswer: "Document answer.",
              ragSources: [],
              mcpAnswer: "Web answer.",
            },
          },
          {
            question: "Inactive turn question",
            answer: {
              ragAnswer: "Document answer two.",
              ragSources: [],
              mcpAnswer: "Web answer two.",
            },
          },
        ]}
        activeTurnIndex={0}
        onSelectTurn={handleSelectTurn}
      />
    );

    const articles = screen.getAllByRole("article");
    expect(articles[0]).toHaveAttribute("aria-current", "true");
    expect(articles[1]).not.toHaveAttribute("aria-current");
  });

  test("scrolls the active turn into view when the chat opens and a new turn when it arrives", () => {
    const original = Element.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    const turn = (question) => ({
      question,
      answer: { ragAnswer: `${question} answer.`, ragSources: [], mcpAnswer: "Web answer." },
    });
    const turns = [turn("First question"), turn("Second question"), turn("Third question")];

    // jsdom has no scrollIntoView.
    Element.prototype.scrollIntoView = scrollIntoView;

    try {
      const { rerender } = render(<RenderQA activeTurnIndex={1} conversation={turns.slice(0, 2)} />);

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toHaveTextContent("Second question");

      rerender(<RenderQA activeTurnIndex={2} conversation={turns} />);

      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      expect(scrollIntoView.mock.contexts[1]).toHaveTextContent("Third question");
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "start" });

      // An approval or a retry rewrites a turn in place: nothing moves.
      rerender(
        <RenderQA activeTurnIndex={0} conversation={[turn("First question, approved"), ...turns.slice(1)]} />
      );

      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  test("the empty chat invites a question, or says how documents get there", () => {
    const { rerender } = render(<RenderQA conversation={[]} hasDocuments />);

    expect(screen.getByText("No conversation yet")).toBeInTheDocument();
    expect(screen.getByText("Ask a question about your documents to begin.")).toBeInTheDocument();

    rerender(<RenderQA canUpload conversation={[]} />);
    expect(
      screen.getByText("Upload documents on the left, then ask a question to begin.")
    ).toBeInTheDocument();

    // A role that cannot upload is not told to.
    rerender(<RenderQA conversation={[]} />);
    expect(screen.getByText("This workspace has no documents yet.")).toBeInTheDocument();
    expect(screen.queryByText(/Upload documents/)).not.toBeInTheDocument();

    rerender(<RenderQA conversation={[]} hasDocuments t={createTranslator("zh")} />);
    expect(screen.getByText("还没有对话")).toBeInTheDocument();
    expect(screen.getByText("提出一个关于文档的问题即可开始。")).toBeInTheDocument();
  });

  test("an answer that asks for an approval says so, and what it was once it is decided", () => {
    const turn = (agentRunStatus) => ({
      question: "导入链接",
      answer: {
        agentAnswer: "External Import requires approval before execution.",
        agentMode: "clarification",
        agentRunId: "run-approval-1",
        agentRunStatus,
        approvalGates: [{ capabilityId: "external.import", id: "gate-1", status: "pending" }],
      },
    });

    render(
      <RenderQA
        conversation={[turn("waiting_for_user"), turn("completed")]}
        t={createTranslator("zh")}
      />
    );

    expect(screen.getByText("等待批准")).toBeInTheDocument();
    expect(screen.getByText("工作区操作")).toBeInTheDocument();
    expect(screen.queryByText("澄清")).not.toBeInTheDocument();
  });

  test("a stopped question says so once and offers no feedback on an answer it has not", () => {
    render(
      <RenderQA
        conversation={[
          {
            question: "保修期是多久？",
            answer: {
              agentAnswer: "已停止，没有写出回答。",
              agentMode: "stopped",
              agentRunStatus: "canceled",
              mcpAnswer: "",
              ragAnswer: "已停止，没有写出回答。",
            },
          },
        ]}
        t={createTranslator("zh")}
      />
    );

    expect(screen.getByText("已停止，没有写出回答。")).toBeInTheDocument();
    expect(screen.queryByText("文档回答")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "有帮助" })).not.toBeInTheDocument();
  });
});
