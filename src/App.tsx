import { useEffect } from "react";

import { Composer } from "./components/Composer";
import { ComparePanel } from "./components/ComparePanel";
import { MessageList } from "./components/MessageList";
import { SettingsPanel } from "./components/SettingsPanel";
import { Sidebar } from "./components/Sidebar";
import { TitleBar } from "./components/TitleBar";
import { Toasts } from "./components/Toasts";
import { api } from "./services/api";
import { useConfig } from "./stores/config";
import { useUi } from "./stores/ui";

export default function App() {
  const expanded = useUi((s) => s.expanded);
  const sidebarHidden = useUi((s) => s.sidebarHidden);
  const settingsOpen = useUi((s) => s.settingsOpen);
  const phase = useUi((s) => s.phase);
  const hideOnBlur = useConfig((s) => s.config?.hideOnBlur ?? true);
  const configLoaded = useConfig((s) => s.loaded);

  // 动画阶段写到 <html> 上，CSS 只认 data-phase，不再关心 React 状态。
  useEffect(() => {
    document.documentElement.dataset.phase = phase;
  }, [phase]);

  // 主窗口所有页面使用同一份失焦策略。
  useEffect(() => {
    if (!configLoaded || !hideOnBlur) return;

    let timer = 0;
    const onBlur = () => {
      if (Date.now() < useUi.getState().blurGuardUntil) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!document.hasFocus()) void api.hideWindowOnBlur();
      }, 180);
    };
    const onFocus = () => window.clearTimeout(timer);

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [hideOnBlur, configLoaded]);

  // Esc 收起设置面板 / 悬浮窗。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      // 设置面板开着就关面板 —— 哪怕焦点在输入框里（用户就是想退出设置）。
      if (useUi.getState().settingsOpen) {
        useUi.getState().closeSettings();
        return;
      }

      // 焦点在输入框里时，Esc 的意思是「取消这次输入」，不是「把窗口藏起来」。
      // 消息编辑框虽然自己 stopPropagation 了，这里再兜一层：
      // 悬浮窗被 Esc 藏掉时，用户正在写的草稿会一起消失。
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (!useUi.getState().expanded) {
        void api.hideWindow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className={`app ${expanded ? "expanded" : "floating"}`}>
      <TitleBar />
      <Toasts />
      <div className="app-body">
        {!sidebarHidden ? <Sidebar /> : null}
        <main className="app-main">
          <MessageList />
          <Composer />
        </main>
      </div>
      {settingsOpen ? <SettingsPanel /> : null}
      <ComparePanel />
    </div>
  );
}
