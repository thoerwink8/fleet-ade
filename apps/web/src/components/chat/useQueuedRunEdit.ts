import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
} from "@t3tools/client-runtime/queued-run-edit";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type ComposerContextRecord,
  type EnvironmentContextRecord,
  type ResponseContextRecord,
  type EnvironmentId,
  type MessageId,
  type OrchestrationMessageContext,
  type PreviewAnnotationPayload,
  type RunId,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  restoreAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import type { RefObject } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import {
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { prefixQuoteReply, splitCarriedQuote, type QuoteReply } from "./quoteReply.logic";
import { buildMessageContext, isResponseContextRecord } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { formatAutoStashNoticeDescription } from "./composerAutoStash";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";
import { reportComposerSendFailure } from "./composerSendFailureStore";
import { prepareQueuedEditAttachments, recoverQueuedMessageEdit } from "./queuedMessageEdit";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";

interface EditingQueuedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  /** Removing a server attachment changes the message even when the draft looks untouched. */
  readonly removedExistingAttachment?: true;
}

// Keyed by the route thread, so an edit survives navigating away and back.
const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
});

interface QueuedRunEditContent {
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
  readonly replyTo?: ResponseContextRecord | null;
  readonly quoteReply?: QuoteReply | null;
}

const isDraftOwnedRecord = (record: ComposerContextRecord) =>
  record.kind === "thread" || record.kind === "environment";

async function submitQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly editing: EditingQueuedRun;
  readonly content: QueuedRunEditContent;
  readonly editQueuedRun: ReturnType<typeof useEditQueuedRunCommand>;
}): Promise<string | null> {
  const { environmentId, draftTarget, editing, content } = input;
  const editText = content.prompt.trim();
  const newAttachments = [...content.images, ...content.files];
  const uploadFiles = async (files: ReadonlyArray<ComposerFileAttachment>) => {
    const validateFiles = () => {
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
      const reason = fileAttachmentCapabilityBlockReason({
        files,
        attachmentUploadsCapabilityKnown: config !== null,
        supportsAttachmentUploads: config !== null,
        maxFileAttachmentBytes:
          config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
      });
      if (reason !== null) throw new Error(reason);
    };
    validateFiles();
    for (const file of files) startAttachmentUpload({ environmentId, image: file, draftTarget });
    await awaitAttachmentUploads(files.map((file) => file.id));
    validateFiles();
    const uploaded = getUploadedAttachments({ environmentId, images: files });
    if (uploaded === null) throw new Error("保存前请重试或移除上传失败的附件。");
    return uploaded;
  };
  try {
    const uploads = await prepareQueuedEditAttachments({
      existingAttachments: editing.existingAttachments,
      images: content.images,
      files: content.files,
      readImage: readFileAsDataUrl,
      uploadFiles,
    });
    // The edit draft owns thread and machine mentions, so a chip removed while editing is dropped.
    const keptRecords = (editing.context?.records ?? []).filter(
      (record) =>
        !isDraftOwnedRecord(record) &&
        (!("attachmentId" in record) ||
          editing.existingAttachments.some((attachment) => attachment.id === record.attachmentId)),
    );
    const newRecords =
      buildMessageContext({
        terminalContexts: content.terminalContexts.filter(
          (context) => context.text.trim().length > 0,
        ),
        reviewComments: content.reviewComments,
        previewAnnotations: content.previewAnnotations,
        threadContexts: content.threadContexts,
        environmentContexts: content.environmentContexts,
        replyTo: content.replyTo ?? null,
        attachments: newAttachments.map((attachment, index) => ({
          attachment,
          attachmentId: uploads[editing.existingAttachments.length + index]?.id ?? attachment.id,
        })),
      })?.records ?? [];
    const result = await input.editQueuedRun({
      environmentId,
      input: {
        threadId: editing.threadId,
        runId: editing.runId,
        text: restoreAttachmentOnlyBootstrapPrompt(
          prefixQuoteReply(content.quoteReply ?? null, editText),
          uploads.length > 0,
        ),
        edit: {
          messageId: editing.messageId,
          attachments: uploads,
          context: {
            version: 1,
            records: [
              ...new Map(
                [...keptRecords, ...newRecords].map(
                  (record) => [record.contextId, record] as const,
                ),
              ).values(),
            ],
          },
        },
      },
    });
    return result._tag === "Failure" ? "无法保存编辑后的排队消息。" : null;
  } catch (error) {
    return error instanceof Error ? error.message : "无法保存编辑后的排队消息。";
  }
}

function useEditQueuedRunCommand() {
  return useAtomCommand(threadEnvironment.editQueuedRun, { reportFailure: false });
}

/** Edits preserve the thread draft; attachment removals stay local until save. */
export function useQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
}) {
  const {
    environmentId,
    routeThreadRef,
    threadDraftTarget,
    activeThreadId,
    serverProjection,
    promptRef,
    composerRef,
  } = input;
  const editQueuedRunCommand = useEditQueuedRunCommand();
  const editKey = scopedThreadKey(routeThreadRef);
  const storedEdit = useAtomValue(queuedRunEdits.atom)[editKey] ?? null;
  const editing = activeThreadId === null ? null : storedEdit;
  const isSaving = useAtomValue(queuedRunEdits.savingAtom)[editKey] === true;
  const draftTarget =
    editing === null ? threadDraftTarget : queuedRunEditDraftId(routeThreadRef, editing.runId);

  const imageResources = (editing?.existingAttachments ?? [])
    .filter((attachment) => attachment.type === "image")
    .map((attachment) => ({ _tag: "attachment" as const, attachmentId: attachment.id }));
  const imageUrls = useAssetUrls(environmentId, imageResources);
  const urlByAttachmentId = new Map(
    imageResources.map((resource, index) => [resource.attachmentId, imageUrls[index] ?? null]),
  );
  const editingAttachments =
    editing === null
      ? null
      : editing.existingAttachments.map((attachment) => ({
          attachment,
          url: urlByAttachmentId.get(attachment.id) ?? null,
        }));

  const focusComposerSoon = () => {
    window.requestAnimationFrame(() => composerRef.current?.focusAtEnd());
  };
  const clearEditDraft = (runId: RunId) =>
    useComposerDraftStore
      .getState()
      .clearComposerContent(queuedRunEditDraftId(routeThreadRef, runId));

  const beginEdit = useStableCallback((request: EditQueuedRunRequest) => {
    if (activeThreadId === null) return;
    if (editing !== null && editing.runId !== request.runId) clearEditDraft(editing.runId);
    const target = queuedRunEditDraftId(routeThreadRef, request.runId);
    const sentText = stripAttachmentOnlyBootstrapPrompt(request.text);
    // The quote block the message was sent with comes back as a quote above the input. A block
    // the user typed in the same standard form comes back as a quote too; its words are kept either way.
    const carried = splitCarriedQuote(sentText);
    const unquotedText = carried.text;
    const context = serverProjection?.messages.find(
      (message) => message.id === request.messageId,
    )?.context;
    const referenced = new Set(collectInlineContextIds(unquotedText));
    const records = (context?.records ?? []).filter((record) => referenced.has(record.contextId));
    // A reply shows above the composer while its message is edited, not as a chip in the text.
    // Only the reply the text still points at: a removed or replaced one stays behind as a record.
    const reply = records.find(isResponseContextRecord);
    const text = reply
      ? removeInlineContextReference(unquotedText, reply.contextId).prompt
      : unquotedText;
    const store = useComposerDraftStore.getState();
    store.clearComposerContent(target);
    store.setPrompt(target, text);
    store.setThreadContexts(
      target,
      records.filter((record): record is ThreadContextRecord => record.kind === "thread"),
    );
    store.setEnvironmentContexts(
      target,
      records.filter((record): record is EnvironmentContextRecord => record.kind === "environment"),
    );
    if (reply) store.setReplyTo(target, reply);
    if (carried.quote) store.setQuoteReply(target, carried.quote);
    const threadRef = { environmentId, threadId: activeThreadId };
    queuedRunEdits.begin(
      editKey,
      {
        threadId: activeThreadId,
        runId: request.runId,
        messageId: request.messageId,
        originalText: text,
        existingAttachments: request.attachments,
        context,
      },
      {
        runs: makeQueuedRunsAtom({
          threadId: activeThreadId,
          snapshot: threadEnvironment.snapshotAtom(environmentId),
          detailStatus: environmentThreadDetails.statusAtom(threadRef),
          runs: Atom.make(
            (get) =>
              get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.runs ?? null,
          ),
        }),
        // The run started or was cancelled from another client. Any changed edit moves
        // into the prompt stash regardless of the thread draft state, and the toast names
        // the thread because edits outlive navigation.
        onRunLeftQueue: (_, edit) => {
          const editTarget = queuedRunEditDraftId(routeThreadRef, edit.runId);
          void recoverQueuedMessageEdit({
            environmentId,
            editTarget,
            dedupeKey: `${editKey}:${edit.runId}`,
            originalText: edit.originalText,
            removedExistingAttachment: edit.removedExistingAttachment === true,
            existingAttachments: edit.existingAttachments,
            context: edit.context,
          }).then((recovery) => {
            if (recovery.outcome === "clean" || recovery.outcome === "duplicate") return;
            const title = appAtomRegistry.get(
              environmentThreadShells.threadShellAtom(threadRef),
            )?.title;
            const where = title === undefined ? "" : `（“${title}”）`;
            if (recovery.outcome === "unsaved-attachments-only") {
              reportComposerSendFailure(routeThreadRef, {
                title: "这条消息已不在排队中",
                description: `未保存的编辑内容${where}中的附件未能存入暂存：${recovery.unsavedFileNames.join("、")}（需重新添加）。`,
                actions: [],
              });
              return;
            }
            const hasWarnings =
              recovery.unsavedFileNames.length > 0 ||
              recovery.droppedImageNames.length > 0 ||
              recovery.unreadableImageNames.length > 0 ||
              recovery.overflowed ||
              !recovery.durable;
            let toastId: string | null = null;
            toastId =
              toastManager.add(
                stackedThreadToast({
                  type: hasWarnings ? "warning" : "info",
                  title: "这条消息已不在排队中",
                  description: formatAutoStashNoticeDescription({
                    prefix: `未保存的编辑内容${where}已放进暂存；点「恢复」或打开输入框上方的「暂存」即可取回。`,
                    unsavedFileNames: recovery.unsavedFileNames,
                    droppedImageNames: recovery.droppedImageNames,
                    unreadableImageNames: recovery.unreadableImageNames,
                    overflowed: recovery.overflowed,
                    durable: recovery.durable,
                  }),
                  data: { hideCopyButton: true },
                  actionProps: {
                    children: "恢复",
                    onClick: () => {
                      if (toastId) toastManager.close(toastId);
                      void composerRef.current?.restoreStashEntry(recovery.entryId);
                    },
                  },
                }),
              ) ?? null;
          });
        },
      },
    );
    focusComposerSoon();
  });
  const cancelEdit = useStableCallback(() => {
    if (editing === null) return;
    clearEditDraft(editing.runId);
    queuedRunEdits.end(editKey);
    focusComposerSoon();
  });
  const removeEditingAttachment = useStableCallback((attachmentId: string) => {
    queuedRunEdits.update(editKey, (current) => ({
      ...current,
      removedExistingAttachment: true,
      existingAttachments: current.existingAttachments.filter(
        (attachment) => attachment.id !== attachmentId,
      ),
    }));
  });

  const saveEdit = async (
    content: QueuedRunEditContent,
    setThreadError: (threadId: ThreadId, error: string | null) => void,
  ) => {
    if (editing === null || isSaving) return;
    const newAttachments = [...content.images, ...content.files];
    if (
      editing.existingAttachments.length + newAttachments.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      setThreadError(
        editing.threadId,
        `一条消息最多可以有 ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} 个附件。`,
      );
      return;
    }
    if (
      content.prompt.trim().length === 0 &&
      content.quoteReply == null &&
      editing.existingAttachments.length === 0 &&
      newAttachments.length === 0
    ) {
      return;
    }
    // The save's result decides the edit's fate, even if the run starts meanwhile.
    const finishSave = queuedRunEdits.startSave(editKey);
    if (finishSave === null) return;
    const error = await submitQueuedRunEdit({
      environmentId,
      draftTarget,
      editing,
      content,
      editQueuedRun: editQueuedRunCommand,
    });
    setThreadError(editing.threadId, error);
    const current = finishSave(error === null);
    if (error !== null) return;
    releaseDraftAttachments(newAttachments);
    // The edit was cancelled or begun again while this save ran; its drafts are the newer edit's.
    if (!current) return;
    promptRef.current = "";
    clearEditDraft(editing.runId);
    composerRef.current?.resetCursorState();
    focusComposerSoon();
  };

  return {
    editingRunId: editing?.runId ?? null,
    isEditing: editing !== null,
    isSaving,
    draftTarget,
    editingAttachments,
    beginEdit,
    cancelEdit,
    removeEditingAttachment,
    saveEdit,
  };
}
