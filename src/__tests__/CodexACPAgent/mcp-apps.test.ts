import * as acp from "@agentclientprotocol/sdk/unstable";
import {LODY_EXTENSION_METHODS} from "acp-extension-core";
import {describe, expect, it} from "vitest";
import {ResponseError} from "vscode-jsonrpc/node";
import type {ServerNotification} from "../../app-server";
import type {ThreadItem} from "../../app-server/v2";
import {LODY_READ_SESSION_HISTORY_METHOD} from "../../AcpExtensions";
import {CODEX_PROCESS_EXITED_ERROR_CODE} from "../../app-server-recovery/AppServerExit";
import {createRecoveryFixture, requestsOf} from "../app-server-recovery/recovery-fixture";
import {
    connectSession,
    createThread,
    createTurn,
    itemCompleted,
    itemStarted,
    sessionId,
} from "./v2-prompt-harness";

type AppToolCallItem = Extract<ThreadItem, {type: "mcpToolCall"}>;

const mcpAppsMeta = {_meta: {lody: {mcpApps: {version: 1}}}};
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

const completedApp = appItem({status: "completed", result: appResult});

function findToolCallMeta(
    updates: Array<{sessionId: string; update: Record<string, unknown>}>,
    scope: string,
    toolCallId: string,
) {
    return updates
        .filter(entry => entry.sessionId === scope)
        .map(entry => entry.update)
        .find(update => (update["sessionUpdate"] === "tool_call" || update["sessionUpdate"] === "tool_call_update")
            && update["toolCallId"] === toolCallId)?.["_meta"];
}

describe("MCP Apps wire & lifecycle", () => {
    it.each([1, 2] as const)("negotiates MCP Apps, emits live metadata, and serves all methods over ACP v%s", async (version) => {
        const initRequests: unknown[] = [];
        const threadReads: unknown[] = [];
        const contents = [{uri: resourceUri, mimeType: "text/html;profile=mcp-app", text: "<html></html>"}];
        const h = await connectSession(version, {
            v1ClientCapabilities: mcpAppsMeta as acp.ClientCapabilities,
            clientCapabilities: mcpAppsMeta,
            codexResponses: {
                initialize: async (params) => { initRequests.push(params); return {}; },
            },
        });
        try {
            h.setCodexResponse("thread/read", async (params) => {
                threadReads.push(params);
                return {thread: createThread()};
            });
            h.setCodexResponse("mcpServer/resource/read", async (params) => {
                if ((params as {uri: string}).uri === "ui://missing") {
                    throw new ResponseError(-32002, "resource not found", {uri: "ui://missing"});
                }
                return {contents, originCallId: "call-app-1"};
            });
            h.setCodexResponse("mcpServerStatus/list", async () => ({
                data: [{
                    name: "codex_apps",
                    tools: {refresh_graph: {name: "refresh_graph", inputSchema: {type: "object"}, _meta: {ui: {visibility: ["app"]}}}},
                }],
                nextCursor: null,
            }));
            h.setCodexResponse("mcpServer/tool/call", async () => ({
                content: [{type: "text", text: "refreshed"}], structuredContent: null, isError: false, _meta: null,
            }));

            expect(initRequests).toEqual([expect.objectContaining({
                capabilities: {
                    experimentalApi: true,
                    requestAttestation: false,
                    extensions: {"io.modelcontextprotocol/ui": {mimeTypes: ["text/html;profile=mcp-app"]}},
                },
            })]);

            h.emit(itemStarted(appItem()));
            h.emit(itemCompleted(completedApp));
            await h.waitForNotifications();
            await h.request("session/list", {});

            const expectedApp = {
                version: 1, server: "codex_apps", tool: "explore_graph", resourceUri,
                appName: "Synthetic Graph", preferredDisplayMode: "inline",
            };
            expect(findToolCallMeta(h.scopedUpdates as never, sessionId, "call-app-1"))
                .toEqual({is_mcp_tool_call: true, lody: {mcpApp: expectedApp}});

            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId, toolCallId: "call-app-1"})).resolves.toEqual({
                app: expectedApp,
                toolInput: {query: "synthetic"},
                toolResult: {content: appResult.content, structuredContent: {nodes: 3}},
            });
            expect(threadReads).toEqual([]);

            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsResourceRead, {sessionId, toolCallId: "call-app-1", uri: resourceUri}))
                .resolves.toEqual({contents});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsToolCall, {sessionId, toolCallId: "call-app-1", name: "refresh_graph", arguments: null}))
                .resolves.toStrictEqual({content: [{type: "text", text: "refreshed"}], isError: false});

            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId: "missing", toolCallId: "call-app-1"}))
                .rejects.toMatchObject({code: -32602});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsResourceRead, {sessionId, toolCallId: "call-app-1", uri: "ui://missing"}))
                .rejects.toMatchObject({code: -32002, message: "resource not found", data: {uri: "ui://missing"}});
        } finally {
            h.connection.close();
        }
    });

    it.each([1, 2] as const)("keeps MCP Apps off for non-hosting clients over ACP v%s", async (version) => {
        const initRequests: unknown[] = [];
        const h = await connectSession(version, {
            codexResponses: {initialize: async (params) => { initRequests.push(params); return {}; }},
        });
        try {
            expect(initRequests).toEqual([expect.objectContaining({
                capabilities: {experimentalApi: true, requestAttestation: false},
            })]);

            h.emit(itemStarted(appItem()));
            await h.waitForNotifications();
            await h.request("session/list", {});

            expect(findToolCallMeta(h.scopedUpdates as never, sessionId, "call-app-1"))
                .toEqual({is_mcp_tool_call: true});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId, toolCallId: "call-app-1"}))
                .rejects.toMatchObject({code: -32600});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId: "missing", toolCallId: "call-app-1"}))
                .rejects.toMatchObject({code: -32600});
        } finally {
            h.connection.close();
        }
    });

    it.each([1, 2] as const)("replays app metadata only for root threads of hosting clients over ACP v%s", async (version) => {
        const replay = async (hosting: boolean, parentThreadId: string | null) => {
            const targetId = parentThreadId ? "child-thread" : sessionId;
            const h = await connectSession(version, hosting
                ? {v1ClientCapabilities: mcpAppsMeta as acp.ClientCapabilities, clientCapabilities: mcpAppsMeta}
                : {});
            try {
                h.setCodexResponse("thread/read", async () => ({
                    thread: {
                        ...createThread(),
                        id: targetId,
                        sessionId: targetId,
                        parentThreadId,
                        turns: [{...createTurn("completed"), itemsView: "full", items: [completedApp]}],
                    },
                }));
                await h.request(LODY_READ_SESSION_HISTORY_METHOD, {sessionId: targetId});
                return findToolCallMeta(h.scopedUpdates as never, targetId, "call-app-1");
            } finally {
                h.connection.close();
            }
        };

        expect(await replay(true, null)).toMatchObject({is_mcp_tool_call: true, lody: {mcpApp: {resourceUri}}});
        expect(await replay(true, sessionId)).toEqual({is_mcp_tool_call: true});
        expect(await replay(false, null)).toEqual({is_mcp_tool_call: true});
    });

    it.each([1, 2] as const)("omits app metadata for subagent tool calls and refuses subagent app requests over ACP v%s", async (version) => {
        const worker = "child-thread";
        const childSessionId = `${sessionId}:subagent:${worker}`;
        const childCall = appItem({id: "call-child-app"});
        const completedChildCall = appItem({id: "call-child-app", status: "completed", result: appResult});
        const h = await connectSession(version, {
            v1ClientCapabilities: {subagents: {}, ...mcpAppsMeta} as acp.ClientCapabilities,
            clientCapabilities: mcpAppsMeta,
        });
        try {
            h.setCodexResponse("thread/read", async () => ({thread: createThread()}));
            h.emit(itemStarted({
                type: "subAgentActivity",
                id: "activity-child",
                agentThreadId: worker,
                agentPath: "/root/worker",
                kind: "started",
                model: null,
                reasoningEffort: null,
            }));
            h.emit({...itemStarted(childCall, "child-turn-1"), params: {...itemStarted(childCall, "child-turn-1").params, threadId: worker}} as ServerNotification);
            h.emit({...itemCompleted(completedChildCall, "child-turn-1"), params: {...itemCompleted(completedChildCall, "child-turn-1").params, threadId: worker}} as ServerNotification);
            await h.waitForNotifications();
            await h.request("session/list", {});

            expect(findToolCallMeta(h.scopedUpdates as never, childSessionId, "call-child-app"))
                .toEqual({is_mcp_tool_call: true});

            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId: childSessionId, toolCallId: "call-child-app"}))
                .rejects.toMatchObject({code: -32600});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsResourceRead, {sessionId: childSessionId, toolCallId: "call-child-app", uri: resourceUri}))
                .rejects.toMatchObject({code: -32600});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsToolCall, {sessionId: childSessionId, toolCallId: "call-child-app", name: "refresh_graph"}))
                .rejects.toMatchObject({code: -32600});

            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsLoad, {sessionId, toolCallId: "call-child-app"}))
                .rejects.toMatchObject({code: -32602});
            await expect(h.request(LODY_EXTENSION_METHODS.mcpAppsToolCall, {sessionId, toolCallId: "call-child-app", name: "refresh_graph"}))
                .rejects.toMatchObject({code: -32602});
        } finally {
            h.connection.close();
        }
    });

    it("preserves MCP Apps capability, resumes the session, and classifies mid-request crashes on ACP v2", async () => {
        const fixture = createRecoveryFixture();
        const contents = [{uri: resourceUri, mimeType: "text/html;profile=mcp-app", text: "<html></html>"}];
        await fixture.agent.initializeV2({
            protocolVersion: 2,
            info: {name: "mcp-app-client", version: "1.0.0"},
            capabilities: mcpAppsMeta,
        });
        const {sessionId: openedId} = await fixture.agent.newSession({cwd: "/work", mcpServers: []});
        fixture.answers.set("thread/read", () => ({
            thread: {
                ...createThread(),
                id: openedId,
                sessionId: openedId,
                turns: [{...createTurn("completed"), itemsView: "full", items: [completedApp]}],
            },
        }));

        // Mid-request app-server crash must map to CODEX_PROCESS_EXITED_ERROR_CODE, not raw -32097.
        let onResourceRead!: () => void;
        const resourceReadInFlight = new Promise<void>(resolve => { onResourceRead = resolve; });
        fixture.answers.set("mcpServer/resource/read", () => { onResourceRead(); return undefined; });
        const inFlight = fixture.agent.mcpApps.readResource({sessionId: openedId, toolCallId: "call-app-1", uri: resourceUri});
        inFlight.catch(() => undefined);
        await resourceReadInFlight;
        await fixture.kill();
        await expect(inFlight).rejects.toMatchObject({code: CODEX_PROCESS_EXITED_ERROR_CODE});

        // Next request respawns with the MCP Apps extension and resumes the thread before reading.
        fixture.answers.set("mcpServer/resource/read", () => ({contents, originCallId: "call-app-1"}));
        await expect(fixture.agent.mcpApps.readResource({sessionId: openedId, toolCallId: "call-app-1", uri: resourceUri}))
            .resolves.toEqual({contents});

        expect(fixture.servers).toHaveLength(2);
        const restarted = fixture.current();
        expect(requestsOf(restarted, "initialize")).toEqual([expect.objectContaining({
            capabilities: expect.objectContaining({
                extensions: {"io.modelcontextprotocol/ui": {mimeTypes: ["text/html;profile=mcp-app"]}},
            }),
        })]);
        const methods = restarted.rpc.requests.map(request => request.method);
        expect(methods.indexOf("thread/resume")).toBeGreaterThan(-1);
        expect(methods.indexOf("thread/resume")).toBeLessThan(methods.indexOf("mcpServer/resource/read"));
    });
});
