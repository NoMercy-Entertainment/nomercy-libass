/*
 * Copyright (c) NoMercy Entertainment
 * SPDX-License-Identifier: Apache-2.0
 */

#include <ass/ass.h>

void __real_ass_set_fonts(ASS_Renderer *, const char *, const char *, int, const char *, int);

/* fuzz.c names no font file and our build has no system provider: without this no glyph is drawn. */
void __wrap_ass_set_fonts(ASS_Renderer *renderer, const char *font, const char *family,
                          int provider, const char *config, int update)
{
    (void) font;
    (void) provider;
    __real_ass_set_fonts(renderer, FUZZ_FONT, family, ASS_FONTPROVIDER_NONE, config, update);
}
