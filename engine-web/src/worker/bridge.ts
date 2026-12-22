import { valid, type Command, type Reply, type WorkerRequest } from './protocol.js';
import type { workerFiles } from '../worker-files.js';
import { RendererError } from '../options.js';

type Pending = {
	timer: ReturnType<typeof setTimeout>;
	resolve: (value: Reply) => void;
	reject: (error: Error) => void;
};

export class Bridge {
	private readonly pending = new Map<number, Pending>();
	private worker: Worker | undefined;
	private serial = 0;

	constructor(
		private assets: ReturnType<typeof workerFiles>,
		private timeoutMs = 10000,
		private onCrash?: () => void,
	) {}

	private crashed(worker: Worker): void {
		if (worker !== this.worker) return;

		this.close();
		this.onCrash?.();
	}

	send(command: Command): Promise<Reply> {
		const first = !this.worker;

		if (!this.worker) {
			const worker = new Worker(this.assets.renderer);

			worker.onerror = worker.onmessageerror = () => this.crashed(worker);

			worker.onmessage = (event: MessageEvent<Reply>) => {
				if (worker !== this.worker) return;

				if (!valid(event.data))
					return this.crashed(worker);

				const { id, error } = event.data;
				const entry = this.pending.get(id);

				if (!entry) return;

				clearTimeout(entry.timer);
				this.pending.delete(id);

				if (error) {
					entry?.reject(new Error(error));
				} else {
					entry?.resolve(event.data);
				}
			};

			this.worker = worker;
		}

		const worker = this.worker;
		const id = ++this.serial;

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.crashed(worker), this.timeoutMs);

			this.pending.set(id, {
				timer,
				resolve,
				reject,
			});

			try {
				const recycle = command.kind === 'prepare' && command.canvas?.recycle;

				const message: WorkerRequest = { id, command };

				if (first) {
					message.files = this.assets.files;
				}

				worker.postMessage(message, recycle
					? [recycle]
					: []);
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);

				if (first) {
					this.crashed(worker);
				}
			}
		});
	}

	close(): void {
		this.worker?.terminate();
		this.worker = undefined;

		for (const task of this.pending.values()) {
			clearTimeout(task.timer);
			task.reject(new RendererError('libass:engine/crashed'));
		}

		this.pending.clear();
	}
}
