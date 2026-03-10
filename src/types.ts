export function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v)
}

export interface BlockerRef {
	id: string | null
	identifier: string | null
	state: string | null
}

export interface Issue {
	id: string
	identifier: string
	title: string
	description: string | null
	priority: number | null
	state: string
	branch_name: string | null
	url: string | null
	labels: string[]
	blocked_by: BlockerRef[]
	created_at: string | null
	updated_at: string | null
}

export interface Workspace {
	path: string
	workspace_key: string
	created_now: boolean
}

export interface TokenUsage {
	input_tokens?: number
	output_tokens?: number
}

export type AgentEvent =
	| { type: "started"; sessionId: string }
	| { type: "progress"; message: string }
	| { type: "metrics"; tokens?: TokenUsage }
	| { type: "completed" }
	| { type: "failed"; error: string }

export interface AgentContext {
	issue: Issue
	prompt: string
	workspace_path: string
	timeout_ms: number
	config: AgentConfig
}

export interface AgentHandle {
	events: AsyncIterable<AgentEvent>
	kill(): Promise<void>
}

export interface RetryEntry {
	issue: Issue
	attempt: number
	next_at: number
	error: string | null
}

export interface RunningEntry {
	issue: Issue
	handle: AgentHandle
	started_at: number
	last_event_at: number
	input_tokens: number
	output_tokens: number
	total_tokens: number
	turn_count: number
	session_id: string | null
	last_event: string | null
	last_message: string | null
}

export interface OrchestratorTotals {
	dispatched: number
	completed: number
	failed: number
	retried: number
	input_tokens: number
	output_tokens: number
	total_tokens: number
	seconds_running: number
}

export interface OrchestratorState {
	running: Map<string, RunningEntry>
	claimed: Set<string>
	retryQueue: Map<string, RetryEntry>
	completed: Set<string>
	totals: OrchestratorTotals
}

// --- Config types ---

export interface TrackerConfig {
	kind: string
	api_key?: string
	owner: string
	repo: string
	active_states: string
	terminal_states: string
	labels?: string
}

export interface AgentConfig {
	kind: string
	command: string
	max_concurrent: number
	max_turns?: number
	timeout_ms: number
	max_retries?: number
	stall_timeout_ms: number
	max_retry_backoff_ms: number
	max_concurrent_by_state?: Record<string, number>
}

export interface PollingConfig {
	interval_ms: number
}

export interface WorkspaceConfig {
	root: string
}

export interface HooksConfig {
	after_create?: string
	before_run?: string
	before_remove?: string
	after_run?: string
	timeout_ms?: number
}

export interface SymphonyConfig {
	tracker: TrackerConfig
	agent: AgentConfig
	polling: PollingConfig
	workspace: WorkspaceConfig
	hooks?: HooksConfig
}
