import { ThreadPrimitive, useAuiState } from '@assistant-ui/react';
import { Box, styled } from '@mui/material';
import type { ConversationMessageListProjection } from 'memeloop';
import React from 'react';

import { useMemeLoopChatContext } from '../runtime/MemeLoopChatContext.js';
import type { MemeLoopMessageProps } from '../types.js';
import type { MemeLoopMessageLabels } from './MemeLoopMessage.js';
import { hasInlineToolResult, ToolCallCard } from './ToolCallCard.js';
import { defaultToolWorkLabels } from './toolWorkLabels.js';
import { buildWorkDisclosure, type ToolWorkNavigation, workGroupLabel, type WorkNode } from './workDisclosureModel.js';

const StyledDetails = styled('details')(({ theme }) => ({
  minWidth: 0,
  '&[open]': { borderInlineStart: `2px solid ${theme.palette.divider}`, paddingInlineStart: theme.spacing(1.5) },
  '& > summary': {
    cursor: 'pointer',
    color: theme.palette.text.secondary,
    paddingBlock: 8,
    minHeight: 36,
    overflowWrap: 'anywhere',
    '&:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
  },
  '&[open] > summary': { marginBottom: 4 },
}));

const MessageRendererContext = React.createContext<React.ReactNode>(null);
function ResidentMessage() {
  return React.useContext(MessageRendererContext);
}
const messageComponents = { Message: ResidentMessage };

export function WorkDisclosureMessages({ children, labels, activeDetailMessageId, ...toolProps }:
  & {
    children: React.ReactNode;
    labels?: Partial<MemeLoopMessageLabels>;
    activeDetailMessageId?: string;
  }
  & ToolWorkNavigation
  & Pick<MemeLoopMessageProps, 'loadMessageDetail' | 'toolResultRenderers' | 'onOperationError' | 'onObserverError' | 'onActivateDetailDisplay'>)
{
  const { adapter, isSubmitting } = useMemeLoopChatContext();
  const messages = useAuiState(state => state.thread.messages);
  const isRunning = adapter.isRunning || isSubmitting === true;
  const hasMoreAfter = adapter.hasMoreAfter === true || adapter.isAtLiveTail === false;
  const nodes = React.useMemo(() => {
    const rows = messages.flatMap((message, index) => {
      const projected = message.metadata?.custom?.memeloop as ConversationMessageListProjection | undefined;
      return projected ? [{ message: projected, index }] : [];
    });
    return buildWorkDisclosure(rows, {
      isRunning,
      hasMoreBefore: adapter.hasMoreBefore,
      hasMoreAfter,
      inlineTool: entry => hasInlineToolResult(entry, toolProps.toolResultRenderers),
    });
  }, [messages, isRunning, adapter.hasMoreBefore, hasMoreAfter, toolProps.toolResultRenderers]);
  const renderNode = (node: WorkNode): React.ReactNode =>
    node.kind === 'message'
      ? <ThreadPrimitive.MessageByIndex key={node.key} index={node.row.index} components={messageComponents} />
      : node.kind === 'tool'
      ? (
        <ToolCallCard
          key={node.key}
          entry={node.entry}
          history={adapter}
          participants={adapter.participants}
          labels={labels}
          activeDetailMessageId={activeDetailMessageId}
          isRunning={adapter.isRunning}
          {...toolProps}
          onOpenToolConversation={toolProps.onOpenToolConversation ?? adapter.onOpenToolConversation}
        />
      )
      : <LazyWorkGroup key={node.key} node={node} labels={labels} renderNode={renderNode} />;
  return <MessageRendererContext.Provider key={adapter.conversationId} value={children}>{nodes.map(renderNode)}</MessageRendererContext.Provider>;
}

/** Collapsed work must not mount messages, attachment hydration or detail readers. */
function LazyWorkGroup({ node, labels, renderNode }: {
  node: Extract<WorkNode, { kind: 'tools' | 'work' }>;
  labels?: Partial<MemeLoopMessageLabels>;
  renderNode: (node: WorkNode) => React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <StyledDetails
      data-testid={node.kind === 'work' ? 'work-disclosure' : 'tool-group-disclosure'}
      data-memeloop-history-anchor={node.key}
      open={open}
    >
      <summary
        aria-expanded={open}
        onClick={event => {
          event.preventDefault();
          setOpen(current => !current);
        }}
      >
        {workGroupLabel(
          node,
          labels?.toolSteps ?? (count => `${count} tool calls`),
          labels?.workSteps ?? (count => `Worked ${count} steps`),
          labels?.loadedToolCalls ?? defaultToolWorkLabels.loadedToolCalls,
        )}
      </summary>
      {open && <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>{node.children.map(renderNode)}</Box>}
    </StyledDetails>
  );
}
