import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { message } from "antd";
import { vi } from "vitest";

let mockStreamChatAnswer;

vi.mock("react-speech-recognition", () => ({
  __esModule: true,
  default: {
    startListening: vi.fn(),
    stopListening: vi.fn(),
  },
  useSpeechRecognition: () => ({
    browserSupportsSpeechRecognition: speech.supported,
    transcript: speech.transcript,
    listening: false,
    resetTranscript: () => {
      speech.transcript = "";
    },
  }),
}));

const { speak, speech, speechConstructCount } = vi.hoisted(() => ({
  // As speak-tts without listeners: the promise of a spoken text never settles.
  speak: vi.fn(() => new Promise(() => {})),
  // What the microphone heard and whether the browser can listen; a test sets them.
  speech: { supported: false, transcript: "" },
  speechConstructCount: { value: 0 },
}));

vi.mock("speak-tts", () => {
  function MockSpeech() {
    speechConstructCount.value += 1;
    this.init = vi.fn().mockResolvedValue(undefined);
    this.speak = speak;
    this.cancel = vi.fn();
  }
  return { default: MockSpeech };
});

vi.mock("../archiveApi", () => ({
  streamChatAnswer: (...args) => mockStreamChatAnswer(...args),
}));

const { default: ChatComponent } = await import("./ChatComponent");
const { createTranslator } = await import("../archiveI18n");

describe("ChatComponent", () => {
  let handleResp;
  let setIsLoading;

  beforeEach(() => {
    handleResp = vi.fn();
    setIsLoading = vi.fn();
    speak.mockClear();
    speech.supported = false;
    speech.transcript = "";
    mockStreamChatAnswer = vi.fn().mockResolvedValue({
      agentAnswer: "Answer",
      ragAnswer: "Document answer",
      ragSources: [],
    });
  });

  const chat = (overrides = {}) => (
    <ChatComponent
      docIds={["doc-1"]}
      docLabel="1 document"
      sessionId="session-1"
      handleResp={handleResp}
      isLoading={false}
      setIsLoading={setIsLoading}
      {...overrides}
    />
  );
  const renderChat = (overrides) => render(chat(overrides));

  test("shows progress and verified drafts while running, then hands over the final answer", async () => {
    let emit;
    let resolveRequest;

    mockStreamChatAnswer = vi.fn(({ onEvent }) => {
      emit = onEvent;
      return new Promise((resolve) => {
        resolveRequest = resolve;
      });
    });

    const { rerender } = renderChat({ t: createTranslator("en") });

    const input = screen.getByRole("searchbox");
    await userEvent.type(input, "What is the renewal term?");
    await userEvent.keyboard("{Enter}");

    await act(async () => {
      emit({ event: "trace_step", data: { step: { label: "Document RAG", type: "document_rag" } } });
      emit({ event: "answer_draft", data: { draft: { index: 0, text: "Renews every 12 months. [Source 1]" } } });
    });

    rerender(chat({ t: createTranslator("zh") }));
    expect(screen.getByText("进行中：文档 RAG")).toBeInTheDocument();
    rerender(chat({ t: createTranslator("en") }));
    expect(screen.getByText("Working: Document RAG")).toBeInTheDocument();
    expect(screen.getByText("Renews every 12 months. [Source 1]")).toBeInTheDocument();
    // Drafts are labelled as provisional.
    expect(screen.getByText(/final answer may still change/)).toBeInTheDocument();

    // A retried model call starts the answer over.
    await act(async () => {
      emit({ event: "answer_draft_reset", data: {} });
    });
    expect(screen.queryByText("Renews every 12 months. [Source 1]")).not.toBeInTheDocument();

    await act(async () => {
      resolveRequest({ agentAnswer: "Final answer", ragAnswer: "Final", ragSources: [] });
    });

    await waitFor(() =>
      expect(handleResp).toHaveBeenCalledWith(
        "What is the renewal term?",
        expect.objectContaining({ agentAnswer: "Final answer" })
      )
    );
    // The final answer replaces the live panel.
    expect(screen.queryByTestId("live-answer")).not.toBeInTheDocument();
  });

  test("asks the server even when the workspace has no documents", async () => {
    renderChat({ docIds: [] });

    await userEvent.type(screen.getByRole("searchbox"), "What is indexed?");
    await userEvent.keyboard("{Enter}");

    expect(mockStreamChatAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ docIds: [], question: "What is indexed?" })
    );
    await waitFor(() =>
      expect(handleResp).toHaveBeenCalledWith(
        "What is indexed?",
        expect.objectContaining({ agentAnswer: "Answer" })
      )
    );
  });

  test("a new session cancels the old stream and discards its drafts and answer", async () => {
    const request = Promise.withResolvers();
    mockStreamChatAnswer.mockReturnValueOnce(request.promise);
    const { rerender } = renderChat();
    await userEvent.type(screen.getByRole("searchbox"), "First{enter}");
    const { signal, onEvent } = mockStreamChatAnswer.mock.calls[0][0];
    const emit = () => onEvent({ event: "answer_draft", data: { draft: { text: "Stale draft" } } });
    act(emit);
    expect(screen.getByText("Stale draft")).toBeInTheDocument();

    rerender(
      <ChatComponent
        sessionId="session-2"
        handleResp={handleResp}
        setIsLoading={setIsLoading}
      />
    );
    expect(signal.aborted).toBe(true);
    expect(setIsLoading).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("live-answer")).not.toBeInTheDocument();
    setIsLoading.mockClear();
    await act(async () => {
      emit();
      request.resolve({ agentAnswer: "Stale" });
    });
    expect(screen.queryByTestId("live-answer")).not.toBeInTheDocument();
    expect(handleResp).not.toHaveBeenCalled();
    expect(setIsLoading).not.toHaveBeenCalled();
  });

  // The app hands the Home box and the workbench box one request.
  const askOnHomeWithSharedRequest = async () => {
    const request = Promise.withResolvers();
    mockStreamChatAnswer.mockReturnValueOnce(request.promise);
    const props = { chatRequestRef: { current: null }, showQuickActions: true };
    const view = renderChat(props);
    await userEvent.type(screen.getByRole("textbox"), "Asked on Home{enter}");

    return { ...view, props, request, signal: mockStreamChatAnswer.mock.calls[0][0].signal };
  };

  test("leaves a shared request running when the box unmounts, so its answer still lands", async () => {
    const { props, request, signal, unmount } = await askOnHomeWithSharedRequest();

    // Opening the workbench removes the Home box.
    unmount();
    expect(signal.aborted).toBe(false);
    await act(async () => {
      request.resolve({ agentAnswer: "Late answer" });
    });
    expect(handleResp).toHaveBeenCalledWith("Asked on Home", { agentAnswer: "Late answer" });
    expect(props.chatRequestRef.current).toBeNull();
    expect(setIsLoading).toHaveBeenLastCalledWith(false);
  });

  test("still cancels a shared request when the box is reset (Home New)", async () => {
    const { props, request, rerender, signal } = await askOnHomeWithSharedRequest();

    rerender(chat({ ...props, sessionId: "session-2" }));
    expect(signal.aborted).toBe(true);
    expect(props.chatRequestRef.current).toBeNull();
    await act(async () => {
      request.resolve({ agentAnswer: "Stale" });
    });
    expect(handleResp).not.toHaveBeenCalled();
  });

  // Voice mode is the box's own: the workbench box that takes over has it off.
  test.each([
    [false, 1],
    [true, 0],
  ])(
    "in voice mode a box reads its answer aloud, unless it was removed meanwhile (removed %j)",
    async (removed, spokenTimes) => {
      speech.supported = true;
      const request = Promise.withResolvers();
      mockStreamChatAnswer.mockReturnValueOnce(request.promise);
      const { unmount } = renderChat({ chatRequestRef: { current: null }, showQuickActions: true });
      await userEvent.click(screen.getByRole("button", { name: "chat.voiceMode" }));
      await userEvent.type(screen.getByRole("textbox"), "Asked on Home{enter}");

      if (removed) {
        unmount();
      }
      await act(async () => {
        request.resolve({ agentAnswer: "Late answer" });
        // The box waits for the speech engine before it speaks.
        await new Promise((resolve) => setTimeout(resolve));
      });
      expect(handleResp).toHaveBeenCalledWith("Asked on Home", { agentAnswer: "Late answer" });
      expect(speak).toHaveBeenCalledTimes(spokenTimes);
    }
  );

  test("the tools menu holds only the tools that do something", async () => {
    renderChat();
    await userEvent.click(screen.getByRole("button", { name: "chat.composerTools" }));
    expect(
      [...document.querySelectorAll(".archive-composer-menu button")].map((tool) => tool.textContent)
    ).toEqual(["chat.attachDocuments", "chat.voiceMode"]);
  });

  test("ignores stream events from a request that has been superseded", async () => {
    const emitters = [];

    mockStreamChatAnswer = vi.fn(({ onEvent }) => {
      emitters.push(onEvent);
      return new Promise(() => {});
    });

    renderChat();

    const input = screen.getByRole("searchbox");
    await userEvent.type(input, "First");
    await userEvent.keyboard("{Enter}");
    await userEvent.clear(input);
    await userEvent.type(input, "Second");
    await userEvent.keyboard("{Enter}");

    await act(async () => {
      emitters[0]({ event: "answer_draft", data: { draft: { index: 0, text: "Stale draft" } } });
    });

    expect(screen.queryByText("Stale draft")).not.toBeInTheDocument();
  });

  test("only applies the last response when requests resolve out of order", async () => {
    let resolveFirst;
    let resolveSecond;

    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise((resolve) => {
      resolveSecond = resolve;
    });

    let callCount = 0;

    mockStreamChatAnswer = vi.fn(() => {
      callCount += 1;

      if (callCount === 1) {
        return firstPromise;
      }

      return secondPromise;
    });

    renderChat();

    const input = screen.getByRole("searchbox");

    await userEvent.clear(input);
    await userEvent.type(input, "First question");
    await userEvent.keyboard("{Enter}");

    await userEvent.clear(input);
    await userEvent.type(input, "Second question");
    await userEvent.keyboard("{Enter}");

    expect(mockStreamChatAnswer).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({
        agentAnswer: "Second answer",
        ragAnswer: "Second document answer",
        ragSources: [],
      });
    });

    await waitFor(() =>
      expect(handleResp).toHaveBeenCalledWith(
        "Second question",
        expect.objectContaining({ agentAnswer: "Second answer" })
      )
    );

    await act(async () => {
      resolveFirst({
        agentAnswer: "First answer (stale)",
        ragAnswer: "First document answer (stale)",
        ragSources: [],
      });
    });

    expect(handleResp).toHaveBeenCalledTimes(1);
    expect(handleResp).not.toHaveBeenCalledWith(
      "First question",
      expect.objectContaining({ agentAnswer: "First answer (stale)" })
    );
  });

  test("does not show error for deliberately aborted requests", async () => {
    let rejectRequest;

    mockStreamChatAnswer = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectRequest = reject;
        })
    );

    const { unmount } = renderChat();

    const input = screen.getByRole("searchbox");

    await userEvent.clear(input);
    await userEvent.type(input, "Question before unmount");
    await userEvent.keyboard("{Enter}");

    expect(mockStreamChatAnswer).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      const abortError = new DOMException("The operation was aborted.", "AbortError");
      rejectRequest(abortError);
    });

    expect(handleResp).not.toHaveBeenCalled();
  });

  test("clears loading state only for the current request sequence", async () => {
    let resolveFirst;
    let resolveSecond;

    let callCount = 0;

    mockStreamChatAnswer = vi.fn(() => {
      callCount += 1;

      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }

      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    renderChat();

    const input = screen.getByRole("searchbox");

    await userEvent.clear(input);
    await userEvent.type(input, "First");
    await userEvent.keyboard("{Enter}");

    await userEvent.clear(input);
    await userEvent.type(input, "Second");
    await userEvent.keyboard("{Enter}");

    setIsLoading.mockClear();

    await act(async () => {
      resolveFirst({ agentAnswer: "Stale", ragAnswer: "Stale", ragSources: [] });
    });

    const setLoadingCallsAfterStale = setIsLoading.mock.calls.filter(
      ([value]) => value === false
    );
    expect(setLoadingCallsAfterStale).toHaveLength(0);

    await act(async () => {
      resolveSecond({ agentAnswer: "Current", ragAnswer: "Current", ragSources: [] });
    });

    await waitFor(() =>
      expect(setIsLoading).toHaveBeenCalledWith(false)
    );
  });

  test("on Home, Enter sends nothing while an answer is loading", async () => {
    renderChat({ isLoading: true, showQuickActions: true });
    const input = screen.getByRole("textbox");

    await userEvent.type(input, "Second question{enter}");

    expect(mockStreamChatAnswer).not.toHaveBeenCalled();
    // As with the disabled send button, the text stays for after the answer.
    expect(input).toHaveValue("Second question");
  });

  // Safari ends the composition before this keydown and marks it only by
  // keyCode 229, which antd's own guard on the workbench box does not read.
  test.each([
    [{ showQuickActions: true }, { isComposing: true }],
    [{ showQuickActions: true }, { keyCode: 229 }],
    [{}, { keyCode: 229 }],
  ])(
    "Enter that confirms input-method text sends nothing (box %j, keydown %j)",
    async (props, confirming) => {
      renderChat(props);
      const input = screen.getByRole(props.showQuickActions ? "textbox" : "searchbox");

      fireEvent.change(input, { target: { value: "PDF" } });
      fireEvent.keyDown(input, { key: "Enter", ...confirming });
      fireEvent.keyUp(input, { key: "Enter" });
      expect(mockStreamChatAnswer).not.toHaveBeenCalled();
      expect(input).toHaveValue("PDF");

      fireEvent.keyDown(input, { key: "Enter" });
      expect(mockStreamChatAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ question: "PDF" })
      );
      await waitFor(() => expect(handleResp).toHaveBeenCalled());
    }
  );

  test("a spoken question waits in the box for the running answer, like a typed one", async () => {
    speech.transcript = "Spoken question";
    const { rerender } = renderChat({ isLoading: true });
    const input = screen.getByRole("searchbox");
    expect(mockStreamChatAnswer).not.toHaveBeenCalled();
    expect(input).toHaveValue("Spoken question");

    // The end of the answer sends nothing by itself; Enter does.
    rerender(chat({ isLoading: false }));
    expect(mockStreamChatAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockStreamChatAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ question: "Spoken question" })
    );
    await waitFor(() => expect(handleResp).toHaveBeenCalled());
  });

  // Home New, or a removed document: the new session ends the loading too.
  test("a new session drops a question spoken during the answer instead of asking it afterwards", () => {
    speech.transcript = "Spoken question";
    const { rerender } = renderChat({ isLoading: true });

    rerender(chat({ isLoading: false, sessionId: "session-2" }));
    expect(mockStreamChatAnswer).not.toHaveBeenCalled();
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  test("shows a warning when voice mode is toggled in an unsupported browser", async () => {
    const warnSpy = vi.spyOn(message, "warning").mockImplementation(() => {});

    renderChat({ showQuickActions: true });

    const voiceButton = screen.getByRole("button", { name: "chat.voiceMode" });
    expect(voiceButton).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(voiceButton);

    expect(warnSpy).toHaveBeenCalledWith("chat.voiceUnsupported");
    expect(voiceButton).toHaveAttribute("aria-pressed", "false");

    warnSpy.mockRestore();
  });

  test("does not construct speak-tts on mount", () => {
    const before = speechConstructCount.value;
    renderChat();
    expect(speechConstructCount.value).toBe(before);
  });

  test("titles each scope button with its document count, in the app's language", () => {
    const chatScopeOptions = [
      { count: 1, id: "uploaded", label: "Uploaded" },
      { count: 3, id: "all", label: "All" },
    ];
    const { rerender } = renderChat({ chatScopeOptions, t: createTranslator("en") });

    expect(screen.getByTitle("Uploaded: 1 document")).toBeInTheDocument();
    expect(screen.getByTitle("All: 3 documents")).toBeInTheDocument();

    rerender(
      <ChatComponent
        chatScopeOptions={[{ count: 3, id: "all", label: "全部" }]}
        docIds={["doc-1"]}
        handleResp={handleResp}
        setIsLoading={setIsLoading}
        t={createTranslator("zh")}
      />
    );
    expect(screen.getByTitle("全部：3 个文档")).toBeInTheDocument();
  });

  test("Stop ends the running question, whose turn says so even when another box pressed it", async () => {
    let signal;
    mockStreamChatAnswer.mockImplementation((request) => {
      signal = request.signal;
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason))
      );
    });
    const chatRequestRef = { current: null };
    const box = (isLoading) => (
      <ChatComponent
        chatRequestRef={chatRequestRef}
        docIds={["doc-1"]}
        handleResp={handleResp}
        isLoading={isLoading}
        setIsLoading={setIsLoading}
        showQuickActions
        t={createTranslator("zh")}
      />
    );
    const home = render(box(false));

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "违约责任是什么？" } });
    fireEvent.click(screen.getByRole("button", { name: "提问" }));
    // Opening the workbench replaces the box that asked.
    home.unmount();
    render(box(true));
    fireEvent.click(screen.getByRole("button", { name: "停止" }));

    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(setIsLoading).toHaveBeenLastCalledWith(false));
    expect(handleResp).toHaveBeenCalledExactlyOnceWith(
      "违约责任是什么？",
      expect.objectContaining({ agentAnswer: "已停止，没有写出回答。", agentMode: "stopped" })
    );
    expect(chatRequestRef.current).toBeNull();
  });

  test("the second click of a double click on Ask does not stop the question", () => {
    vi.useFakeTimers();

    try {
      let signal;
      mockStreamChatAnswer.mockImplementation((request) => {
        signal = request.signal;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      });
      const chatRequestRef = { current: null };
      const box = (isLoading) => (
        <ChatComponent
          chatRequestRef={chatRequestRef}
          docIds={["doc-1"]}
          handleResp={handleResp}
          isLoading={isLoading}
          setIsLoading={setIsLoading}
          showQuickActions
          t={createTranslator("en")}
        />
      );
      const { rerender } = render(box(false));

      fireEvent.change(screen.getByRole("textbox"), { target: { value: "What is the rent?" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask" }));
      rerender(box(true));
      vi.advanceTimersByTime(120);
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(signal.aborted).toBe(false);

      vi.advanceTimersByTime(1_000);
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an approval that is running has nothing to stop", () => {
    render(
      <ChatComponent
        docIds={["doc-1"]}
        handleResp={handleResp}
        isLoading
        setIsLoading={setIsLoading}
        showQuickActions
        t={createTranslator("en")}
      />
    );

    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ask" })).toBeDisabled();
  });
});
