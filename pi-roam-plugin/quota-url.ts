// Where Sextant (the Telemetry Hub) is, for everything the plugin reads from it (cache status, quota). Server only.

export const DEFAULT_QUOTA_URL = "https://quota.homelab.jonmast.com";

/** The server's environment (tests), else the `quotaURL` option of `jonmast.bifrost.json`, else the default. */
export function quotaURL(configured?: string): string {
	return (process.env.PI_ROAM_BIFROST_QUOTA || configured?.trim() || DEFAULT_QUOTA_URL).replace(/\/+$/, "");
}
