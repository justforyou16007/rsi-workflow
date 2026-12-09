import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { RsiWorkspacePanel } from "./client/panel/RsiWorkspacePanel.js";
import { RsiSettingsScreen } from "./client/settings/RsiSettingsScreen.js";
import { RsiDashboardScreen } from "./client/surface/RsiDashboardSurface.js";
import { installToProject } from "./shared/rpc.js";

function RsiSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      label="RSI Workflow"
      active={currentScreen?.screenId === "dashboard"}
      onPress={() => openScreen({ screenId: "dashboard" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  // 1. Main full-screen dashboard reachable from the Paseo sidebar.
  cleanups.push(
    client.addScreen({
      id: "dashboard",
      title: "RSI Workflow",
      Component: RsiDashboardScreen,
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "rsi-workflow",
      title: "RSI Workflow",
      Component: RsiSidebarItem,
    }),
  );

  // 2. Contextual workspace panel for launching Worker/Verifier & synchronously refreshing task.md.
  cleanups.push(
    client.addWorkspacePanel({
      id: "rsi-panel",
      title: "RSI Workflow",
      icon: "GitFork",
      locations: ["workspace", "explorer"],
      minWidth: 380,
      Component: RsiWorkspacePanel,
    }),
  );

  // 3. Settings screen under Settings -> Plugins -> rsi-workflow.
  cleanups.push(
    client.addSettingsScreen({
      id: "rsi-settings",
      title: "RSI Workflow 设置",
      icon: "SlidersHorizontal",
      Component: RsiSettingsScreen,
    }),
  );

  // 4. Command Center shortcuts (Ctrl+K / Cmd+K).
  cleanups.push(
    client.addCommandCenterItem({
      id: "open-rsi-dashboard",
      title: "打开 RSI Workflow 总览（工作流 / 项目安装 / 共享 Wiki）",
      icon: "Workflow",
      keywords: ["rsi", "workflow", "wiki", "worker", "verifier"],
      context: "global",
      onSelect({ openSurface }) {
        openSurface("dashboard");
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-rsi-workspace-panel",
      title: "打开当前工作区 RSI 控制台（启动 / 刷新任务）",
      icon: "GitFork",
      keywords: ["rsi", "worker", "verifier", "task"],
      context: "workspace",
      onSelect({ openPanel }) {
        openPanel("rsi-panel", { location: "explorer" });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "install-rsi-to-current-project",
      title: "安装 RSI Workflow CLAUDE.md 到当前项目",
      icon: "FileCheck",
      keywords: ["rsi", "install", "claude"],
      context: "workspace",
      async onSelect({ workspace, rpc, openPanel }) {
        await rpc(installToProject, { projectRootPath: workspace.projectRootPath });
        openPanel("rsi-panel", { location: "explorer" });
      },
    }),
  );

  // 5. Client slash commands directly usable from the Paseo composer (no CLI needed).
  cleanups.push(
    client.addSlashCommand({
      name: "rsi-panel",
      description: "打开当前工作区的 RSI Workflow 面板（创建 worker/verifier 或刷新 task.md）",
      argumentHint: "",
      context: "workspace",
      onSubmit({ openPanel }) {
        openPanel("rsi-panel", { location: "explorer" });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "rsi-install",
      description: "将 RSI Workflow 的 CLAUDE.md 备份并安装到当前项目目录",
      argumentHint: "",
      context: "workspace",
      async onSubmit({ workspace, rpc, openPanel }) {
        await rpc(installToProject, { projectRootPath: workspace.projectRootPath });
        openPanel("rsi-panel", { location: "explorer" });
      },
    }),
  );

  // 6. Header button on active workspaces for one-click access to the RSI panel.
  const headerButtons = new Map<string, () => void>();
  const attachWorkspaceButton = (workspaceId: string) => {
    if (headerButtons.has(workspaceId)) return;
    const reg = client.addHeaderButton({
      id: "rsi-panel-btn",
      workspaceId,
      button: {
        title: "RSI",
        label: "RSI",
        icon: "GitFork",
        behavior: {
          kind: "action",
          onPress() {
            client.workspaceLayout(workspaceId).open(
              { panelId: "rsi-panel" },
              { placement: { type: "explorer" } },
            );
          },
        },
      },
    });
    headerButtons.set(workspaceId, () => reg.remove());
  };

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then((result) => {
      for (const ws of result.entries) {
        attachWorkspaceButton(ws.id);
      }
      const unsub = client.paseo.workspaces.subscribe((update) => {
        if (update.kind === "upsert") {
          attachWorkspaceButton(update.workspace.id);
        } else if (update.kind === "remove") {
          const remove = headerButtons.get(update.id);
          remove?.();
          headerButtons.delete(update.id);
        }
      });
      cleanups.push(unsub);
      if (result.subscription) {
        cleanups.push(() => {
          void result.subscription?.release();
        });
      }
    })
    .catch((err) => {
      console.error("[rsi-workflow] Failed to subscribe to workspaces for header buttons:", err);
    });

  return () => {
    for (const removeBtn of headerButtons.values()) {
      removeBtn();
    }
    headerButtons.clear();
    for (const fn of cleanups) {
      fn();
    }
  };
}
