import type { Family } from "./actors.js";

// Default organization sizes for round planning, not global family caps.
export const limits = { solver: 8, verifier: 4 } as const;
export const globalLimit = 32;

type Job = { family: Family; ready: () => boolean; start: () => void };

export class AgentPool {
  private total = 0;
  private lastStarted?: Family;
  private queue: Job[] = [];

  drain() {
    while (this.total < globalLimit) {
      // Give the other organization the next slot when both have ready work.
      // Neither paused jobs nor an idle organization reserve unused capacity.
      let index = this.queue.findIndex(
        ({ family, ready }) => family !== this.lastStarted && ready()
      );
      if (index < 0) index = this.queue.findIndex(({ ready }) => ready());
      if (index < 0) return;
      const [job] = this.queue.splice(index, 1);
      this.lastStarted = job.family;
      this.total++;
      job.start();
    }
  }

  async run<T>(
    family: Family,
    task: () => Promise<T>,
    ready = () => true
  ): Promise<T> {
    await new Promise<void>((start) => {
      this.queue.push({ family, ready, start });
      this.drain();
    });
    try {
      return await task();
    } finally {
      this.total--;
      this.drain();
    }
  }
}
export const agents = new AgentPool();

// Never release the project execution lock while sibling jobs still write evidence.
export async function parallel<A, B>(
  items: readonly A[],
  task: (item: A) => Promise<B>
): Promise<B[]> {
  const results = await Promise.allSettled(
    items.map(async (item) => task(item))
  );
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
