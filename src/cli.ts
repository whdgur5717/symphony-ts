#!/usr/bin/env node

import { loadWorkflow, watchWorkflow } from "./workflow.js"
import { resolveConfig } from "./config.js"
import { createLogger } from "./logger.js"
import { WorkspaceManager } from "./workspace.js"
import { Orchestrator } from "./orchestrator.js"
import { createServer } from "./server.js"
import { GitHubTracker } from "./trackers/github.js"
import { ClaudeAdapter } from "./agents/claude.js"
import { CodexAdapter } from "./agents/codex.js"
import type { TrackerAdapter, AgentAdapter } from "./interfaces.js"
import type { SymphonyConfig } from "./types.js"
import type { Logger } from "./logger.js"

function parseArgs(argv: string[]): { workflowPath: string; port: number } {
	let workflowPath = "./WORKFLOW.md"
	let port = 7777
	const args = argv.slice(2)

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--port" && args[i + 1]) {
			port = parseInt(args[i + 1], 10)
			i++
		} else if (!args[i].startsWith("--")) {
			workflowPath = args[i]
		}
	}

	return { workflowPath, port }
}

function createTracker(config: SymphonyConfig, logger: Logger): TrackerAdapter {
	switch (config.tracker.kind) {
		case "github":
			return new GitHubTracker(config.tracker, logger)
		default:
			throw new Error(`Unknown tracker kind: ${config.tracker.kind}`)
	}
}

function createAgent(config: SymphonyConfig, logger: Logger): AgentAdapter {
	switch (config.agent.kind) {
		case "claude":
			return new ClaudeAdapter(config.agent, logger)
		case "codex":
			return new CodexAdapter(config.agent, logger)
		default:
			throw new Error(`Unknown agent kind: ${config.agent.kind}`)
	}
}

async function main(): Promise<void> {
	const { workflowPath, port } = parseArgs(process.argv)
	const logger = createLogger()

	logger.info("Loading workflow", { path: workflowPath })
	const workflow = loadWorkflow(workflowPath)
	const config = resolveConfig(workflow.config)

	const tracker = createTracker(config, logger)
	const agent = createAgent(config, logger)
	const workspaceManager = new WorkspaceManager(config.workspace.root, config.hooks, logger)

	const orchestrator = new Orchestrator(
		tracker,
		agent,
		workspaceManager,
		config,
		workflow.prompt_template,
		workflow.stages,
		logger,
	)

	const server = createServer(orchestrator, logger)

	// Watch for workflow changes
	const watcher = watchWorkflow(workflowPath, (newDef) => {
		try {
			const newConfig = resolveConfig(newDef.config)
			orchestrator.updateConfig(newConfig, newDef.prompt_template, newDef.stages)
			logger.info("Workflow reloaded")
		} catch (err) {
			logger.error("Failed to apply workflow changes", {
				error: String(err),
			})
		}
	})

	// Graceful shutdown
	let shuttingDown = false
	const shutdown = async () => {
		if (shuttingDown) return
		shuttingDown = true
		logger.info("Shutting down...")

		watcher.close()
		await orchestrator.stop()
		server.close()
		process.exit(0)
	}

	process.on("SIGINT", () => shutdown())
	process.on("SIGTERM", () => shutdown())

	server.listen(port, () => {
		logger.info("Dashboard available", {
			url: `http://localhost:${port}`,
		})
	})

	await orchestrator.start()
	logger.info("Symphony started", {
		tracker: config.tracker.kind,
		agent: config.agent.kind,
		maxConcurrent: config.agent.max_concurrent,
		pollInterval: config.polling.interval_ms,
	})
}

main().catch((err) => {
	console.error("Fatal:", err)
	process.exit(1)
})
