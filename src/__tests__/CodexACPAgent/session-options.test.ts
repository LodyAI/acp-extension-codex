import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {LODY_PLAN_MODE_CONFIG_ID} from "../../CollaborationModeConfig";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {createTestModel} from "../acp-test-utils";
import {codexResponse, connectSession, createThread, cwd, sessionId, type PromptSession} from "./v2-prompt-harness";

vi.mock("../../ModelCatalog", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../ModelCatalog")>(),
    // The model list test reads the options of the session, not the catalog of the app-server.
    readBundledModelCatalog: vi.fn(async () => ({models: []})),
}));

const models = [
    createTestModel({id: "default"}),
    createTestModel({id: "advanced", isDefault: false, additionalSpeedTiers: ["fast"], supportedReasoningEfforts: [
        {reasoningEffort: "medium", description: "Balanced"},
        {reasoningEffort: "high", description: "Thorough"},
    ]}),
    createTestModel({id: "ultra", isDefault: false, serviceTiers: [
        {id: "priority", name: "Fast", description: "Faster responses"},
        {id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work."},
    ]}),
];

describe.each([1, 2] as const)("ACP v%s session options", version => {
    const idKey = version === 1 ? "id" : "configId";
    const idValue = (configId: string, value: string) => ({
        configId, value, ...(version === 2 ? {type: "id"} : {}),
    });
    let h: PromptSession;

    async function connect(options: Parameters<typeof connectSession>[1] = {}) {
        const start = vi.fn(async () => ({...codexResponse("thread/start") as object, model: "default"}));
        const resume = vi.fn(async () => ({...codexResponse("thread/resume") as object, model: "advanced"}));
        h = await connectSession(version, {
            openSession: false,
            ...options,
            codexResponses: {
                "model/list": async () => ({data: models, nextCursor: null}),
                "thread/start": start,
                "thread/resume": resume,
                "thread/read": async () => ({thread: {
                    ...createThread(), model: "advanced", reasoningEffort: "medium", status: {type: "active", activeFlags: []},
                }}),
                "thread/fork": async () => ({
                    ...codexResponse("thread/start") as object, thread: {...createThread(), id: "fork-id"}, model: "default",
                }),
            },
        });
        return {start, resume};
    }

    afterEach(() => h?.connection.close());

    it("previews new and stored options without opening a thread or sending session updates", async () => {
        const {start, resume} = await connect();
        const fresh = await h.request("session/options", {cwd, additionalDirectories: null, sessionId: null});
        const stored = await h.request("session/options", {cwd, sessionId});
        expect(fresh.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "default"}));
        expect(stored.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "advanced"}));
        expect(stored.configOptions).toContainEqual(expect.objectContaining({
            [idKey]: "fast-mode", type: version === 2 ? "boolean" : "select",
        }));
        expect(start).not.toHaveBeenCalled();
        expect(resume).not.toHaveBeenCalled();
        expect(h.scopedUpdates).toEqual([]);

        const created = await h.request("session/new", {cwd, mcpServers: [], configOptions: null});
        expect(fresh.configOptions).toEqual(created.configOptions);
        if (version === 1) {
            expect(fresh.modes).toEqual(created.modes);
            expect(fresh).not.toHaveProperty("availableCommands");
        } else {
            expect(fresh).not.toHaveProperty("modes");
            expect(fresh.availableCommands).toContainEqual(expect.objectContaining({name: "review"}));
            for (const command of fresh.availableCommands) expect(created.availableCommands).toContainEqual(command);
        }
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), model: "default"}}));
        h.setCodexResponse("thread/resume", async () => ({...codexResponse("thread/resume") as object, model: "default"}));
        const updated = await h.request("session/set_config_option", {sessionId, ...idValue("mode", "read-only")});
        const active = await h.request("session/options", {cwd, sessionId});
        expect(active.configOptions).toEqual(updated.configOptions);
        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(restored.configOptions).toEqual(active.configOptions);
    });

    it("previews a new session on the default model of a model list, as session/new starts it", async () => {
        // Codex's default model is listed, but not first.
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({object: "list", x_air: {v: 1}, data: [
            {id: "vendor/advanced", object: "model", x_air: {v: 1, key: "advanced", behavesAs: "advanced"}},
            {id: "default", object: "model", x_air: {v: 1, key: "default"}},
        ]}, {headers: {"X-Air-Model-List-Revision": "1"}})));
        onTestFinished(() => void vi.unstubAllGlobals());
        await connect();
        await h.request("providers/set", {
            providerId: OPENAI_PROVIDER_ID, apiType: "openai", baseUrl: "https://gateway.example/v1/", headers: {},
        });

        const fresh = await h.request("session/options", {cwd});
        const created = await h.request("session/new", {cwd, mcpServers: []});

        expect(fresh.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "vendor/advanced"}));
        expect(fresh.configOptions).toEqual(created.configOptions);
    });

    it("returns Resource not found for an unknown session", async () => {
        await connect();
        h.setCodexResponse("thread/read", async () => { throw new Error("no rollout found for thread id missing"); });
        await expect(h.request("session/options", {cwd, sessionId: "missing"})).rejects.toMatchObject({code: -32002});
    });

    it("retains a live model with its effective effort while the catalog offers it", async () => {
        await connect();
        const efforts = models[1]!.supportedReasoningEfforts;
        h.setCodexResponse("model/list", async () => ({
            data: [{...models[0]!, supportedReasoningEfforts: efforts}, models[1]], nextCursor: null,
        }));
        h.setCodexResponse("thread/start", async () => ({
            ...codexResponse("thread/start") as object, model: "default", reasoningEffort: "high",
        }));
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), model: "default", reasoningEffort: "medium"}}));
        h.setCodexResponse("thread/resume", async () => ({
            ...codexResponse("thread/resume") as object, model: "default", reasoningEffort: "medium",
        }));
        const selected = await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [idValue("model", "advanced")],
        });
        expect(selected.configOptions).toContainEqual(expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}));
        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(restored.configOptions).toEqual(selected.configOptions);

        h.setCodexResponse("model/list", async () => ({data: [models[0]], nextCursor: null}));
        const preview = await h.request("session/options", {cwd, sessionId});
        expect(preview.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "default"}));
        expect((await h.request("session/resume", {cwd, sessionId, mcpServers: []})).configOptions).toEqual(preview.configOptions);
    });

    it("gives a restored thread the default effort of its model when the model lacks the saved effort", async () => {
        await connect();
        // `default` offers only `medium`.
        const saved = {model: "default", reasoningEffort: "high"};
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), ...saved, status: {type: "active", activeFlags: []},
        }}));
        h.setCodexResponse("thread/resume", async () => ({...codexResponse("thread/resume") as object, ...saved}));

        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});

        expect(restored.configOptions).toContainEqual(expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "medium"}));
        expect((await h.request("session/options", {cwd, sessionId})).configOptions).toEqual(restored.configOptions);
    });

    it.each([
        {model: "advanced", tier: "fast", initialValue: version === 1 ? "on" : true, expectedValue: version === 1 ? "on" : true},
        {model: "ultra", tier: "ultrafast", initialValue: "ultrafast", expectedValue: "ultrafast"},
    ])("retains the selected $tier speed tier across a resume while the model hides it", async ({model, initialValue, expectedValue}) => {
        await connect();
        await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [idValue("model", model), typeof initialValue === "boolean"
                ? {configId: "fast-mode", type: "boolean", value: initialValue} : idValue("fast-mode", initialValue)],
        });
        const setModel = (model: string) => h.request("session/set_config_option", {sessionId, ...idValue("model", model)});
        await setModel("default");
        const resumed = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(resumed.configOptions).not.toContainEqual(expect.objectContaining({[idKey]: "fast-mode"}));
        const switched = await setModel(model);
        const selected = expect.objectContaining({[idKey]: "fast-mode", currentValue: expectedValue});
        expect(switched.configOptions).toContainEqual(selected);
        expect((await h.request("session/resume", {cwd, sessionId, mcpServers: []})).configOptions).toContainEqual(selected);
    });

    it("resolves workspace settings and returns boolean options to a capable client", async () => {
        await connect({v1ClientCapabilities: {session: {configOptions: {boolean: {}}}}});
        const project = "/another/workspace";
        const config = {
            model: "advanced", model_reasoning_effort: "high", service_tier: "priority", default_permissions: "dev",
        };
        const workspaceConfig = vi.fn(async () => ({config}));
        const profiles = vi.fn(async () => ({data: [{id: "dev", allowed: true}], nextCursor: null}));
        h.setCodexResponse("config/read", workspaceConfig);
        h.setCodexResponse("permissionProfile/list", profiles);
        const response = await h.request("session/options", {cwd: project, additionalDirectories: ["/shared"]});
        expect(workspaceConfig).toHaveBeenCalledWith(expect.objectContaining({cwd: project}));
        expect(profiles).toHaveBeenCalledWith(expect.objectContaining({cwd: project}));
        expect(response.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
            expect.objectContaining({[idKey]: "fast-mode", type: "boolean", currentValue: true}),
            expect.objectContaining({[idKey]: "mode", currentValue: "permission-profile:dev"}),
        ]));
        // A cold resume supplies an explicit provider, so the workspace model and effort win.
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), model: "default", reasoningEffort: "medium", status: {type: "notLoaded"},
        }}));
        expect(await h.request("session/options", {cwd: project, sessionId})).toEqual(response);
        h.setCodexResponse("config/read", async () => ({config: {...config, features: {fast_mode: false}}}));
        const standard = await h.request("session/options", {cwd: project});
        expect(standard.configOptions).toContainEqual(expect.objectContaining({[idKey]: "fast-mode", currentValue: false}));
    });

    it("offers Ultrafast in the Speed select and switches between tiers cleanly", async () => {
        await connect({v1ClientCapabilities: {session: {configOptions: {boolean: {}}}}});
        const speedSelect = (currentValue: "off" | "fast" | "ultrafast") => expect.arrayContaining([
            expect.objectContaining({
                [idKey]: "fast-mode", type: "select", currentValue, category: "speed", name: "Speed",
                options: expect.arrayContaining([
                    expect.objectContaining({value: "off", name: "Standard"}),
                    expect.objectContaining({value: "fast", name: "Fast"}),
                    expect.objectContaining({
                        value: "ultrafast", name: "Ultrafast",
                        description: "The fastest available responses for latency-sensitive work.",
                    }),
                ]),
            }),
        ]);
        const config = {model: "ultra", service_tier: "ultrafast"};
        h.setCodexResponse("config/read", async () => ({config}));
        expect((await h.request("session/options", {cwd})).configOptions).toEqual(speedSelect("ultrafast"));
        h.setCodexResponse("config/read", async () => ({config: {...config, features: {ultrafast_mode: false}}}));
        expect((await h.request("session/options", {cwd})).configOptions).toEqual(speedSelect("off"));

        const created = await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [
                idValue("model", "ultra"), idValue("fast-mode", "ultrafast"),
            ],
        });
        expect(created.configOptions).toEqual(speedSelect("ultrafast"));
        const set = (value: "off" | "fast" | "ultrafast") =>
            h.request("session/set_config_option", {sessionId, ...idValue("fast-mode", value)});
        expect((await set("fast")).configOptions).toEqual(speedSelect("fast"));
        expect((await set("ultrafast")).configOptions).toEqual(speedSelect("ultrafast"));
        expect((await set("off")).configOptions).toEqual(speedSelect("off"));

        const fastOnly = await h.request("session/set_config_option", {sessionId, ...idValue("model", "advanced")});
        expect(fastOnly.configOptions).toContainEqual(expect.objectContaining({[idKey]: "fast-mode", type: "boolean"}));
    });

    it("previews the unnamed mode selected by a sandbox override over a configured permission profile", async () => {
        await connect({codexConfig: {sandbox_mode: "read-only"}});
        h.setCodexResponse("config/read", async () => ({config: {default_permissions: "dev"}}));
        h.setCodexResponse("permissionProfile/list", async () => ({data: [{id: "dev", allowed: true}], nextCursor: null}));
        const preview = await h.request("session/options", {cwd});
        const setup = await h.request("session/new", {cwd, mcpServers: []});
        expect(preview.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "agent"}));
        expect(preview.configOptions).toEqual(setup.configOptions);
    });

    it.each([
        {trust: "trusted", disabledReason: null, model: "advanced", fast: true},
        {trust: "untrusted", disabledReason: `${cwd} is marked as untrusted in the effective configuration.`, model: "default", fast: false},
        {trust: "unset", disabledReason: `To load project-local config, add ${cwd} as a trusted project in config.toml.`, model: "advanced", fast: true},
        {trust: "disabled for another reason", disabledReason: "Project settings disabled by policy.", model: "default", fast: false},
    ])("previews the effective project layer when inherited trust is $trust", async ({disabledReason, model, fast}) => {
        await connect();
        h.setCodexResponse("model/list", async () => ({data: [
            {...models[1], id: "default", model: "default", isDefault: true}, models[1],
        ], nextCursor: null}));
        h.setCodexResponse("config/read", async () => ({config: {model: "default"}, layers: [
            {name: {type: "sessionFlags"}, config: {model_reasoning_effort: "high"}},
            {name: {type: "project", dotCodexFolder: cwd + "/sub/.codex"}, disabledReason,
                config: {model: "advanced", model_reasoning_effort: "medium", service_tier: "priority"}},
        ]}));
        const preview = await h.request("session/options", {cwd: cwd + "/sub/child", additionalDirectories: [cwd]});
        expect(preview.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: model}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
            expect.objectContaining({[idKey]: "fast-mode", currentValue: version === 2 ? fast : fast ? "on" : "off"}),
        ]));
    });

    it.each([false, true])("reports an archived thread with separate archive support %s", async indexed => {
        const capabilities = {_meta: {jetbrains: {air: {version: 1, capabilities: ["sessionIndex"]}}}};
        await connect(indexed ? {v1ClientCapabilities: capabilities, clientCapabilities: capabilities} : {});
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), path: "/codex/archived_sessions/session.jsonl",
        }}));
        await expect(h.request("session/options", {cwd, sessionId})).rejects.toMatchObject(
            indexed ? {code: -32600, data: {reason: "archived", sessionId}} : {code: -32002},
        );
    });

    it.each(["session/new", "session/resume", "session/fork", ...(version === 1 ? ["session/load"] : [])])(
        "%s applies values in order and returns the resulting settings", async method => {
            await connect();
            const response = await h.request(method, {
                cwd, mcpServers: [], ...(method === "session/new" ? {} : {sessionId}),
                configOptions: [
                    idValue("model", "advanced"),
                    idValue("reasoning_effort", "high"),
                    idValue("mode", "read-only"),
                    version === 1 ? idValue("fast-mode", "on") : {configId: "fast-mode", type: "boolean", value: true},
                ],
            });
            expect(response.configOptions).toEqual(expect.arrayContaining([
                expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
                expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
                expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}),
                expect.objectContaining({[idKey]: "fast-mode", currentValue: version === 1 ? "on" : true}),
            ]));
            if (version === 1) expect(response.modes.currentModeId).toBe("read-only");
            expect(h.scopedUpdates.map(({update}) => update.sessionUpdate)).not.toContain("config_option_update");
        },
    );

    it("skips stale selections and runtime refusals, then continues applying later entries", async () => {
        await connect();
        const refused = vi.fn(async () => { throw new Error("Settings refused by Codex"); });
        h.setCodexResponse("thread/settings/update", refused);
        const response = await h.request("session/new", {cwd, mcpServers: [], configOptions: [
            idValue("unknown", "stale"),
            idValue("reasoning_effort", "high"), // Only available after selecting advanced.
            {configId: "mode", type: "boolean", value: true},
            {configId: LODY_PLAN_MODE_CONFIG_ID, type: "boolean", value: true},
            idValue("model", "advanced"),
        ]});
        expect(refused).toHaveBeenCalledOnce();
        expect(response.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "medium"}),
            expect.objectContaining({[idKey]: LODY_PLAN_MODE_CONFIG_ID, currentValue: false}),
        ]));
    });

    it("rejects malformed and duplicate values before creating a thread", async () => {
        const {start} = await connect();
        for (const configOptions of [
            "bad", [null], [{type: "id", value: "missing-key"}], [{configId: "mode", type: "boolean", value: "yes"}],
            [idValue("unknown", "one"), idValue("unknown", "two")],
            ...(version === 2 ? [[{configId: "mode", value: "read-only"}], [{configId: "mode", type: "text", value: "read-only"}]] : []),
        ]) {
            await expect(h.request("session/new", {cwd, mcpServers: [], configOptions}))
                .rejects.toMatchObject({code: -32602});
        }
        expect(start).not.toHaveBeenCalled();
    });

    it("publishes _meta.lody.modelCapabilities to Lody clients and applies startup sessionConfig before thread/resume", async () => {
        const lodyCapabilities = {_meta: {lody: {elicitation: {version: 1}}}};
        const {resume} = await connect({
            v1ClientCapabilities: lodyCapabilities,
            clientCapabilities: lodyCapabilities,
        });
        const expectedModels = {
            default: {effortValues: ["medium"], fastMode: false},
            advanced: {effortValues: ["medium", "high"], fastMode: true},
            ultra: {effortValues: ["medium"], fastMode: true, speedTiers: ["fast", "ultrafast"]},
        };

        const optionsRes = await h.request("session/options", {cwd, additionalDirectories: null, sessionId: null});
        expect(optionsRes._meta).toEqual({
            lody: {modelCapabilities: {version: 1, models: expectedModels}},
        });

        const newRes = await h.request("session/new", {cwd, mcpServers: []});
        expect(newRes._meta).toEqual({
            lody: {modelCapabilities: {version: 1, models: expectedModels}},
        });

        const resumeRes = await h.request("session/resume", {
            cwd,
            sessionId,
            mcpServers: [],
            _meta: {
                "ai.lody/session_config": {
                    version: 1,
                    modelId: "advanced",
                    configOptionValues: {reasoning_effort: "high"},
                },
            },
        });
        expect(resume).toHaveBeenCalledWith(expect.objectContaining({
            config: expect.objectContaining({
                model: "advanced",
                model_reasoning_effort: "high",
            }),
        }));
        expect(resumeRes._meta).toEqual({
            lody: {modelCapabilities: {version: 1, models: expectedModels}},
        });
    });
});
