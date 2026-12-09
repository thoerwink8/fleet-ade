import { showBootError } from "./lib/bootError";
import { preloadChatViewAtStartup } from "./lib/startupPreload";

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
const started = import("./main");

// The chat view is the biggest chunk and almost every first page needs it. Fetch it beside the
// app chunk, before the sign-in check, instead of after it. The same module the chat layout
// imports later, so the browser makes one request.
preloadChatViewAtStartup(() => void import("./components/ChatView").catch(() => {}));

void started.then(({ startup }) => startup).catch(showBootError);
