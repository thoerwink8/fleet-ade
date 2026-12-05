import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Message, Variant, sessionBus } from "dbus-next";

const WATCHER = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH = "/StatusNotifierWatcher";
const PROPERTIES = "org.freedesktop.DBus.Properties";
const HOST_REGISTERED = "IsStatusNotifierHostRegistered";

const LINUX_TRAY_PROBE_TIMEOUT = Duration.seconds(2);

/** Asks the session bus whether a StatusNotifier host (the thing that draws tray icons) is running. */
async function readStatusNotifierHostRegistered(): Promise<boolean> {
  const bus = sessionBus();
  try {
    const reply = await bus.call(
      new Message({
        destination: WATCHER,
        path: WATCHER_PATH,
        interface: PROPERTIES,
        member: "Get",
        signature: "ss",
        body: [WATCHER, HOST_REGISTERED],
      }),
    );
    const value = reply?.body[0];
    return (value instanceof Variant ? value.value : value) === true;
  } finally {
    bus.disconnect();
  }
}

/**
 * A tray icon on Linux is only visible when a StatusNotifier host is registered; Electron creates
 * one either way. No session bus, no watcher, no host, a failed call or no answer within the
 * timeout all mean unavailable, so closing the window quits instead of hiding it out of reach.
 */
export const isLinuxTrayAvailable = (
  read: () => Promise<boolean> = readStatusNotifierHostRegistered,
  timeout: Duration.Input = LINUX_TRAY_PROBE_TIMEOUT,
): Effect.Effect<boolean> =>
  Effect.tryPromise({ try: read, catch: () => "probe-failed" as const }).pipe(
    Effect.timeout(timeout),
    Effect.orElseSucceed(() => false),
  );
