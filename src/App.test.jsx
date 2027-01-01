import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { vi } from "vitest";
import axios from "axios";
import { message } from "antd";
import App from "./App";

const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// GET /documents for a workspace holding every format the server ingests.
const MIXED_DOCUMENTS = [
  {
    docId: "doc-1",
    fileName: "benefits-2025.pdf",
    mimeType: "application/pdf",
    pageCount: 3,
  },
  { docId: "deck-1", fileName: "review.pptx", mimeType: PPTX_MIME_TYPE, pageCount: 12 },
  { docId: "budget-1", fileName: "budget.xlsx", mimeType: XLSX_MIME_TYPE, pageCount: 3 },
  {
    docId: "contract-1",
    fileName: "contract.docx",
    mimeType: DOCX_MIME_TYPE,
    pageCount: 4,
  },
];

// vi.mock factories are hoisted above these constants but run only when the
// mocked module renders, so the mock below can read them.
const MOCK_DECK_CITATION = {
  docId: "deck-1",
  fileName: "review.pptx",
  filePath: "documents/deck-1/file",
  pageNumber: 3,
  chunkIndex: 0,
  rank: 1,
  locationUnit: "slide",
  locationLabel: "Q3 results",
  excerpt: "Revenue grew 12%.",
};
const MOCK_PDF_CITATION = {
  docId: "doc-1",
  fileName: "benefits-2025.pdf",
  filePath: "documents/doc-1/file",
  pageNumber: 4,
  chunkIndex: 1,
  rank: 1,
  excerpt: "Benefits renew in January.",
};

// A web search answer waiting for approval, and its run after the decision
// (server/test/fixtures/graph-goldens/langgraph-routes/v1-capability-approval.json,
// langgraph-execution-plan-graph/web_approval_deny.json).
const WEB_APPROVAL_GATE = {
  approvalObjectHash: `sha256:${"a".repeat(64)}`,
  capabilityId: "web.search",
  capabilityLabel: "Web Search",
  id: "approval:web.search:1.0.0",
  status: "pending",
};
const PLAN_STEP = {
  id: "1-plan",
  label: "Plan",
  status: "completed",
  summary: "Search the web because no document context is selected.",
  type: "plan",
};
const APPROVAL_STEP = {
  id: "2-capability_approval_gate",
  label: "Capability Approval",
  status: "needs_input",
  summary: "Web Search requires approval before execution.",
  type: "capability_approval_gate",
};
const WEB_STEP = { id: "web_search:primary", label: "Web Search", type: "web_search" };
const CAPABILITY_STEP = {
  id: "capability:web.search:approval:web.search:1.0.0",
  label: "Web Search",
  type: "capability_call",
};
const WAITING_WEB_ANSWER = {
  agentAnswer: "Approve Web Search?",
  agentRunId: "run-1",
  agentRunStatus: "waiting_for_user",
  agentRunSteps: [
    PLAN_STEP,
    { ...APPROVAL_STEP, status: "paused" },
    { ...WEB_STEP, status: "paused", summary: "" },
  ],
  agentTrace: [PLAN_STEP, APPROVAL_STEP],
  approvalGates: [WEB_APPROVAL_GATE],
  ragAnswer: "",
  ragSources: [],
};
// A finished answer: its run steps are its trace steps
// (server/test/fixtures/graph-goldens/langgraph-routes/v1-chat-document-question.json).
const DOCUMENT_TRACE = [
  {
    id: "1-plan",
    label: "Plan",
    status: "completed",
    summary: "Use selected documents and synthesize a grounded answer.",
    type: "plan",
  },
  {
    id: "4-self_check",
    label: "Self Check",
    status: "failed",
    summary: "Evidence check needs attention: no citation.",
    type: "self_check",
  },
];
const DOCUMENT_ANSWER = {
  agentAnswer: "Mock document run answer",
  agentRunId: "run-2",
  agentRunStatus: "completed",
  agentRunSteps: DOCUMENT_TRACE,
  agentTrace: DOCUMENT_TRACE,
  ragAnswer: "",
  ragSources: [],
};

vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("./components/PdfUploader", () => ({
  default: ({ onUploadSuccess }) => (
    <button
      type="button"
      onClick={() =>
        onUploadSuccess?.({
          docId: "doc-upload",
          fileName: "rag-notes.pdf",
          pageCount: 2,
          profile: {
            tags: ["retrieval", "augmented", "generation"],
          },
        })
      }
    >
      Upload mock
    </button>
  ),
}));
vi.mock("./components/ChatComponent", () => ({ default: (props) => (
  <div>
    <div>Chat</div>
    <div data-testid="chat-docids">{props.docIds.join(",")}</div>
    {props.showQuickActions ? (
      <button type="button">
        {`${props.t("chat.sources")} · ${
          props.chatScopeOptions.find(
            (option) => option.id === props.chatScopeMode
          )?.label ?? ""
        } ${
          props.chatScopeOptions.find(
            (option) => option.id === props.chatScopeMode
          )?.count ?? 0
        }`}
      </button>
    ) : null}
    {props.draftQuestion ? (
      <div data-testid="chat-draft">{props.draftQuestion}</div>
    ) : null}
    <button
      type="button"
      onClick={() =>
        props.handleResp?.("Mock question", {
          agentAnswer: "Mock answer",
          ragAnswer: "Mock document answer",
          ragSources: [],
          agentTrace: [],
        })
      }
    >
      Submit mock chat
    </button>
    <button
      type="button"
      onClick={() =>
        props.handleResp?.("Search the web.", {
          agentAnswer: "Mock web answer",
          ragAnswer: "",
          ragSources: [],
          agentTrace: [
            { id: "web_search:primary", label: "Web Search", status: "skipped", type: "web_search" },
            { id: "capability:web.search", label: "Web Search", status: "failed", type: "capability_call" },
          ],
        })
      }
    >
      Submit web chat
    </button>
    {[
      ["Submit approval chat", WAITING_WEB_ANSWER],
      ["Submit document chat", DOCUMENT_ANSWER],
    ].map(([label, answer]) => (
      <button key={label} type="button" onClick={() => props.handleResp?.("Mock run question", answer)}>
        {label}
      </button>
    ))}
    {[
      ["Submit deck chat", MOCK_DECK_CITATION],
      ["Submit pdf chat", MOCK_PDF_CITATION],
    ].map(([label, citation]) => (
      <button
        key={label}
        type="button"
        onClick={() =>
          props.handleResp?.("Mock cited question", {
            agentAnswer: "Mock cited answer",
            ragAnswer: "Mock cited document answer",
            ragSources: [citation],
            agentTrace: [],
          })
        }
      >
        {label}
      </button>
    ))}
    {(props.chatScopeOptions ?? []).map((option) => (
      <button
        key={option.id}
        type="button"
        onClick={() => props.onChatScopeModeChange?.(option.id)}
      >
        {`scope-${option.id}-${option.count}`}
      </button>
    ))}
  </div>
) }));
vi.mock("./components/RenderQA", () => ({ default: (props) => (
  <div>
    {props.conversation?.map((turn, index) => (
      <div key={`${turn.question}-${index}`}>
        {turn.answer?.agentAnswer ?? turn.answer?.ragAnswer}
      </div>
    ))}
    {["approve", "deny"].map((action) => (
      <button
        key={action}
        type="button"
        onClick={() =>
          props.onApprovalAction?.({ action, gate: WEB_APPROVAL_GATE, turnIndex: 0 })
        }
      >
        {`Mock ${action}`}
      </button>
    ))}
    <button
      type="button"
      onClick={() =>
        props.onFeedback?.({
          turnIndex: 0,
          feedbackType: "hallucination",
          note: "This answer is not supported.",
          question: "What changed?",
          answer: {
            agentAnswer: "Unsupported answer.",
            ragSources: [],
          },
        })
      }
    >
      Send feedback
    </button>
  </div>
) }));
vi.mock("./components/PdfPreview", () => ({
  default: ({ source }) => (
    <div
      data-testid="preview"
      data-doc-id={source?.docId ?? ""}
      data-mime-type={source?.mimeType ?? ""}
    >
      Preview
    </div>
  ),
}));

const openWorkspace = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Open workspace" }));
};

describe("App", () => {
  beforeEach(() => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({
          data: {
            runs: [],
          },
        });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({
          data: {
            tasks: [],
          },
        });
      }

      return Promise.resolve({
        data: [
          {
            docId: "doc-1",
            fileName: "benefits-2025.pdf",
            pageCount: 3,
          },
        ],
      });
    });
    axios.post.mockResolvedValue({ data: {} });
    axios.delete.mockResolvedValue({ data: {} });
    window.localStorage.clear();
  });

  test("starts on the launch page and opens persisted documents in the workspace", async () => {
    render(<App />);

    expect(
      await screen.findByText("Archive RAG Workspace")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Sources · Uploaded \d+/ })
    ).toBeInTheDocument();

    const capabilities = screen.getByRole("group", {
      name: "Workspace capabilities",
    });

    [
      "Upload documents",
      "Cited QA",
      "Compare documents",
      "Risk review",
      "Timeline",
      "View runs",
    ].forEach((label) => {
      expect(within(capabilities).getByRole("button", { name: label })).toBeInTheDocument();
    });

    expect(
      screen.queryByRole("region", { name: "Workspace overview" })
    ).not.toBeInTheDocument();

    await openWorkspace();

    expect(await screen.findByText("benefits-2025.pdf")).toBeInTheDocument();
    expect(screen.getByText("Corpus")).toBeInTheDocument();
    expect(screen.getByText("Scope")).toBeInTheDocument();
    expect(screen.getByText("Quality")).toBeInTheDocument();
    expect(screen.getByText("Recovery")).toBeInTheDocument();
    expect(screen.getByText("History")).toBeInTheDocument();
    expect(axios.get).toHaveBeenCalledWith(
      "http://localhost:5001/documents",
      expect.objectContaining({ timeout: 30000 })
    );
  });

  test("switches the launch page and workspace shell between English and Chinese", async () => {
    render(<App />);

    expect(
      await screen.findByText("Archive RAG Workspace")
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Switch language to 中文" })
    );

    expect(await screen.findByText("Archive RAG 文档工作台")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /来源 · 已上传 \d+/ })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "上传文档" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "引用问答" })).toBeInTheDocument();
    expect(window.localStorage.getItem("archive-rag.locale")).toBe("zh");

    const homeNavigation = screen.getByRole("navigation", {
      name: "首页导航",
    });

    expect(within(homeNavigation).getByRole("button", { name: "文件库" })).toBeInTheDocument();
    fireEvent.click(within(homeNavigation).getByRole("button", { name: "技能" }));
    expect(screen.getByRole("region", { name: "文档技能" })).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开工作台" }));

    expect(await screen.findByText("语料")).toBeInTheDocument();
    expect(screen.getByText("范围")).toBeInTheDocument();
    expect(screen.getByText("选择一条引用或相关文档")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "切换语言到English" })
    ).toBeInTheDocument();
  });

  const mockMixedDocuments = () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({ data: { runs: [] } });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({ data: { tasks: [] } });
      }

      return Promise.resolve({ data: MIXED_DOCUMENTS });
    });
  };

  test("counts slides, sheets and sections by the document's type and keeps PDF pages", async () => {
    mockMixedDocuments();
    const { container } = render(<App />);

    const homeNavigation = await screen.findByRole("navigation", {
      name: "Home navigation",
    });
    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Drive" }));

    const drive = await screen.findByRole("region", { name: "Workspace drive" });
    await within(drive).findByText("review.pptx");

    expect(within(drive).getByText("3 pages")).toBeInTheDocument();
    expect(within(drive).getByText("12 slides")).toBeInTheDocument();
    expect(within(drive).getByText("3 sheets")).toBeInTheDocument();
    expect(within(drive).getByText("4 sections")).toBeInTheDocument();
    expect(drive.querySelectorAll(".anticon-file-pdf")).toHaveLength(1);
    expect(drive.querySelectorAll(".anticon-file-ppt")).toHaveLength(1);
    expect(drive.querySelectorAll(".anticon-file-excel")).toHaveLength(1);
    expect(drive.querySelectorAll(".anticon-file-word")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Switch language to 中文" }));

    expect(await within(drive).findByText("12 张幻灯片")).toBeInTheDocument();
    expect(within(drive).getByText("3 页")).toBeInTheDocument();
    expect(within(drive).getByText("3 个工作表")).toBeInTheDocument();
    expect(within(drive).getByText("4 节")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "切换语言到English" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Open workspace" })[0]);

    await screen.findByText("Corpus");
    expect(
      [...container.querySelectorAll(".document-item-meta")].map((meta) =>
        meta.textContent.split(" · ")[0]
      )
    ).toEqual(["3 pages", "12 slides", "3 sheets", "4 sections"]);
  });

  test("hands the preview the document's type for an Office citation only", async () => {
    mockMixedDocuments();
    render(<App />);

    expect(await screen.findByText("Archive RAG Workspace")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sources · Uploaded 4/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Submit deck chat" }));

    const preview = await screen.findByTestId("preview");
    expect(preview).toHaveAttribute("data-doc-id", "deck-1");
    expect(preview).toHaveAttribute("data-mime-type", PPTX_MIME_TYPE);
    expect(screen.getByText("review.pptx · Slide 3 · Q3 results")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Submit pdf chat" }));

    await waitFor(() => {
      expect(screen.getByTestId("preview")).toHaveAttribute("data-doc-id", "doc-1");
    });
    expect(screen.getByTestId("preview")).toHaveAttribute("data-mime-type", "");
    expect(screen.getByText("benefits-2025.pdf · page 4")).toBeInTheDocument();
  });

  test("keeps home navigation on the launch surface until the workspace is opened", async () => {
    render(<App />);

    expect(
      await screen.findByText("Archive RAG Workspace")
    ).toBeInTheDocument();

    const homeNavigation = screen.getByRole("navigation", {
      name: "Home navigation",
    });

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Skills" }));
    expect(
      screen.getByRole("region", { name: "Document skills" })
    ).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();

    fireEvent.click(
      within(homeNavigation).getByRole("button", { name: "Workflows" })
    );
    expect(
      screen.getByRole("region", { name: "Document workflows" })
    ).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Drive" }));
    expect(
      screen.getByRole("region", { name: "Workspace drive" })
    ).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Runs" }));
    expect(screen.getByRole("region", { name: "Recent runs" })).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "More" }));
    expect(screen.getByRole("region", { name: "Workspace details" })).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();
  });

  test("uses the full Home hero and compact layout for secondary home sections", async () => {
    render(<App />);

    const home = await screen.findByRole("main", { name: "Archive RAG home" });
    expect(home).toHaveClass("is-home");

    fireEvent.click(screen.getByRole("button", { name: "Workflows" }));

    expect(home).toHaveClass("is-compact");
    expect(home).toHaveAttribute("data-home-section", "workflows");
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();
  });

  test("New clears the staged home draft and returns to Home", async () => {
    render(<App />);

    const capabilities = await screen.findByRole("group", {
      name: "Workspace capabilities",
    });
    fireEvent.click(within(capabilities).getByRole("button", { name: "Cited QA" }));
    fireEvent.click(screen.getByRole("button", { name: "Stage task" }));

    expect(screen.getByTestId("chat-draft")).toHaveTextContent(
      "Answer my document question"
    );
    expect(screen.getByText("Staged task")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "New" }));

    expect(screen.getByRole("main", { name: "Archive RAG home" })).toHaveClass(
      "is-home"
    );
    expect(screen.queryByTestId("chat-draft")).not.toBeInTheDocument();
    expect(screen.queryByText("Staged task")).not.toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();
  });

  test("keeps the launch page on Drive after uploading from home", async () => {
    render(<App />);

    const homeNavigation = await screen.findByRole("navigation", {
      name: "Home navigation",
    });

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Drive" }));
    fireEvent.click(screen.getByText("Upload mock"));

    expect(
      await screen.findByRole("region", { name: "Workspace drive" })
    ).toBeInTheDocument();
    expect(screen.getByText("rag-notes.pdf")).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();
    // An upload from home sends nothing to arXiv either.
    expect(
      axios.get.mock.calls.some(([url]) => url.includes("/arxiv/suggestions?"))
    ).toBe(false);
  });

  test("opens generated artifacts in the Drive without treating them as documents", async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({ data: { runs: [] } });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({ data: { tasks: [] } });
      }

      if (url.endsWith("/artifacts?limit=50&offset=0&status=active")) {
        return Promise.resolve({
          data: {
            artifacts: [
              {
                artifactId: "artifact-1",
                artifactType: "report",
                citationCount: 1,
                createdAt: "2026-07-15T08:30:00.000Z",
                docCount: 1,
                fileName: "workspace-risk-report.md",
                format: "markdown",
                mimeType: "text/markdown",
                sourceRunId: "run-1",
                sourceTaskId: "task-1",
                status: "active",
                title: "Workspace risk report",
                updatedAt: "2026-07-15T08:30:00.000Z",
              },
            ],
            limit: 50,
            offset: 0,
            total: 1,
          },
        });
      }

      if (url.endsWith("/artifacts/artifact-1")) {
        return Promise.resolve({
          data: {
            artifact: {
              artifactId: "artifact-1",
              artifactType: "report",
              citationCount: 1,
              citationManifest: [{ docId: "doc-1", title: "Policy" }],
              content: "Stored risk result",
              createdAt: "2026-07-15T08:30:00.000Z",
              docCount: 1,
              docIds: ["doc-1"],
              fileName: "workspace-risk-report.md",
              format: "markdown",
              mimeType: "text/markdown",
              payload: {},
              sourceRunId: "run-1",
              sourceTaskId: "task-1",
              status: "active",
              title: "Workspace risk report",
              updatedAt: "2026-07-15T08:30:00.000Z",
              version: "1.0.0",
            },
          },
        });
      }

      return Promise.resolve({
        data: [
          {
            docId: "doc-1",
            fileName: "benefits-2025.pdf",
            pageCount: 3,
          },
        ],
      });
    });
    render(<App />);

    const homeNavigation = await screen.findByRole("navigation", {
      name: "Home navigation",
    });
    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Drive" }));

    expect(
      await screen.findByRole("region", { name: "Workspace artifacts" })
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByText("Workspace risk report")).toHaveLength(2);
    });
    expect(await screen.findByText("Stored risk result")).toBeInTheDocument();
    expect(screen.getByText("Not an evidence source")).toBeInTheDocument();
    expect(screen.getByText("benefits-2025.pdf")).toBeInTheDocument();
  });

  test("prepares a document comparison on the launch page without opening the workspace", async () => {
    render(<App />);

    const homeNavigation = await screen.findByRole("navigation", {
      name: "Home navigation",
    });

    fireEvent.click(within(homeNavigation).getByRole("button", { name: "Drive" }));
    expect(await screen.findByText("benefits-2025.pdf")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Upload mock"));
    expect(await screen.findByText("rag-notes.pdf")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare documents" }));
    fireEvent.click(screen.getByLabelText(/benefits-2025\.pdf/i));
    expect(screen.getByText("1 selected document")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/rag-notes\.pdf/i));
    expect(screen.getByText("2 selected documents")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stage comparison" }));

    expect(screen.getByTestId("chat-docids")).toHaveTextContent(
      "doc-1,doc-upload"
    );
    expect(screen.getByTestId("chat-draft")).toHaveTextContent(
      "Compare the selected documents"
    );
    expect(screen.getByText("Staged task")).toBeInTheDocument();
    expect(screen.queryByText("Corpus")).not.toBeInTheDocument();
  });

  test("opens the workspace after a successful home chat submission", async () => {
    render(<App />);

    expect(
      await screen.findByText("Archive RAG Workspace")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Submit mock chat" }));

    expect(await screen.findByText("Corpus")).toBeInTheDocument();
    expect(screen.getByText("Mock answer")).toBeInTheDocument();

    // Counts read "1 doc" and "2 turns", not "1 docs" and "2 turn".
    fireEvent.click(screen.getByRole("button", { name: "Submit mock chat" }));
    expect(
      screen.getByRole("button", { name: "Workspace documents summary" })
    ).toHaveTextContent(/^1 doc$/);
    expect(screen.getByText("Working with 1 doc")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Conversation turns summary" })
    ).toHaveTextContent(/^2 turns$/);
    expect(screen.getByText("2 recorded turns")).toBeInTheDocument();
  });

  test("the Trace view and the Run Center tell the approved capability call apart from the step that asked for it", async () => {
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Submit web chat" }));
    expect(await screen.findByText("Corpus")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Trace" }));

    const trace = within(document.querySelector(".archive-trace-view"));

    expect(trace.getByText("Web Search")).toBeInTheDocument();
    expect(trace.getByText("Web Search (capability call)")).toBeInTheDocument();

    const runCenter = await openRunCenter();

    expect(runCenter.getByText("Web Search")).toBeInTheDocument();
    expect(runCenter.getByText("Web Search (capability call)")).toBeInTheDocument();
  });

  // With no task log, the Run Center lists the current answer's trace steps.
  const openRunCenter = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    const runCenter = within(document.querySelector(".archive-tasks-view"));

    await runCenter.findByText(/^\d+ active$/);

    return runCenter;
  };
  const cardStatus = (runCenter, label) =>
    runCenter.getByText(label).closest("article").querySelector("header span").textContent;

  const SERPAPI_REASON = "Web search is not configured: SERPAPI_KEY is not set.";

  // The answer keeps its trace after the decision; the turn's run, refreshed
  // by useAgentRunActions, has moved on.
  test.each([
    {
      action: "deny",
      answerText: "Approval denied. The capability was not executed.",
      outcome: "denied",
      respond: () =>
        Promise.resolve({
          data: {
            run: {
              approvalGates: [{ ...WEB_APPROVAL_GATE, status: "denied" }],
              runId: "run-1",
              status: "completed",
              steps: [
                PLAN_STEP,
                { ...APPROVAL_STEP, decision: "deny", status: "completed" },
                { ...WEB_STEP, status: "skipped", summary: "Web Search was skipped because approval was denied." },
                { ...CAPABILITY_STEP, status: "skipped", summary: "Capability call was skipped because approval was denied." },
              ],
            },
          },
        }),
    },
    {
      action: "approve",
      answerText: `The approval did not complete: ${SERPAPI_REASON}`,
      outcome: "failed",
      respond: () => Promise.reject({ response: { data: { error: SERPAPI_REASON }, status: 409 } }),
      runAfter: {
        approvalGates: [{ ...WEB_APPROVAL_GATE, status: "approved" }],
        runId: "run-1",
        status: "failed",
        steps: [
          PLAN_STEP,
          { ...APPROVAL_STEP, decision: "approve", status: "completed" },
          { ...WEB_STEP, status: "skipped", summary: "Web Search was delegated to the approved capability call." },
          {
            ...CAPABILITY_STEP,
            error: { message: SERPAPI_REASON },
            status: "failed",
            summary: `Capability call failed: ${SERPAPI_REASON}`,
          },
        ],
      },
    },
    // A run canceled while it waited (from another tab, or the recovery
    // card's Cancel run after a restart) refuses the decision; cancelRun
    // (server/rag/agent-runs.js) leaves its steps paused.
    {
      action: "approve",
      answerText: "The approval did not complete: Agent run is not waiting for user input.",
      approvalStatus: "Canceled",
      outcome: "canceled",
      respond: () =>
        Promise.reject({
          response: { data: { error: "Agent run is not waiting for user input." }, status: 409 },
        }),
      runAfter: {
        approvalGates: [WEB_APPROVAL_GATE],
        runId: "run-1",
        status: "canceled",
        steps: WAITING_WEB_ANSWER.agentRunSteps,
      },
    },
  ])(
    "after a $outcome approval the Run Center no longer shows the approval waiting",
    async ({ action, answerText, approvalStatus = "Completed", respond, runAfter }) => {
      const defaultGet = axios.get.getMockImplementation();

      axios.get.mockImplementation((url) =>
        url.endsWith("/agent-runs/run-1") ? Promise.resolve({ data: runAfter }) : defaultGet(url)
      );
      axios.post.mockImplementation((url) =>
        url.endsWith(`/agent-runs/run-1/actions/${action}`) ? respond() : Promise.resolve({ data: {} })
      );
      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "Submit approval chat" }));
      expect(await screen.findByText("Corpus")).toBeInTheDocument();

      // Waiting, the Run Center shows the answer's trace as before.
      let runCenter = await openRunCenter();

      expect(runCenter.getByText("1 active")).toBeInTheDocument();
      expect(cardStatus(runCenter, "Plan")).toBe("Completed");
      expect(cardStatus(runCenter, "Capability Approval")).toBe("Needs input");
      expect(runCenter.getByText(APPROVAL_STEP.summary)).toBeInTheDocument();
      expect(runCenter.queryByText("Web Search")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Chat" }));
      fireEvent.click(screen.getByRole("button", { name: `Mock ${action}` }));
      expect(await screen.findByText(answerText)).toBeInTheDocument();

      runCenter = await openRunCenter();

      expect(runCenter.getByText("0 active")).toBeInTheDocument();
      expect(runCenter.queryByText("Needs input")).toBeNull();
      // The step reads as its run step (decided), or as its canceled run.
      expect(cardStatus(runCenter, "Capability Approval")).toBe(approvalStatus);
      expect(runCenter.getByText(APPROVAL_STEP.summary)).toBeInTheDocument();
    }
  );

  test("after an approval the Run Center shows the to-do the approved step created", async () => {
    const defaultGet = axios.get.getMockImplementation();
    // Pending: the 5 s poll, which follows queued and running tasks, never asks for it.
    const todo = { id: "task-1", label: "Review the contract clauses", status: "pending", type: "agent_action" };
    let tasks = [];

    axios.get.mockImplementation((url) =>
      url.endsWith("/tasks") ? Promise.resolve({ data: { tasks } }) : defaultGet(url)
    );
    axios.post.mockImplementation((url) => {
      if (!url.endsWith("/agent-runs/run-1/actions/approve")) {
        return Promise.resolve({ data: {} });
      }

      tasks = [todo];

      return Promise.resolve({
        data: {
          response: { ...DOCUMENT_ANSWER, agentAnswer: "The to-do was created.", agentRunId: "run-1" },
          run: { approvalGates: [], runId: "run-1", status: "completed", steps: [] },
        },
      });
    });
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Submit approval chat" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mock approve" }));
    expect(await screen.findByText("The to-do was created.")).toBeInTheDocument();

    const runCenter = await openRunCenter();

    expect(runCenter.getByText("1 active")).toBeInTheDocument();
    expect(cardStatus(runCenter, todo.label)).toBe("Pending");
  });

  test("after an approved import the new document can be selected", async () => {
    const defaultGet = axios.get.getMockImplementation();
    const documents = [{ docId: "doc-1", fileName: "benefits-2025.pdf", pageCount: 3 }];

    axios.get.mockImplementation((url) =>
      url.endsWith("/documents") ? Promise.resolve({ data: [...documents] }) : defaultGet(url)
    );
    axios.post.mockImplementation((url) => {
      if (!url.endsWith("/agent-runs/run-1/actions/approve")) {
        return Promise.resolve({ data: {} });
      }

      documents.push({ docId: "doc-2", fileName: "Leave policy.docx", pageCount: 1 });

      return Promise.resolve({
        data: {
          response: { ...DOCUMENT_ANSWER, agentAnswer: "Imported Leave policy.docx.", agentRunId: "run-1" },
          run: { approvalGates: [], runId: "run-1", status: "completed", steps: [] },
        },
      });
    });
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Submit approval chat" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mock approve" }));

    expect(await screen.findByText("Leave policy.docx")).toBeInTheDocument();
  });

  test("the Run Center shows a finished answer whose run matches its trace as the trace has it", async () => {
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Submit document chat" }));
    expect(await screen.findByText("Corpus")).toBeInTheDocument();

    const runCenter = await openRunCenter();

    expect(runCenter.getByText("0 active")).toBeInTheDocument();
    expect(
      [...document.querySelectorAll(".archive-tasks-view article")].map((card) => [
        card.querySelector("header strong").textContent,
        card.querySelector("header span").textContent,
        card.querySelector("header p").textContent,
      ])
    ).toEqual([
      ["Plan", "Completed", DOCUMENT_TRACE[0].summary],
      ["Self Check", "Failed", DOCUMENT_TRACE[1].summary],
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Switch language to 中文" }));
    expect(
      [...document.querySelectorAll(".archive-tasks-view article header strong")].map(
        (name) => name.textContent
      )
    ).toEqual(["计划", "自检"]);
  });

  test("keeps arxiv documents out of chat scope until all scope is selected", async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({
          data: {
            runs: [],
          },
        });
      }

      return Promise.resolve({
        data: [
          {
            docId: "doc-uploaded",
            fileName: "private-notes.pdf",
            pageCount: 2,
          },
          {
            docId: "doc-arxiv",
            fileName: "arxiv-2401.00001.pdf",
            pageCount: 12,
            profile: {
              source: {
                sourceType: "arxiv",
                arxivId: "2401.00001v1",
                relatedToDocId: "doc-uploaded",
                importedByUserConfirmation: true,
              },
            },
          },
        ],
      });
    });

    render(<App />);
    await openWorkspace();

    expect(await screen.findByText("private-notes.pdf")).toBeInTheDocument();
    expect(screen.getByText("arXiv 2401.00001v1")).toBeInTheDocument();
    expect(screen.getByTestId("chat-docids")).toHaveTextContent("doc-uploaded");

    fireEvent.click(screen.getByText("scope-all-2"));

    expect(screen.getByTestId("chat-docids")).toHaveTextContent(
      "doc-uploaded,doc-arxiv"
    );

    fireEvent.click(
      screen.getByLabelText("Include arxiv-2401.00001.pdf in selected chat scope")
    );
    fireEvent.click(screen.getByText("scope-selected-1"));

    expect(screen.getByTestId("chat-docids")).toHaveTextContent("doc-arxiv");
  });

  test("shows agent run recovery actions in the sidebar", async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({
          data: {
            runs: [
              {
                runId: "run-recovery",
                goal: "Recover interrupted document answer",
                status: "waiting_for_user",
                recovery: {
                  actions: [
                    {
                      safety: {
                        label: "Document RAG",
                        reasonCodes: ["non_idempotent", "external_write"],
                        stepId: "step-document",
                        stepType: "document_rag",
                      },
                      stepId: "step-document",
                      type: "retry_failed_step",
                    },
                    {
                      type: "cancel",
                    },
                  ],
                  reason: "server_startup_recovery",
                  replaySafety: {
                    reasonCodes: ["non_idempotent", "external_write"],
                    steps: [
                      {
                        reasonCodes: ["non_idempotent", "external_write"],
                        stepId: "step-document",
                        stepType: "document_rag",
                      },
                    ],
                  },
                },
              },
              {
                runId: "run-web-recovery",
                goal: "Recover interrupted web search",
                status: "waiting_for_user",
                recovery: {
                  actions: [
                    {
                      type: "cancel",
                    },
                  ],
                  reason: "requires_approval",
                  replaySafety: {
                    reasonCodes: ["requires_approval", "non_idempotent"],
                    steps: [
                      {
                        label: "Web Search",
                        reasonCodes: ["requires_approval", "non_idempotent"],
                        stepId: "step-web",
                        stepType: "web_search",
                      },
                    ],
                  },
                },
              },
            ],
          },
        });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({
          data: {
            tasks: [],
          },
        });
      }

      return Promise.resolve({
        data: [
          {
            docId: "doc-1",
            fileName: "benefits-2025.pdf",
            pageCount: 3,
          },
        ],
      });
    });
    axios.post.mockResolvedValue({
      data: {
        run: {
          recovery: {
            actions: [],
          },
          runId: "run-recovery",
          status: "canceled",
          steps: [],
        },
      },
    });

    render(<App />);
    await openWorkspace();

    expect(await screen.findByText("benefits-2025.pdf")).toBeInTheDocument();

    expect(
      await screen.findByText("Recover interrupted document answer")
    ).toBeInTheDocument();
    const recoveryList = within(document.querySelector(".archive-recovery-list"));

    // Reasons, statuses and risks read as labels, not the server's codes.
    expect(recoveryList.getByText("Interrupted by a server restart")).toBeInTheDocument();
    expect(recoveryList.queryByText("server_startup_recovery")).toBeNull();
    expect(
      recoveryList.getByRole("button", { name: "Retry failed step" })
    ).toBeInTheDocument();
    // No step is ever run on its own, so the panel has no "auto replay"
    // verdict: it shows what a replay would risk. (That "resume from step" has
    // no label of its own any more is in workbenchFormatters.test.js.)
    expect(screen.queryByText(/Auto replay/)).toBeNull();
    expect(recoveryList.getAllByText("Run status").length).toBeGreaterThan(0);
    expect(recoveryList.getAllByText("Waiting for user").length).toBe(4);
    expect(recoveryList.getByText("Document RAG")).toBeInTheDocument();
    expect(
      recoveryList.getByText("Not idempotent, External write")
    ).toBeInTheDocument();
    // A run with nothing to retry describes the step it stopped at.
    expect(recoveryList.getByText("Requires approval")).toBeInTheDocument();
    expect(recoveryList.getByText("Web Search")).toBeInTheDocument();
    expect(
      recoveryList.getByText("Requires approval, Not idempotent")
    ).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]);

    await waitFor(() =>
      expect(axios.post).toHaveBeenCalledWith(
        "http://localhost:5001/agent-runs/run-recovery/recovery/actions/cancel",
        {},
        expect.objectContaining({ timeout: 0 })
      )
    );
  });

  test("removes a document from the UI after delete succeeds", async () => {
    render(<App />);
    await openWorkspace();

    const removeButton = await screen.findByLabelText("Remove benefits-2025.pdf");
    removeButton.click();
    // The sidebar asks first (WorkspaceSidebar.test.jsx); confirm.
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(screen.queryByText("benefits-2025.pdf")).not.toBeInTheDocument()
    );
    expect(axios.delete).toHaveBeenCalledWith(
      "http://localhost:5001/documents/doc-1",
      expect.objectContaining({ timeout: 30000 })
    );
  });

  test("opens a workspace without documents on its empty state", async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({ data: { runs: [] } });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({ data: { tasks: [] } });
      }

      return Promise.resolve({ data: [] });
    });
    render(<App />);
    await openWorkspace();

    expect(await screen.findByText("No documents yet")).toBeInTheDocument();
    expect(screen.getByText("Agent workspace is empty")).toBeInTheDocument();
    expect(screen.getByText("Upload mock")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear workspace" })).toBeDisabled();
    // The header no longer carries a placeholder workspace name or account,
    // nor a button that only shows a message.
    expect(screen.queryByText("Finance Policy QA")).not.toBeInTheDocument();
    expect(screen.queryByText("AK")).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("banner"))
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
    ).toEqual([
      "Workspace documents summary",
      "Conversation turns summary",
      "Switch language to 中文",
    ]);
  });

  test("posts answer feedback from the conversation panel", async () => {
    render(<App />);
    await openWorkspace();

    await screen.findByText("benefits-2025.pdf");
    fireEvent.click(screen.getByText("Send feedback"));

    await waitFor(() =>
      expect(axios.post).toHaveBeenCalledWith(
        "http://localhost:5001/feedback",
        expect.objectContaining({
          docIds: ["doc-1"],
          feedbackType: "hallucination",
          note: "This answer is not supported.",
          question: "What changed?",
          answer: expect.objectContaining({
            agentAnswer: "Unsupported answer.",
          }),
        }),
        expect.objectContaining({ timeout: 30000 })
      )
    );
    // No userId: a random browser id hid every ownerless upload from chat.
    expect(
      axios.post.mock.calls.findLast(([url]) => url.endsWith("/feedback"))[1]
    ).not.toHaveProperty("userId");
  });

  test("asks arxiv only when the user clicks, and imports only the papers picked", async () => {
    let documentFetchCount = 0;

    axios.get.mockImplementation((url) => {
      if (url.endsWith("/agent-runs/recovery")) {
        return Promise.resolve({
          data: {
            runs: [],
          },
        });
      }

      if (url.includes("/documents/doc-upload/arxiv/suggestions")) {
        return Promise.resolve({
          data: {
            document: {
              docId: "doc-upload",
              fileName: "rag-notes.pdf",
            },
            topic: "retrieval augmented generation",
            queryPolicy: {
              allowed: true,
              policyVersion: "external_query_policy_v1",
              removedTermCount: 2,
              removedTerms: [
                {
                  reason: "sensitive_profile_term",
                  value: "[redacted]",
                },
                {
                  reason: "generic_or_restricted_term",
                  value: "[redacted]",
                },
              ],
              riskFlags: ["query_sanitized"],
              sanitizedQuery: "retrieval augmented generation",
            },
            requestedMaxResults: 3,
            selectionToken: "selection-token-1",
            papers: [
              {
                arxivId: "2401.00001v1",
                title: "Retrieval Augmented Generation for Archives",
              },
              {
                arxivId: "2401.00002v1",
                title: "Grounded Question Answering with Documents",
              },
              {
                arxivId: "2401.00003v1",
                title: "Hybrid Retrieval for Private Workspaces",
              },
            ],
            task: {
              id: "external_recommendation:arxiv:doc-upload",
              type: "external_recommendation",
              status: "waiting_for_user",
              label: "arXiv recommendations",
              summary: "Found 3 arXiv recommendations for review.",
            },
            trace: {
              externalQueryPolicy: {
                sanitizedQuery: "retrieval augmented generation",
              },
            },
          },
        });
      }

      if (url.endsWith("/documents/arxiv/suggestions")) {
        return Promise.resolve({
          data: {
            suggestions: [],
          },
        });
      }

      if (url.endsWith("/tasks")) {
        return Promise.resolve({
          data: {
            tasks: [
              {
                id: "external_recommendation:arxiv:doc-upload",
                type: "external_recommendation",
                status: "waiting_for_user",
                label: "arXiv recommendations",
                summary: "Found 3 arXiv recommendations for review.",
                items: [
                  {
                    id: "2401.00001v1",
                    label: "Retrieval Augmented Generation for Archives",
                    status: "waiting_for_user",
                  },
                ],
              },
            ],
          },
        });
      }

      documentFetchCount += 1;

      return Promise.resolve({
        data:
          documentFetchCount > 1
            ? [
                {
                  docId: "doc-1",
                  fileName: "benefits-2025.pdf",
                  pageCount: 3,
                },
                {
                  docId: "doc-upload",
                  fileName: "rag-notes.pdf",
                  pageCount: 2,
                },
                {
                  docId: "doc-arxiv",
                  fileName: "arxiv-2401.00001.pdf",
                  pageCount: 12,
                  profile: {
                    source: {
                      sourceType: "arxiv",
                      arxivId: "2401.00001v1",
                      relatedToDocId: "doc-upload",
                      importedByUserConfirmation: true,
                    },
                  },
                },
              ]
            : [
                {
                  docId: "doc-1",
                  fileName: "benefits-2025.pdf",
                  pageCount: 3,
                },
              ],
      });
    });
    axios.post.mockImplementation((url, payload) => {
      if (
        url.includes(
          "/tasks/external_recommendation%3Aarxiv%3Adoc-upload/actions/confirm"
        )
      ) {
        return Promise.resolve({
          data: {
            task: {
              id: "external_recommendation:arxiv:doc-upload",
              type: "external_recommendation",
              status: "queued",
              label: "arXiv import",
              summary: "Queued 2 selected arXiv recommendations for import.",
            },
          },
        });
      }

      if (url.includes("/documents/doc-upload/arxiv/import")) {
        return Promise.resolve({
          data: {
            importedCount: 1,
            skippedCount: 0,
            failedCount: 0,
            importedPapers: [
              {
                docId: "doc-arxiv",
                fileName: "arxiv-2401.00001.pdf",
              },
            ],
          },
        });
      }

      return Promise.resolve({
        data: {},
      });
    });

    render(<App />);
    await openWorkspace();

    await screen.findByText("benefits-2025.pdf");
    fireEvent.click(screen.getByText("Upload mock"));

    // An upload sends nothing to arXiv: the search is the user's click.
    const findButton = await screen.findByRole("button", {
      name: "Find related arXiv papers for rag-notes.pdf",
    });
    const suggestionRequests = () =>
      axios.get.mock.calls.filter(([url]) =>
        url.includes("/documents/doc-upload/arxiv/suggestions?")
      );
    expect(suggestionRequests()).toHaveLength(0);
    expect(screen.queryByText("arXiv recommendations")).not.toBeInTheDocument();

    fireEvent.click(findButton);

    expect(await screen.findByText("arXiv recommendations")).toBeInTheDocument();
    expect(suggestionRequests()).toHaveLength(1);
    expect(
      await screen.findByText("Retrieval Augmented Generation for Archives")
    ).toBeInTheDocument();
    expect(
      screen.getByText("arXiv search uses cleaned topic:")
    ).toBeInTheDocument();
    expect(screen.queryByText(/Customer Alpha|ACME-X42|Evelyn Stone/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Not now/i }));

    await waitFor(() =>
      expect(
        screen.queryByText("Retrieval Augmented Generation for Archives")
      ).not.toBeInTheDocument()
    );

    fireEvent.click(
      await screen.findByLabelText(
        "Review saved arXiv recommendations for rag-notes.pdf"
      )
    );

    expect(
      await screen.findByText("Retrieval Augmented Generation for Archives")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(
      await screen.findByText("Found 3 arXiv recommendations for review.")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    expect(screen.getByRole("button", { name: /Import 0/i })).toBeDisabled();
    fireEvent.click(
      screen.getByLabelText("Select Retrieval Augmented Generation for Archives")
    );
    fireEvent.click(
      screen.getByLabelText("Select Hybrid Retrieval for Private Workspaces")
    );
    expect(
      screen.getByLabelText("Select Grounded Question Answering with Documents")
    ).not.toBeChecked();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Import 2/i })).toBeEnabled()
    );

    fireEvent.click(screen.getByRole("button", { name: /Import 2/i }));

    await waitFor(() =>
      expect(axios.post).toHaveBeenCalledWith(
        "http://localhost:5001/tasks/external_recommendation%3Aarxiv%3Adoc-upload/actions/confirm",
        {
          docId: "doc-upload",
          selectedArxivIds: ["2401.00001v1", "2401.00003v1"],
          selectionToken: "selection-token-1",
        },
        expect.objectContaining({ timeout: 0 })
      )
    );
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(
      await screen.findByText("Retrieval Augmented Generation for Archives")
    ).toBeInTheDocument();
    // The task-log poll now ticks every 5s, so this end-to-end flow can
    // outlast jest's default 5s test timeout.
  }, 20000);

  // A search that finds nothing shows no panel, so the user is told why.
  test("says so when a search for related arXiv papers finds nothing", async () => {
    const info = vi.spyOn(message, "info").mockImplementation(() => {});
    const defaultGet = axios.get.getMockImplementation();
    let reason = "external_query_blocked";

    axios.get.mockImplementation((url) =>
      url.includes("/documents/doc-1/arxiv/suggestions?")
        ? Promise.resolve({
            data: {
              document: { docId: "doc-1", fileName: "benefits-2025.pdf" },
              papers: [],
              reason,
            },
          })
        : defaultGet(url)
    );

    render(<App />);
    await openWorkspace();

    const findButton = await screen.findByRole("button", {
      name: "Find related arXiv papers for benefits-2025.pdf",
    });

    fireEvent.click(findButton);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "Nothing was sent to arXiv: this document has no searchable topic word left after cleaning."
      )
    );

    reason = "no_relevant_arxiv_matches";
    await waitFor(() => expect(findButton).toBeEnabled());
    fireEvent.click(findButton);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith("No related arXiv papers found.")
    );
    expect(screen.queryByText("arXiv recommendations")).not.toBeInTheDocument();
    info.mockRestore();
  });
});
