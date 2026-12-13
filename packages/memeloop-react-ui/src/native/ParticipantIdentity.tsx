import React, { useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { Menu, useTheme } from 'react-native-paper';
import { createParticipantIdenticon } from '../chat/participantIdenticon.js';
import { defaultParticipantLabels } from '../chat/participants.js';
import { type ParticipantIdentityProps, useParticipantActions } from '../chat/useParticipantActions.js';

export function NativeParticipantIdentity(props: ParticipantIdentityProps) {
  const { participant, participants } = props;
  const { colors, dark } = useTheme();
  const { busy, run } = useParticipantActions(props);
  const labels = { ...defaultParticipantLabels, ...participants?.labels };
  const [expanded, setExpanded] = useState(false);
  const identicon = createParticipantIdenticon((participant.conversationId ?? props.conversationId) + ':' + participant.id, dark);
  const canEdit = participant.editableAvatar !== false && Boolean(participants?.uploadAvatar || participants?.generateAvatar);
  const hasMenu = canEdit || Boolean(participants?.onOpen);
  const identity = (
    <>
      {participant.avatarUrl
        ? <Image source={{ uri: participant.avatarUrl }} accessibilityLabel={participant.name} style={{ width: 32, height: 32, borderRadius: 16 }} />
        : (
          <View
            testID='participant-identicon'
            accessibilityLabel={participant.name}
            style={{ width: 32, height: 32, borderRadius: 0, backgroundColor: identicon.background, flexDirection: 'row', flexWrap: 'wrap', padding: 3, overflow: 'hidden' }}
          >
            {identicon.cells.map((filled, index) => <View key={index} style={{ width: '20%', height: '20%', backgroundColor: filled ? identicon.color : 'transparent' }} />)}
          </View>
        )}
      <Text numberOfLines={props.variant === 'card' ? undefined : 1} style={{ color: colors.onSurface, flexShrink: 1 }}>
        {participant.name}
      </Text>
    </>
  );
  const control = (participants?.onOpen || canEdit)
    ? (
      <Pressable
        accessibilityRole='button'
        accessibilityLabel={participants?.onOpen ? labels.openProfile(participant.name) : labels.avatarActions(participant.name)}
        accessibilityActions={hasMenu ? [{ name: 'showMenu', label: labels.avatarActions(participant.name) }] : undefined}
        onAccessibilityAction={event => {
          if (event.nativeEvent.actionName === 'showMenu') setExpanded(true);
        }}
        onLongPress={() => {
          if (hasMenu) setExpanded(true);
        }}
        disabled={busy}
        onPress={() => {
          if (participants?.onOpen) run('onOpen');
          else setExpanded(true);
        }}
        style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 1, gap: 6 }}
      >
        {identity}
      </Pressable>
    )
    : (
      identity
    );
  return (
    <View testID='message-participant' style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, gap: 6 }}>
      {hasMenu
        ? (
          <Menu
            visible={expanded}
            onDismiss={() => {
              setExpanded(false);
            }}
            anchor={control}
          >
            {participants?.onOpen && (
              <Menu.Item
                title={labels.openProfile(participant.name)}
                disabled={busy}
                onPress={() => {
                  setExpanded(false);
                  run('onOpen');
                }}
              />
            )}
            {canEdit && participants?.uploadAvatar && (
              <Menu.Item
                title={labels.uploadAvatar}
                disabled={busy}
                onPress={() => {
                  setExpanded(false);
                  run('uploadAvatar');
                }}
              />
            )}
            {canEdit && participants?.generateAvatar && (
              <Menu.Item
                title={labels.generateAvatar}
                disabled={busy}
                onPress={() => {
                  setExpanded(false);
                  run('generateAvatar');
                }}
              />
            )}
          </Menu>
        )
        : control}
    </View>
  );
}
