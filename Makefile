# Sparra — developer tasks. Run `make` (or `make help`) to list targets.
MARKETPLACE  := sparra-skills
PLUGIN       := sparra@sparra-skills
BRIDGE_LABEL := com.sparra.bridge
BRIDGE_PLIST := $(HOME)/Library/LaunchAgents/$(BRIDGE_LABEL).plist

.DEFAULT_GOAL := help
.PHONY: help link setup-claude setup-agy \
	update-plugin update-agy install-mods mods-check agy-check \
	bridge-install bridge-update bridge-remove bridge-status bridge-logs bridge-token \
	typecheck test check version bump-version

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | \
		awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2}'

# ── One-time host setup ────────────────────────────────────────────────────────────────

link: ## npm install + npm link (exposes the `sparra` + `sparra-run-mcp` bins on PATH)
	npm install
	npm link

## Registration steps tolerate "already exists" so re-running is safe.
setup-claude: ## One-time Claude Code setup: sparra-run MCP + marketplace + plugin (/sparra-loop)
	-claude mcp add sparra-run --scope user -- sparra-run-mcp
	-claude plugin marketplace add "$(CURDIR)"
	claude plugin install $(PLUGIN)
	@echo "✓ Claude Code ready — open a project and type /sparra-loop."

setup-agy: ## One-time Antigravity (agy) setup: build + install the sparra plugin (/sparra-loop, MCP, hooks)
	@tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	./node_modules/.bin/tsx conductors/agy/buildPlugin.ts --out "$$tmp/sparra" && \
	agy plugin install "$$tmp/sparra"
	@echo "✓ Antigravity (agy) ready — open a project and run /sparra-loop."

# ── Plugin refresh (after content changes) ─────────────────────────────────────────────

## Re-snapshot the installed Sparra plugin (skill + agents) from the COMMITTED repo,
## then remind you to restart. The directory marketplace caches a git commit, so commit
## (and land on the branch the marketplace resolves, i.e. main) BEFORE running this.
update-plugin: ## Refresh the installed sparra plugin/skills from the repo's committed state
	claude plugin marketplace update $(MARKETPLACE)
	claude plugin update $(PLUGIN)
	@echo "↻ Re-snapshotted. Start a FRESH Claude Code session to load the changes."

update-agy: ## Rebuild and reinstall the Antigravity (agy) sparra plugin from this checkout
	@tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	./node_modules/.bin/tsx conductors/agy/buildPlugin.ts --out "$$tmp/sparra" && \
	agy plugin install "$$tmp/sparra"
	@echo "↻ Reinstalled. Start a FRESH agy session to load the changes."

MODS := sparra-loop-guard sparra-loop-discipline sparra-loop-companion

install-mods: ## Install the optional Claude Code mods (mods/) from this checkout's marketplace
	-claude plugin marketplace add "$(CURDIR)"
	@for m in $(MODS); do claude plugin install $$m@$(MARKETPLACE) || exit 1; done
	@echo "✓ Mods installed — they load in a fresh Claude Code session (edits: /reload-plugins)."

mods-check: ## Validate + test every Claude Code mod (needs the claude CLI; not part of npm test)
	@for m in $(MODS); do claude plugin validate mods/$$m && claude plugin test mods/$$m || exit 1; done

agy-check: ## Stage the Antigravity (agy) plugin to a temp dir and run `agy plugin validate --strict`
	@tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	./node_modules/.bin/tsx conductors/agy/buildPlugin.ts --out "$$tmp/sparra" && \
	agy plugin validate --strict "$$tmp/sparra"

# ── HTTP bridge launchd service (macOS LaunchAgent) ────────────────────────────────────

## One command: bin/sparra-bridge-setup.mjs auto-derives the plist (node/bin/working-dir/log/
## config paths), generates a crypto-random Bearer token (preserved on re-install unless
## ROTATE=1), seeds ~/.sparra/bridge.yaml once, writes the plist mode 0600, loads it via
## launchctl, and prints the token to you ONCE. No manual placeholder editing.
bridge-install: ## Install + load the bridge LaunchAgent (auto-renders the plist, hands you the token; ROTATE=1 to rotate)
	@node bin/sparra-bridge-setup.mjs install $(if $(ROTATE),--rotate-token,)

bridge-update: ## Restart the bridge service (unload + load, picks up new code/config)
	@node bin/sparra-bridge-setup.mjs update

bridge-remove: ## Unload the bridge service and delete its plist (keeps ~/.sparra/bridge.yaml)
	@node bin/sparra-bridge-setup.mjs remove

bridge-status: ## Show the bridge service's launchd status
	@launchctl list | grep $(BRIDGE_LABEL) || echo "$(BRIDGE_LABEL): not loaded"

bridge-logs: ## Tail the bridge's stdout/stderr logs (paths read from the installed plist)
	@out=$$(/usr/libexec/PlistBuddy -c 'Print StandardOutPath' "$(BRIDGE_PLIST)"); \
	err=$$(/usr/libexec/PlistBuddy -c 'Print StandardErrorPath' "$(BRIDGE_PLIST)"); \
	tail -f "$$out" "$$err"

bridge-token: ## Generate a bridge Bearer token (paste into the plist + your client env)
	@openssl rand -hex 32

# ── Quality gates ──────────────────────────────────────────────────────────────────────

typecheck: ## tsc --noEmit
	npm run typecheck

test: ## vitest run
	npm test

check: typecheck test ## typecheck + test (run before committing)

# ── Versioning ───────────────────────────────────────────────────────────────────────────
# Calendar versions, YYYY.WW.N (ISO week-year, ISO week, release in that week). VERSION=… overrides the next
# number; TODAY=YYYY-MM-DD pretends another date. The GitHub release tag is the same number, no `v`.

version: ## Print the current and next calendar version (YYYY.WW.N); writes nothing
	@TODAY="$(TODAY)" bash scripts/bump-version.sh --print

bump-version: ## Write the next calendar version into package.json + package-lock.json [VERSION=…]
	@VERSION="$(VERSION)" TODAY="$(TODAY)" bash scripts/bump-version.sh
