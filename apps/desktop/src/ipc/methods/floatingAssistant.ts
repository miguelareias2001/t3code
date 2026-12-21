import {
  DesktopFloatingAssistantActionSchema,
  DesktopFloatingAssistantStateSchema,
  type DesktopFloatingAssistantState,
} from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  FLOATING_ASSISTANT_ACTION_CHANNEL,
  FLOATING_ASSISTANT_OVERLAY_ACTION_CHANNEL,
  FLOATING_ASSISTANT_OVERLAY_MOVE_CHANNEL,
  FLOATING_ASSISTANT_OVERLAY_STATE_CHANNEL,
  FLOATING_ASSISTANT_SYNC_STATE_CHANNEL,
} from "../channels.ts";
import type { FloatingAssistantOverlayPayload } from "../../floating-assistant-preload.ts";

const MASCOT_NORMAL_SIZE = 52;
const MASCOT_MINIMIZED_SIZE = 38;
const WINDOW_EDGE_PADDING = 8;
const SCREEN_MARGIN = 16;
const POPOVER_WIDTH = 328;
const POPOVER_HEIGHT = 196;
const POPOVER_GAP = 10;

export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AnchorPosition {
  readonly x: number;
  readonly y: number;
}

export interface ComputedOverlayLayout {
  readonly bounds: ScreenRect;
  readonly placement: "top" | "bottom";
  readonly mascotOffsetX: number;
  readonly mascotSize: number;
  readonly clampedAnchor: AnchorPosition;
}

export function defaultAnchorPosition(workArea: ScreenRect, mascotSize: number): AnchorPosition {
  return {
    x: Math.round(workArea.x + workArea.width - mascotSize - SCREEN_MARGIN),
    y: Math.round(workArea.y + workArea.height - mascotSize - SCREEN_MARGIN),
  };
}

export function clampAnchorPosition(
  anchor: AnchorPosition,
  workArea: ScreenRect,
  mascotSize: number,
): AnchorPosition {
  const minX = workArea.x + SCREEN_MARGIN;
  const maxX = Math.max(minX, workArea.x + workArea.width - mascotSize - SCREEN_MARGIN);
  const minY = workArea.y + SCREEN_MARGIN;
  const maxY = Math.max(minY, workArea.y + workArea.height - mascotSize - SCREEN_MARGIN);
  return {
    x: Math.round(Math.min(Math.max(anchor.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(anchor.y, minY), maxY)),
  };
}

export function computeFloatingOverlayLayout(input: {
  readonly anchor: AnchorPosition;
  readonly workArea: ScreenRect;
  readonly open: boolean;
  readonly minimized: boolean;
}): ComputedOverlayLayout {
  const mascotSize = input.minimized ? MASCOT_MINIMIZED_SIZE : MASCOT_NORMAL_SIZE;
  const clampedAnchor = clampAnchorPosition(input.anchor, input.workArea, mascotSize);

  if (!input.open) {
    const width = mascotSize + WINDOW_EDGE_PADDING * 2;
    const height = mascotSize + WINDOW_EDGE_PADDING * 2;
    return {
      bounds: {
        x: Math.round(clampedAnchor.x - WINDOW_EDGE_PADDING),
        y: Math.round(clampedAnchor.y - WINDOW_EDGE_PADDING),
        width,
        height,
      },
      placement: "top",
      mascotOffsetX: 0,
      mascotSize,
      clampedAnchor,
    };
  }

  const width = POPOVER_WIDTH + WINDOW_EDGE_PADDING * 2;
  const height = POPOVER_HEIGHT + POPOVER_GAP + mascotSize + WINDOW_EDGE_PADDING * 2;
  const spaceAbove = clampedAnchor.y - input.workArea.y;
  const placement: "top" | "bottom" =
    spaceAbove >= POPOVER_HEIGHT + POPOVER_GAP + WINDOW_EDGE_PADDING ? "top" : "bottom";

  const minWinX = input.workArea.x + 8;
  const maxWinX = Math.max(minWinX, input.workArea.x + input.workArea.width - width - 8);
  const preferredWinX = clampedAnchor.x + mascotSize - POPOVER_WIDTH - WINDOW_EDGE_PADDING;
  const winX = Math.round(Math.min(Math.max(preferredWinX, minWinX), maxWinX));

  const winY =
    placement === "top"
      ? Math.round(clampedAnchor.y - POPOVER_HEIGHT - POPOVER_GAP - WINDOW_EDGE_PADDING)
      : Math.round(clampedAnchor.y - WINDOW_EDGE_PADDING);

  const mascotOffsetX = Math.max(
    0,
    Math.min(
      POPOVER_WIDTH - mascotSize,
      Math.round(clampedAnchor.x - (winX + WINDOW_EDGE_PADDING)),
    ),
  );

  return {
    bounds: { x: winX, y: winY, width, height },
    placement,
    mascotOffsetX,
    mascotSize,
    clampedAnchor,
  };
}

function buildOverlayDataUrl(): string {
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root {
  color-scheme: light;
  --bg: rgba(255, 255, 255, 0.96);
  --bg-muted: rgba(244, 244, 245, 0.92);
  --mascot-face: rgba(255, 255, 255, 0.88);
  --border: rgba(24, 24, 27, 0.14);
  --text: #18181b;
  --text-muted: #52525b;
  --primary-bg: #18181b;
  --primary-fg: #fafafa;
  --warn: #d97706;
  --warn-bg: rgba(245, 158, 11, 0.14);
  --warn-border: rgba(217, 119, 6, 0.45);
  --err: #dc2626;
  --err-bg: rgba(239, 68, 68, 0.14);
  --ok: #16a34a;
  --ok-bg: rgba(34, 197, 94, 0.14);
  --info: #2563eb;
  --info-bg: rgba(59, 130, 246, 0.14);
  --shadow: 0 10px 28px rgba(0, 0, 0, 0.18), 0 2px 6px rgba(0, 0, 0, 0.1);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: rgba(24, 24, 27, 0.96);
  --bg-muted: rgba(39, 39, 42, 0.94);
  --mascot-face: rgba(24, 24, 27, 0.85);
  --border: rgba(255, 255, 255, 0.14);
  --text: #fafafa;
  --text-muted: #a1a1aa;
  --primary-bg: #fafafa;
  --primary-fg: #18181b;
  --warn: #f59e0b;
  --warn-bg: rgba(245, 158, 11, 0.18);
  --warn-border: rgba(245, 158, 11, 0.52);
  --err: #f87171;
  --err-bg: rgba(239, 68, 68, 0.18);
  --ok: #4ade80;
  --ok-bg: rgba(34, 197, 94, 0.18);
  --info: #60a5fa;
  --info-bg: rgba(59, 130, 246, 0.18);
  --shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.3);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
  color: var(--text);
  user-select: none;
  -webkit-font-smoothing: antialiased;
}
.shell {
  width: 100%;
  height: 100%;
  padding: ${WINDOW_EDGE_PADDING}px;
  display: flex;
  flex-direction: column;
  gap: ${POPOVER_GAP}px;
}
.shell.is-closed {
  align-items: center;
  justify-content: center;
}
.shell.is-open.placement-top {
  justify-content: flex-end;
}
.shell.is-open.placement-bottom {
  justify-content: flex-start;
}
.trigger-row {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}
.trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-muted);
  box-shadow: var(--shadow);
  cursor: grab;
  padding: 0;
  outline: none;
  touch-action: none;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 140ms ease;
}
.trigger:hover { color: var(--text); transform: scale(1.04); }
.trigger:active { cursor: grabbing; }
.trigger:focus-visible { outline: 2px solid var(--info); outline-offset: 2px; }
.trigger.is-normal { width: ${MASCOT_NORMAL_SIZE}px; height: ${MASCOT_NORMAL_SIZE}px; }
.trigger.is-minimized { width: ${MASCOT_MINIMIZED_SIZE}px; height: ${MASCOT_MINIMIZED_SIZE}px; }
.trigger.has-attention { border-color: var(--warn-border); color: var(--text); }
.count-badge {
  position: absolute;
  top: -3px;
  right: -3px;
  min-width: 19px;
  height: 19px;
  padding: 0 5px;
  border-radius: 9999px;
  background: var(--warn);
  color: #111;
  font-size: 10px;
  font-weight: 700;
  line-height: 19px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.popover {
  width: ${POPOVER_WIDTH}px;
  max-height: ${POPOVER_HEIGHT}px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--bg);
  box-shadow: var(--shadow);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  flex-shrink: 0;
}
.popover-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.header-left, .header-right, .stepper {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.header-title {
  font-size: 12px;
  font-weight: 600;
}
.kind-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.badge-warning { background: var(--warn-bg); color: var(--warn); }
.badge-error { background: var(--err-bg); color: var(--err); }
.badge-success { background: var(--ok-bg); color: var(--ok); }
.badge-info { background: var(--info-bg); color: var(--info); }
.stepper { gap: 2px; color: var(--text-muted); font-size: 11px; }
.stepper-count { font-variant-numeric: tabular-nums; min-width: 22px; text-align: center; }
.icon-btn {
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  line-height: 1;
  padding: 0;
}
.icon-btn:hover { background: var(--bg-muted); color: var(--text); }
.popover-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-height: 0;
  overflow: hidden;
}
.thread-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.thread-summary {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.popover-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}
.popover-footer.is-end { justify-content: flex-end; }
.ghost-btn, .primary-btn {
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  cursor: pointer;
  border: 0;
  line-height: 1.25;
}
.ghost-btn {
  background: transparent;
  color: var(--text-muted);
}
.ghost-btn:hover { background: var(--bg-muted); color: var(--text); }
.primary-btn {
  background: var(--primary-bg);
  color: var(--primary-fg);
  font-weight: 600;
}
.primary-btn:hover { opacity: 0.9; }
</style>
</head>
<body><div id="root"></div></body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const PersistedPositionSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

const MovePayloadSchema = Schema.Struct({
  dx: Schema.Number,
  dy: Schema.Number,
  end: Schema.Boolean,
});

const decodeAction = Schema.decodeUnknownOption(DesktopFloatingAssistantActionSchema);
const decodeMove = Schema.decodeUnknownOption(MovePayloadSchema);
const decodePersistedPosition = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedPositionSchema),
);

export const installFloatingAssistant = Effect.fn("desktop.ipc.installFloatingAssistant")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const app = yield* ElectronApp.ElectronApp;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const platform = yield* HostProcess.Platform;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);

    const positionFilePath = path.join(environment.stateDir, "floating-assistant-position.json");
    const preloadPath = path.join(environment.dirname, "floating-assistant-preload.cjs");

    let overlayWindow: Electron.BrowserWindow | null = null;
    let overlayReady = false;
    let latestState: DesktopFloatingAssistantState | null = null;
    let anchor: AnchorPosition | null = yield* fs.readFileString(positionFilePath).pipe(
      Effect.map((raw) => Option.getOrNull(decodePersistedPosition(raw))),
      Effect.orElseSucceed((): AnchorPosition | null => null),
    );

    const persistAnchor = (nextAnchor: AnchorPosition) => {
      void runPromise(
        fs
          .writeFileString(positionFilePath, JSON.stringify({ x: nextAnchor.x, y: nextAnchor.y }))
          .pipe(Effect.ignore),
      );
    };

    const resolveWorkArea = (currentAnchor: AnchorPosition | null): ScreenRect => {
      try {
        const display =
          currentAnchor !== null
            ? Electron.screen.getDisplayNearestPoint({
                x: Math.round(currentAnchor.x),
                y: Math.round(currentAnchor.y),
              })
            : Electron.screen.getPrimaryDisplay();
        return display.workArea;
      } catch {
        return { x: 0, y: 0, width: 1280, height: 800 };
      }
    };

    const destroyOverlay = () => {
      overlayReady = false;
      const current = overlayWindow;
      overlayWindow = null;
      if (current && !current.isDestroyed()) {
        current.destroy();
      }
    };

    const pushStateToOverlay = () => {
      if (!overlayWindow || overlayWindow.isDestroyed() || !latestState) return;
      const mascotSize = latestState.minimized ? MASCOT_MINIMIZED_SIZE : MASCOT_NORMAL_SIZE;
      const workArea = resolveWorkArea(anchor);
      if (anchor === null) {
        anchor = defaultAnchorPosition(workArea, mascotSize);
      }
      const layout = computeFloatingOverlayLayout({
        anchor,
        workArea,
        open: latestState.open,
        minimized: latestState.minimized,
      });
      anchor = layout.clampedAnchor;
      overlayWindow.setBounds(layout.bounds, false);
      if (overlayReady) {
        const payload: FloatingAssistantOverlayPayload = {
          state: latestState,
          layout: {
            placement: layout.placement,
            mascotOffsetX: layout.mascotOffsetX,
            mascotSize: layout.mascotSize,
          },
        };
        overlayWindow.webContents.send(FLOATING_ASSISTANT_OVERLAY_STATE_CHANNEL, payload);
      }
      if (!overlayWindow.isVisible()) {
        overlayWindow.showInactive();
      }
    };

    const ensureOverlayWindow = Effect.fn("desktop.ipc.floatingAssistant.ensureOverlayWindow")(
      function* () {
        if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow;
        const mascotSize = latestState?.minimized ? MASCOT_MINIMIZED_SIZE : MASCOT_NORMAL_SIZE;
        const workArea = resolveWorkArea(anchor);
        anchor ??= defaultAnchorPosition(workArea, mascotSize);
        const initialLayout = computeFloatingOverlayLayout({
          anchor,
          workArea,
          open: latestState?.open ?? false,
          minimized: latestState?.minimized ?? false,
        });
        anchor = initialLayout.clampedAnchor;

        const created = yield* electronWindow
          .create(
            {
              ...initialLayout.bounds,
              show: false,
              frame: false,
              transparent: true,
              roundedCorners: false,
              backgroundColor: "#00000000",
              hasShadow: false,
              resizable: false,
              minimizable: false,
              maximizable: false,
              fullscreenable: false,
              alwaysOnTop: true,
              skipTaskbar: true,
              title: "T3 Code Assistant",
              webPreferences: {
                preload: preloadPath,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
              },
            },
            { auxiliary: true },
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not create floating assistant overlay window", error).pipe(
                Effect.as(null),
              ),
            ),
          );

        if (!created) return null;
        overlayWindow = created;
        overlayReady = false;

        if (platform === "darwin") {
          created.setAlwaysOnTop(true, "floating");
          created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        } else {
          created.setAlwaysOnTop(true, "screen-saver");
        }

        created.on("closed", () => {
          if (overlayWindow === created) {
            overlayWindow = null;
            overlayReady = false;
          }
        });

        created.webContents.once("did-finish-load", () => {
          if (overlayWindow !== created || created.isDestroyed()) return;
          overlayReady = true;
          pushStateToOverlay();
        });

        void created.loadURL(buildOverlayDataUrl()).catch(() => {});
        return created;
      },
    );

    const onOverlayAction = (event: Electron.IpcMainEvent, rawAction: unknown) => {
      if (
        !overlayWindow ||
        overlayWindow.isDestroyed() ||
        event.sender !== overlayWindow.webContents ||
        event.senderFrame !== overlayWindow.webContents.mainFrame
      ) {
        return;
      }
      const parsed = decodeAction(rawAction);
      if (Option.isNone(parsed)) return;
      const action = parsed.value;

      void runPromise(
        Effect.gen(function* () {
          const mainWindow = yield* electronWindow.main;
          if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
          if (action.type === "navigate") {
            yield* electronWindow.reveal(mainWindow.value).pipe(Effect.ignore);
          }
          mainWindow.value.webContents.send(FLOATING_ASSISTANT_ACTION_CHANNEL, action);
        }),
      );
    };

    const onOverlayMove = (event: Electron.IpcMainEvent, rawMove: unknown) => {
      if (
        !overlayWindow ||
        overlayWindow.isDestroyed() ||
        event.sender !== overlayWindow.webContents ||
        event.senderFrame !== overlayWindow.webContents.mainFrame
      ) {
        return;
      }
      const parsed = decodeMove(rawMove);
      if (Option.isNone(parsed)) return;
      const { dx, dy, end } = parsed.value;
      const mascotSize = latestState?.minimized ? MASCOT_MINIMIZED_SIZE : MASCOT_NORMAL_SIZE;
      const baseAnchor = anchor ?? defaultAnchorPosition(resolveWorkArea(null), mascotSize);
      const nextRaw = { x: baseAnchor.x + dx, y: baseAnchor.y + dy };
      const workArea = resolveWorkArea(nextRaw);
      anchor = clampAnchorPosition(nextRaw, workArea, mascotSize);
      pushStateToOverlay();
      if (end && anchor) {
        persistAnchor(anchor);
      }
    };

    Electron.ipcMain.on(FLOATING_ASSISTANT_OVERLAY_ACTION_CHANNEL, onOverlayAction);
    Electron.ipcMain.on(FLOATING_ASSISTANT_OVERLAY_MOVE_CHANNEL, onOverlayMove);

    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: FLOATING_ASSISTANT_SYNC_STATE_CHANNEL,
        payload: DesktopFloatingAssistantStateSchema,
        result: Schema.Void,
        handler: Effect.fn("desktop.ipc.floatingAssistant.syncState")(function* (state) {
          latestState = state;
          if (!state.enabled) {
            destroyOverlay();
            return;
          }
          const win = yield* ensureOverlayWindow();
          if (win && !win.isDestroyed()) {
            pushStateToOverlay();
          }
        }),
      }),
    );

    yield* app.on("before-quit", destroyOverlay);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Electron.ipcMain.removeListener(FLOATING_ASSISTANT_OVERLAY_ACTION_CHANNEL, onOverlayAction);
        Electron.ipcMain.removeListener(FLOATING_ASSISTANT_OVERLAY_MOVE_CHANNEL, onOverlayMove);
        destroyOverlay();
      }),
    );
  },
);
