import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Exit from "effect/Exit";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import {
  FloatingAttentionAssistantOverlay,
  type SummarizeAttentionFn,
} from "./FloatingAttentionAssistant";
import { FLOATING_ASSISTANT_STORAGE_KEY } from "./FloatingAttentionAssistant.logic";

const ENV_ID = EnvironmentId.make("env-browser");
const PROJECT_ID = ProjectId.make("project-browser");

function makeApprovalThread(id: string, title: string): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title,
    createdAt: "2026-06-20T10:00:00.000Z",
    updatedAt: "2026-06-20T10:05:00.000Z",
    archivedAt: null,
    lastVisitedAt: undefined,
    pinned: false,
    snoozedAt: null,
    snoozedUntil: null,
    hasPendingApprovals: true,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingBackgroundTasks: [],
    runtime: null,
    latestRun: {
      runId: RunId.make(`run-${id}`),
      status: "running",
      requestedAt: "2026-06-20T10:00:00.000Z",
      startedAt: "2026-06-20T10:00:01.000Z",
      completedAt: null,
      assistantMessageId: null,
    },
    source: {
      id: ThreadId.make(id),
      projectId: PROJECT_ID,
      title,
      createdAt: "2026-06-20T10:00:00.000Z",
      updatedAt: "2026-06-20T10:05:00.000Z",
      archivedAt: null,
      pendingRuntimeRequest: { id: `req-${id}`, kind: "command" },
      pendingBackgroundTasks: [],
      lineage: { kind: "root" },
    } as unknown as EnvironmentThreadShell["source"],
  } as unknown as EnvironmentThreadShell;
}

describe("FloatingAttentionAssistant", () => {
  it("shows summary for an attention thread and navigates directly on click", async () => {
    window.localStorage.removeItem(FLOATING_ASSISTANT_STORAGE_KEY);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      floatingAssistantEnabled: true,
      language: "en",
    });
    const summarizeAttention = vi.fn<SummarizeAttentionFn>(() =>
      Promise.resolve(
        Exit.succeed({
          summary: "Approve running database migrations before deploying.",
          cacheKey: "k1",
          source: "model" as const,
        }),
      ),
    );

    await using screen = await render(
      <FloatingAttentionAssistantOverlay
        threads={[makeApprovalThread("thread-alpha", "Deploy database")]}
        summarizeAttention={summarizeAttention}
      />,
      { router: "/" },
    );

    await expect.element(screen.getByTestId("floating-attention-badge")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("floating-attention-summary"))
      .toHaveTextContent("Approve running database migrations before deploying.");
    expect(summarizeAttention).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByTestId("floating-attention-go-button"));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/env-browser/thread-alpha");
    });
  });

  it("cycles between multiple attention threads", async () => {
    window.localStorage.removeItem(FLOATING_ASSISTANT_STORAGE_KEY);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      floatingAssistantEnabled: true,
      language: "en",
    });
    const summarizeAttention = vi.fn<SummarizeAttentionFn>(({ input }) =>
      Promise.resolve(
        Exit.succeed({
          summary: `Summary for ${input.threadId}`,
          cacheKey: input.threadId,
          source: "model" as const,
        }),
      ),
    );

    await using screen = await render(
      <FloatingAttentionAssistantOverlay
        threads={[
          makeApprovalThread("thread-1", "First task"),
          makeApprovalThread("thread-2", "Second task"),
        ]}
        summarizeAttention={summarizeAttention}
      />,
      { router: "/" },
    );

    await expect.element(screen.getByTestId("floating-attention-badge")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("floating-attention-summary"))
      .toHaveTextContent("Summary for thread-1");

    await userEvent.click(screen.getByRole("button", { name: "Next thread" }));
    await expect
      .element(screen.getByTestId("floating-attention-summary"))
      .toHaveTextContent("Summary for thread-2");
  });

  it("still displays an in-flight summary after a re-render while loading", async () => {
    window.localStorage.removeItem(FLOATING_ASSISTANT_STORAGE_KEY);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      floatingAssistantEnabled: true,
      language: "en",
    });
    let resolveSummary!: (value: Awaited<ReturnType<SummarizeAttentionFn>>) => void;
    const summarizeAttention = vi.fn<SummarizeAttentionFn>(
      () =>
        new Promise((resolve) => {
          resolveSummary = resolve;
        }),
    );

    const thread = makeApprovalThread("thread-rerender", "Build release");
    await using screen = await render(
      <FloatingAttentionAssistantOverlay
        threads={[thread]}
        summarizeAttention={summarizeAttention}
      />,
      { router: "/" },
    );

    await expect
      .element(screen.getByTestId("floating-attention-summary"))
      .toHaveTextContent("Summarizing what this session needs…");

    // Trigger a re-render (e.g. window resize) while the RPC is still in flight.
    window.dispatchEvent(new Event("resize"));
    resolveSummary(
      Exit.succeed({
        summary: "Approve signing the release artifact.",
        cacheKey: "k-rerender",
        source: "model" as const,
      }),
    );

    await expect
      .element(screen.getByTestId("floating-attention-summary"))
      .toHaveTextContent("Approve signing the release artifact.");
    expect(summarizeAttention).toHaveBeenCalledTimes(1);
  });
});
