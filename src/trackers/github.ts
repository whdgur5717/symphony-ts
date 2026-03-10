import { exec } from "node:child_process"
import { promisify } from "node:util"
import type { TrackerAdapter } from "../interfaces.js"
import type { BlockerRef, Issue, TrackerConfig } from "../types.js"
import type { Logger } from "../logger.js"

const execAsync = promisify(exec)

interface GitHubIssue {
	number: number
	title: string
	body: string | null
	state: string
	labels: Array<{ name: string }>
	url: string
	createdAt: string
	updatedAt: string
}

function extractPriority(labels: string[]): number | null {
	for (const label of labels) {
		const m = label.match(/^p([0-3])$/)
		if (m) return Number(m[1])
	}
	return null
}

function extractBlockers(labels: string[]): BlockerRef[] {
	if (labels.includes("blocked")) {
		return [{ id: null, identifier: null, state: "blocked" }]
	}
	return []
}

function normalizeIssue(raw: GitHubIssue, owner: string, repo: string): Issue {
	const labels = raw.labels.map((l) => l.name.toLowerCase())
	return {
		id: String(raw.number),
		identifier: `${owner}/${repo}#${raw.number}`,
		title: raw.title,
		description: raw.body,
		priority: extractPriority(labels),
		state: raw.state,
		branch_name: null,
		url: raw.url,
		labels,
		blocked_by: extractBlockers(labels),
		created_at: raw.createdAt,
		updated_at: raw.updatedAt,
	}
}

async function gh(args: string): Promise<string> {
	const { stdout } = await execAsync(`gh ${args}`, {
		encoding: "utf-8",
		timeout: 30_000,
	})
	return stdout.trim()
}

export class GitHubTracker implements TrackerAdapter {
	private readonly owner: string
	private readonly repo: string
	private readonly config: TrackerConfig
	private readonly logger: Logger

	constructor(config: TrackerConfig, logger: Logger) {
		this.config = config
		this.logger = logger
		this.owner = config.owner
		this.repo = config.repo
	}

	private parseLabels(): string[] {
		if (!this.config.labels) return []
		return this.config.labels
			.split(",")
			.map((l) => l.trim())
			.filter(Boolean)
	}

	private buildIssueListCommand(state: string, label?: string): string {
		const labelFlag = label ? ` --label "${label}"` : ""
		return `issue list --repo ${this.owner}/${this.repo} --state ${state}${labelFlag} --json number,title,body,state,labels,url,createdAt,updatedAt --limit 100`
	}

	private async fetchIssuesByState(state: string): Promise<Issue[]> {
		const labels = this.parseLabels()

		if (labels.length <= 1) {
			const raw = await gh(this.buildIssueListCommand(state, labels[0]))
			const issues = JSON.parse(raw || "[]") as GitHubIssue[]
			return issues.map((i) => normalizeIssue(i, this.owner, this.repo))
		}

		// Multiple labels: query each separately (OR semantics) and deduplicate
		const results = await Promise.all(
			labels.map(async (label) => {
				const raw = await gh(this.buildIssueListCommand(state, label))
				return JSON.parse(raw || "[]") as GitHubIssue[]
			}),
		)

		const seen = new Set<number>()
		const merged: Issue[] = []
		for (const issues of results) {
			for (const issue of issues) {
				if (!seen.has(issue.number)) {
					seen.add(issue.number)
					merged.push(normalizeIssue(issue, this.owner, this.repo))
				}
			}
		}

		return merged
	}

	async fetchCandidates(): Promise<Issue[]> {
		try {
			const issues = await this.fetchIssuesByState(this.config.active_states)
			this.logger.info("fetched candidates", {
				count: issues.length,
			})
			return issues
		} catch (err) {
			this.logger.error("failed to fetch candidates", {
				error: String(err),
			})
			throw err
		}
	}

	async fetchStates(ids: string[]): Promise<Map<string, string>> {
		const result = new Map<string, string>()
		const entries = await Promise.all(
			ids.map(async (id) => {
				try {
					const raw = await gh(
						`issue view ${id} --repo ${this.owner}/${this.repo} --json state --jq '.state'`,
					)
					return [id, raw.toLowerCase()] as const
				} catch (err) {
					this.logger.warn("failed to fetch issue state", {
						id,
						error: String(err),
					})
					return null
				}
			}),
		)
		for (const entry of entries) {
			if (entry) result.set(entry[0], entry[1])
		}
		return result
	}

	async fetchTerminalIssues(): Promise<Issue[]> {
		try {
			const issues = await this.fetchIssuesByState(this.config.terminal_states)
			this.logger.info("fetched terminal issues", {
				count: issues.length,
			})
			return issues
		} catch (err) {
			this.logger.error("failed to fetch terminal issues", {
				error: String(err),
			})
			throw err
		}
	}
}
