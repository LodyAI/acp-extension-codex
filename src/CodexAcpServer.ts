import {publishLodySessionMetadata} from "./AcpExtensions";
import {clientSupportsNotices} from "./SessionNotice";
import {GOAL_EXTENSION_VERSION, GOAL_CONTROL_ACTIONS} from "./GoalExtension";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {LODY_EXTENSION_METHODS, type LodyPromptSuggestion, supportsLodySubagentEvents} from "acp-extension-core";
import {RequestError, type SessionId, type SessionModeState} from "@agentclientprotocol/sdk/unstable";
import {CodexEventHandler, type CompletedPlan, sanitizeProviderErrorText, failureWasReported, SessionFailureIds} from "./CodexEventHandler";
import {AccountQuota, readAccountQuota} from "./AccountQuota";
import {attachmentFileUri, desktopAttachmentHistory} from "./DesktopAttachmentHistory";
import {CodexApprovalHandler} from "./permissions/CodexApprovalHandler";
import {isRecord} from "./permissions/json";
import {validateInitialConfigOptions} from "./SessionConfigOptions";
import {PermissionLifecycleContext} from "./permissions/lifecycle";
import {CodexElicitationHandler} from "./CodexElicitationHandler";
import {renderAgentMessageText} from "./agent-message-text/AgentMessageText";
import {type CodexAuthRequest, getCodexAuthMethods, getCodexAuthMethodsV2, isCodexAuthRequest} from "./CodexAuthMethod";
import {clientSupportsUrlElicitation} from "./ElicitationCapabilities";
import type {ProviderStartupConfig} from "./CodexConfigOverride";
import {isDeepStrictEqual} from "node:util";
import {createMcpServerSignIn} from "./mcp/McpServerSignIn";
import {attributeMcpRequest} from "./mcp/McpRequestAttribution";
import {getRequestedMcpServerNames, McpSessionStartup, parseMcpStartupAwaitTimeoutMs} from "./mcp/McpSessionStartup";
import {
    CodexAcpClient,
    type GatewayConfig,
    type JsonObject,
    OPENAI_PROVIDER_ID,
    type SessionMetadata,
    type SessionMetadataWithThread,
    type RecordedSubagentEntry,
    type UrlElicitationRequester,
    withoutDuplicateReviewText,
} from "./CodexAcpClient";
import {CodexAppServerClient, type ApprovalHandler, type ElicitationHandler} from "./CodexAppServerClient";
import {
    isAccountReadAccountChangedError,
    isAccountReadAuthFailureError,
    isAccountReadUnavailableError,
    isNoActiveTurnError,
    isNonSteerableTurnError,
    isThreadNotFoundError,
    isThreadNotLoadedError,
    parseExpectedActiveTurnMismatch,
    sessionNotFoundRequestError,
    storedSessionError,
} from "./CodexThreadErrors";
import {type CodexConnection} from "./CodexJsonRpcConnection";
import {AppServerRecovery, recoveryLimitsFromEnv} from "./app-server-recovery/AppServerRecovery";
import {
    CODEX_PROCESS_EXITED_ERROR_CODE,
    isAppServerUnavailableError,
    SessionReplacedError,
    ThreadRefusedError,
    UnpersistedSessionLostError,
} from "./app-server-recovery/AppServerExit";
import {CodexAppServerSupervisor} from "./app-server-recovery/CodexAppServerSupervisor";
import {lossAwareConnection} from "./app-server-recovery/LossAwareConnection";
import {AppServerConnectionLostError} from "./app-server-recovery/ConnectionLoss";
import {
    type AcpClientConnection,
    ACPSessionConnection,
    AcpV2Connection,
    type UpdateSessionEvent,
} from "./ACPSessionConnection";
import type * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {McpHttpRequestAttribution} from "@agentclientprotocol/sdk/experimental/mcp-http";
import {toV1ClientCapabilitiesView} from "./AcpV2ClientCapabilities";
import {toV1InitialConfigOptions, toV1SetSessionConfigOptionRequest, toV2ConfigOptions} from "./AcpV2ConfigOptions";
import type {ReplayedEntities} from "./AcpV2Replay";
import {toV2AvailableCommands} from "./AcpV2SessionUpdate";
import {changesSystemPrompt, clientSystemPromptText, toV1SystemPrompt, type SessionInstructions} from "./ClientSystemPrompt";
import {
    AcpV2PromptKeys,
    isInsertedUserMessage,
    keyedPromptId,
    postInsertionFailureText,
    toV1PromptRequest,
    assertPromptContentSupported,
    toV2Failure,
    toV2IdleState,
    type UserMessageInsertion,
    type V2SteeringPrompt,
} from "./AcpV2Prompt";
import type {InputModality, ReasoningEffort, ServerNotification} from "./app-server";
import type {
    Account,
    AccountUpdatedNotification,
    GetAccountResponse,
    Model,
    RateLimitSnapshot,
    ReasoningEffortOption,
    Thread,
    ThreadGoal,
    ThreadGoalStatus,
    ThreadItem,
    ThreadItemEntry,
    ThreadItemsListResponse,
    Turn,
    TurnStatus,
    UserInput
} from "./app-server/v2";
import type {RateLimitsMap} from "./RateLimitsMap";
import {ModelId} from "./ModelId";
import {normalizeSessionTitle} from "./SessionTitle";
import {AgentMode, MODE_CONFIG_ID} from "./AgentMode";
import {
    LODY_PLAN_MODE_CONFIG_ID,
    createCollaborationModeConfigOption,
    DEFAULT_COLLABORATION_MODE,
    parseCollaborationMode,
    PLAN_COLLABORATION_MODE,
} from "./CollaborationModeConfig";
import type {ModeKind} from "./app-server/ModeKind";
import {
    createModelConfigOption,
    createReasoningEffortConfigOption,
    findSupportedEffort,
    formatModelDisplayName,
    MODEL_CONFIG_ID,
    REASONING_EFFORT_CONFIG_ID,
} from "./ModelConfigOption";
import type {TokenCount} from "./TokenCount";
import {PromptTokenUsage, ZERO_TOKEN_COUNT, toPromptUsage} from "./TokenCount";
import {CodexTurnUsage} from "./CodexUsage";
import {CodexCommands, type CommandHandleOptions, type PromptKind} from "./CodexCommands";
import {GoalPromptLifecycle} from "./GoalPromptLifecycle";
import {SteeringQueue, type SteerIdleFallback} from "./SteeringQueue";
import type {TurnStartReservation} from "./TurnStartReservation";
import type {QuotaMeta} from "./QuotaMeta";
import {logger} from "./Logger";
import {sanitizeMcpServerName} from "./McpServerName";
import {createResponseItemHistoryFallbackUpdates} from "./ResponseItemHistoryFallback";
import {toLodyRateLimitsResponse} from "./LodyRateLimits";
import {modelListCatalog, readBundledModelCatalog, writeModelCatalog} from "./ModelCatalog";
import {settledWithin} from "./StdUtils";
import type {ToolCallReports} from "./ToolCallReports";
import {AcpClientDelivery} from "./AcpClientDelivery";
import {throwIfRequestCancelled, withRequestCancellation} from "./RequestCancellation";
import {type AcpMcpServer, getMcpServerName, type WithAcpMcpServers} from "./McpServerConfig";
import {
    CODEX_STEER_APPLIED_METHOD,
    CODEX_LODY_CAPABILITIES,
    CODEX_LODY_V2_CAPABILITIES,
    AUTH_STATUS_META_KEY,
    AUTH_STATUS_UPDATE_METHOD,
    authStatusCapability,
    type AuthStatus,
    type AuthenticationStatusResponse,
    GOAL_CONTROL_METHOD,
    isExtMethodRequest,
    parseGoalPromptControl,
    LEGACY_SET_SESSION_MODEL_METHOD,
    type LegacyLoadSessionResponse,
    type LegacyNewSessionResponse,
    type LegacyResumeSessionResponse,
    type LegacySessionModelState,
    type LegacySetSessionModelRequest,
    type LegacySetSessionModelResponse,
    type LodyReadSessionHistoryRequest,
    type LodyReadSessionHistoryResponse,
    SESSION_STEERING_METHOD,
    type SessionSteerRequest,
    type SessionSteeringResponse,
} from "./AcpExtensions";
import {type KnownModelsRequest, type KnownModelsResponse, knownModelsResponse} from "./KnownModels";
import {AcpToolCallRenderer} from "./tool-calls/AcpToolCallRenderer";
import {ClientCapabilities} from "./tool-calls/ClientCapabilities";
import {CollabAgentReporter} from "./tool-calls/reporters/CollabAgentReporter";
import {CommandReporter} from "./tool-calls/reporters/CommandReporter";
import {CompactionReporter} from "./tool-calls/reporters/CompactionReporter";
import {DynamicToolReporter} from "./tool-calls/reporters/DynamicToolReporter";
import {FileChangeReporter} from "./tool-calls/reporters/FileChangeReporter";
import {ImageGenerationReporter} from "./tool-calls/reporters/ImageGenerationReporter";
import {ImageViewReporter} from "./tool-calls/reporters/ImageViewReporter";
import {McpToolReporter} from "./tool-calls/reporters/McpToolReporter";
import {PlanReviewReporter} from "./tool-calls/reporters/PlanReviewReporter";
import {SubagentActivityReporter} from "./tool-calls/reporters/SubagentActivityReporter";
import {WebSearchReporter} from "./tool-calls/reporters/WebSearchReporter";
import {
    clientSupportsBooleanConfigOptions,
    changeSpeedTier,
    createFastModeConfigOption,
    createSpeedConfigOption,
    FAST_MODE_CONFIG_ID,
    FAST_MODE_FAST,
    FAST_MODE_OFF,
    FAST_MODE_ON,
    FAST_MODE_ULTRAFAST,
    modelSpeedTierOptions,
    modelSpeedTiers,
    parseSpeedTierConfigValue,
    parseSpeedTierFromServiceTier,
    resolveSpeedServiceTier,
    ULTRAFAST_MODE_CONFIG_ID,
    type CodexSpeedTier,
} from "./FastModeConfig";
import packageJson from "../package.json";
import {SteerLanding} from "./SteerLanding";
import {isJetBrains2026_1Client} from "./JBUtils";
import {resolveTerminalOutputMode} from "./TerminalOutputMode";
import {sanitizeReasoningParts} from "./ReasoningText";
import {createSessionNotice} from "./SessionNotice";
import {
    beforeUserMessageCursorUpdate,
    endCursorUpdate,
    resolveCursorTurn,
    resolveForkTurn,
    clientSupportsCursors,
    forkCursorUpdate,
    ReplayCursors,
    withRewindCapability,
    type CursorEntity,
    type CursorUpdate,
} from "./SessionCursors";
import {
    rewindSession,
    SESSION_REWIND_METHOD,
    type SessionRewindRequest,
    type SessionRewindResponse,
} from "./SessionRewind";
import {
    invalidSessionReadCursor,
    parseSessionReadParams,
    SESSION_READ_META_KEY,
    SESSION_READ_METHOD,
    sessionAlreadyOpenRequestError,
    sessionReadCapability,
    type SessionReadRequest,
    type SessionReadResponse,
} from "./SessionRead";
import {
    type SessionReadChildProbe,
    SessionReadSnapshot,
    type SessionReadStorageObservation,
    sessionReadChildTip,
    sessionReadStorageMetadata,
    sessionReadStorageTip,
} from "./SessionReadSnapshot";
import {asyncQuestionReplyHistory, AsyncQuestionClient, AsyncQuestionElicitations, isAsyncQuestionReplyPrompt, renderAsyncQuestionReply} from "./CodexAsyncQuestions";
import {
    createAgentTextMessageChunk,
    createAgentTextThoughtChunk,
    createCodexAgentMessageMeta,
    createMessagePhaseMeta,
    createCodexMessagePhaseMeta,
    createUserMessageChunk,
} from "./ContentChunks";
import {
    publishGoalSessionInfo,
    sameThreadGoalSnapshot,
    type ThreadGoalSnapshot,
    toThreadGoalSnapshot,
} from "./ThreadGoalSnapshot";
import {
    subagentProtocol,
    type SubagentAwareSessionCapabilities,
} from "./subagents/AcpSubagents";
import {
    CodexSubagentEventRouter,
    reportSubagentModel,
    type SubagentModels,
} from "./subagents/CodexSubagentEventRouter";
import {isRootAgentPath, nameFromAgentPath} from "./subagents/CodexAgentPath";
import {isHiddenSpawn, StandardSubagentEventRouter} from "./subagents/StandardSubagentEventRouter";
import {isAbsoluteProtocolPath} from "./PathUtils";
import {SubagentAssociations} from "./subagents/SubagentAssociations";
import {SubagentInteractionHandlers} from "./subagents/SubagentInteractionHandlers";
import type {SubagentEventRouter} from "./subagents/SubagentEventRouter";
import {subagentConfigurationOptions} from "./subagents/SubagentConfiguration";
import {listCodexHooks, trustCodexHooks, type CodexHookIdentity} from "./CodexHookTrust";
import type {HooksListEntry} from "./app-server/v2/HooksListEntry";
import {
    accountFromUpdated,
    fromAccount,
    fromAccountUpdated,
    sameAuthStatus,
    toAcpAuthStatus,
} from "./AuthStatusMeta";
import {randomUUID} from "node:crypto";
import {PromptSuggestionGenerator, promptSuggestionsEnabled, promptSuggestionsMeta} from "./PromptSuggestionGenerator";
import {once} from "node:events";
import {
    AIR_AGENT_FILE_CHANGE_REPORT_KEY,
    AIR_CUSTOM_INSTRUCTIONS_KEY,
    AIR_ASYNC_TASKS_KEY,
    AIR_CODEX_HOOKS_KEY,
    AIR_DIFF_PATCH_KEY,
    AIR_NATIVE_SUBAGENT_SESSIONS_KEY,
    AIR_PLAN_CONTENT_DELTA_KEY,
    AIR_RAW_INPUT_RENDERING_KEY,
    AIR_RECOMMENDED_CONFIG_VALUE_KEY,
    AIR_EXTENSION_CAPABILITIES_KEY,
    AIR_EXTENSION_VERSION,
    AIR_GOAL_KEY,
    AIR_EXTENSION_VERSION_KEY,
    AIR_META_KEY,
    AIR_MODEL_LIST_KEY,
    AIR_KNOWN_MODELS_KEY,
    AIR_SESSION_FAILURE_KEY,
    AIR_SESSION_REWIND_KEY,
    clientSupportsAirCapability,
    isAirClient,
    JETBRAINS_META_KEY,
    publishAirSessionMetadata,
} from "./AirExtension";
import type {SessionOptionMetadata} from "./SessionMetadata";
import {SessionIndexService} from "./SessionIndexService";
import type {SessionIndexTitleState} from "./SessionIndexTitles";
import {ASYNC_TASK_STOP_METHOD} from "./async-tasks/AsyncTaskExtension";
import {CodexBackgroundTasks} from "./async-tasks/CodexBackgroundTasks";
import {clientSupportsCompaction, CodexSessionCompactions, createCompactionUpdate} from "./CodexSessionCompactions";
import {CodexSessionToolCalls} from "./CodexSessionToolCalls";
import {McpAppCalls, McpAppsService, readMcpAppMeta} from "./McpApps";
import {
    type AgentFileChangeReport,
    type AgentFileChangeReportRequest,
    type AgentFileChangeReportUnavailableReason,
    type AgentFileChangeWorkspace,
    AgentFileChangeReportError,
    captureAgentFileChangeWorkspace,
    createReportedAgentFileChangeReport,
    createUnavailableAgentFileChangeReport,
    parseAgentFileChangeReportRequest,
} from "./AgentFileChangeReport";


interface SessionOptionState {
    /** Client selections that a Codex thread read or resume may not yet reflect. */
    localConfigOverrides?: Set<string>;
    currentModelId: string,
    availableModels: Array<Model>,
    supportedReasoningEfforts: Array<ReasoningEffortOption>,
    supportedInputModalities: Array<InputModality>,
    agentMode: AgentMode,
    availableAgentModes: AgentMode[],
    collaborationMode: ModeKind,
    fastModeEnabled: boolean;
    currentModelSupportsFast: boolean;
    speedTier?: CodexSpeedTier | null;
    currentModelSpeedTiers?: CodexSpeedTier[];
    clientCapabilities: ClientCapabilities;
}

/** The count of children that a quiet `_session/read` poll probes at once. */
const SESSION_READ_PROBE_CONCURRENCY = 8;

type HistoryReplayState = {
    sessionId: string;
    cwd: string;
    clientCapabilities: ClientCapabilities;
    rewindable: boolean;
    hasTurn: boolean;
    lastEndedTurnId: string | null;
    endCursorEntity: CursorEntity | null;
    sessionTitle: string | null;
    sessionTitleSource: SessionState["sessionTitleSource"];
    subagents: SubagentEventRouter;
    delivery?: AcpClientDelivery;
    strictChildHistory?: boolean;
    /** A read collects the `disconnected` states of native children here and sends them after the history. */
    currentState?: Array<() => Promise<void>>;
    asyncTasks?: CodexBackgroundTasks;
    availableModels?: Array<Model>;
    currentModelId?: string;
    mcpApps?: McpAppCalls;
    /** A read probes each child before it reads the child, so that a quiet poll can check the child. */
    storage?: SessionReadStorageObservation;
};

export interface SessionState extends SessionIndexTitleState, SessionOptionState {
    turnUsage?: CodexTurnUsage;
    sessionId: string,
    instructions?: SessionInstructions;
    /** The active turn: its completion, errors and stop reason are matched against this id. */
    currentTurnId: string | null;
    /**
     * The id from the latest `turn/started`, which `turn/interrupt` and `turn/steer` need. It
     * differs from `currentTurnId` only for a review: Codex reports the review's events and
     * completion under the parent turn id, but treats the reviewer child turn as the running one.
     */
    interruptTurnId: string | null;
    /**
     * The Codex-reported turn currently running on this thread (`turn/started` to
     * `turn/completed`), tracked independently of whether a `session/prompt` started it. Backs
     * the v2 "Codex turn running" busy signal and the `running`/`idle` states sent for a turn no
     * v2 prompt owns (an auto goal continuation, or a turn Codex starts right after
     * `session/resume`).
     */
    codexReportedRunningTurnId: string | null;
    lastTokenUsage: TokenCount | null;
    totalTokenUsage: TokenCount | null;
    /** ACP prompt summary only; Core billing is owned by turnUsage. */
    promptTokenUsage: PromptTokenUsage | null;
    /** The token usage of the current or last prompt, which its PromptResponse reports. */
    /** Whether the thread may have token usage from before this session, as a loaded, resumed or forked thread. */
    threadHasHistory: boolean;
    /** Whether the session has a turn that a replay sent or that started here: the next prompt then has a cursor before it. */
    hasTurn: boolean;
    /** The newest turn that ended, as far as the adapter saw: the end cursor lies after it (see `publishEndCursor`). */
    lastEndedTurnId: string | null;
    /** The last entity that the client held when it got the newest end cursor. */
    endCursorEntity: CursorEntity | null;
    /** Whether `thread/revert` takes the thread: not ephemeral, with paginated history. */
    rewindable: boolean;
    rolloutPath: string | null;
    /** A `_session/rewind` runs. The reload that `thread/revert` makes reports its thread status, which the client need not see. */
    rewinding: boolean;
    modelContextWindow: number | null;
    rateLimits: RateLimitsMap | null;
    account: Account | null;
    authConfigured: boolean;
    authProvider: string | null;
    cwd: string;
    additionalDirectories: string[];
    mcpServers?: Array<AcpMcpServer>;
    sessionMcpServers?: Array<string>;
    currentGoal?: ThreadGoalSnapshot | null;
    goalRevision: number;
    sessionTitle: string | null;
    sessionTitleSource: "unset" | "fallback" | "explicit" | "unknown";
    sessionFailure?: SessionFailure;
    /** Best-effort follow-up sampling for Core and AIR clients. */
    promptSuggestions?: PromptSuggestionGenerator | undefined;
    subagents: SubagentEventRouter;
    subagentTransition?: Promise<void>;
    asyncTasks: CodexBackgroundTasks;
    compactions: CodexSessionCompactions;
    toolCallReports: ToolCallReports;
    /**
     * Tool-call items reported `item/started` but not yet `item/completed`, for item types
     * with no outstanding-item tracker of their own. A provider restart's close-out fails
     * whatever is still open here for a turn the dead app-server process never finished.
     */
    openToolCalls: CodexSessionToolCalls;
    mcpApps: McpAppCalls;
}

type HistoryProjectionState = Pick<
    SessionState,
    "sessionId" | "sessionTitle" | "sessionTitleSource"
>;

export type SessionFailureCategory =
    | "connection" | "access" | "limit" | "request" | "service" | "unknown";

export type SessionFailureAction = "retry" | "login" | "new_session";

/**
 * How loudly the client should render the record. Absent on the wire means `error`, so an AIR build
 * that predates warning support keeps treating every record it receives as a failure.
 */
export type SessionFailureSeverity = "error" | "warning";

export interface SessionFailure {
    id: string;
    revision: number;
    category: SessionFailureCategory;
    severity: SessionFailureSeverity;
    title: string;
    details?: string;
    actions: SessionFailureAction[];
}

// Codex persists this identity in userMessage.clientId, so history can omit the internal command.
const PLAN_IMPLEMENTATION_MESSAGE_ID_PREFIX = "codex-acp:plan-implementation:";

/**
 * Backoff for re-sending `turn/interrupt` when Codex reports the turn is not
 * interruptible yet. Covers the sub-second window between a turn's first
 * streamed event -- which is what prompts a client to cancel in the first
 * place -- and Codex registering the turn as interruptible.
 */
const NO_ACTIVE_TURN_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];
const AUTH_STATUS_QUERY_TIMEOUT_MS = 100;

function foregroundFromThreadStatus(status?: Thread["status"]): boolean | "unknown" {
    return status?.type === "notLoaded" ? "unknown" : status?.type === "active";
}

/**
 * How long after its start `session/load` waits for the account read when `thread/resume` is done or failed.
 * A missing login needs no network call, so the read answers fast and the load fails with `auth_required`.
 * A ChatGPT login waits for the ChatGPT backend, which the app-server waits for up to 15 s.
 * Such a read can still find a login that does not work, for example a revoked token (401).
 * The load then answers without the read, and `applyLateAccountRead` reports the answer later.
 */
const ACCOUNT_READ_LOAD_GRACE_MS = 1_000;

/** A promise plus its own `resolve`, for settling a promise from outside its executor. */
function createDeferred<T>(): [Promise<T>, (value: T) => void] {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return [promise, resolve];
}

/**
 * Maps a turn id to the id Codex accepts for `turn/interrupt` and `turn/steer`. For the session's
 * current turn that is the latest `turn/started` id (a review's child turn), once one arrived.
 */
function codexRunningTurnId(sessionState: SessionState, turnId: string): string {
    return sessionState.currentTurnId === turnId
        ? sessionState.interruptTurnId ?? turnId
        : turnId;
}

/**
 * Legacy stop reason for an unowned runtime turn. Standard v2 failure details are supplied separately.
 */
function stopReasonForUnownedTurn(status: TurnStatus): acp.StopReason {
    switch (status) {
        case "completed":
        case "failed":
            return "end_turn";
        case "interrupted":
            return "cancelled";
        case "inProgress":
            // turn/completed never reports an in-progress turn.
            return "end_turn";
    }
}

/**
 * Approval/elicitation handlers for the baseline Codex turn tracker installed before any prompt
 * has run. They answer exactly as app-server already defaults to for a thread with no
 * handler registered, since nothing here can meaningfully act on a request until a real prompt
 * is issued.
 */
const DENY_ALL_APPROVALS: ApprovalHandler = {
    handleCommandExecution: async () => ({decision: "cancel"}),
    handleFileChange: async () => ({decision: "cancel"}),
    handlePermissionsRequest: async () => ({permissions: {}, scope: "turn", strictAutoReview: false}),
};

const DENY_ALL_ELICITATIONS: ElicitationHandler = {
    handleElicitation: async () => ({action: "cancel", content: null, _meta: null}),
    handleUserInput: async () => ({answers: {}}),
};

function clientSupportsTypedSessionFailures(capabilities: acp.ClientCapabilities | null): boolean {
    return clientSupportsAirCapability(capabilities, AIR_SESSION_FAILURE_KEY);
}

function clientSupportsAgentFileChangeReports(capabilities: acp.ClientCapabilities | null): boolean {
    return clientSupportsAirCapability(capabilities, AIR_AGENT_FILE_CHANGE_REPORT_KEY);
}

interface ActiveAuthState {
    account: Account | null;
    authConfigured: boolean;
}

type SessionOpenOperation =
    | { kind: "new"; request: WithAcpMcpServers<acp.NewSessionRequest> }
    | { kind: "resume"; request: WithAcpMcpServers<acp.ResumeSessionRequest> }
    | { kind: "fork"; request: WithAcpMcpServers<acp.ForkSessionRequest> };

type SessionOpenResult = [
    SessionId,
    LegacySessionModelState,
    SessionModeState,
    acp.AvailableCommand[],
];

/**
 * An account read that a session open already has. `null` means no read.
 * `"unavailable"` means a read that failed without an answer about the login, see {@link isAccountReadUnavailableError}.
 */
type KnownAccount = GetAccountResponse | "unavailable" | null;

/** True for the `auth_required` error that {@link CodexAcpServer.checkAuthorization} throws. */
function isAuthRequiredError(error: unknown): boolean {
    return error instanceof RequestError && error.code === RequestError.authRequired().code;
}

interface PendingTurnStart {
    promise: Promise<string | null>;
    resolve: (turnId: string | null) => void;
}

interface ActivePrompt {
    inputKind: PromptKind;
    completion: Promise<void>;
    closeSignal: Promise<null>;
    cancelSignal: Promise<null>;
    signal: AbortSignal;
    /** Cancels client interactions while a Codex turn waits for its interrupt to complete. */
    interactionSignal: AbortSignal;
    cancelRequested: boolean;
    abortInteractions: () => void;
    currentTurn: { threadId: string, turnId: string } | null;
    hasCompletedTurn: boolean;
    nativeCommandInFlight: boolean;
    requestCancel: () => void;
    requestClose: () => void;
    complete: () => void;
    clientCancelSignal: Promise<null>;
    requestClientCancel: () => void;
}

interface PendingSteer {
    prompt: acp.ContentBlock[];
    activePrompt: ActivePrompt;
    threadId: string;
    turnId: string;
    requestPending: boolean;
    acknowledgement: Promise<void> | null;
    applied: Promise<void>;
    resolveApplied: () => void;
}

export interface CodexProcessState {
    connection: CodexConnection;
    codexPath: string | undefined;
    config: JsonObject | undefined;
    appServerStartupArgs: string[];
    /** The provider routing of the next app-server; see `CodexAcpClient.providerStartupConfig`. */
    providerStartupConfig?: ProviderStartupConfig;
    modelProvider: string | undefined;
    stderr: string;
    stderrProcess?: CodexConnection["process"];
    /** Owns the app-server child; created by `index.ts`, or by the server for a state without one. */
    supervisor?: CodexAppServerSupervisor;
}

export class CodexAcpServer {
    private codexAcpClient: CodexAcpClient;
    private peer: ReturnType<CodexAcpServer["createPeer"]>;
    private get clientDelivery() { return this.peer.delivery; }
    private get connection() { return this.peer.delivery.asClientConnection(); }
    private get mcpServerSignIn() { return this.peer.mcpSignIn; }
    get protocolVersion(): 1 | 2 { return this.peer.v2 ? 2 : 1; }
    private initializeResponseDelivery: "direct" | "pending" | "written" = "direct";
    private readonly accountQuota = new AccountQuota(
        () => {
            const client = this.codexAcpClient;
            return this.runWithProcessCheck(() => readAccountQuota(client), client);
        },
        snapshot => {
            void (this.peer.v2 ?? this.connection).notify(acp.methods.client.quota.statusUpdate, snapshot)
                .catch(error => logger.log("Failed to send quota update", {error: String(error)}));
        },
        () => this.authObserver !== null && this.initializeResponseDelivery !== "pending",
    );
    private readonly defaultAuthRequest: CodexAuthRequest | null;
    private readonly getExitCode: () => number | null;
    private readonly getRecentStderr: () => string;
    private readonly managedChatgptProfile: boolean;
    private readonly sessionFailureIds: SessionFailureIds;
    private availableCommands: CodexCommands;
    private get clientCapabilities() { return this.initializeRequest?.clientCapabilities ?? null; }
    /** The capability choices of the client for tool call and plan reports. */
    private capabilities: ClientCapabilities;
    private booleanConfigOptionsSupported: boolean;
    /** Last `authStatus` pushed to the client; used to suppress duplicates. */
    private currentAuthStatus: AuthStatus | null;
    private acpAuthStatus: acp.AuthStatusResponse = {state: "unknown"};
    private authStatusRead: {version: number; done: Promise<void>} | null = null;
    private authObserver: {client: CodexAcpClient; stop: () => void} | null = null;
    /**
     * The last known account of the agent. Every successful account read and every `account/updated` sets it,
     * and a logout clears it. A session open takes it when the account read is unavailable.
     */
    private lastAccountRead: Pick<GetAccountResponse, "account" | "requiresOpenaiAuth"> = {account: null, requiresOpenaiAuth: true};
    /**
     * A session/auth operation or an account/updated event supersedes a pending read,
     * even if the displayed fields don't change. Asking for status does not.
     */
    private authStatusVersion = 0;
    /** Ends the latest client login when the client starts another one, see {@link authenticate}. */
    private replaceClientLogin: AbortController | null = null;

    private readonly sessions: Map<string, SessionState>;
    private readonly subagentAssociations = new SubagentAssociations();
    private readonly subagentInteractionHandlers = new WeakMap<StandardSubagentEventRouter, SubagentInteractionHandlers>();
    private readonly pendingTurnStarts: Map<string, PendingTurnStart>;
    private readonly activePrompts: Map<string, ActivePrompt>;
    private readonly historyTurnIds = new WeakMap<ThreadItem, string>();
    private readonly pendingSteers: Map<string, Map<string, PendingSteer>>;
    /** Tail of the per-session turn-start FIFO; see `acquireTurnStartReservation`. */
    private readonly turnStartQueueTail: Map<string, {promise: Promise<void>; settled: boolean}>;
    /** The `_session/rewind` requests that run, so that a provider restart waits for them. */
    private readonly sessionRewinds = new Set<Promise<void>>();
    /** Sessions with a rewind in flight, from the turn-start reservation to the end. */
    private readonly rewindingSessions = new Set<string>();
    private readonly steeringQueues: Map<string, SteeringQueue>;
    /** The async questions of each session, shown while the turn that asked them runs. */
    private readonly asyncQuestions = new Map<string, AsyncQuestionElicitations>();
    /**
     * Steers awaiting their `userMessage` landing, keyed by the minted `clientUserMessageId`
     * passed to `turn/steer`. Native v2 prompts also wait for this insertion before answering.
     * A steer that starts a new turn uses `prompt()` insertion tracking instead.
     */
    private readonly pendingSteerLandings: Map<string, SteerLanding>;
    /** Sessions with a v2 prompt that has not finished yet, including before its turn starts. */
    private readonly v2PromptsInFlight = new Set<string>();
    private readonly v2PromptKeys = new Map<string, AcpV2PromptKeys>();
    /** A cancelled Codex-initiated turn has no prompt reservation to keep later prompts behind its idle. */
    private readonly stoppingRuntimeTurns = new Map<string, {turnId: string; release(): void}>();
    private readonly instructionUpdates = new Set<string>();
    private readonly readingSessions = new Set<string>();
    private readonly sessionReadCheckpoints = new Map<string, {
        cursorId: string;
        metadata: string;
        tip: string;
        title: string | null;
        titleSource: "unset" | "fallback" | "explicit";
        children: Array<{threadId: string; tip: string}>;
    }>();
    /**
     * Per-session callbacks that abort a v2 `session/prompt` still waiting in the turn-start FIFO
     * (queued behind a running turn, not yet inserted). `session/cancel`/`session/close` drop the
     * whole queue for a session by invoking every registered callback here.
     */
    private readonly queuedV2PromptCancellers = new Map<string, Set<() => void>>();
    private readonly closingSessions: Map<string, {count: number; closedSessions: Set<string>}>;
    private readonly sessionGenerations: Map<string, number>;
    private readonly sessionOpenGenerations: Map<string, {generation: number; existing: boolean}>;
    private readonly existingSessionOpens = new Map<string, {count: number; unsubscribeGeneration?: number}>();
    /** Counts the opens of a session id, so a rewind sees an open that began after it. */
    private readonly sessionOpenCounts: Map<string, number>;
    private readonly permissionLifecycleContexts: WeakMap<SessionState, PermissionLifecycleContext>;
    private readonly codexProcessState: CodexProcessState | null;
    /** Brings the app-server back after a crash; `null` without a process state (tests). */
    private readonly recovery: AppServerRecovery<SessionState> | null;
    private initializeRequest: (Pick<acp.InitializeRequest, "clientInfo" | "clientCapabilities"> & {mcpApps?: boolean}) | null = null;
    private providerUpdate: Promise<void> | null = null;
    /** The last provider update failed, so the app-server may not run the routing of the agent. */
    private providerUpdateFailed = false;
    /** Counts the in-place model updates. A session that was being opened during one takes the new models. */
    private modelListUpdates = 0;
    /**
     * Numbers `providers/set` and `providers/disable` requests in arrival order. A listing finishing after a newer
     * request was applied is dropped; a newer request that failed drops nothing.
     */
    private providerRequests = 0;
    private appliedProviderRequest = 0;
    /** The AIR `sessionIndex` extension, see `SessionIndexService.ts`. */
    readonly sessionIndex = new SessionIndexService({
        connection: () => this.connection,
        client: () => this.codexAcpClient,
        ensureAppServer: async () => {
            await this.ensureAppServer();
        },
        runWithProcessCheck: (operation) => this.runWithProcessCheck(operation),
        session: (sessionId) => this.sessions.get(sessionId),
        hasLocalSession: (sessionId) => this.hasLocalSession(sessionId),
        closeSession: async (sessionId) => {
            await this.closeSession({sessionId});
        },
        beginSessionCloseFence: (sessionId) => this.beginSessionCloseFence(sessionId),
        endSessionCloseFence: (sessionId) => this.endSessionCloseFence(sessionId),
    });
    /** The Core `mcpApps` extension, see `McpApps.ts`. */
    readonly mcpApps = new McpAppsService({
        isNegotiated: () => this.capabilities.mcpApps,
        isSubagent: (sessionId) => this.isRestrictedChild(sessionId),
        session: (sessionId) => this.sessions.get(sessionId),
        waitForProviderUpdate: async () => {
            if (this.providerUpdate !== null) await this.waitForProviderUpdate();
        },
        ensureSessionReady: (sessionState) => this.ensureSessionReady(sessionState),
        appServer: () => this.codexAcpClient.appServerClient,
        runWithProcessCheck: (operation) => this.runWithProcessCheck(operation),
    });

    constructor(
        connection: AcpClientConnection | AcpV2Connection,
        codexAcpClient: CodexAcpClient,
        defaultAuthRequest?: CodexAuthRequest,
        getExitCode?: () => number | null,
        getRecentStderr?: () => string,
        codexProcessState?: CodexProcessState,
        managedChatgptProfile = false,
    ) {
        this.sessions = new Map();
        this.pendingTurnStarts = new Map();
        this.activePrompts = new Map();
        this.pendingSteers = new Map();
        this.pendingSteerLandings = new Map();
        this.turnStartQueueTail = new Map();
        this.steeringQueues = new Map();
        this.closingSessions = new Map();
        this.sessionGenerations = new Map();
        this.sessionOpenGenerations = new Map();
        this.sessionOpenCounts = new Map();
        this.permissionLifecycleContexts = new WeakMap();
        this.codexAcpClient = codexAcpClient;
        this.peer = this.createPeer(connection);
        this.defaultAuthRequest = defaultAuthRequest ?? null;
        this.codexProcessState = codexProcessState ?? null;
        this.captureStderr();
        this.getExitCode = getExitCode ?? (() => this.codexProcessState?.connection.process.exitCode ?? null);
        this.getRecentStderr = getRecentStderr ?? (() => this.codexProcessState?.stderr ?? "");
        this.managedChatgptProfile = managedChatgptProfile;
        this.sessionFailureIds = new SessionFailureIds(randomUUID());
        this.capabilities = ClientCapabilities.DEFAULT;
        this.booleanConfigOptionsSupported = false;
        this.currentAuthStatus = null;
        this.availableCommands = this.createAvailableCommands(codexAcpClient);
        this.recovery = this.createRecovery();
    }

    private createPeer(connection: AcpClientConnection | AcpV2Connection) {
        const sessionIsClosing = (id: string) => this.sessionIsClosing(this.subagentAssociations.get(id)?.rootSessionId ?? id);
        const delivery = connection instanceof AcpV2Connection
            ? new AcpClientDelivery(connection.extensionOnlyV1View(), sessionIsClosing, 2)
            : new AcpClientDelivery(connection, sessionIsClosing);
        const client = delivery.asClientConnection();
        if (connection instanceof AcpV2Connection) {
            connection.registerView(client);
            connection.setClientDelivery(delivery);
            connection.setTurnRunningCheck(id => this.isSessionBusy(id));
        }
        const mcpSignIn = createMcpServerSignIn(client, () => this.codexAcpClient, () => this.clientCapabilities);
        const mcpStartup = new McpSessionStartup(
            client, () => this.codexAcpClient, operation => this.runWithProcessCheck(operation),
            mcpSignIn, () => this.capabilities,
            id => this.sessions.has(id) && !this.sessionIsClosing(id),
            (id, signal) => delivery.waitForSessionSetup(id, signal),
        );
        return {delivery, v2: connection instanceof AcpV2Connection ? connection.client : null, mcpSignIn, mcpStartup};
    }

    private createAvailableCommands(client: CodexAcpClient): CodexCommands {
        return new CodexCommands(
            this.connection,
            client,
            (operation) => this.runWithProcessCheck(operation),
            () => this.refreshAuthState(null),
            this.mcpServerSignIn,
            () => this.accountQuota.refreshAndPublish(),
        );
    }

    private get subagentProtocol() {
        return subagentProtocol(this.clientCapabilities, this.protocolVersion);
    }

    usesStandardSubagents(): boolean {
        return this.subagentProtocol === "standard";
    }

    private supportsNativeSubagents(): boolean {
        return this.subagentProtocol !== "hidden";
    }

    private createSubagentRouter(sessionId: string, replay = false, rolloutPath = this.sessions.get(sessionId)?.rolloutPath): SubagentEventRouter {
        const existing = this.sessions.get(sessionId)?.subagents;
        if (this.usesStandardSubagents() && existing instanceof StandardSubagentEventRouter && !existing.isRetired()) return existing;
        const session = new ACPSessionConnection(this.connection, sessionId);
        const release = (id: string) => this.clientDelivery.reports.releaseOpen(id);
        const models = () => {
            const state = this.sessions.get(sessionId);
            return state ? this.subagentModels(state) : null;
        };
        // Resume history may announce children before the response activates the root.
        const setupReady = replay ? null : this.clientDelivery.sessionSetupReady(sessionId);
        const transition = this.sessions.get(sessionId)?.subagentTransition;
        const ready = setupReady ? Promise.all([setupReady, transition]).then(() => {}) : transition;
        const router = this.usesStandardSubagents()
            ? new StandardSubagentEventRouter(sessionId, session, this.subagentAssociations, release, this.capabilities, replay,
                ready,
                id => this.codexAcpClient.appServerClient.runningTurnId(id), models, {
                    read: (id, parent) => this.readLoadedSubagent(id, parent),
                    enqueuePublication: publish => this.codexAcpClient.enqueueSessionTransition(sessionId, publish),
                }, item => this.userMessageContent(item))
            : new CodexSubagentEventRouter(sessionId, this.supportsNativeSubagents(), session, supportsLodySubagentEvents(this.clientCapabilities), release, models);
        if (router instanceof StandardSubagentEventRouter) {
            router.observeTranscript({id: sessionId, path: rolloutPath ?? null});
            this.getSubagentInteractionHandlers(router, sessionId);
        }
        return router;
    }

    private async readLoadedSubagent(threadId: string, parentThreadId: string): Promise<Thread | null> {
        const thread = await this.codexAcpClient.readSubagentThread(threadId);
        if (!thread || thread.id !== threadId || thread.parentThreadId !== parentThreadId || thread.status.type === "notLoaded") return null;
        return thread;
    }

    private getSubagentInteractionHandlers(router: StandardSubagentEventRouter, rootSessionId: string): SubagentInteractionHandlers {
        const existing = this.subagentInteractionHandlers.get(router);
        if (existing) return existing;
        const handlers = new SubagentInteractionHandlers(this.connection, rootSessionId, this.clientCapabilities,
            new AcpToolCallRenderer(this.capabilities));
        router.setInteractionObserver((event, id) => handlers.observe(event, id));
        this.subagentInteractionHandlers.set(router, handlers);
        return handlers;
    }

    private childInteractions(sessionId: string): {approvals: ApprovalHandler; elicitations: ElicitationHandler} | undefined {
        const association = this.subagentAssociations.get(sessionId);
        if (!association) return undefined;
        const router = this.sessions.get(association.rootSessionId)?.subagents;
        return router instanceof StandardSubagentEventRouter && !router.isRetired()
            ? this.getSubagentInteractionHandlers(router, association.rootSessionId)
            : {approvals: DENY_ALL_APPROVALS, elicitations: DENY_ALL_ELICITATIONS};
    }

    private routeChildApprovals(fallback: ApprovalHandler): ApprovalHandler {
        return {
            handleCommandExecution: params => (this.childInteractions(params.threadId)?.approvals ?? fallback).handleCommandExecution(params),
            handleFileChange: params => (this.childInteractions(params.threadId)?.approvals ?? fallback).handleFileChange(params),
            handlePermissionsRequest: params => (this.childInteractions(params.threadId)?.approvals ?? fallback).handlePermissionsRequest(params),
        };
    }

    private routeChildElicitations(fallback: ElicitationHandler): ElicitationHandler {
        return {
            handleElicitation: params => (this.childInteractions(params.threadId)?.elicitations ?? fallback).handleElicitation(params),
            handleUserInput: params => (this.childInteractions(params.threadId)?.elicitations ?? fallback).handleUserInput(params),
        };
    }

    /** Names the ACP session and tool call of an MCP request that Codex sent to a bridged server. */
    mcpRequestAttribution(
        params: Record<string, unknown> | undefined, signal: AbortSignal,
    ): Promise<McpHttpRequestAttribution | undefined> {
        return attributeMcpRequest(params, {
            isOpenRootSession: sessionId => this.sessions.has(sessionId) && this.clientDelivery.canRequestSession(sessionId),
            subagentSessionId: (rootSessionId, threadId) =>
                this.sessions.get(rootSessionId)?.subagents.subagentSessionId(threadId) ?? null,
            toolCallSent: (sessionId, toolCallId, wait) => this.clientDelivery.reports.whenSent(sessionId, toolCallId, wait),
        }, signal);
    }

    assertSessionMutationAllowed(sessionId: string): void {
        if (this.isRestrictedChild(sessionId)) {
            throw RequestError.invalidParams(undefined, "Subagent sessions do not permit client-initiated mutations");
        }
    }

    private isRestrictedChild(sessionId: string): boolean {
        return this.subagentAssociations.isRestricted(sessionId)
            || (this.usesStandardSubagents() && this.codexAcpClient.isSubagentThread(sessionId));
    }

    captureSessionSetup(sessionId: string): () => void {
        const router = this.sessions.get(sessionId)?.subagents;
        if (router instanceof StandardSubagentEventRouter) router.suspendCancellation();
        const generation = this.getSessionGeneration(sessionId);
        const check = () => {
            this.assertInstructionsReady(sessionId);
            if (this.sessionIsClosing(sessionId) || this.getSessionGeneration(sessionId) !== generation) {
                throw RequestError.invalidRequest(undefined, "Session closed while setup was queued");
            }
        };
        check();
        return check;
    }

    dispose(): void {
        this.authObserver?.stop();
        this.authObserver = null;
        this.authStatusVersion++;
        this.peer.mcpStartup.dispose();
        this.clientDelivery.disposeSessionSetups();
        for (const session of this.sessions.values()) session.asyncTasks.clear();
        this.sessionIndex.dispose();
    }

    captureSessionCreationPublication(sessionId: string): () => void {
        const release = this.clientDelivery.captureSessionSetupRelease(sessionId);
        return () => {
            // A client may drop every update for an unknown session before the response.
            const v2 = AcpV2Connection.of(this.connection);
            void v2?.snapshotForegroundState(sessionId, true).catch(error => {
                logger.error(`Failed to send initial foreground state for session ${sessionId}`, error);
            });
            release();
        };
    }

    captureSessionSetupPublication(sessionId: string): () => Promise<void> {
        const session = this.sessions.get(sessionId);
        const release = this.clientDelivery.captureSessionSetupRelease(sessionId);
        return async () => {
            release();
            if (!session || this.sessions.get(sessionId) !== session || this.sessionIsClosing(sessionId)) return;
            const router = session.subagents;
            if (!(router instanceof StandardSubagentEventRouter)) return;
            await this.codexAcpClient.publishSessionSetup(sessionId, () => router.releaseReplay(), () => router.publishReplaySnapshots()).catch(error => {
                logger.error("Failed to release child traffic after session setup", error);
            });
        };
    }

    private async interruptStandardChildren(session: SessionState, requireStopped = false): Promise<void> {
        if (!(session.subagents instanceof StandardSubagentEventRouter)) return;
        const router = session.subagents;
        const includeBackground = this.protocolVersion === 1 || this.sessionIsClosing(session.sessionId);
        const turns = router.activeTurns(includeBackground);
        router.cancelInteractions(includeBackground ? undefined : new Set(turns.map(turn => turn.threadId)));
        let failed = false;
        await Promise.all(turns.map(async turn => {
            try {
                const turnId = turn.turnId;
                if (turnId === null) return;
                router.closeWorkRequests(turn.threadId, turnId);
                await this.codexAcpClient.turnInterrupt({threadId: turn.threadId, turnId});
            } catch (error) {
                // A child can finish independently while close is in flight.
                if (isNoActiveTurnError(error) || isThreadNotFoundError(error) || isThreadNotLoadedError(error)) return;
                failed = true;
                logger.error(`Failed to interrupt child ${turn.threadId}`, error);
            }
        }));
        if (requireStopped && failed) {
            throw RequestError.internalError(undefined, "Codex could not stop child work; retry closing the session");
        }
    }

    private observeSubagentWorkEnd(sessionId: string, event: ServerNotification): void {
        const router = this.sessions.get(sessionId)?.subagents;
        if (router instanceof StandardSubagentEventRouter) router.observeWorkEnd(event);
    }

    private async initializeClient(
        version: 1 | 2, params: Pick<acp.InitializeRequest, "clientInfo" | "clientCapabilities">,
        replacement?: AcpClientConnection | AcpV2Connection,
    ): Promise<void> {
        logger.log("Initialize request received", {protocolVersion: version});
        const capabilities = params.clientCapabilities;
        const parsedCapabilities = version === 2 ? ClientCapabilities.fromV2(capabilities) : ClientCapabilities.from(capabilities);
        const initializeRequest = {
            ...params,
            mcpApps: parsedCapabilities.mcpApps,
        };
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        await this.runWithProcessCheck(() => this.codexAcpClient.initialize(initializeRequest));
        if (replacement) {
            // Version changes are allowed only before the first non-initialize request.
            this.peer = this.createPeer(replacement);
            this.availableCommands = this.createAvailableCommands(this.codexAcpClient);
            this.authStatusVersion++;
            this.currentAuthStatus = null;
            this.acpAuthStatus = {state: "unknown"};
            this.observeInitializeResponse();
            this.accountQuota.reset();
        }
        this.initializeRequest = initializeRequest;
        this.capabilities = parsedCapabilities;
        this.clientDelivery.reports.compareMeta = this.capabilities.airToolCallContract;
        this.booleanConfigOptionsSupported = version === 2 || clientSupportsBooleanConfigOptions(capabilities);
        this.sessionIndex.configure(capabilities);
        this.observeAppServer(this.codexAcpClient);
        if (this.initializeResponseDelivery === "direct") {
            setImmediate(() => void this.publishAuthStatusRead());
        }
    }

    async initialize(params: acp.InitializeRequest, replacement?: AcpClientConnection): Promise<acp.InitializeResponse> {
        await this.initializeClient(1, params, replacement);
        const sessionCapabilities: SubagentAwareSessionCapabilities = {
            resume: { },
            list: { },
            close: { },
            delete: { },
            fork: { },
            ...(this.isSessionConfigEnabled() && {options: {}}),
            title: {},
            additionalDirectories: {},
            // Standard subagent sessions have no Agent-side capability. Only AIR's contract negotiates both sides.
            ...(isAirClient(params.clientCapabilities) ? {subagents: {}} : {}),
            systemPrompt: {},
        };
        return {
            protocolVersion: acp.PROTOCOL_VERSION,
            agentInfo: {
                name: packageJson.name,
                title: "Codex",
                version: packageJson.version,
            },
            agentCapabilities: {
                auth: {
                    logout: {},
                    status: {},
                },
                providers: {},
                quota: {},
                loadSession: true,
                promptCapabilities: {
                    embeddedContext: true,
                    image: true
                },
                sessionCapabilities,
                mcpCapabilities: {
                    acp: this.codexAcpClient.supportsMcpOverAcp,
                    http: true,
                    sse: false
                },
                _meta: {
                    lody: CODEX_LODY_CAPABILITIES,
                    // Presence means "this agent pushes `_auth/status_update`". It
                    // never carries a payload, and the client never asks for one.
                    [AUTH_STATUS_META_KEY]: authStatusCapability(),
                },
            },
            authMethods: getCodexAuthMethods(params.clientCapabilities),
            _meta: this.initializeExtensionsMeta(1),
        };
    }

    async initializeV2(
        params: acpV2.InitializeRequest,
        replacement?: AcpV2Connection,
    ): Promise<acpV2.InitializeResponse> {
        // Existing capability readers take the v1 shape; v2 fields they read keep their relative path.
        const clientCapabilities = toV1ClientCapabilitiesView(params.capabilities);
        await this.initializeClient(2, {clientInfo: params.info, clientCapabilities}, replacement);
        return {
            protocolVersion: 2,
            info: {
                name: packageJson.name,
                title: "Codex",
                version: packageJson.version,
            },
            capabilities: {
                _meta: {
                    lody: CODEX_LODY_V2_CAPABILITIES,
                },
                auth: {
                    status: {},
                    _meta: {
                        // Presence means "this agent pushes `_auth/status_update`".
                        [AUTH_STATUS_META_KEY]: authStatusCapability(),
                    },
                },
                providers: {},
                quota: {},
                session: {
                    prompt: {
                        embeddedContext: {},
                        image: {},
                    },
                    mcp: {
                        stdio: {},
                        http: {},
                        ...(this.codexAcpClient.supportsMcpOverAcp && {acp: {}}),
                    },
                    delete: {},
                    additionalDirectories: {},
                    fork: {},
                    ...(this.isSessionConfigEnabled() && {options: {}}),
                    title: {},
                    systemPrompt: {},
                },
            },
            authMethods: getCodexAuthMethodsV2(clientCapabilities),
            _meta: this.initializeExtensionsMeta(2),
        };
    }

    /**
     * The extension metadata of the initialize response. Only AIR gets the AIR extension, see
     * `docs/air-extensions.md`. v2 has its own terminal, diff and plan updates, so the AIR
     * tool call and plan capabilities are not offered there.
     */
    private initializeExtensionsMeta(protocolVersion: 1 | 2): Record<string, unknown> {
        const airCapabilities = protocolVersion === 1
            ? [
                AIR_SESSION_FAILURE_KEY,
                AIR_DIFF_PATCH_KEY,
                AIR_AGENT_FILE_CHANGE_REPORT_KEY,
                AIR_CUSTOM_INSTRUCTIONS_KEY,
                AIR_NATIVE_SUBAGENT_SESSIONS_KEY,
                AIR_ASYNC_TASKS_KEY,
                AIR_RECOMMENDED_CONFIG_VALUE_KEY,
                AIR_RAW_INPUT_RENDERING_KEY,
                AIR_PLAN_CONTENT_DELTA_KEY,
                AIR_CODEX_HOOKS_KEY,
                ...(this.supportsSessionRewind() ? [AIR_SESSION_REWIND_KEY] : []),
                AIR_MODEL_LIST_KEY,
                AIR_KNOWN_MODELS_KEY,
                ...this.sessionIndex.agentCapabilities(),
            ]
            : [
                AIR_SESSION_FAILURE_KEY,
                AIR_AGENT_FILE_CHANGE_REPORT_KEY,
                AIR_CUSTOM_INSTRUCTIONS_KEY,
                AIR_RECOMMENDED_CONFIG_VALUE_KEY,
                AIR_MODEL_LIST_KEY,
                AIR_KNOWN_MODELS_KEY,
                ...this.sessionIndex.agentCapabilities(),
            ];
        return {
            steering: {
                supported: true,
            },
            [SESSION_READ_META_KEY]: sessionReadCapability(),
            ...(this.capabilities.airClient ? {
                [JETBRAINS_META_KEY]: {
                    [AIR_META_KEY]: {
                        [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
                        [AIR_GOAL_KEY]: {
                            version: GOAL_EXTENSION_VERSION,
                            controlMethod: GOAL_CONTROL_METHOD,
                            actions: [...GOAL_CONTROL_ACTIONS],
                        },
                        [AIR_EXTENSION_CAPABILITIES_KEY]: airCapabilities,
                    },
                },
            } : {}),
        };
    }

    async listHooks(cwd: string): Promise<HooksListEntry> {
        await this.readyForSessionlessRequest();
        return await this.runWithProcessCheck(() => listCodexHooks(this.codexAcpClient.appServerClient, cwd));
    }

    async quotaStatus(afterWrite: (callback: (successful: boolean) => void) => void): Promise<acp.QuotaStatusResponse> {
        await this.readyForSessionlessRequest();
        return this.accountQuota.status(afterWrite);
    }

    /**
     * Answers `_providers/models` from the running app-server; see `docs/known-models.md`.
     * It reads every page of `model/list` with no `modelProvider` and no `includeHidden`, so hidden models are left out,
     * and it does not narrow the list to a gateway listing.
     */
    async listKnownModels(params: KnownModelsRequest): Promise<KnownModelsResponse> {
        await this.readyForSessionlessRequest();
        return await this.runWithProcessCheck(async () =>
            knownModelsResponse(await this.codexAcpClient.fetchCodexModels(), params.candidateModels ?? []));
    }

    async trustHooks(cwd: string, hooks: CodexHookIdentity[]): Promise<{trusted: boolean}> {
        await this.readyForSessionlessRequest();
        return {trusted: await this.runWithProcessCheck(() => trustCodexHooks(this.codexAcpClient.appServerClient, cwd, hooks))};
    }

    async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const methodRequest = { method: method, params: params };
        if (!isExtMethodRequest(methodRequest)) {
            return {};
        }
        switch (methodRequest.method) {
            case "authentication/status":
                return await this.readAuthenticationStatus();
            case "authentication/logout": {
                await this.logout({});
                return {};
            }
            case LEGACY_SET_SESSION_MODEL_METHOD:
                return await this.unstable_setSessionModel(this.parseLegacySetSessionModelParams(methodRequest.params));
            case SESSION_STEERING_METHOD:
                return await this.executeOrQueueSteeringRequest(this.parseSessionSteerParams(methodRequest.params));
            case SESSION_READ_METHOD:
                return await this.readSession(parseSessionReadParams(methodRequest.params));
            case SESSION_REWIND_METHOD:
                return await this.rewindSession(methodRequest.params);
            case ASYNC_TASK_STOP_METHOD: {
                if (this.providerUpdate !== null) {
                    await this.waitForProviderUpdate();
                }
                const sessionState = this.sessions.get(methodRequest.params.sessionId);
                if (!sessionState) return {stopped: false};
                // A task of a dead app-server is failed already; stopping it needs no restarted one.
                if (this.recovery !== null && !this.recovery.sessionIsLive(sessionState)) return {stopped: false};
                return {
                    stopped: await this.runWithProcessCheck(
                        () => sessionState.asyncTasks.stop(methodRequest.params.asyncTaskId),
                    ),
                };
            }
            case GOAL_CONTROL_METHOD: {
                const sessionState = this.sessions.get(methodRequest.params.sessionId);
                if (!sessionState) {
                    throw RequestError.invalidParams(undefined, `Unknown session: ${methodRequest.params.sessionId}`);
                }
                if (this.providerUpdate !== null) {
                    await this.waitForProviderUpdate();
                }
                const sessionReady = this.ensureSessionReady(sessionState);
                if (sessionReady) await sessionReady;
                if ((methodRequest.params.action === "set" || methodRequest.params.action === "resume")
                    && this.rewindingSessions.has(sessionState.sessionId)) {
                    // These can start a turn, and a rewind must not meet one between its checks and `thread/revert`.
                    throw RequestError.invalidRequest(`Session ${sessionState.sessionId} is being rewound: retry after the rewind`);
                }
                const sessionGeneration = this.getSessionGeneration(sessionState.sessionId);
                if (methodRequest.params.action === "set") {
                    const objective = methodRequest.params.objective;
                    await this.runWithProcessCheck(() => this.codexAcpClient.setGoal(sessionState.sessionId, objective));
                } else if (methodRequest.params.action === "pause") {
                    const goal = await this.runWithProcessCheck(() => this.codexAcpClient.setGoalStatus(sessionState.sessionId, "paused"));
                    if (this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, toThreadGoalSnapshot(goal), false);
                    }
                } else if (methodRequest.params.action === "resume") {
                    let updatedGoal: ThreadGoal | null = null;
                    await this.runWithProcessCheck(() => this.codexAcpClient.resumeGoal(
                        sessionState.sessionId,
                        undefined,
                        (goal) => {
                            updatedGoal = goal;
                        },
                    ));
                    if (updatedGoal !== null && this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, toThreadGoalSnapshot(updatedGoal), false);
                    }
                } else if (methodRequest.params.action === "clear") {
                    await this.runWithProcessCheck(() => this.codexAcpClient.clearGoal(sessionState.sessionId));
                    if (this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, null, false);
                    }
                }
                return {};
            }
        }
    }

    /**
     * Answers `authentication/status`.
     *
     * An unavailable account read still tells that the agent has a ChatGPT login, because only such a login
     * runs the routing discovery, see {@link isAccountReadUnavailableError}. The answer is then `chat-gpt` with
     * the email of the last known account, or an empty email. A read that failed because the login does not
     * work answers `unauthenticated`, see {@link isAccountReadAuthFailureError}. Another error rejects.
     */
    private async readAuthenticationStatus(): Promise<AuthenticationStatusResponse> {
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        try {
            return await this.runWithProcessCheck(() => this.codexAcpClient.getAuthenticationStatus());
        } catch (error) {
            if (isAccountReadUnavailableError(error)) {
                logger.log("Account read unavailable, so the authentication status uses the last known account", {error: String(error)});
                const {account} = this.lastAccountRead;
                return {type: "chat-gpt", email: account?.type === "chatgpt" ? account.email ?? "" : ""};
            }
            if (isAccountReadAuthFailureError(error)) {
                logger.log("The account read found that the agent needs a login", {error: String(error)});
                return {type: "unauthenticated"};
            }
            throw error;
        }
    }

    /**
     * Logs in with the default auth request, or throws `auth_required`, when the agent needs a login.
     * Returns the account read that found no login needed, or `null` when there was no read or a login ran.
     * Returns `"unavailable"` when the read failed without an answer about the login, see
     * {@link isAccountReadUnavailableError}. The session open then continues: a missing login fails the
     * resume or the first turn with the real error.
     */
    async checkAuthorization(): Promise<KnownAccount> {
        const requirement = await this.readAccountOrUnavailable(() => this.codexAcpClient.readAuthRequirement());
        if (requirement === "unavailable") return "unavailable";
        logger.log("Auth requirement checked", {authRequired: requirement.required});
        if (requirement.required) {
            if (this.defaultAuthRequest) {
                logger.log("Authenticating with default auth request...", {
                    authRequest: this.defaultAuthRequest
                });
                await this.runLogin(this.defaultAuthRequest)
                logger.log("Authentication completed");
            } else {
                logger.log("Authentication required but no default auth request provided, return to IDE");
                throw RequestError.authRequired(undefined, requirement.reason);
            }
            return null;
        }
        return requirement.account;
    }

    async readRateLimits() {
        return toLodyRateLimitsResponse(
            await this.runWithProcessCheck(() => this.codexAcpClient.getRateLimits()),
        );
    }

    async getOrCreateSession(request: WithAcpMcpServers<acp.NewSessionRequest> | WithAcpMcpServers<acp.ResumeSessionRequest>): Promise<SessionOpenResult> {
        try {
            return await this.tryCreateSession(request);
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            await this.handleError(error);
            throw e;
        }
    }

    private async getOrForkSession(request: WithAcpMcpServers<acp.ForkSessionRequest>): Promise<SessionOpenResult> {
        try {
            return await this.tryOpenSession({kind: "fork", request});
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            await this.handleError(error);
            throw e;
        }
    }

    private handleManagedChatgptRefreshError(error: unknown): void {
        if (!this.managedChatgptProfile || !(error instanceof Error)
            || !error.message.includes("Your access token could not be refreshed")) {
            return;
        }
        // Another native process may already have refreshed this profile's shared keyring entry.
        // An error from this process cannot authorize deleting that entry.
        const message = "This Codex account could not refresh. Its saved credentials were kept. Restart the session to retry; if authentication still fails, add a new provider.";
        if (error.message.includes("refresh token was already used")) {
            throw RequestError.internalError({kind: "codex_refresh_contention", message}, message);
        }
        throw RequestError.internalError(message);
    }

    async handleError(e: Error){
        this.handleManagedChatgptRefreshError(e);
        if (e.message.includes("log out") || e.message.includes("cloud requirements")) {
            if (this.managedChatgptProfile) return;
            await this.runWithProcessCheck(() => this.codexAcpClient.logout());
            await this.refreshAuthState(null);
            throw RequestError.internalError(`${(e.message)}\n\nYou have been logged out. Please try again.`);
        }
        this.throwWorkspaceRoutingError(e);
    }

    /**
     * The app-server reports workspace routing discovery failures as internal
     * errors while opening a session. Only the two observed texts are matched:
     * they are reachability problems, so preserve the original message and add
     * a network hint. They carry no authentication evidence and never map to
     * `authRequired` or a forced logout.
     */
    private throwWorkspaceRoutingError(error: unknown): void {
        if (!(error instanceof Error)) {
            return;
        }
        if (!error.message.includes("workspace routing discovery failed")
            && !error.message.includes("workspace routing discovery timed out")) {
            return;
        }
        const message = `${error.message}\n\nCheck the network connection and any proxy or VPN settings, then try again.`;
        throw RequestError.internalError({kind: "codex_workspace_routing", message}, message);
    }

    /** A turn runs, or a prompt is queued or starting: a turn can change the history of the session. */
    private hasTurnWork(sessionId: string): boolean {
        return this.isSessionBusy(sessionId) || this.activePrompts.has(sessionId)
            || this.pendingTurnStarts.has(sessionId) || this.turnStartQueueTail.get(sessionId)?.settled === false;
    }

    private async withSystemPromptUpdate<T>(
        request: {sessionId: string; systemPrompt?: unknown; _meta?: unknown},
        action: () => Promise<T>,
    ): Promise<T> {
        this.assertInstructionsReady(request.sessionId);
        if (!changesSystemPrompt(request, this.sessions.get(request.sessionId)?.instructions)) return action();
        const sessionId = request.sessionId;
        if (this.hasTurnWork(sessionId)) {
            throw RequestError.invalidParams(undefined, "Cannot change systemPrompt while session work is in progress; retry when idle");
        }
        this.instructionUpdates.add(sessionId);
        try {
            return await action();
        } finally {
            this.instructionUpdates.delete(sessionId);
        }
    }

    private restoreExistingSessionTracker(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (this.instructionUpdates.has(sessionId) && session && !this.sessionIsClosing(sessionId)) {
            this.startCodexTurnTracker(sessionId, Promise.resolve(session));
        } else {
            this.codexAcpClient.discardSessionSubscription(sessionId);
        }
    }

    private assertInstructionsReady(sessionId: string): void {
        if (this.instructionUpdates.has(sessionId)) {
            throw RequestError.invalidRequest(undefined, "Session instructions are being updated; retry after session setup");
        }
    }

    private async beginSessionOpen(sessionId: string, existing = false): Promise<number> {
        const generation = this.getSessionGeneration(sessionId);
        const begin = () => {
            if (this.sessionIsClosing(sessionId)) throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
            if (this.getSessionGeneration(sessionId) !== generation) throw RequestError.invalidRequest("Session closed while setup was queued");
            const router = this.sessions.get(sessionId)?.subagents;
            if (router instanceof StandardSubagentEventRouter) router.pauseForSetup();
            this.sessionOpenGenerations.set(sessionId, {generation, existing});
            this.sessionOpenCounts.set(sessionId, (this.sessionOpenCounts.get(sessionId) ?? 0) + 1);
        };
        if (this.usesStandardSubagents()) await this.codexAcpClient.enqueueSessionTransition(sessionId, begin);
        else begin();
        return generation;
    }

    /** A failed load or resume releases its reservation only after other opens have settled. */
    private async trackExistingSessionOpen<T>(sessionId: string, open: () => Promise<T>): Promise<T> {
        const pending = this.existingSessionOpens.get(sessionId) ?? {count: 0};
        pending.count++;
        this.existingSessionOpens.set(sessionId, pending);
        try {
            return await open();
        } finally {
            if (--pending.count === 0) {
                this.existingSessionOpens.delete(sessionId);
                if (this.sessionOpenGenerations.get(sessionId)?.existing) this.sessionOpenGenerations.delete(sessionId);
                if (pending.unsubscribeGeneration === this.getSessionGeneration(sessionId) && !this.sessionIsClosing(sessionId)) {
                    await this.releaseFailedFork(sessionId);
                }
            }
        }
    }

    /** A concurrent load or resume can take over the fork subscription. Retry cleanup when those opens settle. */
    private async releaseFailedFork(threadId: string): Promise<void> {
        if (this.sessions.has(threadId)) return;
        const open = this.sessionOpenGenerations.get(threadId);
        if (open) {
            const pending = this.existingSessionOpens.get(threadId);
            if (pending) pending.unsubscribeGeneration = open.generation;
            return;
        }
        this.beginSessionCloseFence(threadId);
        try {
            // A dead app-server holds nothing to close.
            if (this.recovery === null || this.recovery.isReady()) {
                await this.codexAcpClient.closeSession(threadId);
            }
        } catch (err) {
            logger.error(`Failed to close the thread of a failed fork ${threadId}`, err);
        } finally {
            this.endSessionCloseFence(threadId);
        }
    }

    private sessionOpenCanInstall(sessionId: string, generation: number): boolean {
        return !this.sessionIsClosing(sessionId) && this.getSessionGeneration(sessionId) === generation;
    }

    private async cleanupStaleSessionOpen(sessionId: string, generation: number): Promise<boolean> {
        if (this.sessionOpenGenerations.get(sessionId)?.generation === generation) {
            if (!this.sessionIsClosing(sessionId)) {
                this.bumpSessionGeneration(sessionId);
            }
            this.beginSessionCloseFence(sessionId);
            try {
                // A dead app-server holds nothing to close.
                if (this.recovery === null || this.recovery.isReady()) {
                    await this.runWithProcessCheck(() => this.codexAcpClient.closeSession(sessionId));
                }
            } catch (err) {
                logger.error(`Failed to close stale session open for ${sessionId}`, err);
            } finally {
                this.endSessionCloseFence(sessionId);
            }
            return true;
        }
        return false;
    }

    private async closeStaleSessionOpen(sessionId: string, generation: number): Promise<void> {
        await this.cleanupStaleSessionOpen(sessionId, generation);
        throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
    }

    private sessionIsClosing(sessionId: string): boolean {
        return this.closingSessions.has(sessionId);
    }

    private beginSessionCloseFence(sessionId: string): void {
        const fence = this.closingSessions.get(sessionId);
        if (fence) fence.count++;
        else this.closingSessions.set(sessionId, {count: 1, closedSessions: new Set()});
    }

    private endSessionCloseFence(sessionId: string): void {
        const fence = this.closingSessions.get(sessionId);
        if (!fence || --fence.count > 0) return;
        for (const closed of fence.closedSessions) this.sealSessionDelivery(closed);
        this.closingSessions.delete(sessionId);
    }

    /** Nested operations such as archive may still owe their final metadata update. */
    private finishSessionDelivery(sessionId: string, children: Iterable<string>): void {
        const fence = this.closingSessions.get(sessionId);
        for (const closed of [sessionId, ...children]) {
            if (fence) fence.closedSessions.add(closed);
            else this.sealSessionDelivery(closed);
        }
    }

    private sealSessionDelivery(sessionId: string): void {
        this.clientDelivery.closeSession(sessionId);
        AcpV2Connection.of(this.connection)?.forgetSession(sessionId);
    }

    private getSessionGeneration(sessionId: string): number {
        return this.sessionGenerations.get(sessionId) ?? 0;
    }



    private bumpSessionGeneration(sessionId: string): number {
        const generation = this.getSessionGeneration(sessionId) + 1;
        this.sessionGenerations.set(sessionId, generation);
        this.sessionReadCheckpoints.delete(sessionId);
        return generation;
    }

    async tryCreateSession(request: WithAcpMcpServers<acp.NewSessionRequest> | WithAcpMcpServers<acp.ResumeSessionRequest>): Promise<SessionOpenResult> {
        return await this.tryOpenSession("sessionId" in request
            ? {kind: "resume", request}
            : {kind: "new", request});
    }

    private async tryOpenSession(operation: SessionOpenOperation): Promise<SessionOpenResult> {
        const {request} = operation;
        validateInitialConfigOptions(request.configOptions);
        clientSystemPromptText(request.systemPrompt);
        const previousInstructions = "sessionId" in request ? this.sessions.get(request.sessionId)?.instructions : undefined;
        let openedSession = operation.kind === "resume"
            ? {
                sessionId: operation.request.sessionId,
                generation: await this.beginSessionOpen(operation.request.sessionId, true),
            }
            : null;
        let subscribed = false;
        const onSubscribed = async (reportedSessionId?: string): Promise<void> => {
            const sessionId = reportedSessionId
                ?? (operation.kind === "resume" ? operation.request.sessionId : null);
            if (!sessionId) {
                throw RequestError.internalError("Codex subscribed without reporting a session id");
            }
            subscribed = true;
            if (!openedSession) {
                openedSession = {
                    sessionId,
                    generation: await this.beginSessionOpen(sessionId),
                };
            }
        };
        const knownAccount = await this.checkAuthorization();
        const requestedMcpServers = request.mcpServers ?? [];
        const readMcpServerStartupVersion = () => requestedMcpServers.length > 0
            ? this.codexAcpClient.getMcpServerStartupVersion()
            : null;
        let mcpServerStartupVersion = readMcpServerStartupVersion();

        const [trackerReady, settleTrackerReady] = createDeferred<SessionState | null>();
        if (operation.kind === "resume") this.startCodexTurnTracker(operation.request.sessionId, trackerReady);
        let sessionMetadata: SessionMetadata;
        let openGeneration = this.recovery?.generation ?? 0;
        let modelListUpdates = this.modelListUpdates;
        try {
            switch (operation.kind) {
                case "new":
                    logger.log("Create new session...");
                    sessionMetadata = await this.runWithProcessCheck(() => {
                        openGeneration = this.recovery?.generation ?? 0;
                        modelListUpdates = this.modelListUpdates;
                        mcpServerStartupVersion = readMcpServerStartupVersion();
                        return this.codexAcpClient.newSession(operation.request, onSubscribed);
                    });
                    break;
                case "resume":
                    logger.log(`Resume existing session: ${operation.request.sessionId}...`);
                    await this.recovery?.settleResume(operation.request.sessionId);
                    sessionMetadata = await this.runWithProcessCheck(() => {
                        openGeneration = this.recovery?.generation ?? 0;
                        modelListUpdates = this.modelListUpdates;
                        mcpServerStartupVersion = readMcpServerStartupVersion();
                        return this.codexAcpClient.resumeSession(
                            operation.request,
                            async (status, reportedSessionId) => {
                                await onSubscribed(reportedSessionId);
                                this.queueResumedForeground(operation.request.sessionId, trackerReady, status);
                            },
                            previousInstructions,
                            this.liveSessionOptions(this.sessions.get(operation.request.sessionId)),
                        );
                    });
                    break;
                case "fork":
                    logger.log(`Fork existing session: ${operation.request.sessionId}...`);
                    sessionMetadata = await this.runWithProcessCheck(() => {
                        openGeneration = this.recovery?.generation ?? 0;
                        modelListUpdates = this.modelListUpdates;
                        mcpServerStartupVersion = readMcpServerStartupVersion();
                        return this.codexAcpClient.forkSession(
                            operation.request,
                            threadId => this.releaseFailedFork(threadId),
                            threadId => this.sessionIndex.forkCreated(operation.request.sessionId, threadId),
                            previousInstructions,
                            (sessionId, cursorId) => resolveForkTurn(
                                cursorId, sessionId, this.codexAcpClient.appServerClient, this.turnStartUpdates,
                            ),
                        );
                    });
                    break;
            }
        } catch (err) {
            settleTrackerReady(!subscribed && operation.kind === "resume" && this.instructionUpdates.has(operation.request.sessionId)
                ? this.sessions.get(operation.request.sessionId) ?? null : null);
            if (subscribed && openedSession) {
                await this.cleanupStaleSessionOpen(openedSession.sessionId, openedSession.generation);
            } else if (operation.kind === "resume") {
                this.restoreExistingSessionTracker(operation.request.sessionId);
            }
            throw err;
        }

        const {sessionId} = sessionMetadata;
        if (!openedSession && operation.kind !== "fork") {
            openedSession = {
                sessionId,
                generation: await this.beginSessionOpen(sessionId),
            };
        } else if (openedSession && openedSession.sessionId !== sessionId) {
            if (subscribed) {
                await this.cleanupStaleSessionOpen(openedSession.sessionId, openedSession.generation);
            }
            throw RequestError.internalError(
                {expectedSessionId: openedSession?.sessionId, actualSessionId: sessionId},
                "Codex opened a different session than it reported",
            );
        }
        subscribed = true;
        const authProvider = sessionMetadata.modelProvider ?? this.codexAcpClient.getModelProvider();
        let authState: ActiveAuthState;
        try {
            authState = await this.getAuthStateForProvider(authProvider, knownAccount);
        } catch (err) {
            settleTrackerReady(null);
            if (operation.kind === "fork") {
                await this.releaseFailedFork(sessionId);
            } else if (subscribed && openedSession) {
                await this.cleanupStaleSessionOpen(sessionId, openedSession.generation);
            }
            throw err;
        }
        openedSession ??= {sessionId, generation: await this.beginSessionOpen(sessionId)};
        if (!this.sessionOpenCanInstall(sessionId, openedSession.generation)) {
            subscribed = false;
            await this.closeStaleSessionOpen(sessionId, openedSession.generation);
        }
        const sessionMcpServers = this.resolveSessionMcpServers(
            requestedMcpServers,
            operation.kind === "resume",
        );
        if (this.initializeResponseDelivery !== "direct" && operation.kind !== "resume") this.clientDelivery.beginSessionSetup(sessionId);
        const sessionState: SessionState = {
            sessionId: sessionId,
            ...this.createSessionOptionState(sessionMetadata, operation.kind === "resume" ? this.sessions.get(sessionId) : undefined),
            currentTurnId: null,
            interruptTurnId: null,
            codexReportedRunningTurnId: null,
            lastTokenUsage: null,
            totalTokenUsage: null,
            promptTokenUsage: null,
            threadHasHistory: operation.kind !== "new",
            hasTurn: false,
            lastEndedTurnId: null,
            endCursorEntity: null,
            rewindable: sessionMetadata.rewindable ?? false,
            rolloutPath: sessionMetadata.rolloutPath ?? null,
            rewinding: false,
            ...(sessionMetadata.instructions ? {instructions: sessionMetadata.instructions} : {}),
            modelContextWindow: null,
            rateLimits: null,
            account: authState.account,
            authConfigured: authState.authConfigured,
            authProvider: authProvider,
            cwd: request.cwd,
            additionalDirectories: sessionMetadata.additionalDirectories,
            mcpServers: requestedMcpServers,
            sessionMcpServers: sessionMcpServers,
            goalRevision: 0,
            sessionTitle: sessionMetadata.sessionTitle ?? sessionMetadata.sessionPreviewTitle ?? null,
            sessionTitleSource: sessionMetadata.sessionTitle ? "explicit" : operation.kind === "resume" ? "unknown" : "unset",
            subagents: this.createSubagentRouter(sessionId, false, sessionMetadata.rolloutPath),
            asyncTasks: this.createAsyncTasks(sessionId),
            compactions: new CodexSessionCompactions(),
            toolCallReports: this.clientDelivery.reports,
            openToolCalls: new CodexSessionToolCalls(),
            mcpApps: new McpAppCalls(),
        };
        if (operation.kind === "new") sessionState.turnUsage = new CodexTurnUsage(true);
        sessionState.promptSuggestions = this.createPromptSuggestions(sessionState);
        this.installSessionState(sessionState, sessionMetadata.threadStatus);
        this.recovery?.markLoaded(sessionState, openGeneration);
        if (operation.kind === "resume") settleTrackerReady(sessionState);
        else this.startCodexTurnTracker(sessionId, Promise.resolve(sessionState));
        this.publishRateLimitsAsync(sessionState);
        subscribed = false;

        await this.takeModelsAfterOpen(sessionState, modelListUpdates);
        if (request.configOptions?.length) await this.applyInitialConfigOptions(sessionState, request.configOptions);

        const canPublishSessionUpdates = operation.kind !== "fork";
        if (requestedMcpServers.length > 0 && mcpServerStartupVersion !== null) {
            const startupWait = this.peer.mcpStartup.begin(sessionId, requestedMcpServers, mcpServerStartupVersion, {
                publish: canPublishSessionUpdates || this.protocolVersion === 2 || !!sessionMetadata.mcpStartupFailures?.length,
                awaitTimeoutMs: parseMcpStartupAwaitTimeoutMs(request._meta),
                skippedServers: sessionMetadata.skippedMcpServers,
                failures: sessionMetadata.mcpStartupFailures,
            });
            if (startupWait !== null) {
                try {
                    await startupWait;
                } catch (err) {
            settleTrackerReady(null);
                    // The session is installed already. A failed wait closes it, so the client never gets a half-open session.
                    await this.closeSession({sessionId}).catch(closeError => {
                        logger.error(`Failed to close session ${sessionId} after a failed MCP startup wait`, closeError);
                    });
                    throw err;
                }
            }
        }

        await this.initializeAvailableCommandsV2(sessionState, openedSession.generation);
        const availableCommands = this.availableCommands.initialCommands(sessionState);
        if (operation.kind === "resume") {
            this.publishCurrentGoalAsync(sessionState, openedSession.generation);
            this.publishAsyncTasksAsync(sessionState, openedSession.generation);
        }
        const sessionModelState = this.createModelState(sessionState.availableModels, sessionState.currentModelId);
        const sessionModeState: SessionModeState =
            sessionState.agentMode.toSessionModeState(
                sessionState.clientCapabilities.airClient,
                sessionState.availableAgentModes,
            );

        return [sessionId, sessionModelState, sessionModeState, availableCommands];
    }

    /**
     * Reads the account of `authProvider` and pushes the auth status. `knownAccount` is an account read that
     * the caller already has.
     *
     * When the read is unavailable, the adapter pushes no status, so the client keeps the last status.
     * A `none` status would be false here: AIR shows a login request for it. The session keeps the
     * account of the last read.
     */
    private async getAuthStateForProvider(
        authProvider: string | null,
        knownAccount: KnownAccount = null,
    ): Promise<ActiveAuthState> {
        if (!this.authProviderUsesOpenAiAccount(authProvider)) {
            await this.publishAuthStatus(authProvider, null);
            return {
                account: null,
                authConfigured: true,
            };
        }
        const accountResponse = knownAccount === "unavailable"
            ? null
            : knownAccount ?? await this.readAccountIfAvailable();
        if (accountResponse === null) {
            logger.log("No account read, so the auth status stays as it was");
            return {
                account: this.lastAccountRead.account,
                authConfigured: true,
            };
        }
        this.lastAccountRead = accountResponse;
        await this.publishAuthStatus(authProvider, accountResponse.account);
        return {
            account: accountResponse.account,
            authConfigured: accountResponse.account !== null || !accountResponse.requiresOpenaiAuth,
        };
    }

    /** Reads the account, or returns `null` when the read failed without an answer about the login. */
    private async readAccountIfAvailable(): Promise<GetAccountResponse | null> {
        const response = await this.readAccountOrUnavailable(() => this.codexAcpClient.getAccount());
        return response === "unavailable" ? null : response;
    }

    /**
     * Runs an account read, or returns `"unavailable"` when it failed without an answer about the login,
     * see {@link isAccountReadUnavailableError}. Another error rejects.
     */
    private async readAccountOrUnavailable<T>(read: () => Promise<T>): Promise<T | "unavailable"> {
        try {
            return await this.runWithProcessCheck(read);
        } catch (error) {
            if (!isAccountReadUnavailableError(error)) throw error;
            logger.log("Account read unavailable, the login state is unknown", {error: String(error)});
            return "unavailable";
        }
    }

    /**
     * Applies the account read of a load that answered before the read ended.
     *
     * The answer applies only while the load is the current open of the session, and while no auth status
     * was set after the read started. A close or a new load of the session makes the answer old.
     * A newer status, from any source, also makes it old. An old answer changes nothing.
     *
     * - A read that found no login needed sets the account of the session and pushes the auth status.
     * - A read that found that the agent needs a login (`auth_required`) clears the account and pushes
     *   the `none` status at once, with no second read. The client then shows a login request,
     *   as it does for an `auth_required` error of the load.
     * - A read that failed because another client logged in or out reads the account again and pushes it.
     * - An unavailable read changes nothing.
     * - Any other failure is logged as an error and pushes nothing. It tells nothing sure about the login,
     *   so the client keeps the last status.
     */
    private applyLateAccountRead(
        sessionState: SessionState,
        authorization: Promise<KnownAccount>,
        authStatusVersionAtStart: number,
    ): void {
        const sessionIsCurrent = () => this.sessions.get(sessionState.sessionId) === sessionState;
        const answerIsCurrent = () => {
            if (!sessionIsCurrent()) {
                logger.log("A late account read ended after the load closed, so it changes nothing", {sessionId: sessionState.sessionId});
                return false;
            }
            if (this.authStatusVersion !== authStatusVersionAtStart) {
                logger.log("A late account read ended after a newer auth status, so it changes nothing", {sessionId: sessionState.sessionId});
                return false;
            }
            return true;
        };
        void authorization.then(
            async knownAccount => {
                if (knownAccount === "unavailable" || !answerIsCurrent()) return;
                const authState = await this.getAuthStateForProvider(sessionState.authProvider, knownAccount);
                if (!sessionIsCurrent()) return;
                sessionState.account = authState.account;
                sessionState.authConfigured = authState.authConfigured;
            },
            async error => {
                if (!answerIsCurrent()) return;
                if (isAuthRequiredError(error)) {
                    logger.log("A late account read found that the agent needs a login", {error: String(error)});
                    this.lastAccountRead = {account: null, requiresOpenaiAuth: true};
                    sessionState.account = null;
                    sessionState.authConfigured = false;
                    await this.publishAuthStatus(sessionState.authProvider, null);
                    return;
                }
                if (isAccountReadAccountChangedError(error)) {
                    logger.log("The account changed while a late account read ran, so the adapter reads it again");
                    await this.publishAuthStatusRead();
                    return;
                }
                logger.error("A late account read failed, so the auth status stays as it was", error);
            },
        ).catch(error => logger.error("Failed to apply a late account read", error));
    }

    private authProviderUsesOpenAiAccount(authProvider: string | null): boolean {
        return authProvider === null || authProvider === "openai";
    }

    private authProvidersMatch(a: string | null, b: string | null): boolean {
        if (this.authProviderUsesOpenAiAccount(a) && this.authProviderUsesOpenAiAccount(b)) {
            return true;
        }
        return a === b;
    }

    private publishRateLimitsAsync(sessionState: SessionState): void {
        if (
            !sessionState.authConfigured ||
            !this.authProviderUsesOpenAiAccount(sessionState.authProvider)
        ) {
            return;
        }

        void this.codexAcpClient.getRateLimits()
            .then(async response => {
                if (this.sessions.get(sessionState.sessionId) !== sessionState) {
                    return;
                }
                if (!response?.rateLimits) {
                    return;
                }
                const rateLimitsById = Object.values(response.rateLimitsByLimitId ?? {})
                    .filter((snapshot): snapshot is RateLimitSnapshot => snapshot !== undefined);
                const snapshots = rateLimitsById.length > 0
                    ? rateLimitsById
                    : [response.rateLimits];
                const handler = new CodexEventHandler(this.connection, sessionState);
                for (const snapshot of snapshots) {
                    await handler.handleRateLimitsSnapshot(snapshot);
                }
            })
            .catch(err => {
                logger.error(`Failed to read rate limits for session ${sessionState.sessionId}`, err);
            });
    }

    private createAsyncTasks(sessionId: string): CodexBackgroundTasks {
        const existing = this.sessions.get(sessionId)?.asyncTasks;
        if (this.protocolVersion === 2 && existing) return existing;
        return new CodexBackgroundTasks(
            this.protocolVersion === 1 && clientSupportsAirCapability(this.clientCapabilities, AIR_ASYNC_TASKS_KEY),
            sessionId,
            this.codexAcpClient.appServerClient,
            new ACPSessionConnection(this.connection, sessionId),
            this.protocolVersion === 2,
            this.usesStandardSubagents(),
        );
    }

    private installSessionState(
        sessionState: SessionState, threadStatus: SessionMetadata["threadStatus"],
    ): void {
        const previous = this.sessions.get(sessionState.sessionId);
        if (previous?.asyncTasks !== sessionState.asyncTasks) previous?.asyncTasks.clear();
        // The new state holds no suggestion, so the old one must drop its result in flight and clear what it published.
        void previous?.promptSuggestions?.clear();
        this.sessions.set(sessionState.sessionId, sessionState);
        this.clientDelivery.openSession(sessionState.sessionId);
        const v2 = AcpV2Connection.of(this.connection);
        if (v2) {
            v2.restoreForegroundState(sessionState.sessionId, foregroundFromThreadStatus(threadStatus));
            const metadata = threadStatus ? {codex: {threadStatus}} : null;
            // Seeding is queued before new live events; metadata belongs to the active session lifetime.
            if (previous) {
                if (previous.sessionFailure) sessionState.sessionFailure = previous.sessionFailure;
                void v2.refreshSessionInfo(sessionState.sessionId, metadata);
            } else {
                v2.resetSessionInfo(sessionState.sessionId, metadata);
            }
        }
    }

    /**
     * Installs a baseline session-scoped subscription, so a Codex-initiated turn starting before
     * any `session/prompt` has run still updates `codexReportedRunningTurnId`, gets its
     * `running`/`idle` states, and renders its items. `prompt()`'s own
     * `subscribeToSessionEvents` call permanently replaces this dispatch
     * (`CodexSubagentSubscriptions.subscribe` keeps a single `current` subscription per session)
     * the first time a prompt runs, and that subscription's own leftover-rendering path takes over
     * from then on; this baseline handler only ever dispatches for a session no prompt has
     * subscribed to yet, so it cannot double-render. It answers approval/elicitation requests
     * exactly like app-server's own default for a thread with no handler registered, so no real
     * prompt has yet run to answer.
     *
     * `ready` lets a resume/load caller register this *before* `thread/resume`/`thread/load` is
     * even sent, so a goal turn Codex auto-starts on the resumed thread within a few ms of the
     * response can't slip in before a handler exists (nothing else buffers dropped notifications).
     * The per-session notification queue (`enqueueSessionNotification`) serializes handler calls,
     * so awaiting `ready` in the first event holds every later event for this session in order;
     * nothing is dropped or reordered. `ready` resolves to the real `SessionState` once install
     * finishes (or `null` on a failed/superseded open, in which case events are silently ignored).
     */
    private startCodexTurnTracker(sessionId: string, ready: Promise<SessionState | null>): void {
        let baselineEventHandler: CodexEventHandler | null = null;
        void this.codexAcpClient.subscribeToSessionEvents(
            sessionId,
            async (event) => {
                const sessionState = await ready;
                if (!sessionState) return;
                if (!baselineEventHandler) {
                    baselineEventHandler = new CodexEventHandler(
                        this.connection,
                        sessionState,
                        clientSupportsTypedSessionFailures(this.clientCapabilities),
                        this.sessionFailureIds,
                        sessionState.subagents,
                        false,
                        clientSupportsCompaction(this.clientCapabilities),
                        clientSupportsNotices(this.clientCapabilities),
                        this.accountQuota,
                    );
                }
                await this.trackCodexForegroundWork(sessionState, event);
                await this.trackSteerLanding(sessionState, event);
                this.handleSkillsChanged(sessionState, event);
                // Codex-started turns carry no `userMessage` item; `handleSessionScopedNotification`
                // already drops that item type, so nothing is synthesized here.
                await baselineEventHandler.handleSessionScopedNotification(event);
                await this.trackCodexTurnCompletion(sessionState, event, baselineEventHandler);
            },
            this.routeChildApprovals(DENY_ALL_APPROVALS),
            this.routeChildElicitations(DENY_ALL_ELICITATIONS),
            this.subagentProtocol,
            () => {},
            async childThreadId => {
                const state = await ready;
                return state?.subagents instanceof StandardSubagentEventRouter ? state.subagents.waitForMaterializedSession(childThreadId) : null;
            },
            async (childId, itemId, request, turnId) => {
                const state = await ready;
                return state?.subagents.withUserAction?.(childId, itemId, request, turnId) ?? request();
            },
            event => this.observeSubagentWorkEnd(sessionId, event),
        );
    }

    /**
     * Whether Codex reports a turn currently running on the thread, from `turn/started`/
     * `turn/completed` -- independent of whether a `session/prompt` started it.
     */
    private isCodexTurnRunning(sessionId: string): boolean {
        return this.sessions.get(sessionId)?.codexReportedRunningTurnId != null;
    }

    /**
     * Whether the session is busy enough that a settled permission request should resume
     * `running` rather than leave the client at `requires_action`: either a Codex turn is
     * running, or a v2 prompt is in flight (covers the gap between two Codex turns of the same
     * prompt, e.g. the plan/implementation approval, where no turn has started yet).
     */
    private isSessionBusy(sessionId: string): boolean {
        return this.isCodexTurnRunning(sessionId) || this.v2PromptsInFlight.has(sessionId);
    }

    /**
     * Tracks runtime work before prompt insertion, including parallel items that can still progress.
     */
    private async trackCodexForegroundWork(sessionState: SessionState, event: ServerNotification): Promise<void> {
        const v2 = AcpV2Connection.of(this.connection);
        if (v2 && (event.method === "thread/closed" || event.method === "thread/archived"
            || event.method === "thread/status/changed" && event.params.status.type === "notLoaded")
            && event.params.threadId === sessionState.sessionId && !this.sessionIsClosing(sessionState.sessionId)) {
            sessionState.codexReportedRunningTurnId = null;
            await this.reportCodexTurnState(sessionState.sessionId, {state: "unknown"});
            this.releaseRuntimeTurn(sessionState.sessionId);
        }
        // Active with no waits means Codex is running, even when no item is currently streaming.
        // Nonempty flags only count pending requests; they do not prove aggregate blocking.
        if (event.method === "thread/status/changed" && event.params.threadId === sessionState.sessionId) {
            const status = event.params.status;
            if (status.type === "active" && status.activeFlags.length === 0) {
                await this.reportCodexTurnState(sessionState.sessionId, {state: "running"});
            } else if (status.type === "idle" && !this.isSessionBusy(sessionState.sessionId)
                && v2?.restoreForegroundState(sessionState.sessionId, false)) {
                await v2.snapshotForegroundState(sessionState.sessionId);
            }
        }
        if ((event.method === "item/started" || event.method === "item/completed")
            && event.params.threadId === sessionState.sessionId
            && event.params.turnId === sessionState.codexReportedRunningTurnId
            && event.params.item.type !== "userMessage") {
            if (event.method === "item/started") {
                await v2?.startForegroundItem(sessionState.sessionId, event.params.item.id);
            } else {
                await v2?.completeForegroundItem(sessionState.sessionId, event.params.item.id);
            }
        }
        if ((event.method === "item/agentMessage/delta" || event.method === "item/reasoning/textDelta"
            || event.method === "item/reasoning/summaryTextDelta")
            && event.params.threadId === sessionState.sessionId
            && event.params.turnId === sessionState.codexReportedRunningTurnId) {
            await v2?.startForegroundItem(sessionState.sessionId, event.params.itemId);
        }
        if (event.method !== "turn/started" || event.params.threadId !== sessionState.sessionId) {
            return;
        }
        sessionState.codexReportedRunningTurnId = event.params.turn.id;
        await this.reportCodexTurnState(sessionState.sessionId, {state: "running"});
    }

    /**
     * The other half of `trackCodexForegroundWork`: sends exactly one `idle` for a turn no v2 prompt
     * owns, after the notification's own content has already been handled so `idle`
     * stays the last thing sent for the turn.
     */
    private async trackCodexTurnCompletion(
        sessionState: SessionState,
        event: ServerNotification,
        eventHandler: CodexEventHandler,
    ): Promise<void> {
        if (event.method !== "turn/completed" || event.params.threadId !== sessionState.sessionId) {
            return;
        }
        // A turn Codex started itself counts as history for the cursor of the next prompt.
        sessionState.hasTurn = true;
        sessionState.lastEndedTurnId = event.params.turn.id;
        if (sessionState.codexReportedRunningTurnId === event.params.turn.id) {
            sessionState.codexReportedRunningTurnId = null;
        }
        const failure = eventHandler.getTurnFailure(event.params.turn);
        if (this.protocolVersion === 2 && failure !== null && !this.v2PromptsInFlight.has(sessionState.sessionId)) {
            await this.finishOutstandingToolCalls(sessionState);
        }
        await this.reportCodexTurnState(sessionState.sessionId, toV2IdleState({
            stopReason: stopReasonForUnownedTurn(event.params.turn.status),
        }, failure));
        this.releaseRuntimeTurn(sessionState.sessionId, event.params.turn.id);
    }

    private releaseRuntimeTurn(sessionId: string, turnId?: string): void {
        const stopping = this.stoppingRuntimeTurns.get(sessionId);
        if (!stopping || (turnId !== undefined && stopping.turnId !== turnId)) return;
        this.stoppingRuntimeTurns.delete(sessionId);
        stopping.release();
    }

    /**
     * Prompt-owned workflows may span several runtime turns; their caller reports the final idle.
     * Runtime starts report running independently of insertion. v1 has no foreground-state updates.
     */
    private async reportCodexTurnState(sessionId: string, state: acpV2.StateUpdate): Promise<void> {
        if (this.v2PromptsInFlight.has(sessionId) && state.state === "idle" && !this.sessionIsClosing(sessionId)) {
            return;
        }
        if (state.state === "idle") this.finishSteerLandings(sessionId, state.stopReason === "cancelled");
        const session = new ACPSessionConnection(this.connection, sessionId);
        if (session.protocolVersion !== 2) {
            return;
        }
        // Before the idle: the client holds the end cursor when the turn has ended.
        const sessionState = this.sessions.get(sessionId);
        if (state.state === "idle" && sessionState) await this.publishEndCursor(sessionState);
        try {
            await session.updateState(state);
        } catch (error) {
            logger.error(`Failed to send the '${state.state}' state for session ${sessionId}`, error);
        }
    }

    /**
     * Fails every tool call this session's tracker still has open (a provider restart's
     * dead app-server process never sent `item/completed` for it). No-op if nothing is open, e.g.
     * every item on the cut-off turn already completed before the restart. Runs on v1 and v2
     * alike -- `ACPSessionConnection.update()` renders each accordingly.
     */
    private async finishOutstandingToolCalls(session: SessionState): Promise<void> {
        const connection = new ACPSessionConnection(this.connection, session.sessionId);
        const updates = session.openToolCalls.finishOutstanding(undefined,
            id => connection.hasBackgroundItem({type: "terminal", terminalId: id}));
        if (updates.length === 0) {
            return;
        }
        for (const update of updates) {
            await connection.update(update);
        }
    }

    /**
     * Matches an injected steer's `userMessage` landing against `pendingSteerLandings`, and
     * drops any entries a completed turn never delivered (Codex dropped the steered input
     * silently, so nothing is shown for it). Called from every session-scoped subscription
     * (the baseline one and each prompt's own), so it works whether the steer lands inside a
     * v2-prompt-owned turn or an unowned one.
     */
    private async trackSteerLanding(sessionState: SessionState, event: ServerNotification): Promise<void> {
        if (event.method === "turn/completed" && event.params.threadId === sessionState.sessionId) {
            this.finishSteerLandings(sessionState.sessionId, event.params.turn.status === "interrupted", event.params.turn.id);
            return;
        }
        for (const [clientUserMessageId, entry] of this.pendingSteerLandings) {
            if (entry.sessionId === sessionState.sessionId
                && isInsertedUserMessage(event, sessionState.sessionId, clientUserMessageId)) {
                if (!entry.hasLanded) {
                    await this.emitLiveSteerUserMessage(sessionState.sessionId, clientUserMessageId, entry.prompt);
                    entry.inserted();
                }
                if (event.method === "item/completed") {
                    this.pendingSteerLandings.delete(clientUserMessageId);
                    await this.publishTitleForUserMessage(sessionState, entry.prompt);
                }
                return;
            }
        }
    }

    private finishSteerLandings(sessionId: string, cancelled: boolean, turnId?: string): void {
        for (const [messageId, entry] of this.pendingSteerLandings) {
            if (entry.sessionId === sessionId && (turnId === undefined || entry.turnId === turnId)) {
                this.pendingSteerLandings.delete(messageId);
                entry.ended(cancelled);
            }
        }
    }

    /**
     * Shows landed steering input on v2. An elicitation reply stays in its form summary.
     */
    private async emitLiveSteerUserMessage(sessionId: string, messageId: string, prompt: acp.ContentBlock[]): Promise<void> {
        if (isAsyncQuestionReplyPrompt(prompt)) return;
        const session = new ACPSessionConnection(this.connection, sessionId);
        if (session.protocolVersion !== 2) {
            return;
        }
        try {
            for (const block of prompt) {
                await session.update(createUserMessageChunk(block, messageId));
            }
        } catch (error) {
            logger.error(`Failed to send the steered user message for session ${sessionId}`, error);
        }
    }

    private getAuthProviderForAuthenticateRequest(request: acp.AuthenticateRequest): string | null {
        if (isCodexAuthRequest(request) && request.methodId === "gateway") {
            return "custom-gateway";
        }
        return null;
    }





    async loadSession(params: WithAcpMcpServers<acp.LoadSessionRequest>): Promise<LegacyLoadSessionResponse> {
        return this.recovery === null
            ? await this.loadSessionOnce(params)
            : await this.recovery.trackOpen(params.sessionId, () => this.loadSessionOnce(params));
    }

    private async loadSessionOnce(params: WithAcpMcpServers<acp.LoadSessionRequest>): Promise<LegacyLoadSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.waitForProviderUpdate();
        }
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Loading session...", {sessionId: params.sessionId});
        const {sessionId, modelState, modeState} = await this.loadSessionAndReplayHistory(params);
        const availableCommands = this.availableCommands.initialCommands(this.getSessionState(sessionId));

        logger.log("Session loaded", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });
        return {
            models: modelState,
            modes: modeState,
            availableCommands,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
        };
    }

    async readSessionHistory(
        params: LodyReadSessionHistoryRequest,
    ): Promise<LodyReadSessionHistoryResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Reading session history...", {sessionId: params.sessionId});
        const thread = await this.runWithProcessCheck(
            () => this.codexAcpClient.readSessionThread(params.sessionId),
        );
        const historyState: HistoryProjectionState = {
            sessionId: params.sessionId,
            sessionTitle: null,
            sessionTitleSource: "unset",
        };
        const session = new ACPSessionConnection(this.connection, params.sessionId);
        await this.publishThreadHistoryTitle(session, historyState, thread, thread.turns.flatMap(turn => turn.items));
        for (const turn of thread.turns) {
            for (const item of turn.items) {
                for (const update of await this.createHistoryUpdates(item, {clientCapabilities: this.capabilities, cwd: thread.cwd}, turn.id, thread.parentThreadId === null)) {
                    await session.update(update);
                }
            }
        }
        logger.log("Session history read", {sessionId: params.sessionId});
        return {};
    }

    /**
     * Streams a stored session's history as ordinary `session/update` notifications through the
     * read-only Codex app-server API, without calling `thread/resume`, acquiring the writer lock,
     * starting MCP servers, or installing an open `SessionState`.
     */
    async readSession(params: SessionReadRequest, signal?: AbortSignal): Promise<SessionReadResponse> {
        const parsed = parseSessionReadParams(params as Record<string, unknown>);
        const {sessionId} = parsed;
        this.assertSessionMutationAllowed(sessionId);
        if (this.hasLocalSession(sessionId) || this.readingSessions.has(sessionId)) {
            throw sessionAlreadyOpenRequestError(sessionId);
        }
        this.readingSessions.add(sessionId);
        const generation = this.getSessionGeneration(sessionId);
        const openCount = this.sessionOpenCounts.get(sessionId);
        const isOpen = () => !signal?.aborted
            && !this.hasLocalSession(sessionId)
            && this.getSessionGeneration(sessionId) === generation
            && this.sessionOpenCounts.get(sessionId) === openCount;
        const assertOpen = () => {
            if (!isOpen()) throw new SessionClosedDuringLoadError();
        };
        try {
            if (this.providerUpdate !== null) await this.waitForProviderUpdate();
            const appServer = this.ensureAppServer();
            if (appServer) await appServer;
            await this.checkAuthorization();
            assertOpen();
            const supportsCursors = clientSupportsCursors(this.clientCapabilities);
            const from = parsed.replayFrom;
            if (from?.type === "cursor" && !supportsCursors) throw invalidSessionReadCursor();
            const replay = (snapshot?: SessionReadSnapshot, metadata?: Thread) =>
                this.replayReadSession(parsed, signal, isOpen, assertOpen, snapshot, metadata);
            if (from == null || !supportsCursors) {
                await replay();
                return {};
            }
            const previous = from.type === "cursor" ? from.cursorId : undefined;
            const snapshot = new SessionReadSnapshot(sessionId, previous);
            const client = this.codexAcpClient;
            const cached = this.sessionReadCheckpoints.get(sessionId);
            let metadata: Thread | undefined;
            if (previous !== undefined && cached?.cursorId === previous) {
                metadata = await this.readSessionStorage(sessionId, assertOpen, () => client.readSessionHistoryMetadata(sessionId));
                if (sessionReadStorageMetadata(metadata) === cached.metadata
                    && await withRequestCancellation(this.sessionReadTipsMatch(sessionId, cached, signal), signal) && this.codexAcpClient === client) {
                    assertOpen();
                    snapshot.bindScope(this.sessionReadScope(parsed, metadata));
                    const delivery = this.sessionReadDelivery(assertOpen);
                    const deliveryConnection = delivery.asClientConnection();
                    const v2 = AcpV2Connection.of(deliveryConnection);
                    await v2?.replay.run(sessionId, () => publishLodySessionMetadata(
                        new ACPSessionConnection(deliveryConnection, sessionId),
                        {titleSource: cached.titleSource},
                        {title: cached.title},
                    ), signal);
                    assertOpen();
                    return {cursorId: previous};
                }
            }
            this.sessionReadCheckpoints.delete(sessionId);
            if (this.codexAcpClient !== client) metadata = undefined;
            const {anchor, thread, title, titleSource} = await replay(snapshot, metadata);
            if (previous !== undefined && anchor === null) throw invalidSessionReadCursor();
            const checkpoint = snapshot.checkpoint();
            const storageMetadata = sessionReadStorageMetadata(thread);
            let scannedPage = anchor && storageMetadata ? snapshot.storage.scannedNewestPage() : null;
            // The storage check covers only the root, so a replay with child updates still gets the confirmation.
            const rootUnchanged = () => snapshot.rendersOnlyRoot() && this.sessionReadStorageUnchanged(sessionId, storageMetadata, scannedPage, signal);
            if (checkpoint.cursorId !== previous && !await rootUnchanged()) {
                // The storage API pins the end item but does not pin a transaction across pages.
                // Confirm the rendered snapshot before publishing it, in case a rewind mixed pages.
                const confirmation = new SessionReadSnapshot(sessionId, undefined, false);
                await replay(confirmation);
                const verified = confirmation.checkpoint();
                if (checkpoint.cursorId !== verified.cursorId || checkpoint.historyOrder !== verified.historyOrder) {
                    throw RequestError.internalError(undefined, "Session history changed while it was being read. Retry the read.");
                }
                if (scannedPage && !isDeepStrictEqual(scannedPage, confirmation.storage.scannedNewestPage())) scannedPage = null;
            }
            const {cursorId} = checkpoint;
            const next = anchor && cursorId !== previous ? {cursorId, anchor} : null;
            // A fresh item probe could associate a later append with the cursor we are about to publish.
            const tip = scannedPage && sessionReadStorageTip(scannedPage);
            const children = tip ? await snapshot.storage.childTips() : null;
            await snapshot.publish(next, assertOpen);
            if (storageMetadata && tip && children && this.codexAcpClient === client) {
                this.sessionReadCheckpoints.set(sessionId, {cursorId, metadata: storageMetadata, tip, title, titleSource, children});
                if (this.sessionReadCheckpoints.size > 32) {
                    this.sessionReadCheckpoints.delete(this.sessionReadCheckpoints.keys().next().value!);
                }
            }
            return anchor === null ? {} : {cursorId};
        } catch (err) {
            if (signal?.aborted) throw new RequestError(-32800, "Session read was cancelled");
            if (err instanceof SessionClosedDuringLoadError || !isOpen()) throw sessionAlreadyOpenRequestError(sessionId);
            throw this.recovery?.mapError(err) ?? err;
        } finally {
            this.readingSessions.delete(sessionId);
        }
    }

    private async readSessionStorage<T>(sessionId: string, assertOpen: () => void, operation: () => Promise<T>): Promise<T> {
        assertOpen();
        try {
            const value = await this.runWithProcessCheck(operation);
            assertOpen();
            return value;
        } catch (error) {
            assertOpen();
            throw storedSessionError(sessionId, error, this.sessionIndex.enabled);
        }
    }

    /**
     * The thread metadata and the newest item are the same after the replay as before its first page.
     * Then the pages of the replay come from one stored state, so the replay needs no confirmation.
     */
    private async sessionReadStorageUnchanged(
        sessionId: string, metadata: string | null, newestPage: ThreadItemsListResponse | null, signal?: AbortSignal,
    ): Promise<boolean> {
        if (metadata === null || newestPage === null) return false;
        const client = this.codexAcpClient;
        try {
            const [thread, newest] = await withRequestCancellation(Promise.all([
                this.runWithProcessCheck(() => client.readSessionHistoryMetadata(sessionId)),
                this.runWithProcessCheck(() => client.appServerClient.threadLastItemPage(sessionId)),
            ]), signal);
            return this.codexAcpClient === client && sessionReadStorageMetadata(thread) === metadata && isDeepStrictEqual(newest, newestPage);
        } catch (error) {
            if (signal?.aborted) throw error;
            // The check is optional. The confirmation replay still handles storage errors.
            return false;
        }
    }

    private async probeSessionReadTip(sessionId: string): Promise<string | null> {
        const client = this.codexAcpClient.appServerClient;
        try {
            return sessionReadStorageTip(await this.runWithProcessCheck(() => client.threadLastItemPage(sessionId)));
        } catch {
            // The probe is optional. The ordinary replay still handles storage errors.
            return null;
        }
    }

    /** A quiet poll checks the newest item of the root, and the metadata, newest item and turn of each child that the replay read. */
    private async sessionReadTipsMatch(
        sessionId: string, cached: {tip: string; children: Array<{threadId: string; tip: string}>}, signal?: AbortSignal,
    ): Promise<boolean> {
        // A cancelled read starts no more probes, so that a retry does not overlap them.
        if (signal?.aborted || await this.probeSessionReadTip(sessionId) !== cached.tip) return false;
        for (let start = 0; start < cached.children.length; start += SESSION_READ_PROBE_CONCURRENCY) {
            if (signal?.aborted) return false;
            const tips = await Promise.all(cached.children.slice(start, start + SESSION_READ_PROBE_CONCURRENCY).map(async child => {
                const probe = await this.probeSessionReadChild(child.threadId);
                return probe !== null && sessionReadChildTip(probe) === child.tip;
            }));
            if (!tips.every(Boolean)) return false;
        }
        return true;
    }

    private async probeSessionReadChild(threadId: string): Promise<SessionReadChildProbe | null> {
        const client = this.codexAcpClient.appServerClient;
        try {
            const [{thread}, items, turns] = await Promise.all([
                this.runWithProcessCheck(() => client.threadRead({threadId})),
                this.runWithProcessCheck(() => client.threadLastItemPage(threadId)),
                this.runWithProcessCheck(() => client.threadTurnsList({threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded"})),
            ]);
            return {thread, items, turns};
        } catch {
            // The probe is optional. Without it, a quiet poll replays the history.
            return null;
        }
    }

    private sessionReadScope(params: SessionReadRequest, thread: Thread): unknown {
        return [
            params.sessionId, thread.createdAt, params.cwd ?? thread.cwd, this.protocolVersion, this.capabilities,
            this.codexAcpClient.getHomePath(), packageJson.version, this.subagentProtocol,
            clientSupportsCompaction(this.clientCapabilities),
        ];
    }

    private sessionReadDelivery(assertOpen: () => void, snapshot?: SessionReadSnapshot): AcpClientDelivery {
        return AcpV2Connection.of(this.connection)?.forSessionRead(this.clientDelivery, assertOpen, snapshot?.capture)
            ?? this.clientDelivery.forSessionRead(assertOpen, undefined, snapshot?.capture);
    }

    private async replayReadSession(
        params: SessionReadRequest, signal: AbortSignal | undefined, isOpen: () => boolean,
        assertOpen: () => void, snapshot?: SessionReadSnapshot, metadata?: Thread,
    ): Promise<{
        anchor: ReturnType<AcpClientDelivery["entities"]["after"]>;
        thread: Thread;
        title: string | null;
        titleSource: "unset" | "fallback" | "explicit";
    }> {
        const {sessionId} = params;
        const read = await this.readSessionStorage(sessionId, assertOpen, () =>
            this.codexAcpClient.readSessionHistory(sessionId, metadata, snapshot?.storage.observeNewestPage));
        const cwd = params.cwd ?? read.thread.cwd;
        snapshot?.bindScope(this.sessionReadScope(params, read.thread));
        const delivery = this.sessionReadDelivery(assertOpen, snapshot);
        const connection = delivery.asClientConnection();
        const session = new ACPSessionConnection(connection, sessionId);
        const release = (id: string) => delivery.reports.releaseOpen(id);
        const subagents = this.usesStandardSubagents()
            ? new StandardSubagentEventRouter(
                sessionId,
                session,
                new SubagentAssociations(),
                release,
                this.capabilities,
                true,
                Promise.resolve(),
                () => undefined,
                () => null,
                undefined,
                item => this.userMessageContent(item),
            )
            : new CodexSubagentEventRouter(sessionId, this.supportsNativeSubagents(), session, supportsLodySubagentEvents(this.clientCapabilities), release, () => null);
        const replayState: HistoryReplayState = {
            sessionId,
            cwd,
            clientCapabilities: this.capabilities,
            rewindable: false,
            hasTurn: false,
            lastEndedTurnId: null,
            endCursorEntity: null,
            sessionTitle: null,
            sessionTitleSource: "unset",
            subagents,
            delivery,
            strictChildHistory: snapshot !== undefined,
            ...(snapshot ? {currentState: []} : {}),
        };
        // The confirmation replay gives no checkpoint, so it does not probe the children.
        if (snapshot?.collects) replayState.storage = snapshot.storage;
        const history = snapshot && read.thread.historyMode === "paginated" ? snapshot.storage.observe(read.history) : read.history;
        const readHistory = () => this.streamThreadHistory(sessionId, read.thread, history, replayState, isOpen);
        const v2 = AcpV2Connection.of(connection);
        if (v2) {
            await v2.replay.run(sessionId, () => v2.replay.withHistory(sessionId, readHistory), signal);
            if (snapshot && replayState.sessionTitle === null) {
                await publishLodySessionMetadata(session, {titleSource: "unset"}, {title: null});
            }
        } else {
            await readHistory();
        }
        const {currentState} = replayState;
        if (snapshot && currentState) await snapshot.currentState(async () => { for (const send of currentState) await send(); });
        assertOpen();
        const titleSource = replayState.sessionTitleSource === "unknown" ? "unset" : replayState.sessionTitleSource;
        return {anchor: delivery.entities.after(sessionId), thread: read.thread, title: replayState.sessionTitle, titleSource};
    }

    /**
     * Shared by v1 `session/load` and v2 `session/resume` with `replayFrom: {type: "start"}`:
     * reattach, replay retained history as ordinary `session/update`s, then answer.
     */
    private async loadSessionAndReplayHistory(
        params: WithAcpMcpServers<acp.LoadSessionRequest>,
    ): Promise<{
        sessionId: SessionId;
        modelState: LegacySessionModelState;
        modeState: SessionModeState;
    }> {
        return this.trackExistingSessionOpen(params.sessionId, () =>
            this.withSystemPromptUpdate(params, () => this.loadSessionAndReplayHistoryOnce(params)));
    }

    private async loadSessionAndReplayHistoryOnce(
        params: WithAcpMcpServers<acp.LoadSessionRequest>,
    ): Promise<{sessionId: SessionId; modelState: LegacySessionModelState; modeState: SessionModeState}> {
        const {
            sessionId,
            modelState,
            modeState,
            thread,
            history,
            availableCommands,
            sessionState,
            settleTrackerReady,
        } = await this.getOrCreateSessionWithHistory(params).catch((error: unknown) => {
            this.handleManagedChatgptRefreshError(error);
            this.throwWorkspaceRoutingError(error);
            throw error;
        });

        try {
            try {
                const readHistory = async () => {
                    await this.streamThreadHistory(sessionId, thread, history);
                    if (sessionState.subagents instanceof StandardSubagentEventRouter) {
                        await sessionState.subagents.announceLiveChildrenForReplay();
                    }
                };
                const v2 = AcpV2Connection.of(this.connection);
                if (v2) await v2.replay.withHistory(sessionId, readHistory);
                else await readHistory();
            } finally {
                // Only after replay is fully streamed does the baseline tracker start dispatching
                // live events, so a live goal-turn frame can never race ahead of history.
                settleTrackerReady(sessionState);
            }
        } catch (err) {
            // A close during the load already closed the session.
            if (err instanceof SessionClosedDuringLoadError) {
                throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
            }
            // The history pages are read after the session is installed, so a failed read closes the
            // session again. The client never gets a half-open session.
            await this.closeSession({sessionId}).catch(closeError => {
                logger.error(`Failed to close session ${sessionId} after a failed history read`, closeError);
            });
            throw this.recovery?.mapError(err) ?? err;
        }
        if (this.protocolVersion === 1) await this.getSessionState(sessionId).asyncTasks.reconcile();

        this.publishAvailableCommandsAsync(sessionId, availableCommands);
        return {sessionId, modelState, modeState};
    }

    async resumeSession(params: WithAcpMcpServers<acp.ResumeSessionRequest>): Promise<LegacyResumeSessionResponse> {
        return this.trackExistingSessionOpen(params.sessionId, () =>
            this.withSystemPromptUpdate(params, async () => this.recovery === null
                ? await this.resumeSessionOnce(params)
                : await this.recovery.trackOpen(params.sessionId, () => this.resumeSessionOnce(params))));
    }

    private async resumeSessionOnce(params: WithAcpMcpServers<acp.ResumeSessionRequest>): Promise<LegacyResumeSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.waitForProviderUpdate();
        }
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Resuming session...", {sessionId: params.sessionId});
        const [sessionId, modelState, modeState, availableCommands] = await this.getOrCreateSession(params);
        this.publishAvailableCommandsAsync(sessionId, availableCommands);

        logger.log("Session resumed", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });
        return {
            models: modelState,
            modes: modeState,
            availableCommands,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
        };
    }

    async resumeSessionV2(params: acpV2.ResumeSessionRequest, signal?: AbortSignal): Promise<acpV2.ResumeSessionResponse> {
        const {replayFrom, systemPrompt, configOptions, ...rest} = params;
        const request = {...rest, systemPrompt: toV1SystemPrompt(systemPrompt), ...toV1InitialConfigOptions(configOptions)};
        if (replayFrom != null && replayFrom.type !== "start") {
            throw RequestError.invalidParams(undefined, `Unsupported replayFrom type: ${replayFrom.type}`);
        }
        const {sessionId} = params;
        if (this.initializeResponseDelivery !== "direct" && !this.sessions.has(sessionId)) this.clientDelivery.beginSessionSetup(sessionId);
        const v2 = AcpV2Connection.of(this.connection)!;
        const scopes = () => [sessionId, ...this.subagentAssociations.forRoot(sessionId).map(child => child.sessionId)];
        v2.setBackgroundSync(scopes(), true);
        try {
            if (replayFrom == null) {
                await this.resumeSession(request);
                await this.snapshotSessionStateV2(sessionId);
            } else {
                await v2.replay.run(sessionId, () => this.loadSessionAndReplayHistory(request), signal,
                    scopes(), () => this.snapshotSessionStateV2(sessionId));
            }
            return this.createSessionSetupResponseV2(this.getSessionState(sessionId));
        } finally {
            v2.setBackgroundSync(scopes(), false);
        }
    }

    private async snapshotSessionStateV2(sessionId: string): Promise<void> {
        // Order runtime updates, current entities, and the snapshot on the same notification lane.
        await this.codexAcpClient.enqueueSessionTransition(sessionId, async () => {
            const state = this.getSessionState(sessionId);
            const v2 = AcpV2Connection.of(this.connection)!;
            await state.asyncTasks.snapshot(sessionId, sessionId);
            if (state.subagents instanceof StandardSubagentEventRouter) {
                await state.subagents.snapshotBackground((threadId, childId) => state.asyncTasks.snapshot(threadId, childId));
            }
            await v2.snapshotSessionInfo(sessionId, state.sessionTitle);
            v2.setBackgroundSync([sessionId], false);
            await v2.snapshotForegroundState(sessionId);
        });
    }

    /** Order the resume reply after earlier unloads and before work received during the rest of setup. */
    private queueResumedForeground(sessionId: string, ready: Promise<SessionState | null>, status: Thread["status"]): void {
        const v2 = AcpV2Connection.of(this.connection);
        if (!v2) return;
        const client = this.codexAcpClient;
        client.enqueueSessionNotification(sessionId, async () => {
            const state = await ready;
            if (state && client === this.codexAcpClient && this.sessions.get(sessionId) === state) {
                v2.restoreForegroundState(sessionId, foregroundFromThreadStatus(status));
            }
        });
    }

    async cancelTerminalV2(params: acpV2.CancelTerminalRequest): Promise<acpV2.CancelTerminalResponse> {
        const {sessionId, terminalId} = params;
        const association = this.subagentAssociations.get(sessionId);
        const root = association?.rootSessionId ?? sessionId;
        const session = this.sessions.get(root);
        if (!session || this.clientDelivery.sessionSetupReady(root) || this.sessionIsClosing(root)) {
            throw sessionNotFoundRequestError(sessionId);
        }
        if (association && (!(session.subagents instanceof StandardSubagentEventRouter)
            || !session.subagents.isNativeSubagentThread(association.threadId))) {
            throw sessionNotFoundRequestError(sessionId);
        }
        // Resolve the handle from the announced terminal in this exact session. Never accept a
        // Codex process or raw child thread ID from the wire.
        if ((this.recovery === null || this.recovery.sessionIsLive(session))
            && await this.runWithProcessCheck(() => session.asyncTasks.cancelTerminal(sessionId, terminalId))) {
            return {};
        }
        throw RequestError.invalidParams({terminalId}, "Terminal is unknown, exited, or not cancellable");
    }

    /** The updates that a replay sends for the first item of a turn: they decide whether the turn has a cursor before it. */
    private readonly turnStartUpdates = async (item: ThreadItem) =>
        item.type === "userMessage" ? this.replayedUserMessageUpdates(item, this.capabilities) : [];

    /** Finds the turns around the cursor of `sessionId`: for a rewind to a session cursor. */
    private resolveSessionCursorTurn(sessionId: string, cursorId: string) {
        return resolveCursorTurn(cursorId, sessionId, this.codexAcpClient.appServerClient, this.turnStartUpdates);
    }

    /**
     * `_session/rewind` (see `SessionRewind.ts`). The sync part decides the refusals before anything awaits,
     * then takes the turn-start slot: a prompt sent meanwhile waits for the rewind and runs on the cut history.
     */
    async rewindSession(params: SessionRewindRequest): Promise<SessionRewindResponse> {
        if (!this.supportsSessionRewind()) throw RequestError.methodNotFound(SESSION_REWIND_METHOD);
        const {sessionId} = params;
        if (this.isRestrictedChild(sessionId)) {
            throw RequestError.invalidParams(undefined, "Subagent sessions have no cursors to rewind to");
        }
        if (!this.sessions.has(sessionId)) throw sessionNotFoundRequestError(sessionId);
        const steering = this.steeringQueues.get(sessionId);
        if (this.hasTurnWork(sessionId) || this.instructionUpdates.has(sessionId) || (steering !== undefined && !steering.isIdle)) {
            return {rewound: false, reason: "busy"};
        }
        const reservation = this.acquireTurnStartReservation(sessionId);
        // Before any await, so an open that begins while the rewind waits for the app-server is seen too.
        const openCount = this.sessionOpenCounts.get(sessionId);
        this.rewindingSessions.add(sessionId);
        try {
            if (this.providerUpdate !== null) await this.waitForProviderUpdate();
            const sessionState = this.sessions.get(sessionId);
            if (!sessionState) throw sessionNotFoundRequestError(sessionId);
            // Registered with no await since the provider update ended, so a later restart waits for it.
            const rewind = this.runSessionRewind(params, sessionState, openCount);
            const settled = rewind.then(() => undefined, () => undefined);
            this.sessionRewinds.add(settled);
            void settled.then(() => this.sessionRewinds.delete(settled));
            return await rewind;
        } finally {
            this.rewindingSessions.delete(sessionId);
            reservation.release();
        }
    }

    private async runSessionRewind(params: SessionRewindRequest, sessionState: SessionState, openCount: number | undefined): Promise<SessionRewindResponse> {
        const {sessionId} = params;
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        const sessionReady = this.ensureSessionReady(sessionState);
        if (sessionReady) await sessionReady;
        sessionState.rewinding = true;
        try {
            return await this.rewindThread(params, sessionState, openCount);
        } finally {
            // Also a refused or failed `thread/revert` reloads the thread: its notifications end before the flag does.
            await this.codexAcpClient.waitForSessionNotifications(sessionId).catch(() => {});
            sessionState.rewinding = false;
        }
    }

    private async rewindThread(params: SessionRewindRequest, sessionState: SessionState, openCount: number | undefined): Promise<SessionRewindResponse> {
        const {sessionId} = params;
        return await this.runWithProcessCheck(() => rewindSession(params, {
            codexClient: this.codexAcpClient.appServerClient,
            threadId: sessionId,
            rewindable: sessionState.rewindable,
            isCodexTurnRunning: () => this.isCodexTurnRunning(sessionId),
            hasRunningSubagents: () => sessionState.subagents.hasOutstanding(),
            resolveCursorTurn: cursorId => this.resolveSessionCursorTurn(sessionId, cursorId),
            assertSessionHeld: () => {
                // A same-id open that began since keeps its `thread/resume` in flight before it installs its state.
                if (this.sessions.get(sessionId) !== sessionState || this.sessionIsClosing(sessionId)
                    || this.sessionOpenCounts.get(sessionId) !== openCount) {
                    throw sessionNotFoundRequestError(sessionId);
                }
            },
            rewound: async cursorId => {
                // A same-id `session/load` during the revert replaced the session: its records are not ours to rewrite.
                if (this.sessions.get(sessionId) !== sessionState) return;
                // The client drops the entities after the cut, and the prediction was for the dropped turns.
                this.clientDelivery.entities.rewind(sessionId, cursorId);
                // The turn that ended last is cut. The end cursor that the client keeps lies at the cut.
                sessionState.lastEndedTurnId = null;
                await sessionState.promptSuggestions?.clear();
            },
        }));
    }

    async forkSession(params: WithAcpMcpServers<acp.ForkSessionRequest>): Promise<acp.ForkSessionResponse> {
        if (params.cursorId != null && this.isRestrictedChild(params.sessionId)) {
            throw RequestError.invalidParams(undefined, "Subagent sessions have no cursors to fork at");
        }
        clientSystemPromptText(params.systemPrompt);
        this.assertInstructionsReady(params.sessionId);
        return this.sessionIndex.forking(params.sessionId, () => this.createFork(params));
    }

    private async createFork(params: WithAcpMcpServers<acp.ForkSessionRequest>): Promise<acp.ForkSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.waitForProviderUpdate();
        }
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Forking session...", {sessionId: params.sessionId});
        const [sessionId, , modeState, availableCommands] = await this.getOrForkSession(params);
        this.publishAvailableCommandsAsync(sessionId, availableCommands);

        logger.log("Session forked", {
            sourceSessionId: params.sessionId,
            sessionId,
        });
        return {
            sessionId,
            modes: modeState,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
        };
    }

    async forkSessionV2(params: acpV2.ForkSessionRequest): Promise<acpV2.ForkSessionResponse> {
        const {systemPrompt, configOptions, ...rest} = params;
        const request = {...rest, systemPrompt: toV1SystemPrompt(systemPrompt), ...toV1InitialConfigOptions(configOptions)};
        const {sessionId} = await this.forkSession(request);
        return {
            sessionId,
            ...this.createSessionSetupResponseV2(this.getSessionState(sessionId)),
        };
    }

    async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Listing sessions...", {cwd: params.cwd, cursor: params.cursor});
        if (this.sessionIndex.enabled) {
            const response = await this.sessionIndex.list(params);
            return {...response, sessions: response.sessions.filter(session => !this.isRestrictedChild(session.sessionId))};
        }
        await this.checkAuthorization();
        const response = await this.runWithProcessCheck(() => this.codexAcpClient.listSessions(params));
        return {
            ...response,
            sessions: response.sessions.filter(session => !this.isRestrictedChild(session.sessionId)).map((session) => {
                const activeSession = this.sessions.get(session.sessionId);
                if (!activeSession || activeSession.additionalDirectories.length === 0) {
                    return session;
                }
                return {
                    ...session,
                    additionalDirectories: activeSession.additionalDirectories,
                };
            }),
        };
    }

    async closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
        return this.closeSessionOnce(params);
    }

    private async closeSessionOnce(params: acp.CloseSessionRequest, disconnected?: CodexAcpClient): Promise<acp.CloseSessionResponse> {
        logger.log("Closing session...", {sessionId: params.sessionId});
        if (!this.hasLocalSession(params.sessionId)) {
            if (this.readingSessions.has(params.sessionId)) this.bumpSessionGeneration(params.sessionId);
            this.finishSessionDelivery(params.sessionId, []);
            return {};
        }
        let closeGeneration: number | null = null;
        const sessionState = this.sessions.get(params.sessionId);
        const childSessions = [
            ...this.subagentAssociations.forRoot(params.sessionId).map(child => child.sessionId),
            ...this.codexAcpClient.subagentThreadIds(params.sessionId),
        ];
        this.beginSessionCloseFence(params.sessionId);

        try {
            this.clientDelivery.cancelSessionRequests(params.sessionId);
            for (const child of this.subagentAssociations.forRoot(params.sessionId)) {
                this.clientDelivery.cancelSessionRequests(child.sessionId);
            }
            // Same as `session/cancel`: drop every v2 prompt still queued for this session first.
            this.cancelQueuedV2Prompts(params.sessionId);
            if (sessionState) {
                await this.interruptSessionTurn(sessionState, "Close", true);
                sessionState.promptSuggestions?.invalidate();
            } else {
                logger.log("Close request received for unknown local session", {sessionId: params.sessionId});
            }

            const activePrompt = this.activePrompts.get(params.sessionId);
            if (activePrompt) {
                activePrompt.requestClose();
                await activePrompt.completion;
            }

            if (disconnected) {
                disconnected.discardSessionSubscription(params.sessionId);
            } else if (this.recovery === null || this.recovery.isReady() && (!sessionState || this.recovery.sessionIsLive(sessionState))) {
                await this.runWithProcessCheck(() => this.codexAcpClient.closeSession(params.sessionId));
            } else {
                // The thread is not loaded in a running app-server: nothing to close there, and no restart for it.
                logger.log("Session closed without an app-server call: its app-server is gone", {sessionId: params.sessionId});
            }
            closeGeneration = this.bumpSessionGeneration(params.sessionId);
            if (sessionState) {
                if (sessionState.subagents instanceof StandardSubagentEventRouter) await sessionState.subagents.finishOutstanding("disconnected");
                await sessionState.asyncTasks.finishAll("stopped");
            }
            await this.reportCodexTurnState(params.sessionId, {state: "idle", stopReason: "cancelled"});
            logger.log("Session closed", {sessionId: params.sessionId});
        } finally {
            if (closeGeneration !== null && this.getSessionGeneration(params.sessionId) === closeGeneration) {
                this.sessions.delete(params.sessionId);
                this.asyncQuestions.get(params.sessionId)?.dispose();
                this.asyncQuestions.delete(params.sessionId);
                AcpV2Connection.of(this.connection)?.forgetForegroundState(params.sessionId);
                this.peer.mcpStartup.close(params.sessionId);
                this.codexAcpClient.appServerClient.mcpStartup.forgetThread(params.sessionId);
                this.pendingTurnStarts.delete(params.sessionId);
                this.activePrompts.delete(params.sessionId);
                this.pendingSteers.delete(params.sessionId);
                this.turnStartQueueTail.delete(params.sessionId);
                this.releaseRuntimeTurn(params.sessionId);
                this.queuedV2PromptCancellers.delete(params.sessionId);
                this.v2PromptKeys.delete(params.sessionId);
                this.steeringQueues.delete(params.sessionId);
                if (sessionState) {
                    sessionState.asyncTasks.clear();
                    this.availableCommands.cancelPendingSkillsPublish(sessionState);
                }
                this.finishSessionDelivery(params.sessionId, [
                    ...childSessions,
                    ...this.subagentAssociations.forRoot(params.sessionId).map(child => child.sessionId),
                ]);
            }
            this.endSessionCloseFence(params.sessionId);
        }

        return {};
    }

    async deleteSession(params: acp.DeleteSessionRequest): Promise<acp.DeleteSessionResponse> {
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Deleting session...", {sessionId: params.sessionId});
        const sessionId = params.sessionId;
        const shouldCloseLocalSession = this.hasLocalSession(sessionId);

        this.beginSessionCloseFence(sessionId);
        try {
            if (shouldCloseLocalSession) {
                await this.closeSession({sessionId});
            } else {
                this.bumpSessionGeneration(sessionId);
            }

            // Older AIR clients use delete for their recoverable "Done" action.
            if (this.sessionIndex.enabled || (this.protocolVersion === 2 && !this.capabilities.airClient)) {
                await this.sessionIndex.deleteThread(sessionId, this.protocolVersion === 2 || shouldCloseLocalSession);
            } else {
                await this.runWithProcessCheck(() => this.codexAcpClient.deleteSession(sessionId));
            }
            logger.log("Session deleted", {sessionId});
        } finally {
            this.endSessionCloseFence(sessionId);
        }

        return {};
    }

    private hasLocalSession(sessionId: string): boolean {
        return this.sessions.has(sessionId)
            || this.peer.mcpStartup.isPending(sessionId)
            || this.pendingTurnStarts.has(sessionId)
            || this.activePrompts.has(sessionId)
            || this.hasPendingSessionOpen(sessionId)
            || this.sessionIsClosing(sessionId);
    }

    private hasPendingSessionOpen(sessionId: string): boolean {
        return this.sessionOpenGenerations.get(sessionId)?.generation === this.getSessionGeneration(sessionId);
    }

    private liveSessionOptions(previous: SessionState | undefined) {
        return previous && (this.recovery === null || this.recovery.sessionIsLive(previous)) ? {
            collaborationMode: previous.collaborationMode,
            currentServiceTier: this.getSessionSpeedTier(previous),
            activePermissionProfileId: previous.agentMode.permissionProfileId,
        } : undefined;
    }

    async sessionOptions(params: acp.SessionOptionsRequest): Promise<acp.SessionOptionsResponse> {
        if (this.providerUpdate !== null) await this.waitForProviderUpdate();
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        const previous = params.sessionId == null ? undefined : this.sessions.get(params.sessionId);
        const live = this.liveSessionOptions(previous);
        let metadata: SessionOptionMetadata;
        try {
            metadata = await this.runWithProcessCheck(() => this.codexAcpClient.readSessionOptions(params, live));
        } catch (error) {
            if (params.sessionId != null) throw storedSessionError(params.sessionId, error, this.sessionIndex.enabled);
            throw error;
        }
        const state = this.createSessionOptionState(metadata, previous);
        return {
            modes: state.agentMode.toSessionModeState(state.clientCapabilities.airClient, state.availableAgentModes),
            ...this.createSessionConfigOptionsResponse(state),
        };
    }

    async sessionOptionsV2(params: acpV2.SessionOptionsRequest): Promise<acpV2.SessionOptionsResponse> {
        const {configOptions, _meta} = await this.sessionOptions(params);
        return {
            ...(configOptions && {configOptions: toV2ConfigOptions(configOptions)}),
            availableCommands: toV2AvailableCommands(this.availableCommands.getBuiltinCommands(this.capabilities.airClient)),
            ...(this.isLodyClient() && _meta ? {_meta} : {}),
        };
    }

    async newSession(
        params: WithAcpMcpServers<acp.NewSessionRequest>,
    ): Promise<LegacyNewSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.waitForProviderUpdate();
        }
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        logger.log("Starting new session...");
        const [sessionId, modelState, modeState, availableCommands] = await this.getOrCreateSession(params);
        this.publishAvailableCommandsAsync(sessionId, availableCommands);

        logger.log("New session created", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });

        return {
            sessionId: sessionId,
            models: modelState,
            modes: modeState,
            availableCommands,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
        };
    }

    private publishAvailableCommandsAsync(
        sessionId: SessionId,
        availableCommands: acp.AvailableCommand[]
    ): void {
        if (this.protocolVersion === 2) return;
        const sessionState = this.sessions.get(sessionId);
        if (!sessionState) return;
        const sessionGeneration = this.getSessionGeneration(sessionId);
        setTimeout(() => {
            const shouldPublish = () => this.sessionPublishIsCurrent(sessionState, sessionGeneration);
            if (!shouldPublish()) return;
            void this.availableCommands.publish(sessionState, shouldPublish).catch(err => {
                logger.error(`Failed to publish available commands for session ${sessionId}`, err);
            });
        }, 0);
    }

    async newSessionV2(params: acpV2.NewSessionRequest): Promise<acpV2.NewSessionResponse> {
        const {systemPrompt, configOptions, ...rest} = params;
        const request = {...rest, systemPrompt: toV1SystemPrompt(systemPrompt), ...toV1InitialConfigOptions(configOptions)};
        const {sessionId} = await this.newSession(request);
        return {
            sessionId,
            ...this.createSessionSetupResponseV2(this.getSessionState(sessionId)),
        };
    }

    async authenticate(
        _params: acp.AuthenticateRequest,
        requestId?: acp.JsonRpcId,
        signal?: AbortSignal,
    ): Promise<acp.AuthenticateResponse> {
        logger.log("Authenticate request received");
        // A client login replaces a pending one: the user may have left the earlier flow without finishing it.
        // Logins the agent starts itself, such as the default auth request, call `runLogin` directly and are never replaced.
        this.replaceClientLogin?.abort();
        const replaced = new AbortController();
        this.replaceClientLogin = replaced;
        try {
            return await this.runLogin(_params, requestId, signal ? AbortSignal.any([signal, replaced.signal]) : replaced.signal);
        } catch (error) {
            if (replaced.signal.aborted && !signal?.aborted) {
                logger.log("Authenticate request replaced by a newer one");
                throw RequestError.authRequired({methodId: _params.methodId}, "Another sign-in replaced this one");
            }
            throw error;
        } finally {
            if (this.replaceClientLogin === replaced) this.replaceClientLogin = null;
        }
    }

    private async runLogin(
        _params: acp.AuthenticateRequest,
        requestId?: acp.JsonRpcId,
        signal?: AbortSignal,
    ): Promise<acp.AuthenticateResponse> {
        throwIfRequestCancelled(signal);
        const appServer = this.ensureAppServer();
        if (appServer) await withRequestCancellation(appServer, signal);
        const elicitationRequester = this.createUrlElicitationRequester(requestId, signal);
        try {
            const isAuthenticated = await this.runWithProcessCheck(() => this.codexAcpClient.authenticate(_params, elicitationRequester, signal));
            throwIfRequestCancelled(signal);
            if (!isAuthenticated) {
                logger.log("Authenticate request failed");
                throw RequestError.authRequired({methodId: _params.methodId}, "Sign-in did not complete");
            }
            if (this.providerStartupConfigChanged()) {
                // The `gateway` method sets the provider, and every other method clears it.
                await withRequestCancellation(this.enqueueProviderUpdate(() => {}), signal);
            }
            await withRequestCancellation(this.refreshAuthState(this.getAuthProviderForAuthenticateRequest(_params)), signal);
            logger.log("Authenticate request completed");
            return { };
        } finally {
            await elicitationRequester?.completeElicitation().catch(() => {});
        }
    }

    private createUrlElicitationRequester(requestId?: acp.JsonRpcId, signal?: AbortSignal): UrlElicitationRequester | undefined {
        if (requestId == null || !clientSupportsUrlElicitation(this.clientCapabilities)) {
            return undefined;
        }
        const lifetime = new AbortController();
        const cancellationSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        let elicitationId: string | null = null;
        return {
            elicitUrl: async (request) => {
                elicitationId = request.elicitationId;
                try {
                    const response = await this.connection.request(acp.methods.client.elicitation.create, {
                        mode: "url",
                        requestId,
                        ...request,
                    }, {cancellationSignal});
                    if (!acp.CreateElicitationResponse.isAccept(response)) elicitationId = null;
                    return response;
                } catch (error) {
                    elicitationId = null;
                    throw error;
                }
            },
            completeElicitation: async () => {
                if (elicitationId === null) {
                    return;
                }
                const completedId = elicitationId;
                elicitationId = null;
                lifetime.abort();
                await this.connection.notify(acp.methods.client.elicitation.complete, {elicitationId: completedId});
            },
        };
    }

    async logout(_params: acp.LogoutRequest): Promise<void> {
        logger.log("Logout request received");
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        await this.runWithProcessCheck(() => this.codexAcpClient.logout());
        await this.refreshAuthState(null);
        logger.log("Logout request completed");
    }

    /** v2 `auth/login`: same params as v1 `authenticate`, only the method name changed. */
    async authenticateV2(
        params: acpV2.LoginAuthRequest,
        requestId?: acpV2.JsonRpcId,
        signal?: AbortSignal,
    ): Promise<acpV2.LoginAuthResponse> {
        if (!getCodexAuthMethodsV2(this.clientCapabilities).some(method => method.methodId === params.methodId)) {
            throw RequestError.invalidParams(undefined, `Unsupported authentication method: ${params.methodId}`);
        }
        return await this.authenticate(params, requestId, signal);
    }

    /** v2 `auth/logout`: same params as v1 `logout`, only the method name changed. */
    async logoutV2(params: acpV2.LogoutAuthRequest): Promise<acpV2.LogoutAuthResponse> {
        await this.logout(params);
        return {};
    }

    listProviders(_params: acp.ListProvidersRequest): acp.ListProvidersResponse {
        return { providers: this.codexAcpClient.listProviders() };
    }

    async setProvider(params: acp.SetProviderRequest): Promise<acp.SetProviderResponse> {
        const request = ++this.providerRequests;
        // A provider restart can replace the client while the models are listed, so the routing goes to the current one.
        const gatewayConfig = await this.codexAcpClient.prepareProvider(params);
        gatewayConfig.modelCatalog = await this.writeModelCatalogFile(gatewayConfig);
        if (this.appliedProviderRequest > request) {
            logger.log("providers/set dropped: a newer provider request was applied while the models were listed");
            return { };
        }
        this.appliedProviderRequest = request;
        const sameRouting = this.codexAcpClient.hasProviderRouting(gatewayConfig);
        if (sameRouting && this.codexAcpClient.hasModelListRevision(gatewayConfig) && !this.providerUpdateFailed) {
            // The same routing again needs no restart. A restart would lose every session that Codex has not
            // persisted yet (no model turn). An update in flight that applies this routing still has to finish.
            logger.log("providers/set unchanged: the app-server is not restarted");
            await this.waitForProviderUpdate();
            return { };
        }
        // A new revision with the same catalog: Codex reads nothing new, so the app-server stays.
        const inPlace = sameRouting && this.codexAcpClient.hasModelCatalog(gatewayConfig);
        if (sameRouting) {
            logger.log(inPlace
                ? "providers/set: a new model list revision with the same catalog; the sessions take the new models"
                : "providers/set: a new model catalog of the same routing", {
                revision: gatewayConfig.modelListRevision,
            });
        }
        this.codexAcpClient.setProvider(gatewayConfig);
        // The restarted app-server takes the listing too and does not list the models again.
        await this.enqueueProviderUpdate((client) => client.setProvider(gatewayConfig), inPlace);
        return { };
    }

    /**
     * Writes the model catalog file for the model list of `gatewayConfig` and returns its path, see
     * `GatewayConfig.modelCatalog`. A `model_catalog_json` of the Codex config wins. When the bundled catalog cannot be
     * read, Codex uses its fallback metadata for each model of the model list that it does not know, as without a catalog.
     */
    private async writeModelCatalogFile(gatewayConfig: GatewayConfig): Promise<string | null> {
        const modelList = gatewayConfig.modelList;
        const state = this.codexProcessState;
        if (modelList === null || state?.config?.["model_catalog_json"] !== undefined) return null;
        try {
            const catalog = modelListCatalog(await readBundledModelCatalog(state?.codexPath), modelList);
            if (catalog === null) return null;
            const file = writeModelCatalog(catalog);
            logger.log("The app-server gets the model catalog of the model list", {file});
            return file;
        } catch (error) {
            logger.log("[WARN] The bundled model catalog of Codex cannot be read; the model list gets no catalog", {
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    async disableProvider(params: acp.DisableProviderRequest): Promise<acp.DisableProviderResponse> {
        this.codexAcpClient.disableProvider(params);
        if (params.providerId !== OPENAI_PROVIDER_ID) {
            return { };
        }
        this.appliedProviderRequest = ++this.providerRequests;
        await this.enqueueProviderUpdate((client) => client.disableProvider(params));
        return { };
    }

    /**
     * Queues a provider update. With `inPlace`, the open sessions take the new models without a restart, unless the
     * update before it failed; then the app-server restarts.
     */
    private async enqueueProviderUpdate(apply: (client: CodexAcpClient) => void, inPlace = false): Promise<void> {
        const previous = this.providerUpdate?.catch(() => undefined) ?? Promise.resolve();
        const update = previous.then(async () => {
            if (inPlace && !this.providerUpdateFailed) {
                // A restart before this update may have replaced the client.
                apply(this.codexAcpClient);
                await this.refreshSessionModels();
                return;
            }
            if (this.sessions.size === 0 && !this.providerStartupConfigChanged()) {
                this.accountQuota.reset();
                return;
            }

            const activePrompts = [...this.activePrompts.values()].map(prompt => prompt.completion);
            if (activePrompts.length > 0) {
                logger.log("Waiting for active prompts before provider restart", {count: activePrompts.length});
                await Promise.all(activePrompts);
            }
            // A rewind reverts the thread of the app-server that it started on.
            if (this.sessionRewinds.size > 0) {
                logger.log("Waiting for session rewinds before provider restart", {count: this.sessionRewinds.size});
                await Promise.all([...this.sessionRewinds]);
            }

            logger.log("Restarting Codex app-server for provider update", {sessionCount: this.sessions.size});
            for (const session of this.sessions.values()) {
                session.asyncTasks.prepareForAppServerReplacement();
            }
            await this.finishAllAsyncTasks("stopped", "before the provider restart");
            const replacement = await this.restartCodexClient();
            // Captured before the swap: draining its per-session queues below (after the process
            // it wraps has already exited) is how a turn left running on the old client gets
            // closed out, since the old process's EOF drops the notification and no
            // `turn/completed` ever arrives for it.
            const previousClient = this.codexAcpClient;
            for (const session of this.sessions.values()) {
                if (session.subagents instanceof StandardSubagentEventRouter) await session.subagents.finishOutstanding("disconnected");
            }
            apply(replacement);
            if (this.initializeRequest === null) {
                throw new Error("Cannot restart Codex app-server before ACP initialization");
            }
            await replacement.initialize(this.initializeRequest);
            this.codexAcpClient = replacement;
            this.observeAppServer(replacement);
            this.availableCommands = this.createAvailableCommands(replacement);

            const resumeErrors: unknown[] = [];
            this.recovery?.completeReplacement(replacement);
            const replacementGeneration = this.recovery?.generation ?? 0;
            for (const session of this.sessions.values()) {
                // v2 only: a turn still running when the old process was killed never gets its
                // `turn/completed` -- the old process's EOF just drops the notification -- which
                // would otherwise leave the session wedged at `running` forever (an R13 MUST
                // violation) and `isSessionBusy` stuck true. Drain the old client's queue first so
                // an already-buffered `turn/completed` still clears this normally; only a turn
                // genuinely orphaned by the restart gets force-closed. No-op on v1 (no state
                // channel) and while a v2 prompt is in flight for the session (its own `idle`
                // closes the state). This must happen before this session's tracker is registered
                // and it's resumed: Codex can auto-start a continuation turn within a few ms of
                // `thread/resume`'s response, and that turn's own `running` would otherwise be
                // mistaken for the cut-off one and cancelled instead.
                await previousClient.waitForSessionNotifications(session.sessionId);
                if (session.subagents instanceof StandardSubagentEventRouter) session.subagents = this.createSubagentRouter(session.sessionId);
                if (session.codexReportedRunningTurnId !== null) {
                    session.codexReportedRunningTurnId = null;
                    // the dead process's EOF drops `item/completed` for anything still open on
                    // the cut-off turn (v1 + v2), leaving the client with a spinner forever. Fail
                    // those tool calls -- and end their terminals -- before the turn's own
                    // idle/cancelled close-out below.
                    await this.finishOutstandingToolCalls(session);
                    await this.reportCodexTurnState(session.sessionId, {state: "idle", stopReason: "cancelled"});
                    this.releaseRuntimeTurn(session.sessionId);
                }

                session.asyncTasks.setAppServer(replacement.appServerClient);
                session.promptSuggestions?.rebindAppServer(replacement.appServerClient);
                if (replacement.appServerClient.connectionLoss.lost) {
                    // The new app-server died: the next use of each session resumes it in the restarted one.
                    break;
                }
                // Registered before `resumeSession`, so a goal turn Codex auto-starts within a
                // few ms of `thread/resume`'s response can't slip past an empty subscription
                // registry on the new client (10(f1) `startCodexTurnTracker`).
                const [trackerReady, settleTrackerReady] = createDeferred<SessionState | null>();
                this.startCodexTurnTracker(session.sessionId, trackerReady);
                try {
                    const request = {
                        sessionId: session.sessionId,
                        cwd: session.cwd,
                        additionalDirectories: session.additionalDirectories,
                        mcpServers: session.mcpServers ?? [],
                    };
                    let resumed: SessionMetadata | null = null;
                    const resume = async (onSubscribed?: () => void) => {
                        resumed = onSubscribed === undefined
                            ? await replacement.resumeSession(request, undefined, session.instructions)
                            : await replacement.resumeSession(request, onSubscribed, session.instructions);
                        return resumed;
                    };
                    await (this.recovery?.resumeForReplacement(session, replacementGeneration, replacement, resume) ?? resume());
                    session.authProvider = replacement.getModelProvider();
                    session.asyncTasks.refresh();
                    settleTrackerReady(session);
                    logger.log("Resumed session after provider restart", {sessionId: session.sessionId});
                    if (resumed) await this.applySessionModels(session, replacement, (resumed as SessionMetadata).models);
                } catch (error) {
                    settleTrackerReady(null);
                    if (error instanceof ThreadRefusedError || error instanceof SessionReplacedError
                        || error instanceof UnpersistedSessionLostError) {
                        // A refused session stays not live and its next use reports the refusal; a session that closed
                        // or opened again meanwhile needs no resume; a session without messages was never persisted,
                        // so no app-server can resume it, and its next use reports the loss. None of them fails the
                        // provider update, which applied to the agent and to every session that can go on.
                        logger.log("Session not resumed after provider restart", {sessionId: session.sessionId, reason: String(error)});
                        continue;
                    }
                    resumeErrors.push(this.recovery?.mapError(error, replacement) ?? error);
                    logger.error(`Failed to resume session ${session.sessionId} after provider restart`, error);
                }
            }
            if (this.recovery !== null && !this.recovery.isReady(replacementGeneration)) {
                // The new app-server died: report its exit, so requests that waited for the update restart it.
                throw this.recovery.errorForGeneration(replacementGeneration);
            }
            if (resumeErrors.length > 0) {
                throw new AggregateError(resumeErrors, `Failed to resume ${resumeErrors.length} session(s) after provider restart`);
            }
        });
        this.providerUpdate = update;
        update.then(() => {
            this.providerUpdateFailed = false;
        }, () => {
            this.providerUpdateFailed = true;
        });
        this.recovery?.settleReplacement(update);
        try {
            await update;
        } catch (error) {
            throw this.recovery?.mapError(error) ?? error;
        } finally {
            if (this.providerUpdate === update) {
                this.providerUpdate = null;
            }
        }
    }

    private captureStderr(): void {
        const state = this.codexProcessState;
        if (state === null || state.stderrProcess === state.connection.process) {
            return;
        }
        const process = state.connection.process;
        state.stderrProcess = process;
        process.stderr.addListener("data", (data: Buffer) => {
            // Late output of an old app-server does not belong in the crash report of the new one.
            if (state.connection.process !== process) return;
            state.stderr = (state.stderr + data.toString()).slice(-2 * 1024);
        });
    }

    private async restartCodexClient(): Promise<CodexAcpClient> {
        if (this.recovery === null || this.codexProcessState === null) {
            throw new Error("Codex process state is unavailable");
        }
        this.codexProcessState.providerStartupConfig = this.codexAcpClient.providerStartupConfig();
        return await this.recovery.beginReplacement();
    }

    /**
     * Whether the app-server runs with other provider routing than the agent has now. Codex 0.166 refuses input for a
     * thread whose provider is not the one that its app-server started with, so the app-server has to restart.
     */
    private providerStartupConfigChanged(): boolean {
        const supervisor = this.codexProcessState?.supervisor;
        return supervisor !== undefined
            && !isDeepStrictEqual(supervisor.current.providerStartupConfig, this.codexAcpClient.providerStartupConfig());
    }

    /**
     * Waits for a provider update to end and starts a dead app-server again. A request without a session needs the
     * update to be over, not to succeed: a session that failed to resume does not concern it.
     */
    private async readyForSessionlessRequest(): Promise<void> {
        if (this.providerUpdate !== null) await this.providerUpdate.catch(() => {});
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
    }

    /**
     * Waits for the provider update in flight. When its app-server died, the request goes on: the failure belongs to
     * the `providers/set` request, and the request restarts the app-server itself. Any other failure fails it, as before.
     */
    private async waitForProviderUpdate(): Promise<void> {
        try {
            await this.providerUpdate;
        } catch (error) {
            const mapped = this.recovery?.mapError(error) ?? error;
            if (!(mapped instanceof RequestError && mapped.code === CODEX_PROCESS_EXITED_ERROR_CODE)) throw error;
            logger.log("A provider update failed because its app-server died; the request goes on", {error: String(error)});
        }
    }

    /**
     * Starts the app-server again when it crashed. The entry points of user requests call it, see `AppServerRecovery`.
     * Returns `undefined` when the app-server runs, so callers add no `await` on the normal path:
     * `const appServer = this.ensureAppServer(); if (appServer) await appServer;`.
     */
    private ensureAppServer(): Promise<void> | undefined {
        return this.recovery?.ensureRunning();
    }

    /** Resumes the thread of `sessionState` again when it was loaded in an app-server that died; see {@link ensureAppServer}. */
    private ensureSessionReady(sessionState: SessionState): Promise<void> | undefined {
        return this.recovery?.ensureSessionReady(sessionState);
    }

    /** Runs an operation of a prompt on the app-server of `generation`, never on a restarted one. */
    private runOnAppServer<T>(generation: number, client: CodexAcpClient, operation: () => Promise<T>): Promise<T> {
        try {
            this.recovery?.throwIfLost(generation);
        } catch (error) {
            return Promise.reject(error);
        }
        return this.runWithProcessCheck(operation, client);
    }

    private createRecovery(): AppServerRecovery<SessionState> | null {
        const state = this.codexProcessState;
        if (state === null) return null;
        const supervisor = state.supervisor ?? new CodexAppServerSupervisor(state);
        state.supervisor = supervisor;
        return new AppServerRecovery<SessionState>({
            supervisor,
            currentClient: () => this.codexAcpClient,
            createClient: (connection) => {
                this.captureStderr();
                return this.codexAcpClient.withAppServer(new CodexAppServerClient(connection.connection));
            },
            handshake: (client) => this.initializeRequest !== null && this.codexAcpClient.initialized
                ? client.initialize(this.initializeRequest)
                : null,
            install: (client) => this.installCodexClient(client),
            crashed: () => {
                // Every session takes its tasks now, before any await, so a task that a restarted app-server starts
                // meanwhile is not failed with the old ones.
                for (const session of this.sessions.values()) {
                    if (this.protocolVersion === 2 && !this.v2PromptsInFlight.has(session.sessionId)) {
                        session.codexReportedRunningTurnId = null;
                        const stoppedId = this.stoppingRuntimeTurns.get(session.sessionId)?.turnId;
                        void this.reportCodexTurnState(session.sessionId, {state: "unknown"})
                            .then(() => { if (stoppedId !== undefined) this.releaseRuntimeTurn(session.sessionId, stoppedId); });
                    }
                    if (session.subagents instanceof StandardSubagentEventRouter) {
                        session.subagentTransition = session.subagents.finishOutstanding("disconnected")
                            .catch(error => logger.error("Failed to report child observability loss", error));
                        session.subagents = this.createSubagentRouter(session.sessionId);
                    }
                    session.asyncTasks.finishAll("failed").catch(error => {
                        logger.error("Failed to finish background terminal tasks after the Codex process exited", error);
                    });
                }
            },
            resumeSession: async (session, client, onSubscribed) => {
                const metadata = await client.resumeSession({
                    sessionId: session.sessionId,
                    cwd: session.cwd,
                    additionalDirectories: session.additionalDirectories,
                    mcpServers: session.mcpServers ?? [],
                }, onSubscribed, session.instructions);
                // A session the provider restart failed to resume gets the models of the routing here.
                await this.applySessionModels(session, client, metadata.models);
                return {collaborationMode: metadata.collaborationMode};
            },
            applyCollaborationMode: (session, client) =>
                client.setCollaborationMode(session.sessionId, session.collaborationMode, session.currentModelId),
            collaborationMode: (session) => session.collaborationMode,
            resumed: (session) => session.asyncTasks.refresh(),
            sessionLifetime: (session) => this.getSessionGeneration(session.sessionId),
            isCurrent: (session, lifetime) => this.sessions.get(session.sessionId) === session
                && this.getSessionGeneration(session.sessionId) === lifetime
                && !this.sessionIsClosing(session.sessionId),
            installedSession: (sessionId) => this.sessions.get(sessionId),
        }, recoveryLimitsFromEnv());
    }

    /** Makes `client`, of a restarted app-server, the client of the agent and of every session. */
    private installCodexClient(client: CodexAcpClient): void {
        // A `providers/set` can have changed the routing of the old client while the restart ran.
        client.adoptRoutingFrom(this.codexAcpClient);
        this.codexAcpClient = client;
        this.sessionReadCheckpoints.clear();
        this.observeAppServer(client);
        this.availableCommands = this.createAvailableCommands(client);
        for (const session of this.sessions.values()) {
            session.asyncTasks.setAppServer(client.appServerClient);
            session.promptSuggestions?.rebindAppServer(client.appServerClient);
        }
    }

    /** Observe account changes once per connection, also before the first session. */
    private observeAppServer(client: CodexAcpClient): void {
        this.sessionIndex.observe(client);
        if (this.authObserver?.client === client) return;
        if (this.authObserver) this.accountQuota.reset();
        this.authObserver?.stop();
        this.authStatusVersion++;
        const stop = client.appServerClient.onClientTransportEvent(event => {
            if (event.eventType !== "notification" || client !== this.codexAcpClient) return;
            if (event.method === "account/updated") this.handleAccountUpdated(event.params);
            if (event.method === "account/rateLimits/updated") this.accountQuota.update(event.params.rateLimits);
        });
        this.authObserver = {client, stop};
    }

    /** Returns whether the auth state was read (and thus the auth status pushed). */
    private async refreshSessionsAuthState(authProvider: string | null): Promise<boolean> {
        if (this.sessions.size === 0) return false;

        const sessionsToRefresh = [...this.sessions.values()]
            .filter(sessionState => this.authProvidersMatch(sessionState.authProvider, authProvider));
        if (sessionsToRefresh.length === 0) return false;

        const authState = await this.getAuthStateForProvider(authProvider);
        for (const sessionState of sessionsToRefresh) {
            sessionState.account = authState.account;
            sessionState.authConfigured = authState.authConfigured;
            this.publishRateLimitsAsync(sessionState);
        }
        return true;
    }

    /**
     * Refreshes the sessions of a provider and makes sure the connection-level
     * `authStatus` is pushed even when no session matched (the empty-screen
     * login case). Reuses the session refresh read; never adds a second one.
     */
    private async refreshAuthState(authProvider: string | null): Promise<void> {
        this.accountQuota.reset();
        const refreshed = await this.refreshSessionsAuthState(authProvider);
        if (refreshed) return;
        try {
            // Only the push matters here: there is no session for the auth state to land in.
            await this.getAuthStateForProvider(authProvider ?? this.codexAcpClient.getModelProvider());
        } catch (error) {
            logger.log("Failed to refresh auth status", {error: String(error)});
        }
    }

    observeInitializeResponse(): void {
        this.initializeResponseDelivery = "pending";
    }

    afterInitializeResponse(): void {
        this.initializeResponseDelivery = "written";
        this.accountQuota.publish();
        void this.publishAuthStatusRead();
    }

    /** A slow refresh publishes its result when ready, even if it confirms the previous account. */
    async authStatus(sessionProvider?: string | null): Promise<acp.AuthStatusResponse> {
        const read = this.publishAuthStatusRead(sessionProvider);
        const result = await settledWithin(read, AUTH_STATUS_QUERY_TIMEOUT_MS);
        if (result === "pending" && this.authStatusRead?.done === read && this.authStatusRead.version === this.authStatusVersion) {
            void this.setAuthStatus(null);
        }
        return this.acpAuthStatus;
    }

    private publishAuthStatusRead(sessionProvider?: string | null): Promise<void> {
        const version = this.authStatusVersion;
        if (this.authStatusRead?.version === version) return this.authStatusRead.done;
        const done = this.readAndReportAuthStatus(version, sessionProvider).finally(() => {
            if (this.authStatusRead?.done === done) this.authStatusRead = null;
        });
        this.authStatusRead = {version, done};
        return done;
    }

    /**
     * Reads the agent-owned identity and pushes it.
     *
     * An unreadable source gives ACP an unknown state and preserves the legacy display.
     *
     * A read that failed because the login does not work, for example a revoked
     * token, is an answer: it pushes the `none` status, see
     * {@link isAccountReadAuthFailureError}.
     */
    private async readAndReportAuthStatus(version: number, sessionProvider?: string | null): Promise<void> {
        try {
            const client = this.codexAcpClient;
            const provider = await this.runWithProcessCheck(() => client.getAgentConfiguredModelProvider(sessionProvider));
            if (version !== this.authStatusVersion) return;
            if (provider === null) {
                void this.setAuthStatus(null);
                return;
            }
            if (provider !== OPENAI_PROVIDER_ID && provider.state !== null) {
                void this.setAuthStatus(provider.identity, provider.state === "authenticated" ? undefined : {state: provider.state});
                return;
            }
            const read = await this.runWithProcessCheck(() => client.getAccount());
            if (version !== this.authStatusVersion) return;
            if (!read.account && !read.requiresOpenaiAuth && client.isClientConfiguredProvider(client.getModelProvider())) {
                // Codex can answer for the client's route without revealing the agent's own login.
                void this.setAuthStatus(null);
                return;
            }
            this.lastAccountRead = read;
            const account = fromAccount(read.account);
            // The observation is ready even if the notification is still being written.
            void this.setAuthStatus(provider === OPENAI_PROVIDER_ID ? account : provider.identity, toAcpAuthStatus(account, read));
        } catch (error) {
            if (version !== this.authStatusVersion) return;
            if (!isAuthRequiredError(error) && !isAccountReadAuthFailureError(error)) {
                logger.log("Cannot determine auth status", {error: String(error)});
                void this.setAuthStatus(null);
                return;
            }
            this.lastAccountRead = {account: null, requiresOpenaiAuth: true};
            void this.setAuthStatus(fromAccount(null));
        }
    }

    /**
     * Pushes `_auth/status_update` for the freshly read account of a provider.
     * Agent-owned gateway authentication wins; a client-driven provider
     * override is ignored and the agent-owned login is reported instead.
     */
    private async publishAuthStatus(
        authProvider: string | null,
        account: Account | null,
    ): Promise<void> {
        this.authStatusVersion++;
        if (!this.codexAcpClient.usesGatewayAuthentication && this.authProviderUsesOpenAiAccount(authProvider)) {
            await this.setAuthStatus(fromAccount(account));
            return;
        }
        await this.authStatus(authProvider);
    }

    /**
     * Handles the app-server `account/updated` push: the free freshness channel
     * for logins and logouts happening outside this connection.
     */
    handleAccountUpdated(notification: AccountUpdatedNotification): void {
        if (notification.reason !== "workspaceRoutingReady") this.accountQuota.reset();
        void this.applyAccountUpdated(notification);
    }

    /** An account event supplies a native account observation. Gateways use their own configuration. */
    private async applyAccountUpdated(notification: AccountUpdatedNotification): Promise<void> {
        this.authStatusVersion++;
        this.lastAccountRead = {...this.lastAccountRead, account: accountFromUpdated(notification, this.lastAccountRead.account)};
        if (this.initializeResponseDelivery === "pending") return;
        try {
            if (this.codexAcpClient.usesGatewayAuthentication) {
                return;
            }
            if (this.currentAuthStatus === null || this.currentAuthStatus.kind === "gateway") {
                // An account event alone cannot identify the credentials of a configured gateway.
                await this.publishAuthStatusRead();
                return;
            }
            const next = fromAccountUpdated(notification, this.currentAuthStatus);
            const published = this.setAuthStatus(next);
            // The event has no email or workspace. Even an unchanged plan can be a different login.
            if (next.kind === "account") void this.publishAuthStatusRead();
            await published;
        } catch (error) {
            logger.log("Failed to apply account update to auth status", {error: String(error)});
        }
    }

    /** Each format publishes its own changes. An inconclusive read preserves the legacy display. */
    private async setAuthStatus(next: AuthStatus | null, status: acp.AuthStatusResponse = next
        ? toAcpAuthStatus(next, this.lastAccountRead) : {state: "unknown"}): Promise<void> {
        if (this.initializeResponseDelivery === "pending") return;
        const legacyChanged = next !== null && !sameAuthStatus(this.currentAuthStatus, next);
        const changed = !isDeepStrictEqual(status, this.acpAuthStatus);
        if (next !== null) this.currentAuthStatus = next;
        this.acpAuthStatus = status;
        // Schedule both before yielding so concurrent observations stay in order on each wire.
        try {
            await Promise.all([
                legacyChanged && this.connection.notify(AUTH_STATUS_UPDATE_METHOD, {authStatus: next}),
                changed && (this.peer.v2 ?? this.connection).notify(acp.methods.client.auth.statusUpdate, status),
            ]);
        } catch (error) {
            logger.log("Failed to send auth status update", {error: String(error)});
        }
    }

    async setSessionMode(
        _params: acp.SetSessionModeRequest,
    ): Promise<acp.SetSessionModeResponse> {
        this.assertInstructionsReady(_params.sessionId);
        logger.log("Set session mode requested", {
            sessionId: _params.sessionId,
            modeId: _params.modeId
        });
        const sessionState = this.getSessionState(_params.sessionId);

        await this.applySessionConfigOption(sessionState, {
            sessionId: _params.sessionId,
            configId: MODE_CONFIG_ID,
            value: _params.modeId,
        });
        return {};
    }

    async setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
        this.assertInstructionsReady(params.sessionId);
        logger.log("Set session config option requested", {
            sessionId: params.sessionId,
            configId: params.configId,
        });
        const sessionState = this.getSessionState(params.sessionId);

        await this.applySessionConfigOption(sessionState, params);

        return {
            configOptions: this.createSessionConfigOptions(this.getSessionState(params.sessionId)),
        };
    }

    async setSessionConfigOptionV2(
        params: acpV2.SetSessionConfigOptionRequest,
    ): Promise<acpV2.SetSessionConfigOptionResponse> {
        const option = this.createSessionConfigOptions(this.getSessionState(params.sessionId))
            .find(option => option.id === params.configId);
        if (!option || params.type !== (option.type === "boolean" ? "boolean" : "id")) {
            throw RequestError.invalidParams();
        }
        const response = await this.setSessionConfigOption(toV1SetSessionConfigOptionRequest(params));
        return {configOptions: toV2ConfigOptions(response.configOptions)};
    }

    private async applySessionConfigOption(sessionState: SessionState, params: acp.SetSessionConfigOptionRequest): Promise<void> {
        await this.updateSessionConfig(sessionState, () => this.changeConfigOption(sessionState, params));
    }

    private async applyInitialConfigOptions(
        state: SessionState,
        entries: acp.InitialSessionConfigOption[],
        settleTrackerReady?: (state: null) => void,
    ): Promise<void> {
        if (!this.isSessionConfigEnabled()) return;
        const client = this.codexAcpClient;
        let options = this.createSessionConfigOptions(state);
        for (const entry of entries) {
            const option = options.find(option => option.id === entry.configId);
            if (!option || typeof option.currentValue !== typeof entry.value) continue;
            try {
                await this.changeConfigOption(state, entry);
            } catch (error) {
                if (isAppServerUnavailableError(error)) {
                    settleTrackerReady?.(null);
                    if (this.sessions.get(state.sessionId) === state) {
                        await this.closeSessionOnce({sessionId: state.sessionId}, client).catch(closeError => {
                            logger.error(`Failed to close session ${state.sessionId} after its app-server exited during setup`, closeError);
                        });
                    }
                    throw error;
                }
                // A stale choice or a runtime refusal leaves the resolved value in place.
                logger.log("Ignoring unavailable initial config value", {configId: entry.configId, error: String(error)});
                continue;
            }
            // An applied entry can change the choices and even remove an option.
            options = this.createSessionConfigOptions(state);
        }
    }

    private changeConfigOption(sessionState: SessionState, params: acp.InitialSessionConfigOption): void | Promise<void> {
        if (params.configId === LODY_PLAN_MODE_CONFIG_ID) {
            if (typeof params.value !== "boolean") throw RequestError.invalidParams();
            return this.applyCollaborationModeChange(sessionState, params.value ? PLAN_COLLABORATION_MODE : DEFAULT_COLLABORATION_MODE);
        }
        this.changeLocalConfigOption(sessionState, params);
    }

    private changeLocalConfigOption(state: SessionOptionState, params: acp.InitialSessionConfigOption, preferredEffort?: string): void {
        switch (params.configId) {
            case FAST_MODE_CONFIG_ID:
                this.applyFastModeChange(state, params);
                break;
            case ULTRAFAST_MODE_CONFIG_ID:
                this.applyUltrafastModeChange(state, params);
                break;
            case MODE_CONFIG_ID:
                this.applyModeChange(state, this.stringConfigValue(params));
                break;
            case MODEL_CONFIG_ID:
                this.applyModelChange(state, this.stringConfigValue(params), preferredEffort);
                break;
            case REASONING_EFFORT_CONFIG_ID:
                this.applyReasoningEffortChange(state, this.stringConfigValue(params));
                break;
            default:
                throw RequestError.invalidParams();
        }
        (state.localConfigOverrides ??= new Set()).add(params.configId);
    }

    private async updateSessionConfig(sessionState: SessionState, change: () => void | Promise<void>): Promise<void> {
        const previous = JSON.stringify(this.createSessionConfigOptions(sessionState));
        await change();
        const configOptions = this.createSessionConfigOptions(sessionState);
        if (this.isSessionConfigEnabled() && this.sessions.get(sessionState.sessionId) === sessionState
            && JSON.stringify(configOptions) !== previous) {
            await new ACPSessionConnection(this.connection, sessionState.sessionId).update({
                sessionUpdate: "config_option_update",
                configOptions,
            });
        }
    }

    private getSessionSpeedTier(sessionState: SessionOptionState): CodexSpeedTier | null {
        if (sessionState.speedTier !== undefined) {
            return sessionState.speedTier;
        }
        return sessionState.fastModeEnabled ? FAST_MODE_FAST : null;
    }

    private getSessionSupportedSpeedTiers(sessionState: SessionOptionState): CodexSpeedTier[] {
        if (sessionState.currentModelSpeedTiers !== undefined) {
            return sessionState.currentModelSpeedTiers;
        }
        return sessionState.currentModelSupportsFast ? [FAST_MODE_FAST] : [];
    }

    private applyFastModeChange(sessionState: SessionOptionState, params: acp.InitialSessionConfigOption): void {
        const parsed = parseSpeedTierConfigValue(params.value, this.getSessionSupportedSpeedTiers(sessionState));
        if (!parsed.valid) {
            throw RequestError.invalidParams();
        }
        sessionState.speedTier = parsed.tier;
        sessionState.fastModeEnabled = parsed.tier === FAST_MODE_FAST;
    }

    private applyUltrafastModeChange(sessionState: SessionOptionState, params: acp.InitialSessionConfigOption): void {
        const value = params.value;
        if (typeof value !== "boolean" && value !== FAST_MODE_ON && value !== FAST_MODE_OFF) {
            throw RequestError.invalidParams();
        }
        const enabled = value === true || value === FAST_MODE_ON;
        if (enabled && !this.getSessionSupportedSpeedTiers(sessionState).includes(FAST_MODE_ULTRAFAST)) {
            throw RequestError.invalidParams();
        }
        const nextTier = changeSpeedTier(this.getSessionSpeedTier(sessionState), FAST_MODE_ULTRAFAST, enabled);
        sessionState.speedTier = nextTier;
        sessionState.fastModeEnabled = nextTier === FAST_MODE_FAST;
    }

    private stringConfigValue(params: acp.InitialSessionConfigOption): string {
        if (typeof params.value !== "string") {
            throw RequestError.invalidParams();
        }
        return params.value;
    }

    private applyModeChange(sessionState: SessionOptionState, value: string): void {
        const newMode = AgentMode.find(value, sessionState.availableAgentModes);
        if (!newMode) {
            throw RequestError.invalidParams();
        }
        sessionState.agentMode = newMode;
    }

    private async applyCollaborationModeChange(sessionState: SessionState, value: string): Promise<void> {
        const mode = parseCollaborationMode(value);
        if (mode === null) {
            throw RequestError.invalidParams();
        }
        if (this.recovery !== null && !this.recovery.sessionIsLive(sessionState)) {
            // The thread is not loaded in a running app-server. Its resume applies the mode, see AppServerRecovery.
            sessionState.collaborationMode = mode;
            return;
        }
        await this.runWithProcessCheck(() => this.codexAcpClient.setCollaborationMode(sessionState.sessionId, mode, sessionState.currentModelId));
        sessionState.collaborationMode = mode;
    }

    private applyModelChange(sessionState: SessionOptionState, value: string, preferredEffort?: string): void {
        const model = sessionState.availableModels.find(m => m.id === value);
        if (!model) {
            const currentModel = ModelId.fromString(sessionState.currentModelId).model;
            if (value === currentModel) {
                return;
            }
            throw RequestError.invalidParams();
        }
        const currentEffort = preferredEffort ?? ModelId.fromString(sessionState.currentModelId).effort;
        const effort = findSupportedEffort(model.supportedReasoningEfforts, currentEffort)
            ?? model.defaultReasoningEffort;
        this.applyModelAndEffort(sessionState, model, effort);
    }

    private applyReasoningEffortChange(sessionState: SessionOptionState, value: string): void {
        const effort = findSupportedEffort(sessionState.supportedReasoningEfforts, value);
        if (!effort) {
            throw RequestError.invalidParams();
        }
        const {model} = ModelId.fromString(sessionState.currentModelId);
        sessionState.currentModelId = ModelId.create(model, effort).toString();
    }

    /**
     * Gives each open session the models of the current routing in place, with a `config_option_update` for each one
     * whose options change. A new model list with the same catalog needs no app-server restart; see `setProvider`.
     */
    private async refreshSessionModels(): Promise<void> {
        this.modelListUpdates++;
        if (this.sessions.size === 0) return;
        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        const client = this.codexAcpClient;
        const models = await this.runWithProcessCheck(() => client.fetchAvailableModels(), client);
        for (const session of this.sessions.values()) {
            await this.applySessionModels(session, client, models);
        }
    }

    /**
     * Takes the models of a session after a provider change: of a session that a provider restart resumed, or of an
     * open session for a new model list with the same catalog. The provider decides which models there are. The
     * session keeps its model when it can, the way a resumed thread keeps its own; see `createModelId`.
     */
    private async applySessionModels(sessionState: SessionState, client: CodexAcpClient, models: Model[]): Promise<void> {
        await this.updateSessionConfig(sessionState, () => this.setSessionModels(sessionState, client, models));
    }

    private setSessionModels(sessionState: SessionState, client: CodexAcpClient, models: Model[]): void {
        const {model, effort} = ModelId.fromString(sessionState.currentModelId);
        sessionState.availableModels = models;
        sessionState.currentModelId = client.createModelId(models, model, effort as ReasoningEffort).toString();
        const currentModel = this.findCurrentModel(models, sessionState.currentModelId);
        sessionState.supportedReasoningEfforts = currentModel?.supportedReasoningEfforts ?? [];
        sessionState.supportedInputModalities = currentModel?.inputModalities ?? ["text", "image"];
        const speedTiers = modelSpeedTiers(currentModel);
        sessionState.currentModelSpeedTiers = speedTiers;
        sessionState.currentModelSupportsFast = speedTiers.includes(FAST_MODE_FAST);
    }

    /**
     * Gives a session the current models when an in-place model update ran while the session was being opened: the
     * update did not see the session yet. `modelListUpdates` is the count from before the open read its models. The
     * response of the open has the models, so no `config_option_update` goes out. The open is done already, so on a
     * failed read the session keeps the models that it was opened with.
     */
    private async takeModelsAfterOpen(sessionState: SessionState, modelListUpdates: number): Promise<void> {
        if (this.modelListUpdates === modelListUpdates) return;
        const client = this.codexAcpClient;
        try {
            const models = await this.runWithProcessCheck(() => client.fetchAvailableModels(), client);
            this.setSessionModels(sessionState, client, models);
        } catch (error) {
            logger.log("[WARN] A session opened during a model list update keeps the models of its open", {
                sessionId: sessionState.sessionId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private applyModelAndEffort(sessionState: SessionOptionState, model: Model, effort: ReasoningEffort): void {
        sessionState.currentModelId = ModelId.fromComponents(model, effort).toString();
        sessionState.supportedReasoningEfforts = model.supportedReasoningEfforts;
        sessionState.supportedInputModalities = model.inputModalities;
        const speedTiers = modelSpeedTiers(model);
        sessionState.currentModelSpeedTiers = speedTiers;
        sessionState.currentModelSupportsFast = speedTiers.includes(FAST_MODE_FAST);
    }

    async unstable_setSessionModel(params: LegacySetSessionModelRequest): Promise<LegacySetSessionModelResponse> {
        this.assertInstructionsReady(params.sessionId);
        logger.log("Set session model requested", {
            sessionId: params.sessionId,
            modelId: params.modelId
        });
        const sessionState = this.getSessionState(params.sessionId);

        const {model: requestedModelName, effort: requestedEffort} = ModelId.fromString(params.modelId);

        const appServer = this.ensureAppServer();
        if (appServer) await appServer;
        const models = await this.runWithProcessCheck(() => this.codexAcpClient.fetchAvailableModels());
        const model = models.find(m => m.id === requestedModelName);
        if (!model) throw new Error(`Unknown model ${params.modelId}`);

        let reasoningEffort: ReasoningEffort;
        // A model without effort options takes its default effort; see `createModelState`.
        if (requestedEffort && model.supportedReasoningEfforts.length > 0) {
            const matchedEffort = findSupportedEffort(model.supportedReasoningEfforts, requestedEffort);
            if (!matchedEffort) {
                throw new Error(`Unsupported reasoning effort ${requestedEffort} for model ${requestedModelName}`);
            }
            reasoningEffort = matchedEffort;
        } else {
            reasoningEffort = model.defaultReasoningEffort;
        }

        await this.updateSessionConfig(sessionState, () => {
            sessionState.availableModels = models;
            this.applyModelAndEffort(sessionState, model, reasoningEffort);
            (sessionState.localConfigOverrides ??= new Set()).add(MODEL_CONFIG_ID).add(REASONING_EFFORT_CONFIG_ID);
        });

        return {};
    }

    private parseLegacySetSessionModelParams(params: Record<string, unknown>): LegacySetSessionModelRequest {
        const sessionId = params["sessionId"];
        const modelId = params["modelId"];
        if (typeof sessionId !== "string" || typeof modelId !== "string") {
            throw RequestError.invalidParams();
        }
        return {
            sessionId: sessionId,
            modelId: modelId,
        };
    }

    /**
     * Handles one incoming steering request, serialising it against any other
     * steer already in flight for the same session.
     *
     * Every session gets its own {@link SteeringQueue}: the request is enqueued
     * and awaited, so concurrent steers for one session run strictly one at a
     * time, in arrival order, and can never race to inject into rival turns.
     * Steers for different sessions use different queues and run
     * concurrently. Once the queue drains to idle it is removed from the map,
     * so no per-session entry leaks after the session goes quiet (the identity
     * check guards against deleting a queue a later request has since reused).
     *
     * @param params The target session id and the prompt to steer with.
     * @returns Whether the prompt joined the active turn or could not be applied.
     */
    async executeOrQueueSteeringRequest(
        params: SessionSteerRequest,
        insertion?: V2SteeringPrompt,
        idleFallback: SteerIdleFallback = "refuse",
    ): Promise<SessionSteeringResponse> {
        this.assertInstructionsReady(params.sessionId);
        const reservation = insertion === undefined && idleFallback === "startNewTurn"
            ? this.acquireTurnStartReservation(params.sessionId) : undefined;
        const queue = this.getSteeringQueue(params.sessionId);
        try {
            return await queue.enqueue(params, insertion, reservation, idleFallback);
        } catch (error) {
            if (error instanceof RequestError) throw error;
            if (insertion !== undefined) {
                const failure = toV2Failure(error);
                throw new RequestError(failure.code, failure.message, failure.data);
            }
            logger.error(`Steering request for session ${params.sessionId} failed`, error);
            // Only an explicit refusal authorizes ordinary-prompt replay.
            // An unexpected adapter failure cannot prove
            // whether app-server accepted the steer, so preserve that
            // ambiguity by rejecting the request instead.
            throw error;
        } finally {
            if (queue.isIdle && this.steeringQueues.get(params.sessionId) === queue) {
                this.steeringQueues.delete(params.sessionId);
            }
        }
    }

    /** Internal async-question reply delivery: steers an active turn, or starts a turn when accepted while idle. */
    async deliverAsyncQuestionReply(sessionId: string, prompt: acp.ContentBlock[], startTurnWhenIdle: boolean): Promise<void> {
        await this.executeOrQueueSteeringRequest(
            {sessionId, prompt, steerId: randomUUID()},
            undefined,
            startTurnWhenIdle ? "startNewTurn" : "ignore",
        );
    }

    /**
     * Returns the steering queue for a session, creating and registering it on
     * first use.
     *
     * @param sessionId The session whose steering queue is required.
     * @returns The session's existing queue, or a freshly created one.
     */
    private getSteeringQueue(sessionId: string): SteeringQueue {
        let queue = this.steeringQueues.get(sessionId);
        if (!queue) {
            queue = new SteeringQueue((params, insertion, reservation, idleFallback) =>
                this.performSteeringRequest(params, insertion, reservation, idleFallback));
            this.steeringQueues.set(sessionId, queue);
        }
        return queue;
    }

    /**
     * Delivers a steering prompt to the currently active turn.
     *
     * @param params The target session id and the prompt to steer with.
     * @returns "injected" when the prompt joined the active turn.
     */
    private async performSteeringRequest(
        params: SessionSteerRequest,
        insertion?: V2SteeringPrompt,
        reservation?: TurnStartReservation,
        idleFallback: SteerIdleFallback = "refuse",
    ): Promise<SessionSteeringResponse> {
        const clientUserMessageId = insertion?.messageId ?? params.steerId ?? randomUUID();
        try {
            const result = await this.tryInjectSteeringRequest(params, clientUserMessageId, insertion, idleFallback);
            if (result !== null) return result;
            const startReservation = reservation;
            reservation = undefined;
            return await this.startNewTurnFromSteering(params, clientUserMessageId, startReservation);
        } finally {
            const unusedReservation = reservation;
            if (unusedReservation !== undefined) {
                void unusedReservation.wait.then(() => unusedReservation.release());
            }
        }
    }

    private async tryInjectSteeringRequest(
        params: SessionSteerRequest,
        clientUserMessageId: string,
        insertion?: V2SteeringPrompt,
        idleFallback: SteerIdleFallback = "refuse",
    ): Promise<SessionSteeringResponse | null> {
        assertPromptContentSupported(params);
        logger.log("Steering session requested", {sessionId: params.sessionId, prompt: params.prompt});
        const sessionState = this.getSessionState(params.sessionId);
        this.assertSteerInputSupported(params, sessionState);
        const activePrompt = this.activePrompts.get(params.sessionId);
        const mustWait = activePrompt !== undefined && (activePrompt.cancelRequested
            || activePrompt.inputKind.kind === "codexTurnCommand"
                && (activePrompt.inputKind.name === "compact" || activePrompt.inputKind.name === "review"));
        const turnId = mustWait ? null : await this.getSteerableTurnId(sessionState);
        if (insertion?.signal.aborted) throw RequestError.requestCancelled();
        if (turnId) {
            const injected = insertion !== undefined || idleFallback !== "refuse"
                ? await this.injectSteerWithLanding(params, turnId, sessionState, clientUserMessageId, insertion !== undefined)
                : await this.injectSteerIntoActiveTurn(params, turnId);
            if (injected) {
                logger.log("Steering session injected", {sessionId: params.sessionId, turnId});
                return {outcome: "injected"};
            }
        }
        if (insertion !== undefined || idleFallback === "ignore") {
            return {outcome: "promptRequired"} as unknown as SessionSteeringResponse;
        }
        if (idleFallback === "startNewTurn") {
            return null;
        }
        throw RequestError.invalidRequest("No active Codex turn to steer");
    }

    /**
     * Rejects a steering prompt whose content the active model cannot accept
     * (currently: image blocks on a text-only model).
     */
    private assertSteerInputSupported(params: SessionSteerRequest, sessionState: SessionState): void {
        const hasImage = params.prompt.some(block => block.type === "image");
        if (hasImage && !sessionState.supportedInputModalities.includes("image")) {
            throw RequestError.invalidRequest("The current model does not support image input");
        }
    }

    /**
     * Attempts to inject a Lody `_lody/session/steer` prompt into the given running turn.
     *
     * After submission, only an explicit refusal proves non-delivery. A turn
     * ending (including Stop) does not prove whether it consumed the input.
     */
    private async injectSteerIntoActiveTurn(
        params: SessionSteerRequest,
        turnId: string,
    ): Promise<boolean> {
        const activePrompt = this.activePrompts.get(params.sessionId);
        const activeTurn = activePrompt?.currentTurn;
        const firstText = params.prompt[0]?.type === "text" ? params.prompt[0].text : "";
        if (firstText.startsWith("/")) {
            throw RequestError.invalidRequest("Slash commands cannot steer an active Codex turn");
        }
        if (
            !activePrompt
            || !activeTurn
            || activeTurn.turnId !== turnId
            || activePrompt.signal.aborted
        ) {
            return false;
        }

        const pending = this.pendingSteers.get(params.sessionId) ?? new Map<string, PendingSteer>();
        if (pending.has(params.steerId)) {
            throw RequestError.invalidRequest(`Duplicate Codex steer id: ${params.steerId}`);
        }
        let resolveApplied: () => void = () => {};
        const applied = new Promise<void>(resolve => { resolveApplied = resolve; });
        const steer: PendingSteer = {
            prompt: params.prompt,
            activePrompt, threadId: activeTurn.threadId, turnId,
            requestPending: true, acknowledgement: null, applied, resolveApplied,
        };
        pending.set(params.steerId, steer);
        this.pendingSteers.set(params.sessionId, pending);

        let requestAccepted = false;
        try {
            const response = await this.runWithProcessCheck(() => this.codexAcpClient.steerTurn({
                threadId: activeTurn.threadId,
                turnId,
                prompt: params.prompt,
                steerId: params.steerId,
            }));
            if (response.turnId !== turnId) {
                throw RequestError.internalError(
                    {expectedTurnId: turnId, actualTurnId: response.turnId},
                    `Codex steered unexpected turn ${response.turnId}; expected ${turnId}`,
                );
            }
            requestAccepted = true;
            return true;
        } catch (err) {
            const refused = this.isNoActiveTurnToSteerError(err);
            if (await this.reconcileSteer(params, steer, !refused)) {
                await this.acknowledgeSteer(params.sessionId, params.steerId, steer);
                return true;
            }
            if (refused) return false;
            throw err;
        } finally {
            steer.requestPending = false;
            if (!requestAccepted || this.activePrompts.get(params.sessionId) !== activePrompt) {
                this.removePendingSteer(params.sessionId, params.steerId, steer);
            }
        }
    }

    /** Injects an overlapping ACP v2 prompt or internal async-question reply using `SteerLanding`. */
    private async injectSteerWithLanding(
        params: SessionSteerRequest,
        turnId: string,
        sessionState: SessionState,
        clientUserMessageId: string,
        waitForInsertion = false,
    ): Promise<boolean> {
        const landing = new SteerLanding(params.sessionId, turnId, params.prompt);
        this.pendingSteerLandings.set(clientUserMessageId, landing);
        const delivery = this.sendSteerToActiveTurn(params, turnId, sessionState, clientUserMessageId, landing);
        if (!waitForInsertion) return await delivery;
        const first = await Promise.race([
            landing.result,
            delivery.then(delivered => ({kind: "delivery" as const, delivered})),
        ]);
        if (first.kind === "inserted") return true;
        const delivered = first.kind === "delivery" ? first.delivered : await delivery;
        if (!delivered) return false;
        const result = first.kind === "ended" ? first : await landing.result;
        if (result.kind === "inserted") return true;
        if (result.cancelled) throw RequestError.requestCancelled();
        throw RequestError.internalError(undefined, "The turn ended before Codex recorded the user message");
    }

    private async sendSteerToActiveTurn(
        params: SessionSteerRequest,
        turnId: string,
        sessionState: SessionState,
        clientUserMessageId: string,
        landing: SteerLanding,
    ): Promise<boolean> {
        try {
            await this.runWithProcessCheck(() => this.codexAcpClient.steerTurn({
                threadId: params.sessionId, turnId, prompt: params.prompt, steerId: clientUserMessageId,
            }));
            return true;
        } catch (error) {
            await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            if (landing.hasLanded) return true;
            this.pendingSteerLandings.delete(clientUserMessageId);
            landing.ended(false);
            const turnStillActive = sessionState.currentTurnId !== null
                && codexRunningTurnId(sessionState, sessionState.currentTurnId) === turnId;
            if (turnStillActive && !this.isNoActiveTurnToSteerError(error) && !isNonSteerableTurnError(error)) throw error;
            return false;
        }
    }

    private async reconcileSteer(
        params: SessionSteerRequest,
        steer: PendingSteer,
        readHistory: boolean,
    ): Promise<boolean> {
        let finished = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            // This drains received notifications, not the transport or rollout
            // store. Missing history therefore cannot establish non-delivery.
            const historyApplied = (async () => {
                await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                if (steer.acknowledgement !== null) return true;
                if (finished || !readHistory) return false;
                const thread = await this.codexAcpClient.readSessionThread(steer.threadId);
                return thread.id === steer.threadId && thread.turns.some(turn =>
                    turn.id === steer.turnId && turn.items.some(item =>
                        item.type === "userMessage" && item.clientId === params.steerId));
            })().catch(error => {
                logger.error("Could not reconcile Codex steer history", error);
                return false;
            });
            return await Promise.race([
                historyApplied,
                steer.applied.then(() => true),
                new Promise<false>(resolve => {
                    timeout = setTimeout(() => resolve(false), 5_000);
                    timeout.unref?.();
                }),
            ]) || steer.acknowledgement !== null;
        } finally {
            // Late read results are read-only: never acknowledge after the host
            // has already received an unknown-delivery error.
            finished = true;
            clearTimeout(timeout);
        }
    }

    private async startNewTurnFromSteering(
        params: SessionSteerRequest,
        clientUserMessageId: string,
        reservation?: TurnStartReservation,
    ): Promise<SessionSteeringResponse> {
        await this.startNewTurnFromExternalPrompt(params, "Steering", undefined, {
            clientUserMessageId,
            onInserted: async () => {
                await this.emitLiveSteerUserMessage(params.sessionId, clientUserMessageId, params.prompt);
            },
        }, reservation);
        return {outcome: "injected"};
    }

    private async startNewTurnFromExternalPrompt(
        params: acp.PromptRequest,
        source: string,
        canStart: () => Promise<boolean> = async () => true,
        insertion?: UserMessageInsertion,
        turnReservation?: TurnStartReservation,
    ): Promise<boolean> {
        const reservation = turnReservation ?? this.acquireTurnStartReservation(params.sessionId);
        if (reservation.needsWait) {
            await reservation.wait;
        }
        if (this.sessionIsClosing(params.sessionId)) {
            reservation.release();
            throw RequestError.invalidRequest(`Session ${params.sessionId} is closing`);
        }
        if (!await canStart()) {
            reservation.release();
            return false;
        }

        return await new Promise<boolean>((resolve, reject) => {
            let turnStarted = false;
            const promptDone = this.prompt(params, undefined, () => {
                turnStarted = true;
                logger.log(`${source} started a new turn`, {sessionId: params.sessionId});
                resolve(true);
            }, insertion, reservation).finally(() => reservation.release());
            promptDone.then(
                (response) => {
                    if (!turnStarted && response.stopReason === "cancelled") {
                        reject(RequestError.invalidRequest(`Session ${params.sessionId} was cancelled before the steering turn started`));
                    } else {
                        resolve(turnStarted);
                    }
                },
                (error: unknown) => {
                    if (turnStarted) {
                        logger.error(`${source} prompt for session ${params.sessionId} failed`, error);
                    } else {
                        reject(error);
                    }
                },
            );
        });
    }


    private isNoActiveTurnToSteerError(error: unknown): boolean {
        const messages = error instanceof Error ? [error.message] : [];
        if (typeof error === "object" && error !== null && "data" in error) {
            const data = (error as {data?: unknown}).data;
            if (typeof data === "string") {
                messages.push(data);
            } else if (typeof data === "object" && data !== null && "details" in data) {
                const details = (data as {details?: unknown}).details;
                if (typeof details === "string") {
                    messages.push(details);
                }
            }
        }
        return messages.some(message => message.toLowerCase().includes("no active turn to steer"));
    }

    private async getSteerableTurnId(sessionState: SessionState): Promise<string | null> {
        if (this.sessionIsClosing(sessionState.sessionId)) {
            return null;
        }
        if (sessionState.currentTurnId) {
            return codexRunningTurnId(sessionState, sessionState.currentTurnId);
        }

        const pendingTurnStart = this.pendingTurnStarts.get(sessionState.sessionId);
        if (!pendingTurnStart) {
            return null;
        }
        return await pendingTurnStart.promise;
    }

    private parseSessionSteerParams(params: Record<string, unknown>): SessionSteerRequest {
        const sessionId = params["sessionId"];
        const prompt = params["prompt"];
        const steerId = params["steerId"];
        if (
            typeof sessionId !== "string"
            || !Array.isArray(prompt)
            || typeof steerId !== "string"
            || steerId.length === 0
        ) {
            throw RequestError.invalidParams();
        }
        return {
            sessionId: sessionId,
            prompt: prompt as acp.ContentBlock[],
            steerId,
        };
    }

    private createSessionOptionState(metadata: SessionOptionMetadata, previous?: SessionState): SessionOptionState {
        const model = this.findCurrentModel(metadata.models, metadata.currentModelId);
        const availableAgentModes = AgentMode.all(
            metadata.permissionProfiles, metadata.approvalPolicy, metadata.approvalsReviewer, metadata.modeRequirements);
        const currentModelSpeedTiers = modelSpeedTiers(model);
        const initialSpeedTier = parseSpeedTierFromServiceTier(metadata.currentServiceTier);
        const state: SessionOptionState = {
            currentModelId: metadata.currentModelId,
            availableModels: metadata.models,
            supportedReasoningEfforts: model?.supportedReasoningEfforts ?? [],
            supportedInputModalities: model?.inputModalities ?? ["text", "image"],
            agentMode: AgentMode.getInitialAgentMode(availableAgentModes, metadata.activePermissionProfileId),
            availableAgentModes,
            collaborationMode: metadata.collaborationMode,
            fastModeEnabled: initialSpeedTier === FAST_MODE_FAST,
            currentModelSupportsFast: currentModelSpeedTiers.includes(FAST_MODE_FAST),
            speedTier: initialSpeedTier,
            currentModelSpeedTiers,
            clientCapabilities: this.capabilities,
        };
        if (previous?.localConfigOverrides) {
            const {model, effort} = ModelId.fromString(previous.currentModelId);
            const previousSpeedTier = this.getSessionSpeedTier(previous);
            // Local selections survive while a model temporarily hides their picker.
            const selections: acp.InitialSessionConfigOption[] = [
                {configId: MODEL_CONFIG_ID, value: model},
                {configId: REASONING_EFFORT_CONFIG_ID, value: effort},
                {configId: MODE_CONFIG_ID, value: previous.agentMode.id},
            ];
            for (const entry of selections) {
                if (!previous.localConfigOverrides.has(entry.configId)) continue;
                try {
                    this.changeLocalConfigOption(state, entry, effort);
                } catch (error) {
                    // The new workspace or model catalog may no longer offer this choice.
                    if (!(error instanceof RequestError && error.code === -32602)) throw error;
                }
            }
            if (previous.localConfigOverrides.has(FAST_MODE_CONFIG_ID)
                || previous.localConfigOverrides.has(ULTRAFAST_MODE_CONFIG_ID)) {
                state.speedTier = previousSpeedTier;
                state.fastModeEnabled = previousSpeedTier === FAST_MODE_FAST;
                (state.localConfigOverrides ??= new Set()).add(FAST_MODE_CONFIG_ID);
            }
        }
        return state;
    }

    private createSessionConfigOptions(sessionState: SessionOptionState): Array<acp.SessionConfigOption> {
        const currentModelId = ModelId.fromString(sessionState.currentModelId);
        const useRecommendedValue = clientSupportsAirCapability(
            this.clientCapabilities,
            AIR_RECOMMENDED_CONFIG_VALUE_KEY,
        );
        const currentModel = this.findCurrentModel(sessionState.availableModels, sessionState.currentModelId);
        const recommendedModelId = useRecommendedValue
            ? sessionState.availableModels.find(model => model.isDefault)?.id
            : undefined;
        const configOptions: Array<acp.SessionConfigOption> = [];
        // A gateway that lists none of the Codex models leaves no model to offer, so there is no model option at all.
        if (sessionState.availableModels.length > 0) {
            configOptions.push(createModelConfigOption(
                sessionState.availableModels,
                currentModelId.model,
                recommendedModelId,
                isAirClient(this.clientCapabilities),
            ));
        }
        if (sessionState.supportedReasoningEfforts.length > 0) {
            configOptions.push(
                createReasoningEffortConfigOption(
                    sessionState.supportedReasoningEfforts,
                    currentModelId.effort,
                    useRecommendedValue ? currentModel?.defaultReasoningEffort : undefined,
                ),
            );
        }
        const speedTier = this.getSessionSpeedTier(sessionState);
        const speedOption = currentModel
            ? createSpeedConfigOption(
                speedTier,
                modelSpeedTierOptions(currentModel),
                this.booleanConfigOptionsSupported,
            )
            : sessionState.currentModelSupportsFast
                ? createFastModeConfigOption(
                    speedTier === FAST_MODE_FAST,
                    this.booleanConfigOptionsSupported,
                )
                : null;
        if (speedOption) {
            configOptions.push(speedOption);
        }
        configOptions.push(
            sessionState.agentMode.toConfigOption(
                sessionState.clientCapabilities.airClient,
                sessionState.availableAgentModes,
            ),
            createCollaborationModeConfigOption(sessionState.collaborationMode),
        );
        return configOptions;
    }

    private createSessionConfigOptionsResponse(sessionState: SessionOptionState): {
        configOptions?: Array<acp.SessionConfigOption>;
        _meta?: Record<string, unknown>;
    } {
        if (!this.isSessionConfigEnabled()) {
            return {};
        }
        return {
            configOptions: this.createSessionConfigOptions(sessionState),
            ...this.createModelCapabilitiesMeta(sessionState),
        };
    }

    /**
     * Publishes what each model can do, not just what the current one can.
     *
     * `configOptions` is rebuilt per model — `fast-mode` appears only while the
     * current model has a fast speed tier, and the effort list is that model's —
     * so a client reading it learns nothing about any other model, and there is
     * no ACP request that asks. This data is already in hand here, from the same
     * `Model` objects those options are built from; dropping it forced clients to
     * guess or to refuse selections that are perfectly valid.
     *
     * Self-declared and advisory: it describes this account's catalog at this
     * moment, and the live session state remains the authority.
     */
    private createModelCapabilitiesMeta(sessionState: SessionOptionState): {
        _meta?: Record<string, unknown>;
    } {
        const models = sessionState.availableModels;
        if (models.length === 0) {
            return {};
        }
        return {
            _meta: {
                lody: {
                    modelCapabilities: {
                        version: 1,
                        models: Object.fromEntries(
                            models.map((model) => {
                                const speedTiers = modelSpeedTiers(model);
                                return [
                                    model.id,
                                    {
                                        effortValues: model.supportedReasoningEfforts.map(
                                            (effort) => effort.reasoningEffort,
                                        ),
                                        fastMode: speedTiers.includes(FAST_MODE_FAST),
                                        ...(speedTiers.some(tier => tier !== FAST_MODE_FAST) ? {speedTiers} : {}),
                                    },
                                ];
                            }),
                        ),
                    },
                },
            },
        };
    }

    private isLodyClient(): boolean {
        const meta = this.clientCapabilities?._meta;
        if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
            return false;
        }
        const record = meta as Record<string, unknown>;
        if (typeof record["lody"] === "object" && record["lody"] !== null && !Array.isArray(record["lody"])) {
            return true;
        }
        return Object.keys(record).some(key => key.startsWith("ai.lody/"));
    }

    /** Initial v2 configuration and commands for new, resumed, and forked sessions. */
    private createSessionSetupResponseV2(sessionState: SessionState): {
        configOptions?: Array<acpV2.SessionConfigOption>;
        availableCommands?: Array<acpV2.AvailableCommand>;
        _meta?: Record<string, unknown>;
    } {
        const {configOptions, _meta} = this.createSessionConfigOptionsResponse(sessionState);
        const commands = this.availableCommands.initialCommands(sessionState);
        return {
            ...(configOptions ? {configOptions: toV2ConfigOptions(configOptions)} : {}),
            ...(commands.length > 0 ? {availableCommands: toV2AvailableCommands(commands)} : {}),
            ...(this.isLodyClient() && _meta ? {_meta} : {}),
        };
    }

    private isSessionConfigEnabled(): boolean {
        // Temporarily disabled for JB IDEs 2026.1 due to issues in session_config (LLM-28118)
        return !isJetBrains2026_1Client(this.initializeRequest?.clientInfo ?? null);
    }

    private async initializeAvailableCommandsV2(sessionState: SessionState, sessionGeneration: number): Promise<void> {
        await this.availableCommands.initialize(
            sessionState,
            () => this.sessionPublishIsCurrent(sessionState, sessionGeneration),
        );
        if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
            throw RequestError.invalidRequest(undefined, `Session ${sessionState.sessionId} was closed or replaced during setup`);
        }
    }

    private publishCurrentGoalAsync(sessionState: SessionState, sessionGeneration: number): void {
        void this.publishCurrentGoalBestEffort(sessionState, sessionGeneration, true);
    }

    private publishAsyncTasksAsync(sessionState: SessionState, sessionGeneration: number): void {
        if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)) return;
        sessionState.asyncTasks.refresh();
    }

    private async publishCurrentGoalBestEffort(
        sessionState: SessionState,
        sessionGeneration: number,
        force: boolean,
    ): Promise<void> {
        try {
            await this.publishCurrentGoal(sessionState, sessionGeneration, force);
        } catch (err) {
            logger.error(`Failed to publish current goal for session ${sessionState.sessionId}`, err);
        }
    }

    private async publishCurrentGoal(
        sessionState: SessionState,
        sessionGeneration: number,
        force: boolean,
    ): Promise<void> {
        const requestRevision = ++sessionState.goalRevision;
        const goal = await this.runWithProcessCheck(() => this.codexAcpClient.getGoal(sessionState.sessionId));
        const snapshot = goal === null ? null : toThreadGoalSnapshot(goal);
        if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)
            || sessionState.goalRevision !== requestRevision) {
            return;
        }
        await this.publishGoalSnapshot(sessionState, snapshot, force, false);
    }

    /**
     * Lists the skills of a session again when Codex reports that its skill files changed.
     *
     * The notification carries no thread, so app-server sends it to every subscribed session, and each one lists
     * its own cwds. A skill that appears while a session is open - a new file, a new symlink, a changed link
     * target - becomes a command right away instead of only after the next turn.
     */
    private handleSkillsChanged(sessionState: SessionState, event: ServerNotification): void {
        if (event.method !== "skills/changed") {
            return;
        }
        const sessionGeneration = this.getSessionGeneration(sessionState.sessionId);
        this.availableCommands.publishOnSkillsChanged(
            sessionState,
            () => this.sessionPublishIsCurrent(sessionState, sessionGeneration),
        );
    }

    private sessionPublishIsCurrent(sessionState: SessionState, sessionGeneration: number): boolean {
        return this.sessions.get(sessionState.sessionId) === sessionState
            && this.getSessionGeneration(sessionState.sessionId) === sessionGeneration
            && !this.sessionIsClosing(sessionState.sessionId);
    }

    private async publishGoalSnapshot(
        sessionState: SessionState,
        snapshot: ThreadGoalSnapshot | null,
        force: boolean,
        incrementRevision = true,
    ): Promise<void> {
        if (incrementRevision) {
            sessionState.goalRevision += 1;
        }
        if (!force && sameThreadGoalSnapshot(sessionState.currentGoal, snapshot)) {
            return;
        }
        sessionState.currentGoal = snapshot;
        await publishGoalSessionInfo(new ACPSessionConnection(this.connection, sessionState.sessionId),
            snapshot, sessionState.clientCapabilities.airClient);
    }

    /** The models of a root session, for the configuration of its native subagent sessions. */
    private subagentModels(sessionState: SessionState): SubagentModels | null {
        if (!this.isSessionConfigEnabled()) return null;
        let currentModel: string | null = null;
        try {
            currentModel = ModelId.fromString(sessionState.currentModelId).model;
        }
        catch {
            // A session without a known model gives no current entry to match.
        }
        return {currentModel, availableModels: sessionState.availableModels};
    }

    private findCurrentModel(models: Model[], currentModelId: string): Model | undefined {
        const modelId = ModelId.fromString(currentModelId);
        return models.find(m => m.id === modelId.model);
    }

    private createModelState(availableModels: Model[], selectedModelId: string): LegacySessionModelState {
        const allowedModels = availableModels
            .flatMap((model) => {
                // A model of the model list that Codex does not know can have no effort options. Offer it with its default effort.
                const hasEfforts = model.supportedReasoningEfforts.length > 0;
                const efforts = hasEfforts
                    ? model.supportedReasoningEfforts
                    : [{reasoningEffort: model.defaultReasoningEffort, description: ""}];
                return efforts.map((effort) => ({
                    modelId: ModelId.fromComponents(model, effort.reasoningEffort).toString(),
                    name: `${formatModelDisplayName(model.displayName)} (${effort.reasoningEffort})`,
                    description: hasEfforts ? `${model.description} ${effort.description}` : model.description,
                }));
            });
        return {
            availableModels: allowedModels,
            currentModelId: selectedModelId,
        }
    }

    private async getOrCreateSessionWithHistory(
        request: WithAcpMcpServers<acp.LoadSessionRequest>
    ): Promise<{
        sessionId: SessionId;
        modelState: LegacySessionModelState;
        modeState: SessionModeState;
        thread: Thread;
        availableCommands: acp.AvailableCommand[];
        sessionState: SessionState;
        settleTrackerReady: (state: SessionState | null) => void;
        history: AsyncIterable<ThreadItemEntry[]>;
    }> {
        validateInitialConfigOptions(request.configOptions);
        clientSystemPromptText(request.systemPrompt);
        const previousInstructions = this.sessions.get(request.sessionId)?.instructions;
        const requestedSessionGeneration = await this.beginSessionOpen(request.sessionId, true);
        const loadStartedAt = performance.now();
        const graceLeftMs = () => ACCOUNT_READ_LOAD_GRACE_MS - (performance.now() - loadStartedAt);
        const authStatusVersionAtStart = this.authStatusVersion;
        // The account read can wait for a network call of the app-server, so it runs while
        // `thread/resume` reads the rollout. A login with the default auth request can change
        // the provider of the resume, so the login keeps the order.
        const authorization = this.defaultAuthRequest
            ? Promise.resolve(await this.checkAuthorization())
            : this.checkAuthorization();
        // The load awaits the result below. This stops an unhandled rejection while `thread/resume` runs.
        authorization.catch(() => {});
        const requestedMcpServers = request.mcpServers ?? [];
        const readMcpServerStartupVersion = () => requestedMcpServers.length > 0
            ? this.codexAcpClient.getMcpServerStartupVersion()
            : null;
        let mcpServerStartupVersion = readMcpServerStartupVersion();

        logger.log(`Load existing session: ${request.sessionId}...`);
        let subscribed = false;
        // Registered before `thread/resume` is even sent; see `startCodexTurnTracker`.
        const [trackerReady, settleTrackerReady] = createDeferred<SessionState | null>();
        this.startCodexTurnTracker(request.sessionId, trackerReady);
        let sessionMetadata: SessionMetadataWithThread;
        let knownAccount: KnownAccount | "pending";
        // The app-server that loads the thread, read in the closure that loads it. A crash after the load makes the
        // session stale, see AppServerRecovery.
        let openGeneration = this.recovery?.generation ?? 0;
        let modelListUpdates = this.modelListUpdates;
        try {
            try {
                const pendingResume = this.recovery?.settleResume(request.sessionId);
                if (pendingResume) await pendingResume;
                sessionMetadata = await this.runWithProcessCheck(() => {
                    openGeneration = this.recovery?.generation ?? 0;
                    modelListUpdates = this.modelListUpdates;
                    mcpServerStartupVersion = readMcpServerStartupVersion();
                    return this.codexAcpClient.loadSession(request, status => {
                        subscribed = true;
                        this.queueResumedForeground(request.sessionId, trackerReady, status);
                    }, previousInstructions, this.liveSessionOptions(this.sessions.get(request.sessionId)));
                });
            } catch (err) {
                // An auth error that is known within the grace time comes first, as it did when the check ran
                // before `thread/resume`. A read that is still pending does not hold back the resume error.
                await settledWithin(authorization, graceLeftMs());
                throw err;
            }
            knownAccount = await settledWithin(authorization, graceLeftMs());
        } catch (err) {
            settleTrackerReady(!subscribed && this.instructionUpdates.has(request.sessionId)
                ? this.sessions.get(request.sessionId) ?? null : null);
            if (subscribed) {
                await this.cleanupStaleSessionOpen(request.sessionId, requestedSessionGeneration);
            } else {
                // A rejected instruction change keeps the original session's event delivery.
                this.restoreExistingSessionTracker(request.sessionId);
            }
            throw err;
        }

        const {sessionId, thread} = sessionMetadata;
        const authProvider = sessionMetadata.modelProvider ?? this.codexAcpClient.getModelProvider();
        let authState: ActiveAuthState;
        try {
            authState = await this.getAuthStateForProvider(authProvider, knownAccount === "pending" ? "unavailable" : knownAccount);
        } catch (err) {
            settleTrackerReady(null);
            if (subscribed) {
                await this.cleanupStaleSessionOpen(request.sessionId, requestedSessionGeneration);
            }
            throw err;
        }
        if (!this.sessionOpenCanInstall(sessionId, requestedSessionGeneration)) {
            settleTrackerReady(null);
            subscribed = false;
            await this.closeStaleSessionOpen(sessionId, requestedSessionGeneration);
        }
        const sessionMcpServers = this.resolveSessionMcpServers(requestedMcpServers, true);
        const savedTitle = normalizeSessionTitle(thread.name);
        const sessionState: SessionState = {
            sessionId: sessionId,
            ...this.createSessionOptionState(sessionMetadata, this.sessions.get(sessionId)),
            currentTurnId: null,
            interruptTurnId: null,
            codexReportedRunningTurnId: null,
            lastTokenUsage: null,
            totalTokenUsage: null,
            promptTokenUsage: null,
            threadHasHistory: true,
            hasTurn: false,
            lastEndedTurnId: null,
            endCursorEntity: null,
            rewindable: sessionMetadata.rewindable ?? false,
            rolloutPath: sessionMetadata.rolloutPath ?? null,
            rewinding: false,
            ...(sessionMetadata.instructions ? {instructions: sessionMetadata.instructions} : {}),
            modelContextWindow: null,
            rateLimits: null,
            account: authState.account,
            authConfigured: authState.authConfigured,
            authProvider: authProvider,
            cwd: request.cwd,
            additionalDirectories: sessionMetadata.additionalDirectories,
            mcpServers: requestedMcpServers,
            sessionMcpServers: sessionMcpServers,
            goalRevision: 0,
            sessionTitle: savedTitle,
            sessionTitleSource: savedTitle === null ? "unset" : "explicit",
            subagents: this.createSubagentRouter(sessionId, true, sessionMetadata.rolloutPath),
            asyncTasks: this.createAsyncTasks(sessionId),
            compactions: new CodexSessionCompactions(),
            toolCallReports: this.clientDelivery.reports,
            openToolCalls: new CodexSessionToolCalls(),
            mcpApps: new McpAppCalls(),
        };
        sessionState.promptSuggestions = this.createPromptSuggestions(sessionState);
        this.installSessionState(sessionState, sessionMetadata.threadStatus ?? thread.status);
        this.publishRateLimitsAsync(sessionState);
        this.recovery?.markLoaded(sessionState, openGeneration);
        if (knownAccount === "pending") {
            this.applyLateAccountRead(sessionState, authorization, authStatusVersionAtStart);
        }
        subscribed = false;

        await this.takeModelsAfterOpen(sessionState, modelListUpdates);
        if (request.configOptions?.length) await this.applyInitialConfigOptions(sessionState, request.configOptions, settleTrackerReady);

        if (requestedMcpServers.length > 0 && mcpServerStartupVersion !== null) {
            this.peer.mcpStartup.begin(sessionId, requestedMcpServers, mcpServerStartupVersion, {
                publish: true,
                skippedServers: sessionMetadata.skippedMcpServers,
                failures: sessionMetadata.mcpStartupFailures,
            });
        }

        await this.initializeAvailableCommandsV2(sessionState, requestedSessionGeneration);
        const availableCommands = this.availableCommands.initialCommands(sessionState);
        await this.publishCurrentGoalBestEffort(sessionState, requestedSessionGeneration, true);
        const sessionModelState = this.createModelState(sessionState.availableModels, sessionState.currentModelId);
        const sessionModeState: SessionModeState =
            sessionState.agentMode.toSessionModeState(
                sessionState.clientCapabilities.airClient,
                sessionState.availableAgentModes,
            );

        return {
            sessionId: sessionId,
            modelState: sessionModelState,
            modeState: sessionModeState,
            thread: thread,
            availableCommands,
            history: sessionMetadata.history,
            sessionState,
            settleTrackerReady,
        };
    }

    /**
     * Sends the history of a loaded session one page of items at a time. The
     * adapter keeps only the current page, not the whole history.
     */
    private replaySubagentModels(state: HistoryReplayState): SubagentModels | null {
        if (!state.availableModels || state.currentModelId === undefined) return null;
        return this.subagentModels(state as SessionState);
    }

    private async streamThreadHistory(
        sessionId: string,
        thread: Thread,
        history: AsyncIterable<ThreadItemEntry[]>,
        sessionState: HistoryReplayState = this.getSessionState(sessionId),
        isOpen?: () => boolean,
    ): Promise<void> {
        const delivery = sessionState.delivery ?? this.clientDelivery;
        const session = new ACPSessionConnection(delivery.asClientConnection(), sessionId);
        const generation = this.getSessionGeneration(sessionId);
        const checkOpen = isOpen ?? (() => this.getSessionGeneration(sessionId) === generation);
        const pages = history[Symbol.asyncIterator]();
        const first = await pages.next();
        const firstPage = first.done ? [] : first.value;
        // A replay rebuilds the entities that the client holds, so a live cursor anchors to those of this replay.
        delivery.entities.forget(sessionId);
        if (firstPage.length > 0) sessionState.hasTurn = true;
        const cursors = new ReplayCursors();
        // The first user message of the first page names the session.
        await this.publishThreadHistoryTitle(session, sessionState, thread, firstPage.map(entry => entry.item));
        const entryPages = this.rememberHistoryTurns(withoutDuplicateReviewText(pagesStartingWith(firstPage, pages)));
        // Hiding the `/review` reviewer prompt is a v2-only change (user decision): v1 keeps
        // showing it, as it always has.
        const entries = untilSessionClose(historyEntries(entryPages, cursors, this.protocolVersion === 2), checkOpen);
        if (this.usesStandardSubagents()) {
            await this.streamStandardHistory(session, standardHistoryItems(entries), sessionState, checkOpen, cursors, thread);
        } else if (this.supportsNativeSubagents()) {
            await this.streamNativeThreadHistory(
                session,
                itemsOfEntries(entries),
                sessionState,
                new Set([sessionId]),
                new Set(),
                checkOpen,
                cursors,
            );
        } else {
            // Older rollout stores can omit native tool items. Preserve the v1 recovery path;
            // paginated stores use their authoritative item stream.
            const fallback = thread.historyMode !== "paginated"
                ? await createResponseItemHistoryFallbackUpdates(thread, resolveTerminalOutputMode(this.clientCapabilities))
                : null;
            const recoveredUpdates: UpdateSessionEvent[] = [];
            const replayedEntities: ReplayedEntities = new Map();
            for await (const items of itemsOfEntries(entries)) {
                for (const item of items) {
                    if (!checkOpen()) throw new SessionClosedDuringLoadError();
                    if (fallback) {
                        for (const update of await this.createHistoryUpdates(item, sessionState, undefined, session.sessionId === sessionState.sessionId)) {
                            recoveredUpdates.push(update);
                        }
                    } else {
                        await this.replayHistoryItem(item, sessionState, session, replayedEntities, cursors);
                    }
                }
            }
            if (fallback) for (const update of mergeHistoryUpdates(fallback, recoveredUpdates)) await session.replayUpdate(update, replayedEntities);
        }
        // The end of the replayed history gets the end cursor. Not while Codex runs a turn: the last turn has not
        // ended. And not in a `_session/read`, whose frames are a snapshot that a client pages through.
        if (sessionState.delivery === undefined && !this.isCodexTurnRunning(sessionId)) {
            sessionState.lastEndedTurnId = cursors.lastTurnId;
            sessionState.endCursorEntity = null;
            await this.publishEndCursor(sessionState, cursor => session.replayUpdate(cursor, new Map()));
        }
    }

    private async streamNativeThreadHistory(
        session: ACPSessionConnection,
        itemPages: AsyncIterable<ThreadItem[]>,
        sessionState: HistoryReplayState,
        ancestry: Set<string>,
        unreadableChildren: Set<string>,
        isOpen: () => boolean,
        cursors: ReplayCursors,
    ): Promise<void> {
        const announced = new Map<string, {generation: number; sessionId: string; terminal: boolean; model?: string}>();
        // v1 load includes recorded model changes. v2 replay contains conversation history, not past settings.
        const reportModel = async (childSessionId: string, model: string | undefined) => {
            if (session.protocolVersion === 1) {
                await reportSubagentModel(session, childSessionId, this.replaySubagentModels(sessionState), model);
            }
        };
        const replayedEntities: ReplayedEntities = new Map();
        for await (const items of itemPages) {
            for (const item of items) {
                if (!isOpen()) throw new SessionClosedDuringLoadError();
                if (item.type === "subAgentActivity") {
                    const activityKind = item.kind as string;
                    if (activityKind === "started" || activityKind === "interacted") {
                        const previous = announced.get(item.agentThreadId);
                        if (previous && !previous.terminal) continue;
                        // A follow-up to a finished child is an `interacted` activity.
                        if (activityKind === "interacted" && !previous) continue;
                        const generation = (previous?.generation ?? 0) + 1;
                        const childSessionId = generation === 1
                            ? item.agentThreadId
                            : `${item.agentThreadId}:generation:${generation}`;
                        // Each generation of a child is one turn of the child thread. The
                        // adapter reads only the items of that turn, one page at a time.
                        let childItems: AsyncIterable<ThreadItem[]> | null = null;
                        if (!ancestry.has(item.agentThreadId) && !unreadableChildren.has(item.agentThreadId)) {
                            try {
                                const childThreadId = item.agentThreadId;
                                await sessionState.storage?.probeChild(childThreadId, () => this.probeSessionReadChild(childThreadId));
                                childItems = await this.codexAcpClient.readSessionTurnItems(childThreadId, generation - 1);
                                if (childItems && sessionState.storage) childItems = sessionState.storage.observeChild(childItems);
                            }
                            catch (error) {
                                if (sessionState.strictChildHistory) throw error;
                                unreadableChildren.add(item.agentThreadId);
                                logger.error(`Failed to read subagent history ${item.agentThreadId}`, error);
                            }
                        }
                        // An interaction that started no child turn is not a new generation.
                        if (activityKind === "interacted" && !childItems) continue;
                        const name = nameFromAgentPath(item.agentPath, `Agent ${item.agentThreadId.slice(-8)}`);
                        const model = item.model || previous?.model;
                        await session.update({
                            sessionUpdate: "subagent_spawned",
                            subagentSessionId: childSessionId,
                            name,
                            task: `Delegated task for ${name}`,
                            capabilities: {},
                        });
                        announced.set(item.agentThreadId, {
                            generation,
                            sessionId: childSessionId,
                            terminal: false,
                            ...(model ? {model} : {}),
                        });
                        await reportModel(childSessionId, model);
                        if (childItems) {
                            const commandIds = new Set<string>();
                            try {
                                await this.streamNativeThreadHistory(
                                    session.forSession(childSessionId),
                                    withCommandIds(untilSessionClose(childItems, isOpen), commandIds),
                                    sessionState,
                                    new Set([...ancestry, item.agentThreadId]),
                                    unreadableChildren,
                                    isOpen,
                                    cursors,
                                );
                            }
                            catch (error) {
                                if (sessionState.strictChildHistory || error instanceof SessionClosedDuringLoadError) throw error;
                                // The child pages are read lazily. A child that fails midway keeps what it sent.
                                unreadableChildren.add(item.agentThreadId);
                                logger.error(`Failed to read subagent history ${item.agentThreadId}`, error);
                            }
                            if (sessionState.asyncTasks) {
                                try {
                                    await sessionState.asyncTasks.recover(
                                        item.agentThreadId,
                                        childSessionId,
                                        commandIds,
                                    );
                                } catch (error) {
                                    logger.error(`Failed to restore background terminals for ${item.agentThreadId}`, error);
                                }
                            }
                        }
                    }
                    else if (activityKind === "completed" || activityKind === "interrupted") {
                        const child = announced.get(item.agentThreadId);
                        if (!child) {
                            const name = nameFromAgentPath(item.agentPath, `Agent ${item.agentThreadId.slice(-8)}`);
                            const model = item.model || undefined;
                            await session.update({
                                sessionUpdate: "subagent_spawned",
                                subagentSessionId: item.agentThreadId,
                                name,
                                task: `Delegated task for ${name}`,
                                capabilities: {},
                            });
                            announced.set(item.agentThreadId, {
                                generation: 1,
                                sessionId: item.agentThreadId,
                                terminal: false,
                                ...(model ? {model} : {}),
                            });
                            await reportModel(item.agentThreadId, model);
                            continue;
                        }
                        if (child.terminal) continue;
                        await session.update({
                            sessionUpdate: "subagent_state_update",
                            subagentSessionId: child.sessionId,
                            state: activityKind === "completed" ? "completed" : "cancelled",
                        });
                        child.terminal = true;
                    }
                    continue;
                }
                // The activity items above replay the lifecycle of a spawn. A control call is a tool call, as in the live session.
                if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent") continue;
                await this.replayHistoryItem(item, sessionState, session, replayedEntities, cursors);
            }
        }
        for (const child of announced.values()) {
            if (child.terminal) continue;
            const report = () => session.update({
                sessionUpdate: "subagent_state_update",
                subagentSessionId: child.sessionId,
                state: "disconnected",
            });
            // A later root item must not move this state, so a read sends it after the history.
            if (sessionState.currentState) sessionState.currentState.push(report);
            else await report();
        }
    }

    /** Recorded conversation data is independent of verified runtime ownership and current work. */
    private async streamStandardHistory(
        session: ACPSessionConnection, pages: AsyncIterable<RecordedSubagentEntry[]>, state: HistoryReplayState, isOpen: () => boolean,
        cursors: ReplayCursors, thread: Thread, ancestry = new Set([thread.id]), replayed = new Set<string>(), gaps = new Set<string>(),
    ): Promise<void> {
        const router = state.subagents;
        if (!(router instanceof StandardSubagentEventRouter)) return;
        const {sessionId} = session;
        const threadId = thread.id;
        const transcript = router.observeTranscript(thread);
        let readTranscript = false;
        const replayedEntities: ReplayedEntities = new Map();
        if (threadId === state.sessionId) router.beginHistoryReplay();
        const replayChild = async (childThreadId: string, childId: string | null) => {
            if (childId === null || replayed.has(childThreadId)) return;
            if (ancestry.has(childThreadId)) { gaps.add(childThreadId); return; }
            replayed.add(childThreadId);
            try {
                await state.storage?.probeChild(childThreadId, () => this.probeSessionReadChild(childThreadId));
                const history = await this.codexAcpClient.readSubagentHistory(childThreadId, state.strictChildHistory);
                const items = state.storage
                    ? state.storage.observeChild(history.items)
                    : history.items;
                if (!isOpen()) throw new SessionClosedDuringLoadError();
                const childSession = session.forSession(childId);
                if (history.thread.name !== undefined) {
                    await childSession.update({sessionUpdate: "session_info_update", title: normalizeSessionTitle(history.thread.name)});
                }
                await router.observeRole(childThreadId, history.thread.agentRole);
                const parent = router.parentThreadId(childThreadId);
                if (state.asyncTasks && parent !== undefined) {
                    try {
                        const runtime = await this.codexAcpClient.restoreSubagentSubscription(state.sessionId, parent, history.thread);
                        if (runtime) await router.restoreRuntime(runtime, this.codexAcpClient.appServerClient.runningTurnId(childThreadId));
                    } catch (error) { logger.error(`Failed to restore subagent ${childThreadId}`, error); }
                }
                const recordedCwd = history.thread.cwd;
                const childState = {...state, cwd: recordedCwd && isAbsoluteProtocolPath(recordedCwd) ? recordedCwd : state.cwd};
                await this.streamStandardHistory(childSession, items, childState, isOpen, cursors, history.thread,
                    new Set([...ancestry, childThreadId]), replayed, gaps);
                if (state.asyncTasks) {
                    await state.asyncTasks.reconcile(childThreadId, childId);
                }
            } catch (error) {
                if (state.strictChildHistory || error instanceof SessionClosedDuringLoadError) throw error;
                gaps.add(childThreadId);
                logger.error(`Failed to replay subagent ${childThreadId}`, error);
            }
        };
        const replayActivity = async (item: ThreadItem & {type: "subAgentActivity"}): Promise<boolean> => {
            const childId = await router.announceHistory(item.agentThreadId, item.agentPath);
            if (childId === null) return false;
            await router.reportActivityMessage(threadId, item, transcript);
            if (session.protocolVersion === 1) {
                const configOptions = subagentConfigurationOptions(this.replaySubagentModels(state), {model: item.model, effort: item.reasoningEffort});
                if (configOptions.length > 0) {
                    try { await session.update({sessionUpdate: "config_option_update", configOptions}, childId); }
                    catch (error) { logger.error(`Failed to replay child configuration ${item.agentThreadId}`, error); }
                }
            }
            await replayChild(item.agentThreadId, childId);
            return true;
        };
        let unresolved: Array<ThreadItem & {type: "subAgentActivity"}> = [];
        let currentTurn: string | undefined;
        const finishTurn = async (id: string | undefined) => {
            const trailing = id && transcript?.trailing.get(id);
            if (trailing) await router.reportDeliveries(threadId, trailing);
        };
        for await (const items of pages) {
            for (const entry of items) {
                if (!isOpen()) throw new SessionClosedDuringLoadError();
                if (transcript && !readTranscript && (router.hasAgentPaths() || ("item" in entry && entry.item.type === "subAgentActivity"))) {
                    await transcript.refresh();
                    if (!isOpen()) throw new SessionClosedDuringLoadError();
                    readTranscript = true;
                    // A quiet poll does not check the stored messages between sessions.
                    state.storage?.readUncheckedStorage();
                }
                if ("turn" in entry) {
                    if (entry.turn === null) gaps.add(threadId);
                    else if (threadId !== state.sessionId) {
                        // A child can receive a task and be interrupted before producing its first item.
                        if (currentTurn !== entry.turn.id) await finishTurn(currentTurn);
                        await finishTurn(entry.turn.id);
                        currentTurn = undefined;
                        await router.replayTurnOutcome(threadId, entry.turn);
                    }
                    continue;
                }
                const {item, completed, turnId} = entry;
                if (turnId !== currentTurn) { await finishTurn(currentTurn); currentTurn = turnId; }
                if (readTranscript && transcript) await router.reportDeliveries(threadId, transcript.before(item.id));
                if (item.type === "subAgentActivity") {
                    if (isRootAgentPath(item.agentPath) || (item.kind === "interacted" && ancestry.has(item.agentThreadId))) {
                        await router.reportActivityMessage(threadId, item, transcript);
                        continue;
                    }
                    if (ancestry.has(item.agentThreadId)) { gaps.add(item.agentThreadId); continue; }
                    if (!await replayActivity(item)) unresolved.push(item);
                    continue;
                }
                if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent") {
                    if (item.senderThreadId !== threadId) continue;
                    const children: Array<[string, string]> = [];
                    for (const child of item.receiverThreadIds) {
                        if (!child.trim() || ancestry.has(child)) { gaps.add(child); continue; }
                        children.push([child, await router.announce(child, sessionId)]);
                    }
                    // The delegated task precedes the child's transcript, which holds the incoming view.
                    await router.reportOutgoingMessages(item);
                    for (const [child, childId] of children) await replayChild(child, childId);
                    if (isHiddenSpawn(item)) continue;
                } else if (item.type === "collabAgentToolCall" && item.senderThreadId === threadId) await router.reportOutgoingMessages(item);
                if (threadId !== state.sessionId) {
                    // Incomplete text has no safe delta cursor.
                    if (item.type !== "userMessage" && !completed && !supportsPartialHistory(item)) {
                        gaps.add(threadId);
                        continue;
                    }
                    if (item.type !== "userMessage" && !completed) gaps.add(threadId);
                    if (!await router.reconcileHistoryItem(threadId, item, completed, turnId)) { gaps.add(threadId); continue; }
                    if (!isOpen()) throw new SessionClosedDuringLoadError();
                    // Agent-owned input is a message between sessions, not an ordinary human message.
                    if (item.type === "userMessage") { await router.reportIncomingMessage(threadId, item); continue; }
                }
                await this.replayHistoryItem(item, state, session, replayedEntities, cursors);
            }
        }
        await finishTurn(currentTurn);
        while (unresolved.length > 0) {
            const pending: typeof unresolved = [];
            for (const item of unresolved) if (!await replayActivity(item)) pending.push(item);
            if (pending.length === unresolved.length) { for (const item of pending) gaps.add(item.agentThreadId); break; }
            unresolved = pending;
        }
        if (!isOpen()) throw new SessionClosedDuringLoadError();
        if (threadId === state.sessionId && gaps.size > 0) {
            if (this.protocolVersion === 2) {
                await session.update(createSessionNotice("warning", "Some recorded child history is unavailable or incomplete."));
                return;
            }
            const update = {sessionUpdate: "agent_thought_chunk" as const, messageId: `${sessionId}:subagent-history-gap`,
                content: {type: "text" as const, text: "Some recorded child history is unavailable or incomplete."}};
            await session.replayUpdate(update, replayedEntities);
        }
    }

    private createPromptSuggestions(sessionState: SessionState): PromptSuggestionGenerator | undefined {
        const {promptSuggestions, airClient} = sessionState.clientCapabilities;
        if ((!promptSuggestions && !airClient) || !promptSuggestionsEnabled()) return undefined;

        // Codex 0.177.3 exposes prediction events but does not implement prediction requests.
        return new PromptSuggestionGenerator(this.codexAcpClient.appServerClient, async (text, sourceTurnId) => {
            if (promptSuggestions) {
                const update: LodyPromptSuggestion = {
                    sessionId: sessionState.sessionId,
                    sourceTurnId,
                    result: {type: "completed", text},
                };
                await this.connection.notify(LODY_EXTENSION_METHODS.sessionPromptSuggestion, update);
                return;
            }
            await new ACPSessionConnection(this.connection, sessionState.sessionId).update({
                sessionUpdate: "session_info_update",
                _meta: promptSuggestionsMeta(text),
            });
        });
    }

    private async publishThreadHistoryTitle(
        session: ACPSessionConnection,
        sessionState: HistoryProjectionState,
        thread: Thread,
        firstItems: ThreadItem[],
    ): Promise<void> {
        const explicitTitle = normalizeSessionTitle(thread.name);
        if (explicitTitle) {
            sessionState.sessionTitle = explicitTitle;
            sessionState.sessionTitleSource = "explicit";
            await publishLodySessionMetadata(session, {titleSource: "explicit"}, {title: explicitTitle});
            return;
        }

        const historyTitle = this.findFirstUserMessageTitle(firstItems)
            ?? normalizeSessionTitle(thread.preview);
        await this.publishFallbackSessionTitle(sessionState, historyTitle, session);
    }

    private findFirstUserMessageTitle(items: ThreadItem[]): string | null {
        for (const item of items) {
            if (item.type !== "userMessage") continue;
            const title = normalizeSessionTitle(item.content
                .filter((input): input is Extract<UserInput, {type: "text"}> => input.type === "text")
                .map(input => input.text)
                .join(" "));
            if (title) return title;
        }
        return null;
    }

    private async publishFallbackSessionTitle(
        sessionState: HistoryProjectionState,
        title: string | null,
        session?: ACPSessionConnection,
    ): Promise<void> {
        if (sessionState.sessionTitleSource !== "unset" || !title) return;
        sessionState.sessionTitle = title;
        sessionState.sessionTitleSource = "fallback";
        session ??= new ACPSessionConnection(this.connection, sessionState.sessionId);
        await publishLodySessionMetadata(session, {titleSource: "fallback"}, {title});
    }

    private async publishAgentFileChangeReport(
        sessionState: SessionState,
        turnId: string | null,
        request: AgentFileChangeReportRequest,
        unavailableReason: AgentFileChangeReportUnavailableReason,
        turnDiff: string,
        workspace: AgentFileChangeWorkspace,
    ): Promise<void> {
        let report: AgentFileChangeReport;
        try {
            report = turnId === null
                ? createUnavailableAgentFileChangeReport(request.requestId, unavailableReason)
                : createReportedAgentFileChangeReport(request.requestId, turnDiff, workspace);
        } catch (error) {
            logger.error(
                error instanceof AgentFileChangeReportError
                    ? "Agent file-change report unavailable"
                    : "Agent file-change report failed unexpectedly",
                error,
            );
            report = createUnavailableAgentFileChangeReport(
                request.requestId,
                error instanceof AgentFileChangeReportError ? error.reason : "providerError",
            );
        }
        try {
            const session = new ACPSessionConnection(this.connection, sessionState.sessionId);
            await publishAirSessionMetadata(session, AIR_AGENT_FILE_CHANGE_REPORT_KEY, report);
        } catch (error) {
            logger.error("Failed to publish agent file-change report", error);
        }
    }

    private async publishTitleForUserMessage(sessionState: SessionState, prompt: acp.ContentBlock[]): Promise<void> {
        if (isAsyncQuestionReplyPrompt(prompt)) return;
        // Codex includes embedded resources in its userMessage text. Use the client's own text for the title.
        const text = prompt
            .filter(block => block.type === "text")
            .map(block => block.text)
            .join(" ").trim();
        await this.publishFallbackSessionTitle(sessionState, normalizeSessionTitle(text));
    }

    private async *rememberHistoryTurns(pages: AsyncIterable<ThreadItemEntry[]>): AsyncGenerator<ThreadItemEntry[]> {
        for await (const page of pages) {
            for (const entry of page) this.historyTurnIds.set(entry.item, entry.turnId);
            yield page;
        }
    }

    /** Whether the client is AIR on v1 and declared `sessionRewind`: only it knows `_session/rewind`. */
    private supportsSessionRewind(): boolean {
        return this.protocolVersion === 1 && clientSupportsAirCapability(this.clientCapabilities, AIR_SESSION_REWIND_KEY);
    }

    /** The cursor as the client gets it: with `rewind` where `_session/rewind` can act. */
    private cursorForClient(cursor: CursorUpdate, sessionState: Pick<HistoryReplayState, "rewindable">): CursorUpdate {
        return sessionState.rewindable && this.supportsSessionRewind() ? withRewindCapability(cursor) : cursor;
    }

    /** A cursor is only for a client that can take it. A failure to send it must not fail the prompt. */
    private async publishCursor(session: ACPSessionConnection, cursor: CursorUpdate): Promise<void> {
        if (!clientSupportsCursors(this.clientCapabilities)) return;
        try {
            await session.update(cursor);
        } catch (error) {
            logger.error("Failed to send a session cursor", error);
        }
    }

    /**
     * Announces the cursor at the end of the session, which `session/fork` takes to keep all of it: after the
     * newest turn that ended, placed after the last entity that the client holds. `send` sends it, as a
     * replay does where the cursor ends one.
     *
     * None while the client got no entity since the end cursor before it. A turn without output that the
     * client holds has nothing to place its end after, and the same turn gets one cursor.
     */
    private async publishEndCursor(
        sessionState: HistoryReplayState,
        send: (cursor: CursorUpdate) => Promise<void> =
            cursor => this.publishCursor(new ACPSessionConnection(this.connection, sessionState.sessionId), cursor),
    ): Promise<void> {
        const entities = (sessionState.delivery ?? this.clientDelivery).entities;
        // `sending` stores a new object for each entity update, so the same object means no entity since.
        const last = entities.last(sessionState.sessionId);
        const anchor = entities.after(sessionState.sessionId);
        if (sessionState.lastEndedTurnId === null || last === undefined || anchor === null) return;
        if (last === sessionState.endCursorEntity || !clientSupportsCursors(this.clientCapabilities)) return;
        sessionState.endCursorEntity = last;
        const cursor = endCursorUpdate(sessionState.lastEndedTurnId, anchor);
        entities.recordCursor(sessionState.sessionId, cursor.cursorId, last);
        await send(cursor);
    }

    /** Replays `item`, then the cursor before its turn if `item` is the first user message of the turn. */
    private async replayHistoryItem(
        item: ThreadItem,
        sessionState: HistoryReplayState,
        session: ACPSessionConnection,
        replayedEntities: ReplayedEntities,
        cursors: ReplayCursors,
    ): Promise<void> {
        const entities = (sessionState.delivery ?? this.clientDelivery).entities;
        const before = entities.last(session.sessionId);
        const updates = await this.createHistoryUpdates(item, sessionState, undefined, session.sessionId === sessionState.sessionId);
        for (const update of updates) {
            await session.replayUpdate(update, replayedEntities);
        }
        const cursor = cursors.cursorAfter(item, updates);
        if (cursor !== null && clientSupportsCursors(this.clientCapabilities)) {
            entities.recordCursor(session.sessionId, cursor.cursorId, before);
            await session.replayUpdate(this.cursorForClient(cursor, sessionState), replayedEntities);
        }
    }

    private async createHistoryUpdates(
        item: ThreadItem,
        sessionState: Pick<HistoryReplayState, "clientCapabilities" | "cwd"> & Partial<Pick<HistoryReplayState, "sessionId" | "mcpApps" | "subagents">>,
        turnId: string | undefined = this.historyTurnIds.get(item),
        allowMcpApps = true,
    ): Promise<UpdateSessionEvent[]> {
        const renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        switch (item.type) {
            case "userMessage":
                return this.replayedUserMessageUpdates(item, sessionState.clientCapabilities);
            case "hookPrompt":
            case "functionCallOutput":
            case "sleep":
                return [];
            case "subAgentActivity":
                return [renderer.render(SubagentActivityReporter.activity(item, "completed", "start"))];
            case "agentMessage": {
                const text = renderAgentMessageText(item.text, sessionState.cwd);
                // A message that was only a heartbeat block has nothing to show.
                if (text.length === 0) return [];
                const meta = createMessagePhaseMeta(item.phase, sessionState.clientCapabilities.airClient);
                const fullMeta = turnId
                    ? {...meta, ...createCodexAgentMessageMeta(item.phase, turnId)}
                    : meta;
                return [{
                    sessionUpdate: "agent_message_chunk",
                    messageId: item.id,
                    content: { type: "text", text },
                    ...(fullMeta ? { _meta: fullMeta } : {}),
                }];
            }
            case "reasoning":
                return this.createReasoningUpdates(item);
            case "fileChange":
                return [renderer.render(FileChangeReporter.started(item, renderer.capabilities.diffPatchFormat))];
            case "commandExecution":
                return CommandReporter.history(item).map(facts => renderer.render(facts));
            case "mcpToolCall": {
                const mcpApp = allowMcpApps && sessionState.clientCapabilities.mcpApps
                    ? (sessionState.mcpApps && sessionState.sessionId
                        ? sessionState.mcpApps.track(sessionState.sessionId, item)
                        : readMcpAppMeta(item))
                    : null;
                return [renderer.render(McpToolReporter.started(item, mcpApp))];
            }
            case "dynamicToolCall":
                return [renderer.render(DynamicToolReporter.started(item))];
            case "collabAgentToolCall":
                return [renderer.render(sessionState.subagents
                    ? sessionState.subagents.legacyCollaborationStarted(item)
                    : CollabAgentReporter.started(item))];
            case "webSearch":
                return [renderer.render(WebSearchReporter.history(item))];
            case "imageView":
                return [renderer.render(ImageViewReporter.viewed(item))];
            case "imageGeneration":
                return [renderer.render(ImageGenerationReporter.whole(item))];
            case "enteredReviewMode":
                return [this.createReviewModeUpdate(item.id, `Entered review mode: ${item.review}`)];
            case "exitedReviewMode": {
                const status = item.review.trim() ? `Exited review mode: ${item.review}` : "Exited review mode.";
                return [this.createReviewModeUpdate(item.id, status)];
            }
            case "contextCompaction":
                return [clientSupportsCompaction(this.clientCapabilities)
                    ? createCompactionUpdate(item.id, "completed")
                    : renderer.render(CompactionReporter.history(item))];
            case "plan":
                return item.text.length > 0 ? [this.createPlanHistoryUpdate(item)] : [];
        }
    }

    private replayedUserMessageUpdates(
        item: ThreadItem & {type: "userMessage"},
        capabilities: ClientCapabilities,
    ): UpdateSessionEvent[] {
        const answer = this.protocolVersion === 2 ? asyncQuestionReplyHistory(item) : null;
        return answer === null ? this.createUserMessageUpdates(item) : [new AcpToolCallRenderer(capabilities).render(answer)];
    }

    private createUserMessageUpdates(item: ThreadItem & { type: "userMessage" }): UpdateSessionEvent[] {
        if (item.clientId?.startsWith(PLAN_IMPLEMENTATION_MESSAGE_ID_PREFIX)) return [];
        // On v2, a message inserted via `session/prompt` is replayed under the id the client
        // provided then (`clientId`), so it round-trips as the same message on reconnect; v1 has
        // no such client-minted id and keeps using Codex's own item id.
        const messageId = this.protocolVersion === 2 ? (item.clientId ?? item.id) : item.id;
        return this.userMessageContent(item).map(block => createUserMessageChunk(block, messageId));
    }

    private userMessageContent(item: ThreadItem & { type: "userMessage" }): acp.ContentBlock[] {
        const content: acp.ContentBlock[] = [];
        const contentBlocks = item.content.map(input => this.userInputToContentBlocks(input));
        const attachmentUris = new Set(contentBlocks.flatMap((blocks, index) =>
            item.content[index]?.type === "text"
                ? blocks.flatMap(block => block.type === "resource_link" ? [block.uri] : [])
                : []));
        for (const [index, input] of item.content.entries()) {
            const nativePath = input.type === "localImage" || input.type === "localAudio" || input.type === "mention"
                ? input.path
                : (input.type === "image" || input.type === "audio") && "url" in input ? input.url : null;
            if (nativePath !== null && attachmentUris.has(attachmentFileUri(nativePath) ?? "")) continue;
            content.push(...contentBlocks[index]!);
        }
        return content;
    }

    private createReasoningUpdates(item: ThreadItem & { type: "reasoning" }): UpdateSessionEvent[] {
        const messageId = item.id;
        return sanitizeReasoningParts(item.summary, item.content)
            .map((text) => createAgentTextThoughtChunk(text, messageId));
    }

    private createReviewModeUpdate(id: string, status: string): UpdateSessionEvent {
        return {
            sessionUpdate: "agent_message_chunk",
            // v2 requires a replayed message to carry a stable id; use the persisted item id.
            // v1 clients concatenate these chunks, so separate the status from adjacent text.
            ...(this.protocolVersion === 2 ? {messageId: id} : {}),
            content: {
                type: "text",
                text: this.protocolVersion === 2 ? status : `${status}\n\n`,
            },
        };
    }

    private createPlanHistoryUpdate(
        item: ThreadItem & { type: "plan" }
    ): UpdateSessionEvent {
        if (this.capabilities.planUpdates) {
            return {
                sessionUpdate: "plan_update",
                plan: {
                    type: "markdown",
                    planId: item.id,
                    content: item.text,
                },
            };
        }
        return createAgentTextMessageChunk(
            item.text,
            item.id,
            createMessagePhaseMeta("final_answer", this.capabilities.airClient),
        );
    }

    private userInputToContentBlocks(input: UserInput): acp.ContentBlock[] {
        switch (input.type) {
            case "text": {
                const asyncQuestionReply = renderAsyncQuestionReply(input.text);
                if (asyncQuestionReply !== null) return [{type: "text", text: asyncQuestionReply}];
                return desktopAttachmentHistory(input.text)
                    ?? (input.text.length > 0 ? [{ type: "text", text: input.text }] : []);
            }
            case "image":
            case "audio":
                return [{
                    type: "text",
                    text: "url" in input
                        ? this.formatUriAsLink(input.type, input.url)
                        : `${input.type}:${input.fileId}`,
                }];
            case "localImage":
            case "localAudio":
            case "mention": {
                const uri = attachmentFileUri(input.path);
                const fileName = input.path.split(/[\\/]/).pop() || input.type;
                const name = input.type === "mention" && input.name.trim().length > 0 ? input.name : fileName;
                return uri !== null
                    ? [{type: "resource_link", name, uri}]
                    : [{type: "text", text: this.formatUriAsLink(name, input.path)}];
            }
            case "skill":
                return [{ type: "text", text: `skill:${input.name} (${input.path})` }];
        }
    }

    private formatUriAsLink(name: string | null, uri: string): string {
        if (name && name.length > 0) {
            return `[@${name}](${uri})`;
        }
        if (uri.startsWith("file://")) {
            const path = uri.replace("file://", "");
            const fileName = path.split("/").pop() ?? path;
            return `[@${fileName}](${uri})`;
        }
        return uri;
    }

    getSessionState(sessionId: string): SessionState {
        const sessionState = this.sessions.get(sessionId);
        if (!sessionState) {
            throw new RequestError(-32002, `Session ${sessionId} not found`, {sessionId});
        }
        return sessionState;
    }

    private permissionLifecycleContext(sessionState: SessionState): PermissionLifecycleContext {
        const existing = this.permissionLifecycleContexts.get(sessionState);
        if (existing) return existing;
        const context = new PermissionLifecycleContext(sessionState);
        this.permissionLifecycleContexts.set(sessionState, context);
        return context;
    }

    private resolveSessionMcpServers(
        mcpServers: Array<AcpMcpServer>,
        recoverFromStartup: boolean,
    ): Array<string> {
        // Explicit MCP servers from the request are the primary source of truth for the session.
        const requestedServerNames = getRequestedMcpServerNames(mcpServers);
        if (requestedServerNames.length > 0) {
            return requestedServerNames;
        }
        // Fresh sessions without MCP config should not inherit any session MCP state.
        if (!recoverFromStartup) {
            return [];
        }
        // Without a thread-scoped startup completion event, loadSession/resumeSession can no longer
        // recover omitted session MCP server names. Treat the session set as unknown unless ACP
        // explicitly provided mcpServers in the request.
        logger.log("Skipping MCP server recovery for load/resume without explicit mcpServers");
        return [];
    }

    private trackActivePrompt(sessionId: string, inputKind: PromptKind): ActivePrompt {
        const [completion, resolveCompletion] = createDeferred<void>();
        const [closeSignal, resolveCloseSignal] = createDeferred<null>();
        const [cancelSignal, resolveCancelSignal] = createDeferred<null>();
        const [clientCancelSignal, resolveClientCancelSignal] = createDeferred<null>();
        const abortController = new AbortController();
        const interactionAbortController = new AbortController();

        const activePrompt: ActivePrompt = {
            inputKind,
            completion,
            closeSignal,
            cancelSignal,
            signal: abortController.signal,
            interactionSignal: interactionAbortController.signal,
            cancelRequested: false,
            abortInteractions: () => interactionAbortController.abort(),
            currentTurn: null,
            hasCompletedTurn: false,
            nativeCommandInFlight: false,
            requestCancel: () => {
                interactionAbortController.abort();
                abortController.abort();
                resolveCancelSignal(null);
            },
            requestClose: () => {
                activePrompt.requestCancel();
                resolveCloseSignal(null);
            },
            complete: () => {
                if (this.activePrompts.get(sessionId) === activePrompt) {
                    this.activePrompts.delete(sessionId);
                }
                this.clearPendingSteers(sessionId, activePrompt);
                resolveCompletion();
            },
            clientCancelSignal,
            requestClientCancel: () => {
                activePrompt.cancelRequested = true;
                resolveClientCancelSignal(null);
                // Codex turns wait for turn/interrupt. Local commands end on the prompt signal.
                if (inputKind.kind === "localCommand") activePrompt.requestCancel();
                else interactionAbortController.abort();
            },
        };

        this.activePrompts.set(sessionId, activePrompt);
        return activePrompt;
    }

    private setActivePromptTurn(activePrompt: ActivePrompt, turn: { threadId: string, turnId: string }): void {
        activePrompt.hasCompletedTurn = false;
        activePrompt.currentTurn = turn;
    }

    private clearPendingSteers(sessionId: string, activePrompt: ActivePrompt): void {
        const pending = this.pendingSteers.get(sessionId);
        if (!pending) return;
        for (const [steerId, steer] of pending) {
            if (steer.activePrompt === activePrompt && !steer.requestPending) pending.delete(steerId);
        }
        if (pending.size === 0) this.pendingSteers.delete(sessionId);
    }

    private async handleSteerAppliedNotification(
        sessionId: string,
        event: ServerNotification,
        activePrompt: ActivePrompt,
    ): Promise<void> {
        if (event.method !== "item/completed" || event.params.item.type !== "userMessage") return;
        const steerId = event.params.item.clientId;
        if (!steerId) return;
        const pending = this.pendingSteers.get(sessionId);
        if (!pending) return;
        const steer = pending.get(steerId);
        if (!steer || steer.activePrompt !== activePrompt
            || steer.threadId !== event.params.threadId || steer.turnId !== event.params.turnId) return;
        await this.acknowledgeSteer(sessionId, steerId, steer);
    }

    private removePendingSteer(sessionId: string, steerId: string, steer: PendingSteer): void {
        const pending = this.pendingSteers.get(sessionId);
        if (pending?.get(steerId) !== steer) return;
        pending.delete(steerId);
        if (pending.size === 0) this.pendingSteers.delete(sessionId);
    }

    private async acknowledgeSteer(sessionId: string, steerId: string, steer: PendingSteer): Promise<void> {
        if (steer.acknowledgement === null) {
            steer.acknowledgement = Promise.resolve().then(async () => {
                await this.connection.notify(CODEX_STEER_APPLIED_METHOD, {sessionId, steerId});
                await this.emitLiveSteerUserMessage(sessionId, steerId, steer.prompt);
            });
            this.removePendingSteer(sessionId, steerId, steer);
            steer.resolveApplied();
        }
        await steer.acknowledgement;
    }

    private cancelBeforeTurnStarted(activePrompt: ActivePrompt): Promise<null> {
        return activePrompt.cancelSignal.then(() => {
            if (activePrompt.currentTurn === null && !activePrompt.nativeCommandInFlight) {
                return null;
            }
            return new Promise<null>(() => {});
        });
    }

    private observePromptRequestCancellation(
        signal: AbortSignal | undefined,
        sessionState: SessionState,
        activePrompt: ActivePrompt,
    ): () => void {
        if (!signal) {
            return () => {};
        }

        const onAbort = () => {
            if (this.activePrompts.get(sessionState.sessionId) !== activePrompt) {
                return;
            }
            logger.log("Prompt request cancelled", {sessionId: sessionState.sessionId});
            activePrompt.requestCancel();
            const turn = activePrompt.currentTurn;
            if (!turn) {
                return;
            }
            void this.requestTurnInterrupt(sessionState, turn.threadId, turn.turnId, "Cancel");
        };

        if (signal.aborted) {
            onAbort();
            return () => {};
        }

        signal.addEventListener("abort", onAbort, {once: true});
        return () => signal.removeEventListener("abort", onAbort);
    }

    private createPendingTurnStart(): PendingTurnStart {
        let resolve: (turnId: string | null) => void = () => {};
        const promise = new Promise<string | null>((innerResolve) => {
            resolve = innerResolve;
        });
        return {promise, resolve};
    }

    /**
     * Takes this session's place in the shared per-session turn-start FIFO. Every codex-acp turn
     * starter (v1 or v2 `session/prompt`) calls this synchronously, before its first `await`,
     * so no two starters can ever
     * decide to start a turn based on the same "is something running" snapshot: whichever calls
     * this first is queued ahead. `wait` resolves once the previous reservation on this session
     * releases; the caller must call `release()` exactly once it is safe for the next queued
     * starter to become visibly active (which may be later than when this starter's own request
     * is answered).
     */
    private acquireTurnStartReservation(sessionId: string): TurnStartReservation {
        const previousSlot = this.turnStartQueueTail.get(sessionId);
        const needsWait = previousSlot !== undefined && !previousSlot.settled;
        const wait = needsWait ? previousSlot!.promise : Promise.resolve();
        const slot: {promise: Promise<void>; settled: boolean} = {promise: Promise.resolve(), settled: false};
        let release: () => void = () => {};
        slot.promise = new Promise<void>((resolve) => {
            release = () => {
                slot.settled = true;
                resolve();
            };
        });
        this.turnStartQueueTail.set(sessionId, slot);
        return {wait, needsWait, release};
    }

    /**
     * Registers a callback that aborts a v2 `session/prompt` still queued behind a running turn.
     * Returns an unregister function the caller must invoke once it stops waiting (whether it was
     * cancelled or reached the front of the queue on its own).
     */
    private registerQueuedV2PromptCanceller(sessionId: string, canceller: () => void): () => void {
        let cancellers = this.queuedV2PromptCancellers.get(sessionId);
        if (!cancellers) {
            cancellers = new Set();
            this.queuedV2PromptCancellers.set(sessionId, cancellers);
        }
        cancellers.add(canceller);
        return () => cancellers!.delete(canceller);
    }

    /** Aborts every v2 `session/prompt` currently queued (not yet inserted) for a session. */
    private cancelQueuedV2Prompts(sessionId: string): void {
        const cancellers = this.queuedV2PromptCancellers.get(sessionId);
        if (!cancellers) {
            return;
        }
        for (const canceller of cancellers) {
            canceller();
        }
        cancellers.clear();
    }

    private async interruptPromptTurn(
        sessionState: SessionState,
        turn: { threadId: string, turnId: string },
        requestName: "Cancel" | "Close",
    ): Promise<void> {
        const activePrompt = this.activePrompts.get(sessionState.sessionId);
        this.codexAcpClient.markTurnStale({
            threadId: turn.threadId,
            turnId: turn.turnId,
        });
        try {
            await this.interruptStandardChildren(sessionState);
            if (this.activePrompts.get(sessionState.sessionId) !== activePrompt) return;
            await this.requestTurnInterrupt(sessionState, turn.threadId, turn.turnId, requestName);
        } finally {
            this.codexAcpClient.resolveTurnInterrupted({
                threadId: turn.threadId,
                turnId: turn.turnId,
            });
        }
    }

    /**
     * Sends `turn/interrupt` and retries it against the registration race: right after a
     * turn (or review child turn) is started, Codex can briefly answer "no active turn to
     * interrupt", and once it registers a later turn under a different id, "expected active turn
     * id <completionTurnId> but found <Y>". Both are retried, with the id recomputed on every
     * attempt so a `turn/started` that arrives between retries is picked up.
     * Retries belong to that prompt, not to a newer prompt that starts while a reply is pending.
     */
    private async requestTurnInterrupt(
        sessionState: SessionState,
        threadId: string,
        completionTurnId: string,
        requestName: "Cancel" | "Close",
    ): Promise<boolean> {
        if (this.recovery !== null && !this.turnAppServerIsLive(threadId)) {
            // The turn died with its app-server. A restarted app-server has no such turn.
            logger.log(`${requestName} - turnInterrupt skipped: the app-server of the turn is gone`, {sessionId: threadId});
            return false;
        }
        const activePrompt = this.activePrompts.get(sessionState.sessionId);
        const ownsRegisteredTurn = activePrompt?.currentTurn?.threadId === threadId
            && activePrompt.currentTurn.turnId === completionTurnId;
        const stillOwnsPrompt = () => ownsRegisteredTurn && activePrompt !== undefined
            && this.activePrompts.get(sessionState.sessionId) === activePrompt;
        let turnId = ownsRegisteredTurn ? codexRunningTurnId(sessionState, completionTurnId) : completionTurnId;
        for (let attempt = 0; ; attempt++) {
            try {
                await this.runWithProcessCheck(() => this.codexAcpClient.turnInterrupt({
                    threadId,
                    turnId,
                }));
                logger.log(`${requestName} - turnInterrupt succeeded`, {
                    sessionId: threadId,
                    currentTurnId: turnId,
                });
                return true;
            } catch (err) {
                const mismatch = parseExpectedActiveTurnMismatch(err);
                const isMismatch = mismatch !== null
                    && mismatch.expected === turnId
                    && mismatch.found !== "";
                const retryable = stillOwnsPrompt()
                    && (isNoActiveTurnError(err) || isMismatch)
                    && attempt < NO_ACTIVE_TURN_RETRY_DELAYS_MS.length;
                if (!retryable) {
                    logger.error(`${requestName} - turnInterrupt failed`, err);
                    return false;
                }
                // The interrupt raced the turn's registration in Codex: the prompt
                // is still in flight, so the turn is about to become
                // interruptible. Dropping the interrupt here would let the turn run
                // to completion and answer `end_turn`, which ACP forbids after a
                // `session/cancel`.
                await new Promise(resolve => setTimeout(resolve, NO_ACTIVE_TURN_RETRY_DELAYS_MS[attempt]!));
                if (!stillOwnsPrompt()) return false;
                // Recompute after the wait: a `turn/started` may have landed in the meantime, and
                // `interruptTurnId` always wins once it is set. Otherwise fall back to the id Codex
                // just reported as active, or to the id we started with.
                turnId = isMismatch ? mismatch!.found : sessionState.interruptTurnId ?? completionTurnId;
                logger.log(`${requestName} - turn not interruptible yet, retrying`, {
                    sessionId: threadId,
                    currentTurnId: turnId,
                    attempt,
                });
            }
        }
    }

    private turnAppServerIsLive(threadId: string): boolean {
        if (this.recovery === null) return true;
        const sessionState = this.sessions.get(threadId);
        return sessionState === undefined ? this.recovery.isReady() : this.recovery.sessionIsLive(sessionState);
    }

    private interruptLateStartedTurn(sessionState: SessionState, turn: { threadId: string, turnId: string }, activePrompt: ActivePrompt): void {
        if (activePrompt.nativeCommandInFlight) {
            this.codexAcpClient.markTurnStale(turn);
            // Interrupt acknowledgement cannot settle a submitted native command.
            void this.requestTurnInterrupt(sessionState, turn.threadId, turn.turnId, "Cancel");
            return;
        }
        void this.interruptPromptTurn(sessionState, turn, "Close");
    }

    private promptShouldStop(sessionId: string, activePrompt: ActivePrompt): boolean {
        return activePrompt.signal.aborted || this.activePrompts.get(sessionId) !== activePrompt || this.sessionIsClosing(sessionId);
    }

    private async interruptSessionTurn(
        sessionState: SessionState,
        requestName: "Cancel" | "Close",
        resolveInterruptedTurn: boolean,
    ): Promise<void> {
        const activePrompt = this.activePrompts.get(sessionState.sessionId);
        // Capture the target before waiting for descendants. A later turn must not inherit this cancel.
        const {sessionId} = sessionState;
        const runtimeTurn = this.protocolVersion === 2 && !activePrompt ? sessionState.codexReportedRunningTurnId : null;
        if (runtimeTurn != null && requestName === "Cancel") {
            if (this.stoppingRuntimeTurns.get(sessionId)?.turnId === runtimeTurn) return;
            const slot = this.acquireTurnStartReservation(sessionId);
            this.stoppingRuntimeTurns.set(sessionId, {turnId: runtimeTurn, release: () => { void slot.wait.then(slot.release); }});
        }
        await this.interruptStandardChildren(sessionState, this.protocolVersion === 2 && requestName === "Close");
        if (this.activePrompts.get(sessionState.sessionId) !== activePrompt) return;
        const turn = runtimeTurn != null
            ? {threadId: sessionState.sessionId, turnId: runtimeTurn}
            : await this.getInterruptibleTurn(sessionState, requestName);
        if (!turn || this.activePrompts.get(sessionState.sessionId) !== activePrompt) {
            if (runtimeTurn != null) this.releaseRuntimeTurn(sessionId, runtimeTurn);
            return;
        }

        logger.log(`${requestName} session requested`, {
            sessionId: sessionState.sessionId,
            threadId: turn.threadId,
            currentTurnId: turn.turnId,
        });
        if (resolveInterruptedTurn) {
            this.codexAcpClient.markTurnStale(turn);
        }
        try {
            const accepted = await this.requestTurnInterrupt(sessionState, turn.threadId, turn.turnId, requestName);
            if (!accepted && runtimeTurn != null) this.releaseRuntimeTurn(sessionId, runtimeTurn);
        } finally {
            if (resolveInterruptedTurn) {
                this.codexAcpClient.resolveTurnInterrupted(turn);
            }
        }
    }

    private async getInterruptibleTurn(
        sessionState: SessionState,
        requestName: "Cancel" | "Close",
    ): Promise<{ threadId: string, turnId: string } | null> {
        // `activePrompt.currentTurn` is the authoritative handle: command turns
        // (e.g. /review) run on their own thread, so pairing the turn id with
        // `sessionState.sessionId` would produce a (threadId, turnId) pair codex
        // does not know and the interrupt would silently no-op.
        const currentTurn = this.activePrompts.get(sessionState.sessionId)?.currentTurn;
        if (currentTurn) {
            return currentTurn;
        }
        if (sessionState.currentTurnId) {
            return {threadId: sessionState.sessionId, turnId: sessionState.currentTurnId};
        }

        const pendingTurnStart = this.pendingTurnStarts.get(sessionState.sessionId);
        if (!pendingTurnStart) {
            logger.log(`${requestName} request rejected: no current turn`, {sessionId: sessionState.sessionId});
            return null;
        }

        if (requestName === "Close") {
            pendingTurnStart.resolve(null);
            return null;
        }

        const turnId = await pendingTurnStart.promise;
        if (!turnId) {
            logger.log(`${requestName} request rejected: no current turn`, {sessionId: sessionState.sessionId});
            return null;
        }
        // `onTurnStarted` populates `currentTurn` (with the real thread id)
        // before resolving the pending turn start.
        const startedTurn = this.activePrompts.get(sessionState.sessionId)?.currentTurn;
        return startedTurn ?? {threadId: sessionState.sessionId, turnId};
    }

    /** Offers ordinary input to the active turn; commands wait for their own execution slot. */
    private async steerOrWaitForV2Prompt(
        request: acp.PromptRequest,
        messageId: string,
        reservation: TurnStartReservation,
        canSteer: boolean,
        signal: AbortSignal,
    ): Promise<boolean> {
        throwIfRequestCancelled(signal);
        if (canSteer) {
            const result = await this.executeOrQueueSteeringRequest({
                ...request, steerId: messageId,
            }, {messageId, signal});
            if (result.outcome === "injected") return true;
        }
        await withRequestCancellation(reservation.wait, signal);
        return false;
    }

    /**
     * v2 `session/prompt`: answers `{messageId}` once the user message is inserted and lets the
     * turn run on in the background. A Codex prompt is inserted when Codex records its user
     * message; a locally handled command has no Codex turn, so it is inserted right away.
     */
    promptV2(params: acpV2.PromptRequest, signal?: AbortSignal): Promise<acpV2.PromptResponse> {
        try {
            const {sessionId, idempotencyKey} = params;
            this.assertInstructionsReady(sessionId);
            if (this.clientDelivery.sessionSetupReady(sessionId)) {
                throw new RequestError(-32002, `Session ${sessionId} is not active`, {sessionId});
            }
            const request = toV1PromptRequest(params);
            const sessionState = this.getSessionState(sessionId);
            if (this.sessionIsClosing(sessionId)) {
                throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
            }
            if (idempotencyKey == null) {
                return this.insertPromptV2(request, randomUUID(), signal);
            }
            const messageId = keyedPromptId(sessionId, idempotencyKey);
            const keys = this.v2PromptKeys.get(sessionId) ?? new AcpV2PromptKeys();
            this.v2PromptKeys.set(sessionId, keys);
            const findRetained = () => keys.hasRetainedMessage(messageId, () => sessionState.threadHasHistory
                ? this.runWithProcessCheck(() => this.codexAcpClient.readRetainedPromptIds(sessionId))
                : Promise.resolve(new Set<string>()));
            return keys.submit(messageId, signal, sharedSignal => this.insertPromptV2(request, messageId, sharedSignal, findRetained));
        } catch (error) {
            return Promise.reject(error);
        }
    }

    private async insertPromptV2(
        request: acp.PromptRequest,
        messageId: string,
        signal?: AbortSignal,
        findRetained?: () => Promise<boolean>,
    ): Promise<acpV2.PromptResponse> {
        throwIfRequestCancelled(signal);
        const {sessionId} = request;
        // A prompt overlapping a running one is queued behind it rather than rejected: take this
        // session's place in the shared turn-start FIFO now (before any await), then wait. Nothing
        // observable happens until it reaches the front, unless the ID already exists in history.
        const promptKind = this.availableCommands.classifyPrompt(request.prompt);
        const reservation = this.acquireTurnStartReservation(sessionId);
        if (reservation.needsWait || findRetained) {
            const drop = new AbortController();
            const waiting = signal ? AbortSignal.any([signal, drop.signal]) : drop.signal;
            const unregister = this.registerQueuedV2PromptCanceller(sessionId, () => drop.abort());
            try {
                if (findRetained && await withRequestCancellation(findRetained(), waiting)) {
                    // A retry doesn't wait for unrelated work, but its slot can't let a new prompt jump the queue.
                    void reservation.wait.then(() => reservation.release());
                    return {messageId};
                }
                if (reservation.needsWait && await this.steerOrWaitForV2Prompt(request, messageId, reservation, promptKind.kind === "prompt", waiting)) {
                    void reservation.wait.then(() => reservation.release());
                    return {messageId};
                }
                throwIfRequestCancelled(waiting);
            } catch (error) {
                void reservation.wait.then(() => reservation.release());
                if (waiting.aborted) {
                    throw RequestError.requestCancelled(undefined, `Session ${sessionId} was cancelled before the prompt was inserted`);
                }
                throw error;
            } finally {
                unregister();
            }
        }
        // For keyed prompts we only honor request cancellation while the submission is held.
        // Once dispatched, Codex can still insert the message (even if interrupted), so answer
        // all attempts from the actual insertion result rather than prematurely forgetting the key.
        const inFlightSignal = findRetained === undefined ? signal : undefined;
        const sessionState = this.getSessionState(sessionId);
        const session = new ACPSessionConnection(this.connection, sessionId);
        let failure: acpV2.Error | null = null;
        const generation = this.getSessionGeneration(sessionId);
        this.v2PromptsInFlight.add(sessionId);
        const sendState = async (state: acpV2.StateUpdate) => {
            if (this.getSessionGeneration(sessionId) !== generation) return;
            try {
                await session.updateState(state);
            } catch (error) {
                logger.error(`Failed to send the '${state.state}' state for session ${sessionId}`, error);
            }
        };
        const startWork = async () => {
            if (this.getSessionGeneration(sessionId) !== generation) return;
            try {
                await AcpV2Connection.of(this.connection)?.startForegroundWork(sessionId);
            } catch (error) {
                logger.error(`Failed to report foreground work for session ${sessionId}`, error);
            }
        };
        const sendIdle = async (response: acp.PromptResponse) => {
            if (this.getSessionGeneration(sessionId) !== generation) return;
            this.finishSteerLandings(sessionId, response.stopReason === "cancelled");
            if (failure !== null && response.stopReason !== "cancelled") {
                try {
                    await this.finishOutstandingToolCalls(sessionState);
                } catch (error) {
                    logger.error(`Failed to close tools for failed work in session ${sessionId}`, error);
                }
            }
            await sendState(toV2IdleState(response, failure));
        };
        return await new Promise<acpV2.PromptResponse>((resolve, reject) => {
            let running: Promise<void> | null = null;
            let inserted = false;
            let startedTurn: {threadId: string, turnId: string, adopted: boolean, cursor: boolean} | null = null;
            let requestCancelHandled = false;
            // Once dispatched, even an interrupted prompt can land. Only its insertion or
            // a definitive end without insertion settles the request. Never interrupt an adopted turn.
            const interruptPendingInsertion = () => {
                if (requestCancelHandled && !inserted && startedTurn !== null && !startedTurn.adopted) {
                    void this.requestTurnInterrupt(sessionState, startedTurn.threadId, startedTurn.turnId, "Cancel");
                }
            };
            const dropPendingRequest = () => {
                if (inserted || requestCancelHandled) {
                    return;
                }
                requestCancelHandled = true;
                interruptPendingInsertion();
            };
            if (inFlightSignal) {
                if (inFlightSignal.aborted) {
                    dropPendingRequest();
                } else {
                    inFlightSignal.addEventListener("abort", dropPendingRequest, {once: true});
                }
            }
            const onInserted = async () => {
                inserted = true;
                let messageSent = true;
                try {
                    for (const block of request.prompt) {
                        await session.update(createUserMessageChunk(block, messageId));
                    }
                } catch (error) {
                    messageSent = false;
                    logger.error(`Failed to send the user message for session ${sessionId}`, error);
                }
                // The cursor anchors before a message that the client does not hold.
                if (messageSent && startedTurn?.cursor) {
                    await this.publishCursor(session, beforeUserMessageCursorUpdate(startedTurn.turnId, messageId));
                }
                resolve({messageId});
                if (startedTurn?.adopted) {
                    return;
                }
                // Local commands have no runtime turn; insertion starts their foreground work.
                running ??= startWork();
                await running;
            };
            const run = async () => {
                if (promptKind.kind === "localCommand") {
                    await onInserted();
                }
                return await this.prompt(request, undefined, undefined, {
                    clientUserMessageId: messageId,
                    onInserted,
                    onTurnStarted: (turn) => {
                        startedTurn = turn;
                        interruptPendingInsertion();
                        // An accepted Codex turn can run hooks before inserting user input.
                        running = startWork();
                    },
                    onFailure: (error) => { failure ??= error; },
                }, reservation);
            };
            run().then(
                async (response) => {
                    this.v2PromptsInFlight.delete(sessionId);
                    if (!inserted) {
                        const notInsertedMessage = "The prompt ended before Codex recorded the user message";
                        // A `cancelled` v1 stop reason means the adopted turn was interrupted
                        // (e.g. by `session/cancel`) before this prompt's input landed: it was
                        // never inserted, so it is dropped with `-32800` like a queued prompt.
                        reject(requestCancelHandled || response.stopReason === "cancelled"
                            ? RequestError.requestCancelled(undefined, notInsertedMessage)
                            : failure !== null
                                ? new RequestError(failure.code, failure.message, failure.data)
                                : RequestError.internalError(undefined, notInsertedMessage));
                        // Codex dropped the steered input before the adopted turn ended: that
                        // turn's `running` still needs exactly one matching `idle`, and nothing
                        // else will send it now that this prompt is no longer in flight.
                        if (startedTurn !== null) {
                            if (running !== null) await running;
                            await sendIdle(response);
                        }
                        return;
                    }
                    if (running !== null) {
                        await running;
                    }
                    // The session takes the next prompt before `idle` goes out, so a client that
                    // prompts again as soon as it sees `idle` is not rejected as overlapping.
                    // What v1 would have answered with ends the v2 turn.
                    await sendIdle(response);
                },
                async (error: unknown) => {
                    failure ??= toV2Failure(error);
                    if (!inserted) {
                        this.v2PromptsInFlight.delete(sessionId);
                        reject(requestCancelHandled ? RequestError.requestCancelled() : new RequestError(failure.code, failure.message));
                        const runtimeLost = this.getExitCode() !== null
                            || this.recovery !== null && !this.recovery.isReady();
                        if (startedTurn !== null || runtimeLost) {
                            if (running !== null) await running;
                            await sendIdle(this.failedPromptResponse(sessionId));
                        }
                        return;
                    }
                    // Past insertion the request is answered; publish control-plane failure
                    // metadata and finish the turn with `idle`.
                    logger.error(`Prompt for session ${sessionId} failed after it was inserted`, error);
                    if (running !== null) {
                        await running;
                    }
                    if (!failureWasReported(error)) {
                        try {
                            await session.update({
                                sessionUpdate: "session_info_update",
                                _meta: {codex: {error: {message: sanitizeProviderErrorText(postInsertionFailureText(
                                    error,
                                    promptKind.kind === "localCommand" ? promptKind.name : undefined,
                                )), willRetry: false}}},
                            });
                        } catch (sendError) {
                            logger.error(`Failed to send the prompt failure for session ${sessionId}`, sendError);
                        }
                    }
                    this.v2PromptsInFlight.delete(sessionId);
                    await sendIdle(this.failedPromptResponse(sessionId));
                },
            ).finally(() => {
                inFlightSignal?.removeEventListener("abort", dropPendingRequest);
                reservation.release();
                if (!this.sessions.has(sessionId)) AcpV2Connection.of(this.connection)?.forgetForegroundState(sessionId);
            });
        });
    }

    async prompt(
        params: acp.PromptRequest,
        signal?: AbortSignal,
        onTurnStarted?: () => void,
        insertion?: UserMessageInsertion,
        reservation?: TurnStartReservation,
    ): Promise<acp.PromptResponse> {
        assertPromptContentSupported(params);
        this.assertInstructionsReady(params.sessionId);
        // Callers that need to gate additional checks (closing, canStart) atomically with the
        // turn-start slot acquire their own reservation and pass it in; otherwise this call is
        // the v1 entry point and takes the session's turn-start slot itself.
        if (reservation === undefined && (this.activePrompts.has(params.sessionId)
            || (!this.rewindingSessions.has(params.sessionId)
                && this.turnStartQueueTail.get(params.sessionId)?.settled === false))) {
            throw RequestError.invalidRequest("A Codex prompt is already active; use the advertised steer extension");
        }
        const ownsReservation = reservation === undefined;
        const activeReservation = reservation ?? this.acquireTurnStartReservation(params.sessionId);
        if (activeReservation.needsWait) {
            await activeReservation.wait;
        }
        try {
            return await this.promptAfterReservation(params, signal, onTurnStarted, insertion);
        } finally {
            // Before the response (or error), and before the `idle` of a v2 prompt: the client holds the end cursor when the prompt has ended.
            // Not while Codex runs the next turn: that turn may have sent the last entity, which then is no place for this end.
            const sessionState = this.sessions.get(params.sessionId);
            if (sessionState && sessionState.codexReportedRunningTurnId === null) {
                await this.publishEndCursor(sessionState).catch(() => {});
            }
            if (ownsReservation) {
                activeReservation.release();
            }
        }
    }

    private async promptAfterReservation(
        params: acp.PromptRequest,
        signal?: AbortSignal,
        onTurnStarted?: () => void,
        insertion?: UserMessageInsertion,
    ): Promise<acp.PromptResponse> {
        if (this.activePrompts.has(params.sessionId)) {
            throw RequestError.invalidRequest("A Codex prompt is already active; use the advertised steer extension");
        }

        if (this.providerUpdate !== null) {
            await this.waitForProviderUpdate();
        }
        if (this.activePrompts.has(params.sessionId)) {
            throw RequestError.invalidRequest(
                "A Codex prompt is already active; use the advertised steer extension",
            );
        }
        logger.log("Prompt received", {
            sessionId: params.sessionId,
            prompt: params.prompt,
        });
        const sessionState = this.getSessionState(params.sessionId);
        const clearing = sessionState.promptSuggestions?.clear();
        if (clearing) await clearing;
        const agentFileChangeReportRequest = clientSupportsAgentFileChangeReports(this.clientCapabilities)
            ? parseAgentFileChangeReportRequest(params._meta)
            : null;
        const goalPromptControl = parseGoalPromptControl(params._meta);
        const agentFileChangeWorkspace = agentFileChangeReportRequest === null
            ? null
            : captureAgentFileChangeWorkspace(sessionState.cwd, sessionState.additionalDirectories);
        let agentFileChangeReportTurnId: string | null = null;
        let agentFileChangeReportUnavailableReason: AgentFileChangeReportUnavailableReason = "providerError";
        let promptWasCancelled = false;
        let recoverableSessionFailure = sessionState.sessionFailure;
        // v1 does not report the client's own prompt, so its cursor lies after the entity before it. That
        // entity is taken now, before any output of this prompt.
        const liveCursorAnchor = this.clientDelivery.entities.after(params.sessionId);
        const liveCursorBefore = this.clientDelivery.entities.last(params.sessionId);
        sessionState.currentTurnId = null;
        sessionState.interruptTurnId = null;
        // A prompt that starts no model work, such as /status or a cancellation before the turn, used no tokens.
        sessionState.promptTokenUsage = null;
        const activePrompt = this.trackActivePrompt(params.sessionId, this.availableCommands.classifyPrompt(params.prompt));
        const goalLifecycle = new GoalPromptLifecycle(params.sessionId, sessionState.currentGoal?.status === "active");
        const cancelGoalLifecycle = () => goalLifecycle.cancel();
        activePrompt.signal.addEventListener("abort", cancelGoalLifecycle);
        let disposeGoalConnection = () => {};
        let pendingTurnStart: PendingTurnStart | null = null;
        const ensurePendingTurnStart = (): PendingTurnStart => {
            if (pendingTurnStart === null) {
                pendingTurnStart = this.createPendingTurnStart();
                this.pendingTurnStarts.set(params.sessionId, pendingTurnStart);
            }
            return pendingTurnStart;
        };
        const disposePromptRequestCancellation = this.observePromptRequestCancellation(signal, sessionState, activePrompt);
        let eventHandler: CodexEventHandler | null = null;
        const reportTurnFailure = (turn: Turn) => {
            const error = eventHandler?.getTurnFailure(turn);
            if (error) insertion?.onFailure?.(error);
        };
        let promptNotificationsActive = true;
        // The app-server of this prompt. A restart during the prompt must not mix clients, see AppServerRecovery.
        let promptClient = this.codexAcpClient;
        let promptCommands = this.availableCommands;
        let promptGeneration = this.recovery?.generation ?? 0;
        const appServerLost = new AbortController();
        let removeAppServerLossListener: () => void = () => {};
        const interactionConnection = this.recovery === null
            ? this.connection
            : lossAwareConnection(this.connection, appServerLost.signal);
        const subagentWaitSignal = this.recovery === null
            ? activePrompt.signal
            : AbortSignal.any([activePrompt.interactionSignal, appServerLost.signal]);
        let pendingInsertion = insertion;
        const clearRecoveredSessionFailure = async (handler: CodexEventHandler): Promise<void> => {
            await handler.completeSuccessfulTurn(sessionState.currentTurnId);
            const current = sessionState.sessionFailure;
            if (recoverableSessionFailure !== undefined
                && current !== undefined
                && current.id === recoverableSessionFailure.id
                && current.revision === recoverableSessionFailure.revision) {
                await handler.clearSessionFailure();
            }
        };
        const cancelledPromptResponse = (): acp.PromptResponse => {
            promptWasCancelled = true;
            agentFileChangeReportTurnId = null;
            agentFileChangeReportUnavailableReason = "cancelled";
            return this.cancelledPromptResponse(sessionState);
        };

        try {
            const sessionReady = this.recovery?.ensureSessionReady(sessionState);
            if (sessionReady) {
                // A resume of a large session can take long: a cancel or close during it ends the prompt.
                const readiness = sessionReady.then(() => true);
                readiness.catch(() => undefined);
                const ready = await Promise.race([
                    readiness,
                    activePrompt.closeSignal.then(() => false),
                    activePrompt.cancelSignal.then(() => false),
                    activePrompt.clientCancelSignal.then(() => false),
                ]);
                if (!ready) {
                    return cancelledPromptResponse();
                }
            }
            if (activePrompt.cancelRequested) {
                return cancelledPromptResponse();
            }
            if (this.recovery !== null) {
                promptClient = this.codexAcpClient;
                promptCommands = this.availableCommands;
                promptGeneration = this.recovery.generation;
                removeAppServerLossListener = this.recovery.onGenerationLost(promptGeneration, () => appServerLost.abort());
            }
            disposeGoalConnection = promptClient.onConnectionClosed(() => {
                goalLifecycle.fail(new Error("Codex connection closed during goal continuation"));
            });
            sessionState.turnUsage ??= new CodexTurnUsage(false,
                this.codexAcpClient.appServerClient.getThreadTokenUsage(params.sessionId)?.tokenUsage.total);
            sessionState.turnUsage.prepare(ModelId.fromString(sessionState.currentModelId).model);
            const promptEventHandler = new CodexEventHandler(
                this.connection,
                sessionState,
                clientSupportsTypedSessionFailures(this.clientCapabilities),
                this.sessionFailureIds,
                sessionState.subagents,
                agentFileChangeReportRequest !== null,
                clientSupportsCompaction(this.clientCapabilities),
                clientSupportsNotices(this.clientCapabilities),
                this.accountQuota,
            );
            eventHandler = promptEventHandler;
            const permissionLifecycle = this.permissionLifecycleContext(sessionState);
            const permissionContext = permissionLifecycle.beginPrompt();
            const toolCallRenderer = new AcpToolCallRenderer(this.capabilities);
            const approvalHandler = new CodexApprovalHandler(
                interactionConnection,
                permissionContext,
                activePrompt.interactionSignal,
                toolCallRenderer,
            );
            const elicitationHandler = new CodexElicitationHandler(
                interactionConnection,
                permissionContext,
                this.clientCapabilities,
                activePrompt.interactionSignal,
                toolCallRenderer,
            );
            const observeInteraction = async (event: ServerNotification): Promise<void> => {
                const threadId = (event.params as {threadId?: unknown}).threadId;
                if (sessionState.subagents instanceof StandardSubagentEventRouter
                    && typeof threadId === "string" && threadId !== sessionState.sessionId) return;
                permissionContext.handleNotification(event);
            };
            const resolvePendingInsertion = async (): Promise<void> => {
                if (pendingInsertion === undefined) {
                    return;
                }
                const {onInserted} = pendingInsertion;
                pendingInsertion = undefined;
                await onInserted();
            };
            const publishRecordedPromptTitle = async (turnId: string): Promise<void> => {
                // V1 has no client message id, and the item can arrive before the turn/start response.
                if (insertion === undefined && (await pendingTurnStart?.promise) !== turnId) return;
                await this.publishTitleForUserMessage(sessionState, params.prompt);
            };
            await promptClient.subscribeToSessionEvents(params.sessionId,
                async (event) => {
                    if (this.activePrompts.get(params.sessionId) === activePrompt) {
                        goalLifecycle.observe(event);
                        if (event.method === "turn/started" && event.params.threadId === params.sessionId) {
                            const turn = {threadId: params.sessionId, turnId: event.params.turn.id};
                            this.setActivePromptTurn(activePrompt, turn);
                            if (this.promptShouldStop(params.sessionId, activePrompt)) {
                                this.interruptLateStartedTurn(sessionState, turn, activePrompt);
                                return;
                            }
                            recoverableSessionFailure = sessionState.sessionFailure;
                            promptNotificationsActive = true;
                        }
                        if (event.method === "turn/completed" &&
                            event.params.threadId === params.sessionId &&
                            activePrompt.currentTurn?.threadId === event.params.threadId &&
                            activePrompt.currentTurn.turnId === event.params.turn.id) {
                            activePrompt.currentTurn = null;
                            activePrompt.hasCompletedTurn = true;
                        }
                    }
                    await this.handleSteerAppliedNotification(params.sessionId, event, activePrompt);
                    // Tracks turns this prompt doesn't own too (a `/goal` continuation after this
                    // prompt's own turn already went idle): the same subscription keeps receiving
                    // notifications for as long as no later prompt replaces it.
                    await this.trackCodexForegroundWork(sessionState, event);
                    await this.trackSteerLanding(sessionState, event);
                    this.handleSkillsChanged(sessionState, event);
                    if (isInsertedUserMessage(event, params.sessionId, insertion?.clientUserMessageId ?? null)) {
                        await resolvePendingInsertion();
                        if (event.method === "item/completed" && activePrompt.inputKind.kind === "prompt"
                            && this.activePrompts.get(params.sessionId) === activePrompt) {
                            void publishRecordedPromptTitle(event.params.turnId).catch(error => logger.error("Failed to publish session title", error));
                        }
                    }
                    await observeInteraction(event);
                    if (!promptNotificationsActive) {
                        await promptEventHandler.handleSessionScopedNotification(event);
                        this.asyncQuestionsFor(sessionState).handleNotification(event);
                        await this.trackCodexTurnCompletion(sessionState, event, promptEventHandler);
                        return;
                    }
                    const completesActiveTurn = event.method === "turn/completed"
                        && event.params.threadId === sessionState.sessionId
                        && activePrompt.currentTurn?.threadId === event.params.threadId
                        && activePrompt.currentTurn.turnId === event.params.turn.id;
                    await promptEventHandler.handleNotification(event);
                    // After the question text is shown.
                    this.asyncQuestionsFor(sessionState).handleNotification(event);
                    if (completesActiveTurn) {
                        // The prompt may remain open for plan approval after its turn has ended. Switch at
                        // the causal boundary so a queued late error cannot enter the completed turn's buffer.
                        promptNotificationsActive = false;
                    }
                    await this.trackCodexTurnCompletion(sessionState, event, promptEventHandler);
                },
                this.routeChildApprovals(approvalHandler),
                this.routeChildElicitations(elicitationHandler),
                this.subagentProtocol,
                observeInteraction,
                childThreadId => promptEventHandler.waitForNativeSubagentSession(childThreadId),
                (childId, itemId, request, turnId) => sessionState.subagents.withUserAction?.(childId, itemId, request, turnId) ?? request(),
                event => this.observeSubagentWorkEnd(params.sessionId, event));

            if (activePrompt.signal.aborted) {
                return cancelledPromptResponse();
            }

            const commandOptions: CommandHandleOptions = {
                signal: activePrompt.signal,
                onTurnStartPending: () => {
                    this.beginPromptTokenUsage(sessionState);
                    ensurePendingTurnStart();
                },
                onTurnStarted: (turnId, threadId) => {
                    const turn = {threadId, turnId};
                    if (threadId === params.sessionId) goalLifecycle.startTurn(turnId);
                    this.setActivePromptTurn(activePrompt, turn);
                    sessionState.hasTurn = true;
                    insertion?.onTurnStarted?.({...turn, adopted: false, cursor: false});
                    if (this.promptShouldStop(params.sessionId, activePrompt)) {
                        this.interruptLateStartedTurn(sessionState, turn, activePrompt);
                        return;
                    }
                    sessionState.currentTurnId = turnId;
                    pendingTurnStart?.resolve(turnId);
                    onTurnStarted?.();
                },
                onNativeCommandStarted: () => {
                    activePrompt.nativeCommandInFlight = true;
                },
                onNativeCommandFinished: () => {
                    activePrompt.nativeCommandInFlight = false;
                },
                ...(insertion === undefined ? {} : {
                    onCommandAccepted: () => {
                        void resolvePendingInsertion();
                    },
                }),
                setConfigOption: async (configId, value) => {
                    await this.applySessionConfigOption(sessionState, {
                        sessionId: sessionState.sessionId,
                        configId,
                        ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
                    });
                },
            };
            // A goal action carried by prompt metadata is the same operation as
            // its slash command, minus the command text in the transcript.
            const commandPromise = goalPromptControl === null
                ? this.availableCommands.tryHandleCommand(params.prompt, sessionState, commandOptions)
                : this.availableCommands.runGoalPromptControl(sessionState, goalPromptControl, commandOptions);
            void commandPromise.catch((err) => {
                if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                    logger.error(`Command for cancelled prompt ${params.sessionId} failed after prompt returned`, err);
                }
            });
            let commandResult = await Promise.race([
                commandPromise,
                activePrompt.closeSignal,
                this.cancelBeforeTurnStarted(activePrompt),
            ]);
            if (commandResult === null) {
                return cancelledPromptResponse();
            }
            if (commandResult.handled) {
                if (commandResult.turnCompleted && commandResult.waitForGoalContinuation !== false) {
                    await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                    const firstCommandTurn = commandResult.turnCompleted;
                    const completed = await this.runWithProcessCheck(() => Promise.race([
                        goalLifecycle.waitForCompletion(firstCommandTurn), activePrompt.closeSignal,
                    ]));
                    if (completed === null) return cancelledPromptResponse();
                    commandResult = {...commandResult, turnCompleted: completed};
                }
                promptNotificationsActive = false;
                logger.log("Prompt handled by a command");
                await promptClient.waitForSessionNotifications(params.sessionId);
                await eventHandler.flushPendingErrors();
                await eventHandler.flushPendingErrorsAsSessionScoped();
                if (commandResult.turnCompleted) {
                    await eventHandler.handleFailedTurn(commandResult.turnCompleted.turn);
                    if (insertion && activePrompt.cancelRequested && commandResult.turnCompleted.turn.status === "failed") {
                        return cancelledPromptResponse();
                    }
                    reportTurnFailure(commandResult.turnCompleted.turn);
                }
                if (commandResult.turnCompleted?.turn.status === "interrupted") {
                    return cancelledPromptResponse();
                }
                const error = eventHandler.getFailure();
                if (error) {
                    // noinspection ExceptionCaughtLocallyJS
                    throw error;
                }
                const terminalFailure = this.terminalFailurePromptResponse(
                    sessionState,
                    eventHandler,
                    commandResult.turnCompleted?.turn.id ?? sessionState.currentTurnId,
                );
                if (terminalFailure) {
                    return terminalFailure;
                }
                if (commandResult.turnCompleted?.turn.status === "completed") {
                    agentFileChangeReportTurnId = commandResult.turnCompleted.turn.id;
                } else if (commandResult.turnCompleted === undefined) {
                    agentFileChangeReportUnavailableReason = "notReported";
                }
                await clearRecoveredSessionFailure(eventHandler);
                if (activePrompt.inputKind.kind === "localCommand" && activePrompt.signal.aborted) {
                    return cancelledPromptResponse();
                }
                return {
                    stopReason: "end_turn",
                    usage: this.buildPromptUsage(sessionState),
                    _meta: this.buildQuotaMeta(sessionState),
                };
            }

            if (this.sessionIsClosing(params.sessionId)) {
                return cancelledPromptResponse();
            }

            const promptInput = commandResult.prompt ?? params.prompt;
            const modelId = ModelId.fromString(sessionState.currentModelId);
            const modelLacksReasoning = sessionState.supportedReasoningEfforts.length > 0
                && sessionState.supportedReasoningEfforts.every(e => e.reasoningEffort === "none");

            const disableSummary = sessionState.account?.type === "apiKey" || modelLacksReasoning;
            if (disableSummary) {
                logger.log("Disable reasoning.summary", {
                    sessionId: params.sessionId,
                    reason: sessionState.account?.type === "apiKey" ? "API key" : "model lacks reasoning"
                });
            }

            if (!sessionState.supportedInputModalities.includes("image") && params.prompt.some(b => b.type === "image")) {
                throw RequestError.invalidRequest("The current model does not support image input");
            }
            const agentMode = sessionState.agentMode;
            const serviceTier = resolveSpeedServiceTier(
                this.getSessionSpeedTier(sessionState),
                this.getSessionSupportedSpeedTiers(sessionState),
            );
            this.beginPromptTokenUsage(sessionState);
            ensurePendingTurnStart();
            goalLifecycle.prepareTurn();
            sessionState.turnUsage.prepare(modelId.model);
            // Snapshot right before dispatch (no await in between): if a turn is already
            // running here, it is unowned (this prompt hasn't started one yet) and already sent
            // its own `running`.
            const priorRunningTurnId = sessionState.codexReportedRunningTurnId;
            const sendPromptPromise = this.runOnAppServer(promptGeneration, promptClient,
                () => promptClient.sendPrompt(
                    {...params, prompt: promptInput},
                    agentMode,
                    modelId,
                    serviceTier,
                    disableSummary,
                    sessionState.cwd,
                    sessionState.additionalDirectories,
                    (turnId) => {
                        const turn = {threadId: params.sessionId, turnId};
                        // A turn the prompt joined as a steer starts nothing, so it has no cursor.
                        const adopted = turnId === priorRunningTurnId;
                        const cursor = sessionState.hasTurn && !adopted;
                        sessionState.hasTurn = true;
                        insertion?.onTurnStarted?.({...turn, adopted, cursor});
                        if (!goalLifecycle.startSubmittedTurn(turnId)) {
                            pendingTurnStart?.resolve(turnId);
                            onTurnStarted?.();
                            return;
                        }
                        this.setActivePromptTurn(activePrompt, turn);
                        if (this.promptShouldStop(params.sessionId, activePrompt)) {
                            this.interruptLateStartedTurn(sessionState, turn, activePrompt);
                            return;
                        }
                        sessionState.currentTurnId = turnId;
                        pendingTurnStart?.resolve(turnId);
                        // v2 reports its cursor when the user message is inserted.
                        if (cursor && liveCursorAnchor !== null && this.protocolVersion === 1) {
                            const cursorUpdate = forkCursorUpdate(turnId, liveCursorAnchor);
                            this.clientDelivery.entities.recordCursor(params.sessionId, cursorUpdate.cursorId, liveCursorBefore);
                            void this.publishCursor(
                                new ACPSessionConnection(this.connection, params.sessionId),
                                this.cursorForClient(cursorUpdate, sessionState),
                            );
                        }
                        onTurnStarted?.();
                    },
                    () => this.promptShouldStop(params.sessionId, activePrompt),
                    insertion?.clientUserMessageId,
                    activePrompt.interactionSignal,
                ));
            void sendPromptPromise.catch((err) => {
                if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                    logger.error(`Prompt for cancelled session ${params.sessionId} failed after prompt returned`, err);
                }
            });
            let turnCompleted = await Promise.race([
                sendPromptPromise,
                activePrompt.closeSignal,
                this.cancelBeforeTurnStarted(activePrompt),
            ]);

            if (turnCompleted === null) {
                return cancelledPromptResponse();
            }

            await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            const firstPromptTurn = turnCompleted;
            turnCompleted = await this.runWithProcessCheck(() => Promise.race([
                goalLifecycle.waitForCompletion(firstPromptTurn), activePrompt.closeSignal,
            ]));
            if (turnCompleted === null) return cancelledPromptResponse();
            await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            if (turnCompleted.turn.status === "completed") {
                await eventHandler.waitForNativeSubagents(subagentWaitSignal);
                if (activePrompt.signal.aborted) return cancelledPromptResponse();
                this.throwIfSubagentWaitLost(appServerLost.signal, sessionState, promptGeneration);
                await promptClient.waitForSessionNotifications(params.sessionId);
            }
            else {
                await eventHandler.finishOutstandingNativeSubagents(
                    turnCompleted.turn.status === "interrupted" ? "cancelled" : "failed",
                );
            }
            await eventHandler.flushPendingErrors();
            await eventHandler.handleFailedTurn(turnCompleted.turn);
            if (insertion && activePrompt.cancelRequested && turnCompleted.turn.status === "failed") {
                return cancelledPromptResponse();
            }
            reportTurnFailure(turnCompleted.turn);
            promptNotificationsActive = false;

            if (turnCompleted.turn.status === "interrupted") {
                await eventHandler.flushPendingPlanUpdates();
                return cancelledPromptResponse();
            }

            const error = eventHandler.getFailure();
            if (error) {
                // noinspection ExceptionCaughtLocallyJS
                throw error;
            }
            const terminalFailure = this.terminalFailurePromptResponse(
                sessionState,
                eventHandler,
                turnCompleted.turn.id,
            );
            if (terminalFailure) {
                return terminalFailure;
            }

            await eventHandler.flushPendingPlanUpdates();
            const completedPlan = eventHandler.takeCompletedPlan();
            if (
                completedPlan !== null
                && sessionState.collaborationMode === PLAN_COLLABORATION_MODE
                && !this.promptShouldStop(params.sessionId, activePrompt)
            ) {
                const approved = await this.requestPlanImplementationPermission(
                    sessionState,
                    completedPlan,
                    activePrompt.interactionSignal,
                    interactionConnection,
                );
                // `cancelRequested` catches plain `session/cancel`, which doesn't abort `signal`
                // (that would also change pre-turn prompt flow); without it this branch would
                // fall through to `end_turn` instead of `cancelled`.
                if (this.promptShouldStop(params.sessionId, activePrompt) || activePrompt.cancelRequested) {
                    return cancelledPromptResponse();
                }
                if (approved && !this.promptShouldStop(params.sessionId, activePrompt)) {
                    await this.applySessionConfigOption(sessionState, {
                        sessionId: sessionState.sessionId,
                        configId: LODY_PLAN_MODE_CONFIG_ID,
                        type: "boolean",
                        value: false,
                    });

                    const implementationRequest: acp.PromptRequest = {
                        sessionId: params.sessionId,
                        prompt: [{type: "text", text: "Implement the approved plan."}],
                    };
                    activePrompt.currentTurn = null;
                    sessionState.currentTurnId = null;
                    goalLifecycle.prepareTurn();
                    sessionState.turnUsage.prepare(modelId.model);
                    sessionState.interruptTurnId = null;
                    const implementationClientUserMessageId = `${PLAN_IMPLEMENTATION_MESSAGE_ID_PREFIX}${randomUUID()}`;
                    const implementationPromise = this.runOnAppServer(promptGeneration, promptClient,
                        () => promptClient.sendPrompt(
                            implementationRequest,
                            agentMode,
                            modelId,
                            serviceTier,
                            disableSummary,
                            sessionState.cwd,
                            sessionState.additionalDirectories,
                            (turnId) => {
                                const turn = {threadId: params.sessionId, turnId};
                                sessionState.hasTurn = true;
                                if (!goalLifecycle.startSubmittedTurn(turnId)) return;
                                this.setActivePromptTurn(activePrompt, turn);
                                if (this.promptShouldStop(params.sessionId, activePrompt)) {
                                    this.interruptLateStartedTurn(sessionState, turn, activePrompt);
                                    return;
                                }
                                sessionState.currentTurnId = turnId;
                                // Keep the approval-to-turn-start gap session-scoped. Once the new turn has
                                // an identity, snapshot any unchanged session failure as its recovery baseline.
                                recoverableSessionFailure = sessionState.sessionFailure;
                                promptNotificationsActive = true;
                            },
                            () => this.promptShouldStop(params.sessionId, activePrompt),
                            implementationClientUserMessageId,
                            activePrompt.interactionSignal,
                        ),
                    );
                    void implementationPromise.catch((err) => {
                        if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                            logger.error(`Implementation turn for cancelled prompt ${params.sessionId} failed after prompt returned`, err);
                        }
                    });
                    turnCompleted = await Promise.race([
                        implementationPromise,
                        activePrompt.closeSignal,
                        this.cancelBeforeTurnStarted(activePrompt),
                    ]);

                    if (turnCompleted === null) {
                        return cancelledPromptResponse();
                    }

                    await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                    const firstImplementationTurn = turnCompleted;
                    turnCompleted = await this.runWithProcessCheck(() => Promise.race([
                        goalLifecycle.waitForCompletion(firstImplementationTurn), activePrompt.closeSignal,
                    ]));
                    if (turnCompleted === null) return cancelledPromptResponse();
                    await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                    if (turnCompleted.turn.status === "completed") {
                        await eventHandler.waitForNativeSubagents(subagentWaitSignal);
                        if (activePrompt.signal.aborted) return cancelledPromptResponse();
                        this.throwIfSubagentWaitLost(appServerLost.signal, sessionState, promptGeneration);
                        await promptClient.waitForSessionNotifications(params.sessionId);
                    }
                    else {
                        await eventHandler.finishOutstandingNativeSubagents(
                            turnCompleted.turn.status === "interrupted" ? "cancelled" : "failed",
                        );
                    }
                    await eventHandler.flushPendingErrors();
                    await eventHandler.handleFailedTurn(turnCompleted.turn);
                    if (insertion && activePrompt.cancelRequested && turnCompleted.turn.status === "failed") {
                        return cancelledPromptResponse();
                    }
                    reportTurnFailure(turnCompleted.turn);
                    promptNotificationsActive = false;
                    if (turnCompleted.turn.status === "interrupted") {
                        await eventHandler.flushPendingPlanUpdates();
                        return cancelledPromptResponse();
                    }

                    const implementationError = eventHandler.getFailure();
                    if (implementationError) {
                        throw implementationError;
                    }
                    const implementationFailure = this.terminalFailurePromptResponse(
                        sessionState,
                        eventHandler,
                        turnCompleted.turn.id,
                    );
                    if (implementationFailure) {
                        return implementationFailure;
                    }
                }
            }
            if (turnCompleted.turn.status === "completed") {
                agentFileChangeReportTurnId = turnCompleted.turn.id;
            }

            await clearRecoveredSessionFailure(eventHandler);

            // A skill that appeared during the turn becomes a slash command after it, even when the
            // `skills/changed` notification of its file was missed. Never await: the prompt response does not
            // wait for the skill list.
            const turnSessionGeneration = this.getSessionGeneration(sessionState.sessionId);
            void this.availableCommands.publish(
                sessionState,
                () => this.sessionPublishIsCurrent(sessionState, turnSessionGeneration),
                true,
            );

            // A predicted follow-up comes after the answer and is skipped in plan mode.
            if (turnCompleted.turn.status === "completed" && sessionState.collaborationMode !== PLAN_COLLABORATION_MODE) {
                sessionState.promptSuggestions?.onTurnCompleted(sessionState.sessionId, turnCompleted.turn.id);
            }
            return {
                stopReason: "end_turn",
                usage: this.buildPromptUsage(sessionState),
                _meta: this.buildQuotaMeta(sessionState),
            };
        } catch (caught) {
            const err = this.accountQuota.requestFailure(this.recovery?.mapError(caught, promptClient) ?? caught, sessionState.currentModelId);
            logger.error(`Prompt for session ${params.sessionId} failed`, err);
            const lostAppServer = this.recovery !== null
                && err instanceof RequestError
                && err.code === CODEX_PROCESS_EXITED_ERROR_CODE;
            if (activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId) || insertion && activePrompt.cancelRequested) {
                if (lostAppServer) await this.finishPromptAfterAppServerLoss(sessionState, eventHandler, promptClient, "cancelled");
                return cancelledPromptResponse();
            }
            agentFileChangeReportTurnId = null;
            agentFileChangeReportUnavailableReason = "providerError";
            const isProcessExit = err instanceof RequestError
                && err.code === CODEX_PROCESS_EXITED_ERROR_CODE;
            if (lostAppServer) {
                // ACP: a prompt that the client cancelled answers `cancelled`, also when the app-server died meanwhile.
                if (activePrompt.cancelRequested) {
                    await this.finishPromptAfterAppServerLoss(sessionState, eventHandler, promptClient, "cancelled");
                    return cancelledPromptResponse();
                }
                await this.finishPromptAfterAppServerLoss(sessionState, eventHandler, promptClient, "failed");
                // A cancel that came while the cleanup published still wins (ACP: a cancelled prompt answers `cancelled`).
                if (activePrompt.cancelRequested || activePrompt.signal.aborted) {
                    return cancelledPromptResponse();
                }
            }
            insertion?.onFailure?.(toV2Failure(err));
            const isUnexpectedFailure = !(err instanceof RequestError);
            if (eventHandler !== null
                && clientSupportsTypedSessionFailures(this.clientCapabilities)
                && (isProcessExit || isUnexpectedFailure)) {
                eventHandler.recordSyntheticTerminalFailure(
                    isProcessExit ? "transport_lost" : "internal_error",
                    sessionState.currentTurnId,
                    err,
                );
                const failureResponse = this.terminalFailurePromptResponse(
                    sessionState,
                    eventHandler,
                    sessionState.currentTurnId,
                    true,
                );
                if (failureResponse !== null) {
                    return failureResponse;
                }
            }
            throw err;
        } finally {
            // A cancelled v1 prompt must not leave Codex's idle goal scheduler
            // starting more foreground turns after the response is returned.
            if ((promptWasCancelled || activePrompt.signal.aborted) && sessionState.currentGoal?.status === "active") {
                try {
                    const goal = await this.runWithProcessCheck(() => this.codexAcpClient.setGoalStatus(params.sessionId, "paused"));
                    await this.publishGoalSnapshot(sessionState, toThreadGoalSnapshot(goal), false);
                } catch (error) {
                    logger.error("Failed to pause goal after prompt cancellation", error);
                }
            }
            // The app-server subscription is session-scoped and outlives this prompt. Flip routing before
            // awaiting disposal so queued late notifications cannot enter prompt-local buffers.
            promptNotificationsActive = false;
            try {
                await promptClient.waitForSessionNotifications(params.sessionId);
                await eventHandler?.finishOutstandingNativeSubagents(
                    promptWasCancelled || activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId)
                        ? "cancelled"
                        : "failed",
                );
            } catch (error) {
                logger.error("Failed to publish terminal compaction or subagent state during prompt cleanup", error);
            }
            if (agentFileChangeReportRequest !== null && agentFileChangeWorkspace !== null) {
                if (promptWasCancelled || activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId)) {
                    agentFileChangeReportTurnId = null;
                    agentFileChangeReportUnavailableReason = "cancelled";
                } else if (agentFileChangeReportTurnId !== null
                    && eventHandler?.isTurnDiffOversized(agentFileChangeReportTurnId)) {
                    agentFileChangeReportTurnId = null;
                    agentFileChangeReportUnavailableReason = "invalidOutput";
                }
                await this.publishAgentFileChangeReport(
                    sessionState,
                    agentFileChangeReportTurnId,
                    agentFileChangeReportRequest,
                    agentFileChangeReportUnavailableReason,
                    agentFileChangeReportTurnId === null || eventHandler === null
                        ? ""
                        : eventHandler.getTurnDiff(agentFileChangeReportTurnId),
                    agentFileChangeWorkspace,
                );
            }
            logger.log("Prompt completed", {sessionId: params.sessionId});
            await eventHandler?.dispose();
            disposeGoalConnection();
            goalLifecycle.fail(new Error("ACP prompt closed"));
            activePrompt.signal.removeEventListener("abort", cancelGoalLifecycle);
            disposePromptRequestCancellation();
            removeAppServerLossListener();
            sessionState.currentTurnId = null;
            sessionState.interruptTurnId = null;
            const registeredPendingTurnStart = this.pendingTurnStarts.get(params.sessionId);
            if (registeredPendingTurnStart !== undefined) {
                this.pendingTurnStarts.delete(params.sessionId);
                registeredPendingTurnStart.resolve(null);
            }
            activePrompt.complete();
        }
    }

    private async requestPlanImplementationPermission(
        sessionState: SessionState,
        plan: CompletedPlan,
        cancellationSignal: AbortSignal,
        connection: AcpClientConnection = this.connection,
    ): Promise<boolean> {
        const renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        try {
            const response = await connection.request(
                acp.methods.client.session.requestPermission,
                PlanReviewReporter.permissionRequest(sessionState.sessionId, plan, renderer),
                {cancellationSignal},
            );
            const approved = PlanReviewReporter.approved(response);
            await this.connection.notify(acp.methods.client.session.update, {
                sessionId: sessionState.sessionId,
                update: renderer.render(PlanReviewReporter.decided(plan, approved)),
            });
            return approved;
        } catch (error) {
            // The app-server died while the dialog was open: the prompt fails with its exit, see LossAwareConnection.
            if (error instanceof AppServerConnectionLostError) throw error;
            logger.error("Error requesting plan implementation permission", error);
            return false;
        }
    }

    /**
     * The wait for native subagents ended because the app-server died while some still ran: the prompt fails with the
     * exit. A turn that completed before the app-server died, with no subagent left, still ends normally.
     */
    private throwIfSubagentWaitLost(lost: AbortSignal, sessionState: SessionState, generation: number): void {
        if (this.recovery === null || !lost.aborted || !sessionState.subagents.hasOutstanding()) return;
        throw this.recovery.errorForGeneration(generation);
    }

    /** The async questions of a session, created on first use. */
    private asyncQuestionsFor(sessionState: SessionState): AsyncQuestionElicitations {
        const sessionId = sessionState.sessionId;
        let questions = this.asyncQuestions.get(sessionId);
        if (questions === undefined) {
            questions = new AsyncQuestionElicitations(sessionId, this.clientCapabilities, new AsyncQuestionClient(
                sessionId, this.connection, this.clientCapabilities, this,
            ));
            this.asyncQuestions.set(sessionId, questions);
        }
        return questions;
    }

    /**
     * Ends what a prompt showed as running when its app-server died: open tool calls of the session and of its native
     * subagent sessions, the subagent sessions themselves and compactions. Nothing will ever complete them.
     */
    private async finishPromptAfterAppServerLoss(
        sessionState: SessionState,
        eventHandler: CodexEventHandler | null,
        promptClient: CodexAcpClient,
        state: "failed" | "cancelled",
    ): Promise<void> {
        try {
            this.asyncQuestions.get(sessionState.sessionId)?.dispose();
            const sessionIds = new Set([sessionState.sessionId, ...sessionState.subagents.childSessionIds()]);
            await this.failUnfinishedToolCalls(sessionIds);
            // Ending the subagent sessions also ends the waits of queued notifications for them. The dead app-server
            // sends nothing more, so the queue then drains. A tool call or a subagent session that the queue still
            // starts is failed and ended in a second pass.
            await eventHandler?.finishOutstandingNativeSubagents(state);
            await promptClient.waitForSessionNotifications(sessionState.sessionId);
            for (const childSessionId of sessionState.subagents.childSessionIds()) sessionIds.add(childSessionId);
            await this.failUnfinishedToolCalls(sessionIds);
            await eventHandler?.finishOutstandingNativeSubagents(state);
        } catch (error) {
            logger.error("Failed to finish the tool calls of a prompt whose app-server died", error);
        }
    }

    private async failUnfinishedToolCalls(sessionIds: Iterable<string>): Promise<void> {
        for (const sessionId of sessionIds) {
            for (const toolCallId of this.clientDelivery.reports.unfinished(sessionId)) {
                await this.connection.notify(acp.methods.client.session.update, {
                    sessionId,
                    update: {sessionUpdate: "tool_call_update", toolCallId, status: "failed"},
                });
            }
        }
    }

    private cancelledPromptResponse(sessionState: SessionState): acp.PromptResponse {
        return {
            stopReason: "cancelled",
            usage: this.buildPromptUsage(sessionState),
            _meta: this.buildQuotaMeta(sessionState),
        };
    }

    /** The v1-shaped result of a prompt that failed after insertion, for its v2 `idle`. */
    private failedPromptResponse(sessionId: string): acp.PromptResponse {
        const sessionState = this.sessions.get(sessionId);
        if (sessionState === undefined) {
            return {stopReason: "end_turn"};
        }
        return {
            stopReason: "end_turn",
            usage: this.buildPromptUsage(sessionState),
            _meta: this.buildQuotaMeta(sessionState),
        };
    }

    private terminalFailurePromptResponse(
        sessionState: SessionState,
        eventHandler: CodexEventHandler,
        turnId: string | null,
        allowUnattributed = false,
    ): acp.PromptResponse | null {
        const failureMeta = eventHandler.getTerminalSessionFailureMeta(turnId, allowUnattributed);
        if (failureMeta === null) {
            return null;
        }
        return {
            stopReason: "end_turn",
            usage: this.buildPromptUsage(sessionState),
            _meta: {
                ...this.buildQuotaMeta(sessionState),
                ...failureMeta,
            },
        };
    }

    /** `_meta.quota`: the usage of the whole prompt, the same counts as {@link buildPromptUsage}. */
    private buildQuotaMeta(sessionState: SessionState): { quota: QuotaMeta } {
        const promptTokenUsage = sessionState.promptTokenUsage?.usage() ?? null;

        // Remove the "[reasoning-level]" suffix from currentModelId if present
        const modelName = sessionState.currentModelId.replace(/\[.*?]$/, '');

        // FIXME: currently all tokens are reported for the current model
        const modelUsage = (promptTokenUsage != null)
            ? [{ model: modelName, token_count: promptTokenUsage }]
            : [];

        return {
            quota: {
                token_count: promptTokenUsage,
                model_usage: modelUsage
            }
        };
    }

    private beginPromptTokenUsage(sessionState: SessionState): void {
        sessionState.lastTokenUsage = null;
        // A new thread starts at zero; the usage of a thread with history is unknown until Codex reports it.
        const startTotal = sessionState.totalTokenUsage
            ?? (sessionState.threadHasHistory ? null : ZERO_TOKEN_COUNT);
        sessionState.promptTokenUsage = new PromptTokenUsage(startTotal);
    }

    private buildPromptUsage(sessionState: SessionState): acp.Usage | null {
        const usage = sessionState.promptTokenUsage?.usage() ?? null;
        return usage === null ? null : toPromptUsage(usage);
    }

    /**
     * Runs an app-server operation and maps a failure because the app-server is gone to a clear error.
     * It never starts the app-server again: the entry points of user requests do that, see {@link ensureAppServer}.
     * `client` is the client that the operation uses, by default the installed one at the call.
     */
    private async runWithProcessCheck<T>(operation: () => Promise<T>, client = this.codexAcpClient): Promise<T> {
        try {
            return await operation();
        } catch (err) {
            if (this.recovery !== null) {
                throw this.recovery.mapError(err, client);
            }
            const exitCode = this.getExitCode();
            const requestErrorCode = CODEX_PROCESS_EXITED_ERROR_CODE;
            if (exitCode == 3221225781) {
                throw new RequestError(requestErrorCode, `VC++ redistributable should be installed`);
            }
            if (exitCode !== null) {
                await this.finishAllAsyncTasks("failed", "after the Codex process exited");
                const stderr = this.getRecentStderr().trim();
                const detail = stderr ? `:\n${stderr}` : "";
                throw new RequestError(requestErrorCode, `Codex process has exited with code ${exitCode}${detail}`);
            }
            throw err;
        }
    }

    private async finishAllAsyncTasks(state: "failed" | "stopped", reason: string): Promise<void> {
        for (const session of this.sessions.values()) {
            try {
                await session.asyncTasks.finishAll(state);
            } catch (error) {
                logger.error(`Failed to finish background terminal tasks ${reason}`, error);
            }
        }
    }

    async cancel(params: acp.CancelNotification): Promise<void> {
        const child = this.subagentAssociations.get(params.sessionId);
        if (child && this.usesStandardSubagents()) {
            const router = this.sessions.get(child.rootSessionId)?.subagents;
            if (router instanceof StandardSubagentEventRouter) {
                await router.cancelChild(params.sessionId, (threadId, turnId) =>
                    this.codexAcpClient.turnInterrupt({threadId, turnId}));
            }
            return;
        }
        if (this.isRestrictedChild(params.sessionId)) return;
        const sessionState = this.sessions.get(params.sessionId);
        if (!sessionState) {
            logger.log("Cancel request rejected: session not found", {sessionId: params.sessionId});
            return;
        }
        const activePrompt = this.activePrompts.get(params.sessionId);
        if (activePrompt?.nativeCommandInFlight) {
            activePrompt.requestClientCancel();
            activePrompt.requestCancel();
            // A submitted native command owns the prompt before its turn id arrives.
            // The turn-start callback interrupts it when the id becomes available.
            if (activePrompt.currentTurn === null) return;
        }
        // There may be no native turn in the gap before automatic continuation.
        // Abort the owning prompt without interrupting its already-completed turn.
        if (activePrompt?.hasCompletedTurn && activePrompt.currentTurn === null) {
            activePrompt.requestClientCancel();
            activePrompt.requestCancel();
            return;
        }
        if (activePrompt) {
            activePrompt.requestClientCancel();
            if (activePrompt.currentTurn) activePrompt.requestCancel();
        }

        // Drop every v2 prompt still queued (not yet inserted) before interrupting the running
        // turn, so their `-32800` responses do not wait on the interrupt completing. No-op on v1.
        this.cancelQueuedV2Prompts(params.sessionId);
        AcpV2Connection.of(this.connection)?.cancelForegroundActions(params.sessionId);
        // After turnInterrupt(), Codex will send turn/completed, which naturally completes awaitTurnCompleted().
        await this.interruptSessionTurn(sessionState, "Cancel", false);
    }
}

/** A buffered reviewer prompt candidate is shown once its turn has this many items. */
const REVIEWER_PROMPT_CANDIDATE_MAX_ITEMS = 100;

/**
 * The items of `pages` without the reviewer prompts of `/review` runs (user decision: v2 only, v1
 * keeps showing them). A `/review` run persists its reviewer prompt as the first item of its own
 * turn T, which Codex lists just before the review turn P (P's first item is `enteredReviewMode`).
 * T is never shown live, and there is no way to distinguish it from an ordinary preceding turn
 * except that T is minted *after* P: its UUIDv7 turn id sorts higher. Only a turn that can be T is
 * held back, until the first item of the next turn decides.
 */
async function* historyEntries(pages: AsyncIterable<ThreadItemEntry[]>, cursors: ReplayCursors, hideReviewerPrompts: boolean): AsyncGenerator<ThreadItemEntry[]> {
    let turnId: string | null = null;
    let candidate: {turnId: string; items: ThreadItemEntry[]} | null = null;
    for await (const page of pages) {
        const items: ThreadItemEntry[] = [];
        for (const entry of page) {
            const item = entry.item;
            cursors.observe(entry.turnId, item);
            const turnStarts = entry.turnId !== turnId;
            turnId = entry.turnId;
            if (candidate !== null && turnStarts) {
                const hidden = item.type === "enteredReviewMode"
                    && isUuidV7(candidate.turnId) && isUuidV7(entry.turnId) && candidate.turnId > entry.turnId;
                items.push(...(hidden ? candidate.items.slice(1) : candidate.items));
                candidate = null;
            }
            if (hideReviewerPrompts && turnStarts && item.type === "userMessage" && item.clientId === null) {
                candidate = {turnId: entry.turnId, items: [entry]};
                continue;
            }
            if (candidate === null) {
                items.push(entry);
                continue;
            }
            candidate.items.push(entry);
            // A turn with its own messages is not a reviewer prompt turn.
            if (item.type === "agentMessage" || item.type === "userMessage"
                || candidate.items.length >= REVIEWER_PROMPT_CANDIDATE_MAX_ITEMS) {
                items.push(...candidate.items);
                candidate = null;
            }
        }
        if (items.length > 0) yield items;
    }
    if (candidate !== null) yield candidate.items;
}

/** The items of the entry pages of `pages`. */
async function* itemsOfEntries(pages: AsyncIterable<ThreadItemEntry[]>): AsyncGenerator<ThreadItem[]> {
    for await (const page of pages) yield page.map(entry => entry.item);
}

async function* standardHistoryItems(pages: AsyncIterable<ThreadItemEntry[]>): AsyncGenerator<RecordedSubagentEntry[]> {
    for await (const page of pages) {
        yield page.map(({item, turnId}) => ({item, turnId, completed: !("status" in item) || item.status !== "inProgress"}));
    }
}

function supportsPartialHistory(item: ThreadItem): boolean {
    switch (item.type) {
        case "commandExecution":
        case "fileChange":
        case "mcpToolCall":
        case "dynamicToolCall":
            return true;
        default:
            return false;
    }
}

function isUuidV7(id: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** A close of the session stopped the read of its history during `session/load`. */
class SessionClosedDuringLoadError extends Error {
    constructor() {
        super("The session closed during the history load");
    }
}

/** The pages of `pages` while `isOpen` is true. A close of the session stops the read at the next page. */
async function* untilSessionClose<T>(pages: AsyncIterable<T[]>, isOpen: () => boolean): AsyncGenerator<T[]> {
    for await (const page of pages) {
        if (!isOpen()) throw new SessionClosedDuringLoadError();
        yield page;
    }
}

/** The page `first`, then the pages of `rest`. */
async function* pagesStartingWith<T>(first: T[], rest: AsyncIterator<T[]>): AsyncGenerator<T[]> {
    if (first.length > 0) yield first;
    for (let page = await rest.next(); !page.done; page = await rest.next()) {
        yield page.value;
    }
}

/** The pages of `pages`. Adds the id of each command item to `commandIds`. */
async function* withCommandIds(
    pages: AsyncIterable<ThreadItem[]>,
    commandIds: Set<string>,
): AsyncGenerator<ThreadItem[]> {
    for await (const items of pages) {
        for (const item of items) {
            if (item.type === "commandExecution") commandIds.add(item.id);
        }
        yield items;
    }
}

function mergeHistoryUpdates(
    responseItemFallbackUpdates: UpdateSessionEvent[],
    threadUpdates: UpdateSessionEvent[],
): UpdateSessionEvent[] {
    const merged: UpdateSessionEvent[] = [];
    const seen = new Set<string>();
    let fallbackIndex = 0;

    const pushUpdate = (update: UpdateSessionEvent) => {
        const key = historyUpdateKey(update);
        if (key && seen.has(key)) {
            return;
        }
        if (key) {
            seen.add(key);
        }
        merged.push(update);
    };

    const flushFallbackBeforeMatchingDuplicate = (targetUpdate: UpdateSessionEvent): void => {
        const targetKey = historyUpdateKey(targetUpdate);
        const targetContentKey = historyUpdateContentKey(targetUpdate);
        if (!targetKey && !targetContentKey) {
            return;
        }

        const matchIndex = responseItemFallbackUpdates.findIndex((update, index) => (
            index >= fallbackIndex
            && (
                (targetKey !== null && historyUpdateKey(update) === targetKey)
                || (targetContentKey !== null && historyUpdateContentKey(update) === targetContentKey)
            )
        ));
        if (matchIndex === -1) {
            return;
        }

        while (fallbackIndex < matchIndex) {
            pushUpdate(responseItemFallbackUpdates[fallbackIndex]!);
            fallbackIndex += 1;
        }
        fallbackIndex += 1;
    };

    for (const update of threadUpdates) {
        flushFallbackBeforeMatchingDuplicate(update);
        pushUpdate(update);
    }

    while (fallbackIndex < responseItemFallbackUpdates.length) {
        pushUpdate(responseItemFallbackUpdates[fallbackIndex]!);
        fallbackIndex += 1;
    }

    return merged;
}

function historyUpdateKey(update: UpdateSessionEvent): string | null {
    switch (update.sessionUpdate) {
        case "user_message_chunk":
        case "agent_message_chunk":
        case "agent_thought_chunk":
            return `${update.sessionUpdate}:${update.messageId ?? ""}:${JSON.stringify(update.content)}`;
        case "tool_call":
            return `tool_call:${update.toolCallId}:start`;
        case "tool_call_update":
            return `tool_call:${update.toolCallId}:update`;
        default:
            return null;
    }
}

function historyUpdateContentKey(update: UpdateSessionEvent): string | null {
    switch (update.sessionUpdate) {
        case "user_message_chunk":
        case "agent_message_chunk":
        case "agent_thought_chunk":
            return `${update.sessionUpdate}:${JSON.stringify(update.content)}`;
        default:
            return historyUpdateKey(update);
    }
}
