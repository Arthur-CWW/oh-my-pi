import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getDocsRsCacheDir, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { AgentStorageApi } from "../../session/agent-storage";
import { cfgProvidersFetch } from "../../session/settings";
import { throwIfAborted } from "../../tools/tool-errors";
import { ensureTool } from "../../utils/tools-manager";
import { extractWithParallel, findParallelApiKey, getParallelExtractContent } from "../parallel";
import type { RenderResult, SpecialHandler } from "./types";
import { buildResult, decodeHtmlEntities, formatMediaDuration, formatNumber, handlerSettings } from "./types";

interface YouTubeUrl {
	videoId: string;
	playlistId?: string;
}

/**
 * Parse YouTube URL into components
 */
function parseYouTubeUrl(url: string): YouTubeUrl | null {
	try {
		const parsed = new URL(url);
		const hostname = parsed.hostname.replace(/^www\./, "");

		// youtube.com/watch?v=VIDEO_ID
		if ((hostname === "youtube.com" || hostname === "m.youtube.com") && parsed.pathname === "/watch") {
			const videoId = parsed.searchParams.get("v");
			const playlistId = parsed.searchParams.get("list") || undefined;
			if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) return { videoId, playlistId };
		}

		// youtube.com/v/VIDEO_ID or youtube.com/embed/VIDEO_ID
		if (hostname === "youtube.com" || hostname === "m.youtube.com") {
			const match = parsed.pathname.match(/^\/(v|embed)\/([a-zA-Z0-9_-]{11})/);
			if (match) return { videoId: match[2] };
		}

		// youtu.be/VIDEO_ID
		if (hostname === "youtu.be") {
			const videoId = parsed.pathname.slice(1).split("/")[0];
			if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
				return { videoId };
			}
		}

		// youtube.com/shorts/VIDEO_ID
		if (hostname === "youtube.com" && parsed.pathname.startsWith("/shorts/")) {
			const videoId = parsed.pathname.replace("/shorts/", "").split("/")[0];
			if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
				return { videoId };
			}
		}
	} catch {}

	return null;
}

/** Seconds of captions gathered under one timestamp before the next paragraph starts. */
const TRANSCRIPT_PARAGRAPH_SECONDS = 30;

/** Cue timing line: `00:01:05.120 --> 00:01:08.000` (hours optional). */
const VTT_CUE_TIMING = /^(?:(\d+):)?(\d{2}):(\d{2})\.\d{3}\s+-->/;

/**
 * Convert VTT subtitles to Markdown paragraphs that each open with their start
 * time (`**1:05** · text`), so a long transcript pages by line and can be cited
 * by time. Auto-generated captions repeat each line in the next rolling cue, so
 * consecutive duplicate lines are dropped.
 */
function vttToTranscript(vtt: string): string {
	const paragraphs: string[] = [];
	let paragraph: string[] = [];
	let paragraphStart = 0;
	let cueStart = 0;
	let lastLine = "";
	const flush = () => {
		if (paragraph.length === 0) return;
		const text = paragraph.join(" ").replace(/\s+/g, " ").trim();
		paragraphs.push(`**${formatMediaDuration(paragraphStart)}** · ${text}`);
		paragraph = [];
	};

	for (const line of vtt.split("\n")) {
		const timing = VTT_CUE_TIMING.exec(line);
		if (timing) {
			cueStart = Number(timing[1] ?? 0) * 3600 + Number(timing[2]) * 60 + Number(timing[3]);
			continue;
		}
		// Skip the WEBVTT header, metadata and cue identifiers
		if (
			line.startsWith("WEBVTT") ||
			line.startsWith("Kind:") ||
			line.startsWith("Language:") ||
			/^[a-f0-9-]{36}$/.test(line) ||
			/^\d+$/.test(line)
		) {
			continue;
		}

		// Drop inline timestamp tags like <00:00:01.520> and other VTT tags like <c>
		const cleaned = decodeHtmlEntities(line.replace(/<[^>]+>/g, "")).trim();
		if (!cleaned || cleaned === lastLine) continue;
		lastLine = cleaned;

		if (paragraph.length > 0 && cueStart - paragraphStart >= TRANSCRIPT_PARAGRAPH_SECONDS) flush();
		if (paragraph.length === 0) paragraphStart = cueStart;
		paragraph.push(cleaned);
	}
	flush();

	return paragraphs.join("\n\n");
}

/** Manual subtitle languages requested from yt-dlp, in preference order. */
const MANUAL_SUB_LANGS = ["en", "en-US", "en-GB"];

/** One entry of a yt-dlp `subtitles`/`automatic_captions` language list. */
interface CaptionFormat {
	ext?: string;
	url?: string;
}

type CaptionMap = Record<string, CaptionFormat[]>;

const ENGLISH_KEY = /^en(-[A-Za-z0-9]+)*$/;

/**
 * True when no format of the track is a machine translation. yt-dlp lists
 * YouTube's translated captions (`tlang=` on the timedtext URL) under the target
 * language key, so on videos with dubbed audio tracks `en` aggregates Hindi,
 * Spanish, … ASR translated to English; YouTube rate-limits those (HTTP 429)
 * while the untranslated `en-orig` track downloads fine.
 */
function isUntranslated(formats: CaptionFormat[] | undefined): boolean {
	if (!Array.isArray(formats) || formats.length === 0) return false;
	return formats.every(format => {
		if (!format.url) return true;
		try {
			return !new URL(format.url).searchParams.has("tlang");
		} catch {
			return false;
		}
	});
}

/**
 * Pick the single automatic-caption track to download: English original ASR
 * (`en-orig`, …) first, then untranslated English keys, then the original ASR of
 * the video's own language. Translated tracks are never chosen.
 */
function pickAutoCaptionLanguage(captions: CaptionMap, videoLanguage: string): string | undefined {
	const keys = Object.keys(captions).filter(key => isUntranslated(captions[key]));
	const english = keys.filter(key => ENGLISH_KEY.test(key.replace(/-orig$/, "")));
	const englishOrig = english.filter(key => key.endsWith("-orig")).sort((a, b) => a.length - b.length);
	const englishPlain = english.filter(key => !key.endsWith("-orig"));
	const first = englishOrig[0] ?? MANUAL_SUB_LANGS.find(key => englishPlain.includes(key)) ?? englishPlain[0];
	if (first) return first;
	if (!videoLanguage) return undefined;
	const base = videoLanguage.split("-")[0];
	return (
		keys.find(key => key === `${videoLanguage}-orig`) ??
		keys.find(key => key.endsWith("-orig") && key.split("-")[0] === base)
	);
}

/** Read the subtitle file yt-dlp wrote for exactly `lang` next to `tmpBase`. */
async function readSubtitleFile(tmpBase: string, lang: string): Promise<string | undefined> {
	const file = Bun.file(`${tmpBase}.${lang}.vtt`);
	if (!(await file.exists())) return undefined;
	return vttToTranscript(await file.text()) || undefined;
}

/** Defuddle's own page User-Agent; YouTube serves it a watch page with the player response. */
const DEFUDDLE_USER_AGENT = "Mozilla/5.0 (compatible; Defuddle/1.0; +https://defuddle.md)";

/**
 * Transcript from Defuddle's YouTube extractor, which reads caption tracks
 * through YouTube's InnerTube player API rather than yt-dlp's timedtext
 * downloads. Returns timestamped Markdown lines (`**0:10** · text`, with
 * `### Chapter` headings), or undefined when Defuddle found no transcript.
 */
async function fetchDefuddleTranscript(videoUrl: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	const boundFetch = ((input: string | URL | Request, init?: RequestInit) =>
		fetch(input, {
			...init,
			signal: init?.signal && signal ? AbortSignal.any([init.signal, signal]) : (init?.signal ?? signal),
		})) as typeof fetch;
	const response = await boundFetch(videoUrl, {
		headers: { "User-Agent": DEFUDDLE_USER_AGENT, Accept: "text/html", "Accept-Language": "en" },
	});
	if (!response.ok) throw new Error(`watch page HTTP ${response.status}`);
	// Loaded on first use, like the other scrapers' DOM parsers.
	const [{ parseHTML }, { Defuddle }] = await Promise.all([import("@oh-my-pi/pi-utils/dom"), import("defuddle/node")]);
	const { document } = parseHTML(await response.text());
	// Defuddle accepts any DOM implementation; pi-utils' document covers the surface it uses.
	const result = await Defuddle(document, videoUrl, { language: "en", fetch: boundFetch });
	return result.variables?.transcript?.trim() || undefined;
}

/**
 * Handle YouTube URLs - fetch metadata and transcript
 */
export const handleYouTube: SpecialHandler = async (
	url: string,
	timeout: number,
	userSignal?: AbortSignal,
	storage?: AgentStorageApi | null,
	_modelRegistry?: ModelRegistry,
	sessionSettings?: Settings,
): Promise<RenderResult | null> => {
	throwIfAborted(userSignal);
	const yt = parseYouTubeUrl(url);
	if (!yt) return null;

	// Keep video results alongside the other persistent web cache entries. Only
	// complete transcripts are cached; transient failures must be retried.
	const cachePath = path.join(getDocsRsCacheDir(), "youtube", `${yt.videoId}.json`);
	try {
		const cached = (await Bun.file(cachePath).json()) as { result: RenderResult; expiresAt: number };
		throwIfAborted(userSignal);
		if (
			cached.expiresAt > Date.now() &&
			cached.result?.method === "youtube" &&
			typeof cached.result.content === "string" &&
			cached.result.content.includes("## Transcript (")
		) {
			return { ...cached.result, url };
		}
	} catch {
		throwIfAborted(userSignal);
	}

	const signal = ptree.combineSignals(userSignal, timeout * 1000);
	const fetchedAt = new Date().toISOString();
	const notes: string[] = [];
	const videoUrl = `https://www.youtube.com/watch?v=${yt.videoId}`;

	// Prefer Parallel extract when it sits in the reader chain and creds exist
	const fetchPreference = cfgProvidersFetch.get(handlerSettings(sessionSettings));
	if ((fetchPreference === "auto" || fetchPreference === "parallel") && findParallelApiKey(storage)) {
		try {
			const parallelResult = await extractWithParallel(
				[videoUrl],
				{
					objective: "Extract the main content of this YouTube video page",
					excerpts: true,
					fullContent: false,
					signal,
				},
				storage,
			);
			const firstDocument = parallelResult.results[0];
			if (firstDocument) {
				const content = getParallelExtractContent(firstDocument);
				if (content.trim().length > 100) {
					return buildResult(content, {
						url,
						finalUrl: videoUrl,
						method: "parallel",
						fetchedAt,
						notes: ["Used Parallel extract for YouTube"],
					});
				}
			}
		} catch {
			throwIfAborted(signal);
		}
	}

	// Ensure yt-dlp is available (auto-download if missing)
	const ytdlp = await ensureTool("yt-dlp", { signal, silent: true });
	if (!ytdlp) {
		return {
			url,
			finalUrl: url,
			contentType: "text/plain",
			method: "youtube-no-ytdlp",
			content: "YouTube video detected but yt-dlp could not be installed.",
			fetchedAt: new Date().toISOString(),
			truncated: false,
			notes: ["yt-dlp installation failed"],
		};
	}

	const execOptions = {
		mode: "group" as const,
		signal,
		allowNonZero: true,
		allowAbort: true,
		stderr: "full" as const,
	};

	// Unique base for the metadata/subtitle output so concurrent scrapes of the
	// same video cannot write over each other.
	const tmpBase = path.join(os.tmpdir(), `yt-${yt.videoId}-${Snowflake.next()}`);

	// Fetch video metadata and English manual subtitles in one process.
	// --no-simulate is required: --dump-json forces simulate mode, which makes
	// yt-dlp return before writing any subtitle files (YoutubeDL.py:3373 vs :3387).
	const metaResult = await ptree.exec(
		[
			ytdlp,
			"--dump-json",
			"--write-sub",
			"--sub-lang",
			MANUAL_SUB_LANGS.join(","),
			"--sub-format",
			"vtt",
			"--skip-download",
			"--no-simulate",
			"--no-warnings",
			"--no-playlist",
			"-o",
			tmpBase,
			videoUrl,
		],
		execOptions,
	);

	let title = "YouTube Video";
	let channel = "";
	let description = "";
	let duration = 0;
	let uploadDate = "";
	let viewCount = 0;
	let videoLanguage = "";
	let manualSubs: CaptionMap = {};
	let autoCaptions: CaptionMap = {};

	// The combined spawn exits nonzero when only the subtitle transfer fails
	// (yt-dlp prints --dump-json before it writes subtitle files), so the JSON
	// is parsed independently of the exit code. Unusable stdout keeps the
	// defaults, which also leaves both caption maps empty.
	if (metaResult.stdout.trim()) {
		try {
			const meta = JSON.parse(metaResult.stdout) as {
				title?: string;
				channel?: string;
				uploader?: string;
				description?: string;
				duration?: number;
				upload_date?: string;
				view_count?: number;
				language?: string;
				subtitles?: CaptionMap;
				automatic_captions?: CaptionMap;
			};
			title = meta.title || title;
			channel = meta.channel || meta.uploader || "";
			description = meta.description || "";
			duration = meta.duration || 0;
			uploadDate = meta.upload_date || "";
			viewCount = meta.view_count || 0;
			videoLanguage = meta.language || "";
			manualSubs = meta.subtitles ?? {};
			autoCaptions = meta.automatic_captions ?? {};
		} catch {}
	}

	// Format upload date
	let formattedDate = "";
	if (uploadDate && uploadDate.length === 8) {
		formattedDate = `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)}`;
	}

	// Try to fetch subtitles
	let transcript = "";
	let transcriptSource = "";

	try {
		// The metadata spawn already wrote the English manual subtitles next to
		// tmpBase; read the preferred language's own file.
		for (const lang of MANUAL_SUB_LANGS) {
			if (!manualSubs[lang]) continue;
			const text = await readSubtitleFile(tmpBase, lang);
			if (text) {
				transcript = text;
				transcriptSource = "manual";
				notes.push("Using manual subtitles");
				break;
			}
		}

		// Try the direct caption source before starting a second yt-dlp process.
		if (!transcript && !signal?.aborted) {
			try {
				const text = await fetchDefuddleTranscript(videoUrl, signal);
				if (text) {
					transcript = text;
					transcriptSource = "via Defuddle";
					notes.push("Using Defuddle transcript fallback");
				}
			} catch (error) {
				throwIfAborted(userSignal);
				notes.push(`Defuddle transcript fallback failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		// Fall back to auto-generated captions in a second process: with both
		// --write-sub and --write-auto-sub yt-dlp prefers manual per language, so a
		// failed manual transfer would not fall back to auto, and the written file
		// would no longer say which source it came from. Exactly one untranslated
		// track is requested so a failing translated track cannot fail the run.
		const autoLang = transcript ? undefined : pickAutoCaptionLanguage(autoCaptions, videoLanguage);
		if (autoLang) {
			const autoResult = await ptree.exec(
				[
					ytdlp,
					"--write-auto-sub",
					"--sub-lang",
					autoLang,
					"--sub-format",
					"vtt",
					"--skip-download",
					"--no-warnings",
					"--no-playlist",
					"-o",
					tmpBase,
					videoUrl,
				],
				execOptions,
			);

			const text = autoResult.ok ? await readSubtitleFile(tmpBase, autoLang) : undefined;
			if (text) {
				transcript = text;
				transcriptSource = ENGLISH_KEY.test(autoLang.replace(/-orig$/, ""))
					? "auto-generated"
					: `auto-generated, ${autoLang.replace(/-orig$/, "")}`;
				notes.push("Using auto-generated captions");
			}
		}
	} finally {
		// Cleanup temp files (fire-and-forget with error suppression)
		Array.fromAsync(new Bun.Glob(`${tmpBase}*`).scan({ absolute: true }))
			.then(tmpFiles => Promise.all(tmpFiles.map(f => fs.unlink(f).catch(() => {}))))
			.catch(() => {});
	}

	// Only a user-initiated abort is fatal; the per-fetch time budget expiring
	// just means partial metadata/transcript, which we surface as a note.
	throwIfAborted(userSignal);
	if (signal?.aborted) {
		notes.push("Fetch time budget exhausted; metadata/transcript may be incomplete");
	}

	// Build markdown output
	let md = `# ${title}\n\n`;
	if (channel) md += `**Channel:** ${channel}\n`;
	if (formattedDate) md += `**Uploaded:** ${formattedDate}\n`;
	if (duration > 0) md += `**Duration:** ${formatMediaDuration(duration)}\n`;
	if (viewCount > 0) md += `**Views:** ${formatNumber(viewCount)}\n`;
	md += `**Video ID:** ${yt.videoId}\n\n`;

	if (description) {
		// Truncate long descriptions
		const descPreview = description.length > 1000 ? `${description.slice(0, 1000)}…` : description;
		md += `---\n\n## Description\n\n${descPreview}\n\n`;
	}

	if (transcript) {
		md += `---\n\n## Transcript (${transcriptSource})\n\n${transcript}\n`;
	} else {
		notes.push("No subtitles/captions available");
		md += `---\n\n*No transcript available for this video.*\n`;
	}

	const result = buildResult(md, { url, finalUrl: videoUrl, method: "youtube", fetchedAt, notes });
	if (transcript && !signal?.aborted) {
		try {
			await fs.mkdir(path.dirname(cachePath), { recursive: true });
			await Bun.write(cachePath, JSON.stringify({ result, expiresAt: Date.now() + 24 * 60 * 60_000 }));
		} catch {}
	}
	return result;
};
