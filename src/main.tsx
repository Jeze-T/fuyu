import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

if (isTauri() && getCurrentWebviewWindow().label === "selection") {
  void import("./selection-window");
} else {
  void import("./main-window");
}
