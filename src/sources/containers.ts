// Docker sizes its own data, so its source never walks a path.
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Bytes } from "../schema.ts";
import type { SourceContext } from "../source.ts";

/** Bytes an owner reported: `frees` is what the owner says deleting gives back. */
export function ownerBytes(frees: number, precision: Bytes["precision"] = "owner"): Bytes {
  return { frees, apparent: frees, shared: 0, precision };
}

const units = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 } as const;

/** Bytes from a size the CLI printed with go-units, such as `5.666MB` or `4.1kB (virtual 2.6GB)`. */
export function parseSize(text: string): number {
  const match = /^([\d.]+)\s*(B|kB|MB|GB|TB|PB)/.exec(text);
  // `N/A` stands for a size the daemon didn't compute.
  // SAFETY: the pattern only captures keys of `units`.
  return match ? Math.round(Number(match[1]) * units[match[2] as keyof typeof units]) : 0;
}

/** Whether `bin` is in a directory on `$PATH`. Reads directories; runs nothing. */
export function onPath(ctx: SourceContext, bin: string): boolean {
  return (ctx.env.PATH ?? "").split(delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      // Not in this directory.
      return false;
    }
  });
}

/** Runs `file args` and parses its JSON output; kills the process when `signal` aborts. */
export function runJson(
  file: string,
  args: readonly string[],
  ctx: SourceContext,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { signal: ctx.signal, env: ctx.env, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim().split("\n")[0] || error.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`\`${file} ${args.join(" ")}\` printed something other than JSON.`));
        }
      },
    );
  });
}
