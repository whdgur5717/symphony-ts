import { describe, it, expect } from "vitest"
import { renderPrompt } from "../src/prompt.js"
import type { Issue } from "../src/types.js"

function makeIssue(overrides?: Partial<Issue>): Issue {
	return {
		id: "issue-1",
		identifier: "TEST-1",
		title: "Fix login bug",
		description: "Users cannot log in with SSO",
		priority: 2,
		state: "in_progress",
		branch_name: "fix/login-bug",
		url: "https://example.com/issues/1",
		labels: ["bug", "auth"],
		blocked_by: [],
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-02T00:00:00Z",
		...overrides,
	}
}

describe("renderPrompt", () => {
	it("이슈 필드를 템플릿에 올바르게 렌더링한다", () => {
		const issue = makeIssue()
		const result = renderPrompt("Fix: {{ issue.title }} - {{ issue.description }}", { issue })
		expect(result).toBe("Fix: Fix login bug - Users cannot log in with SSO")
	})

	it("attempt 번호를 렌더링한다", () => {
		const issue = makeIssue()
		const result = renderPrompt("Attempt #{{ attempt }} for {{ issue.title }}", {
			issue,
			attempt: 3,
		})
		expect(result).toBe("Attempt #3 for Fix login bug")
	})

	it("존재하지 않는 변수에 대해 strict 모드에서 에러를 던진다", () => {
		const issue = makeIssue()
		expect(() => renderPrompt("{{ nonexistent }}", { issue })).toThrow()
	})

	it("빈 템플릿에 대해 기본 프롬프트를 반환한다", () => {
		const issue = makeIssue()
		const result = renderPrompt("", { issue })
		expect(result).toBe(`Work on issue: Fix login bug\nUsers cannot log in with SSO`)

		const whitespace = renderPrompt("   \n  ", { issue })
		expect(whitespace).toBe(`Work on issue: Fix login bug\nUsers cannot log in with SSO`)
	})

	it("이슈의 모든 필드에 접근할 수 있다", () => {
		const issue = makeIssue()
		const template = [
			"id={{ issue.id }}",
			"identifier={{ issue.identifier }}",
			"title={{ issue.title }}",
			"description={{ issue.description }}",
			"priority={{ issue.priority }}",
			"state={{ issue.state }}",
			"branch={{ issue.branch_name }}",
			"url={{ issue.url }}",
			"labels={{ issue.labels | join: ',' }}",
			"created={{ issue.created_at }}",
			"updated={{ issue.updated_at }}",
		].join("\n")

		const result = renderPrompt(template, { issue })
		expect(result).toContain("id=issue-1")
		expect(result).toContain("identifier=TEST-1")
		expect(result).toContain("title=Fix login bug")
		expect(result).toContain("description=Users cannot log in with SSO")
		expect(result).toContain("priority=2")
		expect(result).toContain("state=in_progress")
		expect(result).toContain("branch=fix/login-bug")
		expect(result).toContain("url=https://example.com/issues/1")
		expect(result).toContain("labels=bug,auth")
		expect(result).toContain("created=2026-01-01T00:00:00Z")
		expect(result).toContain("updated=2026-01-02T00:00:00Z")
	})

	it("stage 변수에 접근할 수 있다", () => {
		const issue = makeIssue()
		const result = renderPrompt("Stage: {{ stage }}", {
			issue,
			stage: "agent:draft",
		})
		expect(result).toBe("Stage: agent:draft")
	})

	it("stage가 null이면 빈 문자열로 렌더링된다", () => {
		const issue = makeIssue()
		const result = renderPrompt("Stage: [{{ stage }}]", {
			issue,
			stage: null,
		})
		expect(result).toBe("Stage: []")
	})
})
