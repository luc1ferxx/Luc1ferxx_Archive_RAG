import test from "node:test";
import assert from "node:assert/strict";
import {
  REPLAN_ADAPTER_IDS,
  deterministicReplanAdapter,
  replanAdapter,
} from "../rag/agent-replan-adapter.js";
import { buildReplanContext } from "../rag/agent-replanner.js";
import {
  configureOpenAIProvider,
  resetOpenAIProvider,
} from "../rag/openai.js";

// The model half of a replan. It is allowed to read a redacted context and
// return JSON; it is not allowed to decide whether that JSON takes effect, so
// these tests only cover the prompt it renders and the parse it performs.
// Everything about whether a patch is legal lives in agent-replanner.test.mjs.

const withProvider = async (completeText, callback) => {
  configureOpenAIProvider({ completeText });

  try {
    return await callback();
  } finally {
    resetOpenAIProvider();
  }
};

// Built the way createReplanResult builds it, so these tests cannot pass on a
// context shape production never produces.
const createReplanContext = (overrides = {}) =>
  buildReplanContext({
    authorizedDocIds: ["doc-1"],
    graph: {
      nodes: [{ dependsOn: [], nodeId: "compare", skillId: "compare_documents" }],
      revision: 0,
    },
    nodeRuns: [
      {
        citationCount: 0,
        nodeId: "compare",
        skillId: "compare_documents",
        status: "succeeded",
      },
    ],
    question: "Compare the two contracts.",
    selectedSkills: [{ id: "compare_documents", label: "Compare documents" }],
    trigger: "insufficient_evidence",
    ...overrides,
  });

test("the replan adapter parses a fenced JSON patch", async () => {
  const patch = await withProvider(
    async () =>
      [
        "```json",
        JSON.stringify({
          addNodes: [
            {
              dependsOn: ["compare"],
              nodeId: "timeline",
              skillId: "extract_timeline",
            },
          ],
        }),
        "```",
      ].join("\n"),
    () => replanAdapter.createPatch(createReplanContext())
  );

  assert.deepEqual(
    patch.addNodes.map((node) => node.nodeId),
    ["timeline"]
  );
});

test("the replan adapter recovers JSON a model wrapped in prose", async () => {
  const patch = await withProvider(
    async () =>
      'Here is the revision:\n{"addNodes":[{"nodeId":"risk","skillId":"risk_review"}]}\nHope that helps.',
    () => replanAdapter.createPatch(createReplanContext())
  );

  assert.deepEqual(
    patch.addNodes.map((node) => node.skillId),
    ["risk_review"]
  );
});

test("the replan adapter raises rather than inventing a patch from unusable output", async () => {
  await assert.rejects(
    () =>
      withProvider(async () => "I could not do that.", () =>
        replanAdapter.createPatch(createReplanContext())
      ),
    /not valid JSON/i
  );
});

/**
 * By the time a replan happens the model has seen node outcomes, which makes
 * this the last and most tempting place for an injected instruction to ask who
 * it is acting as. It gets the same redacted view the initial planner did:
 * buildReplanContext names every key it emits, so identity and executable
 * handles do not reach the prompt even when the runtime's own inputs carry them.
 */
test("the replan prompt carries the redacted context and no identity", async () => {
  let renderedPrompt = "";

  await withProvider(
    async (prompt) => {
      renderedPrompt = prompt;

      return JSON.stringify({ addNodes: [] });
    },
    () =>
      replanAdapter.createPatch(
        createReplanContext({
          accessScope: {
            authenticated: true,
            userId: "alice",
            workspaceId: "workspace-a",
          },
          selectedSkills: [
            {
              execute: () => {
                throw new Error("A planner must never hold this.");
              },
              id: "compare_documents",
              label: "Compare documents",
            },
          ],
        })
      )
  );

  assert.ok(renderedPrompt.includes("insufficient_evidence"));
  assert.ok(renderedPrompt.includes("compare_documents"));
  assert.ok(!renderedPrompt.includes("alice"));
  assert.ok(!renderedPrompt.includes("workspace-a"));
  assert.ok(!renderedPrompt.includes("accessScope\":"));
  assert.ok(!renderedPrompt.includes("execute"));
});

test("an evidence pause uses a separate patch prompt and charges only retained and newly added calls", async () => {
  const prompts = [];
  const observation = {
    pendingNodeIds: ["next"], nodeId: "compare", remainingCustomSkillCalls: 2, missingDocIds: ["doc-1", "outside"],
  };
  await withProvider(async prompt => {
    prompts.push(prompt);
    return JSON.stringify({ addNodes: [], removeNodeIds: [] });
  }, async () => {
    await replanAdapter.createPatch(createReplanContext({ observation }));
    await replanAdapter.createPatch(createReplanContext());
  });
  const [paused, settled] = prompts;
  assert.match(paused, /pending nodes have NOT run/);
  assert.match(paused, /Removed nodes cost zero/);
  assert.match(paused, /"priorFindings":\{"source":"node","nodeId":"fresh","output":"text"\}/);
  assert.doesNotMatch(paused, /outside|already run and did not satisfy/);
  assert.deepEqual(JSON.parse(paused.split("\nInput:\n").at(-1)).observation,
    { ...observation, missingDocIds: ["doc-1"] });
  assert.doesNotMatch(settled, /pending nodes have NOT run/);
});

const repairOption = { choice: "retry_read", skills: ["compare_documents", "risk_review"], calls: 2 };
const afterComparison = (run) => createReplanContext({
  nodeRuns: [{ nodeId: "compare", ...run }],
  observation: { nodeId: "compare", pendingNodeIds: ["next"], missingDocIds: ["doc-1"], remainingCustomSkillCalls: 2 },
});
// An empty read, and a comparison refused although it had excerpts.
const withoutAnswer = [0, 8].map((citationCount) => afterComparison({ citationCount, result: { abstained: true } }));

test("a first step without an answer and with an offered option requests a bounded choice and rejects extra patch fields", async () => {
  for (const context of withoutAnswer) {
    const run = reply => withProvider(async prompt => {
      assert.match(prompt, /Choose exactly one action/);
      assert.doesNotMatch(prompt, /inputBindings|capabilities/);
      return JSON.stringify(reply);
    }, () => replanAdapter.createPatch({ ...context, repairOption }));
    for (const choice of ["decline", "retry_read"]) assert.deepEqual(await run({ choice }), { choice });
    await assert.rejects(run({ choice: "retry_read", addNodes: [] }), /exactly one/);
    await assert.rejects(run({ choice: "other" }), /exactly one/);
  }
});

test("the rules do a first step without an answer again, ask no model and know no other repair", async () => {
  const decide = deterministicReplanAdapter.createPatch;
  const none = { addNodes: [] };

  await withProvider(async () => assert.fail("a model was asked"), async () => {
    for (const context of withoutAnswer) {
      assert.deepEqual(await decide({ ...context, repairOption }), { choice: "retry_read" });
      // The plan or the budget does not allow it.
      assert.deepEqual(await decide(context), none);
    }

    // It answered from one of the documents.
    assert.deepEqual(await decide({ ...afterComparison({ citationCount: 1, result: {} }), repairOption }), none);
    // Every step has run.
    assert.deepEqual(await decide(createReplanContext()), none);
  });
});

test("the replan adapters are identifiable in a trace", () => {
  assert.equal(replanAdapter.id, REPLAN_ADAPTER_IDS.llm);
  assert.equal(deterministicReplanAdapter.id, REPLAN_ADAPTER_IDS.deterministic);
});
