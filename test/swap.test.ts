// The swap file: one far bigger than the machine needs is offered rebuilt at a size that covers it.
import { describe, expect, it } from "vite-plus/test";
import { swapEntries, type SwapFacts } from "../src/sources/swap.ts";

const GIB = 1024 ** 3;
const EXT4 = 0xef53;

/** A machine with `ram` GiB of RAM and a swap file at /swapfile of `size` GiB, `used` GiB of it in use. */
function machine(
  ram: number,
  size: number,
  used: number,
  cmdline = "ro quiet nohibernate",
): SwapFacts {
  return {
    swaps: [
      "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority",
      `/swapfile                               file\t\t${size * 1024 * 1024 - 4}\t\t${Math.round(used * 1024 * 1024)}\t\t-2`,
    ].join("\n"),
    meminfo: `MemTotal:       ${ram * 1024 * 1024} kB\nMemFree:          123456 kB\n`,
    cmdline,
    file: (path) => (path === "/swapfile" ? { bytes: size * GIB, fsType: EXT4 } : undefined),
  };
}

describe("swap", () => {
  it("sizes a 32 GB swap file on 15 GB down to 8 GB", () => {
    const [entry, ...rest] = swapEntries(machine(15, 32, 2.4));
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      what: "Oversized swap file",
      path: "/swapfile",
      verdict: "ask",
      bytes: { frees: 24 * GIB, precision: "exact" },
      evidence: expect.arrayContaining([
        "It takes 32.0 GiB; the machine has 15.0 GiB of RAM and 2.4 GiB of swap in use.",
        "Twice the swap in use, or half the RAM when that is more, rounded up, is 8 GiB.",
      ]),
    });
    expect(entry?.command.join(" ")).toBe(
      "sudo swapoff /swapfile && sudo rm -f -- /swapfile && sudo fallocate -l 8G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile",
    );
  });

  it("keeps room for twice the swap in use, and leaves a file within 4 GiB of its size", () => {
    expect(swapEntries(machine(15, 32, 6))[0]?.command).toContain("12G");
    expect(swapEntries(machine(15, 8, 2.4))).toEqual([]);
    expect(swapEntries(machine(15, 11, 2.4))).toEqual([]);
  });

  it("skips a machine that resumes from swap, and asks about one that may hibernate", () => {
    expect(swapEntries(machine(15, 32, 2.4, "ro resume=UUID=abc"))).toEqual([]);
    for (const boot of ["", "ro quiet", "noresume", "hibernate=noresume"]) {
      const [entry] = swapEntries(machine(15, 32, 2.4, boot));
      expect(entry?.verdict, boot).toBe("ask");
      expect(entry?.evidence?.join(" "), boot).toMatch(/Hibernating needs swap as big as the RAM/);
    }
    for (const boot of ["ro nohibernate", "ro hibernate=no"])
      expect(swapEntries(machine(15, 32, 2.4, boot))[0]?.evidence?.join(" "), boot).not.toMatch(
        /hibernat/i,
      );
  });

  it("skips swap partitions and files on file systems fallocate can't make swap on", () => {
    const facts = machine(15, 32, 2.4);
    expect(swapEntries({ ...facts, swaps: facts.swaps.replace("file", "partition") })).toEqual([]);
    expect(
      swapEntries({ ...facts, file: () => ({ bytes: 32 * GIB, fsType: 0x9123683e }) }),
    ).toEqual([]);
  });
});
