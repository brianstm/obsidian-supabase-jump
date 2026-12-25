import { EditorState } from "@codemirror/state";
import { editorInfoField } from "obsidian";
import { SyncEngine } from "../src/sync";
import { LiveManager } from "../src/live/manager";
import { LiveBinding } from "../src/live/binding";
import { commonDiff } from "../src/utils";
import { FakeServer, FakeVault, tick } from "./helpers";
import { FakeRealtime } from "./realtime";

type Any = any;

// Two or more simulated devices that run the real sync engine and live editing code,
// with an editor that saves to disk like Obsidian does, and app launch, kill, sleep and wake.
export class World {
	server = new FakeServer();
	hub = new FakeRealtime();
}

class DeviceVault extends FakeVault {
	onEngineWrite: (path: string, text: string) => void = () => {};
	constructor() {
		super();
		this.create = async (p: string, d: string, times?: { ctime?: number; mtime?: number }) => {
			this.set(p, d, times);
			this.onEngineWrite(p, d);
		};
		this.modify = async (f: { path: string }, d: string, times?: { mtime?: number }) => {
			this.set(f.path, d, times);
			this.onEngineWrite(f.path, d);
		};
	}
}

// Stands in for Obsidian's markdown view. It runs the plugin's real editor binding on real CodeMirror
// state, and loads notes in the same order: the file changes first, the text follows once it's read.
export class Editor {
	file: { path: string; extension: string } | null = null;
	state: EditorState;
	binding: LiveBinding;
	hasFocus = false;
	dom = {};

	constructor(private device: Device) {
		this.state = this.makeState("");
		this.binding = new LiveBinding(device.live!, this as Any);
	}

	private makeState(doc: string): EditorState {
		return EditorState.create({ doc, extensions: [editorInfoField.init(() => this as Any)] });
	}

	private setText(text: string): void {
		this.binding.destroy();
		this.state = this.makeState(text);
		this.binding = new LiveBinding(this.device.live!, this as Any);
	}

	get text(): string {
		return this.state.doc.toString();
	}

	get path(): string | null {
		return this.file?.path ?? null;
	}

	show(path: string): void {
		this.file = { path, extension: "md" };
		this.setText(this.device.vault.text(path) ?? "");
	}

	async load(path: string, readMs: number): Promise<void> {
		const file = { path, extension: "md" };
		this.file = file;
		await tick(readMs);
		if (this.file === file) this.setText(this.device.vault.text(path) ?? "");
	}

	dispatch(spec: Any): void {
		const startState = this.state;
		const tr = startState.update(spec);
		this.state = tr.state;
		this.binding.update({
			view: this,
			state: this.state,
			startState,
			transactions: [tr],
			changes: tr.changes,
			docChanged: tr.docChanged,
			selectionSet: tr.selection !== undefined,
			focusChanged: false,
		} as Any);
		if (tr.docChanged && this.file) this.device.editorSaved(this.file.path, this.text);
	}

	typeInto(next: string): void {
		const diff = commonDiff(this.text, next);
		if (diff) this.dispatch({ changes: { from: diff.start, to: diff.start + diff.deleteCount, insert: diff.insert } });
	}

	fromDisk(text: string): void {
		this.typeInto(text);
	}

	close(): void {
		this.binding.destroy();
	}
}

export class Device {
	vault = new DeviceVault();
	engine: SyncEngine | null = null;
	live: LiveManager | null = null;
	editors = new Map<string, Editor>();
	openPaths = new Set<string>();
	asleep = false;

	constructor(
		private world: World,
		readonly id: string,
		readonly name: string,
	) {
		this.vault.onEngineWrite = (path, text) => this.editors.get(path)?.fromDisk(text);
	}

	get any(): Any {
		return this.engine as Any;
	}

	async launch(): Promise<void> {
		const settings: Any = {
			vaultId: "v",
			deviceId: this.id,
			deviceName: this.name,
			excludedFolders: [],
			platformExcludedPaths: [],
			syncConfigFolder: false,
			syncWorkspace: false,
			conflictMode: "keep-both",
			maxFileSizeMB: 50,
			lastSyncTime: 0,
			liveEditing: true,
			showCursors: true,
			showPresence: false,
		};
		const client = { ...this.world.server.client(), ...this.world.hub.client(this.id) };
		const connection: Any = { client, userId: "u", ready: true, disposed: false, markOffline() {} };
		const app: Any = {
			vault: this.vault,
			fileManager: {
				trashFile: async (f: { path: string }) => {
					this.vault.trashed.push(f.path);
					this.vault.files.delete(f.path);
				},
			},
		};
		const engine = new SyncEngine({
			app,
			settings,
			connection,
			saveSettings: async () => {},
			onActivity() {},
			pluginDir: ".obsidian/plugins/supabase-jump",
			version: "1.2.6",
		});
		const live = new LiveManager({ app, settings, connection, sync: engine, onPeersChanged() {} });
		engine.live = live;
		this.engine = engine;
		this.live = live;
		this.asleep = false;
		await engine.loadState();
		live.enable();
		for (const path of this.openPaths) this.attach(path);
		await tick(150);
		await engine.fullSync({ silent: true });
		await this.settle();
	}

	private attach(path: string): void {
		const editor = new Editor(this);
		this.editors.set(path, editor);
		editor.show(path);
	}

	async open(path: string): Promise<void> {
		this.openPaths.add(path);
		if (this.live) {
			this.attach(path);
			await tick(250);
		}
	}

	async close(path: string): Promise<void> {
		this.openPaths.delete(path);
		this.editors.get(path)?.close();
		this.editors.delete(path);
		await tick(20);
	}

	// Taps another note in the same tab. Reading it from disk can take a while on a busy phone.
	async switchTo(from: string, to: string, readMs: number): Promise<void> {
		const editor = this.editors.get(from)!;
		this.editors.delete(from);
		this.openPaths.delete(from);
		this.editors.set(to, editor);
		this.openPaths.add(to);
		const loaded = editor.load(to, readMs);
		editor.dispatch({});
		await loaded;
		await tick(250);
	}

	editorSaved(path: string, text: string): void {
		this.vault.set(path, text);
		if (!this.asleep) this.engine?.onLocalCreateOrModify(path);
		this.live?.fileSaved(path);
	}

	text(path: string): string | undefined {
		return this.editors.get(path)?.text ?? this.vault.text(path);
	}

	async type(path: string, change: (text: string) => string): Promise<void> {
		const editor = this.editors.get(path);
		if (editor) editor.typeInto(change(editor.text));
		else {
			this.vault.set(path, change(this.vault.text(path) ?? ""));
			if (!this.asleep) this.engine?.onLocalCreateOrModify(path);
		}
		await tick(60);
	}

	async settle(): Promise<void> {
		if (this.asleep || !this.engine) return;
		await this.engine.flushQueue();
		await tick(60);
	}

	async receive(): Promise<void> {
		if (this.asleep || !this.engine) return;
		await this.engine.fetchChanges({ silent: true });
		await this.settle();
	}

	kill(): void {
		this.world.hub.disconnect(this.id);
		this.live?.disable();
		this.engine = null;
		this.live = null;
		this.editors.clear();
	}

	sleep(): void {
		this.asleep = true;
		this.world.hub.disconnect(this.id);
	}

	async wake(): Promise<void> {
		this.asleep = false;
		this.live?.resync();
		await tick(100);
		await this.engine?.resume();
		await this.settle();
		await tick(200);
		await this.settle();
	}

	conflictCopies(): string[] {
		return [...this.vault.files.keys()].filter((p) => p.includes("(conflict"));
	}
}

export async function everyone(...devices: Device[]): Promise<void> {
	for (let i = 0; i < 2; i++) {
		for (const d of devices) await d.settle();
		for (const d of devices) await d.receive();
	}
	await tick(200);
	for (const d of devices) await d.settle();
}
