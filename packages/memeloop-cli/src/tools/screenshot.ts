/**
 * Screenshot tool: Capture screenshots of local applications or URLs
 * Inspired by Cursor 3's demo/screenshot feature for result verification
 */

import { MEMELOOP_STRUCTURED_TOOL_KEY } from 'memeloop';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { disposeOwnedToolRegistrations, type OwnedToolRegistry } from './ownedToolRegistry.js';

const dimension = z.number().int().min(1).max(8192);
export const screenshotToolSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/u }).describe('HTTP(S) URL to capture'),
  selector: z.string().min(1).optional(),
  fullPage: z.boolean().optional(),
  waitForSelector: z.string().min(1).optional(),
  viewportWidth: dimension.optional().describe('Viewport width in pixels (default 1920)'),
  viewportHeight: dimension.optional().describe('Viewport height in pixels (default 1080)'),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
}).describe('Capture a screenshot of a web page or a selected element.');
export type ScreenshotParameters = z.infer<typeof screenshotToolSchema>;

export interface ScreenshotResult {
  success: boolean;
  imageBase64?: string;
  contentHash?: string;
  width?: number;
  height?: number;
  bytes?: number;
  error?: string;
}

// A full page or clipped element can be a different size from the viewport.
function pngDimensions(image: Buffer) {
  if (
    image.length < 33 || image.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    image.readUInt32BE(8) !== 13 || image.toString('ascii', 12, 16) !== 'IHDR'
  ) throw new Error('Invalid PNG screenshot');
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (!width || !height) throw new Error('Invalid PNG dimensions');
  return { width, height };
}

/**
 * Take a screenshot using puppeteer (headless Chrome)
 * Returns base64-encoded PNG image
 */
export async function takeScreenshot(parameters: ScreenshotParameters): Promise<ScreenshotResult> {
  try {
    // Dynamic import to avoid bundling puppeteer if not used
    const puppeteer = await import('puppeteer').catch(() => null);

    if (!puppeteer) {
      return {
        success: false,
        error: 'puppeteer not installed. Run: npm install puppeteer',
      };
    }

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      const timeout = parameters.timeoutMs ?? 30_000;
      await page.setViewport({ width: parameters.viewportWidth ?? 1920, height: parameters.viewportHeight ?? 1080 });

      // Navigate to URL
      await page.goto(parameters.url, {
        waitUntil: 'networkidle2',
        timeout,
      });

      // Wait for specific selector if provided
      if (parameters.waitForSelector) {
        await page.waitForSelector(parameters.waitForSelector, { timeout });
      }

      // Take screenshot
      let screenshotBuffer: Buffer;
      if (parameters.selector) {
        // Screenshot specific element
        const element = await page.$(parameters.selector);
        if (!element) {
          return {
            success: false,
            error: `Selector not found: ${parameters.selector}`,
          };
        }
        screenshotBuffer = Buffer.from(await element.screenshot({ type: 'png' }));
      } else {
        // Screenshot full page or viewport
        screenshotBuffer = Buffer.from(
          await page.screenshot({
            type: 'png',
            fullPage: parameters.fullPage ?? false,
          }),
        );
      }

      return {
        success: true,
        ...pngDimensions(screenshotBuffer),
        imageBase64: screenshotBuffer.toString('base64'),
        contentHash: createHash('sha256').update(screenshotBuffer).digest('hex'),
        bytes: screenshotBuffer.length,
      };
    } finally {
      await browser.close();
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Register screenshot tool in the tool registry
 */
export function registerScreenshotTool(registry: OwnedToolRegistry): () => void {
  const cleanup = registry.registerOwnedTool(
    'web-screenshot',
    async (arguments_: Record<string, unknown>) => {
      const parsed = screenshotToolSchema.safeParse(arguments_);
      if (!parsed.success) return { error: `Invalid web-screenshot arguments: ${parsed.error.message}` };
      const result = await takeScreenshot(parsed.data);

      if (!result.success) {
        return {
          error: result.error,
          suggestion: 'Make sure the URL is accessible and puppeteer is installed',
        };
      }

      return {
        ok: true,
        success: true,
        message: `Screenshot captured successfully (${result.width}x${result.height})`,
        contentHash: result.contentHash,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        imageBase64: result.imageBase64,
        [MEMELOOP_STRUCTURED_TOOL_KEY]: {
          summary: `Screenshot captured for ${parsed.data.url} ` +
            `(${result.width ?? '?'}x${result.height ?? '?'}, ` +
            `${result.bytes ?? 0} bytes, hash=${result.contentHash ?? 'unknown'})`,
        },
      };
    },
    screenshotToolSchema,
    'read',
  );
  return () => {
    disposeOwnedToolRegistrations([cleanup]);
  };
}
