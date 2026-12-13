// Chromium for runs against a site served on this machine: every host name
// but 127.0.0.1 and localhost fails to resolve, so no page can reach the
// network, and QUIC stays off so nothing bypasses that resolver.
import { type Browser, chromium } from "playwright";

export function launchLoopbackBrowser(): Promise<Browser> {
	return chromium.launch({
		args: [
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
			"--disable-quic",
		],
	});
}
