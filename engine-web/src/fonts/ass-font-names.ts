// -----------------------------------------------------------------------------
//  Copyright (c) NoMercy Entertainment
//
//  Licensed under the Apache License, Version 2.0. See LICENSE for details.
//
//  SPDX-License-Identifier: Apache-2.0
// -----------------------------------------------------------------------------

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

// Arial is libass's own fallback, so fetching it can only return what would be used anyway.
function keep(candidate: string | undefined): string | null {
  const name = candidate?.trim() ?? '';

  return name.length === 0 || name === 'Arial'
    ? null
    : name;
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

/** The font names an ASS file asks for: each style's Fontname and every inline `\fn` override. */
export function assFontNames(content: string): string[] {
  const fonts = new Set<string>();
  let section: Section = 'other';

  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trim();
    const heading = sectionOf(line);

    if (heading) {
      section = heading;
      continue;
    }

    for (const name of fontsIn(line, section)) {
      fonts.add(name);
    }
  }

  return [...fonts];
}
