import { act, renderHook } from "@testing-library/react";
import { requestSessionClear } from "../archiveApi";
import { clearStoredChats, readStoredChat, writeStoredChat } from "../archiveSession";
import { useChatSession } from "./useChatSession";

vi.mock("../archiveApi", () => ({ requestSessionClear: vi.fn() }));

test("session changes immediately and a delayed clear cannot overwrite a newer session", async () => {
  const cleanup = Promise.withResolvers();
  requestSessionClear.mockReturnValueOnce(cleanup.promise);
  const { result } = renderHook(() => useChatSession());
  const firstId = result.current.sessionId;
  const stream = new AbortController();
  result.current.chatRequestRef.current = stream;
  const oldLoading = result.current.setIsLoading;
  act(() => oldLoading(true));
  let pending;
  act(() => {
    pending = result.current.rotateSession();
    expect(stream.signal.aborted).toBe(true);
  });
  expect(result.current.isLoading).toBe(false);
  expect(requestSessionClear).toHaveBeenCalledWith(firstId);
  expect(result.current.sessionId).not.toBe(firstId);
  const secondId = result.current.sessionId;
  await act(() => result.current.rotateSession());
  const latestId = result.current.sessionId;
  expect(latestId).not.toBe(secondId);
  act(() => result.current.setIsLoading(true));
  await act(async () => {
    cleanup.resolve();
    await pending;
    oldLoading(false);
  });
  expect(result.current.isLoading).toBe(true);
  expect(result.current.sessionId).toBe(latestId);
});

test("the request ends with the app: a question box leaves it running when it unmounts", () => {
  const { result, unmount } = renderHook(() => useChatSession());
  const stream = new AbortController();
  result.current.chatRequestRef.current = stream;

  // A workspace switch unmounts the app.
  unmount();
  expect(stream.signal.aborted).toBe(true);
});

test("a chat of this tab opens at its newest turn, under its own session", () => {
  const conversation = ["1", "2"].map((question) => ({ answer: { agentAnswer: "Yes." }, question }));
  writeStoredChat("w1:alice", { conversation, sessionId: "session-1" });
  const seen = [];
  const { result } = renderHook(() => {
    const session = useChatSession("w1:alice");
    seen.push(session.activeTurnIndex);
    return session;
  });

  // Already in the first render: the chat scrolls to it as it opens.
  expect(seen[0]).toBe(1);
  expect(result.current.conversation).toEqual(conversation);
  expect(result.current.sessionId).toBe("session-1");
});

test("after signing out, an answer that still arrives is not stored", () => {
  const { rerender, result } = renderHook(({ owner }) => useChatSession(owner), { initialProps: { owner: "w1:alice" } });
  act(() => result.current.addConversationTurn("1", { agentAnswer: "Yes." }));
  expect(readStoredChat("w1:alice").conversation).toHaveLength(1);

  clearStoredChats();
  rerender({ owner: null });
  act(() => result.current.addConversationTurn("2", { agentAnswer: "No." }));
  expect(readStoredChat("w1:alice")).toBeNull();
});
