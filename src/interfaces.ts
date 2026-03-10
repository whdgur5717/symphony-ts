import type { AgentContext, AgentHandle, Issue } from "./types.js"

export interface TrackerAdapter {
	fetchCandidates(): Promise<Issue[]>
	fetchStates(ids: string[]): Promise<Map<string, string>>
	fetchTerminalIssues(): Promise<Issue[]>
}

export interface AgentAdapter {
	run(ctx: AgentContext): AgentHandle
}
