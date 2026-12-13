import * as Y from "yjs";
import { SyncEngine } from "../src/sync";
import { LiveManager } from "../src/live/manager";
import { LiveSession } from "../src/live/session";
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

export class Editor {
	primary = false;
	session: LiveSession | null = null;
	private unobserve: (() => void) | null = null;
	private unlisten: (() => void) | null = null;

	constructor(
		private device: Device,
		readonly path: string,
		public text: string,
	) {}

	bind(session: LiveSession, primary: boolean): void {
		this.unbind();
		this.session = session;
		this.primary = primary;
		this.unlisten = session.onEvent((kind) => {
			if (kind === "reset") {
				this.observe();
				this.reconcileFromDoc();
			}
		});
		this.observe();
	}

	private observe(): void {
		this.unobserve?.();
		const session = this.session;
		if (!session) return;
		const ytext = session.text;
		const handler = (_e: unknown, tr: Y.Transaction) => {
			if (tr.origin === this) return;
			this.show(ytext.toJSON());
		};
		ytext.observe(handler);
		this.unobserve = () => ytext.unobserve(handler);
	}

	reconcileFromDoc(): void {
		if (this.session) this.show(this.session.text.toJSON());
	}

	setPrimary(primary: boolean): void {
		this.primary = primary;
	}

	unbind(): void {
		this.unobserve?.();
		this.unlisten?.();
		this.unobserve = null;
		this.unlisten = null;
		this.session = null;
	}

	private show(text: string): void {
		if (text === this.text) return;
		this.text = text;
		this.device.editorSaved(this.path, text);
	}

	typeInto(next: string): void {
		const session = this.session;
		if (session) {
			const diff = commonDiff(session.text.toJSON(), next);
			if (diff) {
				session.doc.transact(() => {
					if (diff.deleteCount > 0) session.text.delete(diff.start, diff.deleteCount);
					if (diff.insert) session.text.insert(diff.start, diff.insert);
				}, this);
			}
		}
		this.text = next;
		this.device.editorSaved(this.path, next);
	}

	fromDisk(text: string): void {
		if (text === this.text) return;
		this.typeInto(text);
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
			showPresence: true,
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
			version: "1.2.5",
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
		const editor = new Editor(this, path, this.vault.text(path) ?? "");
		this.editors.set(path, editor);
		(this.live as Any).register(editor);
		this.live!.attach(editor as Any);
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
		const editor = this.editors.get(path);
		if (editor && this.live) {
			this.live.detach(editor as Any);
			(this.live as Any).unregister(editor);
		}
		this.editors.delete(path);
		await tick(20);
	}

	editorSaved(path: string, text: string): void {
		this.vault.set(path, text);
		if (!this.asleep) this.engine?.onLocalCreateOrModify(path);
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
