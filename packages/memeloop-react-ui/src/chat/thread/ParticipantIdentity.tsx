import { Avatar, Box, ButtonBase, Divider, Menu, MenuItem, Typography, useTheme } from '@mui/material';
import React, { useState } from 'react';
import { createParticipantIdenticon } from '../participantIdenticon.js';
import { defaultParticipantLabels } from '../participants.js';
import { type ParticipantIdentityProps, useParticipantActions } from '../useParticipantActions.js';

export function ParticipantIdentity(props: ParticipantIdentityProps) {
  const { participant, participants } = props;
  const theme = useTheme();
  const card = props.variant === 'card';
  const { busy, run, copy } = useParticipantActions(props);
  const labels = { ...defaultParticipantLabels, ...participants?.labels };
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const identicon = createParticipantIdenticon((participant.conversationId ?? props.conversationId) + ':' + participant.id, theme.palette.mode === 'dark');
  const canEdit = participant.editableAvatar !== false && Boolean(participants?.uploadAvatar || participants?.generateAvatar);
  const canOpen = Boolean(participants?.onOpen && (card || participants.canOpen?.(participant) !== false));
  const hasAvatarActions = canEdit || canOpen;
  const hasMenu = hasAvatarActions || Boolean(copy);
  // Keep the original edit-only trigger, but don't turn a context menu into a new left-click action.
  const hasPrimaryAction = canOpen || (canEdit && !participants?.onOpen);
  const contextOnly = hasMenu && !hasPrimaryAction;
  const identity = (
    <>
      <Avatar
        src={participant.avatarUrl}
        alt={participant.name}
        variant={participant.avatarUrl ? 'circular' : 'square'}
        sx={{ width: 32, height: 32, backgroundColor: 'transparent' }}
      >
        <Box
          role='img'
          aria-label={participant.name}
          data-testid='participant-identicon'
          data-identicon-seed={(participant.conversationId ?? props.conversationId) + ':' + participant.id}
          sx={{ width: 32, height: 32, display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', backgroundColor: identicon.background, padding: '3px', boxSizing: 'border-box' }}
        >
          {identicon.cells.map((filled, index) => <Box key={index} sx={{ backgroundColor: filled ? identicon.color : 'transparent' }} />)}
        </Box>
      </Avatar>
      <Typography
        component='span'
        variant={card ? 'body2' : 'caption'}
        noWrap={!card}
        sx={card ? { minWidth: 0, overflowWrap: 'anywhere', textAlign: 'start' } : { maxWidth: 96 }}
        title={participant.name}
      >
        {participant.name}
      </Typography>
    </>
  );
  return (
    <Box
      role={contextOnly ? 'group' : undefined}
      tabIndex={contextOnly ? 0 : undefined}
      aria-label={contextOnly ? participant.name : undefined}
      aria-haspopup={contextOnly ? 'menu' : undefined}
      aria-expanded={contextOnly ? Boolean(anchor) : undefined}
      onContextMenu={event => {
        if (hasMenu && !busy) {
          event.preventDefault();
          setAnchor(event.currentTarget);
        }
      }}
      onKeyDown={event => {
        const activate = contextOnly && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ');
        if (hasMenu && !busy && (activate || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
          event.preventDefault();
          setAnchor(event.currentTarget);
        }
      }}
      data-testid='message-participant'
      sx={{
        display: 'flex',
        flexDirection: card ? 'row' : 'column',
        alignItems: 'center',
        flexShrink: 0,
        gap: card ? 1 : 0.25,
        maxWidth: card ? '100%' : 96,
        minWidth: 0,
        cursor: 'default',
      }}
    >
      {hasPrimaryAction
        ? (
          <ButtonBase
            aria-label={canOpen ? labels.openProfile(participant.name) : labels.avatarActions(participant.name)}
            aria-haspopup={hasMenu ? 'menu' : undefined}
            aria-expanded={hasMenu ? Boolean(anchor) : undefined}
            disabled={busy}
            onClick={event => {
              if (canOpen) run('onOpen');
              else setAnchor(event.currentTarget);
            }}
            sx={{
              display: 'flex',
              flexDirection: card ? 'row' : 'column',
              gap: card ? 1 : 0,
              borderRadius: 1,
              minWidth: 0,
              maxWidth: '100%',
              justifyContent: card ? 'flex-start' : 'center',
            }}
          >
            {identity}
          </ButtonBase>
        )
        : (
          identity
        )}
      {hasMenu && (
        <>
          <Menu
            anchorEl={anchor}
            open={Boolean(anchor)}
            onClose={() => {
              setAnchor(null);
            }}
          >
            {canOpen && (
              <MenuItem
                disabled={busy}
                onClick={() => {
                  setAnchor(null);
                  run('onOpen');
                }}
              >
                {labels.openProfile(participant.name)}
              </MenuItem>
            )}
            {canEdit && participants?.uploadAvatar && (
              <MenuItem
                disabled={busy}
                onClick={() => {
                  setAnchor(null);
                  run('uploadAvatar');
                }}
              >
                {labels.uploadAvatar}
              </MenuItem>
            )}
            {canEdit && participants?.generateAvatar && (
              <MenuItem
                disabled={busy}
                onClick={() => {
                  setAnchor(null);
                  run('generateAvatar');
                }}
              >
                {labels.generateAvatar}
              </MenuItem>
            )}
            {copy && hasAvatarActions && <Divider />}
            {copy && ([
              ['copy-conversation-link', labels.copyConversationLink],
              ['copy-message-link', labels.copyMessageLink],
              ['copy-message', labels.copyMessage],
              ['copy-name', labels.copyName],
            ] as const).map(([action, label]) => (
              <MenuItem
                key={action}
                disabled={busy}
                onClick={() => {
                  setAnchor(null);
                  copy(action);
                }}
              >
                {label}
              </MenuItem>
            ))}
          </Menu>
        </>
      )}
    </Box>
  );
}
