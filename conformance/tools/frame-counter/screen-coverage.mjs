// The generated clip starts at 5 s and plays for 1.2 s before the
// paused seek to 20 s. Every later target is at least 8 s. Only remove
// the leading warm-up, never an old picture that resurfaces mid-seek.
export function screenCoverage(paints, rows, times, probe) {
  const submitted = [], visible = [], invalid = [];
  for (const [index, { picture, request }] of paints.entries()) {
    if (submitted.at(-1)?.picture !== picture || submitted.at(-1)?.request !== request)
      submitted.push({ index, picture, request });
  }
  let longestSampleMs = 0;
  let clockValid = times === undefined || times.length === rows.length;
  if (probe && (!times || probe.starts.length !== rows.length || probe.codes.length !== rows.length))
    clockValid = false;
  for (const [index, row] of rows.entries()) {
    const picture = Number(row[2]);
    if (Number(row[0]) !== index || !Number.isSafeInteger(picture) || picture <= 0 ||
        row[2] !== row[3] || row[4] !== '0') invalid.push(index);
    if (times) {
      const t = times[index];
      if (probe) {
        const start = probe.starts[index];
        if (!Number.isFinite(start) || start < (times[index - 1] ?? 0) || start > t) clockValid = false;
      }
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
  // Report a full timing verdict only for a complete match. The
  // first preview is intentionally paused until playback is resumed.
  if (complete && times && clockValid) {
    for (let k = 1; k < observed; k++) {
      if (k === 1 && submitted[k].request === 0) continue;
      if (submitted[k].request !== submitted[k - 1].request) continue;
      checkInterval(late, submitted[k], visible, k, times, probe);
    }
  }
  // A dropped screenshot can otherwise hide every other slow change.
  // Keep the run failed. Only diagnose intervals fixed in every possible
  // placement of the recorded sequence, with no extra or invalid frames.
  const partial = times && clockValid && missed.length && !unexpected.length && !invalid.length
    ? partialIntervals(submitted, visible, times, probe) : undefined;
  return { expected, observed, matched: counts[expected][observed], missed: missed.reverse(),
    unexpected: unexpected.reverse(), invalid, complete,
    ...(times && { clockValid, longestSampleMs, late: complete && clockValid ? late : null }),
    ...(partial && { partial }),
    passed: complete && clockValid && longestSampleMs <= 60 && !late.length };
}

function checkInterval(late, paint, visible, index, times, probe) {
  const from = visible[index - 1].index, to = visible[index].index;
  const gapMs = times[to] - times[from];
  if (gapMs <= 60) return;
  // Bound the span of *observations* of the old picture conservatively:
  // first read completed to last read started. Keep the original verdict
  // even if the sampling uncertainty straddles the threshold.
  late.push({ ...paint, gapMs, ...(probe && {
    from, to, observedSpanMs: Math.max(0, probe.starts[to - 1] - times[from]),
    refreshSteps: probe.codes[to] - probe.codes[from],
  }) });
}

function partialIntervals(submitted, visible, times, probe) {
  // The caller established that visible is a subsequence of submitted.
  // Earliest and latest greedy matches bound every valid placement.
  const earliest = [];
  let i = 0;
  for (const sample of visible) {
    while (submitted[i].picture !== sample.picture) i++;
    earliest.push(i++);
  }
  i = submitted.length - 1;
  for (let j = visible.length - 1; j >= 0; j--) {
    while (submitted[i].picture !== visible[j].picture) i--;
    if (earliest[j] !== i) earliest[j] = -1;
    i--;
  }
  const late = [];
  let measured = 0;
  for (let j = 1; j < visible.length; j++) {
    const k = earliest[j];
    if (k <= 0 || earliest[j - 1] !== k - 1 ||
        (k === 1 && submitted[k].request === 0) || submitted[k].request !== submitted[k - 1].request) continue;
    measured++;
    checkInterval(late, submitted[k], visible, j, times, probe);
  }
  return { measured, late };
}

// Independent video-only comparison for the short 1080p seek sequence.
// One visit lasts less than two seconds. Different targets are at least
// four seconds apart. The second visit to 20 s rewinds the first one.
// Do not use these inferred visits to certify any subtitle or canvas paint.
export function windowCadence(targets, rows, times, probe) {
  const first = [], late = [], skipped = [], visible = [];
  let valid = targets.length > 0 && rows.length === times.length &&
    rows.length === probe.starts.length && rows.length === probe.codes.length;
  let intervals = 0, exact = 0, changes = 0, longestSampleMs = 0;
  for (const [index, row] of rows.entries()) {
    const picture = Number(row[2]), start = probe.starts[index], end = times[index];
    if (Number(row[0]) !== index || !Number.isSafeInteger(picture) || picture <= 0 ||
        !Number.isFinite(start) || !Number.isFinite(end) || start < (times[index - 1] ?? 0) ||
        start > end || (index && end <= times[index - 1])) valid = false;
    if (index) longestSampleMs = Math.max(longestSampleMs, end - times[index - 1]);
    if (!first.length && picture >= 4 * 24 && picture < 7 * 24) continue;
    const previous = visible.at(-1)?.picture;
    if (previous === picture) continue;
    visible.push({ picture, index });
    if (previous === undefined || picture < previous || picture - previous > 48) {
      if (first.length && !changes) valid = false;
      const expected = Math.floor(targets[first.length] * 24000 / 1001);
      if (picture === expected) exact++;
      else if (picture !== expected + 1) valid = false;
      first.push(picture);
      changes = 0;
      continue;
    }
    const request = first.length - 1;
    if (picture !== previous + 1) skipped.push({ request, from: previous, to: picture });
    // The first preview is intentionally paused before resuming.
    if (!request && visible.length === 2) continue;
    checkInterval(late, { request, picture }, visible, visible.length - 1, times, probe);
    intervals++;
    changes++;
  }
  return { valid: valid && first.length === targets.length && changes > 0,
    first, exact, intervals, late, skipped, longestSampleMs };
}
