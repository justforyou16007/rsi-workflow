import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { useState, useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { taskDetail, type TaskNode, type TaskTab } from "../../shared/rpc.js";
import { RsiButton } from "../components/common.js";

const families = {
  producers: "生产者",
  schedulers: "调度者",
  consumers: "消费者",
  verifiers: "验证者",
  merge: "合入队列",
  integration: "集成测试",
};
const states = {
  queued: "○ 排队",
  preparing: "◐ 准备",
  running: "● 执行中",
  done: "✓ 完成",
  failed: "! 异常",
  skipped: "– 未合入",
};
const tabs = {
  activity: "实时活动",
  changes: "代码变更",
  task: "任务",
  evidence: "证据",
};
type Props = { root: string; theme: PluginTheme };
type Issue = {
  id: string;
  title: string;
  priority: number;
  closed: boolean;
  markdown: string;
};
function Detail({ root, theme, node }: { node: TaskNode } & Props) {
  const [tab, setTab] = useState<TaskTab>(
    node.agentId ? "activity" : node.ended ? "evidence" : "task"
  );
  const [text, setText] = useState("");
  const inspect = useRpc(taskDetail);
  const { id, ended, agentId, state } = node;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setText("读取中…");
    async function load() {
      try {
        const result = await inspect({ projectRootPath: root, id, tab });
        if (active) setText(result.text);
      } catch (e) {
        if (active) setText(String(e));
      }
      if (active && !ended && (tab === "activity" || tab === "changes"))
        timer = setTimeout(load, 3000);
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, ended, agentId, state, root, tab, inspect]);
  const c = theme.colors;
  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        backgroundColor: c.surface0,
        borderRadius: 8,
      }}
    >
      <Text selectable style={{ color: c.foreground, fontSize: 12 }}>
        {[
          node.model,
          agentId && `Agent ${agentId}`,
          `版本 ${node.base}`,
          node.plan,
          node.cwd && `${ended ? "执行时目录" : "工作目录"} ${node.cwd}`,
          ...node.issueIds,
        ]
          .filter(Boolean)
          .join("\n")}
      </Text>
      {node.error && (
        <Text selectable style={{ color: c.statusDanger }}>
          {node.error}
        </Text>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {(Object.keys(tabs) as TaskTab[]).map((k) => (
          <RsiButton
            key={k}
            theme={theme}
            label={tabs[k]}
            variant={tab === k ? "primary" : "secondary"}
            onPress={() => setTab(k)}
          />
        ))}
      </View>
      <ScrollView key={tab} nestedScrollEnabled style={{ maxHeight: 320 }}>
        <Text
          selectable
          style={{ fontSize: 12, lineHeight: 18, color: c.foreground }}
        >
          {text || "暂无记录"}
        </Text>
      </ScrollView>
    </View>
  );
}

export function TaskGraph({
  root,
  theme,
  tasks,
  issues,
}: Props & { tasks: TaskNode[]; issues: Issue[] }) {
  const [selected, select] = useState("");
  const [expanded, expand] = useState("");
  const [history, showHistory] = useState(false);
  const c = theme.colors;
  const muted = { fontSize: 12, color: c.foregroundMuted };
  const active = tasks.filter((t) => !t.ended);
  const open = issues.filter((i) => !i.closed).length;
  const heading = { color: c.foreground, fontWeight: "600" as const };
  const liveIds = new Set(active.flatMap((n) => n.issueIds));
  const groups = new Map<string, TaskNode[]>();
  // A producer can be the source of several issues. Each plan keeps its own lane.
  for (const n of tasks) {
    for (const key of n.issueIds.length ? n.issueIds : [""]) {
      if (
        n.ended &&
        !history &&
        selected !== key + ":" + n.id &&
        !liveIds.has(key)
      )
        continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(n);
    }
  }
  function lane(key: string, nodes: TaskNode[]) {
    return nodes.map((n, i) => {
      const seconds = Math.max(
        0,
        Math.floor(((n.ended ?? Date.now()) - n.started) / 1000)
      );
      const chosen = selected === key + ":" + n.id;
      return (
        <View key={n.id} style={{ gap: 4 }}>
          {i > 0 && (
            <Text style={muted}>
              {n.family === "verifiers" &&
              nodes[i - 1].family === "verifiers" &&
              n.base === nodes[i - 1].base
                ? "├ 并行"
                : "↓"}
            </Text>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: chosen }}
            onPress={() => select(chosen ? "" : key + ":" + n.id)}
            style={{
              borderRadius: 8,
              borderColor: chosen ? c.accent : c.border,
              borderWidth: 1,
              padding: 10,
              gap: 5,
              backgroundColor: chosen ? c.surface2 : c.surface1,
            }}
          >
            <Text style={heading}>
              {families[n.family]} · {n.label}
              {n.role && !n.label.includes(n.role) ? ` · ${n.role}` : ""}
            </Text>
            <Text style={muted}>
              {states[n.state]}　{Math.floor(seconds / 60)}:
              {String(seconds % 60).padStart(2, "0")}　{n.base.slice(0, 8)}　
              {chosen ? "收起 ▴" : "详情 ▾"}
            </Text>
          </Pressable>
          {chosen && <Detail node={n} theme={theme} root={root} />}
        </View>
      );
    });
  }
  const limits = { producers: 16, schedulers: 4, consumers: 16, verifiers: 4 };
  const occupied = active.filter(
    (t) => t.family in limits && t.state !== "queued"
  );
  return (
    <>
      <Text style={heading}>
        本项目活动 Agent {active.filter((n) => n.agentId).length}　开放 {open}
        　已关闭 {issues.length - open}
      </Text>
      <Text style={muted}>
        全局上限 32 · 本项目占用 {occupied.length}
        {"\n"}
        {(Object.keys(limits) as (keyof typeof limits)[])
          .map(
            (k) =>
              `${families[k]} ${occupied.filter((n) => n.family === k).length}/${limits[k]}`
          )
          .join("　")}
      </Text>
      <Text style={muted}>
        待合入{" "}
        {
          active.filter((t) => t.family === "merge" && t.state === "queued")
            .length
        }
        　集成测试 {active.filter((t) => t.family === "integration").length}
      </Text>
      <RsiButton
        theme={theme}
        variant="secondary"
        label={history ? "仅看活动任务链" : "显示近期任务（含异常）"}
        onPress={() => {
          showHistory(!history);
          select("");
        }}
      />
      {!groups.size && (
        <Text style={muted}>暂无{history ? "任务记录" : "活动任务"}</Text>
      )}
      {[...groups].map(([id, nodes]) => {
        const plans = [...new Set(nodes.map((n) => n.plan).filter(Boolean))];
        const issue = issues.find((i) => i.id === id);
        return (
          <View key={id} style={{ gap: 6 }}>
            <Text style={heading}>
              {id
                ? `${id.slice(0, 14)} · ${issue?.title ?? "问题处理"}`
                : "取证扫描"}
            </Text>
            {lane(
              id,
              nodes.filter((n) => !n.plan && n.family !== "verifiers")
            )}
            {plans.map((plan) => (
              <View
                key={plan}
                style={{
                  borderLeftColor: c.border,
                  borderLeftWidth: 2,
                  paddingLeft: 10,
                  gap: 4,
                }}
              >
                <Text style={muted}>
                  ↳ 方案 {plan?.split("/").pop()?.slice(0, 8)}
                </Text>
                {lane(
                  id,
                  nodes
                    .filter((n) => n.plan === plan)
                    .sort(
                      (a, b) =>
                        Number(a.family === "merge" && !!a.ended) -
                        Number(b.family === "merge" && !!b.ended)
                    )
                )}
              </View>
            ))}
            {lane(
              id,
              nodes.filter((n) => !n.plan && n.family === "verifiers")
            )}
          </View>
        );
      })}
      <Text style={heading}>问题 · {issues.length}</Text>
      {issues.map((i) => (
        <View key={i.id} style={{ gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => expand(expanded === i.id ? "" : i.id)}
            style={{
              paddingVertical: 8,
              borderTopWidth: 1,
              borderTopColor: c.border,
            }}
          >
            <Text style={{ color: c.foreground }}>
              {i.closed ? "✓ 已关闭" : "○ 开放"} · P{i.priority} · {i.title}
            </Text>
            <Text selectable style={muted}>
              {i.id}
            </Text>
          </Pressable>
          {expanded === i.id && (
            <Text selectable style={muted}>
              {i.markdown}
            </Text>
          )}
        </View>
      ))}
    </>
  );
}
