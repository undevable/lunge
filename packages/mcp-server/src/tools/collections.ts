import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { writeFileSync } from "node:fs";
import { listCollectionFiles, loadCollection, runCollection } from "../collections.js";
import { toJUnitXml } from "../junit.js";
import type { Session } from "../session.js";
import { fileErrorMessage, resolveDirPath, resolveReadPath, resolveWritePath, workspaceRoot } from "../workspacePaths.js";

export function registerCollectionTools(server: McpServer, session: Session): void {
  server.registerTool(
    "list_collections",
    {
      title: "List collections",
      description: "Find collection files (.yaml/.yml/.json) under a directory in the workspace.",
      inputSchema: {
        dir: z.string().optional().describe("Directory to scan, inside the workspace. Defaults to the workspace root."),
      },
    },
    async ({ dir }) => {
      let root: string;
      let scanDir: string;
      try {
        root = workspaceRoot();
        scanDir = dir ? resolveDirPath(dir, root) : root;
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: `list_collections failed: ${fileErrorMessage(e)}` }] };
      }
      const files = listCollectionFiles(scanDir, root);
      const items: Array<{ path: string; name?: string; steps: number } | { path: string; error: string }> = [];
      for (const path of files) {
        try {
          const col = loadCollection(path);
          // Only include files that look like a real collection (have a `steps` array).
          // This filters out package.json, tsconfig.json, random YAML configs, etc.
          if (!Array.isArray(col.steps)) continue;
          items.push({ path, name: col.name, steps: col.steps.length });
        } catch {
          // Skip unparseable files silently — they're not collections.
        }
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(items, null, 2) }] };
    },
  );

  server.registerTool(
    "run_collection",
    {
      title: "Run a collection",
      description: "Run declarative collection file (inside the workspace). Threads extracted vars between steps. Optional JUnit XML export.",
      inputSchema: {
        path: z.string().describe("Path to the collection file."),
        env: z.string().optional().describe("Environment to resolve variables from."),
        only: z.array(z.string()).optional().describe("Only run steps with these ids."),
        tags: z.array(z.string()).optional().describe("Only run steps having any of these tags."),
        junitPath: z.string().optional().describe("Write a JUnit XML report to this .xml path inside the workspace."),
      },
    },
    async ({ path, env, only, tags, junitPath }) => {
      // Resolve paths and load the file first, so file and parser errors are reported without
      // echoing file contents. Errors from running the steps keep their own messages.
      let collection: ReturnType<typeof loadCollection>;
      let junitOut: string | undefined;
      try {
        const root = workspaceRoot();
        collection = loadCollection(resolveReadPath(path, root));
        if (junitPath) junitOut = resolveWritePath(junitPath, root, [".xml"]);
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: `run_collection failed: ${fileErrorMessage(e)}` }] };
      }
      try {
        const report = await runCollection(session, path, { env, only, tags, collection });
        if (junitOut) writeFileSync(junitOut, toJUnitXml(report), "utf8");
        return { content: [{ type: "text" as const, text: JSON.stringify(session.redact(report), null, 2) }] };
      } catch (e) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `run_collection failed: ${e instanceof Error ? e.message : String(e)}` }],
        };
      }
    },
  );
}
