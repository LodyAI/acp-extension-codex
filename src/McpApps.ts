import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {
    LodyMcpAppLoadRequest,
    LodyMcpAppLoadResponse,
    LodyMcpAppResourceReadRequest,
    LodyMcpAppResourceReadResponse,
    LodyMcpAppToolCallMeta,
    LodyMcpAppToolCallRequest,
    LodyMcpAppToolCallResponse,
    LodyMcpCallToolResult,
    LodyMcpResourceContents,
} from "acp-extension-core";
import {ResponseError} from "vscode-jsonrpc/node";
import {z} from "zod";
import type {CodexAppServerClient} from "./CodexAppServerClient";
import type {SessionState} from "./CodexAcpServer";
import type {ResourceContent} from "./app-server/ResourceContent";
import type {Tool} from "./app-server/Tool";
import type {McpToolCallResult, McpToolCallStatus, ThreadItem} from "./app-server/v2";
import {listMcpServerStatus} from "./mcp/McpServerStatusList";
import {isRecord, normalizeJsonObject, recordOrNull} from "./permissions/json";

const CODEX_APPS_SERVER = "codex_apps";

const mcpAppBaseParamsParser = z.object({
    sessionId: z.string().min(1),
    toolCallId: z.string().min(1),
}).passthrough();

export const mcpAppLoadParamsParser = mcpAppBaseParamsParser;

export const mcpAppResourceReadParamsParser = mcpAppBaseParamsParser.extend({
    uri: z.string().min(1),
});

export const mcpAppToolCallParamsParser = mcpAppBaseParamsParser.extend({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).nullish(),
}).transform((params): LodyMcpAppToolCallRequest => {
    const {arguments: args, ...rest} = params;
    return args == null ? rest : {...rest, arguments: args};
});

/**
 * App-server `initialize` extensions for hosts that render MCP Apps. Codex forwards
 * them to MCP servers; spec-following servers omit UI resources without them.
 */
export const MCP_APPS_APP_SERVER_EXTENSIONS = {
    "io.modelcontextprotocol/ui": {mimeTypes: ["text/html;profile=mcp-app"]},
};

type McpToolCallItem = Extract<ThreadItem, {type: "mcpToolCall"}>;

export type McpAppServer = Pick<
    CodexAppServerClient,
    "threadReadWithHistory" | "listMcpServerStatus" | "mcpResourceRead" | "mcpServerToolCall"
> & {
    mcpStartup: {version(): number};
};

type McpAppCall = {
    threadId: string;
    itemId: string;
    app: LodyMcpAppToolCallMeta;
    connectorId: string | null;
    arguments: unknown;
    result: McpToolCallResult | null;
    status: McpToolCallStatus;
};

type CachedServerTools = {
    appServer: McpAppServer;
    startupVersion: number;
    tools: Tool[];
};

/** What `McpAppsService` needs from `CodexAcpServer`. */
export interface McpAppsHost {
    isNegotiated(): boolean;
    isSubagent(sessionId: string): boolean;
    session(sessionId: string): SessionState | undefined;
    waitForProviderUpdate(): Promise<void>;
    ensureSessionReady(sessionState: SessionState): Promise<void> | undefined;
    appServer(): CodexAppServerClient;
    runWithProcessCheck<T>(operation: () => Promise<T>): Promise<T>;
}

export function readMcpAppMeta(item: McpToolCallItem): LodyMcpAppToolCallMeta | null {
    // `mcpAppUi` is absent in history written before Codex captured it.
    const ui = item.mcpAppUi ?? null;
    const resourceUri = [ui?.resourceUri, item.appContext?.resourceUri, item.mcpAppResourceUri]
        .find((uri): uri is string => typeof uri === "string" && uri.startsWith("ui://"));
    if (resourceUri === undefined) return null;
    const app: LodyMcpAppToolCallMeta = {version: 1, server: item.server, tool: item.tool, resourceUri};
    if (item.appContext?.appName) app.appName = item.appContext.appName;
    const mode = ui?.preferredModelDisplayMode;
    if (mode === "inline" || mode === "fullscreen") app.preferredDisplayMode = mode;
    return app;
}

/**
 * Per-session record of root-thread tool calls that opened an MCP App, keyed by ACP
 * `toolCallId` (the Codex item id). App requests are pinned to the originating call's
 * thread, server, and connector, and tool authorization invalidates on app-server
 * restarts or MCP reloads.
 */
export class McpAppCalls {
    private readonly calls = new Map<string, McpAppCall>();
    private readonly tools = new Map<string, CachedServerTools>();

    /** Records an app-bearing item and returns the metadata to attach to its tool call. */
    track(threadId: string, item: McpToolCallItem): LodyMcpAppToolCallMeta | null {
        const app = readMcpAppMeta(item) ?? this.calls.get(item.id)?.app ?? null;
        if (app === null) return null;
        this.calls.set(item.id, {
            threadId,
            itemId: item.id,
            app,
            connectorId: item.appContext?.connectorId ?? null,
            arguments: item.arguments,
            result: item.result,
            status: item.status,
        });
        return app;
    }

    async load(appServer: McpAppServer, sessionId: string, toolCallId: string): Promise<LodyMcpAppLoadResponse> {
        const call = await this.require(appServer, sessionId, toolCallId);
        const toolInput = isRecord(call.arguments) ? call.arguments : {};
        return {app: call.app, toolInput, toolResult: toCallToolResult(call.result, call.status)};
    }

    async readResource(
        appServer: McpAppServer,
        sessionId: string,
        toolCallId: string,
        uri: string,
    ): Promise<LodyMcpAppResourceReadResponse> {
        const call = await this.require(appServer, sessionId, toolCallId);
        const response = await appServer.mcpResourceRead({
            threadId: call.threadId,
            originCallId: call.itemId,
            server: call.app.server,
            uri,
            connectorId: call.connectorId,
        });
        return {contents: response.contents.map(toResourceContent)};
    }

    async callTool(
        appServer: McpAppServer,
        sessionId: string,
        toolCallId: string,
        name: string,
        args: Record<string, unknown> | undefined,
    ): Promise<LodyMcpAppToolCallResponse> {
        const call = await this.require(appServer, sessionId, toolCallId);
        const server = call.app.server;
        const tool = await this.findTool(appServer, call.threadId, server, resolveAppToolName(server, call.app.tool, name));
        const visibility = recordOrNull(recordOrNull(tool?._meta)?.["ui"])?.["visibility"];
        if (tool === undefined || (Array.isArray(visibility) && !visibility.includes("app"))) {
            throw RequestError.invalidParams(undefined, `Tool ${name} on ${server} is not callable from its MCP App`);
        }
        const response = await appServer.mcpServerToolCall({
            threadId: call.threadId,
            server,
            tool: tool.name,
            ...(args !== undefined ? {arguments: normalizeJsonObject(args)} : {}),
        });
        const result: LodyMcpAppToolCallResponse = withOptionalFields({content: response.content}, response);
        if (typeof response.isError === "boolean") result.isError = response.isError;
        return result;
    }

    private async require(appServer: McpAppServer, sessionId: string, toolCallId: string): Promise<McpAppCall> {
        const known = this.calls.get(toolCallId);
        if (known) return known;
        // Calls from before an adapter restart are recovered once from thread history.
        const {thread} = await appServer.threadReadWithHistory(sessionId);
        for (const item of thread.turns.flatMap(turn => turn.items)) {
            if (item.type === "mcpToolCall") this.track(thread.id, item);
        }
        const call = this.calls.get(toolCallId);
        if (!call) {
            throw RequestError.invalidParams(undefined, `Unknown MCP App tool call: ${toolCallId}`);
        }
        return call;
    }

    /**
     * Returns the server's tool matching `toolName`. Cached entries stay valid only for
     * the same app-server instance and MCP startup version; a miss re-lists once so tools
     * added after the first lookup are found.
     */
    private async findTool(
        appServer: McpAppServer,
        threadId: string,
        server: string,
        toolName: string,
    ): Promise<Tool | undefined> {
        const startupVersion = appServer.mcpStartup.version();
        const cached = this.tools.get(server);
        if (cached && cached.appServer === appServer && cached.startupVersion === startupVersion) {
            const hit = cached.tools.find(tool => tool.name === toolName);
            if (hit) return hit;
        }
        const servers = await listMcpServerStatus(appServer, {threadId, serverName: server});
        const status = servers.find(entry => entry.name === server);
        const tools = status ? Object.values(status.tools).filter((tool): tool is Tool => tool !== undefined) : [];
        this.tools.set(server, {appServer, startupVersion, tools});
        return tools.find(tool => tool.name === toolName);
    }
}

/**
 * Owns capability gating, subagent rejection, session recovery, and app-server error
 * forwarding for `_lody/mcp_apps/*`.
 */
export class McpAppsService {
    constructor(private readonly host: McpAppsHost) {}

    load(params: LodyMcpAppLoadRequest): Promise<LodyMcpAppLoadResponse> {
        return this.run(params.sessionId, (calls, appServer) =>
            calls.load(appServer, params.sessionId, params.toolCallId));
    }

    readResource(params: LodyMcpAppResourceReadRequest): Promise<LodyMcpAppResourceReadResponse> {
        return this.run(params.sessionId, (calls, appServer) =>
            calls.readResource(appServer, params.sessionId, params.toolCallId, params.uri));
    }

    callTool(params: LodyMcpAppToolCallRequest): Promise<LodyMcpAppToolCallResponse> {
        return this.run(params.sessionId, (calls, appServer) =>
            calls.callTool(appServer, params.sessionId, params.toolCallId, params.name, params.arguments));
    }

    private async run<T>(
        sessionId: string,
        operation: (calls: McpAppCalls, appServer: CodexAppServerClient) => Promise<T>,
    ): Promise<T> {
        await this.host.waitForProviderUpdate();
        if (!this.host.isNegotiated()) {
            throw RequestError.invalidRequest(undefined, "MCP Apps were not negotiated for this client");
        }
        if (this.host.isSubagent(sessionId)) {
            throw RequestError.invalidRequest(undefined, "MCP Apps are not supported for subagent sessions");
        }
        const sessionState = this.host.session(sessionId);
        if (!sessionState) {
            throw RequestError.invalidParams(undefined, `Unknown session: ${sessionId}`);
        }
        const sessionReady = this.host.ensureSessionReady(sessionState);
        if (sessionReady) await sessionReady;
        try {
            return await this.host.runWithProcessCheck(() => operation(sessionState.mcpApps, this.host.appServer()));
        } catch (error) {
            // Translate live app-server JSON-RPC failures after runWithProcessCheck so
            // AppServerRecovery.mapError still sees raw vscode-jsonrpc connection-loss errors.
            if (error instanceof ResponseError) throw new RequestError(error.code, error.message, error.data);
            throw error;
        }
    }
}

/**
 * `codex_apps` aggregates many connectors on one server, and Codex lists and calls
 * their tools as `<connector>.<tool>`, while the app's HTML calls the bare name its
 * own MCP server uses. An app may reach only its own connector's tools there.
 */
function resolveAppToolName(server: string, originatingTool: string, name: string): string {
    const separator = originatingTool.lastIndexOf(".");
    if (server !== CODEX_APPS_SERVER || separator <= 0) return name;
    const namespace = originatingTool.slice(0, separator + 1);
    return name.startsWith(namespace) ? name : `${namespace}${name}`;
}

function toCallToolResult(result: McpToolCallResult | null, status: McpToolCallStatus): LodyMcpCallToolResult | null {
    if (result === null) return null;
    const converted = withOptionalFields({content: result.content}, result);
    if (status === "failed") converted.isError = true;
    return converted;
}

function toResourceContent(item: ResourceContent): LodyMcpResourceContents {
    const converted: LodyMcpResourceContents = {
        uri: item.uri,
        ...("text" in item ? {text: item.text} : {blob: item.blob}),
    };
    if (typeof item.mimeType === "string") converted.mimeType = item.mimeType;
    if (isRecord(item._meta)) converted._meta = item._meta;
    return converted;
}

/**
 * Codex serializes absent optional fields as `null`, which the contract's MCP
 * `CallToolResult` does not allow, so only object values are carried over.
 */
function withOptionalFields(
    target: LodyMcpCallToolResult,
    source: {structuredContent?: unknown; _meta?: unknown},
): LodyMcpCallToolResult {
    if (isRecord(source.structuredContent)) target.structuredContent = source.structuredContent;
    if (isRecord(source._meta)) target._meta = source._meta;
    return target;
}
