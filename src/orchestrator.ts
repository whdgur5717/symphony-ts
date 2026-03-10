import type { TrackerAdapter, AgentAdapter } from "./interfaces.js"
import type {
	Issue,
	OrchestratorState,
	OrchestratorTotals,
	RunningEntry,
	RetryEntry,
	SymphonyConfig,
	AgentEvent,
} from "./types.js"
import type { Logger } from "./logger.js"
import { WorkspaceManager } from "./workspace.js"
import { renderPrompt } from "./prompt.js"

export class Orchestrator {
	private state: OrchestratorState
	private pollTimer: ReturnType<typeof setInterval> | null = null
	private retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
	private stopped = false

	constructor(
		private tracker: TrackerAdapter,
		private agent: AgentAdapter,
		private workspaceManager: WorkspaceManager,
		private config: SymphonyConfig,
		private promptTemplate: string,
		_stages: Map<string, string> | null,
		private logger: Logger,
	) {
		this.state = {
			running: new Map(),
			claimed: new Set(),
			retryQueue: new Map(),
			completed: new Set(),
			totals: {
				dispatched: 0,
				completed: 0,
				failed: 0,
				retried: 0,
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				seconds_running: 0,
			},
		}
	}

	getState(): OrchestratorState {
		return this.state
	}

	getSnapshot(): {
		running: {
			identifier: string
			started_at: number
			input_tokens: number
			output_tokens: number
			total_tokens: number
			turn_count: number
			session_id: string | null
			last_event: string | null
			last_message: string | null
		}[]
		retrying: {
			identifier: string
			attempt: number
			next_at: number
			error: string | null
		}[]
		completed: string[]
		totals: OrchestratorTotals
	} {
		return {
			running: [...this.state.running.entries()].map(([id, r]) => ({
				identifier: id,
				started_at: r.started_at,
				input_tokens: r.input_tokens,
				output_tokens: r.output_tokens,
				total_tokens: r.total_tokens,
				turn_count: r.turn_count,
				session_id: r.session_id,
				last_event: r.last_event,
				last_message: r.last_message,
			})),
			retrying: [...this.state.retryQueue.entries()].map(([id, r]) => ({
				identifier: id,
				attempt: r.attempt,
				next_at: r.next_at,
				error: r.error,
			})),
			completed: [...this.state.completed],
			totals: { ...this.state.totals },
		}
	}

	async start(): Promise<void> {
		this.logger.info("Starting orchestrator")
		await this.cleanupTerminal()
		await this.tick()
		this.pollTimer = setInterval(() => this.tick(), this.config.polling.interval_ms)
	}

	async stop(): Promise<void> {
		this.stopped = true
		if (this.pollTimer) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
		for (const timer of this.retryTimers.values()) {
			clearTimeout(timer)
		}
		this.retryTimers.clear()

		const killPromises = [...this.state.running.values()].map((entry) =>
			entry.handle.kill().catch((err: unknown) => {
				this.logger.error("Failed to kill agent", {
					error: String(err),
				})
			}),
		)
		await Promise.all(killPromises)
		this.state.running.clear()
		this.logger.info("Orchestrator stopped")
	}

	async triggerTick(): Promise<void> {
		await this.tick()
	}

	updateConfig(config: SymphonyConfig, promptTemplate: string, _stages: Map<string, string> | null): void {
		this.config = config
		this.promptTemplate = promptTemplate
		if (this.pollTimer) {
			clearInterval(this.pollTimer)
			this.pollTimer = setInterval(() => this.tick(), config.polling.interval_ms)
		}
		this.logger.info("Config updated")
	}

	private async cleanupTerminal(): Promise<void> {
		try {
			const terminalIssues = await this.tracker.fetchTerminalIssues()
			for (const issue of terminalIssues) {
				if (this.workspaceManager.exists(issue.identifier)) {
					this.workspaceManager.cleanup(issue.identifier)
					this.logger.info("Cleaned up terminal workspace", {
						issue: issue.identifier,
					})
				}
			}
		} catch (err) {
			this.logger.warn("Failed to cleanup terminal issues", {
				error: String(err),
			})
		}
	}

	private async tick(): Promise<void> {
		if (this.stopped) return
		this.logger.debug("Tick started")

		await this.reconcile()

		try {
			const candidates = await this.tracker.fetchCandidates()
			const eligible = this.filterAndSort(candidates)

			for (const issue of eligible) {
				if (this.state.running.size >= this.config.agent.max_concurrent) break
				if (this.state.claimed.has(issue.identifier)) continue
				if (this.state.running.has(issue.identifier)) continue
				if (this.state.retryQueue.has(issue.identifier)) continue
				if (this.state.completed.has(issue.identifier)) continue

				// Skip issues waiting for human (review, plan-review)
				if (this.isWaitingForHuman(issue)) continue

				// Per-state concurrency limit
				if (this.config.agent.max_concurrent_by_state) {
					const stateLimit = this.config.agent.max_concurrent_by_state[issue.state]
					if (stateLimit !== undefined) {
						const countInState = [...this.state.running.values()].filter(
							(r) => r.issue.state === issue.state,
						).length
						if (countInState >= stateLimit) continue
					}
				}

				this.dispatch(issue)
			}
		} catch (err) {
			this.logger.error("Tick failed", { error: String(err) })
		}
	}

	private filterAndSort(candidates: Issue[]): Issue[] {
		const eligible = candidates.filter((issue) => !this.isBlocked(issue))

		return eligible.sort((a, b) => {
			// Priority ascending (nulls last)
			const pa = a.priority ?? Number.MAX_SAFE_INTEGER
			const pb = b.priority ?? Number.MAX_SAFE_INTEGER
			if (pa !== pb) return pa - pb

			// created_at ascending
			const ca = a.created_at ?? ""
			const cb = b.created_at ?? ""
			if (ca !== cb) return ca < cb ? -1 : 1

			// identifier ascending
			return a.identifier.localeCompare(b.identifier)
		})
	}

	private static readonly HUMAN_WAIT_LABELS = new Set(["review", "plan-review"])

	private isWaitingForHuman(issue: Issue): boolean {
		return issue.labels.some((l) => Orchestrator.HUMAN_WAIT_LABELS.has(l))
	}

	private isBlocked(issue: Issue): boolean {
		if (issue.blocked_by.length === 0) return false
		const terminalStates = this.config.tracker.terminal_states.split(",").map((s) => s.trim().toLowerCase())
		return issue.blocked_by.some((blocker) => {
			if (!blocker.state) return true // unknown state = blocked
			return !terminalStates.includes(blocker.state.toLowerCase())
		})
	}

	private dispatch(issue: Issue, attempt?: number): void {
		this.state.claimed.add(issue.identifier)
		this.state.totals.dispatched++
		this.logger.info("Dispatching issue", {
			issue: issue.identifier,
			attempt: attempt ?? 0,
		})

		this.runWorker(issue, attempt ?? 0)
	}

	private async runWorker(issue: Issue, attempt: number): Promise<void> {
		const log = this.logger.child({ issue: issue.identifier, attempt })
		try {
			const workspace = this.workspaceManager.prepare(issue.identifier)
			const prompt = renderPrompt(this.promptTemplate, {
				issue,
				attempt: attempt > 0 ? attempt : null,
				tracker: this.config.tracker,
			})

			const handle = this.agent.run({
				issue,
				prompt,
				workspace_path: workspace.path,
				timeout_ms: this.config.agent.timeout_ms,
				config: this.config.agent,
			})

			const now = Date.now()
			const entry: RunningEntry = {
				issue,
				handle,
				started_at: now,
				last_event_at: now,
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				turn_count: 0,
				session_id: null,
				last_event: null,
				last_message: null,
			}
			this.state.running.set(issue.identifier, entry)

			let lastError: string | undefined

			try {
				for await (const event of handle.events) {
					if (this.stopped) break
					entry.last_event_at = Date.now()
					entry.last_event = event.type
					this.handleEvent(event, entry, log)
					if (event.type === "failed") {
						lastError = event.error
					}
				}
			} catch (err) {
				lastError = String(err)
				log.error("Agent event stream error", { error: lastError })
			}

			// Accumulate seconds_running
			const elapsed = (Date.now() - entry.started_at) / 1000
			this.state.totals.seconds_running += elapsed

			this.state.running.delete(issue.identifier)

			this.workspaceManager.runAfterRun(issue.identifier)

			if (lastError) {
				this.onWorkerFailed(issue, attempt, lastError, log)
			} else {
				await this.onWorkerCompleted(issue, log)
			}
		} catch (err) {
			log.error("Worker setup failed", { error: String(err) })
			this.state.running.delete(issue.identifier)
			this.onWorkerFailed(issue, attempt, String(err), log)
		}
	}

	private handleEvent(event: AgentEvent, entry: RunningEntry, log: Logger): void {
		switch (event.type) {
			case "started":
				entry.session_id = event.sessionId
				entry.turn_count++
				log.info("Agent started", { sessionId: event.sessionId })
				break
			case "progress":
				entry.last_message = event.message
				log.debug("Agent progress", { message: event.message })
				break
			case "metrics":
				if (event.tokens) {
					const inputTokens = event.tokens.input_tokens ?? 0
					const outputTokens = event.tokens.output_tokens ?? 0
					entry.input_tokens += inputTokens
					entry.output_tokens += outputTokens
					entry.total_tokens += inputTokens + outputTokens
					this.state.totals.input_tokens += inputTokens
					this.state.totals.output_tokens += outputTokens
					this.state.totals.total_tokens += inputTokens + outputTokens
					log.debug("Agent metrics", {
						input: inputTokens,
						output: outputTokens,
					})
				}
				break
			case "completed":
				log.info("Agent completed")
				break
			case "failed":
				log.warn("Agent failed", { error: event.error })
				break
		}
	}

	private async onWorkerCompleted(issue: Issue, log: Logger): Promise<void> {
		try {
			const states = await this.tracker.fetchStates([issue.id])
			const currentState = states.get(issue.id)
			const terminalStates = this.config.tracker.terminal_states
				.split(",")
				.map((s) => s.trim().toLowerCase())

			if (currentState && terminalStates.includes(currentState.toLowerCase())) {
				this.state.completed.add(issue.identifier)
				this.state.totals.completed++
				log.info("Issue completed (terminal)")
			} else {
				// Still active or unknown — release claim, next tick will re-evaluate
				log.info("Issue still active, releasing claim for next tick", { state: currentState })
			}
		} catch (err) {
			log.warn("Failed to check issue state after completion", {
				error: String(err),
			})
		}

		this.state.claimed.delete(issue.identifier)
	}

	private onWorkerFailed(issue: Issue, attempt: number, error: string, log: Logger): void {
		this.state.claimed.delete(issue.identifier)
		this.state.totals.failed++

		const maxRetries = this.config.agent.max_retries ?? 5
		const nextAttempt = attempt + 1

		if (nextAttempt > maxRetries) {
			log.error("Max retries exceeded, giving up", {
				error,
				attempts: nextAttempt,
				maxRetries,
			})
			this.state.completed.add(issue.identifier)
			return
		}

		// Exponential backoff: min(10_000 * 2^(attempt-1), max_retry_backoff_ms)
		const delayMs = Math.min(10_000 * Math.pow(2, attempt), this.config.agent.max_retry_backoff_ms)
		const next_at = Date.now() + delayMs

		const retryEntry: RetryEntry = {
			issue,
			attempt: nextAttempt,
			next_at,
			error,
		}
		this.state.retryQueue.set(issue.identifier, retryEntry)

		log.warn("Scheduling retry", {
			error,
			nextAttempt,
			delayMs,
		})

		const timer = setTimeout(() => {
			this.processRetry(issue.identifier)
		}, delayMs)
		this.retryTimers.set(issue.identifier, timer)
	}

	private async processRetry(identifier: string): Promise<void> {
		this.retryTimers.delete(identifier)
		const entry = this.state.retryQueue.get(identifier)
		if (!entry) return
		this.state.retryQueue.delete(identifier)

		if (this.stopped) return

		try {
			const states = await this.tracker.fetchStates([entry.issue.id])
			const currentState = states.get(entry.issue.id)
			const terminalStates = this.config.tracker.terminal_states.split(",").map((s) => s.trim().toLowerCase())

			if (currentState && terminalStates.includes(currentState.toLowerCase())) {
				this.logger.info("Issue became terminal, skipping retry", {
					issue: identifier,
				})
				this.state.claimed.delete(identifier)
				return
			}

			this.state.totals.retried++

			this.dispatch(entry.issue, entry.attempt)
		} catch (err) {
			this.logger.error("Retry check failed", {
				issue: identifier,
				error: String(err),
			})
			this.state.claimed.delete(identifier)
		}
	}

	private async reconcile(): Promise<void> {
		if (this.state.running.size === 0) return

		const runningIds = [...this.state.running.entries()]
		const issueIds = runningIds.map(([, entry]) => entry.issue.id)

		try {
			const states = await this.tracker.fetchStates(issueIds)
			const terminalStates = this.config.tracker.terminal_states.split(",").map((s) => s.trim().toLowerCase())
			const activeStates = this.config.tracker.active_states.split(",").map((s) => s.trim().toLowerCase())

			for (const [identifier, entry] of runningIds) {
				const currentState = states.get(entry.issue.id)

				// Terminal → kill + workspace cleanup
				if (currentState && terminalStates.includes(currentState.toLowerCase())) {
					this.logger.info("Issue became terminal, killing agent", {
						issue: identifier,
						state: currentState,
					})
					await entry.handle.kill()
					this.state.running.delete(identifier)
					this.state.claimed.delete(identifier)
					if (this.workspaceManager.exists(identifier)) {
						this.workspaceManager.cleanup(identifier)
					}
					continue
				}

				// Active → update state on entry
				if (currentState && activeStates.includes(currentState.toLowerCase())) {
					entry.issue.state = currentState
				}

				// Neither active nor terminal → kill only, no cleanup
				if (
					currentState &&
					!activeStates.includes(currentState.toLowerCase()) &&
					!terminalStates.includes(currentState.toLowerCase())
				) {
					this.logger.info("Issue in unknown state, killing agent", {
						issue: identifier,
						state: currentState,
					})
					await entry.handle.kill()
					this.state.running.delete(identifier)
					continue
				}

				// Stall detection — separate from agent timeout
				const stallTimeoutMs = this.config.agent.stall_timeout_ms
				if (stallTimeoutMs > 0 && Date.now() - entry.last_event_at > stallTimeoutMs) {
					this.logger.warn("Agent stalled, killing", {
						issue: identifier,
						stalledMs: Date.now() - entry.last_event_at,
					})
					await entry.handle.kill()
					this.state.running.delete(identifier)
					this.onWorkerFailed(
						entry.issue,
						0,
						"Stall timeout",
						this.logger.child({ issue: identifier }),
					)
				}
			}
		} catch (err) {
			this.logger.warn("Reconcile failed", { error: String(err) })
		}
	}
}
