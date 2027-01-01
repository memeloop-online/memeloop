/** Shared wire contract: must stay usable in browser and React Native bundles. */
export interface WikiWebRequest {
  workspaceId: string;
  method: 'GET' | 'PUT' | 'DELETE' | 'RENDER';
  path: string;
  body?: string;
}

export interface WikiWebResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  gzip?: true;
}

export const wikiWebRpc = {
  method: 'memeloop.wiki.request',
  assertParameters(input: unknown) {
    const request = input as Partial<WikiWebRequest> | null | undefined;
    if (
      !request || typeof request.workspaceId !== 'string' || !request.workspaceId ||
      typeof request.path !== 'string' || !/^\/(?![\\/])/.test(request.path) ||
      /[\\\r\n]/.test(request.path) || request.path.includes('\0') ||
      !['GET', 'PUT', 'DELETE', 'RENDER'].includes(request.method ?? '') ||
      (request.body !== undefined && typeof request.body !== 'string')
    ) throw new Error('invalid_wiki_request');
  },
};
