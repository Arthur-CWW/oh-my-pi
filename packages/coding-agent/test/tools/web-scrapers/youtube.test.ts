import { unlink } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as toolsManager from "@oh-my-pi/pi-coding-agent/utils/tools-manager";
import { handleYouTube } from "@oh-my-pi/pi-coding-agent/web/scrapers/youtube";
import { getDocsRsCacheDir, ptree } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";

const SKIP = !Bun.env.WEB_FETCH_INTEGRATION;

describe.skipIf(SKIP)("handleYouTube", () => {
	it("returns null for non-YouTube URLs", async () => {
		const result = await handleYouTube("https://example.com", 10);
		expect(result).toBeNull();
	});

	it("returns null for invalid YouTube URLs", async () => {
		const result = await handleYouTube("https://youtube.com/invalid", 10);
		expect(result).toBeNull();
	});

	it("handles youtube.com/watch?v= format", async () => {
		// Use Rick Astley's "Never Gonna Give You Up" - a stable, well-known video
		const result = await handleYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 30);
		if (!result) throw new Error("expected YouTube result");
		const method = result.method;
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(method);
		if (method === "parallel") {
			expect(result.contentType).toBe("text/markdown");
			expect(result.finalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		} else if (method === "youtube") {
			expect(result.contentType).toBe("text/markdown");
			expect(result.content).toContain("Video ID");
			expect(result.content).toContain("dQw4w9WgXcQ");
		} else {
			expect(result.content).toContain("yt-dlp could not be installed");
		}
	}, 30000);

	it("handles youtu.be/ short format", async () => {
		const result = await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 30);
		if (!result) throw new Error("expected YouTube result");
		const method = result.method;
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(method);
		if (method === "youtube") {
			expect(result.content).toContain("dQw4w9WgXcQ");
		} else if (method === "parallel") {
			expect(result.finalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		}
	}, 30000);

	it("handles youtube.com/shorts/ format", async () => {
		// Use a stable YouTube Shorts video
		const result = await handleYouTube("https://www.youtube.com/shorts/jNQXAC9IVRw", 30);
		if (!result) throw new Error("expected YouTube result");
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(result.method);
		if (result.method === "youtube") {
			expect(result.content).toContain("jNQXAC9IVRw");
		}
	}, 30000);

	it("handles youtube.com/embed/ format", async () => {
		const result = await handleYouTube("https://www.youtube.com/embed/dQw4w9WgXcQ", 30);
		if (!result) throw new Error("expected YouTube result");
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(result.method);
		if (result.method === "youtube") {
			expect(result.content).toContain("dQw4w9WgXcQ");
		}
	}, 30000);

	it("handles youtube.com/v/ format", async () => {
		const result = await handleYouTube("https://www.youtube.com/v/dQw4w9WgXcQ", 30);
		if (!result) throw new Error("expected YouTube result");
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(result.method);
		if (result.method === "youtube") {
			expect(result.content).toContain("dQw4w9WgXcQ");
		}
	}, 30000);

	it("handles m.youtube.com mobile URLs", async () => {
		const result = await handleYouTube("https://m.youtube.com/watch?v=dQw4w9WgXcQ", 30);
		if (!result) throw new Error("expected YouTube result");
		expect(["parallel", "youtube", "youtube-no-ytdlp"]).toContain(result.method);
		if (result.method === "youtube") {
			expect(result.content).toContain("dQw4w9WgXcQ");
		}
	}, 30000);

	it("extracts video metadata when yt-dlp is available", async () => {
		const result = await handleYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 30);
		expect(result).not.toBeNull();

		// If yt-dlp is available, should have metadata
		if (result?.method === "youtube") {
			expect(result.content).toContain("Video ID");
			expect(result.content).toContain("Channel");
			// Duration renders as M:SS or H:MM:SS, upload date as YYYY-MM-DD.
			if (result.content.includes("Duration")) {
				expect(result.content).toMatch(/Duration.*\d+:\d{2}/);
			}
			if (result.content.includes("Uploaded")) {
				expect(result.content).toMatch(/Uploaded.*\d{4}-\d{2}-\d{2}/);
			}
		}

		// If yt-dlp is not available, should indicate that
		if (result?.method === "youtube-no-ytdlp") {
			expect(result.content).toContain("yt-dlp could not be installed");
			expect(result.notes).toContain("yt-dlp installation failed");
		}
	}, 30000);

	it("handles videos with transcripts gracefully", async () => {
		// This video should have captions
		const result = await handleYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 30);
		expect(result).not.toBeNull();

		if (result?.method === "youtube") {
			// Either has transcript or explicitly notes it's not available
			const hasTranscript = result.content.includes("Transcript");
			const noTranscriptNote = result.content.includes("No transcript available");
			expect(hasTranscript || noTranscriptNote).toBe(true);
		}
	}, 30000);

	it("normalizes video URLs to canonical format", async () => {
		// Different input formats should normalize to same canonical URL
		const result = await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 30);
		expect(result).not.toBeNull();
		expect(result?.finalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	}, 30000);

	it("handles playlist URLs by extracting video ID", async () => {
		const result = await handleYouTube(
			"https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf",
			30,
		);
		if (!result) throw new Error("expected YouTube result");
		if (result.method === "youtube") {
			expect(result.content).toContain("dQw4w9WgXcQ");
		} else {
			expect(result.finalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		}
	}, 30000);

	it("includes subtitle source information when available", async () => {
		const result = await handleYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 30);

		if (result?.method === "youtube") {
			// If transcript is present, should note the source
			const hasManualNote = result.notes.includes("Using manual subtitles");
			const hasAutoNote = result.notes.includes("Using auto-generated captions");
			const hasNoSubsNote = result.notes.includes("No subtitles/captions available");

			// Should have exactly one of these
			const noteCount = [hasManualNote, hasAutoNote, hasNoSubsNote].filter(Boolean).length;
			expect(noteCount).toBeGreaterThanOrEqual(1);
		}
	}, 30000);

	it("handles www prefix variations", async () => {
		const withWww = await handleYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ", 30);
		const withoutWww = await handleYouTube("https://youtube.com/watch?v=dQw4w9WgXcQ", 30);

		expect(withWww).not.toBeNull();
		expect(withoutWww).not.toBeNull();
		expect(withWww?.finalUrl).toBe(withoutWww?.finalUrl);
	}, 30000);
});

const TEST_VIDEO_ID = crypto.randomUUID().replaceAll("-", "").slice(0, 11);
const VIDEO_URL = `https://www.youtube.com/watch?v=${TEST_VIDEO_ID}`;
const CACHE_PATH = path.join(getDocsRsCacheDir(), "youtube", `${TEST_VIDEO_ID}.json`);

const MANUAL_VTT = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:04.000
Never gonna give you up

00:00:04.000 --> 00:00:07.000
Never gonna let you down
`;

const AUTO_VTT = `WEBVTT
Kind: captions
Language: en

00:00:00.500 --> 00:00:03.500
automatically generated caption

00:00:03.500 --> 00:00:06.500
second generated caption
`;

/** YouTube ASR VTT: each cue repeats the previous line above the new, word-timed one. */
const ROLLING_VTT = `WEBVTT
Kind: captions
Language: en

00:00:00.080 --> 00:00:02.000 align:start position:0%
so<00:00:00.400><c> we</c><00:00:00.720><c> started</c>

00:00:02.000 --> 00:00:02.010 align:start position:0%
so we started

00:00:02.010 --> 00:00:04.500 align:start position:0%
so we started
&gt;&gt;<00:00:02.300><c> the</c><00:00:02.600><c> company</c><00:00:03.000><c> in</c><00:00:03.200><c> a</c><00:00:03.400><c> garage</c>

01:02:05.000 --> 01:02:07.000 align:start position:0%
&gt;&gt; the company in a garage
and<00:00:05.300><c> it</c><00:00:05.600><c> grew</c>
`;

/** yt-dlp `--dump-json` record with the caption maps the scraper branches on. */
function metaJson(overrides: Record<string, unknown>): string {
	return JSON.stringify({
		title: "Never Gonna Give You Up",
		channel: "Rick Astley",
		description: "Official video for the song.",
		duration: 213,
		upload_date: "20091025",
		view_count: 1_500_000_000,
		...overrides,
	});
}

interface FakeSpawn {
	ok?: boolean;
	stdout?: string;
	stderr?: string;
	/** Written for the first requested `--sub-lang` as `<-o>.<lang>.vtt`, like a real yt-dlp download. */
	subtitle?: string;
	/**
	 * Per-language transfers: a string is written as `<-o>.<lang>.vtt`, `null` is a
	 * failed transfer (e.g. HTTP 429) that writes nothing and fails the process.
	 */
	subtitles?: Record<string, string | null>;
}

/**
 * Fake yt-dlp: the combined `--dump-json` spawn yields metadata plus the manual
 * subtitle, `--write-auto-sub` is the automatic-caption fallback. Returns the
 * invocations in order so tests can assert how many processes were started.
 */
function fakeYtDlp(metadata: FakeSpawn, autoCaptions?: FakeSpawn): string[][] {
	const calls: string[][] = [];
	const finish = async (spawn: FakeSpawn, args: string[]) => {
		const template = args[args.indexOf("-o") + 1];
		const requested = args[args.indexOf("--sub-lang") + 1]?.split(",") ?? [];
		// --dump-json implies --simulate, which returns before yt-dlp writes subtitle files.
		const writesSubs = args.includes("--write-sub") || args.includes("--write-auto-sub");
		const simulates = args.includes("--dump-json") && !args.includes("--no-simulate");
		const transfers = spawn.subtitles ?? (spawn.subtitle ? { [requested[0]]: spawn.subtitle } : {});
		let failed = false;
		if (writesSubs && !simulates) {
			for (const lang of requested) {
				const content = transfers[lang];
				if (content === null) failed = true;
				else if (content !== undefined) await Bun.write(`${template}.${lang}.vtt`, content);
			}
		}
		const ok = spawn.ok ?? !failed;
		return { ok, stdout: spawn.stdout ?? "", stderr: spawn.stderr ?? "", exitCode: ok ? 0 : 1 };
	};
	vi.spyOn(toolsManager, "ensureTool").mockResolvedValue("/usr/bin/yt-dlp");
	vi.spyOn(ptree, "exec").mockImplementation((async (cmd: string[]) => {
		const args = [...cmd];
		calls.push(args);
		if (args.includes("--dump-json")) return finish(metadata, args);
		if (args.includes("--write-auto-sub") && autoCaptions) return finish(autoCaptions, args);
		throw new Error(`unexpected yt-dlp invocation: ${args.join(" ")}`);
	}) as never);
	return calls;
}

describe("handleYouTube yt-dlp captions", () => {
	let settingsState: SettingsTestState;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		// Keep the suite on the yt-dlp path instead of the Parallel extract branch.
		await Settings.init({ inMemory: true, overrides: { "providers.fetch": "native" } });
		// The Defuddle fallback fetches YouTube directly; keep the suite offline.
		fakeYouTubeHttp({});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreSettingsTestState(settingsState);
		await unlink(CACHE_PATH).catch(() => {});
	});

	it("keeps metadata and manual subtitles when the combined spawn exits nonzero", async () => {
		const calls = fakeYtDlp({
			ok: false,
			// yt-dlp prints --dump-json before it writes subtitle files, so a
			// failing subtitle transfer exits nonzero with valid JSON on stdout.
			stdout: metaJson({
				subtitles: { en: [{ ext: "vtt", url: "https://example.com/en.vtt" }] },
				automatic_captions: { "en-orig": [{ ext: "vtt", url: "https://example.com/auto.vtt" }] },
			}),
			stderr: "ERROR: unable to download subtitles: HTTP Error 403",
			subtitle: MANUAL_VTT,
		});

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.method).toBe("youtube");
		expect(result?.content).toContain("# Never Gonna Give You Up");
		expect(result?.content).toContain("**Channel:** Rick Astley");
		expect(result?.content).toContain("**Duration:** 3:33");
		expect(result?.content).toContain(`**Video ID:** ${TEST_VIDEO_ID}`);
		expect(result?.content).toContain("## Transcript (manual)");
		expect(result?.content).toContain("Never gonna give you up");
		expect(result?.notes).toContain("Using manual subtitles");
		// Metadata and subtitles share a single process; no fallback spawn.
		expect(calls).toHaveLength(1);
	});

	it("reuses a successful transcript across URL forms", async () => {
		const calls = fakeYtDlp({ stdout: metaJson({ subtitles: { en: [{ ext: "vtt" }] } }), subtitle: MANUAL_VTT });
		const first = await handleYouTube(VIDEO_URL, 30);
		const alias = `https://youtu.be/${TEST_VIDEO_ID}`;
		const second = await handleYouTube(alias, 30);
		expect(first?.content).toContain("**0:01**");
		expect(second?.content).toBe(first?.content);
		expect(second?.url).toBe(alias);
		expect(calls).toHaveLength(1);
	});

	it("does not cache failed transcript retrievals", async () => {
		const calls = fakeYtDlp({ stdout: metaJson({}) });
		await handleYouTube(VIDEO_URL, 30);
		await handleYouTube(VIDEO_URL, 30);
		expect(calls).toHaveLength(2);
	});

	it("falls back to automatic captions when the manual subtitle transfer failed", async () => {
		const calls = fakeYtDlp(
			{
				ok: false,
				stdout: metaJson({
					subtitles: { en: [{ ext: "vtt", url: "https://example.com/en.vtt" }] },
					automatic_captions: { "en-orig": [{ ext: "vtt", url: "https://example.com/auto.vtt" }] },
				}),
				stderr: "ERROR: unable to download subtitles: HTTP Error 403",
			},
			{ ok: true, subtitle: AUTO_VTT },
		);

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.method).toBe("youtube");
		// Metadata survives the failed subtitle transfer instead of degrading
		// to the "YouTube Video" placeholder.
		expect(result?.content).toContain("# Never Gonna Give You Up");
		expect(result?.content).not.toContain("# YouTube Video");
		expect(result?.content).toContain("## Transcript (auto-generated)");
		expect(result?.content).toContain("automatically generated caption");
		expect(result?.notes).toContain("Using auto-generated captions");
		expect(calls).toHaveLength(2);
	});

	it("falls back to automatic captions when only automatic captions are advertised", async () => {
		const calls = fakeYtDlp(
			{ ok: true, stdout: metaJson({ automatic_captions: { "en-orig": [{ ext: "vtt" }] } }) },
			{
				ok: true,
				subtitle: AUTO_VTT,
			},
		);

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.method).toBe("youtube");
		expect(result?.content).toContain("## Transcript (auto-generated)");
		expect(result?.content).toContain("second generated caption");
		expect(result?.notes).toContain("Using auto-generated captions");
		expect(calls).toHaveLength(2);
	});

	it("reports no transcript when the spawn yields no usable JSON", async () => {
		const calls = fakeYtDlp({ ok: false, stdout: "", stderr: "ERROR: Video unavailable" });

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.method).toBe("youtube");
		expect(result?.content).toContain("# YouTube Video");
		expect(result?.content).toContain("*No transcript available for this video.*");
		expect(result?.notes).toContain("No subtitles/captions available");
		// No caption maps parsed, so the automatic-caption fallback never spawns.
		expect(calls).toHaveLength(1);
	});

	it("reads manual English subtitles of a normally captioned video in one process", async () => {
		const calls = fakeYtDlp({
			ok: true,
			stdout: metaJson({
				language: "en",
				subtitles: { en: [{ ext: "vtt", url: timedtext("en") }] },
				automatic_captions: {
					"en-orig": [{ ext: "vtt", url: timedtext("en") }],
					en: [{ ext: "vtt", url: timedtext("en") }],
				},
			}),
			subtitle: MANUAL_VTT,
		});

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.content).toEndWith(
			"## Transcript (manual)\n\n**0:01** · Never gonna give you up Never gonna let you down",
		);
		expect(result?.notes).toContain("Using manual subtitles");
		expect(calls).toHaveLength(1);
		expect(subLangOf(calls[0])).toBe("en,en-US,en-GB");
	});

	it("renders rolling auto-captions as deduplicated timestamped paragraphs", async () => {
		fakeYtDlp(
			{ ok: true, stdout: metaJson({ automatic_captions: { "en-orig": [{ ext: "vtt", url: timedtext("en") }] } }) },
			{ subtitle: ROLLING_VTT },
		);

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.content).toEndWith(
			"## Transcript (auto-generated)\n\n**0:00** · so we started >> the company in a garage\n\n**1:02:05** · and it grew",
		);
	});

	it("downloads only the original en-orig track when the translated en track is rate-limited", async () => {
		// Dubbed-audio videos list YouTube's machine translations (tlang=en) of the
		// Hindi/Spanish dubs under `en`; those return HTTP 429, `en-orig` does not.
		const calls = fakeYtDlp(
			{
				ok: true,
				stdout: metaJson({
					language: "en-US",
					automatic_captions: {
						en: [
							{ ext: "vtt", url: timedtext("en") },
							{ ext: "vtt", url: timedtext("hi", "en") },
							{ ext: "vtt", url: timedtext("es-US", "en") },
						],
						"en-orig": [{ ext: "vtt", url: timedtext("en") }],
						"hi-orig": [{ ext: "vtt", url: timedtext("hi") }],
					},
				}),
			},
			{ subtitles: { en: null, "en-orig": AUTO_VTT } },
		);

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(calls).toHaveLength(2);
		expect(subLangOf(calls[1])).toBe("en-orig");
		expect(result?.content).toContain("## Transcript (auto-generated)");
		expect(result?.content).toContain("automatically generated caption");
		expect(result?.notes).toContain("Using auto-generated captions");
	});

	it("never requests translated captions and falls back to the video's original-language ASR", async () => {
		const calls = fakeYtDlp(
			{
				ok: true,
				stdout: metaJson({
					language: "ja",
					automatic_captions: {
						en: [{ ext: "vtt", url: timedtext("ja", "en") }],
						"ja-orig": [{ ext: "vtt", url: timedtext("ja") }],
					},
				}),
			},
			{ subtitles: { en: null, "ja-orig": AUTO_VTT } },
		);

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(subLangOf(calls[1])).toBe("ja-orig");
		expect(result?.content).toContain("## Transcript (auto-generated, ja)");
		expect(result?.content).toContain("second generated caption");
	});

	it("skips the automatic-caption spawn when only translated tracks exist", async () => {
		const calls = fakeYtDlp({
			ok: true,
			stdout: metaJson({ automatic_captions: { en: [{ ext: "vtt", url: timedtext("de", "en") }] } }),
		});

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(calls).toHaveLength(1);
		expect(result?.notes).toContain("No subtitles/captions available");
	});

	it("uses Defuddle before a second yt-dlp invocation", async () => {
		const calls = fakeYtDlp(
			{ ok: true, stdout: metaJson({ automatic_captions: { "en-orig": [{ ext: "vtt", url: timedtext("en") }] } }) },
			{ subtitles: { "en-orig": null } },
		);
		const requests = fakeYouTubeHttp({
			[VIDEO_URL]: watchPage([{ baseUrl: DEFUDDLE_TRACK_URL, languageCode: "en", kind: "asr" }]),
			[DEFUDDLE_TRACK_URL]: TIMEDTEXT_XML,
		});

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(requests).toContain(DEFUDDLE_TRACK_URL);
		expect(calls).toHaveLength(1);
		expect(result?.method).toBe("youtube");
		// yt-dlp metadata stays; only the transcript comes from Defuddle.
		expect(result?.content).toContain("# Never Gonna Give You Up");
		expect(result?.content).toContain("## Transcript (via Defuddle)\n\n**0:01** · We're no strangers to love.");
		expect(result?.notes).toContain("Using Defuddle transcript fallback");
		expect(result?.notes).not.toContain("No subtitles/captions available");
	});

	it("reports no transcript when Defuddle finds no caption track either", async () => {
		fakeYtDlp({ ok: true, stdout: metaJson({}) });
		fakeYouTubeHttp({ [VIDEO_URL]: watchPage([]) });

		const result = await handleYouTube(VIDEO_URL, 30);

		expect(result?.content).toContain("*No transcript available for this video.*");
		expect(result?.notes).toContain("No subtitles/captions available");
	});
});

const DEFUDDLE_TRACK_URL = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr";

const TIMEDTEXT_XML = `<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>
<p t="1000" d="2000">We&#39;re no strangers to love.</p>
<p t="3500" d="2000">You know the rules and so do I.</p>
</body></timedtext>`;

/** A watch page whose inline `ytInitialPlayerResponse` lists `captionTracks`. */
function watchPage(captionTracks: Array<Record<string, string>>): string {
	const player = {
		videoDetails: { videoId: TEST_VIDEO_ID, title: "Never Gonna Give You Up", author: "Rick Astley" },
		captions: { playerCaptionsTracklistRenderer: { captionTracks } },
	};
	return `<!DOCTYPE html><html><head><title>Never Gonna Give You Up - YouTube</title></head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></body></html>`;
}

/**
 * Fake YouTube HTTP at the global `fetch` boundary: GETs of a listed URL return its
 * body, everything else (InnerTube API calls included) returns 404. Returns the
 * requested URLs in order.
 */
function fakeYouTubeHttp(pages: Record<string, string>): string[] {
	const requests: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push(url);
		const body = (init?.method ?? "GET") === "GET" ? pages[url] : undefined;
		return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
	}) as typeof fetch);
	return requests;
}

/** A timedtext URL as yt-dlp reports it; `tlang` marks a machine translation. */
function timedtext(lang: string, tlang?: string): string {
	const url = new URL("https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&caps=asr&kind=asr&fmt=vtt");
	url.searchParams.set("lang", lang);
	if (tlang) url.searchParams.set("tlang", tlang);
	return url.href;
}

function subLangOf(args: string[]): string | undefined {
	return args[args.indexOf("--sub-lang") + 1];
}
