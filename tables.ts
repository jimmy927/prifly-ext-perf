/**
 * The process table, Docker's containers and, on a host on Windows itself,
 * the host's own Windows processes: what the prifly tab and the nanny are
 * made from, read only while someone looks (`index.ts` says when).
 *
 * A host inside WSL reads its own `/proc` and `/sys/fs/cgroup`, at once. A
 * host on Windows itself reads the same files through the shell inside WSL
 * (`wsl-exe.ts`), one read in flight at a time, and its own processes from
 * Windows' process list through the shared PowerShell (`windows.ts`).
 */

import { homedir } from "node:os";
import {
  type ContainerInfo,
  type ContainerSnapshot,
  containerInfos,
  DOCKER_INSPECT,
  DOCKER_STATS,
  ownerOf,
  parseInspect,
  parseStats,
  readContainerStats,
  readContainers,
} from "./docker";
import {
  parseScan,
  readTranscripts,
  Starters,
  type TranscriptReader,
  transcriptRoots,
  transcriptScan,
} from "./docker-starter";
import type { ExtensionApi, ExtensionSession } from "./prifly-api";
import { type ProcSnapshot, readProcs } from "./procs";
import { parsePssRead, pssRead, readPss } from "./pss";
import { keep } from "./ring";
import { hostTreeOf, windowsProcessList } from "./windows";
import { WindowsHostLive } from "./windows-host-live";
import { PROCS_READ, parseProcsRead, type WslLinux } from "./wsl-exe";

/** Containers' names and mounts change only when one starts or stops. */
const DOCKER_EVERY = 10_000;
/**
 * Where the cgroups show no container, Docker's stats are asked this often
 * while some run, and this much more seldom while none does or Docker does not answer.
 */
const STATS_EVERY = 2_000;
const STATS_IDLE = 10_000;
/**
 * The longest a read through WSL may take. The process table's read that takes
 * longer ends the shell, and WSL counts as gone; the others' (`runAside`) end
 * only their own.
 */
const WSL_TIMEOUT = 10_000;
/** The transcript scan's: it reads up to 2 MB of every session's transcripts, hundreds of MB in all. */
const SCAN_TIMEOUT = 60_000;
/** The `claude` processes' PSS walks their page tables: at most this often. */
const PSS_EVERY = 10_000;
/**
 * The host's own Windows processes come from `topProcesses`' listing every 10 s
 * (`keepWindowsHost`). Their rates are counters over the real time between two
 * readings (`averageProcs`), so the first reading of an open window is followed
 * by one of the list alone this soon after: `topProcesses` takes 2 s, and the
 * tab would read 0 until the second reading.
 */
const WINDOWS_HOST_SECOND = 1_000;

export type TableDeps = {
  /** What reads the WSL VM on a host on Windows itself; null where this host's `/proc` is Linux. */
  wsl: WslLinux | null;
  /** Whether Windows' tools are there to list the host's own processes. */
  windows: boolean;
  /** This host's pid: a Windows pid on a host on Windows itself. */
  hostPid: number;
  /** What lists the Windows processes for the early second reading; `windowsProcessList` unless a test gives its own. */
  windowsList?: () => Promise<string>;
  /** What runs the per-second read of the host's processes (`liveRead`); `powershell` unless a test gives its own. */
  windowsLive?: (script: string, timeout: number) => Promise<string>;
  /** The sessions the host knows (`ExtensionSession`), for finding who started a container from the transcripts; none unless given. */
  sessions?: () => ExtensionSession[];
  log: (event: string, data: { error: string }) => void;
};

export class Tables {
  /** Process tables, newest last. */
  readonly procs: ProcSnapshot[] = [];
  /** Docker's containers, read with the process table while the window is open. */
  readonly containers: ContainerSnapshot[] = [];
  /** What each container is, by id, as Docker last said (`docker.ts`). */
  dockerInfos = new Map<string, ContainerInfo>();
  /** Who started the containers whose paths name no session, from the transcripts (`docker-starter.ts`). */
  readonly starters: Starters;
  /** On a host on Windows itself, the host and all it started there; empty elsewhere. */
  readonly windowsHost: ProcSnapshot[] = [];
  /** Their CPU and working set every second, for the pids of the newest tree (`windows-host-live.ts`). */
  readonly windowsHostLive: WindowsHostLive;
  /**
   * The PSS of the sessions' `claude` processes, by pid (`pss.ts`), read while
   * the Memory tab is open; a pid it could not read is absent.
   */
  pss = new Map<number, number>();
  private readonly deps: TableDeps;
  private pssAt = 0;
  private pssReading = false;
  /** Counts `clearPss` calls: a read through WSL that lands after one is dropped. */
  private pssGeneration = 0;
  private dockerAt = 0;
  /** When Docker's stats may be asked next, and whether they are being read. */
  private statsNext = 0;
  private statsReading = false;
  /** Whether the last stats read failed: logged only when it starts failing. */
  private statsFailing = false;
  private procsReading = false;
  /** Whether the early second reading of the host's processes was asked for since the window opened. */
  private windowsHostEarly = false;
  private windowsHostReading = false;
  private stopped = false;

  constructor(deps: TableDeps) {
    this.deps = deps;
    this.windowsHostLive = new WindowsHostLive(deps.hostPid, deps.log, deps.windowsLive);
    // On Windows the transcripts are WSL's files: asked of a command inside WSL, never read across.
    const wsl = deps.wsl;
    const read: TranscriptReader =
      wsl === null
        ? async (sessions, since) => ({
            text: readTranscripts(sessions, since, transcriptRoots(homedir())),
            home: homedir(),
          })
        : (sessions, since) =>
            wsl
              .runAside("transcripts", transcriptScan(sessions, since), SCAN_TIMEOUT)
              .then(parseScan);
    this.starters = new Starters(read, (error) => deps.log("docker_starters_failed", { error }));
  }

  /** Whether this host's own Windows processes are read: only on a host on Windows itself. */
  get native(): boolean {
    return this.deps.wsl !== null;
  }

  /** While the window is open: the table and the containers, kept `seconds`, and the host's own processes. */
  readAll(seconds: number, now: number): void {
    const wsl = this.deps.wsl;
    if (wsl === null) {
      keep(this.procs, readProcs(), seconds);
      this.keepCgroups(readContainers(), wsl, seconds, now);
      return;
    }
    this.readThroughWsl(wsl, seconds, true);
    if (!this.deps.windows) return;
    this.readWindowsHostEarly(seconds, now);
    this.windowsHostLive.read(this.windowsHost, seconds, now);
  }

  /** For the nanny: the table alone, kept `seconds`. */
  readProcs(seconds: number): void {
    const wsl = this.deps.wsl;
    if (wsl === null) keep(this.procs, readProcs(), seconds);
    else this.readThroughWsl(wsl, seconds, false);
  }

  /**
   * While the Memory tab is open: the PSS of `pids` (the `claude` processes),
   * at most every 10 s, through the shell inside WSL on a host on Windows
   * itself. A read that fails is logged and leaves the RSS to stand in.
   */
  readPss(pids: readonly number[], now: number): void {
    if (this.pssReading || now - this.pssAt < PSS_EVERY) return;
    this.pssAt = now;
    const wsl = this.deps.wsl;
    const command = pssRead(pids);
    if (command === null) {
      this.pss = new Map();
      return;
    }
    if (wsl === null) {
      this.pss = readPss(pids);
      return;
    }
    if (wsl.absent !== "") return;
    this.pssReading = true;
    const generation = this.pssGeneration;
    wsl
      .runAside("pss", command, WSL_TIMEOUT)
      .then((out) => {
        // Not when the tab was left (`clearPss`) while it read: that answer says nothing now.
        if (wsl.absent === "" && !this.stopped && generation === this.pssGeneration) {
          this.pss = parsePssRead(out);
        }
      })
      .catch((error: unknown) => {
        if (wsl.absent === "") this.deps.log("wsl_pss_failed", { error: String(error) });
      })
      .finally(() => {
        this.pssReading = false;
      });
  }

  /** The Memory tab is closed: no PSS is read, and what was is let go of. */
  clearPss(): void {
    this.pss = new Map();
    this.pssAt = 0;
    this.pssGeneration += 1;
  }

  /** Forgets what was kept: it is from before a gap, and says nothing about now. */
  clear(): void {
    this.procs.length = 0;
    this.containers.length = 0;
    this.windowsHost.length = 0;
    // The window opens again (or the gap ended): the first reading is `topProcesses`', and the second follows soon.
    this.windowsHostEarly = false;
    this.windowsHostLive.clear();
    this.statsNext = 0;
    this.clearPss();
  }

  /** WSL is gone: its table and containers go, the host's own Windows processes stay. */
  clearWsl(): void {
    this.procs.length = 0;
    this.containers.length = 0;
    this.statsNext = 0;
    this.clearPss();
  }

  /** No answer that lands after this is kept. */
  stop(): void {
    this.stopped = true;
    this.windowsHostLive.stop();
  }

  /**
   * The containers from their cgroups; where those show none, from Docker's
   * stats instead (`readContainerStats`), which see past WSL's per-distro cgroup namespace.
   */
  private keepCgroups(
    containers: ContainerSnapshot,
    wsl: WslLinux | null,
    seconds: number,
    now: number,
  ): void {
    if (containers.containers.size > 0) {
      this.keepContainers(containers, seconds, now);
      return;
    }
    if (this.statsReading || now < this.statsNext) return;
    this.statsReading = true;
    const read =
      wsl === null
        ? readContainerStats()
        : wsl
            .runAside("docker", DOCKER_STATS, WSL_TIMEOUT)
            .then((out) => parseStats(out, Date.now()));
    read
      .then((found) => {
        this.statsFailing = false;
        this.statsNext = Date.now() + (found.containers.size > 0 ? STATS_EVERY : STATS_IDLE);
        if (this.stopped || (wsl !== null && wsl.absent !== "")) return;
        this.keepContainers(found, seconds, Date.now());
      })
      .catch((error: unknown) => {
        this.statsNext = Date.now() + STATS_IDLE;
        if (!this.statsFailing) this.deps.log("docker_stats_failed", { error: String(error) });
        this.statsFailing = true;
      })
      .finally(() => {
        this.statsReading = false;
      });
  }

  private keepContainers(containers: ContainerSnapshot, seconds: number, now: number): void {
    keep(this.containers, containers, seconds);
    // Docker is asked only when a container runs: with none there may be no Docker to ask.
    if (containers.containers.size === 0 || now - this.dockerAt <= DOCKER_EVERY) return;
    this.dockerAt = now;
    const wsl = this.deps.wsl;
    const infos =
      wsl === null
        ? containerInfos()
        : wsl.runAside("docker", DOCKER_INSPECT, WSL_TIMEOUT).then(parseInspect);
    infos
      .then((found) => {
        this.dockerInfos = found;
        const sessions = this.deps.sessions?.() ?? [];
        this.starters.refresh(
          found,
          sessions,
          (info) => ownerOf(info, sessions) !== "",
          Date.now(),
        );
      })
      // Until Docker answers, the containers go by their ids.
      .catch((error: unknown) => this.deps.log("docker_failed", { error: String(error) }));
  }

  /**
   * The table, and with `containers` the containers' counters, through the
   * shell inside WSL; at most one read in flight. A read that fails while WSL
   * still counts as running is logged; the table goes when WSL does (`index.ts`).
   */
  private readThroughWsl(wsl: WslLinux, seconds: number, containers: boolean): void {
    if (this.procsReading || wsl.absent !== "") return;
    this.procsReading = true;
    wsl
      .run(PROCS_READ, WSL_TIMEOUT)
      .then((out) => {
        const read = parseProcsRead(out, Date.now());
        if (read.procs.procs.size === 0) {
          throw new Error(`no process in what it printed: ${out.slice(0, 200)}`);
        }
        // WSL went while it read: what it read says nothing about now.
        if (wsl.absent !== "" || this.stopped) return;
        keep(this.procs, read.procs, seconds);
        if (containers) this.keepCgroups(read.containers, wsl, seconds, Date.now());
      })
      .catch((error: unknown) => {
        if (wsl.absent === "") this.deps.log("wsl_procs_failed", { error: String(error) });
      })
      .finally(() => {
        this.procsReading = false;
      });
  }

  /**
   * The host and every process under it, from `topProcesses`' output (`index.ts`
   * reads it every 10 s). Not kept when that holds no process list (`listerr|`)
   * or the host is not in it: the tree keeps its last value, and the failure is logged.
   */
  keepWindowsHost(out: string, seconds: number): void {
    if (this.stopped) return;
    const tree = hostTreeOf(out, this.deps.hostPid, Date.now());
    if (tree.procs.size === 0) {
      const why = /^listerr\|(.*)$/m.exec(out)?.[1]?.trim();
      this.deps.log("windows_host_failed", {
        error: why ? `process list: ${why}` : "the host is not in the process list",
      });
      return;
    }
    keep(this.windowsHost, tree, seconds);
  }

  /**
   * With one reading kept, the process list alone gives the second, `WINDOWS_HOST_SECOND`
   * after the first; asked once per opening, so a failure is not asked again every second.
   */
  private readWindowsHostEarly(seconds: number, now: number): void {
    const first = this.windowsHost[0];
    if (this.windowsHostEarly || this.windowsHostReading || this.windowsHost.length !== 1) return;
    if (first === undefined || now - first.at < WINDOWS_HOST_SECOND) return;
    this.windowsHostEarly = true;
    this.windowsHostReading = true;
    (this.deps.windowsList ?? windowsProcessList)()
      .then((out) => this.keepWindowsHost(out, seconds))
      .catch((error: unknown) => this.deps.log("windows_host_failed", { error: String(error) }))
      .finally(() => {
        this.windowsHostReading = false;
      });
  }
}

/** The tables for the extension's host: `wsl` is null where this host's `/proc` is Linux. */
export function tablesOf(api: ExtensionApi, wsl: WslLinux | null, windows: boolean): Tables {
  return new Tables({
    wsl,
    windows,
    hostPid: process.pid,
    sessions: () => api.sessions(),
    log: (event, data) => api.log(event, data),
  });
}
