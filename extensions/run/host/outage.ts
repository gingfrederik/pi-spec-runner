/** Which error of a response means that the model cannot be reached for a while. */

// A limit that lasts for hours or days. Anthropic sends one also as an invalid request.
const SPENT = /out of (extra usage|budget)|usage[ _]?limit|"code"\s*:\s*"?1308\b|\b(hour(ly)?|daily|weekly|monthly|today's)\b.{0,40}\b(limit|allowance)/i;
// Login, invalid request and context errors: waiting does not help. They can name what the next pattern finds.
const STAYS = new RegExp(
	[
		"\\b40[13]\\b|authentication|unauthori[sz]ed|permission_error",
		"(invalid|incorrect)[\\w -]{0,10}api[ _-]?key|token (has )?expired|/login",
		"invalid[ _]request",
		"prompt is too long|input is too long|request_too_large|context.?(length|window|limit)|maximum context",
	].join("|"),
	"i",
);
// Holds all that Pi itself tries again (pi-ai, utils/retry.ts), but for `schema_enforcement_failed`: that is the model's own output.
const PASSES = new RegExp(
	[
		"rate.?limit|rate increased|too many requests|throttl|limit[ _](was )?reached|hit your (\\w+ )?limit|quota|ResourceExhausted|retry delay",
		"overloaded|at capacity|high demand|server[ _]busy|servers are (currently )?busy|admission ceiling",
		"\\b(429|5\\d\\d)\\b|server.?error|internal.?error|api_error|provider.?returned.?(an.?)?error",
		"service.?(is.?)?unavailable|temporarily.?unavailable|subscription_sharing_us(age|er)_unavailable",
		"upstream.?(connect|request.?failed|stream)|(forward|retrying) upstream|reset before headers",
		"fetch failed|network.?error|connection( to the provider)?.?(was )?(error|refused|reset|lost|closed)|socket hang up|other side closed|terminated",
		"websocket.?(error|closed)|request to \\S+ failed, reason|getaddrinfo",
		"ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH",
		"timed? ?out|did not get a response|ended without|stream.?(was )?(ended|interrupted|disconnected|failed)|stream has been canceled",
		"cut short after|before it was complete|before completing the response|empty response|failure while generating",
		"finish_reason: error|stopped with: (error|malformed_response)",
		"retry your request|try your request again|repeat the request later",
	].join("|"),
	"i",
);

/** A usage limit, a network drop or a server error: it passes by itself. */
export function isOutage(error: string): boolean {
	return SPENT.test(error) || (!STAYS.test(error) && PASSES.test(error));
}
