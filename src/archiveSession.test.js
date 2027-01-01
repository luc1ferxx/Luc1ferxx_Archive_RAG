import { afterEach, expect, test, vi } from "vitest";
import { clearStoredChats, readStoredChat, writeStoredChat } from "./archiveSession";

const chat = (...questions) => ({
  conversation: questions.map((question) => ({ answer: { agentAnswer: "Yes." }, question })),
  sessionId: "session-1",
});

afterEach(() => vi.unstubAllGlobals());

test("a chat is read back by its own workspace and user only", () => {
  writeStoredChat("w1:alice", chat("Is it signed?"));

  expect(readStoredChat("w1:alice")).toEqual(chat("Is it signed?"));
  expect(readStoredChat("w1:bob")).toBeNull();
  expect(readStoredChat("w2:alice")).toBeNull();
});

test("an emptied chat is not kept, and signing out removes the chats and nothing else", () => {
  sessionStorage.setItem("other", "stays");
  writeStoredChat("w1:alice", chat("Is it signed?"));
  writeStoredChat("w1:alice", chat());
  expect(sessionStorage).toHaveLength(1);

  writeStoredChat("w1:alice", chat("Is it signed?"));
  writeStoredChat("w2:alice", chat("By whom?"));
  clearStoredChats();
  expect(Object.keys(sessionStorage)).toEqual(["other"]);
});

test("a chat too large for the storage keeps its newest turns", () => {
  const stored = new Map();
  const large = chat("1", "2", "3", "4", "5");
  const limit = JSON.stringify(chat("1", "2")).length;

  vi.stubGlobal("sessionStorage", {
    getItem: (key) => stored.get(key) ?? null,
    removeItem: (key) => stored.delete(key),
    setItem: (key, value) => {
      if (value.length > limit) throw new DOMException("full", "QuotaExceededError");
      stored.set(key, value);
    },
  });
  writeStoredChat("w1:alice", large);

  expect(readStoredChat("w1:alice")).toEqual(chat("4", "5"));
});

test("blocked storage and a damaged entry read as no chat", () => {
  sessionStorage.setItem("archive-rag.chat:w1:alice", "{");
  expect(readStoredChat("w1:alice")).toBeNull();

  vi.stubGlobal("sessionStorage", undefined);
  writeStoredChat("w1:alice", chat("Is it signed?"));
  expect(readStoredChat("w1:alice")).toBeNull();
  expect(clearStoredChats).not.toThrow();
});
