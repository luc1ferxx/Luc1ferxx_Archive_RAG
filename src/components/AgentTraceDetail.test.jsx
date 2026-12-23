import { render, screen } from "@testing-library/react";
import { createTranslator } from "../archiveI18n";
import AgentTraceDetail from "./AgentTraceDetail";

const t = createTranslator("en");

// The contract path records its goals and its repair under two step types of
// the normal path, with fields of its own (server/rag/agent-contract-execution.js).
// src/components/RenderQA.test.jsx pins the normal self-check box.
test("a contract goal step shows its own status, not self-check counters it never had", () => {
  render(
    <AgentTraceDetail
      step={{ detail: { goalId: "compare", status: "partial" }, type: "self_check" }}
      t={t}
    />
  );

  expect(screen.getByText("Status").nextSibling).toHaveTextContent("Partial");
  expect(screen.queryByText("Passed")).toBeNull();
  expect(screen.queryByText("Citations")).toBeNull();
});

test("a contract repair step shows its record, not an empty gap box", () => {
  render(
    <AgentTraceDetail
      step={{
        detail: {
          after: 2,
          before: 2,
          docIds: ["doc-a", "doc-b"],
          field: "payment_term",
          goalId: "compare",
          reason: "missing_evidence",
          status: "unresolved",
          strategy: "focused_clause_query",
        },
        type: "gap_analysis",
      }}
      t={t}
    />
  );

  expect(screen.getByText("Reason").nextSibling).toHaveTextContent("Missing evidence");
  expect(screen.getByText("Strategy").nextSibling).toHaveTextContent("Targeted clause search");
  expect(screen.getByText("Before").nextSibling).toHaveTextContent("2");
});

test("the repair record reads in Chinese and lists no raw document ids", () => {
  render(
    <AgentTraceDetail
      step={{
        detail: { docIds: ["doc-a"], field: "payment_days", reason: "missing_evidence", status: "unresolved" },
        type: "gap_analysis",
      }}
      t={createTranslator("zh")}
    />
  );

  expect(screen.getByText("状态").nextSibling).toHaveTextContent("未解决");
  expect(screen.getByText("原因")).toBeInTheDocument();
  expect(screen.getByText("字段").nextSibling).toHaveTextContent("付款期限");
  expect(screen.queryByText(/doc-a/)).toBeNull();
});
