import { create } from "zustand";

interface UiStore {
  /** 悬浮模式（false）还是完整模式（true）。 */
  expanded: boolean;
  settingsOpen: boolean;
  /** 完整模式下是否隐藏历史侧栏。 */
  sidebarHidden: boolean;
  /** 入场 / 退场动画阶段。 */
  phase: "hidden" | "entering" | "shown" | "leaving";
  /** 快捷键注册失败等信息。 */
  notices: string[];
  /**
   * 在这个时间点之前忽略窗口失焦事件。
   *
   * 程序化 `show()` 之后系统会立刻送来一次 blur，若不屏蔽，用户按
   * Alt+Space 唤出的窗口会在同一帧被自己的「失焦隐藏」逻辑关掉 ——
   * 表现为「窗口一闪而过」。
   */
  blurGuardUntil: number;
  captureId: string | null;
  captureError: string | null;
  startCapture: (id: string) => void;
  setCaptureError: (id: string, message: string | null) => void;

  setExpanded: (expanded: boolean) => void;
  openSettings: () => void;
  closeSettings: () => void;
  toggleSidebar: () => void;
  hideSidebar: () => void;
  setPhase: (phase: UiStore["phase"]) => void;
  guardBlur: (ms: number) => void;
  pushNotice: (message: string) => void;
  setNotices: (messages: string[]) => void;
  dismissNotice: (index: number) => void;
}

export const useUi = create<UiStore>((set) => ({
  expanded: false,
  settingsOpen: false,
  sidebarHidden: true,
  phase: "hidden",
  notices: [],
  blurGuardUntil: 0,
  captureId: null,
  captureError: null,
  startCapture: (captureId) => set({ captureId, captureError: null }),
  setCaptureError: (id, captureError) => set((state) => state.captureId === id ? { captureError } : {}),

  setExpanded: (expanded) => set({ expanded }),
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
  toggleSidebar: () => set((s) => ({ sidebarHidden: !s.sidebarHidden })),
  hideSidebar: () => set({ sidebarHidden: true }),
  setPhase: (phase) => set({ phase }),
  guardBlur: (ms) => set({ blurGuardUntil: Date.now() + ms }),
  pushNotice: (message) => set((s) => ({ notices: [...s.notices, message] })),
  setNotices: (messages) => set({ notices: messages }),
  dismissNotice: (index) =>
    set((s) => ({ notices: s.notices.filter((_, i) => i !== index) })),
}));
