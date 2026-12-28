import { create } from "zustand";
import type { Attachment } from "../lib/attachments";

export interface DraftImage {
  id: string;
  url: string;
}

interface Draft {
  text: string;
  images: DraftImage[];
  files: Attachment[];
  skillId: string | null;
}

export interface DraftSubmission {
  draft: Draft;
  content: string;
  skillId: string | null;
}

export interface SelectionReference {
  captureId: string;
  text: string;
  reservedBy?: string;
}

export const emptyDraft: Draft = { text: "", images: [], files: [], skillId: null };

interface Drafts {
  conversations: Record<string, Draft>;
  references: SelectionReference[];
  submissions: Record<string, DraftSubmission>;
  retainSubmission: (id: string, submission: DraftSubmission) => void;
  finishSubmission: (id: string, accepted: boolean) => void;
  update: <K extends keyof Draft>(id: string, field: K, value: Draft[K] | ((previous: Draft[K]) => Draft[K])) => void;
  addReference: (reference: SelectionReference) => void;
  removeReference: (id: string) => void;
  reserveReferences: (id: string) => SelectionReference[];
  settleReferences: (id: string, accepted: boolean) => void;
  clearAccepted: (id: string, sent: Draft) => void;
  discard: (id: string) => void;
}

export const useDrafts = create<Drafts>((set, get) => ({
  conversations: {},
  references: [],
  submissions: {},
  retainSubmission: (id, submission) => set((state) => ({
    submissions: { ...state.submissions, [id]: submission },
  })),
  finishSubmission: (id, accepted) => {
    const { submissions, settleReferences, clearAccepted } = get();
    const sent = submissions[id];
    if (!sent) return;
    if (accepted) clearAccepted(id, sent.draft);
    settleReferences(id, accepted);
    set((state) => {
      const submissions = { ...state.submissions };
      delete submissions[id];
      return { submissions };
    });
  },
  update: (id, field, value) => set((state) => {
    const previous = state.conversations[id] ?? emptyDraft;
    const nextValue = typeof value === "function" ? value(previous[field]) : value;
    return { conversations: { ...state.conversations, [id]: { ...previous, [field]: nextValue } } };
  }),
  addReference: (reference) => set((state) => (
    state.references.some(({ captureId }) => captureId === reference.captureId)
      ? {}
      : { references: [...state.references, reference] }
  )),
  removeReference: (id) => set((state) => ({
    references: state.references.filter((item) => item.captureId !== id || item.reservedBy),
  })),
  reserveReferences: (id) => {
    let reserved: SelectionReference[] = [];
    set((state) => {
      const held = state.references.filter((item) => item.reservedBy === id);
      if (held.length) {
        reserved = held;
        return {};
      }
      const references = state.references.map((item) => {
        if (item.reservedBy) return item;
        const next = { ...item, reservedBy: id };
        reserved.push(next);
        return next;
      });
      return { references };
    });
    return reserved;
  },
  settleReferences: (id, accepted) => set((state) => ({
    references: accepted
      ? state.references.filter((item) => item.reservedBy !== id)
      : state.references.map((item) => item.reservedBy === id ? { ...item, reservedBy: undefined } : item),
  })),
  clearAccepted: (id, sent) => set((state) => {
    const current = state.conversations[id] ?? emptyDraft;
    const imageIds = new Set(sent.images.map((image) => image.id));
    return {
      conversations: {
        ...state.conversations,
        [id]: {
          text: current.text === sent.text ? "" : current.text,
          images: current.images.filter((image) => !imageIds.has(image.id)),
          files: current.files.filter((file) => !sent.files.includes(file)),
          skillId: current.skillId === sent.skillId ? null : current.skillId,
        },
      },
    };
  }),
  discard: (id) => set((state) => {
    const conversations = { ...state.conversations };
    delete conversations[id];
    return { conversations };
  }),
}));
