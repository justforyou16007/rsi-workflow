import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi } from "vitest";
import { issue, list } from "../server/evolution/issues.js";
import { requestRole, RoleReviews } from "../server/evolution/reviews.js";
import type { ServerPaseoApi } from "../server/paseo-types.js";

it.each(["local", "install", "dismiss"])("role review: %s", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "role-review-"));
  try {
    const dir = join(root, ".rsi"),
      library = join(root, "library");
    const reviews = new RoleReviews(library);
    const need = {
      roleNeed: {
        family: "verifiers",
        name: "stats",
        reason: "没有统计验证者",
        evidence: "重复实验结果波动",
        proposal: "独立分析统计显著性",
      },
    };
    const source = issue("性能", "G001", 1, "测试");
    const other = issue("准确率", "G002", 0, "测试");
    await Promise.all(
      [source, source, other].map((i) => requestRole(dir, i, need, "log.json"))
    );
    const records = await list(dir);
    expect(records).toHaveLength(1);
    expect(records[0].review?.sources).toHaveLength(2);
    const id = records[0].id;
    const create = vi.fn(async () => ({ id: "review" }));
    const paseo = {
      agents: {
        create,
        ref: () => ({
          refresh: async () => ({ agent: { labels: { rsiReview: id } } }),
        }),
      },
    } as unknown as ServerPaseoApi;
    const run = (
      action: Parameters<RoleReviews["handle"]>[0]["action"],
      draft?: string,
      name = "stats"
    ) =>
      reviews.handle(
        {
          projectRootPath: root,
          id,
          action,
          draft,
          name,
          install: mode === "install",
        },
        paseo,
        "claude"
      );
    const shared = join(library, "verifiers", "stats.md"),
      local = join(dir, "roles", "verifiers", "stats.md");
    await run("list");
    expect(create).not.toHaveBeenCalled();
    if (mode === "dismiss") {
      await run("dismiss");
      expect((await list(dir))[0].closed).toBe(true);
      await expect(readFile(shared)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    await Promise.all([run("open"), run("open")]);
    expect(create).toHaveBeenCalledTimes(1);
    const path = join(dir, "role-drafts", id + ".md");
    await writeFile(path, "初稿");
    expect(await run("preview")).toEqual({ draft: "初稿" });
    await writeFile(path, "修改后");
    await expect(run("approve", "初稿")).rejects.toThrow("草稿已变化");
    await expect(run("approve", "修改后", "../bad")).rejects.toThrow();
    await expect(readFile(shared)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(library, "verifiers"), { recursive: true });
    await writeFile(join(library, "verifiers", "taken.md"), "旧模板");
    await expect(run("approve", "修改后", "taken")).rejects.toThrow("同名角色");
    await run("preview");
    await run("approve", "修改后");
    expect(await readFile(shared, "utf8")).toBe("修改后");
    if (mode === "install")
      expect(await readFile(local, "utf8")).toBe("修改后");
    else
      await expect(readFile(local)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await list(dir))[0].closed).toBe(true);
    await expect(run("approve", "修改后")).rejects.toThrow("已处理");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
