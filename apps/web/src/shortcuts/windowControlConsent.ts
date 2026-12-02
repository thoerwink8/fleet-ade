export function createWindowControlConsent(dev: boolean, flag: string | undefined) {
  let allowed = dev && flag === "1";
  const listeners = new Set<(allowed: boolean) => void>();
  return {
    get allowed() {
      return allowed;
    },
    toggle() {
      allowed = !allowed;
      for (const listener of listeners) listener(allowed);
    },
    subscribe(listener: (allowed: boolean) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const windowControlConsent = createWindowControlConsent(
  import.meta.env.DEV,
  import.meta.env.VITE_T3_UI_AUTO_ALLOW,
);
