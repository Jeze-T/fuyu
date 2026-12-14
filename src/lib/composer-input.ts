/** 交给附件逻辑的文件。返回空数组时保留浏览器默认粘贴。 */
export function imagePasteFiles(data: { files: ArrayLike<File>; getData(type: string): string }): File[] {
  // 浏览器复制网页时可能同时携带图片。让 textarea 自行插入原文，保留撤销记录。
  if (data.getData("text/plain").length > 0) return [];
  const files = Array.from(data.files);
  return files.some((file) => file.type.startsWith("image/")) ? files : [];
}

export function focusComposer(
  input: Pick<HTMLTextAreaElement, "focus"> | null,
  settingsOpen: boolean,
  compareOpen: boolean,
) {
  if (!settingsOpen && !compareOpen) input?.focus();
}
