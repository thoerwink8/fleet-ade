import { useSyncExternalStore } from "react";

import { windowControlConsent } from "../shortcuts/windowControlConsent";
import { Alert, AlertAction, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { resolveWindowControlIndicator } from "./WindowControlIndicator.logic";

const subscribe = (onChange: () => void) => windowControlConsent.subscribe(onChange);
const read = () => windowControlConsent.allowed;

export function WindowControlIndicator() {
  const indicator = resolveWindowControlIndicator(useSyncExternalStore(subscribe, read));
  if (indicator === null) return null;
  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--workspace-topbar-height)+0.5rem)] z-50 flex justify-center px-4"
      data-testid="window-control-indicator"
    >
      <Alert variant="warning" className="pointer-events-auto max-w-full">
        <AlertDescription>{indicator.message}</AlertDescription>
        <AlertAction>
          <Button size="sm" variant="secondary" onClick={() => windowControlConsent.toggle()}>
            {indicator.actionLabel}
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
