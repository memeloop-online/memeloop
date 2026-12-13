import { Avatar, Box, ButtonBase, Menu, MenuItem, Typography, useTheme } from '@mui/material';
import React, { useState } from 'react';
import { createParticipantIdenticon } from '../participantIdenticon.js';
import { defaultParticipantLabels } from '../participants.js';
import { type ParticipantIdentityProps, useParticipantActions } from '../useParticipantActions.js';

export function ParticipantIdentity(props: ParticipantIdentityProps) {
  const { participant, participants } = props;
  const theme = useTheme();
  const card = props.variant === 'card';
  const { busy, run } = useParticipantActions(props);
  const labels = { ...defaultParticipantLabels, ...participants?.labels };
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const identicon = createParticipantIdenticon((participant.conversationId ?? props.conversationId) + ':' + participant.id, theme.palette.mode === 'dark');
  const canEdit = participant.editableAvatar !== false && Boolean(participants?.uploadAvatar || participants?.generateAvatar);
  const hasMenu = canEdit || Boolean(participants?.onOpen);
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
      onContextMenu={event => {
        if (hasMenu) {
          event.preventDefault();
          setAnchor(event.currentTarget);
        }
      }}
      onKeyDown={event => {
        if (hasMenu && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
          event.preventDefault();
          setAnchor(event.currentTarget);
        }
      }}
      data-testid='message-participant'
      sx={{ display: 'flex', flexDirection: card ? 'row' : 'column', alignItems: 'center', flexShrink: 0, gap: card ? 1 : 0.25, maxWidth: card ? '100%' : 96, minWidth: 0 }}
    >
      {(participants?.onOpen || hasMenu)
        ? (
          <ButtonBase
            aria-label={participants?.onOpen ? labels.openProfile(participant.name) : labels.avatarActions(participant.name)}
            aria-haspopup={hasMenu ? 'menu' : undefined}
            aria-expanded={hasMenu ? Boolean(anchor) : undefined}
            disabled={busy}
            onClick={event => {
              if (participants?.onOpen) run('onOpen');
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
            {participants?.onOpen && (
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
          </Menu>
        </>
      )}
    </Box>
  );
}
