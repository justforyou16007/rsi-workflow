import { RoleCards } from "./RoleCards.js";
import {
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useState, useEffect } from "react";
import { Text, View } from "react-native";
import { getProjectInstallStatus, installToProject } from "../../shared/rpc.js";
import { EvolutionControls } from "./EvolutionControls.js";
import { RsiButton } from "../components/common.js";

export function RsiWorkspacePanel({
  theme,
  workspaceId,
  navigation,
}: PluginWorkspacePanelProps) {
  const root = useWorkspace(workspaceId, (w) => w.projectRootPath);
  const inspect = useRpc(getProjectInstallStatus),
    install = useRpc(installToProject),
    toast = useToast();
  const [monitor, setMonitor] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    if (root)
      void inspect({ projectRootPath: root })
        .then((r) => {
          if (active) setInstalled(r.installed);
        })
        .catch((e) => toast.error(String(e)));
    return () => {
      active = false;
    };
  }, [root, inspect, toast]);
  if (!root) return <Text>正在读取项目目录…</Text>;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 14, gap: 14 }}
    >
      <Text style={{ color: theme.colors.foregroundMuted }}>{root}</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <RsiButton
          theme={theme}
          label="启动配置"
          variant={monitor ? "secondary" : "primary"}
          onPress={() => setMonitor(false)}
        />
        <RsiButton
          theme={theme}
          label="状态"
          variant={monitor ? "primary" : "secondary"}
          onPress={() => setMonitor(true)}
        />
      </View>
      {!monitor && (
        <RsiButton
          theme={theme}
          disabled={busy}
          label={
            installed
              ? "重新安装指南（备份并覆盖 CLAUDE.md）"
              : "安装指南（备份并覆盖 CLAUDE.md）"
          }
          onPress={async () => {
            setBusy(true);
            try {
              const res = await install({ projectRootPath: root });
              setInstalled(res.status.installed);
              toast.show(res.message, { variant: "success" });
            } catch (e) {
              toast.error(String(e));
            } finally {
              setBusy(false);
            }
          }}
        />
      )}
      <EvolutionControls
        monitor={monitor}
        onStatus={() => setMonitor(true)}
        workspaceId={workspaceId}
        key={root}
        projectRootPath={root}
        theme={theme}
      />
      {monitor && (
        <RoleCards
          workspaceId={workspaceId}
          key={"roles:" + root}
          root={root}
          theme={theme}
          navigation={navigation}
        />
      )}
    </ScrollView>
  );
}
