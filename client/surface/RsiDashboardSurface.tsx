import {
  type PluginScreenProps,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import { Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getProjectInstallStatus,
  getWikiCardDetail,
  getWikiConceptDetail,
  getWikiOverview,
  installToProject,
  listInstalledProjects,
  listWorkflows,
  queryWikiCards,
  triggerWikiOrganize,
} from "../../shared/rpc.js";
import type {
  ProjectInstallStatus,
  WikiCardMeta,
  WikiConceptMeta,
  WikiOverview,
  WikiRelationType,
  WikiSkillMeta,
  WorkflowRun,
} from "../../shared/types.js";
import {
  RsiBadge,
  RsiButton,
  RsiCard,
  RsiInput,
  RsiSectionTitle,
  RsiStatTile,
} from "../components/common.js";

type DashboardTab = "workflows" | "projects" | "wiki";

interface RegisteredProjectItem {
  id: string;
  displayName: string;
  rootPath: string;
  installStatus: ProjectInstallStatus | null;
}

export function RsiDashboardScreen({ theme, layout, navigation }: PluginScreenProps) {
  const paseo = usePaseo();
  const toast = useToast();

  const callListWorkflows = useRpc(listWorkflows);
  const callListInstalled = useRpc(listInstalledProjects);
  const callInstallStatus = useRpc(getProjectInstallStatus);
  const callInstall = useRpc(installToProject);
  const callWikiOverview = useRpc(getWikiOverview);
  const callQueryWiki = useRpc(queryWikiCards);
  const callCardDetail = useRpc(getWikiCardDetail);
  const callConceptDetail = useRpc(getWikiConceptDetail);
  const callTriggerOrganize = useRpc(triggerWikiOrganize);

  const [tab, setTab] = useState<DashboardTab>("workflows");
  const [busy, setBusy] = useState(false);

  // Tab 1: Workflows
  const [runs, setRuns] = useState<WorkflowRun[]>([]);

  // Tab 2: Projects
  const [projects, setProjects] = useState<RegisteredProjectItem[]>([]);
  const [installedOnly, setInstalledOnly] = useState<ProjectInstallStatus[]>([]);
  const [manualProjectPath, setManualProjectPath] = useState("");

  // Tab 3: Shared LLM Wiki
  const [wikiOverview, setWikiOverview] = useState<WikiOverview | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [cards, setCards] = useState<WikiCardMeta[]>([]);
  const [concepts, setConcepts] = useState<WikiConceptMeta[]>([]);
  const [skills, setSkills] = useState<WikiSkillMeta[]>([]);
  const [selectedCardDetail, setSelectedCardDetail] = useState<{
    meta: WikiCardMeta;
    markdown: string;
    skills: Array<{ slug: string; title: string; relPath: string; markdown: string }>;
    incomingRelations: Array<{
      sourceId: string;
      sourceTitle: string;
      type: WikiRelationType;
      note?: string;
    }>;
  } | null>(null);
  const [selectedConceptDetail, setSelectedConceptDetail] = useState<{
    meta: WikiConceptMeta;
    markdown: string;
  } | null>(null);

  const loadWorkflows = useCallback(async () => {
    const res = await callListWorkflows({});
    setRuns(res.runs);
  }, [callListWorkflows]);

  const loadProjects = useCallback(async () => {
    const [paseoProjects, installed] = await Promise.all([
      paseo.projects.list(),
      callListInstalled({}),
    ]);
    setInstalledOnly(installed.projects);

    const enriched = await Promise.all(
      paseoProjects.projects.map(async (proj) => {
        const rootPath = proj.projectRootPath ?? "";
        let status: ProjectInstallStatus | null = null;
        if (rootPath) {
          try {
            status = await callInstallStatus({ projectRootPath: rootPath });
          } catch {
            status = null;
          }
        }
        return {
          id: proj.projectId,
          displayName: proj.projectDisplayName || rootPath,
          rootPath,
          installStatus: status,
        };
      }),
    );
    setProjects(enriched);
  }, [paseo, callListInstalled, callInstallStatus]);

  const loadWiki = useCallback(
    async (queryText?: string) => {
      const [overview, queried] = await Promise.all([
        callWikiOverview({}),
        callQueryWiki({ query: queryText ?? searchQuery, limit: 30 }),
      ]);
      setWikiOverview(overview);
      setCards(queried.cards);
      setConcepts(queried.concepts);
      setSkills(queried.skills);
    },
    [callWikiOverview, callQueryWiki, searchQuery],
  );

  const refreshActiveTab = useCallback(async () => {
    setBusy(true);
    try {
      if (tab === "workflows") await loadWorkflows();
      else if (tab === "projects") await loadProjects();
      else await loadWiki();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [tab, loadWorkflows, loadProjects, loadWiki, toast]);

  useEffect(() => {
    void refreshActiveTab();
  }, [refreshActiveTab]);

  const handleInstallPath = async (targetPath: string) => {
    if (!targetPath.trim()) {
      toast.error("请输入有效的项目绝对路径。");
      return;
    }
    setBusy(true);
    try {
      const res = await callInstall({ projectRootPath: targetPath.trim() });
      toast.show(res.message, { variant: "success" });
      await loadProjects();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenCard = async (cardId: string) => {
    setBusy(true);
    try {
      const detail = await callCardDetail({ cardId });
      setSelectedConceptDetail(null);
      setSelectedCardDetail(detail);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenConcept = async (slug: string) => {
    setBusy(true);
    try {
      const detail = await callConceptDetail({ slug });
      setSelectedCardDetail(null);
      setSelectedConceptDetail(detail);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleManualOrganize = async () => {
    setBusy(true);
    try {
      const res = await callTriggerOrganize({});
      toast.show(`已创建 Wiki 整理工作区（${res.run.runId}），完成后将自动原子合并`, {
        variant: "success",
      });
      await loadWiki();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const tabItems: Array<{ id: DashboardTab; label: string }> = [
    { id: "workflows", label: "工作流总览" },
    { id: "projects", label: "项目安装" },
    { id: "wiki", label: "共享 LLM Wiki" },
  ];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 16,
      }}
    >
      <RsiSectionTitle
        theme={theme}
        title="RSI Workflow"
        subtitle="主会话只读取证 · Worker ↔ Verifier 独立协作 · 共享 LLM Wiki"
        trailing={
          <RsiButton
            theme={theme}
            label={busy ? "加载中..." : "刷新"}
            icon="RefreshCw"
            variant="secondary"
            disabled={busy}
            onPress={() => void refreshActiveTab()}
          />
        }
      />

      {/* Tab Bar */}
      <View
        style={{
          flexDirection: "row",
          gap: 8,
          backgroundColor: theme.colors.surface1,
          padding: 4,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
        }}
      >
        {tabItems.map((item) => {
          const active = tab === item.id;
          return (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              style={{
                flex: 1,
                paddingVertical: 8,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: active ? theme.colors.accent : "transparent",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "600",
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* TAB 1: WORKFLOWS */}
      {tab === "workflows" ? (
        <View style={{ gap: 12 }}>
          <RsiCard theme={theme}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                RSI Workflow 使用说明
              </Text>
              <RsiBadge theme={theme} label="主会话自动驱动" tone="accent" />
            </View>
            <View style={{ gap: 5 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                第 1 步（项目安装）：切换到「项目安装」标签页，将 RSI Workflow 的 `CLAUDE.md` 安装到目标项目（已有旧文件会自动备份为 `CLAUDE.md.bak`）。
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                第 2 步（主会话确认需求）：打开该项目并新建一个主会话，在对话中与 AI 反复讨论并敲定「精确的任务详情」和「如何验证的详情」。
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                第 3 步（自动启动协作）：你在聊天中确认后，主会话会自动调用 `rsi_launch_workflow` 创建隔离的 `worker` 和 `verifier` worktree 工作区并写入双方 `task.md` 与 `CLAUDE.md` 路径，无需手填表单。
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                第 4 步（查询与修正）：提问时主会话自行查看双方工作目录中的证据，不打断执行。后续在主会话修改需求时，主会话会自动调用 `rsi_refresh_task` 同步刷新双方 `task.md`；`worker` 与 `verifier` 直接点对点通知并将知识沉淀至共享 LLM Wiki。
              </Text>
            </View>
          </RsiCard>

          {runs.length === 0 ? (
            <RsiCard theme={theme}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                暂无活跃的 RSI 工作流
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                完成上方第 1～3 步后，由主会话自动拉起的 `worker` 与 `verifier` 工作流会实时出现在这里，可一键跳转任意角色会话。
              </Text>
            </RsiCard>
          ) : (
            runs.map((run) => (
              <RsiCard key={run.runId} theme={theme}>
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}
                    >
                      {run.taskTitle}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {run.projectDisplayName} · {run.runId} · Revision v{run.taskRevision}
                    </Text>
                  </View>
                  <RsiBadge
                    theme={theme}
                    label={run.status}
                    tone={run.status === "completed" ? "success" : "accent"}
                  />
                </View>

                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  Worker: {run.workerBranch} ({run.workerProvider})
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  Verifier: {run.verifierBranch} ({run.verifierProvider})
                </Text>

                {navigation ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <RsiButton
                      theme={theme}
                      label="打开主工作区"
                      icon="MessageSquare"
                      variant="secondary"
                      onPress={() =>
                        navigation.openWorkspace({ workspaceId: run.mainWorkspaceId })
                      }
                    />
                    <RsiButton
                      theme={theme}
                      label="打开 Worker"
                      icon="Hammer"
                      variant="primary"
                      onPress={() => navigation.openAgent({ agentId: run.workerAgentId })}
                    />
                    <RsiButton
                      theme={theme}
                      label="打开 Verifier"
                      icon="ShieldCheck"
                      variant="secondary"
                      onPress={() => navigation.openAgent({ agentId: run.verifierAgentId })}
                    />
                  </View>
                ) : null}
              </RsiCard>
            ))
          )}
        </View>
      ) : null}

      {/* TAB 2: PROJECT INSTALL */}
      {tab === "projects" ? (
        <View style={{ gap: 12 }}>
          <RsiCard theme={theme}>
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
              手动安装到任意本地项目
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              安装时如项目目录已存在 CLAUDE.md，会先自动备份为 CLAUDE.md.bak（已有备份则带时间戳）再覆盖写入 RSI Workflow 指南。
            </Text>
            <RsiInput
              theme={theme}
              label="项目根目录绝对路径"
              value={manualProjectPath}
              onChangeText={setManualProjectPath}
              placeholder="/home/liu/projects/my-project"
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <RsiButton
                theme={theme}
                label="安装 CLAUDE.md 到该项目"
                icon="Download"
                disabled={busy}
                onPress={() => void handleInstallPath(manualProjectPath)}
              />
            </View>
          </RsiCard>

          <RsiCard theme={theme}>
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
              Paseo 已注册项目 ({projects.length})
            </Text>
            {projects.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                暂无 Paseo 已注册项目，可在上方输入路径安装。
              </Text>
            ) : (
              projects.map((proj) => (
                <View
                  key={proj.id}
                  style={{
                    paddingVertical: 10,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                    flexDirection: layout.compact ? "column" : "row",
                    justifyContent: "space-between",
                    alignItems: layout.compact ? "flex-start" : "center",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 14,
                          fontWeight: "600",
                        }}
                      >
                        {proj.displayName}
                      </Text>
                      <RsiBadge
                        theme={theme}
                        label={proj.installStatus?.installed ? "已安装" : "未安装"}
                        tone={proj.installStatus?.installed ? "success" : "neutral"}
                      />
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {proj.rootPath}
                    </Text>
                  </View>
                  <RsiButton
                    theme={theme}
                    label={proj.installStatus?.installed ? "重新安装" : "安装到项目"}
                    icon="FileCheck"
                    variant={proj.installStatus?.installed ? "secondary" : "primary"}
                    disabled={busy || !proj.rootPath}
                    onPress={() => void handleInstallPath(proj.rootPath)}
                  />
                </View>
              ))
            )}
          </RsiCard>

          {installedOnly.length > 0 ? (
            <RsiCard theme={theme}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                已记录安装项目 ({installedOnly.length})
              </Text>
              {installedOnly.map((item) => (
                <Text
                  key={item.projectRootPath}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  • {item.projectRootPath}
                  {item.hasBackup ? ` (已备份: ${item.backupPath})` : ""}
                </Text>
              ))}
            </RsiCard>
          ) : null}
        </View>
      ) : null}

      {/* TAB 3: SHARED LLM WIKI */}
      {tab === "wiki" ? (
        <View style={{ gap: 12 }}>
          {wikiOverview ? (
            <RsiCard theme={theme}>
              <View
                style={{
                  flexDirection: layout.compact ? "column" : "row",
                  justifyContent: "space-between",
                  alignItems: layout.compact ? "flex-start" : "center",
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, gap: 3 }}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}
                  >
                    多项目共享 LLM Wiki (v{wikiOverview.version})
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    目录: {wikiOverview.wikiRoot}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    内嵌 MCP (仅查询/插入，不暴露整理): {wikiOverview.mcpUrl}
                  </Text>
                </View>
                <RsiButton
                  theme={theme}
                  label={
                    wikiOverview.activeOrganizeRun?.status === "running"
                      ? "整理进行中..."
                      : "手动触发 Wiki 整理"
                  }
                  icon="Sparkles"
                  disabled={busy || wikiOverview.activeOrganizeRun?.status === "running"}
                  onPress={() => void handleManualOrganize()}
                />
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <RsiStatTile theme={theme} label="知识卡片" value={wikiOverview.cardCount} />
                <RsiStatTile theme={theme} label="概念综合页" value={wikiOverview.conceptCount} />
                <RsiStatTile theme={theme} label="卡片关系边" value={wikiOverview.relationCount} />
                <RsiStatTile theme={theme} label="Skills 文档" value={wikiOverview.skillCount} />
                <RsiStatTile theme={theme} label="归档文件" value={wikiOverview.assetCount} />
                <RsiStatTile
                  theme={theme}
                  label="待整理新卡"
                  value={`${wikiOverview.cardsSinceLastOrganize}/${wikiOverview.autoOrganizeCardThreshold}`}
                />
                <RsiStatTile
                  theme={theme}
                  label="候选合并/孤立"
                  value={`${wikiOverview.mergeCandidateGroupCount}/${wikiOverview.orphanCardCount}`}
                />
              </View>

              {wikiOverview.activeOrganizeRun ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                    >
                      当前整理任务：{wikiOverview.activeOrganizeRun.runId} (
                      {wikiOverview.activeOrganizeRun.trigger})
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      状态：{wikiOverview.activeOrganizeRun.status} · 候选合并组：
                      {wikiOverview.activeOrganizeRun.candidateGroupCount}
                    </Text>
                  </View>
                  {navigation && wikiOverview.activeOrganizeRun.agentId ? (
                    <RsiButton
                      theme={theme}
                      label="查看整理会话"
                      variant="secondary"
                      onPress={() =>
                        navigation.openAgent({
                          agentId: wikiOverview.activeOrganizeRun!.agentId!,
                        })
                      }
                    />
                  ) : null}
                </View>
              ) : null}

              {wikiOverview.recentOrganizeRuns.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                  >
                    最近整理记录
                  </Text>
                  {wikiOverview.recentOrganizeRuns.slice(0, 5).map((r) => (
                    <Text
                      key={r.runId}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                    >
                      • [{r.status}] {r.runId} ({r.trigger}) — {r.summary ?? r.error ?? "进行中"}
                    </Text>
                  ))}
                </View>
              ) : null}
            </RsiCard>
          ) : null}

          {/* Search & Card List */}
          <RsiCard theme={theme}>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-end" }}>
              <View style={{ flex: 1 }}>
                <RsiInput
                  theme={theme}
                  label="检索共享知识卡片与 Skills"
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="输入关键词、项目名或 skill 名称..."
                />
              </View>
              <RsiButton
                theme={theme}
                label="检索"
                icon="Search"
                disabled={busy}
                onPress={() => void loadWiki(searchQuery)}
              />
            </View>

            {concepts.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  跨项目概念综合页 ({concepts.length})
                </Text>
                <View style={{ gap: 6 }}>
                  {concepts.map((concept) => (
                    <Pressable
                      key={concept.slug}
                      onPress={() => void handleOpenConcept(concept.slug)}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor:
                          selectedConceptDetail?.meta.slug === concept.slug
                            ? theme.colors.accent
                            : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        gap: 2,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 13,
                          fontWeight: "600",
                        }}
                      >
                        {concept.title} ({concept.slug})
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {concept.summary} · 关联卡片: {concept.cardIds.length}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            {skills.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  Wiki Skills ({skills.length})
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {skills.map((s) => (
                    <RsiBadge key={s.slug} theme={theme} label={`skill:${s.slug}`} tone="accent" />
                  ))}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                知识卡片 ({cards.length})
              </Text>
              {cards.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  暂无匹配的知识卡片。verifier 与 worker 验证归档后会自动出现在这里。
                </Text>
              ) : (
                cards.map((card) => (
                  <Pressable
                    key={card.id}
                    onPress={() => void handleOpenCard(card.id)}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor:
                        selectedCardDetail?.meta.id === card.id
                          ? theme.colors.accent
                          : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      gap: 4,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 13,
                          fontWeight: "600",
                          flex: 1,
                        }}
                      >
                        {card.title}
                      </Text>
                      <RsiBadge theme={theme} label={card.authorRole} tone="neutral" />
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {card.summary}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      项目: {card.project} · Skills: {card.skillRefs.join(", ")} · 关系:{" "}
                      {card.relations.length} · 效果/证据文件:{" "}
                      {card.effectAssets.length}/{card.evidenceAssets.length}
                    </Text>
                  </Pressable>
                ))
              )}
            </View>
          </RsiCard>

          {selectedConceptDetail ? (
            <RsiCard theme={theme}>
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
                  概念综合页：{selectedConceptDetail.meta.title}
                </Text>
                <RsiButton
                  theme={theme}
                  label="关闭"
                  variant="secondary"
                  onPress={() => setSelectedConceptDetail(null)}
                />
              </View>
              <Markdown>{selectedConceptDetail.markdown}</Markdown>
              {selectedConceptDetail.meta.cardIds.length > 0 ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {selectedConceptDetail.meta.cardIds.map((cid) => (
                    <RsiButton
                      key={cid}
                      theme={theme}
                      label={`打开卡片 ${cid}`}
                      variant="secondary"
                      onPress={() => void handleOpenCard(cid)}
                    />
                  ))}
                </View>
              ) : null}
            </RsiCard>
          ) : null}

          {selectedCardDetail ? (
            <RsiCard theme={theme}>
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
                  卡片详情：{selectedCardDetail.meta.title}
                </Text>
                <RsiButton
                  theme={theme}
                  label="关闭"
                  variant="secondary"
                  onPress={() => setSelectedCardDetail(null)}
                />
              </View>

              {selectedCardDetail.meta.relations.length > 0 ||
              selectedCardDetail.incomingRelations.length > 0 ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    gap: 6,
                  }}
                >
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                  >
                    卡片知识图谱关系
                  </Text>
                  {selectedCardDetail.meta.relations.map((rel) => (
                    <Pressable
                      key={`out-${rel.type}-${rel.targetId}`}
                      onPress={() => void handleOpenCard(rel.targetId)}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                        • [{rel.type}] → {rel.targetId}
                        {rel.note ? `（${rel.note}）` : ""}
                      </Text>
                    </Pressable>
                  ))}
                  {selectedCardDetail.incomingRelations.map((inc) => (
                    <Pressable
                      key={`in-${inc.type}-${inc.sourceId}`}
                      onPress={() => void handleOpenCard(inc.sourceId)}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        • 被 {inc.sourceId}（{inc.sourceTitle}）[{inc.type}]
                        {inc.note ? `：${inc.note}` : ""}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              <Markdown>{selectedCardDetail.markdown}</Markdown>
              {selectedCardDetail.skills.length > 0 ? (
                <View style={{ gap: 8, marginTop: 8 }}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}
                  >
                    关联 Skill 文档
                  </Text>
                  {selectedCardDetail.skills.map((sk) => (
                    <View
                      key={sk.slug}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        backgroundColor: theme.colors.surface0,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        gap: 6,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 13,
                          fontWeight: "600",
                        }}
                      >
                        {sk.title} ({sk.relPath})
                      </Text>
                      <Markdown>{sk.markdown}</Markdown>
                    </View>
                  ))}
                </View>
              ) : null}
            </RsiCard>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
