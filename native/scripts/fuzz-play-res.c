/*
 * Copyright (c) NoMercy Entertainment
 * SPDX-License-Identifier: Apache-2.0
 */

#include <ass/ass.h>
#include <stdlib.h>
#include <string.h>

/* Three to six significant decimal digits: 100 pixels or more. */
#define USUAL_DIGITS_MIN 3
#define USUAL_DIGITS_MAX 6
#define KEY_LENGTH 9
#define MARK_LENGTH 3

ASS_Track *__real_ass_read_memory(ASS_Library *, char *, size_t, char *);

static int isBlank(char byte)
{
	return byte == ' ' || byte == '\t' || byte == '\v' || byte == '\f';
}

static int isTokenEnd(char byte)
{
	return byte == '\0' || byte == '\r' || byte == '\n' || isBlank(byte);
}

static int isUsualSize(const char *value)
{
	size_t digits = 0;

	value += *value == '+';
	while (*value == '0') {
		value++;
	}
	while (value[digits] >= '0' && value[digits] <= '9') {
		digits++;
	}
	return digits >= USUAL_DIGITS_MIN && digits <= USUAL_DIGITS_MAX;
}

static void guardLine(char *line)
{
	while (*line == ' ' || *line == '\t' || !strncmp(line, "\xef\xbb\xbf", MARK_LENGTH)) {
		line += *line == ' ' || *line == '\t' ? 1 : MARK_LENGTH;
	}
	if (strncmp(line, "PlayResX:", KEY_LENGTH) && strncmp(line, "PlayResY:", KEY_LENGTH)) {
		return;
	}
	line += KEY_LENGTH;
	while (isBlank(*line)) {
		line++;
	}
	if (isUsualSize(line)) {
		return;
	}
	while (!isTokenEnd(*line)) {
		*line++ = '0';
	}
}

/* The players never hand libass a tiny picture size (PlayResGuard.kt, play-res.ts). */
ASS_Track *__wrap_ass_read_memory(ASS_Library *library, char *buffer, size_t size, char *codepage)
{
	char *script = malloc(size + 1);
	ASS_Track *track;

	if (!script) {
		return NULL;
	}
	memcpy(script, buffer, size);
	script[size] = '\0';
	for (size_t i = 0; i < size; i++) {
		if (i == 0 || script[i - 1] == '\r' || script[i - 1] == '\n') {
			guardLine(script + i);
		}
	}
	track = __real_ass_read_memory(library, script, size, codepage);
	free(script);
	return track;
}
