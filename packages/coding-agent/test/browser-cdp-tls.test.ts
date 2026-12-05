import { expect, test } from "bun:test";
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import type { TLSSocket } from "node:tls";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import puppeteer from "puppeteer-core";
import { probeCdpResponse, secureCdpWebSocketEndpoint, waitForCdp } from "../src/tools/browser/attach";

// Run with NODE_EXTRA_CA_CERTS pointing at the fixture CA and CDP_TLS_CERT/KEY.
test.skipIf(!process.env.CDP_TLS_CERT)(
	"real Chromium discovery and attach through TLS, plus plain loopback",
	async () => {
		const browser = await puppeteer.launch({
			executablePath: process.env.CHROMIUM_PATH ?? "/run/current-system/sw/bin/chromium",
			headless: true,
			args: ["--no-sandbox"],
		});
		const upstream = new URL(browser.wsEndpoint());
		const plain = `http://${upstream.host}`;
		const sockets = new Set<Duplex>();
		let host = "";
		let sni = "";
		const server = createServer(
			{ cert: readFileSync(process.env.CDP_TLS_CERT!), key: readFileSync(process.env.CDP_TLS_KEY!) },
			async (req, res) => {
				host = req.headers.host ?? "";
				sni = (req.socket as TLSSocket).servername || "";
				const response = await fetch(`${plain}${req.url}`, { proxy: "" });
				res.writeHead(response.status, { "content-type": "application/json" });
				res.end(await response.text());
			},
		);
		server.on("upgrade", (req, socket, head) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			const remote = connect(Number(upstream.port), upstream.hostname, () => {
				const headers = [];
				for (let i = 0; i < req.rawHeaders.length; i += 2)
					headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
				remote.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers.join("\r\n")}\r\n\r\n`);
				if (head.length) remote.write(head);
				socket.pipe(remote).pipe(socket);
			});
			socket.on("error", () => remote.destroy());
			socket.on("close", () => remote.destroy());
			remote.on("error", () => socket.destroy());
			remote.on("close", () => socket.destroy());
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const secure = `https://localhost:${port}`;
		try {
			await waitForCdp(secure, 5000);
			expect((await probeCdpResponse(`${secure}/json/version`, { timeoutMs: 2000 }))?.status).toBe(200);
			expect(host).toBe(`localhost:${port}`);
			expect(sni).toBe("localhost");
			const endpoint = await secureCdpWebSocketEndpoint(secure);
			expect(endpoint).toStartWith(`wss://localhost:${port}/`);
			const attached = await puppeteer.connect({ browserWSEndpoint: endpoint });
			expect(await attached.version()).toContain("Chrome");
			await attached.disconnect();
			await waitForCdp(plain, 5000);
			const loopback = await puppeteer.connect({ browserURL: plain });
			expect(await loopback.version()).toContain("Chrome");
			await loopback.disconnect();
		} finally {
			for (const socket of sockets) socket.destroy();
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
			await browser.close();
		}
	},
	30000,
);
