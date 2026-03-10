import { Liquid } from "liquidjs"
import type { Issue, TrackerConfig } from "./types.js"

const engine = new Liquid({ strictVariables: true, strictFilters: true })

const registry = new Map<string, string>()

export function registerPrompt(name: string, template: string): void {
	registry.set(name, template)
}

export function getPromptTemplate(name: string): string | undefined {
	return registry.get(name)
}

export interface PromptVars {
	issue: Issue
	attempt?: number | null
	stage?: string | null
	tracker?: TrackerConfig | null
}

export function renderPrompt(template: string, vars: PromptVars): string {
	if (!template.trim()) {
		return `Work on issue: ${vars.issue.title}\n${vars.issue.description ?? ""}`
	}
	return engine.parseAndRenderSync(template, {
		issue: vars.issue,
		attempt: vars.attempt ?? null,
		stage: vars.stage ?? null,
		tracker: vars.tracker ?? null,
	})
}
