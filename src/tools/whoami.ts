import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

export function registerWhoami(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_whoami",
    {
      title: "Clocknext: identify workspace",
      description: [
        "Identify the Clocknext organisation behind the configured API key, and whether it is a 'sandbox' (a disposable staging organisation) or the 'live' organisation.",
        "",
        "Rules:",
        "- Call FIRST to confirm you are pointed at the intended workspace before recording any real usage.",
        "- The answer includes `apiKey.access`: `FULL_ACCESS` or `READ_ONLY`. A read-only key (`READ_ONLY`) reads everything but cannot change data: every tool that creates, updates, archives or deletes is refused with a 403 (ReadOnlyKeyError) and a retry fails the same way. When it is `READ_ONLY`, tell the user before offering any change, and ask for the organisation's full-access key.",
      ].join("\n"),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return jsonResult(await cnk.workspace.me());
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
