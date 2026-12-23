import type { RenderedFrame, SubtitleImage, Surface } from './contract.js';
import { canvasPainter } from './canvas-painter.js';
import { frameSize } from './frame.js';
import { gpu, type Painter } from './webgl-painter.js';

export class MaskCompositor {
	private canvas = document.createElement('canvas');
	private painter: Painter;
	private full: Surface['screen'] | undefined;
	private last: readonly SubtitleImage[] = [];

	private recover = (): void => {
		this.canvas.removeEventListener('webglcontextlost', this.recover);
		const replacement = this.canvas.cloneNode(false);

		if (!(replacement instanceof HTMLCanvasElement))
			throw Error('Expected canvas clone');

		const next = canvasPainter(replacement);

		this.painter.dispose();
		this.canvas.replaceWith(replacement);
		this.canvas = replacement;
		this.painter = next;
		this.painter.draw(this.last);
	};

	constructor(parent: HTMLElement, useGpu = true) {
		const gl = useGpu && this.canvas.getContext('webgl2', {
			alpha: true,
			premultipliedAlpha: true,
			antialias: false,
		});

		try {
			this.painter = gl
				? gpu(gl)
				: canvasPainter(this.canvas);

			if (gl) {
				this.canvas.addEventListener('webglcontextlost', this.recover);
			}
		} catch (error) {
			if (!gl)
				throw error;

			this.canvas = document.createElement('canvas');
			this.painter = canvasPainter(this.canvas);
		}

		this.canvas.className = 'nomercy-libass-box';
		this.canvas.style.cssText = 'position:absolute;pointer-events:none';
		parent.appendChild(this.canvas);
	}

	setSurface(surface: Surface): void {
		const { width, height } = frameSize(surface);
		const rect = surface.videoRect;

		this.last = [];
		this.full = { width, height };
		this.canvas.width = width;
		this.canvas.height = height;

		Object.assign(this.canvas.style, {
			left: rect.x + 'px',
			top: rect.y + 'px',
			width: rect.width + 'px',
			height: rect.height + 'px',
		});
	}

	paint(frame: RenderedFrame): void {
		if (frame.kind === 'unchanged') return;

		if (frame.kind === 'held') {
			if (frame.reason === 'surface-too-small' && this.last.length) {
				this.clear();
			}

			return;
		}

		if (frame.kind === 'frame') {
			const size = frame.rasterSize ?? this.full;

			if (size && (this.canvas.width !== size.width || this.canvas.height !== size.height)) {
				this.canvas.width = size.width;
				this.canvas.height = size.height;
			}
		}

		this.last = frame.kind === 'frame'
			? frame.images
			: [];

		this.painter.draw(this.last);
	}

	clear(): void {
		this.last = [];
		this.painter.draw([]);
	}

	dispose(): void {
		this.canvas.removeEventListener('webglcontextlost', this.recover);
		this.last = [];
		this.painter.dispose();
		this.canvas.remove();
	}
}
