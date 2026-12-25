import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { listen } from "@tauri-apps/api/event";

import { describeError } from "./lib/errors";
import { api } from "./services/api";
import { onChatEvent, startEventBridge } from "./services/events";
import type { AppError, CaptureResult, SelectionAction } from "./types";
import "./styles/selection.css";

type Card =
  | { mode: "actions"; captureId: string }
  | { mode: "translation"; requestId: string; text: string; status: string; pinned: boolean };

function SelectionWindow() {
  const [card, setCard] = useState<Card | null>(null);
  const [busy, setBusy] = useState(false);
  const currentCapture = useRef<string | null>(null);

  useEffect(() => {
    const unsubscribe = onChatEvent((event) => {
      setCard((current) => {
        if (current?.mode !== "translation" || current.requestId !== event.requestId) return current;
        switch (event.type) {
          case "start": return { ...current, status: "翻译中…" };
          case "delta": return { ...current, text: current.text + event.text };
          case "finish": return { ...current, status: "" };
          case "cancelled": return { ...current, status: "已停止" };
          case "error": return { ...current, status: event.message };
          default: return current;
        }
      });
    });
    const listeners = Promise.all([
      startEventBridge("selection"),
      listen<CaptureResult>("capture-result", ({ payload }) => {
        currentCapture.current = payload.captureId;
        setBusy(false);
        setCard({ mode: "actions", captureId: payload.captureId });
      }, { target: "selection" }),
      listen<[string, string]>("selection-translation", ({ payload }) => {
        currentCapture.current = payload[0];
        setCard({ mode: "translation", requestId: payload[1], text: "", status: "等待翻译…", pinned: false });
      }, { target: "selection" }),
      listen<[string, AppError]>("selection-translation-error", ({ payload }) => {
        setCard((current) => current?.mode === "translation" && current.requestId === payload[0]
          ? { ...current, status: describeError(payload[1]) }
          : current);
      }, { target: "selection" }),
    ]);
    void listeners.then(() => api.selectionReady()).catch((error) => {
      setCard({ mode: "translation", requestId: "", text: "", status: describeError(error), pinned: false });
    });
    return () => {
      unsubscribe();
      void listeners.then((items) => items.forEach((remove) => remove())).catch(() => undefined);
    };
  }, []);

  const choose = async (captureId: string, action: SelectionAction) => {
    setBusy(true);
    try {
      await api.selectionAction(captureId, action);
    } catch (error) {
      if (currentCapture.current === captureId && action === "translate") {
        setCard((current) => current?.mode === "translation"
          ? { ...current, status: describeError(error) }
          : current);
      }
    } finally {
      if (currentCapture.current === captureId) setBusy(false);
    }

  };

  if (!card) return null;
  if (card.mode === "translation") {
    const pinLabel = card.pinned ? "取消固定译文" : "固定译文";
    const togglePin = async () => {
      const pinned = !card.pinned;
      try {
        await api.selectionPinTranslation(card.requestId, pinned);
        setCard((current) => current?.mode === "translation" && current.requestId === card.requestId
          ? { ...current, pinned }
          : current);
      } catch (error) {
        setCard((current) => current?.mode === "translation" && current.requestId === card.requestId
          ? { ...current, status: describeError(error) }
          : current);
      }
    };
    return (
      <main className="translation">
        <header>
          <strong>翻译</strong>
          {card.requestId ? (
            <button type="button" title={pinLabel} aria-label={pinLabel} aria-pressed={card.pinned} onClick={() => void togglePin()}>↑</button>
          ) : null}
        </header>
        <div className="translation-content" aria-live="polite">
          {card.text}
          {card.status ? <p role="status">{card.status}</p> : null}
        </div>
      </main>
    );
  }

  return (
    <nav aria-label="划词操作">
      <button disabled={busy} onClick={() => void choose(card.captureId, "translate")}>翻译</button>
      <button disabled={busy} onClick={() => void choose(card.captureId, "explain")}>解释</button>
      <button disabled={busy} onClick={() => void choose(card.captureId, "ask")}>问 AI</button>
    </nav>
  );
}

document.title = "浮语 · 划词";
const root = document.getElementById("root");
if (root) createRoot(root).render(<SelectionWindow />);
