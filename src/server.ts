import http from "node:http"
import type { Orchestrator } from "./orchestrator.js"
import type { Logger } from "./logger.js"

function jsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json" })
	res.end(JSON.stringify(body))
}

function htmlResponse(res: http.ServerResponse, status: number, body: string): void {
	res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" })
	res.end(body)
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
	return String(n)
}

function formatDuration(seconds: number): string {
	if (seconds < 60) return `${Math.round(seconds)}s`
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`
	return `${(seconds / 3600).toFixed(1)}h`
}

function renderDashboard(orchestrator: Orchestrator): string {
	const snap = orchestrator.getSnapshot()
	const runningRows = snap.running
		.map(
			(r) =>
				`<tr><td>${escapeHtml(r.identifier)}</td><td>${new Date(r.started_at).toISOString()}</td><td>${formatTokens(r.total_tokens)}</td><td>${r.turn_count}</td><td>${escapeHtml(r.last_event ?? "-")}</td><td>${escapeHtml(r.session_id ?? "-")}</td></tr>`,
		)
		.join("")
	const retryRows = snap.retrying
		.map(
			(r) =>
				`<tr><td>${escapeHtml(r.identifier)}</td><td>${r.attempt}</td><td>${new Date(r.next_at).toISOString()}</td><td>${escapeHtml(r.error ?? "-")}</td></tr>`,
		)
		.join("")

	return `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<title>Symphony Dashboard</title>
<meta http-equiv="refresh" content="10">
<style>
body { font-family: system-ui, sans-serif; max-width: 1000px; margin: 2rem auto; padding: 0 1rem; }
table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
th, td { border: 1px solid #ddd; padding: 0.5rem; text-align: left; }
th { background: #f5f5f5; }
h1 { font-size: 1.5rem; }
h2 { font-size: 1.2rem; margin-top: 1.5rem; }
.totals { display: flex; gap: 2rem; margin: 1rem 0; flex-wrap: wrap; }
.stat { font-size: 1.5rem; font-weight: bold; }
.label { font-size: 0.8rem; color: #666; }
</style>
</head><body>
<h1>Symphony</h1>
<div class="totals">
<div><div class="stat">${snap.totals.dispatched}</div><div class="label">Dispatched</div></div>
<div><div class="stat">${snap.totals.completed}</div><div class="label">Completed</div></div>
<div><div class="stat">${snap.totals.failed}</div><div class="label">Failed</div></div>
<div><div class="stat">${snap.totals.retried}</div><div class="label">Retried</div></div>
<div><div class="stat">${formatTokens(snap.totals.total_tokens)}</div><div class="label">Total Tokens</div></div>
<div><div class="stat">${formatDuration(snap.totals.seconds_running)}</div><div class="label">Time Running</div></div>
</div>
<h2>Running (${snap.running.length})</h2>
<table><thead><tr><th>Identifier</th><th>Started</th><th>Tokens</th><th>Turns</th><th>Last Event</th><th>Session</th></tr></thead>
<tbody>${runningRows || "<tr><td colspan=6>None</td></tr>"}</tbody></table>
<h2>Retry Queue (${snap.retrying.length})</h2>
<table><thead><tr><th>Identifier</th><th>Attempt</th><th>Next At</th><th>Error</th></tr></thead>
<tbody>${retryRows || "<tr><td colspan=4>None</td></tr>"}</tbody></table>
<h2>Completed (${snap.completed.length})</h2>
<p>${snap.completed.map(escapeHtml).join(", ") || "None"}</p>
</body></html>`
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

export function createServer(orchestrator: Orchestrator, logger: Logger): http.Server {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host}`)
		const pathname = url.pathname

		if (pathname === "/" && req.method === "GET") {
			htmlResponse(res, 200, renderDashboard(orchestrator))
			return
		}

		if (pathname === "/api/v1/state" && req.method === "GET") {
			jsonResponse(res, 200, orchestrator.getSnapshot())
			return
		}

		if (pathname === "/api/v1/refresh" && req.method === "POST") {
			orchestrator.triggerTick().catch((err: unknown) => {
				logger.error("Manual refresh failed", {
					error: String(err),
				})
			})
			jsonResponse(res, 200, { ok: true })
			return
		}

		// GET /api/v1/:identifier — match issues
		const identifierMatch = pathname.match(/^\/api\/v1\/(.+)$/)
		if (identifierMatch && req.method === "GET") {
			const identifier = decodeURIComponent(identifierMatch[1])
			const state = orchestrator.getState()
			const running = state.running.get(identifier)
			if (running) {
				jsonResponse(res, 200, {
					status: "running",
					issue: running.issue,
					started_at: running.started_at,
				})
				return
			}
			const retrying = state.retryQueue.get(identifier)
			if (retrying) {
				jsonResponse(res, 200, {
					status: "retrying",
					issue: retrying.issue,
					attempt: retrying.attempt,
					next_at: retrying.next_at,
				})
				return
			}
			if (state.completed.has(identifier)) {
				jsonResponse(res, 200, {
					status: "completed",
					identifier,
				})
				return
			}
			jsonResponse(res, 404, { error: "Issue not found" })
			return
		}

		if (req.method !== "GET" && req.method !== "POST") {
			jsonResponse(res, 405, { error: "Method not allowed" })
			return
		}

		jsonResponse(res, 404, { error: "Not found" })
	})

	return server
}
