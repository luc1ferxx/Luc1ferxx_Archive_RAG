import http from "node:http";

// The deterministic OpenAI-compatible model of the tenant-isolation demo
// (`npm run demo:fake-model`, the demo-model service of compose.demo.yml, and
// test/tenant-isolation-hardened.e2e.test.mjs). POST /v1/embeddings answers
// hashed term vectors of a fixed width (hashEmbedding), and POST
// /v1/chat/completions answers the evidence sentence that shares the most words
// with the question, cited as [Source k] (buildFakeChatAnswer). The load bench
// (evaluation/run-api-load-bench.mjs) and several end-to-end suites serve the
// same two functions from fake servers of their own. No key is checked and
// nothing leaves the process; it says nothing about answer quality, only that
// the tenant boundaries hold around a working retrieval and answer path.

export const DEMO_FAKE_MODEL_DEFAULT_PORT = 5199;
export const DEMO_FAKE_MODEL_DIMENSIONS = 64;

// FNV-1a, so a token always lands in the same bucket.
const hashToken = (token) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
};

/**
 * Deterministic hashed term-frequency embedding, L2-normalized: shared words
 * give related texts a positive cosine, so retrieval is meaningful without a
 * model. Plumbing only; it says nothing about embedding quality.
 */
export const hashEmbedding = (text, dimensions) => {
  const vector = new Array(dimensions).fill(0);
  const tokens = String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  for (const token of tokens) {
    const hash = hashToken(token);
    vector[hash % dimensions] += hash & 0x80000000 ? -1 : 1;
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));

  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }

  return vector.map((value) => value / norm);
};

const messageText = (message) =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.map((part) => part?.text ?? "").join("\n")
      : "";

const QUESTION_STOPWORDS = new Set([
  "a", "an", "and", "are", "does", "do", "for", "how", "in", "is", "it", "of", "on", "the", "to", "what",
  "when", "where", "which", "who",
]);

const wordsOf = (text) => String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The evidence blocks of an answer prompt, in source order. A block runs from
 * its "Evidence:" line to the next "Source N" header, the prompt's closing
 * "Grounded Answer:" / "Write the answer" line, or the end; blank lines inside
 * it are the chunker's paragraph breaks, not its end.
 */
const readPromptSources = (prompt) => {
  const sources = [];
  const pattern =
    /(?:^|\n)Source (\d+)\n(?:[^\n]*\n)*?Evidence:\n([\s\S]*?)(?=\n\s*\nSource \d+\n|\n\s*\n(?:Grounded Answer:|Write the answer)|$)/g;

  for (const match of prompt.matchAll(pattern)) {
    sources.push({ evidence: match[2].replace(/\s+/g, " ").trim(), label: Number(match[1]) });
  }

  return sources;
};

/**
 * The fake model's reply: the evidence sentence that shares the most content
 * words with the question (the "User Question:" block of the answer prompt),
 * cited as [Source k] of the source it came from; ties go to the lower source
 * and the earlier sentence. Heading-like sentences ("... handbook, section
 * 1.", "... operating manual, part 2.") only win when nothing else matches,
 * and without a question the first other sentence of Source 1 is the answer.
 * So the answer is a short grounded sentence the claim check accepts, and it
 * names the page's fact even when that page was not retrieved first. Without
 * any Source block (planner prompts and the like) it returns a fixed
 * sentence, or "{}" when the request asked for JSON.
 */
export const buildFakeChatAnswer = ({ messages = [], response_format: responseFormat } = {}) => {
  const prompt = messages.map(messageText).join("\n\n");
  const sources = readPromptSources(prompt);

  if (sources.length > 0) {
    const question = prompt.match(/(?:^|\n)(?:User )?Question:[ \t]*\n?([^\n]+)/)?.[1] ?? "";
    const questionWords = new Set(wordsOf(question).filter((word) => !QUESTION_STOPWORDS.has(word)));
    const isHeading = (sentence) => /(?:handbook, section|operating manual, part) \d+\.$/i.test(sentence);
    let best = null;

    for (const source of sources) {
      const sentences = (source.evidence.match(/[^.!?]+[.!?]/g) ?? [source.evidence]).map((sentence) => sentence.trim());

      for (const sentence of sentences) {
        if (!sentence) continue;
        const words = new Set(wordsOf(sentence));
        const overlap = [...questionWords].filter((word) => words.has(word)).length;
        const score = overlap * 2 + (isHeading(sentence) ? 0 : 1);
        if (!best || score > best.score) best = { label: source.label, score, sentence };
      }
    }

    return `${best.sentence.slice(0, 400)} [Source ${best.label}]`;
  }

  if (responseFormat && responseFormat.type && responseFormat.type !== "text") {
    return "{}";
  }

  return "The provided documents do not contain enough information to answer.";
};

const readBody = async (req) => {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
};

/**
 * Starts the fake model on host:port (port 0 picks a free one) and resolves
 * to { server, url, requests, setChatDelayMs } once it listens; `url` is the
 * base the server's OPENAI_BASE_URL takes (ending in /v1), `requests` counts
 * calls per endpoint, and a chat delay (chatDelayMs, or setChatDelayMs later)
 * holds every chat completion that long, so concurrent requests overlap (the
 * per-tenant concurrency cap, TENANT_MAX_CONCURRENT_RUNS).
 */
export const startDemoFakeModel = async ({
  chatDelayMs = 0,
  dimensions = DEMO_FAKE_MODEL_DIMENSIONS,
  host = "127.0.0.1",
  port = DEMO_FAKE_MODEL_DEFAULT_PORT,
} = {}) => {
  const requests = { chat: 0, embeddings: 0 };
  let delayMs = Math.max(0, Number(chatDelayMs) || 0);
  const server = http.createServer(async (req, res) => {
    let payload = {};

    try {
      payload = JSON.parse((await readBody(req)) || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "The body must be JSON." } }));
      return;
    }

    if (String(req.url).endsWith("/embeddings")) {
      res.writeHead(200, { "content-type": "application/json" });
      const inputs = Array.isArray(payload.input) ? payload.input : [payload.input ?? ""];

      requests.embeddings += 1;
      res.end(
        JSON.stringify({
          data: inputs.map((input, index) => ({
            embedding: hashEmbedding(input, dimensions),
            index,
            object: "embedding",
          })),
          model: payload.model,
          object: "list",
          usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
        })
      );
      return;
    }

    requests.chat += 1;

    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    // POST /chat/stream asks for an OpenAI-style stream (the answer drafts of
    // rag/answer-drafts.js): the same answer, a few words per chunk, then the
    // usage chunk and [DONE].
    if (payload.stream === true) {
      const words = buildFakeChatAnswer(payload).match(/\S+\s*/gu) ?? [];
      const chunk = (fields) =>
        `data: ${JSON.stringify({ choices: [], model: payload.model, object: "chat.completion.chunk", ...fields })}\n\n`;

      res.writeHead(200, { "content-type": "text/event-stream" });

      for (let index = 0; index < words.length; index += 4) {
        res.write(
          chunk({ choices: [{ delta: { content: words.slice(index, index + 4).join("") }, finish_reason: null, index: 0 }] })
        );
      }

      res.write(chunk({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }] }));
      res.write(chunk({ usage: { completion_tokens: 20, prompt_tokens: 400, total_tokens: 420 } }));
      res.end("data: [DONE]\n\n");
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          { finish_reason: "stop", index: 0, message: { content: buildFakeChatAnswer(payload), role: "assistant" } },
        ],
        model: payload.model,
        object: "chat.completion",
        usage: { completion_tokens: 20, prompt_tokens: 400, total_tokens: 420 },
      })
    );
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;

  return {
    requests,
    server,
    setChatDelayMs: (ms) => {
      delayMs = Math.max(0, Number(ms) || 0);
    },
    url: `http://${urlHost}:${address.port}/v1`,
  };
};
