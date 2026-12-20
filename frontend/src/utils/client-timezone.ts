/** Request header that tells the backend which calendar day the browser is on, for the day guards on dose IDs. */
export const CLIENT_TIMEZONE_HEADER = "X-Client-Timezone";

function getBrowserTimezone(): string | null {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
	} catch {
		return null;
	}
}

/** Adds the browser's IANA time zone to the request headers; unchanged when the zone cannot be determined. */
export function withClientTimezone(init?: RequestInit): RequestInit {
	const timezone = getBrowserTimezone();
	if (!timezone) return init ?? {};
	const headers = new Headers(init?.headers);
	headers.set(CLIENT_TIMEZONE_HEADER, timezone);
	return { ...init, headers };
}
