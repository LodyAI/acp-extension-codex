import type {CodexAcpClient} from "../CodexAcpClient";
import type {ListMcpServerStatusParams, ListMcpServerStatusResponse, McpServerStatus} from "../app-server/v2";
import {logger} from "../Logger";

type McpServerStatusLister = {
    listMcpServerStatus(params: ListMcpServerStatusParams): Promise<ListMcpServerStatusResponse>;
};

export type ListMcpServerStatusOptions = {
    threadId?: string;
    serverName?: string;
};

/**
 * Returns the status of matching MCP servers. With `threadId`, the status includes the live
 * connection state of that thread; with `serverName`, discovery is scoped to one server.
 * Reads all pages and stops on repeated cursors.
 */
export async function listMcpServerStatus(
    source: CodexAcpClient | McpServerStatusLister,
    options?: string | ListMcpServerStatusOptions,
): Promise<Array<McpServerStatus>> {
    const query = typeof options === "string" ? {threadId: options} : (options ?? {});
    const list = "listMcpServerStatus" in source
        ? (params: ListMcpServerStatusParams) => source.listMcpServerStatus(params)
        : (params: ListMcpServerStatusParams) => source.listMcpServers(params);
    const servers: Array<McpServerStatus> = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
        const page = await list({
            cursor,
            detail: "toolsAndAuthOnly",
            ...(query.threadId === undefined ? {} : {threadId: query.threadId}),
            ...(query.serverName === undefined ? {} : {serverName: query.serverName}),
        });
        servers.push(...page.data);
        cursor = page.nextCursor;
        if (cursor !== null) {
            if (seenCursors.has(cursor)) {
                logger.log(`MCP server status list repeated the cursor ${cursor}`);
                break;
            }
            seenCursors.add(cursor);
        }
    } while (cursor !== null);
    return servers;
}
