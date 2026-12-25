import { App, DataWriteOptions, Notice, Platform, TFile, TFolder, normalizePath } from "obsidian";
import { REALTIME_SUBSCRIBE_STATES, SupabaseClient } from "@supabase/supabase-js";
import {
	SupaBaseJumpSettings,
	isBinary,
	isExcluded,
	isPlatformExcluded,
	isSystemFile,
} from "./settings";
import { parseFrontmatter } from "./frontmatter";
import { DB_TABLE, STORAGE_BUCKET, VERSIONS_TABLE } from "./schema";
import { FileEntry, SyncState } from "./sync-state";
import { DeleteReviewModal } from "./delete-review";
import { DeviceInfo, RECENT_DEVICE_MS, SYNC_FORMAT, listDevices, reportDevice } from "./devices";
import { Connection, isNetworkError } from "./supabase";
import {
	conflictPath,
	covers,
	errorCode,
	errorMessage,
	hashString,
	runPool,
	stripNullBytes,
} from "./utils";

export interface VaultFileRow {
	id: string;
	user_id: string;
	vault_id: string;
	path: string;
	content?: string | null;
	is_binary: boolean;
	storage_path: string | null;
	frontmatter?: Record<string, unknown> | null;
	tags?: string[] | null;
	platform: string;
	mtime: number;
	ctime?: number;
	size: number;
	deleted: boolean;
	updated_at: string;
	device_id?: string | null;
	device_name?: string | null;
}

export type SyncActivity = "idle" | "syncing";

export interface LiveHooks {
	isLive(path: string): boolean;
	handleRemoteRow(path: string, row: VaultFileRow, canMerge: boolean): boolean;
	currentText(path: string): string | null;
	noteSynced(path: string, h: string, ru: string): void;
}

export interface SyncHost {
	app: App;
	settings: SupaBaseJumpSettings;
	connection: Connection;
	saveSettings(): Promise<void>;
	onActivity(): void;
	pluginDir: string;
	version: string;
}

type Op = { type: "push" } | { type: "delete" } | { type: "rename"; from: string };

const META_COLUMNS = "id,path,is_binary,storage_path,platform,mtime,ctime,size,deleted,updated_at";
const DEVICE_COLUMNS = ",device_id,device_name";
const PAGE_SIZE = 1000;
const CONTENT_BATCH_BYTES = 1_500_000;
const CONTENT_BATCH_ROWS = 200;
const CONTENT_BATCH_URL_CHARS = 6000;
const FLUSH_DELAY_MS = 700;
const FLUSH_MAX_WAIT_MS = 4000;
const CONFIG_POLL_MS = 5000;
const FALLBACK_POLL_MS = 20000;
const CURSOR_SLACK_MS = 2 * 60 * 1000;
const CONCURRENCY = 4;
const MASS_DELETE_MIN = 25;
const MASS_DELETE_SHARE = 0.1;
const DELETE_BURST_LIMIT = 20;
const DELETE_BURST_WINDOW_MS = 60000;
const HELD_DELETE_RECHECK_MS = 5000;
const DEVICE_CHECK_MS = 10 * 60 * 1000;

function isDelete(d: Decision): boolean {
	return d === "delete-local" || d === "delete-remote";
}

function encodedIdLength(id: string): number {
	const val = /[,()]/.test(id) ? `"${id}"` : id;
	return new URLSearchParams({ _: val }).toString().length + 1;
}

export function toRowId(vaultId: string, filePath: string): string {
	return `${vaultId}::${filePath.replace(/\//g, "__SLASH__")}`;
}

export function pathFromRowId(vaultId: string, id: string): string | null {
	const prefix = `${vaultId}::`;
	if (!id.startsWith(prefix)) return null;
	return id.slice(prefix.length).replace(/__SLASH__/g, "/");
}

function rowTimes(row: VaultFileRow): DataWriteOptions | undefined {
	const times: DataWriteOptions = {};
	if (row.mtime > 0) times.mtime = row.mtime;
	if (row.ctime && row.ctime > 0 && row.ctime <= row.mtime) times.ctime = row.ctime;
	return times.mtime || times.ctime ? times : undefined;
}

function toStoragePath(userId: string, vaultId: string, filePath: string): string {
	const bytes = new TextEncoder().encode(filePath);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	const b64url = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
	const dotIdx = filePath.lastIndexOf(".");
	const ext = dotIdx >= 0 ? filePath.slice(dotIdx).replace(/[^a-zA-Z0-9.]/g, "_") : "";
	return `${userId}/${vaultId}/${b64url}${ext}`;
}

export type Decision =
	| "none"
	| "push"
	| "pull"
	| "delete-local"
	| "delete-remote"
	| "conflict"
	| "compare"
	| "forget";

export function decide(input: {
	localExists: boolean;
	localChanged: boolean;
	localMtime: number;
	remoteExists: boolean;
	remoteDeleted: boolean;
	remoteChanged: boolean;
	remoteUpdatedAt: number;
	hasEntry: boolean;
}): Decision {
	const { localExists, localChanged, remoteExists, remoteDeleted, remoteChanged, hasEntry } = input;

	if (!localExists && (!remoteExists || remoteDeleted)) return "forget";
	if (localExists && !remoteExists) return "push";

	if (!localExists) {
		return hasEntry && !remoteChanged ? "delete-remote" : "pull";
	}

	if (remoteDeleted) {
		return hasEntry && !localChanged ? "delete-local" : "push";
	}

	if (!hasEntry) return "compare";
	if (localChanged && remoteChanged) return "conflict";
	if (localChanged) return "push";
	if (remoteChanged) return "pull";
	return "none";
}

export class SyncEngine {
	readonly state: SyncState;
	live: LiveHooks | null = null;
	private settingsReplaced = false;

	private queue = new Map<string, Op>();
	private flushTimer: number | null = null;
	private firstQueuedAt = 0;
	private flushing = false;
	private retryTimer: number | null = null;
	private retryDelay = 2000;

	private running = 0;
	private runId = 0;
	private fullSyncPromise: Promise<void> | null = null;
	private fetchPromise: Promise<void> | null = null;

	private channel: ReturnType<SupabaseClient["channel"]> | null = null;
	private channelJoined = false;
	private fallbackPollId: number | null = null;
	private configPollId: number | null = null;
	private autoSyncId: number | null = null;
	private configMtimes = new Map<string, number>();

	private legacySchema = false;
	private schemaChecked = false;
	private warnedLegacy = false;
	private tooLargeWarned = new Set<string>();
	private errorNoticeAt = 0;
	private deleteTimes: number[] = [];
	private deletesHeld = false;
	private heldTimer: number | null = null;
	private reviewOpen = false;
	private reviewDismissed = false;
	private deleteChoice: { paths: Set<string>; keep: boolean } | null = null;
	private paused: { vaultId: string; by: DeviceInfo } | null = null;
	private pausedNoticeShown = false;
	private devicesCheckedAt = 0;
	private devicesPromise: Promise<void> | null = null;
	private warnedDevices = new Set<string>();

	constructor(private host: SyncHost) {
		this.state = new SyncState(
			host.app.vault.adapter,
			normalizePath(host.pluginDir),
		);
	}

	get busy(): boolean {
		return this.running > 0 || this.flushing;
	}

	get pendingCount(): number {
		return this.queue.size;
	}

	get realtimeUp(): boolean {
		return this.channelJoined;
	}

	get pausedBy(): DeviceInfo | null {
		return this.paused && this.paused.vaultId === this.settings.vaultId ? this.paused.by : null;
	}

	private checkDevices(): Promise<void> {
		if (this.devicesPromise) return this.devicesPromise;
		if (Date.now() - this.devicesCheckedAt < DEVICE_CHECK_MS) return Promise.resolve();
		const p = this.doCheckDevices().finally(() => {
			if (this.devicesPromise === p) this.devicesPromise = null;
		});
		this.devicesPromise = p;
		return p;
	}

	private async doCheckDevices(): Promise<void> {
		const vaultId = this.settings.vaultId;
		const now = Date.now();
		const self: DeviceInfo = {
			id: this.settings.deviceId,
			name: this.settings.deviceName,
			version: this.host.version,
			format: SYNC_FORMAT,
			seen: now,
		};
		try {
			await reportDevice(this.client, this.userId, vaultId, self);
			const others = (await listDevices(this.client, this.userId, vaultId)).filter((d) => d.id !== self.id);
			const newer = others.filter((d) => d.format > SYNC_FORMAT).sort((a, b) => b.format - a.format)[0];
			this.paused = newer ? { vaultId, by: newer } : null;
			if (!newer) this.pausedNoticeShown = false;
			for (const d of others) {
				if (d.format >= SYNC_FORMAT || now - d.seen > RECENT_DEVICE_MS || this.warnedDevices.has(d.id)) continue;
				this.warnedDevices.add(d.id);
				new Notice(
					`Supabase jump: ${d.name} is on an older version (${d.version}) and has paused syncing. Update the plugin there to get it syncing again.`,
					12000,
				);
			}
			this.devicesCheckedAt = Date.now();
			this.host.onActivity();
		} catch (err) {
			if (isNetworkError(err)) throw err;
			this.devicesCheckedAt = Date.now();
			console.warn("Supabase jump: could not check the other devices", err);
		}
	}

	private noticePaused(silent: boolean): void {
		const by = this.pausedBy;
		if (!by || (silent && this.pausedNoticeShown)) return;
		this.pausedNoticeShown = true;
		new Notice(
			`Supabase jump: syncing is paused. ${by.name} is on a newer version (${by.version}) that syncs differently. Update the plugin on this device to keep syncing. Your changes here are kept and will upload after the update.`,
			15000,
		);
	}

	private get settings(): SupaBaseJumpSettings {
		return this.host.settings;
	}

	private get vault() {
		return this.host.app.vault;
	}

	private get client(): SupabaseClient {
		const client = this.host.connection.client;
		if (!client) throw new Error("Not connected");
		return client;
	}

	private get userId(): string {
		const id = this.host.connection.userId;
		if (!id) throw new Error("Not signed in");
		return id;
	}

	private begin(): void {
		this.running++;
		this.host.onActivity();
	}

	private end(): void {
		this.running = Math.max(0, this.running - 1);
		this.host.onActivity();
	}

	private cancelled(run: number): boolean {
		return run !== this.runId || this.host.connection.disposed;
	}

	async loadState(): Promise<void> {
		await this.state.load(this.settings.vaultId, this.settings.deviceId);
		if (!this.state.migrated) return;
		// The old shared index might have come from another device. Forget
		// files that aren't here so they get pulled again instead of deleted.
		for (const path of this.state.paths()) {
			if (!(await this.vault.adapter.exists(path))) this.state.delete(path);
		}
		await this.state.flush();
	}

	private isMassDelete(count: number): boolean {
		return count >= MASS_DELETE_MIN && count > Math.max(this.state.size, 1) * MASS_DELETE_SHARE;
	}

	// Deletes coming in one by one (realtime, quick checks) go through here.
	// A sudden burst is held back and handed to a full sync, which can look
	// at the whole picture and ask before removing lots of files.
	private takeDeleteSlot(): boolean {
		if (this.deletesHeld || this.reviewOpen) {
			this.holdDeletes();
			return false;
		}
		const now = Date.now();
		this.deleteTimes = this.deleteTimes.filter((t) => now - t < DELETE_BURST_WINDOW_MS);
		if (this.deleteTimes.length >= DELETE_BURST_LIMIT) {
			this.holdDeletes();
			return false;
		}
		this.deleteTimes.push(now);
		return true;
	}

	private holdDeletes(): void {
		this.deletesHeld = true;
		if (this.reviewOpen || this.host.connection.disposed) return;
		if (this.heldTimer !== null) window.clearTimeout(this.heldTimer);
		this.heldTimer = window.setTimeout(() => {
			this.heldTimer = null;
			if (this.host.connection.disposed) return;
			void this.fullSync({ silent: true }).finally(() => {
				if (this.heldTimer !== null) return;
				this.deletesHeld = false;
				this.deleteTimes = [];
			});
		}, HELD_DELETE_RECHECK_MS);
	}

	private openDeleteReview(items: { path: string; decision: Decision }[]): void {
		if (this.reviewOpen || this.host.connection.disposed) return;
		this.reviewOpen = true;
		const paths = items.map((i) => i.path);
		new DeleteReviewModal(this.host.app, {
			localCount: items.filter((i) => i.decision === "delete-local").length,
			remoteCount: items.filter((i) => i.decision === "delete-remote").length,
			paths,
			onChoose: (choice) => {
				this.reviewOpen = false;
				this.deletesHeld = false;
				this.deleteTimes = [];
				if (this.host.connection.disposed) return;
				if (choice === null) {
					this.reviewDismissed = true;
					new Notice("Supabase jump: nothing was deleted. Run sync now when you want to decide.", 8000);
					return;
				}
				this.reviewDismissed = false;
				this.deleteChoice = { paths: new Set(paths), keep: choice === "keep" };
				void this.fullSync({ silent: false });
			},
		}).open();
	}

	shouldSkip(path: string): boolean {
		if (isSystemFile(path)) return true;
		const configDir = this.vault.configDir;
		const inConfig = path === configDir || path.startsWith(configDir + "/");
		if (inConfig) {
			if (!this.settings.syncConfigFolder) return true;
			const ownDir = this.host.pluginDir;
			if (path === `${ownDir}/data.json`) return true;
			if (path.startsWith(`${ownDir}/sync-state`) && path.endsWith(".json")) return true;
			if (!this.settings.syncWorkspace && /\/workspace(-mobile)?\.json$/.test(path)) return true;
			if (path.startsWith(`${configDir}/.trash/`)) return true;
		}
		if (path.startsWith(".trash/")) return true;
		return isExcluded(path, this.settings.excludedFolders);
	}

	private platformFor(path: string): string {
		const specific = isPlatformExcluded(path, this.vault.configDir, this.settings.platformExcludedPaths);
		if (!specific) return "all";
		return Platform.isMobile ? "mobile" : "desktop";
	}

	private wantsRow(row: Pick<VaultFileRow, "platform">): boolean {
		if (!row.platform || row.platform === "all") return true;
		return row.platform === (Platform.isMobile ? "mobile" : "desktop");
	}

	private async checkSchema(): Promise<void> {
		if (this.schemaChecked) return;
		const { error } = await this.client.from(DB_TABLE).select("device_id").limit(1);
		if (error && (errorCode(error) === "42P01" || errorCode(error) === "PGRST205")) {
			throw new Error("the vault_files table doesn't exist yet. Run the setup from the plugin settings first.");
		}
		if (error && !isNetworkError(error)) {
			this.legacySchema = true;
			if (!this.warnedLegacy) {
				this.warnedLegacy = true;
				new Notice(
					"Supabase jump: your database is missing a few new columns. Open the plugin settings and run the setup again to turn on version history and smarter live editing.",
					12000,
				);
			}
		} else if (error) {
			throw error;
		}
		this.schemaChecked = true;
	}

	resetSchemaCheck(): void {
		this.schemaChecked = false;
		this.legacySchema = false;
		this.warnedLegacy = false;
	}

	get hasHistory(): boolean {
		return this.schemaChecked && !this.legacySchema;
	}

	private columns(): string {
		return this.legacySchema ? META_COLUMNS : META_COLUMNS + DEVICE_COLUMNS;
	}

	private async statLocal(path: string): Promise<{ mtime: number; size: number; ctime: number } | null> {
		const file = this.vault.getFileByPath(path);
		if (file) return { mtime: file.stat.mtime, size: file.stat.size, ctime: file.stat.ctime || file.stat.mtime };
		try {
			const stat = await this.vault.adapter.stat(path);
			if (!stat || stat.type !== "file") return null;
			return { mtime: stat.mtime, size: stat.size, ctime: stat.ctime || stat.mtime };
		} catch {
			return null;
		}
	}

	private async readText(path: string): Promise<string> {
		const file = this.vault.getFileByPath(path);
		const raw = file ? await this.vault.read(file) : await this.vault.adapter.read(path);
		return stripNullBytes(raw);
	}

	private async localChanged(path: string, entry: FileEntry | undefined, stat: { mtime: number; size: number }): Promise<boolean> {
		if (!entry) return true;
		if (stat.mtime === entry.lm && stat.size === entry.ls) return false;
		if (isBinary(path) || entry.h === undefined) return true;
		const live = this.live?.currentText(path);
		const text = live ?? (await this.readText(path));
		if (hashString(text) === entry.h) {
			this.state.set(path, { ...entry, lm: stat.mtime, ls: stat.size });
			return false;
		}
		return true;
	}

	async pushPath(path: string, opts: { force?: boolean } = {}): Promise<void> {
		const stat = await this.statLocal(path);
		if (!stat) return;

		const maxBytes = this.settings.maxFileSizeMB * 1024 * 1024;
		if (maxBytes > 0 && stat.size > maxBytes) {
			if (!this.tooLargeWarned.has(path)) {
				this.tooLargeWarned.add(path);
				new Notice(`Supabase jump: skipped "${path}" because it is bigger than ${this.settings.maxFileSizeMB} MB.`);
			}
			return;
		}

		const vaultId = this.settings.vaultId;
		const rowId = toRowId(vaultId, path);
		const entry = this.state.get(path);
		const base = {
			id: rowId,
			user_id: this.userId,
			vault_id: vaultId,
			path,
			platform: this.platformFor(path),
			mtime: stat.mtime,
			ctime: stat.ctime,
			size: stat.size,
			deleted: false,
			updated_at: new Date().toISOString(),
			...(this.legacySchema
				? {}
				: { device_id: this.settings.deviceId, device_name: this.settings.deviceName }),
		};

		if (isBinary(path)) {
			if (!opts.force) {
				if (entry && entry.lm === stat.mtime && entry.ls === stat.size) return;
				// Check before uploading, since the upload itself replaces the other device's file.
				const row = await this.fetchRow(path);
				if (row && row.updated_at !== entry?.ru) return this.applyRow(row, { allowPush: true });
			}
			const file = this.vault.getFileByPath(path);
			const data = file ? await this.vault.readBinary(file) : await this.vault.adapter.readBinary(path);
			const storagePath = toStoragePath(this.userId, vaultId, path);
			const { error: uploadErr } = await this.client.storage
				.from(STORAGE_BUCKET)
				.upload(storagePath, data, { upsert: true, cacheControl: "0" });
			if (uploadErr) throw new Error(`upload failed, ${uploadErr.message}`);
			const ru = await this.save({ ...base, is_binary: true, storage_path: storagePath, content: null }, entry, opts);
			if (ru === null) return this.resolveRace(path);
			this.state.set(path, { lm: stat.mtime, ls: stat.size, ru });
			return;
		}

		const content = this.live?.currentText(path) ?? (await this.readText(path));
		const h = hashString(content);
		if (!opts.force && entry && entry.h === h) {
			if (entry.lm !== stat.mtime || entry.ls !== stat.size) {
				this.state.set(path, { ...entry, lm: stat.mtime, ls: stat.size });
			}
			return;
		}

		const { properties, tags } = path.endsWith(".md")
			? parseFrontmatter(content)
			: { properties: {}, tags: [] as string[] };

		const ru = await this.save(
			{
				...base,
				is_binary: false,
				storage_path: null,
				content,
				frontmatter: Object.keys(properties).length > 0 ? properties : null,
				tags: tags.length > 0 ? tags : null,
			},
			entry,
			opts,
		);
		if (ru === null) return this.resolveRace(path);
		this.state.set(path, { h, lm: stat.mtime, ls: stat.size, ru });
		this.live?.noteSynced(path, h, ru);
	}

	// Uploads only replace the server copy this device last saw. If another device saved
	// in between, the change is merged like any other conflict instead of overwriting it.
	private save(
		row: Record<string, unknown>,
		entry: FileEntry | undefined,
		opts: { force?: boolean },
	): Promise<string | null> {
		if (opts.force) return this.upsert(row);
		if (!entry?.ru) return this.withLegacy(row, (r) => this.client.from(DB_TABLE).upsert(r, { onConflict: "id", ignoreDuplicates: true }).select("updated_at"));
		const ru = entry.ru;
		return this.withLegacy(row, (r) => {
			const { id, ...fields } = r;
			return this.client.from(DB_TABLE).update(fields).eq("id", id as string).eq("updated_at", ru).select("updated_at");
		});
	}

	private async withLegacy(
		row: Record<string, unknown>,
		run: (row: Record<string, unknown>) => PromiseLike<{ data: { updated_at: string }[] | null; error: { message: string; code?: string } | null }>,
	): Promise<string | null> {
		const { data, error } = await run(row);
		if (error) {
			if (!this.legacySchema && errorCode(error) === "PGRST204" && /device_/.test(error.message)) {
				this.legacySchema = true;
				const { device_id: _a, device_name: _b, ...rest } = row;
				return this.withLegacy(rest, run);
			}
			throw new Error(error.message);
		}
		return data?.[0]?.updated_at ?? null;
	}

	private async resolveRace(path: string): Promise<void> {
		const row = await this.fetchRow(path);
		if (!row || row.updated_at === this.state.get(path)?.ru) {
			await this.pushPath(path, { force: true });
			return;
		}
		await this.applyRow(row, { allowPush: true });
	}

	private async fetchRow(path: string): Promise<VaultFileRow | null> {
		const { data, error } = await this.client
			.from(DB_TABLE)
			.select(`${this.columns()},content`)
			.eq("id", toRowId(this.settings.vaultId, path));
		if (error) throw new Error(error.message);
		return (data as unknown as VaultFileRow[] | null)?.[0] ?? null;
	}

	async refreshLive(path: string): Promise<void> {
		if (!this.host.connection.ready || !this.settings.vaultId || this.pausedBy) return;
		try {
			const row = await this.fetchRow(path);
			if (row && !row.deleted && !row.is_binary) await this.applyRow(row, { allowPush: true });
		} catch (err) {
			if (!isNetworkError(err)) console.warn(`Supabase jump: could not check "${path}"`, err);
		}
	}

	private async upsert(row: Record<string, unknown>): Promise<string> {
		const { data, error } = await this.client
			.from(DB_TABLE)
			.upsert(row)
			.select("updated_at")
			.single<{ updated_at: string }>();
		if (error) {
			if (!this.legacySchema && errorCode(error) === "PGRST204" && /device_/.test(error.message)) {
				this.legacySchema = true;
				const { device_id: _a, device_name: _b, ...rest } = row;
				return this.upsert(rest);
			}
			throw new Error(error.message);
		}
		return data.updated_at;
	}

	async deleteRemote(path: string): Promise<void> {
		const rowId = toRowId(this.settings.vaultId, path);
		const { data, error } = await this.client
			.from(DB_TABLE)
			.update({ deleted: true, updated_at: new Date().toISOString() })
			.eq("id", rowId)
			.select("is_binary,storage_path,updated_at");
		if (error) throw new Error(error.message);
		const row = (data as Pick<VaultFileRow, "is_binary" | "storage_path" | "updated_at">[] | null)?.[0];
		this.state.delete(path);
		if (row?.is_binary && row.storage_path) {
			const { error: storageErr } = await this.client.storage.from(STORAGE_BUCKET).remove([row.storage_path]);
			if (storageErr) console.warn("Supabase jump: could not remove attachment", storageErr.message);
		}
	}

	private async renameRemote(from: string, to: string): Promise<void> {
		const entry = this.state.get(from);
		if (entry && isBinary(to) && isBinary(from)) {
			const vaultId = this.settings.vaultId;
			const oldKey = toStoragePath(this.userId, vaultId, from);
			const newKey = toStoragePath(this.userId, vaultId, to);
			const stat = await this.statLocal(to);
			// If the content changed too, moving the old upload isn't enough and the file is uploaded again below.
			if (stat && stat.mtime === entry.lm && stat.size === entry.ls) {
				const { error: moveErr } = await this.client.storage.from(STORAGE_BUCKET).move(oldKey, newKey);
				if (!moveErr) {
					const ru = await this.upsert({
						id: toRowId(vaultId, to),
						user_id: this.userId,
						vault_id: vaultId,
						path: to,
						platform: this.platformFor(to),
						is_binary: true,
						storage_path: newKey,
						content: null,
						mtime: stat.mtime,
						ctime: stat.ctime,
						size: stat.size,
						deleted: false,
						updated_at: new Date().toISOString(),
						...(this.legacySchema
							? {}
							: { device_id: this.settings.deviceId, device_name: this.settings.deviceName }),
					});
					this.state.set(to, { lm: stat.mtime, ls: stat.size, ru });
					await this.client
						.from(DB_TABLE)
						.update({ deleted: true, updated_at: new Date().toISOString() })
						.eq("id", toRowId(vaultId, from));
					this.state.delete(from);
					return;
				}
			}
		}
		await this.pushPath(to, { force: true });
		if (this.state.get(from) || entry) await this.deleteRemote(from);
	}

	private async writeText(path: string, content: string, times?: DataWriteOptions): Promise<void> {
		await this.ensureFolder(path);
		const file = this.vault.getFileByPath(path);
		if (file) await this.vault.modify(file, content, times?.mtime ? { mtime: times.mtime } : undefined);
		else if (this.isConfigPath(path)) await this.vault.adapter.write(path, content, times);
		else await this.vault.create(path, content, times);
	}

	private async writeBinary(path: string, data: ArrayBuffer, times?: DataWriteOptions): Promise<void> {
		await this.ensureFolder(path);
		const file = this.vault.getFileByPath(path);
		if (file) await this.vault.modifyBinary(file, data, times?.mtime ? { mtime: times.mtime } : undefined);
		else if (this.isConfigPath(path)) await this.vault.adapter.writeBinary(path, data, times);
		else await this.vault.createBinary(path, data, times);
	}

	private isConfigPath(path: string): boolean {
		const dir = this.vault.configDir;
		return path === dir || path.startsWith(dir + "/");
	}

	async ensureFolder(filePath: string): Promise<void> {
		const parts = filePath.split("/");
		parts.pop();
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (this.isConfigPath(current)) {
				if (!(await this.vault.adapter.exists(current))) await this.vault.adapter.mkdir(current);
				continue;
			}
			if (!this.vault.getAbstractFileByPath(current)) {
				try {
					await this.vault.createFolder(current);
				} catch {
					// it may have been created in the meantime
				}
			}
		}
	}

	private async pullRow(row: VaultFileRow, targetPath = row.path): Promise<void> {
		if (row.is_binary) {
			if (!row.storage_path) throw new Error("missing storage path");
			const { data, error } = await this.client.storage.from(STORAGE_BUCKET).download(row.storage_path, {}, { cache: "no-store" });
			if (error || !data) throw new Error(`download failed, ${error?.message ?? "no data"}`);
			const buffer = await data.arrayBuffer();
			await this.writeBinary(targetPath, buffer, targetPath === row.path ? rowTimes(row) : undefined);
			if (targetPath === row.path) {
				const stat = await this.statLocal(targetPath);
				this.state.set(row.path, { lm: stat?.mtime ?? 0, ls: stat?.size ?? 0, ru: row.updated_at });
			}
			return;
		}

		const content = row.content ?? (await this.fetchContent(row.id));
		await this.writeText(targetPath, content, targetPath === row.path ? rowTimes(row) : undefined);
		if (targetPath === row.path) {
			const stat = await this.statLocal(targetPath);
			this.state.set(row.path, {
				h: hashString(content),
				lm: stat?.mtime ?? 0,
				ls: stat?.size ?? 0,
				ru: row.updated_at,
			});
		}
	}

	private async fetchContent(id: string): Promise<string> {
		const { data, error } = await this.client
			.from(DB_TABLE)
			.select("content")
			.eq("id", id)
			.single<{ content: string | null }>();
		if (error) throw new Error(error.message);
		return data.content ?? "";
	}

	private async fillContent(rows: VaultFileRow[], run?: number): Promise<void> {
		const need = rows.filter((r) => !r.is_binary && r.content === undefined);
		let batch: VaultFileRow[] = [];
		let bytes = 0;
		let urlChars = 0;
		const runBatch = async () => {
			if (batch.length === 0) return;
			if (run !== undefined && this.cancelled(run)) return;
			const ids = batch.map((r) => r.id);
			const { data, error } = await this.client.from(DB_TABLE).select("id,content").in("id", ids);
			if (run !== undefined && this.cancelled(run)) return;
			if (error) throw new Error(error.message);
			const map = new Map((data as { id: string; content: string | null }[]).map((d) => [d.id, d.content]));
			for (const r of batch) {
				if (map.has(r.id)) r.content = map.get(r.id) ?? "";
			}
			batch = [];
			bytes = 0;
			urlChars = 0;
		};
		for (const row of need) {
			if (run !== undefined && this.cancelled(run)) return;
			const rowBytes = row.size || 0;
			const idChars = encodedIdLength(row.id);
			if (
				batch.length > 0 &&
				(batch.length >= CONTENT_BATCH_ROWS ||
					bytes + rowBytes > CONTENT_BATCH_BYTES ||
					urlChars + idChars > CONTENT_BATCH_URL_CHARS)
			) {
				await runBatch();
			}
			batch.push(row);
			bytes += rowBytes;
			urlChars += idChars;
		}
		await runBatch();
	}

	private async deleteLocal(path: string): Promise<void> {
		this.state.delete(path);
		const file = this.vault.getAbstractFileByPath(path);
		if (file) {
			await this.host.app.fileManager.trashFile(file);
			return;
		}
		if (await this.vault.adapter.exists(path)) {
			await this.vault.adapter.trashLocal(path);
		}
	}

	private async keepBoth(row: VaultFileRow): Promise<void> {
		const copy = conflictPath(row.path, row.device_name || "another device");
		await this.pullRow(row, copy);
		await this.pushPath(row.path, { force: true });
		new Notice(`Supabase jump: "${row.path}" changed on two devices. Kept both, the other version is in "${copy}".`, 10000);
	}

	private async applyRow(row: VaultFileRow, opts: { allowPush: boolean }): Promise<void> {
		const path = row.path;
		if (this.shouldSkip(path) || !this.wantsRow(row)) return;

		const entry = this.state.get(path);
		if (entry && entry.ru === row.updated_at) return;

		if (this.live?.isLive(path) && !row.deleted && !row.is_binary) {
			const text = this.live.currentText(path);
			const canMerge = text !== null && entry?.h !== undefined && hashString(text) === entry.h;
			if (row.content === undefined) row.content = await this.fetchContent(row.id);
			if (this.live.handleRemoteRow(path, row, canMerge)) {
				this.state.set(path, { h: hashString(row.content ?? ""), lm: -1, ls: -1, ru: row.updated_at });
				return;
			}
		}

		const stat = await this.statLocal(path);
		const localExists = stat !== null;
		const localChanged = localExists ? await this.localChanged(path, entry, stat) : false;
		const decision = decide({
			localExists,
			localChanged,
			localMtime: stat?.mtime ?? 0,
			remoteExists: true,
			remoteDeleted: row.deleted,
			remoteChanged: !entry || entry.ru !== row.updated_at,
			remoteUpdatedAt: Date.parse(row.updated_at) || 0,
			hasEntry: entry !== undefined,
		});

		if (isDelete(decision) && !this.takeDeleteSlot()) return;
		await this.execute(decision, path, row, stat, opts);
	}

	private async execute(
		decision: Decision,
		path: string,
		row: VaultFileRow | undefined,
		stat: { mtime: number; size: number } | null,
		opts: { allowPush: boolean },
	): Promise<void> {
		switch (decision) {
			case "none":
				if (row) {
					const entry = this.state.get(path);
					if (entry) this.state.set(path, { ...entry, ru: row.updated_at });
				}
				return;
			case "forget":
				this.state.delete(path);
				return;
			case "push":
				if (opts.allowPush) await this.pushPath(path, { force: true });
				else this.enqueue(path, { type: "push" });
				return;
			case "delete-remote":
				await this.deleteRemote(path);
				return;
			case "delete-local":
				await this.deleteLocal(path);
				return;
			case "pull":
				if (row) await this.pullRow(row);
				return;
			case "conflict":
			case "compare": {
				if (!row) return;
				if (await this.sameContent(path, row, stat)) return;
				const first = decision === "compare";
				if (this.isConfigPath(path)) {
					await this.settleConfig(path, row, stat, first);
					return;
				}
				if (!row.is_binary) {
					const local = this.live?.currentText(path) ?? (await this.readText(path));
					const remote = row.content ?? "";
					if (covers(remote, local)) {
						await this.pullRow(row);
						return;
					}
					if (covers(local, remote)) {
						await this.pushPath(path, { force: true });
						return;
					}
					if (await this.isOldVersion(row, local)) {
						await this.pullRow(row);
						return;
					}
				}
				if (this.settings.conflictMode === "keep-both" && !(first && row.is_binary)) {
					await this.keepBoth(row);
				} else if ((stat?.mtime ?? 0) > row.mtime) {
					await this.pushPath(path, { force: true });
				} else {
					await this.pullRow(row);
				}
				return;
			}
		}
	}

	// Nothing reads a conflict copy of a settings file, so one version wins and the other goes to the history.
	// A device that syncs a file for the first time takes the server's version, after that the newest wins.
	private async settleConfig(
		path: string,
		row: VaultFileRow,
		stat: { mtime: number; size: number } | null,
		first: boolean,
	): Promise<void> {
		const local = row.is_binary ? null : await this.readText(path);
		if (first && path.startsWith(`${this.host.pluginDir}/`)) {
			// This plugin's own files: keep the version that is installed here until one of them is updated.
			this.state.set(path, {
				...(local === null ? {} : { h: hashString(local) }),
				lm: stat?.mtime ?? 0,
				ls: stat?.size ?? 0,
				ru: row.updated_at,
			});
			return;
		}
		const localWins = !first && (stat?.mtime ?? 0) > row.mtime;
		if (local !== null && this.hasHistory) {
			await this.snapshot(path, localWins ? (row.content ?? "") : local).catch((err) =>
				console.warn(`Supabase jump: could not keep the older version of "${path}"`, err),
			);
		}
		if (localWins) {
			await this.pushPath(path, { force: true });
			return;
		}
		await this.pullRow(row);
		if (first) this.settingsReplaced = true;
	}

	// The local text matches a version this note had on the server before, so this device
	// simply missed later changes and has nothing of its own to keep.
	private async isOldVersion(row: VaultFileRow, local: string): Promise<boolean> {
		if (!this.hasHistory) return false;
		try {
			const { data, error } = await this.client
				.from(VERSIONS_TABLE)
				.select("content")
				.eq("file_id", row.id)
				.order("created_at", { ascending: false })
				.limit(50);
			if (error) return false;
			return ((data ?? []) as { content: string | null }[]).some((v) => v.content === local);
		} catch {
			return false;
		}
	}

	private async sameContent(path: string, row: VaultFileRow, stat: { mtime: number; size: number } | null): Promise<boolean> {
		if (!stat) return false;
		if (row.is_binary) {
			if (stat.size !== row.size) return false;
			this.state.set(path, { lm: stat.mtime, ls: stat.size, ru: row.updated_at });
			return true;
		}
		if (row.content === undefined) row.content = await this.fetchContent(row.id);
		const local = this.live?.currentText(path) ?? (await this.readText(path));
		const h = hashString(local);
		if (h !== hashString(row.content ?? "")) return false;
		this.state.set(path, { h, lm: stat.mtime, ls: stat.size, ru: row.updated_at });
		return true;
	}

	fullSync(opts: { silent?: boolean } = {}): Promise<void> {
		if (this.host.connection.disposed) return Promise.resolve();
		if (this.fullSyncPromise) return this.fullSyncPromise;
		const p = this.doFullSync(opts.silent ?? false).finally(() => {
			if (this.fullSyncPromise === p) this.fullSyncPromise = null;
		});
		this.fullSyncPromise = p;
		return p;
	}

	private async listRemote(sinceIso?: string, run?: number): Promise<VaultFileRow[]> {
		const rows: VaultFileRow[] = [];
		const cols = this.columns();
		for (let from = 0; ; from += PAGE_SIZE) {
			if (run !== undefined && this.cancelled(run)) return [];
			let q = this.client
				.from(DB_TABLE)
				.select(cols)
				.eq("vault_id", this.settings.vaultId);
			if (sinceIso) q = q.gte("updated_at", sinceIso);
			const { data, error } = await q.order("id").range(from, from + PAGE_SIZE - 1);
			if (run !== undefined && this.cancelled(run)) return [];
			if (error) throw new Error(error.message);
			const page = (data ?? []) as unknown as VaultFileRow[];
			rows.push(...page);
			if (page.length < PAGE_SIZE) break;
		}
		return rows;
	}

	private async listLocal(): Promise<string[]> {
		const paths = this.vault
			.getFiles()
			.map((f) => f.path)
			.filter((p) => !this.shouldSkip(p));
		if (this.settings.syncConfigFolder) {
			const config = await this.listAdapterFiles(this.vault.configDir);
			paths.push(...config.filter((p) => !this.shouldSkip(p)));
		}
		return paths;
	}

	private async listAdapterFiles(folder: string): Promise<string[]> {
		const out: string[] = [];
		try {
			const listed = await this.vault.adapter.list(folder);
			out.push(...listed.files);
			for (const sub of listed.folders) {
				if (this.shouldSkip(sub)) continue;
				out.push(...(await this.listAdapterFiles(sub)));
			}
		} catch {
			// folder is gone or unreadable
		}
		return out;
	}

	private async doFullSync(silent: boolean): Promise<void> {
		if (!this.settings.vaultId) {
			if (!silent) new Notice("Supabase jump: set a vault ID in settings first.");
			return;
		}
		if (!this.host.connection.ready) {
			if (!silent) new Notice("Supabase jump: not connected yet.");
			return;
		}

		const run = this.runId;
		this.begin();
		const errors: string[] = [];
		try {
			await this.checkSchema();
			if (this.cancelled(run)) return;
			await this.checkDevices();
			if (this.cancelled(run)) return;
			if (this.pausedBy) {
				this.noticePaused(silent);
				return;
			}
			await this.flushQueue();
			if (this.cancelled(run)) return;

			const rows = await this.listRemote(undefined, run);
			if (this.cancelled(run)) return;
			const remote = new Map(rows.map((r) => [r.path, r]));
			const local = new Set(await this.listLocal());
			if (this.cancelled(run)) return;
			const all = new Set<string>([...local, ...remote.keys(), ...this.state.paths()]);

			const plan: { path: string; decision: Decision; row?: VaultFileRow; stat: { mtime: number; size: number } | null }[] = [];
			let newest = "";
			const liveRows: VaultFileRow[] = [];

			for (const path of all) {
				if (this.cancelled(run)) return;
				const row = remote.get(path);
				if (row && row.updated_at > newest) newest = row.updated_at;
				if (this.shouldSkip(path)) continue;
				if (row && !this.wantsRow(row)) continue;
				if (row && this.live?.isLive(path) && !row.deleted) {
					if (!row.is_binary && this.state.get(path)?.ru !== row.updated_at) liveRows.push(row);
					continue;
				}

				const entry = this.state.get(path);
				const stat = local.has(path) || entry ? await this.statLocal(path) : null;
				const localChanged = stat ? await this.localChanged(path, entry, stat) : false;
				const decision = decide({
					localExists: stat !== null,
					localChanged,
					localMtime: stat?.mtime ?? 0,
					remoteExists: row !== undefined,
					remoteDeleted: row?.deleted ?? false,
					remoteChanged: row ? !entry || entry.ru !== row.updated_at : false,
					remoteUpdatedAt: row ? Date.parse(row.updated_at) || 0 : 0,
					hasEntry: entry !== undefined,
				});
				if (decision !== "none") plan.push({ path, decision, row, stat });
			}
			if (this.cancelled(run)) return;

			const choice = this.deleteChoice;
			this.deleteChoice = null;
			const unapproved: { path: string; decision: Decision }[] = [];
			for (const item of plan) {
				if (!isDelete(item.decision)) continue;
				if (choice?.paths.has(item.path)) {
					if (choice.keep) item.decision = item.decision === "delete-local" ? "push" : "pull";
					continue;
				}
				unapproved.push({ path: item.path, decision: item.decision });
			}
			let held: { path: string; decision: Decision }[] = [];
			if (this.isMassDelete(unapproved.length)) {
				held = unapproved;
				const skip = new Set(held.map((h) => h.path));
				for (let i = plan.length - 1; i >= 0; i--) {
					const item = plan[i];
					if (item && isDelete(item.decision) && skip.has(item.path)) plan.splice(i, 1);
				}
			}

			const contentRows = plan
				.filter((p) => p.row && !p.row.is_binary && ["pull", "conflict", "compare"].includes(p.decision))
				.map((p) => p.row as VaultFileRow);
			await this.fillContent(contentRows, run);
			if (this.cancelled(run)) return;

			await runPool(plan, CONCURRENCY, async (item) => {
				if (this.cancelled(run)) return;
				try {
					await this.execute(item.decision, item.path, item.row, item.stat, { allowPush: true });
				} catch (err) {
					if (this.cancelled(run)) return;
					if (isNetworkError(err)) throw err;
					errors.push(item.path);
					console.error(`Supabase jump: could not sync "${item.path}"`, err);
				}
			});
			if (this.cancelled(run)) return;
			for (const row of liveRows) {
				if (this.cancelled(run)) return;
				try {
					await this.applyRow(row, { allowPush: true });
				} catch (err) {
					if (isNetworkError(err)) throw err;
					errors.push(row.path);
				}
			}
			if (this.cancelled(run)) return;

			await this.repairUploads(rows, run);
			if (this.cancelled(run)) return;

			this.state.setCursor(newest);
			await this.state.flush();
			this.settings.lastSyncTime = Date.now();
			await this.host.saveSettings();

			if (this.settingsReplaced) {
				this.settingsReplaced = false;
				new Notice("Supabase jump: this device now uses the Obsidian settings from your other devices. Restart Obsidian to load them.", 15000);
			}

			if (held.length > 0) {
				if (!silent || !this.reviewDismissed) this.openDeleteReview(held);
			} else if (!silent) {
				const n = errors.length;
				new Notice(n > 0 ? `Supabase jump: sync done, ${n} file${n > 1 ? "s" : ""} had problems (see console)` : "Supabase jump: everything is in sync");
			}
		} catch (err) {
			if (this.cancelled(run)) return;
			this.handleError("Sync", err, silent);
		} finally {
			if (this.runId === run) this.end();
		}
	}

	// Up to 1.2.5, an attachment replaced right after a rename could keep its old content on the server.
	// Runs once per device and uploads again whatever doesn't match the size in the database.
	private async repairUploads(rows: VaultFileRow[], run: number): Promise<void> {
		if (this.state.uploadsChecked) return;
		try {
			const dir = `${this.userId}/${this.settings.vaultId}`;
			const sizes = new Map<string, number>();
			for (let offset = 0; ; offset += PAGE_SIZE) {
				const { data, error } = await this.client.storage
					.from(STORAGE_BUCKET)
					.list(dir, { limit: PAGE_SIZE, offset, sortBy: { column: "name", order: "asc" } });
				if (this.cancelled(run)) return;
				if (error) throw error;
				for (const o of data ?? []) {
					const size = (o.metadata as { size?: number } | null)?.size;
					if (typeof size === "number") sizes.set(`${dir}/${o.name}`, size);
				}
				if ((data?.length ?? 0) < PAGE_SIZE) break;
			}
			for (const row of rows) {
				if (this.cancelled(run)) return;
				if (!row.is_binary || row.deleted || !row.storage_path) continue;
				if (sizes.get(row.storage_path) === row.size) continue;
				const entry = this.state.get(row.path);
				const stat = await this.statLocal(row.path);
				if (!stat || stat.size !== row.size || entry?.ru !== row.updated_at) continue;
				if (entry.lm !== stat.mtime || entry.ls !== stat.size) continue;
				await this.pushPath(row.path, { force: true });
			}
			this.state.markUploadsChecked();
		} catch (err) {
			console.warn("Supabase jump: could not check uploaded attachments, will try again next time", err);
		}
	}

	fetchChanges(opts: { silent?: boolean } = {}): Promise<void> {
		if (this.host.connection.disposed) return Promise.resolve();
		if (this.fetchPromise) return this.fetchPromise;
		const p = this.doFetchChanges(opts.silent ?? true).finally(() => {
			if (this.fetchPromise === p) this.fetchPromise = null;
		});
		this.fetchPromise = p;
		return p;
	}

	private async doFetchChanges(silent: boolean): Promise<void> {
		if (!this.settings.vaultId || !this.host.connection.ready) return;
		if (this.fullSyncPromise) {
			await this.fullSyncPromise;
			return;
		}
		if (!this.state.cursor || this.state.size === 0) {
			await this.fullSync({ silent });
			return;
		}
		const run = this.runId;
		this.begin();
		try {
			await this.checkSchema();
			if (this.cancelled(run)) return;
			await this.checkDevices();
			if (this.cancelled(run)) return;
			if (this.pausedBy) {
				this.noticePaused(silent);
				return;
			}
			const since = new Date(Date.parse(this.state.cursor) - CURSOR_SLACK_MS).toISOString();
			const rows = await this.listRemote(since, run);
			if (this.cancelled(run)) return;
			let newest = this.state.cursor;
			const relevant = rows.filter((r) => {
				if (r.updated_at > newest) newest = r.updated_at;
				return this.state.get(r.path)?.ru !== r.updated_at;
			});
			const deletes = relevant.filter((r) => r.deleted && this.state.get(r.path)).length;
			if (this.isMassDelete(deletes) || deletes >= DELETE_BURST_LIMIT) {
				await this.fullSync({ silent });
				return;
			}
			await this.fillContent(relevant.filter((r) => !r.is_binary && !r.deleted), run);
			if (this.cancelled(run)) return;
			for (const row of relevant) {
				if (this.cancelled(run)) return;
				try {
					await this.applyRow(row, { allowPush: true });
				} catch (err) {
					if (this.cancelled(run)) return;
					if (isNetworkError(err)) throw err;
					console.error(`Supabase jump: could not apply "${row.path}"`, err);
				}
			}
			if (this.cancelled(run)) return;
			this.state.setCursor(newest);
			this.settings.lastSyncTime = Date.now();
			await this.host.saveSettings();
			if (!silent) new Notice("Supabase jump: up to date");
		} catch (err) {
			if (this.cancelled(run)) return;
			this.handleError("Fetch", err, silent);
		} finally {
			if (this.runId === run) this.end();
		}
	}

	private handleError(what: string, err: unknown, silent: boolean): void {
		if (this.host.connection.disposed) return;
		if (isNetworkError(err)) {
			this.host.connection.markOffline();
			return;
		}
		console.error(`Supabase jump: ${what} failed`, err);
		const now = Date.now();
		if (!silent || now - this.errorNoticeAt > 60000) {
			this.errorNoticeAt = now;
			new Notice(`Supabase jump: ${what.toLowerCase()} failed. ${errorMessage(err)}`, 8000);
		}
	}

	startRealtime(): void {
		this.stopRealtime();
		if (this.host.connection.disposed) return;
		const client = this.host.connection.client;
		const vaultId = this.settings.vaultId;
		if (!client || !vaultId) return;

		const channel = client.channel(`vault-${vaultId}`);
		this.channel = channel;
		channel
			.on<VaultFileRow>(
				"postgres_changes",
				{ event: "*", schema: "public", table: DB_TABLE, filter: `vault_id=eq.${vaultId}` },
				(payload) => {
					if (this.channel !== channel || this.host.connection.disposed || this.pausedBy) return;
					const run = this.runId;
					const row = payload.eventType === "DELETE" ? null : (payload.new);
					if (!row) {
						// Rows are only removed for good when someone clears the server.
						// That should never delete files here, so just forget the row.
						const oldId = (payload.old as Partial<VaultFileRow>).id;
						const path = oldId ? pathFromRowId(vaultId, oldId) : null;
						if (path) this.state.delete(path);
						return;
					}
					if (row.updated_at > this.state.cursor) this.state.setCursor(row.updated_at);
					if (row.device_id && row.device_id === this.settings.deviceId) return;
					this.begin();
					this.applyRow(row, { allowPush: false })
						.catch((err) => {
							if (this.cancelled(run)) return;
							if (isNetworkError(err)) this.host.connection.markOffline();
							else console.error(`Supabase jump: could not apply change to "${row.path}"`, err);
						})
						.finally(() => {
							if (this.runId === run) this.end();
						});
				},
			)
			.subscribe((status) => {
				if (this.channel !== channel || this.host.connection.disposed) return;
				if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
					const wasDown = !this.channelJoined;
					this.channelJoined = true;
					this.stopFallbackPoll();
					this.host.onActivity();
					if (wasDown) void this.fetchChanges();
				} else {
					this.channelJoined = false;
					this.startFallbackPoll();
					this.host.onActivity();
				}
			});
	}

	stopRealtime(): void {
		const channel = this.channel;
		this.channel = null;
		this.channelJoined = false;
		this.stopFallbackPoll();
		if (channel) void this.host.connection.client?.removeChannel(channel);
	}

	async resume(): Promise<void> {
		if (!this.host.connection.ready) return;
		const ch = this.channel;
		const state = String(ch?.state ?? "closed");
		if (!ch || state === "errored" || state === "closed") {
			this.startRealtime();
		}
		await this.fetchChanges();
		this.scheduleFlush(0);
	}

	private startFallbackPoll(): void {
		if (this.host.connection.disposed || this.fallbackPollId !== null) return;
		this.fallbackPollId = window.setInterval(() => {
			if (this.host.connection.disposed || activeDocument.visibilityState !== "visible") return;
			void this.fetchChanges();
		}, FALLBACK_POLL_MS);
	}

	private stopFallbackPoll(): void {
		if (this.fallbackPollId !== null) {
			window.clearInterval(this.fallbackPollId);
			this.fallbackPollId = null;
		}
	}

	// Obsidian has no vault events for the config folder, so poll it.

	startConfigWatcher(): void {
		this.stopConfigWatcher();
		if (this.host.connection.disposed || !this.settings.syncConfigFolder) return;
		void this.scanConfig(true);
		this.configPollId = window.setInterval(() => {
			if (this.host.connection.disposed || activeDocument.visibilityState !== "visible") return;
			void this.scanConfig(false).catch((err) => console.warn("Supabase jump: config scan failed", err));
		}, CONFIG_POLL_MS);
	}

	stopConfigWatcher(): void {
		if (this.configPollId !== null) {
			window.clearInterval(this.configPollId);
			this.configPollId = null;
		}
	}

	private async scanConfig(warm: boolean): Promise<void> {
		const run = this.runId;
		const paths = (await this.listAdapterFiles(this.vault.configDir)).filter((p) => !this.shouldSkip(p));
		if (this.cancelled(run)) return;
		const seen = new Set<string>();
		for (const p of paths) {
			if (this.cancelled(run)) return;
			seen.add(p);
			const stat = await this.statLocal(p);
			if (this.cancelled(run) || !stat) continue;
			const prev = this.configMtimes.get(p);
			this.configMtimes.set(p, stat.mtime);
			if (warm) continue;
			if (prev === undefined || stat.mtime !== prev) {
				const entry = this.state.get(p);
				if (!entry || entry.lm !== stat.mtime || entry.ls !== stat.size) this.enqueue(p, { type: "push" });
			}
		}
		if (warm || this.cancelled(run)) return;
		for (const p of [...this.configMtimes.keys()]) {
			if (!seen.has(p)) {
				this.configMtimes.delete(p);
				if (this.state.get(p)) this.enqueue(p, { type: "delete" });
			}
		}
	}

	startAutoSync(): void {
		this.stopAutoSync();
		const minutes = this.settings.syncIntervalMinutes;
		if (this.host.connection.disposed || minutes <= 0) return;
		this.autoSyncId = window.setInterval(() => {
			if (this.host.connection.disposed || activeDocument.visibilityState !== "visible") return;
			void this.fullSync({ silent: true });
		}, minutes * 60 * 1000);
	}

	stopAutoSync(): void {
		if (this.autoSyncId !== null) {
			window.clearInterval(this.autoSyncId);
			this.autoSyncId = null;
		}
	}

	onLocalCreateOrModify(path: string): void {
		this.enqueue(path, { type: "push" });
	}

	onLocalDelete(path: string, wasFolder: boolean): void {
		if (wasFolder) {
			const prefix = path + "/";
			for (const p of this.state.paths()) {
				if (p.startsWith(prefix)) this.enqueue(p, { type: "delete" });
			}
			return;
		}
		this.enqueue(path, { type: "delete" });
	}

	onLocalRename(file: TFile | TFolder, oldPath: string): void {
		if (file instanceof TFolder) {
			const oldPrefix = oldPath + "/";
			for (const p of this.state.paths()) {
				if (p.startsWith(oldPrefix)) {
					this.enqueue(file.path + "/" + p.slice(oldPrefix.length), { type: "rename", from: p });
				}
			}
			return;
		}
		this.enqueue(file.path, { type: "rename", from: oldPath });
	}

	private enqueue(path: string, op: Op): void {
		if (this.host.connection.disposed) return;
		if (op.type === "rename") {
			if (this.shouldSkip(path)) {
				if (!this.shouldSkip(op.from)) this.enqueue(op.from, { type: "delete" });
				return;
			}
			if (this.shouldSkip(op.from)) {
				this.enqueue(path, { type: "push" });
				return;
			}
			const pendingFrom = this.queue.get(op.from);
			this.queue.delete(op.from);
			if (pendingFrom?.type === "rename") op = { type: "rename", from: pendingFrom.from };
			else if (pendingFrom?.type === "push" && !this.state.get(op.from)) op = { type: "push" };
		} else {
			if (this.shouldSkip(path)) return;
			const existing = this.queue.get(path);
			if (op.type === "push" && existing?.type === "rename") return;
			if (op.type === "delete" && existing?.type === "rename") {
				this.queue.set(existing.from, { type: "delete" });
			}
		}

		if (this.queue.size === 0) this.firstQueuedAt = Date.now();
		this.queue.set(path, op);
		this.host.onActivity();
		this.scheduleFlush(FLUSH_DELAY_MS);
	}

	scheduleFlush(delay: number): void {
		if (this.host.connection.disposed || this.queue.size === 0) return;
		if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
		const waited = Date.now() - this.firstQueuedAt;
		const wait = waited >= FLUSH_MAX_WAIT_MS ? 0 : delay;
		this.flushTimer = window.setTimeout(() => {
			this.flushTimer = null;
			if (!this.host.connection.disposed) void this.flushQueue();
		}, wait);
	}

	async flushNow(): Promise<void> {
		await this.flushQueue();
		await this.state.flush();
	}

	async flushQueue(): Promise<void> {
		if (this.flushing || this.queue.size === 0 || this.pausedBy) return;
		if (!this.host.connection.ready || !this.settings.vaultId) return;

		const run = this.runId;
		this.flushing = true;
		this.host.onActivity();
		let items = [...this.queue.entries()];
		this.queue.clear();
		let offline = false;

		const deletes = items.filter(([path, op]) => op.type === "delete" && this.state.get(path)).length;
		const reviewDeletes = this.isMassDelete(deletes) || this.reviewOpen;
		if (reviewDeletes) items = items.filter(([, op]) => op.type !== "delete");

		try {
			await this.checkSchema();
			if (!this.cancelled(run)) await this.checkDevices();
			if (this.cancelled(run) || this.pausedBy) {
				for (const [path, op] of items) this.requeue(path, op);
				return;
			}
			await runPool(items, CONCURRENCY, async ([path, op]) => {
				if (offline || this.cancelled(run)) {
					this.requeue(path, op);
					return;
				}
				try {
					if (op.type === "push") await this.pushPath(path);
					else if (op.type === "delete") {
						if (this.state.get(path)) await this.deleteRemote(path);
					} else await this.renameRemote(op.from, path);
				} catch (err) {
					if (this.cancelled(run)) {
						this.requeue(path, op);
						return;
					}
					if (isNetworkError(err)) {
						offline = true;
						this.requeue(path, op);
						return;
					}
					this.handleError(`Upload of "${path}"`, err, true);
				}
			});
		} catch (err) {
			if (this.cancelled(run)) {
				for (const [path, op] of items) this.requeue(path, op);
				return;
			}
			if (isNetworkError(err)) {
				offline = true;
				for (const [path, op] of items) this.requeue(path, op);
			} else {
				this.handleError("Upload", err, true);
			}
		} finally {
			if (this.runId === run) {
				this.flushing = false;
				this.host.onActivity();
			}
		}

		if (this.cancelled(run) || this.pausedBy) return;

		if (offline) {
			this.host.connection.markOffline();
			this.scheduleRetry();
		} else {
			this.retryDelay = 2000;
			if (this.queue.size > 0) this.scheduleFlush(FLUSH_DELAY_MS);
		}
		if (reviewDeletes) this.holdDeletes();
	}

	private requeue(path: string, op: Op): void {
		if (!this.queue.has(path)) this.queue.set(path, op);
	}

	private scheduleRetry(): void {
		if (this.host.connection.disposed || this.retryTimer !== null) return;
		this.retryTimer = window.setTimeout(() => {
			this.retryTimer = null;
			if (!this.host.connection.disposed && this.host.connection.ready) void this.flushQueue();
		}, this.retryDelay);
		this.retryDelay = Math.min(this.retryDelay * 2, 60000);
	}

	async listVersions(path: string): Promise<{ id: number; created_at: string; size: number | null; device_name: string | null }[]> {
		const { data, error } = await this.client
			.from("vault_file_versions")
			.select("id,created_at,size,device_name")
			.eq("file_id", toRowId(this.settings.vaultId, path))
			.order("created_at", { ascending: false })
			.limit(50);
		if (error) throw error;
		return (data ?? []) as { id: number; created_at: string; size: number | null; device_name: string | null }[];
	}

	async versionContent(id: number): Promise<string> {
		const { data, error } = await this.client
			.from("vault_file_versions")
			.select("content")
			.eq("id", id)
			.single<{ content: string | null }>();
		if (error) throw error;
		return data.content ?? "";
	}

	async snapshot(path: string, content: string): Promise<void> {
		const { error } = await this.client.from("vault_file_versions").insert({
			file_id: toRowId(this.settings.vaultId, path),
			vault_id: this.settings.vaultId,
			path,
			content,
			size: content.length,
			device_name: this.settings.deviceName,
			user_id: this.userId,
		});
		if (error) throw error;
	}

	async forgetState(): Promise<void> {
		this.state.reset();
		await this.state.flush();
	}

	async purgeDeleted(): Promise<number> {
		const { data, error } = await this.client
			.from(DB_TABLE)
			.delete()
			.eq("vault_id", this.settings.vaultId)
			.eq("deleted", true)
			.select("id");
		if (error) throw new Error(error.message);
		const ids = ((data ?? []) as { id: string }[]).map((r) => r.id);
		await this.deleteVersions(ids);
		return ids.length;
	}

	async wipeVault(): Promise<number> {
		const vaultId = this.settings.vaultId;
		const keys: string[] = [];
		for (let from = 0; ; from += PAGE_SIZE) {
			const { data, error } = await this.client
				.from(DB_TABLE)
				.select("storage_path")
				.eq("vault_id", vaultId)
				.not("storage_path", "is", null)
				.order("id")
				.range(from, from + PAGE_SIZE - 1);
			if (error) throw new Error(error.message);
			const page = (data ?? []) as { storage_path: string | null }[];
			for (const r of page) if (r.storage_path) keys.push(r.storage_path);
			if (page.length < PAGE_SIZE) break;
		}
		for (let i = 0; i < keys.length; i += 100) {
			const { error } = await this.client.storage.from(STORAGE_BUCKET).remove(keys.slice(i, i + 100));
			if (error) console.warn("Supabase jump: could not remove some attachments", error.message);
		}
		const versions = await this.client.from(VERSIONS_TABLE).delete().eq("vault_id", vaultId);
		if (versions.error && !this.legacySchema) throw new Error(versions.error.message);
		const { data, error } = await this.client.from(DB_TABLE).delete().eq("vault_id", vaultId).select("id");
		if (error) throw new Error(error.message);
		await this.forgetState();
		return (data ?? []).length;
	}

	private async deleteVersions(ids: string[]): Promise<void> {
		if (this.legacySchema || ids.length === 0) return;
		let batch: string[] = [];
		let chars = 0;
		const run = async () => {
			if (batch.length === 0) return;
			const { error } = await this.client.from(VERSIONS_TABLE).delete().in("file_id", batch);
			if (error) console.warn("Supabase jump: could not remove some old versions", error.message);
			batch = [];
			chars = 0;
		};
		for (const id of ids) {
			const n = encodedIdLength(id);
			if (batch.length > 0 && chars + n > CONTENT_BATCH_URL_CHARS) await run();
			batch.push(id);
			chars += n;
		}
		await run();
	}

	async listDeleted(): Promise<{ path: string; updated_at: string; device_name?: string | null }[]> {
		const cols = this.legacySchema ? "path,updated_at" : "path,updated_at,device_name";
		const { data, error } = await this.client
			.from(DB_TABLE)
			.select(cols)
			.eq("vault_id", this.settings.vaultId)
			.eq("deleted", true)
			.eq("is_binary", false)
			.order("updated_at", { ascending: false })
			.limit(300);
		if (error) throw error;
		return ((data ?? []) as unknown as { path: string; updated_at: string; device_name?: string | null }[]).filter(
			(r) => !this.shouldSkip(r.path) && !this.vault.getAbstractFileByPath(r.path),
		);
	}

	async restoreDeleted(path: string): Promise<string> {
		const content = await this.fetchContent(toRowId(this.settings.vaultId, path));
		let target = path;
		if (this.vault.getAbstractFileByPath(target)) target = conflictPath(path, "restored");
		await this.writeText(target, content);
		return target;
	}

	stop(): void {
		this.runId++;
		this.stopRealtime();
		this.stopConfigWatcher();
		this.stopAutoSync();
		if (this.flushTimer !== null) {
			window.clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		if (this.retryTimer !== null) {
			window.clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		if (this.heldTimer !== null) {
			window.clearTimeout(this.heldTimer);
			this.heldTimer = null;
		}
		this.deletesHeld = false;
		this.deleteTimes = [];
		this.fullSyncPromise = null;
		this.fetchPromise = null;
		this.running = 0;
		this.flushing = false;
		this.schemaChecked = false;
		this.devicesCheckedAt = 0;
		this.devicesPromise = null;
		void this.state.flush();
	}
}
