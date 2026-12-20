// The generated clip starts at 5 s and plays for 1.2 s before the
// paused seek to 20 s. Every later target is at least 8 s. Only remove
// the leading warm-up, never an old picture that resurfaces mid-seek.
export function screenCoverage(paints, rows, times) {
  const submitted = [], visible = [], invalid = [];
  for (const [index, { picture, request }] of paints.entries()) {
    if (submitted.at(-1)?.picture !== picture || submitted.at(-1)?.request !== request)
      submitted.push({ index, picture, request });
  }
  let longestSampleMs = 0;
  let clockValid = times === undefined || times.length === rows.length;
  for (const [index, row] of rows.entries()) {
    const picture = Number(row[2]);
    if (Number(row[0]) !== index || !Number.isSafeInteger(picture) || picture <= 0 ||
        row[2] !== row[3] || row[4] !== '0') invalid.push(index);
    if (times) {
      const t = times[index];
      if (!Number.isFinite(t) || t < 0 || (index && t <= times[index - 1])) clockValid = false;
      else if (index) longestSampleMs = Math.max(longestSampleMs, t - times[index - 1]);
    }
    if (!visible.length && picture >= 4 * 24 && picture < 7 * 24) continue;
    if (visible.at(-1)?.picture !== picture) visible.push({ index, picture });
  }

  // A set of picture numbers loses repeated visits to the same target.
  // Align transitions in order. One screen observation can confirm at
  // most one visit. A perfect result requires identical sequences.
  const expected = submitted.length, observed = visible.length;
  const counts = [new Uint32Array(observed + 1)];
  for (const [i, paint] of submitted.entries()) {
    const next = new Uint32Array(observed + 1);
    for (let j = 0; j < observed; j++) {
      next[j + 1] = paint.picture === visible[j].picture
        ? 1 + counts[i][j] : Math.max(next[j], counts[i][j + 1]);
    }
    counts.push(next);
  }
  const missed = [], unexpected = [], late = [];
  let i = expected, j = observed;
  while (i || j) {
    if (i && j && submitted[i - 1].picture === visible[j - 1].picture) {
      i--;
      j--;
    } else if (i && (!j || counts[i - 1][j] >= counts[i][j - 1])) missed.push(submitted[--i]);
    else unexpected.push(visible[--j]);
  }
  const complete = expected > 0 && !missed.length && !unexpected.length && !invalid.length;
  // Attribute intervals to requests only for a complete match. The
  // first preview is intentionally paused until playback is resumed.
  if (complete && times && clockValid) {
    for (let k = 1; k < observed; k++) {
      if (k === 1 && submitted[k].request === 0) continue;
      if (submitted[k].request !== submitted[k - 1].request) continue;
      const gapMs = times[visible[k].index] - times[visible[k - 1].index];
      if (gapMs > 60) late.push({ ...submitted[k], gapMs });
    }
  }
  return { expected, observed, matched: counts[expected][observed], missed: missed.reverse(),
    unexpected: unexpected.reverse(), invalid, complete,
    ...(times && { clockValid, longestSampleMs, late: complete && clockValid ? late : null }),
    passed: complete && clockValid && longestSampleMs <= 60 && !late.length };
}
