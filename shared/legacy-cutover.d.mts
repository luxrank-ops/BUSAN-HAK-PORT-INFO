// Type declarations for shared/legacy-cutover.mjs (server.ts · TypeScript NodeNext)
export const LEGACY_CUTOVER_AT_ISO: string;
export const LEGACY_CUTOVER_AT_MS: number;
export const LEGACY_RETIRED_TITLE: string;
export const LEGACY_RETIRED_MESSAGE: string;

export function normalizeHostname(value: unknown): string;
export function isLegacyHostname(host: unknown): boolean;
export function isLegacyCutoverActive(host: unknown, nowMs?: number): boolean;
export function isLegacyBlockExemptPath(pathname: unknown): boolean;
export function legacyRetiredHtml(): string;

export interface LegacyCutoverOptions {
  now?: () => number;
  html?: string;
}

export function createLegacyCutoverMiddleware(
  options?: LegacyCutoverOptions
): (req: any, res: any, next: () => void) => void;
