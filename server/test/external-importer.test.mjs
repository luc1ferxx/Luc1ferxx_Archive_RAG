import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractHtmlTitleAndText,
  importExternalResource,
  splitTextIntoPages,
} from "../rag/external-importer.js";
import { createDefaultCapabilityRegistry } from "../rag/capabilities/index.js";
import { CAPABILITY_IDS } from "../rag/capabilities/shared.js";
import { evaluateCapabilityPolicy } from "../rag/capabilities/policy-enforcer.js";

const executeApproved = (registry, capabilityId, payload) => {
  const capability = registry.get(capabilityId);
  const policy = evaluateCapabilityPolicy(capability, payload);
  return registry.execute(capabilityId, {
    ...payload,
    approval: {
      approved: true,
      approvalObjectHash: policy.approvalGate.approvalObjectHash,
      decision: "approved",
      gateId: policy.approvalGate.id,
    },
  });
};

test("extractHtmlTitleAndText strips scripts/styles and decodes entities", () => {
  const parsed = extractHtmlTitleAndText(`
    <html>
      <head>
        <title>Policy &amp; FAQ</title>
        <style>.x { color: red; }</style>
      </head>
      <body>
        <script>alert("xss")</script>
        <h1>Remote Work</h1>
        <p>Employees may work remotely 2 days a week &quot;with approval&quot;.</p>
      </body>
    </html>
  `);

  assert.equal(parsed.title, "Policy & FAQ");
  assert.doesNotMatch(parsed.text, /alert|color: red/);
  assert.match(parsed.text, /Remote Work/);
  assert.match(parsed.text, /"with approval"/);
});

test("splitTextIntoPages keeps paragraphs together within maxChars", () => {
  const pages = splitTextIntoPages("Para one.\n\nPara two.\n\nPara three.", 22);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].metadata.pageNumber, 1);
  assert.equal(pages[1].metadata.pageNumber, 2);
});

test("importExternalResource ingests HTML pages, PDFs, handles async queue, and rejects unsupported types", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ext-import-test-"));
  t.after(() => rm(tempDir, { force: true, recursive: true }));

  const pageCalls = [];
  const docCalls = [];
  const ragService = {
    ingestDocument: async (args) => {
      docCalls.push(args);
      return { docId: "doc-pdf-1", fileName: args.fileName };
    },
    ingestDocumentPages: async (args) => {
      pageCalls.push(args);
      return { docId: "doc-html-1", fileName: args.fileName };
    },
  };

  // HTML page import
  const htmlResult = await importExternalResource({
    accessScope: { userId: "alice", workspaceId: "ws-1" },
    fetchImpl: async () => ({
      buffer: Buffer.from("<html><title>Guide</title><body><p>Hello world</p></body></html>"),
      contentDisposition: "",
      contentType: "text/html; charset=utf-8",
      finalUrl: "https://example.com/guide",
      status: 200,
    }),
    ragService,
    request: { provider: "url", sourceUrl: "https://example.com/guide", title: "Guide" },
    tempDirectory: tempDir,
  });
  assert.equal(htmlResult.status, "imported");
  assert.equal(htmlResult.docId, "doc-html-1");
  assert.equal(pageCalls.length, 1);
  assert.equal(pageCalls[0].source.sourceType, "external_url");
  assert.match(pageCalls[0].pages[0].pageContent, /Hello world/);

  // PDF import
  const pdfResult = await importExternalResource({
    accessScope: { userId: "alice", workspaceId: "ws-1" },
    fetchImpl: async () => ({
      buffer: Buffer.from("%PDF-1.4 fake pdf bytes"),
      contentDisposition: 'attachment; filename="handbook.pdf"',
      contentType: "application/pdf",
      finalUrl: "https://example.com/handbook.pdf",
      status: 200,
    }),
    ragService,
    request: { provider: "url", sourceUrl: "https://example.com/handbook.pdf", title: "Handbook" },
    tempDirectory: tempDir,
  });
  assert.equal(pdfResult.status, "imported");
  assert.equal(pdfResult.docId, "doc-pdf-1");
  assert.equal(docCalls.length, 1);
  assert.equal(docCalls[0].fileName, "handbook.pdf");

  // Unsupported binary content type
  await assert.rejects(
    () =>
      importExternalResource({
        accessScope: { userId: "alice", workspaceId: "ws-1" },
        fetchImpl: async () => ({
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
          contentDisposition: "",
          contentType: "image/png",
          finalUrl: "https://example.com/pic.png",
          status: 200,
        }),
        ragService,
        request: { provider: "url", sourceUrl: "https://example.com/pic.png", title: "Pic" },
        tempDirectory: tempDir,
      }),
    { code: "EXTERNAL_IMPORT_UNSUPPORTED_TYPE", status: 415 }
  );

  // Async ingest reports queued honestly
  const queuedResult = await importExternalResource({
    accessScope: { userId: "alice", workspaceId: "ws-1" },
    fetchImpl: async () => ({
      buffer: Buffer.from("Plain text content"),
      contentDisposition: "",
      contentType: "text/plain",
      finalUrl: "https://example.com/notes.txt",
      status: 200,
    }),
    ragService: {
      ...ragService,
      ingestDocumentPages: async () => ({ jobId: "job-99", status: "queued" }),
    },
    request: { provider: "url", sourceUrl: "https://example.com/notes.txt", title: "Notes" },
    tempDirectory: tempDir,
  });
  assert.equal(queuedResult.queued, true);
  assert.equal(queuedResult.ingestJobId, "job-99");
  assert.equal(queuedResult.status, "queued");
});

test("external_import capability refuses unconfigured service and private URLs instead of faking success", async () => {
  const registry = createDefaultCapabilityRegistry({});

  await assert.rejects(
    () =>
      executeApproved(registry, CAPABILITY_IDS.externalImport, {
        accessScope: { userId: "alice", workspaceId: "ws-1" },
        input: { provider: "url", sourceUrl: "https://example.com/policy.pdf", title: "Policy" },
      }),
    { code: "EXTERNAL_IMPORT_UNAVAILABLE", status: 503 }
  );

  await assert.rejects(
    () =>
      executeApproved(registry, CAPABILITY_IDS.externalImport, {
        accessScope: { userId: "alice", workspaceId: "ws-1" },
        input: { provider: "url", sourceUrl: "http://127.0.0.1:5001/secret", title: "Local" },
      }),
    { code: "EXTERNAL_URL_IP_BLOCKED", status: 400 }
  );
});
