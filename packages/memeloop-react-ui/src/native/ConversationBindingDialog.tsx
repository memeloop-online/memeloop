import React, { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { Button, TextInput, useTheme } from 'react-native-paper';
import { type ConversationBindingDialogProps, getConversationBindingLabels } from '../chat/conversationBindings.js';
import { useConversationBindings } from '../chat/useConversationBindings.js';

export function NativeConversationBindingDialog(props: ConversationBindingDialogProps) {
  const labels = { ...getConversationBindingLabels(props.locale), ...props.labels };
  const model = useConversationBindings(props);
  const { colors } = useTheme();
  const [workspaceMenu, setWorkspaceMenu] = useState(false);
  const [workspaceQuery, setWorkspaceQuery] = useState('');
  useEffect(() => {
    setWorkspaceMenu(false);
    setWorkspaceQuery('');
  }, [props.open, props.conversationId, props.port]);
  const matchingWorkspaces = model.workspaces.filter(workspace => workspace.workspaceName.toLocaleLowerCase().includes(workspaceQuery.trim().toLocaleLowerCase()));
  const disabled = model.bindingsLoading || model.bindingBusy || model.bindingError || !model.workspaceId;
  const defaultDisabled = model.defaultLoading || model.defaultBusy || model.isDeviceDefault === undefined;
  const selectedWorkspace = model.workspaces.find(workspace => workspace.workspaceId === model.workspaceId);
  return (
    <Modal visible={props.open} transparent animationType='fade' onRequestClose={props.onClose}>
      <View style={{ flex: 1, justifyContent: 'center', padding: 16, backgroundColor: colors.backdrop }}>
        <View
          accessibilityRole='none'
          accessibilityLabel={labels.title}
          style={{ backgroundColor: colors.surface, borderRadius: 20, padding: 20, width: '100%', maxWidth: 600, maxHeight: '90%', alignSelf: 'center' }}
        >
          <Text accessibilityRole='header' style={{ color: colors.onSurface, fontSize: 20, fontWeight: '600', marginBottom: 8 }}>{labels.title}</Text>
          <ScrollView keyboardShouldPersistTaps='handled' automaticallyAdjustKeyboardInsets contentContainerStyle={{ gap: 12 }}>
            <Text style={{ color: colors.onSurfaceVariant, fontSize: 12, lineHeight: 18 }}>{labels.description}</Text>
            {(model.defaultLoading || model.defaultBusy) && <Text accessibilityLiveRegion='polite' style={{ color: colors.onSurfaceVariant }}>{labels.loading}</Text>}
            {model.defaultError && (
              <View>
                <Text accessibilityRole='alert' style={{ color: colors.error }}>{labels.error}</Text>
                <Button disabled={model.defaultBusy} onPress={model.retryDefault}>{labels.retry}</Button>
              </View>
            )}
            {model.isDeviceDefault && <Text style={{ color: colors.primary }}>{labels.deviceDefault}</Text>}
            <Button disabled={defaultDisabled} onPress={() => void model.setDeviceDefault()}>{model.isDeviceDefault ? labels.clearDeviceDefault : labels.setDeviceDefault}</Button>
            {(model.workspacesLoading || model.bindingsLoading || model.bindingBusy) && (
              <Text accessibilityLiveRegion='polite' style={{ color: colors.onSurfaceVariant }}>{labels.loading}</Text>
            )}
            {model.workspacesError && (
              <View>
                <Text accessibilityRole='alert' style={{ color: colors.error }}>{labels.error}</Text>
                <Button onPress={model.retryWorkspaces}>{labels.retry}</Button>
              </View>
            )}
            {model.bindingError && (
              <View>
                <Text accessibilityRole='alert' style={{ color: colors.error }}>{labels.error}</Text>
                <Button disabled={model.bindingBusy} onPress={model.retryBindings}>{labels.retry}</Button>
              </View>
            )}
            {!model.workspacesLoading && !model.workspacesError && !model.workspaces.length && <Text style={{ color: colors.onSurfaceVariant }}>{labels.noWorkspaces}</Text>}
            {!!model.workspaces.length && (
              <>
                <Button
                  mode='outlined'
                  disabled={model.workspacesLoading || model.bindingBusy}
                  onPress={() => {
                    setWorkspaceMenu(value => !value);
                  }}
                >
                  {labels.workspace + ': ' + (selectedWorkspace?.workspaceName ?? '')}
                </Button>
                {workspaceMenu && (
                  <View>
                    <TextInput
                      mode='outlined'
                      label={labels.searchWorkspaces}
                      accessibilityLabel={labels.searchWorkspaces}
                      value={workspaceQuery}
                      onChangeText={setWorkspaceQuery}
                    />
                    <ScrollView style={{ maxHeight: 160 }} nestedScrollEnabled keyboardShouldPersistTaps='handled'>
                      {!matchingWorkspaces.length && <Text style={{ color: colors.onSurfaceVariant }}>{labels.noMatchingWorkspaces}</Text>}
                      {matchingWorkspaces.map(workspace => (
                        <Pressable
                          key={workspace.workspaceId}
                          accessibilityRole='button'
                          accessibilityState={{ selected: workspace.workspaceId === model.workspaceId }}
                          onPress={() => {
                            model.selectWorkspace(workspace.workspaceId);
                            setWorkspaceMenu(false);
                            setWorkspaceQuery('');
                          }}
                          style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
                        >
                          <Text style={{ color: colors.onSurface }}>{workspace.workspaceName}</Text>
                        </Pressable>
                      ))}
                    </ScrollView>
                  </View>
                )}
                <TextInput
                  mode='outlined'
                  label={labels.search}
                  accessibilityLabel={labels.search}
                  value={model.query}
                  disabled={model.bindingBusy || !model.workspaceId}
                  onChangeText={model.setQuery}
                />
                <ScrollView nestedScrollEnabled keyboardShouldPersistTaps='handled' style={{ maxHeight: 200 }}>
                  {model.searching && <Text accessibilityLiveRegion='polite' style={{ color: colors.onSurfaceVariant }}>{labels.loading}</Text>}
                  {!model.searching && !model.bindingError && !model.results.length && <Text style={{ color: colors.onSurfaceVariant }}>{labels.noResults}</Text>}
                  {model.results.map(title => (
                    <View key={title} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <Text style={{ color: colors.onSurface, flex: 1, flexShrink: 1 }}>{title}</Text>
                      <Button disabled={disabled || model.isBound(title)} onPress={() => void model.addBinding(title)}>{model.isBound(title) ? labels.bound : labels.add}</Button>
                    </View>
                  ))}
                </ScrollView>
              </>
            )}
            <Text accessibilityRole='header' style={{ color: colors.onSurface, fontWeight: '600' }}>
              {labels.bindings}
              {selectedWorkspace ? ' · ' + selectedWorkspace.workspaceName : ''}
            </Text>
            {model.workspaceId && !model.bindingsLoading && !model.bindingError && !model.bindings.length && <Text style={{ color: colors.onSurfaceVariant }}>{labels.empty}</Text>}
            {model.bindings.map(binding => (
              <View key={JSON.stringify([binding.workspaceId, binding.tiddlerTitle])} style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.outline, gap: 4 }}>
                <Text style={{ color: colors.onSurface }}>{binding.tiddlerTitle}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                  {binding.isDefault && <Text style={{ color: colors.primary }}>{labels.tiddlerDefault}</Text>}
                  {!binding.isDefault && (
                    <Button
                      disabled={disabled}
                      onPress={() => void model.setTiddlerDefault(binding)}
                    >
                      {labels.setTiddlerDefault}
                    </Button>
                  )}
                  <Button
                    disabled={disabled}
                    onPress={() =>
                      void model.removeBinding(binding)}
                  >
                    {labels.remove}
                  </Button>
                </View>
              </View>
            ))}
          </ScrollView>
          <Button onPress={props.onClose} style={{ alignSelf: 'flex-end', marginTop: 12 }}>{labels.close}</Button>
        </View>
      </View>
    </Modal>
  );
}
