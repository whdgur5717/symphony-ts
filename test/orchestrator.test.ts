import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Orchestrator } from "../src/orchestrator.js"
import type { TrackerAdapter, AgentAdapter } from "../src/interfaces.js"
import type { Issue, AgentEvent, AgentHandle, AgentContext, SymphonyConfig } from "../src/types.js"
import type { Logger } from "../src/logger.js"
import { WorkspaceManager } from "../src/workspace.js"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

function makeIssue(overrides: Partial<Issue> = {}): Issue {
	return {
		id: "1",
		identifier: "test/repo#1",
		title: "Test Issue",
		description: "Test description",
		priority: null,
		state: "open",
		branch_name: null,
		url: null,
		labels: [],
		blocked_by: [],
		created_at: "2024-01-01T00:00:00Z",
		updated_at: "2024-01-01T00:00:00Z",
		...overrides,
	}
}

function makeConfig(overrides: Partial<SymphonyConfig> = {}): SymphonyConfig {
	return {
		tracker: {
			kind: "github",
			api_key: "test-token",
			owner: "test",
			repo: "repo",
			active_states: "open",
			terminal_states: "closed",
			labels: "agent",
		},
		agent: {
			kind: "claude",
			command: "echo",
			max_concurrent: 5,
			timeout_ms: 60_000,
			stall_timeout_ms: 300_000,
			max_retry_backoff_ms: 300_000,
		},
		polling: { interval_ms: 1000 },
		workspace: { root: "" },
		...overrides,
	}
}

function makeLogger(): Logger {
	const noop = () => {}
	return {
		debug: noop,
		info: noop,
		warn: noop,
		error: noop,
		child: () => makeLogger(),
	}
}

function createMockAgent(events: AgentEvent[] = [{ type: "completed" }]): AgentAdapter {
	return {
		run(_ctx: AgentContext): AgentHandle {
			let killed = false
			const iter = (async function* () {
				yield { type: "started" as const, sessionId: "test-session" }
				for (const event of events) {
					if (killed) return
					yield event
				}
			})()
			return {
				events: iter,
				kill: async () => {
					killed = true
				},
			}
		},
	}
}

function createMockTracker(candidates: Issue[] = [], states?: Map<string, string>): TrackerAdapter {
	return {
		fetchCandidates: vi.fn(async () => candidates),
		fetchStates: vi.fn(async () => states ?? new Map()),
		fetchTerminalIssues: vi.fn(async () => []),
	}
}

describe("오케스트레이터", () => {
	let tmpDir: string

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "symphony-orch-"))
	})

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	})

	it("적격한 이슈를 디스패치한다", async () => {
		const issue = makeIssue()
		const tracker = createMockTracker([issue], new Map([["1", "closed"]]))
		const agentEvents: AgentEvent[] = [{ type: "completed" }]
		const agent = createMockAgent(agentEvents)
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "Work on {{ issue.title }}", null, makeLogger())

		await orch.triggerTick()

		// Wait for async worker to complete
		await new Promise((r) => setTimeout(r, 100))

		const snapshot = orch.getSnapshot()
		expect(snapshot.totals.dispatched).toBe(1)
		await orch.stop()
	})

	it("동시 실행 제한을 준수한다", async () => {
		const issues = Array.from({ length: 10 }, (_, i) => makeIssue({ id: String(i), identifier: `test/repo#${i}` }))
		const tracker = createMockTracker(issues)
		// Agent that never completes
		const agent: AgentAdapter = {
			run(): AgentHandle {
				const iter = (async function* () {
					yield {
						type: "started" as const,
						sessionId: "test-session",
					}
					// hang forever
					await new Promise(() => {})
				})()
				return {
					events: iter,
					kill: async () => {},
				}
			},
		}
		const config = makeConfig({
			workspace: { root: tmpDir },
			agent: {
				kind: "claude",
				command: "echo",
				max_concurrent: 3,
				timeout_ms: 60_000,
				stall_timeout_ms: 300_000,
				max_retry_backoff_ms: 300_000,
			},
		})
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		const snapshot = orch.getSnapshot()
		expect(snapshot.running.length).toBeLessThanOrEqual(3)
		await orch.stop()
	})

	it("차단된 이슈를 건너뛴다", async () => {
		const issue = makeIssue({
			blocked_by: [{ id: "999", identifier: "test/repo#999", state: "open" }],
		})
		const tracker = createMockTracker([issue])
		const agent = createMockAgent()
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		const snapshot = orch.getSnapshot()
		expect(snapshot.totals.dispatched).toBe(0)
		await orch.stop()
	})

	it("우선순위와 생성일로 정렬한다", async () => {
		const dispatched: string[] = []
		const issues = [
			makeIssue({
				id: "3",
				identifier: "test/repo#3",
				priority: 2,
				created_at: "2024-01-01",
			}),
			makeIssue({
				id: "1",
				identifier: "test/repo#1",
				priority: 0,
				created_at: "2024-01-03",
			}),
			makeIssue({
				id: "2",
				identifier: "test/repo#2",
				priority: 0,
				created_at: "2024-01-02",
			}),
		]
		// All issues become closed after completion
		const tracker = createMockTracker(issues, new Map([["1", "closed"], ["2", "closed"], ["3", "closed"]]))
		const agent: AgentAdapter = {
			run(ctx: AgentContext): AgentHandle {
				dispatched.push(ctx.issue.identifier)
				const iter = (async function* () {
					yield {
						type: "started" as const,
						sessionId: "s",
					}
					yield { type: "completed" as const }
				})()
				return { events: iter, kill: async () => {} }
			},
		}
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 100))

		// p0 first (by created_at), then p2
		expect(dispatched).toEqual(["test/repo#2", "test/repo#1", "test/repo#3"])
		await orch.stop()
	})

	it("실패한 이슈를 백오프로 재시도한다", async () => {
		vi.useFakeTimers()
		let callCount = 0
		const issue = makeIssue()
		const tracker = createMockTracker([issue], new Map([["1", "open"]]))
		const agent: AgentAdapter = {
			run(): AgentHandle {
				callCount++
				const iter = (async function* () {
					yield {
						type: "started" as const,
						sessionId: "s",
					}
					yield {
						type: "failed" as const,
						error: "test error",
					}
				})()
				return { events: iter, kill: async () => {} }
			},
		}
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await vi.advanceTimersByTimeAsync(100)

		expect(callCount).toBe(1)
		const snapshot = orch.getSnapshot()
		expect(snapshot.totals.failed).toBe(1)
		expect(snapshot.retrying.length).toBe(1)

		// Exponential backoff: 10_000 * 2^0 = 10_000ms
		await vi.advanceTimersByTimeAsync(11_000)

		expect(callCount).toBe(2)
		await orch.stop()
		vi.useRealTimers()
	})

	it("이슈가 터미널 상태가 되면 에이전트를 중지한다", async () => {
		let killCalled = false
		const issue = makeIssue()
		const tracker: TrackerAdapter = {
			fetchCandidates: vi.fn(async () => [issue]),
			fetchStates: vi.fn(async () => new Map([["1", "closed"]])),
			fetchTerminalIssues: vi.fn(async () => []),
		}
		const agent: AgentAdapter = {
			run(): AgentHandle {
				const iter = (async function* () {
					yield {
						type: "started" as const,
						sessionId: "s",
					}
					// hang to simulate long-running agent
					await new Promise(() => {})
				})()
				return {
					events: iter,
					kill: async () => {
						killCalled = true
					},
				}
			},
		}
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		// Second tick triggers reconcile which checks states
		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		expect(killCalled).toBe(true)
		await orch.stop()
	})

	it("완료 후 이슈가 여전히 active면 claim을 해제하여 다음 tick에서 재디스패치한다", async () => {
		let callCount = 0
		const issue = makeIssue()
		const tracker: TrackerAdapter = {
			fetchCandidates: vi.fn(async () => [issue]),
			fetchStates: vi.fn(async () => new Map([["1", "open"]])),
			fetchTerminalIssues: vi.fn(async () => []),
		}
		const agent: AgentAdapter = {
			run(): AgentHandle {
				callCount++
				const iter = (async function* () {
					yield { type: "started" as const, sessionId: "s" }
					yield { type: "completed" as const }
				})()
				return { events: iter, kill: async () => {} }
			},
		}
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 100))

		expect(callCount).toBe(1)
		// Claim is released — not in completed, not in retrying
		const snap = orch.getSnapshot()
		expect(snap.retrying.length).toBe(0)
		expect(snap.completed.length).toBe(0)

		// Next tick re-dispatches
		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 100))

		expect(callCount).toBe(2)
		await orch.stop()
	})

	it("plan-review 라벨이 있는 이슈는 디스패치하지 않는다", async () => {
		const issue = makeIssue({ labels: ["plan-review"] })
		const tracker = createMockTracker([issue])
		const agent = createMockAgent()
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		expect(orch.getSnapshot().totals.dispatched).toBe(0)
		await orch.stop()
	})

	it("review 라벨이 있는 이슈는 디스패치하지 않는다", async () => {
		const issue = makeIssue({ labels: ["review"] })
		const tracker = createMockTracker([issue])
		const agent = createMockAgent()
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 50))

		expect(orch.getSnapshot().totals.dispatched).toBe(0)
		await orch.stop()
	})

	it("토큰 사용량을 추적한다", async () => {
		const issue = makeIssue()
		const tracker = createMockTracker([issue], new Map([["1", "closed"]]))
		const agent: AgentAdapter = {
			run(): AgentHandle {
				const iter = (async function* () {
					yield { type: "started" as const, sessionId: "s" }
					yield {
						type: "metrics" as const,
						tokens: { input_tokens: 100, output_tokens: 50 },
					}
					yield { type: "completed" as const }
				})()
				return { events: iter, kill: async () => {} }
			},
		}
		const config = makeConfig({ workspace: { root: tmpDir } })
		const workspace = new WorkspaceManager(tmpDir, undefined, makeLogger())

		const orch = new Orchestrator(tracker, agent, workspace, config, "{{ issue.title }}", null, makeLogger())

		await orch.triggerTick()
		await new Promise((r) => setTimeout(r, 100))

		const snapshot = orch.getSnapshot()
		expect(snapshot.totals.input_tokens).toBe(100)
		expect(snapshot.totals.output_tokens).toBe(50)
		expect(snapshot.totals.total_tokens).toBe(150)
		await orch.stop()
	})
})
