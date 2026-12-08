// A swap file sized for a machine it no longer fits, such as an installer's default several times
// what the machine ever swaps. Rebuilding it smaller frees the rest.
import { lstatSync, statfsSync } from "node:fs";
import { defineSource, type Found } from "../source.ts";
import { readText } from "./agent-roots.ts";
import { ownerBytes } from "./containers.ts";

const GIB = 1024 ** 3;

/** Less to free than this isn't worth turning swap off for. */
const MIN_FREES = 4 * GIB;

/** ext4 and XFS: the file systems where swapon takes a file fallocate made. */
const FALLOCATE_FS = new Set([0xef53, 0x58465342]);

/**
 * What the kernel says about memory and swap, and what a swap file takes on its file system.
 * @internal Exported for the tests, which can't make a 32 GiB swap file.
 */
export interface SwapFacts {
  /** `/proc/swaps`. */
  swaps: string;
  /** `/proc/meminfo`. */
  meminfo: string;
  /** `/proc/cmdline`. */
  cmdline: string;
  /** The bytes the file takes and its file system's type, or undefined when it can't be read. */
  file(path: string): { bytes: number; fsType: number } | undefined;
}

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;

/**
 * One entry per swap file bigger than twice the swap in use, or half the RAM, by 4 GiB or more.
 * @internal
 */
export function swapEntries(facts: SwapFacts): Found[] {
  const boot = facts.cmdline.trim().split(/\s+/);
  // A machine that resumes from swap writes its RAM there, so swap smaller than RAM breaks resume.
  if (boot.some((arg) => arg.startsWith("resume="))) return [];
  const hibernates = !boot.some((arg) => arg === "nohibernate" || arg === "hibernate=no");
  const ram = Number(/^MemTotal:\s+(\d+) kB$/m.exec(facts.meminfo)?.[1]) * 1024;
  if (!ram) return [];
  return facts.swaps
    .split("\n")
    .slice(1)
    .flatMap((line): Found[] => {
      const [name, type, , used] = line.trim().split(/\s+/);
      if (name === undefined || type !== "file" || used === undefined) return [];
      // /proc/swaps writes a space in a path as \040.
      const path = name.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
      const file = facts.file(path);
      if (file === undefined || !FALLOCATE_FS.has(file.fsType)) return [];
      const usedBytes = Number(used) * 1024;
      const size = Math.ceil(Math.max(2 * usedBytes, ram / 2) / GIB);
      const frees = file.bytes - size * GIB;
      if (frees < MIN_FREES) return [];
      return [
        {
          what: "Oversized swap file",
          path,
          bytes: ownerBytes(frees, "exact"),
          verdict: "ask",
          evidence: [
            `It takes ${gib(file.bytes)}; the machine has ${gib(ram)} of RAM and ${gib(usedBytes)} of swap in use.`,
            `Twice the swap in use, or half the RAM when that is more, rounded up, is ${size} GiB.`,
            "swapoff moves what is in swap back to RAM first, so run it when the RAM has room for it.",
            "The new file keeps the path, so /etc/fstab still names it.",
            ...(hibernates
              ? [
                  "Nothing on the kernel command line turns hibernation off, and systemd can hibernate to a swap file through EFI without resume=. Hibernating needs swap as big as the RAM, so check that this machine never hibernates first.",
                ]
              : []),
          ],
          // prettier-ignore
          command: [
            "sudo", "swapoff", path, "&&", "sudo", "rm", "-f", "--", path, "&&",
            "sudo", "fallocate", "-l", `${size}G`, path, "&&", "sudo", "chmod", "600", path, "&&",
            "sudo", "mkswap", path, "&&", "sudo", "swapon", path,
          ],
          lastUsed: null,
        },
      ];
    });
}

export const swap = defineSource({
  id: "swap",
  description:
    "A swap file 4 GiB or more bigger than twice the swap in use, or half the RAM, on a machine that doesn't resume from swap.",
  platforms: ["linux"],
  detect: () => /\sfile\s/.test(readText("/proc/swaps") ?? ""),
  entries: () =>
    swapEntries({
      swaps: readText("/proc/swaps") ?? "",
      meminfo: readText("/proc/meminfo") ?? "",
      cmdline: readText("/proc/cmdline") ?? "",
      file(path) {
        try {
          return { bytes: lstatSync(path).blocks * 512, fsType: statfsSync(path).type };
        } catch {
          // A swap file whatfrees can't stat has no size to offer.
          return undefined;
        }
      },
    }),
});
