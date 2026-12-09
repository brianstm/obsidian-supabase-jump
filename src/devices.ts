import { SupabaseClient } from "@supabase/supabase-js";
import { STORAGE_BUCKET } from "./schema";

// Bump when older versions would sync the vault wrong. Devices that see a higher number pause until updated.
export const SYNC_FORMAT = 1;

export const RECENT_DEVICE_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeviceInfo {
	id: string;
	name: string;
	version: string;
	format: number;
	seen: number;
}

function folder(userId: string, vaultId: string): string {
	return `${userId}/${vaultId}/.sbj-devices`;
}

export async function reportDevice(client: SupabaseClient, userId: string, vaultId: string, info: DeviceInfo): Promise<void> {
	const body = new Blob([JSON.stringify(info)], { type: "application/json" });
	const { error } = await client.storage
		.from(STORAGE_BUCKET)
		.upload(`${folder(userId, vaultId)}/${info.id}.json`, body, {
			upsert: true,
			cacheControl: "0",
			contentType: "application/json",
		});
	if (error) throw error;
}

export async function listDevices(client: SupabaseClient, userId: string, vaultId: string): Promise<DeviceInfo[]> {
	const dir = folder(userId, vaultId);
	const bucket = client.storage.from(STORAGE_BUCKET);
	const { data, error } = await bucket.list(dir, { limit: 100 });
	if (error) throw error;
	const names = (data ?? []).map((o) => o.name).filter((n) => n.endsWith(".json"));
	const found = await Promise.all(
		names.map(async (name) => {
			const { data: blob, error: err } = await bucket.download(`${dir}/${name}`);
			if (err || !blob) return null;
			try {
				return parseDevice(JSON.parse(await blob.text()));
			} catch {
				return null;
			}
		}),
	);
	return found.filter((d): d is DeviceInfo => d !== null);
}

function parseDevice(raw: unknown): DeviceInfo | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || typeof r.format !== "number") return null;
	return {
		id: r.id,
		name: typeof r.name === "string" && r.name ? r.name : "Another device",
		version: typeof r.version === "string" ? r.version : "unknown",
		format: r.format,
		seen: typeof r.seen === "number" ? r.seen : 0,
	};
}
