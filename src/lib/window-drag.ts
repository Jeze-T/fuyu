import { useEffect, useRef } from "react";
import { api } from "../services/api";
import { useConfig } from "../stores/config";
import { useUi } from "../stores/ui";

export function useWindowDrag({
  rememberPosition = true,
  onError = () => useUi.getState().pushNotice("无法拖动窗口"),
}: {
  rememberPosition?: boolean;
  onError?: () => void;
} = {}) {
  const dragging = useRef(false);

  useEffect(() => {
    if (!rememberPosition) return;
    const finish = () => {
      if (!dragging.current) return;
      dragging.current = false;
      if (useConfig.getState().config?.rememberWindowPosition) {
        void api.saveWindowPosition().catch(() => undefined);
      }
    };
    window.addEventListener("mouseup", finish);
    return () => window.removeEventListener("mouseup", finish);
  }, [rememberPosition]);

  return (event: React.MouseEvent) => {
    if (event.buttons !== 1) return;
    if ((event.target as HTMLElement).closest("button,input,select,textarea,label,a")) return;
    dragging.current = rememberPosition;
    void api.startWindowDrag().catch(() => {
      dragging.current = false;
      onError();
    });
  };
}
