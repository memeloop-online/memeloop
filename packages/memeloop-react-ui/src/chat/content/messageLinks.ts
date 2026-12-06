export interface MessageLinks {
  resolve: (href: string) => string | undefined;
  open: (href: string) => void;
}
