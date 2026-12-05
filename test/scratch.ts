// A file system of the test's own to measure free space on. Linux uses tmpfs. A shared macOS disk
// has other writers whose changes land in the statfs delta, so macOS gets an APFS volume on a RAM disk.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECTORS = 1024 * 1024; // 512 MiB of 512-byte sectors
let volumes = 0;

export interface Scratch {
  /** An empty folder on the test's own file system. */
  dir: string;
  /** Deletes the folder and, on macOS, detaches the volume. */
  dispose: () => void;
}

export function makeScratch(): Scratch {
  if (process.platform !== "darwin") {
    const dir = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "whatfrees-"));
    return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const name = `whatfrees-${process.pid}-${volumes++}`;
  const device = execFileSync("hdiutil", ["attach", "-nomount", `ram://${SECTORS}`], {
    encoding: "utf8",
  }).trim();
  // A busy volume (Spotlight, fseventsd) refuses to detach for a moment.
  const detach = () =>
    execFileSync("hdiutil", ["detach", "-force", "-quiet", device], {
      stdio: "inherit",
      timeout: 100_000,
    });
  try {
    execFileSync("diskutil", ["erasevolume", "APFS", name, device], { stdio: "pipe" });
  } catch (error) {
    detach();
    throw error;
  }
  const dir = realpathSync(`/Volumes/${name}`);
  // Spotlight and Time Machine would write to the volume while a test measures it.
  writeFileSync(join(dir, ".metadata_never_index"), "");
  return { dir, dispose: detach };
}
