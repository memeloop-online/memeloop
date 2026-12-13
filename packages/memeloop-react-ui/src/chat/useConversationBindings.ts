import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationBindingDialogProps, ConversationBindingTarget, ConversationBindingWorkspace, ConversationEntryBinding } from './conversationBindings.js';

/** Independent device-default and selected-workspace workflows shared by Web and Native. */
export function useConversationBindings({ open, conversationId, port }: Pick<ConversationBindingDialogProps, 'open' | 'conversationId' | 'port'>) {
  const [isDeviceDefault, setIsDeviceDefault] = useState<boolean>();
  const [bindings, setBindings] = useState<readonly ConversationEntryBinding[]>([]);
  const [workspaces, setWorkspaces] = useState<readonly ConversationBindingWorkspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<readonly string[]>([]);
  const [defaultLoading, setDefaultLoading] = useState(false);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [bindingsLoading, setBindingsLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [defaultBusy, setDefaultBusy] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [defaultError, setDefaultError] = useState(false);
  const [workspacesError, setWorkspacesError] = useState(false);
  const [bindingError, setBindingError] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [defaultRevision, setDefaultRevision] = useState(0);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [bindingRevision, setBindingRevision] = useState(0);
  const defaultController = useRef<AbortController | undefined>(undefined);
  const bindingController = useRef<AbortController | undefined>(undefined);
  const defaultOperation = useRef(false);
  const bindingOperation = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    defaultController.current = abort;
    defaultOperation.current = false;
    setDefaultBusy(false);
    setIsDeviceDefault(undefined);
    setDefaultError(false);
    setDefaultLoading(open);
    if (open) {
      void port.isDeviceDefault(conversationId, { signal: abort.signal })
        .then(value => {
          if (!abort.signal.aborted) setIsDeviceDefault(value);
        })
        .catch(() => {
          if (!abort.signal.aborted) setDefaultError(true);
        })
        .finally(() => {
          if (!abort.signal.aborted) setDefaultLoading(false);
        });
    }
    return () => {
      abort.abort();
    };
  }, [open, conversationId, port, defaultRevision]);

  useEffect(() => {
    const abort = new AbortController();
    setWorkspaces([]);
    setWorkspaceId('');
    setQuery('');
    setWorkspacesError(false);
    setWorkspacesLoading(open);
    if (open) {
      void port.listWorkspaces({ signal: abort.signal })
        .then(available => {
          if (abort.signal.aborted) return;
          setWorkspaces(available);
          setWorkspaceId(available[0]?.workspaceId ?? '');
        }).catch(() => {
          if (!abort.signal.aborted) setWorkspacesError(true);
        })
        .finally(() => {
          if (!abort.signal.aborted) setWorkspacesLoading(false);
        });
    }
    return () => {
      abort.abort();
    };
  }, [open, conversationId, port, workspaceRevision]);

  useEffect(() => {
    const abort = new AbortController();
    bindingController.current = abort;
    bindingOperation.current = false;
    setBindingBusy(false);
    setBindings([]);
    setBindingError(false);
    setBindingsLoading(open && !!workspaceId);
    if (open && workspaceId) {
      void port.listBindings(workspaceId, conversationId, { signal: abort.signal })
        .then(value => {
          if (!abort.signal.aborted) setBindings(value);
        })
        .catch(() => {
          if (!abort.signal.aborted) setBindingError(true);
        })
        .finally(() => {
          if (!abort.signal.aborted) setBindingsLoading(false);
        });
    }
    return () => {
      abort.abort();
    };
  }, [open, conversationId, port, workspaceId, bindingRevision]);

  useEffect(() => {
    const abort = new AbortController();
    setResults([]);
    setSearchError(false);
    setSearching(open && !!workspaceId);
    if (!open || !workspaceId) {
      return () => {
        abort.abort();
      };
    }
    const timer = setTimeout(() => {
      void port.searchTiddlers(workspaceId, query.trim(), { signal: abort.signal })
        .then(titles => {
          if (!abort.signal.aborted) setResults([...new Set(titles)]);
        })
        .catch(() => {
          if (!abort.signal.aborted) setSearchError(true);
        })
        .finally(() => {
          if (!abort.signal.aborted) setSearching(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [open, conversationId, port, workspaceId, query, bindingRevision]);

  const setDeviceDefault = useCallback(async () => {
    const abort = defaultController.current;
    if (!open || isDeviceDefault === undefined || defaultOperation.current || !abort || abort.signal.aborted) return;
    defaultOperation.current = true;
    setDefaultBusy(true);
    setDefaultError(false);
    try {
      await port.setDeviceDefault(conversationId, !isDeviceDefault);
      if (abort.signal.aborted) return;
      const next = await port.isDeviceDefault(conversationId, { signal: abort.signal });
      if (!abort.signal.aborted) setIsDeviceDefault(next);
    } catch {
      if (!abort.signal.aborted) setDefaultError(true);
    } finally {
      if (!abort.signal.aborted) {
        defaultOperation.current = false;
        setDefaultBusy(false);
      }
    }
  }, [open, isDeviceDefault, conversationId, port]);

  const mutateBinding = useCallback(async (run: () => Promise<void>) => {
    const abort = bindingController.current;
    if (!open || !workspaceId || bindingsLoading || bindingOperation.current || !abort || abort.signal.aborted) return;
    bindingOperation.current = true;
    setBindingBusy(true);
    setBindingError(false);
    try {
      await run();
      if (abort.signal.aborted) return;
      const next = await port.listBindings(workspaceId, conversationId, { signal: abort.signal });
      if (!abort.signal.aborted) setBindings(next);
    } catch {
      if (!abort.signal.aborted) setBindingError(true);
    } finally {
      if (!abort.signal.aborted) {
        bindingOperation.current = false;
        setBindingBusy(false);
      }
    }
  }, [open, workspaceId, bindingsLoading, port, conversationId]);
  const selectWorkspace = (id: string) => {
    setWorkspaceId(id);
    setQuery('');
    setResults([]);
  };
  return {
    isDeviceDefault,
    bindings,
    workspaces,
    workspaceId,
    selectWorkspace,
    query,
    setQuery,
    results,
    defaultLoading,
    workspacesLoading,
    bindingsLoading,
    searching,
    defaultBusy,
    bindingBusy,
    defaultError,
    workspacesError,
    bindingError: bindingError || searchError,
    retryDefault: () => {
      setDefaultRevision(value => value + 1);
    },
    retryWorkspaces: () => {
      setWorkspaceRevision(value => value + 1);
    },
    retryBindings: () => {
      setBindingRevision(value => value + 1);
    },
    isBound: (title: string) => bindings.some(binding => binding.workspaceId === workspaceId && binding.tiddlerTitle === title),
    setDeviceDefault,
    addBinding: (title: string) => mutateBinding(() => port.addBinding(conversationId, { workspaceId, tiddlerTitle: title })),
    setTiddlerDefault: (target: ConversationBindingTarget) => mutateBinding(() => port.setTiddlerDefault(conversationId, target)),
    removeBinding: (target: ConversationBindingTarget) => mutateBinding(() => port.removeBinding(conversationId, target)),
  };
}
