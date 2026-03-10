import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createLogger } from "../src/logger.js"

let stdoutOutput: string
let stderrOutput: string

beforeEach(() => {
	stdoutOutput = ""
	stderrOutput = ""
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		stdoutOutput += String(chunk)
		return true
	})
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderrOutput += String(chunk)
		return true
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("Logger", () => {
	it("지정된 레벨 이상의 로그만 출력한다", () => {
		const logger = createLogger("warn")

		logger.debug("숨김")
		logger.info("숨김")
		logger.warn("표시")
		logger.error("표시")

		expect(stdoutOutput).not.toContain("숨김")
		expect(stdoutOutput).toContain("표시")
		expect(stderrOutput).toContain("표시")
	})

	it("key=value 형식으로 컨텍스트를 포맷한다", () => {
		const logger = createLogger("info")

		logger.info("테스트", { count: 42, name: "hello" })

		expect(stdoutOutput).toContain("level=info")
		expect(stdoutOutput).toContain("msg=테스트")
		expect(stdoutOutput).toContain("count=42")
		expect(stdoutOutput).toContain("name=hello")
	})

	it("error 레벨은 stderr로 출력한다", () => {
		const logger = createLogger("error")

		logger.error("에러 발생")

		expect(stderrOutput).toContain("에러 발생")
		expect(stdoutOutput).toBe("")
	})

	it("child 로거가 부모 바인딩을 상속한다", () => {
		const logger = createLogger("info")
		const child = logger.child({ issue: "repo#1" })

		child.info("자식 로그")

		expect(stdoutOutput).toContain("issue=repo#1")
		expect(stdoutOutput).toContain("자식 로그")
	})

	it("child 로거의 컨텍스트가 부모 바인딩을 오버라이드한다", () => {
		const logger = createLogger("info", { source: "parent" })
		const child = logger.child({ source: "child" })

		child.info("오버라이드")

		expect(stdoutOutput).toContain("source=child")
	})

	it("공백이나 특수문자가 포함된 값을 따옴표로 감싼다", () => {
		const logger = createLogger("info")

		logger.info("test msg with spaces", { path: "/a b/c" })

		expect(stdoutOutput).toContain('path="/a b/c"')
	})

	it("환경변수 LOG_LEVEL이 없으면 info를 기본 레벨로 사용한다", () => {
		const logger = createLogger()

		logger.debug("숨김")
		logger.info("표시")

		expect(stdoutOutput).not.toContain("숨김")
		expect(stdoutOutput).toContain("표시")
	})
})
