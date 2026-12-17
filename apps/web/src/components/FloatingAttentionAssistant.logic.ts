import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  EnvironmentId,
  OrchestrationV2ThreadAttentionKind,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import { isSnoozedForNotification } from "./ThreadNotificationCoordinator.logic";

export interface AttentionThreadItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly kind: OrchestrationV2ThreadAttentionKind;
  readonly attentionKey: string;
  readonly sortTimestampMs: number;
}

export interface FloatingPosition {
  readonly x: number;
  readonly y: number;
}

export interface FloatingViewport {
  readonly width: number;
  readonly height: number;
}

export interface FloatingSize {
  readonly width: number;
  readonly height: number;
}

export interface FloatingAssistantUiPrefs {
  readonly position: FloatingPosition | null;
  readonly minimized: boolean;
}

export const FLOATING_ASSISTANT_STORAGE_KEY = "t3code:floating-attention-assistant:v1";
const FLOATING_ASSISTANT_MARGIN = 16;
export const FLOATING_ASSISTANT_BUTTON_SIZE: FloatingSize = { width: 52, height: 52 };
export const FLOATING_ASSISTANT_MINIMIZED_SIZE: FloatingSize = { width: 38, height: 38 };

const ATTENTION_PRIORITY: Record<OrchestrationV2ThreadAttentionKind, number> = {
  approval: 0,
  input: 1,
  action: 1,
  request: 1,
  failed: 2,
  limited: 2,
  completed: 3,
};

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function resolveAttentionKindForThread(
  thread: EnvironmentThreadShell,
  localVisitedAt: string | undefined,
): {
  readonly kind: OrchestrationV2ThreadAttentionKind;
  readonly attentionKey: string;
  readonly completedAtMs: number | null;
  readonly sortTimestampMs: number;
} | null {
  let status = resolveThreadListStatus(thread);
  if (status === "ready" && thread.latestRun?.status === "failed") {
    status = "failed";
  }

  const lastVisitedMs = Math.max(
    parseTimestampMs(thread.lastVisitedAt),
    parseTimestampMs(localVisitedAt),
  );

  if (
    status === "approval" ||
    status === "input" ||
    status === "action" ||
    status === "request" ||
    status === "failed" ||
    status === "limited"
  ) {
    const failedAtMs =
      status === "failed" && thread.latestRun?.status === "failed"
        ? parseTimestampMs(thread.latestRun.completedAt)
        : Number.NEGATIVE_INFINITY;
    if (Number.isFinite(failedAtMs) && lastVisitedMs >= failedAtMs) {
      return null;
    }

    const requestId = resolveBackgroundThreadRequest(thread).requestId;
    const attentionKey =
      requestId !== null
        ? `${status}:${requestId}`
        : `${status}:${thread.latestRun?.runId ?? ""}:${thread.updatedAt}`;
    const sortTimestampMs = Math.max(
      parseTimestampMs(thread.latestRun?.completedAt),
      parseTimestampMs(thread.updatedAt),
    );
    return {
      kind: status,
      attentionKey,
      completedAtMs: Number.isFinite(failedAtMs) ? failedAtMs : null,
      sortTimestampMs: Number.isFinite(sortTimestampMs) ? sortTimestampMs : 0,
    };
  }

  const completed =
    status === "ready" &&
    thread.latestRun?.status === "completed" &&
    thread.source.latestRunStopRequested !== true &&
    thread.source.latestRunQuiet !== true &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks) &&
    !monitorHoldsWakeCompletion(thread.source);
  if (!completed) return null;

  const completedAtMs = parseTimestampMs(thread.latestRun?.completedAt);
  if (!Number.isFinite(completedAtMs)) return null;

  if (lastVisitedMs >= completedAtMs) return null;

  return {
    kind: "completed",
    attentionKey: `completed:${thread.latestRun?.runId ?? thread.updatedAt}`,
    completedAtMs,
    sortTimestampMs: completedAtMs,
  };
}

export function collectAttentionThreads(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThread: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly threadId?: ThreadId | undefined;
  };
  readonly isPoppedOut: (ref: ScopedThreadRef) => boolean;
  readonly isPopoutFocused: (ref: ScopedThreadRef) => boolean;
  readonly localVisitedAtByKey: Readonly<Record<string, string>>;
  readonly nowMs: number;
}): ReadonlyArray<AttentionThreadItem> {
  const items: Array<AttentionThreadItem> = [];

  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    const ref: ScopedThreadRef = { environmentId: thread.environmentId, threadId: thread.id };
    const key = threadKey(ref);

    if (input.isPopoutFocused(ref)) continue;
    if (
      input.activeThread.environmentId === thread.environmentId &&
      input.activeThread.threadId === thread.id &&
      !input.isPoppedOut(ref)
    ) {
      continue;
    }

    const resolved = resolveAttentionKindForThread(thread, input.localVisitedAtByKey[key]);
    if (resolved === null) continue;

    if (isSnoozedForNotification(thread, resolved.completedAtMs, input.nowMs)) {
      continue;
    }

    items.push({
      key,
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      kind: resolved.kind,
      attentionKey: resolved.attentionKey,
      sortTimestampMs: resolved.sortTimestampMs,
    });
  }

  items.sort((left, right) => {
    const priorityDiff = ATTENTION_PRIORITY[left.kind] - ATTENTION_PRIORITY[right.kind];
    if (priorityDiff !== 0) return priorityDiff;
    return right.sortTimestampMs - left.sortTimestampMs;
  });

  return items;
}

export function defaultFloatingPosition(
  viewport: FloatingViewport,
  size: FloatingSize = FLOATING_ASSISTANT_BUTTON_SIZE,
  margin: number = FLOATING_ASSISTANT_MARGIN,
): FloatingPosition {
  return clampFloatingPosition(
    {
      x: viewport.width - size.width - margin,
      y: viewport.height - size.height - margin,
    },
    viewport,
    size,
    margin,
  );
}

export function clampFloatingPosition(
  position: FloatingPosition,
  viewport: FloatingViewport,
  size: FloatingSize = FLOATING_ASSISTANT_BUTTON_SIZE,
  margin: number = FLOATING_ASSISTANT_MARGIN,
): FloatingPosition {
  const maxX = Math.max(margin, viewport.width - size.width - margin);
  const maxY = Math.max(margin, viewport.height - size.height - margin);
  return {
    x: Math.round(Math.min(maxX, Math.max(margin, position.x))),
    y: Math.round(Math.min(maxY, Math.max(margin, position.y))),
  };
}

export function resolvePopoverPlacement(
  position: FloatingPosition,
  viewport: FloatingViewport,
  size: FloatingSize = FLOATING_ASSISTANT_BUTTON_SIZE,
): { readonly vertical: "top" | "bottom"; readonly horizontal: "left" | "right" } {
  const centerX = position.x + size.width / 2;
  const centerY = position.y + size.height / 2;
  return {
    vertical: centerY > viewport.height * 0.45 ? "top" : "bottom",
    horizontal: centerX > viewport.width * 0.5 ? "right" : "left",
  };
}

export function resolvePopoverHorizontalOffset(
  position: FloatingPosition,
  viewport: FloatingViewport,
  size: FloatingSize = FLOATING_ASSISTANT_BUTTON_SIZE,
  popoverMaxWidth: number = 320,
  margin: number = FLOATING_ASSISTANT_MARGIN,
): number {
  const placement = resolvePopoverPlacement(position, viewport, size);
  const popoverWidth = Math.max(0, Math.min(popoverMaxWidth, viewport.width - margin * 2));
  const desiredLeft =
    placement.horizontal === "right" ? position.x + size.width - popoverWidth : position.x;
  const maxLeft = Math.max(margin, viewport.width - margin - popoverWidth);
  const clampedLeft = Math.round(Math.min(maxLeft, Math.max(margin, desiredLeft)));
  return clampedLeft - position.x;
}

export function loadFloatingAssistantUiPrefs(
  storage: Pick<Storage, "getItem"> | null,
): FloatingAssistantUiPrefs {
  if (storage === null) return { position: null, minimized: false };
  try {
    const raw = storage.getItem(FLOATING_ASSISTANT_STORAGE_KEY);
    if (!raw) return { position: null, minimized: false };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return { position: null, minimized: false };
    }
    const record = parsed as Record<string, unknown>;
    const rawPos = record.position;
    let position: FloatingPosition | null = null;
    if (typeof rawPos === "object" && rawPos !== null) {
      const posRecord = rawPos as Record<string, unknown>;
      if (
        typeof posRecord.x === "number" &&
        typeof posRecord.y === "number" &&
        Number.isFinite(posRecord.x) &&
        Number.isFinite(posRecord.y)
      ) {
        position = { x: posRecord.x, y: posRecord.y };
      }
    }
    return {
      position,
      minimized: record.minimized === true,
    };
  } catch {
    return { position: null, minimized: false };
  }
}

export function saveFloatingAssistantUiPrefs(
  storage: Pick<Storage, "setItem"> | null,
  prefs: FloatingAssistantUiPrefs,
): void {
  if (storage === null) return;
  try {
    storage.setItem(FLOATING_ASSISTANT_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore quota / private-mode storage errors.
  }
}
