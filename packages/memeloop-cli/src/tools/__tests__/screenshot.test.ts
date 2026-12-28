import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IToolRegistry } from 'memeloop';
import { MEMELOOP_STRUCTURED_TOOL_KEY } from 'memeloop';

import { registerScreenshotTool } from '../screenshot.js';

function png(width: number, height: number) {
  const header = Buffer.alloc(33);
  header.write('89504e470d0a1a0a0000000d49484452', 'hex');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return new Uint8Array(header);
}

const page = {
  goto: vi.fn(),
  setViewport: vi.fn(),
  waitForSelector: vi.fn(),
  $: vi.fn(async () => ({ screenshot: async () => png(87, 55) })),
  screenshot: vi.fn(async ({ fullPage }: { fullPage: boolean }) => png(1920, fullPage ? 2987 : 1080)),
};
const close = vi.fn();
const launch = vi.fn(async () => ({ newPage: async () => page, close }));
vi.mock('puppeteer', () => ({ launch }));

class FakeRegistry implements IToolRegistry {
  tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerTool(id: string, impl: unknown): void {
    if (typeof impl !== 'function') throw new TypeError('tool must be callable');
    this.tools.set(id, impl as (args: Record<string, unknown>) => Promise<unknown>);
  }
  registerOwnedTool(id: string, impl: unknown): () => boolean {
    this.registerTool(id, impl);
    const registered = this.tools.get(id);
    return () => {
      if (this.tools.get(id) !== registered) return false;
      this.tools.delete(id);
      return true;
    };
  }
  getTool(id: string): unknown {
    return this.tools.get(id);
  }
  listTools(): string[] {
    return [...this.tools.keys()];
  }
}

describe('web-screenshot', () => {
  let registry: FakeRegistry;

  beforeEach(() => {
    vi.clearAllMocks();
    registry = new FakeRegistry();
    registerScreenshotTool(registry);
  });

  it('registers only the new name', () => {
    expect(registry.listTools()).toEqual(['web-screenshot']);
  });

  it('validates url parameter', async () => {
    const tool = registry.tools.get('web-screenshot')!;
    const res = (await tool({})) as Record<string, unknown>;
    expect(res.error).toContain('url');
    for (const input of [{ timeout: 20 }, { timeoutMs: 0 }, { viewportHeight: -1 }, { viewportWidth: 0 }, { url: 'file:///example' }]) {
      expect(await tool({ url: 'https://example.org', ...input })).toHaveProperty('error');
    }
    expect(launch).not.toHaveBeenCalled();
  });

  it('captures screenshot successfully', async () => {
    const tool = registry.tools.get('web-screenshot')!;
    const res = (await tool({ url: 'http://localhost:3000' })) as Record<string, unknown>;
    expect(res.success).toBe(true);
    expect(res.contentHash).toBeDefined();
    expect(res.imageBase64).toBe(Buffer.from(png(1920, 1080)).toString('base64'));
    expect(res.width).toBe(1920);
    expect(res.height).toBe(1080);
    expect(res.bytes).toBe(33);
    expect(page.setViewport).toHaveBeenCalledWith({ width: 1920, height: 1080 });
    expect((res[MEMELOOP_STRUCTURED_TOOL_KEY] as { summary: string }).summary).toContain(
      'Screenshot captured for http://localhost:3000',
    );
  });

  it('supports fullPage option', async () => {
    const tool = registry.tools.get('web-screenshot')!;
    const res = (await tool({ url: 'http://localhost:3000', fullPage: true })) as Record<
      string,
      unknown
    >;
    expect(res).toMatchObject({ success: true, width: 1920, height: 2987 });
  });

  it('supports selector option', async () => {
    const tool = registry.tools.get('web-screenshot')!;
    const res = (await tool({ url: 'http://localhost:3000', selector: '#app' })) as Record<
      string,
      unknown
    >;
    expect(res).toMatchObject({ success: true, width: 87, height: 55 });
    expect(page.screenshot).not.toHaveBeenCalled();
  });

  it('forwards custom viewport dimensions and millisecond timeouts', async () => {
    const tool = registry.tools.get('web-screenshot')!;
    page.screenshot.mockResolvedValueOnce(png(800, 600));
    const res = (await tool({
      url: 'http://localhost:3000',
      viewportWidth: 800,
      viewportHeight: 600,
      waitForSelector: '#ready',
      timeoutMs: 1234,
    })) as Record<string, unknown>;
    expect(res).toMatchObject({ success: true, width: 800, height: 600 });
    expect(page.setViewport).toHaveBeenCalledWith({ width: 800, height: 600 });
    expect(page.goto).toHaveBeenCalledWith('http://localhost:3000', expect.objectContaining({ timeout: 1234 }));
    expect(page.waitForSelector).toHaveBeenCalledWith('#ready', { timeout: 1234 });
  });

  it('rejects invalid image data and still closes the browser', async () => {
    page.screenshot.mockResolvedValueOnce(new Uint8Array(8));
    const tool = registry.tools.get('web-screenshot')!;
    const res = (await tool({ url: 'http://localhost:3000' })) as Record<string, unknown>;
    expect(res.error).toContain('Invalid PNG');
    expect(close).toHaveBeenCalledOnce();
    launch.mockRejectedValueOnce(new Error('Browser launch failed'));
    expect(await tool({ url: 'https://example.org' })).toMatchObject({ error: 'Browser launch failed' });
  });
});
