import { expect, it } from "vitest";
import {
  layoutArrows,
  layoutTasks,
  taskCompletion,
} from "../client/panel/evolution-graph.js";
import type { TaskNode } from "../shared/round.js";

it("renders active dependencies and alternative routes without counting skipped nodes", () => {
  const task: TaskNode = {
    id: "a",
    label: "a",
    base: "B",
    family: "solver",
    stage: "execute",
    state: "done",
    deps: [],
    started: 1,
    task: "implement",
  };
  const tasks: TaskNode[] = [
    {
      ...task,
      id: "end",
      deps: ["a"],
      alternatives: [["a"], ["b"]],
      state: "running",
    },
    task,
    { ...task, id: "b", state: "skipped" },
  ];
  const graph = layoutTasks(tasks);
  expect(graph.ordered.at(-1)?.id).toBe("end");
  expect(taskCompletion(tasks)).toEqual({ done: 1, total: 2, skipped: 1 });
  const view = layoutArrows(graph.ordered, graph.edges);
  expect(view.arrows.length).toBeGreaterThanOrEqual(2);
  for (const arrow of view.arrows) {
    expect(arrow.x).toBeGreaterThan(view.nodeX + view.nodeWidth);
    expect(arrow.x).toBeLessThan(view.width);
    expect(arrow.bottom).toBeLessThan(view.height);
  }
});
