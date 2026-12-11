import {describe, expect, it, vi} from "vitest";
import type {Thread, ThreadItem} from "../app-server/v2";
import {McpAppCalls, type McpAppServer, readMcpAppMeta} from "../McpApps";

type AppToolCallItem = Extract<ThreadItem, {type: "mcpToolCall"}>;

const sessionId = "thread-app";
const resourceUri = "ui://graph/explorer.html";
const appResult = {
    content: [{type: "text", text: "3 nodes"}],
    structuredContent: {nodes: 3},
    _meta: null,
};

function appItem(overrides: Partial<AppToolCallItem> = {}): AppToolCallItem {
    return {
        type: "mcpToolCall",
        id: "call-app-1",
        server: "codex_apps",
        environmentId: null,
        tool: "explore_graph",
        status: "inProgress",
        arguments: {query: "synthetic"},
        appContext: {
            connectorId: "connector-synthetic",
            linkId: null,
            resourceUri,
            appName: "Synthetic Graph",
            actionName: null,
        },
        mcpAppUi: {resourceUri, preferredModelDisplayMode: "inline"},
        pluginId: null,
        readOnlyHint: null,
        result: null,
        error: null,
        durationMs: null,
        ...overrides,
    };
}

function threadWith(items: ThreadItem[]): Thread {
    return {
        id: sessionId, sessionId, forkedFromId: null, parentThreadId: null, preview: "", ephemeral: false,
        section: null, sectionEnteredAt: null, projectId: null, historyMode: "legacy", modelProvider: "openai",
        model: null, reasoningEffort: null, createdAt: 1, updatedAt: 1, recencyAt: null, status: {type: "idle"},
        path: null, cwd: "/repo", cliVersion: "0.0.0", source: "cli", threadSource: null, originator: null,
        agentNickname: null, agentRole: null, gitInfo: null, name: "Apps",
        turns: [{
            id: "turn-1", rootTurnId: null,
            clientTurnId: null, itemsView: "full", status: "completed", error: null,
            startedAt: null, completedAt: null, durationMs: null, items,
        }],
    };
}

const completedApp = appItem({status: "completed", result: appResult});

function fakeAppServer(overrides: Partial<McpAppServer> = {}): McpAppServer {
    return {
        threadReadWithHistory: vi.fn(async () => ({thread: threadWith([completedApp])})),
        listMcpServerStatus: vi.fn(async () => ({data: [], nextCursor: null})),
        mcpResourceRead: vi.fn(async () => ({contents: [], originCallId: "call-app-1"})),
        mcpServerToolCall: vi.fn(async () => ({content: []})),
        mcpStartup: {version: () => 1},
        ...overrides,
    };
}

function serverStatus(tools: Record<string, Record<string, unknown>>) {
    return {data: [{name: "codex_apps", tools}], nextCursor: null} as never;
}

describe("McpApps", () => {
    it("extracts ui:// metadata with precedence and ignores non-ui URIs", () => {
        expect(readMcpAppMeta(appItem())).toEqual({
            version: 1,
            server: "codex_apps",
            tool: "explore_graph",
            resourceUri,
            appName: "Synthetic Graph",
            preferredDisplayMode: "inline",
        });
        expect(readMcpAppMeta(appItem({
            mcpAppUi: null,
            appContext: {...appItem().appContext!, resourceUri: "app://connector"},
            mcpAppResourceUri: "ui://legacy/view.html",
        }))).toEqual({
            version: 1,
            server: "codex_apps",
            tool: "explore_graph",
            resourceUri: "ui://legacy/view.html",
            appName: "Synthetic Graph",
        });
        expect(readMcpAppMeta(appItem({
            mcpAppUi: null,
            appContext: {...appItem().appContext!, resourceUri: "app://connector"},
        }))).toBeNull();
    });

    it("loads tracked calls from memory, falls back to history once, and maps call states", async () => {
        const calls = new McpAppCalls();
        const server = fakeAppServer();

        calls.track(sessionId, appItem());
        await expect(calls.load(server, sessionId, "call-app-1")).resolves.toMatchObject({
            toolInput: {query: "synthetic"},
            toolResult: null,
        });
        calls.track(sessionId, appItem({status: "failed", result: appResult}));
        await expect(calls.load(server, sessionId, "call-app-1")).resolves.toEqual({
            app: readMcpAppMeta(completedApp),
            toolInput: {query: "synthetic"},
            toolResult: {content: appResult.content, structuredContent: {nodes: 3}, isError: true},
        });
        expect(server.threadReadWithHistory).not.toHaveBeenCalled();

        const cold = new McpAppCalls();
        const historyServer = fakeAppServer({
            threadReadWithHistory: vi.fn(async () => ({
                thread: threadWith([completedApp, appItem({id: "plain", appContext: null, mcpAppUi: null})]),
            })),
        });
        await expect(cold.load(historyServer, sessionId, "call-app-1")).resolves.toMatchObject({
            app: {server: "codex_apps", tool: "explore_graph", resourceUri},
            toolResult: {content: appResult.content, structuredContent: {nodes: 3}},
        });
        await expect(cold.load(historyServer, sessionId, "plain")).rejects.toMatchObject({code: -32602});
        await expect(cold.load(historyServer, sessionId, "unknown")).rejects.toMatchObject({code: -32602});
    });

    it("reads resources pinned to the originating call and strips null resource metadata", async () => {
        const calls = new McpAppCalls();
        const server = fakeAppServer({
            mcpResourceRead: vi.fn(async () => ({
                contents: [{uri: resourceUri, mimeType: "text/html;profile=mcp-app", text: "<html></html>", _meta: null}],
                originCallId: "call-app-1",
            })),
        });

        await expect(calls.readResource(server, sessionId, "call-app-1", resourceUri)).resolves.toStrictEqual({
            contents: [{uri: resourceUri, mimeType: "text/html;profile=mcp-app", text: "<html></html>"}],
        });
        expect(server.mcpResourceRead).toHaveBeenCalledWith({
            threadId: sessionId,
            originCallId: "call-app-1",
            server: "codex_apps",
            uri: resourceUri,
            connectorId: "connector-synthetic",
        });
    });

    it.each([
        {name: "app-visible", visibility: ["app"]},
        {name: "undeclared-visibility", visibility: undefined},
    ])("forwards $name tool calls and strips null optional fields", async ({visibility}) => {
        const calls = new McpAppCalls();
        const content = [{type: "text", text: "refreshed"}];
        const server = fakeAppServer({
            listMcpServerStatus: vi.fn(async () => serverStatus({
                refresh_graph: {
                    name: "refresh_graph",
                    inputSchema: {type: "object"},
                    ...(visibility ? {_meta: {ui: {visibility}}} : {}),
                },
            })),
            mcpServerToolCall: vi.fn(async () => ({content, structuredContent: null, isError: false, _meta: null})),
        });

        await expect(calls.callTool(server, sessionId, "call-app-1", "refresh_graph", {depth: 2}))
            .resolves.toStrictEqual({content, isError: false});
        expect(server.mcpServerToolCall).toHaveBeenCalledWith({
            threadId: sessionId, server: "codex_apps", tool: "refresh_graph", arguments: {depth: 2},
        });
    });

    it.each([
        {name: "model-only tools", status: serverStatus({refresh_graph: {name: "refresh_graph", inputSchema: {type: "object"}, _meta: {ui: {visibility: ["model"]}}}})},
        {name: "unlisted tools", status: {data: [], nextCursor: null} as never},
    ])("refuses app tool calls to $name", async ({status}) => {
        const calls = new McpAppCalls();
        const server = fakeAppServer({listMcpServerStatus: vi.fn(async () => status)});

        await expect(calls.callTool(server, sessionId, "call-app-1", "refresh_graph", undefined))
            .rejects.toMatchObject({code: -32602});
        expect(server.mcpServerToolCall).not.toHaveBeenCalled();
    });

    it("invalidates cached tool authorization after MCP reload or app-server replacement", async () => {
        const calls = new McpAppCalls();
        let startupVersion = 1;
        let visibility = ["app"];
        const server = fakeAppServer({
            mcpStartup: {version: () => startupVersion},
            listMcpServerStatus: vi.fn(async () => serverStatus({
                refresh_graph: {name: "refresh_graph", inputSchema: {type: "object"}, _meta: {ui: {visibility}}},
            })),
            mcpServerToolCall: vi.fn(async () => ({content: [{type: "text", text: "ok"}]})),
        });

        await expect(calls.callTool(server, sessionId, "call-app-1", "refresh_graph", undefined))
            .resolves.toEqual({content: [{type: "text", text: "ok"}]});

        // A server reload narrows visibility to model-only; the cache must re-check and refuse.
        startupVersion = 2;
        visibility = ["model"];
        await expect(calls.callTool(server, sessionId, "call-app-1", "refresh_graph", undefined))
            .rejects.toMatchObject({code: -32602});

        // A replaced app-server instance (even at version 1) also invalidates the cache.
        const replacement = fakeAppServer({
            listMcpServerStatus: vi.fn(async () => serverStatus({
                refresh_graph: {name: "refresh_graph", inputSchema: {type: "object"}, _meta: {ui: {visibility: ["model"]}}},
            })),
        });
        await expect(calls.callTool(replacement, sessionId, "call-app-1", "refresh_graph", undefined))
            .rejects.toMatchObject({code: -32602});
        expect(replacement.mcpServerToolCall).not.toHaveBeenCalled();
    });

    describe("connector-namespaced codex_apps tools", () => {
        const namespacedApp = appItem({status: "completed", result: appResult, tool: "graphapp.explore_graph"});
        const makeServer = () => fakeAppServer({
            threadReadWithHistory: vi.fn(async () => ({thread: threadWith([namespacedApp])})),
            listMcpServerStatus: vi.fn(async () => serverStatus({
                "graphapp.explore_graph": {name: "graphapp.explore_graph", inputSchema: {type: "object"}},
                "graphapp.refresh_graph": {name: "graphapp.refresh_graph", inputSchema: {type: "object"}, _meta: {ui: {resourceUri}}},
                "graphapp.model_only": {name: "graphapp.model_only", inputSchema: {type: "object"}, _meta: {ui: {visibility: ["model"]}}},
                "otherapp.delete_all": {name: "otherapp.delete_all", inputSchema: {type: "object"}},
            })),
            mcpServerToolCall: vi.fn(async () => ({content: [{type: "text", text: "ok"}]})),
        });

        it.each(["refresh_graph", "graphapp.refresh_graph"])(
            "forwards %s under the originating connector's namespaced name",
            async (name) => {
                const calls = new McpAppCalls();
                const server = makeServer();

                await expect(calls.callTool(server, sessionId, "call-app-1", name, {depth: 1}))
                    .resolves.toEqual({content: [{type: "text", text: "ok"}]});
                expect(server.mcpServerToolCall).toHaveBeenCalledWith({
                    threadId: sessionId, server: "codex_apps", tool: "graphapp.refresh_graph", arguments: {depth: 1},
                });
            },
        );

        it.each([
            {name: "delete_all", reason: "exists only under another connector"},
            {name: "otherapp.delete_all", reason: "names another connector's tool"},
            {name: "model_only", reason: "resolves to a model-only tool"},
            {name: "missing", reason: "exists under no connector"},
        ])("refuses a name that $reason", async ({name}) => {
            const calls = new McpAppCalls();
            const server = makeServer();

            await expect(calls.callTool(server, sessionId, "call-app-1", name, undefined))
                .rejects.toMatchObject({code: -32602});
            expect(server.mcpServerToolCall).not.toHaveBeenCalled();
        });
    });
});
