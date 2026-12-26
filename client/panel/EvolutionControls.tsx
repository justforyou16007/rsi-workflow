import { TaskGraph } from "./TaskGraph.js";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { controlEvolution } from "../../shared/rpc.js";
import { RsiBadge, RsiButton, RsiCard } from "../components/common.js";

type EvolutionAction = "status" | "start" | "pause" | "resume" | "scan";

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
  const callEvolution = useRpc(controlEvolution);
  const [status, setStatus] = useState<Awaited<
    ReturnType<typeof callEvolution>
  > | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const generation = useRef(0);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    try {
      const id = ++generation.current;
      const result = await callEvolution({ projectRootPath, action: "status" });
      if (id !== generation.current) return;
      setStatus(result);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [callEvolution, projectRootPath]);

  useEffect(() => {
    setStatus(null);
    setError("");
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = async (action: EvolutionAction) => {
    if (pending.current) return;
    generation.current++;
    pending.current = true;
    setBusy(true);
    try {
      const result = await callEvolution({
        projectRootPath,
        workspaceId,
        action,
        ...(action === "start" && status
          ? {
              branch: status.branch,
              goals: status.goals,
              testCommand: status.testCommand,
            }
          : {}),
      });
      setStatus(result);
      setError("");
      onStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const failure = error || (monitor ? status?.error : status?.configError);
  return (
    <RsiCard theme={theme}>
      {failure ? (
        <Text selectable style={{ color: theme.colors.statusDanger }}>
          {failure}
        </Text>
      ) : null}
      {!monitor ? (
        <>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            安装指南后，在主会话确认目标与方案。请核对以下配置：插件会在隔离目录执行测试，验证和测试通过后更新本地演进分支，不会推送。
          </Text>
          <Text selectable style={{ color: theme.colors.foreground }}>
            {status?.goals || "等待主会话写入 .rsi/goals.md"}
          </Text>
          <Text selectable style={{ color: theme.colors.foreground }}>
            演进分支：{status?.branch || "未配置"}
            {"\n"}集成命令：{status?.testCommand || "未配置"}
          </Text>
          {status?.running || status?.resumable ? (
            <RsiButton
              theme={theme}
              label="前往状态页管理演进"
              onPress={onStatus}
            />
          ) : (
            <RsiButton
              theme={theme}
              label="确认授权并启动"
              disabled={
                busy ||
                !status?.branch ||
                !status.testCommand ||
                !status.goals ||
                !!status.configError
              }
              onPress={() => void act("start")}
            />
          )}
        </>
      ) : status ? (
        <>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              alignItems: "center",
            }}
          >
            <RsiBadge
              theme={theme}
              label={
                status.running
                  ? "● 运行中"
                  : status.resumable
                    ? "Ⅱ 已暂停"
                    : status.error
                      ? "! 已停止"
                      : "未启动"
              }
              tone={
                status.running ? "success" : status.error ? "danger" : "neutral"
              }
            />
            {status.running && (
              <RsiButton
                theme={theme}
                label="扫描"
                variant="secondary"
                disabled={busy}
                onPress={() => void act("scan")}
              />
            )}
            {(status.running || status.resumable) && (
              <RsiButton
                theme={theme}
                label={status.running ? "暂停" : "恢复"}
                variant="secondary"
                disabled={busy}
                onPress={() => void act(status.running ? "pause" : "resume")}
              />
            )}
            <RsiButton
              theme={theme}
              label="刷新"
              variant="secondary"
              disabled={busy}
              onPress={() => void refresh()}
            />
          </View>
          <Text selectable style={{ color: theme.colors.foregroundMuted }}>
            {status.branch || "未配置分支"} ·{" "}
            {status.stable?.slice(0, 10) || "—"}
            {"\n"}
            {status.testCommand}
          </Text>
          {status.activity
            .filter((a) => a.startsWith("保留待检查目录"))
            .map((a) => (
              <Text
                key={a}
                selectable
                style={{ color: theme.colors.statusWarning }}
              >
                {a}
              </Text>
            ))}
          <TaskGraph
            root={projectRootPath}
            theme={theme}
            tasks={status.tasks}
            issues={status.issues}
          />
        </>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>读取状态…</Text>
      )}
    </RsiCard>
  );
}
