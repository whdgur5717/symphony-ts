import { describe, it, expect, vi, beforeEach } from "vitest"
import { GitHubTracker } from "../../src/trackers/github.js"
import type { TrackerConfig } from "../../src/types.js"
import type { Logger } from "../../src/logger.js"
import * as child_process from "node:child_process"

vi.mock("node:child_process", () => ({
	exec: vi.fn(),
}))

const execMock = vi.mocked(child_process.exec)

function mockExecSuccess(stdout: string) {
	execMock.mockImplementationOnce((_cmd: string, _opts: unknown, cb: unknown) => {
		;(cb as (err: null, result: { stdout: string }) => void)(null, { stdout: stdout + "\n" })
		return {} as ReturnType<typeof child_process.exec>
	})
}

function mockExecError(message: string) {
	execMock.mockImplementationOnce((_cmd: string, _opts: unknown, cb: unknown) => {
		;(cb as (err: Error) => void)(new Error(message))
		return {} as ReturnType<typeof child_process.exec>
	})
}

function makeConfig(overrides?: Partial<TrackerConfig>): TrackerConfig {
	return {
		kind: "github",
		owner: "acme",
		repo: "widgets",
		active_states: "open",
		terminal_states: "closed",
		labels: "bug",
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

function makeGitHubIssue(overrides: Record<string, unknown> = {}) {
	return {
		number: 42,
		title: "Fix the widget",
		body: "Widget is broken",
		state: "open",
		labels: [{ name: "bug" }],
		url: "https://github.com/acme/widgets/issues/42",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-02T00:00:00Z",
		...overrides,
	}
}

beforeEach(() => {
	vi.clearAllMocks()
})

describe("GitHubTracker", () => {
	it("GitHub 이슈 응답을 Issue로 정규화한다", async () => {
		const raw = [makeGitHubIssue()]
		mockExecSuccess(JSON.stringify(raw))

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const issues = await tracker.fetchCandidates()

		expect(issues).toHaveLength(1)
		expect(issues[0]).toMatchObject({
			id: "42",
			identifier: "acme/widgets#42",
			title: "Fix the widget",
			description: "Widget is broken",
			state: "open",
			branch_name: null,
			url: "https://github.com/acme/widgets/issues/42",
			labels: ["bug"],
		})
	})

	it("p0~p3 라벨에서 우선순위를 추출한다", async () => {
		const issues = [
			makeGitHubIssue({
				number: 1,
				labels: [{ name: "p0" }, { name: "bug" }],
			}),
			makeGitHubIssue({
				number: 2,
				labels: [{ name: "enhancement" }, { name: "p2" }],
			}),
			makeGitHubIssue({
				number: 3,
				labels: [{ name: "feature" }],
			}),
		]
		mockExecSuccess(JSON.stringify(issues))

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const result = await tracker.fetchCandidates()

		expect(result[0].priority).toBe(0)
		expect(result[1].priority).toBe(2)
		expect(result[2].priority).toBeNull()
	})

	it("blocked 라벨로 차단된 이슈를 감지한다", async () => {
		const issues = [
			makeGitHubIssue({
				number: 10,
				labels: [{ name: "blocked" }, { name: "bug" }],
			}),
			makeGitHubIssue({
				number: 11,
				labels: [{ name: "bug" }],
			}),
		]
		mockExecSuccess(JSON.stringify(issues))

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const result = await tracker.fetchCandidates()

		expect(result[0].blocked_by).toHaveLength(1)
		expect(result[0].blocked_by[0]).toMatchObject({ state: "blocked" })
		expect(result[1].blocked_by).toHaveLength(0)
	})

	it("gh CLI 에러를 적절히 처리한다", async () => {
		mockExecError("gh: Not Found (HTTP 404)")

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		await expect(tracker.fetchCandidates()).rejects.toThrow()
	})

	it("fetchStates로 개별 이슈 상태를 조회한다", async () => {
		mockExecSuccess("open")
		mockExecSuccess("closed")

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const states = await tracker.fetchStates(["1", "2"])

		expect(states.get("1")).toBe("open")
		expect(states.get("2")).toBe("closed")
	})

	it("fetchStates에서 gh CLI 에러가 나면 해당 이슈를 건너뛴다", async () => {
		mockExecError("gh: Not Found")
		mockExecSuccess("open")

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const states = await tracker.fetchStates(["1", "2"])

		expect(states.has("1")).toBe(false)
		expect(states.get("2")).toBe("open")
	})

	it("빈 응답을 처리한다", async () => {
		mockExecSuccess("[]")

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const issues = await tracker.fetchCandidates()

		expect(issues).toHaveLength(0)
	})

	it("fetchTerminalIssues로 종료된 이슈를 조회한다", async () => {
		const issues = [makeGitHubIssue({ number: 5, state: "closed" })]
		mockExecSuccess(JSON.stringify(issues))

		const tracker = new GitHubTracker(makeConfig(), makeLogger())
		const result = await tracker.fetchTerminalIssues()

		expect(result).toHaveLength(1)
		expect(result[0].state).toBe("closed")
	})

	describe("OR 라벨 조회", () => {
		it("여러 라벨을 OR 조건으로 각각 조회하여 합친다", async () => {
			const issueA = makeGitHubIssue({ number: 1, labels: [{ name: "agent" }] })
			const issueB = makeGitHubIssue({ number: 2, labels: [{ name: "agent:draft" }] })

			mockExecSuccess(JSON.stringify([issueA]))
			mockExecSuccess(JSON.stringify([issueB]))

			const tracker = new GitHubTracker(makeConfig({ labels: "agent,agent:draft" }), makeLogger())
			const issues = await tracker.fetchCandidates()

			expect(issues).toHaveLength(2)
			expect(issues.map((i) => i.id)).toContain("1")
			expect(issues.map((i) => i.id)).toContain("2")

			expect(execMock).toHaveBeenCalledTimes(2)
			expect(execMock.mock.calls[0][0]).toContain('--label "agent"')
			expect(execMock.mock.calls[1][0]).toContain('--label "agent:draft"')
		})

		it("OR 조회 시 중복 이슈를 제거한다", async () => {
			const issue = makeGitHubIssue({
				number: 1,
				labels: [{ name: "agent" }, { name: "agent:draft" }],
			})

			mockExecSuccess(JSON.stringify([issue]))
			mockExecSuccess(JSON.stringify([issue]))

			const tracker = new GitHubTracker(makeConfig({ labels: "agent,agent:draft" }), makeLogger())
			const issues = await tracker.fetchCandidates()

			expect(issues).toHaveLength(1)
			expect(issues[0].id).toBe("1")
		})

		it("3개 라벨로 OR 조회한다", async () => {
			const issueA = makeGitHubIssue({ number: 1, labels: [{ name: "agent" }] })
			const issueB = makeGitHubIssue({ number: 2, labels: [{ name: "agent:draft" }] })
			const issueC = makeGitHubIssue({ number: 3, labels: [{ name: "agent:implement" }] })

			mockExecSuccess(JSON.stringify([issueA]))
			mockExecSuccess(JSON.stringify([issueB]))
			mockExecSuccess(JSON.stringify([issueC]))

			const tracker = new GitHubTracker(makeConfig({ labels: "agent,agent:draft,agent:implement" }), makeLogger())
			const issues = await tracker.fetchCandidates()

			expect(issues).toHaveLength(3)
			expect(execMock).toHaveBeenCalledTimes(3)
		})

		it("fetchTerminalIssues에서도 OR 조회가 동작한다", async () => {
			const issueA = makeGitHubIssue({ number: 1, state: "closed", labels: [{ name: "agent" }] })
			const issueB = makeGitHubIssue({ number: 2, state: "closed", labels: [{ name: "agent:done" }] })

			mockExecSuccess(JSON.stringify([issueA]))
			mockExecSuccess(JSON.stringify([issueB]))

			const tracker = new GitHubTracker(makeConfig({ labels: "agent,agent:done" }), makeLogger())
			const issues = await tracker.fetchTerminalIssues()

			expect(issues).toHaveLength(2)
			expect(execMock).toHaveBeenCalledTimes(2)
		})
	})
})
