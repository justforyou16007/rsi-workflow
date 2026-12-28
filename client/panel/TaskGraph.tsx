import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  taskDetail,
  type RoundView,
  type TaskNode,
  type TaskTab,
} from "../../shared/rpc.js";
import { RsiButton } from "../components/common.js";
import {
  families,
  layoutArrows,
  layoutTasks,
  phases,
  stages,
  states,
  taskCompletion,
} from "./evolution-graph.js";

type Props = {
  root: string;
  theme: PluginTheme;
  round: RoundView;
  live: boolean;
};
const tabs = {
  summary: "任务 · 完成 · 轨迹摘要",
  activity: "实时活动",
  changes: "代码变更",
  task: "原始任务",
  evidence: "证据",
};
const tabKeys = Object.keys(tabs) as TaskTab[];
const prep = ["plan", "review", "edit", "execute"] as const;
const row = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;

function RoundProgress({ round, theme }: Pick<Props, "round" | "theme">) {
  const c = theme.colors;
  const ink = { color: c.foreground };
  const muted = { color: c.foregroundMuted, fontSize: 12 };
  const heading = { ...ink, fontWeight: "700", fontSize: 15 } as const;
  const arrow = (
    <Text aria-hidden style={{ ...muted, textAlign: "center" }}>
      ↓
    </Text>
  );
  const { done, total, skipped } = taskCompletion(round.tasks);
  const count = Math.floor((done * 100) / (total || 1));
  const showPercent =
    round.tasks.some((t) => t.stage === "decision") || round.phase === "closed";
  function step(
    stage: TaskNode["stage"],
    family?: TaskNode["family"],
    suffix?: string
  ) {
    const tasks = round.tasks.filter(
      (t) => t.stage === stage && (!family || t.family === family)
    );
    const tally = taskCompletion(tasks);
    const seen = [...new Set(tasks.map((t) => t.state))].map(
      (state) => states[state]
    );
    const current = tasks.some(
      (t) => t.state === "running" || t.state === "blocked"
    );
    return (
      <View
        style={{
          padding: 7,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: current ? c.accent : c.border,
          backgroundColor: c.surface1,
          gap: 2,
        }}
      >
        <Text style={ink}>
          {stages[stage]}
          {suffix ? ` · ${suffix}` : ""}
        </Text>
        <Text style={muted}>
          {tasks.length
            ? `${tally.done}/${tally.total} 完成${tally.skipped ? ` · ${tally.skipped} 跳过` : ""}\n${seen.join(" · ")}`
            : "— 暂无记录"}
        </Text>
      </View>
    );
  }
  return (
    <View style={{ gap: 9 }}>
      <Text accessibilityRole="header" style={heading}>
        轮次流程
      </Text>
      <Text style={ink}>
        第 {round.number} 轮 · {phases[round.phase]}
      </Text>
      <Text style={muted}>
        已生成任务完成 {done}/{total}
        {showPercent && total ? `（${count}%）` : ""} · {skipped}{" "}
        项已跳过，不计入进度
      </Text>
      {!showPercent && (
        <Text style={muted}>任务图仍在扩展，最终以轮次决策为准。</Text>
      )}
      {showPercent && total > 0 && (
        <View
          accessibilityRole="progressbar"
          accessibilityLabel="任务完成率"
          accessibilityValue={{ min: 0, max: total, now: done }}
          style={{ height: 8, borderRadius: 4, backgroundColor: c.surface2 }}
        >
          <View
            style={{
              height: 8,
              borderRadius: 4,
              backgroundColor: c.accent,
              width: `${(done * 100) / total}%`,
            }}
          />
        </View>
      )}
      <View
        style={{
          padding: 9,
          borderRadius: 8,
          backgroundColor: c.surface0,
          gap: 4,
        }}
      >
        <Text style={{ ...ink, textAlign: "center" }}>固定基线 · 并行启动</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {(["solver", "verifier"] as const).map((family) => (
            <View key={family} style={{ flex: 1, minWidth: 0, gap: 3 }}>
              {arrow}
              <Text style={{ ...heading, fontSize: 13 }}>
                {families[family]}
              </Text>
              {prep.map((stage, i) => (
                <View key={stage} style={{ gap: 3 }}>
                  {i > 0 && arrow}
                  {step(stage, family)}
                </View>
              ))}
            </View>
          ))}
        </View>
        {arrow}
        {step("experiment", "solver", "Solver")}
        {arrow}
        {step("audit", "verifier", "Verifier")}
        <View style={{ flexDirection: "row", gap: 8, alignItems: "stretch" }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text style={{ ...muted, textAlign: "center" }}>↓ 证据充分</Text>
            <Text style={{ ...ink, textAlign: "center" }}>直接决策</Text>
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text style={{ ...muted, textAlign: "center" }}>↓ 仅缺证时</Text>
            {step("supplement", undefined, "按需")}
          </View>
        </View>
        {arrow}
        {step("decision")}
        {arrow}
        <Text style={{ ...ink, textAlign: "center" }}>
          记录结果 · 有依据再开下一轮，否则空闲
        </Text>
      </View>
    </View>
  );
}

function DetailText({
  root,
  round,
  theme,
  node,
  tab,
  live,
}: Props & { node: TaskNode; tab: TaskTab }) {
  const inspect = useRpc(taskDetail);
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const shouldPoll =
    live &&
    node.state === "running" &&
    (tab === "summary" || tab === "activity" || tab === "changes");
  const { id, state, agentId, ended } = node;
  const number = round.number;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const result = await inspect({
          projectRootPath: root,
          round: number,
          id,
          tab,
        });
        if (active) {
          setText(result.text);
          setError("");
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
      if (active && shouldPoll) timer = setTimeout(load, 3000);
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [root, number, id, tab, state, agentId, ended, shouldPoll, inspect]);
  const c = theme.colors;
  const fields = [
    ["任务", node.task],
    ["完成情况", node.result],
    ["追踪", node.trace],
  ];
  return (
    <ScrollView nestedScrollEnabled style={{ maxHeight: 320 }}>
      {error && (
        <Text selectable style={{ color: c.statusDanger }}>
          读取失败：{error}
        </Text>
      )}
      <Text
        selectable
        style={{ fontSize: 12, lineHeight: 18, color: c.foreground }}
      >
        {text?.trim()
          ? text
          : tab === "summary" && (error || text !== undefined)
            ? fields
                .map(([label, value]) => `${label}\n${value || "暂无记录"}`)
                .join("\n\n")
            : error
              ? "暂无可显示记录"
              : text === undefined
                ? "读取中…"
                : "暂无记录"}
      </Text>
    </ScrollView>
  );
}

function Detail({ node, ...props }: Props & { node: TaskNode }) {
  const [tab, setTab] = useState<TaskTab>("summary");
  const { theme } = props;
  const c = theme.colors;
  const labels = new Map(props.round.tasks.map((t) => [t.id, t.label]));
  const name = (id: string) => labels.get(id) ?? `${id}（不在本轮）`;
  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        backgroundColor: c.surface0,
        borderRadius: 8,
      }}
    >
      <Text
        accessibilityRole="header"
        style={{ color: c.foreground, fontWeight: "700" }}
      >
        {node.label} · {states[node.state]}
      </Text>
      <Text selectable style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {[
          `${families[node.family]} · ${stages[node.stage]}`,
          node.role,
          node.model,
          node.agentId && `Agent ${node.agentId}`,
          `基线 ${node.base}`,
          node.commit && `提交 ${node.commit}`,
          node.cwd && `工作目录 ${node.cwd}`,
          `必需前提：${node.deps.map(name).join("、") || "无"}`,
          ...(node.alternatives ?? []).map(
            (group, i) =>
              `备选组 ${i + 1}：${group.map(name).join(" ＋ ") || "无前提"}`
          ),
          node.sources?.length
            ? `来源（不参与调度）：${node.sources.join("、")}`
            : undefined,
        ]
          .filter(Boolean)
          .join("\n")}
      </Text>
      {node.error && (
        <Text selectable style={{ color: c.statusDanger }}>
          {node.error}
        </Text>
      )}
      <View style={row}>
        {tabKeys.map((k) => (
          <RsiButton
            key={k}
            theme={theme}
            label={tabs[k]}
            variant={tab === k ? "primary" : "secondary"}
            onPress={() => setTab(k)}
          />
        ))}
      </View>
      <DetailText key={tab} {...props} node={node} tab={tab} />
    </View>
  );
}

export function TaskGraph(props: Props) {
  const { round, theme } = props;
  const [selected, select] = useState<string>();
  const [activeEdge, setActiveEdge] = useState<number>();
  const [previewEdge, setPreviewEdge] = useState<number>();
  const [table, setTable] = useState(false);
  const [scope, setScope] = useState<"solver" | "verifier" | "all">("solver");
  const graph = useMemo(
    () =>
      layoutTasks(
        round.tasks.filter((t) => scope === "all" || t.family === scope)
      ),
    [scope, round.tasks]
  );
  const { boxes, arrows, width, height, nodeX, nodeWidth } = useMemo(
    () => layoutArrows(graph.ordered, graph.edges),
    [graph]
  );
  const c = theme.colors;
  const ink = { color: c.foreground };
  const muted = { color: c.foregroundMuted, fontSize: 12 };
  const name = (id: string) =>
    graph.byId.get(id)?.label ??
    round.tasks.find((t) => t.id === id)?.label ??
    id;
  const chosen = selected === undefined ? undefined : graph.byId.get(selected);
  const highlighted = previewEdge ?? activeEdge;
  const link =
    highlighted === undefined ? undefined : arrows[highlighted]?.edge;
  function relation(edge: (typeof arrows)[number]["edge"]) {
    return `${name(edge.from)} → ${name(edge.to)} · ${edge.group ? `备选组 ${edge.group}` : "必需前提"}`;
  }
  function openNode(id: string) {
    select(id);
    setActiveEdge(undefined);
    setPreviewEdge(undefined);
  }
  return (
    <>
      <RoundProgress round={round} theme={theme} />
      <View style={{ gap: 8 }}>
        <Text
          accessibilityRole="header"
          style={{ ...ink, fontSize: 15, fontWeight: "700" }}
        >
          任务依赖图
        </Text>
        <View style={row}>
          {(["solver", "verifier", "all"] as const).map((k) => (
            <RsiButton
              theme={theme}
              key={k}
              label={
                k === "all"
                  ? "联合图"
                  : k === "solver"
                    ? "Solver 图"
                    : "Verifier 图"
              }
              variant={scope === k ? "primary" : "secondary"}
              onPress={() => {
                setScope(k);
                select(undefined);
                setActiveEdge(undefined);
                setPreviewEdge(undefined);
              }}
            />
          ))}
        </View>
        <Text style={muted}>
          图例：实线为必需前提，虚线为备选前提（组内同时满足、组间任选）。箭头指向后续任务。可点连线或任务查看详情。
        </Text>
        {graph.cyclic && (
          <Text selectable style={{ color: c.statusWarning }}>
            部分依赖无法拓扑排序；仍显示已记录的连线。
          </Text>
        )}
        {!boxes.length ? (
          <Text style={muted}>暂无任务记录</Text>
        ) : (
          <>
            <View style={row}>
              <RsiButton
                theme={theme}
                variant="secondary"
                label={table ? "切换到依赖图" : "切换到依赖表"}
                onPress={() => setTable(!table)}
              />
            </View>
            <ScrollView nestedScrollEnabled style={{ maxHeight: 365 }}>
              {table ? (
                graph.ordered.map((node) => (
                  <View
                    key={node.id}
                    style={{
                      paddingVertical: 5,
                      gap: 4,
                      borderBottomWidth: 1,
                      borderColor: c.border,
                    }}
                  >
                    <RsiButton
                      theme={theme}
                      label={`${node.label} · ${states[node.state]}`}
                      variant={selected === node.id ? "primary" : "secondary"}
                      onPress={() => openNode(node.id)}
                    />
                    <Text selectable style={muted}>
                      {families[node.family]} · {stages[node.stage]}
                      {"\n"}必需前提：{node.deps.map(name).join("、") || "无"}
                      {(node.alternatives ?? []).map(
                        (group, i) =>
                          `\n备选组 ${i + 1}：${group.map(name).join(" ＋ ") || "无前提"}`
                      )}
                    </Text>
                  </View>
                ))
              ) : (
                <>
                  <Text style={muted}>
                    {link
                      ? relation(link)
                      : "将鼠标移到连线或用键盘聚焦，可查看依赖两端。"}
                  </Text>
                  <ScrollView
                    horizontal
                    nestedScrollEnabled
                    style={{
                      flexGrow: 0,
                      borderWidth: 1,
                      borderColor: c.border,
                      borderRadius: 8,
                      backgroundColor: c.surface0,
                    }}
                  >
                    <View style={{ width, height }}>
                      {arrows.map(({ edge, x, y1, y2, top, bottom }, i) => {
                        const color =
                          highlighted === i ||
                          selected === edge.to ||
                          selected === edge.from
                            ? c.accent
                            : c.foregroundMuted;
                        const line = {
                          position: "absolute",
                          borderColor: color,
                          borderStyle: edge.group ? "dashed" : "solid",
                        } as const;
                        return (
                          <View
                            key={i}
                            pointerEvents="none"
                            style={{
                              position: "absolute",
                              top: 0,
                              left: 0,
                              right: 0,
                              bottom: 0,
                            }}
                          >
                            <View
                              style={{
                                ...line,
                                left: x,
                                top,
                                height: bottom - top,
                                width: 0,
                                borderLeftWidth: 2,
                              }}
                            />
                            <View
                              style={{
                                ...line,
                                left: nodeX + nodeWidth,
                                top: y1,
                                width: x - nodeX - nodeWidth,
                                height: 0,
                                borderTopWidth: 2,
                              }}
                            />
                            <View
                              style={{
                                ...line,
                                left: nodeX + nodeWidth + 4,
                                top: y2,
                                width: x - nodeX - nodeWidth - 4,
                                height: 0,
                                borderTopWidth: 2,
                              }}
                            />
                            <View
                              style={{
                                position: "absolute",
                                left: nodeX + nodeWidth + 3,
                                top: y2 - 3,
                                width: 7,
                                height: 7,
                                transform: [{ rotate: "225deg" }],
                                borderTopWidth: 2,
                                borderRightWidth: 2,
                                borderColor: color,
                              }}
                            />
                          </View>
                        );
                      })}
                      {arrows.map(({ edge, x, top, bottom, y1, y2 }, i) => (
                        <Pressable
                          key={i}
                          accessibilityRole="button"
                          accessibilityLabel={relation(edge)}
                          accessibilityState={{ selected: activeEdge === i }}
                          onFocus={() => setPreviewEdge(i)}
                          onBlur={() => setPreviewEdge(undefined)}
                          onHoverIn={() => setPreviewEdge(i)}
                          onHoverOut={() => setPreviewEdge(undefined)}
                          onPress={() => {
                            setActiveEdge(i);
                            select(edge.to);
                          }}
                          style={{
                            position: "absolute",
                            left: x - 9,
                            top:
                              (top + bottom) / 2 -
                              Math.max(24, bottom - top) / 2,
                            width: 19,
                            height: Math.max(24, bottom - top),
                          }}
                        >
                          <View
                            style={{
                              position: "absolute",
                              left: 9,
                              top: y1 < y2 ? 1 : undefined,
                              bottom: y1 > y2 ? 1 : undefined,
                              width: 2,
                            }}
                          />
                        </Pressable>
                      ))}
                      {boxes.map(({ task, top, height: boxHeight }) => (
                        <Pressable
                          key={task.id}
                          accessibilityRole="button"
                          accessibilityLabel={`${task.label} · ${families[task.family]} · ${stages[task.stage]} · ${states[task.state]}`}
                          accessibilityState={{
                            selected: selected === task.id,
                          }}
                          onPress={() => openNode(task.id)}
                          style={{
                            position: "absolute",
                            left: nodeX,
                            top,
                            height: boxHeight,
                            width: nodeWidth,
                            paddingHorizontal: 8,
                            justifyContent: "center",
                            gap: 3,
                            borderWidth: 1,
                            borderRadius: 6,
                            borderColor:
                              selected === task.id ||
                              link?.from === task.id ||
                              link?.to === task.id
                                ? c.accent
                                : c.border,
                            backgroundColor:
                              selected === task.id ? c.surface2 : c.surface1,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{ ...ink, fontWeight: "600" }}
                          >
                            {task.label}
                          </Text>
                          <Text style={muted}>
                            {families[task.family]} · {stages[task.stage]}
                          </Text>
                          <Text style={ink}>{states[task.state]}</Text>
                        </Pressable>
                      ))}
                    </View>
                  </ScrollView>
                </>
              )}
            </ScrollView>
          </>
        )}
        {chosen && (
          <Detail
            key={JSON.stringify([props.root, round.number, chosen.id])}
            {...props}
            node={chosen}
          />
        )}
      </View>
    </>
  );
}
