import { type ConversationMessageListProjection } from 'memeloop';
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useTheme } from 'react-native-paper';
import { getDisplayTruncation } from '../chat/displayBounds.js';
import type { MemeLoopMessageDetailLoader } from '../chat/messageDetail.js';
import type { MemeLoopParticipants } from '../chat/participants.js';
import { type ToolHistory, useToolHistory } from '../chat/thread/toolHistory.js';
import { defaultToolWorkLabels, toolCardTitle, type ToolWorkLabels } from '../chat/thread/toolWorkLabels.js';
import { useToolConversationParticipant } from '../chat/thread/useToolConversationParticipant.js';
import type { ToolConversationReference } from '../chat/thread/workDisclosureModel.js';
import { toolContainsMessage, toolConversationReferences, type ToolEntry, type ToolWorkNavigation, type WorkNode } from '../chat/thread/workDisclosureModel.js';
import { formatToolArgumentPreview } from '../chat/toolArguments.js';
import type { NativeAgentChatLabels } from './agentChatLabels.js';
import { NativeToolDetail } from './NativeToolDetail.js';
import { NativeParticipantIdentity } from './ParticipantIdentity.js';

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
      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, borderStartWidth: expanded ? 2 : 0, borderColor: colors.outline }}
    >
      <Text style={{ color: colors.primary }}>{expanded ? '▾' : '▸'} {label}</Text>
    </Pressable>
  );
}

export function hasNativePresentation(message: ConversationMessageListProjection) {
  return message.metadata?.originalRole !== 'error' && message.presentations?.some(item => !item.truncated && item.payload !== undefined) === true;
}

export function hasNativeToolResult(entry: ToolEntry): boolean {
  return entry.results.some(({ row }) => hasNativePresentation(row.message)) || entry.children?.some(hasNativeToolResult) === true;
}

export function NativeToolCard(
  { entry, labels, failureLabel, renderResult, renderPresentation, onOpenToolConversation, revealMessageId, history, participants, loadMessageDetail }: ToolWorkNavigation & {
    entry: ToolEntry;
    history?: ToolHistory;
    loadMessageDetail?: MemeLoopMessageDetailLoader;
    participants?: MemeLoopParticipants;
    revealMessageId?: string;
    labels: NativeAgentChatLabels;
    failureLabel: string;
    renderResult: (message: ConversationMessageListProjection) => React.ReactNode;
    renderPresentation?: (message: ConversationMessageListProjection) => React.ReactNode;
  },
) {
  const [open, setExpanded] = useState(false);
  const { colors } = useTheme();
  const revealRequested = revealMessageId !== undefined && toolContainsMessage(entry, revealMessageId);
  useEffect(() => {
    if (revealRequested) setExpanded(true);
  }, [revealMessageId, revealRequested]);
  const failed = entry.results.some(({ row, activity }) => activity?.isError || row.message.metadata?.isError === true);
  const activity = entry.call?.activity ?? entry.results[0]?.activity;
  const inputMessage = entry.call?.row.message ?? entry.results[0]?.row.message;
  const input = open && formatToolArgumentPreview((entry.call?.activity ?? entry.results[0]?.activity)?.input);
  const workLabels = { ...defaultToolWorkLabels, ...labels };
  const title = toolCardTitle(entry, workLabels, labels.toolResult);
  const count = entry.children?.length;
  const summary = count ? title + ' · ' + (history?.hasMoreBefore || history?.hasMoreAfter ? workLabels.loadedToolCalls(count) : workLabels.directToolCalls(count)) : title;
  const children = (inline: boolean) =>
    entry.children?.map(child =>
      (!!renderPresentation && hasNativeToolResult(child)) === inline && (
        <View key={child.key} style={{ paddingLeft: 12 }}>
          <NativeToolCard
            entry={child}
            loadMessageDetail={loadMessageDetail}
            history={history}
            participants={participants}
            labels={labels}
            failureLabel={failureLabel}
            renderResult={renderResult}
            renderPresentation={renderPresentation}
            onOpenToolConversation={onOpenToolConversation}
            revealMessageId={revealMessageId}
          />
        </View>
      )
    );

  return (
    <View style={{ borderColor: colors.outline, borderWidth: 1, borderRadius: 8, overflow: 'hidden' }}>
      <NativeWorkToggle
        label={failed ? `${summary} · ${failureLabel}` : summary}
        expanded={open}
        onPress={() => {
          setExpanded(!open);
        }}
      />
      {open && (
        <NativeToolHistoryControls history={entry.unloadedCallId || entry.children?.length ? history : undefined} labels={workLabels}>
          {(input || activity?.inputTruncated) && (
            <View accessibilityLabel={labels.toolInput} style={{ gap: 4 }}>
              {activity?.inputTruncated && inputMessage && loadMessageDetail
                ? (
                  <NativeToolDetail
                    key={`${inputMessage.messageId}:${activity.callId ?? entry.call?.index ?? 0}`}
                    message={inputMessage}
                    toolInput={{ name: activity.name, callId: activity.callId, index: entry.call?.index ?? 0 }}
                    load={loadMessageDetail}
                    labels={labels}
                    errorLabel={failureLabel}
                    preview={<Text selectable style={{ color: colors.onSurface }}>{input}</Text>}
                  />
                )
                : <Text selectable style={{ color: colors.onSurface, fontFamily: 'monospace', fontSize: 12 }}>{input}</Text>}
            </View>
          )}
          {toolConversationReferences(entry).map(reference => (
            <NativeToolConversationIdentity key={JSON.stringify(reference)} reference={reference} participants={participants} onOpenToolConversation={onOpenToolConversation} />
          ))}
          {children(false)}
          {entry.results.map(({ row }, index) => (
            <View key={`${row.message.messageId}:${index}`} style={{ gap: 4 }}>
              <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>{labels.toolResult}</Text>
              {loadMessageDetail && getDisplayTruncation(row.message)?.contentTruncated && (row.message.detailRef || getDisplayTruncation(row.message)?.capability === 'detail')
                ? <NativeToolDetail message={row.message} load={loadMessageDetail} labels={labels} errorLabel={failureLabel} preview={renderResult(row.message)} />
                : renderResult(row.message)}
            </View>
          ))}
        </NativeToolHistoryControls>
      )}
      {renderPresentation && children(true)}
      {renderPresentation &&
        entry.results.map(({ row }, index) => hasNativePresentation(row.message) && <View key={`${row.message.messageId}:${index}`}>{renderPresentation(row.message)}</View>)}
    </View>
  );
}

function NativeToolHistoryControls({ history, labels, children }: { history?: ToolHistory; labels: ToolWorkLabels; children: React.ReactNode }) {
  const { run, error, busy } = useToolHistory(history);
  const { colors } = useTheme();
  const gesture = useRef(false);
  const previousOffset = useRef(0);
  return (
    <ScrollView
      testID='native-tool-history-window'
      accessibilityState={{ busy }}
      nestedScrollEnabled
      style={{ maxHeight: 260 }}
      contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 10, gap: 8 }}
      maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
      onScrollBeginDrag={() => {
        gesture.current = true;
      }}
      onScroll={event => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        const previous = previousOffset.current;
        previousOffset.current = contentOffset.y;
        if (!gesture.current || contentOffset.y === previous) return;
        const direction = contentOffset.y < previous ? 'before' : 'after';
        if (
          direction === 'before'
            ? contentOffset.y < 80 && history?.hasMoreBefore
            : contentSize.height - layoutMeasurement.height - contentOffset.y < 80 && history?.hasMoreAfter
        ) {
          gesture.current = false;
          run(direction);
        }
      }}
    >
      {history && <Text style={{ color: colors.onSurfaceVariant }}>{labels.toolHistoryWindow}</Text>}
      {error && <Text accessibilityRole='alert' style={{ color: colors.error }}>{labels.toolHistoryFailed}</Text>}
      {children}
    </ScrollView>
  );
}

function NativeToolConversationIdentity(
  { reference, participants, onOpenToolConversation }: ToolWorkNavigation & { reference: ToolConversationReference; participants?: MemeLoopParticipants },
) {
  const identity = useToolConversationParticipant(reference, participants, onOpenToolConversation);
  return <NativeParticipantIdentity variant='card' {...identity} conversationId={reference.conversationId} />;
}
