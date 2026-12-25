import { useEffect, useRef } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, IconButton, Text, TextInput, useTheme } from 'react-native-paper';
import { promptEditorSource, type PromptTreeEditorProps, usePromptBranch } from '../agent/promptTreeEditing.js';

function Branch({ editor, parent }: { editor: PromptTreeEditorProps; parent: number[] }) {
  const { colors } = useTheme();
  const { disabled, formFieldsToScrollTo, onFieldReveal } = editor;
  const { nodes, labels, selected, target, expanded, toggle, edit, canNest } = usePromptBranch(editor, parent);
  const revealed = useRef<string | undefined>(undefined);
  const visible = target && selected !== undefined && expanded.has(nodes[selected].id);
  useEffect(() => {
    if (!formFieldsToScrollTo || !target) {
      revealed.current = undefined;
      return;
    }
    const key = JSON.stringify(formFieldsToScrollTo);
    if (!visible || revealed.current === key) return;
    revealed.current = key;
    onFieldReveal?.(formFieldsToScrollTo);
  }, [formFieldsToScrollTo, onFieldReveal, target, visible]);

  return (
    <View style={{ gap: 8 }}>
      {nodes.map((node, index) => {
        const open = expanded.has(node.id);
        const name = node.caption || node.text?.slice(0, 48) || node.id;
        return (
          <Card key={node.id} mode='outlined' style={target && selected === index ? { borderColor: colors.primary } : undefined}>
            <View style={{ padding: 8, gap: 4 }}>
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={name}
                accessibilityState={{ expanded: open }}
                onPress={() => {
                  toggle(node.id);
                }}
                style={{ paddingVertical: 10 }}
              >
                <Text variant='titleSmall' style={{ color: node.enabled === false ? colors.onSurfaceVariant : colors.onSurface }}>
                  {open ? '▾ ' : '▸ '}
                  {name}
                </Text>
              </Pressable>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                <IconButton
                  icon={node.enabled === false ? 'toggle-switch-off-outline' : 'toggle-switch'}
                  accessibilityLabel={node.enabled === false ? labels.enable : labels.disable}
                  disabled={disabled}
                  onPress={() => {
                    edit({ type: 'toggle', index });
                  }}
                />
                <IconButton
                  icon='arrow-up'
                  accessibilityLabel={labels.moveUp}
                  disabled={disabled || index === 0}
                  onPress={() => {
                    edit({ type: 'moveUp', index });
                  }}
                />
                <IconButton
                  icon='arrow-down'
                  accessibilityLabel={labels.moveDown}
                  disabled={disabled || index === nodes.length - 1}
                  onPress={() => {
                    edit({ type: 'moveDown', index });
                  }}
                />
                <IconButton
                  icon='playlist-plus'
                  accessibilityLabel={labels.insertAfter}
                  disabled={disabled}
                  onPress={() => {
                    edit({ type: 'insert', index: index + 1 });
                  }}
                />
                <IconButton
                  icon='delete-outline'
                  accessibilityLabel={labels.remove}
                  disabled={disabled}
                  onPress={() => {
                    edit({ type: 'remove', index });
                  }}
                />
              </View>
              {open && (
                <>
                  <TextInput
                    label={labels.caption}
                    accessibilityLabel={labels.caption}
                    value={node.caption ?? ''}
                    disabled={disabled}
                    onChangeText={caption => {
                      edit({ type: 'update', index, fields: { caption } });
                    }}
                  />
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
                    {([undefined, 'system', 'user', 'assistant', 'tool'] as const).map(role => (
                      <Button
                        key={role ?? 'inline'}
                        mode={role === node.role ? 'contained' : 'outlined'}
                        disabled={disabled}
                        onPress={() => {
                          edit({ type: 'update', index, fields: { role } });
                        }}
                      >
                        {role ? labels.role(role) : labels.inline}
                      </Button>
                    ))}
                  </View>
                  <TextInput
                    label={labels.text}
                    accessibilityLabel={labels.text}
                    multiline
                    value={node.text ?? ''}
                    disabled={disabled}
                    onChangeText={text => {
                      edit({ type: 'update', index, fields: { text } });
                    }}
                  />
                  {canNest && <Branch editor={editor} parent={[...parent, index]} />}
                </>
              )}
            </View>
          </Card>
        );
      })}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        <Button
          disabled={disabled}
          onPress={() => {
            edit({ type: 'insert', index: nodes.length });
          }}
        >
          {labels.addPrompt}
        </Button>
        <Button
          disabled={disabled || !canNest}
          onPress={() => {
            edit({ type: 'insert', index: nodes.length, group: true });
          }}
        >
          {labels.addGroup}
        </Button>
      </View>
    </View>
  );
}

export function NativePromptTreeEditor(props: PromptTreeEditorProps) {
  return <Branch key={props.slot} editor={{ ...props, ...promptEditorSource(props) }} parent={[]} />;
}
