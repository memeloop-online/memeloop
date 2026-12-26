/** Optional peer modules: resolved by React Native hosts, stubbed for package dts builds. */
declare module 'react-native' {
  import type { ComponentType, ReactNode } from 'react';

  export const I18nManager: { isRTL: boolean };
  export const Platform: { OS: string };
  export const AppState: {
    currentState: string | null;
    addEventListener: (event: 'change', handler: (state: string) => void) => { remove: () => void };
  };
  export const BackHandler: { addEventListener: (event: 'hardwareBackPress', handler: () => boolean) => { remove: () => void } };
  export const Image: ComponentType<{ accessibilityLabel?: string; resizeMode?: string; source: { uri: string }; style?: unknown }>;
  export function useWindowDimensions(): { width: number; height: number; scale: number; fontScale: number };
  export const View: ComponentType<
    {
      testID?: string;
      onPointerEnter?: (event: { nativeEvent: { pointerType: string } }) => void;
      onPointerLeave?: (event: { nativeEvent: { pointerType: string } }) => void;
      onFocus?: () => void;
      pointerEvents?: 'auto' | 'none';
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      style?: unknown;
      children?: ReactNode;
    }
  >;
  export const Text: ComponentType<
    {
      testID?: string;
      accessibilityLiveRegion?: 'none' | 'polite' | 'assertive';
      selectable?: boolean;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      numberOfLines?: number;
      style?: unknown;
      children?: ReactNode;
    }
  >;
  export const Pressable: ComponentType<
    {
      testID?: string;
      accessibilityHint?: string;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityState?: { disabled?: boolean; selected?: boolean; expanded?: boolean };
      disabled?: boolean;
      onPress?: () => void;
      onLongPress?: () => void;
      accessibilityActions?: readonly { name: string; label?: string }[];
      onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
      onHoverIn?: () => void;
      onHoverOut?: () => void;
      onFocus?: () => void;
      style?: unknown;
      children?: ReactNode;
    }
  >;
  export interface NativeScrollEvent {
    nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } };
  }
  export const ScrollView: ComponentType<{
    testID?: string;
    accessibilityState?: { busy?: boolean };
    onScroll?: (event: NativeScrollEvent) => void;
    onScrollBeginDrag?: () => void;
    maintainVisibleContentPosition?: { minIndexForVisible: number };
    contentContainerStyle?: unknown;
    style?: unknown;
    children?: ReactNode;
    keyboardShouldPersistTaps?: 'always' | 'never' | 'handled';
    automaticallyAdjustKeyboardInsets?: boolean;
    nestedScrollEnabled?: boolean;
  }>;
  export const TextInput: ComponentType<{
    autoFocus?: boolean;
    editable?: boolean;
    onKeyPress?: (event: { nativeEvent: { key: string } }) => void;
    accessibilityLabel?: string;
    keyboardType?: string;
    multiline?: boolean;
    onChangeText?: (text: string) => void;
    placeholder?: string;
    placeholderTextColor?: string;
    style?: unknown;
    value?: string;
  }>;
  export const Modal: ComponentType<{
    animationType?: string;
    children?: ReactNode;
    onRequestClose?: () => void;
    transparent?: boolean;
    visible?: boolean;
  }>;
  export const FlatList: <ItemT>(props: {
    onScroll?: (event: NativeScrollEvent) => void;
    onScrollBeginDrag?: () => void;
    onStartReached?: () => void;
    onEndReached?: () => void;
    maintainVisibleContentPosition?: { minIndexForVisible: number };
    data: readonly ItemT[];
    keyExtractor?: (item: ItemT, index: number) => string;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    renderItem: (info: { item: ItemT; index: number }) => ReactNode;
    style?: unknown;
  }) => ReactNode;
  export const StyleSheet: {
    create<T extends Record<string, unknown>>(styles: T): T;
  };
}

declare module 'react-native-gifted-chat' {
  import type { ReactNode } from 'react';

  export interface IMessage {
    _id: string;
    text: string;
    createdAt: number | Date;
    user: User;
    image?: string;
  }

  export interface User {
    _id: string;
    name?: string;
    avatar?: string | number;
  }

  export interface GiftedChatProps<TMessage extends IMessage = IMessage> {
    alwaysShowSend?: boolean;
    messageContainerRef?: {
      current: {
        scrollToIndex: (options: { animated?: boolean; index: number; viewPosition?: number }) => void;
        scrollToOffset: (options: { animated?: boolean; offset: number }) => void;
      } | null;
    };
    messages: TMessage[];
    text?: string;
    onInputTextChanged?: (text: string) => void;
    onSend?: (messages: TMessage[]) => void;
    user?: User;
    placeholder?: string;
    placeholderTextColor?: string;
    textInputStyle?: unknown;
    isTyping?: boolean;
    onLongPress?: (context: unknown, message: TMessage) => void;
    onDelete?: (message: TMessage) => void;
    inverted?: boolean;
    renderMessage?: (props: Record<string, unknown>) => ReactNode;
    renderMessageText?: (props: { currentMessage?: TMessage }) => ReactNode;
    renderBubble?: (props: { currentMessage?: TMessage }) => ReactNode;
    extraData?: object;
    shouldUpdateMessage?: (previous: { extraData?: object }, next: { extraData?: object }) => boolean;
    renderCustomView?: (props: { currentMessage?: TMessage }) => ReactNode;
    renderActions?: (props: Record<string, unknown>) => ReactNode;
    renderSend?: (props: SendProps<TMessage>) => ReactNode;
    renderInputToolbar?: (props: Record<string, unknown>) => ReactNode;
    renderAccessory?: (props: Record<string, unknown>) => ReactNode;
    loadEarlier?: boolean;
    isLoadingEarlier?: boolean;
    loadEarlierLabel?: string;
    renderLoadEarlier?: () => ReactNode;
    onLoadEarlier?: () => void;
    textInputProps?: { editable?: boolean; style?: unknown; onSubmitEditing?: () => void };
    renderAvatar?: null;
    handleOnScroll?: (event: import('react-native').NativeScrollEvent['nativeEvent']) => void;
    listViewProps?: {
      onEndReached?: () => void;
      onStartReached?: () => void;
      onScrollBeginDrag?: () => void;
      onScroll?: (event: import('react-native').NativeScrollEvent) => void;
      onStartReachedThreshold?: number;
      onEndReachedThreshold?: number;
      maintainVisibleContentPosition?: { minIndexForVisible: number };
      onViewableItemsChanged?: (input: { viewableItems?: readonly { isViewable?: boolean; item?: TMessage }[] }) => void;
      viewabilityConfig?: { itemVisiblePercentThreshold?: number };
      onLayout?: () => void;
      onContentSizeChange?: () => void;
      onScrollToIndexFailed?: (info: { averageItemLength: number; highestMeasuredFrameIndex: number; index: number }) => void;
    };
  }

  export function GiftedChat<TMessage extends IMessage = IMessage>(
    props: GiftedChatProps<TMessage>,
  ): ReactNode;
  export function Bubble(props: { currentMessage?: IMessage; wrapperStyle?: unknown; timeTextStyle?: unknown; onPress?: () => void; onLongPress?: () => void }): ReactNode;
  export function InputToolbar(props: Record<string, unknown>): ReactNode;
  export interface SendProps<TMessage extends IMessage = IMessage> {
    text?: string;
    label?: string;
    disabled?: boolean;
    alwaysShowSend?: boolean;
    textStyle?: unknown;
    sendButtonProps?: { accessibilityLabel?: string };
    onSend?: (messages: Partial<TMessage> | Partial<TMessage>[], shouldResetInputToolbar: boolean) => void;
  }
  export function Send<TMessage extends IMessage = IMessage>(props: SendProps<TMessage>): ReactNode;
}

declare module 'react-native-paper' {
  import type { ComponentType, ReactNode } from 'react';

  export interface MD3Colors {
    backdrop: string;
    error: string;
    inverseOnSurface: string;
    inverseSurface: string;
    onPrimary: string;
    onPrimaryContainer: string;
    onSurface: string;
    onSurfaceVariant: string;
    outline: string;
    primary: string;
    primaryContainer: string;
    surface: string;
    surfaceVariant: string;
  }

  export function useTheme(): { colors: MD3Colors; dark?: boolean };

  export const Menu: ComponentType<{ visible: boolean; onDismiss: () => void; anchor: ReactNode; children?: ReactNode }> & {
    Item: ComponentType<{ title: string; disabled?: boolean; leadingIcon?: string; onPress?: () => void }>;
  };
  export const ActivityIndicator: ComponentType<Record<string, never>>;
  export const Button: ComponentType<{
    children?: ReactNode;
    disabled?: boolean;
    mode?: string;
    icon?: string;
    contentStyle?: unknown;
    style?: unknown;
    onPress?: () => void;
  }>;
  export const Card:
    & ComponentType<{
      children?: ReactNode;
      mode?: string;
      style?: unknown;
    }>
    & {
      Content: ComponentType<{ children?: ReactNode }>;
    };
  export const IconButton: ComponentType<{
    accessibilityLabel?: string;
    icon: string;
    disabled?: boolean;
    onPress?: () => void;
  }>;
  export const Text: ComponentType<{
    children?: ReactNode;
    style?: unknown;
    variant?: string;
  }>;
  export const TextInput: ComponentType<{
    autoFocus?: boolean;
    contentStyle?: unknown;
    disabled?: boolean;
    accessibilityLabel?: string;
    label?: string;
    keyboardType?: 'numeric' | 'decimal-pad' | 'default';
    mode?: string;
    multiline?: boolean;
    onChangeText?: (text: string) => void;
    onKeyPress?: (event: { nativeEvent: { key: string } }) => void;
    placeholder?: string;
    style?: unknown;
    value?: string;
  }>;
}
