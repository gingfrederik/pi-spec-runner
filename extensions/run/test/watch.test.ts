import assert from "node:assert/strict";
import { test } from "node:test";
import { isOutage } from "../host/outage.ts";
import { careOf, type Seen } from "../host/watch.ts";
import type { StepState } from "../step/session.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.parse("2026-01-10T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const LIMIT = "You're out of extra usage";
const st = (x: Partial<StepState> & { quiet?: number } = {}) =>
	({ at: iso(NOW - (x.quiet ?? 0)), tools: [], error: null, answered: iso(NOW - HOUR), ...x }) as StepState;
const tool = [{ id: "1", name: "bash", since: iso(NOW - 5 * HOUR) }];
const seen = (x: Partial<Seen> = {}): Seen => ({
	now: NOW, awake_since: NOW - 9 * DAY, started: NOW - 9 * DAY, opened: NOW - 9 * DAY, reopened: 0,
	runs: true, paused: false, subagents: 0, written: 0, state: st(), ...x,
});
const care = (x: Partial<Seen>) => {
	const c = careOf(seen(x));
	return c.do === "reopen" ? (c.counts ? "reopen" : "reopen free") : c.do;
};

for (const [name, x, want] of [
	["it works", {}, "wait"],
	["quiet for 29 minutes", { state: st({ quiet: 29 * MIN }) }, "wait"],
	["quiet for 30 minutes", { state: st({ quiet: 30 * MIN }) }, "reopen"],
	["quiet, but it was opened 5 minutes ago", { state: st({ quiet: 40 * MIN }), opened: NOW - 5 * MIN }, "wait"],
	["quiet for a night in which the computer slept", { state: st({ quiet: 8 * HOUR }), awake_since: NOW - MIN }, "wait"],
	["no state file, and opened 30 minutes ago", { state: null, opened: NOW - 30 * MIN }, "reopen"],
	["quiet, and auto-resume will continue it", { state: st({ quiet: 5 * HOUR, error: LIMIT }), paused: true }, "wait"],
	["a tool that says nothing for 2 hours", { state: st({ quiet: 2 * HOUR, tools: tool }) }, "wait"],
	["a tool that says nothing for 3 hours", { state: st({ quiet: 3 * HOUR, tools: tool }) }, "reopen"],
	["a subagent that wrote an hour ago", { state: st({ quiet: 5 * HOUR }), subagents: 1, written: NOW - HOUR }, "wait"],
	["a subagent that wrote nothing for 3 hours", { state: st({ quiet: 5 * HOUR }), subagents: 1, written: NOW - 3 * HOUR }, "reopen"],
	["its process is gone", { runs: false }, "reopen"],
	["its process is gone, whatever auto-resume planned", { runs: false, paused: true }, "reopen"],
	["gone, after two reopenings", { runs: false, reopened: 2 }, "give_up"],
	["quiet, after two reopenings", { state: st({ quiet: HOUR }), reopened: 2 }, "give_up"],
	["a usage limit, half an hour later", { state: st({ quiet: 30 * MIN, error: LIMIT }), reopened: 2 }, "reopen free"],
	["a network drop", { state: st({ quiet: 30 * MIN, error: "fetch failed" }) }, "reopen free"],
	["a model at capacity, after two reopenings",
		{ state: st({ quiet: 30 * MIN, error: "Selected model is at capacity. Please try a different model." }), reopened: 2 }, "reopen free"],
	["gone after a network drop", { runs: false, state: st({ error: "fetch failed" }) }, "reopen free"],
	["gone again right after it was opened for one", { runs: false, opened: NOW - MIN, state: st({ error: "fetch failed" }) }, "reopen"],
	["a network drop long ago, and nothing was heard since it was opened",
		{ state: st({ quiet: HOUR, error: "fetch failed" }), opened: NOW - 30 * MIN }, "reopen"],
	["the same after two reopenings", { state: st({ quiet: HOUR, error: LIMIT }), opened: NOW - 30 * MIN, reopened: 2 }, "give_up"],
	["a network drop right when it was opened", { state: st({ quiet: 30 * MIN, error: "fetch failed" }), opened: NOW - 30 * MIN }, "reopen free"],
	["an expired login", { state: st({ quiet: 30 * MIN, error: "401 authentication_error: token expired" }) }, "reopen"],
	["an outage, the last try 8 days after the last answer",
		{ state: st({ quiet: 30 * MIN, error: LIMIT, answered: iso(NOW - 8 * DAY - 30 * MIN) }) }, "give_up"],
	["an outage since its start 9 days ago", { state: st({ quiet: 30 * MIN, error: LIMIT, answered: null }) }, "give_up"],
	["an outage, asleep since the first day",
		{ state: st({ quiet: 7 * DAY, error: LIMIT, answered: iso(NOW - 8 * DAY - HOUR) }) }, "reopen free"],
] as [string, Partial<Seen>, string][])
	test(`a step: ${name} → ${want}`, () => assert.equal(care(x), want));

for (const [error, want] of [
	["You're out of extra usage", true],
	// A spent limit can come as an invalid request.
	['400 {"type":"error","error":{"type":"invalid_request_error","message":"You\'re out of extra usage. Add more at claude.ai"}}', true],
	['400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits."}}', true],
	["429 rate_limit_error", true],
	["Overloaded", true],
	["529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}", true],
	["500 status code (no body)", true],
	["503 Service Unavailable", true],
	["fetch failed", true],
	["read ECONNRESET", true],
	["The operation timed out", true],
	["stream ended before message_stop", true],
	["insufficient_quota", true],
	["WebSocket closed 1006", true],
	["WebSocket error", true],
	["upstream connect error or disconnect/reset before headers", true],
	["The socket connection was closed unexpectedly", true],
	["Provider returned error", true],
	["http2 request did not get a response", true],
	["OAuth token refresh: request to https://x failed, reason: getaddrinfo ENOTFOUND x", true],
	// The rest of what Pi itself tries again (pi-ai, utils/retry.ts).
	["Selected model is at capacity. Please try a different model.", true],
	["We're currently experiencing high demand, which may cause temporary errors.", true],
	["Our servers are currently busy, please try again later", true],
	["server_busy", true],
	["waited 73.4s in queue, reaching this model's admission ceiling of 60s; retry after the hinted delay", true],
	["Throttling error: Too many tokens, please wait before trying again.", true],
	["Request rate increased too quickly", true],
	["ResourceExhausted: Worker local total request limit reached", true],
	["The service is temporarily unavailable", true],
	["The provider is temporarily unavailable. Retry shortly.", true],
	["The upstream provider returned an error", true],
	["exceeded request buffer limit while retrying upstream", true],
	["unable to forward upstream", true],
	["Upstream request failed", true],
	["upstream_stream_read_error", true],
	["upstream_error: upstream SSE stream failed", true],
	["upstream reset before headers", true],
	["The stream was interrupted", true],
	["HTTP/2 stream failed", true],
	["The pending stream has been canceled (caused by: )", true],
	["stream disconnected before completion: stream closed before response.completed", true],
	["Claude Code's stream from Anthropic was cut short after the reply had begun", true],
	["The provider ended the response before it was complete.", true],
	["The connection to the provider was reset", true],
	["The provider reported a failure while generating the response", true],
	["Provider returned an empty response", true],
	["Upstream error from Relace: The model stopped before completing the response.", true],
	["Provider finish_reason: error", true],
	["Provider stopped with: malformed_response", true],
	["request to https://oauth2.googleapis.com/token failed, reason:", true],
	["websocket_connection_limit_reached", true],
	["The server asked for a retry delay of 300s", true],
	["An error occurred while processing your request. You can retry your request.", true],
	["Unable to process request. Repeat the request later.", true],
	["subscription_sharing_usage_unavailable", true],
	["subscription_sharing_user_unavailable", true],
	// Limits that last for hours or days: Pi gives these up at once.
	["subscription_sharing_usage_limit_exceeded", true],
	["GoUsageLimitError", true],
	["You have reached your weekly limit", true],
	['400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your weekly limit"}}', true],
	["5-hour limit reached", true],
	["You've reached your monthly Google AI Ultra allowance in third-party apps.", true],
	["You've reached today's included limit", true],
	["out of budget", true],
	['{"code":"1308","message":"x"}', true],
	["schema_enforcement_failed", false], // Pi tries it again, but no waiting helps: it is the model's own output
	["Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes", false],
	["You have reached your context limit", false],
	["no provider available for this model", false],
	["401 authentication_error", false],
	["invalid x-api-key", false],
	["prompt is too long: 213462 tokens > 200000 maximum", false],
	["input length and `max_tokens` exceed context limit: 199000 + 8192 > 200000", false],
	["400 invalid_request_error", false],
	["Request was aborted", false],
	["request req_5031 refused", false],
] as const)
	test(`${want ? "passes by itself" : "stays"}: ${error}`, () => assert.equal(isOutage(error), want));
