import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useState } from "react";

import { CodexRelayFields } from "./CodexRelayFields";
import {
  relayDraftFromConfig,
  relayFromDraft,
  type RelayFormDraft,
  type RelayFormError,
} from "./codexRelayForm.logic";

interface DraftState {
  readonly draft: RelayFormDraft;
  /** The stored relay the draft was last reconciled against, as JSON. */
  readonly seen: string;
  readonly error: RelayFormError | null;
}

const toState = (relay: unknown): DraftState => ({
  draft: relayDraftFromConfig(relay),
  seen: JSON.stringify(relay ?? null),
  error: null,
});

/** Edits the relay of a saved Codex instance; a value that is not valid yet stays in the form. */
export function CodexRelayInstanceSection({
  environmentId,
  instanceId,
  config,
  readOnly,
  onConfigChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly config: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly onConfigChange: (next: Record<string, unknown>) => Promise<boolean> | void;
}) {
  const [stored, setStored] = useState(() => toState(config.relay));
  const incoming = JSON.stringify(config.relay ?? null);
  let state = stored;
  if (incoming !== stored.seen) {
    // Our own save comes back normalized and redacted, which keeps the rows being edited.
    const built = relayFromDraft(stored.draft);
    state =
      built.ok && JSON.stringify(built.relay) === incoming
        ? { ...stored, seen: incoming }
        : toState(config.relay);
    setStored(state);
  }

  const change = (draft: RelayFormDraft) => {
    const built = relayFromDraft(draft);
    if (!built.ok) {
      setStored({ ...state, draft, error: { field: built.field, error: built.error } });
      return;
    }
    setStored({ ...state, draft, error: null });
    if (JSON.stringify(built.relay) !== incoming) {
      void onConfigChange({ ...config, relay: built.relay });
    }
  };

  return (
    <CodexRelayFields
      environmentId={environmentId}
      idPrefix={`provider-instance-${instanceId}-relay`}
      draft={state.draft}
      onChange={change}
      instanceId={instanceId}
      readOnly={readOnly}
      formError={state.error}
    />
  );
}
