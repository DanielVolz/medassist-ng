import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_TIMEZONE_HEADER, withClientTimezone } from "../../utils/client-timezone";

function stubBrowserTimezone(timeZone: string | undefined) {
	vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone } as never);
}

describe("withClientTimezone", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("adds the browser time zone and keeps the other request options", () => {
		stubBrowserTimezone("Pacific/Auckland");

		const init = withClientTimezone({ method: "POST", headers: { "Content-Type": "application/json" } });

		const headers = new Headers(init.headers);
		expect(headers.get(CLIENT_TIMEZONE_HEADER)).toBe("Pacific/Auckland");
		expect(headers.get("Content-Type")).toBe("application/json");
		expect(init.method).toBe("POST");
	});

	it("adds the header to requests without options", () => {
		stubBrowserTimezone("Pacific/Honolulu");

		expect(new Headers(withClientTimezone().headers).get(CLIENT_TIMEZONE_HEADER)).toBe("Pacific/Honolulu");
	});

	it("sends no header when the time zone cannot be determined", () => {
		stubBrowserTimezone(undefined);
		const original = { method: "GET" };

		expect(withClientTimezone(original)).toBe(original);
		expect(new Headers(withClientTimezone().headers).has(CLIENT_TIMEZONE_HEADER)).toBe(false);
	});

	it("sends no header when reading the time zone throws", () => {
		vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(() => {
			throw new RangeError("unsupported");
		});

		expect(new Headers(withClientTimezone().headers).has(CLIENT_TIMEZONE_HEADER)).toBe(false);
	});
});
