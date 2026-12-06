/** Resolves with `fallback` at `deadline` (a `performance.now()` time) unless `work` settles first. */
export function by<T>(work: Promise<T>, deadline: number, fallback: T): Promise<T> {
  if (!Number.isFinite(deadline)) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), Math.max(0, deadline - performance.now()));
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
