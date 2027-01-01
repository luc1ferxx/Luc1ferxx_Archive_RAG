import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { brotliCompressSync, gzipSync } from "node:zlib";

import {
  fetchSafeExternalResource,
  isDisallowedIpAddress,
  resolveSafeTarget,
  validateExternalUrl,
} from "../rag/safe-url-fetch.js";

const PUBLIC = { address: "93.184.216.34", family: 4 };
const respond = ({ body = [], headers = {}, statusCode = 200 }) =>
  Object.assign(Readable.from(body.map((part) => Buffer.from(part))), { headers, statusCode });

test("addresses of this machine, its network and its cloud are refused, in every notation", () => {
  for (const blocked of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "168.63.129.16", "169.254.169.254", "172.16.5.4", "172.31.255.255", "192.168.1.1",
    "192.88.99.1", "198.19.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::127.0.0.1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "::ffff:0:127.0.0.1", "5f00::1", "[::1]", "fe80::1%en0",
    "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "100::1", "2001::1", "2001:db8::1", "2002:7f00:1::",
    "3fff::1", "fc00::1", "fd12::1", "fe80::1", "fec0::1", "ff02::1",
    "", "localhost", "1.2.3", undefined,
  ]) {
    assert.equal(isDisallowedIpAddress(blocked), true, `expected blocked: ${blocked}`);
  }

  for (const allowed of [
    "1.1.1.1", "8.8.8.8", PUBLIC.address, "172.32.0.1", "::ffff:8.8.8.8", "64:ff9b::808:808",
    "2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888",
  ]) {
    assert.equal(isDisallowedIpAddress(allowed), false, `expected allowed: ${allowed}`);
  }
});

test("only a public http(s) address without credentials is accepted", () => {
  for (const refused of [
    "", "report.pdf", "file:///etc/passwd", "ftp://example.com/a.pdf", "https://user:pass@example.com/a.pdf",
    "http://localhost:5001/health", "http://LOCALHOST./", "http://app.localhost/", "http://service.internal/secret",
    "http://127.0.0.1/a.pdf", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/",
  ]) {
    assert.throws(() => validateExternalUrl(refused), { expose: true, status: 400 }, refused);
  }

  assert.equal(validateExternalUrl("https://example.com/paper.pdf").hostname, "example.com");
});

test("a host with one private address among its records is refused", async () => {
  const lookup = async () => [PUBLIC, { address: "127.0.0.1", family: 4 }];
  await assert.rejects(resolveSafeTarget("https://rebind.example/", { lookup }), { code: "EXTERNAL_URL_IP_BLOCKED" });
  await assert.rejects(
    resolveSafeTarget("https://nowhere.example/", { lookup: async () => Promise.reject(new Error("ENOTFOUND")) }),
    { code: "EXTERNAL_URL_DNS_FAILED", status: 502 }
  );
});

test("the download connects to the checked address and checks every redirect again", async () => {
  const seen = [];
  const lookup = async (hostname) => (hostname === "internal.example" ? [{ address: "10.0.0.5", family: 4 }] : [PUBLIC]);
  const fetchFrom = (pages, options) =>
    fetchSafeExternalResource("https://public.example/start", {
      lookup,
      request: async ({ address, url }) => {
        seen.push([address, url.toString()]);
        return respond(pages[url.pathname]);
      },
      ...options,
    });

  const redirect = (location) => ({ headers: { location }, statusCode: 302 });
  const file = { body: ["Hello ", "world"], headers: { "content-type": "text/plain" } };

  const result = await fetchFrom({ "/file": file, "/start": redirect("/file") });
  assert.deepEqual({ ...result, buffer: result.buffer.toString() }, {
    buffer: "Hello world",
    contentDisposition: "",
    contentType: "text/plain",
    finalUrl: "https://public.example/file",
  });
  assert.deepEqual(seen.splice(0), [
    [PUBLIC.address, "https://public.example/start"],
    [PUBLIC.address, "https://public.example/file"],
  ]);

  // UTF-8 as Node hands header bytes over.
  const asSent = (text) => Buffer.from(text).toString("latin1");
  const named = { ...file, headers: { "content-disposition": asSent('attachment; filename="合同.txt"') } };
  const { contentDisposition, finalUrl } = await fetchFrom({ "/%E5%90%88%E5%90%8C": named, "/start": redirect(asSent("/合同")) });
  assert.deepEqual([contentDisposition, finalUrl], ['attachment; filename="合同.txt"', "https://public.example/%E5%90%88%E5%90%8C"]);
  seen.splice(0);

  await assert.rejects(fetchFrom({ "/start": redirect("https://internal.example/secret") }), { code: "EXTERNAL_URL_IP_BLOCKED" });
  assert.equal(seen.splice(0).length, 1);
  await assert.rejects(fetchFrom({ "/start": redirect("/start") }), { code: "EXTERNAL_URL_TOO_MANY_REDIRECTS" });
  await assert.rejects(fetchFrom({ "/start": { statusCode: 404 } }), { code: "EXTERNAL_URL_HTTP_ERROR", status: 502 });

  // Neither a declared nor a real size over the limit is read to its end.
  await assert.rejects(fetchFrom({ "/start": file }, { maxBytes: 10 }), { code: "EXTERNAL_URL_TOO_LARGE", status: 413 });
  await assert.rejects(
    fetchFrom({ "/start": { headers: { "content-length": "11" } } }, { maxBytes: 10 }),
    { code: "EXTERNAL_URL_TOO_LARGE" }
  );
});

test("a body that comes compressed is unpacked, within the same size limit", async () => {
  const run = (encoding, body, maxBytes) =>
    fetchSafeExternalResource("https://public.example/", {
      lookup: async () => [PUBLIC],
      maxBytes,
      request: async () => respond({ body: [body], headers: { "content-encoding": encoding } }),
    });

  assert.equal((await run("gzip", gzipSync("25 days"))).buffer.toString(), "25 days");
  assert.equal((await run("BR", brotliCompressSync("25 days"))).buffer.toString(), "25 days");
  await assert.rejects(run("gzip", gzipSync(Buffer.alloc(1_000_000)), 10_000), { code: "EXTERNAL_URL_TOO_LARGE" });
  await assert.rejects(run("gzip", "no gzip"), { code: "EXTERNAL_URL_UNREACHABLE" });
  await assert.rejects(run("zstd", "x"), { code: "EXTERNAL_URL_ENCODING_UNSUPPORTED" });
});

test("an answer that never becomes a file ends the download", async (t) => {
  const server = http.createServer();
  server.on("connection", (socket) => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { get } = http;
  const seen = [];
  t.mock.method(http, "get", (url, options, callback) => {
    seen.push(options.agent);
    return get(url, { ...options, lookup: (_host, _options, done) => done(null, [{ address: "127.0.0.1", family: 4 }]) }, callback);
  });

  await assert.rejects(
    fetchSafeExternalResource(`http://public.example:${server.address().port}/`, { lookup: async () => [PUBLIC], timeoutMs: 5_000 }),
    { code: "EXTERNAL_URL_UNREACHABLE", status: 502 }
  );
  // The shared agent may be told by the environment to use a proxy, which looks the host up again.
  assert.deepEqual(seen, [false]);
});

test("a download has one time limit, and a failed connection is told as one", async () => {
  const run = (request, timeoutMs) =>
    fetchSafeExternalResource("https://public.example/", { lookup: async () => [PUBLIC], request, timeoutMs });
  const hang = ({ signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

  // Half a page: the limit ends a body without a length as its last byte would.
  const cutOff = async () => Object.assign(Readable.from((async function* () { yield Buffer.from("Half"); await sleep(20); })()), { headers: {}, statusCode: 200 });

  await assert.rejects(run(hang, 5), { code: "EXTERNAL_URL_TIMEOUT", expose: true, status: 504 });
  await assert.rejects(run(cutOff, 5), { code: "EXTERNAL_URL_TIMEOUT", status: 504 });
  await assert.rejects(run(async () => Promise.reject(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))), {
    code: "EXTERNAL_URL_UNREACHABLE",
    message: "The address could not be reached (ECONNREFUSED).",
  });
});
