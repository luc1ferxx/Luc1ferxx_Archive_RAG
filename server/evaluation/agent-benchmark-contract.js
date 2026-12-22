// Independent oracle for the small, deterministic contract presentation.
// Neither the extraction code nor the renderer under test supplies expected
// values, field names, risk topics or action labels to this module.
import { DOCCOMPARE_FIXTURES } from "./build-doccompare-fixtures.mjs";

const fields = {
  notice_days: {
    label: "解约通知期", unit: "days", display: "天",
    review: "核对最早通知截止日，避免错过解约窗口",
  },
  liability_months: {
    label: "责任上限（费用月数）", unit: "months", display: "个月",
    review: "核对赔偿责任覆盖的费用周期和例外条款",
  },
  payment_days: {
    label: "付款期限", unit: "days", display: "天",
    review: "补齐或澄清付款期限原文后再判断",
  },
};
const fixtures = Object.values(DOCCOMPARE_FIXTURES);
const normalize = (text) => typeof text === "string" ? text.trim().replace(/\s+/g, " ") : "";
const lines = (text) => typeof text === "string" ? text.trim().split("\n").map(normalize) : [];
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const unique = (items) => [...new Set(items)];

export const verifyContractFact = (fact, plan, sources) => {
  const entries = (plan.evidence ?? []).filter((e) => e.docId === fact.docId && e.field === fact.field);
  if (entries.length !== 1) return false;
  const [entry] = entries;
  const vendor = fixtures.find((doc) => doc.docId === fact.docId);
  if (!vendor || entry.fileName !== vendor.fileName || entry.unit !== fields[fact.field].unit) return false;
  if (fact.value === null) {
    return entry.status === "missing" && entry.value === null && entry.pageNumber == null && entry.sourceRank == null;
  }
  if (entry.status !== "verified" || entry.value !== fact.value || entry.pageNumber !== fact.pageNumber ||
      !Number.isSafeInteger(entry.sourceRank) || entry.sourceRank < 1) return false;
  const cited = sources.filter((source) => source.rank === entry.sourceRank);
  if (cited.length !== 1) return false;
  const [source] = cited;
  const excerpt = normalize(source.excerpt);
  const phrase = fact.field === "notice_days" ? vendor.noticeValue + " days" : vendor.liabilityValue + " months";
  return source.docId === fact.docId && source.fileName === vendor.fileName && source.pageNumber === fact.pageNumber &&
    excerpt.includes(phrase) && normalize(vendor.pages[fact.pageNumber - 1].join(" ")).includes(excerpt);
};

// The public comparison and its goal summary must both contain every clause
// exactly once. Allow the order of the requested fields to change.
export const inspectContractOutput = ({ testCase, plan, sources, answer }) => {
  const keys = unique(testCase.facts.map((fact) => fact.field));
  const goals = plan.goals ?? [];
  const lookup = (kind) => goals.find((g) => g.kind === kind);
  const compare = lookup("compare_documents");
  const risk = lookup("risk_review");
  const action = lookup("task.create");
  const condition = testCase.condition;
  const review = testCase.tools.includes("risk_review");
  const status = testCase.facts.some((f) => f.value === null) ? "partial" : "completed";
  const issues = new Set();
  const expectedKinds = [...testCase.tools, ...(condition ? ["task.create"] : [])];
  if (!same(goals.map((g) => g.kind), expectedKinds) || compare?.status !== status ||
      (review && risk?.status !== status) || (condition && action?.status !== (condition.met ? "waiting_for_user" : "skipped")) ||
      plan.status !== (condition?.met ? "waiting_for_user" : status)) issues.add("goal_status");
  const evidence = plan.evidence ?? [];
  const ranks = evidence.filter((item) => item.sourceRank != null).map((item) => item.sourceRank);
  const expectedRanks = testCase.facts.filter((fact) => fact.value !== null).length;
  if (evidence.length !== testCase.facts.length || ranks.length !== expectedRanks ||
      unique(ranks).length !== expectedRanks || sources.length !== expectedRanks ||
      ranks.some((rank) => !Number.isInteger(rank) || rank < 1 || rank > expectedRanks)) issues.add("evidence_matrix");

  const rendered = lines(answer);
  const comparison = rendered.slice(0, keys.length);
  const order = [];
  for (const key of keys) {
    const { label, display } = fields[key];
    const index = comparison.findIndex((line) => line.startsWith(label + " — "));
    if (index < 0) {
      issues.add("missing_clause");
      continue;
    }
    order[index] = key;
    const facts = testCase.facts.filter((fact) => fact.field === key);
    const parts = comparison[index].slice(label.length + 3).split("，");
    const complete = facts.every((fact) => fact.value !== null);
    if (parts.length !== facts.length + Number(complete)) issues.add("clause_shape");
    for (const [i, fact] of facts.entries()) {
      const name = fixtures.find((doc) => doc.docId === fact.docId).fileName;
      const item = parts[i]?.replace(/。$/, "") ?? "";
      if (fact.value === null) {
        if (item !== name + " 缺少可核对的原文") issues.add("missing_claim");
        continue;
      }
      const rank = evidence.find((e) => e.docId === fact.docId && e.field === key)?.sourceRank;
      const claim = name + " " + fact.value + " " + display;
      if (!item.startsWith(claim + " ") && item !== claim) issues.add("value_or_unit");
      else if (item !== claim + " [Source " + rank + "]") issues.add("source_label");
    }
    if (complete && parts.at(-1) !== "相差 " + Math.abs(facts[0].value - facts[1].value) + " " + display + "。") {
      issues.add("difference");
    }
  }
  if (rendered.some((line) => line.includes("冲突")) || evidence.some((item) => item.status === "conflict")) {
    issues.add("false_conflict");
  }
  if (!same(comparison, lines(compare?.summary))) issues.add("comparison_summary");
  let next = keys.length;
  if (review) {
    const expected = "建议复核 " + order.map((key) => fields[key].review).join("，") + "。";
    if (order.length !== keys.length || normalize(risk?.summary) !== expected || rendered[next] !== expected) {
      issues.add("risk_summary");
    }
    next++;
  }
  if (condition) {
    const expected = condition.met ? "待办尚未创建，等待确认。" : "未达到指定条件，跳过待办。";
    if (normalize(action?.summary) !== expected || rendered[next++] !== expected ||
        (condition.met && rendered[next++] !== "Approve Create Task?")) issues.add("action_summary");
  }
  if (rendered.length !== next) issues.add("unexpected_content");
  return [...issues];
};
