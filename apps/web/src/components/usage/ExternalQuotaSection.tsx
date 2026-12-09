import {
  RETIRED_USAGE_PROVIDER_KINDS,
  type EnvironmentId,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { formatCountWan } from "@t3tools/shared/usageFormat";

import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { ExternalQuotaCards } from "./ExternalQuotaCards";

const RETIRED_USAGE_PROVIDERS: ReadonlySet<string> = new Set(RETIRED_USAGE_PROVIDER_KINDS);

const LOCAL_PROVIDER_LABEL = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
} as const;

export function ExternalQuotaSection({
  environmentId,
  localProviders,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly localProviders: ReadonlyArray<{
    readonly provider: UsageProviderKind;
    readonly totalTokens: number;
    readonly records: number;
  }>;
}) {
  // After the first press every read of this query is the user's own, so the server reads
  // again instead of answering from its young cache. The answer on screen stays until it lands.
  const [forced, setForced] = useState(false);
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.externalQuotas({
          environmentId,
          input: forced ? { refresh: true } : {},
        }),
  );
  const [held, setHeld] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly data: NonNullable<typeof query.data>;
  } | null>(null);
  if (query.data !== null && held?.data !== query.data) {
    setHeld({ environmentId, data: query.data });
  }
  const data = query.data ?? (held?.environmentId === environmentId ? held.data : null);
  const localLines = localProviders.flatMap((provider) => {
    if (RETIRED_USAGE_PROVIDERS.has(provider.provider)) return [];
    const label = LOCAL_PROVIDER_LABEL[provider.provider as keyof typeof LOCAL_PROVIDER_LABEL];
    return [`${label}：${provider.records} 次，${formatCountWan(provider.totalTokens)} 词元`];
  });
  return (
    <ExternalQuotaCards
      agy={data?.agy ?? null}
      magpieQuotas={data?.magpieQuotas ?? null}
      magpieUsage={data?.magpieUsage ?? null}
      localLines={localLines}
      freshness={data?.freshness}
      pending={query.isPending}
      error={query.error}
      onRefresh={() => {
        if (forced) query.refresh();
        else setForced(true);
      }}
    />
  );
}
