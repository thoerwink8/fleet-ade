import {
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type SessionUsage,
  type SessionUsageInput,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type ExternalQuotas,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
  TurnUsageReadError,
  type ThreadTurnUsage,
  type ThreadTurnUsageInput,
  type ThreadUsage,
  type ThreadUsageInput,
  type ThreadId,
  type ProviderTurnId,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeStaleCache } from "../staleCache.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  agyProbeAllowed,
  AgyRunnerReference,
  keepLastGoodQuotas,
  makeAgyQuotaReader,
  readMagpieQuotas,
  readMagpieUsage,
} from "./externalQuotas.ts";
import {
  aggregateSessionUsage,
  aggregateThreadUsage,
  type ThreadUsageRow,
  canonicalModelFilter,
  EMPTY_SESSION_USAGE,
  resolveModelAliases,
  UsageAggregator,
} from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable, type RateTable } from "./usagePricing.ts";
import {
  listTranscriptFiles,
  readDirectoryVolumeId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  pruneScanCache,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;
/** An answer this young is served as is; an older one is served while a refresh runs. */
const EXTERNAL_QUOTAS_FRESH_MS = 30_000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const CACHE_RETENTION_DAYS = 92;
const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly readSessionUsage: (
      input: SessionUsageInput,
    ) => Effect.Effect<SessionUsage, UsageReadError>;
    readonly readExternalQuotas: (input?: {
      /** Wait for the refresh of an expired answer instead of returning the old one. */
      readonly awaitRefresh?: boolean | undefined;
      /** The user asked to read again: skip the fresh window (a read already running is joined). */
      readonly refresh?: boolean | undefined;
    }) => Effect.Effect<ExternalQuotas>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
    readonly readThreadTurnUsage: (
      input: ThreadTurnUsageInput,
    ) => Effect.Effect<ThreadTurnUsage, TurnUsageReadError>;
    readonly readThreadUsage: (
      input: ThreadUsageInput,
    ) => Effect.Effect<ThreadUsage, TurnUsageReadError>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostname = yield* HostProcess.Hostname;
  const sql = yield* SqlClient.SqlClient;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  const agyRunner = yield* AgyRunnerReference;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = parsed;
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = fetched.parsed;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "无法读取后台服务设置。",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const entries: Array<
      readonly [ProviderInstanceId, Pick<ProviderInstanceConfig, "config" | "environment">, boolean]
    > = Object.entries(settings.providerInstances)
      .filter(([, instance]) => instance.driver === driver.driverKind)
      .map(([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const);
    if (!Object.hasOwn(settings.providerInstances, driver.driverKind)) {
      entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    providers?: ReadonlySet<UsageProviderKind>,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      if (providers !== undefined && !providers.has(provider)) continue;
      const directories = yield* Effect.forEach(
        yield* usageInstances(driver, settings),
        (instance) => reader.directories(instance, { awaitRefresh }),
      );
      for (const { dir: directory, fileName, refreshing } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const hasRetainedHistory = fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              entry.mtimeMs >= retentionCutoffMs &&
              (entry.records.length + entry.tailRecords.length > 0 || entry.malformedRecords > 0) &&
              isWithinDirectory(filePath, dir),
          );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) return;
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [path, entry] of decoded) fileCache.set(path, entry);
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: number;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : 0,
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: number;
        }[]
      | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, fileName } = source;
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      return { provider, dir, volumeId, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { provider, dir, volumeId, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ path, records, malformedRecords, update }) => {
      if (update === undefined) return { path, records, malformedRecords };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        fileCache.set(path, {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        });
        cacheDirty = true;
      }
      return { path, records, malformedRecords };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && fileCache.delete(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) cover(source, windowStartMs);
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      provider,
      dir,
      volumeId,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    fromMemory: boolean,
    providers?: ReadonlySet<UsageProviderKind>,
  ) {
    const activeScanReaders =
      providers === undefined
        ? scanReaders
        : scanReaders.filter(({ reader }) => providers.has(reader.provider));
    const scans = Effect.forEach(
      activeScanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, windowStartMs, retentionCutoffMs, awaitRefresh }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                volumeId === undefined
                  ? Effect.promise(() => readDirectoryVolumeId(source.dir))
                  : Effect.succeed(volumeId),
                (resolved): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: 0 })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent sources together, directories sequentially to bound open files; keep order, since the first copy decides a duplicate's bucket.
    const [transcripts, scanDirs] = yield* Effect.all(
      [Effect.forEach(dirs, (dir) => scanTranscriptDir(dir, windowStartMs, fromMemory)), scans],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...scanDirs.flat()];
    return scanned;
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `起始日 '${input.sinceDay}' 晚于结束日 '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "按小时用量需要有效的起始时刻和结束时刻",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "按小时用量的时间范围必须大于零且不超过 24 小时",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `起始日 '${input.sinceDay}' 不是有效日期`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs = startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const [, scanned] = yield* Effect.all(
        [
          fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
          ),
        ],
        { concurrency: 2 },
      );
      return { scannedDirs: scanned, fromMemory };
    });
    const [{ scannedDirs, fromMemory }] = yield* Effect.all(
      [collect, provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      modelAliases: resolveModelAliases(settings.usageModelAliases),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    const filesByDir = retainCachedFiles(scannedDirs, retainedSinceMs);
    reorderWalkedCacheEntries(scannedDirs, fromMemory);
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    yield* resolvePendingServiceTiers(
      scannedDirs,
      filesByDir,
      fromMemory,
      (record) => record.timestampMs >= windowStartMs && record.timestampMs < windowEndMs,
    );
    const crossFileSessions = sharedSessions(filesByDir.flat());

    for (const [
      index,
      { provider, dir, volumeId, files, status, message, refreshing, hostId: sourceHostId },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;

      for (const file of filesByDir[index] ?? []) {
        malformedRecords += file.malformedRecords;
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        forEachDedupedFileRecord(file.records, crossFileSessions, (usageRecord, rawRecord) => {
          if (aggregator.add(usageRecord, dir)) {
            counted = true;
            if (rawRecord.sessionId.length > 0) sessionIds.add(rawRecord.sessionId);
          }
        });
      }

      const sourceMessage = message ?? (files === null ? "这台电脑上没有记录目录。" : null);
      sources.push({
        fingerprint: { hostId: sourceHostId ?? hostId, provider, resolvedHomePath: dir, volumeId },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    pruneAndRecordCoverage(retentionCutoffMs);

    const aggregated = aggregator.finish();
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: pricing(),
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    } satisfies UsageSummary;
    return { summary, fromMemory };
  });

  // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
  const withinDir = (dir: string) => {
    const foldersWithin = new Map<string, boolean>();
    return (filePath: string) => {
      const folder = path.dirname(filePath);
      let within = foldersWithin.get(folder);
      if (within === undefined) {
        within = isWithinDirectory(folder, dir);
        foldersWithin.set(folder, within);
      }
      return within;
    };
  };

  const retainCachedFiles = (scannedDirs: readonly ScannedDir[], retainedSinceMs: number) =>
    scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
      const livePaths = new Set(retainedFiles.map((file) => file.path));
      const isRetained = withinDir(dir);
      for (const [filePath, entry] of fileCache) {
        if (
          entry.provider !== provider ||
          entry.mtimeMs < retainedSinceMs ||
          livePaths.has(filePath) ||
          !isRetained(filePath)
        )
          continue;
        retainedFiles.push({
          path: filePath,
          records:
            entry.tailRecords.length === 0
              ? entry.records
              : [...entry.records, ...entry.tailRecords],
          malformedRecords: entry.malformedRecords,
        });
      }
      return retainedFiles;
    });

  // Usage two transcripts share counts in the first one, so saved files take the order an exact
  // scan reads them in: walked files in walk order, then the directory's deleted files.
  const reorderWalkedCacheEntries = (scannedDirs: readonly ScannedDir[], fromMemory: boolean) => {
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDir(dir);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      cacheDirty = true;
    }
  };

  const resolvePendingServiceTiers = Effect.fn("UsageService.resolvePendingServiceTiers")(
    function* (
      scannedDirs: readonly ScannedDir[],
      filesByDir: readonly (readonly { readonly records: readonly UsageRecord[] }[])[],
      fromMemory: boolean,
      includeRecord: (record: UsageRecord) => boolean,
    ) {
      let resolvedAny = false;
      for (const { reader } of transcriptReaders) {
        if (reader.resolveServiceTiers === undefined || fromMemory) continue;
        const pending = new Set<UsageRecord>();
        for (const [index, files] of filesByDir.entries()) {
          if (scannedDirs[index]?.provider !== reader.provider) continue;
          for (const file of files) {
            for (const raw of file.records) {
              const record = correctedRecord(raw);
              if (
                record.provider === reader.provider &&
                record.unresolvedServiceTierTurnId !== undefined &&
                includeRecord(record)
              ) {
                pending.add(record);
              }
            }
          }
        }
        if (pending.size === 0) continue;
        const resolved = yield* reader
          .resolveServiceTiers([...pending])
          .pipe(Effect.provideContext(readerContext));
        for (const [record, speed] of resolved) {
          const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
          resolvedRecords.set(record, { ...rest, speed });
          resolvedAny = true;
        }
      }
      if (resolvedAny) {
        for (const [filePath, entry] of fileCache) {
          const records = correctedBatch(entry.records);
          const tailRecords = correctedBatch(entry.tailRecords);
          if (records === entry.records && tailRecords === entry.tailRecords) continue;
          // Update the current entry by identity; a slow resolver cannot restore an older file.
          fileCache.set(filePath, { ...entry, records, tailRecords });
          cacheDirty = true;
        }
      }
    },
  );

  const forEachDedupedFileRecord = (
    records: readonly UsageRecord[],
    crossFileSessions: ReadonlySet<string>,
    visit: (usageRecord: UsageRecord, rawRecord: UsageRecord) => void,
  ) => {
    const eventOccurrences = new Map<string, number>();
    for (const rawRecord of records) {
      const record = correctedRecord(rawRecord);
      let usageRecord = record;
      if (sharedSessionProviders.has(record.provider) && crossFileSessions.has(record.sessionId)) {
        // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
        const key = encodeUsageRecordKey([
          record.provider,
          record.sessionId,
          record.timestampMs,
          record.model,
          record.totals,
        ]);
        const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
        eventOccurrences.set(key, occurrence);
        usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
      }
      visit(usageRecord, record);
    }
  };

  const pruneAndRecordCoverage = (retentionCutoffMs: number) => {
    const pruned = pruneScanCache(fileCache, retentionCutoffMs);
    if (pruned > 0) {
      cacheDirty = true;
      // Pruned files are no longer saved, so nothing before the cutoff stays covered.
      for (const [key, since] of coveredSince) {
        if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
      }
    }
  };

  const scanSessionUsage = Effect.fn("UsageService.scanSessionUsage")(function* (
    input: SessionUsageInput,
    settings: ServerSettingsValue,
  ) {
    if (input.sessions.length === 0) {
      return {
        ...EMPTY_SESSION_USAGE,
        totals: { ...EMPTY_SESSION_USAGE.totals },
      } satisfies SessionUsage;
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const retentionCutoffMs = startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let windowStartMs = retentionCutoffMs;
    if (input.sinceTime !== undefined) {
      const sinceTime = DateTime.make(input.sinceTime);
      if (Option.isNone(sinceTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "会话用量需要有效的起始时刻",
        });
      }
      windowStartMs = DateTime.toEpochMillis(sinceTime.value) - MTIME_SLACK_MS;
    }

    yield* ensureScanCacheLoaded;

    const neededProviders = new Set(input.sessions.map((session) => session.provider));
    const targetKeys = new Set(
      input.sessions.map((session) => `${session.provider}\0${session.sessionId}`),
    );
    const matchesTarget = (record: UsageRecord) =>
      targetKeys.has(`${record.provider}\0${record.sessionId}`);

    const [resolved] = yield* Effect.all(
      [
        resolveTranscriptDirs(settings, retentionCutoffMs, false, neededProviders).pipe(
          Effect.provideContext(readerContext),
        ),
        ensureRates(false),
      ],
      { concurrency: 2 },
    );

    // Untraced: internal helper inside UsageService.scanSessionUsage; collectDirs owns the scan span.
    const collectMatched = Effect.fnUntraced(function* (scanWindowStartMs: number) {
      const scannedDirs = yield* collectDirs(
        resolved,
        scanWindowStartMs,
        settings,
        retentionCutoffMs,
        false,
        false,
        neededProviders,
      );

      const retainedSinceMs = Math.max(scanWindowStartMs, retentionCutoffMs);
      const filesByDir = retainCachedFiles(scannedDirs, retainedSinceMs);
      reorderWalkedCacheEntries(scannedDirs, false);
      yield* resolvePendingServiceTiers(scannedDirs, filesByDir, false, matchesTarget);

      const crossFileSessions = sharedSessions(filesByDir.flat());
      const records: UsageRecord[] = [];
      for (const files of filesByDir) {
        for (const file of files) {
          if (file.records.length === 0) continue;
          forEachDedupedFileRecord(file.records, crossFileSessions, (usageRecord, rawRecord) => {
            if (matchesTarget(rawRecord)) records.push(usageRecord);
          });
        }
      }
      return records;
    });

    let matchedRecords = yield* collectMatched(windowStartMs);
    // An imported or forked thread's sinceTime can be newer than its transcript's mtime;
    // widen to the retention window before treating the session as empty.
    if (
      input.sinceTime !== undefined &&
      matchedRecords.length === 0 &&
      windowStartMs > retentionCutoffMs
    ) {
      matchedRecords = yield* collectMatched(retentionCutoffMs);
    }

    pruneAndRecordCoverage(retentionCutoffMs);

    return aggregateSessionUsage(matchedRecords, {
      rates,
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      modelAliases: resolveModelAliases(settings.usageModelAliases),
    });
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();
  const inflightSessionScans = new Map<string, Deferred.Deferred<SessionUsage, UsageReadError>>();

  const runDedupedScan = <A>(
    inflight: Map<string, Deferred.Deferred<A, UsageReadError>>,
    key: string,
    scan: Effect.Effect<A, UsageReadError>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflight.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<A, UsageReadError>();
        inflight.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their result.
        yield* scan.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflight.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    ).pipe(Effect.flatMap(Deferred.await));

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    return yield* runDedupedScan(inflightScans, key, readWindow(input, settings, provisional));
  });

  const readSessionUsage = Effect.fn("UsageService.readSessionUsage")(function* (
    requested: SessionUsageInput,
  ) {
    const uniqueSessions = [
      ...new Map(
        requested.sessions.map((session) => [`${session.provider}\0${session.sessionId}`, session]),
      ).values(),
    ].toSorted(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        left.sessionId.localeCompare(right.sessionId),
    );
    const input: SessionUsageInput = {
      sessions: uniqueSessions,
      ...(requested.sinceTime === undefined ? {} : { sinceTime: requested.sinceTime }),
    };
    const settings = yield* readSettings;
    const key = encodeUsageRecordKey([input.sessions, input.sinceTime ?? null, settings]);
    return yield* runDedupedScan(inflightSessionScans, key, scanSessionUsage(input, settings));
  });

  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  const readAgyQuotaCached = makeAgyQuotaReader(agyRunner);
  const fetchExternalQuotas = Effect.fn("UsageService.fetchExternalQuotas")(function* (
    force: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const allowed = agyProbeAllowed(yield* providerRegistry.getProviders);
    const agy = yield* readAgyQuotaCached({ allowed, now, refresh: force });
    const [magpieQuotas, magpieUsage] = yield* Effect.all([readMagpieQuotas(), readMagpieUsage()], {
      concurrency: 2,
    });
    return { agy, magpieQuotas, magpieUsage };
  });
  // The page opens on the last answer while a refresh runs, so an expired cache costs nothing.
  const externalQuotasCache = yield* makeStaleCache<ExternalQuotas, never>({
    freshMs: EXTERNAL_QUOTAS_FRESH_MS,
    capacity: 1,
    describeError: () => "无法读取",
    load: (_key, previous, { force }) =>
      fetchExternalQuotas(force).pipe(Effect.map((next) => keepLastGoodQuotas(next, previous))),
  });
  const readExternalQuotas = Effect.fn("UsageService.readExternalQuotas")(function* (input?: {
    readonly awaitRefresh?: boolean | undefined;
    readonly refresh?: boolean | undefined;
  }) {
    const { value, freshness } = yield* externalQuotasCache.get("all", {
      allowStale: input?.awaitRefresh !== true,
      force: input?.refresh === true,
    });
    return { ...value, freshness };
  });

  const readThreadTurnUsage = (
    input: ThreadTurnUsageInput,
  ): Effect.Effect<ThreadTurnUsage, TurnUsageReadError> =>
    sql<{
      readonly thread_id: string;
      readonly provider_turn_id: string;
      readonly driver: string;
      readonly turn_ordinal: number;
      readonly invocation_index: number;
      readonly granularity: string;
      readonly native_invocation_id: string | null;
      readonly model: string | null;
      readonly uncached_input_tokens: number | null;
      readonly cached_input_tokens: number | null;
      readonly cache_creation_tokens: number | null;
      readonly output_tokens: number | null;
      readonly reasoning_tokens: number | null;
      readonly started_at: string | null;
      readonly ended_at: string;
      readonly duration_ms: number | null;
      readonly reported_cost_usd: number | null;
    }>`
      SELECT thread_id, provider_turn_id, driver, turn_ordinal, invocation_index, granularity,
             native_invocation_id, model, uncached_input_tokens, cached_input_tokens,
             cache_creation_tokens, output_tokens, reasoning_tokens, started_at, ended_at,
             duration_ms, reported_cost_usd
      FROM orchestration_v2_projection_turn_usage
      WHERE thread_id = ${input.threadId}
      ORDER BY turn_ordinal, invocation_index
    `.pipe(
      Effect.map((rows) => ({
        threadId: input.threadId,
        records: rows.map((row) => ({
          threadId: row.thread_id as ThreadId,
          providerTurnId: row.provider_turn_id as ProviderTurnId,
          driver: row.driver as ProviderDriverKind,
          turnOrdinal: row.turn_ordinal,
          invocationIndex: row.invocation_index,
          granularity: row.granularity as "invocation" | "turn",
          nativeInvocationId: row.native_invocation_id,
          model: row.model,
          uncachedInputTokens: row.uncached_input_tokens,
          cachedInputTokens: row.cached_input_tokens,
          cacheCreationTokens: row.cache_creation_tokens,
          outputTokens: row.output_tokens,
          reasoningTokens: row.reasoning_tokens,
          startedAt: row.started_at,
          endedAt: row.ended_at,
          durationMs: row.duration_ms,
          reportedCostUsd: row.reported_cost_usd,
        })),
      })),
      Effect.mapError(
        () =>
          new TurnUsageReadError({
            threadId: input.threadId,
            reason: "queryFailed",
            detail: "无法读取该会话的回合用量记录",
          }),
      ),
    );

  // Reads the indexed turn-usage projection: no events and no message bodies. Subagent threads
  // come from the thread projection's lineage, one pass over that table.
  const readThreadUsage = Effect.fn("UsageService.readThreadUsage")(function* (
    input: ThreadUsageInput,
  ) {
    const queryFailed = () =>
      new TurnUsageReadError({
        threadId: input.threadId,
        reason: "queryFailed",
        detail: "无法读取该会话的用量",
      });
    const settings = yield* settingsService.getSettings.pipe(Effect.mapError(queryFailed));
    // A saved price table answers at once. A server with none fetches it in the background (the
    // fetch can take 10s per source): this read answers unknown rather than wait for it.
    yield* loadSavedRates;
    if (rates.size === 0) yield* Effect.forkDetach(ensureRates(false));
    const subagentIds = yield* sql<{ readonly thread_id: string }>`
      WITH RECURSIVE subagents(thread_id, parent_id) AS (
        SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads
        WHERE json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND deleted_at IS NULL
      ),
      tree(thread_id) AS (
        SELECT thread_id FROM subagents WHERE parent_id = ${input.threadId}
        UNION
        SELECT s.thread_id FROM subagents s JOIN tree t ON s.parent_id = t.thread_id
      )
      SELECT thread_id FROM tree
    `.pipe(Effect.mapError(queryFailed));
    const threadIds = [input.threadId, ...subagentIds.map((row) => row.thread_id)];
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly provider_turn_id: string;
      readonly granularity: string;
      readonly model: string | null;
      readonly uncached_input_tokens: number | null;
      readonly cached_input_tokens: number | null;
      readonly cache_creation_tokens: number | null;
      readonly output_tokens: number | null;
      readonly reasoning_tokens: number | null;
      readonly reported_cost_usd: number | null;
    }>`
      SELECT
        u.thread_id,
        u.provider_turn_id,
        u.granularity,
        COALESCE(
          u.model,
          json_extract(pt.payload_json, '$.model'),
          json_extract(r.payload_json, '$.modelSelection.model')
        ) AS model,
        u.uncached_input_tokens,
        u.cached_input_tokens,
        u.cache_creation_tokens,
        u.output_tokens,
        u.reasoning_tokens,
        u.reported_cost_usd
      FROM orchestration_v2_projection_turn_usage u
      LEFT JOIN orchestration_v2_projection_provider_turns pt
        ON pt.provider_turn_id = u.provider_turn_id
      LEFT JOIN orchestration_v2_projection_run_attempts ra ON ra.attempt_id = pt.run_attempt_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = ra.run_id
      WHERE u.thread_id IN ${sql.in(threadIds)}
    `.pipe(Effect.mapError(queryFailed));
    const options = {
      rates,
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      modelAliases: resolveModelAliases(settings.usageModelAliases),
    };
    const toRow = (row: (typeof rows)[number]): ThreadUsageRow => ({
      providerTurnId: row.provider_turn_id,
      granularity: row.granularity === "invocation" ? "invocation" : "turn",
      model: row.model,
      uncachedInputTokens: row.uncached_input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheCreationTokens: row.cache_creation_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      reportedCostUsd: row.reported_cost_usd,
    });
    const own = rows.filter((row) => row.thread_id === input.threadId).map(toRow);
    const children = rows.filter((row) => row.thread_id !== input.threadId).map(toRow);
    return {
      threadId: input.threadId,
      self: aggregateThreadUsage(own, options),
      subagents: subagentIds.length === 0 ? null : aggregateThreadUsage(children, options),
      subagentCount: subagentIds.length,
      total: aggregateThreadUsage([...own, ...children], options),
    } satisfies ThreadUsage;
  });

  return {
    readSummary,
    readSessionUsage,
    readExternalQuotas,
    refreshRates,
    awaitPersisted,
    readThreadTurnUsage,
    readThreadUsage,
  } as const;
});

export const layer = Layer.effect(UsageService, make);
