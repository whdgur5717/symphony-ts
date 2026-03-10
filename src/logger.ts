type LogLevel = "debug" | "info" | "warn" | "error"

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
}

function isLogLevel(v: unknown): v is LogLevel {
	return typeof v === "string" && v in LEVEL_ORDER
}

function formatValue(v: unknown): string {
	if (v !== null && typeof v === "object") {
		return JSON.stringify(v)
	}
	const s = String(v)
	if (s.includes(" ") || s.includes("=") || s.includes('"') || s === "") {
		return `"${s.replace(/"/g, '\\"')}"`
	}
	return s
}

function formatContext(ctx: Record<string, unknown>): string {
	return Object.entries(ctx)
		.map(([k, v]) => `${k}=${formatValue(v)}`)
		.join(" ")
}

export interface Logger {
	debug(msg: string, ctx?: Record<string, unknown>): void
	info(msg: string, ctx?: Record<string, unknown>): void
	warn(msg: string, ctx?: Record<string, unknown>): void
	error(msg: string, ctx?: Record<string, unknown>): void
	child(bindings: Record<string, unknown>): Logger
}

export function createLogger(level?: LogLevel, boundCtx?: Record<string, unknown>): Logger {
	const envLevel = process.env.LOG_LEVEL
	const minLevel: LogLevel = level ?? (isLogLevel(envLevel) ? envLevel : "info")
	const minOrder = LEVEL_ORDER[minLevel]
	const baseCtx = boundCtx ?? {}

	function log(lvl: LogLevel, msg: string, ctx?: Record<string, unknown>): void {
		if (LEVEL_ORDER[lvl] < minOrder) return
		const ts = new Date().toISOString()
		const merged = { ...baseCtx, ...ctx }
		const ctxStr = Object.keys(merged).length ? " " + formatContext(merged) : ""
		const line = `${ts} level=${lvl} msg=${formatValue(msg)}${ctxStr}`
		if (lvl === "error") {
			process.stderr.write(line + "\n")
		} else {
			process.stdout.write(line + "\n")
		}
	}

	return {
		debug: (msg, ctx) => log("debug", msg, ctx),
		info: (msg, ctx) => log("info", msg, ctx),
		warn: (msg, ctx) => log("warn", msg, ctx),
		error: (msg, ctx) => log("error", msg, ctx),
		child(bindings) {
			return createLogger(minLevel, {
				...baseCtx,
				...bindings,
			})
		},
	}
}
