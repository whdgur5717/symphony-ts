import { spawn, type ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import type { Logger } from "../logger.js"
import type { AgentConfig, AgentContext, AgentEvent, AgentHandle } from "../types.js"
import type { AgentAdapter } from "../interfaces.js"

interface CodexMessage {
	type: string
	[key: string]: unknown
}

function sendJson(child: ChildProcess, msg: CodexMessage): void {
	child.stdin!.write(JSON.stringify(msg) + "\n")
}

async function readJsonLine(lines: AsyncGenerator<string>): Promise<CodexMessage | null> {
	const result = await lines.next()
	if (result.done) return null
	return JSON.parse(result.value) as CodexMessage
}

export class CodexAdapter implements AgentAdapter {
	private readonly config: AgentConfig
	private readonly logger: Logger

	constructor(config: AgentConfig, logger: Logger) {
		this.config = config
		this.logger = logger.child({ agent: "codex" })
	}

	run(ctx: AgentContext): AgentHandle {
		const sessionId = crypto.randomUUID()
		const maxTurns = this.config.max_turns ?? 1

		const child: ChildProcess = spawn("bash", ["-lc", this.config.command], {
			cwd: ctx.workspace_path,
			stdio: ["pipe", "pipe", "pipe"],
		})

		this.logger.info("spawned codex process", {
			pid: child.pid ?? "unknown",
			sessionId,
			cwd: ctx.workspace_path,
		})

		let killed = false
		let stderrBuf = ""

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString()
		})

		const timeout = setTimeout(() => {
			if (!killed) {
				killed = true
				this.logger.warn("timeout reached, killing process", {
					sessionId,
					timeout_ms: ctx.timeout_ms,
				})
				child.kill("SIGTERM")
			}
		}, ctx.timeout_ms)

		const cleanup = () => {
			clearTimeout(timeout)
		}

		const logger = this.logger

		async function* lineIterator(child: ChildProcess): AsyncGenerator<string> {
			const stdout = child.stdout!
			let remainder = ""
			for await (const chunk of stdout) {
				const text = remainder + chunk.toString()
				const lines = text.split("\n")
				remainder = lines.pop() ?? ""
				for (const line of lines) {
					if (line.length > 0) {
						yield line
					}
				}
			}
			if (remainder && remainder.length > 0) {
				yield remainder
			}
		}

		async function* generateEvents(): AsyncGenerator<AgentEvent> {
			yield { type: "started", sessionId }

			const lines = lineIterator(child)

			// Handshake: send initialize
			sendJson(child, { type: "initialize", prompt: ctx.prompt })

			// Wait for initialized response
			const initResp = await readJsonLine(lines)
			if (!initResp || initResp.type !== "initialized") {
				cleanup()
				yield {
					type: "failed",
					error: `handshake failed: expected initialized, got ${JSON.stringify(initResp)}`,
				}
				return
			}

			logger.info("handshake completed", { sessionId })

			let currentTurn = 0
			let done = false

			while (currentTurn < maxTurns && !done) {
				currentTurn++
				logger.info("starting turn", { sessionId, turn: currentTurn })

				sendJson(child, { type: "thread/start" })

				for await (const msg of readTurnMessages(lines)) {
					switch (msg.type) {
						case "turn/start":
							yield {
								type: "progress",
								message: `Turn ${currentTurn} started`,
							}
							break

						case "turn/completed":
							yield {
								type: "progress",
								message: `Turn ${currentTurn} completed`,
							}
							if (currentTurn >= maxTurns) {
								done = true
							}
							break

						case "turn/failed":
							cleanup()
							yield {
								type: "failed",
								error: String(msg.error ?? `turn ${currentTurn} failed`),
							}
							return

						case "turn/cancelled":
							cleanup()
							yield { type: "failed", error: "cancelled" }
							return

						case "approval":
							// Auto-approve
							sendJson(child, {
								type: "approval/response",
								approved: true,
								id: msg.id,
							})
							break

						case "user-input":
							cleanup()
							yield {
								type: "failed",
								error: "unexpected user-input request",
							}
							return

						default:
							// Check for token/metrics data
							if (msg.type === "metrics" || msg.input_tokens !== undefined || msg.output_tokens !== undefined) {
								yield {
									type: "metrics",
									tokens: {
										input_tokens: typeof msg.input_tokens === "number" ? msg.input_tokens : undefined,
										output_tokens: typeof msg.output_tokens === "number" ? msg.output_tokens : undefined,
									},
								}
							}
							break
					}

					if (msg.type === "turn/completed" || msg.type === "turn/failed" || msg.type === "turn/cancelled") {
						break
					}
				}
			}

			cleanup()
			logger.info("all turns completed", {
				sessionId,
				turns: currentTurn,
			})
			yield { type: "completed" }
		}

		const kill = async (): Promise<void> => {
			if (killed) return
			killed = true
			child.kill("SIGTERM")
			await new Promise<void>((resolve) => {
				child.on("close", () => resolve())
				if (child.exitCode !== null) resolve()
			})
			cleanup()
		}

		return { events: generateEvents(), kill }
	}
}

async function* readTurnMessages(lines: AsyncGenerator<string>): AsyncGenerator<CodexMessage> {
	while (true) {
		const msg = await readJsonLine(lines)
		if (!msg) return
		yield msg
		if (msg.type === "turn/completed" || msg.type === "turn/failed" || msg.type === "turn/cancelled") {
			return
		}
	}
}
