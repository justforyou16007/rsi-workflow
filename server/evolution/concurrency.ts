import type { Family } from "./actors.js";

export const limits = {
  producers: 16,
  consumers: 16,
  schedulers: 4,
  verifiers: 4,
} as const;
export const globalLimit = 32;

// Reserve both capacities together. A full family must not block another family.
export class AgentPool {
  private total = 0;
  private active = { producers: 0, consumers: 0, schedulers: 0, verifiers: 0 };
  private queue: { family: Family; ready: () => boolean; start: () => void }[] =
    [];

  drain() {
    while (this.total < globalLimit) {
      const index = this.queue.findIndex(
        ({ family, ready }) => this.active[family] < limits[family] && ready()
      );
      if (index < 0) return;
      const [job] = this.queue.splice(index, 1);
      this.total++;
      this.active[job.family]++;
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
      this.active[family]--;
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
  const results = await Promise.allSettled(items.map(task));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
