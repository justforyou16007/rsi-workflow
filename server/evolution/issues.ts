import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { z } from "zod";
import { atomicWriteFile } from "../wiki/lock.js";
import { optional, text, roleNeed } from "./actors.js";
const header = z.object({
  id: z.string().regex(/^ISSUE-[a-f0-9-]+$/),
  closed: z.boolean(),
  title: text,
  goal: text,
  priority: z.number().int().min(0).max(3),
  created: z.number(),
  parent: z.string().optional(),
  review: roleNeed
    .extend({ sources: z.array(text).min(1), agentId: text.optional() })
    .optional(),
});
export type Issue = z.infer<typeof header> & { markdown: string };
export const link = (file: string) => `[证据](../evidence/${basename(file)})`;

export async function list(dir: string) {
  const folder = join(dir, "issues");
  const files = await readdir(folder).catch((e) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  return (
    await Promise.all(
      files
        .filter((f) => /^ISSUE-[a-f0-9-]+\.md$/.test(f))
        .map(async (file) => {
          const body = await optional(join(folder, file));
          const end = body.indexOf("\n");
          const meta = header.parse(JSON.parse(body.slice(4, end - 3)));
          if (meta.id + ".md" !== file)
            throw new Error(`Issue 编号不符 ${file}`);
          return { ...meta, markdown: body.slice(end + 1) };
        })
    )
  ).sort((a, b) => a.priority - b.priority || a.created - b.created);
}
export async function save(dir: string, { markdown, ...meta }: Issue) {
  await atomicWriteFile(
    join(dir, "issues", meta.id + ".md"),
    `<!--${JSON.stringify(meta)}-->\n${markdown}`
  );
}
export function issue(
  title: string,
  goal: string,
  priority: number,
  body: string,
  parent?: string
): Issue {
  const id = "ISSUE-" + randomUUID();
  return {
    id,
    title,
    goal,
    priority,
    parent,
    closed: false,
    created: Date.now(),
    markdown: `# ${id} ${title}\n\n目标 ${goal} [P${priority}]\n\n${body}`,
  };
}
