import { create } from "zustand";

import {
  dropConversation,
  makeAssistantPlaceholder,
  makeUserMessage,
  reduceChatEvent,
  toUiMessages,
  visibleMessages,
  type ChatStreamState,
} from "../lib/chat-state";
import { describeError } from "../lib/errors";
import { isTerminalEvent } from "../lib/event-gate";
import { api } from "../services/api";
import { onChatEvent } from "../services/events";
import type { AcceptedTurn, ChatSubmitRequest, Conversation, SequencedChatEvent } from "../types";
import { useDrafts } from "./drafts";
import { currentTarget, useProviders } from "./providers";

const PAGE_SIZE = 100;

function newId() {
  return globalThis.crypto?.randomUUID?.() ?? `local_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

interface ModelTarget {
  providerId: string;
  modelKey: string;
}

export interface PendingApproval {
  requestId: string;
  callId: string;
  name: string;
  summary: string;
  canRemember: boolean;
}

interface Submission {
  cancelRequested?: boolean;
  terminal?: SequencedChatEvent;
}

interface ChatStore extends ChatStreamState {
  draftId: string;
  draftModel: ModelTarget | null;
  conversations: Conversation[];
  activeConversation: Conversation | null;
  loadingMessages: boolean;
  loadingOlder: boolean;
  hasOlderMessages: boolean;
  historyAnchor: string | null;
  loadOlderMessages: () => Promise<void>;
  loadingConversations: boolean;
  hasMoreConversations: boolean;
  error: string | null;
  toolsEnabled: boolean;
  pendingApprovals: PendingApproval[];
  activeSummary: string;
  activeSummaryCount: number;
  highlightMessageId: string | null;
  setHighlight: (id: string | null) => void;
  clearError: () => void;
  bootstrap: () => Promise<void>;
  refreshConversations: () => Promise<void>;
  loadMoreConversations: () => Promise<void>;
  selectConversation: (id: string, anchor?: string) => Promise<void>;
  reloadConversation: (id: string) => Promise<void>;
  newConversation: () => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  togglePinned: (id: string) => Promise<void>;
  setConversationRole: (id: string, roleId: string | null) => Promise<void>;
  selectModel: (providerId: string, modelKey: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  deleteMessage: (id: string) => Promise<void>;
  submissionUncertain: (id: string) => boolean;
  send: (text: string, images?: string[], skillId?: string | null) => Promise<boolean>;
  explain: (text: string) => Promise<boolean>;
  retry: (id: string) => Promise<void>;
  regenerate: () => Promise<void>;
  generateImage: (prompt: string) => Promise<boolean>;
  editAndResend: (id: string, content: string) => Promise<void>;
  cancel: () => Promise<void>;
  setToolsEnabled: (enabled: boolean) => void;
  approveTool: (requestId: string, callId: string, approved: boolean, remember: "once" | "session" | "always") => Promise<void>;
  handleEvent: (event: SequencedChatEvent) => void;
  settleConversation: (id: string, settled: { requestId: string; messageId: string }) => Promise<void>;
}

type Input = Pick<ChatSubmitRequest, "mode" | "targetMessageId" | "content" | "images" | "skillId">;

function exclude<T>(record: Record<string, T>, id: string) {
  const next = { ...record };
  delete next[id];
  return next;
}

function getTarget(state: ChatStore, standalone: boolean): ModelTarget | null {
  if (standalone) return currentTarget();
  if (!state.activeId) return state.draftModel ?? currentTarget();
  return currentConversation(state);
}

export function currentConversation(state: Pick<ChatStore, "activeId" | "activeConversation" | "conversations">) {
  if (!state.activeId) return null;
  if (state.activeConversation?.id === state.activeId) return state.activeConversation;
  return state.conversations.find((item) => item.id === state.activeId) ?? null;
}

export const useChat = create<ChatStore>((set, get) => {
  let view = 0;
  let historyRead = 0;
  const metadataWrites = new Map<string, number>();
  const markMetadataWrite = (id: string) => {
    metadataWrites.set(id, (metadataWrites.get(id) ?? 0) + 1);
  };
  let listRead = 0;
  let summaryRead = 0;
  const submissions = new Map<string, Submission>();
  const uncertain = new Map<string, ChatSubmitRequest>();

  const recordError = (error: unknown) => set({ error: describeError(error) });
  const destination = () => get().activeId ?? get().draftId;
  const busy = (id: string) => Object.values(get().routes).some((route) => route.conversationId === id);

  const readHistory = async (id: string, selectedView: number, anchor?: string) => {
    const sequence = ++historyRead;
    let writing = metadataWrites.get(id);
    const summaryVersion = summaryRead;
    const applies = () => get().activeId === id && view === selectedView && historyRead === sequence;
    try {
      const detail = await api.getConversation(id, anchor);
      let metadata = detail.conversation;
      while (applies() && writing !== metadataWrites.get(id)) {
        writing = metadataWrites.get(id);
        metadata = await api.getConversationMetadata(id);
      }
      if (!applies()) return;
      set({
        messages: toUiMessages(detail.messages),
        hasOlderMessages: detail.hasOlder,
        ...(summaryVersion === summaryRead ? {
          activeSummary: detail.conversation.summary ?? "",
          activeSummaryCount: detail.conversation.summaryMessageCount ?? 0,
        } : {}),
        activeConversation: metadata,
      });
    } catch (error) {
      if (applies()) recordError(error);
    } finally {
      if (applies()) set({ loadingMessages: false });
    }
  };

  const admit = async (input: Input, standalone = false): Promise<boolean> => {
    const state = get();
    const id = standalone ? newId() : destination();
    if (busy(id) || (!standalone && state.loadingMessages)) return false;
    const target = getTarget(state, standalone);
    const modelValid = useProviders.getState().state?.providers.some(
      (provider) => provider.id === target?.providerId && provider.models.some((model) => model.key === target.modelKey),
    );
    if (!target || (!modelValid && !["image", "retryImage"].includes(input.mode))) {
      set({ error: "请选择可用的服务商和模型。" });
      return false;
    }

    const previous = uncertain.get(id);
    const selectedView = view;
    const request: ChatSubmitRequest = previous ?? {
      ...input,
      requestId: newId(),
      conversationId: standalone ? null : state.activeId,
      newConversationId: standalone || !state.activeId ? id : null,
      providerId: target.providerId,
      modelKey: target.modelKey,
      enableTools: state.toolsEnabled,
    };
    if (previous && (
      input.mode !== previous.mode || input.content !== previous.content ||
      input.targetMessageId !== previous.targetMessageId || input.skillId !== previous.skillId ||
      JSON.stringify(input.images) !== JSON.stringify(previous.images)
    )) {
      set({ error: "上一条提交的结果仍待确认，请先恢复原内容重试。" });
      return false;
    }

    const pending: Submission = {};
    submissions.set(request.requestId, pending);
    const placeholder = makeAssistantPlaceholder(request.requestId, Date.now());
    set((current) => ({
      error: null,
      routes: { ...current.routes, [request.requestId]: { conversationId: id, messageId: placeholder.id } },
      live: { ...current.live, [id]: { ...placeholder, queued: true } },
    }));
    // A command error is definitive; a transport failure may occur after commit.
    let accepted: AcceptedTurn | null = null;
    let recovered = previous !== undefined;
    try {
      accepted = await api.chatSubmit(request);
    } catch (error) {
      const receivedCommandError = typeof error === "object" && error !== null && "code" in error;
      try {
        accepted = await api.chatAdmission(request.requestId);
        recovered = Boolean(accepted);
      } catch {
        if (!receivedCommandError) uncertain.set(id, request);
      }
      if (!accepted) {
        if (!receivedCommandError) uncertain.set(id, request);
        else uncertain.delete(id);
        set((current) => ({
          routes: exclude(current.routes, request.requestId),
          live: exclude(current.live, id),
          error: describeError(error),
        }));
        submissions.delete(request.requestId);
        return false;
      }
    }
    uncertain.delete(id);
    submissions.delete(request.requestId);
    if (accepted.targetChanged || !get().routes[request.requestId]) {
      set((current) => ({
        routes: exclude(current.routes, request.requestId),
        live: exclude(current.live, id),
      }));
      return true;
    }

    const turn = accepted;
    const reveal = view === selectedView && (standalone || destination() === id);
    if (!standalone && request.newConversationId && get().draftId === id) {
      set({ draftId: newId(), draftModel: null });
    }
    set((current) => ({
      ...(reveal ? { activeId: id, historyAnchor: null } : {}),
      ...(reveal && standalone ? { messages: [], activeSummary: "", activeSummaryCount: 0 } : {}),
      routes: { ...current.routes, [request.requestId]: { conversationId: id, messageId: turn.assistantMessageId } },
      live: { ...current.live, [id]: { ...current.live[id], id: turn.assistantMessageId } },
      ...(reveal && (request.mode === "send" || request.mode === "image")
        ? {
            messages: [
              ...(standalone ? [] : current.messages.filter((message) => message.id !== turn.userMessageId)),
              makeUserMessage(turn.userMessageId, request.content ?? "", Date.now(), request.images),
            ],
          }
        : {}),
    }));
    if (pending.cancelRequested && !pending.terminal) {
      void api.chatCancel(request.requestId).catch(recordError);
    }
    if (pending.terminal) get().handleEvent(pending.terminal);
    else if (recovered) {
      try {
        const status = await api.chatTaskState(request.requestId);
        const route = get().routes[request.requestId];
        if (route && !status) {
          set((state) => ({ routes: exclude(state.routes, request.requestId) }));
          await get().settleConversation(id, { requestId: request.requestId, messageId: route.messageId });
        } else if (route && status === "running") {
          set((state) => ({ live: { ...state.live, [id]: { ...state.live[id], queued: false } } }));
        }
      } catch {
        // The event bridge still owns live delivery when the status lookup fails.
      }
    } else if (get().activeId === id) void readHistory(id, view);
    void get().refreshConversations();
    return true;
  };

  return {
    activeId: null,
    draftId: newId(),
    draftModel: null,
    messages: [],
    conversations: [],
    activeConversation: null,
    routes: {},
    live: {},
    streamingId: null,
    loadingMessages: false,
    loadingOlder: false,
    hasOlderMessages: false,
    historyAnchor: null,
    loadOlderMessages: async () => {
      const state = get();
      const first = state.messages[0];
      if (!state.activeId || !first || state.loadingOlder || !state.hasOlderMessages) return;
      const selectedView = view;
      const read = historyRead;
      set({ loadingOlder: true });
      try {
        const detail = await api.getConversation(state.activeId, undefined, first.id);
        if (view === selectedView && historyRead === read) {
          set((current) => ({
            messages: [...toUiMessages(detail.messages), ...current.messages],
            hasOlderMessages: detail.hasOlder,
          }));
        }
      } catch (error) {
        if (view === selectedView && historyRead === read) recordError(error);
      } finally {
        if (view === selectedView) set({ loadingOlder: false });
      }
    },
    loadingConversations: false,
    hasMoreConversations: false,
    error: null,
    toolsEnabled: false,
    pendingApprovals: [],
    activeSummary: "",
    activeSummaryCount: 0,
    highlightMessageId: null,
    setHighlight: (highlightMessageId) => set({ highlightMessageId }),
    clearError: () => set({ error: null }),
    bootstrap: () => get().refreshConversations(),

    refreshConversations: async () => {
      const sequence = ++listRead;
      set({ loadingConversations: true });
      try {
        const limit = Math.max(PAGE_SIZE, get().conversations.length);
        const conversations = await api.listConversations(PAGE_SIZE);
        let hasMore = conversations.length === PAGE_SIZE;
        let cursor = conversations[conversations.length - 1];
        const listed = new Set(conversations.map((item) => item.id));
        while (sequence === listRead && hasMore && conversations.length < limit) {
          const page = await api.listConversations(PAGE_SIZE, cursor);
          hasMore = page.length === PAGE_SIZE;
          cursor = page[page.length - 1];
          for (const item of page) {
            if (!listed.has(item.id)) {
              listed.add(item.id);
              conversations.push(item);
            }
          }
        }
        if (sequence !== listRead) return;
        set({ conversations, hasMoreConversations: hasMore });
      } catch (error) {
        if (sequence === listRead) recordError(error);
      } finally {
        if (sequence === listRead) set({ loadingConversations: false });
      }
    },

    loadMoreConversations: async () => {
      if (get().loadingConversations) return;
      const sequence = ++listRead;
      set({ loadingConversations: true });
      try {
        const { conversations } = get();
        const page = await api.listConversations(PAGE_SIZE, conversations[conversations.length - 1]);
        if (sequence !== listRead) return;
        set((state) => ({
          conversations: [...state.conversations, ...page.filter((item) => !state.conversations.some((existing) => existing.id === item.id))],
          hasMoreConversations: page.length === PAGE_SIZE,
        }));
      } catch (error) {
        if (sequence === listRead) recordError(error);
      } finally {
        if (sequence === listRead) set({ loadingConversations: false });
      }
    },

    selectConversation: async (id, anchor) => {
      const selectedView = ++view;
      set({
        activeId: id, activeConversation: null, messages: [], loadingMessages: true, loadingOlder: false, historyAnchor: anchor ?? null, error: null,
        activeSummary: "", activeSummaryCount: 0, highlightMessageId: anchor ?? null,
      });
      await readHistory(id, selectedView, anchor);
    },

    reloadConversation: async (id) => {
      if (get().activeId === id) await readHistory(id, view, get().historyAnchor ?? undefined);
    },

    newConversation: async () => {
      view += 1;
      const { activeId, draftId } = get();
      const replacingEmpty = activeId === null && !busy(draftId) && !uncertain.has(draftId);
      if (replacingEmpty) useDrafts.getState().discard(draftId);
      set({
        activeId: null, activeConversation: null, messages: [], loadingMessages: false, loadingOlder: false, hasOlderMessages: false, historyAnchor: null, error: null,
        activeSummary: "", activeSummaryCount: 0, highlightMessageId: null,
        ...(replacingEmpty || busy(draftId) ? { draftId: newId(), draftModel: null } : {}),
      });
    },

    renameConversation: async (id, title) => {
      try {
        await api.renameConversation(id, title);
        markMetadataWrite(id);
        set((state) => ({
          activeConversation: state.activeConversation?.id === id
            ? { ...state.activeConversation, title }
            : state.activeConversation,
        }));
        await get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    togglePinned: async (id) => {
      const item = get().conversations.find((conv) => conv.id === id);
      if (!item) return;
      try {
        await api.setConversationPinned(id, !item.pinned);
        await get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    setConversationRole: async (id, roleId) => {
      try {
        await api.setConversationRole(id, roleId);
        markMetadataWrite(id);
        set((state) => ({
          activeConversation: state.activeConversation?.id === id
            ? { ...state.activeConversation, roleId }
            : state.activeConversation,
          conversations: state.conversations.map((item) => item.id === id ? { ...item, roleId } : item),
        }));
        void get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    selectModel: async (providerId, modelKey) => {
      const id = get().activeId;
      if (!id) {
        set({ draftModel: { providerId, modelKey } });
        return;
      }
      try {
        await api.setConversationModel(id, providerId, modelKey);
        markMetadataWrite(id);
        set((state) => ({
          activeConversation: state.activeConversation?.id === id
            ? { ...state.activeConversation, providerId, modelKey }
            : state.activeConversation,
          conversations: state.conversations.map((item) => item.id === id ? { ...item, providerId, modelKey } : item),
        }));
        void get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    deleteConversation: async (id) => {
      try {
        await api.deleteConversation(id);
        if (get().activeId === id) await get().newConversation();
        uncertain.delete(id);
        useDrafts.getState().discard(id);
        set((state) => dropConversation(state, id));
        await get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    deleteMessage: async (id) => {
      const current = get().activeId;
      if (!current) return;
      try {
        await api.deleteMessage(id);
        if (get().activeId === current) {
          set((state) => ({
            messages: state.messages.filter((message) => message.id !== id),
            ...(state.historyAnchor === id ? { historyAnchor: null, highlightMessageId: null } : {}),
          }));
        }
        await get().reloadConversation(current);
        await get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    submissionUncertain: (id) => uncertain.has(id),

    send: (content, images = [], skillId = null) =>
      content.trim() || images.length ? admit({ mode: "send", content: content.trim(), images, skillId }) : Promise.resolve(false),

    explain: (content) => admit({ mode: "send", content, skillId: "builtin-explain" }, true),

    generateImage: (content) => admit({ mode: "image", content: content.trim() }),

    retry: async (id) => {
      const target = get().messages.find((message) => message.id === id);
      if (target?.role !== "assistant") return;
      await admit({ mode: target.generationKind === "image" ? "retryImage" : "retry", targetMessageId: id });
    },

    regenerate: async () => {
      const messages = visibleMessages(get());
      const message = messages[messages.length - 1];
      if (message?.role === "assistant") await get().retry(message.id);
    },

    editAndResend: async (targetMessageId, content) => {
      if (content.trim()) await admit({ mode: "editAndResend", targetMessageId, content: content.trim() });
    },

    cancel: async () => {
      const entry = Object.entries(get().routes).find(([, route]) => route.conversationId === destination());
      if (!entry) return;
      const pending = submissions.get(entry[0]);
      if (pending) pending.cancelRequested = true;
      try { await api.chatCancel(entry[0]); } catch (error) { recordError(error); }
    },

    setToolsEnabled: (toolsEnabled) => set({ toolsEnabled }),

    approveTool: async (requestId, callId, approved, remember) => {
      const matches = (item: PendingApproval) => item.requestId === requestId && item.callId === callId;
      const removed = get().pendingApprovals.find(matches);
      set((state) => ({ pendingApprovals: state.pendingApprovals.filter((item) => !matches(item)) }));
      try {
        if (!await api.chatApproveTool(requestId, callId, approved, remember)) {
          set({ error: "这次审批已经失效，请重新发起。" });
        }
      } catch (error) {
        if (removed && get().routes[requestId]) {
          set((state) => ({ pendingApprovals: [...state.pendingApprovals, removed] }));
        }
        recordError(error);
      }
    },

    handleEvent: (event) => {
      if (event.type === "summary_updated") {
        const id = event.conversationId;
        if (get().activeId !== id) return;
        const selectedView = view;
        const read = ++summaryRead;
        const page = historyRead;
        void api.getConversationMetadata(id).then((conversation) => {
          if (view === selectedView && summaryRead === read && historyRead === page && get().activeId === id) {
            set({ activeSummary: conversation.summary, activeSummaryCount: conversation.summaryMessageCount });
          }
        }).catch(() => undefined);
        return;
      }
      const route = get().routes[event.requestId];
      if (!route) return;
      const pending = submissions.get(event.requestId);
      if (pending && isTerminalEvent(event)) {
        pending.terminal = event;
        return;
      }
      if (event.type === "tool_pending") {
        const { requestId, callId, name, summary, canRemember } = event;
        set((state) => ({
          pendingApprovals: [...state.pendingApprovals, { requestId, callId, name, summary, canRemember }],
        }));
      } else if (event.type === "tool_start" || event.type === "tool_rejected") {
        set((state) => ({
          pendingApprovals: state.pendingApprovals.filter(
            (item) => item.callId !== event.callId || item.requestId !== event.requestId,
          ),
        }));
      }
      const patch = reduceChatEvent(get(), event);
      if (patch) set(patch);
      if (isTerminalEvent(event)) {
        set((state) => ({
          pendingApprovals: state.pendingApprovals.filter((item) => item.requestId !== event.requestId),
        }));
        void get().settleConversation(route.conversationId, { requestId: event.requestId, messageId: route.messageId });
      }
    },

    settleConversation: async (id, settled) => {
      await get().reloadConversation(id);
      set((state) => {
        if (state.live[id]?.id !== settled.messageId || busy(id)) return {};
        const live = state.live[id];
        const messages = state.activeId === id ? state.messages.map((message) => (
          message.id === settled.messageId
            ? { ...message, tools: live.tools, summarized: live.summarized, trimmed: live.trimmed }
            : message
        )) : state.messages;
        return { messages, live: exclude(state.live, id) };
      });
      void get().refreshConversations();
    },
  };
});

export function bindChatEvents() {
  return onChatEvent((event) => useChat.getState().handleEvent(event));
}
