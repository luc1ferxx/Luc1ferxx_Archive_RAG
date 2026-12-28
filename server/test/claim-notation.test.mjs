import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { claimNumbersAppearInEvidence } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";
import { writeOneWay } from "../rag/self-check/notation.js";

// A right answer was refused for "5 percent" where the source has "5%", for "8 a.m." and "8 AM", for a
// "Specifically," before the statement. Beside what is the same stands what only looks like it: the first is
// delivered, the second is not.

const FLAGS = ["RAG_CLAIM_JUDGE", "RAG_CLAIM_SOURCE_INHERITANCE"];
const saved = FLAGS.map((name) => process.env[name]);

before(() => {
  process.env.RAG_CLAIM_JUDGE = "off";
  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
});

after(() => {
  FLAGS.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  });
});

// Whether the answer is delivered as it is. Checked twice: the server also cites the
// beginning of the text on one line.
const isDelivered = (answerText, ...sources) => {
  const [text, textWithExcerpt] = [
    (source) => ({ evidenceText: source }),
    (source) => ({ evidenceText: source, excerpt: source.replace(/\s+/g, " ").slice(0, 220) }),
  ].map((cite) => {
    const citations = sources.map((source, index) => ({
      rank: index + 1,
      docId: `doc-${index + 1}`,
      fileName: `report-${index + 1}.pdf`,
      pageNumber: 1,
      ...cite(source),
    }));
    const claimSupport = evaluateClaimSupport({ answerText, citations });

    return claimSupport.checked && getBlockingClaims(claimSupport.claims).length === 0
      ? finalizeGroundedAnswer({ answerText, citations, claimSupport }).text
      : null;
  });

  assert.equal(textWithExcerpt, text, `${answerText} <- ${sources}`);
  assert.ok(text === null || text === answerText, `${answerText} -> ${text}`);
  return text !== null;
};
const cite = (statement) => statement.replace(/([.。])$/, " [Source 1]$1");
const check = (statement, source, expected) => assert.equal(isDelivered(cite(statement), source), expected, `${statement} <- ${source}`);
/** Each line: a source, statements it supports, statements it does not. */
const checkTable = (table) => {
  for (const [source, right, wrong] of table) {
    right.forEach((statement) => check(statement, source, true));
    wrong.forEach((statement) => check(statement, source, false));
  }
};

// Each row: a sentence, one thing in several notations, and what is not the same although it looks like it.
const NOTATIONS = [
  ["The fee is _.", ["5%", "5 %", "5 percent", "5 per cent", "five percent", "5 pct", "$5\\%$", "5.0%", "five percent (5%)"], ["0.5%", "5 percentage points", "15%", "five percent (4%)", "€5"]],
  ["The fee is _.", ["$5,000,000", "$5 million", "$5m", "$5 mn", "5 million dollars", "five million dollars", "$5,000,000.00", "five million dollars ($5,000,000)"], ["$5 billion", "€5 million", "$500,000", "5 million Canadian dollars", "-$5 million"]],
  ["The fee is _.", ["US$500", "USD 500", "500 USD", "500 U.S. dollars", "five hundred US dollars"], ["500 euros", "US$5,000"]],
  ["The fee is _.", ["€20,000", "EUR 20k", "20 000 euros", "20 thousand euros", "€20 000"], ["£20,000", "€200,000"]],
  ["The fee is _.", ["£2 billion", "GBP 2bn", "£2,000,000,000", "2 billion pounds sterling"], ["£2 million", "$2 billion"]],
  ["费用为_。", ["50万元", "¥500,000", "人民币50万元", "RMB 500,000", "伍拾万元整", "五十万元", "500,000元", "500,000 yuan", "人民币伍拾万元整（¥500,000.00）"], ["$500000", "5万元", "500万元", "几十万元"]],
  ["违约金为_。", ["百分之五", "5%", "百分之五（5%）"], ["百分之六", "50%", "5元"]],
  ["The rate is _.", ["80% to 85%", "80 to 85%", "80-85%", "80–85 percent", "between 80% and 85%"], ["80 to 85", "80% to 95%", "85%"]],
  ["The loan runs _.", ["from 2019 to 2021", "from 2019–2021", "from 2019-2021"], ["from 2019 to 2022"]],
  ["The rent is _.", ["€5 per month", "€5 a month", "€5 each month", "5 euros/month", "€5 every month"], ["€5 per year", "€5 a month after the delivery", "€5 months"]],
  ["The rate is _.", ["5% per year", "5% per annum", "5% a year"], ["5% per month"]],
  ["The rate is _.", ["5% p.a.", "5% per year"], ["6% p.a."]],
  ["The contract ends on _.", ["5 March 2024", "March 5, 2024", "5th of March, 2024", "Mar. 5, 2024", "2024-03-05", "2024/3/5"], ["3 May 2024", "2024-05-03", "March 15, 2024", "05/03/2024"]],
  ["The contract ends on _.", ["13/01/2024", "01/13/2024", "13.1.2024", "January 13, 2024"], ["13/02/2024"]],
  ["The contract ends on _ next year.", ["March 5", "Mar. 5", "March 5th", "5 March", "5th of March"], ["May 3", "March 15"]],
  ["合同自_起生效。", ["2024年3月5日", "2024-03-05", "二〇二四年三月五日", "2024年03月05日"], ["2024年5月3日"]],
  ["The office opens at _.", ["8 a.m.", "8 AM", "8am", "8:00 am", "8.00 a.m."], ["8 p.m.", "8:30 a.m.", "20:00"]],
  ["The office closes at _.", ["5:30 p.m.", "5:30 PM", "17:30"], ["5:30 a.m.", "7:30", "5 p.m."]],
  ["The office is open from _.", ["9 a.m. to 5 p.m.", "9:00 to 17:00", "9 AM - 5 PM", "9am–5pm"], ["9 p.m. to 5 a.m.", "9 a.m. to 6 p.m."]],
  ["会议在_开始。", ["下午3点半", "下午3:30", "15:30"], ["上午3:30", "下午4:30"]],
  ["The office is open _.", ["Monday to Friday", "Mon-Fri", "Mon. – Fri.", "Monday through Friday", "Mondays to Fridays"], ["Mon-Sat", "Tuesday to Friday"]],
  ["The parcel weighs _.", ["5 kg", "5kg", "5 kilograms", "5 kilos"], ["5 g", "5 mg", "5 km"]],
  ["The room measures _.", ["20 m²", "20 m2", "20 sqm", "20 square metres"], ["20 metres", "20 cm"]],
  ["The test takes _.", ["5 minutes", "5 min", "5 mins"], ["5 seconds", "5 hours", "5 ms"]],
  ["The disk holds _.", ["5 GB", "5GB", "5 gigabytes"], ["5 MB", "5 TB"]],
  ["包裹重_。", ["5公斤", "5千克", "5kg"], ["5千米", "5克"]],
  ["The notice period is _.", ["at least 30 days", "not less than 30 days", "no fewer than thirty (30) days", "a minimum of 30 days", "min. 30 days"], ["less than 30 days", "at most 30 days"]],
  ["The notice period is _.", ["at most 30 days", "no more than 30 days", "not more than thirty (30) days", "a maximum of 30 days", "max. 30 days", "not exceeding 30 days"], ["more than 30 days", "at least 30 days"]],
  ["The trial takes _.", ["approximately 5 days", "approx. 5 days", "about 5 days", "~5 days"], ["at least 5 days"]],
  ["通知期_。", ["至少30天", "不少于30天", "不低于三十天", "为30天以上"], ["少于30天", "最多30天"]],
  ["通知期_。", ["最多30天", "不超过30天", "不得超过30天", "至多三十天"], ["超过30天", "至少30天"]],
  ["乙方应当在_付款。", ["30天内", "30日内", "三十日内", "三十（30）日内"], ["3月30日内", "13天内"]],
  ["The tenant _ smoke in the 5 rooms.", ["must not", "shall not", "is not allowed to", "is not permitted to", "is forbidden to"], ["must", "may"]],
  ["The tenant _ return the 5 keys.", ["must", "shall", "has to", "is required to"], ["must not", "need not"]],
  ["The tenant _ return the 5 keys.", ["is not required to", "does not have to", "doesn't have to", "need not"], ["is required to"]],
  ["The tenant _ sublet the 2 rooms.", ["may", "is allowed to", "is permitted to"], ["must", "must not"]],
  ["The seller _ refuse the 5 items.", ["will not", "won't"], ["must"]],
  ["The seller _ refuse the 5 items.", ["cannot", "can't", "can not"], ["can"]],
  ["乙方_在10天内付款。", ["应当", "应", "必须"], ["可以", "无需"]],
  ["乙方_转租2个房间。", ["可以", "可"], ["不得", "不可以"]],
  ["Tasks _ parsing take 5 hours.", ["such as", "like"], ["unlike"]],
  ["The _ of the 5 rooms changed.", ["colour", "color"], ["cooler"]],
  ["The 5 _ were read.", ["organised data sets", "organized datasets"], ["organized data"]],
  ["The 5 _ are new.", ["pre-trained models", "pretrained models"], ["trained cars"]],
];

test("a thing is the same in every notation, and nothing else is that looks like it", () => {
  for (const [sentence, same, others] of NOTATIONS) {
    // "at 8 a.m." ends the sentence with its own period.
    const say = (thing) => sentence.replace("_", () => thing).replace(/\.\.$/, ".");
    const [first, ...rest] = same.map(say);

    for (const text of rest) {
      check(text, first, true);
      check(first, text, true);
    }
    for (const text of others.map(say)) {
      check(text, first, false);
      check(first, text, false);
    }
  }
});

// From papers and contracts: figures and words that a rule could take for something else.
test("what is no other notation stays as it is", () => {
  for (const text of [
    "The first set has 20 separate tasks, 2 novelty terms and 8 amps.",
    "The award #N00014-18-1-2871 and the set FB15k-237 are named.",
    "The images of Flickr30K and WMT-18 are used by SONAR-1 with 3M masks.",
    "The box [-180,-90,180,90] and the sizes {3,15,100} are given.",
    "The stages 1stage and 2stage follow \\cite{smith} and v1.2.3K.",
    "The prices are $5 $10 $20, or 500 USD vendors.",
    "The tenant may 5 days later leave, a year after the 2nd notice.",
    "No. 1 is due on 01/02/2024, and the line is at 74 pm.",
    "合同于2024年3月5日前终止。",
  ]) {
    assert.equal(writeOneWay(text), text.normalize("NFKC"));
  }
});

test("who does what, how much and when stays, whatever the notation", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.", ["The buyer pays the seller five percent interest."], ["The seller pays the buyer five percent interest.", "The buyer pays the seller six percent interest."]],
    ["The fee is A$500.", [], ["The fee is US$500."]],
    ["The night shift runs from 02:00 to 05:00 PM.", [], ["The night shift runs from 2 a.m. to 5 p.m."]],
    ["The office opens at 21:15.", ["The office opens at 9:15 p.m."], ["The office opens at 9:15.", "The office opens at 9:15 a.m."]],
    ["The run takes 5 min 30 sec.", ["The run takes 5 minutes 30 seconds."], ["The run takes at least 30 seconds."]],
    ["No tenant has to pay 5 euros.", [], ["The tenant must pay 5 euros."]],
    ["The tenant doesn't have to pay 5 euros.", ["The tenant is not required to pay 5 euros."], ["The tenant must not pay 5 euros.", "The tenant is not allowed to pay 5 euros."]],
    ["The seller can not only refuse the 5 items but also return them.", [], ["The seller cannot refuse the 5 items."]],
    ["第3层以上的住户付5元。", [], ["至少3层的住户付5元。"]],
    ["No. 1 may be terminated without notice.", [], ["No one may be terminated without notice."]],
    ["合同于2024-03-05前终止。", [], ["合同于2024-03-05终止。", "合同于2024年3月5日终止。"]],
    ["该地区有20至30万名居民。", [], ["该地区有20至300000名居民。"]],
  ]);
});

test("a period that ends a sentence stays in every notation", () => {
  checkTable([
    ["The office closes at 5 PM. Rooms are cleaned daily.", ["The office closes at 17:00.", "Rooms are cleaned daily."], ["The office closes at 17:00 daily.", "The office is cleaned daily at 5 p.m."]],
    ["The office closes at 5 p.m. Rooms are cleaned daily.", ["The office closes at 17:00."], ["The office closes at 17:00 daily."]],
    ["The contract starts on 5 Jan. Disputes are settled in Rome.", ["The contract starts on January 5."], ["The contract starts on January 5 in Rome."]],
    ["The office opens at 8 a.m. Monday to Friday.", ["The office opens at 8 AM Monday to Friday."], ["The office opens at 8 AM Monday to Saturday."]],
  ]);
});

test("an opening that says nothing is left out of the check, one that says something is not", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.",
      ["Specifically, the buyer pays the seller 5% interest.", "In addition, the buyer pays the seller 5% interest.", "According to the document, the buyer pays the seller 5% interest.", "Based on the provided evidence, the buyer pays the seller five percent interest."],
      ["Specifically, the seller pays the buyer 5% interest.", "According to the contract, the buyer pays the seller 5% interest.", "According to Smith, the buyer pays the seller 5% interest."]],
    ["押金为3600元。", ["具体来说，押金为3600元。", "根据提供的文档，押金为3600元。"], ["具体来说，押金为3000元。", "根据合同，押金为3600元。"]],
  ]);
});

test("what an answer says of the authors, the paper says with \"we\"", () => {
  checkTable([
    ["We use a dropout of 0.5 for our encoder.",
      ["The authors use a dropout of 0.5 for their encoder."],
      ["The authors do not use a dropout of 0.5 for their encoder.", "The researchers use a dropout of 0.5 for their encoder.", "The tenants use a dropout of 0.5 for their encoder."]],
    ["We do not use dropout for the encoder.", ["The authors do not use dropout for the encoder."], ["The authors use dropout for the encoder."]],
    ["One participant said: \"We like the 5 designs.\"", [], ["The authors like the 5 designs."]],
  ]);
});

test("a source that does not say it still refuses the statement", () => {
  const statement = "The fee is five euros [Source 1][Source 2].";

  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The fee is €5."), true);
  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The deposit is 9 euros."), false);
  assert.equal(isDelivered("The fee is five euros [Source 2].", "The fee is 5 euros.", "The deposit is 9 euros."), false);
  assert.equal(isDelivered("According to report-2, the fee is five euros [Source 1].", "The fee is 5 euros.", "The deposit is 9 euros."), false);
});

test("the same value in two notations is no difference between two documents", () => {
  const isAccepted = (...statements) =>
    evaluateClaimSupport({
      answerText: ["Differences:", ...statements.map(([name, statement], index) => `- handbook-${name} ${statement} [Source ${index + 1}]`)].join("\n"),
      citations: statements.map(([name, , source], index) => ({ rank: index + 1, docId: name, fileName: `handbook-${name}.pdf`, evidenceText: source })),
    }).claims.every((claim) => claim.supported);

  for (const [one, other, expected] of [
    ["sets a fee of $5 million.", "sets a fee of $5,000,000.", false],
    ["sets a fee of $5 million.", "sets a fee of $6,000,000.", true],
    ["allows breaks of 5 hrs.", "allows breaks of 5 hours.", false],
    ["allows breaks of 5 hrs.", "allows breaks of 5 min.", true],
  ]) {
    assert.equal(isAccepted(["alpha", one, `The handbook ${one}`], ["beta", other, `The handbook ${other}`]), expected, `${one} / ${other}`);
  }
});

test("a name behind \"the Customer\" is no letter that names the customer", () => {
  checkTable([
    ["The contract was signed by the Customer B. Smith in 2019.", ["The Customer B. Smith signed the contract in 2019."], ["The Customer B. Miller signed the contract in 2019."]],
    ["The fee is paid by the Customer A. Invoices are sent monthly.", ["The fee is paid by the Customer A.", "Invoices are sent monthly."], ["The fee is paid by the Customer A monthly."]],
  ]);
});

test("the judge is asked about a number in another notation, not about another number", () => {
  for (const [claim, evidence, expected] of [
    ["The office closes at 5 p.m.", "Opening hours: 9:00–17:00", true],
    ["There are 17 rooms.", "Opening hours: 9 a.m. to 5 p.m.", false],
    ["The cost is 5,000,000 euros.", "费用为500万欧元。", true],
    ["The cost is 50,000 euros.", "费用为500万欧元。", false],
    ["Three people signed.", "Signed on 5 March 2024", false],
    ["合同期为三个月，费用为50万元。", "费用为500,000元。", false],
  ]) {
    assert.equal(claimNumbersAppearInEvidence(claim, evidence), expected, `${claim} <- ${evidence}`);
  }
});

test("a long text of one repeated piece is read in time", () => {
  for (const piece of ["3万亿", "甲方应付款，", "5k ", "5 March ", "1,000,", "5 p.m. ", "not has to ", "“we", "min. ", "A. "]) {
    const text = piece.repeat(Math.ceil(40_000 / piece.length));
    const startedAt = performance.now();

    writeOneWay(text);
    evaluateClaimSupport({ answerText: "The authors pay five euros [Source 1].", citations: [{ rank: 1, docId: "doc-1", fileName: "report.pdf", evidenceText: text.slice(0, 3000) }] });
    // The time of a quadratic pattern is a multiple of this, also on a slow computer.
    assert.ok(performance.now() - startedAt < 5_000, piece);
  }
});
