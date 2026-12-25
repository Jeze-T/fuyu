import { useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../services/api";
import { useConfig } from "../stores/config";
import { useUi } from "../stores/ui";

export function useWindowDrag() {
  const dragging = useRef(false);

  useEffect(() => {
    const finish = () => {
      if (!dragging.current) return;
      dragging.current = false;
      if (useConfig.getState().config?.rememberWindowPosition) {
        void api.saveWindowPosition().catch(() => undefined);
      }
    };
    window.addEventListener("mouseup", finish);
    return () => window.removeEventListener("mouseup", finish);
  }, []);

  return (event: React.MouseEvent) => {
    if (event.buttons !== 1) return;
    if ((event.target as HTMLElement).closest("button,input,select,textarea,label,a")) return;
    dragging.current = true;
    void getCurrentWindow().startDragging().catch(() => {
      dragging.current = false;
      useUi.getState().pushNotice("无法拖动窗口");
    });
  };
}
