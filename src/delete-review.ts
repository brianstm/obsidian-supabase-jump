import { App, Modal, Setting } from "obsidian";

export type DeleteChoice = "keep" | "delete" | null;

interface ReviewOptions {
	localCount: number;
	remoteCount: number;
	paths: string[];
	onChoose(choice: DeleteChoice): void;
}

const SHOWN_PATHS = 15;

export class DeleteReviewModal extends Modal {
	private choice: DeleteChoice = null;

	constructor(
		app: App,
		private opts: ReviewOptions,
	) {
		super(app);
	}

	onOpen(): void {
		const { localCount, remoteCount, paths } = this.opts;
		this.setTitle("Lots of files are about to be deleted");
		const el = this.contentEl;
		el.addClass("sbj-delete-review");

		if (localCount > 0) {
			el.createEl("p", {
				text: `${plural(localCount)} were deleted on another device and would be removed from this one.`,
			});
		}
		if (remoteCount > 0) {
			el.createEl("p", {
				text: `${plural(remoteCount)} are missing on this device and would be deleted everywhere else too.`,
			});
		}
		el.createEl("p", {
			text: "That's a lot at once, so nothing has been deleted yet. If you didn't mean to delete these, keep them and they'll be restored on every device.",
		});

		const list = el.createEl("ul", { cls: "sbj-delete-review-list" });
		for (const path of paths.slice(0, SHOWN_PATHS)) list.createEl("li", { text: path });
		if (paths.length > SHOWN_PATHS) list.createEl("li", { text: `and ${paths.length - SHOWN_PATHS} more` });

		new Setting(el)
			.addButton((b) =>
				b
					.setButtonText("Delete them")
					.setDestructive()
					.onClick(() => this.finish("delete")),
			)
			.addButton((b) =>
				b
					.setButtonText("Keep my files")
					.setCta()
					.onClick(() => this.finish("keep")),
			);
	}

	private finish(choice: DeleteChoice): void {
		this.choice = choice;
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
		this.opts.onChoose(this.choice);
	}
}

function plural(n: number): string {
	return n === 1 ? "1 file" : `${n} files`;
}
