import {
  getChatFallbackModel,
  getChatModel,
  getPlannerModel,
  getEmbeddingModel,
} from "../../config.js";
import {
  MODEL_CAPABILITIES,
  MODEL_PROVIDER_SPEC_VERSION,
  MODEL_PROVIDER_TYPE,
  MODEL_ROUTE_IDS,
} from "../schema.js";

export const OPENAI_MODEL_PROVIDER_ID = "openai";
export const OPENAI_CHAT_MODEL_ID = "openai.chat";
const OPENAI_PLANNER_MODEL_ID = "openai.planner";
export const OPENAI_CHAT_FALLBACK_MODEL_ID = "openai.chat.fallback";
export const OPENAI_EMBEDDING_MODEL_ID = "openai.embedding";

const CHAT_ROUTE_CAPABILITIES = [
  MODEL_CAPABILITIES.chat,
  MODEL_CAPABILITIES.intentPlanner,
  MODEL_CAPABILITIES.executionPlanner,
];

// The fallback chat model shares the primary's capabilities and policy tags, so
// a workspace policy that blocks the primary blocks its fallback as well.
const createChatModelSpec = ({ id, label, modelName }) => ({
  capabilities: CHAT_ROUTE_CAPABILITIES,
  contextWindowTokens: null,
  id,
  label,
  latency: {
    tier: "remote",
    timeoutMs: 120000,
  },
  modelName,
  policy: {
    allowExternalCall: true,
    dataRetention: "provider_default",
    workspacePolicyTags: ["remote_llm", "chat", "planner"],
  },
  pricing: {
    currency: "USD",
    inputPerMillionTokens: null,
    outputPerMillionTokens: null,
  },
  version: MODEL_PROVIDER_SPEC_VERSION,
});

export const createOpenAIModelProviderSpec = ({
  chatModel = getChatModel(),
  plannerModel = getPlannerModel(),
  chatFallbackModel = getChatFallbackModel(),
  embeddingModel = getEmbeddingModel(),
} = {}) => {
  const hasFallback = Boolean(chatFallbackModel) && chatFallbackModel !== chatModel;
  const chatFallbackModelIds = hasFallback ? [OPENAI_CHAT_FALLBACK_MODEL_ID] : [];
  const dedicatedPlanner = plannerModel && plannerModel !== chatModel && plannerModel !== chatFallbackModel;
  const plannerModelId = dedicatedPlanner ? OPENAI_PLANNER_MODEL_ID :
    hasFallback && plannerModel === chatFallbackModel ? OPENAI_CHAT_FALLBACK_MODEL_ID : OPENAI_CHAT_MODEL_ID;
  const plannerFallbacks = chatFallbackModelIds.filter(id => id !== plannerModelId);

  return {
    description:
      "Contract-only OpenAI model provider spec for chat, embeddings, and planner routing.",
    id: OPENAI_MODEL_PROVIDER_ID,
    label: "OpenAI",
    models: [
      createChatModelSpec({
        id: OPENAI_CHAT_MODEL_ID,
        label: "OpenAI chat model",
        modelName: chatModel,
      }),
      ...(dedicatedPlanner ? [{
        ...createChatModelSpec({ id: OPENAI_PLANNER_MODEL_ID, label: "Planning model", modelName: plannerModel }),
        capabilities: [MODEL_CAPABILITIES.intentPlanner, MODEL_CAPABILITIES.executionPlanner],
      }] : []),
      ...(hasFallback
        ? [
            createChatModelSpec({
              id: OPENAI_CHAT_FALLBACK_MODEL_ID,
              label: "OpenAI fallback chat model",
              modelName: chatFallbackModel,
            }),
          ]
        : []),
      {
        capabilities: [MODEL_CAPABILITIES.embedding],
        dimensions: null,
        id: OPENAI_EMBEDDING_MODEL_ID,
        label: "OpenAI embedding model",
        latency: {
          tier: "remote",
          timeoutMs: 120000,
        },
        modelName: embeddingModel,
        policy: {
          allowExternalCall: true,
          dataRetention: "provider_default",
          workspacePolicyTags: ["remote_llm", "embedding"],
        },
        pricing: {
          currency: "USD",
          inputPerMillionTokens: null,
          outputPerMillionTokens: null,
        },
        version: MODEL_PROVIDER_SPEC_VERSION,
      },
    ],
    routes: [
      {
        budgetKey: "chat",
        capability: MODEL_CAPABILITIES.chat,
        fallbackModelIds: chatFallbackModelIds,
        id: MODEL_ROUTE_IDS.chatDefault,
        label: "Default chat model",
        primaryModelId: OPENAI_CHAT_MODEL_ID,
        workspacePolicyTags: ["remote_llm"],
      },
      {
        budgetKey: "embedding",
        capability: MODEL_CAPABILITIES.embedding,
        fallbackModelIds: [],
        id: MODEL_ROUTE_IDS.embeddingDefault,
        label: "Default embedding model",
        primaryModelId: OPENAI_EMBEDDING_MODEL_ID,
        workspacePolicyTags: ["remote_llm"],
      },
      {
        budgetKey: "planner",
        capability: MODEL_CAPABILITIES.intentPlanner,
        fallbackModelIds: plannerFallbacks,
        id: MODEL_ROUTE_IDS.intentPlannerDefault,
        label: "Default intent planner model",
        primaryModelId: plannerModelId,
        workspacePolicyTags: ["remote_llm", "planner"],
      },
      {
        budgetKey: "planner",
        capability: MODEL_CAPABILITIES.executionPlanner,
        fallbackModelIds: plannerFallbacks,
        id: MODEL_ROUTE_IDS.executionPlannerDefault,
        label: "Default execution planner model",
        primaryModelId: plannerModelId,
        workspacePolicyTags: ["remote_llm", "planner"],
      },
    ],
    transport: {
      auth: {
        mode: "secret_ref",
        secretRef: "OPENAI_API_KEY",
      },
      type: "openai",
    },
    type: MODEL_PROVIDER_TYPE,
    version: MODEL_PROVIDER_SPEC_VERSION,
  };
};
