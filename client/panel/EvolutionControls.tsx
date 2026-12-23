import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { controlEvolution } from "../../shared/rpc.js";
import {
  RsiBadge,
  RsiButton,
  RsiCard,
  RsiInput,
} from "../components/common.js";

type EvolutionStatus = {
  branch: string;
  goals: string;
  testCommand: string;
  running: boolean;
  activity: string[];
  issues: Array<{
    id: string;
    title: string;
    priority: number;
    closed: boolean;
    markdown: string;
  }>;
  error?: string;
};
type EvolutionAction =
  | "status"
  | "start"
  | "pause"
  | "resume"
  | "save"
  | "scan";

export function EvolutionControls({
  projectRootPath,
  theme,
}: {
  projectRootPath: string;
  theme: PluginTheme;
}) {
  const callEvolution = useRpc(controlEvolution);
  const [status, setStatus] = useState<EvolutionStatus | null>(null);
  const [branch, setBranch] = useState("");
  const [goals, setGoals] = useState("");
  const [testCommand, setTestCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmStart, setConfirmStart] = useState(false);
  const initialized = useRef(false);
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (pending.current) return;
    try {
      const result = await callEvolution({ projectRootPath, action: "status" });
      setStatus(result);
      setError(result.error ?? "");
      if (!initialized.current && !result.error) {
        setBranch(result.branch);
        setGoals(result.goals);
        setTestCommand(result.testCommand);
        initialized.current = true;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [callEvolution, projectRootPath]);

  useEffect(() => {
    initialized.current = false;
    setStatus(null);
    setError("");
    setBranch("");
    setGoals("");
    setTestCommand("");
    setConfirmStart(false);
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = async (action: EvolutionAction) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setConfirmStart(false);
    try {
      const result = await callEvolution({
        projectRootPath,
        action,
        ...(action === "start" ? { branch, goals, testCommand } : {}),
        ...(action === "save" ? { goals } : {}),
      });
      setStatus(result);
      setError(result.error ?? "");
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
        启动授权在独立验证和临时 worktree
        中的集成命令成功后，将变更提升至已有且未检出的本地演进分支；不会推送。暂停停止新的派发与合并。
      </Text>
      <RsiInput
        theme={theme}
        label="已有演进分支"
        value={branch}
        onChangeText={(value) => {
          setBranch(value);
          setConfirmStart(false);
        }}
        placeholder="例如 evolution"
      />
      <RsiInput
        theme={theme}
        label="集成命令（在临时 worktree 的 shell 中执行）"
        value={testCommand}
        onChangeText={(value) => {
          setTestCommand(value);
          setConfirmStart(false);
        }}
        placeholder="例如 npm test"
      />
      <RsiInput
        theme={theme}
        label="目标"
        hint="每项目标以 ## G001 [P1] 标题 开头，后接正文；P0 最高，至 P3。"
        value={goals}
        onChangeText={(value) => {
          setGoals(value);
          setConfirmStart(false);
        }}
        multiline
        minHeight={120}
        placeholder={"## G001 [P1] 标题\n目标描述"}
      />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        角色定义：.rsi/roles/&#123;producers,schedulers,consumers,verifiers&#125;/*.md
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <RsiButton
          theme={theme}
          label="仅保存目标"
          variant="secondary"
          disabled={busy}
          onPress={() => void act("save")}
        />
        <RsiButton
          theme={theme}
          label="扫描"
          variant="secondary"
          disabled={busy}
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
            label="恢复"
            variant="secondary"
            disabled={busy || !status}
            onPress={() => void act("resume")}
          />
        )}
        <RsiButton
          theme={theme}
          label={confirmStart ? "确认授权并启动" : "启动演进"}
          disabled={
            busy ||
            !status ||
            status.running ||
            !branch.trim() ||
            !testCommand.trim()
          }
          onPress={() =>
            confirmStart ? void act("start") : setConfirmStart(true)
          }
        />
        {confirmStart ? (
          <RsiButton
            theme={theme}
            label="取消"
            variant="secondary"
            onPress={() => setConfirmStart(false)}
          />
        ) : null}
      </View>
      {confirmStart ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
          再次点击确认即授权上述本地分支提升及执行集成命令。
        </Text>
      ) : null}
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {error}
        </Text>
      ) : null}
      {status ? (
        <>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            当前分支：{status.branch || "未设置"} · 集成命令：
            {status.testCommand || "未设置"}
          </Text>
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
