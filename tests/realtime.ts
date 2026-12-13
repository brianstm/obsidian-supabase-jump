type Any = any;
type Listener = { type: string; event: string; cb: (msg: Any) => void };

// In-memory Supabase Realtime: broadcast, presence, and a switch to drop a device's messages.
export class FakeRealtime {
	topics = new Map<string, Set<FakeChannel>>();
	offline = new Set<string>();

	client(owner: string): Any {
		return {
			channel: (topic: string) => new FakeChannel(this, topic, owner),
			removeChannel: async (ch: FakeChannel) => ch.leave(),
		};
	}

	members(topic: string): Set<FakeChannel> {
		let set = this.topics.get(topic);
		if (!set) {
			set = new Set();
			this.topics.set(topic, set);
		}
		return set;
	}

	disconnect(owner: string): void {
		for (const [topic, members] of this.topics) {
			for (const ch of [...members]) {
				if (ch.owner !== owner) continue;
				ch.state = "errored";
				ch.presence = null;
				members.delete(ch);
			}
			this.syncPresence(topic);
		}
	}

	syncPresence(topic: string): void {
		for (const ch of this.members(topic)) ch.emit("presence", "sync", {});
	}
}

export class FakeChannel {
	state = "closed";
	presence: Any = null;
	private listeners: Listener[] = [];

	constructor(
		private hub: FakeRealtime,
		private topic: string,
		readonly owner: string,
	) {}

	on(type: string, filter: { event: string }, cb: (msg: Any) => void): this {
		this.listeners.push({ type, event: filter.event, cb });
		return this;
	}

	emit(type: string, event: string, msg: Any): void {
		for (const l of this.listeners) if (l.type === type && l.event === event) l.cb(msg);
	}

	subscribe(cb: (status: string) => void): this {
		this.hub.members(this.topic).add(this);
		this.state = "joined";
		setTimeout(() => cb("SUBSCRIBED"), 0);
		return this;
	}

	async track(meta: Any): Promise<void> {
		this.presence = meta;
		setTimeout(() => this.hub.syncPresence(this.topic), 5);
	}

	async untrack(): Promise<void> {
		this.presence = null;
		this.hub.syncPresence(this.topic);
	}

	presenceState(): Any {
		const out: Any = {};
		for (const ch of this.hub.members(this.topic)) if (ch.presence) out[ch.presence.key] = [ch.presence];
		return out;
	}

	async send(msg: { event: string; payload: Any }): Promise<void> {
		if (this.hub.offline.has(this.owner)) return;
		const payload = JSON.parse(JSON.stringify(msg.payload));
		for (const ch of this.hub.members(this.topic)) {
			if (ch === this || this.hub.offline.has(ch.owner)) continue;
			setTimeout(() => ch.emit("broadcast", msg.event, { payload }), 1);
		}
	}

	leave(): void {
		this.state = "closed";
		this.presence = null;
		this.hub.members(this.topic).delete(this);
		this.hub.syncPresence(this.topic);
	}
}
