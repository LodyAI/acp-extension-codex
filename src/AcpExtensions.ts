import type {ACPSessionConnection} from "./ACPSessionConnection";
import type {SessionInfoFields} from "./AcpV2SessionInfo";
import {recordOrNull} from "./permissions/json";
import type {
    AvailableCommand,
    ClientContext,
    ContentBlock,
    LoadSessionResponse,
    NewSessionResponse,
    ResumeSessionResponse,
    SessionId,
} from "@agentclientprotocol/sdk/unstable";
import {
    LODY_EXTENSION_METHODS,
    type LodyExtensionCapabilities,
    type LodySteerRequest,
    type LodySteerResponse,
    type RateLimitsGetRequest,
    type RateLimitsGetResponse,
    type RateLimitsUpdate,
    type SessionUsageUpdate,
} from "acp-extension-core";
import {
    GOAL_CONTROL_METHOD,
    type GoalControlRequest,
} from "./GoalExtension";
import {
    ASYNC_TASK_STOP_METHOD,
    type AsyncTaskStopExtRequest,
} from "./async-tasks/AsyncTaskExtension";

import {SESSION_REWIND_METHOD, type SessionRewindRequest} from "./SessionRewind";
import {
    SESSION_READ_METHOD,
    SESSION_READ_META_KEY,
    SESSION_ALREADY_OPEN_REASON,
    sessionReadCapability,
    type SessionReadCapability,
    type SessionReadRequest,
    type SessionReadResponse,
} from "./SessionRead";

export {
    AUTH_STATUS_META_KEY,
    AUTH_STATUS_UPDATE_METHOD,
    authStatusCapability,
    sameAuthStatus,
    type AuthStatus,
    type AuthStatusCapability,
    type AuthStatusKind,
    type AuthStatusUpdateNotification,
} from "./AuthStatusMeta";

export {
    GOAL_CONTROL_ACTIONS,
    GOAL_CONTROL_METHOD,
    GOAL_EXTENSION_VERSION,
    parseGoalPromptControl,
    type GoalCapability,
    type GoalControlAction,
    type GoalControlRequest,
    type GoalPromptControl,
    type GoalSnapshot,
    type GoalStatus,
} from "./GoalExtension";

export {
    SESSION_ALREADY_OPEN_REASON,
    SESSION_READ_META_KEY,
    SESSION_READ_METHOD,
    sessionReadCapability,
    type SessionReadCapability,
    type SessionReadRequest,
    type SessionReadResponse,
};

export const LEGACY_SET_SESSION_MODEL_METHOD = "session/set_model";
export const ACP_EXT_SESSION_USAGE_UPDATE_METHOD = LODY_EXTENSION_METHODS.sessionUsageUpdate;
export const ACP_EXT_SESSION_RATE_LIMITS_METHOD = LODY_EXTENSION_METHODS.rateLimitsUpdate;
export const CODEX_STEER_APPLIED_METHOD = LODY_EXTENSION_METHODS.sessionSteerApplied;
export const SESSION_STEERING_METHOD = LODY_EXTENSION_METHODS.sessionSteer;
export const LODY_READ_SESSION_HISTORY_METHOD = LODY_EXTENSION_METHODS.sessionHistoryRead;
export const LODY_RATE_LIMITS_GET_METHOD = LODY_EXTENSION_METHODS.rateLimitsGet;
export const PROVIDERS_MODELS_METHOD = "_providers/models";

export const CODEX_LODY_CAPABILITIES = {
    promptSuggestions: {version: 1},
    subagentEvents: {version: 1},
    usage: {version: 1},
    rateLimits: {version: 1, query: true},
    forkAtTurn: {version: 1},
    steering: {
        version: 1,
        transport: "request",
        upstreamTurn: "same",
        configPolicy: "active",
    },
    tasks: {version: 1, background: true},
    subagents: {version: 1, lifecycle: true},
    goal: {
        version: 1,
        actions: ["set", "pause", "resume", "clear"],
        // Status-only actions are safe mid-prompt; anything that starts work
        // needs the client's prompt to own the turns it produces.
        controlActions: ["pause", "clear"],
        promptActions: ["set", "pause", "resume", "clear"],
    },
    compaction: {version: 1},
    sessionHistory: {version: 1},
    sessionArchive: {version: 1, mode: "native"},
    worktreeProject: {version: 1},
    mcpApps: {version: 1},
} as const satisfies LodyExtensionCapabilities;

/**
 * Lody capabilities advertised on ACP v2: retain every Lody extension not covered by standard v2
 * (or still needed as a v2-compatible fallback such as turn-addressed fork and native archive).
 */
export const CODEX_LODY_V2_CAPABILITIES = {
    promptSuggestions: CODEX_LODY_CAPABILITIES.promptSuggestions,
    usage: CODEX_LODY_CAPABILITIES.usage,
    rateLimits: CODEX_LODY_CAPABILITIES.rateLimits,
    forkAtTurn: CODEX_LODY_CAPABILITIES.forkAtTurn,
    goal: CODEX_LODY_CAPABILITIES.goal,
    sessionArchive: CODEX_LODY_CAPABILITIES.sessionArchive,
    worktreeProject: CODEX_LODY_CAPABILITIES.worktreeProject,
    mcpApps: CODEX_LODY_CAPABILITIES.mcpApps,
} as const satisfies LodyExtensionCapabilities;
export function getLodyForkTurnId(meta: unknown): string | null {
    if (typeof meta !== "object" || meta === null) return null;
    const lody = (meta as Record<string, unknown>)["lody"];
    if (typeof lody !== "object" || lody === null) return null;
    const forkAtTurn = (lody as Record<string, unknown>)["forkAtTurn"];
    if (typeof forkAtTurn !== "object" || forkAtTurn === null) return null;
    const version = (forkAtTurn as Record<string, unknown>)["version"];
    const turnId = (forkAtTurn as Record<string, unknown>)["turnId"];
    return version === 1 && typeof turnId === "string" && turnId.length > 0
        ? turnId
        : null;
}

export type LodyReadSessionHistoryRequest = {
    sessionId: SessionId;
}

export type LodyReadSessionHistoryResponse = {}

export type LegacySessionModel = {
    modelId: string;
    name: string;
    description?: string | null;
}

export type LegacySessionModelState = {
    availableModels: Array<LegacySessionModel>;
    currentModelId: string;
}

export type SessionUsageExtNotification = SessionUsageUpdate;
export type SessionRateLimitsExtNotification = RateLimitsUpdate;
export type LodyRateLimitsGetRequest = RateLimitsGetRequest;
export type LodyRateLimitsGetResponse = RateLimitsGetResponse;

export type LegacySetSessionModelRequest = {
    sessionId: SessionId;
    modelId: string;
}

export type LegacySetSessionModelResponse = {}

export type LegacyNewSessionResponse = NewSessionResponse & {
    models?: LegacySessionModelState | null;
    availableCommands?: AvailableCommand[];
}

export type LegacyLoadSessionResponse = LoadSessionResponse & {
    models?: LegacySessionModelState | null;
    availableCommands?: AvailableCommand[];
}

export type LegacyResumeSessionResponse = ResumeSessionResponse & {
    models?: LegacySessionModelState | null;
    availableCommands?: AvailableCommand[];
}

export type ExtMethodRequest =
    AuthenticationStatusRequest
    | AuthenticationLogoutRequest
    | LegacySetSessionModelExtRequest
    | SessionSteeringExtRequest
    | SessionReadExtRequest
    | GoalControlExtRequest
    | AsyncTaskStopExtRequest
    | SessionRewindExtRequest

export function isExtMethodRequest(request: { method: string, params: Record<string, unknown> }): request is ExtMethodRequest {
    return request.method === "authentication/status"
        || request.method === "authentication/logout"
        || request.method === LEGACY_SET_SESSION_MODEL_METHOD
        || request.method === GOAL_CONTROL_METHOD
        || request.method === SESSION_STEERING_METHOD
        || request.method === SESSION_READ_METHOD
        || request.method === ASYNC_TASK_STOP_METHOD
        || request.method === SESSION_REWIND_METHOD;
}

/**
 * @deprecated Legacy pull method; it drops the ChatGPT `planType` and predates
 * the standard `logout` method. Listen to the `authStatus` extension instead:
 * the agent pushes `_auth/status_update` (see `AuthStatusMeta.ts`), which
 * follows the upstream auth-identity RFD.
 */
export type AuthenticationStatusRequest = { method: "authentication/status", params: {} }
export type AuthenticationStatusResponse = { type: "api-key" } | { type: "chat-gpt", email: string } | { type: "gateway", name: string } | { type: "unauthenticated" }

export type AuthenticationLogoutRequest = { method: "authentication/logout", params: {} }
export type AuthenticationLogoutResponse = {}

export type LegacySetSessionModelExtRequest = {
    method: typeof LEGACY_SET_SESSION_MODEL_METHOD;
    params: LegacySetSessionModelRequest;
}

export type GoalControlExtRequest = {
    method: typeof GOAL_CONTROL_METHOD;
    params: GoalControlRequest;
}

export type SessionRewindExtRequest = {
    method: typeof SESSION_REWIND_METHOD;
    params: SessionRewindRequest;
}

export async function legacySetSessionModel(
    connection: Pick<ClientContext, "request">,
    params: LegacySetSessionModelRequest,
): Promise<LegacySetSessionModelResponse> {
    return await connection.request<LegacySetSessionModelResponse, LegacySetSessionModelRequest>(LEGACY_SET_SESSION_MODEL_METHOD, params);
}

export type SessionSteerRequest = LodySteerRequest<ContentBlock>;
export type SessionSteeringResponse = LodySteerResponse;

export type SessionSteeringExtRequest = {
    method: typeof SESSION_STEERING_METHOD;
    params: SessionSteerRequest;
}

export async function steerSessionWithFallback(
    connection: Pick<ClientContext, "request">,
    params: SessionSteerRequest,
): Promise<SessionSteeringResponse> {
    return await connection.request<SessionSteeringResponse, SessionSteerRequest>(SESSION_STEERING_METHOD, params);
}

/** Compose Lody-owned fields without changing the protocol's shallow metadata patches. */
export function withLodyMetadata(current: Readonly<Record<string, unknown>>, fields: Record<string, unknown>): Record<string, unknown> {
    return {lody: {...recordOrNull(current["lody"]), ...fields}};
}

export function publishLodySessionMetadata(
    session: ACPSessionConnection,
    metadata: Record<string, unknown>,
    fields: SessionInfoFields = {},
): Promise<void> {
    if (session.protocolVersion === 2) {
        return session.patchSessionMetadata(current => withLodyMetadata(current, metadata), fields);
    }
    return session.update({...fields, sessionUpdate: "session_info_update", _meta: {lody: metadata}});
}

export type SessionReadExtRequest = {
    method: typeof SESSION_READ_METHOD;
    params: SessionReadRequest;
}

export async function readSessionWithFallback(
    connection: Pick<ClientContext, "request">,
    params: SessionReadRequest,
): Promise<SessionReadResponse> {
    return await connection.request<SessionReadResponse, SessionReadRequest>(SESSION_READ_METHOD, params);
}
