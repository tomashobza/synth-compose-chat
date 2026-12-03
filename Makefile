# Entry points CI calls. Each service also works with its native tooling directly.
SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

COMPOSE ?= docker compose
GATEWAY := services/gateway
HISTORY := services/history
MODERATION := services/moderation
WEB := services/web
E2E := e2e

.PHONY: help
help: ## List targets
	@grep -E '^[a-z0-9-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-28s %s\n", $$1, $$2}'

# ---- setup -----------------------------------------------------------------
.PHONY: setup setup-gateway setup-history setup-moderation setup-web setup-e2e
setup: setup-gateway setup-history setup-moderation setup-web setup-e2e ## Install all toolchains' dependencies
setup-gateway: ; cd $(GATEWAY) && pnpm install --frozen-lockfile
setup-history: ; cd $(HISTORY) && go mod download
setup-moderation: ; cd $(MODERATION) && uv sync --frozen
setup-web: ; cd $(WEB) && pnpm install --frozen-lockfile
setup-e2e: ; cd $(E2E) && pnpm install --frozen-lockfile

# ---- lint ------------------------------------------------------------------
.PHONY: lint lint-gateway lint-history lint-moderation lint-web lint-e2e
lint: lint-gateway lint-history lint-moderation lint-web lint-e2e ## Lint every service
lint-gateway: ; cd $(GATEWAY) && pnpm run lint
lint-history: ; cd $(HISTORY) && go vet ./... && go vet -tags integration ./...
lint-moderation: ; cd $(MODERATION) && uv run --frozen ruff check .
lint-web: ; cd $(WEB) && pnpm run lint
lint-e2e: ; cd $(E2E) && pnpm run lint

# ---- format check ----------------------------------------------------------
.PHONY: fmt-check fmt-check-gateway fmt-check-history fmt-check-moderation fmt-check-web fmt-check-e2e fmt
fmt-check: fmt-check-gateway fmt-check-history fmt-check-moderation fmt-check-web fmt-check-e2e ## Check formatting
fmt-check-gateway: ; cd $(GATEWAY) && pnpm run format:check
fmt-check-history:
	@cd $(HISTORY) && out="$$(gofmt -l .)" && if [ -n "$$out" ]; then echo "gofmt needed:"; echo "$$out"; exit 1; fi
fmt-check-moderation: ; cd $(MODERATION) && uv run --frozen ruff format --check .
fmt-check-web: ; cd $(WEB) && pnpm run format:check
fmt-check-e2e: ; cd $(E2E) && pnpm run format:check
fmt: ## Rewrite formatting everywhere
	cd $(GATEWAY) && pnpm run format
	cd $(HISTORY) && gofmt -w .
	cd $(MODERATION) && uv run --frozen ruff format .
	cd $(WEB) && pnpm run format
	cd $(E2E) && pnpm run format

# ---- typecheck -------------------------------------------------------------
.PHONY: typecheck typecheck-gateway typecheck-history typecheck-moderation typecheck-web typecheck-e2e
typecheck: typecheck-gateway typecheck-history typecheck-moderation typecheck-web typecheck-e2e ## Static type checks
typecheck-gateway: ; cd $(GATEWAY) && pnpm run typecheck
typecheck-history: ; cd $(HISTORY) && go build ./... && go test -tags integration -run '^$$' ./... > /dev/null
typecheck-moderation: ; cd $(MODERATION) && uv run --frozen mypy
typecheck-web: ; cd $(WEB) && pnpm run typecheck
typecheck-e2e: ; cd $(E2E) && pnpm run typecheck

# ---- unit tests ------------------------------------------------------------
.PHONY: test test-gateway test-history test-moderation test-web
test: test-gateway test-history test-moderation test-web ## Unit tests (no services needed)
test-gateway: ; cd $(GATEWAY) && pnpm run test
test-history: ; cd $(HISTORY) && go test -race -count=1 ./...
test-moderation: ; cd $(MODERATION) && uv run --frozen pytest
test-web: ; cd $(WEB) && pnpm run test

# ---- integration tests (Postgres + Redis from compose) ---------------------
.PHONY: deps-up test-integration test-gateway-integration test-history-integration
deps-up: ## Start Postgres and Redis and apply migrations
	$(COMPOSE) up -d --wait postgres redis
	$(COMPOSE) run --rm migrations
test-integration: test-gateway-integration test-history-integration ## Integration tests (run `make deps-up` first)
test-gateway-integration: ; cd $(GATEWAY) && pnpm run test:integration
test-history-integration: ; cd $(HISTORY) && go test -race -count=1 -tags integration ./...

# ---- build -----------------------------------------------------------------
.PHONY: build build-gateway build-history build-moderation build-web docker-build
build: build-gateway build-history build-moderation build-web ## Native builds of every service
build-gateway: ; cd $(GATEWAY) && pnpm run build
build-history: ; cd $(HISTORY) && CGO_ENABLED=0 go build -trimpath -o bin/history ./cmd/history
build-moderation: ; cd $(MODERATION) && uv build --wheel --out-dir dist
build-web: ; cd $(WEB) && pnpm run build
docker-build: ## Build every service image
	$(COMPOSE) build

# ---- full stack ------------------------------------------------------------
.PHONY: up down logs e2e migrate-down
up: ## Build and start the whole stack, waiting for health checks
	$(COMPOSE) up -d --build --wait
down: ## Stop the stack and delete its volumes
	$(COMPOSE) down -v --remove-orphans
logs: ; $(COMPOSE) logs -f --tail=100
e2e: ## End-to-end tests against a running stack (`make up` first)
	cd $(E2E) && pnpm run test
migrate-down: ## Roll back every migration
	$(COMPOSE) run --rm migrations -path /migrations -database "postgres://chat:chat@postgres:5432/chat?sslmode=disable" down -all

.PHONY: check
check: lint fmt-check typecheck test build ## Everything that needs no running services
