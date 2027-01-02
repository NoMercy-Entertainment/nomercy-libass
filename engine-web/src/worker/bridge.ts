import { valid, type Command, type MissingCharacter, type Reply, type WorkerRequest } from './protocol.js';
import type { SelectedFace } from '../contract.js';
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
		private heard?: {
			missing(letters: MissingCharacter[]): void;
			faces(chosen: SelectedFace[]): void;
		},
	) {}

	private crashed(worker: Worker): void {
		if (worker !== this.worker) return;

		this.close();
		this.onCrash?.();
	}

	private receive(worker: Worker, reply: Reply) {
		if (worker !== this.worker) return;

		if (!valid(reply))
			return this.crashed(worker);

		const { id, error } = reply;
		const entry = this.pending.get(id);

		if (!entry) return;

		// All requests on this worker share its failed initialization.
		if (reply.unavailable) {
			const cause = new Error(error);

			return this.close(new RendererError('libass:native/unavailable', cause));
		}

		clearTimeout(entry.timer);
		this.pending.delete(id);

		if (reply.missing) {
			this.heard?.missing(reply.missing);
		}

		if (reply.faces) {
			this.heard?.faces(reply.faces);
		}

		if (error !== undefined) {
			entry.reject(new Error(error));
		} else {
			entry.resolve(reply);
		}
	}

	private start() {
		const worker = new Worker(this.assets.renderer);

		worker.onerror = worker.onmessageerror = () => this.crashed(worker);
		worker.onmessage = (event: MessageEvent<Reply>) => this.receive(worker, event.data);

		return worker;
	}

	private post(worker: Worker, id: number, command: Command, first: boolean) {
		const recycle = command.kind === 'prepare' && command.canvas?.recycle;
		const message: WorkerRequest = { id, command };

		if (first) {
			message.files = this.assets.files;
		}

		worker.postMessage(message, recycle
			? [recycle]
			: []);
	}

	send(command: Command): Promise<Reply> {
		const first = !this.worker;

		try {
			this.worker ??= this.start();
		} catch (error) {
			return Promise.reject(new RendererError('libass:native/unavailable', error));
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
				this.post(worker, id, command, first);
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

	close(error = new RendererError('libass:engine/crashed')): void {
		this.worker?.terminate();
		this.worker = undefined;

		for (const task of this.pending.values()) {
			clearTimeout(task.timer);
			task.reject(error);
		}

		this.pending.clear();
	}
}
