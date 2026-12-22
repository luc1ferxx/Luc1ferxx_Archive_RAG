import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// What `node server.js` listens on. API auth is off by default, so a server
// bound to every interface lets any machine on the same network list and
// delete documents and approve agent steps. Unless ARCHIVE_RAG_LISTEN_HOST
// names another address (an empty value counts as unset), the monolith and
// every split role bind 127.0.0.1; the image sets 0.0.0.0
// (deployment-contract.test.mjs).
//
// Each case starts the real entry point on port 0 under the standalone
// profile (no database, no model). Where this machine has a non-loopback IPv4
// address, the cases connect to it, as another machine would; the monolith's
// start-up line also names the address the kernel bound.

const serverDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "listen-host-"));
const emptyEnvironmentFile = path.join(tempRoot, "empty.env");
// Nothing from the developer's shell or server/.env reaches the child.
const INHERITED_VARIABLES = /^(HOME|LANG|LC_ALL|NODE_V8_COVERAGE|PATH|SYSTEMROOT|TEMP|TMP|TMPDIR)$/u;
// Reserved for documentation (RFC 5737): no interface of any machine has it.
const UNASSIGNED_ADDRESS = "192.0.2.1";
const TIMEOUT = { timeout: 60_000 };
const children = new Set();

writeFileSync(emptyEnvironmentFile, "", "utf8");

after(() => {
  for (const child of children) {
    child.kill("SIGKILL");
  }

  rmSync(tempRoot, { force: true, recursive: true });
});

const outsideAddress = Object.values(os.networkInterfaces())
  .flat()
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;

const accepts = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });

    socket.setTimeout(2000, () => socket.destroy(new Error("timeout")));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

// Resolves the first match of `pattern` in what the child prints, or
// { exitCode, output } when it exits before printing it. A child that does
// neither fails its case at TIMEOUT instead of holding the suite.
const startServer = (environment, pattern) => {
  const directory = mkdtempSync(path.join(tempRoot, "server-"));
  const child = spawn(process.execPath, [path.join(serverDirectory, "server.js")], {
    cwd: directory,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => INHERITED_VARIABLES.test(name))),
      DOCCOMPARE_STANDALONE: "1",
      DOTENV_CONFIG_PATH: emptyEnvironmentFile,
      DOTENV_CONFIG_QUIET: "true",
      FEEDBACK_DIRECTORY: path.join(directory, "feedback"),
      PORT: "0",
      RAG_DATA_DIRECTORY: path.join(directory, "rag-data"),
      RAG_OBSERVABILITY_ENABLED: "false",
      RAG_SHARED_STATE: "memory",
      STARTUP_HEALTH_STRICT: "false",
      UPLOADS_DIRECTORY: path.join(directory, "uploads"),
      UPLOAD_SESSION_DIRECTORY: path.join(directory, "upload-sessions"),
      VECTOR_STORE_PROVIDER: "local",
      ...environment,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";

  children.add(child);

  return new Promise((resolve) => {
    const onOutput = (chunk) => {
      output += chunk;

      const match = pattern.exec(output);

      if (match) {
        resolve({ match });
      }
    };

    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.once("exit", (exitCode) => {
      children.delete(child);
      resolve({ exitCode, output });
    });
  });
};

// The whole line, so a chunk that ends inside it is never read as the answer.
const MONOLITH_LISTENING = /server is running on port (\d+)(?:, host (\S+))?[^\n]*\n/u;

for (const { expectedHost, label, open, variable } of [
  { expectedHost: "127.0.0.1", label: "unset", open: false, variable: {} },
  { expectedHost: "127.0.0.1", label: "empty", open: false, variable: { ARCHIVE_RAG_LISTEN_HOST: "" } },
  { expectedHost: "0.0.0.0", label: "0.0.0.0", open: true, variable: { ARCHIVE_RAG_LISTEN_HOST: "0.0.0.0" } },
]) {
  test(`ARCHIVE_RAG_LISTEN_HOST ${label}: the monolith listens on ${expectedHost}`, TIMEOUT, async (t) => {
    const { exitCode, match, output } = await startServer(variable, MONOLITH_LISTENING);

    assert.ok(match, `server.js exited (${exitCode}) before listening:\n${output}`);

    const [, port, host] = match;

    assert.equal((await fetch(`http://127.0.0.1:${port}/livez`)).status, 200);

    if (outsideAddress) {
      assert.equal(await accepts(outsideAddress, port), open, "a connection to this machine's network address");
    } else {
      t.diagnostic("this machine has no non-loopback IPv4 address: only the reported host was checked");
    }

    assert.equal(host, expectedHost, "the address the start-up line reports");
  });
}

const ROLE_ENVIRONMENT = { ARCHIVE_RAG_ROLE: "model-gateway", INTERNAL_SERVICE_KEYS: `k1:${"k".repeat(48)}` };

test("a split role started through server.js listens on 127.0.0.1 by default", TIMEOUT, async (t) => {
  const { exitCode, match, output } = await startServer(ROLE_ENVIRONMENT, /role model-gateway is running on port (\d+), host 127\.0\.0\.1\.\n/u);

  assert.ok(match, `server.js exited (${exitCode}) before listening:\n${output}`);
  assert.equal(await accepts("127.0.0.1", match[1]), true);

  if (!outsideAddress) {
    t.diagnostic("this machine has no non-loopback IPv4 address: the role's default was not checked");
    return;
  }

  assert.equal(await accepts(outsideAddress, match[1]), false, "a connection to this machine's network address");
});

// A role's start-up line names only its port, so the proof that the role is
// handed the variable is an address it cannot bind: the start must fail on it.
test("a split role started through server.js binds the address ARCHIVE_RAG_LISTEN_HOST names", TIMEOUT, async () => {
  const { exitCode, match, output } = await startServer(
    { ...ROLE_ENVIRONMENT, ARCHIVE_RAG_LISTEN_HOST: UNASSIGNED_ADDRESS },
    /is running on port/u
  );

  assert.equal(match, undefined, "the role must not listen anywhere else");
  assert.equal(exitCode, 1);
  assert.match(output, /listen EADDRNOTAVAIL[^\n]* 192\.0\.2\.1/u);
});
