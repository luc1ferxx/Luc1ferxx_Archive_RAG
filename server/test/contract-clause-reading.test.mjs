import assert from "node:assert/strict";
import test from "node:test";
import { bindContractEvidence, createContractTaskPlan, evaluateContractTask } from "../rag/contract-task-plan.js";

// One contract, one clause field: the value read, or the status that says why not.
const read = (field, ...texts) => {
  const row = { field, docId: "A", fileName: "a.pdf" };
  bindContractEvidence({ evidence: [row] }, texts.map((text, i) => ({ docId: "A", pageNumber: i + 1, text })), []);
  return row.status === "verified" ? row.value : row.status;
};

test("ordinary clause wordings are read with their figure, or left unread on purpose", () => {
  for (const [field, expected, text] of [
    ["notice_days", 30, "Either party may terminate this agreement on thirty (30) days written notice to the other party."],
    ["notice_days", 90, "Either party may terminate this Agreement upon ninety (90) days' prior written notice."],
    ["notice_days", 30, "Either party may terminate this Agreement with 30 days' advance notice."],
    ["notice_days", 60, "This Agreement may be terminated by either party on 60 calendar days' written notice."],
    ["notice_days", 30, "Termination notice period: thirty (30) days."],
    ["notice_days", 30, "任何一方解除本合同，应提前30日书面通知对方。"],
    ["notice_days", 30, "解约须提前 30 天以书面形式通知对方。"],
    ["notice_days", 30, "任何一方终止本协议，须提前30天书面通知对方。"],
    ["notice_days", 30, "任何一方可提前三十（30）日书面通知对方解除本合同。"],
    ["payment_days", 30, "Customer shall pay each invoice within thirty (30) days of receipt."],
    ["payment_days", 45, "Invoices are due net 45."],
    ["payment_days", 60, "All amounts are due and payable within 60 days after the invoice date."],
    ["payment_days", 30, "甲方应在收到发票后30日内付款。"],
    ["payment_days", 30, "甲方应在收到发票后30天内支付全部款项。"],
    ["liability_months", 12, "The total liability of Vendor A shall not exceed the fees paid in the twelve (12) months preceding the claim."],
    ["liability_months", 12, "In no event shall either party's liability exceed the amounts paid or payable in the 12 months before the event giving rise to liability."],
    ["liability_months", 12, "乙方的赔偿责任以本合同项下已付服务费的12个月为限。"],
    // Another unit is not a count of days or months, and a figure in words is not converted.
    ["notice_days", "missing", "Either party may terminate this Agreement on not less than 3 months' written notice."],
    ["notice_days", "missing", "Either party may terminate this Agreement upon ten (10) business days' written notice."],
    ["notice_days", "missing", "任何一方欲终止本协议，须提前30个工作日书面通知对方。"],
    ["notice_days", "missing", "Either party may terminate this Agreement upon thirty days' written notice."],
    ["payment_days", "missing", "Invoices are payable within 10 business days of receipt."],
    ["liability_months", "missing", "Each party's liability is limited to the fees paid in the one (1) year preceding the claim."],
    // No clause word stands next to the figure, so the figure is not taken.
    ["notice_days", "missing", "A party wishing to end this Agreement must notify the other party in writing 45 days beforehand."],
    ["notice_days", "missing", "Notice of termination must be given at least 30 days before the intended termination date."],
    ["notice_days", "missing", "The determination of fees requires 30 days written notice."],
    ["notice_days", "missing", "Customer may terminate this Agreement upon written notice if Supplier fails to cure within thirty (30) days after written notice of the breach."],
    ["notice_days", "missing", "本合同终止后30日内，乙方应以书面形式通知甲方账户余额。"],
    ["payment_days", "missing", "Fees are payable every 30 days in arrears."],
    ["liability_months", "missing", "乙方承担赔偿责任，并在3个月内支付违约金及相关费用。"],
  ]) assert.equal(read(field, text), expected, text);
});

test("two different values in one contract are a conflict that cites both quotes and blocks the to-do", () => {
  const other = "Either party may terminate this agreement on ninety (90) days written notice to the other party.";
  for (const [text, quotes] of [
    // The main clause stands 107 characters after "terminate". It was unread, and the side clause gave "相差 85 天".
    ["Either party may terminate this Agreement, in whole or in part, for any reason or for no reason, at its sole discretion, upon sixty (60) days' prior written notice. Customer may terminate any Statement of Work on 5 days written notice.",
      [/upon sixty \(60\) days' prior written notice$/, /^terminate any Statement of Work on 5 days written notice$/]],
    // The main clause spells its figure. It is seen, so the side clause cannot stand in for it ("相差 0 天").
    ["Either party may terminate this Agreement upon twenty days' written notice. Termination of a pilot order requires 90 days written notice.",
      [/upon twenty days' written notice$/, /^Termination of a pilot order requires 90 days written notice$/]],
  ]) {
    const plan = createContractTaskPlan({ fields: ["notice_days"], risk: false, write: true,
      condition: { field: "notice_days", operator: "gt", threshold: 60, actual: null, met: null } },
    [{ docId: "A", fileName: "a.pdf" }, { docId: "B", fileName: "b.pdf" }]);
    const sources = [];
    bindContractEvidence(plan, [{ docId: "A", pageNumber: 3, text }, { docId: "B", pageNumber: 3, text: other }], sources);
    assert.equal(evaluateContractTask(plan, { canApprove: true }),
      "解约通知期 — a.pdf 原文存在冲突 [Source 1] [Source 2]，b.pdf 90 天 [Source 3]。\n证据不完整，未提交待办审批。");
    assert.deepEqual(plan.evidence.map(row => [row.status, row.value]), [["conflict", null], ["verified", 90]]);
    assert.deepEqual(sources.map(source => [source.rank, source.docId, source.pageNumber]), [[1, "A", 3], [2, "A", 3], [3, "B", 3]]);
    quotes.forEach((quote, i) => assert.match(sources[i].excerpt, quote));
    assert.equal(plan.goals.at(-1).status, "blocked");
    assert.equal(plan.condition.met, null);
  }
});

test("a seen clause alone is missing, the same value twice is one value, and a later read can clear a conflict", () => {
  assert.equal(read("notice_days", "The termination notice period is 3 months. Customer may terminate any order on 5 days written notice."), "conflict");
  assert.equal(read("payment_days", "Customer shall pay each invoice within thirty (30) days of receipt. The deposit is payable within 5 days of signature."), "conflict");
  assert.equal(read("notice_days", "Either party may terminate this Agreement on 30 days written notice.", "Termination notice period: 30 days."), 30);
  assert.equal(read("notice_days", "Either party may terminate upon thirty days' notice.", "Either party may terminate upon thirty days' notice."), "missing");
  // The evidence is rebuilt on every read: a row that was a conflict keeps no stale ranks.
  const row = { field: "notice_days", docId: "A", fileName: "a.pdf" };
  const page = text => [{ docId: "A", pageNumber: 1, text }];
  bindContractEvidence({ evidence: [row] }, page("Terminate on 30 days notice. Terminate on 60 days notice."), []);
  assert.deepEqual(row.conflictRanks, [1, 2]);
  bindContractEvidence({ evidence: [row] }, page("Terminate on 30 days notice."), []);
  assert.deepEqual([row.status, row.value, row.sourceRank, "conflictRanks" in row], ["verified", 30, 1, false]);
});
