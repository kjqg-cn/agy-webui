export const DESKTOP_MIN_CHAT_WIDTH = 420;

export const SIDEBAR_MINI_WIDTH = 56;
export const SIDEBAR_DEFAULT_WIDTH = 304;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_COLLAPSE_THRESHOLD = 160;

export const WORKSPACE_PANEL_DEFAULT_WIDTH = 384;
export const WORKSPACE_PANEL_COMPACT_DEFAULT_WIDTH = 356;
export const WORKSPACE_PANEL_MIN_WIDTH = 320;
export const WORKSPACE_PANEL_MAX_WIDTH = 960;
export const WORKSPACE_PANEL_COLLAPSE_THRESHOLD = 220;

/**
 * Midpoint between the responsive standard width (356px at lg, 384px at xl+) and
 * the wide-preset floor (384px–540px). Any custom width >= this threshold is
 * considered already wide, so the header button switches to "restore standard width"
 * and clicking "widen" is guaranteed to strictly expand the panel.
 */
export function getWorkspacePanelWideThreshold(viewportWidth: number): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const standardWidth =
    safeViewport >= 1280 ? WORKSPACE_PANEL_DEFAULT_WIDTH : WORKSPACE_PANEL_COMPACT_DEFAULT_WIDTH;
  const wideFloor = Math.max(WORKSPACE_PANEL_DEFAULT_WIDTH, Math.min(540, safeViewport - 760));
  return Math.round((standardWidth + wideFloor) / 2);
}

export function isWorkspacePanelEffectivelyWide(
  widePreset: boolean,
  customWidth: number | null,
  viewportWidth: number
): boolean {
  if (customWidth === null || !Number.isFinite(customWidth)) {
    return widePreset;
  }
  return customWidth >= getWorkspacePanelWideThreshold(viewportWidth);
}

export interface DesktopPanelLayoutInput {
  viewportWidth: number;
  sidebarCollapsed: boolean;
  sidebarPreferredWidth: number;
  workspacePanelOpen: boolean;
  workspacePanelWide: boolean;
  workspacePanelCustomWidth: number | null;
  /** CSS `--agy-workspace-panel-chat-reserve` in px (1260 standard / 1612 wide chat). */
  wideChatReservePx?: number;
  /** Which side was last explicitly adjusted on this viewport (takes priority when constrained). */
  prioritySide?: 'left' | 'right' | null;
  /** Transient viewport-local upper bound on sidebar width (keeps opposite side steady during drags). */
  sidebarTransientCap?: number | null;
  /** Transient viewport-local upper bound on right panel width (keeps opposite side steady during drags). */
  workspacePanelTransientCap?: number | null;
}

export interface ResolvedDesktopPanelLayout {
  sidebarWidth: number;
  workspacePanelWidth: number;
  /** Effective desktop custom width to pass into RightWorkspacePanel (`null` keeps CSS preset). */
  workspacePanelCustomWidth: number | null;
  sidebarCompressed: boolean;
  workspacePanelCompressed: boolean;
  chatWidth: number;
}

export function getWorkspacePanelPresetWidth(
  viewportWidth: number,
  wide: boolean,
  wideChatReservePx = 1260
): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  if (!wide) {
    return safeViewport >= 1280 ? WORKSPACE_PANEL_DEFAULT_WIDTH : WORKSPACE_PANEL_COMPACT_DEFAULT_WIDTH;
  }
  const reserve = Number.isFinite(wideChatReservePx) && wideChatReservePx > 0 ? wideChatReservePx : 1260;
  const candidate = Math.max(Math.min(540, safeViewport - 760), safeViewport - reserve);
  return Math.round(Math.min(860, Math.max(WORKSPACE_PANEL_DEFAULT_WIDTH, candidate)));
}

/**
 * Resolves both desktop side panels in a single pass so total occupied width always preserves
 * `DESKTOP_MIN_CHAT_WIDTH`, neither side double-clamps against the other's raw saved preference,
 * and dragging one side on a narrow viewport never expands or corrupts the opposite side.
 */
export function resolveDesktopPanelLayout(
  input: DesktopPanelLayoutInput
): ResolvedDesktopPanelLayout {
  const safeViewport =
    Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 1440;
  const maxCombined = Math.max(0, Math.floor(safeViewport - DESKTOP_MIN_CHAT_WIDTH));

  const rawLeftDesired = input.sidebarCollapsed
    ? SIDEBAR_MINI_WIDTH
    : Math.round(
        Math.min(
          SIDEBAR_MAX_WIDTH,
          Math.max(
            SIDEBAR_MIN_WIDTH,
            Number.isFinite(input.sidebarPreferredWidth) ? input.sidebarPreferredWidth : SIDEBAR_DEFAULT_WIDTH
          )
        )
      );
  const leftDesired =
    !input.sidebarCollapsed &&
    typeof input.sidebarTransientCap === 'number' &&
    Number.isFinite(input.sidebarTransientCap)
      ? Math.max(SIDEBAR_MIN_WIDTH, Math.min(rawLeftDesired, Math.round(input.sidebarTransientCap)))
      : rawLeftDesired;

  if (!input.workspacePanelOpen) {
    const sidebarWidth = input.sidebarCollapsed
      ? SIDEBAR_MINI_WIDTH
      : clampSidebarWidth(leftDesired, safeViewport, 0);
    return {
      sidebarWidth,
      workspacePanelWidth: 0,
      workspacePanelCustomWidth: input.workspacePanelCustomWidth,
      sidebarCompressed: !input.sidebarCollapsed && sidebarWidth < rawLeftDesired,
      workspacePanelCompressed: false,
      chatWidth: Math.max(0, Math.round(safeViewport - sidebarWidth)),
    };
  }

  const rawRightDesired =
    typeof input.workspacePanelCustomWidth === 'number' && Number.isFinite(input.workspacePanelCustomWidth)
      ? Math.round(
          Math.min(
            WORKSPACE_PANEL_MAX_WIDTH,
            Math.max(WORKSPACE_PANEL_MIN_WIDTH, input.workspacePanelCustomWidth)
          )
        )
      : getWorkspacePanelPresetWidth(safeViewport, input.workspacePanelWide, input.wideChatReservePx);
  const rightDesired =
    typeof input.workspacePanelTransientCap === 'number' && Number.isFinite(input.workspacePanelTransientCap)
      ? Math.max(WORKSPACE_PANEL_MIN_WIDTH, Math.min(rawRightDesired, Math.round(input.workspacePanelTransientCap)))
      : rawRightDesired;

  let sidebarWidth = leftDesired;
  let workspacePanelWidth = rightDesired;

  if (sidebarWidth + workspacePanelWidth > maxCombined) {
    if (input.sidebarCollapsed) {
      sidebarWidth = SIDEBAR_MINI_WIDTH;
      workspacePanelWidth = Math.max(
        WORKSPACE_PANEL_MIN_WIDTH,
        Math.min(rightDesired, maxCombined - SIDEBAR_MINI_WIDTH)
      );
    } else if (input.prioritySide === 'left') {
      sidebarWidth = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(leftDesired, maxCombined - WORKSPACE_PANEL_MIN_WIDTH)
      );
      workspacePanelWidth = Math.max(
        WORKSPACE_PANEL_MIN_WIDTH,
        Math.min(rightDesired, maxCombined - sidebarWidth)
      );
    } else if (input.prioritySide === 'right') {
      workspacePanelWidth = Math.max(
        WORKSPACE_PANEL_MIN_WIDTH,
        Math.min(rightDesired, maxCombined - SIDEBAR_MIN_WIDTH)
      );
      sidebarWidth = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(leftDesired, maxCombined - workspacePanelWidth)
      );
    } else {
      const excess = sidebarWidth + workspacePanelWidth - maxCombined;
      const leftSlack = Math.max(0, sidebarWidth - SIDEBAR_MIN_WIDTH);
      const rightSlack = Math.max(0, workspacePanelWidth - WORKSPACE_PANEL_MIN_WIDTH);
      const totalSlack = leftSlack + rightSlack;
      if (totalSlack <= 0) {
        sidebarWidth = SIDEBAR_MIN_WIDTH;
        workspacePanelWidth = WORKSPACE_PANEL_MIN_WIDTH;
      } else {
        let leftCut = Math.min(leftSlack, Math.round((excess * leftSlack) / totalSlack));
        let rightCut = Math.min(rightSlack, excess - leftCut);
        const rem = excess - leftCut - rightCut;
        if (rem > 0) {
          const extraLeft = Math.min(leftSlack - leftCut, rem);
          leftCut += extraLeft;
          rightCut += Math.min(rightSlack - rightCut, rem - extraLeft);
        }
        sidebarWidth = leftDesired - leftCut;
        workspacePanelWidth = rightDesired - rightCut;
      }
    }
  }

  const sidebarCompressed = !input.sidebarCollapsed && sidebarWidth < rawLeftDesired;
  const workspacePanelCompressed = workspacePanelWidth < rawRightDesired;
  const workspacePanelCustomWidth =
    input.workspacePanelCustomWidth !== null || workspacePanelCompressed ? workspacePanelWidth : null;

  return {
    sidebarWidth,
    workspacePanelWidth,
    workspacePanelCustomWidth,
    sidebarCompressed,
    workspacePanelCompressed,
    chatWidth: Math.max(0, Math.round(safeViewport - sidebarWidth - workspacePanelWidth)),
  };
}

export const SIDEBAR_WIDTH_STORAGE_KEY = 'agy_webui_sidebar_width';
export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'agy_webui_sidebar_collapsed';
export const WORKSPACE_PANEL_WIDTH_STORAGE_KEY = 'agy_webui_workspace_panel_width';

export interface PanelDragEvaluation {
  /** True when pointer crossed past the collapse threshold and releasing will collapse/close the panel. */
  willCollapse: boolean;
  /** Clamped visual width in pixels to apply while dragging. */
  width: number;
  /** Unclamped raw width derived from pointer coordinates. */
  rawWidth: number;
}

export function clampSidebarWidth(
  rawWidth: number,
  viewportWidth: number,
  rightOccupiedWidth = 0
): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const safeRight = Number.isFinite(rightOccupiedWidth) && rightOccupiedWidth > 0 ? rightOccupiedWidth : 0;
  const dynamicMax = Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(safeViewport - safeRight - DESKTOP_MIN_CHAT_WIDTH))
  );
  const safeRaw = Number.isFinite(rawWidth) ? rawWidth : SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(dynamicMax, Math.max(SIDEBAR_MIN_WIDTH, safeRaw)));
}

export function evaluateSidebarDrag(
  pointerX: number,
  viewportWidth: number,
  rightOccupiedWidth = 0
): PanelDragEvaluation {
  const rawWidth = Number.isFinite(pointerX) ? pointerX : SIDEBAR_DEFAULT_WIDTH;
  if (rawWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
    return {
      willCollapse: true,
      width: SIDEBAR_MIN_WIDTH,
      rawWidth,
    };
  }
  return {
    willCollapse: false,
    width: clampSidebarWidth(rawWidth, viewportWidth, rightOccupiedWidth),
    rawWidth,
  };
}

export function clampWorkspacePanelWidth(
  rawWidth: number,
  viewportWidth: number,
  leftOccupiedWidth = SIDEBAR_DEFAULT_WIDTH
): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const safeLeft = Number.isFinite(leftOccupiedWidth) && leftOccupiedWidth > 0 ? leftOccupiedWidth : 0;
  const dynamicMax = Math.max(
    WORKSPACE_PANEL_MIN_WIDTH,
    Math.min(WORKSPACE_PANEL_MAX_WIDTH, Math.floor(safeViewport - safeLeft - DESKTOP_MIN_CHAT_WIDTH))
  );
  const safeRaw = Number.isFinite(rawWidth) ? rawWidth : WORKSPACE_PANEL_DEFAULT_WIDTH;
  return Math.round(Math.min(dynamicMax, Math.max(WORKSPACE_PANEL_MIN_WIDTH, safeRaw)));
}

export function evaluateWorkspacePanelDrag(
  pointerX: number,
  viewportWidth: number,
  leftOccupiedWidth = SIDEBAR_DEFAULT_WIDTH
): PanelDragEvaluation {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const rawWidth = Number.isFinite(pointerX) ? safeViewport - pointerX : WORKSPACE_PANEL_DEFAULT_WIDTH;
  if (rawWidth < WORKSPACE_PANEL_COLLAPSE_THRESHOLD) {
    return {
      willCollapse: true,
      width: WORKSPACE_PANEL_MIN_WIDTH,
      rawWidth,
    };
  }
  return {
    willCollapse: false,
    width: clampWorkspacePanelWidth(rawWidth, safeViewport, leftOccupiedWidth),
    rawWidth,
  };
}

export function parseStoredPanelWidth(
  raw: string | null | undefined,
  min: number,
  max: number
): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.round(parsed);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

export function readStoredSidebarWidth(
  storage?: Pick<Storage, 'getItem'> | null
): number {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    const parsed = parseStoredPanelWidth(store?.getItem(SIDEBAR_WIDTH_STORAGE_KEY), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
    return parsed ?? SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

export function writeStoredSidebarWidth(
  width: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    if (width === null || !Number.isFinite(width)) {
      store.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
      return;
    }
    const clamped = Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
    store.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // ignore storage errors
  }
}

export function readStoredSidebarCollapsed(
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    return store?.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStoredSidebarCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    store?.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function readStoredWorkspacePanelWidth(
  storage?: Pick<Storage, 'getItem'> | null
): number | null {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    return parseStoredPanelWidth(
      store?.getItem(WORKSPACE_PANEL_WIDTH_STORAGE_KEY),
      WORKSPACE_PANEL_MIN_WIDTH,
      WORKSPACE_PANEL_MAX_WIDTH
    );
  } catch {
    return null;
  }
}

export function writeStoredWorkspacePanelWidth(
  width: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    if (width === null || !Number.isFinite(width)) {
      store.removeItem(WORKSPACE_PANEL_WIDTH_STORAGE_KEY);
      return;
    }
    const clamped = Math.round(
      Math.min(WORKSPACE_PANEL_MAX_WIDTH, Math.max(WORKSPACE_PANEL_MIN_WIDTH, width))
    );
    store.setItem(WORKSPACE_PANEL_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // ignore storage errors
  }
}
