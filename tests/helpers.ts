import { SyncEngine, VaultFileRow } from "../src/sync";

type Any = any;

(globalThis as Any).window = globalThis;
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
(globalThis as Any).activeDocument = { visibilityState: "visible" };

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export class FakeVault {
	files = new Map<string, { text: string; mtime: number }>();
	trashed: string[] = [];
	clock = 1000;
	configDir = ".obsidian";

	set(path: string, text: string): void {
		this.files.set(path, { text, mtime: ++this.clock });
	}
	text(path: string): string | undefined {
		return this.files.get(path)?.text;
	}
	adapter = {
		exists: async (p: string) => this.files.has(p),
		read: async (p: string) => this.files.get(p)?.text ?? "",
		write: async (p: string, d: string) => this.set(p, d),
		remove: async (p: string) => void this.files.delete(p),
		mkdir: async () => {},
		stat: async (p: string) => {
			const f = this.files.get(p);
			return f ? { type: "file", mtime: f.mtime, size: f.text.length } : null;
		},
		trashLocal: async (p: string) => void this.files.delete(p),
		list: async () => ({ files: [], folders: [] }),
	};
	getFiles = () => [...this.files.keys()].filter((p) => !p.startsWith(".obsidian/")).map((p) => ({ path: p }));
	getAbstractFileByPath = (p: string) => (this.files.has(p) ? { path: p } : null);
	getFileByPath = (p: string) => {
		const f = this.files.get(p);
		return f ? { path: p, extension: p.split(".").pop(), stat: { mtime: f.mtime, size: f.text.length } } : null;
	};
	read = async (f: { path: string }) => this.files.get(f.path)?.text ?? "";
	cachedRead = this.read;
	create = async (p: string, d: string) => this.set(p, d);
	modify = async (f: { path: string }, d: string) => this.set(f.path, d);
	createFolder = async () => {};
}

export interface ServerRow extends VaultFileRow {
	content: string | null;
}

// A tiny in-memory stand-in for the parts of supabase-js the engine uses.
export class FakeServer {
	rows = new Map<string, Any>();
	storage = new Map<string, string>();
	seq = 0;

	stamp(): string {
		return new Date(Date.UTC(2026, 11, 1, 0, 0, ++this.seq)).toISOString();
	}

	put(row: Partial<ServerRow> & { path: string }): Any {
		const full = {
			id: `v::${row.path}`,
			vault_id: "v",
			is_binary: false,
			storage_path: null,
			platform: "all",
			mtime: 1,
			ctime: 1,
			size: (row.content ?? "").length,
			deleted: false,
			device_id: "other",
			device_name: "iPhone",
			content: "",
			...row,
			updated_at: this.stamp(),
		};
		this.rows.set(full.id, full);
		return full;
	}

	client(): Any {
		const server = this;
		const from = (_table: string) => {
			const q: Any = { op: "select", filters: [] as [string, unknown][], payload: null, cols: "" };
			for (const m of ["order", "range", "limit", "gte", "gt", "not", "single", "maybeSingle"]) q[m] = () => q;
			q.select = (cols?: string) => {
				q.cols = cols ?? "";
				return q;
			};
			q.eq = (k: string, v: unknown) => {
				q.filters.push([k, v]);
				return q;
			};
			q.in = (k: string, v: unknown[]) => {
				q.filters.push([k, v]);
				return q;
			};
			q.upsert = (r: Any) => {
				q.op = "upsert";
				q.payload = r;
				return q;
			};
			q.update = (r: Any) => {
				q.op = "update";
				q.payload = r;
				return q;
			};
			q.insert = (r: Any) => {
				q.op = "insert";
				q.payload = r;
				return q;
			};
			q.delete = () => {
				q.op = "delete";
				return q;
			};
			const match = (row: Any) =>
				q.filters.every(([k, v]: [string, unknown]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v));
			q.then = (res: Any, rej: Any) => {
				let data: Any = null;
				if (_table !== "vault_files") data = [];
				else if (q.op === "upsert") {
					const rows = Array.isArray(q.payload) ? q.payload : [q.payload];
					const saved = rows.map((r: Any) => {
						const row = { ...server.rows.get(r.id), ...r, updated_at: server.stamp() };
						server.rows.set(row.id, row);
						return row;
					});
					data = Array.isArray(q.payload) ? saved : saved[0];
				} else if (q.op === "update") {
					data = [];
					for (const row of server.rows.values()) {
						if (!match(row)) continue;
						Object.assign(row, q.payload, { updated_at: server.stamp() });
						data.push(row);
					}
				} else if (q.op === "delete") {
					data = [...server.rows.values()].filter(match);
					for (const row of data) server.rows.delete(row.id);
				} else {
					data = [...server.rows.values()].filter(match).map((r) => ({ ...r }));
				}
				return Promise.resolve({ data, error: null }).then(res, rej);
			};
			return q;
		};
		const bucket = {
			upload: async (p: string, body: Any) => {
				server.storage.set(p, typeof body?.text === "function" ? await body.text() : String(body));
				return { error: null };
			},
			download: async (p: string) => ({ data: server.storage.has(p) ? new Blob([server.storage.get(p)!]) : null, error: null }),
			list: async (dir: string) => ({
				data: [...server.storage.keys()].filter((k) => k.startsWith(dir + "/")).map((k) => ({ name: k.slice(dir.length + 1) })),
				error: null,
			}),
			remove: async (keys: string[]) => {
				for (const k of keys) server.storage.delete(k);
				return { error: null };
			},
			move: async () => ({ error: null }),
		};
		return {
			from,
			storage: { from: () => bucket },
			channel: () => ({ on() { return this; }, subscribe() { return this; } }),
			removeChannel() {},
		};
	}
}

export function makeEngine(opts: { vault?: FakeVault; server?: FakeServer; deviceId?: string; deviceName?: string; settings?: Any } = {}) {
	const vault = opts.vault ?? new FakeVault();
	const server = opts.server ?? new FakeServer();
	const client = server.client();
	const settings: Any = {
		vaultId: "v",
		deviceId: opts.deviceId ?? "me",
		deviceName: opts.deviceName ?? "Mac",
		excludedFolders: [],
		platformExcludedPaths: [],
		syncConfigFolder: false,
		syncWorkspace: false,
		conflictMode: "keep-both",
		maxFileSizeMB: 50,
		lastSyncTime: 0,
		...opts.settings,
	};
	const app: Any = {
		vault,
		fileManager: {
			trashFile: async (f: { path: string }) => {
				vault.trashed.push(f.path);
				vault.files.delete(f.path);
			},
		},
	};
	const connection: Any = { client, userId: "u", ready: true, disposed: false, markOffline() {} };
	const engine = new SyncEngine({
		app,
		settings,
		connection,
		saveSettings: async () => {},
		onActivity() {},
		pluginDir: ".obsidian/plugins/supabase-jump",
		version: "1.2.4",
	});
	return { engine, vault, server, settings, client, any: engine as Any };
}
