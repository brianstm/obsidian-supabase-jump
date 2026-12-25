import { SyncEngine, VaultFileRow } from "../src/sync";

type Any = any;

(globalThis as Any).window = globalThis;
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
(globalThis as Any).activeDocument = { visibilityState: "visible" };

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const toBuffer = (s: string): ArrayBuffer => new Uint8Array(Buffer.from(s, "utf8")).buffer as ArrayBuffer;
const fromBuffer = (b: ArrayBuffer): string => Buffer.from(b).toString("utf8");

export class FakeVault {
	files = new Map<string, { text: string; mtime: number; ctime?: number }>();
	trashed: string[] = [];
	clock = 1000;
	configDir = ".obsidian";

	set(path: string, text: string, times?: { ctime?: number; mtime?: number }): void {
		const old = this.files.get(path);
		const mtime = times?.mtime ?? ++this.clock;
		this.files.set(path, { text, mtime, ctime: times?.ctime ?? old?.ctime ?? mtime });
	}
	text(path: string): string | undefined {
		return this.files.get(path)?.text;
	}
	adapter = {
		exists: async (p: string) => this.files.has(p),
		read: async (p: string) => this.files.get(p)?.text ?? "",
		readBinary: async (p: string) => toBuffer(this.files.get(p)?.text ?? ""),
		write: async (p: string, d: string, times?: { ctime?: number; mtime?: number }) => this.set(p, d, times),
		writeBinary: async (p: string, d: ArrayBuffer, times?: { ctime?: number; mtime?: number }) => this.set(p, fromBuffer(d), times),
		remove: async (p: string) => void this.files.delete(p),
		mkdir: async () => {},
		stat: async (p: string) => {
			const f = this.files.get(p);
			return f ? { type: "file", mtime: f.mtime, ctime: f.ctime, size: f.text.length } : null;
		},
		trashLocal: async (p: string) => void this.files.delete(p),
		list: async (dir: string) => {
			const inside = [...this.files.keys()].filter((p) => p.startsWith(dir + "/")).map((p) => p.slice(dir.length + 1));
			const folders = new Set(inside.filter((p) => p.includes("/")).map((p) => `${dir}/${p.split("/")[0]}`));
			return { files: inside.filter((p) => !p.includes("/")).map((p) => `${dir}/${p}`), folders: [...folders] };
		},
	};
	getFiles = () => [...this.files.keys()].filter((p) => !p.startsWith(".obsidian/")).map((p) => ({ path: p }));
	getAbstractFileByPath = (p: string) => (this.files.has(p) ? { path: p } : null);
	// Like Obsidian, files in the settings folder aren't part of the vault's file list.
	getFileByPath = (p: string) => {
		const f = p.startsWith(".obsidian/") ? undefined : this.files.get(p);
		return f ? { path: p, extension: p.split(".").pop(), stat: { mtime: f.mtime, ctime: f.ctime, size: f.text.length } } : null;
	};
	read = async (f: { path: string }) => this.files.get(f.path)?.text ?? "";
	readBinary = async (f: { path: string }) => toBuffer(this.files.get(f.path)?.text ?? "");
	createBinary = async (p: string, d: ArrayBuffer, times?: { ctime?: number; mtime?: number }) => this.set(p, fromBuffer(d), times);
	modifyBinary = async (f: { path: string }, d: ArrayBuffer, times?: { mtime?: number }) => this.set(f.path, fromBuffer(d), times);
	rename(from: string, to: string): void {
		const file = this.files.get(from);
		if (!file) return;
		this.files.delete(from);
		this.files.set(to, file);
	}
	cachedRead = this.read;
	create = async (p: string, d: string, times?: { ctime?: number; mtime?: number }) => this.set(p, d, times);
	modify = async (f: { path: string }, d: string, times?: { mtime?: number }) => this.set(f.path, d, times);
	createFolder = async () => {};
}

export interface ServerRow extends VaultFileRow {
	content: string | null;
}

// A tiny in-memory stand-in for the parts of supabase-js the engine uses.
export class FakeServer {
	rows = new Map<string, Any>();
	storage = new Map<string, string>();
	hasHistory = true;
	uploads: { path: string; cacheControl?: string }[] = [];
	downloads: { path: string; cache?: string }[] = [];
	versions: { file_id: string; content: string; at: number }[] = [];
	seq = 0;

	// Same rule as the real trigger: keep the old text when it changes, at most once every 10 minutes.
	snapshot(old: Any, next: Any): void {
		if (!old || old.is_binary || old.content == null || old.content === next.content) return;
		const recent = this.versions.some((v) => v.file_id === old.id && this.seq - v.at < 600);
		if (!recent) this.versions.push({ file_id: old.id, content: old.content, at: this.seq });
	}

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
			for (const m of ["order", "range", "limit", "gte", "gt", "not"]) q[m] = () => q;
			q.single = () => {
				q.one = true;
				return q;
			};
			q.maybeSingle = q.single;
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
			q.upsert = (r: Any, opts?: Any) => {
				q.op = "upsert";
				q.payload = r;
				q.ignore = opts?.ignoreDuplicates === true;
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
				if (_table === "vault_file_versions" && q.op === "insert") {
					if (!server.hasHistory) return Promise.resolve({ data: null, error: { code: "42P01", message: "no table" } }).then(res, rej);
					server.versions.push({ file_id: q.payload.file_id, content: q.payload.content, at: server.seq });
				} else if (_table === "vault_file_versions") {
					data = server.versions.filter((v) => match(v)).reverse().map((v) => ({ content: v.content }));
				} else if (_table !== "vault_files") data = [];
				else if (q.op === "upsert") {
					const rows = Array.isArray(q.payload) ? q.payload : [q.payload];
					const saved: Any[] = [];
					for (const r of rows) {
						if (q.ignore && server.rows.has(r.id)) continue;
						server.snapshot(server.rows.get(r.id), r);
						const row = { ...server.rows.get(r.id), ...r, updated_at: server.stamp() };
						server.rows.set(row.id, row);
						saved.push({ ...row });
					}
					data = q.one ? saved[0] : saved;
				} else if (q.op === "update") {
					data = [];
					for (const row of server.rows.values()) {
						if (!match(row)) continue;
						server.snapshot({ ...row }, q.payload);
						Object.assign(row, q.payload, { updated_at: server.stamp() });
						data.push({ ...row });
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
			upload: async (p: string, body: Any, opts?: Any) => {
				const text = typeof body?.text === "function" ? await body.text() : body instanceof ArrayBuffer ? fromBuffer(body) : String(body);
				server.storage.set(p, text);
				server.uploads.push({ path: p, cacheControl: opts?.cacheControl });
				return { error: null };
			},
			download: async (p: string, _opts?: Any, params?: Any) => {
				server.downloads.push({ path: p, cache: params?.cache });
				return { data: server.storage.has(p) ? new Blob([server.storage.get(p)!]) : null, error: null };
			},
			list: async (dir: string, opts?: Any) => ({
				data: [...server.storage.entries()]
					.filter(([k]) => k.startsWith(dir + "/") && !k.slice(dir.length + 1).includes("/"))
					.map(([k, v]) => ({ name: k.slice(dir.length + 1), metadata: { size: Buffer.byteLength(v) } }))
					.slice(opts?.offset ?? 0, (opts?.offset ?? 0) + (opts?.limit ?? 100)),
				error: null,
			}),
			remove: async (keys: string[]) => {
				for (const k of keys) server.storage.delete(k);
				return { error: null };
			},
			move: async (from: string, to: string) => {
				const body = server.storage.get(from);
				if (body === undefined) return { error: { message: "Object not found" } };
				server.storage.delete(from);
				server.storage.set(to, body);
				return { error: null };
			},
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
