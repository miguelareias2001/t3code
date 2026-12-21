import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  DesktopFloatingAssistantAction,
  DesktopFloatingAssistantLabels,
  DesktopFloatingAssistantState,
  EnvironmentId,
  OrchestrationV2SummarizeAttentionInput,
  OrchestrationV2SummarizeAttentionResult,
  OrchestrationV2ThreadAttentionKind,
  ThreadId,
} from "@t3tools/contracts";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EyeOffIcon,
  Minimize2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { useAtomCommand } from "../state/use-atom-command";
import { threadAttentionSummaryRead } from "../state/orchestration";
import { environmentThreadShells } from "../state/threads";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { useUiStateStore } from "../uiStateStore";
import {
  type AttentionThreadItem,
  clampFloatingPosition,
  collectAttentionThreads,
  defaultFloatingPosition,
  FLOATING_ASSISTANT_BUTTON_SIZE,
  FLOATING_ASSISTANT_MINIMIZED_SIZE,
  type FloatingPosition,
  type FloatingViewport,
  loadFloatingAssistantUiPrefs,
  resolvePopoverHorizontalOffset,
  resolvePopoverPlacement,
  saveFloatingAssistantUiPrefs,
} from "./FloatingAttentionAssistant.logic";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

const DRAG_THRESHOLD_PX = 5;

function readViewport(): FloatingViewport {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return {
    width: Math.max(320, window.innerWidth),
    height: Math.max(240, window.innerHeight),
  };
}

function readLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

interface SummaryEntry {
  readonly status: "loading" | "ready" | "error";
  readonly text: string | null;
}

function AttentionMascotSvg({
  hasAttention,
  minimized,
}: {
  readonly hasAttention: boolean;
  readonly minimized: boolean;
}) {
  const size = minimized ? 18 : 26;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      {/* Antenna */}
      <line
        x1="14"
        y1="3.5"
        x2="14"
        y2="7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle
        cx="14"
        cy="3"
        r="2"
        className={hasAttention ? "fill-warning-foreground" : "fill-current opacity-70"}
      />
      {/* Head */}
      <rect
        x="4"
        y="7"
        width="20"
        height="16"
        rx="7"
        stroke="currentColor"
        strokeWidth="2"
        className="fill-background/80"
      />
      {/* Eyes */}
      <circle cx="10.5" cy="14" r={hasAttention ? "1.9" : "1.5"} fill="currentColor" />
      <circle cx="17.5" cy="14" r={hasAttention ? "1.9" : "1.5"} fill="currentColor" />
      {/* Mouth */}
      {hasAttention ? (
        <path
          d="M11 18.2C12 19.3 16 19.3 17 18.2"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      ) : (
        <path
          d="M11.5 18.4C12.7 19.1 15.3 19.1 16.5 18.4"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

function attentionBadgeVariant(kind: OrchestrationV2ThreadAttentionKind) {
  switch (kind) {
    case "approval":
    case "limited":
      return "warning" as const;
    case "failed":
      return "error" as const;
    case "completed":
      return "success" as const;
    case "input":
    case "action":
    case "request":
      return "info" as const;
  }
}

function AttentionKindLabel({ kind }: { readonly kind: OrchestrationV2ThreadAttentionKind }) {
  switch (kind) {
    case "approval":
      return <T>Approval needed</T>;
    case "input":
    case "action":
      return <T>Input needed</T>;
    case "request":
      return <T>Guest request</T>;
    case "failed":
      return <T>Thread failed</T>;
    case "limited":
      return <T>Usage limit reached</T>;
    case "completed":
      return <T>Completed</T>;
  }
}

export type SummarizeAttentionFn = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: OrchestrationV2SummarizeAttentionInput;
}) => Promise<
  | { readonly _tag: "Success"; readonly value: OrchestrationV2SummarizeAttentionResult }
  | { readonly _tag: "Failure" }
>;

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function readWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  return document.hasFocus();
}

function getDesktopFloatingAssistantBridge() {
  if (typeof window === "undefined") return undefined;
  return window.desktopBridge?.floatingAssistant;
}

const EMPTY_DESKTOP_LABELS: DesktopFloatingAssistantLabels = {
  assistantTitle: "",
  goToSession: "",
  summarizing: "",
  summaryFallback: "",
  allCaughtUp: "",
  hide: "",
  hideAssistant: "",
  minimize: "",
  dismiss: "",
  close: "",
  previousThread: "",
  nextThread: "",
};

export function FloatingAttentionAssistant() {
  const enabled = useClientSettings((settings) => settings.floatingAssistantEnabled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the native Electron overlay window to hide when the setting is disabled
  useEffect(() => {
    if (enabled) return;
    const bridge = getDesktopFloatingAssistantBridge();
    if (!bridge) return;
    void bridge.syncState({
      enabled: false,
      open: false,
      minimized: false,
      theme: readDocumentTheme(),
      activeIndex: -1,
      items: [],
      labels: EMPTY_DESKTOP_LABELS,
    });
  }, [enabled]);

  if (!enabled) return null;
  return <FloatingAttentionAssistantConnected />;
}

function FloatingAttentionAssistantConnected() {
  const summarizeAttention = useAtomCommand(threadAttentionSummaryRead, {
    reportFailure: false,
  });
  const threads = useAtomValue(environmentThreadShells.liveNavigationThreadShellsAtom);
  return (
    <FloatingAttentionAssistantOverlay threads={threads} summarizeAttention={summarizeAttention} />
  );
}

export function FloatingAttentionAssistantOverlay({
  threads,
  summarizeAttention,
}: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly summarizeAttention: SummarizeAttentionFn;
}) {
  const gt = useGT();
  const router = useRouter();
  const language = useClientSettings((settings) => settings.language);
  const localVisitedAtByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  const activeRouteKey = useRouterState({
    select: (state) => {
      const params = state.matches.at(-1)?.params as
        | { environmentId?: EnvironmentId; threadId?: ThreadId }
        | undefined;
      return params?.environmentId && params?.threadId
        ? `${params.environmentId}\0${params.threadId}`
        : "";
    },
  });
  const activeRouteParams = (() => {
    if (activeRouteKey.length === 0) return {};
    const separatorIndex = activeRouteKey.indexOf("\0");
    return {
      environmentId: activeRouteKey.slice(0, separatorIndex) as EnvironmentId,
      threadId: activeRouteKey.slice(separatorIndex + 1) as ThreadId,
    };
  })();

  const [viewport, setViewport] = useState<FloatingViewport>(readViewport);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [windowFocused, setWindowFocused] = useState<boolean>(readWindowFocused);
  const [theme, setTheme] = useState<"light" | "dark">(readDocumentTheme);
  const [prefs, setPrefs] = useState(() => loadFloatingAssistantUiPrefs(readLocalStorage()));
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [manualOpen, setManualOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<Readonly<Record<string, SummaryEntry>>>({});
  const desktopFloatingAssistant = getDesktopFloatingAssistantBridge();
  const isNativeOverlay = desktopFloatingAssistant !== undefined;

  const dragRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly originX: number;
    readonly originY: number;
    moved: boolean;
  } | null>(null);
  const mountedRef = useRef(true);
  const inFlightSummaryKeysRef = useRef<Set<string> | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external window resize/focus/blur/theme events and cleans up mount lifecycle timers
  useEffect(() => {
    mountedRef.current = true;
    const onResize = () => setViewport(readViewport());
    const onFocus = () => {
      setWindowFocused(true);
      setNowMs(Date.now());
    };
    const onBlur = () => setWindowFocused(false);
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    const observer =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(() => setTheme(readDocumentTheme()))
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    return () => {
      mountedRef.current = false;
      if (suppressClickTimerRef.current !== null) {
        clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const items = collectAttentionThreads({
    threads,
    activeThread: !isNativeOverlay || windowFocused ? activeRouteParams : {},
    isPoppedOut: isThreadPoppedOut,
    isPopoutFocused: isThreadPopoutFocused,
    localVisitedAtByKey,
    nowMs,
  });

  const dismissKeyFor = (item: AttentionThreadItem) => `${item.key}|${item.attentionKey}`;
  const hasUndismissedAttention = items.some((item) => !dismissedKeys.has(dismissKeyFor(item)));
  const isOpen = !prefs.minimized && (manualOpen || hasUndismissedAttention);

  const activeIndex =
    items.length === 0
      ? -1
      : Math.max(
          0,
          items.findIndex((item) => item.key === selectedKey),
        );
  const activeItem: AttentionThreadItem | null =
    activeIndex >= 0 ? (items[activeIndex] ?? null) : null;

  const locale = language && language !== "system" ? language : undefined;
  const activeSummaryCacheKey =
    activeItem !== null
      ? `${activeItem.environmentId}|${activeItem.threadId}|${activeItem.attentionKey}|${locale ?? ""}`
      : null;
  const activeEnvironmentId = activeItem?.environmentId ?? null;
  const activeThreadId = activeItem?.threadId ?? null;
  const activeKind = activeItem?.kind ?? null;
  const activeSummaryEntry =
    activeSummaryCacheKey !== null ? summaries[activeSummaryCacheKey] : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the on-demand attention summary RPC for the currently shown thread when the popover opens
  useEffect(() => {
    if (
      !isOpen ||
      activeEnvironmentId === null ||
      activeThreadId === null ||
      activeKind === null ||
      activeSummaryCacheKey === null ||
      activeSummaryEntry !== undefined
    ) {
      return;
    }
    let inFlight = inFlightSummaryKeysRef.current;
    if (inFlight === null) {
      inFlight = new Set();
      inFlightSummaryKeysRef.current = inFlight;
    }
    if (inFlight.has(activeSummaryCacheKey)) return;
    inFlight.add(activeSummaryCacheKey);
    const cacheKey = activeSummaryCacheKey;

    void summarizeAttention({
      environmentId: activeEnvironmentId,
      input: {
        threadId: activeThreadId,
        attentionKind: activeKind,
        ...(locale !== undefined ? { locale } : {}),
      },
    })
      .then(
        (result) => {
          if (!mountedRef.current) return;
          if (result._tag === "Success") {
            setSummaries((previous) => ({
              ...previous,
              [cacheKey]: { status: "ready", text: result.value.summary },
            }));
          } else {
            setSummaries((previous) => ({
              ...previous,
              [cacheKey]: { status: "error", text: null },
            }));
          }
        },
        () => {
          if (!mountedRef.current) return;
          setSummaries((previous) => ({
            ...previous,
            [cacheKey]: { status: "error", text: null },
          }));
        },
      )
      .finally(() => {
        inFlight.delete(cacheKey);
      });
  }, [
    activeEnvironmentId,
    activeKind,
    activeSummaryCacheKey,
    activeSummaryEntry,
    activeThreadId,
    inFlightSummaryKeysRef,
    isOpen,
    locale,
    summarizeAttention,
  ]);

  const buttonSize = prefs.minimized
    ? FLOATING_ASSISTANT_MINIMIZED_SIZE
    : FLOATING_ASSISTANT_BUTTON_SIZE;
  const resolvedPosition: FloatingPosition =
    prefs.position !== null
      ? clampFloatingPosition(prefs.position, viewport, buttonSize)
      : defaultFloatingPosition(viewport, buttonSize);
  const placement = resolvePopoverPlacement(resolvedPosition, viewport, buttonSize);
  const popoverOffsetX = resolvePopoverHorizontalOffset(resolvedPosition, viewport, buttonSize);

  const persistPrefs = (next: typeof prefs) => {
    setPrefs(next);
    saveFloatingAssistantUiPrefs(readLocalStorage(), next);
  };

  const dismissAllCurrent = () => {
    setManualOpen(false);
    setDismissedKeys((previous) => {
      const next = new Set(previous);
      for (const item of items) next.add(dismissKeyFor(item));
      return next;
    });
  };

  const handleToggleOpen = () => {
    if (prefs.minimized) {
      persistPrefs({ ...prefs, minimized: false });
      setManualOpen(true);
      return;
    }
    if (isOpen) {
      dismissAllCurrent();
    } else {
      setManualOpen(true);
    }
  };

  const handleMinimize = () => {
    setManualOpen(false);
    persistPrefs({ ...prefs, minimized: true });
  };

  const handleHideAssistant = () => {
    setManualOpen(false);
    updateClientSettings({ floatingAssistantEnabled: false });
  };

  const handleNavigateToSession = (item: AttentionThreadItem) => {
    setDismissedKeys((previous) => new Set(previous).add(dismissKeyFor(item)));
    setManualOpen(false);
    const ref = { environmentId: item.environmentId, threadId: item.threadId };
    if (revealThreadPopout(ref)) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: item.environmentId, threadId: item.threadId },
    });
  };

  const handleStep = (delta: -1 | 1) => {
    if (items.length <= 1) return;
    const nextIndex = (activeIndex + delta + items.length) % items.length;
    const nextItem = items[nextIndex];
    if (nextItem) setSelectedKey(nextItem.key);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: resolvedPosition.x,
      originY: resolvedPosition.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    drag.moved = true;
    const nextPosition = clampFloatingPosition(
      { x: drag.originX + dx, y: drag.originY + dy },
      viewport,
      buttonSize,
    );
    setPrefs((previous) => ({ ...previous, position: nextPosition }));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.moved) {
      suppressClickRef.current = true;
      suppressClickTimerRef.current = setTimeout(() => {
        suppressClickRef.current = false;
        suppressClickTimerRef.current = null;
      }, 0);
      const dx = event.clientX - drag.startClientX;
      const dy = event.clientY - drag.startClientY;
      const finalPosition = clampFloatingPosition(
        { x: drag.originX + dx, y: drag.originY + dy },
        viewport,
        buttonSize,
      );
      persistPrefs({ ...prefs, position: finalPosition });
    }
  };

  const handleClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      if (suppressClickTimerRef.current !== null) {
        clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      return;
    }
    handleToggleOpen();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !isOpen) return;
    event.stopPropagation();
    dismissAllCurrent();
    triggerRef.current?.focus();
  };

  const activeSummary: SummaryEntry | null =
    activeSummaryCacheKey !== null
      ? (summaries[activeSummaryCacheKey] ?? { status: "loading", text: null })
      : null;

  const attentionKindText = (kind: OrchestrationV2ThreadAttentionKind): string => {
    switch (kind) {
      case "approval":
        return gt`Approval needed`;
      case "input":
      case "action":
        return gt`Input needed`;
      case "request":
        return gt`Guest request`;
      case "failed":
        return gt`Thread failed`;
      case "limited":
        return gt`Usage limit reached`;
      case "completed":
        return gt`Completed`;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to IPC actions emitted by the native Electron floating overlay window
  useEffect(() => {
    if (!desktopFloatingAssistant) return;
    return desktopFloatingAssistant.onAction((action: DesktopFloatingAssistantAction) => {
      switch (action.type) {
        case "toggle-open":
          handleToggleOpen();
          return;
        case "minimize":
          handleMinimize();
          return;
        case "dismiss":
          dismissAllCurrent();
          return;
        case "disable":
          handleHideAssistant();
          return;
        case "step":
          handleStep(action.delta);
          return;
        case "navigate": {
          const matched = items.find(
            (item) =>
              item.environmentId === action.environmentId && item.threadId === action.threadId,
          );
          if (matched) {
            handleNavigateToSession(matched);
            return;
          }
          setManualOpen(false);
          const ref = { environmentId: action.environmentId, threadId: action.threadId };
          if (revealThreadPopout(ref)) return;
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: action.environmentId, threadId: action.threadId },
          });
        }
      }
    });
  }, [
    desktopFloatingAssistant,
    dismissAllCurrent,
    handleHideAssistant,
    handleMinimize,
    handleNavigateToSession,
    handleStep,
    handleToggleOpen,
    items,
    router,
  ]);

  const nativeOverlayState: DesktopFloatingAssistantState | null = desktopFloatingAssistant
    ? {
        enabled: true,
        open: isOpen,
        minimized: prefs.minimized,
        theme,
        activeIndex,
        items: items.map((item) => {
          const itemSummaryKey = `${item.environmentId}|${item.threadId}|${item.attentionKey}|${locale ?? ""}`;
          const entry = summaries[itemSummaryKey];
          return {
            key: item.key,
            environmentId: item.environmentId,
            threadId: item.threadId,
            title: item.title,
            kind: item.kind,
            kindLabel: attentionKindText(item.kind),
            summaryStatus: entry?.status ?? "loading",
            summaryText: entry?.text ?? null,
          };
        }),
        labels: {
          assistantTitle: gt`Attention assistant`,
          goToSession: gt`Go to session`,
          summarizing: gt`Summarizing what this session needs…`,
          summaryFallback: gt`Open the session to see what it needs from you.`,
          allCaughtUp: gt`All caught up. No sessions currently need your attention.`,
          hide: gt`Hide`,
          hideAssistant: gt`Hide assistant`,
          minimize: gt`Minimize assistant`,
          dismiss: gt`Dismiss`,
          close: gt`Close`,
          previousThread: gt`Previous thread`,
          nextThread: gt`Next thread`,
        },
      }
    : null;
  const serializedNativeOverlayState =
    nativeOverlayState !== null ? JSON.stringify(nativeOverlayState) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes floating assistant state snapshots to the native Electron overlay window
  useEffect(() => {
    if (!desktopFloatingAssistant || serializedNativeOverlayState === null) return;
    const parsed = JSON.parse(serializedNativeOverlayState) as DesktopFloatingAssistantState;
    void desktopFloatingAssistant.syncState(parsed);
  }, [desktopFloatingAssistant, serializedNativeOverlayState]);

  if (isNativeOverlay) {
    return null;
  }

  const hasAttention = items.length > 0;
  const badgeText = items.length > 9 ? "9+" : String(items.length);
  const mascotAriaLabel = hasAttention
    ? gt`Attention assistant: ${{ count: items.length }} pending`
    : gt`Attention assistant`;

  return (
    <div
      data-testid="floating-attention-assistant"
      onKeyDown={handleKeyDown}
      className="pointer-events-none fixed top-0 left-0 z-40"
      style={{
        transform: `translate3d(${resolvedPosition.x}px, ${resolvedPosition.y}px, 0)`,
      }}
    >
      <div className="relative">
        {isOpen ? (
          <section
            data-testid="floating-attention-popover"
            aria-label={gt`Session attention summary`}
            style={{ left: `${popoverOffsetX}px` }}
            className={cn(
              "pointer-events-auto absolute w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-lg [-webkit-app-region:no-drag]",
              placement.vertical === "top" ? "bottom-full mb-2.5" : "top-full mt-2.5",
            )}
          >
            {activeItem !== null ? (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge variant={attentionBadgeVariant(activeItem.kind)} size="sm">
                      <AttentionKindLabel kind={activeItem.kind} />
                    </Badge>
                    {items.length > 1 ? (
                      <div className="flex items-center gap-0.5 text-xs text-muted-foreground">
                        <Button
                          variant="ghost-muted"
                          size="icon-tiny"
                          onClick={() => handleStep(-1)}
                          aria-label={gt`Previous thread`}
                        >
                          <ChevronLeftIcon />
                        </Button>
                        <span className="tabular-nums">
                          <T>
                            <Var>{activeIndex + 1}</Var>/<Var>{items.length}</Var>
                          </T>
                        </span>
                        <Button
                          variant="ghost-muted"
                          size="icon-tiny"
                          onClick={() => handleStep(1)}
                          aria-label={gt`Next thread`}
                        >
                          <ChevronRightIcon />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      onClick={handleMinimize}
                      aria-label={gt`Minimize assistant`}
                    >
                      <Minimize2Icon />
                    </Button>
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      onClick={dismissAllCurrent}
                      aria-label={gt`Dismiss`}
                    >
                      <XIcon />
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <p className="truncate text-sm font-medium text-foreground">{activeItem.title}</p>
                  <p
                    data-testid="floating-attention-summary"
                    className="text-xs leading-relaxed text-muted-foreground"
                  >
                    {activeSummary?.status === "ready" && activeSummary.text ? (
                      activeSummary.text
                    ) : activeSummary?.status === "error" ? (
                      <T>Open the session to see what it needs from you.</T>
                    ) : (
                      <T>Summarizing what this session needs…</T>
                    )}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <Button variant="ghost-muted" size="xs" onClick={handleHideAssistant}>
                    <EyeOffIcon />
                    <T>Hide</T>
                  </Button>
                  <Button
                    variant="default"
                    size="xs"
                    data-testid="floating-attention-go-button"
                    onClick={() => handleNavigateToSession(activeItem)}
                  >
                    <T>Go to session</T>
                    <ArrowRightIcon />
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Attention assistant</T>
                  </span>
                  <div className="flex items-center gap-0.5">
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      onClick={handleMinimize}
                      aria-label={gt`Minimize assistant`}
                    >
                      <Minimize2Icon />
                    </Button>
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      onClick={() => setManualOpen(false)}
                      aria-label={gt`Close`}
                    >
                      <XIcon />
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>All caught up. No sessions currently need your attention.</T>
                </p>
                <div className="flex justify-end">
                  <Button variant="ghost-muted" size="xs" onClick={handleHideAssistant}>
                    <EyeOffIcon />
                    <T>Hide assistant</T>
                  </Button>
                </div>
              </div>
            )}
          </section>
        ) : null}

        <button
          ref={triggerRef}
          type="button"
          data-testid="floating-attention-trigger"
          aria-label={mascotAriaLabel}
          aria-expanded={isOpen}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={() => {
            dragRef.current = null;
          }}
          className={cn(
            "pointer-events-auto relative flex touch-none select-none items-center justify-center rounded-full border shadow-md outline-none transition-[background-color,border-color,color,transform] duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring cursor-grab active:cursor-grabbing [-webkit-app-region:no-drag]",
            prefs.minimized ? "size-[38px]" : "size-[52px]",
            hasAttention
              ? "border-warning-foreground/50 bg-popover text-foreground hover:scale-105"
              : "border-border bg-popover/90 text-muted-foreground hover:text-foreground hover:scale-105",
          )}
        >
          <AttentionMascotSvg hasAttention={hasAttention} minimized={prefs.minimized} />
          {hasAttention ? (
            <span
              data-testid="floating-attention-badge"
              className="pointer-events-none absolute -top-1 -right-1 flex min-w-5 items-center justify-center rounded-full bg-warning-foreground px-1 py-0.5 text-3xs font-semibold leading-none text-background tabular-nums shadow-xs"
            >
              {badgeText}
            </span>
          ) : null}
        </button>
      </div>
    </div>
  );
}
