import { useCallback, useRef, useState } from 'react';
/** Visible cards retain identities; duplicate targets share one host observation. */
export function useConversationParticipantTargets() {
  const counts = useRef(new Map<string, number>());
  const [targets, setTargets] = useState<readonly string[]>([]);
  const observeConversation = useCallback((id: string) => {
    const count = counts.current.get(id) ?? 0;
    if (!count && counts.current.size >= 64) return () => {};
    counts.current.set(id, count + 1);
    if (!count) setTargets([...counts.current.keys()]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (counts.current.get(id) ?? 1) - 1;
      if (remaining) counts.current.set(id, remaining);
      else {
        counts.current.delete(id);
        setTargets([...counts.current.keys()]);
      }
    };
  }, []);
  return { targets, observeConversation };
}
