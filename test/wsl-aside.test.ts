// Scripts run beside the reads' shell (`WslLinux.runAside`): one that is slow
// or hangs never takes the reads down with it.

import { describe, expect, test } from "bun:test";
import type { ShellChild } from "../shell";
import type { LinuxRaw } from "../wsl";
import { WslLinux } from "../wsl-exe";

/** A fake `wsl.exe -e sh`: what was written to it, and its answers. */
class FakeSh implements ShellChild {
  written: string[] = [];
  killed = false;
  private data: (chunk: string) => void = () => {};
  private readonly exited: ((reason: string) => void)[] = [];
  write(text: string): void {
    this.written.push(text);
  }
  kill(): void {
    this.killed = true;
  }
  onData(listener: (chunk: string) => void): void {
    this.data = listener;
  }
  onExit(listener: (reason: string) => void): void {
    this.exited.push(listener);
  }
  /** Answers the last command: `out`, then the end marker it asked for. */
  answer(out: string): void {
    const id = /<<END-(.+?)>>/.exec(this.written.at(-1) ?? "")?.[1];
    this.data(`${out}<<END-${id}>>\n`);
  }
  end(reason: string): void {
    for (const listener of this.exited) listener(reason);
  }
}

const settle = () => new Promise((done) => setTimeout(done, 5));

/** Enough of `/proc` for `WslLinux` to count WSL as read. */
const BLOB =
  "==> /proc/stat <==\ncpu  1 0 1 10 0 0 0 0 0 0\ncpu0 1 0 1 10\n\n==> /proc/meminfo <==\nMemTotal: 1000 kB\nMemAvailable: 500 kB\n";

function setup() {
  const children: FakeSh[] = [];
  const reads: LinuxRaw[] = [];
  const wsl = new WslLinux({
    spawn: () => {
      const child = new FakeSh();
      children.push(child);
      return child;
    },
    probe: async () => "",
    onRead: (raw) => reads.push(raw),
  });
  return { wsl, children, reads };
}

describe("a script beside the reads' shell", () => {
  test("a side script that times out ends its own shell alone: WSL is still read", async () => {
    const { wsl, children, reads } = setup();
    wsl.poll();
    await settle();
    wsl.poll();
    children[0]?.answer(BLOB);
    await settle();
    await expect(wsl.runAside("transcripts", "find", 20)).rejects.toThrow(
      "script timed out after 20 ms",
    );
    expect(children[1]?.killed).toBe(true);
    expect(children[0]?.killed).toBe(false);
    expect(wsl.absent).toBe("");
    wsl.poll();
    children[0]?.answer(BLOB);
    await settle();
    expect(reads).toHaveLength(2);
    // The lane's next script gets a new shell, which stays for the one after.
    const again = wsl.runAside("transcripts", "find", 1000);
    children[2]?.answer("found");
    expect(await again).toContain("found");
    const third = wsl.runAside("transcripts", "find", 1000);
    children[2]?.answer("more");
    expect(await third).toContain("more");
    expect(children).toHaveLength(3);
  });

  test("the side shells go with the reads' own, and none is started while WSL is gone", async () => {
    const { wsl, children } = setup();
    await expect(wsl.runAside("pss", "head", 20)).rejects.toThrow("Looking for WSL");
    wsl.poll();
    await settle();
    wsl.poll();
    children[0]?.answer(BLOB);
    await settle();
    const asked = wsl.runAside("pss", "head", 1000);
    children[0]?.end("exit 1: terminated");
    await expect(asked).rejects.toThrow("shell closed");
    expect(children[1]?.killed).toBe(true);
    await expect(wsl.runAside("pss", "head", 20)).rejects.toThrow("WSL's shell ended");
    expect(children).toHaveLength(2);
  });
});
