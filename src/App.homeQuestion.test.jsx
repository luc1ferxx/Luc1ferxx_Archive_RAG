import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axios from "axios";
import { vi } from "vitest";

// The app with its real question boxes (src/App.test.jsx replaces them): a
// question asked on Home while the user moves on. Only the network, the
// speech libraries and the two file panels are replaced.
let mockStreamChatAnswer;

vi.mock("axios", () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));
vi.mock("react-speech-recognition", () => ({
  __esModule: true,
  default: { startListening: vi.fn(), stopListening: vi.fn() },
  useSpeechRecognition: () => ({ transcript: "", listening: false, resetTranscript: vi.fn() }),
}));
vi.mock("./archiveApi", async (importOriginal) => ({
  ...(await importOriginal()),
  streamChatAnswer: (...args) => mockStreamChatAnswer(...args),
}));
vi.mock("./components/PdfUploader", () => ({ default: () => null }));
vi.mock("./components/PdfPreview", () => ({ default: () => null }));

const { default: App } = await import("./App");

const QUESTION = "What is the notice period?";
const ANSWER = { agentAnswer: "Thirty days.", agentTrace: [], ragSources: [] };

const askOnHome = async () => {
  const request = Promise.withResolvers();
  mockStreamChatAnswer = vi.fn(() => request.promise);
  // As src/index.jsx mounts it: in development React then runs every effect
  // twice, which the boxes must survive.
  render(
    <StrictMode>
      <App />
    </StrictMode>
  );
  await userEvent.type(await screen.findByRole("textbox", { name: "Ask" }), `${QUESTION}{enter}`);

  return { request, signal: mockStreamChatAnswer.mock.calls[0][0].signal };
};

beforeEach(() => {
  axios.get.mockImplementation((url) =>
    Promise.resolve({
      data: url.endsWith("/tasks")
        ? { tasks: [] }
        : url.endsWith("/agent-runs/recovery")
          ? { runs: [] }
          : [],
    })
  );
  axios.post.mockResolvedValue({ data: {} });
  axios.delete.mockResolvedValue({ data: {} });
  window.localStorage.clear();
});

test("a question asked on Home is still answered after the workspace is opened mid-answer", async () => {
  const { request, signal } = await askOnHome();

  fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
  expect(signal.aborted).toBe(false);
  await act(async () => {
    request.resolve(ANSWER);
  });

  expect(await screen.findByText(ANSWER.agentAnswer)).toBeInTheDocument();
  expect(screen.getByText(QUESTION)).toBeInTheDocument();
});

// The server remembers a session's last turns for hours and reads a short
// question against them (server/rag/memory.js).
test("a page load asks in a session of its own: the last one's turns are not on screen", async () => {
  await askOnHome();
  const { sessionId } = mockStreamChatAnswer.mock.calls[0][0];

  cleanup();
  await askOnHome();
  expect(mockStreamChatAnswer.mock.calls[0][0].sessionId).toEqual(expect.any(String));
  expect(mockStreamChatAnswer.mock.calls[0][0].sessionId).not.toBe(sessionId);
});

test("Home New cancels the answer on its way", async () => {
  const { request, signal } = await askOnHome();

  fireEvent.click(screen.getByRole("button", { name: "New" }));
  expect(signal.aborted).toBe(true);
  await act(async () => {
    request.resolve(ANSWER);
  });

  // The late answer neither shows nor opens the workbench by itself.
  expect(screen.getByRole("main", { name: "Archive RAG home" })).toBeInTheDocument();
  expect(screen.queryByText(ANSWER.agentAnswer)).not.toBeInTheDocument();

  // The server still finishes and remembers it, so the next question is asked
  // in a new session.
  await userEvent.type(screen.getByRole("textbox", { name: "Ask" }), "And for renewal?{enter}");
  const [canceled, next] = mockStreamChatAnswer.mock.calls.map(([call]) => call);
  expect(next.question).toBe("And for renewal?");
  expect(next.sessionId).not.toBe(canceled.sessionId);
});

test("reloading with saved conversation turns restores the chat and sessionId", async () => {
  const { request } = await askOnHome();
  const { sessionId } = mockStreamChatAnswer.mock.calls[0][0];
  await act(async () => {
    request.resolve(ANSWER);
  });
  expect(await screen.findByText(ANSWER.agentAnswer)).toBeInTheDocument();

  cleanup();
  render(<App />);
  expect(await screen.findByText(ANSWER.agentAnswer)).toBeInTheDocument();
  expect(screen.getByText(QUESTION)).toBeInTheDocument();

  await userEvent.type(screen.getByRole("searchbox"), "Follow up?{enter}");
  expect(mockStreamChatAnswer.mock.calls[1][0].sessionId).toBe(sessionId);
});
