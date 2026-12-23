import { describe, expect, test } from "vitest";
// The one import here that reaches into server/. The frontend job installs no
// server packages, which works because this module and the two it imports
// (lib/normalize-text.js, rag/skills/skill-contract.js) import no package.
import {
  isStepRetryAllowed,
  listStepReplaySafetyPolicies,
} from "../../server/rag/agent-run-step-replay-safety.js";
import { TRANSLATIONS, createTranslator } from "../archiveI18n";
import {
  formatRecoveryActionLabel,
  formatStatusLabel,
  formatStepLabel,
  getRecoveryActionSuccessMessage,
  isStepRetrySupported,
  listSelfRetryableStepTypes,
} from "./workbenchFormatters";

describe("workbench formatters", () => {
  // The chat's run panel only has the steps, so it decides by itself whether a
  // failed step gets a Retry button. Its list has to be the server's: the
  // server refuses the retry of every other type with 409.
  test("the client's self-retryable step types are the server's replay matrix", () => {
    expect(listSelfRetryableStepTypes()).toEqual(
      listStepReplaySafetyPolicies()
        .map((policy) => policy.stepType)
        .filter(isStepRetryAllowed)
        .sort()
    );
  });

  test("a graph node's step and an approval-capable primary step are not retried from the client", () => {
    expect(isStepRetrySupported("document_rag")).toBe(true);
    expect(isStepRetrySupported(" Document_RAG ")).toBe(true);
    expect(isStepRetrySupported("capability_call")).toBe(true);

    for (const stepType of [
      "custom_skill",
      "graph_node",
      "web_search",
      "arxiv_import",
      "inventory",
      "",
      undefined,
      null,
    ]) {
      expect(isStepRetrySupported(stepType)).toBe(false);
    }
  });

  test("recovery actions are retry and cancel; resume is not one of them", () => {
    const en = createTranslator("en");
    const zh = createTranslator("zh");

    expect(formatRecoveryActionLabel("retry_failed_step", en)).toBe("Retry failed step");
    expect(formatRecoveryActionLabel("cancel", en)).toBe("Cancel");
    // No dedicated label or message is left for the removed action.
    expect(formatRecoveryActionLabel("resume_from_step", en)).toBe("resume from step");
    expect(getRecoveryActionSuccessMessage("resume_from_step", en)).toBe(
      "Agent run recovery action completed."
    );
    expect(getRecoveryActionSuccessMessage("cancel", en)).toBe("Agent run canceled.");
    expect(formatRecoveryActionLabel("retry_failed_step", zh)).toBe("重试失败的步骤");
    expect(formatRecoveryActionLabel("cancel", zh)).toBe("取消");
    expect(getRecoveryActionSuccessMessage("cancel", zh)).toBe("Agent 运行已取消。");
    expect(getRecoveryActionSuccessMessage("retry_failed_step", zh)).toBe(
      "Agent 运行的恢复操作已完成。"
    );
  });

  test("run, task and step statuses, recovery reasons and replay risks read as labels", () => {
    const en = createTranslator("en");
    const zh = createTranslator("zh");

    expect(formatStatusLabel("waiting_for_user", en)).toBe("Waiting for user");
    expect(formatStatusLabel("completed", en)).toBe("Completed");
    expect(formatStatusLabel("failed_step_ready", en)).toBe("A failed step can be retried");
    expect(formatStatusLabel("non_idempotent", en)).toBe("Not idempotent");
    expect(formatStatusLabel("unsupported_step_type", en)).toBe("Unsupported step type");
    expect(formatStatusLabel("waiting_for_user", zh)).toBe("等待用户处理");
    expect(formatStatusLabel("non_idempotent", zh)).toBe("非幂等");
    // A value without a label still reads as words; a missing one is pending.
    expect(formatStatusLabel("some_new_reason", en)).toBe("Some new reason");
    expect(formatStatusLabel(undefined, en)).toBe("Pending");
  });

  // Values the server sends that a Chinese reader saw in English: a skill not
  // run, a reused graph node, goal checks and deliverables, an arXiv paper's
  // own state, a clarification reason and every manual-recovery reason
  // (server/rag/agent-run-recovery.js and the checkpoint reconciliation).
  test("the server's other statuses and reasons have Chinese labels", () => {
    const zh = createTranslator("zh");

    for (const status of [
      "not_run",
      "reused",
      "blocked",
      "waiting_for_approval",
      "not_requested",
      "imported",
      "already_indexed",
      "downloading",
      "ingesting",
      "capability_approval_required",
      "document_follow_up_limit_reached",
      "graph_resume_failed",
      "checkpoint_digest_mismatch",
      "graph_finalization_requires_recovery",
      "graph_checkpoint_missing",
      "graph_checkpoint_version_not_resumable",
      "graph_outer_plan_not_resumable",
      "graph_resume_executor_unavailable",
      "invalid_checkpoint_shape",
      "duplicate_checkpoint_node_run",
      "unknown_in_flight_node",
      "checkpoint_step_mismatch",
      "completed_step_without_checkpoint",
      "failed_node_requires_recovery",
      "failed_step_checkpoint_mismatch",
      "checkpoint_missing_completed_step",
    ]) {
      expect(formatStatusLabel(status, zh), status).not.toMatch(/[A-Za-z]/);
    }
  });

  test("a capability call step is told apart from the step whose approval queued it", () => {
    const en = createTranslator("en");

    expect(formatStepLabel({ label: "Web Search", type: "capability_call" }, en)).toBe(
      "Web Search (capability call)"
    );
    expect(formatStepLabel({ label: "Web Search", type: "web_search" }, en)).toBe("Web Search");
    expect(
      formatStepLabel({ label: "Web Search", type: "capability_call" }, createTranslator("zh"))
    ).toBe("网页搜索（能力调用）");
    expect(formatStepLabel({ type: "self_check" }, en)).toBe("self_check");
  });

  // The goal steps as server/rag/agent-contract-execution.js adds them: their
  // labels are in the question's language (server/rag/contract-task-plan.js),
  // every other English.
  test("a step is named in the app's language, a contract goal like its node in the replay", () => {
    const steps = [
      { label: "Plan", type: "plan" },
      { label: "Compare contract clauses", type: "contract_evidence" },
      // The repair names the goal it repairs, and is no goal itself.
      { detail: { goalId: "compare" }, label: "Evidence repair", type: "gap_analysis" },
      { detail: { goalId: "compare", status: "completed" }, label: "逐项比较", type: "self_check" },
      { detail: { goalId: "risk", status: "completed" }, label: "核对风险", type: "self_check" },
      { label: "Some New Step", type: "some_new_step" },
    ];
    const names = (locale) => steps.map((step) => formatStepLabel(step, createTranslator(locale)));

    expect(names("zh")).toEqual([
      "计划",
      "对比合同条款",
      "补齐证据",
      "对比文档",
      "评估风险",
      "Some New Step",
    ]);
    expect(names("en")).toEqual([
      "Plan",
      "Compare contract clauses",
      "Evidence repair",
      "Compare documents",
      "Review risk",
      "Some New Step",
    ]);
  });

  test("an English step name is the server's own label", () => {
    const names = Object.entries(TRANSLATIONS.en).filter(([key]) => key.startsWith("step."));

    expect(names).not.toHaveLength(0);
    expect(names.map(([key]) => key)).toEqual(names.map(([, name]) => `step.${name}`));
  });
});
