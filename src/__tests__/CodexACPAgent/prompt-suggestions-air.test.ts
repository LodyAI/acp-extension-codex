import {afterEach, describe, expect, it, vi} from "vitest";
import {
    connectSession,
    itemCompleted,
    sessionId,
    settle,
    turnCompleted,
    turnFinished,
    turnStarted,
    userMessageItem,
    type PromptSession,
} from "./v2-prompt-harness";
import type {ThreadItem} from "../../app-server/v2";

const airCapabilities = {_meta: {jetbrains: {air: {version: 1}}}};

function agentMessage(text: string, phase: "commentary" | "final_answer" | null): ThreadItem {
    return {moderation: null, type: "agentMessage", id: `msg-${phase}`, text, phase, memoryCitation: null, delivery: null, questions: null};
}

/** The `promptSuggestions` values of the session info updates the client received, in order. */
function suggestionUpdates(client: PromptSession): unknown[] {
    return client.scopedUpdates.flatMap(({update}) => {
        const meta = (update as {_meta?: Record<string, unknown>})._meta;
        return update.sessionUpdate === "session_info_update" && meta?.["promptSuggestions"] !== undefined
            ? [meta["promptSuggestions"]]
            : [];
    });
}

/** Runs turn number `index` (from 0) to completion; its id is `turn-${index + 1}`. */
async function runTurn(client: PromptSession, protocolVersion: 1 | 2, index: number, text: string, answer: string) {
    const turnId = `turn-${index + 1}`;
    const response = client.sendPrompt([{type: "text", text}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(index + 1));
    const params = client.turnStartParams[index]!;
    client.emit(turnStarted(turnId));
    if (protocolVersion === 2) {
        client.emit(itemCompleted(userMessageItem(params["clientUserMessageId"] as string, text), turnId));
    }
    client.emit(itemCompleted(agentMessage("Looking at it.", "commentary"), turnId));
    client.emit(itemCompleted(agentMessage(answer, "final_answer"), turnId));
    client.emit(turnCompleted(turnId));
    await response;
    await client.promptRunFinished(index);
}

describe.each([1, 2] as const)("predicted follow-up prompt over ACP v%i", (protocolVersion) => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.unstubAllEnvs();
        vi.clearAllMocks();
    });

    let sampleParams: Array<Record<string, unknown>> = [];

    function connect(air: boolean, core = false) {
        sampleParams = [];
        const capabilities = {_meta: {...(air ? airCapabilities._meta : {}),
            ...(core ? {lody: {promptSuggestions: {version: 1}}} : {})}};
        return connectSession(protocolVersion, {
            clientCapabilities: capabilities, v1ClientCapabilities: capabilities,
            codexResponses: {
                "thread/sample": async params => {
                    sampleParams.push(params as Record<string, unknown>);
                    return {
                        sourceTurnId: (params as {expectedTurnId: string}).expectedTurnId,
                        responseId: "r",
                        text: JSON.stringify({suggestion: "Run the tests"}),
                        inputTokens: null,
                        cachedInputTokens: null,
                        outputTokens: null,
                    };
                },
            },
        });
    }

    /** An AIR client gets the prediction after a turn and a clear when the next prompt starts. */
    it("publishes after a turn and clears on the next prompt", async () => {
        const client = await connect(true);
        closeClient = () => client.connection.close();

        await runTurn(client, protocolVersion, 0, "Fix the bug", "Fixed the bug.");
        await vi.waitFor(() => expect(suggestionUpdates(client)).toEqual([{suggestions: [{text: "Run the tests"}]}]));

        await runTurn(client, protocolVersion, 1, "Run the tests", "Tests pass.");
        await vi.waitFor(() => expect(suggestionUpdates(client)).toHaveLength(3));
        expect(suggestionUpdates(client).slice(0, 2)).toEqual([
            {suggestions: [{text: "Run the tests"}]},
            {suggestions: []},
        ]);
    });

    /** The prediction samples the session's own thread, anchored at the turn that just completed. */
    it("samples the session thread with the completed turn id", async () => {
        const client = await connect(true);
        closeClient = () => client.connection.close();

        await runTurn(client, protocolVersion, 0, "Fix the bug", "Fixed the bug.");
        await vi.waitFor(() => expect(sampleParams).toHaveLength(1));

        expect(sampleParams[0]).toMatchObject({threadId: sessionId, expectedTurnId: "turn-1"});
    });

    /** A client without either capability never receives a prediction and no sample is requested. */
    it("skips sampling without either capability", async () => {
        const client = await connect(false);
        closeClient = () => client.connection.close();

        await runTurn(client, protocolVersion, 0, "Fix the bug", "Fixed the bug.");
        await settle();

        expect(suggestionUpdates(client)).toEqual([]);
        expect(sampleParams).toEqual([]);
    });

    function coreUpdates(client: PromptSession) {
        return client.wireMessages.flatMap(message =>
            "method" in message && message.method === "_lody/session/prompt_suggestion" ? [message.params] : []);
    }

    it.each([false, true])("delivers only Core suggestions with their source turns (AIR=%s)", async air => {
        const client = await connect(air, true);
        closeClient = () => client.connection.close();
        const update = (sourceTurnId: string, text: string | null) =>
            ({sessionId, sourceTurnId, result: {type: "completed", text}});

        await runTurn(client, protocolVersion, 0, "Fix the bug", "Fixed the bug.");
        await vi.waitFor(() => expect(coreUpdates(client)).toEqual([update("turn-1", "Run the tests")]));
        await runTurn(client, protocolVersion, 1, "Change the fix", "Done.");
        await vi.waitFor(() => expect(coreUpdates(client)).toEqual([
            update("turn-1", "Run the tests"), update("turn-1", null), update("turn-2", "Run the tests"),
        ]));
        expect(suggestionUpdates(client)).toEqual([]);
        expect(sampleParams.map(params => params["expectedTurnId"])).toEqual(["turn-1", "turn-2"]);
    });

    it("skips Core sampling when disabled", async () => {
        vi.stubEnv("CODEX_ACP_PROMPT_SUGGESTIONS", "false");
        const client = await connect(false, true);
        closeClient = () => client.connection.close();
        await runTurn(client, protocolVersion, 0, "Fix the bug", "Fixed the bug.");
        expect(sampleParams).toEqual([]);
        expect(coreUpdates(client)).toEqual([]);
    });

    /** In plan mode no prediction is requested or published. */
    it("does not predict in plan mode", async () => {
        const client = await connect(true);
        closeClient = () => client.connection.close();
        await client.request("session/set_config_option", {
            sessionId, configId: "plan_mode", value: true,
            type: "boolean",
        });

        await runTurn(client, protocolVersion, 0, "Plan the fix", "Here is the plan.");
        await settle();

        expect(suggestionUpdates(client)).toEqual([]);
        expect(sampleParams).toEqual([]);
    });

    /** A turn Codex reports as interrupted requests no sample and publishes no prediction. */
    it("does not predict after an interrupted turn", async () => {
        const client = await connect(true);
        closeClient = () => client.connection.close();

        const response = client.sendPrompt([{type: "text", text: "Fix the bug"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("turn-1"));
        client.emit(turnFinished("interrupted", "turn-1"));
        await response.catch(() => undefined);
        await settle();

        expect(suggestionUpdates(client)).toEqual([]);
        expect(sampleParams).toEqual([]);
    });

    /** A turn Codex reports as failed requests no sample and publishes no prediction. */
    it("does not predict after a failed turn", async () => {
        const client = await connect(true);
        closeClient = () => client.connection.close();

        const response = client.sendPrompt([{type: "text", text: "Fix the bug"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("turn-1"));
        client.emit(turnFinished("failed", "turn-1"));
        await response.catch(() => undefined);
        await settle();

        expect(suggestionUpdates(client)).toEqual([]);
        expect(sampleParams).toEqual([]);
    });
});
