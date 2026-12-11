/**
 * Runs one asynchronous job per key with a limit on parallel jobs.
 *
 * Coalescing: a key that is requested again while it waits is not added twice.
 * A key that is requested again while its job runs gets exactly one more run after that job.
 */
export class KeyedQueue {
	private waiting: string[] = [];
	private waitingSet = new Set<string>();
	private running = new Set<string>();
	private rerun = new Set<string>();
	private idleWaiters: Array<() => void> = [];
	private stopped = false;

	constructor(
		private readonly job: (key: string) => Promise<void>,
		private readonly concurrency = 4,
		private readonly onError: (key: string, error: unknown) => void = () => {},
	) {}

	enqueue(key: string): void {
		if (this.stopped) return;
		if (this.running.has(key)) {
			this.rerun.add(key);
			return;
		}
		if (this.waitingSet.has(key)) return;
		this.waitingSet.add(key);
		this.waiting.push(key);
		this.pump();
	}

	/** Moves pending work from one key to a new key. Used when a file gets a new path. */
	rename(from: string, to: string): void {
		if (this.waitingSet.delete(from)) {
			this.waiting = this.waiting.filter((key) => key !== from);
			this.enqueue(to);
		}
		if (this.rerun.delete(from)) this.enqueue(to);
	}

	get activeCount(): number {
		return this.running.size;
	}

	get idle(): boolean {
		return this.running.size === 0 && this.waiting.length === 0;
	}

	/** Resolves when no job runs and no key waits. */
	whenIdle(): Promise<void> {
		if (this.idle) return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	stop(): void {
		this.stopped = true;
		this.waiting = [];
		this.waitingSet.clear();
		this.rerun.clear();
		this.settle();
	}

	private pump(): void {
		while (this.running.size < this.concurrency && this.waiting.length > 0) {
			const key = this.waiting.shift() as string;
			this.waitingSet.delete(key);
			this.running.add(key);
			void this.run(key);
		}
	}

	private async run(key: string): Promise<void> {
		try {
			await this.job(key);
		} catch (error) {
			this.onError(key, error);
		}
		this.running.delete(key);
		if (this.rerun.delete(key) && !this.stopped) {
			this.waitingSet.add(key);
			this.waiting.push(key);
		}
		this.pump();
		this.settle();
	}

	private settle(): void {
		if (!this.idle) return;
		const waiters = this.idleWaiters;
		this.idleWaiters = [];
		for (const resolve of waiters) resolve();
	}
}
