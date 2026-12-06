import { createContext } from 'react';

export interface MessageLinks {
  resolve: (href: string) => string | undefined;
  open: (href: string) => void;
}

export const MessageLinkContext = createContext<MessageLinks | undefined>(undefined);
