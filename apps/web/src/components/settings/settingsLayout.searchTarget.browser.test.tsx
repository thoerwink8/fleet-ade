import "~/index.css";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SettingsPageContainer, SettingsSearchTarget } from "./settingsLayout";

it("keeps the other search params when it clears a handled target hash", async () => {
  const rootRoute = createRootRoute();
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings/providers",
    component: () => (
      <SettingsPageContainer>
        <SettingsSearchTarget id="provider-instance-claudeAgent-status">状态</SettingsSearchTarget>
      </SettingsPageContainer>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([providersRoute]),
    history: createMemoryHistory({
      initialEntries: [
        "/settings/providers?environmentId=env-1&instanceId=claudeAgent#provider-instance-claudeAgent-status",
      ],
    }),
    disableGlobalCatchBoundary: true,
  });
  await using _screen = await render(<RouterProvider router={router} />, { router: false });

  await vi.waitFor(() => expect(router.state.location.hash).toBe(""));
  expect(router.state.location.search).toEqual({
    environmentId: "env-1",
    instanceId: "claudeAgent",
  });
});

it("marks an anchor jump with the pulse, never a focus ring, also under reduced motion", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query.includes("prefers-reduced-motion")
      ? ({ ...realMatchMedia(query), matches: true } as MediaQueryList)
      : realMatchMedia(query),
  );
  const rootRoute = createRootRoute();
  const projectsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings/projects",
    component: () => (
      <SettingsPageContainer>
        <SettingsSearchTarget id="worktree-creation">创建</SettingsSearchTarget>
      </SettingsPageContainer>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([projectsRoute]),
    history: createMemoryHistory({ initialEntries: ["/settings/projects#worktree-creation"] }),
    disableGlobalCatchBoundary: true,
  });
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  const target = screen.container.querySelector<HTMLElement>("#worktree-creation");
  await vi.waitFor(() => expect(document.activeElement).toBe(target));
  expect(target?.classList.contains("settings-search-target-pulse")).toBe(true);
  expect(getComputedStyle(target!).outlineStyle).toBe("none");
});
