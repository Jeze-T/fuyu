import { useEffect, useRef, useState } from "react";

import { useWindowDrag } from "../lib/window-drag";
import { api } from "../services/api";
import type { SelectionPronunciation } from "../types";

export interface TranslationView {
  requestId: string;
  source: string;
  lookupWord: string | null;
  text: string;
  status: string;
  pinned: boolean;
}

function speechLanguage(text: string): string | undefined {
  if (/\p{Script=Han}/u.test(text)) return "zh-CN";
  if (/[A-Za-z]/.test(text)) return "en-US";
  return undefined;
}

const PRONUNCIATION_LABELS = { "en-GB": "英式", "en-US": "美式" };

export function SelectionTranslation({ card, togglePin }: { card: TranslationView; togglePin: () => void }) {
  const speech = useRef<SpeechSynthesisUtterance | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [speechError, setSpeechError] = useState("");
  const [pronunciations, setPronunciations] = useState<SelectionPronunciation[] | null>();
  const [lookingUp, setLookingUp] = useState(false);
  const [dragError, setDragError] = useState("");
  const onDragStart = useWindowDrag({
    rememberPosition: false,
    onError: () => setDragError("无法拖动译文窗口"),
  });

  const lookup = async () => {
    setLookingUp(true);
    try {
      setPronunciations(await api.selectionLookupPronunciations(card.requestId));
    } catch {
      setPronunciations(null);
    } finally {
      setLookingUp(false);
    }
  };

  useEffect(() => () => {
    if (speech.current) {
      speech.current = null;
      window.speechSynthesis.cancel();
    }
  }, []);

  const toggleSpeech = (id: string, text: string, locale = speechLanguage(text)) => {
    setSpeechError("");
    const synth = window.speechSynthesis;
    if (!synth) {
      setSpeechError("当前环境无法使用系统朗读");
      return;
    }
    if (speech.current) {
      speech.current = null;
      synth.cancel();
    }
    if (playing === id) {
      setPlaying(null);
      return;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    if (locale) {
      utterance.lang = locale;
      utterance.voice = synth.getVoices().find((voice) => voice.localService && voice.lang === locale) ?? null;
    }
    const finish = (error?: string) => {
      if (speech.current !== utterance) return;
      speech.current = null;
      setPlaying(null);
      if (error && error !== "canceled" && error !== "interrupted") {
        setSpeechError("系统朗读失败，请检查 Windows 对应语言的语音设置");
      }
    };
    utterance.onend = () => finish();
    utterance.onerror = (event) => finish(event.error);
    speech.current = utterance;
    setPlaying(id);
    synth.speak(utterance);
  };

  const pinLabel = card.pinned ? "取消固定译文" : "固定译文";
  const lookupWord = card.lookupWord;
  return (
    <main className="translation">
      <header onMouseDown={onDragStart}>
        <strong>翻译</strong>
        {card.requestId ? (
          <div className="translation-actions">
            <button type="button" aria-pressed={playing === "source"} onClick={() => toggleSpeech("source", card.source)}>
              {playing === "source" ? "停止原文" : "朗读原文"}
            </button>
            <button type="button" disabled={!card.text.trim()} aria-pressed={playing === "result"} onClick={() => toggleSpeech("result", card.text)}>
              {playing === "result" ? "停止译文" : "朗读译文"}
            </button>
            <button type="button" className="translation-pin" title={pinLabel} aria-label={pinLabel} aria-pressed={card.pinned} onClick={togglePin}>↑</button>
          </div>
        ) : null}
      </header>
      <div className="translation-content">
        {lookupWord ? (
          <div className="pronunciation" aria-label="单词音标">
            <strong className="pronunciation-word">{lookupWord}</strong>
            {pronunciations?.map(({ ipa, locale }, index) => {
              const id = `pronunciation-${index}`;
              const label = locale ? PRONUNCIATION_LABELS[locale] : null;
              return (
                <div className="pronunciation-row" key={id}>
                  <span>{label ? `${label} ` : ""}{ipa}</span>
                  <button type="button" aria-label={playing === id ? "停止朗读单词" : `用系统语音朗读单词${label ? `（${label}音标）` : ""}`} aria-pressed={playing === id}
                    onClick={() => toggleSpeech(id, lookupWord, locale ?? "en-US")}>
                    {playing === id ? "停止" : "朗读"}
                  </button>
                </div>
              );
            })}
            {pronunciations?.length === 0 ? <p role="status">暂未查到音标</p> : null}
            {pronunciations === null && !lookingUp ? <p role="status">音标查询失败，可以重试</p> : null}
            {pronunciations == null ? (
              <div className="pronunciation-row">
                <button type="button" disabled={lookingUp} onClick={() => void lookup()}>
                  {lookingUp ? "查询音标…" : "联网查音标"}
                </button>
                <small>Free Dictionary API</small>
              </div>
            ) : null}
          </div>
        ) : null}
        {speechError ? <p role="status">{speechError}</p> : null}
        {dragError ? <p role="status">{dragError}</p> : null}
        <div aria-live="polite">
          {card.text}
          {card.status ? <p role="status">{card.status}</p> : null}
        </div>
      </div>
    </main>
  );
}
