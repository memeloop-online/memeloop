import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useTheme } from 'react-native-paper';
import type { MemeLoopMessageDetailLoader, MemeLoopMessageDetailRequest } from '../chat/messageDetail.js';
import { formatToolArgumentPreview, formatToolResultDetail } from '../chat/toolArguments.js';
import { useMessageDetail } from '../chat/useMessageDetail.js';
import type { NativeAgentChatLabels } from './agentChatLabels.js';

/** Expanded-card input and result sections share the same bounded reader as Web. */
export function NativeToolDetail({ message, toolInput, load, labels, errorLabel, preview }: {
  message: ConversationMessageListProjection;
  toolInput?: MemeLoopMessageDetailRequest['toolInput'];
  load: MemeLoopMessageDetailLoader;
  labels: NativeAgentChatLabels;
  errorLabel: string;
  preview?: React.ReactNode;
}) {
  const { colors } = useTheme();
  const { detail, loading, error, loadPage } = useMessageDetail({ message, load, toolInput, toolResult: !toolInput, autoLoad: true });
  const text = detail?.pages.join('') ?? '';
  return (
    <View>
      <ScrollView nestedScrollEnabled style={{ maxHeight: 180 }}>
        {detail
          ? (
            <Text selectable style={{ color: colors.onSurface, fontFamily: 'monospace', fontSize: 12 }}>
              {toolInput ? formatToolArgumentPreview(text) || labels.noDetails : formatToolResultDetail(text) || labels.noDetails}
            </Text>
          )
          : preview}
      </ScrollView>
      {loading && <Text style={{ color: colors.onSurfaceVariant }}>{labels.loadDetails}…</Text>}
      {error && <Text accessibilityRole='alert' style={{ color: colors.error }}>{errorLabel}</Text>}
      {(error || detail?.nextCursor) && (
        <Pressable
          accessibilityRole='button'
          disabled={loading}
          onPress={() => void loadPage(detail?.nextCursor)}
          style={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Text style={{ color: colors.primary }}>{detail?.nextCursor ? labels.loadMoreDetails ?? 'Load more details' : labels.reloadDetails}</Text>
        </Pressable>
      )}
      {detail?.terminalTruncated && <Text style={{ color: colors.onSurfaceVariant }}>{labels.detailTruncated}</Text>}
    </View>
  );
}
