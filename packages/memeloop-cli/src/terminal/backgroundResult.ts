import type { BackgroundResult, BackgroundTaskRecord, FullAgentStorage } from 'memeloop';

import { readTerminalSessionReceipt } from './sessionStorage.js';
import type { TerminalSessionReceipt } from './types.js';

/** The same bounded result is used at completion and when replaying a durable receipt. */
export function terminalReceiptToBackgroundResult(receipt: TerminalSessionReceipt): BackgroundResult {
  const { sessionId, status, exitCode, errorCode, timedOut, truncatedOutput } = receipt;
  const output = truncatedOutput.length > 1800 ? `[... truncated ...]\n${truncatedOutput.slice(-1800)}` : truncatedOutput;
  const outcome = errorCode ?? (timedOut ? 'timed out' : status);
  const incomplete = receipt.outputComplete ? '' : '\n[output incomplete]';
  return {
    ok: status === 'exited' && exitCode === 0 && receipt.outputComplete && !timedOut && !errorCode && !receipt.signal,
    summary: `[terminal.start] ${outcome}\nexitCode: ${exitCode ?? 'null'}${incomplete}\n---\n${output}`,
    exitCode,
    detailRef: `terminal:${sessionId}`,
  };
}

/** Only the currently bound resource is evidence. Restart policy belongs to the host. */
export function createTerminalReceiptReader(storage: FullAgentStorage) {
  return async (task: Readonly<Pick<BackgroundTaskRecord, 'kind' | 'resourceId'>>): Promise<BackgroundResult | undefined> => {
    if (task.kind !== 'terminal' || !task.resourceId?.trim()) return;
    const receipt = await readTerminalSessionReceipt(storage, task.resourceId);
    return receipt ? terminalReceiptToBackgroundResult(receipt) : undefined;
  };
}
