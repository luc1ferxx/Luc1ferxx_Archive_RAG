import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Input, message } from "antd";
import {
  AudioOutlined,
  AppstoreOutlined,
  DownOutlined,
  PaperClipOutlined,
  SendOutlined,
  SoundOutlined,
  StopOutlined,
} from "@ant-design/icons";
import SpeechRecognition, {
  useSpeechRecognition,
} from "react-speech-recognition";
import { streamChatAnswer } from "../archiveApi";
import { translateServerText } from "../serverText";
import { formatStepLabel } from "./workbenchFormatters";

const { Search } = Input;

const defaultT = (key, values = {}) =>
  Object.entries(values).reduce(
    (result, [valueKey, value]) => result.split(`{${valueKey}}`).join(String(value)),
    key
  );

// Why a request was aborted: its own code then writes the turn that says so,
// also when the box that sent it is gone (Home, once the workbench opened).
const STOPPED = "stopped";
const DOUBLE_CLICK_MS = 500;

// Enter that only confirms input-method text. Safari ends the composition
// before this keydown and marks it by keyCode 229 alone.
const confirmsComposition = (event) =>
  Boolean(event?.nativeEvent?.isComposing) || event?.keyCode === 229;

const ChatComponent = (props) => {
  const {
    chatRequestRef,
    docIds = [],
    docLabel,
    chatScopeMode = "uploaded",
    chatScopeOptions = [],
    draftQuestion = "",
    sessionId,
    handleResp,
    inputId,
    isLoading,
    onAttach,
    onChatScopeModeChange,
    onDraftQuestionConsumed,
    setIsLoading,
    showQuickActions = false,
    locale = "en",
    t = defaultT,
  } = props;
  const [searchValue, setSearchValue] = useState("");
  const [isChatModeOn, setIsChatModeOn] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isScopeOpen, setIsScopeOpen] = useState(false);
  const [isToolsOpen, setIsToolsOpen] = useState(false);
  // What the running request has streamed so far: the latest agent step and the
  // answer sentences that already passed verification. Cleared when the final
  // answer arrives, which replaces the drafts.
  const [liveProgress, setLiveProgress] = useState(null);
  const localRequestRef = useRef(null);
  const abortControllerRef = chatRequestRef ?? localRequestRef;
  const sentAtRef = useRef(0);
  const isUnmountingRef = useRef(false);
  const speechRef = useRef(null);
  const initPromiseRef = useRef(null);
  const sourceControlRef = useRef(null);
  const hasDocuments = docIds.length > 0;

  // Hook must be called unconditionally; dynamic import("speak-tts") is intercepted by the test mock
  const { transcript, listening, resetTranscript, browserSupportsSpeechRecognition } =
    useSpeechRecognition();

  const ensureSpeech = useCallback(async (loc) => {
    if (speechRef.current?.locale === loc) {
      return speechRef.current.instance;
    }

    if (initPromiseRef.current) {
      await initPromiseRef.current;
      if (speechRef.current?.locale === loc) {
        return speechRef.current.instance;
      }
    }

    if (speechRef.current) {
      speechRef.current.instance.cancel();
      speechRef.current = null;
    }

    const promise = (async () => {
      try {
        const { default: Speech } = await import("speak-tts");
        const instance = new Speech();
        const baseOptions = {
          volume: 1,
          lang: loc === "zh" ? "zh-CN" : "en-US",
          rate: 1,
          pitch: 1,
          splitSentences: false,
        };
        const speechOptions =
          loc === "zh"
            ? baseOptions
            : { voice: "Google US English", ...baseOptions };

        try {
          await instance.init(speechOptions);
        } catch (error) {
          try {
            await instance.init(baseOptions);
          } catch (fallbackError) {
            console.warn(
              "Speech synthesis is unavailable:",
              fallbackError ?? error
            );
            initPromiseRef.current = null;
            return null;
          }
        }

        speechRef.current = { instance, locale: loc };
        initPromiseRef.current = null;
        return instance;
      } catch (error) {
        initPromiseRef.current = null;
        console.warn("Speech synthesis is unavailable:", error);
        return null;
      }
    })();

    initPromiseRef.current = promise;
    return promise;
  }, []);

  const userStartConvo = useCallback(() => {
    if (!hasDocuments) {
      return;
    }

    SpeechRecognition.startListening();
    setIsRecording(true);
    resetTranscript();
  }, [hasDocuments, resetTranscript]);

  const talk = useCallback(
    async (whatToSay) => {
      const instance = await ensureSpeech(locale);
      if (!instance) {
        return;
      }

      instance
        .speak({
          text: whatToSay,
          queue: false,
        })
        .then(() => {
          userStartConvo();
        })
        .catch((error) => {
          console.error("An error occurred during speech:", error);
        });
    },
    [ensureSpeech, locale, userStartConvo]
  );

  const onSearch = useCallback(
    async (question) => {
      const trimmedQuestion = question.trim();

      if (!trimmedQuestion) {
        return;
      }

      setSearchValue("");

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      sentAtRef.current = Date.now();
      const isStopped = () => controller.signal.reason === STOPPED;
      const isCurrent = () =>
        abortControllerRef.current === controller && (!controller.signal.aborted || isStopped());

      setIsLoading(true);
      setLiveProgress(null);

      const onStreamEvent = ({ event, data }) => {
        if (!isCurrent()) {
          return;
        }

        if (event === "trace_step") {
          setLiveProgress((current) => ({
            drafts: current?.drafts ?? [],
            step: data?.step ?? null,
          }));
        } else if (event === "answer_draft" && data?.draft?.text) {
          setLiveProgress((current) => ({
            drafts: [...(current?.drafts ?? []), data.draft.text],
            step: current?.step ?? null,
          }));
        } else if (event === "answer_draft_reset") {
          setLiveProgress((current) => ({ drafts: [], step: current?.step ?? null }));
        }
      };

      try {
        const data = await streamChatAnswer({
          docIds,
          question: trimmedQuestion,
          sessionId,
          signal: controller.signal,
          onEvent: onStreamEvent,
        });

        if (!isCurrent()) {
          return;
        }

        handleResp(trimmedQuestion, data);

        // A removed box hands its answer over, but no longer reads it aloud.
        if (isChatModeOn && !isUnmountingRef.current) {
          talk(data?.agentAnswer ?? data?.ragAnswer);
        }
      } catch (error) {
        if (!isCurrent()) {
          return;
        }

        if (isStopped()) {
          handleResp(trimmedQuestion, {
            agentAnswer: t("chat.stopped"),
            agentMode: "stopped",
            agentRunStatus: "canceled",
            agentTrace: [],
            mcpAnswer: "",
            ragAnswer: t("chat.stopped"),
            ragGapPlan: null,
            ragSources: [],
          });
          return;
        }

        if (error?.name === "AbortError" || error?.code === "ERR_CANCELED") {
          return;
        }

        console.error("Error fetching chat response:", error);

        const backendMessage =
          translateServerText(error.response?.data?.error, t) ?? t("chat.errorRequest");

        handleResp(trimmedQuestion, {
          ragAnswer: t("chat.errorRagUnavailable", {
            message: backendMessage,
          }),
          ragSources: [],
          ragGapPlan: null,
          agentAnswer: t("chat.errorAgentUnavailable", {
            message: backendMessage,
          }),
          agentTrace: [],
          mcpAnswer: t("chat.errorWebUnavailable", {
            message: backendMessage,
          }),
        });
      } finally {
        if (isCurrent()) {
          abortControllerRef.current = null;
          setIsLoading(false);
          setLiveProgress(null);
        }
      }
    },
    [
      abortControllerRef,
      docIds,
      handleResp,
      isChatModeOn,
      sessionId,
      setIsLoading,
      talk,
      t,
    ]
  );

  useEffect(() => {
    if (!draftQuestion) {
      return;
    }

    setSearchValue(draftQuestion);
    onDraftQuestionConsumed?.();
  }, [draftQuestion, onDraftQuestionConsumed]);

  // Declared before the reset effect: React runs the layout cleanups of a box
  // it removes in this order, so the reset cleanup can tell a removal from a
  // reset. Set back on setup, because development runs every effect twice.
  useLayoutEffect(() => {
    isUnmountingRef.current = false;
    return () => {
      isUnmountingRef.current = true;
    };
  }, []);

  useLayoutEffect(() => {
    setLiveProgress(null);
    setSearchValue("");
    setIsScopeOpen(false);
    setIsToolsOpen(false);
    return () => {
      // Opening the workbench removes the Home box mid-answer: the request it
      // shares goes on and its answer still lands (useChatSession ends it with
      // the app). A reset cancels as before.
      // shortcut: the live steps stay with the removed box and the workbench
      // shows only its loading state, keep liveProgress in useChatSession when
      // they are wanted there.
      if (chatRequestRef && isUnmountingRef.current) {
        return;
      }

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
        setIsLoading(false);
      }
    };
  }, [abortControllerRef, chatRequestRef, sessionId, setIsLoading]);

  useEffect(() => {
    if (!isScopeOpen) {
      return undefined;
    }

    const closeScopeMenu = (event) => {
      if (!sourceControlRef.current?.contains(event.target)) {
        setIsScopeOpen(false);
      }
    };

    document.addEventListener("pointerdown", closeScopeMenu);

    return () => {
      document.removeEventListener("pointerdown", closeScopeMenu);
    };
  }, [isScopeOpen]);

  useEffect(() => {
    return () => {
      speechRef.current?.instance.cancel();
    };
  }, []);

  useEffect(() => {
    if (!listening && transcript) {
      const spokenQuestion = transcript.trim();
      resetTranscript();
      setIsRecording(false);

      if (spokenQuestion && isLoading) {
        // Like typed text it waits in the box for the running answer: sent
        // later by itself, it would outlive a reset and open the next session.
        setSearchValue(spokenQuestion);
      } else if (spokenQuestion) {
        void onSearch(spokenQuestion);
      }
    }
  }, [isLoading, listening, onSearch, resetTranscript, transcript]);

  useEffect(() => {
    if (!hasDocuments) {
      setIsChatModeOn(false);
      setIsRecording(false);
      SpeechRecognition.stopListening();
      resetTranscript();
    }
  }, [hasDocuments, resetTranscript]);

  const chatModeClickHandler = () => {
    if (!hasDocuments) {
      message.warning(t("chat.noDocumentsForVoice"));
      return;
    }

    if (!isChatModeOn && !browserSupportsSpeechRecognition) {
      message.warning(t("chat.voiceUnsupported"));
      return;
    }

    if (!isChatModeOn) {
      ensureSpeech(locale);
    } else {
      speechRef.current?.instance.cancel();
    }

    setIsChatModeOn((prev) => !prev);
    setIsRecording(false);
    SpeechRecognition.stopListening();
    resetTranscript();
  };

  const recordingClickHandler = () => {
    if (!hasDocuments) {
      message.warning(t("chat.noDocumentsForRecording"));
      return;
    }

    if (isRecording) {
      setIsRecording(false);
      SpeechRecognition.stopListening();
      resetTranscript();
    } else {
      if (!browserSupportsSpeechRecognition) {
        message.warning(t("chat.voiceUnsupported"));
        return;
      }
      setIsRecording(true);
      SpeechRecognition.startListening();
    }
  };

  const handleScopeClick = (option) => {
    if (option.count <= 0) {
      message.info(t("chat.scopeEmpty", { label: option.label }));
      return;
    }

    onChatScopeModeChange?.(option.id);
    setIsScopeOpen(false);
  };

  const transcriptLabel = isChatModeOn
    ? isRecording
      ? transcript || t("chat.listeningForQuestion")
      : t("chat.voicePrompt")
    : hasDocuments
      ? t("chat.workingWith", { label: docLabel })
      : t("chat.agentEmptyWorkspace");
  const activeScopeOption =
    chatScopeOptions.find((option) => option.id === chatScopeMode) ??
    chatScopeOptions[0];
  const sourcesMenuId = `${inputId ?? "archive-agent-search"}-sources-menu`;
  // An approval or a retry loads too, but has no request here to stop.
  const canStop = isLoading && Boolean(abortControllerRef.current);
  // On Home, Stop takes the place of Ask: the second click of a double click is not meant for it.
  const onStop = () => {
    if (Date.now() - sentAtRef.current > DOUBLE_CLICK_MS) {
      abortControllerRef.current?.abort(STOPPED);
    }
  };

  return (
    <div className="archive-composer-border">
      {liveProgress ? (
        <div className="archive-live-answer" aria-live="polite" data-testid="live-answer">
          {liveProgress.step ? (
            <div className="archive-live-answer-step">
              {t("chat.liveStep", { step: formatStepLabel(liveProgress.step, t) })}
            </div>
          ) : null}
          {liveProgress.drafts.length > 0 ? (
            <>
              <p className="archive-live-answer-note">{t("chat.liveDraftNote")}</p>
              <ul className="archive-live-answer-drafts">
                {liveProgress.drafts.map((draft, index) => (
                  <li key={`${index}-${draft}`}>{draft}</li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
      <div className={`archive-composer-bar ${isLoading ? "is-running" : ""}`}>
        <div className="archive-composer-controls">
          {showQuickActions ? (
            <Input
              id={inputId}
              className="archive-search"
              aria-label={t("chat.ask")}
              placeholder={
                hasDocuments
                  ? t("chat.placeholderWithDocuments")
                  : t("chat.placeholderWithoutDocuments")
              }
              size="large"
              value={searchValue}
              onChange={(event) => setSearchValue(event.target.value)}
              onPressEnter={(event) => {
                // Like the send button, Enter waits for the running answer.
                if (!isLoading && !confirmsComposition(event)) {
                  void onSearch(event.currentTarget.value);
                }
              }}
            />
          ) : (
            <Search
              id={inputId}
              className="archive-search"
              placeholder={
                hasDocuments
                  ? t("chat.placeholderWithDocuments")
                  : t("chat.placeholderWithoutDocuments")
              }
              enterButton={
                <span aria-label={t("chat.ask")} className="archive-send-icon">
                  <SendOutlined />
                </span>
              }
              size="large"
              onSearch={(value, event) => {
                // antd skips Enter while loading or composing, but misses
                // Safari's keyCode 229.
                if (!confirmsComposition(event)) {
                  void onSearch(value);
                }
              }}
              loading={isLoading}
              value={searchValue}
              onChange={(event) => setSearchValue(event.target.value)}
            />
          )}

          <div className="archive-composer-toolbar">
            <div className="archive-composer-context">
              {showQuickActions ? (
                <button
                  type="button"
                  className="archive-composer-quick-action"
                  onClick={() => onAttach?.()}
                >
                  <PaperClipOutlined aria-hidden="true" />
                  {t("chat.attachDocuments")}
                </button>
              ) : null}

              {showQuickActions ? (
                <button
                  type="button"
                  className="archive-composer-quick-action"
                  aria-expanded={isToolsOpen}
                  onClick={() => setIsToolsOpen((isOpen) => !isOpen)}
                >
                  <AppstoreOutlined aria-hidden="true" />
                  {t("chat.tools")}
                </button>
              ) : null}

              <div className="archive-composer-transcript">{transcriptLabel}</div>

              {chatScopeOptions.length > 0 ? (
                showQuickActions ? (
                  <div
                    className="archive-sources-control"
                    ref={sourceControlRef}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setIsScopeOpen(false);
                      }
                    }}
                  >
                    <button
                      type="button"
                      className="archive-sources-trigger"
                      aria-controls={sourcesMenuId}
                      aria-expanded={isScopeOpen}
                      aria-haspopup="listbox"
                      onClick={() => setIsScopeOpen((isOpen) => !isOpen)}
                    >
                      <span>{t("chat.sources")}</span>
                      <small>
                        {`· ${activeScopeOption?.label ?? ""} ${
                          activeScopeOption?.count ?? 0
                        }`}
                      </small>
                      <DownOutlined aria-hidden="true" />
                    </button>

                    {isScopeOpen ? (
                      <div
                        id={sourcesMenuId}
                        className="archive-sources-menu"
                        role="listbox"
                        aria-label={t("chat.scope")}
                      >
                        {chatScopeOptions.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            role="option"
                            aria-selected={chatScopeMode === option.id}
                            className={chatScopeMode === option.id ? "is-active" : ""}
                            onClick={() => handleScopeClick(option)}
                          >
                            <span>{option.label}</span>
                            <small>{option.count}</small>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="archive-scope-segmented" aria-label={t("chat.scope")}>
                    {chatScopeOptions.map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={chatScopeMode === option.id}
                        className={chatScopeMode === option.id ? "is-active" : ""}
                        onClick={() => handleScopeClick(option)}
                        title={t("chat.scopeOptionTitle", {
                          count: option.count,
                          label: option.label,
                        })}
                      >
                        <span>{option.label}</span>
                        <small>{option.count}</small>
                      </button>
                    ))}
                  </div>
                )
              ) : null}
            </div>

            {showQuickActions ? (
              <div className="archive-composer-end-actions">
                <button
                  type="button"
                  className="archive-composer-voice-trigger"
                  aria-pressed={isChatModeOn}
                  aria-label={t("chat.voiceMode")}
                  onClick={chatModeClickHandler}
                >
                  <AudioOutlined aria-hidden="true" />
                </button>
                {canStop ? (
                  <button
                    type="button"
                    className="archive-composer-submit"
                    aria-label={t("chat.stop")}
                    onClick={onStop}
                  >
                    <StopOutlined aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="archive-composer-submit"
                    aria-label={t("chat.ask")}
                    disabled={isLoading || !searchValue.trim()}
                    onClick={() => void onSearch(searchValue)}
                  >
                    <SendOutlined aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <>
                {canStop ? (
                  <button
                    type="button"
                    className="archive-composer-tools-trigger"
                    style={{ marginLeft: "auto" }}
                    onClick={onStop}
                  >
                    <StopOutlined aria-hidden="true" />
                    {t("chat.stop")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="archive-composer-tools-trigger"
                  aria-expanded={isToolsOpen}
                  aria-label={t("chat.composerTools")}
                  onClick={() => setIsToolsOpen((isOpen) => !isOpen)}
                >
                  <AppstoreOutlined />
                  {t("chat.tools")}
                </button>
              </>
            )}
          </div>

          {isToolsOpen ? (
            <div className="archive-composer-menu">
              <button type="button" onClick={() => onAttach?.()}>
                <PaperClipOutlined aria-hidden="true" />
                {t("chat.attachDocuments")}
              </button>
              <button type="button" onClick={chatModeClickHandler}>
                <SoundOutlined aria-hidden="true" />
                {isChatModeOn ? t("chat.voiceOn") : t("chat.voiceMode")}
              </button>
              {isChatModeOn ? (
                <button
                  type="button"
                  className={isRecording ? "is-recording" : ""}
                  onClick={recordingClickHandler}
                >
                  <AudioOutlined aria-hidden="true" />
                  {isRecording ? t("chat.listening") : t("chat.record")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default React.memo(ChatComponent);
