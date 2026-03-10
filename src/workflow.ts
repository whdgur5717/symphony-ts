import matter from "gray-matter"
import fs from "node:fs"
import nodePath from "node:path"
import { isRecord } from "./types.js"

export interface WorkflowDefinition {
	config: Record<string, unknown>
	prompt_template: string
	stages: Map<string, string> | null
}

const FRONTMATTER_RE = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(\n|$)/

export function parseWorkflow(content: string, basePath?: string): WorkflowDefinition {
	if (!FRONTMATTER_RE.test(content)) {
		throw new Error("parse_error")
	}

	let result: matter.GrayMatterFile<string>
	try {
		result = matter(content)
	} catch {
		throw new Error("parse_error")
	}

	if (!isRecord(result.data)) {
		throw new Error("not_a_map")
	}

	const config = { ...result.data }
	let stages: Map<string, string> | null = null

	if (config.stages && isRecord(config.stages)) {
		stages = new Map()
		const baseDir = basePath ? nodePath.dirname(basePath) : process.cwd()

		for (const [label, filePath] of Object.entries(config.stages)) {
			if (typeof filePath !== "string") {
				throw new Error(`stages: value for "${label}" must be a string path`)
			}
			const resolved = nodePath.resolve(baseDir, filePath)
			let templateContent: string
			try {
				templateContent = fs.readFileSync(resolved, "utf-8")
			} catch {
				throw new Error(`stages: file not found: ${filePath}`)
			}
			stages.set(label, templateContent.trim())
		}

		delete config.stages
	}

	return {
		config,
		prompt_template: result.content.trim(),
		stages,
	}
}

export function loadWorkflow(path: string): WorkflowDefinition {
	let content: string
	try {
		content = fs.readFileSync(path, "utf-8")
	} catch {
		throw new Error("missing_file")
	}
	return parseWorkflow(content, path)
}

export function watchWorkflow(path: string, onChange: (def: WorkflowDefinition) => void): fs.FSWatcher {
	let timer: ReturnType<typeof setTimeout> | null = null

	return fs.watch(path, () => {
		if (timer) clearTimeout(timer)
		timer = setTimeout(() => {
			timer = null
			try {
				const def = loadWorkflow(path)
				onChange(def)
			} catch (err) {
				process.stderr.write(`watchWorkflow: reload failed: ${err}\n`)
			}
		}, 200)
	})
}
