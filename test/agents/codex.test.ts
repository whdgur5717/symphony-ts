import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { CodexAdapter } from "../../src/agents/codex.js"
import type { AgentConfig, AgentContext, AgentEvent, Issue } from "../../src/types.js"
import type { Logger } from "../../src/logger.js"
import { EventEmitter, Readable, Writable } from "node:stream"
import type { ChildProcess } from "node:child_process"
import * as child_process from "node:child_process"

vi.mock("node:child_process", () => ({
	spawn: vi.fn(),
}))

function createMockLogger(): Logger {
	const noop = () => {}
	return {
		debug: noop,
		info: noop,
		warn: noop,
		error: noop,
		child: () => createMockLogger(),
	}
}

function createMockIssue(): Issue {
	return {
		id: "issue-1",
		identifier: "TEST-1",
		title: "Test issue",
		description: null,
		priority: null,
		state: "open",
		branch_name: null,
		url: null,
		labels: [],
		blocked_by: [],
		created_at: null,
		updated_at: null,
	}
}

function createMockContext(overrides?: Partial<AgentContext>): AgentContext {
	const config: AgentConfig = {
		kind: "codex",
		command: "codex",
		max_concurrent: 1,
		max_turns: 2,
		timeout_ms: 30000,
	}
	return {
		issue: createMockIssue(),
		prompt: "Fix the bug",
		workspace_path: "/tmp/test-workspace",
		timeout_ms: 30000,
		config,
		...overrides,
	}
}

interface MockChildProcess extends EventEmitter {
	stdin: Writable
	stdout: Readable
	stderr: Readable
	pid: number
	exitCode: number | null
	kill: ReturnType<typeof vi.fn>
}

function createMockProcess(): MockChildProcess {
	const proc = new EventEmitter() as MockChildProcess
	proc.stdin = new Writable({
		write(_chunk, _encoding, callback) {
			callback()
		},
	})
	proc.stdout = new Readable({ read() {} })
	proc.stderr = new Readable({ read() {} })
	proc.pid = 12345
	proc.exitCode = null
	proc.kill = vi.fn()
	return proc
}

function sendLine(proc: MockChildProcess, data: Record<string, unknown>) {
	proc.stdout.push(JSON.stringify(data) + "\n")
}

function endStdout(proc: MockChildProcess) {
	proc.stdout.push(null)
}

async function collectEvents(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const result: AgentEvent[] = []
	for await (const e of events) {
		result.push(e)
	}
	return result
}

describe("CodexAdapter", () => {
	let mockProc: MockChildProcess

	beforeEach(() => {
		vi.useFakeTimers()
		mockProc = createMockProcess()
		vi.mocked(child_process.spawn).mockReturnValue(mockProc as unknown as ChildProcess)
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it("핸드셰이크 시퀀스를 올바르게 처리한다", async () => {
		const adapter = new CodexAdapter(
			{ kind: "codex", command: "codex", max_concurrent: 1, max_turns: 1, timeout_ms: 30000 },
			createMockLogger(),
		)

		const ctx = createMockContext()
		const handle = adapter.run(ctx)

		// Simulate: after initialize, respond with initialized + one turn
		setTimeout(() => {
			sendLine(mockProc, { type: "initialized" })
			sendLine(mockProc, { type: "turn/start" })
			sendLine(mockProc, { type: "turn/completed" })
			endStdout(mockProc)
			mockProc.exitCode = 0
			mockProc.emit("close", 0)
		}, 10)

		vi.advanceTimersByTime(10)
		// Need real timers for async iteration
		vi.useRealTimers()

		const events = await collectEvents(handle.events)
		const types = events.map((e) => e.type)

		expect(types).toContain("started")
		expect(types).toContain("completed")
	})

	it("턴 이벤트를 AgentEvent로 변환한다", async () => {
		const adapter = new CodexAdapter(
			{ kind: "codex", command: "codex", max_concurrent: 1, max_turns: 2, timeout_ms: 30000 },
			createMockLogger(),
		)

		const ctx = createMockContext()
		const handle = adapter.run(ctx)

		setTimeout(() => {
			sendLine(mockProc, { type: "initialized" })
			sendLine(mockProc, { type: "turn/start" })
			sendLine(mockProc, { type: "turn/completed" })
			sendLine(mockProc, { type: "turn/start" })
			sendLine(mockProc, { type: "turn/completed" })
			endStdout(mockProc)
			mockProc.exitCode = 0
			mockProc.emit("close", 0)
		}, 10)

		vi.advanceTimersByTime(10)
		vi.useRealTimers()

		const events = await collectEvents(handle.events)
		const progressMessages = events
			.filter((e): e is AgentEvent & { type: "progress" } => e.type === "progress")
			.map((e) => e.message)

		expect(progressMessages).toContain("Turn 1 started")
		expect(progressMessages).toContain("Turn 1 completed")
		expect(progressMessages).toContain("Turn 2 started")
		expect(progressMessages).toContain("Turn 2 completed")
	})

	it("max_turns 제한을 준수한다", async () => {
		const adapter = new CodexAdapter(
			{ kind: "codex", command: "codex", max_concurrent: 1, max_turns: 1, timeout_ms: 30000 },
			createMockLogger(),
		)

		const ctx = createMockContext({
			config: {
				kind: "codex",
				command: "codex",
				max_concurrent: 1,
				max_turns: 1,
				timeout_ms: 30000,
			},
		})
		const handle = adapter.run(ctx)

		setTimeout(() => {
			sendLine(mockProc, { type: "initialized" })
			sendLine(mockProc, { type: "turn/start" })
			sendLine(mockProc, { type: "turn/completed" })
			// No more turns should be started since max_turns=1
			endStdout(mockProc)
			mockProc.exitCode = 0
			mockProc.emit("close", 0)
		}, 10)

		vi.advanceTimersByTime(10)
		vi.useRealTimers()

		const events = await collectEvents(handle.events)
		const progressMessages = events
			.filter((e): e is AgentEvent & { type: "progress" } => e.type === "progress")
			.map((e) => e.message)

		// Only 1 turn should have started
		const turnStarts = progressMessages.filter((m) => m.includes("started"))
		expect(turnStarts).toHaveLength(1)
		expect(events.some((e) => e.type === "completed")).toBe(true)
	})

	it("타임아웃 시 프로세스를 종료한다", async () => {
		const adapter = new CodexAdapter(
			{ kind: "codex", command: "codex", max_concurrent: 1, max_turns: 1, timeout_ms: 100 },
			createMockLogger(),
		)

		const ctx = createMockContext({ timeout_ms: 100 })
		adapter.run(ctx)

		// Don't send any response — let the timeout fire
		// Advance past the timeout
		vi.advanceTimersByTime(150)

		expect(mockProc.kill).toHaveBeenCalledWith("SIGTERM")
	})
})
