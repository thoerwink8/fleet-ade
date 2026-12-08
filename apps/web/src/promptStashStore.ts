import { ComposerContextRecord, ForwardCompatibleArray } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import {
  PersistedComposerFileAttachment,
  PersistedComposerImageAttachment,
} from "./composerDraftStore";
import { createMemoryStorage, type StateStorage } from "./lib/storage";
import { QuoteReply, prefixQuoteReply } from "./components/chat/quoteReply.logic";

export const PROMPT_STASH_STORAGE_KEY = "t3code:prompt-stash:v2";
const LEGACY_PROMPT_STASH_STORAGE_KEY = "t3code:prompt-stash:v1";
const PROMPT_STASH_STORAGE_VERSION = 2;

export const MAX_STASH_ENTRIES = 20;
// Share localStorage's ~5MB quota with drafts; record oversized attachments in droppedImageNames.
export const MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000;

const StashEntrySchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(PersistedComposerFileAttachment)),
  droppedImageNames: Schema.Array(Schema.String),
  unreadableImageNames: Schema.optionalKey(Schema.Array(Schema.String)),
  pendingImageCount: Schema.optionalKey(Schema.Number),
  records: Schema.optionalKey(ForwardCompatibleArray(ComposerContextRecord)),
  quoteReply: Schema.optionalKey(QuoteReply),
});
export type PromptStashEntry = typeof StashEntrySchema.Type;

export interface StashRestoreAnchor {
  readonly index: number;
  readonly beforeId: string | null;
  readonly afterId: string | null;
}

export interface StashEntryOptions {
  /** `"keep"` retains older entries past `MAX_STASH_ENTRIES` instead of silently dropping the oldest. */
  readonly overflow?: "evict" | "keep";
  /** Keeps the entry in memory if browser storage rejects the write, so user text is never dropped. */
  readonly keepInMemoryOnWriteFailure?: boolean;
}

const PersistedPromptStashState = Schema.Struct({
  entries: Schema.Array(StashEntrySchema),
});
type PersistedPromptStashState = typeof PersistedPromptStashState.Type;

const decodePersistedPromptStashState = Schema.decodeUnknownSync(PersistedPromptStashState);
const isStorableQuoteReply = Schema.is(QuoteReply);

/**
 * Every stash write passes here. A quote the schema would reject (one past the length cap, say)
 * rides in the text instead: stored as is, it would fail the whole list on the next read.
 */
function withStorableQuote(entry: PromptStashEntry): PromptStashEntry {
  if (entry.quoteReply === undefined || isStorableQuoteReply(entry.quoteReply)) return entry;
  const { quoteReply, ...rest } = entry;
  return { ...rest, prompt: prefixQuoteReply(quoteReply, entry.prompt) };
}

// Encoders cannot survive reload; clear orphaned counts so entries remain restorable.
function clearOrphanedPendingImages(
  entries: ReadonlyArray<PromptStashEntry>,
): ReadonlyArray<PromptStashEntry> {
  return entries.map((entry) => {
    if (!entry.pendingImageCount) return entry;
    const lostCount = entry.pendingImageCount;
    return {
      ...entry,
      pendingImageCount: 0,
      unreadableImageNames: [
        ...(entry.unreadableImageNames ?? []),
        ...Array.from(
          { length: lostCount },
          (_, index) => `image ${index + 1} (not saved before reload)`,
        ),
      ],
    };
  });
}

export function partitionStashAttachments(
  attachments: ReadonlyArray<PersistedComposerImageAttachment>,
): {
  kept: PersistedComposerImageAttachment[];
  droppedNames: string[];
} {
  const kept: PersistedComposerImageAttachment[] = [];
  const droppedNames: string[] = [];
  let usedChars = 0;
  for (const attachment of attachments) {
    if (usedChars + attachment.dataUrl.length > MAX_STASH_ENTRY_ATTACHMENT_CHARS) {
      droppedNames.push(attachment.name);
      continue;
    }
    usedChars += attachment.dataUrl.length;
    kept.push(attachment);
  }
  return { kept, droppedNames };
}

// Accessing localStorage itself can throw SecurityError before get/set.
function resolveBaseStorage(): { storage: StateStorage; durable: boolean } {
  try {
    if (typeof localStorage !== "undefined") {
      return { storage: localStorage, durable: true };
    }
  } catch {}
  return { storage: createMemoryStorage(), durable: false };
}

const { storage: baseStashStorage, durable: storageIsDurable } = resolveBaseStorage();

// Clear the composer only after a durable write; debounce cannot confirm durability.
function persistEntries(entries: ReadonlyArray<PromptStashEntry>): {
  written: boolean;
  durable: boolean;
} {
  try {
    baseStashStorage.setItem(
      PROMPT_STASH_STORAGE_KEY,
      JSON.stringify({
        version: PROMPT_STASH_STORAGE_VERSION,
        state: { entries },
      }),
    );
    return { written: true, durable: storageIsDurable };
  } catch (error) {
    console.error("[PROMPT-STASH] Could not persist stash (storage quota?).", error);
    return { written: false, durable: false };
  }
}

function readPersistedEntries(): ReadonlyArray<PromptStashEntry> | null {
  try {
    const raw = baseStashStorage.getItem(PROMPT_STASH_STORAGE_KEY);
    if (typeof raw !== "string" || raw.length === 0) return null;
    const parsed: unknown = JSON.parse(raw);
    const state = (parsed as { state?: unknown } | null)?.state;
    if (!state) return null;
    return clearOrphanedPendingImages(decodePersistedPromptStashState(state).entries);
  } catch {
    return null;
  }
}

/** Starts each write from storage so entries other tabs stashed or took are not overwritten. */
function latestEntries(memory: ReadonlyArray<PromptStashEntry>): ReadonlyArray<PromptStashEntry> {
  const stored = readPersistedEntries();
  if (!stored) return memory;
  const memoryById = new Map(memory.map((entry) => [entry.id, entry]));
  return stored.map((entry) => memoryById.get(entry.id) ?? entry);
}

function resolveAnchorInsertIndex(
  entries: ReadonlyArray<PromptStashEntry>,
  anchor: StashRestoreAnchor | null | undefined,
): number {
  if (!anchor) return 0;
  if (anchor.beforeId !== null) {
    const beforeIndex = entries.findIndex((candidate) => candidate.id === anchor.beforeId);
    if (beforeIndex >= 0) return beforeIndex;
  }
  if (anchor.afterId !== null) {
    const afterIndex = entries.findIndex((candidate) => candidate.id === anchor.afterId);
    if (afterIndex >= 0) return afterIndex + 1;
  }
  return Math.min(Math.max(0, anchor.index), entries.length);
}

interface PromptStashStoreState {
  entries: ReadonlyArray<PromptStashEntry>;
  /** Incremented only when a new entry is stashed, driving the badge pulse across manual and automatic stashes. */
  stashSeq: number;
  stashEntry: (
    entry: PromptStashEntry,
    options?: StashEntryOptions,
  ) => {
    evicted: PromptStashEntry | null;
    overflowed: boolean;
    /** False when the write failed outright (e.g. quota) and keepInMemoryOnWriteFailure was not requested. */
    written: boolean;
    /** False for failed writes or in-memory fallback; the entry will not survive reload. */
    durable: boolean;
  };
  /** durable=false means removal was not persisted and reload would restore the entry. */
  takeEntry: (entryId: string) => {
    entry: PromptStashEntry | null;
    durable: boolean;
    anchor: StashRestoreAnchor | null;
  };
  insertEntry: (
    entry: PromptStashEntry,
    anchor?: StashRestoreAnchor | null,
  ) => {
    inserted: boolean;
    written: boolean;
    durable: boolean;
  };
  /** attached=false means the entry disappeared while encoding, so images could not be saved. */
  finalizeEntryImages: (
    entryId: string,
    images: {
      attachments: ReadonlyArray<PersistedComposerImageAttachment>;
      droppedImageNames: ReadonlyArray<string>;
      unreadableImageNames: ReadonlyArray<string>;
    },
  ) => { attached: boolean; durable: boolean };
}

export const usePromptStashStore = create<PromptStashStoreState>()((set, get) => ({
  entries: [],
  stashSeq: 0,
  stashEntry: (entry, options) => {
    const overflow = options?.overflow ?? "evict";
    const nextEntries = [withStorableQuote(entry), ...latestEntries(get().entries)];
    const evicted =
      overflow === "evict" && nextEntries.length > MAX_STASH_ENTRIES
        ? (nextEntries.pop() ?? null)
        : null;
    const overflowed = nextEntries.length > MAX_STASH_ENTRIES;
    const { written, durable } = persistEntries(nextEntries);
    // Manual stashes leave the composer intact when storage rejects writes; auto-stashes keep memory state.
    if (!written && options?.keepInMemoryOnWriteFailure !== true) {
      return { evicted: null, overflowed: false, written: false, durable: false };
    }
    set((state) => ({ entries: nextEntries, stashSeq: state.stashSeq + 1 }));
    return {
      evicted,
      overflowed,
      written: true,
      durable: written ? durable : false,
    };
  },
  takeEntry: (entryId) => {
    const entries = latestEntries(get().entries);
    const index = entries.findIndex((candidate) => candidate.id === entryId);
    const entry = index === -1 ? null : entries[index]!;
    if (!entry) return { entry: null, durable: true, anchor: null };
    const anchor: StashRestoreAnchor = {
      index,
      beforeId: entries[index + 1]?.id ?? null,
      afterId: entries[index - 1]?.id ?? null,
    };
    const nextEntries = entries.filter((candidate) => candidate.id !== entryId);
    const { durable } = persistEntries(nextEntries);
    set(() => ({ entries: nextEntries }));
    return { entry, durable, anchor };
  },
  insertEntry: (entry, anchor) => {
    const entries = latestEntries(get().entries);
    if (entries.some((candidate) => candidate.id === entry.id)) {
      return { inserted: false, written: true, durable: storageIsDurable };
    }
    const targetIndex = resolveAnchorInsertIndex(entries, anchor);
    const nextEntries = [
      ...entries.slice(0, targetIndex),
      withStorableQuote(entry),
      ...entries.slice(targetIndex),
    ];
    const { written, durable } = persistEntries(nextEntries);
    set(() => ({ entries: nextEntries }));
    return { inserted: true, written, durable };
  },
  finalizeEntryImages: (entryId, images) => {
    const entries = latestEntries(get().entries);
    const index = entries.findIndex((candidate) => candidate.id === entryId);
    const existing = index === -1 ? undefined : entries[index];
    if (!existing) return { attached: false, durable: true };
    const nextEntries = [...entries];
    nextEntries[index] = {
      ...existing,
      attachments: images.attachments,
      droppedImageNames: images.droppedImageNames,
      unreadableImageNames: images.unreadableImageNames,
      pendingImageCount: 0,
    };
    const { durable } = persistEntries(nextEntries);
    set(() => ({ entries: nextEntries }));
    return { attached: true, durable };
  },
}));

{
  try {
    baseStashStorage.removeItem(LEGACY_PROMPT_STASH_STORAGE_KEY);
  } catch {}
  const persisted = readPersistedEntries();
  if (persisted) {
    usePromptStashStore.setState({ entries: persisted });
  }
}

export function writePromptStashStorageForTest(raw: string): void {
  baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, raw);
  usePromptStashStore.setState({ entries: readPersistedEntries() ?? [] });
}
