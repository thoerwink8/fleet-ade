import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<() => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<() => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { AddComputerControl } from "./AddComputerControl";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner() {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectSshEnvironment.mockClear();
  return stubGlobal("desktopBridge", {});
}

const remoteCard = () => page.getByRole("button", { name: /远程连接/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("my-computer.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("hides the mode cards and shows the form directly when only remote pairing exists", async () => {
    using _bridge = stubGlobal("desktopBridge", undefined);
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
    await expect.element(page.getByPlaceholder("my-computer.example.com")).toBeInTheDocument();
    await expect.element(remoteCard()).not.toBeInTheDocument();
    await expect.element(sshCard()).not.toBeInTheDocument();
  });

  it("keeps the mode cards when the desktop bridge offers SSH", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
    await expect.element(remoteCard()).toBeInTheDocument();
    await expect.element(sshCard()).toBeInTheDocument();
  });

  it("opens from the General settings control that owns its own state", async () => {
    using _bridge = setup();
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <AddComputerControl />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
    await expect.element(page.getByRole("dialog")).toBeInTheDocument();
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("搜索主机或输入 devbox"), "devbox");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "添加电脑" }));
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });

  it("clears the form after dismissing it on SSH", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.click(remoteCard());
    await userEvent.fill(page.getByPlaceholder("my-computer.example.com"), "devbox.example.com");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("搜索主机或输入 devbox"), "devbox");
    await userEvent.fill(page.getByPlaceholder("root"), "maria");
    await userEvent.fill(page.getByPlaceholder("22"), "2222");
    await userEvent.keyboard("{Escape}");

    await expectDefaultModeAfterReopen();
    await expect.element(page.getByPlaceholder("my-computer.example.com")).toHaveValue("");
    await expect.element(page.getByPlaceholder("PAIRCODE")).toHaveValue("");
    await userEvent.click(sshCard());
    await expect.element(page.getByPlaceholder("搜索主机或输入 devbox")).toHaveValue("");
    await expect.element(page.getByPlaceholder("root")).toHaveValue("");
    await expect.element(page.getByPlaceholder("22")).toHaveValue("");

    let finishConnection!: (result: AtomCommandResult<void, Error>) => void;
    const pending = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      finishConnection = resolve;
    });
    mocks.connectSshEnvironment.mockImplementationOnce(() => pending);
    await userEvent.fill(page.getByPlaceholder("搜索主机或输入 devbox"), "devbox");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "添加电脑" }));
    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();
    finishConnection(AsyncResult.failure(Cause.fail(new Error("dismissed SSH attempt"))));
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "添加电脑" }))
      .toBeEnabled();
    await expect.element(page.getByText(/dismissed SSH attempt/)).not.toBeInTheDocument();
  });

  it("explains a rejected pairing code and clears it, but keeps it on a connectivity failure", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "添加电脑" }));
    await userEvent.fill(page.getByPlaceholder("my-computer.example.com"), "devbox.example.com");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "OLDCODE");

    mocks.connectPairing.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ConnectionBlockedError({
            reason: "authentication",
            detail: "这个配对码已经用过了。",
            hop: "server",
          }),
        ),
      ),
    );
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "添加电脑" }));
    await expect.element(page.getByPlaceholder("PAIRCODE")).toHaveValue("");
    await expect.element(page.getByRole("dialog").getByText(/已经用过了/)).toBeVisible();

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "KEEPCODE");
    mocks.connectPairing.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("连不上那台电脑。"))),
    );
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "添加电脑" }));
    await expect.element(page.getByRole("dialog").getByText(/连不上那台电脑/)).toBeVisible();
    await expect.element(page.getByPlaceholder("PAIRCODE")).toHaveValue("KEEPCODE");
  });
});
