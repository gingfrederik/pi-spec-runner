/** Which error of a response means that the model cannot be reached for a while. */

// Anthropic sends a spent limit also as an invalid request.
const SPENT = /out of extra usage|usage limits?\b/i;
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
const PASSES = new RegExp(
	[
		"rate.?limit|too many requests|limit (was )?reached|hit your (\\w+ )?limit|quota|overloaded",
		"\\b(429|5\\d\\d)\\b|server.?error|internal.?error|api_error|service.?unavailable|provider returned error",
		"fetch failed|network.?error|connection.?(error|refused|reset|lost|(was )?closed)|socket hang up|other side closed|terminated",
		"websocket (error|closed)|upstream connect error|did not get a response",
		"ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH",
		"timed? ?out|stream ended|ended without",
	].join("|"),
	"i",
);

/** A usage limit, a network drop or a server error: it passes by itself. */
export function isOutage(error: string): boolean {
	return SPENT.test(error) || (!STAYS.test(error) && PASSES.test(error));
}
