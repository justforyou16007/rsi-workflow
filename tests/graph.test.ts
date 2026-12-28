import { describe, expect, it } from "vitest";
import type { TaskNode } from "../shared/rpc.js";
import {
  compileGraph,
  editSchema,
  proposalSchema,
  reviewSchema,
  selectedRoot,
  type Edit,
  type Proposal,
} from "../server/evolution/graph.js";

const node = (
  id: string,
  fields: Partial<Edit["nodes"][number]> = {}
): Edit["nodes"][number] => ({
  id,
  label: id,
  task: `Deliver ${id}`,
  deps: [],
  sources: [],
  owner: 1,
  ...fields,
});
const edit = (
  nodes: Edit["nodes"],
  selected: string[],
  root = selected.at(-1)!
): Edit => ({
  nodes,
  selected,
  root,
  rationale: "Choose a complete route.",
});
const compile = (
  draft: Edit,
  proposals: Proposal[] = [],
  previous: TaskNode[] = []
) => compileGraph("solver", proposals, draft, previous, "new-base", 2);

const prior: TaskNode = {
  id: "solver-existing",
  family: "solver",
  base: "old-base",
  stage: "execute",
  label: "Existing work",
  task: "Earlier deliverable",
  state: "done",
  started: 100,
  ended: 200,
  role: "2",
  deps: [],
  sources: ["p1:original"],
  commit: "old-commit",
};

const proposals: Proposal[] = [
  {
    nodes: [{ id: "idea", label: "Idea", task: "Deliver the first approach" }],
  },
  {
    nodes: [
      {
        id: "idea",
        label: "Equivalent idea",
        task: "Deliver the equivalent approach",
      },
    ],
  },
];

describe("dual graph compiler", () => {
  it("compiles one AND group, keeps the other OR route, and merges proposal sources", () => {
    const draft = edit(
      [
        node("baseline", { sources: ["p1:idea", "p2:idea"] }),
        node("async", { owner: 2 }),
        node("batch", { deps: ["baseline"] }),
        node("integrate", {
          deps: ["async", "baseline"],
          alternatives: [
            ["baseline", "async"],
            ["baseline", "batch"],
          ],
        }),
      ],
      ["baseline", "async", "integrate"]
    );
    const nodes = compile(draft, proposals);
    expect(nodes.map(({ id, state, role }) => [id, state, role])).toEqual([
      ["solver-baseline", "queued", "1"],
      ["solver-async", "queued", "2"],
      ["solver-batch", "skipped", "1"],
      ["solver-integrate", "queued", "1"],
    ]);
    expect(
      nodes.every(
        (item) =>
          item.stage === "execute" &&
          item.started === 0 &&
          item.base === "new-base"
      )
    ).toBe(true);
    expect(nodes[0]?.sources).toEqual(["p1:idea", "p2:idea"]);
    expect(nodes[2]).toMatchObject({
      deps: [],
      alternatives: [["solver-baseline"]],
    });
    expect(selectedRoot(nodes)).toMatchObject({
      id: "solver-integrate",
      deps: ["solver-async", "solver-baseline"],
      alternatives: [
        ["solver-baseline", "solver-async"],
        ["solver-baseline", "solver-batch"],
      ],
    });
    const verifier = compileGraph(
      "verifier",
      proposals,
      draft,
      nodes,
      "new-base",
      2
    );
    expect(verifier).toHaveLength(4);
    expect(selectedRoot(verifier).id).toBe("verifier-integrate");
  });

  it("retains omitted execution nodes and stable IDs without replaying prior run metadata", () => {
    const omitted: TaskNode = {
      ...prior,
      id: "solver-omitted",
      deps: [prior.id],
      role: "9",
    };
    const nodes = compile(
      edit(
        [
          node(prior.id, { sources: ["p1:idea", "p2:idea"] }),
          node("finish", {
            deps: [prior.id],
            sources: [`previous:${omitted.id}`],
          }),
        ],
        [prior.id, "finish"]
      ),
      proposals,
      [prior, omitted, { ...prior, stage: "plan" }]
    );
    expect(nodes.find((item) => item.id === prior.id)).toMatchObject({
      base: "new-base",
      state: "queued",
      started: 0,
      sources: ["p1:original", "p1:idea", "p2:idea"],
    });
    expect(nodes.find((item) => item.id === omitted.id)).toMatchObject({
      base: "new-base",
      label: omitted.label,
      task: omitted.task,
      state: "skipped",
      started: 0,
      deps: [],
      alternatives: [[prior.id]],
      role: "1",
      sources: omitted.sources,
    });
    expect(
      nodes.every(
        (item) => item.commit === undefined && item.ended === undefined
      )
    ).toBe(true);
    expect(prior.commit).toBe("old-commit");
    expect(omitted.deps).toEqual([prior.id]);
  });

  it("can select a formerly skipped branch without losing its prerequisites", () => {
    const first = compile(edit([node("a"), node("b", { deps: ["a"] })], ["a"]));
    const next = compile(
      edit(
        [
          node("solver-a"),
          node("solver-b", {
            deps: ["solver-a"],
            alternatives: first[1]?.alternatives,
          }),
        ],
        ["solver-a", "solver-b"]
      ),
      [],
      first
    );
    expect(selectedRoot(next)).toMatchObject({
      id: "solver-b",
      deps: ["solver-a"],
      state: "queued",
    });
  });

  it("requires each proposal idea to be mapped exactly once, even if unselected", () => {
    expect(() =>
      compile(edit([node("a", { sources: ["p1:idea"] })], ["a"]), proposals)
    ).toThrow(/unmapped.*p2:idea/i);
    expect(() =>
      compile(
        edit(
          [
            node("a", { sources: ["p1:idea", "p2:idea"] }),
            node("b", { sources: ["p1:idea"] }),
          ],
          ["a"]
        ),
        proposals
      )
    ).toThrow(/mapped more than once/i);
    expect(() =>
      compile(edit([node("a", { sources: ["p3:unknown"] })], ["a"]), proposals)
    ).toThrow(/unknown source/i);
    expect(() =>
      compile(edit([node("a")], ["a"]), [
        { nodes: [proposals[0]!.nodes[0]!, proposals[0]!.nodes[0]!] },
      ])
    ).toThrow(/duplicate p1:idea/i);
  });

  it.each([
    ["duplicate node IDs", edit([node("a"), node("a")], ["a"]), /duplicate a/i],
    ["invalid owner", edit([node("a", { owner: 3 })], ["a"]), /owner/i],
    [
      "unknown inactive dependency",
      edit([node("a"), node("b", { alternatives: [["missing"]] })], ["a"]),
      /unknown dependency missing/i,
    ],
    [
      "inactive cycle",
      edit(
        [
          node("a"),
          node("b", { alternatives: [["c"]] }),
          node("c", { deps: ["b"] }),
        ],
        ["a"]
      ),
      /cycle/i,
    ],
    [
      "partial AND group",
      edit(
        [
          node("a"),
          node("b"),
          node("c", { deps: ["a"], alternatives: [["a", "b"]] }),
        ],
        ["a", "c"]
      ),
      /full alternative group/i,
    ],
    [
      "deduced alternative instead of explicit choice",
      edit([node("a"), node("b", { alternatives: [["a"]] })], ["a", "b"]),
      /full alternative group/i,
    ],
    [
      "dependency on a skipped node",
      edit([node("a"), node("b", { deps: ["a"] })], ["b"]),
      /not selected/i,
    ],
    [
      "disconnected active work",
      edit([node("a"), node("b")], ["a", "b"]),
      /exactly one selected end/i,
    ],
    [
      "nonterminal declared end",
      edit([node("a"), node("b", { deps: ["a"] })], ["a", "b"], "a"),
      /root must be the selected end/i,
    ],
    [
      "unknown selected ID",
      edit([node("a")], ["a", "b"]),
      /missing from edited nodes/i,
    ],
  ])("rejects %s", (_label, draft, error) => {
    expect(() => compile(draft)).toThrow(error);
  });

  it("rejects local IDs that collide with retained IDs", () => {
    expect(() =>
      compile(edit([node("existing")], ["existing"]), [], [prior])
    ).toThrow(/duplicate solver-existing/i);
  });

  it("finds the selected sink after execution without considering other stages", () => {
    const [a, b] = compile(
      edit([node("a"), node("b", { deps: ["a"] })], ["a", "b"])
    );
    const sink: TaskNode = { ...b!, state: "failed" };
    expect(
      selectedRoot([
        { ...a!, state: "done" },
        sink,
        { ...prior, stage: "audit" },
      ])
    ).toBe(sink);
    expect(() => selectedRoot([])).toThrow(/exactly one selected end/i);
  });

  it("exposes JSON schemas with required rationale and numeric owners", () => {
    expect(proposalSchema.safeParse(proposals[0]).success).toBe(true);
    expect(
      reviewSchema.safeParse({ observations: ["Review p1:idea"] }).success
    ).toBe(true);
    const valid = edit([node("a")], ["a"]);
    expect(editSchema.safeParse(valid).success).toBe(true);
    expect(
      editSchema.safeParse({ ...valid, rationale: undefined }).success
    ).toBe(false);
    expect(
      editSchema.safeParse({ ...valid, nodes: [{ ...node("a"), owner: "1" }] })
        .success
    ).toBe(false);
  });
});
