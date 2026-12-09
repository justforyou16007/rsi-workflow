#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWikiMcpServer } from "../server/wiki/mcp-http-server.js";
import { SharedWikiStore } from "../server/wiki/store.js";

const wikiRoot = process.env.RSI_WIKI_ROOT ?? "~/.rsi-wiki";
const store = new SharedWikiStore(wikiRoot);

async function main() {
  await store.init();
  const server = createWikiMcpServer(() => store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("[rsi-wiki-mcp] Fatal startup error:", error);
  process.exit(1);
});
