import { chromium } from "playwright";

export function launchTestBrowser({ headless = true } = {}) {
	return chromium.launch({
		headless,
		args: [
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
			"--disable-quic",
		],
	});
}
