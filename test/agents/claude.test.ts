import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { ClaudeAdapter } from "../../src/agents/claude.js"
import type { AgentConfig, AgentContext, AgentEvent, Issue } from "../../src/types.js"
import type { Logger } from "../../src/logger.js"

const mockQuery = vi.fn()

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query: (...args: unknown[]) => mockQuery(...args),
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
		id: "1",
		identifier: "owner/repo#1",
		title: "Test issue",
		description: "Fix the bug",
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
		kind: "claude",
		command: "claude",
		max_concurrent: 1,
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

async function collectEvents(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const result: AgentEvent[] = []
	for await (const e of events) {
		result.push(e)
	}
	return result
}

function createMockSDKGenerator(messages: Array<Record<string, unknown>>) {
	async function* gen() {
		for (const msg of messages) {
			yield msg
		}
	}
	return gen()
}

const DEFAULT_USAGE = {
	input_tokens: 100,
	output_tokens: 50,
	cache_creation_input_tokens: 0,
	cache_read_input_tokens: 0,
	server_tool_use_input_tokens: 0,
}

describe("ClaudeAdapter", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockQuery.mockReset()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("SDK 쿼리를 시작하고 started 이벤트를 발행한다", async () => {
		mockQuery.mockReturnValue(
			createMockSDKGenerator([
				{
					type: "result",
					subtype: "success",
					result: "done",
					usage: DEFAULT_USAGE,
					session_id: "test-session",
					errors: [],
				},
			]),
		)

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext())

		vi.useRealTimers()
		const events = await collectEvents(handle.events)

		expect(events[0]).toEqual({ type: "started", sessionId: expect.any(String) })
		expect(events.some((e) => e.type === "completed")).toBe(true)
	})

	it("SDK 메시지를 AgentEvent로 변환한다", async () => {
		mockQuery.mockReturnValue(
			createMockSDKGenerator([
				{
					type: "assistant",
					message: {
						content: [
							{ type: "text", text: "Working on it..." },
							{ type: "tool_use", name: "Read", id: "tu_1", input: {} },
						],
					},
					parent_tool_use_id: null,
					uuid: "uuid-1",
					session_id: "test-session",
				},
				{
					type: "result",
					subtype: "success",
					result: "done",
					usage: DEFAULT_USAGE,
					session_id: "test-session",
					errors: [],
				},
			]),
		)

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext())

		vi.useRealTimers()
		const events = await collectEvents(handle.events)
		const progress = events.filter((e): e is AgentEvent & { type: "progress" } => e.type === "progress")

		expect(progress.some((p) => p.message === "Working on it...")).toBe(true)
		expect(progress.some((p) => p.message === "tool: Read")).toBe(true)
	})

	it("에러 결과를 failed로 변환한다", async () => {
		mockQuery.mockReturnValue(
			createMockSDKGenerator([
				{
					type: "result",
					subtype: "error_during_execution",
					usage: DEFAULT_USAGE,
					errors: ["rate limited"],
					session_id: "test-session",
				},
			]),
		)

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext())

		vi.useRealTimers()
		const events = await collectEvents(handle.events)

		expect(events.some((e) => e.type === "failed" && e.error === "rate limited")).toBe(true)
	})

	it("타임아웃 시 abort하여 failed 이벤트를 발행한다", async () => {
		let resolveGenerator: () => void
		const hangPromise = new Promise<void>((resolve) => {
			resolveGenerator = resolve
		})

		async function* hangingGenerator() {
			await hangPromise
		}

		mockQuery.mockReturnValue(hangingGenerator())

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 100 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext({ timeout_ms: 100 }))

		const eventsPromise = collectEvents(handle.events)

		vi.advanceTimersByTime(150)
		resolveGenerator!()

		vi.useRealTimers()
		const events = await eventsPromise

		expect(events.some((e) => e.type === "failed")).toBe(true)
	})

	it("kill 호출 시 abort한다", async () => {
		let resolveGenerator: () => void
		const hangPromise = new Promise<void>((resolve) => {
			resolveGenerator = resolve
		})

		async function* hangingGenerator() {
			await hangPromise
		}

		mockQuery.mockReturnValue(hangingGenerator())

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext())

		const eventsPromise = collectEvents(handle.events)

		vi.useRealTimers()
		await handle.kill()
		resolveGenerator!()

		const events = await eventsPromise
		expect(events.some((e) => e.type === "failed")).toBe(true)
	})

	it("SDK 결과 메시지에서 토큰 사용량을 metrics로 변환한다", async () => {
		mockQuery.mockReturnValue(
			createMockSDKGenerator([
				{
					type: "result",
					subtype: "success",
					result: "done",
					usage: {
						input_tokens: 500,
						output_tokens: 200,
						cache_creation_input_tokens: 0,
						cache_read_input_tokens: 0,
						server_tool_use_input_tokens: 0,
					},
					session_id: "test-session",
					errors: [],
				},
			]),
		)

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext())

		vi.useRealTimers()
		const events = await collectEvents(handle.events)
		const metrics = events.find((e) => e.type === "metrics")

		expect(metrics).toEqual({
			type: "metrics",
			tokens: { input_tokens: 500, output_tokens: 200 },
		})
	})

	it("올바른 옵션으로 SDK query를 호출한다", async () => {
		mockQuery.mockReturnValue(
			createMockSDKGenerator([
				{
					type: "result",
					subtype: "success",
					result: "done",
					usage: DEFAULT_USAGE,
					session_id: "test-session",
					errors: [],
				},
			]),
		)

		const adapter = new ClaudeAdapter(
			{ kind: "claude", command: "claude", max_concurrent: 1, timeout_ms: 30000, max_turns: 10 },
			createMockLogger(),
		)
		const handle = adapter.run(createMockContext({ prompt: "test prompt" }))

		vi.useRealTimers()
		await collectEvents(handle.events)

		expect(mockQuery).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: "test prompt",
				options: expect.objectContaining({
					cwd: "/tmp/test-workspace",
					permissionMode: "bypassPermissions",
					allowDangerouslySkipPermissions: true,
					maxTurns: 10,
				}),
			}),
		)
	})
})
