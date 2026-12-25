import type { Conversation } from "../types";

export function groupConversations(conversations: Conversation[], now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const recent = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  const groups = [
    { name: "置顶", items: [] as Conversation[] },
    { name: "今天", items: [] as Conversation[] },
    { name: "最近七天", items: [] as Conversation[] },
    { name: "更早", items: [] as Conversation[] },
  ];
  for (const conversation of conversations) {
    const group = conversation.pinned ? 0 : conversation.updatedAt >= today ? 1 : conversation.updatedAt >= recent ? 2 : 3;
    groups[group].items.push(conversation);
  }
  return groups.filter((group) => group.items.length > 0);
}
