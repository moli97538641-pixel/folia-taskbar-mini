// The song progress uses the audio clock; lyric offsets only affect the lyrics.
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const whole = Math.floor(seconds), minutes = Math.floor(whole / 60), rest = String(whole % 60).padStart(2, '0');
  return minutes >= 60 ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

export function playbackPosition(snapshot, now = Date.now()) {
  let time = Number.isFinite(snapshot.position) ? snapshot.position : 0;
  if (snapshot.state === 'playing' && snapshot.connected && snapshot.capturedAt) {
    // Freeze on a disconnected host instead of running indefinitely.
    time += Math.min(5, Math.max(0, (now - snapshot.capturedAt) / 1000));
  }
  if (Number.isFinite(snapshot.duration) && snapshot.duration > 0) time = Math.min(time, snapshot.duration);
  return Math.max(0, time);
}

export function playbackTime(snapshot, now = Date.now()) {
  return Math.max(0, playbackPosition(snapshot, now) - (Number(snapshot.offsetMs) || 0) / 1000);
}

export function currentLine(lines, time) {
  if (!Array.isArray(lines) || !lines.length) return null;
  let lo = 0;
  let hi = lines.length - 1;
  let index = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].startTime <= time) { index = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (index < 0) return null;
  // Keep the last started line throughout a gap. Selecting by the current
  // time (rather than remembering rendered text) also handles backward seeks.
  return lines[index];
}

export function currentLyric(lines, time) { return currentLine(lines, time)?.text || ''; }

export function normalizeLines(lines) {
  return (Array.isArray(lines) ? lines : []).flatMap(line => {
    if (!line || !Number.isFinite(line.startTime)) return [];
    const text = String(line.fullText || line.text || '').trim();
    if (!text) return [];
    const words = [];
    let cursor = 0, previousStart = -Infinity, valid = true;
    for (const word of Array.isArray(line.words) ? line.words : []) {
      const token = String(word?.text || '').trim();
      if (!token) continue;
      const startOffset = text.indexOf(token, cursor);
      if (startOffset < 0 || !Number.isFinite(word.startTime) || !Number.isFinite(word.endTime)
        || word.endTime <= word.startTime || word.startTime < previousStart) { valid = false; break; }
      const endOffset = startOffset + token.length;
      words.push({ startTime: word.startTime, endTime: word.endTime, startOffset, endOffset });
      cursor = endOffset;
      previousStart = word.startTime;
    }
    // Folia represents ordinary LRC as one "word" covering the whole line.
    // Do not invent individual word times by dividing that interval evenly.
    return [{ startTime: line.startTime, endTime: Number(line.endTime) || 0, text,
      words: valid && words.length > 1 ? words : [] }];
  }).sort((a, b) => a.startTime - b.startTime);
}

export function wordProgress(words, time) {
  if (!Array.isArray(words) || !words.length) return null;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (time < word.startTime) return index === 0 ? { index: 0, fraction: 0 } : { index: index - 1, fraction: 1 };
    if (time < word.endTime) return { index, fraction: Math.max(0, (time - word.startTime) / (word.endTime - word.startTime)) };
  }
  return { index: words.length - 1, fraction: 1 };
}
