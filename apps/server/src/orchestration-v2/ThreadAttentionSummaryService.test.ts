import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadAttentionSummary from "./ThreadAttentionSummaryService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:attention-summary");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in attention summary tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly generateAttentionSummary?: TextGeneration.TextGeneration["Service"]["generateAttentionSummary"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generateAttentionSummary = vi.fn(
    options.generateAttentionSummary ??
      (() => Effect.succeed({ summary: "Approve the migration command to finish the fix." })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-attention-summary" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateAttentionSummary },
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));

  return {
    layer: Layer.mergeAll(layerOrchestrator, layerProject, layerDatabase),
    generateAttentionSummary,
  };
}

function createThreadWithMessage(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly text: string;
  readonly suffix: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`cmd:create:${input.suffix}`),
      threadId: input.threadId,
      projectId,
      title: input.title,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:msg:${input.suffix}`),
      threadId: input.threadId,
      messageId: MessageId.make(`msg:${input.suffix}`),
      text: input.text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

describe("ThreadAttentionSummaryService", () => {
  it.effect("summarizes via TextGeneration and caches repeated requests for the same state", () => {
    const harness = makeHarness();
    const threadId = ThreadId.make("thread:summary-cache");
    return Effect.gen(function* () {
      yield* createThreadWithMessage({
        threadId,
        title: "Database migration",
        text: "Please run the database migration script and confirm the schema.",
        suffix: "1",
      });
      const service = yield* ThreadAttentionSummary.ThreadAttentionSummaryService;

      const first = yield* service.summarize({
        threadId,
        attentionKind: "approval",
        locale: "pt-BR",
      });
      const second = yield* service.summarize({
        threadId,
        attentionKind: "approval",
        locale: "pt-BR",
      });

      assert.strictEqual(first.source, "model");
      assert.strictEqual(first.summary, "Approve the migration command to finish the fix.");
      assert.strictEqual(second.cacheKey, first.cacheKey);
      assert.strictEqual(second.summary, first.summary);
      assert.strictEqual(harness.generateAttentionSummary.mock.calls.length, 1);

      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:msg:2"),
        threadId,
        messageId: MessageId.make("msg:2"),
        text: "Also check the rollback plan.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const third = yield* service.summarize({
        threadId,
        attentionKind: "approval",
        locale: "pt-BR",
      });
      assert.notStrictEqual(third.cacheKey, first.cacheKey);
      assert.strictEqual(harness.generateAttentionSummary.mock.calls.length, 2);
    }).pipe(Effect.provide(Layer.merge(harness.layer, NodeServices.layer)));
  });

  it.effect("returns a deterministic fallback when text generation fails", () => {
    const harness = makeHarness({
      generateAttentionSummary: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateAttentionSummary",
            detail: "Model offline",
          }),
        ),
    });
    const threadId = ThreadId.make("thread:summary-fallback");
    return Effect.gen(function* () {
      yield* createThreadWithMessage({
        threadId,
        title: "Build failure",
        text: "Fix the failing unit test in auth.",
        suffix: "fallback-1",
      });
      const service = yield* ThreadAttentionSummary.ThreadAttentionSummaryService;

      const result = yield* service.summarize({
        threadId,
        attentionKind: "failed",
      });

      assert.strictEqual(result.source, "fallback");
      assert.isTrue(result.summary.length > 0);
      assert.strictEqual(harness.generateAttentionSummary.mock.calls.length, 1);
    }).pipe(Effect.provide(Layer.merge(harness.layer, NodeServices.layer)));
  });
});
