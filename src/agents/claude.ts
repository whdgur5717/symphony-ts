import crypto from "node:crypto"
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { Logger } from "../logger.js"
import type { AgentConfig, AgentContext, AgentEvent, AgentHandle } from "../types.js"
import type { AgentAdapter } from "../interfaces.js"

const DEFAULT_ALLOWED_TOOLS = [
	"Read",
	"Write",
	"Edit",
	"Glob",
	"Grep",
	"Bash(git:*)",
	"Bash(gh:*)",
	"Bash(ls:*)",
	"Bash(mkdir:*)",
	"Bash(cat:*)",
]

function extractText(content: unknown): string {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.filter((b: { type: string }) => b.type === "text")
			.map((b: { text?: string }) => b.text ?? "")
			.join("")
	}
	return JSON.stringify(content)
}

interface ToolUseBlock {
	type: string
	name?: string
	input?: Record<string, unknown>
}

function extractToolUses(content: unknown): ToolUseBlock[] {
	if (!Array.isArray(content)) return []
	return content.filter((b: { type: string }) => b.type === "tool_use")
}

function summarizeToolInput(name: string, input: Record<string, unknown> | undefined): string {
	if (!input) return ""
	switch (name) {
		case "Read":
			return String(input.file_path ?? "")
		case "Write":
			return String(input.file_path ?? "")
		case "Edit":
			return String(input.file_path ?? "")
		case "Glob":
			return String(input.pattern ?? "")
		case "Grep":
			return String(input.pattern ?? "")
		case "Bash": {
			const cmd = String(input.command ?? "")
			return cmd.length > 200 ? cmd.slice(0, 200) + "..." : cmd
		}
		case "Skill":
			return String(input.skill ?? "")
		case "Agent": {
			const parts = [input.subagent_type, input.description].filter(Boolean)
			return parts.length > 0 ? parts.join(" — ") : ""
		}
		case "ToolSearch":
			return String(input.query ?? "")
		default: {
			const keys = Object.keys(input)
			if (keys.length === 0) return ""
			const first = String(input[keys[0]] ?? "")
			return first.length > 100 ? first.slice(0, 100) + "..." : first
		}
	}
}

export class ClaudeAdapter implements AgentAdapter {
	private readonly config: AgentConfig
	private readonly logger: Logger

	constructor(config: AgentConfig, logger: Logger) {
		this.config = config
		this.logger = logger.child({ agent: "claude" })
	}

	run(ctx: AgentContext): AgentHandle {
		const sessionId = crypto.randomUUID()
		const controller = new AbortController()

		const timeoutId = setTimeout(() => {
			this.logger.warn("timeout reached, aborting", {
				sessionId,
				issue_id: ctx.issue.id,
				issue_identifier: ctx.issue.identifier,
				timeout_ms: ctx.timeout_ms,
			})
			controller.abort()
		}, ctx.timeout_ms)

		const env = { ...process.env }
		delete env.CLAUDECODE

		const sdkQuery = query({
			prompt: ctx.prompt,
			options: {
				cwd: ctx.workspace_path,
				abortController: controller,
				allowedTools: DEFAULT_ALLOWED_TOOLS,
				permissionMode: "bypassPermissions",
				allowDangerouslySkipPermissions: true,
				settingSources: ["project"],
				maxTurns: this.config.max_turns,
				env,
			},
		})

		this.logger.info("started claude sdk query", {
			sessionId,
			issue_id: ctx.issue.id,
			issue_identifier: ctx.issue.identifier,
			cwd: ctx.workspace_path,
		})

		const issueId = ctx.issue.id
		const issueIdentifier = ctx.issue.identifier
		const logger = this.logger

		async function* generateEvents(): AsyncGenerator<AgentEvent> {
			yield { type: "started", sessionId }

			let hasResult = false
			try {
				for await (const msg of sdkQuery) {
					const events = [...mapMessage(msg, issueId, issueIdentifier, logger)]
					for (const event of events) {
						if (event.type === "completed" || event.type === "failed") {
							hasResult = true
						}
						yield event
					}
				}
			} catch (err) {
				hasResult = true
				if (controller.signal.aborted) {
					yield { type: "failed", error: "timeout or aborted" }
				} else {
					yield { type: "failed", error: String(err) }
				}
			} finally {
				clearTimeout(timeoutId)
			}

			if (!hasResult) {
				yield {
					type: "failed",
					error: controller.signal.aborted ? "timeout or aborted" : "agent ended without result",
				}
			}
		}

		const kill = async (): Promise<void> => {
			controller.abort()
			clearTimeout(timeoutId)
		}

		return { events: generateEvents(), kill }
	}
}

function* mapMessage(
	msg: SDKMessage,
	issueId: string,
	issueIdentifier: string,
	logger: Logger,
): Generator<AgentEvent> {
	const ctx = { issue_id: issueId, issue_identifier: issueIdentifier }

	switch (msg.type) {
		case "assistant": {
			const text = extractText(msg.message.content)
			if (text) {
				logger.info("assistant", {
					...ctx,
					content: text.length > 200 ? text.slice(0, 200) + "..." : text,
				})
				yield { type: "progress", message: text }
			}
			for (const toolBlock of extractToolUses(msg.message.content)) {
				const toolName = toolBlock.name ?? "unknown"
				const input = summarizeToolInput(toolName, toolBlock.input)
				logger.info("tool_use", {
					...ctx,
					tool: toolName,
					input: input || undefined,
				})
				yield { type: "progress", message: input ? `tool: ${toolName} ${input}` : `tool: ${toolName}` }
			}
			break
		}
		case "result": {
			const usage = msg.usage
			yield {
				type: "metrics",
				tokens: {
					input_tokens: usage.input_tokens,
					output_tokens: usage.output_tokens,
				},
			}
			if (msg.subtype === "success") {
				logger.info("completed", {
					...ctx,
					sessionId: msg.session_id,
					input_tokens: usage.input_tokens,
					output_tokens: usage.output_tokens,
				})
				yield { type: "completed" }
			} else {
				const error = msg.errors.join("; ") || `agent error: ${msg.subtype}`
				logger.error("failed", {
					...ctx,
					error,
					sessionId: msg.session_id,
				})
				yield { type: "failed", error }
			}
			break
		}
		default:
			logger.debug("sdk event", { ...ctx, type: msg.type })
			break
	}
}
