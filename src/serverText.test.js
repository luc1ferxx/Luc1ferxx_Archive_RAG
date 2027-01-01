import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { createTranslator } from "./archiveI18n";
import { BRIEF_LINES, SAME_TEXT_LINES, SENTENCES, translateServerText } from "./serverText";

const zh = createTranslator("zh");
const inChinese = (text) => translateServerText(text, zh);

// The texts of the server's reference runs that the page prints.
const PRINTED_KEYS = new Set(["mcpAnswer", "summary"]);
const goldens = path.join(__dirname, "../server/test/fixtures/graph-goldens");

const collectTexts = (value, texts) => {
  for (const [key, entry] of Object.entries(value ?? {})) {
    if (typeof entry === "string") {
      if (PRINTED_KEYS.has(key)) texts.add(entry);
    } else {
      collectTexts(entry, texts);
    }
  }

  return texts;
};

test("the page has the Chinese of every sentence in the server's reference runs", () => {
  const texts = new Set();

  for (const file of readdirSync(goldens, { recursive: true })) {
    if (file.endsWith(".json")) {
      collectTexts(JSON.parse(readFileSync(path.join(goldens, file), "utf8")), texts);
    }
  }

  // A Skill the fixtures name by its id, and an answer they made up.
  const isFixtureText = (text) => /^[a-z]+_[a-z]+ (?:completed|failed)|^Approved web answer/.test(text);

  expect(texts.size).toBeGreaterThan(50);
  expect(
    [...texts].filter((text) => /[a-z]/i.test(text) && !isFixtureText(text) && inChinese(text) === text)
  ).toEqual([]);
});

test("a value is copied, a name and an inner reason are translated in turn", () => {
  expect(inChinese("Compare Documents completed with 2 citations.")).toBe("“文档对比”已完成，2 条引用。");
  expect(inChinese("Chained 2 skills: Compare Documents -> Risk Review.")).toBe("依次运行 2 项技能：文档对比 → 风险审查。");
  expect(inChinese("Identified 2 evidence gaps for follow-up: document_coverage, unsupported_claim.")).toBe(
    "发现 2 处需要补查的缺口：文档覆盖不足、无支撑的论断。"
  );
  expect(
    inChinese("Evidence check needs attention: Document answer has no citations. Citations cover 0 of 1 required documents.")
  ).toBe("依据检查发现问题：文档回答没有引用。需要引用 1 个文档，只引用了 0 个。");
  expect(inChinese("Capability call failed: The address answered with HTTP 404.")).toBe(
    "操作失败：网址返回了错误（HTTP 404）。"
  );
  // A reason of another service has no entry: it is shown as it came.
  expect(inChinese("Capability call failed: connect ECONNREFUSED")).toBe("操作失败：connect ECONNREFUSED");
});

test("a model's answer is left alone, also where it looks like a sentence of the server", () => {
  for (const text of [
    "The migration completed.",
    "Approve the budget?",
    "Overview\nThe warranty lasts 12 months [Source 1].",
    "Executive Summary\nThe warranty lasts 12 months [Source 1].\n- Repairs: 3 citations.",
    "Document answer is empty. The rest of this line is not the server's.",
    "Self Check failed: pump pressure below 3 bar. [Source 1]",
    "Summary:\n- Both contracts run for two years. [Source 1]\nDifferences:\n- None.",
  ]) {
    expect(inChinese(text)).toBe(text);
  }
});

// Each " failed: " doubled the time: 30 of them took hours.
test("a long list of failures is read at once", () => {
  const jobs = Array.from({ length: 200 }, (_, index) => `job ${index} failed: exit code 1`).join(", ");

  for (const text of [jobs, `${jobs}. Then it stopped.`, "Document RAG failed: ".repeat(40)]) {
    inChinese(text);
  }
  expect(inChinese(jobs)).toBe(jobs);
}, 5_000);

test("refusals, the evidence line and the checks of a goal are Chinese", () => {
  for (const [text, chinese] of [
    ["I couldn't find enough grounded evidence in the uploaded documents to answer reliably.", "上传的文档里没有找到足够的依据，无法可靠地回答。"],
    ["I only found strong evidence in 1 of the 2 selected documents, so the comparison would be unreliable.", "2 份所选文档中只有 1 份有足够的依据，对比不可靠。"],
    ["Evidence passed with 1 usable source.", "依据检查通过：1 处可用来源。"],
    ["Agent task completed 1 iteration(s).", "已运行 1 轮。"],
    ["All public plan steps completed", "计划的步骤全部完成"],
    ["Capability call failed: No extractable text was found in the uploaded PDF.", "操作失败：这个 PDF 里没有可提取的文字。"],
  ]) {
    expect(inChinese(text)).toBe(chinese);
  }
});

test("the comparison of documents that say the same has Chinese headings and keeps its facts and sources", () => {
  expect(
    inChinese(
      "Summary:\n- No evidence-backed material differences were found across the selected documents based on the retrieved evidence. [Source 1] [Source 2]\nPer document:\n- a.pdf: The term is two years. [Source 1]\nDifferences:\n- No conflicting values or conditions were detected in the retrieved evidence."
    )
  ).toBe(
    "概要：\n- 根据检索到的内容，所选文档之间没有有依据的实质差异。 [Source 1] [Source 2]\n各文档：\n- a.pdf: The term is two years. [Source 1]\n差异：\n- 检索到的内容里没有互相冲突的数值或条件。"
  );
});

test("a research brief gets Chinese headings and keeps its findings", () => {
  expect(
    inChinese(
      "Executive Summary\nThe research brief ran 1 document-grounded lookup for: 保修\n\nKey Findings\n1. The warranty lasts 12 months [Source 1].\n\nEvidence By Document\n- lease.pdf: 2 citations on pages 2, 5."
    )
  ).toBe(
    "概要\n为“保修”在文档中查证了 1 个问题。\n\n主要发现\n1. The warranty lasts 12 months [Source 1].\n\n各文档的依据\n- lease.pdf：2 条引用，第 2, 5 页。"
  );
});

test("a research brief that lost a finding has Chinese headings too", () => {
  const refused = "I do not have enough citation-backed evidence to answer reliably.";

  expect(inChinese(`Executive Summary\n${refused}\n\nKey Findings\n${refused}`)).toBe(
    "概要\n没有足够的引用依据，无法可靠地回答。\n\n主要发现\n没有足够的引用依据，无法可靠地回答。"
  );
  expect(inChinese("Executive Summary\nThe research brief was finalized to citation-backed findings.")).toBe(
    "概要\n研究简报只保留了有引用依据的结论。"
  );
});

test("the English page shows the server's own words", () => {
  const text = "Document RAG returned 2 citations.";

  expect(translateServerText(text, createTranslator("en"))).toBe(text);
  expect(translateServerText(undefined, zh)).toBeUndefined();
});

test("a Chinese sentence uses only values its English one has", () => {
  const names = (text) => text.match(/(?<=\{)\w+(?=\})/g) ?? [];

  for (const [english, chinese] of [...SENTENCES, ...BRIEF_LINES, ...SAME_TEXT_LINES]) {
    expect(names(english)).toEqual(expect.arrayContaining(names(chinese)));
  }
});
