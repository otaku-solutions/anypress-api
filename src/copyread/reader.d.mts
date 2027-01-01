import type { BrowserContext } from 'playwright-core';

/** The website turned the read away (an error answer, a rate limit or a challenge page). */
export class RefusedError extends Error {}

/** One page read as blocks: the tree AnyPress Client's copy import takes (`read.pages[key]`). */
export interface PageTree {
  url: string;
  title: string;
  css: string[];
  blocks: unknown[];
  menus: Record<string, unknown>;
  media: { url: string; kind: string; svg?: string }[];
  left: { what: string; text: string }[];
  [key: string]: unknown;
}

/** Reads one page in `context`, the browser profile every page of one read shares (so the browser's cache is shared too). */
export function readPage(
  context: BrowserContext,
  url: string,
  options?: { counter?: { asked: number }; pace?: () => Promise<unknown> },
): Promise<PageTree>;
