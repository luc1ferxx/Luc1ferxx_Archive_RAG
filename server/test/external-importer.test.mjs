import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDefaultCapabilityRegistry } from "../rag/capabilities/index.js";
import { evaluateCapabilityPolicy } from "../rag/capabilities/policy-enforcer.js";
import { CAPABILITY_IDS } from "../rag/capabilities/shared.js";
import { loadDocumentPages } from "../rag/document-loader.js";
import { createExternalImportService, nameExternalFile } from "../rag/external-importer.js";
import { readHtml, readText } from "../rag/external-page.js";

const accessScope = { userId: "alice", workspaceId: "ws-1" };

// Imports what `resource` answers; `stored` holds what the archive would keep and read from it.
const runImport = async (t, resource, { sourceUrl = "https://example.com/guide" } = {}) => {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "external-import-test-"));
  t.after(() => rm(tempDirectory, { force: true, recursive: true }));
  let stored = null;
  const service = createExternalImportService({
    fetchResource: async (finalUrl) => ({ contentDisposition: "", contentType: "", finalUrl, ...resource }),
    ragService: {
      ingestDocument: async ({ filePath, formats, ...document }) => {
        stored = { ...document, bytes: await readFile(filePath), ...(await loadDocumentPages(filePath, { formats })) };
        return { docId: "doc-1", fileName: document.fileName };
      },
    },
    tempDirectory,
  });
  const result = await service.importExternal({ accessScope, request: { sourceUrl } });

  assert.deepEqual(await readdir(tempDirectory), [], "the working file is removed");
  return { result, stored };
};

test("a page is read as its headings, paragraphs, rows and code lines, without its scripts and menus", () => {
  const page = readHtml(`<!doctype html><html><head><title>Policy &amp; FAQ</title><style>p > a { color: red }</style></head>
    <body><!-- <p>draft</p> --><nav><a href="/">Home</a></nav>
    <script>if (a < b) document.write("<p>ad</p>")</script>
    <h1><a title="a > b">Remote</a> work</h1><p>Two days a week,
      &quot;with approval&quot; &#8212; 5 &lt; 6.</p>
    <table><tr><th>Role<th>Days</tr><tr><td>Sales</td><td>3</td></tr></table>
    <pre>let a = 1;\nlet b = 2;</pre><ul><li>One<li>Two</ul><footer>© 2026</footer></body></html>`);

  assert.deepEqual(page, {
    blocks: [
      { level: 1, text: "Remote work" },
      { level: 0, text: 'Two days a week, "with approval" — 5 < 6.' },
      { level: 0, text: "Role | Days" },
      { level: 0, text: "Sales | 3" },
      { level: 0, text: "let a = 1;" },
      { level: 0, text: "let b = 2;" },
      { level: 0, text: "One" },
      { level: 0, text: "Two" },
    ],
    title: "Policy & FAQ",
  });
});

test("rows keep their columns, numbers their exponents, and a page its special characters", () => {
  const lines = (html) => readHtml(html).blocks.map(({ text }) => text);

  assert.deepEqual(lines("<table><tr><td></td><td>2024</td></tr><tr><td>Costs</td><td></td><td>4</td></tr></table>"), ["| 2024", "Costs | | 4"]);
  assert.deepEqual(lines("<table><tr><td><p>Sales</p></td><td><p>3</p><p>more</p></td></tr></table>"), ["Sales | 3", "more"]);
  assert.deepEqual(lines("<table><tr><td><h2>News</h2><p>One.</p><p>Two.</p></td></tr></table>"), ["News", "One.", "Two."]);
  assert.deepEqual(lines("<p>10<sup>6</sup> units, H<sub>2</sub>O, 2019<sup>[3]</sup></p>"), ["10^6 units, H2O, 2019[3]"]);
  assert.deepEqual(lines("<p>caf&eacute; &Eacute;tat 3&frac12; &ge; don&#146;t a&shy;b &constructor;</p>"), ["café État 3½ ≥ don’t ab &constructor;"]);
  // The question of an accordion; an icon and an empty comment that end where they begin.
  assert.deepEqual(readHtml("<h2><button>Opened goods?</button></h2><p>No.</p><button>Copy</button>").blocks, [
    { level: 2, text: "Opened goods?" },
    { level: 0, text: "No." },
  ]);
  assert.deepEqual(lines('<p>A</p><svg class="icon"/><p>B</p><!--><p>C</p><svg></svg><!-- x --><p>D</p>'), ["A", "B", "C", "D"]);
});

// Each of these takes hours when a search runs over the same text again and again.
test("a hostile page does not hold the server up", () => {
  for (const part of ["<nav>", "<script>", "<title>", "<!-", '<a title="', "<a title=' ", "<td>x", "&#", "<p", "=", "= ", "<", "< "]) {
    readHtml(part.repeat(400_000));
  }
  assert.equal(readHtml(`${"<nav>".repeat(400_000)}<p>End</p>`).blocks.at(-1).text, "End");
});

test("Markdown headings are headings, except inside a code block", () => {
  assert.deepEqual(readText("# Setup\r\nInstall it.\n\n```\n# a comment\n```\n## Use", { markdown: true }), {
    blocks: [
      { level: 1, text: "Setup" },
      { level: 0, text: "Install it." },
      { level: 0, text: "# a comment" },
      { level: 2, text: "Use" },
    ],
    title: "Setup",
  });
  assert.equal(readText("# not a heading here").blocks[0].level, 0);
  // So long a text is refused: it is not read to its end first.
  assert.equal(readText("a\n".repeat(1_000), { maxBlocks: 10 }).blocks.length, 11);
  assert.ok(readHtml("<p>a".repeat(1_000), { maxBlocks: 10 }).blocks.length <= 12);
});

test("a web page is stored as a Word document the archive reads again, one section per heading", async (t) => {
  const resource = {
    buffer: Buffer.from("<title>Leave guide</title><h1>Annual leave</h1><p>25 days & more \u0007.</p><h1>Sick leave</h1><p>10 days.</p>"),
    contentType: "text/html; charset=utf-8",
  };
  const { result, stored } = await runImport(t, resource);

  assert.deepEqual(result, { docId: "doc-1", duplicate: false, fileName: "Leave guide.docx", finalUrl: "https://example.com/guide" });
  assert.equal(stored.format, "docx");
  assert.deepEqual(stored.pages.map(({ locationLabel, text }) => [locationLabel, text]), [
    [undefined, "Leave guide – https://example.com/guide"],
    ["Annual leave", "Annual leave\n25 days & more ."],
    ["Sick leave", "Sick leave\n10 days."],
  ]);
  assert.equal(stored.source.sourceType, "external_url");
  assert.deepEqual([stored.ownerUserId, stored.workspaceId, stored.deduplicate], ["alice", "ws-1", true]);

  // The same page again is the same file, so the archive recognises it.
  assert.deepEqual((await runImport(t, resource)).stored.bytes, stored.bytes);
});

test("a page is decoded with the character set it names", async (t) => {
  const gbk = Buffer.concat([
    Buffer.from('<html><head><meta charset="gb2312"></head><p>'),
    Buffer.from([0xba, 0xcf, 0xcd, 0xac]), // 合同
    Buffer.from("</p></html>"),
  ]);
  assert.match((await runImport(t, { buffer: gbk, contentType: "text/html" })).stored.pages[0].text, /合同$/);
  const plain = { buffer: Buffer.from([0xba, 0xcf, 0xcd, 0xac]), contentType: "text/plain; charset=GBK" };
  assert.match((await runImport(t, plain)).stored.pages[0].text, /合同$/);
  // Many servers say UTF-8 of every page.
  const mislabeled = { buffer: gbk, contentType: "text/html; charset=utf-8" };
  assert.match((await runImport(t, mislabeled)).stored.pages[0].text, /合同$/);
  // Without a name: Chinese and Western texts from before UTF-8, and a UTF-8 text with one broken character.
  const readUnnamed = async (buffer) => (await runImport(t, { buffer, contentType: "text/plain" })).stored.pages[0].text;
  assert.match(await readUnnamed(plain.buffer), /合同$/);
  assert.match(await readUnnamed(Buffer.from("Grüße, café", "latin1")), /Grüße, café$/);
  assert.match(await readUnnamed(Buffer.concat([Buffer.from("合同 "), Buffer.from([0xe5]), Buffer.from(" 付款")])), /合同 \uFFFD 付款$/);
  const utf16 = { buffer: Buffer.from("\uFEFF合同", "utf16le"), contentType: "text/plain" };
  assert.match((await runImport(t, utf16)).stored.pages[0].text, /合同$/);
});

test("a page about PDF files is a page", async (t) => {
  const buffer = Buffer.from("<title>The %PDF-1.7 header</title><p>Every file starts with it.</p>");
  assert.match((await runImport(t, { buffer, contentType: "text/html" })).stored.pages[0].text, /Every file starts/);
});

test("a link's file is named after what the server says, the title, the path or the host", () => {
  const finalUrl = "https://example.com/files/2005.11401?x=1";
  assert.equal(nameExternalFile({ extension: ".pdf", finalUrl }), "2005.11401.pdf");
  assert.equal(nameExternalFile({ extension: ".docx", finalUrl, title: "A/B: the guide" }), "A B the guide.docx");
  assert.equal(nameExternalFile({ extension: ".docx", finalUrl: "https://example.com/" }), "example.com.docx");
  assert.equal(nameExternalFile({ extension: ".docx", finalUrl: "https://example.com/%E0%A4%A.html" }), "example.com.docx");
  const contentDisposition = "attachment; filename=\"report.aspx\"; filename*=UTF-8''..%2F%E6%8A%A5%E5%91%8A.pdf";
  assert.equal(nameExternalFile({ contentDisposition, extension: ".pdf", finalUrl }), "报告.pdf");

  // As it is, with percent signs, a broken long form beside a good short one.
  for (const header of [
    'attachment; filename="报告.pdf"',
    'attachment; filename="%E6%8A%A5%E5%91%8A.pdf"',
    "attachment; filename=\"%E6%8A%A5%E5%91%8A.pdf\"; filename*=UTF-8''%E6%8A.pdf",
    "attachment; filename*=utf-8'zh'%E6%8A%A5%E5%91%8A.pdf",
  ]) {
    assert.equal(nameExternalFile({ contentDisposition: header, extension: ".pdf", finalUrl }), "报告.pdf", header);
  }

  // Whole characters, and none that turns the name around.
  assert.equal(nameExternalFile({ extension: ".docx", finalUrl, title: `${"a".repeat(79)}🎉🎉` }), `${"a".repeat(79)}🎉.docx`);
  assert.equal(nameExternalFile({ extension: ".docx", finalUrl, title: "invoice\u202Excod.exe" }), "invoice xcod.exe.docx");
});

test("what cannot be read is refused with a reason, and nothing is stored", async (t) => {
  const cases = [
    [{ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), contentType: "image/png" }, 415],
    [{ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), contentType: "text/plain" }, 415],
    [{ buffer: Buffer.alloc(11_000_000, "a"), contentType: "text/plain" }, 413],
    [{ buffer: Buffer.alloc(1_000_000, "a\n"), contentType: "text/plain" }, 413],
    [{ buffer: Buffer.alloc(0), contentType: "text/html" }, 422],
    [{ buffer: Buffer.from("<html><div id=root></div><script>start()</script></html>"), contentType: "text/html" }, 422],
    [{ buffer: Buffer.from("<html>Sign in</html>"), contentType: "application/pdf" }, 400],
  ];

  for (const [resource, status] of cases) {
    await assert.rejects(runImport(t, resource), (error) => error.status === status && error.expose !== false, resource.contentType);
  }
});

test("the import Capability never reports what nobody imported", async () => {
  const run = (registry, sourceUrl) => {
    const payload = { accessScope, input: { provider: "url", sourceUrl, title: sourceUrl } };
    const { approvalGate } = evaluateCapabilityPolicy(registry.get(CAPABILITY_IDS.externalImport), payload);
    const { approvalObjectHash, id: gateId } = approvalGate;
    return registry.execute(CAPABILITY_IDS.externalImport, {
      ...payload,
      approval: { approvalObjectHash, approved: true, decision: "approved", gateId },
    });
  };
  const calls = [];
  const configured = createDefaultCapabilityRegistry({
    externalImportService: { importExternal: async ({ request }) => calls.push(request) },
  });

  await assert.rejects(run(createDefaultCapabilityRegistry({}), "https://example.com/a.pdf"), { status: 503 });
  await assert.rejects(run(configured, "http://127.0.0.1:5001/secret"), { status: 400 });
  assert.deepEqual(calls, []);
});
