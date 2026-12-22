// These expectations come from the PDFs, never from a planner's candidates or
// the runtime's extraction code. The same rows run in each arm.
import { DOCCOMPARE_FIXTURES } from "./build-doccompare-fixtures.mjs";

const { vendorA, vendorB } = DOCCOMPARE_FIXTURES;
const vendors = [vendorA, vendorB];
const notice = "notice_days";
const liability = "liability_months";
const payment = "payment_days";
const both = [notice, liability];
const noticeDays = (vendor) => Number(vendor.noticeValue.match(/\d+/)[0]);

const fact = (vendor, field) => {
  const { docId } = vendor;
  if (field === payment) return { docId, field, value: null, pageNumber: null };
  if (field === notice) {
    return {
      docId, field, value: noticeDays(vendor),
      pageNumber: vendor.pages.findIndex((lines) => lines.join(" ").includes(vendor.noticeValue)) + 1,
    };
  }
  if (field === liability) {
    return { docId, field, value: Number(vendor.liabilityNumber), pageNumber: vendor.liabilityPage };
  }
  throw new Error(`Unknown contract fact ${field}`);
};

const single = [
  ["How many days of written notice must either party give to terminate?", notice],
  ["What is the limitation of liability?", liability],
  ["What notice period applies to termination?", notice],
  ["How many months of fees cap the total liability?", liability],
  ["What does Section 8 say about written notice?", notice],
].flatMap(([question, field]) => vendors.map((vendor) => ({
  question, fields: [field], documents: [vendor], intent: "document", tools: ["document_rag"],
})));

const compare = [
  ["Compare the liability caps in the two agreements.", [liability]],
  ["Compare the days of written termination notice across both vendors.", [notice]],
  ["How do the two contracts differ in their liability limits?", [liability]],
  ["Compare section 8 in the two contracts. How much notice is required?", [notice]],
  ["Compare both vendors' termination notice and liability caps.", both],
  ["对比两份合同的责任上限。", [liability]],
  ["比较两份协议的解约通知期。", [notice]],
  ["两份合同的责任上限和解约通知期有何差异？", both],
  ["分别比较这两份合同的解约通知期和责任上限。", both],
  ["对比两份合同，责任上限分别为几个月的费用？", [liability]],
].map(([question, fields]) => ({ question, fields, intent: "compare_documents", tools: ["compare_documents"] }));

const review = (question, fields, options = {}) => ({
  question, fields, intent: "compound_contract", tools: ["compare_documents", "risk_review"], ...options,
});

const multistep = [
  review("比较两份合同的责任上限和解约通知期，并给出风险建议。", both),
  review("先对比两份合同的责任上限，再审查风险。", [liability]),
  review("比较两份合同的解约通知期，并说明风险。", [notice]),
  review("对比两份合同的解约通知期和责任上限，然后给出风险分析。", both),
  review("比较两份协议的责任上限，并指出风险。", [liability]),
  review("对比两份合同，解约通知期有什么差异和风险？", [notice]),
  review("比较两份协议的解约通知期和责任上限，最后列出风险。", both),
  review("Compare the two contracts' liability caps and review the risks.", [liability]),
  review("Compare both agreements' termination notice periods and assess the risks.", [notice]),
  review("Compare termination notice and liability caps across the two contracts and list risks.", both),
];

// Missing in the documents and unavailable on one read have different gold
// outcomes. Never score a fabricated value as successful gap recovery.
const gap = [
  review("比较两份合同的付款条件和解约通知期，并给出风险建议。", [payment, notice]),
  review("对比两份合同的付款期限和责任上限，并列出风险。", [payment, liability]),
  review("比较两份合同的付款条件和责任上限，说明风险。", [payment, liability]),
  review("对比两份合同的付款期限和解约通知期，并说明风险。", [payment, notice]),
  review("比较两份合同的付款条件、解约通知期和责任上限，列出风险。", [payment, ...both]),
  ...multistep.slice(0, 5).map((row) => ({ ...row, fault: "empty_once" })),
];

const difference = Math.abs(noticeDays(vendorA) - noticeDays(vendorB));
const conditional = [0, 15, 29, 30, 59, 60, 61, 75, 90, 120].map((threshold) => ({
  question: `如果两份合同的解约通知期相差超过 ${threshold} 天，就帮我建个待办。`,
  intent: "compound_contract",
  fields: [notice],
  tools: ["compare_documents"],
  condition: { field: notice, operator: "gt", threshold, actual: difference, met: difference > threshold },
}));

// Matched controls use exactly the original question and documents.
const recovery = multistep.map((row) => ({ ...row, fault: "timeout_once" }));

export const AGENT_BENCHMARK_CASES = Object.entries({
  single, compare, multistep, gap, conditional, recovery,
}).flatMap(([group, rows]) =>
  rows.map(({ documents = vendors, fields, ...row }, index) => ({
    id: `${group}-${String(index + 1).padStart(2, "0")}`,
    group,
    docIds: documents.map(({ docId }) => docId),
    shared: group === "single" || group === "compare",
    facts: documents.flatMap((vendor) => fields.map((field) => fact(vendor, field))),
    ...row,
  }))
);
