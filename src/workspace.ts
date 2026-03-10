import fs from "node:fs"
import path from "node:path"
import { execSync } from "node:child_process"
import type { HooksConfig, Workspace } from "./types.js"
import type { Logger } from "./logger.js"

export function sanitizeKey(identifier: string): string {
	return identifier.replace(/[^A-Za-z0-9._-]/g, "_")
}

export class WorkspaceManager {
	private root: string
	private hooks: HooksConfig
	private logger?: Logger

	constructor(root: string, hooks?: HooksConfig, logger?: Logger) {
		this.root = path.resolve(root)
		this.hooks = hooks ?? {}
		this.logger = logger
	}

	prepare(identifier: string): Workspace {
		const key = sanitizeKey(identifier)
		const wsPath = path.resolve(this.root, key)

		if (!wsPath.startsWith(this.root + path.sep) && wsPath !== this.root) {
			throw new Error(`path_traversal: workspace path escapes root: ${wsPath}`)
		}

		if (wsPath === this.root) {
			throw new Error(`workspace path must not equal root: ${wsPath}`)
		}

		const existed = fs.existsSync(wsPath)
		fs.mkdirSync(wsPath, { recursive: true })

		// Re-validate after creation to defend against symlink attacks
		const realWsPath = fs.realpathSync(wsPath)
		const realRoot = fs.realpathSync(this.root)
		if (!realWsPath.startsWith(realRoot + path.sep)) {
			throw new Error(`path_traversal: resolved workspace path escapes root: ${realWsPath}`)
		}

		const created_now = !existed

		if (created_now) {
			this.logger?.info("workspace created", { key, path: wsPath })
			if (this.hooks.after_create) {
				this.runHook(this.hooks.after_create, wsPath, "after_create")
			}
		}

		if (this.hooks.before_run) {
			this.runHook(this.hooks.before_run, wsPath, "before_run")
		}

		return { path: wsPath, workspace_key: key, created_now }
	}

	exists(identifier: string): boolean {
		const key = sanitizeKey(identifier)
		const wsPath = path.resolve(this.root, key)
		return fs.existsSync(wsPath)
	}

	cleanup(identifier: string): void {
		const key = sanitizeKey(identifier)
		const wsPath = path.resolve(this.root, key)

		if (this.hooks.before_remove) {
			this.runHook(this.hooks.before_remove, wsPath, "before_remove")
		}

		fs.rmSync(wsPath, { recursive: true, force: true })
		this.logger?.info("workspace removed", { key, path: wsPath })
	}

	getPath(identifier: string): string {
		const key = sanitizeKey(identifier)
		return path.resolve(this.root, key)
	}

	runAfterRun(identifier: string): void {
		if (!this.hooks.after_run) return
		const wsPath = this.getPath(identifier)
		try {
			this.runHook(this.hooks.after_run, wsPath, "after_run")
		} catch (err) {
			this.logger?.warn("after_run hook failed", {
				issue: identifier,
				error: String(err),
			})
		}
	}

	private runHook(script: string, cwd: string, name: string): void {
		this.logger?.debug("running hook", { hook: name, cwd })
		execSync(script, { cwd, timeout: this.hooks.timeout_ms ?? 60_000, stdio: "pipe" })
	}
}
