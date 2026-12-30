import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { runFinalAnswerVerification } from "../rag/agent-answer-verification.js";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { buildFinalizerSummary } from "../rag/agent-trace.js";
import { configureOpenAIProvider, resetOpenAIProvider } from "../rag/openai.js";
import { createRequestCancellation, RequestCancelledError, runWithRequestCancellation } from "../rag/request-deadline.js";
import { resetClaimJudgeCache } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport, evaluateWrittenClaims, judgeAnswerClaims } from "../rag/self-check/evaluate.js";
import { createSelfCheckEvidenceContext } from "../rag/self-check/evidence-context.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";

// All words of a wrong statement can stand in its source: "Model B beats model A" where model A beats model B. So
// where a claim judge can be asked, a statement holds without it only in the words of its source
// (self-check/wording.js), and the judge reads every other one.

const saved = process.env.RAG_CLAIM_JUDGE;

before(() => {
  process.env.RAG_CLAIM_JUDGE = "llm";
});

afterEach(() => {
  process.env.RAG_CLAIM_JUDGE = "llm";
  resetOpenAIProvider();
  resetClaimJudgeCache();
});

after(() => {
  if (saved === undefined) delete process.env.RAG_CLAIM_JUDGE;
  else process.env.RAG_CLAIM_JUDGE = saved;
});

/** A source is its text, or the name of its file and its text. */
const toCitations = (sources) =>
  sources.map((given, index) => {
    const [fileName, source] = Array.isArray(given) ? given : [`report-${index + 1}.pdf`, given];

    return {
      docId: `doc-${index + 1}`,
      evidenceText: source,
      excerpt: source.replace(/\s+/g, " ").slice(0, 220),
      fileName,
      pageNumber: 1,
      rank: index + 1,
    };
  });
const isHeld = ({ checked, claims }) => checked && getBlockingClaims(claims).length === 0;
/** Lets the judge go by `isSupported`; the list it returns fills with what each call asked about. */
const useJudge = (isSupported) => {
  const asked = [];

  resetClaimJudgeCache();
  configureOpenAIProvider({
    completeText: async (prompt) => {
      const claims = [...prompt.matchAll(/^Claim (\d+) \(.*?\): (.*(?:\n {2}.*)*)/gm)];

      asked.push(claims.map(([, , claim]) => claim.replaceAll("\n  ", "\n")));
      return JSON.stringify({ verdicts: claims.map(([, index, claim]) => ({ claim: Number(index), supported: isSupported(claim) })) });
    },
  });
  return asked;
};
const judge = async (isSupported, answerText, ...sources) => {
  const asked = useJudge(isSupported);
  const citations = toCitations(sources);
  const claimSupport = await judgeAnswerClaims({ answerText, citations });

  return { asked, held: isHeld(claimSupport), ...finalizeGroundedAnswer({ answerText, citations, claimSupport }) };
};
const cite = (statement) => statement.replace(/([.。])$/, " [Source 1]$1");
/** In the words of its source: delivered, and the judge is not even asked. */
const assertSame = async (statement, source) => {
  const { asked, held } = await judge(() => false, cite(statement), source);

  assert.deepEqual([held, asked], [true, []], `${statement} <- ${source}`);
};
/** The word check takes it, and only the judge can tell whether it is right. */
const assertAsked = async (statement, source) => {
  const answerText = cite(statement);
  const refused = await judge(() => false, answerText, source);

  assert.deepEqual([refused.held, refused.asked.length], [false, 1], `${statement} <- ${source}`);
  assert.equal((await judge(() => true, answerText, source)).text, answerText, `${statement} <- ${source}`);
  assert.ok(isHeld(evaluateClaimSupport({ answerText, citations: toCitations([source]) })), `not one for this list: ${statement}`);
};

// A source, which is in its own words, and statements that only have all their words from it.
const STATEMENTS = [
  // Who does what to whom.
  ["Model A outperforms model B on all tasks.", "Model B outperforms model A on all tasks."],
  ["甲方应当向乙方支付违约金。", "乙方应当向甲方支付违约金。"],
  ["The contract between the seller and the buyer ends in May.", "The buyer ends in May."],
  // One letter, one small word, a sign, a part of a number.
  ["Group A received the drug and group B received a placebo.", "Group B received the drug."],
  ["Schedule A lists the prices and Schedule B lists the products.", "Schedule B lists the prices."],
  ["The rate rose by 5% in 2023.", "The rate rose to 5% in 2023."],
  ["The office is open Monday to Friday.", "The office is open Monday and Friday."],
  ["School A has the most students.", "School A has most students."],
  ["Few tenants complained.", "A few tenants complained."],
  ["The offer was HK$5 million.", "The offer was $5 million."],
  ["The plant produces 5 MW.", "The plant produces 5 mW."],
  ["The fine is 5 M euros.", "The fine is 5 m euros."],
  ["The field gives 5 Mg per hectare.", "The field gives 5 mg per hectare."],
  ["The model is trained on corpus A + B.", "The model is trained on corpus A B."],
  ["The tool is written in C#.", "The tool is written in C."],
  ["The bond is rated BBB-.", "The bond is rated BBB."],
  ["Shipping is free*.", "Shipping is free."],
  ["Shipping is free§.", "Shipping is free."],
  ["The temperature is – 5 °C.", "The temperature is 5 °C."],
  ["The net income was (500) euros.", "The net income was 500 euros."],
  ["净利润为△500万元。", "净利润为500万元。"],
  ["The alarm is raised when the count != 0.", "The alarm is raised when the count = 0."],
  ["The error rate is 5%.", "The error rate is .5%."],
  ["The sample is stored at –5 degrees.", "The sample is stored at 5 degrees."],
  ["The corpus has 10⁵ words.", "The corpus has 105 words."],
  ["The link carries 10 Gb per second.", "The link carries 10 GB per second."],
  ["The script requires Python 3.10.", "The script requires Python 3.1."],
  ["违约金为合同总价的百分之五十。", "违约金为合同总价的百分之五。"],
  ["公司有三十多家门店。", "公司有三十家门店。"],
  ["日均销量为100件。", "日销量为100件。"],
  ["The deposit is non-refundable.", "The deposit is refundable."],
  // A comma.
  ["The tenants, who paid late, must leave.", "The tenants who paid late must leave."],
  ["甲方不同意，乙方可以解除合同。", "甲方不同意乙方可以解除合同。"],
  ["The tenants – who paid late – must leave.", "The tenants who paid late must leave."],
  // What the statement leaves out: a condition, an exception, a doubt, someone else's word for it.
  ["The tenant may leave early if the landlord agrees.", "The tenant may leave early."],
  ["The tenant may leave early, with the landlord's agreement.", "The tenant may leave early."],
  ["Unless the landlord objects, the tenant may leave early.", "The tenant may leave early."],
  ["Unless agreed with Acme Ltd. the tenant may leave early.", "The tenant may leave early."],
  ["The office opens at 8 a.m. Mondays only.", "The office opens at 8 a.m."],
  ["The price is 500 euros excl. VAT.", "The price is 500 euros."],
  ["The seller pays the costs of Acme Inc. if the buyer agrees.", "The seller pays the costs of Acme Inc."],
  ["The fee can be waived, e.g. if the tenant is ill.", "The fee can be waived."],
  ["The model improves, on average.", "The model improves."],
  ["The vaccine is effective (in mice).", "The vaccine is effective."],
  ["Access is free for all members except students.", "Access is free for all members."],
  ["The seller claims that the car is new.", "The car is new."],
  ["It is false that the plant is safe.", "The plant is safe."],
  ["Some employees receive a bonus.", "Employees receive a bonus."],
  ["The deputy director of the lab signs the report.", "The director signs the report."],
  ["经甲方书面同意，乙方可以转租。", "乙方可以转租。"],
  ["乙方可以转租，以书面申请为前提。", "乙方可以转租。"],
  ["通常，模型会收敛。", "模型会收敛。"],
  // The same over two lines of a page.
  ["The tenant may leave early\nif the landlord agrees.", "The tenant may leave early."],
  ["The tenant may leave early\n(if the landlord agrees).", "The tenant may leave early."],
  ["Unless the landlord objects,\nACME may leave early.", "ACME may leave early."],
  ["如乙方逾期付款，\n甲方可以解除合同。", "甲方可以解除合同。"],
  // Right, but not the whole sentence: which part can go is for the judge to tell.
  ["The seller ships the goods, and the buyer pays the invoice.", "The seller ships the goods."],
  ["运输费用由甲方承担，保险费用由乙方承担。", "运输费用由甲方承担。"],
];

test("a statement holds without the judge only as a whole sentence of its source", async () => {
  for (const [source, ...statements] of STATEMENTS) {
    const isHan = /\p{Script=Han}/u.test(source);
    // The sentence stands between others, as in a document.
    const text = isHan ? `双方于上周会面。${source}其他事项另行约定。` : `The parties met last week. ${source} Other points are settled later.`;

    await assertSame(source.replace("\n", isHan ? "" : " "), text);
    for (const statement of statements) await assertAsked(statement, text);
  }

  // The sentence goes on behind the period, in a source and in an answer.
  for (const [cut, rest] of [["The parcel may weigh 50 lbs", ". if it is insured"], ["The plant is safe", " ... only if the valves are closed"]]) {
    await assertAsked(`${cut}.`, `${cut}${rest}.`);
    assert.deepEqual((await judge(() => false, cite(`${cut}${rest}.`), `Some say: ${cut}${rest}.`)).asked, [[`${cut}${rest}`]]);
  }
  await assertAsked("2:1.", "The odds are 1:2.");
  await assertAsked("The plant is safe.", "The plant is safe? Nobody knows.");
  await assertAsked("Shipping is free.", "Shipping is free**. The parties met last week.");
  for (const quote of ['""', "“”", "„“", "‘’", "''", "«»", "»«", "‹›", "「」", "『』", "《》"]) {
    await assertAsked("The rent is late.", `The seller wrote: ${quote[0]}The car is old. The rent is late. The flat is empty.${quote[1]}`);
  }
  await assertSame("The rent is late.", "The tenants’ deposit isn’t paid. The rent is late.");
  // What the line above says of an item. Its number or bullet shows that there is one.
  for (const [first, second] of [["", ""], ["1. ", "2. "], ["(a) ", "(b) "], ["- ", "- "], ["• ", "• "], ["\uf0b7", "\uf0b7"], ["‣ ", "‣ "]]) {
    const list = `The board denies the following:\n${first}The plant is unsafe.\n${second}The water is polluted.`;

    await assertAsked("The plant is unsafe.", list);
    if (second) {
      await assertAsked("The water is polluted.", list);
      await assertAsked("The water is polluted.", list.replace(" the following:", " all of this"));
    }
  }
  for (const list of ["1. The plant is unsafe. 2. The water is polluted.", "1. The plant is unsafe. The water is polluted.", "\n8.1 The plant is unsafe.\n8.2 The water is polluted.", "\n8.1. The plant is unsafe.\n8.2. The water is polluted."]) {
    await assertAsked("The water is polluted.", `The board denies the following: ${list}`);
  }
  // Below the list, and the number of a clause.
  for (const source of ["The board denies the following:\n1. The plant is unsafe.\nThe water is polluted.", "8. Water\n8.1 The rent is late.\n8.2 The water is polluted."]) {
    await assertSame("The water is polluted.", source);
  }

  // A passage can end or begin within a sentence.
  await assertAsked("The tenant may leave early.", "The deposit is 500 euros. The tenant may leave early");
  await assertAsked("The plant is safe.", "the plant is safe. The parties met last week.");

  // The label of a contract review, but not one that says something of the statement.
  await assertSame("- Risk: Late notice creates renewal risk.", "The parties met. Late notice creates renewal risk.");
  await assertAsked("- Unsupported: The deposit is 500 euros.", "The deposit is 500 euros.");

  // The text on a search result ends anywhere.
  const [citation] = toCitations(["The tenant may leave early if the landlord agrees."]);
  const cut = { ...citation, excerpt: "The tenant may leave early" };

  assert.equal(isHeld(evaluateWrittenClaims({ answerText: "The tenant may leave early. [Source 1]", citations: [cut], isJudged: true })), false);

  // Nobody of that name stands in the contract.
  const named = await judge(() => false, "Acme states that the brakes are worn. [Source 1]", ["acme-contract.pdf", "The brakes are worn. The car is old."]);

  assert.deepEqual([named.held, named.asked], [false, [["Acme states that the brakes are worn"]]]);
});

test("what changes nothing in a sentence does not send it to the judge", async () => {
  for (const [source, ...statements] of [
    [
      "4.2 The buyer pays the invoice within 45 days.",
      "4.2 The buyer pays the invoice within 45 days.",
      "The buyer pays the invoice within 45 days.",
      "**The buyer** pays the invoice within 45 days.",
      "According to the document, the buyer pays the invoice within 45 days.",
    ],
    ["The model needs 5% less memory.", "The model needs 5 percent less memory.", "The model needs five percent less memory."],
    ["The first payment of the annual fee\nis due in\nMarch.", "The first payment of the annual fee is due in March."],
    ["8.1 甲方应在 3 月 5 日前付款。", "甲方应在3月5日前付款。", "根据文档，甲方应在3月5日前付款。"],
    ["Long-term leases end in May.", "report-1.pdf states that long-term leases end in May."],
    // No letters, so nothing for the judge to read.
    ["The models reach 85.3 and 86.1.", "85.3, 86.1."],
    ["The seller received the goods. The buyer received the invoice.", "The seller received the goods and the buyer received the invoice."],
  ]) {
    for (const statement of statements) await assertSame(statement, source);
  }
});

test("a name is in its source as it is, not as a part of another one", async () => {
  const named = (item) => `- ${item} [Source 1]`;

  // Beside another statement a name is an item of something that nobody has read.
  const two = await judge(() => false, "The policy covers spam. [Source 1]\nTheft [Source 1]", "The policy covers spam. Theft is excluded.");

  assert.deepEqual(two.asked, [["Theft"]]);

  for (const [source, same, asked] of [
    ["We use BERT and the 9-layer LSTM.", ["BERT", "9-layer LSTM", "A 9-layer LSTM"], ["layer LSTM"]],
    ["The policy covers hate speech, spam and phishing.", ["Spam"], ["Hate speech"]],
    ["The policy excludes theft.", [], ["Theft"]],
    ["We use Common Voice and the corpus of Bonn.", ["Common Voice", "Bonn"], ["Corpus of Bonn"]],
    ["The policy covers everything EXCEPT hate speech.", [], ["Hate speech"]],
    // Across a comma or a line, two names are not one, and a label says something of the name.
    ["Alice Smith, Director\nBob Jones, Deputy Director", ["Bob Jones"], ["Director Bob Jones", "Director: Bob Jones"]],
    ["This lease replaces the one that Acme Ltd signed.", ["Acme Ltd"], ["Parties: Acme Ltd"]],
    ["Acme's lawyer writes Node.js for TCP/IP.", ["Lawyer", "Node.js"], ["Acme", "Node", "TCP"]],
    ["Is the model BERT?", [], ["BERT"]],
    // No names, but short statements.
    ["In mice, embeddings predict disease risk.", [], ["Embeddings predict disease risk"]],
    ["In mice, treatment reduces risk.", [], ["Treatment reduces risk"]],
    ["After the merger, revenue declined.", [], ["Revenue declined"]],
    ["After the merger, Acme left Berlin.", [], ["Acme left Berlin"]],
    ["After the merger, Acme employs 300 people.", [], ["Acme employs 300 people"]],
    ["It is false that staff may leave early.", [], ["Staff may leave early"]],
    ["It is a myth that men over 60 run a higher risk.", [], ["Men over 60 run a higher risk"]],
    ["If demand grows, prices rise.", [], ["Prices rise"]],
    ["In winter: DEPOSIT REQUIRED.", [], ["DEPOSIT REQUIRED"]],
  ]) {
    for (const item of same) await assertSame(named(item), source);
    for (const item of asked) await assertAsked(named(item), source);
  }

  for (const before of ["none of", "neither", "neither BERT nor", "BERT or", "all except", "all excluding", "nothing unless", "a corpus unlike", "BERT instead of", "BERT rather than", "no corpus but", "nobody but us", "corpora other than", "the former", "the previous", "the ex", "the vice", "the deputy", "the assistant", "the acting", "the alleged", "the proposed", "the draft"]) {
    await assertAsked(named("DBpedia"), `We use ${before} DBpedia.`);
  }
});

test("what opens a sentence belongs to all of it", async () => {
  // Not "the water is clean", which says the opposite, beside a statement that falls.
  const said = "It is false that the plant is safe and the water is clean. [Source 1]";
  const { text } = await judge(() => false, `## Summary\n${said}\nThe rent is 500 dollars. [Source 1]`, said.replace(" [Source 1]", ""));

  assert.equal(text, `Summary\n${said}`);

  // Each part is right by itself, and the source does not tie the second one to the first.
  for (const [answer, source] of [
    ["If the tenant pays late, the deposit is forfeited and the landlord may end the lease.", "If the tenant pays late, the deposit is forfeited. The landlord may end the lease."],
    ["The seller claims that the car is new; the brakes are broken.", "The seller claims that the car is new. The brakes are broken."],
    ["In winter, the pool is closed and the sauna is open.", "In winter, the pool is closed. The sauna is open."],
    ["Normally, the pool is closed and the sauna is open.", "Normally, the pool is closed. The sauna is open."],
    ["如承租人逾期付款，押金不予退还；出租人可以解除合同。", "如承租人逾期付款，押金不予退还。出租人可以解除合同。"],
    ["The following is false: the pool is closed; the sauna is open.", "The pool is open. The sauna is open."],
  ]) {
    assert.deepEqual((await judge(() => false, cite(answer), source)).asked, [[answer.replace(/[.。]$/, "")]]);
  }

  // Nothing opens these.
  for (const [first, between] of [["The pool is closed", " and"], ["The pool is closed", ";"], ["Summary: The pool is closed", ";"], ["The pool is closed from 17:00", ";"]]) {
    const { asked } = await judge(() => false, `${first}${between} the sauna is shut. [Source 1]`, "The pool and the sauna are closed and shut from 17:00.");

    assert.deepEqual(asked, [[first, "the sauna is shut"]]);
  }

  // Beside a list too.
  const { asked } = await judge(() => false, `${said}\n\nThe tenant pays for:\n- water [Source 1]\n- heating [Source 1]`, "The plant is safe and the water is clean. The tenant pays for water and heating.");

  assert.equal(asked[0][0], said.replace(". [Source 1]", ""));
});

test("the judge is told no file names, so it reads which source a document is", async () => {
  const sources = ["The deposit is 500 euros. The rent is 900 euros.", "The deposit is 700 euros."];
  const ask = async (answer, isSupported = () => true) => {
    const { asked, text } = await judge(isSupported, answer, ...sources);
    return [asked.flat(), text === answer];
  };

  // The file is the one it cites, and the rest is in the words of its source.
  for (const opening of ["In report-1.pdf, the", "report-1.pdf: The", "report-1.pdf states that the", "report-1 states that the"]) {
    assert.deepEqual(await ask(`${opening} deposit is 500 euros. [Source 1]`, () => false), [[], true], opening);
  }

  for (const [answer, ...claims] of [
    ["In report-1.pdf, the deposit amounts to 500 euros. [Source 1]", "In the document, the deposit amounts to 500 euros"],
    ["The deposit in report-1.pdf is 500 euros. [Source 1]", "The deposit in the document is 500 euros"],
    ["According to **report-1**, the deposit amounts to 500 euros. [Source 1]", "According to the document, the deposit amounts to 500 euros"],
    // It could be the topic: "In covid-19, ...".
    ["In report-1, the deposit amounts to 500 euros. [Source 1]", "In report-1, the deposit amounts to 500 euros"],
    ["report-1 requires a deposit that amounts to 500 euros. [Source 1]", "report-1 requires a deposit that amounts to 500 euros"],
    ["按照 report-1.pdf，押金金额为 500 欧元。[Source 1]", "按照 该文件，押金金额为 500 欧元"],
    [
      "The deposit is 500 euros in report-1.pdf but 700 euros in report-2.pdf. [Source 1] [Source 2]",
      "The deposit is 500 euros in Source 1 but 700 euros in Source 2",
    ],
  ]) {
    assert.deepEqual(await ask(answer), [claims, true], answer);
  }

});

test("the name of a file is read as one where it is one", async () => {
  const LEASE = "The deposit amounts to 500 euros.";
  const SALE = "The deposit amounts to 700 euros.";

  for (const [files, answer, ...claims] of [
    // "policy.pdf" is not in "travel-policy.pdf", nor "合同.pdf" in "补充合同.pdf".
    [[["policy.pdf", SALE], ["travel-policy.pdf", LEASE]], "Under travel-policy.pdf, the deposit is 500 euros. [Source 1] [Source 2]", "Under Source 2, the deposit is 500 euros"],
    [[["合同.pdf", "押金700元。"], ["补充合同.pdf", "押金500元。"]], "补充合同.pdf约定的押金是500元。[Source 1] [Source 2]", "Source 2约定的押金是500元"],
    // Two passages of one file.
    [
      [["flat.pdf", "The parties are Ann and Ben."], ["flat.pdf", "The rent is 800 euros."], ["house.pdf", "The rent is 950 euros."]],
      "The rent is 800 euros in flat.pdf and 950 euros in house.pdf. [Source 1] [Source 2] [Source 3]",
      "The rent is 800 euros in Source 1 or Source 2 and 950 euros in Source 3",
    ],
    // As Markdown and typography write it.
    [[["report_2024.pdf", LEASE]], "report\\_2024.pdf sets the deposit at 500 euros. [Source 1]", "the document sets the deposit at 500 euros"],
    [[["report-2024.pdf", LEASE]], "report–2024.pdf sets the deposit at 500 euros. [Source 1]", "the document sets the deposit at 500 euros"],
    // The topic of the file, or a person.
    [[["Basic Package.pdf", "The premium package includes breakfast."]], "The basic package includes breakfast. [Source 1]", "The basic package includes breakfast"],
    [[["Smith.pdf", "According to Jones, the light was red."]], "According to Smith, the light was red. [Source 1]", "According to Smith, the light was red"],
    [[["王伟.pdf", "李娜说，当时是红灯。"]], "根据王伟，当时是红灯。[Source 1]", "根据王伟，当时是红灯"],
    [[["policy.pdf", "The policy excludes theft. The annex includes theft statistics."]], "The policy includes theft. [Source 1]", "The policy includes theft"],
    // Another name.
    [[["lease.pdf", LEASE]], "According to lease-amendment, the deposit is 500 euros. [Source 1]", "According to lease-amendment, the deposit is 500 euros"],
    [[["data.pdf", LEASE], ["a.pdf", SALE]], "The deposit in data.pdf is 500 euros. [Source 1]", "The deposit in the document is 500 euros"],
    [[["合同.pdf", "押金500元，补充合同.pdf见附件。"], ["补充合同.pdf", "押金700元。"]], "押金是500元，补充合同.pdf在附件中。[Source 1]", "押金是500元，补充合同.pdf在附件中"],
    // Its number is none of the claim.
    [[["lease-2024.pdf", LEASE]], "lease-2024 sets the deposit at 500 euros. [Source 1]", "lease-2024 sets the deposit at 500 euros"],
    [[["contract-2024.pdf", LEASE]], "In contract 2024, the deposit is 500 euros. [Source 1]", "In contract 2024, the deposit is 500 euros"],
    [[["q3-2024.pdf", LEASE]], "According to q3-2024, the deposit is 500 euros. [Source 1]", "According to the document, the deposit is 500 euros"],
    // A source can speak of another file.
    [[["mail.pdf", "The steps to install it: see README.md."], ["README.md", LEASE]], "The installation steps are in README.md. [Source 1]", "The installation steps are in README.md"],
    [[["lease.pdf", LEASE], ["sale.pdf", SALE]], "Unlike sale.pdf, the lease has a deposit of 500 euros. [Source 1]", "Unlike sale.pdf, the lease has a deposit of 500 euros"],
    // The words of its source, whoever is said to say them.
    [[["rent.pdf", LEASE]], "rent.pdf states that the deposit amounts to 500 euros. [Source 1]"],
    // A short name is no part of a word, and "3 years" are 36 months.
    [[["r.pdf", "The term is 36 months, as agreed."]], "The term is 3 years. [Source 1]", "The term is 3 years"],
  ]) {
    const { asked, text } = await judge(() => true, answer, ...files);

    assert.deepEqual([asked, text], [claims.length > 0 ? [claims] : [], answer], answer);
  }

  // The title of a list names both.
  const versus = "office.pdf vs. garage.pdf:\n- The deposit is 500 euros in the first. [Source 1]\n- It is 700 euros in the second. [Source 2]";

  assert.equal((await judge(() => true, versus, ["office.pdf", LEASE], ["garage.pdf", SALE])).text, versus);

  // Said of a document that is not cited, or with a number that only a file name has: whatever the judge makes of it.
  for (const [files, answer] of [
    [[["lease.pdf", LEASE], ["sale.pdf", SALE]], "sale.pdf states that the deposit is 500 euros. [Source 1]"],
    [[["lease.pdf", LEASE], ["old-lease.pdf", SALE]], "The deposit in old-lease.pdf is 500 euros. [Source 1]"],
    [[["lease.pdf", LEASE], ["sale.pdf", SALE]], "The deposit is 500 euros in lease.pdf and in sale.pdf. [Source 1]"],
    [[["budget-2025.pdf", "The budget is 5 million euros."]], "The budget 2025 is 5 million euros. [Source 1]"],
    [[["Q3 2024.pdf", "The revenue was 5 million euros."]], "The revenue in Q3 2024 was 5 million euros. [Source 1]"],
    [[["2024-05.pdf", "The lease ends in June."]], "The lease ends in 2024-05. [Source 1]"],
    [[["租赁合同2024.pdf", "租赁合同于12月31日到期。"]], "租赁合同2024年12月31日到期。[Source 1]"],
    // Nothing is said at all.
    [[["lease.pdf", LEASE]], "1. lease.pdf [Source 1]\n2. lease.pdf [Source 1]"],
  ]) {
    const { abstained, asked } = await judge(() => true, answer, ...files);

    assert.deepEqual([abstained, asked], [true, []], answer);
  }
});

test("the name of a document does not stay above what another one says", async () => {
  const files = [["lease.pdf", "The deposit is 500 euros."], ["sale.pdf", "The price is 20,000 euros."], ["loan.pdf", "The interest is 5%."]];
  const [deposit, price, interest] = files.map(([, text], index) => `${text} [Source ${index + 1}]`);

  for (const [answer, text = answer] of [
    [`lease.pdf\n${deposit}\n\nsale.pdf\n${price}`],
    [`sale.pdf\n${deposit}\n\nlease.pdf\n${price}`, `${deposit}\n${price}`],
    // Also not the second statement below it, nor below a heading of its own. And no name moves above the statements of another.
    [`lease.pdf\n${deposit}\n\nsale.pdf\n${price}\n${interest}`, `${deposit}\n${price}\n${interest}`],
    [`## sale.pdf\n### Key Terms\n${deposit}\n## lease.pdf\n### Key Terms\n${price}`, `Key Terms\n${deposit}\nKey Terms\n${price}`],
    [`sale.pdf\n\n- ${price}\n\n- ${interest}`, `${price}\n${interest}`],
    // A paragraph or a section that closes the answer is about any of them.
    [`lease.pdf\n${deposit}\n\nsale.pdf\n${price}\n\n${deposit}`],
    [`## lease.pdf\n${deposit}\n## sale.pdf\n${price}\n## Summary\n${deposit}`],
  ]) {
    const result = await judge(() => false, answer, ...files);

    assert.deepEqual([result.held, result.abstained, result.text], [true, false, text], answer);
    if (text !== answer) assert.match(buildFinalizerSummary(result), /from its supported claims/);
    // Without a judge the answer goes out as it did.
    assert.equal(finalizeGroundedAnswer({ answerText: answer, citations: toCitations(files) }).text, answer);
  }
});

test("a statement about several documents is in the words of none of them", async () => {
  const answer = "Both documents require a deposit. [Source 1] [Source 2]";
  const sources = ["The lease requires a deposit.", "The loan requires a deposit."];

  assert.deepEqual((await judge(() => false, answer, ...sources)).held, false);
  assert.deepEqual((await judge(() => true, answer, ...sources)).text, answer);

  // Nor of the one it cites, which speaks for itself alone.
  for (const labels of ["[Source 1] [Source 2]", "[Source 1]"]) {
    const { asked, held } = await judge(() => false, `Both documents state that the deposit is 500 euros. ${labels}`, "The deposit is 500 euros.", "The deposit is 700 euros.");

    assert.deepEqual([held, asked.length], [false, 1], labels);
  }

  // What differs between documents is not for the judge: the checks of a comparison decide, as they do without one.
  const comparison = "Differences\n- report-1.pdf: If the rent is late, the notice period is 30 days and the deposit is lost. [Source 1]\n- report-2.pdf: The notice period is 60 days. [Source 2]";
  const periods = ["If the rent is late, the notice period is 30 days, and the deposit is lost.", "The notice period is 60 days, counted from May."];
  const asked = useJudge(() => false);
  const compare = { answerText: comparison, citations: toCitations(periods) };
  const { judge: _judge, ...claimSupport } = await judgeAnswerClaims(compare);

  assert.deepEqual([claimSupport, asked], [evaluateClaimSupport(compare), []]);

  // Nor is anything else in the answer of a comparison.
  const compared = { answerText: answer, citations: toCitations(sources), comparisonAnalysisSummary: { comparedDocIds: ["doc-1", "doc-2"], explicitConflictPairs: [] } };

  assert.deepEqual(await judgeAnswerClaims(compared), evaluateClaimSupport(compared));
  assert.ok(isHeld(evaluateClaimSupport(compared)));
});

test("an item that stands in the source can still be wrong below its line", async () => {
  const answerText = "## Covered\n- Hate speech [Source 1]\n- Spam [Source 1]";
  const source = "The policy covers hate speech. Spam is not covered.";
  const isRight = (claim) => !claim.includes("Spam");

  const { abstained, asked, held, text } = await judge(isRight, answerText, source);

  // The line stands in the statement, not once more above it.
  assert.deepEqual([held, abstained, asked.length, text], [false, false, 1, "Covered: Hate speech. [Source 1]"]);

  useJudge(isRight);
  const { claims, supportedClaimCount, unsupportedClaimCount } = await judgeAnswerClaims({ answerText, citations: toCitations([source]) });

  assert.deepEqual([claims.length, supportedClaimCount, unsupportedClaimCount], [2, 1, 1]);

  // Only the answer as a whole is refused, so the line above the list is what is wrong. No heading lands behind the one it stood above.
  const parts = await judge(
    (claim) => !claim.includes("\n"),
    "The policy covers:\n- screens [Source 1]\n- hinges [Source 1]\n\n## Summary\nThe seller ships the goods. [Source 1]",
    "The policy covers screens and hinges. The seller ships the goods."
  );

  assert.deepEqual(
    [parts.text, parts.removedClaims],
    ["Summary\nThe seller ships the goods. [Source 1]", ["The policy covers: screens", "The policy covers: hinges"]]
  );

  // No source counts them. The list does, and no longer when an item falls.
  const counted = await judge(
    (claim) => !claim.includes("roof"),
    "The buyer has two duties:\n- The buyer pays the invoice. [Source 1]\n- The buyer repairs the roof. [Source 1]",
    "The buyer pays the invoice. The buyer never repairs the roof of the house."
  );

  assert.deepEqual(
    [counted.asked.flat().length, counted.text],
    [3, "The buyer pays the invoice. [Source 1]"]
  );

  // A line that is wrong takes no item along that a source has by itself.
  const signed = await judge(() => false, "The mayor signed these terms:\n- The buyer pays the invoice. [Source 1]\n- The seller ships. [Source 1]", "The buyer pays the invoice. The seller ships the goods.");

  assert.equal(signed.text, "The buyer pays the invoice. [Source 1]");

  // The line cites one source and the items another: each stands there once.
  const trial = await judge(
    (claim) => !claim.includes("Fever"),
    "The trial had 120 patients. [Source 1]\n- Headache was reported by 12 patients. [Source 2]\n- Fever was reported. [Source 2]",
    "The trial had 120 patients.",
    "Headache was reported by 12 patients. Nobody had a fever."
  );

  assert.equal(trial.text, "The trial had 120 patients. [Source 1]\nThe trial had 120 patients: Headache was reported by 12 patients. [Source 1] [Source 2]");
});

test("a heading that says something of what stands below it is a part of it", async () => {
  const source = "The deposit is 500 euros. The rent is 900 euros. No late fee is stated. Acme and Bolt sign the lease. The tenant cleans the flat.";
  const [deposit, rent, fee] = ["The deposit is 500 euros. [Source 1]", "The rent is 900 euros. [Source 1]", "No late fee is stated. [Source 1]"];

  for (const [answer, text, ...claims] of [
    [`## Missing Terms\n- ${deposit}`, null, "Missing Terms: The deposit is 500 euros"],
    [`## Missing Terms\n${deposit}`, null, "Missing Terms: The deposit is 500 euros"],
    [`**Exceptions**\n- ${deposit}\n  - ${rent}`, null, "Exceptions: The deposit is 500 euros", "Exceptions: The deposit is 500 euros: The rent is 900 euros"],
    ["Missing Terms\nDeposit [Source 1]", null, "Missing Terms: Deposit"],
    // The next heading ends it, and it does not stay above what stands below that one.
    [`## Missing Terms\n${fee}\n\n## Payment\n${deposit}`, deposit, "Missing Terms: No late fee is stated"],
    [`## Unknowns\n- ${fee}\n\n## Key Terms\n- ${deposit}`, `Key Terms\n${deposit}`, "Unknowns: No late fee is stated"],
    [`## Gaps\n### report-1.pdf\n${fee}\n## report-1.pdf\n${deposit}`, `## report-1.pdf\n${deposit}`, "Gaps: No late fee is stated"],
    // These say nothing, but a few words below them do not say what they are.
    [`## Obligations\n${deposit}`, `## Obligations\n${deposit}`],
    ["## Obligations\nThe tenant has to clean the flat. [Source 1]", null, "The tenant has to clean the flat"],
    ["## Parties\n- Acme [Source 1]\n- Bolt [Source 1]", null, "Parties: Acme", "Parties: Bolt"],
    ["## Parties\nAcme [Source 1]", null, "Parties: Acme"],
    ["## Exceptions\nThe rent does not include:\n- a late fee [Source 1]\n- cleaning [Source 1]", null, "Exceptions: The rent does not include: a late fee", "Exceptions: The rent does not include: cleaning"],
    [`The tenant must not do the following [Source 1]:\n- keep pets [Source 1]\n${rent}`, rent, "The tenant must not do the following: keep pets"],
  ]) {
    const refused = await judge(() => false, answer, source);

    assert.deepEqual([refused.asked.flat().filter((claim) => !claim.includes("\n")), refused.abstained], [claims, text === null], answer);
    if (text !== null) assert.equal(refused.text, text);
    // No source says "Payment".
    if (!answer.includes("Payment")) assert.equal((await judge(() => true, answer, source)).text, answer);
  }

  // Numbers that do not count on: the list is not read with the line above it, and alone that line says nothing.
  const { asked, held } = await judge(() => true, "The tenant must not do the following [Source 1]:\n1. keep pets [Source 1]\n3. smoke [Source 1]", source);

  assert.deepEqual([held, asked], [false, [["1. keep pets", "3. smoke"]]]);
});

test("the headings of an answer stay when an item falls, and their numbers are no figures", async () => {
  const source = "The buyer pays the invoice in May. The seller ships the goods. The roof is old.";
  const duties = "- The buyer pays the invoice. [Source 1]\n- The buyer repairs the roof. [Source 1]";

  for (const line of ["## 4. Duties of the buyer", "Section 4: Duties of the buyer", "Phase 4: Duties of the buyer", "**步骤4：买方的义务**", "The buyer has two duties:"]) {
    const answer = `report-1.pdf\n- The seller ships the goods. [Source 1]\n\n${line}\n${duties}`;
    const { asked, text } = await judge(() => true, answer, source);

    assert.deepEqual([asked.length, text], [1, answer]);
  }

  const { text } = await judge(
    (claim) => !claim.includes("roof"),
    `report-1.pdf\n- The seller ships the goods. [Source 1]\n\n## Summary\nThe duties of the buyer:\n${duties}`,
    source
  );

  assert.equal(text, "report-1.pdf\nThe seller ships the goods. [Source 1]\nSummary\nThe duties of the buyer: The buyer pays the invoice. [Source 1]");
});

test("a number of the answer is no number of the list", async () => {
  const source = "In step 1 the buyer signs and pays. The notice period is two months.";

  for (const [answer, ...asked] of [
    // Three items open the way for "three duties", not for the "3 months" in one of them.
    ["The buyer has these duties:\n- sign [Source 1]\n- pay [Source 1]\n- give 3 months of notice [Source 1]", "The buyer has these duties: sign", "The buyer has these duties: pay"],
    ["Step 5: the buyer does this:\n- signs [Source 1]\n- pays [Source 1]"],
  ]) {
    const result = await judge(() => true, answer, source);

    assert.deepEqual([result.held, result.asked.flat().filter((claim) => !claim.includes("\n"))], [false, asked], answer);
  }

  // The line above can count the points or all that stands below them.
  for (const count of ["two", "three"]) {
    const answer = `There are ${count} duties:\n- On arrival:\n  - sign [Source 1]\n  - pay [Source 1]\n- give notice [Source 1]`;

    assert.equal((await judge(() => true, answer, "On arrival the buyer signs and pays, and later gives notice.")).text, answer);
  }
});

test("the judge has no say in a number that is not in the source, and none when it fails", async () => {
  const source = "The buyer pays the seller 500 euros. The seller ships the goods.";

  const { abstained, asked, held } = await judge(() => true, "The buyer pays the seller 600 euros. [Source 1]", source);

  assert.deepEqual([abstained, asked, held], [true, [], false]);

  configureOpenAIProvider({
    completeText: async () => {
      throw new Error("the judge is down");
    },
  });

  const citations = toCitations([source]);
  const answerText = "The seller ships the goods. [Source 1] The seller pays the buyer 500 euros. [Source 1]";
  const claimSupport = await judgeAnswerClaims({ answerText, citations });

  assert.equal(claimSupport.judge.status, "failed");
  assert.equal(finalizeGroundedAnswer({ answerText, citations, claimSupport }).text, "The seller ships the goods. [Source 1]");
});

test("the answer of a Skill and a research brief is read by the judge too", async () => {
  const sources = ["Model A outperforms model B. Both models are small."];
  // The second one holds for a check that goes by the words alone.
  const [right, wrong] = ["Both models are small. [Source 1]", "Model B outperforms model A. [Source 1]"];
  const verify = (rest) => runFinalAnswerVerification({ citations: toCitations(sources), docIds: ["doc-1"], ...rest });
  const asked = useJudge((claim) => !claim.includes("Model B outperforms"));
  const skill = await verify({ answerText: `${right} ${wrong}`, primaryCustomResult: { skillId: "extract_timeline" } });

  assert.deepEqual([skill.check.passed, skill.finalizer.text], [false, right]);

  const findings = [right, wrong].map((text, index) => ({ id: `finding-${index + 1}`, status: "completed", text }));
  const brief = await verify({ agentMode: "research_brief", answerText: [right, wrong].join("\n\n"), researchBrief: { findings } });

  assert.equal(brief.check.passed, false);
  assert.equal(brief.finalizer.text.includes("Model B outperforms"), false);
  // The same statement is not paid for twice.
  assert.deepEqual(asked, [["Model B outperforms model A"]]);
});

test("an abandoned request does not end with what holds without the judge", async () => {
  const cancellation = createRequestCancellation();

  configureOpenAIProvider({
    completeText: async () => {
      cancellation.cancel();
      throw new Error("aborted");
    },
  });

  await assert.rejects(
    runWithRequestCancellation(cancellation, () =>
      runFinalAnswerVerification({
        answerText: "Both models are small. [Source 1] Model B outperforms model A. [Source 1]",
        citations: toCitations(["Model A outperforms model B. Both models are small."]),
        docIds: ["doc-1"],
        primaryCustomResult: { skillId: "extract_timeline" },
      })
    ),
    RequestCancelledError
  );
});

test("a check for the judge and one without it do not share a result", () => {
  const input = {
    answerText: "Model B outperforms model A. [Source 1]",
    citations: toCitations(["Model A outperforms model B."]),
    evidenceContext: createSelfCheckEvidenceContext(),
  };

  assert.deepEqual([false, true, false].map((isJudged) => isHeld(evaluateWrittenClaims({ ...input, isJudged }))), [true, false, true]);
});

test("a long source of the same few words is read in no time", async () => {
  const times = 4_000;

  for (const [statement, source] of [
    ["The buyer pays the seller and the seller pays the buyer.", "the buyer pays the seller and ".repeat(times)],
    ["The fee is due.", `${"and so then next also ".repeat(times)}the fee is due.`],
    ["The fee is due.", `${"The fee is due if so.\n".repeat(times)}The fee is due.`],
    ["The fee is due.", `${'"'.repeat(times)}\n${"'\n".repeat(times)}The fee is due.`],
    ["甲方支付费用。", `${"在甲方支付费用时，".repeat(times)}甲方支付费用。`],
  ]) {
    const start = performance.now();

    await judge(() => false, cite(statement), source);
    // A tenth of a second here; the limit is for a slow CI machine.
    assert.ok(performance.now() - start < 10_000, `${statement} <- ${source.slice(0, 40)}...`);
  }
});
