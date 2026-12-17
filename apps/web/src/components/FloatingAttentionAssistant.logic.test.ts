import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clampFloatingPosition,
  collectAttentionThreads,
  defaultFloatingPosition,
  resolvePopoverHorizontalOffset,
  resolvePopoverPlacement,
} from "./FloatingAttentionAssistant.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const base: EnvironmentThreadShell = {
    id: ThreadId.make(id),
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    createdAt: "2026-06-20T10:00:00.000Z",
    updatedAt: "2026-06-20T10:05:00.000Z",
    archivedAt: null,
    lastVisitedAt: undefined,
    pinned: false,
    snoozedAt: null,
    snoozedUntil: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingBackgroundTasks: [],
    runtime: null,
    latestRun: {
      runId: RunId.make(`run-${id}`),
      status: "completed",
      requestedAt: "2026-06-20T10:00:00.000Z",
      startedAt: "2026-06-20T10:00:01.000Z",
      completedAt: "2026-06-20T10:05:00.000Z",
      assistantMessageId: null,
    },
    source: {
      id: ThreadId.make(id),
      projectId: PROJECT_ID,
      title: `Thread ${id}`,
      createdAt: "2026-06-20T10:00:00.000Z",
      updatedAt: "2026-06-20T10:05:00.000Z",
      archivedAt: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      lineage: { kind: "root" },
    } as unknown as EnvironmentThreadShell["source"],
  } as unknown as EnvironmentThreadShell;

  return {
    ...base,
    ...overrides,
    source: {
      ...base.source,
      ...overrides.source,
    },
  };
}

describe("collectAttentionThreads", () => {
  const nowMs = Date.parse("2026-06-20T10:10:00.000Z");

  it("collects approval, input, failed, and unread completed threads ordered by priority", () => {
    const approvalThread = makeThread("approval", {
      hasPendingApprovals: true,
      latestRun: {
        runId: RunId.make("run-approval"),
        status: "running",
        requestedAt: "2026-06-20T10:00:00.000Z",
        startedAt: "2026-06-20T10:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      source: {
        pendingRuntimeRequest: { id: "req-approval", kind: "command" },
      } as unknown as EnvironmentThreadShell["source"],
    });
    const inputThread = makeThread("input", {
      hasPendingUserInput: true,
      latestRun: {
        runId: RunId.make("run-input"),
        status: "running",
        requestedAt: "2026-06-20T10:00:00.000Z",
        startedAt: "2026-06-20T10:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      source: {
        pendingRuntimeRequest: { id: "req-input", kind: "user_input" },
      } as unknown as EnvironmentThreadShell["source"],
    });
    const failedThread = makeThread("failed", {
      latestRun: {
        runId: RunId.make("run-failed"),
        status: "failed",
        requestedAt: "2026-06-20T10:00:00.000Z",
        startedAt: "2026-06-20T10:00:01.000Z",
        completedAt: "2026-06-20T10:06:00.000Z",
        assistantMessageId: null,
      },
    });
    const unreadCompleted = makeThread("done-unread", {
      lastVisitedAt: "2026-06-20T10:01:00.000Z",
    });
    const readCompleted = makeThread("done-read", {
      lastVisitedAt: "2026-06-20T10:09:00.000Z",
    });

    const items = collectAttentionThreads({
      threads: [unreadCompleted, failedThread, readCompleted, inputThread, approvalThread],
      activeThread: {},
      isPoppedOut: () => false,
      isPopoutFocused: () => false,
      localVisitedAtByKey: {},
      nowMs,
    });

    expect(items.map((item) => [item.threadId, item.kind])).toEqual([
      ["approval", "approval"],
      ["input", "input"],
      ["failed", "failed"],
      ["done-unread", "completed"],
    ]);
    expect(items[0]?.attentionKey).toBe("approval:req-approval");
  });

  it("excludes snoozed, archived, and currently focused active threads", () => {
    const snoozed = makeThread("snoozed", {
      snoozedAt: "2026-06-20T10:00:00.000Z",
      snoozedUntil: "2026-06-20T12:00:00.000Z",
    });
    const archived = makeThread("archived", {
      archivedAt: "2026-06-20T10:06:00.000Z",
    });
    const active = makeThread("active", {
      hasPendingApprovals: true,
    });
    const visible = makeThread("visible", {
      hasPendingApprovals: true,
    });
    const seenFailed = makeThread("seen-failed", {
      lastVisitedAt: "2026-06-20T10:07:00.000Z",
      latestRun: {
        runId: RunId.make("run-seen-failed"),
        status: "failed",
        requestedAt: "2026-06-20T10:00:00.000Z",
        startedAt: "2026-06-20T10:00:01.000Z",
        completedAt: "2026-06-20T10:06:00.000Z",
        assistantMessageId: null,
      },
    });

    const items = collectAttentionThreads({
      threads: [snoozed, archived, active, seenFailed, visible],
      activeThread: { environmentId: ENV_ID, threadId: ThreadId.make("active") },
      isPoppedOut: () => false,
      isPopoutFocused: () => false,
      localVisitedAtByKey: {},
      nowMs,
    });

    expect(items.map((item) => item.threadId)).toEqual(["visible"]);
  });
});

describe("floating positioning helpers", () => {
  it("clamps coordinates to the viewport with margin", () => {
    const viewport = { width: 800, height: 600 };
    expect(clampFloatingPosition({ x: -50, y: 999 }, viewport)).toEqual({
      x: 16,
      y: 600 - 52 - 16,
    });
    expect(defaultFloatingPosition(viewport)).toEqual({
      x: 800 - 52 - 16,
      y: 600 - 52 - 16,
    });
  });

  it("flips popover placement and clamps horizontal offset inside narrow viewports", () => {
    const viewport = { width: 1000, height: 800 };
    expect(resolvePopoverPlacement({ x: 900, y: 700 }, viewport)).toEqual({
      vertical: "top",
      horizontal: "right",
    });
    expect(resolvePopoverPlacement({ x: 40, y: 40 }, viewport)).toEqual({
      vertical: "bottom",
      horizontal: "left",
    });

    const narrow = { width: 480, height: 700 };
    const offsetNearCenter = resolvePopoverHorizontalOffset({ x: 220, y: 600 }, narrow);
    expect(220 + offsetNearCenter).toBeGreaterThanOrEqual(16);
    expect(220 + offsetNearCenter + 320).toBeLessThanOrEqual(narrow.width - 16);
  });
});
