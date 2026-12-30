import { api } from "../services/api";
import { useWindowDrag } from "../lib/window-drag";
import { currentConversation, useChat } from "../stores/chat";
import { useConfig } from "../stores/config";
import { useUi } from "../stores/ui";

/**
 * 无边框窗口的自绘标题栏。
 *
 * 使用系统的原生窗口拖动，保留不同显示缩放比例下的移动精度。
 */
export function TitleBar() {
  const expanded = useUi((s) => s.expanded);
  const setExpanded = useUi((s) => s.setExpanded);
  const openSettings = useUi((s) => s.openSettings);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const sidebarHidden = useUi((s) => s.sidebarHidden);
  const newConversation = useChat((s) => s.newConversation);

  const onDragStart = useWindowDrag();
  const alwaysOnTop = useConfig((s) => s.config?.alwaysOnTop ?? false);
  const patch = useConfig((s) => s.patch);
  const activeTitle = useChat((s) => currentConversation(s)?.title);

  const switchMode = async (next: boolean) => {
    try {
      await api.setWindowMode(next);
      setExpanded(next);
    } catch {
      useUi.getState().pushNotice("切换窗口模式失败");
    }
  };

  return (
    <header className="titlebar" onMouseDown={onDragStart}>
      <button
          className="icon-button"
          title={sidebarHidden ? "显示历史" : "隐藏历史"}
          onClick={(e) => {
            e.stopPropagation();
            toggleSidebar();
          }}
        >
          ☰
        </button>
      <span className="brand" title={activeTitle}>{activeTitle ?? "浮语"}</span>

      {expanded ? (
        <button
          className="ghost-button"
          onClick={(e) => {
            e.stopPropagation();
            void newConversation();
          }}
        >
          + 新对话
        </button>
      ) : null}

      <div className="titlebar-spacer" />

      <button
        className="icon-button"
        title={alwaysOnTop ? "取消置顶" : "窗口置顶"}
        aria-pressed={alwaysOnTop}
        onClick={() => void patch({ alwaysOnTop: !alwaysOnTop }).catch(() => undefined)}
      >
        ↑
      </button>

      <button
        className="icon-button"
        title={expanded ? "收起为悬浮窗" : "展开完整模式"}
        onClick={(e) => {
          e.stopPropagation();
          void switchMode(!expanded);
        }}
      >
        {expanded ? "⤡" : "⤢"}
      </button>
      <button
        className="icon-button"
        title="设置"
        onClick={(e) => {
          e.stopPropagation();
          openSettings();
        }}
      >
        ⚙
      </button>
      <button
        className="icon-button"
        title="隐藏（Alt+Space 唤回）"
        onClick={(e) => {
          e.stopPropagation();
          void api.hideWindow();
        }}
      >
        ✕
      </button>
    </header>
  );
}
