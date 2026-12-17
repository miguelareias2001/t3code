import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2SummarizeAttentionInput,
  type OrchestrationV2SummarizeAttentionResult,
  type OrchestrationV2TurnItem,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class ThreadAttentionSummaryService extends Context.Service<
  ThreadAttentionSummaryService,
  {
    readonly summarize: (
      input: OrchestrationV2SummarizeAttentionInput,
    ) => Effect.Effect<
      OrchestrationV2SummarizeAttentionResult,
      OrchestratorV2Error | ProjectStore.ProjectStoreV2Error | ServerSettingsError
    >;
  }
>()("t3/orchestration-v2/ThreadAttentionSummaryService") {}

const MAX_CACHE_ENTRIES = 200;
const SUMMARY_TIMEOUT = "15 seconds";
const MAX_FALLBACK_LENGTH = 180;
const MAX_MESSAGE_SNIPPET = 800;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxLength: number): string {
  const cleaned = collapseWhitespace(text);
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

interface AttentionContext {
  readonly effectiveKind: string;
  readonly promptContext: string;
  readonly fallbackSummary: string;
}

function buildAttentionContext(input: {
  readonly requestedKind: OrchestrationV2SummarizeAttentionInput["attentionKind"];
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): AttentionContext {
  const pendingRequests = input.runtimeRequests.filter((request) => request.status === "pending");
  const pendingApproval = pendingRequests.find(
    (request) =>
      request.kind !== "user_input" &&
      request.kind !== "auth_refresh" &&
      request.kind !== "dynamic_tool_call",
  );
  const pendingUserInput = pendingRequests.find((request) => request.kind === "user_input");
  const latestRun = input.runs.at(-1);
  const completedMessages = input.messages.filter(
    (message) => !message.streaming && (message.role === "user" || message.role === "assistant"),
  );
  const recentMessages = completedMessages.slice(-4);
  const lastAssistant = [...completedMessages]
    .reverse()
    .find((message) => message.role === "assistant" && message.text.trim().length > 0);

  const sections: Array<string> = [];
  let effectiveKind: string = input.requestedKind ?? "completed";
  let fallbackSummary = "Session is waiting for your review.";

  if (pendingApproval !== undefined) {
    effectiveKind = "approval";
    const item = [...input.turnItems]
      .reverse()
      .find(
        (candidate) =>
          candidate.type === "approval_request" && candidate.requestId === pendingApproval.id,
      );
    const detail = item?.type === "approval_request" ? item.prompt : undefined;
    const reason = item?.type === "approval_request" ? item.reason : undefined;
    const appName = item?.type === "approval_request" ? item.appName : undefined;
    sections.push(
      [
        `Pending approval (${pendingApproval.kind}):`,
        ...(appName ? [`App: ${appName}`] : []),
        ...(detail ? [`Action: ${truncateText(detail, 600)}`] : []),
        ...(reason ? [`Reason: ${truncateText(reason, 400)}`] : []),
      ].join("\n"),
    );
    const fallbackDetail = detail || reason || appName;
    fallbackSummary = fallbackDetail
      ? `Needs approval: ${truncateText(fallbackDetail, MAX_FALLBACK_LENGTH - 16)}`
      : "Needs your approval to continue.";
  } else if (pendingUserInput !== undefined) {
    effectiveKind = "input";
    const item = [...input.turnItems]
      .reverse()
      .find(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === pendingUserInput.id,
      );
    const questions = item?.type === "user_input_request" ? item.questions : [];
    const formattedQuestions = questions.map((question) => {
      const options =
        question.options.length > 0
          ? ` (options: ${question.options.map((option) => option.label).join(", ")})`
          : "";
      return `- ${question.header}: ${question.question}${options}`;
    });
    if (formattedQuestions.length > 0) {
      sections.push(`Pending user questions:\n${formattedQuestions.join("\n")}`);
    }
    const firstQuestion = questions[0];
    fallbackSummary = firstQuestion
      ? `Needs your answer: ${truncateText(firstQuestion.question || firstQuestion.header, MAX_FALLBACK_LENGTH - 19)}`
      : "Waiting for your input to continue.";
  } else if (input.requestedKind === "failed" || latestRun?.status === "failed") {
    effectiveKind = "failed";
    const errorItem = [...input.turnItems]
      .reverse()
      .find((candidate) => candidate.type === "error");
    const errorText =
      errorItem !== undefined && "message" in errorItem && typeof errorItem.message === "string"
        ? errorItem.message
        : undefined;
    if (errorText) {
      sections.push(`Latest error:\n${truncateText(errorText, 600)}`);
    }
    fallbackSummary = errorText
      ? `Run failed: ${truncateText(errorText, MAX_FALLBACK_LENGTH - 12)}`
      : lastAssistant
        ? `Run failed: ${truncateText(lastAssistant.text, MAX_FALLBACK_LENGTH - 12)}`
        : "The latest run failed and needs your attention.";
  } else if (input.requestedKind === "limited") {
    effectiveKind = "limited";
    fallbackSummary = "Usage limit reached. Open the thread to switch models or resume later.";
  } else {
    effectiveKind = input.requestedKind ?? "completed";
    if (effectiveKind === "approval") {
      fallbackSummary = "Needs your approval to continue.";
    } else if (effectiveKind === "input" || effectiveKind === "action") {
      fallbackSummary = "Waiting for your input to continue.";
    } else if (effectiveKind === "request") {
      fallbackSummary = "A guest request is waiting for your review.";
    } else {
      fallbackSummary = lastAssistant
        ? truncateText(lastAssistant.text, MAX_FALLBACK_LENGTH)
        : "Finished and ready for your review.";
    }
  }

  if (recentMessages.length > 0) {
    const transcript = recentMessages
      .map(
        (message) =>
          `${message.role === "user" ? "User" : "Assistant"}: ${truncateText(message.text, MAX_MESSAGE_SNIPPET)}`,
      )
      .join("\n");
    sections.push(`Recent messages:\n${transcript}`);
  }

  return {
    effectiveKind,
    promptContext: sections.join("\n\n"),
    fallbackSummary,
  };
}

function computeCacheKey(input: {
  readonly threadId: string;
  readonly requestedKind: string | undefined;
  readonly locale: string | undefined;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly updatedAt: DateTime.Utc;
}): string {
  const pendingIds = input.runtimeRequests
    .filter((request) => request.status === "pending")
    .map((request) => request.id)
    .toSorted()
    .join(",");
  const latestRun = input.runs.at(-1);
  const lastMessage = [...input.messages]
    .reverse()
    .find(
      (message) => !message.streaming && (message.role === "user" || message.role === "assistant"),
    );
  const activityToken =
    pendingIds.length > 0
      ? `req:${pendingIds}`
      : `run:${latestRun?.id ?? "none"}:${latestRun?.status ?? "none"}:msg:${lastMessage?.id ?? "none"}:at:${DateTime.formatIso(input.updatedAt)}`;
  return `${input.threadId}|${activityToken}|${input.requestedKind ?? ""}|${input.locale ?? ""}`;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const cacheRef = yield* Ref.make(new Map<string, OrchestrationV2SummarizeAttentionResult>());

  const writeCache = (key: string, value: OrchestrationV2SummarizeAttentionResult) =>
    Ref.update(cacheRef, (current) => {
      const next = new Map(current);
      next.delete(key);
      next.set(key, value);
      if (next.size > MAX_CACHE_ENTRIES) {
        const oldestKey = next.keys().next().value;
        if (oldestKey !== undefined) next.delete(oldestKey);
      }
      return next;
    });

  const summarize: ThreadAttentionSummaryService["Service"]["summarize"] = Effect.fn(
    "ThreadAttentionSummaryService.summarize",
  )(function* (input) {
    const records = yield* threads.getThreadRecords(input.threadId, [
      "messages",
      "runs",
      "runtimeRequests",
      "turnItems",
    ]);
    const cacheKey = computeCacheKey({
      threadId: input.threadId,
      requestedKind: input.attentionKind,
      locale: input.locale,
      runtimeRequests: records.runtimeRequests,
      runs: records.runs,
      messages: records.messages,
      updatedAt: records.thread.updatedAt,
    });
    const cached = (yield* Ref.get(cacheRef)).get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const context = buildAttentionContext({
      requestedKind: input.attentionKind,
      runtimeRequests: records.runtimeRequests,
      turnItems: records.turnItems,
      runs: records.runs,
      messages: records.messages,
    });

    if (context.promptContext.trim().length === 0) {
      const fallbackResult: OrchestrationV2SummarizeAttentionResult = {
        summary: context.fallbackSummary,
        cacheKey,
        source: "fallback",
      };
      yield* writeCache(cacheKey, fallbackResult);
      return fallbackResult;
    }

    const project = yield* projects.get(records.thread.projectId);
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      records.thread.projectId,
    ).settings;

    const worktreePath = records.thread.worktreePath;
    const worktreeExists =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
    const cwd = worktreeExists
      ? worktreePath
      : Option.isSome(project)
        ? project.value.workspaceRoot
        : process.cwd();

    const result = yield* textGeneration
      .generateAttentionSummary({
        cwd,
        threadTitle: records.thread.title,
        attentionKind: context.effectiveKind,
        context: context.promptContext,
        locale: input.locale,
        modelSelection: settings.textGenerationModelSelection,
        projectId: records.thread.projectId,
        responseTimeout: SUMMARY_TIMEOUT,
      })
      .pipe(
        timeoutResponse({
          operation: "generateAttentionSummary",
          responseTimeout: SUMMARY_TIMEOUT,
        }),
        Effect.map((generated): OrchestrationV2SummarizeAttentionResult => ({
          summary: generated.summary,
          cacheKey,
          source: "model",
        })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logDebug("Attention summary generation fell back to deterministic text", {
                threadId: input.threadId,
                cause,
              }).pipe(
                Effect.as({
                  summary: context.fallbackSummary,
                  cacheKey,
                  source: "fallback" as const,
                }),
              ),
        ),
      );

    yield* writeCache(cacheKey, result);
    return result;
  });

  return ThreadAttentionSummaryService.of({ summarize });
});

export const layer = Layer.effect(ThreadAttentionSummaryService, make);
