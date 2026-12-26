/**
 * Terminal session types for ITerminalSessionManager.
 */

export type TerminalSessionStatus = 'running' | 'stopping' | 'exited' | 'killed' | 'failed';

export interface TerminalSessionReceipt {
  sessionId: string;
  status: 'exited' | 'killed' | 'failed';
  exitCode: number | null;
  signal?: NodeJS.Signals;
  errorCode?: string;
  startedAt: number;
  exitedAt: number;
  lastSeq: number;
  outputComplete: boolean;
  timedOut?: boolean;
  truncatedOutput: string;
}

export interface TerminalSessionSink {
  append(chunk: TerminalOutputChunk): Promise<void>;
  finish(receipt: TerminalSessionReceipt): Promise<void>;
}

export interface TerminalSessionInfo {
  sessionId: string;
  command: string;
  cwd: string;
  status: TerminalSessionStatus;
  exitCode: number | null;
  startedAt: number;
  exitedAt?: number;
  signal?: NodeJS.Signals;
  errorCode?: string;
  parentConversationId?: string;
  backgroundTaskId?: string;
  persistenceError?: string;
}

export interface TerminalOutputChunk {
  sessionId: string;
  seq: number;
  stream: 'stdout' | 'stderr';
  data: string;
  ts: number;
}

export interface TerminalInteractionPrompt {
  sessionId: string;
  promptText: string;
  /** Matched regex pattern name if configured */
  patternName?: string;
  timestamp: number;
}

export interface TerminalFollowResult {
  sessionId: string;
  status: TerminalSessionStatus;
  exitCode: number | null;
  nextSeq: number;
  done: boolean;
  chunks: TerminalOutputChunk[];
}
