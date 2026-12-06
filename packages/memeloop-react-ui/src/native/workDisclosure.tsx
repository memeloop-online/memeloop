import { type ConversationMessageListProjection } from 'memeloop';
import React, { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useTheme } from 'react-native-paper';
import { needsReply, type ToolEntry, type WorkNode } from '../chat/thread/workDisclosureModel.js';
import { formatToolArgumentPreview } from '../chat/toolArguments.js';
import type { NativeAgentChatLabels } from './agentChatLabels.js';

export function visibleWorkNodes(nodes: readonly WorkNode[], expanded: ReadonlySet<string>): WorkNode[] {
  return nodes.flatMap(node => node.kind === 'message' || node.kind === 'tool' || !expanded.has(node.key) ? [node] : [node, ...visibleWorkNodes(node.children, expanded)]);
}

export function workNodeTimestamp(node: WorkNode): number {
  if (node.kind === 'message') return node.row.message.timestamp;
  if (node.kind === 'tool') return node.entry.call?.row.message.timestamp ?? node.entry.results[0]?.row.message.timestamp ?? 0;
  return node.children.length ? workNodeTimestamp(node.children[0]) : 0;
}

export function NativeWorkToggle({ label, expanded, onPress }: { label: string; expanded: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole='button'
      accessibilityLabel={label}
      accessibilityState={{ expanded }}
      onPress={onPress}
      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}
    >
      <Text style={{ color: colors.primary }}>{expanded ? '▾' : '▸'} {label}</Text>
    </Pressable>
  );
}

export function NativeToolCard({ entry, labels, failureLabel, renderResult }: {
  entry: ToolEntry;
  labels: NativeAgentChatLabels;
  failureLabel: string;
  renderResult: (message: ConversationMessageListProjection) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const { colors } = useTheme();
  const open = expanded ?? entry.results.some(({ row }) => needsReply(row.message));
  const failed = entry.results.some(({ row, activity }) => activity?.isError || row.message.metadata?.isError === true);
  const input = formatToolArgumentPreview((entry.call?.activity ?? entry.results[0]?.activity)?.input);
  const title = entry.name ?? labels.toolResult;

  return (
    <View style={{ borderColor: colors.outline, borderWidth: 1, borderRadius: 8, overflow: 'hidden' }}>
      <NativeWorkToggle
        label={failed ? `${title} · ${failureLabel}` : title}
        expanded={open}
        onPress={() => {
          setExpanded(!open);
        }}
      />
      {open && (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 260 }} contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 10, gap: 8 }}>
          {input ? <Text selectable style={{ color: colors.onSurfaceVariant }}>{input}</Text> : null}
          {entry.results.map(({ row }) => <React.Fragment key={row.message.messageId}>{renderResult(row.message)}</React.Fragment>)}
        </ScrollView>
      )}
    </View>
  );
}
