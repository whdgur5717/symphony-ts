import os from "node:os"
import path from "node:path"
import type { SymphonyConfig } from "./types.js"
import { isRecord } from "./types.js"

export function resolveEnvVars(value: unknown): unknown {
	if (typeof value === "string" && value.startsWith("$")) {
		return process.env[value.slice(1)] ?? value
	}
	if (Array.isArray(value)) {
		return value.map(resolveEnvVars)
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value)) {
			out[k] = resolveEnvVars(v)
		}
		return out
	}
	return value
}

export function expandTilde(p: string): string {
	if (p.startsWith("~")) {
		return path.join(os.homedir(), p.slice(1))
	}
	return p
}

export function resolveConfig(raw: Record<string, unknown>): SymphonyConfig {
	const withDefaults = {
		...raw,
		polling: { interval_ms: 30_000, ...(isRecord(raw.polling) ? raw.polling : {}) },
		agent: {
			max_concurrent: 5,
			timeout_ms: 3_600_000,
			max_retries: 5,
			stall_timeout_ms: 300_000,
			max_retry_backoff_ms: 300_000,
			...(isRecord(raw.agent) ? raw.agent : {}),
		},
		workspace: {
			root: "~/symphony_workspaces",
			...(isRecord(raw.workspace) ? raw.workspace : {}),
		},
	}

	const resolved = resolveEnvVars(withDefaults) as SymphonyConfig

	resolved.workspace.root = expandTilde(resolved.workspace.root)

	// Validate required fields
	if (!resolved.tracker?.kind) {
		throw new Error("tracker.kind is required")
	}
	if (resolved.tracker.kind === "github") {
		if (!resolved.tracker.owner) {
			throw new Error("tracker.owner is required when kind=github")
		}
		if (!resolved.tracker.repo) {
			throw new Error("tracker.repo is required when kind=github")
		}
	}
	if (!resolved.agent?.command) {
		throw new Error("agent.command is required")
	}

	// Validate new fields
	if (resolved.agent.stall_timeout_ms < 0) {
		throw new Error("agent.stall_timeout_ms must be >= 0")
	}
	if (resolved.agent.max_retry_backoff_ms <= 0) {
		throw new Error("agent.max_retry_backoff_ms must be > 0")
	}

	return resolved
}

export function reapplyConfig(
	oldConfig: SymphonyConfig,
	newConfig: SymphonyConfig,
): { intervalChanged: boolean; concurrencyChanged: boolean } {
	return {
		intervalChanged: oldConfig.polling.interval_ms !== newConfig.polling.interval_ms,
		concurrencyChanged: oldConfig.agent.max_concurrent !== newConfig.agent.max_concurrent,
	}
}
