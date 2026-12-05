import type { DisplayToolContent } from "@oh-my-pi/pi-ai";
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
