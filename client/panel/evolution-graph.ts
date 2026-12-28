import type { TaskNode } from "../../shared/rpc.js";

export const families = {
  solver: "Solver 求解组",
  verifier: "Verifier 验证组",
};
export const stages = {
  plan: "建图",
  review: "评审",
  edit: "编辑",
  execute: "执行",
  experiment: "实验",
  audit: "审计",
  supplement: "补证",
  decision: "决策",
};
export const states = {
  queued: "○ 排队",
  running: "● 运行中",
  done: "✓ 已完成",
  failed: "× 失败",
  skipped: "– 已跳过",
  blocked: "! 阻塞",
};
export const phases = {
  planning: "双组规划",
  execution: "执行方案",
  experiment: "Solver 实验",
  audit: "Verifier 审计",
  supplement: "补充证据",
  decision: "决策",
  closed: "已结轮",
  blocked: "已阻塞",
  aborted: "已中止",
};

export function taskCompletion(tasks: TaskNode[]) {
  const skipped = tasks.filter((task) => task.state === "skipped").length;
  return {
    done: tasks.filter((task) => task.state === "done").length,
    total: tasks.length - skipped,
    skipped,
  };
}

export type Dependency = { from: string; to: string; group?: number };

export function layoutTasks(tasks: TaskNode[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const edges: Dependency[] = tasks.flatMap((task) => [
    ...(task.stage === "execute" &&
    !task.deps.length &&
    byId.has(`${task.family}:edit:1`)
      ? [{ from: `${task.family}:edit:1`, to: task.id }]
      : []),
    ...[...new Set(task.deps)].map((from) => ({ from, to: task.id })),
    ...(task.alternatives ?? []).flatMap((group, index) =>
      [...new Set(group)].map((from) => ({
        from,
        to: task.id,
        group: index + 1,
      }))
    ),
  ]);
  const incoming = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  for (const { from, to } of edges) {
    if (!byId.has(from)) continue;
    if (!incoming.has(to)) incoming.set(to, new Set());
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    incoming.get(to)!.add(from);
    outgoing.get(from)!.add(to);
  }
  const ordered = tasks.filter((task) => !incoming.has(task.id));
  for (const task of ordered) {
    for (const child of outgoing.get(task.id) ?? []) {
      const remaining = incoming.get(child)!;
      remaining.delete(task.id);
      if (!remaining.size) ordered.push(byId.get(child)!);
    }
  }
  const visited = new Set(ordered.map((task) => task.id));
  const cyclic = tasks.filter((task) => !visited.has(task.id));
  return {
    ordered: [...ordered, ...cyclic],
    edges,
    byId,
    cyclic: cyclic.length > 0,
  };
}

const STEP = 19;
const NODE_WIDTH = 224;
export function layoutArrows(tasks: TaskNode[], edges: Dependency[]) {
  const rows = new Map(tasks.map((task, index) => [task.id, index]));
  const ports = tasks.map(() => 0);
  const links = edges
    .filter(({ from }) => rows.has(from))
    .map((edge) => {
      const start = rows.get(edge.from)!;
      const end = rows.get(edge.to)!;
      const fromPort = ports[start]++;
      const toPort = ports[end]++;
      return { edge, start, end, fromPort, toPort };
    });
  let height = 4;
  const boxes = tasks.map((task, index) => {
    const rowHeight = Math.max(70, 16 + ports[index] * 9);
    const top = height;
    height += rowHeight + 10;
    return { task, top, height: rowHeight };
  });
  const nodeX = 12;
  const tracks: number[] = [];
  const arrows = links
    .map(({ edge, start, end, fromPort, toPort }) => {
      const y1 = boxes[start].top + 9 + fromPort * 9;
      const y2 = boxes[end].top + 9 + toPort * 9;
      return { edge, y1, y2, top: Math.min(y1, y2), bottom: Math.max(y1, y2) };
    })
    .sort((a, b) => a.top - b.top)
    .map((arrow) => {
      let track = tracks.findIndex((bottom) => bottom + 24 < arrow.top);
      if (track < 0) track = tracks.length;
      tracks[track] = arrow.bottom;
      return { ...arrow, x: nodeX + NODE_WIDTH + 12 + track * STEP };
    });
  return {
    boxes,
    arrows,
    height,
    nodeX,
    nodeWidth: NODE_WIDTH,
    width: nodeX + NODE_WIDTH + tracks.length * STEP + 14,
  };
}
