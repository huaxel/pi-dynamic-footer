import type { RawBackend } from "./types.js";

export function createMemoryBackend(initial?: Map<string, string>): RawBackend {
  const store = initial ?? new Map<string, string>();
  let mutationQueue = Promise.resolve();

  function queueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = mutationQueue.then(operation, operation);
    mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  return {
    async read(name) {
      await mutationQueue;
      return store.get(name);
    },

    write(name, content) {
      return queueMutation(async () => {
        store.set(name, content);
      });
    },

  };
}
