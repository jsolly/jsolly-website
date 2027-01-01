// TEMPORARY: lists the fonts Chromium really draws each sampled page's text with.
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { SAMPLE } from "../monitoring/constants.js";
import { launchLoopbackBrowser } from "../monitoring/loopback-browser.js";

const types = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".webp": "image/webp",
	".png": "image/png",
	".woff2": "font/woff2",
};
const server = createServer(async (req, res) => {
	try {
		let path = join(
			"dist",
			decodeURIComponent(new URL(req.url, "http://localhost").pathname),
		);
		if ((await stat(path)).isDirectory()) path = join(path, "index.html");
		res.setHeader("Content-Type", types[extname(path)] ?? "text/plain");
		res.end(await readFile(path));
	} catch {
		res.writeHead(404).end();
	}
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await launchLoopbackBrowser();
const report = {};
const queue = SAMPLE.flatMap((path) =>
	[1280, 390].map((width) => [path, width]),
);

async function survey(path, width) {
	const context = await browser.newContext({
		viewport: { width, height: 900 },
		bypassCSP: true,
		serviceWorkers: "block",
	});
	const page = await context.newPage();
	await page.goto(origin + path, { waitUntil: "load" });
	await page.waitForFunction(
		() => !document.querySelector("astro-island[ssr]"),
	);
	await page.evaluate(() => document.fonts.ready);
	// Marks each element that holds text of its own.
	const texts = await page.evaluate(() => {
		const found = [];
		for (const element of document.body.querySelectorAll("*")) {
			const own = [...element.childNodes]
				.filter((node) => node.nodeType === Node.TEXT_NODE)
				.map((node) => node.data.trim())
				.join(" ")
				.trim();
			if (!own || !element.checkVisibility()) continue;
			element.setAttribute("data-survey", String(found.length));
			const box = element.getBoundingClientRect();
			found.push({
				tag: `${element.tagName.toLowerCase()}.${element.className}`.slice(
					0,
					60,
				),
				text: own.slice(0, 40),
				family: getComputedStyle(element).fontFamily.slice(0, 50),
				size: `${box.width.toFixed(1)}x${box.height.toFixed(1)}`,
			});
		}
		return found;
	});
	const cdp = await context.newCDPSession(page);
	await cdp.send("DOM.enable");
	await cdp.send("CSS.enable");
	const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
	const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
		nodeId: root.nodeId,
		selector: "[data-survey]",
	});
	const fonts = await Promise.all(
		nodeIds.map((nodeId) =>
			cdp.send("CSS.getPlatformFontsForNode", { nodeId }),
		),
	);
	const height = await page.evaluate(() => document.body.scrollHeight);
	report[`${width} ${path}`] = {
		height,
		texts: texts.map((text, index) => ({
			...text,
			fonts: fonts[index].fonts
				.map((font) => `${font.familyName}${font.isCustomFont ? "*" : ""}`)
				.sort()
				.join(" + "),
		})),
	};
	await context.close();
}

async function drain() {
	const next = queue.shift();
	if (!next) return;
	await survey(...next);
	return drain();
}
await Promise.all(Array.from({ length: 4 }, drain));
await browser.close();
server.close();

const [output, before] = process.argv.slice(2);
await writeFile(output, JSON.stringify(report));
const totals = {};
for (const { texts } of Object.values(report))
	for (const { fonts } of texts) totals[fonts] = (totals[fonts] ?? 0) + 1;
console.info("FONTS", JSON.stringify(totals, null, 1));
if (before) {
	const old = JSON.parse(await readFile(before, "utf8"));
	const seen = {};
	for (const [key, { height, texts }] of Object.entries(report)) {
		const was = old[key];
		if (was.height !== height || was.texts.length !== texts.length)
			console.info(
				"PAGE",
				key,
				was.height,
				"->",
				height,
				was.texts.length,
				"->",
				texts.length,
			);
		for (const [index, text] of texts.entries()) {
			const prior = was.texts[index];
			if (!prior || (prior.fonts === text.fonts && prior.size === text.size))
				continue;
			const change = `${prior.fonts} -> ${text.fonts} [${text.family}]`;
			seen[change] ??= { count: 0, resized: 0, examples: [] };
			seen[change].count++;
			if (prior.size !== text.size) seen[change].resized++;
			if (seen[change].examples.length < 4)
				seen[change].examples.push(
					`${key} ${text.tag} "${text.text}" ${prior.size} -> ${text.size}`,
				);
		}
	}
	console.info("CHANGED", JSON.stringify(seen, null, 1));
}
