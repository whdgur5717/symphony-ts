import { describe, it, expect } from "vitest"
import { parseWorkflow, loadWorkflow } from "../src/workflow.js"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const VALID_WORKFLOW = `---
model: gpt-4
temperature: 0.7
labels:
  - bug
  - auto
---
You are a coding assistant.
Fix the issue: {{ title }}`

describe("parseWorkflow", () => {
	it("WORKFLOW.md를 올바르게 파싱한다", () => {
		const def = parseWorkflow(VALID_WORKFLOW)
		expect(def.config).toEqual({
			model: "gpt-4",
			temperature: 0.7,
			labels: ["bug", "auto"],
		})
	})

	it("프롬프트 본문을 정확히 추출한다", () => {
		const def = parseWorkflow(VALID_WORKFLOW)
		expect(def.prompt_template).toBe("You are a coding assistant.\nFix the issue: {{ title }}")
	})

	it("잘못된 YAML이면 parse_error 에러를 던진다", () => {
		const bad = `---
foo: [invalid
---
body`
		expect(() => parseWorkflow(bad)).toThrow("parse_error")
	})

	it("YAML이 객체가 아니면 not_a_map 에러를 던진다", () => {
		const scalar = `---
just a string
---
body`
		expect(() => parseWorkflow(scalar)).toThrow("not_a_map")

		const array = `---
- one
- two
---
body`
		expect(() => parseWorkflow(array)).toThrow("not_a_map")
	})

	it("front matter가 없으면 에러를 던진다", () => {
		expect(() => parseWorkflow("no front matter here")).toThrow("parse_error")
		expect(() => parseWorkflow("---\nonly opening")).toThrow("parse_error")
	})

	it("stages가 없으면 null을 반환한다", () => {
		const def = parseWorkflow(VALID_WORKFLOW)
		expect(def.stages).toBeNull()
	})
})

describe("loadWorkflow", () => {
	it("파일이 없으면 missing_file 에러를 던진다", () => {
		expect(() => loadWorkflow("/tmp/__nonexistent_workflow_file__.md")).toThrow("missing_file")
	})

	it("WORKFLOW.md를 올바르게 파싱한다", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-test-"))
		const filePath = path.join(tmpDir, "WORKFLOW.md")
		fs.writeFileSync(filePath, VALID_WORKFLOW, "utf-8")

		try {
			const def = loadWorkflow(filePath)
			expect(def.config).toEqual({
				model: "gpt-4",
				temperature: 0.7,
				labels: ["bug", "auto"],
			})
			expect(def.prompt_template).toBe("You are a coding assistant.\nFix the issue: {{ title }}")
		} finally {
			fs.rmSync(tmpDir, { recursive: true })
		}
	})
})

describe("stages 파싱", () => {
	it("stages를 파싱하고 파일을 로딩한다", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-stages-"))
		const promptsDir = path.join(tmpDir, "prompts")
		fs.mkdirSync(promptsDir)
		fs.writeFileSync(path.join(promptsDir, "decompose.md"), "Decompose prompt", "utf-8")
		fs.writeFileSync(path.join(promptsDir, "draft.md"), "Draft prompt", "utf-8")

		const workflow = `---
stages:
  agent: prompts/decompose.md
  "agent:draft": prompts/draft.md
---
Fallback prompt`

		const filePath = path.join(tmpDir, "WORKFLOW.md")
		fs.writeFileSync(filePath, workflow, "utf-8")

		try {
			const def = loadWorkflow(filePath)
			expect(def.stages).not.toBeNull()
			expect(def.stages!.get("agent")).toBe("Decompose prompt")
			expect(def.stages!.get("agent:draft")).toBe("Draft prompt")
			// stages should be removed from config
			expect(def.config).not.toHaveProperty("stages")
		} finally {
			fs.rmSync(tmpDir, { recursive: true })
		}
	})

	it("stages 파일이 없으면 에러를 던진다", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-stages-err-"))
		const workflow = `---
stages:
  agent: prompts/nonexistent.md
---
body`

		const filePath = path.join(tmpDir, "WORKFLOW.md")
		fs.writeFileSync(filePath, workflow, "utf-8")

		try {
			expect(() => loadWorkflow(filePath)).toThrow("stages: file not found")
		} finally {
			fs.rmSync(tmpDir, { recursive: true })
		}
	})

	it("stages가 없으면 null을 반환한다", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-no-stages-"))
		const workflow = `---
model: gpt-4
---
body`
		const filePath = path.join(tmpDir, "WORKFLOW.md")
		fs.writeFileSync(filePath, workflow, "utf-8")

		try {
			const def = loadWorkflow(filePath)
			expect(def.stages).toBeNull()
		} finally {
			fs.rmSync(tmpDir, { recursive: true })
		}
	})
})
