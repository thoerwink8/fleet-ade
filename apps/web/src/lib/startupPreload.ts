// First path segments of the pages that are not a thread. A thread opens at /<environmentId>/<threadId>.
const NON_THREAD_ROOTS = new Set([
  "approve-agent",
  "channels",
  "connect",
  "connect-agent",
  "engine",
  "fleet",
  "new",
  "pair",
  "pipeline",
  "projects",
  "pull-requests",
  "settings",
  "threads",
  "usage",
  "welcome",
]);

/**
 * The path the router will resolve: the hash path under hash history (desktop), else the pathname.
 */
export function startupRoutePath(pathname: string, hash: string): string {
  return hash.startsWith("#/") ? hash.slice(1) : pathname;
}

/**
 * True for a page that opens a thread or a draft, which always renders the chat view first.
 * Other pages, including the new-thread page at `/`, load it when the sidebar has rendered:
 * fetching it earlier competes with the sidebar for the main thread and measured slower there.
 */
export function shouldPreloadChatViewAtStartup(pathname: string, hash: string): boolean {
  const [root, second, ...rest] = startupRoutePath(pathname, hash).split("/").slice(1);
  if (root === undefined || root === "" || second === undefined || second === "") return false;
  if (root === "draft") return rest.length === 0;
  return rest.length === 0 && !NON_THREAD_ROOTS.has(root);
}

/**
 * Starts the chat view download at startup, before the sign-in check, for a thread or draft page.
 * Without it the download starts only after the sign-in check. `preload` is the dynamic
 * import of the chat view the route and the lazy component also use, so the request is shared.
 */
export function preloadChatViewAtStartup(
  preload: () => void,
  location: { readonly pathname: string; readonly hash: string } | undefined = globalThis.location,
): void {
  if (location !== undefined && shouldPreloadChatViewAtStartup(location.pathname, location.hash)) {
    preload();
  }
}
