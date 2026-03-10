import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { sanitizeKey, WorkspaceManager } from "../src/workspace.js"

let tmpDirs: string[] = []

function makeTmpRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-test-"))
	tmpDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tmpDirs) {
		fs.rmSync(dir, { recursive: true, force: true })
	}
	tmpDirs = []
})

describe("sanitizeKey", () => {
	it("식별자를 올바르게 sanitize한다 (특수문자를 _로 변환)", () => {
		expect(sanitizeKey("hello world")).toBe("hello_world")
		expect(sanitizeKey("feat/my-branch")).toBe("feat_my-branch")
		expect(sanitizeKey("a@b#c$d")).toBe("a_b_c_d")
		expect(sanitizeKey("valid.key-name_ok")).toBe("valid.key-name_ok")
		expect(sanitizeKey("")).toBe("")
	})
})

describe("WorkspaceManager", () => {
	it("워크스페이스 디렉토리를 생성한다", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root)

		const ws = mgr.prepare("my-project")

		expect(fs.existsSync(ws.path)).toBe(true)
		expect(ws.workspace_key).toBe("my-project")
		expect(ws.path).toBe(path.resolve(root, "my-project"))
	})

	it("새로 생성된 워크스페이스를 감지한다 (created_now)", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root)

		const first = mgr.prepare("new-ws")
		expect(first.created_now).toBe(true)

		const second = mgr.prepare("new-ws")
		expect(second.created_now).toBe(false)
	})

	it("after_create 훅을 올바른 cwd로 실행한다", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root, {
			after_create: "touch hook-marker.txt",
		})

		const ws = mgr.prepare("hook-test")

		expect(fs.existsSync(path.join(ws.path, "hook-marker.txt"))).toBe(true)
	})

	it("after_create 훅은 이미 존재하는 워크스페이스에서는 실행하지 않는다", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root, {
			after_create: "touch hook-marker.txt",
		})

		mgr.prepare("hook-test")
		// Remove the marker to verify it doesn't get re-created
		fs.unlinkSync(path.join(root, "hook-test", "hook-marker.txt"))

		mgr.prepare("hook-test")
		expect(fs.existsSync(path.join(root, "hook-test", "hook-marker.txt"))).toBe(false)
	})

	it("before_run 훅을 항상 실행한다", () => {
		const root = makeTmpRoot()
		const markerScript = 'echo "ran" >> before-run-count.txt'
		const mgr = new WorkspaceManager(root, {
			before_run: markerScript,
		})

		mgr.prepare("run-test")
		mgr.prepare("run-test")

		const content = fs.readFileSync(path.join(root, "run-test", "before-run-count.txt"), "utf-8")
		const lines = content.trim().split("\n")
		expect(lines).toHaveLength(2)
	})

	it("경로 탈출을 방지한다 (root containment)", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root)

		// After sanitization, ../escape becomes .._escape which is still under root
		// But a truly dangerous path would need to bypass sanitization
		// Test that the sanitized key stays within root
		const ws = mgr.prepare("../escape")
		expect(ws.path.startsWith(root)).toBe(true)
		expect(ws.workspace_key).toBe(".._escape")
	})

	it("워크스페이스를 정리(cleanup)한다", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root)

		const ws = mgr.prepare("to-remove")
		expect(fs.existsSync(ws.path)).toBe(true)

		mgr.cleanup("to-remove")
		expect(fs.existsSync(ws.path)).toBe(false)
	})

	it("before_remove 훅을 정리 전에 실행한다", () => {
		const root = makeTmpRoot()
		const logFile = path.join(root, "hook-log.txt")
		const mgr = new WorkspaceManager(root, {
			before_remove: `echo "removed" >> "${logFile}"`,
		})

		mgr.prepare("cleanup-hook")
		mgr.cleanup("cleanup-hook")

		expect(fs.existsSync(logFile)).toBe(true)
		const content = fs.readFileSync(logFile, "utf-8")
		expect(content.trim()).toBe("removed")
	})

	it("getPath가 올바른 경로를 반환한다", () => {
		const root = makeTmpRoot()
		const mgr = new WorkspaceManager(root)

		const result = mgr.getPath("my/project")
		expect(result).toBe(path.resolve(root, "my_project"))
	})
})
