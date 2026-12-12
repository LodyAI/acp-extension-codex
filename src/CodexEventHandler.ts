import {LODY_EXTENSION_METHODS, type LodyPromptSuggestion} from "acp-extension-core";
import {CodexSubagentEventRouter} from "./subagents/CodexSubagentEventRouter";
import {randomUUID} from "node:crypto";
import type {RateLimitSnapshot} from "./app-server/v2";
import type {
    ServerNotification
} from "./app-server";
import type {
    SessionFailure,
    SessionFailureAction,
    SessionFailureCategory,
    SessionState,
} from "./CodexAcpServer";
import {type Error as AcpError, type PlanEntry, RequestError} from "@agentclientprotocol/sdk/unstable";
import {ACPSessionConnection, type AcpClientConnection, type UpdateSessionEvent} from "./ACPSessionConnection";
import {
    withLodyMetadata,
    ACP_EXT_SESSION_RATE_LIMITS_METHOD,
    ACP_EXT_SESSION_USAGE_UPDATE_METHOD,
    type SessionRateLimitsExtNotification,
} from "./AcpExtensions";
import {type AccountQuota, isQuotaExceeded, QuotaExceededError} from "./AccountQuota";
import {normalizeSessionTitle} from "./SessionTitle";
import type {
    AgentMessageDeltaNotification,
    CodexErrorInfo,
    ConfigWarningNotification,
    DeprecationNoticeNotification,
    ErrorNotification,
    HookCompletedNotification,
    HookEventName,
    ItemCompletedNotification,
    ItemStartedNotification,
    PlanDeltaNotification,
    ThreadItem,
    ModelReroutedNotification,
    ReasoningSummaryPartAddedNotification,
    ReasoningSummaryTextDeltaNotification,
    ReasoningTextDeltaNotification,
    ThreadGoalClearedNotification,
    ThreadGoalUpdatedNotification,
    ThreadTokenUsageUpdatedNotification,
    Turn,
    TurnDiffUpdatedNotification,
    TurnPlanUpdatedNotification,
    WarningNotification
} from "./app-server/v2";
import {toTokenCount} from "./TokenCount";
import {CodexTurnUsage} from "./CodexUsage";
import {
    commandExecutionUsesTerminalOutput,
    createCommandExecutionUpdate,
    createContextCompactionCompleteUpdate,
    createContextCompactionStartUpdate,
    createDynamicToolCallUpdate,
    createFileChangeUpdate,
    createGuardianApprovalReviewToolCall,
    createGuardianApprovalReviewToolCallUpdate,
    createImageGenerationCompleteUpdate,
    createImageGenerationStartUpdate,
    createImageGenerationUpdate,
    createImageViewUpdate,
    createMcpRawInput,
    createMcpRawOutput,
    createFuzzyFileSearchComplete,
    createFuzzyFileSearchStartOrUpdate,
    createMcpToolCallUpdate,
    createWebSearchCompleteUpdate,
    createWebSearchStartUpdate,
    fuzzyFileSearchToolCallId,
} from "./CodexToolCallMapper";
import {commandToolName, functionToolName} from "./ToolCallName";
import {createTerminalOutputMeta, type TerminalOutputMode} from "./TerminalOutputMode";
import {ReasoningSummaryFilter, sanitizeReasoningParts} from "./ReasoningText";
import {
    createCodexAgentMessageMeta,
    createCodexMessagePhaseMeta,
    createAgentTextMessageChunk,
    createAgentTextThoughtChunk,
} from "./ContentChunks";
import {sameThreadGoalSnapshot, type ThreadGoalSnapshot, toThreadGoalSnapshot} from "./ThreadGoalSnapshot";
import {toLodyRateLimit} from "./LodyRateLimits";
import { stripShellPrefix } from "./CommandUtils";
import {AcpToolCallRenderer} from "./tool-calls/AcpToolCallRenderer";
import {commandUsesTerminal} from "./tool-calls/reporters/CommandReporter";
import {CompactionReporter} from "./tool-calls/reporters/CompactionReporter";
import {DynamicToolReporter} from "./tool-calls/reporters/DynamicToolReporter";
import {FileChangeReporter} from "./tool-calls/reporters/FileChangeReporter";
import {AgentMessageTextStream, renderAgentMessageText} from "./agent-message-text/AgentMessageText";
import {CodexItemStreamState} from "./CodexItemStreamState";
import {PLAIN_TOOL_CALL_ITEM_TYPES} from "./CodexSessionToolCalls";
import {ImageGenerationReporter} from "./tool-calls/reporters/ImageGenerationReporter";
import {ImageViewReporter} from "./tool-calls/reporters/ImageViewReporter";
import {McpToolReporter} from "./tool-calls/reporters/McpToolReporter";
import {WebSearchReporter} from "./tool-calls/reporters/WebSearchReporter";
import {CodexPlanStream, structuredPlanUpdate} from "./CodexPlanStream";
import {isWorkspaceRoutingUnavailableMessage} from "./CodexThreadErrors";
import {
    createMessagePhaseMeta,
} from "./ContentChunks";
import {goalSessionInfoUpdate} from "./ThreadGoalSnapshot";
import {logger} from "./Logger";
import {recordOrNull} from "./permissions/json";
import {
    AIR_EXTENSION_VERSION,
    AIR_EXTENSION_VERSION_KEY,
    AIR_META_KEY,
    AIR_SESSION_FAILURE_KEY,
    JETBRAINS_META_KEY,
    withAirMetadata,
} from "./AirExtension";
import type {SubagentEventRouter} from "./subagents/SubagentEventRouter";
import {StandardSubagentEventRouter} from "./subagents/StandardSubagentEventRouter";
import type {SubagentState} from "./subagents/AcpSubagents";
import {mergeRateLimitSnapshot} from "./RateLimitsMap";
import {AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES} from "./AgentFileChangeReport";

import {sanitizeProviderErrorText} from "./ProviderErrorText";
export {sanitizeProviderErrorText} from "./ProviderErrorText";
import {createSessionNotice} from "./SessionNotice";
import {isStaleAutomaticTitleEcho} from "./SessionIndexTitles";
import {readableServiceErrorMessage, userFacingFailureMessage} from "./ServiceErrorMessage";

export { stripShellPrefix };

export type CompletedPlan = {
    itemId: string;
    text: string;
};

type CodexFailureKind =
    | "transport_lost" | "auth_required" | "rate_limited" | "quota_exhausted" | "overloaded"
    | "context_exhausted" | "budget_exhausted" | "policy_denied" | "bad_request"
    | "provider_error" | "internal_error";

type SessionFailurePolicy = {
    category: SessionFailureCategory;
    actions: SessionFailureAction[];
};

const MAX_SESSION_FAILURE_TITLE_LENGTH = 240;

const SESSION_FAILURE_POLICY: Record<CodexFailureKind, SessionFailurePolicy> = {
    transport_lost: {
        category: "connection",
        actions: ["retry", "new_session"],
    },
    auth_required: {
        category: "access",
        actions: ["login"],
    },
    rate_limited: {
        category: "limit",
        actions: ["retry"],
    },
    quota_exhausted: {
        category: "limit",
        actions: [],
    },
    overloaded: {
        category: "service",
        actions: ["retry"],
    },
    context_exhausted: {
        category: "limit",
        actions: ["new_session"],
    },
    budget_exhausted: {
        category: "limit",
        actions: ["new_session"],
    },
    policy_denied: {
        category: "request",
        actions: [],
    },
    bad_request: {
        category: "request", actions: [],
    },
    provider_error: {
        category: "service",
        actions: ["retry"],
    },
    internal_error: {
        category: "service",
        actions: ["retry", "new_session"],
    },
};

/**
 * Records sharing an id form one logical banner whose revisions must increase; a new id restarts at 1.
 */
function nextSessionFailureRevision(previous: SessionFailure | undefined, id: string): number {
    return previous?.id === id ? previous.revision + 1 : 1;
}

type StringCodexErrorInfo = Extract<CodexErrorInfo, string>;
type StructuredCodexErrorInfo = Exclude<CodexErrorInfo, string>;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type StructuredCodexErrorKind = KeysOfUnion<StructuredCodexErrorInfo>;

/**
 * Known error codes map to ACP categories; extensible upstream codes fall back to provider_error.
 */
const STRING_CODEX_ERROR_CATEGORIES: Partial<Record<StringCodexErrorInfo, CodexFailureKind>> = {
    contextWindowExceeded: "context_exhausted",
    sessionBudgetExceeded: "budget_exhausted",
    usageLimitExceeded: "quota_exhausted",
    apiKeySpendLimitExceeded: "quota_exhausted",
    projectSpendLimitExceeded: "quota_exhausted",
    organizationSpendLimitExceeded: "quota_exhausted",
    rateLimitExceeded: "rate_limited",
    flexUnavailable: "provider_error",
    serverOverloaded: "overloaded",
    cyberPolicy: "policy_denied",
    misalignmentPolicyViolation: "policy_denied",
    tooManyDenials: "provider_error",
    internalServerError: "internal_error",
    unauthorized: "auth_required",
    badRequest: "bad_request",
    threadRollbackFailed: "provider_error",
    sandboxError: "provider_error",
    other: "provider_error",
} satisfies Record<StringCodexErrorInfo, CodexFailureKind>;

const STRUCTURED_CODEX_ERROR_CATEGORIES: Partial<Record<StructuredCodexErrorKind, CodexFailureKind>> = {
    httpConnectionFailed: "transport_lost",
    responseStreamConnectionFailed: "transport_lost",
    responseStreamDisconnected: "transport_lost",
    responseTooManyFailedAttempts: "transport_lost",
    activeTurnNotSteerable: "provider_error",
} satisfies Record<StructuredCodexErrorKind, CodexFailureKind>;

/** Prompt failures already published as structured metadata. */
const reportedFailures = new WeakSet<RequestError>();

/** Avoid publishing a second control-plane error after a v2 prompt was accepted. */
export function failureWasReported(error: unknown): boolean {
    return error instanceof RequestError && reportedFailures.has(error);
}

/** What a hook of the event blocks, for the title of its notice. */
function hookBlockTarget(eventName: HookEventName): string {
    switch (eventName) {
        case "userPromptSubmit":
            return "the prompt";
        case "preToolUse":
        case "permissionRequest":
            return "the tool call";
        case "postToolUse":
            return "the tool result";
        case "preModelRequest":
            return "the model request";
        case "preCompact":
            return "the compaction";
        case "subagentStart":
            return "the subagent";
        case "postModelRequest":
        case "postCompact":
        case "sessionStart":
        case "sessionEnd":
        case "subagentStop":
        case "stop":
        case "interrupt":
            return "the request";
    }
}

/**
 * Numbers failure and advisory ids for the adapter process. Each prompt gets its own event handler, so the counter
 * must outlive a handler: otherwise the first advisory of every prompt gets the same id and revision.
 */
export class SessionFailureIds {
    private next = 1;

    constructor(private readonly epoch: string) {}

    allocate(): string {
        return `${this.epoch}:${this.next++}`;
    }
}

export class CodexEventHandler {

    private static readonly PLAN_UPDATE_INTERVAL_MS = 150;

    private readonly connection: AcpClientConnection;
    private readonly sessionState: SessionState;
    private readonly supportsTypedSessionFailures: boolean;
    private readonly sessionFailureIds: SessionFailureIds;
    private readonly pendingErrors: ErrorNotification[] = [];
    private readonly failuresById = new Map<string, SessionFailure>();
    private readonly activeFailureIdByScope = new Map<string, string>();
    private readonly failureTurnIdById = new Map<string, string | undefined>();
    private readonly allocatedFailureScopes = new Set<string>();
    private lastSessionNotice: {key: string; failure: SessionFailure} | undefined;
    private failure: RequestError | null = null;
    private terminalTurnError: {turnId: string; error: ErrorNotification["error"]} | null = null;
    private completedPlan: CompletedPlan | null = null;
    private readonly session: ACPSessionConnection;
    private readonly renderer: AcpToolCallRenderer;
    private readonly itemStreams = new CodexItemStreamState();
    private readonly plans: CodexPlanStream;
    private disposed = false;
    private readonly turnDiffs = new Map<string, string>();
    private readonly oversizedTurnDiffs = new Set<string>();
    /** Latest diff of each subagent turn, keyed by child thread and turn; `null` marks an oversized diff. */
    private readonly childTurnDiffs = new Map<string, {rootTurnId: string; diff: string | null}>();
    /** The last root turn that ended, for subagent turns that outlive it. */
    private latestRootTurnId: string | null = null;
    private readonly collectTurnDiffs: boolean;
    private readonly subagents: SubagentEventRouter;

    constructor(
        connection: AcpClientConnection,
        sessionState: SessionState,
        supportsTypedSessionFailures = false,
        sessionFailureIds: SessionFailureIds = new SessionFailureIds(randomUUID()),
        subagents: SubagentEventRouter = new CodexSubagentEventRouter(
            sessionState.sessionId,
            false,
            new ACPSessionConnection(connection, sessionState.sessionId),
        ),
        collectTurnDiffs = false,
        private readonly supportsCompaction = false,
        private readonly supportsNotices = false,
        private readonly accountQuota?: AccountQuota,
    ) {
        connection = subagents.connectionForEvents?.(connection) ?? connection;
        this.connection = connection;
        this.sessionState = sessionState;
        this.supportsTypedSessionFailures = supportsTypedSessionFailures;
        this.sessionFailureIds = sessionFailureIds;
        this.session = new ACPSessionConnection(connection, sessionState.sessionId);
        this.renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        this.plans = new CodexPlanStream(this.session, sessionState.clientCapabilities);
        this.subagents = subagents;
        this.collectTurnDiffs = collectTurnDiffs;
        if (sessionState.sessionFailure !== undefined) {
            this.failuresById.set(sessionState.sessionFailure.id, sessionState.sessionFailure);
        }
    }

    getFailure(): RequestError | null {
        return this.failure;
    }

    /** Runtime outcomes, not AIR capability negotiation, determine standard v2 failures. */
    getTurnFailure(turn: Turn): AcpError | null {
        if (turn.status !== "failed") return null;
        const error = turn.error ?? (this.terminalTurnError?.turnId === turn.id ? this.terminalTurnError.error : null);
        if (this.isAuthenticationRequiredError(error?.codexErrorInfo ?? null)) {
            return {code: -32000, message: "Authentication required"};
        }
        if (error && isQuotaExceeded(error.codexErrorInfo)) {
            return this.quotaError(this.sanitizeTurnError(error)).toAcpError();
        }
        return {code: -32603, message: sanitizeProviderErrorText(readableServiceErrorMessage(error?.message ?? "Codex turn failed."))};
    }

    private quotaError(error: ErrorNotification["error"], meta?: Record<string, unknown> | null): QuotaExceededError {
        const sanitized = this.sanitizeTurnError(error);
        const data = this.accountQuota?.exceededData(sanitized.codexErrorInfo, this.sessionState.currentModelId);
        return new QuotaExceededError(sanitized.message, data, meta);
    }

    private recordTerminalTurnError(notification: ServerNotification): void {
        if (notification.method === "error" && notification.params.threadId === this.sessionState.sessionId
            && !notification.params.willRetry) {
            this.terminalTurnError = {turnId: notification.params.turnId, error: notification.params.error};
        }
    }

    /** The root turn's diff followed by the diffs of the subagent turns that ran during it. */
    getTurnDiff(turnId: string): string {
        const diffs = [this.turnDiffs.get(turnId) ?? ""];
        for (const child of this.childTurnDiffs.values()) {
            if (child.rootTurnId === turnId && child.diff !== null) diffs.push(child.diff);
        }
        return diffs
            .filter(diff => diff.trim() !== "")
            .reduce((all, diff) => all === "" || all.endsWith("\n") ? all + diff : `${all}\n${diff}`, "");
    }

    isTurnDiffOversized(turnId: string): boolean {
        return this.oversizedTurnDiffs.has(turnId)
            || [...this.childTurnDiffs.values()].some(child => child.rootTurnId === turnId && child.diff === null);
    }

    getTerminalSessionFailureMeta(
        turnId: string | null,
        allowUnattributed = false,
    ): Record<string, unknown> | null {
        const failure = this.sessionState.sessionFailure;
        if (!this.supportsTypedSessionFailures
            || failure === undefined
            || (this.failureTurnIdById.get(failure.id) === undefined
                ? !allowUnattributed
                : turnId === null || this.failureTurnIdById.get(failure.id) !== turnId)) {
            return null;
        }
        return this.createSessionFailureMeta(failure);
    }

    /** Records a prompt failure that Codex did not report as a turn error, titled by {@link userFacingFailureMessage}. */
    recordSyntheticTerminalFailure(kind: "transport_lost" | "internal_error", turnId: string | null, error: unknown): void {
        this.recordSessionFailure(kind, turnId ?? undefined, "error", userFacingFailureMessage(error));
    }

    /**
     * Handles notifications after the prompt-local handler has been disposed. The app-server subscription
     * remains installed until the ACP session closes, so terminal errors need a durable session-level path
     * instead of entering a turn buffer that will never be flushed.
     */
    async handleSessionScopedNotification(notification: ServerNotification): Promise<void> {
        const threadId = (notification.params as {threadId?: unknown}).threadId;
        if (this.subagents instanceof StandardSubagentEventRouter && typeof threadId === "string"
            && threadId !== this.sessionState.sessionId) {
            await this.handleNotification(notification);
            return;
        }
        this.recordTerminalTurnError(notification);
        if (notification.method !== "error") {
            await this.handleNotification(notification);
            return;
        }
        if (!this.supportsTypedSessionFailures) {
            // Preserve the legacy behavior for clients that did not negotiate typed failures.
            await this.handleNotification(notification);
            return;
        }
        const sanitizedParams: ErrorNotification = {
            ...notification.params,
            error: this.sanitizeTurnError(notification.params.error),
        };
        await this.finishCompactionsForNotification({method: "error", params: sanitizedParams});
        if (sanitizedParams.willRetry) {
            await this.publishUpdate(this.createSessionFailureUpdate(this.recordRetryWarning(sanitizedParams, false)));
            return;
        }
        const failure = this.recordSessionFailure(
            this.sessionFailureKind(sanitizedParams.error),
            sanitizedParams.turnId,
            "error",
            sanitizedParams.error.message,
            undefined,
            false,
        );
        await this.publishUpdate(this.createSessionFailureUpdate(failure));
    }

    async flushPendingErrors(): Promise<void> {
        if (this.sessionState.currentTurnId === null || this.pendingErrors.length === 0) {
            return;
        }
        const errors = this.pendingErrors.splice(0);
        for (const error of errors) {
            const update = await this.createErrorEvent(error);
            if (update) {
                await this.publishUpdate(update);
            }
        }
    }

    async flushPendingErrorsAsSessionScoped(): Promise<void> {
        if (!this.supportsTypedSessionFailures || this.pendingErrors.length === 0) {
            return;
        }
        const errors = this.pendingErrors.splice(0);
        for (const error of errors) {
            await this.handleSessionScopedNotification({method: "error", params: error});
        }
    }

    async clearSessionFailure(): Promise<void> {
        const failure = this.sessionState.sessionFailure;
        delete this.sessionState.sessionFailure;
        if (!failure || this.session.protocolVersion !== 2) return;
        await this.session.patchSessionMetadata(metadata => {
            const jetbrains = recordOrNull(metadata[JETBRAINS_META_KEY]);
            const air = recordOrNull(jetbrains?.[AIR_META_KEY]);
            const published = recordOrNull(air?.[AIR_SESSION_FAILURE_KEY]);
            if (!air || published?.["id"] !== failure.id || published?.["revision"] !== failure.revision) return null;
            const {[AIR_SESSION_FAILURE_KEY]: _failure, ...currentAir} = air;
            return {[JETBRAINS_META_KEY]: {...jetbrains, [AIR_META_KEY]: currentAir}};
        });
    }

    async completeSuccessfulTurn(turnId: string | null): Promise<void> {
        this.lastSessionNotice = undefined;
        if (!this.supportsTypedSessionFailures || turnId === null) return;
        const active = this.sessionState.sessionFailure;
        if (active?.id !== this.activeFailureIdByScope.get(turnId) || active?.severity !== "warning") return;
        this.activeFailureIdByScope.delete(turnId);
        await this.clearSessionFailure();
    }

    async handleFailedTurn(turn: Turn): Promise<void> {
        if (turn.status === "failed" && this.isAuthenticationRequiredError(turn.error?.codexErrorInfo ?? null) && !this.sessionState.authConfigured) {
            this.failure = RequestError.authRequired();
            return;
        }
        if (turn.status === "failed" && turn.error && isQuotaExceeded(turn.error.codexErrorInfo)
            && this.failure === null && (!this.supportsTypedSessionFailures || this.session.protocolVersion === 1)) {
            const sanitizedError = this.sanitizeTurnError(turn.error);
            if (this.supportsTypedSessionFailures) {
                this.recordTypedSessionFailure({threadId: this.sessionState.sessionId, turnId: turn.id, error: sanitizedError, willRetry: false});
            }
            this.failure = this.quotaError(sanitizedError, this.getTerminalSessionFailureMeta(turn.id));
            return;
        }
        const activeFailure = this.sessionState.sessionFailure;
        if (!this.supportsTypedSessionFailures
            || turn.status !== "failed"
            || this.failure !== null
            || this.failureTurnIdById.get(activeFailure?.id ?? "") === turn.id && activeFailure?.severity === "error") {
            return;
        }
        const error = this.sanitizeTurnError(turn.error ?? {
            message: "Turn failed",
            codexErrorInfo: null,
            additionalDetails: null,
            misalignment: null,
        });
        if (this.isAuthenticationRequiredError(error.codexErrorInfo) && !this.sessionState.authConfigured) {
            this.failure = RequestError.authRequired();
            return;
        }
        this.recordTypedSessionFailure({
            threadId: this.sessionState.sessionId,
            turnId: turn.id,
            willRetry: false,
            error,
        });
    }

    takeCompletedPlan(): CompletedPlan | null {
        const plan = this.completedPlan;
        this.completedPlan = null;
        return plan;
    }

    async handleNotification(notification: ServerNotification) {
        const threadId = (notification.params as {threadId?: unknown}).threadId;
        if (this.subagents instanceof StandardSubagentEventRouter && this.subagents.isRetired()
            && typeof threadId === "string" && threadId !== this.sessionState.sessionId) return;
        this.recordTerminalTurnError(notification);
        if (notification.method === "item/started"
            && notification.params.threadId === this.sessionState.sessionId
            && isModelOutputItem(notification.params.item)) {
            this.sessionState.promptTokenUsage?.observeModelOutput();
        }
        if (notification.method === "account/rateLimits/updated") {
            await this.handleRateLimitsSnapshot(notification.params.rateLimits, true);
            return;
        }
        // Before subagent routing, which drops updates of ended children and of spawns that never materialized.
        if (notification.method === "turn/diff/updated" && notification.params.threadId !== this.sessionState.sessionId) {
            this.recordChildTurnDiff(notification.params);
        }
        if (this.subagents instanceof StandardSubagentEventRouter && !await this.subagents.prepareNotification(notification)) {
            for (const event of this.subagents.takeBufferedNotifications()) await this.handleNotification(event);
            return;
        }
        await this.flushPendingErrors();
        await this.finishCompactionsForNotification(notification);
        const closingChildren = this.subagents.closingChildSessions(notification);
        for (const child of closingChildren) {
            // Discover processes that outlived the child turn before finalizing its foreground tools.
            await this.sessionState.asyncTasks.reconcile(child.threadId, child.sessionId);
            if (this.subagents instanceof StandardSubagentEventRouter) {
                const turnId = notification.method === "turn/completed" ? notification.params.turn.id : undefined;
                for (const update of this.subagents.openToolCalls(child.threadId)?.finishOutstanding(
                    turnId, id => this.session.forSession(child.sessionId).hasBackgroundItem({type: "terminal", terminalId: id}),
                ) ?? []) {
                    await this.session.update(update, child.sessionId);
                }
            }
            await this.finishOutstandingCompactions(
                child.state === "cancelled" ? "cancelled" : "failed",
                child.sessionId,
            );
        }
        const handledBySubagents = await this.subagents.handle(notification);
        for (const buffered of this.subagents.takeBufferedNotifications()) {
            await this.handleNotification(buffered);
        }
        const ignoredBySubagents = !handledBySubagents && this.subagents.shouldIgnore(notification);
        let updateEvent: UpdateSessionEvent | null | undefined;
        if (!handledBySubagents
            && !ignoredBySubagents
            && notification.method === "item/started"
            && notification.params.item.type === "commandExecution") {
            updateEvent = await this.createUpdateEvent(notification);
        }
        const finishTerminal = this.session.protocolVersion === 2 && notification.method === "item/completed"
            && notification.params.item.type === "commandExecution";
        if (!handledBySubagents && !finishTerminal) {
            await this.sessionState.asyncTasks.handleNotification(
                notification,
                this.subagents.notificationSessionId(notification),
                toolCallTitle(updateEvent),
            );
        }
        if (handledBySubagents) {
            if (notification.method === "item/completed") {
                await this.sessionState.asyncTasks.handleNotification(notification, this.subagents.notificationSessionId(notification));
            }
            await this.emitExtNotification(notification);
            return;
        }
        if (ignoredBySubagents) {
            await this.emitExtNotification(notification);
            return;
        }
        if (updateEvent === undefined) updateEvent = await this.createUpdateEvent(notification);
        if (updateEvent) {
            await this.publishUpdate(updateEvent, this.subagents.notificationSessionId(notification));
        }
        if (finishTerminal) {
            await this.sessionState.asyncTasks.handleNotification(notification, this.subagents.notificationSessionId(notification));
        }
        await this.emitExtNotification(notification);
    }

    async waitForNativeSubagentSession(childThreadId: string): Promise<string | null> {
        return await this.subagents.waitForMaterializedSession(childThreadId);
    }

    async waitForNativeSubagents(signal: AbortSignal): Promise<void> {
        if (await this.subagents.wait(signal) === "timed_out") {
            await this.finishOutstandingNativeSubagents("failed");
        }
    }

    async finishOutstandingNativeSubagents(state: SubagentState): Promise<void> {
        await this.finishOutstandingCompactions(state === "cancelled" ? "cancelled" : "failed");
        await this.subagents.finishOutstanding(state);
    }

    async finishOutstandingCompactions(status: "failed" | "cancelled", sessionId?: string): Promise<void> {
        if (!this.supportsCompaction) return;
        for (const {sessionId: targetSessionId, update} of this.sessionState.compactions.finishOutstanding(status, sessionId)) {
            await this.session.update(update, targetSessionId);
        }
    }

    private async finishCompactionsForNotification(notification: ServerNotification): Promise<void> {
        if (!this.supportsCompaction) return;
        let updates: UpdateSessionEvent[];
        const sessionId = this.subagents.notificationSessionId(notification);
        if (notification.method === "turn/completed") {
            const turn = notification.params.turn;
            if (turn.status === "inProgress") return;
            updates = this.sessionState.compactions.finishTurn(
                sessionId,
                turn.id,
                turn.status === "interrupted" ? "cancelled" : "failed",
                turn.error ? this.sanitizeTurnError(turn.error).message : "Codex ended the turn before compaction completed.",
            );
        } else if (notification.method === "error" && !notification.params.willRetry) {
            updates = this.sessionState.compactions.finishTurn(
                sessionId,
                notification.params.turnId,
                "failed",
                this.sanitizeTurnError(notification.params.error).message,
            );
        } else {
            return;
        }
        for (const update of updates) await this.session.update(update, sessionId);
    }

    async flushPendingPlanUpdates(): Promise<void> {
        await this.plans.flush();
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        await this.plans.dispose();
        if (this.pendingErrors.length > 0) {
            logger.log("Discarding app-server errors that arrived before a turn started", {
                sessionId: this.sessionState.sessionId,
                count: this.pendingErrors.length,
                turnIds: this.pendingErrors.map(error => error.turnId),
            });
            this.pendingErrors.splice(0);
        }
        this.disposed = true;
        this.turnDiffs.clear();
        this.oversizedTurnDiffs.clear();
        this.childTurnDiffs.clear();
    }

    /** Subagent threads report their own turn diffs; the root turn's file-change report must include them. */
    private recordChildTurnDiff(params: TurnDiffUpdatedNotification): void {
        if (this.disposed || !this.collectTurnDiffs) return;
        const key = `${params.threadId}\n${params.turnId}`;
        // A child turn stays with the root turn it started under, even if its diff updates arrive later.
        const rootTurnId = this.childTurnDiffs.get(key)?.rootTurnId
            ?? this.sessionState.currentTurnId
            ?? this.latestRootTurnId;
        if (rootTurnId === null) return;
        const oversized = Buffer.byteLength(params.diff, "utf8") > AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES;
        this.childTurnDiffs.set(key, {rootTurnId, diff: oversized ? null : params.diff});
    }

    private async createUpdateEvent(notification: ServerNotification): Promise<UpdateSessionEvent | null> {
        /*
        TODO split UpdateSessionEvent to improve completion
        createUpdateEvent({
            sessionUpdate: "" , <- completion of UpdateSessionEvent["sessionUpdate"]
            params: {}, <- quickfix to generate required fields (rest of)
        });
         */
        switch (notification.method) {
            case "item/agentMessage/delta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return await this.createTextEvent(notification.params);
            case "item/plan/delta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.plans.delta(notification.params.itemId, notification.params.delta);
            case "item/started": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const update = await this.createItemEvent(notification.params);
                this.trackOpenToolCall(notification.params.item, notification.params.threadId, notification.params.turnId);
                return update;
            }
            case "item/completed":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                this.openToolCalls(notification.params.threadId).complete(notification.params.item.id);
                return await this.completeItemEvent(notification.params);
            case "turn/plan/updated": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const update = this.updatePlan(notification.params);
                if (notification.params.plan.length !== 0 || update.sessionUpdate !== "plan_update") return update;
                // Older clients clear the checklist even if they don't act on plan_removed.
                await this.publishUpdate(update, this.subagents.notificationSessionId(notification));
                return {sessionUpdate: "plan_removed", planId: update.plan.planId};
            }
            case "turn/diff/updated":
                if (notification.params.threadId === this.sessionState.sessionId) {
                    this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                    if (!this.disposed && this.collectTurnDiffs) {
                        if (Buffer.byteLength(notification.params.diff, "utf8") > AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES) {
                            this.turnDiffs.delete(notification.params.turnId);
                            this.oversizedTurnDiffs.add(notification.params.turnId);
                        } else {
                            // Codex 0.154 emits an empty snapshot when its tracker transitions
                            // from a non-empty aggregate to no diff, which clears stale state here.
                            this.oversizedTurnDiffs.delete(notification.params.turnId);
                            this.turnDiffs.set(notification.params.turnId, notification.params.diff);
                        }
                    }
                }
                return null;
            case "error":
                return await this.createErrorEvent(notification.params);
            case "turn/started":
                if (notification.params.threadId === this.sessionState.sessionId) {
                    this.sessionState.turnUsage ??= new CodexTurnUsage();
                    this.sessionState.turnUsage.start(notification.params.turn.id,
                        this.sessionState.currentModelId.replace(/\[.*?]$/, ""));
                }
                this.sessionState.interruptTurnId = notification.params.turn.id;
                // A review's child turn starts under its own id, while the review's items, errors and
                // completion keep the parent id already set from the `review/start` response.
                this.sessionState.currentTurnId ??= notification.params.turn.id;
                await this.flushPendingErrors();
                return null;
            case "turn/completed":
                await this.plans.flush();
                this.plans.clearTurn();
                // Subagents can keep running after the root turn ends; their turns still belong to it.
                this.latestRootTurnId = this.sessionState.currentTurnId ?? this.latestRootTurnId;
                this.sessionState.currentTurnId = null;
                this.sessionState.interruptTurnId = null;
                if (this.session.protocolVersion === 2) {
                    for (const update of this.sessionState.openToolCalls.finishOutstanding(notification.params.turn.id,
                        id => this.session.hasBackgroundItem({type: "terminal", terminalId: id}))) {
                        await this.session.update(update, this.subagents.notificationSessionId(notification));
                    }
                } else {
                    this.sessionState.openToolCalls.clear();
                }
                this.sessionState.toolCallReports.releaseOpen(this.subagents.notificationSessionId(notification));
                return null;
            case "thread/tokenUsage/updated":
                return this.createUsageUpdate(notification.params);
            case "thread/name/updated": {
                const title = normalizeSessionTitle(notification.params.threadName);
                const explicitEcho = this.sessionState.sessionIndexExplicitTitle === title;
                if (isStaleAutomaticTitleEcho(this.sessionState, title)) {
                    return null;
                }
                // session/set_title already sent this title before its response.
                if (this.session.protocolVersion === 2 && explicitEcho && this.sessionState.sessionTitle === title) {
                    return null;
                }
                this.sessionState.sessionTitle = title;
                this.sessionState.sessionTitleSource = notification.params.threadName == null
                    ? "unset"
                    : "explicit";
                return {
                    sessionUpdate: "session_info_update",
                    title: this.sessionState.sessionTitle,
                    _meta: {
                        lody: {
                            titleSource: this.sessionState.sessionTitleSource,
                        },
                    },
                };
            }
            case "thread/status/changed":
                // `thread/revert` reloads the thread: it reports `notLoaded`, then `idle`, as before the rewind.
                if (this.sessionState.rewinding && notification.params.threadId === this.sessionState.sessionId) return null;
                return this.createCodexSessionInfoUpdate({
                    threadStatus: notification.params.status,
                });
            case "thread/archived":
                return this.createCodexSessionInfoUpdate({
                    archived: true,
                });
            case "thread/unarchived":
                return this.createCodexSessionInfoUpdate({
                    archived: false,
                });
            case "thread/closed":
                return this.createCodexSessionInfoUpdate({
                    closed: true,
                });
            case "item/commandExecution/outputDelta": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const commands = this.streamsFor(notification.params.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId(notification))
                    .hasBackgroundItem({type: "terminal", terminalId: notification.params.itemId})) {
                    commands.observeTerminal(notification.params.itemId);
                }
                return this.renderer.render(commands.outputDelta(notification.params.itemId, notification.params.delta));
            }
            case "item/mcpToolCall/progress":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                // AIR does not show MCP progress.
                if (this.renderer.capabilities.airToolCallContract) return null;
                return this.renderer.render(McpToolReporter.progress(
                    notification.params.itemId,
                    notification.params.message,
                ));
            case "account/rateLimits/updated":
                return null;
            case "account/updated":
                // The connection observes this even when it has no sessions.
                return null;
            case "configWarning":
                return await this.createConfigWarningEvent(notification.params);
            case "warning":
                return this.createWarningEvent(notification.params);
            case "hook/completed":
                return this.createHookCompletedEvent(notification.params);
            case "guardianWarning":
                return null;
            case "deprecationNotice":
                return this.createDeprecationNoticeEvent(notification.params);
            case "item/autoApprovalReview/started":
                return this.renderer.render(this.streamsFor(notification.params.threadId).guardianReviews.started(notification.params));
            case "item/autoApprovalReview/completed":
                return this.renderer.render(this.streamsFor(notification.params.threadId).guardianReviews.completed(notification.params));
            case "thread/compacted":
                return this.supportsCompaction
                    ? this.sessionState.compactions.completeLegacy(
                        this.subagents.notificationSessionId(notification), notification.params.turnId,
                    )
                    : this.createContextCompactedEvent();
            case "item/reasoning/summaryTextDelta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createReasoningSummaryDeltaEvent(notification.params);
            case "item/reasoning/textDelta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createRawReasoningDeltaEvent(notification.params);
            case "item/reasoning/summaryPartAdded":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createReasoningSectionBreakEvent(notification.params);
            case "model/rerouted":
                return this.createModelReroutedEvent(notification.params);
            case "fuzzyFileSearch/sessionUpdated":
                return this.renderer.render(this.itemStreams.fuzzySearches.updated(notification.params));
            case "fuzzyFileSearch/sessionCompleted":
                return this.renderer.render(this.itemStreams.fuzzySearches.completed(notification.params));
            case "thread/goal/updated":
                return this.createThreadGoalUpdatedEvent(notification.params);
            case "thread/goal/cleared":
                return this.createThreadGoalClearedEvent(notification.params);
            case "item/commandExecution/terminalInteraction": {
                const commands = this.streamsFor(notification.params.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId(notification))
                    .hasBackgroundItem({type: "terminal", terminalId: notification.params.itemId})) {
                    commands.observeTerminal(notification.params.itemId);
                }
                return this.renderer.render(commands.terminalInput(notification.params.itemId, notification.params.stdin));
            }
            case "thread/section/changed":
                // Thread sections have no ACP session update counterpart.
                return null;
            case "thread/attachment/updated":
                // Persisted attachment metadata has no ACP session update counterpart.
                return null;
            case "account/gatewayOAuth/changed":
                // Gateway login state is account-scoped and has no ACP session update counterpart.
                return null;
            case "skills/changed":
                // The server lists the skills again and publishes the commands. The change itself is no update.
                return null;
            // ignored events
            // These events have no standard ACP session update counterpart.
            case "thread/readState/changed":
            case "thread/prediction/updated":
            case "thread/deleted":
            case "thread/search/partial": // ACP does not request streaming thread search.
            case "thread/sample/textDelta": // Provisional samples are not conversation output.
            case "thread/reverted":
            case "thread/queue/changed":
            case "project/changed":
            case "thread/project/updated":
            case "thread/environment/connected":
            case "thread/environment/disconnected":
            case "command/exec/outputDelta":
            case "hook/started":
            case "turn/moderationMetadata":
            case "item/fileChange/outputDelta":
            case "item/fileChange/patchUpdated":
            case "fs/changed":
            case "mcpServer/startupStatus/updated":
            case "mcpServer/event/stream/notification":
            case "serverRequest/resolved":
            case "model/verification":
            case "modelProvider/authRecoveryStarted":
            case "modelProvider/authRecoveryCompleted":
            case "model/safetyBuffering/updated":
            case "windows/worldWritableWarning":
            case "thread/realtime/started":
            case "thread/realtime/itemAdded":
            case "thread/realtime/item/started":
            case "thread/realtime/item/transcript/delta":
            case "thread/realtime/item/completed":
            case "thread/realtime/transcript/delta":
            case "thread/realtime/transcript/done":
            case "thread/realtime/outputAudio/delta":
            case "thread/realtime/sdp":
            case "thread/realtime/error":
            case "thread/realtime/closed":
            case "windowsSandbox/setupCompleted":
            case "account/login/completed":
            case "mcpServer/oauthLogin/completed":
            case "externalAgentConfig/import/completed":
            case "rawResponseItem/completed":
            case "rawResponse/completed":
            case "thread/started":
            case "remoteControl/status/changed":
            case "app/list/updated":
            case "thread/settings/updated":
            case "externalAgentConfig/import/progress":
            case "process/outputDelta":
            case "process/exited":
            case "autoApprovalReview/strictReviewRequired":
                return null;
        }
    }

    private async emitExtNotification(notification: ServerNotification): Promise<void> {
        if (notification.method === "thread/prediction/updated"
            && notification.params.threadId === this.sessionState.sessionId
            && this.sessionState.clientCapabilities.promptSuggestions) {
            const update: LodyPromptSuggestion = {
                sessionId: this.sessionState.sessionId,
                sourceTurnId: notification.params.sourceTurnId,
                result: notification.params.result,
            };
            await this.notifyExt(LODY_EXTENSION_METHODS.sessionPromptSuggestion, update);
        }
        if (notification.method === "thread/tokenUsage/updated"
            && notification.params.threadId === this.sessionState.sessionId) {
            this.sessionState.turnUsage ??= new CodexTurnUsage();
            const update = this.sessionState.turnUsage.update(notification.params);
            if (update) await this.notifyExt(ACP_EXT_SESSION_USAGE_UPDATE_METHOD, update);
        }
    }

    private async notifyExt<Params>(method: string, params: Params): Promise<void> {
        const extMethod = method.startsWith("_") ? method : `_${method}`;
        await this.connection.notify(extMethod, params);
    }

    private createSessionRateLimitsExtNotification(
        rateLimits: RateLimitSnapshot
    ): SessionRateLimitsExtNotification {
        return {
            rateLimits: [toLodyRateLimit(rateLimits)],
            fetchedAtEpochSeconds: Math.floor(Date.now() / 1000),
        };
    }

    /** These fact builders produce partial owned namespaces, unlike raw metadata patches. */
    private publishUpdate(update: UpdateSessionEvent, sessionId = this.sessionState.sessionId): Promise<void> {
        if (this.session.protocolVersion !== 2 || update.sessionUpdate !== "session_info_update" || update._meta == null) {
            return this.session.update(update, sessionId);
        }
        const {_meta, sessionUpdate: _tag, ...fields} = update;
        return this.session.forSession(sessionId).patchSessionMetadata(current => {
            const metadata = {..._meta};
            const lody = recordOrNull(_meta["lody"]);
            if (lody) Object.assign(metadata, withLodyMetadata(current, lody));
            const codex = recordOrNull(_meta["codex"]);
            if (codex) metadata["codex"] = {...recordOrNull(current["codex"]), ...codex};
            const air = recordOrNull(recordOrNull(_meta[JETBRAINS_META_KEY])?.[AIR_META_KEY]);
            if (air) metadata[JETBRAINS_META_KEY] = withAirMetadata(current, air)[JETBRAINS_META_KEY];
            return metadata;
        }, fields);
    }

    private createCodexSessionInfoUpdate(codexMetadata: Record<string, unknown>): UpdateSessionEvent {
        const error = recordOrNull(codexMetadata["error"]);
        if (error && typeof error["message"] === "string") {
            codexMetadata = {...codexMetadata, error: {...error, message: readableServiceErrorMessage(error["message"])}};
        }
        return {
            sessionUpdate: "session_info_update",
            _meta: {
                codex: codexMetadata,
            },
        };
    }

    private async createTextEvent(event: AgentMessageDeltaNotification): Promise<UpdateSessionEvent | null> {
        const streams = this.streamsFor(event.threadId);
        let stream = streams.agentMessageTexts.get(event.itemId);
        if (stream === undefined) {
            stream = new AgentMessageTextStream();
            streams.agentMessageTexts.set(event.itemId, stream);
        }
        const text = stream.push(event.delta, this.workingDirectory(event.threadId));
        return this.createAgentMessageText(text, event.itemId, event.threadId, event.turnId);
    }

    /**
     * Sends the text that streaming held back, once the message is complete. A message that
     * arrives whole, without deltas (an async question, for one), is sent in full.
     */
    private flushAgentMessageText(item: ThreadItem & { type: "agentMessage" }, threadId: string, turnId: string): UpdateSessionEvent | null {
        const streams = this.streamsFor(threadId);
        const stream = streams.agentMessageTexts.get(item.id);
        streams.agentMessageTexts.delete(item.id);
        const cwd = this.workingDirectory(threadId);
        const text = stream ? stream.flush(cwd) : renderAgentMessageText(item.text, cwd);
        return this.createAgentMessageText(text, item.id, threadId, turnId);
    }

    private workingDirectory(threadId: string): string {
        return threadId !== this.sessionState.sessionId && this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.workingDirectory(threadId, this.sessionState.cwd) : this.sessionState.cwd;
    }

    private createAgentMessageText(text: string, itemId: string, threadId: string, turnId: string): UpdateSessionEvent | null {
        if (text.length === 0) return null;
        const phase = this.streamsFor(threadId).agentMessagePhases.get(itemId) ?? null;
        const meta = {...createMessagePhaseMeta(phase, this.sessionState.clientCapabilities.airClient), ...createCodexAgentMessageMeta(phase, turnId)};
        return createAgentTextMessageChunk(text, itemId, meta);
    }

    private async createConfigWarningEvent(event: ConfigWarningNotification): Promise<UpdateSessionEvent> {
        const detailsText = event.details ? `\n\n${event.details}` : "";
        return {
            sessionUpdate: "session_info_update",
            _meta: {lody: {notice: {
                level: "warning",
                message: `${event.summary}${detailsText}`,
                source: "configWarning",
            }}},
        };
    }

    private createWarningEvent(event: WarningNotification): UpdateSessionEvent {
        return {
            sessionUpdate: "session_info_update",
            _meta: {lody: {notice: {
                level: "warning",
                message: event.message,
                source: "warning",
            }}},
        };
    }

    private createDeprecationNoticeEvent(event: DeprecationNoticeNotification): UpdateSessionEvent | null {
        if (this.supportsNotices) {
            return createSessionNotice("warning", event.summary.trim() || "Deprecated configuration", event.details);
        }
        // Legacy clients without typed failures have never received deprecation notices.
        if (!this.supportsTypedSessionFailures) return null;
        return this.createSessionFailureUpdate(
            this.recordSessionNotice(...this.sessionNoticeContent(event.summary, event.details)),
        );
    }

    /**
     * A hook that blocks or stops Codex can end the turn before the model runs. Without this the client sees
     * an empty turn and no reason. Other hook results do not change what Codex does, so they stay silent.
     */
    private createHookCompletedEvent({run}: HookCompletedNotification): UpdateSessionEvent | null {
        if (run.status !== "blocked" && run.status !== "stopped") return null;
        const eventName = run.eventName.charAt(0).toUpperCase() + run.eventName.slice(1);
        const title = `${eventName} hook ${run.status === "blocked" ? `blocked ${hookBlockTarget(run.eventName)}` : "stopped the turn"}`;
        // Context entries are text the hook adds to the model input, not a reason.
        const reason = run.entries
            .filter(entry => entry.kind !== "context")
            .map(entry => entry.text.trim())
            .filter(text => text.length > 0)
            .join("\n") || null;
        if (this.supportsNotices) return createSessionNotice("warning", title, reason);
        if (this.supportsTypedSessionFailures) {
            return this.createSessionFailureUpdate(this.recordSessionNotice(...this.sessionNoticeContent(title, reason)));
        }
        return createAgentTextMessageChunk(reason === null ? `${title}.\n\n` : `${title}: ${reason}\n\n`);
    }
    private createModelReroutedEvent(event: ModelReroutedNotification): UpdateSessionEvent {
        if (!this.supportsNotices) {
            return createAgentTextThoughtChunk(`Model rerouted from ${event.fromModel} to ${event.toModel} (${event.reason}).\n\n`);
        }
        return createSessionNotice(
            "info",
            "Model rerouted",
            `Switched from ${event.fromModel} to ${event.toModel} (${event.reason}).`,
        );
    }

    private createThreadGoalUpdatedEvent(event: ThreadGoalUpdatedNotification): UpdateSessionEvent | null {
        this.sessionState.goalRevision += 1;
        const goalSnapshot = toThreadGoalSnapshot(event.goal);
        if (sameThreadGoalSnapshot(this.sessionState.currentGoal, goalSnapshot)) {
            return null;
        }
        this.sessionState.currentGoal = goalSnapshot;

        return goalSessionInfoUpdate(goalSnapshot, this.sessionState.clientCapabilities.airClient);
    }

    private createThreadGoalClearedEvent(_event: ThreadGoalClearedNotification): UpdateSessionEvent | null {
        this.sessionState.goalRevision += 1;
        if (this.sessionState.currentGoal === null) {
            return null;
        }
        this.sessionState.currentGoal = null;

        return goalSessionInfoUpdate(null, this.sessionState.clientCapabilities.airClient);
    }

    private createGoalSessionInfoUpdate(goal: ThreadGoalSnapshot | null): UpdateSessionEvent {
        return {
            sessionUpdate: "session_info_update",
            _meta: {lody: {goal}},
        };
    }

    private createReasoningSummaryDeltaEvent(event: ReasoningSummaryTextDeltaNotification): UpdateSessionEvent | null {
        this.streamsFor(event.threadId).seenReasoningDeltaItemIds.add(event.itemId);
        let filter = this.streamsFor(event.threadId).reasoningSummaryFilters.get(event.itemId);
        if (!filter) {
            filter = new ReasoningSummaryFilter();
            this.streamsFor(event.threadId).reasoningSummaryFilters.set(event.itemId, filter);
        }
        const text = filter.push(event.delta);
        return text.length > 0 ? this.createAgentThoughtEvent(text, event.itemId) : null;
    }

    private createRawReasoningDeltaEvent(event: ReasoningTextDeltaNotification): UpdateSessionEvent {
        this.streamsFor(event.threadId).seenReasoningDeltaItemIds.add(event.itemId);
        return this.createAgentThoughtEvent(event.delta, event.itemId);
    }

    private createReasoningSectionBreakEvent(event: ReasoningSummaryPartAddedNotification): UpdateSessionEvent {
        this.streamsFor(event.threadId).seenReasoningDeltaItemIds.add(event.itemId);
        const trailingText = this.finishReasoningSummaryFilter(event.threadId, event.itemId);
        return this.createAgentThoughtEvent(`${trailingText}\n\n`, event.itemId);
    }

    private finishReasoningSummaryFilter(threadId: string, itemId: string): string {
        const filter = this.streamsFor(threadId).reasoningSummaryFilters.get(itemId);
        if (!filter) {
            return "";
        }
        this.streamsFor(threadId).reasoningSummaryFilters.delete(itemId);
        return filter.finish();
    }

    private createAgentThoughtEvent(text: string, messageId: string): UpdateSessionEvent {
        return createAgentTextThoughtChunk(text, messageId);
    }

    private async createItemEvent(event: ItemStartedNotification): Promise<UpdateSessionEvent | null> {
        switch (event.item.type) {
            case "fileChange":
                return this.renderer.render(FileChangeReporter.started(
                    event.item,
                    this.sessionState.clientCapabilities.diffPatchFormat,
                ));
            case "commandExecution":
                return this.renderer.render(this.streamsFor(event.threadId).commands.started(event.item));
            case "mcpToolCall":
                return this.renderer.render(McpToolReporter.started(
                    event.item,
                    this.sessionState.clientCapabilities.mcpApps && event.threadId === this.sessionState.sessionId
                        ? this.sessionState.mcpApps.track(event.threadId, event.item)
                        : null,
                ));
            case "dynamicToolCall":
                return this.renderer.render(DynamicToolReporter.started(event.item));
            case "webSearch":
                return this.renderer.render(WebSearchReporter.started(event.item));
            case "imageView":
                this.streamsFor(event.threadId).emittedImageViewItems.add(event.item.id);
                return this.renderer.render(ImageViewReporter.viewed(event.item));
            case "imageGeneration":
                this.streamsFor(event.threadId).activeImageGenerationItems.add(event.item.id);
                return this.renderer.render(ImageGenerationReporter.started(event.item));
            case "collabAgentToolCall":
                return this.renderer.render(this.subagents.legacyCollaborationStarted(event.item));
            case "agentMessage":
                this.rememberAgentMessagePhase(event.item, event.threadId);
                return null;
            case "contextCompaction":
                return this.supportsCompaction
                    ? this.sessionState.compactions.start(
                        this.subagents.notificationSessionId({method: "item/started", params: event}),
                        event.turnId, event.item.id,
                    )
                    : this.renderer.render(CompactionReporter.started(event.item));
            case "subAgentActivity":
                return this.renderer.render(this.subagents.legacyActivityStarted(event.item));
            case "sleep":
            case "functionCallOutput":
            case "userMessage":
            case "hookPrompt":
            case "reasoning":
            case "enteredReviewMode":
            case "exitedReviewMode":
            case "plan":
                return null;
        }
    }

    private async completeItemEvent(event: ItemCompletedNotification): Promise<UpdateSessionEvent | null> {
        switch (event.item.type) {
            case "fileChange":
                return this.renderer.render(FileChangeReporter.completed(event.item));
            case "dynamicToolCall":
                return this.renderer.render(DynamicToolReporter.completed(event.item));
            case "mcpToolCall":
                if (this.sessionState.clientCapabilities.mcpApps && event.threadId === this.sessionState.sessionId) {
                    this.sessionState.mcpApps.track(event.threadId, event.item);
                }
                return this.renderer.render(McpToolReporter.completed(event.item));
            case "commandExecution": {
                const commands = this.streamsFor(event.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId({method: "item/completed", params: event}))
                    .hasBackgroundItem({type: "terminal", terminalId: event.item.id})) {
                    commands.observeTerminal(event.item.id);
                }
                return this.renderer.render(commands.completed(event.item, true));
            }
            case "imageView":
                if (this.streamsFor(event.threadId).emittedImageViewItems.delete(event.item.id)) {
                    return null;
                }
                return this.renderer.render(ImageViewReporter.viewed(event.item));
            case "imageGeneration":
                return this.renderer.render(this.streamsFor(event.threadId).activeImageGenerationItems.delete(event.item.id)
                    ? ImageGenerationReporter.completed(event.item)
                    : ImageGenerationReporter.whole(event.item));
            case "reasoning":
                if (this.streamsFor(event.threadId).seenReasoningDeltaItemIds.delete(event.item.id)) {
                    const trailingText = this.finishReasoningSummaryFilter(event.threadId, event.item.id);
                    return trailingText.length > 0
                        ? this.createAgentThoughtEvent(trailingText, event.item.id)
                        : null;
                }
                return this.createCompletedReasoningEvent(event.item);
            case "webSearch":
                return this.renderer.render(WebSearchReporter.completed(event.item));
            case "collabAgentToolCall":
                return this.renderer.render(this.subagents.legacyCollaborationCompleted(event.item));
            case "agentMessage":
                this.rememberAgentMessagePhase(event.item, event.threadId);
                return this.flushAgentMessageText(event.item, event.threadId, event.turnId);
            case "plan":
                return await this.createCompletedPlanEvent(event.item);
            case "contextCompaction":
                return this.supportsCompaction
                    ? this.sessionState.compactions.complete(
                        this.subagents.notificationSessionId({method: "item/completed", params: event}),
                        event.turnId, event.item.id,
                    )
                    : this.renderer.render(CompactionReporter.completed(event.item));
            case "subAgentActivity":
                return this.renderer.render(this.subagents.legacyActivityCompleted(event.item));
            //ignored types
            case "sleep":
            case "functionCallOutput":
            case "userMessage":
            case "hookPrompt":
            case "enteredReviewMode":
            case "exitedReviewMode":
                return null;
        }
    }

    private streamsFor(threadId: string): CodexItemStreamState {
        return this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.itemStreams(threadId) ?? this.itemStreams : this.itemStreams;
    }

    private rememberAgentMessagePhase(item: ThreadItem & { type: "agentMessage" }, threadId: string): void {
        this.streamsFor(threadId).agentMessagePhases.set(item.id, item.phase);
    }

    private createCompletedReasoningEvent(item: ThreadItem & { type: "reasoning" }): UpdateSessionEvent | null {
        const text = sanitizeReasoningParts(item.summary, item.content).join("\n\n");
        if (text.length === 0) {
            return null;
        }
        return this.createAgentThoughtEvent(text, item.id);
    }

    private async createCompletedPlanEvent(item: ThreadItem & { type: "plan" }): Promise<UpdateSessionEvent | null> {
        const completed = await this.plans.completed(item.id, item.text);
        if (completed === null) return null;
        this.completedPlan = {itemId: item.id, text: completed.text};
        return completed.update;
    }

    private createContextCompactedEvent(): UpdateSessionEvent {
        if (!this.supportsNotices) {
            return createAgentTextMessageChunk("*Context compacted to fit the model's context window.*\n\n");
        }
        return createSessionNotice(
            "info",
            "Context compacted",
            "Conversation compacted to fit the model's context window.",
        );
    }

    private openToolCalls(threadId: string) {
        return this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.openToolCalls(threadId) ?? this.sessionState.openToolCalls : this.sessionState.openToolCalls;
    }

    private trackOpenToolCall(item: ThreadItem, threadId: string, turnId: string): void {
        if (!PLAIN_TOOL_CALL_ITEM_TYPES.has(item.type)) return;
        const hasTerminal = item.type === "commandExecution" && commandUsesTerminal(item);
        this.openToolCalls(threadId).start(item.id, hasTerminal, turnId);
    }

    private updatePlan(event: TurnPlanUpdatedNotification): UpdateSessionEvent {
        const plan: PlanEntry[] = event.plan.map(value => ({
                status: value.status == "inProgress" ? "in_progress" : value.status,
                content: value.step,
                priority: "medium"
            })
        );
        return structuredPlanUpdate(plan, this.sessionState.clientCapabilities);
    }

    private async createErrorEvent(params: ErrorNotification): Promise<UpdateSessionEvent | null> {
        const sanitizedError = this.sanitizeTurnError(params.error);
        const sanitizedParams: ErrorNotification = {...params, error: sanitizedError};
        const error = sanitizedError.codexErrorInfo;
        if (this.sessionState.currentTurnId === null) {
            this.pendingErrors.push(sanitizedParams);
            logger.log("Buffered app-server error until the active turn is known", {
                sessionId: this.sessionState.sessionId,
                turnId: params.turnId,
                willRetry: params.willRetry,
            });
            return null;
        }
        if (params.turnId !== this.sessionState.currentTurnId) {
            if (this.supportsTypedSessionFailures) {
                const failure = params.willRetry
                    ? this.recordRetryWarning(sanitizedParams)
                    : this.recordSessionFailure(
                        this.sessionFailureKind(sanitizedError),
                        params.turnId,
                        "error",
                        sanitizedError.message,
                    );
                return this.createSessionFailureUpdate(failure);
            }
            return this.createCodexSessionInfoUpdate({
                error: {...sanitizedError, turnId: params.turnId, willRetry: params.willRetry},
            });
        }
        if (params.willRetry) {
            if (this.supportsTypedSessionFailures) {
                return this.createSessionFailureUpdate(this.recordRetryWarning(sanitizedParams));
            }
            return this.createCodexSessionInfoUpdate({
                error: {
                    ...sanitizedError,
                    turnId: params.turnId,
                    willRetry: true,
                },
            });
        }
        if (this.isAuthenticationRequiredError(error) && !this.sessionState.authConfigured) {
            this.failure = RequestError.authRequired();
            return null;
        }
        if (this.supportsTypedSessionFailures) {
            // app-server guarantees willRetry=false interrupts this turn; the terminal failure is
            // returned once on PromptResponse._meta rather than duplicated as a session update.
            this.recordTypedSessionFailure(sanitizedParams);
            if (isQuotaExceeded(error) && this.session.protocolVersion === 1) {
                this.failure = this.quotaError(sanitizedError, this.getTerminalSessionFailureMeta(sanitizedParams.turnId));
            }
            return null;
        }
        if (isQuotaExceeded(error)) {
            this.failure = this.quotaError(sanitizedError);
        } else if (this.isAuthenticationRequiredError(error)) {
            this.failure = this.sessionState.authConfigured
                ? RequestError.internalError(this.createTurnErrorData(sanitizedError))
                : RequestError.authRequired(
                    this.createTurnErrorData(sanitizedError),
                    sanitizedError.message,
                );
        } else {
            this.failure = RequestError.internalError(
                this.createTurnErrorData(sanitizedError),
            );
        }

        if (this.failure !== null) reportedFailures.add(this.failure);

        // A terminal provider error is control-plane state, never assistant text.
        // Emitting it as agent_message_chunk makes callers treat a failed prompt as a
        // successful answer and can persist provider error bodies in history or titles.
        return this.createCodexSessionInfoUpdate({
            error: {
                ...sanitizedError,
                turnId: params.turnId,
                willRetry: false,
            },
        });
    }

    private sanitizeTurnError(error: ErrorNotification["error"]): ErrorNotification["error"] {
        return {
            ...error,
            message: sanitizeProviderErrorText(error.message),
            additionalDetails: error.additionalDetails === null
                ? null
                : sanitizeProviderErrorText(error.additionalDetails),
        };
    }

    private recordTypedSessionFailure(params: ErrorNotification): void {
        const kind = this.sessionFailureKind(params.error);
        this.recordSessionFailure(kind, params.turnId, "error", params.error.message);
    }

    private recordSessionFailure(
        kind: CodexFailureKind,
        turnId: string | undefined,
        severity: "warning" | "error",
        title: string,
        actionsOverride?: SessionFailureAction[],
        attributeToTurn = true,
        details?: string,
    ): NonNullable<SessionState["sessionFailure"]> {
        const policy = SESSION_FAILURE_POLICY[kind];
        const scope = turnId ?? this.sessionState.sessionId;
        const id = this.activeFailureIdByScope.get(scope)
            ?? this.allocateFailureId(scope, turnId);
        const previous = this.failuresById.get(id);
        const failure: NonNullable<SessionState["sessionFailure"]> = {
            id,
            revision: nextSessionFailureRevision(previous, id),
            category: policy.category,
            severity,
            title: readableServiceErrorMessage(title),
            ...(details === undefined ? {} : {details}),
            actions: actionsOverride ?? policy.actions,
        };
        this.failuresById.set(id, failure);
        this.failureTurnIdById.set(id, attributeToTurn ? turnId : undefined);
        this.activeFailureIdByScope.set(scope, id);
        this.sessionState.sessionFailure = failure;
        this.lastSessionNotice = undefined;
        return failure;
    }

    private allocateFailureId(scope: string, turnId: string | undefined): string {
        if (turnId !== undefined && !this.allocatedFailureScopes.has(scope)) {
            this.allocatedFailureScopes.add(scope);
            return `${turnId}:error`;
        }
        this.allocatedFailureScopes.add(scope);
        return `${scope}:error:${this.sessionFailureIds.allocate()}`;
    }

    /**
     * A retry warning remains the active incident until Codex produces turn content again. That content is
     * the only positive signal available from app-server that the turn recovered; a later error then starts
     * a new incident instead of overwriting the historical reconnect entry. Terminal errors remain active so
     * duplicate late notifications cannot append duplicate transcript rows.
     */
    private completeRetryIncidentOnTurnProgress(threadId: string): void {
        if (this.subagents instanceof StandardSubagentEventRouter && threadId !== this.sessionState.sessionId) return;
        const turnId = this.sessionState.currentTurnId;
        if (turnId === null) return;
        const activeId = this.activeFailureIdByScope.get(turnId);
        if (activeId === undefined || this.failuresById.get(activeId)?.severity !== "warning") return;
        this.activeFailureIdByScope.delete(turnId);
        if (this.sessionState.sessionFailure?.id === activeId) {
            void this.clearSessionFailure().catch(error => logger.error("Failed to clear session failure metadata", error));
        }
    }

    private recordRetryWarning(params: ErrorNotification, attributeToTurn = true): SessionFailure {
        const kind = this.sessionFailureKind(params.error);
        // Codex puts the cause of the retry here, e.g. "idle timeout waiting for websocket".
        const details = params.error.additionalDetails?.trim() || undefined;
        return this.recordSessionFailure(
            kind,
            params.turnId,
            "warning",
            params.error.message,
            [],
            attributeToTurn,
            details,
        );
    }

    private recordSessionNotice(title: string, details?: string): SessionFailure {
        const key = `${title}\u0000${details ?? ""}`;
        const previous = this.lastSessionNotice?.key === key
            ? this.lastSessionNotice.failure
            : undefined;
        const id = previous?.id
            ?? `${this.sessionState.sessionId}:notice:${this.sessionFailureIds.allocate()}`;
        const notice: SessionFailure = {
            id,
            revision: nextSessionFailureRevision(previous, id),
            category: "unknown",
            severity: "warning",
            title,
            ...(details === undefined ? {} : {details}),
            actions: [],
        };
        this.lastSessionNotice = {key, failure: notice};
        return notice;
    }

    private sessionNoticeContent(summary: string, details: string | null): [title: string, details?: string] {
        if (details === null) return [summary];
        const combinedTitle = `${summary} — ${details}`;
        return combinedTitle.length <= MAX_SESSION_FAILURE_TITLE_LENGTH
            ? [combinedTitle]
            : [summary, details];
    }

    private createSessionFailureMeta(
        failure: NonNullable<SessionState["sessionFailure"]>,
    ): Record<string, unknown> {
        return {
            [JETBRAINS_META_KEY]: {
                [AIR_META_KEY]: {
                    [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
                    [AIR_SESSION_FAILURE_KEY]: failure,
                },
            },
        };
    }

    private createSessionFailureUpdate(
        failure: NonNullable<SessionState["sessionFailure"]>,
    ): UpdateSessionEvent {
        return {
            sessionUpdate: "session_info_update",
            _meta: this.createSessionFailureMeta(failure),
        };
    }

    private sessionFailureKind({message, codexErrorInfo: error}: ErrorNotification["error"]): CodexFailureKind {
        if (this.isAuthenticationRequiredError(error)) return "auth_required";
        if (isWorkspaceRoutingUnavailableMessage(message)) return "transport_lost";
        if (this.getHttpStatusCode(error) === 429) return "rate_limited";
        if (typeof error === "string") {
            return Object.hasOwn(STRING_CODEX_ERROR_CATEGORIES, error)
                ? STRING_CODEX_ERROR_CATEGORIES[error] ?? "provider_error"
                : "provider_error";
        }
        if (error !== null) {
            for (const kind of Object.keys(STRUCTURED_CODEX_ERROR_CATEGORIES) as StructuredCodexErrorKind[]) {
                if (kind in error) {
                    return STRUCTURED_CODEX_ERROR_CATEGORIES[kind] ?? "provider_error";
                }
            }
        }
        return "provider_error";
    }

    private isAuthenticationRequiredError(error: CodexErrorInfo | null): boolean {
        return error === "unauthorized" || this.getHttpStatusCode(error) === 401;
    }

    private getHttpStatusCode(error: CodexErrorInfo | null): number | null {
        if (error === null || typeof error !== "object") return null;
        const details: unknown = Object.values(error)[0];
        if (details === null || typeof details !== "object" || !("httpStatusCode" in details)) return null;
        return typeof details.httpStatusCode === "number" ? details.httpStatusCode : null;
    }

    private createTurnErrorData(error: ErrorNotification["error"]): {
        message: string;
        codexErrorInfo?: CodexErrorInfo;
        additionalDetails?: string;
    } {
        const data: {
            message: string;
            codexErrorInfo?: CodexErrorInfo;
            additionalDetails?: string;
        } = {
            message: error.additionalDetails ?? readableServiceErrorMessage(error.message),
        };
        if (error.codexErrorInfo !== null) {
            data.codexErrorInfo = error.codexErrorInfo;
        }
        if (error.additionalDetails !== null) {
            data.additionalDetails = error.additionalDetails;
        }
        return data;
    }
    private handleTokenUsageUpdated(params: ThreadTokenUsageUpdatedNotification): void {
        this.sessionState.lastTokenUsage = toTokenCount(params.tokenUsage.last);
        this.sessionState.totalTokenUsage = toTokenCount(params.tokenUsage.total);
        this.sessionState.promptTokenUsage?.observe(this.sessionState.totalTokenUsage, this.sessionState.lastTokenUsage);
        this.sessionState.modelContextWindow = params.tokenUsage.modelContextWindow;
    }

    private createUsageUpdate(params: ThreadTokenUsageUpdatedNotification): UpdateSessionEvent | null {
        if (params.threadId === this.sessionState.sessionId) {
            this.handleTokenUsageUpdated(params);
        } else if (!this.subagents.isNativeSubagentThread(params.threadId)) {
            return null;
        }
        // A child's update is routed to its own session and leaves the parent's counts alone.
        const {last, modelContextWindow} = params.tokenUsage;
        // TODO: Once ACP v2 is stable, send its usage fields independently. Current clients expect both counts.
        if (last.totalTokens == null || modelContextWindow == null || modelContextWindow <= 0) return null;
        return {
            sessionUpdate: "usage_update",
            used: last.totalTokens,
            size: modelContextWindow,
        };
    }

    async handleRateLimitsSnapshot(rateLimits: RateLimitSnapshot, sparse = false): Promise<void> {
        const merged = this.storeRateLimitsSnapshot(rateLimits, sparse);
        await this.notifyExt(
            ACP_EXT_SESSION_RATE_LIMITS_METHOD,
            this.createSessionRateLimitsExtNotification(merged)
        );
    }

    private storeRateLimitsSnapshot(rateLimits: RateLimitSnapshot, sparse: boolean): RateLimitSnapshot {
        if (!this.sessionState.rateLimits) {
            this.sessionState.rateLimits = new Map();
        }
        const fallbackLimitId = this.sessionState.rateLimits.has("codex")
            ? "codex"
            : this.sessionState.rateLimits.size === 1
                ? this.sessionState.rateLimits.keys().next().value
                : null;
        const limitId = rateLimits.limitId ?? fallbackLimitId ?? rateLimits.limitName ?? "codex";
        const existing = this.sessionState.rateLimits.get(limitId)?.snapshot;
        const snapshot = sparse && existing
            ? rateLimits.limitId === null
                ? mergeRateLimitSnapshot(existing, {...rateLimits, limitId})
                : {
                    limitId: rateLimits.limitId ?? existing.limitId,
                    limitName: rateLimits.limitName ?? existing.limitName,
                    normalModelSlug: rateLimits.normalModelSlug ?? existing.normalModelSlug,
                    primary: rateLimits.primary ?? existing.primary,
                    secondary: rateLimits.secondary ?? existing.secondary,
                    credits: rateLimits.credits ?? existing.credits,
                    individualLimit: rateLimits.individualLimit ?? existing.individualLimit,
                    spendControlReached: rateLimits.spendControlReached ?? existing.spendControlReached,
                    planType: rateLimits.planType ?? existing.planType,
                    rateLimitReachedType: rateLimits.rateLimitReachedType ?? existing.rateLimitReachedType,
                }
            : {...rateLimits, limitId};
        this.sessionState.rateLimits.set(limitId, {
            limitId: limitId,
            limitName: snapshot.limitName ?? limitId,
            snapshot,
        });
        return snapshot;
    }

}

/**
 * Items that Codex reports for the input of a turn, for other agents, or before a model request, rather than
 * as output of its model. Codex starts a context compaction before its request, which can send the
 * current usage again. When a compaction is the first request of a prompt on a thread with an unknown
 * start total and nothing was sent again before it, its own usage is taken as the start total; that
 * undercount is the lesser error compared with counting the history's last request.
 */
const NON_MODEL_OUTPUT_ITEM_TYPES: ReadonlySet<ThreadItem["type"]> = new Set([
    "userMessage",
    "hookPrompt",
    "enteredReviewMode",
    "subAgentActivity",
    "contextCompaction",
]);

function isModelOutputItem(item: ThreadItem): boolean {
    return !NON_MODEL_OUTPUT_ITEM_TYPES.has(item.type);
}

function toolCallTitle(update: UpdateSessionEvent | null | undefined): string | undefined {
    if (update?.sessionUpdate !== "tool_call") return undefined;
    return update.title;
}
