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
  pushNotice: (message) => set((s) => ({ notices: [...s.notices, message] })),
  setNotices: (messages) => set({ notices: messages }),
  dismissNotice: (index) =>
    set((s) => ({ notices: s.notices.filter((_, i) => i !== index) })),
}));
