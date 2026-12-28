import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { Text, View } from "react-native";
import { controlEvolution } from "../../shared/rpc.js";
import { RsiBadge, RsiButton, RsiCard } from "../components/common.js";
import { TaskGraph } from "./TaskGraph.js";
import { phases } from "./evolution-graph.js";

type Status = z.output<typeof controlEvolution.output>;
type Action = Exclude<
  z.input<typeof controlEvolution.input>["action"],
  "status"
>;
const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const actionsRow = {
  flexDirection: "row",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "center",
} as const;

function configuration(status: Status) {
  const {
    branch,
    goals,
    testCommand,
    validationRunsPerRound,
    supplementCommand,
    solverCount,
    verifierCount,
  } = status;
  return {
    branch,
    goals,
    testCommand,
    validationRunsPerRound,
    supplementCommand,
    solverCount,
    verifierCount,
  };
}

export function EvolutionControls({
  monitor,
  onStatus,
  workspaceId,
  projectRootPath,
  theme,
}: {
  monitor: boolean;
  onStatus: () => void;
  workspaceId: string;
  projectRootPath: string;
  theme: PluginTheme;
}) {
  return (
    <ProjectControls
      key={JSON.stringify([projectRootPath, workspaceId])}
      {...{ monitor, onStatus, workspaceId, projectRootPath, theme }}
    />
  );
}

function ProjectControls({
  monitor,
  onStatus,
  workspaceId,
  projectRootPath,
  theme,
}: Parameters<typeof EvolutionControls>[0]) {
  const callEvolution = useRpc(controlEvolution);
  const [status, setStatus] = useState<Status>();
  const [selectedRound, setSelectedRound] = useState<number>();
  const [history, setHistory] = useState<Status>();
  const [historyError, setHistoryError] = useState("");
  const [showRounds, setShowRounds] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [actionError, setActionError] = useState("");
  const [confirmAbort, setConfirmAbort] = useState<number>();
  const pending = useRef(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    const id = ++generation.current;
    try {
      const result = await callEvolution({
        projectRootPath,
        workspaceId,
        action: "status",
      });
      if (id === generation.current) {
        setStatus(result);
        setStatusError("");
      }
    } catch (e) {
      if (id === generation.current) setStatusError(describe(e));
    }
  }, [callEvolution, projectRootPath, workspaceId]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => {
      generation.current++;
      clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    setHistory(undefined);
    setHistoryError("");
    if (!monitor || selectedRound === undefined) return;
    let active = true;
    void callEvolution({
      projectRootPath,
      workspaceId,
      action: "status",
      round: selectedRound,
    })
      .then((result) => {
        if (active) setHistory(result);
      })
      .catch((e) => {
        if (active) setHistoryError(describe(e));
      });
    return () => {
      active = false;
    };
  }, [callEvolution, projectRootPath, workspaceId, monitor, selectedRound]);

  const activeRound = status?.round;
  const blocked = activeRound?.phase === "blocked";
  const idle =
    !status?.running &&
    !status?.resumable &&
    (!activeRound ||
      activeRound.phase === "closed" ||
      activeRound.phase === "aborted");
  const configured = !!(
    status?.branch &&
    status.goals &&
    status.testCommand &&
    !status.configError
  );
  const canStart = configured && status && !status.running && (blocked || idle);
  const canScan = configured && idle;
  const canAbort =
    monitor && blocked && !status?.running && selectedRound === undefined;
  const abortRound = canAbort ? activeRound?.number : undefined;
  useEffect(() => {
    setConfirmAbort(undefined);
  }, [abortRound]);

  async function act(action: Action) {
    if (pending.current || !status) return;
    if (action === "start" && !canStart) return;
    if (action === "scan" && !canScan) return;
    if (action === "pause" && !status.running) return;
    if (action === "resume" && (status.running || !status.resumable)) return;
    if (
      action === "abort" &&
      (abortRound === undefined || abortRound !== confirmAbort)
    )
      return;
    generation.current++;
    pending.current = true;
    setBusy(true);
    setActionError("");
    try {
      const result = await callEvolution({
        projectRootPath,
        workspaceId,
        action,
        ...(action === "start" ? configuration(status) : {}),
        ...(action === "abort" ? { round: abortRound } : {}),
      });
      setStatus(result);
      setStatusError("");
      setConfirmAbort(undefined);
      if (action === "start" || action === "scan") setSelectedRound(undefined);
      if (action === "start") onStatus();
    } catch (e) {
      setActionError(describe(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const c = theme.colors;
  const ink = { color: c.foreground };
  const muted = { color: c.foregroundMuted, fontSize: 12 };
  const heading = { ...ink, fontSize: 15, fontWeight: "700" } as const;
  const round =
    selectedRound === undefined
      ? activeRound
      : history?.round?.number === selectedRound
        ? history.round
        : undefined;
  const current = selectedRound === undefined;
  const failure = [
    ...new Set(
      [
        actionError,
        statusError,
        monitor ? status?.error : status?.configError,
        round?.error,
      ].filter(Boolean)
    ),
  ];
  const sortedRounds = [...new Set(status?.rounds ?? [])].sort((a, b) => b - a);

  return (
    <RsiCard theme={theme}>
      {failure.map((message) => (
        <Text
          key={message}
          accessibilityRole="alert"
          selectable
          style={{ color: c.statusDanger }}
        >
          {message}
        </Text>
      ))}
      {!monitor ? (
        <>
          <Text accessibilityRole="header" style={heading}>
            确认演进授权
          </Text>
          <Text style={muted}>
            请在主会话确认目标与方案，并核对以下授权范围。插件在隔离目录运行验证，仅在符合条件时更新本地演进分支，不会推送。
          </Text>
          {!status && !statusError && <Text style={muted}>正在读取配置…</Text>}
          {status && (
            <>
              <Text
                selectable
                style={ink}
              >{`目标\n${status.goals || "等待主会话写入 .rsi/goals.md"}`}</Text>
              <Text selectable style={ink}>
                {[
                  `演进分支：${status.branch || "未配置"}`,
                  `验证命令：${status.testCommand || "未配置"}`,
                  `每轮验证环境次数：${status.validationRunsPerRound}`,
                  `补证命令：${status.supplementCommand || "未配置"}`,
                  `Solver 会话数：${status.solverCount}`,
                  `Verifier 会话数：${status.verifierCount}`,
                ].join("\n")}
              </Text>
              {status.running ||
              status.resumable ||
              (activeRound && !blocked && !idle) ? (
                <RsiButton
                  theme={theme}
                  label="前往状态页管理演进"
                  onPress={onStatus}
                />
              ) : (
                <RsiButton
                  theme={theme}
                  label={
                    blocked
                      ? "确认以上全部配置并重新授权"
                      : "确认以上全部配置并启动"
                  }
                  disabled={busy || !canStart}
                  onPress={() => void act("start")}
                />
              )}
            </>
          )}
        </>
      ) : (
        <>
          <Text accessibilityRole="header" style={heading}>
            演进状态
          </Text>
          <View style={actionsRow}>
            {status && (
              <RsiBadge
                theme={theme}
                label={
                  blocked
                    ? "! 已阻塞"
                    : status.running
                      ? "● 运行中"
                      : status.resumable
                        ? "Ⅱ 已暂停"
                        : "○ 空闲"
                }
                tone={
                  blocked ? "danger" : status.running ? "success" : "neutral"
                }
              />
            )}
            {status?.running && (
              <RsiButton
                theme={theme}
                label="暂停"
                variant="secondary"
                disabled={busy}
                onPress={() => void act("pause")}
              />
            )}
            {!status?.running && status?.resumable && (
              <RsiButton
                theme={theme}
                label="恢复"
                variant="secondary"
                disabled={busy}
                onPress={() => void act("resume")}
              />
            )}
            {canScan && (
              <RsiButton
                theme={theme}
                label="扫描并开始新一轮"
                variant="secondary"
                disabled={busy}
                onPress={() => void act("scan")}
              />
            )}
            {abortRound !== undefined && confirmAbort !== abortRound && (
              <RsiButton
                theme={theme}
                label={`中止已阻塞的第 ${abortRound} 轮…`}
                variant="secondary"
                disabled={busy}
                onPress={() => setConfirmAbort(abortRound)}
              />
            )}
            <RsiButton
              theme={theme}
              label="刷新状态"
              variant="secondary"
              disabled={busy}
              onPress={() => void refresh()}
            />
          </View>
          {canScan && (
            <Text style={muted}>
              扫描需已有有效授权；若授权失效，请在「启动配置」重新确认。
            </Text>
          )}
          {abortRound !== undefined && confirmAbort === abortRound && (
            <View
              style={{
                gap: 6,
                padding: 8,
                backgroundColor: c.surface0,
                borderColor: c.statusDanger,
                borderWidth: 1,
                borderRadius: 8,
              }}
            >
              <Text style={ink}>
                确认中止第 {abortRound}{" "}
                轮？本轮将保留为历史，不计为正常完成，也不会自动开启下一轮。
              </Text>
              <View style={actionsRow}>
                <RsiButton
                  theme={theme}
                  label={`确认中止第 ${abortRound} 轮`}
                  variant="danger"
                  disabled={busy}
                  onPress={() => void act("abort")}
                />
                <RsiButton
                  theme={theme}
                  label="取消"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => setConfirmAbort(undefined)}
                />
              </View>
            </View>
          )}
          {!status && !statusError && <Text style={muted}>正在读取状态…</Text>}
          {status && (
            <>
              <Text selectable style={muted}>
                稳定分支：{status.branch || "未配置"} ·{" "}
                {status.stable?.slice(0, 10) || "—"}
              </Text>
              <View style={actionsRow}>
                <RsiButton
                  theme={theme}
                  label={current ? "最新轮次" : `历史 · 第 ${selectedRound} 轮`}
                  variant="secondary"
                  onPress={() => setShowRounds(!showRounds)}
                />
                {!current && (
                  <RsiButton
                    theme={theme}
                    label="返回最新"
                    variant="secondary"
                    onPress={() => {
                      setSelectedRound(undefined);
                      setShowRounds(false);
                    }}
                  />
                )}
              </View>
              {showRounds && (
                <View style={actionsRow}>
                  <RsiButton
                    theme={theme}
                    label="跟随最新"
                    variant={current ? "primary" : "secondary"}
                    onPress={() => {
                      setSelectedRound(undefined);
                      setShowRounds(false);
                    }}
                  />
                  {sortedRounds.map((number) => (
                    <RsiButton
                      key={number}
                      theme={theme}
                      label={`第 ${number} 轮`}
                      variant={
                        selectedRound === number ? "primary" : "secondary"
                      }
                      onPress={() => {
                        setSelectedRound(number);
                        setShowRounds(false);
                      }}
                    />
                  ))}
                </View>
              )}
              {round ? (
                <>
                  <Text
                    selectable
                    style={muted}
                  >{`第 ${round.number} 轮 · ${phases[round.phase]}\n基线 ${round.base || "—"} · 候选 ${round.candidate || "—"}\n验证环境：已用 ${round.used} / ${round.budget} 次`}</Text>
                  {!current && (
                    <Text style={muted}>
                      正在查看历史记录；暂停与恢复始终针对当前运行。
                    </Text>
                  )}
                  <TaskGraph
                    key={JSON.stringify([round.number, current])}
                    root={projectRootPath}
                    theme={theme}
                    round={round}
                    live={current && status.running}
                  />
                  {round.outcome && (
                    <Text selectable style={ink}>
                      轮次结果：{round.outcome}
                    </Text>
                  )}
                  {round.report && (
                    <Text selectable style={ink}>
                      本轮报告{"\n"}
                      {round.report}
                    </Text>
                  )}
                </>
              ) : current ? (
                <Text style={muted}>暂无轮次记录</Text>
              ) : historyError ? (
                <Text selectable style={{ color: c.statusDanger }}>
                  读取第 {selectedRound} 轮失败：{historyError}
                </Text>
              ) : (
                <Text style={muted}>
                  {history
                    ? `未找到第 ${selectedRound} 轮记录`
                    : `正在读取第 ${selectedRound} 轮…`}
                </Text>
              )}
            </>
          )}
        </>
      )}
    </RsiCard>
  );
}
