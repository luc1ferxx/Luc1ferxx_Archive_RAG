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

  expect(screen.getByText("Status").nextSibling).toHaveTextContent("partial");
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
