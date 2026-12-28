import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { rsiSettings, type RsiSettingsValues } from "../../shared/settings.js";

export function RsiSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(rsiSettings);
  const toast = useToast();

  const [draft, setDraft] = useState<RsiSettingsValues | null>(null);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && draft === null) {
      setDraft(settings.values);
      setDraftRevision(settings.revision);
    }
  }, [settings, draft]);

  if (settings.status === "loading") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>正在读取 RSI Workflow 设置...</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: 16, gap: 8 }}>
        <Text style={{ color: theme.colors.statusDanger }}>
          加载设置失败：{String(settings.error)}
        </Text>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="RSI Workflow 配置异常">
        <SettingsCard>
          <SettingsAction
            label="配置文件格式无效"
            hint={settings.error}
            actionLabel="重置为默认值"
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  setDraft(null);
                  toast.show("已重置为默认设置", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = draft ?? settings.values;

  const updateField = <K extends keyof RsiSettingsValues>(
    key: K,
    value: RsiSettingsValues[K],
  ) => {
    setDraft({ ...values, [key]: value });
  };

  const handleSave = async () => {
    const rev = draftRevision ?? settings.revision;
    const ok = await settings.save(values, rev);
    if (ok) {
      setDraft(null);
      setDraftRevision(null);
      toast.show("RSI Workflow 设置已保存", { variant: "success" });
    } else {
      toast.error(settings.saveError ?? "保存失败，请刷新后重试。");
    }
  };

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title="共享 LLM Wiki 设置">
        <SettingsCard>
          <SettingsInput
            label="共享 Wiki 根目录"
            hint="所有项目共同使用的 LLM Wiki 存储位置（cards/、skills/、assets/、index.md、log.md）"
            initialValue={values.wikiRoot}
            onChangeText={(text) => updateField("wikiRoot", text)}
            placeholder="~/.rsi-wiki"
          />
          <SettingsInput
            label="内嵌 LLM Wiki MCP HTTP 端口"
            hint="插件后台启动的本地 Streamable HTTP MCP 监听端口（仅暴露查询与插入接口，不暴露整理接口）"
            initialValue={String(values.mcpPort)}
            onChangeText={(text) => {
              const parsed = Number.parseInt(text, 10);
              if (Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535) {
                updateField("mcpPort", parsed);
              }
            }}
            placeholder="17420"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Wiki 自动整理触发策略">
        <SettingsCard>
          <SettingsSwitch
            label="启用后端自动触发整理"
            hint="整理不对外暴露 MCP 工具；开启后达到下方阈值时自动创建独立 Paseo workspace 执行整理"
            value={values.autoOrganizeEnabled}
            onValueChange={(v) => updateField("autoOrganizeEnabled", v)}
          />
          <SettingsInput
            label="新增卡片数量阈值"
            hint="距上次整理以来新增卡片达到该数量即自动触发整理（默认 5）"
            initialValue={String(values.autoOrganizeCardThreshold)}
            onChangeText={(text) => {
              const parsed = Number.parseInt(text, 10);
              if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 100) {
                updateField("autoOrganizeCardThreshold", parsed);
              }
            }}
            placeholder="5"
          />
          <SettingsInput
            label="定期整理间隔（小时）"
            hint="从上次触发整理（自动或手动）起经过该小时数、且期间确有知识库变更时才自动整理；无变更则跳过（默认 24）"
            initialValue={String(values.autoOrganizeIntervalHours)}
            onChangeText={(text) => {
              const parsed = Number.parseFloat(text);
              if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 720) {
                updateField("autoOrganizeIntervalHours", parsed);
              }
            }}
            placeholder="24"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="演进 Agent 工作目录">
        <SettingsCard>
          <SettingsInput
            label="Agent 工作根目录（可选）"
            hint="填写项目外的绝对路径或以 ~/ 开头的路径；任务按项目和角色类别分开，留空使用系统临时目录"
            initialValue={values.agentWorkRoot}
            onChangeText={(text) => updateField("agentWorkRoot", text)}
            placeholder="~/.rsi-agent-work"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="演进角色与整理模型">
        <SettingsCard>
          <SettingsInput
            label="Solver 与角色审核 默认模型覆盖（可选）"
            hint="格式 provider/model；留空继承当前工作区主会话的模型"
            initialValue={values.evolutionProviderOverride}
            onChangeText={(text) => updateField("evolutionProviderOverride", text)}
            placeholder="留空 = 继承主会话"
          />
          <SettingsInput
            label="Verifier（审计）默认模型覆盖（可选）"
            hint="格式 provider/model；留空继承当前工作区主会话的模型"
            initialValue={values.verifierProviderOverride}
            onChangeText={(text) => updateField("verifierProviderOverride", text)}
            placeholder="留空 = 继承主会话"
          />
          <SettingsInput
            label="Wiki 整理会话模型覆盖（可选）"
            hint="用于后台独立 Paseo workspace 执行 Wiki 整理的模型；格式 provider/model，留空则自动沿用当前可用默认模型"
            initialValue={values.organizerProviderOverride}
            onChangeText={(text) => updateField("organizerProviderOverride", text)}
            placeholder="留空 = 自动检测"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="保存更改">
        <SettingsCard>
          <SettingsAction
            label="应用当前配置"
            hint={settings.saveError ?? "修改 Wiki 目录或端口后后台将自动热切换"}
            actionLabel={settings.saving ? "保存中..." : "保存设置"}
            disabled={settings.saving}
            onPress={() => void handleSave()}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
