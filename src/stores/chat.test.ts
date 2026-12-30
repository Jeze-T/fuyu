import { beforeEach, describe, expect, it, vi } from "vitest";

import { toUiMessages } from "../lib/chat-state";
import type { AcceptedTurn, ChatSubmitRequest, Conversation, StoredMessage } from "../types";

const api = vi.hoisted(() => ({
  chatSubmit: vi.fn(),
  chatAdmission: vi.fn(),
  chatTaskState: vi.fn(),
  chatCancel: vi.fn(),
  chatApproveTool: vi.fn(),
  getConversation: vi.fn(),
  getConversationMetadata: vi.fn(),
  listConversations: vi.fn(),
  setConversationModel: vi.fn(),
  deleteMessage: vi.fn(),
  deleteConversation: vi.fn(),
  clearAllHistory: vi.fn(),
}));

vi.mock("../services/api", () => ({ api }));
vi.mock("../services/events", () => ({ onChatEvent: () => () => {} }));

import { useChat } from "./chat";
import { useDrafts } from "./drafts";
import { useProviders } from "./providers";

const provider = {
  id: "local", name: "Mock", baseUrl: "http://127.0.0.1/v1", isPreset: false, hasKey: false,
  models: [{ key: "M1", favorite: false }, { key: "M2", favorite: false }],
};

function conversation(id: string, modelKey = "M1"): Conversation {
  return {
    id, modelKey, providerId: provider.id, title: id, systemPrompt: null, roleId: null,
    pinned: false, createdAt: 1, updatedAt: 1, messageCount: 0, summary: "", summaryMessageCount: 0,
  };
}

function stored(id: string, role: StoredMessage["role"], content: string, conversationId = "A"): StoredMessage {
  return {
    id, role, content, conversationId, createdAt: 1, status: "ok", error: null,
    images: [], reasoning: null, providerId: null, modelKey: null, inputTokens: null, outputTokens: null,
  };
}

function accepted(request: ChatSubmitRequest): AcceptedTurn {
  return {
    requestId: request.requestId, conversationId: request.conversationId ?? request.newConversationId!,
    userMessageId: `u-${request.requestId}`, assistantMessageId: `a-${request.requestId}`, targetChanged: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  useChat.setState({ ...useChat.getInitialState(), draftId: crypto.randomUUID(), conversations: [conversation("A"), conversation("B", "M2")] });
  useDrafts.setState(useDrafts.getInitialState());
  useProviders.setState({ state: { providers: [provider], defaultProviderId: provider.id, defaultModelKey: "M1" } });
  api.listConversations.mockResolvedValue([conversation("A"), conversation("B", "M2")]);
  api.getConversation.mockImplementation(async (id: string) => ({ conversation: conversation(id, id === "B" ? "M2" : "M1"), messages: [], hasOlder: false }));
  api.chatSubmit.mockImplementation(async (request: ChatSubmitRequest) => accepted(request));
  api.chatAdmission.mockResolvedValue(null);
  api.chatTaskState.mockResolvedValue("running");
});

describe("chat admission", () => {
  it("keeps input when a model or a loaded conversation is unavailable", async () => {
    useProviders.setState({ state: null });
    expect(await useChat.getState().send("my question")).toBe(false);
    expect(useChat.getState().conversationErrors[useChat.getState().draftId]).toContain("模型");
    useChat.setState({ activeId: "A", loadingMessages: true });
    expect(await useChat.getState().send("my question")).toBe(false);
    expect(api.chatSubmit).not.toHaveBeenCalled();
  });

  it("does not leave an optimistic answer on definitive rejection", async () => {
    api.chatSubmit.mockRejectedValue({ code: "unauthorized", message: "需要 API Key", retryable: false });
    expect(await useChat.getState().send("question")).toBe(false);
    expect(useChat.getState().routes).toEqual({});
    expect(useChat.getState().live).toEqual({});
    expect(useChat.getState().conversationErrors[useChat.getState().draftId]).toContain("API Key");
  });

  it("blocks double submission into A while independently accepting B", async () => {
    const wait = deferred<AcceptedTurn>();
    useChat.setState({ activeId: "A" });
    api.chatSubmit.mockImplementationOnce(() => wait.promise);
    const sending = useChat.getState().send("for A", ["data:image/png;base64,AAAA"], "builtin-translate");
    const requestA = api.chatSubmit.mock.calls[0][0] as ChatSubmitRequest;
    expect(await useChat.getState().send("duplicate")).toBe(false);
    await useChat.getState().selectConversation("B");
    expect(await useChat.getState().send("for B")).toBe(true);
    wait.resolve(accepted(requestA));
    expect(await sending).toBe(true);
    expect(useChat.getState().activeId).toBe("B");
    expect(requestA).toMatchObject({ conversationId: "A", modelKey: "M1", skillId: "builtin-translate" });
    expect(api.chatSubmit.mock.calls[1][0]).toMatchObject({ conversationId: "B", modelKey: "M2", content: "for B" });
    await useChat.getState().cancel();
    expect(api.chatCancel).toHaveBeenCalledWith(api.chatSubmit.mock.calls[1][0].requestId);
    expect(api.chatCancel).not.toHaveBeenCalledWith(requestA.requestId);
  });

  it("preallocates a new conversation, retaining the switched-to conversation on acknowledgement", async () => {
    const wait = deferred<AcceptedTurn>();
    api.chatSubmit.mockImplementationOnce(() => wait.promise);
    const savedDraft = useChat.getState().draftId;
    const sending = useChat.getState().send("first question");
    const request = api.chatSubmit.mock.calls[0][0] as ChatSubmitRequest;
    expect(request.newConversationId).toBe(savedDraft);
    await useChat.getState().selectConversation("B");
    wait.resolve(accepted(request));
    expect(await sending).toBe(true);
    expect(useChat.getState().activeId).toBe("B");
    expect(useChat.getState().draftId).not.toBe(savedDraft);
  });

  it("uses the persisted receipt if the IPC reply disappears", async () => {
    api.chatSubmit.mockRejectedValueOnce("missing reply");
    api.chatAdmission.mockImplementationOnce(async () => accepted(api.chatSubmit.mock.calls[0][0]));
    expect(await useChat.getState().send("first question")).toBe(true);
    expect(api.chatAdmission).toHaveBeenCalledWith(api.chatSubmit.mock.calls[0][0].requestId);
    expect(api.chatSubmit).toHaveBeenCalledTimes(1);
  });

  it("clears a recovered task whose terminal event already passed", async () => {
    api.chatSubmit.mockRejectedValueOnce("missing reply");
    expect(await useChat.getState().send("first question")).toBe(false);
    api.chatTaskState.mockResolvedValueOnce(null);
    expect(await useChat.getState().send("first question")).toBe(true);
    expect(api.chatSubmit.mock.calls[1][0]).toEqual(api.chatSubmit.mock.calls[0][0]);
    expect(useChat.getState().routes).toEqual({});
    expect(useChat.getState().live).toEqual({});
  });

  it("sends a retry or edit by stable message ID without an eager delete", async () => {
    useChat.setState({ activeId: "A", messages: toUiMessages([
      stored("u", "user", "old question"), stored("a", "assistant", "old answer"),
    ]) });
    api.chatSubmit.mockRejectedValue({ code: "invalid_input", message: "模型失效" });
    await useChat.getState().retry("a");
    await useChat.getState().editAndResend("u", "edited");
    expect(api.chatSubmit.mock.calls[0][0]).toMatchObject({ mode: "retry", targetMessageId: "a" });
    expect(api.chatSubmit.mock.calls[1][0]).toMatchObject({ mode: "editAndResend", targetMessageId: "u", content: "edited" });
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(useChat.getState().messages.map(({ id }) => id)).toEqual(["u", "a"]);
  });

  it("accepts an image turn without waiting for generation and retries images on the image path", async () => {
    useChat.setState({ activeId: "A" });
    const imageReply = { ...stored("image", "assistant", ""), generationKind: "image" as const };
    const request = deferred<AcceptedTurn>();
    api.chatSubmit.mockImplementationOnce(() => request.promise);
    const generation = useChat.getState().generateImage("draw a cat");
    const draft = api.chatSubmit.mock.calls[0][0] as ChatSubmitRequest;
    expect(draft).toMatchObject({ mode: "image", content: "draw a cat" });
    expect(useChat.getState().live.A.queued).toBe(true);
    request.resolve(accepted(draft));
    expect(await generation).toBe(true);
    useChat.setState({ messages: toUiMessages([imageReply]), routes: {} });
    await useChat.getState().retry("image");
    expect(api.chatSubmit.mock.calls[1][0]).toMatchObject({ mode: "retryImage", targetMessageId: "image" });
  });

  it("buffers terminal events arriving before IPC acknowledgement and reads the stored reply", async () => {
    useChat.setState({ activeId: "A" });
    const wait = deferred<AcceptedTurn>();
    api.chatSubmit.mockImplementationOnce(() => wait.promise);
    const sending = useChat.getState().send("question");
    const request = api.chatSubmit.mock.calls[0][0] as ChatSubmitRequest;
    const turn = accepted(request);
    useChat.getState().handleEvent({ type: "finish", requestId: request.requestId, reason: "stop", seq: 3 });
    api.getConversation.mockResolvedValueOnce({ conversation: conversation("A"), messages: [stored(turn.assistantMessageId, "assistant", "reply")], hasOlder: false });
    wait.resolve(turn);
    expect(await sending).toBe(true);
    await vi.waitFor(() => expect(useChat.getState().live.A).toBeUndefined());
    expect(useChat.getState().messages[0].content).toBe("reply");
  });
});

describe("history and draft ownership", () => {
  it("recovers a first draft and its image after leaving during a rejected submission", async () => {
    const chat = useChat.getState();
    const id = chat.draftId;
    const drafts = useDrafts.getState();
    drafts.update(id, "text", "original question");
    drafts.update(id, "images", [{ id: "image", url: "data:image/png;base64,AAAA" }]);
    const draft = useDrafts.getState().conversations[id];
    drafts.retainSubmission(id, { draft, content: draft.text, skillId: null });
    const wait = deferred<AcceptedTurn>();
    api.chatSubmit.mockImplementationOnce(() => wait.promise);
    const send = chat.send(draft.text, draft.images.map(({ url }) => url));
    await chat.newConversation();
    const next = useChat.getState().draftId;
    drafts.update(next, "text", "another draft");
    wait.reject({ code: "invalid_input", message: "超出预算" });
    expect(await send).toBe(false);
    expect(useChat.getState().conversationErrors[next]).toBeUndefined();
    expect(useChat.getState().parkedDrafts).toHaveProperty(id);
    chat.restoreDraft(id);
    expect(useChat.getState().draftId).toBe(id);
    expect(useChat.getState().conversationErrors[id]).toContain("超出预算");
    expect(useDrafts.getState().conversations[id]).toEqual(draft);
    expect(useChat.getState().parkedDrafts).toHaveProperty(next);
  });

  it("holds sending while the selected model is being written", async () => {
    useChat.setState({ activeId: "A" });
    const write = deferred<void>();
    api.setConversationModel.mockImplementationOnce(() => write.promise);
    const chat = useChat.getState();
    const selecting = chat.selectModel("local", "M2");
    expect(await chat.send("wrong if sent now")).toBe(false);
    expect(api.chatSubmit).not.toHaveBeenCalled();
    write.resolve();
    await selecting;
    expect(await chat.send("send to new model")).toBe(true);
    expect(api.chatSubmit.mock.calls[0][0].modelKey).toBe("M2");
  });

  it("requires confirmation of the original request before changing its model", async () => {
    useChat.setState({ activeId: "A" });
    const chat = useChat.getState();
    const pending = deferred<AcceptedTurn>();
    api.chatSubmit.mockImplementationOnce(() => pending.promise);
    api.chatAdmission.mockRejectedValueOnce("receipt unavailable");
    const sending = chat.send("question");
    await chat.selectModel("local", "M2");
    expect(api.setConversationModel).not.toHaveBeenCalled();
    pending.reject("transport failed");
    expect(await sending).toBe(false);
    await chat.selectModel("local", "M2");
    expect(api.setConversationModel).not.toHaveBeenCalled();
    expect(useChat.getState().conversationErrors.A).toContain("尚待确认");
    expect(await chat.send("question")).toBe(true);
    expect(api.chatSubmit.mock.calls[1][0]).toEqual(api.chatSubmit.mock.calls[0][0]);
    await chat.selectModel("local", "M2");
    expect(api.setConversationModel).toHaveBeenCalledWith("A", "local", "M2");
  });

  it("resolves the retained request even after its provider is removed", async () => {
    useChat.setState({ activeId: "A" });
    const chat = useChat.getState();
    api.chatSubmit.mockRejectedValueOnce("transport failed");
    expect(await chat.send("question")).toBe(false);
    useProviders.setState({ state: { providers: [], defaultProviderId: null, defaultModelKey: null } });
    api.chatSubmit.mockRejectedValueOnce({ code: "busy", message: "会话正在受理" });
    expect(await chat.send("question")).toBe(false);
    expect(chat.admissionTarget("A")?.modelKey).toBe("M1");
    api.chatSubmit.mockRejectedValueOnce({ code: "invalid_input", message: "服务商已经删除" });
    expect(await chat.send("question")).toBe(false);
    expect(chat.admissionTarget("A")).toBeNull();
    expect(api.chatSubmit.mock.calls.map(([request]) => request.requestId)).toEqual([
      api.chatSubmit.mock.calls[0][0].requestId,
      api.chatSubmit.mock.calls[0][0].requestId,
      api.chatSubmit.mock.calls[0][0].requestId,
    ]);
  });

  it("shows a stored image after reopening during a superseded terminal reload", async () => {
    useChat.setState({ activeId: "A" });
    const chat = useChat.getState();
    await chat.generateImage("picture");
    const turn = accepted(api.chatSubmit.mock.calls[0][0]);
    const delayed = deferred<unknown>();
    api.getConversation.mockImplementationOnce(() => delayed.promise);
    chat.handleEvent({ type: "finish", requestId: turn.requestId, reason: "stop", seq: 3 });
    const done = { conversation: conversation("A"), hasOlder: false, messages: [{
      ...stored(turn.assistantMessageId, "assistant", "image"),
      generationKind: "image" as const, images: ["data:image/png;base64,AAAA"],
    }] };
    api.getConversation.mockResolvedValue(done);
    await chat.selectConversation("A");
    delayed.resolve(done);
    await vi.waitFor(() => expect(useChat.getState().live.A).toBeUndefined());
    expect(useChat.getState().messages[0].images).toHaveLength(1);
  });

  it.each([false, true])("settles references when deleting a conversation with unknown admission, accepted=%s", async (acceptedByDatabase) => {
    useChat.setState({ activeId: "A" });
    const drafts = useDrafts.getState();
    drafts.update("A", "text", "question");
    drafts.addReference({ captureId: "quote", text: "selection reference" });
    drafts.reserveReferences("A");
    drafts.retainSubmission("A", { draft: useDrafts.getState().conversations.A, content: "question", skillId: null });
    api.chatSubmit.mockRejectedValueOnce("lost acknowledgement");
    api.chatAdmission.mockRejectedValueOnce("follow-up IPC failed");
    expect(await useChat.getState().send("question")).toBe(false);
    const [{ requestId }] = api.chatSubmit.mock.calls[0];
    api.deleteConversation.mockResolvedValueOnce(acceptedByDatabase ? [requestId] : []);
    await useChat.getState().deleteConversation("A");
    expect(api.deleteConversation).toHaveBeenCalledWith("A", [requestId]);
    expect(useDrafts.getState().submissions.A).toBeUndefined();
    expect(useDrafts.getState().reserveReferences("B").length).toBe(acceptedByDatabase ? 0 : 1);
  });

  it("consumes recovered references before a delayed status lookup and history clear", async () => {
    const chat = useChat.getState();
    await chat.selectConversation("A");
    const drafts = useDrafts.getState();
    drafts.update("A", "text", "question");
    drafts.addReference({ captureId: "quote", text: "selection" });
    drafts.reserveReferences("A");
    drafts.retainSubmission("A", { draft: useDrafts.getState().conversations.A, content: "question", skillId: null });
    const state = deferred<null>();
    api.chatSubmit.mockRejectedValueOnce("lost acknowledgement");
    api.chatAdmission.mockImplementationOnce(async () => accepted(api.chatSubmit.mock.calls[0][0]));
    api.chatTaskState.mockReturnValueOnce(state.promise);
    api.clearAllHistory.mockResolvedValueOnce([]);

    const sending = chat.send("question");
    await vi.waitFor(() => expect(api.chatTaskState).toHaveBeenCalled());
    const [request] = api.chatSubmit.mock.calls[0];
    chat.handleEvent({ type: "finish", requestId: request.requestId, seq: 1, reason: "stop" });
    await chat.clearHistory();
    state.resolve(null);
    expect(await sending).toBe(true);
    expect(useDrafts.getState().references).toEqual([]);
  });

  it("clears drafts for off-page history while keeping the unsent new conversation", async () => {
    const chat = useChat.getState();
    const drafts = useDrafts.getState();
    const { draftId } = useChat.getState();
    useChat.setState({ conversations: [conversation("B")] });
    await chat.selectConversation("off-page", "old");
    drafts.update("off-page", "text", "history draft");
    drafts.update("off-page", "images", [{ id: "image", url: "data:image/png;base64,AAAA" }]);
    drafts.update(draftId, "text", "new conversation draft");
    await chat.selectConversation("B");
    api.clearAllHistory.mockResolvedValueOnce([]);

    await chat.clearHistory();
    await chat.selectConversation("off-page");
    expect(useDrafts.getState().conversations["off-page"]).toBeUndefined();
    expect(useDrafts.getState().conversations[draftId].text).toBe("new conversation draft");
  });

  it("keeps a more recent anchored view when a prior submission is accepted", async () => {
    const chat = useChat.getState();
    await chat.selectConversation("A");
    const receipt = deferred<AcceptedTurn>();
    api.chatSubmit.mockReturnValueOnce(receipt.promise);
    const sending = chat.send("question");
    api.getConversation.mockResolvedValueOnce({
      conversation: conversation("A"), messages: [stored("old", "assistant", "anchor")], hasOlder: true,
    }).mockResolvedValueOnce({
      conversation: conversation("A"), messages: [stored("older", "user", "older")], hasOlder: false,
    });
    await chat.selectConversation("A", "old");
    await chat.loadOlderMessages();
    receipt.resolve(accepted(api.chatSubmit.mock.calls[0][0]));
    expect(await sending).toBe(true);
    expect(useChat.getState().historyAnchor).toBe("old");
    expect(useChat.getState().highlightMessageId).toBe("old");
    expect(useChat.getState().messages.map(({ id }) => id)).toEqual(["older", "old"]);
  });

  it("converts a restored pending draft into its accepted conversation", async () => {
    const chat = useChat.getState();
    const { draftId } = useChat.getState();
    const receipt = deferred<AcceptedTurn>();
    api.chatSubmit.mockReturnValueOnce(receipt.promise);
    const sending = chat.send("question");
    await chat.newConversation();
    chat.restoreDraft(draftId);
    expect(useChat.getState().draftId).toBe(draftId);

    const turn = accepted(api.chatSubmit.mock.calls[0][0]);
    receipt.resolve(turn);
    expect(await sending).toBe(true);
    expect(useChat.getState().activeId).toBe(draftId);
    expect(useChat.getState().live[draftId]?.id).toBe(turn.assistantMessageId);
    await chat.cancel();
    expect(api.chatCancel).toHaveBeenCalledWith(turn.requestId);
  });

  it("ignores an approval or stop failure from a settled request", async () => {
    const chat = useChat.getState();
    await chat.selectConversation("A");
    await chat.send("first");
    const [first] = api.chatSubmit.mock.calls[0];
    const approval = deferred<boolean>();
    const cancellation = deferred<boolean>();
    api.chatApproveTool.mockReturnValueOnce(approval.promise);
    api.chatCancel.mockReturnValueOnce(cancellation.promise);
    const approving = chat.approveTool(first.requestId, "tool", true, "once");
    const cancelling = chat.cancel();
    chat.handleEvent({ type: "finish", requestId: first.requestId, seq: 1, reason: "stop" });
    expect(await chat.send("second")).toBe(true);
    approval.reject(new Error("old approval"));
    cancellation.reject(new Error("old stop"));
    await Promise.all([approving, cancelling]);
    expect(useChat.getState().conversationErrors.A).toBeUndefined();
  });

  it("removes a terminal reply and ignores its pending history read after deletion", async () => {
    const chat = useChat.getState();
    await chat.selectConversation("A");
    await chat.send("question");
    const turn = accepted(api.chatSubmit.mock.calls[0][0]);
    const stale = deferred<unknown>();
    api.getConversation.mockReturnValueOnce(stale.promise);
    chat.handleEvent({ type: "finish", requestId: turn.requestId, seq: 1, reason: "stop" });
    api.deleteMessage.mockResolvedValueOnce(undefined);
    await chat.deleteMessage(turn.assistantMessageId);
    stale.resolve({
      conversation: conversation("A"), messages: [stored(turn.assistantMessageId, "assistant", "deleted")], hasOlder: false,
    });
    await stale.promise;
    expect(useChat.getState().live.A).toBeUndefined();
    expect(useChat.getState().messages).toEqual([]);
    expect(useChat.getState().conversationErrors.A).toBeUndefined();
  });

  it("does not use the last item of a search page as a regeneration target", async () => {
    useChat.setState({
      activeId: "A", historyAnchor: "old",
      messages: toUiMessages([stored("old", "assistant", "old answer")]),
    });
    await useChat.getState().regenerate();
    expect(api.chatSubmit).not.toHaveBeenCalled();
  });

  it("keeps the streamed answer and storage error when the DB still has the interrupted placeholder", async () => {
    useChat.setState({ activeId: "A" });
    await useChat.getState().send("question");
    const [request] = api.chatSubmit.mock.calls[0];
    const turn = accepted(request);
    const placeholder: StoredMessage = {
      ...stored(turn.assistantMessageId, "assistant", ""),
      status: "error", error: { code: "interrupted", message: "上次生成未完成", retryable: true },
    };
    api.getConversation.mockResolvedValue({
      conversation: conversation("A"), messages: [placeholder], hasOlder: false,
    });
    useChat.getState().handleEvent({ type: "delta", requestId: request.requestId, seq: 1, text: "streamed reply" });
    useChat.getState().handleEvent({
      type: "error", requestId: request.requestId, seq: 2,
      code: "history_write_failed", message: "保存回答失败", retryable: true,
    });
    await vi.waitFor(() => expect(useChat.getState().messages.slice(-1)[0]).toMatchObject({
      content: "streamed reply", error: { code: "history_write_failed" },
    }));
  });

  it("does not display an earlier load after switching away and back", async () => {
    const first = deferred<unknown>();
    api.getConversation.mockImplementationOnce(() => first.promise);
    const old = useChat.getState().selectConversation("A");
    await useChat.getState().selectConversation("B");
    api.getConversation.mockResolvedValueOnce({ conversation: conversation("A"), messages: [stored("new", "user", "current")], hasOlder: false });
    await useChat.getState().selectConversation("A");
    first.resolve({ conversation: conversation("A"), messages: [stored("old", "user", "old")], hasOlder: false });
    await old;
    expect(useChat.getState().messages[0].content).toBe("current");
  });

  it("discards an M1 history response received after selecting M2", async () => {
    useChat.setState({ activeId: "A" });
    const prior = deferred<Conversation[]>();
    api.listConversations.mockImplementationOnce(() => prior.promise);
    const older = useChat.getState().refreshConversations();
    api.listConversations.mockResolvedValueOnce([conversation("A", "M2"), conversation("B", "M2")]);
    await useChat.getState().selectModel("local", "M2");
    prior.resolve([conversation("A"), conversation("B", "M2")]);
    await older;
    expect(await useChat.getState().send("M2 question")).toBe(true);
    expect(api.chatSubmit.mock.calls[0][0]).toMatchObject({ conversationId: "A", modelKey: "M2" });
  });

  it("can repair the model of a search hit outside the visible history pages", async () => {
    const old = conversation("older", "removed");
    api.getConversation.mockResolvedValueOnce({ conversation: old, messages: [], hasOlder: true });
    await useChat.getState().selectConversation("older", "old-message");
    await useChat.getState().selectModel("local", "M2");
    await useChat.getState().refreshConversations();
    expect(useChat.getState().conversations.some((item) => item.id === old.id)).toBe(false);
    expect(await useChat.getState().send("continue the old conversation")).toBe(true);
    expect(api.chatSubmit.mock.calls[0][0]).toMatchObject({ conversationId: old.id, modelKey: "M2" });
  });

  it("keeps off-page detail when a different conversation finishes a model write", async () => {
    const modelWrite = deferred<void>();
    const history = deferred<{ conversation: Conversation; messages: StoredMessage[]; hasOlder: boolean }>();
    api.setConversationModel.mockImplementationOnce(() => modelWrite.promise);
    api.getConversation.mockImplementationOnce(() => history.promise);
    useChat.setState({ activeId: "A" });
    const changing = useChat.getState().selectModel("local", "M2");
    const opening = useChat.getState().selectConversation("off-page", "old-message");
    modelWrite.resolve();
    await changing;
    history.resolve({ conversation: conversation("off-page"), messages: [], hasOlder: true });
    await opening;
    expect(await useChat.getState().send("continue off-page")).toBe(true);
    expect(api.chatSubmit.mock.calls[0][0]).toMatchObject({ conversationId: "off-page", modelKey: "M1" });
  });

  it("does not replace fresh summary metadata with a late history page", async () => {
    const old = deferred<{ conversation: Conversation; messages: StoredMessage[]; hasOlder: boolean }>();
    api.getConversation.mockImplementationOnce(() => old.promise);
    api.getConversationMetadata.mockResolvedValueOnce({
      ...conversation("A"), summary: "updated summary", summaryMessageCount: 8,
    });
    const loading = useChat.getState().selectConversation("A");
    useChat.getState().handleEvent({
      type: "summary_updated", requestId: "summary-1", conversationId: "A", seq: 1,
    });
    await vi.waitFor(() => expect(useChat.getState().activeSummary).toBe("updated summary"));
    old.resolve({ conversation: conversation("A"), messages: [], hasOlder: false });
    await loading;
    expect(useChat.getState().activeSummaryCount).toBe(8);
  });

  it("loads the next page using the last visible conversation as a cursor", async () => {
    useChat.setState({ hasMoreConversations: true });
    api.listConversations.mockResolvedValueOnce([conversation("C")]);
    await useChat.getState().loadMoreConversations();
    expect(api.listConversations).toHaveBeenCalledWith(100, conversation("B", "M2"));
    expect(useChat.getState().conversations.map(({ id }) => id)).toEqual(["A", "B", "C"]);
  });

  it("reserves references for A during admission, then releases only A's rejected snapshot", () => {
    const drafts = useDrafts.getState();
    drafts.addReference({ captureId: "X", text: "X" });
    expect(drafts.reserveReferences("A").map(({ captureId }) => captureId)).toEqual(["X"]);
    drafts.addReference({ captureId: "Y", text: "Y" });
    expect(drafts.reserveReferences("B").map(({ captureId }) => captureId)).toEqual(["Y"]);
    drafts.settleReferences("A", false);
    drafts.settleReferences("B", true);
    expect(drafts.reserveReferences("C").map(({ captureId }) => captureId)).toEqual(["X"]);
  });

  it("keeps newer draft edits and removes only accepted references", () => {
    const drafts = useDrafts.getState();
    drafts.update("A", "text", "submitted text");
    drafts.update("A", "images", [{ id: "1", url: "same-image" }]);
    drafts.update("B", "text", "other conversation");
    const snapshot = useDrafts.getState().conversations.A;
    drafts.addReference({ captureId: "1", text: "same" });
    drafts.addReference({ captureId: "2", text: "same" });
    drafts.update("A", "text", "new text");
    drafts.update("A", "images", [{ id: "1", url: "same-image" }, { id: "2", url: "same-image" }]);
    drafts.clearAccepted("A", snapshot);
    drafts.removeReference("1");
    expect(useDrafts.getState().conversations.A).toMatchObject({ text: "new text", images: [{ id: "2", url: "same-image" }] });
    expect(useDrafts.getState().conversations.B.text).toBe("other conversation");
    expect(useDrafts.getState().references).toEqual([{ captureId: "2", text: "same" }]);
  });
});
