import { z } from "zod";
import type { TaskNode } from "../../shared/rpc.js";

const text = z.string().trim().min(1);
const slug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const nodeFields = { label: text, task: text };

export const proposalSchema = z
  .object({
    nodes: z.array(
      z
        .object({
          id: slug,
          ...nodeFields,
          deps: z.array(text).optional(),
          alternatives: z.array(z.array(text)).min(1).optional(),
        })
        .strict()
    ),
  })
  .strict();

export const reviewSchema = z
  .object({
    observations: z.array(text),
  })
  .strict();

const editNodeSchema = z
  .object({
    id: text,
    ...nodeFields,
    owner: z.number().int().positive(),
    deps: z.array(text),
    alternatives: z.array(z.array(text)).min(1).optional(),
    sources: z.array(text),
  })
  .strict();

export const editSchema = z
  .object({
    nodes: z.array(editNodeSchema).min(1),
    selected: z.array(text).min(1),
    root: text,
    rationale: text,
  })
  .strict();

export type Proposal = z.infer<typeof proposalSchema>;
export type Edit = z.infer<typeof editSchema>;

type Family = TaskNode["family"];

export const proposalFormat = `Return only JSON: {"nodes":[{"id":"baseline","label":"Establish baseline","task":"State the goal, expected deliverable and concrete completion criteria.","deps":[]}]}
Use unique local IDs within your proposal (letters, digits, underscores and hyphens; start with a letter or digit). Dependencies may reference your local IDs or exact IDs from your organization's previous graph. Omit deps or use [] for no prerequisites. Optional alternatives is an array of prerequisite groups, e.g. [["baseline","async"],["baseline","batch"]]: all IDs in a group are required together, and any one group suffices. Include an end-to-end route when feasible; for Verifier work, state the required checks and minimum environment runs in the task text. An empty nodes array means no new ideas.`;

export const reviewFormat = `Return only JSON: {"observations":["Actionable review note with the IDs it applies to"]}.
Use pN:local-id for proposal nodes (N is the 1-based proposal position in the supplied list) and exact IDs for previous graph nodes. Identify equivalent work, distinct alternatives, incorrect dependencies, missing evidence, parallel work and suggested owners. Do not rewrite the proposals. Use [] if there are no observations.`;

export const editFormat = `Return only JSON: {"nodes":[{"id":"baseline","label":"Baseline","task":"Capture the baseline and publish reproducible measurements.","owner":1,"deps":[],"sources":["p1:baseline","p2:measure"]}],"selected":["baseline"],"root":"baseline","rationale":"Explain route selection, review decisions and any environment requests."}
- Every node needs a unique id, label, task (including deliverable and completion criteria), integer owner from 1 through the organization's worker count, deps array and sources array. For a new node use a local ID (letters, digits, underscores and hyphens; start with a letter or digit). The compiler adds the organization prefix. To revise or select a previous execution node, include its exact stable ID in nodes. Omitted previous execution nodes are retained but skipped. In deps, alternatives, selected and root, use the exact IDs as entered in nodes (or the exact stable ID of a retained previous node in alternatives).
- In sources use pN:local-id, e.g. p2:measure for node measure from the second proposal. Map every proposal node exactly once, including unselected ideas. Merge equivalent proposals by listing their source tokens on the same node; keep distinct ideas as separate branches. Use previous:<exact-stable-id> to explicitly cite prior nodes, and [] for work with no input source. Sources are not dependencies.
- deps is the chosen prerequisite group for a selected node; [] means none. Optional alternatives lists all valid prerequisite groups, including the chosen group, e.g. [["baseline","async"],["baseline","batch"]]. Groups are OR; members within each group are AND. To select a combination, explicitly list the combined group. For an unselected node, use alternatives to preserve choices (or just deps to describe its sole group). All references must exist and the full graph, including unselected alternatives, must be acyclic.
- List every node on the active route in selected, and no other nodes. Every selected node's deps must also be selected. Set root to the one selected end node that delivers the complete candidate or verification plan and depends, directly or transitively, on every other selected node. Do not omit any mandatory work or turn it into an option.`;

function unique(values: string[], context: string): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`${context}: duplicate ${value}`);
    seen.add(value);
  }
  return seen;
}

/** Validate the union of all dependency groups, not just the scheduled route. */
function validateDependencies(nodes: TaskNode[]): void {
  const depsById = new Map(
    nodes.map((node) => [
      node.id,
      new Set([node.deps, ...(node.alternatives ?? [])].flat()),
    ])
  );
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Dependency cycle at ${id}`);
    visiting.add(id);
    for (const dep of depsById.get(id)!) {
      if (!depsById.has(dep))
        throw new Error(`${id}: unknown dependency ${dep}`);
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of depsById.keys()) visit(id);
}

/** Return the sole active execution sink, even after its tasks have started or finished. */
export function selectedRoot(nodes: TaskNode[]): TaskNode {
  const active = nodes.filter(
    (node) => node.stage === "execute" && node.state !== "skipped"
  );
  unique(
    active.map((node) => node.id),
    "Selected node IDs"
  );
  const byId = new Map(active.map((node) => [node.id, node]));
  const prerequisites = new Set<string>();
  for (const node of active) {
    for (const dep of node.deps) {
      if (!byId.has(dep))
        throw new Error(`${node.id}: dependency ${dep} is not selected`);
      prerequisites.add(dep);
    }
  }
  const ends = active.filter((node) => !prerequisites.has(node.id));
  if (ends.length !== 1)
    throw new Error("Expected exactly one selected end node");
  const root = ends[0]!;
  const covered = new Set<string>();
  const pending = [root.id];
  while (pending.length) {
    const id = pending.pop()!;
    if (covered.has(id)) continue;
    covered.add(id);
    pending.push(...byId.get(id)!.deps);
  }
  if (covered.size !== active.length)
    throw new Error(`${root.id}: end node does not cover all selected nodes`);
  return root;
}

export function compileGraph(
  family: Family,
  proposals: Proposal[],
  edit: Edit,
  previous: TaskNode[],
  base: string,
  count: number
): TaskNode[] {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("Worker count must be a positive integer");
  const draft = editSchema.parse(edit);
  const proposalSources = new Set<string>();
  for (const [index, proposal] of proposals.entries()) {
    const refs = proposalSchema
      .parse(proposal)
      .nodes.map((node) => `p${index + 1}:${node.id}`);
    for (const ref of unique(refs, `Proposal ${index + 1}`))
      proposalSources.add(ref);
  }

  const prior = previous.filter(
    (node) => node.family === family && node.stage === "execute"
  );
  unique(
    prior.map((node) => node.id),
    "Previous node IDs"
  );
  const byPreviousId = new Map(prior.map((node) => [node.id, node]));
  const selected = unique(draft.selected, "Selected IDs");
  const editedIds = unique(
    draft.nodes.map((node) => node.id),
    "Edited node IDs"
  );
  const ids = new Map(prior.map((node) => [node.id, node.id]));
  for (const id of editedIds) {
    if (byPreviousId.has(id)) continue;
    if (!slug.safeParse(id).success || /^(solver|verifier)-/.test(id)) {
      throw new Error(
        `${id}: use an unprefixed local ID for a new node or an exact previous ID`
      );
    }
    ids.set(id, `${family}-${id}`);
  }
  unique([...ids.values()], "Compiled node IDs (reuse exact previous IDs)");
  for (const id of selected) {
    if (!editedIds.has(id))
      throw new Error(`Selected ID ${id} is missing from edited nodes`);
  }
  if (!selected.has(draft.root))
    throw new Error(`Root ${draft.root} is not selected`);

  const mappedSources = new Set<string>();
  function resolveDeps(refs: string[], id: string): string[] {
    return [...unique(refs, `${id} dependencies`)].map((ref) => {
      const resolved = ids.get(ref);
      if (resolved === undefined)
        throw new Error(`${id}: unknown dependency ${ref}`);
      return resolved;
    });
  }

  const nodes: TaskNode[] = draft.nodes.map((node) => {
    const { id, owner } = node;
    const active = selected.has(id);
    if (owner > count)
      throw new Error(`${id}: owner must be between 1 and ${count}`);
    const deps = resolveDeps(node.deps, id);
    const groups = node.alternatives?.map((group) => resolveDeps(group, id));
    if (
      groups &&
      (active || deps.length) &&
      !groups.some((group) => {
        const members = new Set(group);
        return (
          group.length === deps.length && deps.every((dep) => members.has(dep))
        );
      })
    ) {
      throw new Error(`${id}: deps must match one full alternative group`);
    }
    const sources = unique(node.sources, `${id} sources`);
    for (const source of sources) {
      if (
        source.startsWith("previous:") &&
        byPreviousId.has(source.slice("previous:".length))
      )
        continue;
      if (!proposalSources.has(source))
        throw new Error(`${id}: unknown source ${source}`);
      if (mappedSources.has(source))
        throw new Error(`${source}: source mapped more than once`);
      mappedSources.add(source);
    }
    const alternatives =
      groups ?? (!active && deps.length ? [deps] : undefined);
    return {
      id: ids.get(id)!,
      family,
      base,
      stage: "execute",
      label: node.label,
      task: node.task,
      deps: active ? deps : [],
      alternatives,
      role: String(owner),
      state: active ? "queued" : "skipped",
      started: 0,
      sources: [
        ...new Set([...(byPreviousId.get(id)?.sources ?? []), ...sources]),
      ],
    };
  });
  for (const source of proposalSources) {
    if (!mappedSources.has(source))
      throw new Error(`Unmapped proposal source ${source}`);
  }

  for (const old of prior) {
    if (editedIds.has(old.id)) continue;
    const owner = Number(old.role);
    // Keep omitted work in the graph even when the worker pool has shrunk.
    const role =
      Number.isSafeInteger(owner) && owner >= 1 && owner <= count
        ? String(owner)
        : "1";
    const groups =
      old.alternatives ?? (old.deps.length ? [old.deps] : undefined);
    nodes.push({
      id: old.id,
      family,
      base,
      stage: "execute",
      label: old.label,
      task: old.task,
      deps: [],
      alternatives: groups?.map((group) => [...group]),
      role,
      state: "skipped",
      started: 0,
      sources: old.sources && [...old.sources],
    });
  }

  validateDependencies(nodes);
  const root = selectedRoot(nodes);
  if (root.id !== ids.get(draft.root))
    throw new Error(`${draft.root}: root must be the selected end node`);
  return nodes;
}
