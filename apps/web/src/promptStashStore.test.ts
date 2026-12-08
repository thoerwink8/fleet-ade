import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import { removeLocalStorageItem } from "./hooks/useLocalStorage";
import { createMemoryStorage } from "./lib/storage";

import {
  MAX_STASH_ENTRIES,
  PROMPT_STASH_STORAGE_KEY,
  MAX_STASH_ENTRY_ATTACHMENT_CHARS,
  partitionStashAttachments,
  usePromptStashStore,
  writePromptStashStorageForTest,
  type PromptStashEntry,
} from "./promptStashStore";

function makeEntry(input: {
  id: string;
  prompt?: string;
  attachmentChars?: number;
}): PromptStashEntry {
  return {
    id: input.id,
    createdAt: "2026-07-24T12:00:00.000Z",
    prompt: input.prompt ?? `prompt ${input.id}`,
    attachments:
      input.attachmentChars !== undefined
        ? [
            {
              id: `${input.id}-img`,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: input.attachmentChars,
              dataUrl: "x".repeat(input.attachmentChars),
            },
          ]
        : [],
    droppedImageNames: [],
  };
}

function resetPromptStashStore() {
  usePromptStashStore.setState({ entries: [] });
  writePromptStashStorageForTest("");
  removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
}

describe("partitionStashAttachments", () => {
  it("keeps attachments within the budget and reports dropped names in order", () => {
    const small = {
      id: "a",
      name: "small.png",
      mimeType: "image/png",
      sizeBytes: 10,
      dataUrl: "x".repeat(10),
    };
    const huge = {
      id: "b",
      name: "huge.png",
      mimeType: "image/png",
      sizeBytes: MAX_STASH_ENTRY_ATTACHMENT_CHARS,
      dataUrl: "x".repeat(MAX_STASH_ENTRY_ATTACHMENT_CHARS),
    };
    const alsoSmall = {
      id: "c",
      name: "also-small.png",
      mimeType: "image/png",
      sizeBytes: 10,
      dataUrl: "x".repeat(10),
    };
    const { kept, droppedNames } = partitionStashAttachments([small, huge, alsoSmall]);
    expect(kept.map((attachment) => attachment.id)).toEqual(["a", "c"]);
    expect(droppedNames).toEqual(["huge.png"]);
  });
});

describe("promptStashStore", () => {
  beforeEach(() => {
    resetPromptStashStore();
  });

  afterEach(() => {
    resetPromptStashStore();
  });

  it("keeps a legacy entry without a quoteReply key", () => {
    const oldEntry = makeEntry({ id: "legacy", prompt: "old prompt" });
    writePromptStashStorageForTest(JSON.stringify({ version: 2, state: { entries: [oldEntry] } }));
    expect(usePromptStashStore.getState().entries).toEqual([oldEntry]);
  });

  it("keeps the other entries when one is stashed with a quote the schema rejects", () => {
    const store = usePromptStashStore.getState();
    const kept = makeEntry({ id: "kept", prompt: "earlier entry" });
    store.stashEntry(kept);
    const longQuote = { id: "message-1", text: "x".repeat(600) };
    store.stashEntry({ ...makeEntry({ id: "quoted", prompt: "正文" }), quoteReply: longQuote });
    // Read back from storage alone: a list that fails to decode would come back empty here.
    usePromptStashStore.setState({ entries: [] });
    const quoted = usePromptStashStore.getState().takeEntry("quoted").entry;
    expect(quoted?.prompt).toBe(`> ${"x".repeat(600)}\n\n正文`);
    expect(quoted?.quoteReply).toBeUndefined();
    usePromptStashStore.setState({ entries: [] });
    expect(usePromptStashStore.getState().takeEntry("kept").entry).toEqual(kept);
  });
  it("restores citations and bound comments from a persisted stash", () => {
    const citation = {
      version: 1 as const,
      environmentId: EnvironmentId.make("remote-source"),
      threadId: ThreadId.make("source-thread"),
      messageId: MessageId.make("source-message"),
      text: "A quote to revisit later.",
      comment: "Revisit this tomorrow.\nCheck whether the example still applies.",
      start: 0,
      end: 24,
      prefix: "",
      suffix: " Next.",
    };
    const prompt = `Revisit ${serializeAssistantCitation(citation)}`;
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: { entries: [makeEntry({ id: "citation-stash", prompt })] },
      }),
    );
    const restored = usePromptStashStore.getState().takeEntry("citation-stash").entry;
    expect(restored?.prompt).toBe(prompt);
    expect(
      collectAssistantCitations(restored?.prompt ?? "").map((entry) => entry.citation),
    ).toEqual([citation]);
    expect(usePromptStashStore.getState().takeEntry("citation-stash").entry).toBeNull();
  });

  it("evicts the oldest entry past the cap and returns it", () => {
    const store = usePromptStashStore.getState();
    for (let index = 0; index < MAX_STASH_ENTRIES; index += 1) {
      expect(store.stashEntry(makeEntry({ id: `entry-${index}` })).evicted).toBeNull();
    }
    const { evicted } = store.stashEntry(makeEntry({ id: "overflow" }));
    expect(evicted?.id).toBe("entry-0");
    const entries = usePromptStashStore.getState().entries;
    expect(entries).toHaveLength(MAX_STASH_ENTRIES);
    expect(entries[0]?.id).toBe("overflow");
  });

  // regression: #4787 stashed prompts were lost when switching providers
  it("distinguishes a memory-only write (written, not durable) from a failed one", () => {
    const store = usePromptStashStore.getState();
    const result = store.stashEntry(makeEntry({ id: "memory-only" }));
    expect(result.written).toBe(true);
    expect(result.durable).toBe(false);
    expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
      "memory-only",
    ]);
  });

  it("takeEntry returns images and drop metadata finalized after a menu snapshot", () => {
    const store = usePromptStashStore.getState();
    store.stashEntry({ ...makeEntry({ id: "pending-restore" }), pendingImageCount: 1 });
    const menuSnapshot = usePromptStashStore.getState().entries[0];
    expect(menuSnapshot?.attachments).toEqual([]);

    store.finalizeEntryImages("pending-restore", {
      attachments: [
        {
          id: "img-finalized",
          name: "finalized.webp",
          mimeType: "image/webp",
          sizeBytes: 12,
          dataUrl: "data:image/webp;base64,BBBB",
        },
      ],
      droppedImageNames: ["too-large.png"],
      unreadableImageNames: ["unreadable.png"],
    });

    const { entry: taken } = store.takeEntry("pending-restore");
    expect(taken).not.toBe(menuSnapshot);
    expect(taken).toMatchObject({
      attachments: [
        {
          id: "img-finalized",
          name: "finalized.webp",
        },
      ],
      droppedImageNames: ["too-large.png"],
      unreadableImageNames: ["unreadable.png"],
      pendingImageCount: 0,
    });
  });

  it("preserves uploaded file references without storing file contents", () => {
    const store = usePromptStashStore.getState();
    const file = {
      id: "file-1",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      attachmentId: "pending-report-pdf",
      environmentId: EnvironmentId.make("environment-1"),
    };

    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: { entries: [{ ...makeEntry({ id: "with-file" }), files: [file] }] },
      }),
    );
    store.finalizeEntryImages("with-file", {
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    });

    expect(usePromptStashStore.getState().entries[0]?.files).toEqual([file]);
  });

  it("finalizeEntryImages reports false when the entry was already taken", () => {
    const store = usePromptStashStore.getState();
    store.stashEntry({ ...makeEntry({ id: "racing" }), pendingImageCount: 1 });
    store.takeEntry("racing");

    const { attached } = store.finalizeEntryImages("racing", {
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    });

    expect(attached).toBe(false);
  });

  it("settles a pending count left behind by a crashed or closed session", () => {
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: {
          entries: [{ ...makeEntry({ id: "orphan" }), pendingImageCount: 2 }],
        },
      }),
    );

    const entry = usePromptStashStore.getState().entries[0];
    expect(entry?.pendingImageCount).toBe(0);
    expect(entry?.unreadableImageNames).toHaveLength(2);
  });

  it("ignores an unreadable v1 payload seeded under the current key", () => {
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 1,
        state: { queuesByScopeKey: { "provider:claudeAgent": [] } },
      }),
    );
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });

  // regression: #35010 stashing in one tab erased what another tab stashed after it loaded
  it("keeps an entry another tab stashed after this tab loaded", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./promptStashStore");
      sharedStorage.setItem(
        PROMPT_STASH_STORAGE_KEY,
        JSON.stringify({ version: 2, state: { entries: [makeEntry({ id: "other-tab" })] } }),
      );
      window.dispatchEvent(Object.assign(new Event("storage"), { key: PROMPT_STASH_STORAGE_KEY }));

      thisTab.usePromptStashStore.getState().stashEntry(makeEntry({ id: "this-tab" }));

      const saved = JSON.parse(sharedStorage.getItem(PROMPT_STASH_STORAGE_KEY) as string);
      expect(saved.state.entries.map((entry: PromptStashEntry) => entry.id)).toEqual([
        "this-tab",
        "other-tab",
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("prompt stash context records", () => {
  it("restores the records behind a persisted prompt's chips", () => {
    const records = [
      {
        version: 1 as const,
        contextId: "ctx-1" as never,
        kind: "terminal" as const,
        label: "Terminal 1 line 4",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "boom",
      },
    ];
    writePromptStashStorageForTest(
      JSON.stringify({
        version: 2,
        state: {
          entries: [
            {
              id: "entry-records",
              createdAt: "2026-01-01T00:00:00.000Z",
              prompt: "see [Terminal 1 line 4](t3-context://v1/terminal/ctx-1)",
              attachments: [],
              droppedImageNames: [],
              records,
            },
          ],
        },
      }),
    );
    const taken = usePromptStashStore.getState().takeEntry("entry-records");
    expect(taken.entry?.records).toEqual(records);
  });
});

describe("promptStashStore overflow, quota fallback, and undo restore", () => {
  beforeEach(() => {
    usePromptStashStore.setState({ entries: [], stashSeq: 0 });
    writePromptStashStorageForTest("");
    removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
  });

  afterEach(() => {
    usePromptStashStore.setState({ entries: [], stashSeq: 0 });
    writePromptStashStorageForTest("");
    removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
  });

  it("keeps existing entries instead of evicting the oldest when overflow is keep", () => {
    const store = usePromptStashStore.getState();
    for (let index = 0; index < MAX_STASH_ENTRIES; index += 1) {
      store.stashEntry(makeEntry({ id: `entry-${index}` }));
    }
    const result = store.stashEntry(makeEntry({ id: "overflow-keep" }), { overflow: "keep" });
    expect(result.written).toBe(true);
    expect(result.evicted).toBeNull();
    expect(result.overflowed).toBe(true);

    const entries = usePromptStashStore.getState().entries;
    expect(entries).toHaveLength(MAX_STASH_ENTRIES + 1);
    expect(entries[0]?.id).toBe("overflow-keep");
    expect(entries.at(-1)?.id).toBe("entry-0");
  });

  it("keeps the entry in memory when localStorage rejects writes and keepInMemoryOnWriteFailure is set", async () => {
    const throwingStorage = {
      get length() {
        return 0;
      },
      clear: () => {},
      key: () => null,
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
    };
    vi.stubGlobal("localStorage", throwingStorage);
    vi.resetModules();
    try {
      const mod = await import("./promptStashStore");
      const store = mod.usePromptStashStore.getState();

      const rejected = store.stashEntry(makeEntry({ id: "rejected" }));
      expect(rejected.written).toBe(false);
      expect(mod.usePromptStashStore.getState().entries).toEqual([]);

      const kept = store.stashEntry(makeEntry({ id: "kept-in-memory" }), {
        overflow: "keep",
        keepInMemoryOnWriteFailure: true,
      });
      expect(kept.written).toBe(true);
      expect(kept.durable).toBe(false);
      expect(kept.evicted).toBeNull();
      expect(mod.usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
        "kept-in-memory",
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("restores deleted entries to their original position even across consecutive deletes", () => {
    const store = usePromptStashStore.getState();
    const entryC = makeEntry({ id: "entry-c" });
    const entryB = makeEntry({ id: "entry-b" });
    const entryA = makeEntry({ id: "entry-a" });
    store.stashEntry(entryC);
    store.stashEntry(entryB);
    store.stashEntry(entryA);
    expect(usePromptStashStore.getState().entries.map((e) => e.id)).toEqual([
      "entry-a",
      "entry-b",
      "entry-c",
    ]);

    // Delete B then A, then undo A then B.
    const takenB = store.takeEntry("entry-b");
    const takenA = store.takeEntry("entry-a");
    expect(takenB.entry?.id).toBe("entry-b");
    expect(takenA.entry?.id).toBe("entry-a");
    expect(usePromptStashStore.getState().entries.map((e) => e.id)).toEqual(["entry-c"]);

    expect(store.insertEntry(takenA.entry!, takenA.anchor).inserted).toBe(true);
    expect(store.insertEntry(takenB.entry!, takenB.anchor).inserted).toBe(true);
    expect(usePromptStashStore.getState().entries.map((e) => e.id)).toEqual([
      "entry-a",
      "entry-b",
      "entry-c",
    ]);

    // Duplicate insert of existing id is a no-op.
    expect(store.insertEntry(takenB.entry!, takenB.anchor).inserted).toBe(false);

    // Delete A then B, insert a newer entry at top, then undo B then A.
    const takenA2 = store.takeEntry("entry-a");
    const takenB2 = store.takeEntry("entry-b");
    store.stashEntry(makeEntry({ id: "entry-new" }));
    expect(store.insertEntry(takenB2.entry!, takenB2.anchor).inserted).toBe(true);
    expect(store.insertEntry(takenA2.entry!, takenA2.anchor).inserted).toBe(true);
    expect(usePromptStashStore.getState().entries.map((e) => e.id)).toEqual([
      "entry-new",
      "entry-a",
      "entry-b",
      "entry-c",
    ]);
  });

  it("increments stashSeq only on stashEntry, not on takeEntry or insertEntry", () => {
    const store = usePromptStashStore.getState();
    const initialSeq = usePromptStashStore.getState().stashSeq;
    store.stashEntry(makeEntry({ id: "seq-1" }));
    expect(usePromptStashStore.getState().stashSeq).toBe(initialSeq + 1);
    const taken = store.takeEntry("seq-1");
    expect(usePromptStashStore.getState().stashSeq).toBe(initialSeq + 1);
    store.insertEntry(taken.entry!, taken.anchor);
    expect(usePromptStashStore.getState().stashSeq).toBe(initialSeq + 1);
  });
});
