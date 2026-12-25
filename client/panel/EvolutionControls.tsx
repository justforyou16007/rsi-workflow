import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { controlEvolution } from "../../shared/rpc.js";
import { RsiBadge, RsiButton, RsiCard } from "../components/common.js";

type EvolutionStatus = {
  branch: string;
  goals: string;
  testCommand: string;
  running: boolean;
  resumable: boolean;
  activity: string[];
  issues: Array<{
    id: string;
    title: string;
    priority: number;
    closed: boolean;
    markdown: string;
  }>;
  error?: string;
  configError?: string;
};
type EvolutionAction = "status" | "start" | "pause" | "resume" | "scan";

export function EvolutionControls({
  workspaceId,
  projectRootPath,
  theme,
}: {
  workspaceId: string;
  projectRootPath: string;
  theme: PluginTheme;
}) {
  const callEvolution = useRpc(controlEvolution);
  const [status, setStatus] = useState<EvolutionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (pending.current) return;
    try {
      const result = await callEvolution({ projectRootPath, action: "status" });
      setStatus(result);
      setError(result.configError ?? result.error ?? "");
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
      setError(result.configError ?? result.error ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <RsiCard theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 14,
            fontWeight: "700",
          }}
        >
          项目演进
        </Text>
        <RsiBadge
          theme={theme}
          label={status ? (status.running ? "运行中" : "已暂停") : "状态未知"}
          tone={status?.running ? "success" : "neutral"}
        />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        安装指南后新建主会话，说明目标并确认方案。主会话自动写入配置，无需填表。核对下方命令后再授权：在独立验证和临时
        worktree
        中的集成命令成功后，将变更提升至已有且未检出的本地演进分支；不会推送。暂停停止新的派发与合并。
      </Text>
      <Text selectable style={{ color: theme.colors.foreground }}>
        {status?.goals || "等待主会话写入 .rsi/goals.md"}
      </Text>
      <Text selectable style={{ color: theme.colors.foreground }}>
        演进分支：{status?.branch || "未配置"}
        {"\n"}集成命令：{status?.testCommand || "未配置"}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <RsiButton
          theme={theme}
          label="扫描"
          variant="secondary"
          disabled={busy || !status?.running}
          onPress={() => void act("scan")}
        />
        <RsiButton
          theme={theme}
          label="刷新状态"
          variant="secondary"
          disabled={busy}
          onPress={() => void refresh()}
        />
        {status?.running ? (
          <RsiButton
            theme={theme}
            label="暂停"
            variant="secondary"
            disabled={busy}
            onPress={() => void act("pause")}
          />
        ) : (
          <RsiButton
            theme={theme}
            label={status?.resumable ? "恢复" : "确认授权并启动"}
            variant="secondary"
            disabled={
              busy ||
              !status?.branch ||
              !status.testCommand ||
              !status.goals ||
              !!status.configError
            }
            onPress={() => void act(status?.resumable ? "resume" : "start")}
          />
        )}
      </View>
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {error}
        </Text>
      ) : null}
      {status ? (
        <>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "600",
            }}
          >
            活动
          </Text>
          {status.activity.length ? (
            status.activity.map((item, index) => (
              <Text
                key={index}
                style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
              >
                {item}
              </Text>
            ))
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              暂无活动
            </Text>
          )}
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "600",
            }}
          >
            问题
          </Text>
          {status.issues.length ? (
            status.issues.map((issue) => (
              <View key={issue.id} style={{ gap: 3 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {issue.id} · P{issue.priority} · {issue.title} ·{" "}
                  {issue.closed ? "已关闭" : "开放"}
                </Text>
                <Text
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  {issue.markdown}
                </Text>
              </View>
            ))
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              暂无问题
            </Text>
          )}
        </>
      ) : null}
    </RsiCard>
  );
}
