import {
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useRpc,
  useSettings,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getProjectInstallStatus,
  installToProject,
  launchWorkflow,
  listWorkflows,
  refreshWorkflowTask,
  updateWorkflowStatus,
} from "../../shared/rpc.js";
import { rsiSettings } from "../../shared/settings.js";
import type { ProjectInstallStatus, WorkflowRun } from "../../shared/types.js";
import {
  RsiBadge,
  RsiButton,
  RsiCard,
  RsiInput,
  RsiSectionTitle,
} from "../components/common.js";

function AgentStatusLine({
  agentId,
  roleLabel,
  theme,
  onOpen,
}: {
  agentId: string;
  roleLabel: string;
  theme: PluginWorkspacePanelProps["theme"];
  onOpen?: () => void;
}) {
  const agent = useAgent(agentId, (a) => ({
    id: a.id,
    title: a.title,
    status: a.status,
    provider: a.provider,
    model: a.model,
  }));

  const tone =
    agent?.status === "running"
      ? "accent"
      : agent?.status === "error"
        ? "danger"
        : agent?.status === "idle"
          ? "success"
          : "neutral";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingVertical: 6,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {roleLabel} ({agent?.title ?? roleLabel})
          </Text>
          <RsiBadge theme={theme} label={agent?.status ?? "unknown"} tone={tone} />
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          ID: {agentId}
          {agent?.provider ? ` · ${agent.provider}${agent.model ? `/${agent.model}` : ""}` : ""}
        </Text>
      </View>
      {onOpen ? (
        <RsiButton
          theme={theme}
          label="打开会话"
          icon="ExternalLink"
          variant="secondary"
          onPress={onOpen}
        />
      ) : null}
    </View>
  );
}

export function RsiWorkspacePanel({
  theme,
  layout,
  workspaceId,
  navigation,
}: PluginWorkspacePanelProps) {
  const toast = useToast();
  const workspace = useWorkspace(workspaceId, (w) => ({
    id: w.id,
    name: w.name,
    title: w.title,
    directory: w.directory,
    projectRootPath: w.projectRootPath,
    projectDisplayName: w.projectDisplayName,
    projectKind: w.projectKind,
  }));

  // Find agents currently inside this workspace to inherit main session's provider/model & ID.
  const workspaceAgentRefs = useAgents({
    where: (a) => a.workspaceId === workspaceId && !a.background,
  });
  const firstAgentRef = workspaceAgentRefs[0];
  const mainAgent = useAgent(firstAgentRef ?? "__none__", (a) => ({
    id: a.id,
    title: a.title,
    provider: a.provider,
    model: a.model,
  }));

  const settingsState = useSettings(rsiSettings);
  const callInstallStatus = useRpc(getProjectInstallStatus);
  const callInstall = useRpc(installToProject);
  const callListWorkflows = useRpc(listWorkflows);
  const callLaunch = useRpc(launchWorkflow);
  const callRefreshTask = useRpc(refreshWorkflowTask);
  const callUpdateStatus = useRpc(updateWorkflowStatus);

  const [installStatus, setInstallStatus] = useState<ProjectInstallStatus | null>(null);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Manual editor is collapsed by default because the main session drives launch & refresh via MCP tools.
  const [showManualEditor, setShowManualEditor] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDetails, setTaskDetails] = useState("");
  const [verificationDetails, setVerificationDetails] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [workerOverride, setWorkerOverride] = useState("");
  const [verifierOverride, setVerifierOverride] = useState("");
  const [notifyOnRefresh, setNotifyOnRefresh] = useState(true);

  useEffect(() => {
    if (settingsState.status === "ready") {
      setNotifyOnRefresh(settingsState.values.notifyPeersOnRefresh);
    }
  }, [settingsState]);

  const selectedRun = useMemo(
    () => runs.find((r) => r.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );

  const loadWorkspaceData = useCallback(
    async (silent = false) => {
      if (!workspace?.projectRootPath) return;
      if (!silent) setLoading(true);
      try {
        const [status, wf] = await Promise.all([
          callInstallStatus({ projectRootPath: workspace.projectRootPath }),
          callListWorkflows({ projectRootPath: workspace.projectRootPath }),
        ]);
        setInstallStatus(status);
        setRuns(wf.runs);
        const matchingWorkspaceRun =
          wf.runs.find(
            (r) =>
              r.mainWorkspaceId === workspaceId ||
              r.workerWorkspaceId === workspaceId ||
              r.verifierWorkspaceId === workspaceId,
          ) ?? wf.runs[0];
        if (matchingWorkspaceRun && !selectedRunId) {
          setSelectedRunId(matchingWorkspaceRun.runId);
          setTaskTitle(matchingWorkspaceRun.taskTitle);
          setTaskDetails(matchingWorkspaceRun.taskDetails);
          setVerificationDetails(matchingWorkspaceRun.verificationDetails);
        }
      } catch (error) {
        if (!silent) {
          toast.error(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [
      workspace?.projectRootPath,
      workspaceId,
      callInstallStatus,
      callListWorkflows,
      selectedRunId,
      toast,
    ],
  );

  useEffect(() => {
    void loadWorkspaceData(false);
    // Poll lightly so runs launched or refreshed by the main session appear automatically.
    const timer = setInterval(() => {
      void loadWorkspaceData(true);
    }, 5000);
    return () => clearInterval(timer);
  }, [loadWorkspaceData]);

  const handleSelectRun = (run: WorkflowRun | null) => {
    if (!run) {
      setSelectedRunId(null);
      setTaskTitle("");
      setTaskDetails("");
      setVerificationDetails("");
      return;
    }
    setSelectedRunId(run.runId);
    setTaskTitle(run.taskTitle);
    setTaskDetails(run.taskDetails);
    setVerificationDetails(run.verificationDetails);
  };

  const handleInstallProject = async () => {
    if (!workspace?.projectRootPath) return;
    setSubmitting(true);
    try {
      const res = await callInstall({ projectRootPath: workspace.projectRootPath });
      setInstallStatus(res.status);
      toast.show(res.message, { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLaunch = async () => {
    if (!workspace) return;
    if (!taskTitle.trim() || !taskDetails.trim() || !verificationDetails.trim()) {
      toast.error("请完整填写任务标题、任务详情和如何验证的详情。");
      return;
    }
    setSubmitting(true);
    try {
      const res = await callLaunch({
        projectRootPath: workspace.projectRootPath,
        projectDisplayName: workspace.projectDisplayName || workspace.name,
        mainWorkspaceId: workspace.id,
        mainAgentId: mainAgent?.id ?? null,
        mainProvider: mainAgent?.provider ?? null,
        mainModel: mainAgent?.model ?? null,
        taskTitle: taskTitle.trim(),
        taskDetails: taskDetails.trim(),
        verificationDetails: verificationDetails.trim(),
        workerProviderOverride: workerOverride.trim() || undefined,
        verifierProviderOverride: verifierOverride.trim() || undefined,
      });
      toast.show(
        `已创建隔离 worktree 工作区与 worker / verifier 会话（${res.run.runId}）`,
        { variant: "success" },
      );
      setSelectedRunId(res.run.runId);
      setShowManualEditor(false);
      await loadWorkspaceData(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefreshTask = async () => {
    if (!selectedRun) return;
    if (!taskTitle.trim() || !taskDetails.trim() || !verificationDetails.trim()) {
      toast.error("任务标题、任务详情和验证详情不能为空。");
      return;
    }
    setSubmitting(true);
    try {
      const res = await callRefreshTask({
        runId: selectedRun.runId,
        taskTitle: taskTitle.trim(),
        taskDetails: taskDetails.trim(),
        verificationDetails: verificationDetails.trim(),
        notifyAgents: notifyOnRefresh,
      });
      const warnText = res.warnings.length > 0 ? `（提示：${res.warnings.join("；")}）` : "";
      toast.show(
        `已同步刷新 worker 与 verifier 的 task.md 至 v${res.run.taskRevision}${warnText}`,
        { variant: res.warnings.length > 0 ? "warning" : "success" },
      );
      setShowManualEditor(false);
      await loadWorkspaceData(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleComplete = async () => {
    if (!selectedRun) return;
    setSubmitting(true);
    try {
      const nextStatus = selectedRun.status === "completed" ? "running" : "completed";
      await callUpdateStatus({ runId: selectedRun.runId, status: nextStatus });
      toast.show(`工作流状态已更新为 ${nextStatus}`, { variant: "info" });
      await loadWorkspaceData(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  if (!workspace) {
    return (
      <View style={{ flex: 1, padding: 20, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>正在读取当前工作区信息...</Text>
      </View>
    );
  }

  const inheritedProviderLabel = mainAgent?.provider
    ? `${mainAgent.provider}${mainAgent.model ? `/${mainAgent.model}` : ""}`
    : "自动检测默认模型";

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 20,
        gap: 14,
      }}
    >
      <RsiSectionTitle
        theme={theme}
        title="RSI Workflow 控制台"
        subtitle={`${workspace.projectDisplayName} · ${workspace.projectRootPath}`}
        trailing={
          <RsiButton
            theme={theme}
            label={loading ? "刷新中..." : "刷新"}
            icon="RefreshCw"
            variant="secondary"
            disabled={loading}
            onPress={() => void loadWorkspaceData(false)}
          />
        }
      />

      {/* Usage Guide Card */}
      <RsiCard theme={theme}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            标准用法（主会话直接驱动，无需手填 task.md）
          </Text>
          <RsiBadge theme={theme} label="推荐流程" tone="accent" />
        </View>
        <View style={{ gap: 5 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            1. 先点击下方「安装到当前项目」写入 `CLAUDE.md`（若之前已打开主会话，请新建一个主会话以加载最新 `CLAUDE.md` 与内置 `rsi-workflow` 工具）。
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            2. 直接在**项目主会话的聊天框**里和 AI 讨论、细化并反复修正「任务详情」与「如何验证的详情」。
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            3. 当你确认方案无误时，在聊天中回复「确认，启动 worker 和 verifier」，**主会话会自动调用 `rsi_launch_workflow`** 创建两个隔离 worktree 工作区并自动写入双方 `task.md` 与 `CLAUDE.md` 路径。
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            4. 后续如果在主会话里调整了需求或验收标准，确认后**主会话会自动调用 `rsi_refresh_task`** 同步刷新双侧 `task.md` 并通知双方重读；本面板会自动显示实时状态与会话跳转入口。
          </Text>
        </View>
      </RsiCard>

      {/* Project CLAUDE.md install banner */}
      <RsiCard theme={theme}>
        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            alignItems: layout.compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                项目 CLAUDE.md 状态
              </Text>
              <RsiBadge
                theme={theme}
                label={installStatus?.installed ? "已安装 RSI 指南" : "未安装"}
                tone={installStatus?.installed ? "success" : "warning"}
              />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {installStatus?.installed
                ? installStatus.hasBackup
                  ? `已写入 RSI CLAUDE.md（原文件已备份至 ${installStatus.backupPath}）。新建主会话后即可在对话里自动启动 worker & verifier。`
                  : "已写入 RSI CLAUDE.md。新建主会话后即可在对话里讨论需求并自动启动 worker & verifier。"
                : "点击安装将在备份原有 CLAUDE.md 后写入 RSI 元工作流、角色约束与红线规则。"}
            </Text>
          </View>
          <RsiButton
            theme={theme}
            label={installStatus?.installed ? "重新安装（备份覆盖）" : "安装到当前项目"}
            icon="FileCheck"
            variant={installStatus?.installed ? "secondary" : "primary"}
            disabled={submitting}
            onPress={() => void handleInstallProject()}
          />
        </View>
      </RsiCard>

      {/* Run selector */}
      {runs.length > 0 ? (
        <RsiCard theme={theme}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              本项目工作流 ({runs.length})
            </Text>
            <RsiButton
              theme={theme}
              label="手动新建"
              icon="Plus"
              variant="secondary"
              onPress={() => {
                handleSelectRun(null);
                setShowManualEditor(true);
              }}
            />
          </View>
          <View style={{ gap: 6 }}>
            {runs.map((run) => {
              const active = run.runId === selectedRunId;
              return (
                <Pressable
                  key={run.runId}
                  onPress={() => handleSelectRun(run)}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {run.taskTitle}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {run.runId} · Revision v{run.taskRevision}
                    </Text>
                  </View>
                  <RsiBadge
                    theme={theme}
                    label={run.status}
                    tone={run.status === "completed" ? "success" : "accent"}
                  />
                </Pressable>
              );
            })}
          </View>
        </RsiCard>
      ) : null}

      {/* Active run worker / verifier topology + confirmed task snapshot */}
      {selectedRun ? (
        <RsiCard theme={theme}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              隔离 Worktree 协作会话 (v{selectedRun.taskRevision})
            </Text>
            <RsiButton
              theme={theme}
              label={selectedRun.status === "completed" ? "标记为运行中" : "标记已完成"}
              variant="secondary"
              disabled={submitting}
              onPress={() => void handleToggleComplete()}
            />
          </View>

          <AgentStatusLine
            theme={theme}
            roleLabel="Worker"
            agentId={selectedRun.workerAgentId}
            onOpen={
              navigation
                ? () => navigation.openAgent({ agentId: selectedRun.workerAgentId })
                : undefined
            }
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            Worktree: {selectedRun.workerWorktreePath} ({selectedRun.workerBranch})
          </Text>

          <View
            style={{
              height: 1,
              backgroundColor: theme.colors.border,
              marginVertical: 2,
            }}
          />

          <AgentStatusLine
            theme={theme}
            roleLabel="Verifier"
            agentId={selectedRun.verifierAgentId}
            onOpen={
              navigation
                ? () => navigation.openAgent({ agentId: selectedRun.verifierAgentId })
                : undefined
            }
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            Worktree: {selectedRun.verifierWorktreePath} ({selectedRun.verifierBranch})
          </Text>

          <View
            style={{
              height: 1,
              backgroundColor: theme.colors.border,
              marginVertical: 4,
            }}
          />

          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              当前任务详情 (v{selectedRun.taskRevision})
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {selectedRun.taskDetails}
            </Text>
          </View>
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              当前验证目标
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {selectedRun.verificationDetails}
            </Text>
          </View>
        </RsiCard>
      ) : null}

      {/* Optional manual fallback editor (collapsed by default) */}
      <RsiCard theme={theme}>
        <Pressable
          onPress={() => setShowManualEditor((v) => !v)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {selectedRun
                ? `手动微调并刷新 task.md（可选兜底，当前 v${selectedRun.taskRevision}）`
                : "手动填写并启动 Worker & Verifier（可选兜底）"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              平时直接和主会话对话自动触发即可；需要人工微调时再展开此处。
            </Text>
          </View>
          <RsiBadge
            theme={theme}
            label={showManualEditor ? "收起" : "展开"}
            tone="neutral"
          />
        </Pressable>

        {showManualEditor ? (
          <View style={{ gap: 10, marginTop: 4 }}>
            <RsiInput
              theme={theme}
              label="任务标题"
              value={taskTitle}
              onChangeText={setTaskTitle}
              placeholder="例如：实现订单导出并发安全改造"
            />

            <RsiInput
              theme={theme}
              label="任务详情（写入 task.md）"
              hint="写明范围、约束、产出物形式与预期边界"
              value={taskDetails}
              onChangeText={setTaskDetails}
              placeholder="描述具体要交付的目标、代码范围与约束..."
              multiline
              minHeight={100}
            />

            <RsiInput
              theme={theme}
              label="如何验证的详情（写入 task.md）"
              hint="写明 verifier 必须执行的验证命令、数据样本、通过门槛与证据文件要求"
              value={verificationDetails}
              onChangeText={setVerificationDetails}
              placeholder="描述独立验证步骤、验收标准与必须产出的本机日志/结果文件..."
              multiline
              minHeight={100}
            />

            {!selectedRun ? (
              <View style={{ gap: 8 }}>
                <Pressable onPress={() => setShowAdvanced((v) => !v)}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    {showAdvanced
                      ? "收起模型覆盖选项"
                      : `高级：覆盖模型（默认继承主会话：${inheritedProviderLabel}）`}
                  </Text>
                </Pressable>
                {showAdvanced ? (
                  <View style={{ gap: 10 }}>
                    <RsiInput
                      theme={theme}
                      label="Worker 模型覆盖（可选）"
                      hint="格式如 provider/model；留空则继承主会话或插件设置"
                      value={workerOverride}
                      onChangeText={setWorkerOverride}
                      placeholder={inheritedProviderLabel}
                    />
                    <RsiInput
                      theme={theme}
                      label="Verifier 模型覆盖（可选）"
                      hint="格式如 provider/model；留空则继承主会话或插件设置"
                      value={verifierOverride}
                      onChangeText={setVerifierOverride}
                      placeholder={inheritedProviderLabel}
                    />
                  </View>
                ) : null}
              </View>
            ) : (
              <Pressable
                onPress={() => setNotifyOnRefresh((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <RsiBadge
                  theme={theme}
                  label={notifyOnRefresh ? "开启" : "关闭"}
                  tone={notifyOnRefresh ? "success" : "neutral"}
                />
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  刷新后自动发送提醒通知 worker 和 verifier 重读 task.md
                </Text>
              </Pressable>
            )}

            {workspace.projectKind !== "git" && !selectedRun ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                注意：当前目录不是 Git 仓库，创建隔离 worktree 需要项目根目录存在 .git 且至少有一次提交。
              </Text>
            ) : null}

            <View style={{ flexDirection: "row", gap: 10, justifyContent: "flex-end" }}>
              {selectedRun ? (
                <RsiButton
                  theme={theme}
                  label={submitting ? "同步中..." : "同步刷新双侧 task.md"}
                  icon="RefreshCw"
                  disabled={submitting}
                  onPress={() => void handleRefreshTask()}
                />
              ) : (
                <RsiButton
                  theme={theme}
                  label={submitting ? "创建中..." : "创建 Worker & Verifier 工作区"}
                  icon="GitFork"
                  disabled={submitting}
                  onPress={() => void handleLaunch()}
                />
              )}
            </View>
          </View>
        ) : null}
      </RsiCard>
    </ScrollView>
  );
}
