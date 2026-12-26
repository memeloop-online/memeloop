import React, { useEffect, useState } from 'react';
import { AppState, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { Button, IconButton, TextInput, useTheme } from 'react-native-paper';
import { type BackgroundTaskViewerProps, taskFilters } from '../agent/backgroundTaskView.js';
import { useBackgroundTasks } from '../agent/useBackgroundTasks.js';

export function NativeBackgroundTaskDialog({ onClose, topInset = 0, bottomInset = 0, ...props }: BackgroundTaskViewerProps & {
  onClose: () => void;
  topInset?: number;
  bottomInset?: number;
}) {
  const { colors } = useTheme();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const view = useBackgroundTasks(props, foreground);
  const { labels, busy, selected, select, refresh } = view;
  const back = selected
    ? () => {
      select();
    }
    : onClose;
  const text = { color: colors.onSurface };
  const secondary = { color: colors.onSurfaceVariant };
  const row = { flexDirection: 'row', flexWrap: 'wrap', gap: 4 } as const;
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      setForeground(state === 'active');
    });
    return () => {
      subscription.remove();
    };
  }, []);

  return (
    <Modal visible animationType='slide' onRequestClose={back}>
      <View style={{ flex: 1, paddingTop: topInset, backgroundColor: colors.surface }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 4 }}>
          <IconButton icon='arrow-left' accessibilityLabel={labels.back} onPress={back} />
          <Text accessibilityRole='header' style={{ ...text, flex: 1, fontSize: 19, fontWeight: '600' }}>{labels.title}</Text>
          <IconButton icon='refresh' accessibilityLabel={labels.refresh} disabled={busy} onPress={() => void refresh()} />
        </View>
        <ScrollView
          key={selected ? 'detail' : view.pageIndex}
          keyboardShouldPersistTaps='handled'
          automaticallyAdjustKeyboardInsets
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 16, paddingBottom: 16 + bottomInset, gap: 12 }}
        >
          {view.source && <Text style={secondary}>{view.source}</Text>}
          {view.synced && <Text style={secondary}>{view.synced}</Text>}
          {busy && <Text accessibilityLiveRegion='polite' style={secondary}>{labels.loading}</Text>}
          {view.error && <Text accessibilityRole='alert' style={{ color: colors.error }}>{view.error}</Text>}
          {selected
            ? (
              <>
                <Text selectable style={{ ...text, fontSize: 18, fontWeight: '600' }}>{selected.title}</Text>
                <Text accessibilityLiveRegion='polite' style={selected.warning ? { color: colors.error } : secondary}>
                  {selected.kind} · {selected.status}
                </Text>
                {selected.details.map((detail, index) => <Text key={index} selectable style={text}>{detail}</Text>)}
                {view.openChild && <Button mode='outlined' onPress={() => void view.openChild?.(onClose)}>{labels.openChild}</Button>}
                {view.confirming && (
                  <>
                    <Text accessibilityRole='alert' style={{ color: colors.error }}>{selected.confirmation}</Text>
                    <Button onPress={view.keep}>{labels.keep}</Button>
                  </>
                )}
                {view.canCancel && (
                  <Button mode={view.confirming ? 'contained' : 'outlined'} onPress={() => void view.cancel()}>
                    {view.confirming ? labels.confirm : selected.cancelLabel}
                  </Button>
                )}
              </>
            )
            : (
              <>
                <TextInput label={labels.search} accessibilityLabel={labels.search} mode='outlined' value={view.query} onChangeText={view.setQuery} />
                <View style={row}>
                  {taskFilters.map(filter => (
                    <Pressable
                      key={filter}
                      accessibilityRole='button'
                      accessibilityState={{ selected: view.filter === filter }}
                      style={{
                        minHeight: 44,
                        justifyContent: 'center',
                        paddingHorizontal: 12,
                        borderRadius: 22,
                        backgroundColor: view.filter === filter ? colors.primary : colors.surfaceVariant,
                      }}
                      onPress={() => {
                        view.setFilter(filter);
                      }}
                    >
                      <Text style={view.filter === filter ? { color: colors.onPrimary } : secondary}>{labels.filter[filter]}</Text>
                    </Pressable>
                  ))}
                </View>
                {view.empty && <Text style={secondary}>{view.empty}</Text>}
                {view.items.map(item => (
                  <Pressable
                    key={item.task.taskId}
                    accessibilityRole='button'
                    style={{ minHeight: 44, paddingVertical: 10, gap: 6, borderBottomWidth: 1, borderColor: colors.outline }}
                    onPress={() => {
                      select(item.task.taskId);
                    }}
                  >
                    <Text numberOfLines={2} style={{ ...text, fontSize: 16 }}>{item.title}</Text>
                    <Text style={item.warning ? { color: colors.error } : secondary}>{item.kind} · {item.status}</Text>
                  </Pressable>
                ))}
                <View style={row}>
                  {view.previous && <Button disabled={busy} onPress={() => void view.previous?.()}>{labels.previous}</Button>}
                  {view.next && <Button disabled={busy} onPress={() => void view.next?.()}>{labels.next}</Button>}
                </View>
              </>
            )}
        </ScrollView>
      </View>
    </Modal>
  );
}
