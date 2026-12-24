/** Which error of a response means that the model cannot be reached for a while. */

// The HTTP status, in the places where Pi and its providers write it: "503 …", "OpenAI API error (503): …", "status=503",
// {"error":{"code":503. Any other number can be an index, a size or a parameter's value: "input[512]".
const STATUS = /(?:^|(?:status|http|code|error|failed|returned|response|exception|unavailable)[\s:="'\\(]{0,6})([45]\d\d)\b/i;
// The statuses that Pi and the providers' SDKs try again (pi-ai, utils/provider-retry.ts).
const TRIED_AGAIN = /^(408|409|429|5\d\d)$/;
// opencode-go sends a failure of its upstream as 400 or 402, but with this type.
const SERVER_ERROR = /"type"\s*:\s*"server_error"/;
// A limit that lasts for hours or days. Providers send one also as an invalid request or as forbidden.
const SPENT = /out of (extra usage|budget)|usage[ _]?limit|insufficient_quota|quota[ _]?exceeded|exceeded.{0,30}\bquota|"code"\s*:\s*"?1308\b|\b(hour(ly)?|daily|weekly|monthly|today's)\b.{0,40}\b(limit|allowance)/i;
// Login, invalid request and context errors: waiting does not help. They can name what the next pattern finds. "Invalid request
// parameters" is not one of them: opencode-go says it of its upstream, and the same request gets its answer later.
const STAYS = new RegExp(
	[
		"authentication|unauthori[sz]ed|permission_error",
		"(invalid|incorrect)[\\w -]{0,10}api[ _-]?key|token (has )?expired|/login",
		"invalid_request|invalid request(?! parameters)",
		"prompt is too long|input is too long|request_too_large|context.?(length|window|limit)|maximum context",
	].join("|"),
	"i",
);
// For an error whose status does not decide: all that Pi itself tries again (pi-ai, utils/retry.ts), but for
// `schema_enforcement_failed`, which is the model's own output. Also an operation that was aborted: an abort by hand does not
// come this way, `agent_settled` says `aborted` first.
const PASSES = new RegExp(
	[
		"rate.?limit|rate increased|too many requests|throttl|limit[ _](was )?reached|hit your (\\w+ )?limit|quota|ResourceExhausted|retry delay",
		"overloaded|at capacity|high demand|server[ _]busy|servers are (currently )?busy|admission ceiling",
		"bad.?gateway|gateway.?time-?out|server.?error|internal.?error|api_error|provider.?returned.?(an.?)?error",
		"service.?(is.?)?unavailable|temporarily.?unavailable|subscription_sharing_us(age|er)_unavailable",
		"upstream.?(connect|request.?failed|stream)|(forward|retrying) upstream|reset before headers",
		"fetch failed|network.?error|connection( to the provider)?.?(was )?(error|refused|reset|lost|closed)|socket hang up|other side closed|terminated|operation was aborted",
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
	if (SPENT.test(error)) return true;
	// The status says more than the text: a refused request can name a "server_error", and a server error a login.
	const status = STATUS.exec(error)?.[1];
	if (status && TRIED_AGAIN.test(status)) return true;
	if (status && !SERVER_ERROR.test(error)) return false;
	return !STAYS.test(error) && PASSES.test(error);
}
