#!/usr/bin/env node
import { createInterface } from "node:readline";
import { handleWikiMcpRpcMessage } from "../server/wiki/mcp-http-server.js";
import { SharedWikiStore } from "../server/wiki/store.js";

const wikiRoot = process.env.RSI_WIKI_ROOT ?? "~/.rsi-wiki";
const store = new SharedWikiStore(wikiRoot);

async function main() {
  await store.init();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        const reply = await handleWikiMcpRpcMessage(msg, () => store);
        if (reply !== null) {
          process.stdout.write(`${JSON.stringify(reply)}\n`);
        }
      } catch (error) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: error instanceof Error ? error.message : String(error),
            },
          })}\n`,
        );
      }
    })();
  });
}

main().catch((error) => {
  console.error("[rsi-wiki-mcp] Fatal startup error:", error);
  process.exit(1);
});
