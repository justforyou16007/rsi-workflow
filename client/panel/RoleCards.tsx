import {
  useRpc,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { reviewRole } from "../../shared/rpc.js";
import { RsiButton, RsiCard, RsiInput } from "../components/common.js";

type Props = Pick<PluginWorkspacePanelProps, "theme" | "navigation"> & {
  workspaceId?: string;
  root: string;
};
export function RoleCards({ workspaceId, root, theme, navigation }: Props) {
  const call = useRpc(reviewRole);
  type Result = Awaited<ReturnType<typeof call>>;
  type Card = NonNullable<Result["cards"]>[number];
  const [cards, setCards] = useState<Card[]>([]);
  const [preview, setPreview] = useState<{
    id: string;
    draft: string;
    name: string;
  }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    try {
      const result = await call({ projectRootPath: root, action: "list" });
      if (!pending.current) setCards(result.cards ?? []);
    } catch (e) {
      setMessage(String(e));
    }
  }, [call, root]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 10000);
    return () => clearInterval(timer);
  }, [refresh]);
  async function act(
    card: Card,
    action: "open" | "preview" | "approve" | "dismiss",
    install = false
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      const res = await call({
        projectRootPath: root,
        id: card.id,
        workspaceId,
        action,
        ...(action === "approve"
          ? { draft: preview?.draft, name: preview?.name, install }
          : {}),
      });
      setPreview(
        res.draft
          ? { id: card.id, draft: res.draft, name: card.name }
          : undefined
      );
      if (res.message) setMessage(res.message);
      if (res.agentId) navigation?.openAgent({ agentId: res.agentId });
    } catch (e) {
      setMessage(String(e));
    } finally {
      pending.current = false;
      setBusy(false);
      void refresh();
    }
  }
  if (!cards.length && !message) return null;
  const color = theme.colors.foreground;
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color, fontWeight: "700" }}>
        待审批角色需求 · {cards.length}　{root}
      </Text>
      {message ? (
        <Text selectable style={{ color }}>
          {message}
        </Text>
      ) : null}
      {cards.map((card) => (
        <RsiCard key={card.id} theme={theme}>
          <Pressable
            accessibilityRole="button"
            disabled={busy || !navigation}
            onPress={() => void act(card, "open")}
          >
            <Text style={{ color, fontWeight: "700" }}>
              {card.title} · {card.agentId ? "继续讨论" : "打开审核会话"} →
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted }}>
              {card.markdown}
            </Text>
          </Pressable>
          {!navigation ? (
            <Text style={{ color }}>
              当前宿主不支持会话跳转，请升级 Paseo。
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {card.agentId ? (
              <RsiButton
                theme={theme}
                disabled={busy}
                label="预览最新草稿"
                onPress={() => void act(card, "preview")}
              />
            ) : null}
            <RsiButton
              theme={theme}
              variant="secondary"
              disabled={busy}
              label="忽略此需求"
              onPress={() => void act(card, "dismiss")}
            />
          </View>
          {preview?.id === card.id ? (
            <>
              <Text selectable style={{ color }}>
                {preview.draft}
              </Text>
              <RsiInput
                theme={theme}
                label={`保存到 ~/.rsi-roles/${card.family}/`}
                hint="小写英文开头，可含数字和连字符。请确认内容不含项目私有信息。"
                value={preview.name}
                onChangeText={(name) => setPreview({ ...preview, name })}
              />
              <RsiButton
                theme={theme}
                disabled={busy}
                label="批准，仅存本机库"
                onPress={() => void act(card, "approve")}
              />
              <RsiButton
                theme={theme}
                disabled={busy}
                label="批准并同时加入当前项目"
                onPress={() => void act(card, "approve", true)}
              />
            </>
          ) : null}
        </RsiCard>
      ))}
    </View>
  );
}
