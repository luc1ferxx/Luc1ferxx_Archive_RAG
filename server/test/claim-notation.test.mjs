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
  ["The fee is _.", ["$1,000,000", "a million dollars", "one million dollars"], ["a billion dollars"]],
  ["The fee is _.", ["€500,000", "half a million euros", "0.5 million euros"], ["a million euros", "€50,000"]],
  ["The fee is _.", ["5 euros less", "five euros less"], ["5 euros", "€5", "five euros", "5 euros more"]],
  ["The set has _.", ["10,000 images", "10k images", "ten thousand images"], ["100k images", "10 images"]],
  ["The region has _ inhabitants.", ["2 million to 3 million", "2 to 3 million", "2–3 million"], ["2 to 3", "2 million", "2 to 3,000,000"]],
  ["The region has between _ inhabitants.", ["2 million and 3 million", "2 and 3 million"], ["2 million and 4 million"]],
  ["The fee is _.", ["£2 billion", "GBP 2bn", "£2,000,000,000", "2 billion pounds sterling"], ["£2 million", "$2 billion"]],
  ["费用为_。", ["50万元", "¥500,000", "人民币50万元", "RMB 500,000", "伍拾万元整", "五十万元", "500,000元", "500,000 yuan", "人民币伍拾万元整（¥500,000.00）"], ["$500000", "5万元", "500万元", "几十万元"]],
  ["工资为_。", ["12,000元", "1万2千元", "1.2万元", "1万2000元", "一万二千元"], ["1万2元", "2000元"]],
  ["注册资本为_。", ["1.5亿元", "一亿五千万元", "1亿5000万元", "壹亿伍仟万元整", "150,000,000元"], ["1亿元", "5000万元"]],
  ["该地区有_名居民。", ["20万至30万", "20至30万"], ["20至30", "20万"]],
  ["费用为_。", ["100元至200元", "100-200元", "100至200元", "100~200元"], ["100元", "200元", "100元至300元"]],
  ["违约金为_。", ["百分之五", "5%", "百分之五（5%）"], ["百分之六", "50%", "5元"]],
  ["The rate is _.", ["80% to 85%", "80 to 85%", "80-85%", "80–85 percent", "between 80% and 85%"], ["80 to 85", "80% to 95%", "85%"]],
  ["The delivery takes _.", ["5 to 7 days", "5-7 days", "5–7 days", "5~7 days"], ["5 to 8 days", "57 days"]],
  ["The trial lasts _.", ["between 30 and 60 days", "between thirty and sixty days"], ["between 30 and 90 days", "90 days"]],
  ["The loan runs _.", ["from 2019 to 2021", "from 2019–2021", "from 2019-2021"], ["from 2019 to 2022"]],
  ["The rent is _.", ["€5 per month", "€5 a month", "€5 each month", "5 euros/month", "€5 every month"], ["€5 per year", "€5 a month after the delivery", "€5 months"]],
  ["The rate is _.", ["5% per year", "5% per annum", "5% a year"], ["5% per month"]],
  ["The rate is _.", ["5% p.a.", "5% per year"], ["6% p.a."]],
  ["The contract ends on _.", ["5 March 2024", "March 5, 2024", "5th of March, 2024", "Mar. 5, 2024", "2024-03-05", "2024/3/5"], ["3 May 2024", "2024-05-03", "March 15, 2024", "05/03/2024"]],
  ["The contract ends on _.", ["13/01/2024", "01/13/2024", "13.1.2024", "January 13, 2024"], ["13/02/2024"]],
  ["The contract ends on _ next year.", ["March 5", "Mar. 5", "March 5th", "5 March", "5th of March"], ["May 3", "March 15"]],
  ["The conference takes place from _.", ["5 to 7 March 2024", "5-7 March 2024", "March 5-7, 2024", "March 5, 2024 to March 7, 2024"], ["5 to 8 March 2024", "7 March 2024", "5-7 May 2024"]],
  ["租期为_。", ["2024年3月5日至2025年3月4日", "2024年3月5日-2025年3月4日", "2024-03-05至2025-03-04"], ["2024年3月5日至2025年4月3日"]],
  ["会议在_举行。", ["3月5日", "03月05日"], ["5月3日", "3月15日"]],
  ["合同自_起生效。", ["2024年3月5日", "2024-03-05", "二〇二四年三月五日", "2024年03月05日"], ["2024年5月3日"]],
  ["The office opens at _.", ["8 a.m.", "8 AM", "8am", "8:00 am", "8.00 a.m."], ["8 p.m.", "8:30 a.m.", "20:00"]],
  ["The office closes at _.", ["5:30 p.m.", "5:30 PM", "17:30"], ["5:30 a.m.", "7:30", "5 p.m."]],
  ["The office is open from _.", ["9 a.m. to 5 p.m.", "9:00 to 17:00", "9 AM - 5 PM", "9am–5pm"], ["9 p.m. to 5 a.m.", "9 a.m. to 6 p.m."]],
  ["The office is open from _.", ["5 p.m. to 8 p.m.", "5 to 8 p.m.", "5-8 pm", "17:00 to 20:00"], ["5 a.m. to 8 p.m.", "8 p.m."]],
  ["会议在_开始。", ["15:30", "15时30分", "下午3点30分", "15点半"], ["3:30", "15:00"]],
  ["会议在_开始。", ["下午3点半", "下午3:30", "15:30"], ["上午3:30", "下午4:30"]],
  ["The office is open _.", ["Monday to Friday", "Mon-Fri", "Mon. – Fri.", "Monday through Friday", "Mondays to Fridays"], ["Mon-Sat", "Tuesday to Friday"]],
  ["营业时间为周一至周五_。", ["9:00-17:30", "上午9:00至下午5:30"], ["9:00-18:30"]],
  ["The parcel weighs _.", ["5 kg", "5kg", "5 kilograms", "5 kilos"], ["5 g", "5 mg", "5 km"]],
  ["The room measures _.", ["20 m²", "20 m2", "20 sqm", "20 square metres"], ["20 metres", "20 cm"]],
  ["The corridor measures _.", ["5 metres", "5 meters", "5 m", "5m"], ["5 mm", "5 miles", "5 minutes"]],
  ["The rent is _.", ["€20 per m²", "20 euros per square metre"], ["€20 per month"]],
  ["The room is heated to _.", ["20 °C", "20°C", "20 degrees Celsius"], ["30 °C", "20%"]],
  ["The support is available _.", ["24 hours a day", "24h a day", "24 h/day"], ["24 days"]],
  ["The run takes _.", ["30 seconds", "30 s", "30 sec."], ["30 ms", "30 hours"]],
  ["The contract runs for _.", ["3 years", "36 months", "three years", "thirty-six (36) months"], ["3 months", "36 years", "30 months", "3.6 years"]],
  ["The contract runs for _.", ["2 to 3 years", "24 to 36 months", "two to three years"], ["2 to 36 months", "3 years"]],
  ["The buyer signs a _ contract for 5 cars.", ["3-year", "36-month", "three-year"], ["3-month"]],
  ["The notice period is _.", ["2 weeks", "14 days", "two weeks"], ["2 days", "14 weeks", "14 working days"]],
  ["The meeting lasts _.", ["1.5 hours", "90 minutes", "90 min"], ["1.5 minutes", "90 hours"]],
  ["The meeting lasts _.", ["half an hour", "30 minutes"], ["half a year", "3 minutes"]],
  ["The notice period is _.", ["a month", "one month", "1 month"], ["two months", "one year"]],
  ["The meeting lasts _.", ["an hour", "one hour", "1 hour"], ["one day", "two hours"]],
  ["The test takes _.", ["5 minutes", "5 min", "5 mins"], ["5 seconds", "5 hours", "5 ms"]],
  ["The test takes _.", ["5 minutes 30 seconds", "5 min 30 sec"], ["5 min 3 sec", "30 sec"]],
  ["The disk holds _.", ["5 GB", "5GB", "5 gigabytes"], ["5 MB", "5 TB"]],
  ["路线长_。", ["二十千米", "20千米", "20公里"], ["21千米", "20米"]],
  ["包裹重_。", ["5公斤", "5千克", "5kg"], ["5千米", "5克"]],
  ["The notice period is _.", ["at least 30 days", "not less than 30 days", "no fewer than thirty (30) days", "a minimum of 30 days", "min. 30 days"], ["less than 30 days", "at most 30 days"]],
  ["The notice period is _.", ["at most 30 days", "no more than 30 days", "up to 30 days", "not more than thirty (30) days", "a maximum of 30 days", "max. 30 days", "not exceeding 30 days"], ["more than 30 days", "at least 30 days"]],
  ["The trial takes _.", ["approximately 5 days", "approx. 5 days", "about 5 days", "~5 days"], ["at least 5 days"]],
  ["通知期_。", ["至少30天", "不少于30天", "不低于三十天", "为30天以上"], ["少于30天", "最多30天"]],
  ["押金_2个月租金。", ["不得超过", "最多为", "最多"], ["至少为", "超过"]],
  ["通知期_。", ["最多30天", "不超过30天", "不得超过30天", "至多三十天"], ["超过30天", "至少30天"]],
  ["合同期限为_。", ["3年", "36个月", "三年", "三十六个月"], ["3个月", "36年", "2023年"]],
  ["通知期为_。", ["2周", "14天", "两周", "两个星期"], ["2天", "14周"]],
  ["试用期为_。", ["半年", "6个月", "六个月"], ["半月", "6年"]],
  ["会议时长为_。", ["1.5小时", "90分钟", "1.5个小时"], ["1.5分钟"]],
  ["乙方应当在_付款。", ["30天内", "30日内", "三十日内", "三十（30）日内"], ["3月30日内", "13天内"]],
  ["The tenant _ smoke in the 5 rooms.", ["must not", "shall not", "is not allowed to", "is not permitted to", "is forbidden to"], ["must", "may"]],
  ["The tenant _ return the 5 keys.", ["must", "shall", "has to", "is required to"], ["must not", "need not"]],
  ["The tenant _ return the 5 keys.", ["is not required to", "does not have to", "doesn't have to", "need not"], ["is required to"]],
  ["The tenant _ sublet the 2 rooms.", ["may", "is allowed to", "is permitted to"], ["must", "must not"]],
  ["The seller _ refuse the 5 items.", ["will not", "won't"], ["must"]],
  ["The seller _ refuse the 5 items.", ["cannot", "can't", "can not"], ["can"]],
  ["乙方_在10天内付款。", ["应当", "应", "必须", "须"], ["可以", "无需"]],
  ["乙方_转租5间房。", ["不得", "不可", "不可以"], ["可以", "应当"]],
  ["乙方应返还_。", ["5把钥匙", "五把钥匙", "5 把钥匙"], ["15把钥匙", "几把钥匙"]],
  ["违约责任见_。", ["第三条", "第3条", "第 3 条"], ["第五条", "第13条", "3条"]],
  ["_甲方未在10天内付款，乙方有权解除合同。", ["如果", "如", "若", "倘若"], ["除非"]],
  ["乙方_转租2个房间。", ["可以", "可"], ["不得", "不可以"]],
  ["Tasks _ parsing take 5 hours.", ["such as", "like"], ["unlike"]],
  ["The _ of the 5 rooms changed.", ["colour", "color"], ["cooler"]],
  ["The 5 _ were read.", ["organised data sets", "organized datasets"], ["organic datasets"]],
  ["The 5 _ are new.", ["labelled samples", "labeled samples"], ["label samples"]],
  ["The 5 _ are new.", ["programmes", "programs"], ["programmers"]],
  ["The 5 _ are new.", ["catalogues", "catalogs"], ["categories"]],
  ["The 5 _ are new.", ["feed-forward layers", "feedforward layers"], ["forward layers"]],
  ["The buyer pays 5 _.", ["instalments", "installments"], ["installations"]],
  ["The 5 embeddings were _.", ["learned", "learnt"], ["lean"]],
  ["The fee covers 5 extras, _ breakfast.", ["for example", "e.g.", "e.g."], ["except"]],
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

// "5 euros" is refused where the source has "5 euros less". No other notation of it is a way around that.
test("what is refused in the notation of the source is refused in every other one", () => {
  for (const [sentence, [first, ...rest]] of NOTATIONS) {
    for (const change of /\p{Script=Han}/u.test(sentence) ? ["几_", "_左右"] : ["_ less", "_ per person", "half of _", "between 2 and _"]) {
      const say = (thing) => sentence.replace("_", () => thing).replace(/\.\.$/, ".");
      const source = say(change.replace("_", () => first));

      if (!isDelivered(cite(say(first)), source)) {
        rest.forEach((thing) => check(say(thing), source, false));
      }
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
    "The tenant may 5 days later leave, and the 2nd notice follows.",
    "No. 1 is due on 01/02/2024, and the line is at 74 pm.",
    "合同于2024年3月5日前终止。",
  ]) {
    assert.equal(writeOneWay(text), text.normalize("NFKC"));
  }
});

test("a statement is read in the notation of the sentence it is about", () => {
  checkTable([
    ["The fee is 20%. The deposit is 20 per cent.", ["The fee is 20 percent.", "The deposit is 20 percent.", "The deposit is 20%."], ["The rent is 20 percent."]],
    // "has to" is no obligation to the check, so "must" written that way does not contradict the "can" of the other sentence.
    ["The owner has to leave. The tenant can leave by noon.", [], ["The tenant must leave by noon."]],
    ["The owner has to leave and the tenant can leave by noon.", [], ["The tenant must leave by noon."]],
    ["The owner can stay. The tenant has to leave by noon.", ["The tenant must leave by noon."], ["The owner must stay."]],
    // One statement in two parts: the figures of the second say what the first is about.
    ["The rate fell in the years 1999 and 2000 when it was highest (32.9% and 32.8%).", ["The rate fell in the years 1999 and 2000 when it was highest (32.9 percent and 32.8 percent)."], ["The rate fell in the years 1999 and 2000 when it was highest (32.9 percent and 32.7 percent)."]],
  ]);
});

test("who does what, how much and when stays, whatever the notation", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.", ["The buyer pays the seller five percent interest."], ["The seller pays the buyer five percent interest.", "The buyer pays the seller six percent interest."]],
    ["The fee is A$500.", [], ["The fee is US$500."]],
    ["The fee is $1,000,000.", [], ["The fee is about a million dollars."]],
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

test("a figure the check does not see in the notation of the source is still checked", () => {
  checkTable([
    ["押金为伍拾万元整，租金为叁万元整。", ["押金为500,000元，租金为30,000元。"], ["押金为30,000元。", "租金为500,000元。"]],
    ["违约金为百分之五，滞纳金为百分之十。", ["违约金为5%，滞纳金为10%。"], ["违约金为10%。", "滞纳金为5%。"]],
    ["乙方应返还五把椅子和三把钥匙。", ["乙方应返还5把椅子和3把钥匙。"], ["乙方应返还5把钥匙。", "乙方应返还3把椅子。"]],
    ["第2步核对合同的金额，哪一条都不能跳过。", [], ["第1步核对合同的金额，哪一条都不能跳过。"]],
    // "8:00" would be two figures.
    ["Opening time: 8 a.m.\nClosing time: 5 p.m.", ["The opening time is 8 AM.", "The closing time is 5 PM."], ["The opening time is 5 PM.", "The opening time is 8 PM.", "The opening time is 9 AM."]],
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
    ["We use a dropout of 0.5, and our model is trained for 5 days.", ["The authors use a dropout of 0.5, and their model is trained for 5 days."], ["The authors use a dropout of 0.5, and their model is trained for 6 days."]],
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
