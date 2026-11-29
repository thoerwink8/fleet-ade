import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createChatCanvasStore,
  resolveChatCanvasModel,
  type ChatCanvasMeasurements,
} from "./canvasStore";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const otherThreadRef = { ...threadRef, threadId: ThreadId.make("thread-2") };
const measurements = (width: number, height = 900): ChatCanvasMeasurements => ({
  width,
  height,
  padding: 48,
  maxChatWidth: 768,
  minChatWidth: 640,
  composerHeight: 180,
  timelineGutter: 0,
  findBar: null,
});

describe("chat canvas model", () => {
  it("shows the details card inline only where the canvas fits it beside the chat", () => {
    const resolve = (width: number) =>
      resolveChatCanvasModel({
        measurements: measurements(width),
        detailsCardMeasurement: null,
        threadRef,
        detailsCardInlineOpen: true,
      }).detailsCardMode;
    expect(resolve(1400)).toBe("inline");
    expect(resolve(900)).toBe("popover");
  });
  it("ignores a details card measured for another thread", () => {
    const model = resolveChatCanvasModel({
      measurements: measurements(1100, 300),
      detailsCardMeasurement: { threadRef: otherThreadRef, width: 280, fullContentHeight: 400 },
      threadRef,
      detailsCardInlineOpen: true,
    });
    expect(model.detailsCardMode).toBe("inline");
    expect(model.detailsCardMode).toBe("inline");
  });

  describe("detail column", () => {
    const resolve = (width: number, detailColumnOpen: boolean) =>
      resolveChatCanvasModel({
        measurements: { ...measurements(width), maxChatWidth: 960 },
        detailsCardMeasurement: { threadRef, width: 280, fullContentHeight: 400 },
        threadRef,
        detailsCardInlineOpen: true,
        detailColumnOpen,
      });

    it("makes the chat lane give way to the open column and keeps it at least 480px", () => {
      const closed = resolve(1200, false);
      const open = resolve(1200, true);
      expect(open.detailColumnPlacement).not.toBeNull();
      expect(closed.detailColumnPlacement).toEqual(open.detailColumnPlacement);
      expect(open.layout.chat.width).toBeLessThan(closed.layout.chat.width);
      expect(open.layout.chat.width).toBeGreaterThanOrEqual(480);
      const column = open.detailColumnPlacement!;
      expect(open.layout.chat.left + open.layout.chat.width + 32).toBeLessThanOrEqual(column.x);
    });

    it("leaves the lane alone where the column has no room (the pane opens in the row)", () => {
      expect(resolve(1000, true).detailColumnPlacement).toBeNull();
      expect(resolve(1000, true).layout).toEqual(resolve(1000, false).layout);
    });
  });

  it("keeps state identity when a measurement repeats", () => {
    const store = createChatCanvasStore();
    store.getState().setMeasurements(measurements(1400));
    const before = store.getState();
    store.getState().setMeasurements(measurements(1400));
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    const measured = store.getState();
    store.getState().measureDetailsCard({ threadRef, width: 280, fullContentHeight: 300 });
    expect(measured.measurements).toBe(before.measurements);
    expect(store.getState()).toBe(measured);
  });
});
