import { describe, expect, it } from "vite-plus/test";
import { limiter } from "../src/sources/process.ts";

describe("limiter", () => {
  it("never exceeds its concurrency cap or jumps queued waiters when work arrives on completion", async () => {
    const gate = limiter(1);
    let active = 0;
    let peak = 0;
    const order: string[] = [];

    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const third = Promise.withResolvers<void>();
    const started = {
      first: Promise.withResolvers<void>(),
      second: Promise.withResolvers<void>(),
      third: Promise.withResolvers<void>(),
    };

    const start = (
      name: keyof typeof started,
      deferred: PromiseWithResolvers<void>,
      priority = false,
    ) =>
      gate(() => {
        active++;
        peak = Math.max(peak, active);
        order.push(`start:${name}`);
        started[name].resolve();
        return deferred.promise;
      }, priority);

    const finish = (name: string, deferred: PromiseWithResolvers<void>) => {
      order.push(`end:${name}`);
      active--;
      deferred.resolve();
    };

    const p1 = start("first", first);
    const p2 = start("second", second, true);

    await started.first.promise;
    finish("first", first);
    // Simulate another task entering the gate on the same microtask turn as completion,
    // before the woken queued waiter resumes.
    let p3: Promise<void> | undefined;
    queueMicrotask(() => {
      p3 = start("third", third);
    });

    await started.second.promise;
    finish("second", second);
    await started.third.promise;
    finish("third", third);

    await Promise.all([p1, p2, p3]);

    expect(peak).toBe(1);
    expect(order).toEqual([
      "start:first",
      "end:first",
      "start:second",
      "end:second",
      "start:third",
      "end:third",
    ]);
  });
});
