import type { WorkflowSendMode } from 'memeloop';
import type { MemeLoopChatAdapter } from '../coreTypes.js';

/** Keep workflow IDs opaque. Only the execution host decides how to deliver a draft. */
export function composerSendModes(
  { sendModes = [], defaultSendMode, isRunning }: Pick<MemeLoopChatAdapter, 'sendModes' | 'defaultSendMode' | 'isRunning'>,
  sendLabel: string,
): { modes: readonly WorkflowSendMode[]; primary?: WorkflowSendMode } {
  const preferred = sendModes.find(mode => mode.id === defaultSendMode) ?? sendModes[0];
  if (isRunning || !preferred) return { modes: sendModes, primary: preferred };

  const modes: WorkflowSendMode[] = [];
  let ordinary: WorkflowSendMode | undefined;
  for (const mode of sendModes) {
    if (mode.whenIdle === 'distinct') modes.push(mode);
    else if (!ordinary) {
      ordinary = { id: mode.id, label: sendLabel };
      modes.push(ordinary);
    }
  }
  return { modes, primary: preferred.whenIdle === 'distinct' ? preferred : ordinary };
}
