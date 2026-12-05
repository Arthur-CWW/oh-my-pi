import * as path from "node:path";
import type { DisplayToolContent } from "@oh-my-pi/pi-ai";
import { span, text } from "../native/describe";
import { tryFileUri } from "../render/hyperlink";
import { displayPath } from "../tools/native-view";
import { ToolExecutionComponent, type ToolExecutionUi } from "./tool-execution";

/** A transcript-only tool card. It never resolves a tool from the registry. */
export class DisplayToolCard extends ToolExecutionComponent {
	#frame: DisplayToolContent | undefined;
	#settled = false;

	constructor(frame: DisplayToolContent, ui: ToolExecutionUi, showImages: boolean) {
		super(
			frame.name,
			frame.arguments,
			{
				showImages,
				useBuiltInRenderer: frame.useBuiltInRenderer === true,
				transcriptPresenters: false,
				initialShellView: "raw",
			},
			undefined,
			ui,
			frame.cwd,
			frame.id,
		);
	}

	sync(frame: DisplayToolContent, final = false): void {
		if (this.#settled || (frame === this.#frame && !final)) return;
		const previous = this.#frame;
		this.#frame = frame;
		if (previous?.locations !== frame.locations || previous?.cwd !== frame.cwd) {
			this.setDisplayLocationLinks(frame.locations?.map(location => {
				const { path: file, line } = location;
				const absolute = path.isAbsolute(file) ? file : frame.cwd ? path.resolve(frame.cwd, file) : undefined;
				const href = absolute ? tryFileUri(absolute, { line }) : undefined;
				const label = displayPath(absolute ?? file) + (line !== undefined ? `:${line}` : "");
				return text([span(label, "path", href ? { href } : undefined)]);
			}));
		}
		if (previous && previous.arguments !== frame.arguments) this.updateArgs(frame.arguments);
		if (frame.status === "completed") {
			this.setArgsComplete();
			this.updateResult(frame.result ?? { content: [] });
			this.#settled = true;
		} else if (final || frame.status === "unconfirmed") {
			this.updateResult(
				frame.result?.content.length
					? frame.result
					: {
							content: [{ type: "text", text: "The provider did not confirm this tool's result." }],
						},
				true,
			);
			this.seal();
			this.#settled = true;
		} else {
			if (!previous) this.setExecutionStarted();
			if (frame.result) this.updateResult(frame.result, true);
		}
	}
}
