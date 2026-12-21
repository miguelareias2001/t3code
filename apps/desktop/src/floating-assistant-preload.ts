import type {
  DesktopFloatingAssistantAction,
  DesktopFloatingAssistantState,
} from "@t3tools/contracts";
import { ipcRenderer } from "electron";

import {
  FLOATING_ASSISTANT_OVERLAY_ACTION_CHANNEL,
  FLOATING_ASSISTANT_OVERLAY_MOVE_CHANNEL,
  FLOATING_ASSISTANT_OVERLAY_STATE_CHANNEL,
} from "./ipc/channels.ts";

export interface FloatingAssistantOverlayPayload {
  readonly state: DesktopFloatingAssistantState;
  readonly layout: {
    readonly placement: "top" | "bottom";
    readonly mascotOffsetX: number;
    readonly mascotSize: number;
  };
}

const DRAG_THRESHOLD_PX = 5;
const SVG_NS = "http://www.w3.org/2000/svg";

function sendAction(action: DesktopFloatingAssistantAction): void {
  ipcRenderer.send(FLOATING_ASSISTANT_OVERLAY_ACTION_CHANNEL, action);
}

function sendMove(dx: number, dy: number, end: boolean): void {
  ipcRenderer.send(FLOATING_ASSISTANT_OVERLAY_MOVE_CHANNEL, { dx, dy, end });
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

function buildMascotSvg(hasAttention: boolean, minimized: boolean): SVGSVGElement {
  const size = minimized ? "18" : "26";
  const svg = createSvgElement("svg", {
    width: size,
    height: size,
    viewBox: "0 0 28 28",
    fill: "none",
    "aria-hidden": "true",
  });

  svg.append(
    createSvgElement("line", {
      x1: "14",
      y1: "3.5",
      x2: "14",
      y2: "7",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
    }),
    createSvgElement("circle", {
      cx: "14",
      cy: "3",
      r: "2",
      fill: hasAttention ? "var(--warn)" : "currentColor",
      opacity: hasAttention ? "1" : "0.7",
    }),
    createSvgElement("rect", {
      x: "4",
      y: "7",
      width: "20",
      height: "16",
      rx: "7",
      stroke: "currentColor",
      "stroke-width": "2",
      fill: "var(--mascot-face)",
    }),
    createSvgElement("circle", {
      cx: "10.5",
      cy: "14",
      r: hasAttention ? "1.9" : "1.5",
      fill: "currentColor",
    }),
    createSvgElement("circle", {
      cx: "17.5",
      cy: "14",
      r: hasAttention ? "1.9" : "1.5",
      fill: "currentColor",
    }),
    createSvgElement("path", {
      d: hasAttention
        ? "M11 18.2C12 19.3 16 19.3 17 18.2"
        : "M11.5 18.4C12.7 19.1 15.3 19.1 16.5 18.4",
      stroke: "currentColor",
      "stroke-width": hasAttention ? "1.8" : "1.6",
      "stroke-linecap": "round",
    }),
  );

  return svg;
}

function badgeToneClass(kind: DesktopFloatingAssistantState["items"][number]["kind"]): string {
  switch (kind) {
    case "approval":
    case "limited":
      return "badge-warning";
    case "failed":
      return "badge-error";
    case "completed":
      return "badge-success";
    case "input":
    case "action":
    case "request":
      return "badge-info";
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const root = document.getElementById("root");
  if (!root) return;

  let currentPayload: FloatingAssistantOverlayPayload | null = null;
  let dragState: {
    pointerId: number;
    lastScreenX: number;
    lastScreenY: number;
    startScreenX: number;
    startScreenY: number;
    moved: boolean;
  } | null = null;
  let suppressNextClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && currentPayload?.state.open) {
      event.preventDefault();
      sendAction({ type: "dismiss" });
    }
  });

  const render = (payload: FloatingAssistantOverlayPayload) => {
    currentPayload = payload;
    const { state, layout } = payload;
    document.documentElement.dataset.theme = state.theme;

    root.replaceChildren();
    root.className = `shell placement-${layout.placement} ${state.open ? "is-open" : "is-closed"}`;

    const hasAttention = state.items.length > 0;
    const activeItem =
      state.items.length > 0
        ? (state.items[Math.max(0, Math.min(state.activeIndex, state.items.length - 1))] ?? null)
        : null;

    const triggerRow = document.createElement("div");
    triggerRow.className = "trigger-row";
    if (state.open) {
      triggerRow.style.paddingLeft = `${Math.max(0, layout.mascotOffsetX)}px`;
    }

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = [
      "trigger",
      state.minimized ? "is-minimized" : "is-normal",
      hasAttention ? "has-attention" : "",
    ]
      .filter(Boolean)
      .join(" ");
    trigger.setAttribute("aria-label", state.labels.assistantTitle);
    trigger.setAttribute("aria-expanded", String(state.open));
    trigger.append(buildMascotSvg(hasAttention, state.minimized));

    if (hasAttention) {
      const badge = document.createElement("span");
      badge.className = "count-badge";
      badge.textContent = state.items.length > 9 ? "9+" : String(state.items.length);
      trigger.append(badge);
    }

    trigger.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      suppressNextClick = false;
      if (suppressClickTimer !== null) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
      dragState = {
        pointerId: event.pointerId,
        lastScreenX: event.screenX,
        lastScreenY: event.screenY,
        startScreenX: event.screenX,
        startScreenY: event.screenY,
        moved: false,
      };
      trigger.setPointerCapture(event.pointerId);
    });

    trigger.addEventListener("pointermove", (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      const totalDx = event.screenX - dragState.startScreenX;
      const totalDy = event.screenY - dragState.startScreenY;
      if (!dragState.moved && Math.hypot(totalDx, totalDy) < DRAG_THRESHOLD_PX) return;
      dragState.moved = true;
      const dx = event.screenX - dragState.lastScreenX;
      const dy = event.screenY - dragState.lastScreenY;
      dragState.lastScreenX = event.screenX;
      dragState.lastScreenY = event.screenY;
      if (dx !== 0 || dy !== 0) {
        sendMove(dx, dy, false);
      }
    });

    trigger.addEventListener("pointerup", (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      const wasMoved = dragState.moved;
      dragState = null;
      if (trigger.hasPointerCapture(event.pointerId)) {
        trigger.releasePointerCapture(event.pointerId);
      }
      if (wasMoved) {
        suppressNextClick = true;
        // oxlint-disable-next-line effecttsgo/global-timers -- Sandboxed DOM preload clears post-drag click suppression on the next macrotask.
        suppressClickTimer = setTimeout(() => {
          suppressNextClick = false;
          suppressClickTimer = null;
        }, 0);
        sendMove(0, 0, true);
      }
    });

    trigger.addEventListener("pointercancel", () => {
      if (dragState?.moved) {
        sendMove(0, 0, true);
      }
      dragState = null;
    });

    trigger.addEventListener("click", () => {
      if (suppressNextClick) {
        suppressNextClick = false;
        if (suppressClickTimer !== null) {
          clearTimeout(suppressClickTimer);
          suppressClickTimer = null;
        }
        return;
      }
      sendAction({ type: "toggle-open" });
    });

    triggerRow.append(trigger);

    if (!state.open) {
      root.append(triggerRow);
      return;
    }

    const popover = document.createElement("section");
    popover.className = "popover";
    popover.setAttribute("aria-label", state.labels.assistantTitle);

    const header = document.createElement("div");
    header.className = "popover-header";

    const headerLeft = document.createElement("div");
    headerLeft.className = "header-left";

    if (activeItem) {
      const kindBadge = document.createElement("span");
      kindBadge.className = `kind-badge ${badgeToneClass(activeItem.kind)}`;
      kindBadge.textContent = activeItem.kindLabel;
      headerLeft.append(kindBadge);

      if (state.items.length > 1) {
        const stepper = document.createElement("div");
        stepper.className = "stepper";

        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "icon-btn";
        prevBtn.setAttribute("aria-label", state.labels.previousThread);
        prevBtn.textContent = "‹";
        prevBtn.addEventListener("click", () => sendAction({ type: "step", delta: -1 }));

        const counter = document.createElement("span");
        counter.className = "stepper-count";
        counter.textContent = `${Math.max(0, state.activeIndex) + 1}/${state.items.length}`;

        const nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "icon-btn";
        nextBtn.setAttribute("aria-label", state.labels.nextThread);
        nextBtn.textContent = "›";
        nextBtn.addEventListener("click", () => sendAction({ type: "step", delta: 1 }));

        stepper.append(prevBtn, counter, nextBtn);
        headerLeft.append(stepper);
      }
    } else {
      const heading = document.createElement("span");
      heading.className = "header-title";
      heading.textContent = state.labels.assistantTitle;
      headerLeft.append(heading);
    }

    const headerRight = document.createElement("div");
    headerRight.className = "header-right";

    const minBtn = document.createElement("button");
    minBtn.type = "button";
    minBtn.className = "icon-btn";
    minBtn.setAttribute("aria-label", state.labels.minimize);
    minBtn.textContent = "–";
    minBtn.addEventListener("click", () => sendAction({ type: "minimize" }));

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.setAttribute("aria-label", activeItem ? state.labels.dismiss : state.labels.close);
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => sendAction({ type: "dismiss" }));

    headerRight.append(minBtn, closeBtn);
    header.append(headerLeft, headerRight);
    popover.append(header);

    const body = document.createElement("div");
    body.className = "popover-body";

    if (activeItem) {
      const title = document.createElement("p");
      title.className = "thread-title";
      title.textContent = activeItem.title;
      body.append(title);

      const summary = document.createElement("p");
      summary.className = "thread-summary";
      summary.textContent =
        activeItem.summaryStatus === "ready" && activeItem.summaryText
          ? activeItem.summaryText
          : activeItem.summaryStatus === "error"
            ? state.labels.summaryFallback
            : state.labels.summarizing;
      body.append(summary);
    } else {
      const emptyText = document.createElement("p");
      emptyText.className = "thread-summary";
      emptyText.textContent = state.labels.allCaughtUp;
      body.append(emptyText);
    }

    popover.append(body);

    const footer = document.createElement("div");
    footer.className = activeItem ? "popover-footer" : "popover-footer is-end";

    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "ghost-btn";
    hideBtn.textContent = activeItem ? state.labels.hide : state.labels.hideAssistant;
    hideBtn.addEventListener("click", () => sendAction({ type: "disable" }));
    footer.append(hideBtn);

    if (activeItem) {
      const goBtn = document.createElement("button");
      goBtn.type = "button";
      goBtn.className = "primary-btn";
      goBtn.textContent = `${state.labels.goToSession} →`;
      goBtn.addEventListener("click", () =>
        sendAction({
          type: "navigate",
          environmentId: activeItem.environmentId,
          threadId: activeItem.threadId,
        }),
      );
      footer.append(goBtn);
    }

    popover.append(footer);

    if (layout.placement === "top") {
      root.append(popover, triggerRow);
    } else {
      root.append(triggerRow, popover);
    }
  };

  ipcRenderer.on(
    FLOATING_ASSISTANT_OVERLAY_STATE_CHANNEL,
    (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (typeof payload !== "object" || payload === null) return;
      render(payload as FloatingAssistantOverlayPayload);
    },
  );
});
