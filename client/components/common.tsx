import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function RsiCard({
  theme,
  children,
  padded = true,
}: {
  theme: PluginTheme;
  children: ReactNode;
  padded?: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: padded ? 14 : 0,
        gap: 10,
      }}
    >
      {children}
    </View>
  );
}

export function RsiBadge({
  theme,
  label,
  tone = "neutral",
}: {
  theme: PluginTheme;
  label: string;
  tone?: BadgeTone;
}) {
  const colorMap: Record<BadgeTone, { bg: string; fg: string }> = {
    neutral: { bg: theme.colors.surface2, fg: theme.colors.foregroundMuted },
    accent: { bg: theme.colors.accent, fg: theme.colors.accentForeground },
    success: { bg: theme.colors.surface2, fg: theme.colors.statusSuccess },
    warning: { bg: theme.colors.surface2, fg: theme.colors.statusWarning },
    danger: { bg: theme.colors.surface2, fg: theme.colors.statusDanger },
  };
  const palette = colorMap[tone];

  return (
    <View
      style={{
        backgroundColor: palette.bg,
        borderColor: theme.colors.border,
        borderWidth: tone === "accent" ? 0 : 1,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        alignSelf: "flex-start",
      }}
    >
      <Text style={{ color: palette.fg, fontSize: 11, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function RsiButton({
  theme,
  label,
  icon,
  variant = "primary",
  disabled = false,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  onPress: () => void;
}) {
  const bg =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? theme.colors.statusDanger
        : theme.colors.surface2;
  const fg =
    variant === "primary" || variant === "danger"
      ? theme.colors.accentForeground
      : theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        backgroundColor: bg,
        borderColor: variant === "secondary" ? theme.colors.border : bg,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        opacity: disabled ? 0.55 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={14} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: 13, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

export function RsiInput({
  theme,
  label,
  hint,
  value,
  onChangeText,
  placeholder,
  multiline = false,
  minHeight,
}: {
  theme: PluginTheme;
  label: string;
  hint?: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  multiline?: boolean;
  minHeight?: number;
}) {
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
        {label}
      </Text>
      {hint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{hint}</Text>
      ) : null}
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        multiline={multiline}
        textAlignVertical={multiline ? "top" : "center"}
        style={{
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: 13,
          minHeight: minHeight ?? (multiline ? 88 : 38),
        }}
      />
    </View>
  );
}

export function RsiSectionTitle({
  theme,
  title,
  subtitle,
  trailing,
}: {
  theme: PluginTheme;
  title: string;
  subtitle?: string;
  trailing?: ReactNode;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{subtitle}</Text>
        ) : null}
      </View>
      {trailing}
    </View>
  );
}

export function RsiStatTile({
  theme,
  label,
  value,
}: {
  theme: PluginTheme;
  label: string;
  value: string | number;
}) {
  return (
    <View
      style={{
        flex: 1,
        minWidth: 110,
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
        gap: 4,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
        {String(value)}
      </Text>
    </View>
  );
}
