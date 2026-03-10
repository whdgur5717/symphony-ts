import os from "node:os"
import { describe, expect, it, vi } from "vitest"
import { expandTilde, reapplyConfig, resolveConfig, resolveEnvVars } from "../src/config.js"

function validRaw(overrides: Record<string, unknown> = {}) {
	return {
		tracker: {
			kind: "github",
			api_key: "test-key",
			owner: "acme",
			repo: "app",
			active_states: "open",
			terminal_states: "closed",
		},
		agent: { kind: "claude", command: "claude-code run" },
		...overrides,
	}
}

describe("resolveEnvVars", () => {
	it("$VAR 문자열을 환경변수에서 해석한다", () => {
		vi.stubEnv("MY_TOKEN", "secret123")
		expect(resolveEnvVars("$MY_TOKEN")).toBe("secret123")
		vi.unstubAllEnvs()
	})

	it("객체와 배열 내부의 $VAR도 재귀적으로 해석한다", () => {
		vi.stubEnv("A", "val_a")
		vi.stubEnv("B", "val_b")
		const result = resolveEnvVars({ x: "$A", y: ["$B", 42] })
		expect(result).toEqual({ x: "val_a", y: ["val_b", 42] })
		vi.unstubAllEnvs()
	})

	it("문자열이 아닌 값은 그대로 반환한다", () => {
		expect(resolveEnvVars(42)).toBe(42)
		expect(resolveEnvVars(null)).toBe(null)
		expect(resolveEnvVars(true)).toBe(true)
	})
})

describe("expandTilde", () => {
	it("~ 경로를 홈 디렉토리로 확장한다", () => {
		expect(expandTilde("~/projects")).toBe(os.homedir() + "/projects")
	})

	it("~로 시작하지 않는 경로는 그대로 반환한다", () => {
		expect(expandTilde("/absolute/path")).toBe("/absolute/path")
	})
})

describe("resolveConfig", () => {
	it("기본값을 올바르게 적용한다", () => {
		const config = resolveConfig(validRaw())
		expect(config.polling.interval_ms).toBe(30_000)
		expect(config.agent.max_concurrent).toBe(5)
		expect(config.agent.timeout_ms).toBe(3_600_000)
		expect(config.workspace.root).toBe(os.homedir() + "/symphony_workspaces")
	})

	it("필수 필드가 없으면 에러를 던진다", () => {
		expect(() => resolveConfig({})).toThrow("tracker.kind is required")
	})

	it("tracker.kind가 없으면 에러를 던진다", () => {
		expect(() => resolveConfig({ tracker: { api_key: "k" } })).toThrow("tracker.kind is required")
	})

	it("github일 때 owner/repo가 없으면 에러를 던진다", () => {
		expect(() =>
			resolveConfig({
				tracker: { kind: "github" },
			}),
		).toThrow("tracker.owner is required when kind=github")

		expect(() =>
			resolveConfig({
				tracker: { kind: "github", owner: "acme" },
			}),
		).toThrow("tracker.repo is required when kind=github")
	})

	it("agent.command가 없으면 에러를 던진다", () => {
		expect(() =>
			resolveConfig({
				tracker: {
					kind: "github",
					api_key: "k",
					owner: "o",
					repo: "r",
					active_states: "open",
					terminal_states: "closed",
				},
				agent: { kind: "claude" },
			}),
		).toThrow("agent.command is required")
	})

	it("$VAR가 포함된 api_key를 환경변수에서 해석한다", () => {
		vi.stubEnv("GH_TOKEN", "resolved_token")
		const config = resolveConfig(
			validRaw({
				tracker: {
					kind: "github",
					api_key: "$GH_TOKEN",
					owner: "acme",
					repo: "app",
					active_states: "open",
					terminal_states: "closed",
				},
			}),
		)
		expect(config.tracker.api_key).toBe("resolved_token")
		vi.unstubAllEnvs()
	})
})

describe("reapplyConfig", () => {
	it("설정 변경을 감지한다", () => {
		const old = resolveConfig(validRaw())
		const updated = resolveConfig(
			validRaw({
				polling: { interval_ms: 60_000 },
				agent: {
					kind: "claude",
					command: "claude-code run",
					max_concurrent: 10,
				},
			}),
		)
		const diff = reapplyConfig(old, updated)
		expect(diff.intervalChanged).toBe(true)
		expect(diff.concurrencyChanged).toBe(true)
	})

	it("동일한 설정이면 변경 없음으로 감지한다", () => {
		const config = resolveConfig(validRaw())
		const diff = reapplyConfig(config, config)
		expect(diff.intervalChanged).toBe(false)
		expect(diff.concurrencyChanged).toBe(false)
	})
})
