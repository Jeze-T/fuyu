import { expect, it, vi } from "vitest";
import { focusComposer, imagePasteFiles } from "./composer-input";

const image = { type: "image/png" } as File;
const doc = { type: "text/plain" } as File;
const clipboard = (text: string, files: File[]) => ({
  files,
  getData: (type: string) => type === "text/plain" ? text : "",
});

it("网页同时提供文字和图片时，保留浏览器的文本粘贴和光标位置", () => {
  expect(imagePasteFiles(clipboard("网页中文 English", [image]))).toEqual([]);
  expect(imagePasteFiles(clipboard("只有文字", []))).toEqual([]);
});

it("纯图和原有文件粘贴行为不变", () => {
  expect(imagePasteFiles(clipboard("", [image]))).toEqual([image]);
  expect(imagePasteFiles(clipboard("", [image, doc]))).toEqual([image, doc]);
  expect(imagePasteFiles(clipboard("", [doc]))).toEqual([]);
});

it("唤起输入框时保留草稿，设置或对比面板打开时不抢焦点", () => {
  const input = { focus: vi.fn(), value: "尚未发送" };
  focusComposer(input, false, false);
  expect(input.focus).toHaveBeenCalledTimes(1);
  expect(input.value).toBe("尚未发送");
  focusComposer(input, true, false);
  focusComposer(input, false, true);
  expect(input.focus).toHaveBeenCalledTimes(1);
});
