import { create } from "zustand";

import {
  dropConversation,
  makeAssistantPlaceholder,
  makeUserMessage,
  reduceChatEvent,
  toUiMessages,
  visibleMessages,
  type ChatStreamState,
  type StreamRoute,
} from "../lib/chat-state";
import { describeError } from "../lib/errors";
import { isTerminalEvent } from "../lib/event-gate";
import { api } from "../services/api";
import { onChatEvent } from "../services/events";
import type { AcceptedTurn, ChatSubmitRequest, Conversation, SequencedChatEvent, UiMessage } from "../types";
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
  target: ModelTarget;
  cancelRequested?: boolean;
  terminal?: SequencedChatEvent;
}

interface ChatStore extends ChatStreamState {
  draftId: string;
  draftModel: ModelTarget | null;
  parkedDrafts: Record<string, ModelTarget | null>;
  savingModel: Record<string, ModelTarget>;
  conversations: Conversation[];
  activeConversation: Conversation | null;
  loadingMessages: boolean;
  loadingOlder: boolean;
  hasOlderMessages: boolean;
  historyAnchor: string | null;
  historyTail: UiMessage[];
  loadOlderMessages: () => Promise<void>;
  loadingConversations: boolean;
  hasMoreConversations: boolean;
  error: string | null;
  conversationErrors: Record<string, string>;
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
  restoreDraft: (id: string) => void;
  renameConversation: (id: string, title: string) => Promise<void>;
  togglePinned: (id: string) => Promise<void>;
  setConversationRole: (id: string, roleId: string | null) => Promise<void>;
  selectModel: (providerId: string, modelKey: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  deleteMessage: (id: string) => Promise<void>;
  admissionTarget: (id: string) => ModelTarget | null;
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
  settleConversation: (route: StreamRoute) => Promise<void>;
}

type Input = Pick<ChatSubmitRequest, "mode" | "targetMessageId" | "content" | "images" | "skillId" | "latestOnly">;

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
  const deleting = new Set<string>();
  const unsavedReplies = new Map<string, { conversationId: string; message: UiMessage }>();
  let clearingHistory = false;

  const recordError = (error: unknown) => set({ error: describeError(error) });
  const destination = () => get().activeId ?? get().draftId;
  const busy = (id: string) => Object.values(get().routes).some((route) => route.conversationId === id);
  const operationError = (id: string, error: unknown) => set((state) => ({
    conversationErrors: { ...state.conversationErrors, [id]: describeError(error) },
  }));
  const requestError = (requestId: string, error: unknown) => {
    const route = get().routes[requestId];
    if (route) operationError(route.conversationId, error);
  };
  const projectReply = (row: UiMessage) => {
    const unsaved = unsavedReplies.get(row.id)?.message;
    return unsaved ? { ...unsaved, createdAt: row.createdAt, generationKind: row.generationKind } : row;
  };

  const pendingRequests = () => new Map([
    ...Object.entries(get().routes).map(([request, route]) => [route.conversationId, request] as const),
    ...Array.from(uncertain, ([id, request]) => [id, request.requestId] as const),
  ]);
  const removeConversation = (id: string, accepted: boolean) => {
    uncertain.delete(id);
    for (const [requestId, route] of Object.entries(get().routes)) {
      if (route.conversationId === id) submissions.delete(requestId);
    }
    const drafts = useDrafts.getState();
    drafts.finishSubmission(id, accepted);
    drafts.discard(id);
    for (const [key, reply] of unsavedReplies) {
      if (reply.conversationId === id) unsavedReplies.delete(key);
    }
    set((state) => ({
      ...dropConversation(state, id),
      pendingApprovals: state.pendingApprovals.filter((item) => state.routes[item.requestId]?.conversationId !== id),
      parkedDrafts: exclude(state.parkedDrafts, id),
      conversationErrors: exclude(state.conversationErrors, id),
    }));
  };

  const readHistory = async (id: string, selectedView: number, anchor?: string, preserve = false, valid?: () => boolean) => {
    const sequence = ++historyRead;
    let writing = metadataWrites.get(id);
    const summaryVersion = summaryRead;
    const applies = () => get().activeId === id && view === selectedView && historyRead === sequence && (valid?.() ?? true);
    try {
      const detail = await api.getConversation(id, anchor);
      let metadata = detail.conversation;
      while (applies() && writing !== metadataWrites.get(id)) {
        writing = metadataWrites.get(id);
        metadata = await api.getConversationMetadata(id);
      }
      if (!applies()) return null;
      const existing = get().messages;
      const incoming = toUiMessages(detail.messages).map(projectReply);
      const live = get().live[id];
      const finalized = !valid && live && !live.streaming && !busy(id)
        ? incoming.find((message) => live.id === message.id && message.error?.code !== "interrupted")
        : undefined;
      if (finalized && live) {
        Object.assign(finalized, { tools: live.tools, summarized: live.summarized, trimmed: live.trimmed });
      }
      const first = preserve ? incoming.findIndex((row) => existing.some((message) => message.id === row.id)) : -1;
      const prefixLength = first < 0 ? 0 : existing.findIndex((row) => row.id === incoming[first].id);
      set({
        messages: [...existing.slice(0, prefixLength), ...incoming],
        ...(finalized ? { live: exclude(get().live, id) } : {}),
        hasOlderMessages: prefixLength > 0 ? get().hasOlderMessages : detail.hasOlder,
        ...(summaryVersion === summaryRead ? {
          activeSummary: detail.conversation.summary ?? "",
          activeSummaryCount: detail.conversation.summaryMessageCount ?? 0,
        } : {}),
        activeConversation: metadata,
      });
      return incoming;
    } catch (error) {
      if (applies()) recordError(error);
    } finally {
      if (applies()) set({ loadingMessages: false });
    }
    return null;
  };

  const admit = async (input: Input, standalone = false): Promise<boolean> => {
    const state = get();
    const owner = destination();
    const id = standalone ? newId() : destination();
    if (clearingHistory || deleting.has(id) || busy(id) || (!standalone && state.loadingMessages)) return false;
    if (!standalone && state.savingModel[id]) return false;
    const previous = uncertain.get(id);
    const target = previous ?? getTarget(state, standalone);
    const modelValid = useProviders.getState().state?.providers.some(
      (provider) => provider.id === target?.providerId && provider.models.some((model) => model.key === target.modelKey),
    );
    if (!target || (!previous && !modelValid && !["image", "retryImage"].includes(input.mode))) {
      operationError(owner, "请选择可用的服务商和模型。");
      return false;
    }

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
      input.latestOnly !== previous.latestOnly ||
      JSON.stringify(input.images) !== JSON.stringify(previous.images)
    )) {
      operationError(owner, "上一条提交的结果仍待确认，请先恢复原内容重试。");
      return false;
    }

    const pending: Submission = { target };
    submissions.set(request.requestId, pending);
    const placeholder = makeAssistantPlaceholder(request.requestId, Date.now());
    if (request.mode === "image" || request.mode === "retryImage") placeholder.generationKind = "image";
    set((current) => ({
      error: null,
      conversationErrors: exclude(current.conversationErrors, owner),
      routes: { ...current.routes, [request.requestId]: { conversationId: id, messageId: placeholder.id } },
      live: { ...current.live, [id]: { ...placeholder, queued: true } },
    }));
    // A replay can encounter the original request holding the write gate.
    let accepted: AcceptedTurn | null = null;
    let recovered = previous !== undefined;
    try {
      accepted = await api.chatSubmit(request);
    } catch (error) {
      const definitive = typeof error === "object" && error !== null && "code" in error
        && (!previous || error.code !== "busy");
      accepted = await api.chatAdmission(request.requestId).catch(() => null);
      recovered = Boolean(accepted);
      if (!accepted) {
        if (get().routes[request.requestId]) {
          if (!definitive && !standalone) uncertain.set(id, request);
          else uncertain.delete(id);
          set((current) => ({
            routes: exclude(current.routes, request.requestId),
            live: exclude(current.live, id),
          }));
          operationError(owner, error);
        }
        submissions.delete(request.requestId);
        return false;
      }
    }
    if (!standalone && request.mode === "send" && get().routes[request.requestId]) {
      useDrafts.getState().finishSubmission(id, true);
    }
    uncertain.delete(id);
    submissions.delete(request.requestId);
    if (!get().routes[request.requestId]) return true;
    if (accepted.targetChanged) {
      set((current) => ({
        routes: exclude(current.routes, request.requestId),
        live: exclude(current.live, id),
      }));
      return true;
    }

    const turn = accepted;
    const restoredDraft = request.newConversationId === id && !get().activeId && get().draftId === id;
    const reveal = standalone ? view === selectedView : destination() === id && (view === selectedView || restoredDraft);
    const newMessage = request.mode === "send" || request.mode === "image";
    const jumpToLatest = reveal && get().historyAnchor && (newMessage || request.mode === "editAndResend");
    unsavedReplies.delete(turn.assistantMessageId);
    if (!standalone && request.newConversationId && get().draftId === id) {
      set({ draftId: newId(), draftModel: null });
    }
    set((current) => ({
      parkedDrafts: exclude(current.parkedDrafts, id),
      ...(reveal ? { activeId: id } : {}),
      ...(jumpToLatest ? { historyAnchor: null, historyTail: [], messages: [], highlightMessageId: null } : {}),
      ...(reveal && standalone ? { messages: [], activeSummary: "", activeSummaryCount: 0 } : {}),
      routes: { ...current.routes, [request.requestId]: {
        conversationId: id, messageId: turn.assistantMessageId, userMessageId: turn.userMessageId,
      } },
      live: { ...current.live, [id]: { ...current.live[id], id: turn.assistantMessageId } },
      ...(reveal && newMessage
        ? {
            messages: [
              ...(standalone || jumpToLatest ? [] : current.messages.filter((message) => message.id !== turn.userMessageId)),
              makeUserMessage(turn.userMessageId, request.content ?? "", Date.now(), request.images),
            ],
          }
        : {}),
    }));
    if (pending.cancelRequested && !pending.terminal) {
      void api.chatCancel(request.requestId).catch((error) => requestError(request.requestId, error));
    }
    if (pending.terminal) get().handleEvent(pending.terminal);
    else if (recovered) {
      try {
        const status = await api.chatTaskState(request.requestId);
        const route = get().routes[request.requestId];
        if (route && !status) {
          set((state) => ({ routes: exclude(state.routes, request.requestId) }));
          await get().settleConversation(route);
        } else if (route && status === "running") {
          set((state) => ({ live: { ...state.live, [id]: { ...state.live[id], queued: false } } }));
        }
      } catch {
        // The event bridge still owns live delivery when the status lookup fails.
      }
    } else if (get().activeId === id && (reveal || !get().historyAnchor)) void get().reloadConversation(id);
    void get().refreshConversations();
    return true;
  };

  return {
    activeId: null,
    draftId: newId(),
    draftModel: null,
    parkedDrafts: {},
    savingModel: {},
    messages: [],
    conversations: [],
    activeConversation: null,
    routes: {},
    live: {},
    loadingMessages: false,
    loadingOlder: false,
    hasOlderMessages: false,
    historyAnchor: null,
    historyTail: [],
    loadOlderMessages: async () => {
      const state = get();
      const first = state.messages[0];
      if (!state.activeId || !first || state.loadingOlder || !state.hasOlderMessages) return;
      const selectedView = view;
      set({ loadingOlder: true });
      try {
        const detail = await api.getConversation(state.activeId, undefined, first.id);
        if (view === selectedView && get().messages[0]?.id === first.id) {
          set((current) => ({
            messages: [...toUiMessages(detail.messages).map(projectReply), ...current.messages],
            hasOlderMessages: detail.hasOlder,
          }));
        }
      } catch (error) {
        if (view === selectedView) recordError(error);
      } finally {
        if (view === selectedView) set({ loadingOlder: false });
      }
    },
    loadingConversations: false,
    hasMoreConversations: false,
    error: null,
    conversationErrors: {},
    toolsEnabled: false,
    pendingApprovals: [],
    activeSummary: "",
    activeSummaryCount: 0,
    highlightMessageId: null,
    setHighlight: (highlightMessageId) => set({ highlightMessageId }),
    clearError: () => set((state) => ({ error: null, conversationErrors: exclude(state.conversationErrors, destination()) })),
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
        activeId: id, activeConversation: null, messages: [], loadingMessages: true, loadingOlder: false, historyAnchor: anchor ?? null, historyTail: [], error: null,
        activeSummary: "", activeSummaryCount: 0, highlightMessageId: anchor ?? null,
      });
      await readHistory(id, selectedView, anchor);
    },

    reloadConversation: async (id) => {
      if (get().activeId === id) await readHistory(id, view, get().historyAnchor ?? undefined, true);
    },

    newConversation: async () => {
      view += 1;
      const { activeId, draftId, draftModel, parkedDrafts } = get();
      const pending = busy(draftId) || uncertain.has(draftId);
      if (!activeId && !pending) useDrafts.getState().discard(draftId);
      set({
        activeId: null, activeConversation: null, messages: [], loadingMessages: false, loadingOlder: false, hasOlderMessages: false, historyAnchor: null, historyTail: [], error: null,
        activeSummary: "", activeSummaryCount: 0, highlightMessageId: null,
        ...(pending ? { parkedDrafts: { ...parkedDrafts, [draftId]: draftModel } } : {}),
        ...(!activeId || pending ? { draftId: newId(), draftModel: null } : {}),
      });
    },

    restoreDraft: (id) => {
      const { draftId, draftModel, parkedDrafts } = get();
      if (!(id in parkedDrafts)) return;
      const draft = useDrafts.getState().conversations[draftId];
      const keep = busy(draftId) || uncertain.has(draftId) ||
        Boolean(draft && (draft.text || draft.images.length || draft.files.length || draft.skillId));
      view += 1;
      set({
        draftId: id, draftModel: parkedDrafts[id],
        parkedDrafts: exclude(keep ? { ...parkedDrafts, [draftId]: draftModel } : parkedDrafts, id),
        activeId: null, activeConversation: null, messages: [], loadingMessages: false, loadingOlder: false,
        hasOlderMessages: false, historyAnchor: null, historyTail: [], error: null,
        activeSummary: "", activeSummaryCount: 0, highlightMessageId: null,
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
      const owner = destination();
      if (get().admissionTarget(owner)) {
        operationError(owner, uncertain.has(owner)
          ? "上一条提交尚待确认，请先用原稿重试，再切换模型。"
          : "正在等待提交受理，请稍后切换模型。");
        return;
      }
      const id = get().activeId;
      if (!id) {
        set({ draftModel: { providerId, modelKey } });
        return;
      }
      if (get().savingModel[id]) return;
      set((state) => ({ savingModel: { ...state.savingModel, [id]: { providerId, modelKey } } }));
      try {
        await api.setConversationModel(id, providerId, modelKey);
        markMetadataWrite(id);
        set((state) => {
          const current = state.activeId === id ? currentConversation(state) : null;
          return {
            activeConversation: current ? { ...current, providerId, modelKey } : state.activeConversation,
            conversations: state.conversations.map((item) => item.id === id ? { ...item, providerId, modelKey } : item),
          };
        });
        void get().refreshConversations();
      } catch (error) {
        operationError(id, error);
      } finally {
        set((state) => ({ savingModel: exclude(state.savingModel, id) }));
      }
    },

    deleteConversation: async (id) => {
      if (deleting.has(id) || clearingHistory) return;
      deleting.add(id);
      const request = pendingRequests().get(id);
      try {
        const accepted = await api.deleteConversation(id, request ? [request] : []);
        removeConversation(id, Boolean(request && accepted.includes(request)));
        if (get().activeId === id) await get().newConversation();
        await get().refreshConversations();
      } catch (error) {
        operationError(id, error);
      } finally {
        deleting.delete(id);
      }
    },

    clearHistory: async () => {
      if (clearingHistory) return;
      clearingHistory = true;
      const pending = pendingRequests();
      try {
        const accepted = new Set(await api.clearAllHistory([...pending.values()]));
        const { activeId, draftId, parkedDrafts, conversations, live } = get();
        const drafts = useDrafts.getState();
        const unsubmitted = new Set([draftId, ...Object.keys(parkedDrafts)]);
        const historicalDrafts = [...Object.keys(drafts.conversations), ...Object.keys(drafts.submissions)]
          .filter((id) => !unsubmitted.has(id));
        const ids = new Set([
          ...conversations.map(({ id }) => id), ...pending.keys(), ...Object.keys(live), ...historicalDrafts,
          ...Array.from(unsavedReplies.values(), ({ conversationId }) => conversationId),
        ]);
        if (activeId) ids.add(activeId);
        for (const id of ids) removeConversation(id, accepted.has(pending.get(id) ?? ""));
        if (activeId || pending.has(draftId)) await get().newConversation();
        await get().refreshConversations();
      } finally {
        clearingHistory = false;
      }
    },

    deleteMessage: async (id) => {
      const current = get().activeId;
      if (!current) return;
      try {
        await api.deleteMessage(id);
        unsavedReplies.delete(id);
        set((state) => state.live[current]?.id === id ? { live: exclude(state.live, current) } : {});
        if (get().activeId === current) {
          view += 1;
          set((state) => ({
            messages: state.messages.filter((message) => message.id !== id),
            historyTail: state.historyTail.filter((message) => message.id !== id),
            loadingOlder: false,
            ...(state.historyAnchor === id ? { historyAnchor: null, historyTail: [], highlightMessageId: null } : {}),
          }));
        }
        await get().reloadConversation(current);
        await get().refreshConversations();
      } catch (error) { recordError(error); }
    },

    admissionTarget: (id) => {
      const unknown = uncertain.get(id);
      if (unknown) return unknown;
      const route = Object.entries(get().routes).find(([requestId, route]) =>
        route.conversationId === id && submissions.has(requestId));
      return route ? submissions.get(route[0])?.target ?? null : null;
    },

    send: async (content, images = [], skillId = null) => {
      const id = destination();
      const draft = useDrafts.getState().submissions[id];
      const accepted = Boolean(content.trim() || images.length) &&
        await admit({ mode: "send", content: content.trim(), images, skillId });
      if (!accepted && !busy(id) && !uncertain.has(id) && useDrafts.getState().submissions[id] === draft) {
        useDrafts.getState().finishSubmission(id, false);
      }
      return accepted;
    },

    explain: (content) => admit({ mode: "send", content, skillId: "builtin-explain" }, true),

    generateImage: (content) => admit({ mode: "image", content: content.trim() }),

    retry: async (id) => {
      const state = get();
      const target = state.messages.find((message) => message.id === id)
        ?? state.historyTail.find((message) => message.id === id);
      if (target?.role !== "assistant") return;
      await admit({ mode: target.generationKind === "image" ? "retryImage" : "retry", targetMessageId: id });
    },

    regenerate: async () => {
      const state = get();
      if (state.historyAnchor) return;
      const messages = visibleMessages(state);
      const message = messages[messages.length - 1];
      if (message?.role === "assistant") {
        await admit({
          mode: message.generationKind === "image" ? "retryImage" : "retry",
          targetMessageId: message.id,
          latestOnly: true,
        });
      }
    },

    editAndResend: async (targetMessageId, content) => {
      if (content.trim()) await admit({ mode: "editAndResend", targetMessageId, content: content.trim() });
    },

    cancel: async () => {
      const entry = Object.entries(get().routes).find(([, route]) => route.conversationId === destination());
      if (!entry) return;
      const pending = submissions.get(entry[0]);
      if (pending) pending.cancelRequested = true;
      try {
        if (pending) await api.chatCancel(entry[0], true);
        else await api.chatCancel(entry[0]);
      } catch (error) {
        requestError(entry[0], error);
      }
    },

    setToolsEnabled: (toolsEnabled) => set({ toolsEnabled }),

    approveTool: async (requestId, callId, approved, remember) => {
      const owner = get().routes[requestId]?.conversationId;
      if (!owner) return;
      const matches = (item: PendingApproval) => item.requestId === requestId && item.callId === callId;
      const removed = get().pendingApprovals.find(matches);
      set((state) => ({ pendingApprovals: state.pendingApprovals.filter((item) => !matches(item)) }));
      try {
        if (!await api.chatApproveTool(requestId, callId, approved, remember)) {
          requestError(requestId, "这次审批已经失效，请重新发起。");
        }
      } catch (error) {
        if (removed && get().routes[requestId]) {
          set((state) => ({ pendingApprovals: [...state.pendingApprovals, removed] }));
        }
        requestError(requestId, error);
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
        void get().settleConversation(route);
      }
    },

    settleConversation: async ({ conversationId: id, messageId, userMessageId }) => {
      const live = get().live[id];
      if (!live || live.id !== messageId) return;
      const sameRequest = () => get().live[id] === live && !busy(id);
      if (live.error?.code === "history_write_failed") {
        unsavedReplies.set(messageId, { conversationId: id, message: live });
      }
      const selectedView = view;
      const anchor = get().historyAnchor;
      let rows = get().activeId === id
        ? await readHistory(id, selectedView, anchor ?? undefined, true, sameRequest)
        : null;
      if (!sameRequest()) return;
      if (!rows?.some((message) => message.id === messageId)) {
        try {
          const detail = await api.getConversation(id, messageId);
          if (!sameRequest()) return;
          rows = toUiMessages(detail.messages).map(projectReply);
        } catch (error) {
          if (sameRequest() && get().activeId === id) operationError(id, error);
          return;
        }
      }
      set((state) => {
        if (!sameRequest()) return {};
        const turn = rows?.filter((row) => row.id === messageId || row.id === userMessageId) ?? [];
        const substitute = (message: UiMessage) => turn.find((row) => row.id === message.id) ?? message;
        const decorate = (message: UiMessage) => message.id === messageId
          ? { ...message, tools: live.tools, summarized: live.summarized, trimmed: live.trimmed }
          : message;
        const visible = state.activeId === id;
        const messages = visible ? state.messages.map((message) => decorate(substitute(message))) : state.messages;
        const historyTail = visible && state.historyAnchor
          ? [
              ...state.historyTail.filter((old) => !turn.some((row) => row.id === old.id)),
              ...turn.filter((row) => !messages.some((message) => message.id === row.id)).map(decorate),
            ].sort((left, right) => left.createdAt - right.createdAt)
          : state.historyTail;
        return {
          messages,
          historyTail,
          live: exclude(state.live, id),
        };
      });
      void get().refreshConversations();
    },
  };
});

export function bindChatEvents() {
  return onChatEvent((event) => useChat.getState().handleEvent(event));
}
