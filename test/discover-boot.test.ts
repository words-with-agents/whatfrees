// Discovery's threads take 0.2 to 0.7 s to start on a busy machine; that time isn't discovery's.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { discover } from "../src/sources/agent-roots.ts";

const late = vi.hoisted(() => ({ ms: 0 }));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");
  // Starts the real thread `late.ms` after it was asked for, and passes on what it says.
  class LateWorker extends EventEmitter {
    private real: InstanceType<typeof actual.Worker> | undefined;
    private readonly orders: unknown[] = [];
    private readonly timer: NodeJS.Timeout;
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super();
      this.timer = setTimeout(() => {
        const real = new actual.Worker(...args);
        for (const event of ["online", "message", "error", "exit"])
          real.on(event, (...rest: unknown[]) => this.emit(event, ...rest));
        for (const order of this.orders) real.postMessage(order);
        this.real = real;
      }, late.ms);
    }
    postMessage(order: unknown) {
      if (this.real) this.real.postMessage(order);
      else this.orders.push(order);
    }
    terminate() {
      clearTimeout(this.timer);
      return this.real?.terminate() ?? Promise.resolve(0);
    }
  }
  return { ...actual, Worker: LateWorker };
});

const base = mkdtempSync(join(realpathSync(tmpdir()), "whatfrees-boot-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("discover", () => {
  it("reads places when its threads come up after the deadline it was given", async () => {
    const dir = join(base, "root");
    for (const name of ["a", "b", "c"]) mkdirSync(join(dir, name, ".git"), { recursive: true });
    const home = join(base, "home");
    mkdirSync(home);
    late.ms = 1500;
    const now = performance.now();
    const found = await discover(
      { home, env: { CLAUDE_CONFIG_DIR: home }, roots: [dir] },
      now + 1000,
      undefined,
      now + 10_000,
    );
    expect(found.seen.size).toBe(3);
    expect(found.complete).toBe(true);
  });
});
