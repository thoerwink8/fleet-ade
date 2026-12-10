import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const KERNEL_RELEASE_PATH = "/proc/sys/kernel/osrelease";

/** WSL 1 reports `...-Microsoft`, WSL 2 reports `...-microsoft-standard-WSL2`. */
export const isWslKernelRelease = (release: string): boolean =>
  release.toLowerCase().includes("microsoft");

/**
 * Services started by systemd lack WSL_DISTRO_NAME and WSL_INTEROP; the kernel release does not.
 * Only Linux can be WSL, so other platforms never read the file; a read failure is not WSL.
 */
export const detectWsl = (platform: NodeJS.Platform) =>
  platform !== "linux"
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        return yield* fileSystem.readFileString(KERNEL_RELEASE_PATH).pipe(
          Effect.map(isWslKernelRelease),
          Effect.orElseSucceed(() => false),
        );
      });
