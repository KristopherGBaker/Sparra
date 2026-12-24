#!/usr/bin/env node
// MCP server entrypoint: exposes the `run_role` tool to a Claude Code session so the
// conductor can run Sparra roles (generator/evaluator/…) on a chosen backend with the
// holdout wall enforced server-side. Runs the TypeScript via tsx (no build step) as an async child
// with inherited stdio, so the client's stdin EOF still ends the server (see lib/launch.mjs).
import { fromBin, launch, tsxBin } from "./lib/launch.mjs";

launch(tsxBin(import.meta.url), [fromBin(import.meta.url, "../src/mcp/runRoleServer.ts"), ...process.argv.slice(2)]);
