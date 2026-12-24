#!/usr/bin/env node
// One-command lifecycle for the Sparra HTTP bridge LaunchAgent: `install [--rotate-token]` / `update`
// / `remove`. Auto-derives the plist (node/bin/cwd/log/config paths), generates + preserves a
// crypto-random Bearer token, seeds ~/.sparra/bridge.yaml once, and (re)loads it via launchctl —
// handing the token to you ONCE on stdout. Thin tsx launcher over `conductors/http/setup.ts`, which
// forwards argv to the single `runSetup` choke point. Runs the TypeScript via tsx (no build step) as
// an async child whose termination signals are forwarded (see lib/launch.mjs).
import { fromBin, launch, tsxBin } from "./lib/launch.mjs";

launch(tsxBin(import.meta.url), [fromBin(import.meta.url, "../conductors/http/setup.ts"), ...process.argv.slice(2)]);
