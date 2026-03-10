import { describe, it, expect, afterEach } from "vitest"
import http from "node:http"
import { createServer } from "../src/server.js"
import type { Orchestrator } from "../src/orchestrator.js"
import type { Logger } from "../src/logger.js"

function makeLogger(): Logger {
	const noop = () => {}
	return { debug: noop, info: noop, warn: noop, error: noop, child: () => makeLogger() }
}

function makeOrchestrator(overrides: Partial<ReturnType<Orchestrator["getSnapshot"]>> = {}): Orchestrator {
	const snapshot = {
		running: [],
		retrying: [],
		completed: [],
		totals: { dispatched: 0, completed: 0, failed: 0, retried: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, seconds_running: 0 },
		...overrides,
	}
	return {
		getSnapshot: () => snapshot,
		getState: () => ({
			running: new Map(),
			claimed: new Set(),
			retryQueue: new Map(),
			completed: new Set(),
			totals: snapshot.totals,
		}),
		triggerTick: async () => {},
	} as unknown as Orchestrator
}

function request(server: http.Server, method: string, path: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const addr = server.address()
		if (!addr || typeof addr === "string") return reject(new Error("no address"))
		const req = http.request({ hostname: "127.0.0.1", port: addr.port, path, method }, (res) => {
			let body = ""
			res.on("data", (chunk: Buffer) => {
				body += chunk.toString()
			})
			res.on("end", () => resolve({ status: res.statusCode!, body }))
		})
		req.on("error", reject)
		req.end()
	})
}

let server: http.Server | null = null

afterEach(() => {
	if (server) {
		server.close()
		server = null
	}
})

function startServer(orchestrator?: Orchestrator): Promise<http.Server> {
	return new Promise((resolve) => {
		server = createServer(orchestrator ?? makeOrchestrator(), makeLogger())
		server.listen(0, () => resolve(server!))
	})
}

describe("HTTP 서버", () => {
	it("GET / 대시보드 HTML을 반환한다", async () => {
		const srv = await startServer()
		const res = await request(srv, "GET", "/")

		expect(res.status).toBe(200)
		expect(res.body).toContain("Symphony")
		expect(res.body).toContain("<!DOCTYPE html>")
	})

	it("GET /api/v1/state 스냅샷 JSON을 반환한다", async () => {
		const orch = makeOrchestrator({ completed: ["repo#1"] })
		const srv = await startServer(orch)
		const res = await request(srv, "GET", "/api/v1/state")

		expect(res.status).toBe(200)
		const data = JSON.parse(res.body)
		expect(data.completed).toEqual(["repo#1"])
	})

	it("POST /api/v1/refresh 수동 틱을 트리거한다", async () => {
		const srv = await startServer()
		const res = await request(srv, "POST", "/api/v1/refresh")

		expect(res.status).toBe(200)
		expect(JSON.parse(res.body)).toEqual({ ok: true })
	})

	it("존재하지 않는 경로에 404를 반환한다", async () => {
		const srv = await startServer()
		const res = await request(srv, "GET", "/nonexistent")

		expect(res.status).toBe(404)
	})

	it("허용되지 않은 메서드에 405를 반환한다", async () => {
		const srv = await startServer()
		const res = await request(srv, "DELETE", "/api/v1/state")

		expect(res.status).toBe(405)
	})
})
