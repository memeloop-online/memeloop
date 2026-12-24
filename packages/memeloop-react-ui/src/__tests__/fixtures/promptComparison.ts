import {
  type PortableLlmRequest,
  type PromptPreviewAuditDetailRequest,
  type PromptPreviewAuditPageRequest,
  PromptPreviewAuditSessionStore,
  type PromptPreviewEntryProvenance,
} from 'memeloop';
import { vi } from 'vitest';

/** Real bounded audit pages and canonical chunks, with no executor or model client. */
export function comparisonSnapshot(
  sessionId: string,
  request: Pick<PortableLlmRequest, 'messages' | 'tools' | 'temperature'>,
  provenance?: PromptPreviewEntryProvenance[],
) {
  const store = new PromptPreviewAuditSessionStore({ createSessionId: () => sessionId, createRevision: () => `revision-${sessionId}` });
  const audit = store.createSession({
    request: { providerId: 'provider', logicalModelId: 'model', wireModelId: 'model', apiMode: 'responses', ...request },
    provenance,
  });
  return {
    audit,
    controller: {
      getAuditPage: vi.fn(async (page: PromptPreviewAuditPageRequest) => store.getPage(page)),
      getAuditDetail: vi.fn(async (detail: PromptPreviewAuditDetailRequest) => store.getDetail(detail)),
    },
    release: vi.fn(() => {
      store.release({ sessionId, expectedRevision: audit.revision });
    }),
  };
}
