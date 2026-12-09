import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { ExternalQuotaCards } from "./ExternalQuotaCards";

describe("ExternalQuotaCards", () => {
  it("shows remaining quota and a read failure instead of a full bar", async () => {
    await using screen = await render(
      <ExternalQuotaCards
        pending={false}
        onRefresh={() => undefined}
        localLines={["Claude：12万 词元"]}
        agy={{
          ok: true,
          groups: [
            {
              name: "Gemini",
              windows: [
                { label: "周额度", remainingPercent: 42, resetsAt: "2026-11-21T14:52:07Z" },
                { label: "5 小时额度", remainingPercent: 80, resetsAt: "2026-11-15T10:52:07Z" },
              ],
            },
          ],
        }}
        magpieQuotas={{ ok: false, message: "magpie 未运行" }}
        magpieUsage={{
          ok: true,
          agents: [{ name: "omp", calls: 2, tokens: 30_000, costUsd: 0.5 }],
          models: [],
        }}
      />,
    );

    await expect.element(screen.getByText(/周额度 剩余 42%/)).toBeVisible();
    await expect.element(screen.getByText(/5 小时额度 剩余 80%/)).toBeVisible();
    await expect.element(screen.getByText("magpie 未运行")).toBeVisible();
    await expect.element(screen.getByText("omp：调用 2，3万 词元，花费 0.50 美元")).toBeVisible();
    await expect.element(screen.getByText("Claude：12万 词元")).toBeVisible();
  });
  it("tells same-named groups apart and keeps the reset time in one piece", async () => {
    const resetsAt = new Date(2099, 11, 17, 3, 8, 36).toISOString();
    await using screen = await render(
      <ExternalQuotaCards
        pending={false}
        onRefresh={() => undefined}
        localLines={[]}
        agy={null}
        magpieUsage={null}
        magpieQuotas={{
          ok: true,
          groups: [
            {
              name: "WorkBuddy",
              account: "acct-one",
              windows: [{ label: "Credits", remainingPercent: 100, resetsAt }],
            },
            {
              name: "WorkBuddy",
              account: "acct-two",
              windows: [{ label: "Credits", remainingPercent: 90 }],
            },
          ],
        }}
      />,
    );

    await expect.element(screen.getByText("WorkBuddy · acct-one")).toBeVisible();
    await expect.element(screen.getByText("WorkBuddy · acct-two")).toBeVisible();
    const reset = screen.getByText("2099/12/17 03:08 重置");
    await expect.element(reset).toBeVisible();
    expect(reset.element().className).toContain("whitespace-nowrap");
  });
  it("turns a stalled read into a failure with retry", async () => {
    const onRefresh = vi.fn();
    const props = {
      pending: true,
      stallTimeoutMs: 1_000,
      onRefresh,
      localLines: [] as string[],
      agy: null,
      magpieQuotas: null,
      magpieUsage: null,
    };
    await using screen = await render(<ExternalQuotaCards {...props} pending={false} />);
    using _timers = fakeTimers();

    await act(() => screen.rerender(<ExternalQuotaCards {...props} />));
    expect(screen.getByRole("button", { name: "刷新", exact: true }).element()).toBeDisabled();

    await act(() => vi.advanceTimersByTime(1_000));
    await expect.element(screen.getByText(/读取失败：超过 .* 秒没有读到额度数据/)).toBeVisible();
    await act(() =>
      (
        screen.getByRole("button", { name: "重试", exact: true }).element() as HTMLButtonElement
      ).click(),
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "刷新", exact: true }).element()).toBeDisabled();
  });

  it("a slow refresh behind numbers already shown says refreshing, not a failed read", async () => {
    const props = {
      pending: false,
      stallTimeoutMs: 1_000,
      onRefresh: () => undefined,
      localLines: [] as string[],
      agy: null,
      magpieUsage: null,
      magpieQuotas: {
        ok: true as const,
        groups: [{ name: "Cursor", windows: [{ label: "周额度", remainingPercent: 42 }] }],
      },
      freshness: { updatedAt: 1_700_000_000_000, refreshing: false },
    };
    await using screen = await render(<ExternalQuotaCards {...props} />);
    using _timers = fakeTimers();

    await act(() => screen.rerender(<ExternalQuotaCards {...props} pending={true} />));
    await act(() => vi.advanceTimersByTime(1_000));
    await expect.element(screen.getByText("正在刷新")).toBeVisible();
    await expect.element(screen.getByText(/周额度 剩余 42%/)).toBeVisible();
    expect(screen.getByText(/读取失败/).elements()).toHaveLength(0);
  });

  const EMPTY_TEXT = /这段时间没有读到本机日志用量/;
  const emptyProps = {
    onRefresh: () => undefined,
    localLines: [] as string[],
    agy: null,
    magpieQuotas: null,
    magpieUsage: null,
  };

  it("while reading shows only the reading state, not the empty or failure text", async () => {
    await using screen = await render(<ExternalQuotaCards {...emptyProps} pending={true} />);

    expect(screen.getByText("正在读取").elements()).toHaveLength(1);
    expect(screen.getByText(EMPTY_TEXT).elements()).toHaveLength(0);
    expect(screen.getByText(/读取失败/).elements()).toHaveLength(0);
  });

  it("after a finished read with no data shows only the empty state", async () => {
    await using screen = await render(<ExternalQuotaCards {...emptyProps} pending={false} />);

    await expect.element(screen.getByText(EMPTY_TEXT)).toBeVisible();
    expect(screen.getByText("正在读取").elements()).toHaveLength(0);
    expect(screen.getByText(/读取失败/).elements()).toHaveLength(0);
  });

  it("after a failed read shows only the failure, not reading or the empty text", async () => {
    await using screen = await render(
      <ExternalQuotaCards {...emptyProps} pending={false} error="连接中断" />,
    );

    await expect.element(screen.getByText("读取失败：连接中断")).toBeVisible();
    expect(screen.getByText("正在读取").elements()).toHaveLength(0);
    expect(screen.getByText(EMPTY_TEXT).elements()).toHaveLength(0);
  });

  it("a stalled read shows only the failure", async () => {
    const props = { ...emptyProps, stallTimeoutMs: 1_000 };
    await using screen = await render(<ExternalQuotaCards {...props} pending={false} />);
    using _timers = fakeTimers();
    await act(() => screen.rerender(<ExternalQuotaCards {...props} pending={true} />));
    await act(() => vi.advanceTimersByTime(1_000));

    await expect.element(screen.getByText(/读取失败：超过/)).toBeVisible();
    expect(screen.getByText("正在读取").elements()).toHaveLength(0);
    expect(screen.getByText(EMPTY_TEXT).elements()).toHaveLength(0);
  });

  it("tells the user how to get local log usage when there is none", async () => {
    await using screen = await render(
      <ExternalQuotaCards
        pending={false}
        onRefresh={() => undefined}
        localLines={[]}
        agy={null}
        magpieQuotas={null}
        magpieUsage={null}
      />,
    );

    await expect.element(screen.getByText(/先用本机 Claude、Codex 或 Grok/)).toBeVisible();
  });
});
