// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

import type { FontOrder } from './font-order.js';

// A port of the KMP AssFontNames (video-player/subtitles/AssFontNames.kt), so both players pick the same fonts.

const FONT_OVERRIDE = /\\fn([^\\}]+)/gu;
const STYLE_PREFIX = 'style:';

type Section = 'styles' | 'events' | 'other';

function sectionOf(line: string): Section | null {
	const lower = line.toLowerCase();

	if (lower === '[v4+ styles]' || lower === '[v4 styles]')
		return 'styles';

	if (lower === '[events]')
		return 'events';

	if (line.startsWith('[') && line.endsWith(']'))
		return 'other';

	return null;
}

// A leading @ asks libass for vertical text in that same font.
function keep(candidate: string | undefined): string | null {
	return candidate?.trim().replace(/^@/u, '') || null;
}

function fontsIn(line: string, section: Section): string[] {
	const lower = line.toLowerCase();

	if (section === 'styles' && lower.startsWith(STYLE_PREFIX)) {
		const name = keep(line.slice(STYLE_PREFIX.length).split(',')[1]);

		return name
			? [name]
			: [];
	}

	if (section === 'events' && (lower.startsWith('dialogue:') || lower.startsWith('comment:'))) {
		return [...line.matchAll(FONT_OVERRIDE)]
			.map((match) => keep(match[1]))
			.filter((name): name is string => name !== null);
	}

	return [];
}

function reader(order?: FontOrder) {
	const fonts = new Set<string>();
	let section: Section = 'other';
	let events = false;

	function read(line: string) {
		const heading = sectionOf(line);

		if (heading) {
			section = heading;
			events ||= heading === 'events';

			return;
		}

		if (order && section === 'events') {
			if (/^format:/iu.test(line)) {
				order.format(line);
			} else if (/^dialogue:/iu.test(line)) {
				order.dialogue(line);
			}

			return;
		}

		for (const name of fontsIn(line, section)) {
			order?.styleFont(line, name);
			fonts.add(name);
		}
	}

	// A styles-only inspection has no event section to narrow the selection.
	const names = () =>
		order && (events || order.purpose === 'play')
			? order.names()
			: [...fonts];

	return { read, names };
}

/** The font names requested in styles and inline overrides. */
export function assFontNames(content: string): string[] {
	const { read, names } = reader();

	for (const line of content.split(/\r\n?|\n/u)) {
		read(line.trim());
	}

	return names();
}

// Yield between batches without the delay browsers impose on nested timers.
// Only the current track owns these ports, including during cancellation.
export async function collectFonts(content: string, order: FontOrder, signal: AbortSignal) {
	const { read, names } = reader(order);
	let lines = 0;
	let channel: MessageChannel | undefined;

	try {
		for (const [line] of content.matchAll(/[^\r\n]+/gu)) {
			if (++lines % 512 === 0) {
				channel ??= new MessageChannel();
				await yieldToRenderer(channel, signal);

				if (signal.aborted) break;
			}

			read(line.trim());
		}

		return names();
	} finally {
		channel?.port1.close();
		channel?.port2.close();
	}
}

function yieldToRenderer(channel: MessageChannel, signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		const resume = () => {
			channel.port1.onmessage = null;
			signal.removeEventListener('abort', resume);
			resolve();
		};

		signal.addEventListener('abort', resume, { once: true });
		channel.port1.onmessage = resume;
		channel.port2.postMessage(null);
	});
}
