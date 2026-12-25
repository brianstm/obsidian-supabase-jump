import { StateField } from "@codemirror/state";

type Any = any;

function chain(): Any {
	const fn: Any = () => chain();
	return new Proxy(fn, {
		get: (_t, key) => (key === "then" ? undefined : chain()),
		apply: () => chain(),
	});
}

export class Notice {
	static log: string[] = [];
	constructor(message: string) {
		Notice.log.push(message);
	}
}

export const Platform = {
	isMobile: false,
	isIosApp: false,
	isAndroidApp: false,
	isTablet: false,
	isMacOS: true,
	isWin: false,
	isLinux: false,
};

export class TFile {
	path = "";
	extension = "md";
}

export class TFolder {
	path = "";
}

export function normalizePath(p: string): string {
	return p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

export class Modal {
	static opened: Modal[] = [];
	contentEl: Any = chain();
	titleEl: Any = chain();
	constructor(public app: unknown) {}
	open(): void {
		Modal.opened.push(this);
		(this as Any).onOpen?.();
	}
	close(): void {
		(this as Any).onClose?.();
	}
	setTitle(): this {
		return this;
	}
}

export class Setting {
	constructor(_el: unknown) {
		return chain();
	}
}

export const editorInfoField = StateField.define<Any>({ create: () => null, update: (v) => v });
export function setTooltip(): void {}
export function setIcon(): void {}
export class App {}
export type DataAdapter = Any;
