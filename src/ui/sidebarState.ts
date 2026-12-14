import type { AppSettings } from '../services/bridge';

export type SidebarPane = NonNullable<AppSettings['sidebarPane']>;
export type SidebarOptions = { persist?: boolean; autoFocus?: boolean };
export const DEFAULT_SIDEBAR_WIDTH = 248;

export function normalizeSidebarPane(raw: unknown): SidebarPane {
  return raw === 'outline' || raw === 'search' ? raw : 'files';
}

export function clampSidebarPreference(px: number): number {
  return Number.isFinite(px) ? Math.round(Math.max(180, Math.min(520, px))) : DEFAULT_SIDEBAR_WIDTH;
}

export function clampSidebarDragWidth(px: number, viewportWidth: number): number {
  const limit = Math.max(180, Math.floor(viewportWidth * 0.45));
  return Math.min(clampSidebarPreference(px), limit);
}

export function sidebarDragPreference(saved: number, start: number, delta: number, viewport: number): number {
  const next = clampSidebarDragWidth(start + delta, viewport);
  // 显示宽度可能含小数，起点和终点按同一上限比较。
  return next === clampSidebarDragWidth(start, viewport) ? saved : next;
}
