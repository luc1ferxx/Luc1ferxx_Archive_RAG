import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  fetchSafeExternalResource,
  isDisallowedIpAddress,
  resolveSafeTarget,
  validateExternalUrl,
} from "../rag/safe-url-fetch.js";

const createFakeResponse = ({ body = "", headers = {}, statusCode = 200 }) => {
  const response = new EventEmitter();
  response.statusCode = statusCode;
  response.headers = headers;
  response.resume = () => {};
  response.destroy = () => {};
  setImmediate(() => {
    if (body) {
      response.emit("data", Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
    response.emit("end");
  });
  return response;
};

test("isDisallowedIpAddress blocks loopback, private, metadata, and mapped IPv6 addresses", () => {
  for (const blocked of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.5.4",
    "192.168.1.1",
    "224.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "64:ff9b::10.0.0.1",
  ]) {
    assert.equal(isDisallowedIpAddress(blocked), true, `expected blocked: ${blocked}`);
  }

  for (const allowed of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isDisallowedIpAddress(allowed), false, `expected allowed: ${allowed}`);
  }
});

test("validateExternalUrl rejects non-http protocols, credentials, localhost, and private IPs", () => {
  assert.throws(() => validateExternalUrl(""), { status: 400 });
  assert.throws(() => validateExternalUrl("file:///etc/passwd"), { status: 400 });
  assert.throws(() => validateExternalUrl("ftp://example.com/a.pdf"), { status: 400 });
  assert.throws(() => validateExternalUrl("https://user:pass@example.com/a.pdf"), { status: 400 });
  assert.throws(() => validateExternalUrl("http://localhost:5001/health"), { status: 400 });
  assert.throws(() => validateExternalUrl("http://service.internal/secret"), { status: 400 });
  assert.throws(() => validateExternalUrl("http://127.0.0.1/a.pdf"), { status: 400 });
  assert.throws(() => validateExternalUrl("http://169.254.169.254/latest/meta-data/"), { status: 400 });

  assert.equal(validateExternalUrl("https://example.com/paper.pdf").hostname, "example.com");
});

test("resolveSafeTarget rejects DNS responses containing any private IP", async () => {
  await assert.rejects(
    () =>
      resolveSafeTarget("https://rebind.example/doc.pdf", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
    { code: "EXTERNAL_URL_IP_BLOCKED", status: 400 }
  );

  const safe = await resolveSafeTarget("https://example.com/doc.pdf", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(safe.address, "93.184.216.34");
  assert.equal(safe.family, 4);
});

test("fetchSafeExternalResource pins resolved IPs, validates redirects, and enforces byte limit", async () => {
  const seenTargets = [];
  const lookup = async (hostname) => {
    if (hostname === "internal.example") {
      return [{ address: "10.0.0.5", family: 4 }];
    }
    return [{ address: "93.184.216.34", family: 4 }];
  };

  // Redirect to private IP must be blocked before issuing the second request.
  await assert.rejects(
    () =>
      fetchSafeExternalResource("https://public.example/start", {
        lookup,
        requestImpl: async ({ address, url }) => {
          seenTargets.push({ address, host: url.hostname });
          return createFakeResponse({
            headers: { location: "https://internal.example/secret" },
            statusCode: 302,
          });
        },
      }),
    { code: "EXTERNAL_URL_IP_BLOCKED", status: 400 }
  );
  assert.equal(seenTargets.length, 1);
  assert.equal(seenTargets[0].address, "93.184.216.34");

  // Streaming body exceeding maxBytes must fail with 413.
  await assert.rejects(
    () =>
      fetchSafeExternalResource("https://public.example/large", {
        lookup,
        maxBytes: 10,
        requestImpl: async () =>
          createFakeResponse({
            body: "0123456789abcdef",
            headers: { "content-type": "text/plain" },
            statusCode: 200,
          }),
      }),
    { code: "EXTERNAL_URL_TOO_LARGE", status: 413 }
  );

  // Too many redirects must fail with 502.
  await assert.rejects(
    () =>
      fetchSafeExternalResource("https://public.example/loop", {
        lookup,
        maxRedirects: 2,
        requestImpl: async () =>
          createFakeResponse({
            headers: { location: "https://public.example/loop" },
            statusCode: 302,
          }),
      }),
    { code: "EXTERNAL_URL_TOO_MANY_REDIRECTS", status: 502 }
  );
});
