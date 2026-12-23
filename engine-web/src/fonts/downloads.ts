import { ENGINE_DEFAULTS } from '../options.js';

interface ClientResources {
	hardwareConcurrency?: number;
	deviceMemory?: number;
	connection?: { effectiveType?: string; saveData?: boolean };
}

export function downloadLimit(client?: ClientResources): number {
	const network = client?.connection;

	if (network?.saveData || network?.effectiveType?.endsWith('2g'))
		return 1;

	const cores = client?.hardwareConcurrency || ENGINE_DEFAULTS.maxConcurrentDownloads;
	const memory = client?.deviceMemory;
	const ceiling = network?.effectiveType === '3g'
		? 3
		: 12;

	const available = Math.min(cores, memory
		? memory * 2
		: ceiling, ceiling);

	return Math.max(1, Math.floor(available));
}
