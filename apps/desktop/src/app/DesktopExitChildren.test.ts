// @effect-diagnostics nodeBuiltinImport:off - Spawns a real process tree for /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeStream from "node:stream";
import { assert, describe, it } from "@effect/vitest";

import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";

const isRunning = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !"ZX".includes(stat.charAt(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
};

describe.runIf(NodeFS.existsSync("/proc/self/task"))("stopChildProcessesBeforeExit", () => {
  it("terminates every child of the given process before returning", async () => {
    const parent = NodeChildProcess.spawn(
      "sh",
      ["-c", "sleep 60 & echo $!; sleep 60 & echo $!; wait"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      const childPids = await new Promise<Array<number>>((resolve) => {
        let output = "";
        parent.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const pids = output.split("\n").filter(Boolean).map(Number);
          if (pids.length === 2) resolve(pids);
        });
      });
      assert.isTrue(childPids.every(isRunning));

      assert.deepStrictEqual(stopChildProcessesBeforeExit(parent.pid!), []);

      assert.isFalse(childPids.some(isRunning));
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it("kills zygote children before returning and leaves other helpers running", async () => {
    const spawnTitled = async (title: string) => {
      const child = NodeChildProcess.spawn("sleep", ["60"], { argv0: title, stdio: "ignore" });
      await new Promise((resolve) => child.once("spawn", resolve));
      return child;
    };
    // Chromium rewrites a zygote's argv into one space-separated title.
    const zygote = await spawnTitled("/opt/Fleet ADE/t3code --type=zygote --no-sandbox");
    const utility = await spawnTitled("/opt/Fleet ADE/t3code --type=utility");
    try {
      stopZygotesBeforeExit(process.pid);

      assert.isFalse(isRunning(zygote.pid!));
      assert.isTrue(isRunning(utility.pid!));
    } finally {
      zygote.kill("SIGKILL");
      utility.kill("SIGKILL");
    }
  });
  it("settles a mid-exec child whose cmdline reads empty at first", async () => {
    const child = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
    await new Promise((resolve) => child.once("spawn", resolve));
    try {
      // First read hits the exec window: the child is alive but has no memory mappings yet.
      let reads = 0;
      const readCmdline = (pid: number) => {
        if (pid !== child.pid) return "unrelated";
        reads += 1;
        return reads === 1 ? "" : "/opt/Fleet ADE/t3code --type=zygote --no-sandbox";
      };

      stopZygotesBeforeExit(process.pid, readCmdline);

      assert.isTrue(reads >= 2);
      assert.isFalse(isRunning(child.pid!));
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not settle an exited child whose cmdline reads empty", async () => {
    // The parent runs builtins only, so the zombie is never reaped and stays listed.
    // End-of-file on fd 3 (the child holds its last copy) means the child has exited.
    // A correct run takes a read or two; burning the whole settle budget takes 101.
    const parent = NodeChildProcess.spawn(
      "sh",
      ["-c", 'sh -c "exit 0" & z=$!; exec 3>&-; echo "$z"; exec sleep 60'],
      { stdio: ["ignore", "pipe", "ignore", "pipe"] },
    );
    try {
      const exited = new Promise<void>((resolve) => {
        (parent.stdio[3] as NodeStream.Readable).once("end", resolve).resume();
      });
      const zombiePid = await new Promise<number>((resolve) => {
        parent.stdout!.on("data", (chunk: Buffer) => {
          const pid = Number(chunk.toString().trim());
          if (pid > 0) resolve(pid);
        });
      });
      await exited;
      let reads = 0;
      const readCmdline = (pid: number) => {
        if (pid !== zombiePid) return "unrelated";
        reads += 1;
        return "";
      };

      stopZygotesBeforeExit(parent.pid!, readCmdline);

      assert.isFalse(isRunning(zombiePid));
      assert.isTrue(reads <= 10);
    } finally {
      parent.kill("SIGKILL");
    }
  });
});
