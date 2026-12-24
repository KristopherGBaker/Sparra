#!/usr/bin/env node
// HTTP bridge entrypoint: starts the remote conductor host (`conductors/http`) that lets a
// Tailscale-connected agent trigger `sparra` phases and role-runs on this machine, with the
// holdout wall enforced server-side. Runs the TypeScript via tsx (no build step) as an async child
// whose termination signals are forwarded (see lib/launch.mjs).
import { fromBin, launch, tsxBin } from "./lib/launch.mjs";

launch(tsxBin(import.meta.url), [fromBin(import.meta.url, "../conductors/http/server.ts"), ...process.argv.slice(2)]);
