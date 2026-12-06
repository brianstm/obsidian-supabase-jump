import { App, Modal, Setting } from "obsidian";

interface ConfirmOptions {
	title: string;
	body: string[];
	confirmText: string;
	destructive?: boolean;
	typeToConfirm?: string;
}

export function confirmAction(app: App, opts: ConfirmOptions): Promise<boolean> {
	return new Promise((resolve) => new ConfirmModal(app, opts, resolve).open());
}

class ConfirmModal extends Modal {
	private confirmed = false;

	constructor(
		app: App,
		private opts: ConfirmOptions,
		private resolve: (ok: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { title, body, confirmText, destructive, typeToConfirm } = this.opts;
		this.setTitle(title);
		for (const line of body) this.contentEl.createEl("p", { text: line });

		let typed = "";
		const ready = () => !typeToConfirm || typed.trim() === typeToConfirm;
		let confirmBtn: { setDisabled(v: boolean): unknown } | null = null;

		if (typeToConfirm) {
			new Setting(this.contentEl).setName(`Type ${typeToConfirm} to confirm`).addText((t) =>
				t.setPlaceholder(typeToConfirm).onChange((v) => {
					typed = v;
					confirmBtn?.setDisabled(!ready());
				}),
			);
		}

		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(confirmText).onClick(() => {
					if (!ready()) return;
					this.confirmed = true;
					this.close();
				});
				if (destructive) b.setDestructive();
				else b.setCta();
				b.setDisabled(!ready());
				confirmBtn = b;
			});
	}

	onClose(): void {
		this.contentEl.empty();
		this.resolve(this.confirmed);
	}
}
