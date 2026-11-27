import { playbackPosition, playbackTime, currentLine, wordProgress, formatTime } from './timeline.mjs';
import { sanitizeAppearance, lyricFontStack } from './appearance.mjs';

const bridge = window.taskbarMini;
const lyrics = document.getElementById('lyrics');
const lyricText = document.getElementById('lyricText');
const lyricPanel = lyrics.closest('.lyric-panel');
const progressRow = lyricPanel.querySelector('.progress-row');
const progress = document.getElementById('progress');
const progressFill = document.getElementById('progressFill');
const playbackTimeLabel = document.getElementById('playbackTime');
const cover = document.getElementById('cover');
const coverBox = document.getElementById('coverBox');
const foliaIcon = document.getElementById('foliaIcon');
const toggle = document.getElementById('toggle');
const songInfo = document.getElementById('songInfo');
const songArtist = document.getElementById('songArtist');
const songArtistText = document.getElementById('songArtistText');
const playerGroup = document.getElementById('playerGroup');
const controls = document.getElementById('controls');
const songTitle = document.getElementById('songTitle');
const songTitleText = document.getElementById('songTitleText');
const buttons = [...document.querySelectorAll('button[data-action]')];
let snapshot = { connected: false, songKey: '', state: 'stopped', lines: [] };
let coverUrl = null;
let timer = null;
let activeLine = null;
let wordBoxes = [];
let textWidth = 0;
let lyricWidth = 0;
let disposed = false;
let localDrag = null;
let nativePreview = null;
let appearanceKey = '';
let requestedFontSize = 14;
let currentAppearance = sanitizeAppearance();
let titleKey = '';
let titleTravel = -1;
let geometryKey = '';
const isWaiting = (value = snapshot) => Boolean(value.sleepLocked || !value.connected || !value.songKey);

function updateTitleOverflow() {
  const travel = songInfo.hidden ? 0 : Math.max(0, songTitleText.getBoundingClientRect().width - songTitle.clientWidth);
  if (Math.abs(travel - titleTravel) < .1) return;
  titleTravel = travel;
  songTitle.dataset.overflow = String(travel > .5);
  songTitle.style.setProperty('--title-travel', `${-travel}px`);
  songTitle.style.setProperty('--title-duration', `${Math.max(5, travel / 18 / .64)}s`);
}

function moveWithinViewport(element, offset) {
  element.style.transform = '';
  const rect = element.getBoundingClientRect();
  const height = document.documentElement.clientHeight;
  // Keep native button hit boxes inside the frame even with extreme offsets.
  const actual = Math.max(-rect.top, Math.min(height - rect.bottom, offset));
  element.style.transform = `translateY(${actual}px)`;
}

function layoutControls() {
  const height = document.documentElement.clientHeight;
  const visible = !isWaiting() && currentAppearance.showTitle && height >= 24 && document.documentElement.clientWidth >= 320;
  songInfo.hidden = !visible;
  const artistVisible = currentAppearance.showArtist && height >= 32 && Boolean(songArtist.textContent);
  songArtist.hidden = !artistVisible;
  const artistSize = 10;
  const artistHeight = 12;
  const available = height - 4 - (artistVisible ? artistHeight + 1 : 0);
  const size = Math.max(8, Math.min(currentAppearance.titleFontSize, Math.floor(available / 1.25)));
  controls.inert = isWaiting();
  const controlWidth = controls.getBoundingClientRect().width;
  songInfo.style.setProperty('--title-font-size', `${size}px`);
  songInfo.style.setProperty('--title-line-height', `${Math.ceil(size * 1.25)}px`);
  songInfo.style.setProperty('--artist-font-size', `${artistSize}px`);
  songInfo.style.setProperty('--artist-line-height', `${artistHeight}px`);
  if (currentAppearance.titleColor) songInfo.style.setProperty('--title-color', currentAppearance.titleColor);
  else songInfo.style.removeProperty('--title-color');
  if (visible) {
    const natural = Math.ceil(Math.max(songTitleText.getBoundingClientRect().width,
      artistVisible ? songArtistText.getBoundingClientRect().width : 0));
    const groupGap = parseFloat(getComputedStyle(playerGroup).columnGap) || 0;
    const barGap = parseFloat(getComputedStyle(playerGroup.parentElement).columnGap) || 0;
    const fixed = coverBox.getBoundingClientRect().width + groupGap * 2
      + controlWidth + barGap * 2 + 5;
    // Leave room for lyrics and time even when a long title meets a narrow taskbar.
    const cap = Math.max(0, Math.min(currentAppearance.infoWidth, document.documentElement.clientWidth - fixed - 110));
    const infoTarget = Math.max(0, Math.min(cap, natural));
    songInfo.style.setProperty('--info-cap', `${cap}px`);
    songInfo.style.setProperty('--info-width', `${infoTarget}px`);
    moveWithinViewport(songInfo, currentAppearance.titleVerticalOffset);
  } else {
    songInfo.style.setProperty('--info-width', '0px');
  }
  moveWithinViewport(controls, currentAppearance.controlsVerticalOffset);
  updateTitleOverflow();
}

function renderSongTitle() {
  const name = !isWaiting() && snapshot.connected && snapshot.songKey && typeof snapshot.title === 'string' ? snapshot.title : '';
  const artist = !isWaiting() && snapshot.connected && snapshot.songKey && typeof snapshot.artist === 'string' ? snapshot.artist : '';
  const key = JSON.stringify([snapshot.connected ? snapshot.songKey : '', name, artist]);
  if (key === titleKey) return;
  titleKey = key;
  songTitleText.textContent = name;
  songArtistText.textContent = artist;
  songArtist.title = artist;
  songTitle.title = name;
  songTitle.setAttribute('aria-label', name);
  // Reset a long title's animation on track changes, including same-length titles.
  songTitle.dataset.overflow = 'false';
  void songTitleText.offsetWidth;
  titleTravel = -1;
  layoutControls();
}
const WAITING_TEXT = '夕暮，似春风醉晚霞，不经意间盈笑回眸。';
const canSeek = () => !isWaiting() && snapshot.connected && Boolean(snapshot.songKey) && Number.isFinite(snapshot.duration) && snapshot.duration > 0;
const previewPosition = () => localDrag?.position ?? nativePreview?.position ?? null;

function fitLyricFont() {
  // Keep the font's natural ascent/descent instead of clipping it to 18/20px.
  // Only shrink if the chosen font cannot fit above the separate progress row.
  const gap = parseFloat(getComputedStyle(lyricPanel).rowGap) || 0;
  const available = document.documentElement.clientHeight - (progressRow.hidden ? 0 : progressRow.getBoundingClientRect().height + gap);
  let size = requestedFontSize;
  lyrics.style.fontSize = `${size}px`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const height = lyrics.getBoundingClientRect().height;
    const heightRatio = height > 0 && available > 0 ? available / height : 1;
    // The waiting phrase uses the selected lyric font, shrinking only when needed.
    const widthRatio = lyricPanel.dataset.waiting === 'true' && lyricText.scrollWidth > 0
      ? lyrics.clientWidth / lyricText.scrollWidth : 1;
    const fit = Math.min(heightRatio, widthRatio);
    if (fit >= 1 || size <= 8) break;
    size = Math.max(8, Math.min(size - 1, Math.floor(size * fit)));
    lyrics.style.fontSize = `${size}px`;
  }
}

function measureWords() {
  fitLyricFont();
  wordBoxes = [];
  textWidth = lyricText.getBoundingClientRect().width;
  lyricWidth = lyrics.clientWidth;
  if (!activeLine?.words?.length || !lyricText.firstChild) return;
  const range = document.createRange();
  const left = lyricText.getBoundingClientRect().left;
  // Measure the actual glyph positions, including spaces and proportional
  // Latin fonts. Character counts do not describe their visual widths.
  wordBoxes = activeLine.words.map(word => {
    range.setStart(lyricText.firstChild, word.startOffset);
    range.setEnd(lyricText.firstChild, word.endOffset);
    const box = range.getBoundingClientRect();
    return { left: box.left - left, width: box.width };
  });
}

function renderTimeline() {
  clearTimeout(timer);
  if (disposed) return;
  const now = Date.now();
  const preview = previewPosition();
  const displayState = preview === null ? snapshot : { ...snapshot, position: preview, state: 'paused' };
  const time = playbackTime(displayState, now);
  const waiting = isWaiting();
  const available = canSeek();
  const visibilityChanged = progressRow.hidden === available || lyricPanel.dataset.waiting !== String(waiting);
  // Hide the entire row, not just the track, before measuring the lyric.
  progressRow.hidden = !available;
  lyricPanel.dataset.waiting = String(waiting);
  const line = waiting ? null : currentLine(snapshot.lines, time);
  let text;
  let placeholder = true;
  if (waiting) text = WAITING_TEXT;
  else if (!snapshot.lines?.length) text = '暂无歌词';
  else {
    text = line?.text || '';
    if (text) placeholder = false;
  }
  const lineChanged = activeLine !== line || lyricText.textContent !== text;
  if (lineChanged) {
    activeLine = line;
    lyricText.textContent = text;
    lyrics.title = text;
    lyrics.setAttribute('aria-label', text);
    lyrics.dataset.timing = line?.words?.length ? 'word' : 'line';
    lyricText.style.transform = '';
  }
  if (lineChanged || visibilityChanged) measureWords();
  lyrics.dataset.placeholder = String(placeholder);
  const word = wordProgress(line?.words, time);
  if (word && wordBoxes[word.index]) {
    const box = wordBoxes[word.index];
    const finished = word.index === wordBoxes.length - 1 && word.fraction === 1;
    const fill = finished ? textWidth : box.left + box.width * word.fraction;
    lyricText.style.setProperty('--sung-width', `${Math.max(0, Math.min(textWidth, fill)).toFixed(2)}px`);
    // A long line follows the currently sung word rather than hiding it behind
    // a permanent ellipsis. Seeking backwards also moves the text backwards.
    const shift = Math.min(Math.max(0, textWidth - lyricWidth), Math.max(0, fill - lyricWidth * .55));
    lyricText.style.transform = `translateX(${-shift.toFixed(2)}px)`;
  }
  const position = playbackPosition(displayState, now);
  const ratio = available ? Math.min(1, position / snapshot.duration) : 0;
  const availabilityChanged = progress.dataset.available !== String(available);
  progress.dataset.available = String(available);
  progress.setAttribute('aria-hidden', String(!available));
  progress.setAttribute('aria-disabled', String(!available));
  progress.tabIndex = available ? 0 : -1;
  progress.setAttribute('aria-valuemax', available ? String(snapshot.duration) : '0');
  progress.setAttribute('aria-valuenow', position.toFixed(1));
  const label = `${formatTime(position)} / ${formatTime(available ? snapshot.duration : NaN)}`;
  playbackTimeLabel.textContent = label;
  progress.setAttribute('aria-valuetext', label);
  progress.classList.toggle('is-dragging', preview !== null);
  progress.style.setProperty('--progress-pct', `${(ratio * 100).toFixed(4)}%`);
  progressFill.style.transform = `scaleX(${ratio.toFixed(6)})`;
  if (availabilityChanged || visibilityChanged) reportGeometry();
  // This renderer is intentionally hidden even while its pixels are on the
  // taskbar, so document.hidden must not stop its lyric clock.
  if (!waiting && snapshot.connected && snapshot.state === 'playing') timer = setTimeout(renderTimeline, 33);
}

function render(next) {
  const previousLocked = isWaiting();
  snapshot = { ...snapshot, ...next };
  const locked = isWaiting();
  coverBox.dataset.wake = String(locked);
  coverBox.dataset.waking = String(Boolean(snapshot.waking));
  coverBox.dataset.open = String(!locked && snapshot.coverCanOpen === true);
  if (locked !== previousLocked) layoutControls();
  if (snapshot.foliaIcon && foliaIcon.getAttribute('src') !== snapshot.foliaIcon) foliaIcon.src = snapshot.foliaIcon;
  const iconReady = Boolean(snapshot.foliaIcon && foliaIcon.complete && foliaIcon.naturalWidth > 0);
  foliaIcon.hidden = !locked || !iconReady;
  coverBox.dataset.hasIcon = String(iconReady);
  if (!canSeek() || (localDrag && localDrag.songKey !== snapshot.songKey)) endLocalDrag(false);
  if (!canSeek() || nativePreview?.songKey !== snapshot.songKey) nativePreview = null;
  document.documentElement.dataset.theme = snapshot.dark === false ? 'light' : 'dark';
  const appearance = sanitizeAppearance(snapshot.appearance);
  const nextAppearanceKey = JSON.stringify(appearance);
  if (nextAppearanceKey !== appearanceKey) {
    appearanceKey = nextAppearanceKey;
    currentAppearance = appearance;
    layoutControls();
    lyrics.style.fontFamily = lyricFontStack(appearance.fontFamily);
    lyrics.style.fontWeight = appearance.bold ? '700' : '400';
    requestedFontSize = appearance.fontSize;
    // Move the whole clipped lyric viewport, not the horizontally scrolling text.
    // A transform preserves layout and the progress/button hit-test geometry.
    lyrics.style.setProperty('--lyric-offset', `${appearance.verticalOffset}px`);
    lyrics.style.letterSpacing = `${appearance.letterSpacing}px`;
    for (const [key, value] of [['--lyric-color', appearance.color], ['--lyric-accent', appearance.highlightColor]]) {
      if (value) lyricPanel.style.setProperty(key, value);
      else lyricPanel.style.removeProperty(key);
    }
    measureWords();
    reportGeometry();
  }
  renderSongTitle();
  reportGeometry();
  const playing = !locked && snapshot.state === 'playing' && snapshot.connected;
  toggle.dataset.playing = String(playing);
  toggle.title = playing ? '暂停' : '播放';
  toggle.setAttribute('aria-label', toggle.title);
  buttons.forEach((button) => { button.disabled = locked; });
  coverBox.title = locked ? (snapshot.waking ? '正在后台唤醒 Folia' : '单击后台唤醒 Folia') : [snapshot.title, snapshot.artist, snapshot.coverCanOpen ? '双击打开 Folia' : ''].filter(Boolean).join(' · ');
  if (snapshot.coverUrl !== coverUrl) {
    coverUrl = snapshot.coverUrl || null;
    cover.hidden = true;
    if (coverUrl) cover.src = coverUrl;
    else cover.removeAttribute('src');
  }
  renderTimeline();
  reportGeometry();
}
foliaIcon.addEventListener('error', () => { foliaIcon.hidden = true; coverBox.dataset.hasIcon = 'false'; });
foliaIcon.addEventListener('load', () => { foliaIcon.hidden = !isWaiting(); coverBox.dataset.hasIcon = 'true'; });
cover.addEventListener('load', () => { cover.hidden = !coverUrl; });
cover.addEventListener('error', () => { cover.hidden = true; });
buttons.forEach((button) => button.addEventListener('click', () => bridge?.control(button.dataset.action)));
coverBox.addEventListener('click', () => { if (isWaiting() && !snapshot.waking) bridge?.control('wake'); });
function pointerPosition(clientX) {
  const rect = progress.getBoundingClientRect();
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * snapshot.duration;
}
function commitSeek(position, songKey = snapshot.songKey) {
  if (!canSeek() || songKey !== snapshot.songKey || !Number.isFinite(position)) return;
  position = Math.max(0, Math.min(snapshot.duration, position));
  snapshot = { ...snapshot, position, capturedAt: Date.now() };
  bridge?.seek?.(position, songKey);
  renderTimeline();
}
function endLocalDrag(commit) {
  if (!localDrag) return;
  const finished = localDrag;
  localDrag = null;
  if (progress.hasPointerCapture(finished.pointerId)) progress.releasePointerCapture(finished.pointerId);
  if (commit) commitSeek(finished.position, finished.songKey);
  else renderTimeline();
}
progress.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !canSeek()) return;
  event.preventDefault();
  localDrag = { pointerId: event.pointerId, songKey: snapshot.songKey, position: pointerPosition(event.clientX) };
  progress.setPointerCapture(event.pointerId);
  renderTimeline();
});
progress.addEventListener('pointermove', event => {
  if (localDrag?.pointerId !== event.pointerId) return;
  localDrag.position = pointerPosition(event.clientX);
  renderTimeline();
});
progress.addEventListener('pointerup', event => {
  if (localDrag?.pointerId !== event.pointerId) return;
  localDrag.position = pointerPosition(event.clientX);
  endLocalDrag(true);
});
for (const type of ['pointercancel', 'lostpointercapture']) progress.addEventListener(type, () => endLocalDrag(false));
progress.addEventListener('keydown', event => {
  if (event.key === 'Escape') { endLocalDrag(false); return; }
  if (!canSeek()) return;
  const current = playbackPosition(snapshot);
  const positions = { ArrowLeft: current - 5, ArrowDown: current - 5, ArrowRight: current + 5, ArrowUp: current + 5,
    Home: 0, End: snapshot.duration, PageUp: current + snapshot.duration / 10, PageDown: current - snapshot.duration / 10 };
  if (event.key in positions) { event.preventDefault(); commitSeek(positions[event.key]); }
});
document.addEventListener('visibilitychange', renderTimeline);
document.addEventListener('contextmenu', (event) => event.preventDefault());
const unsubscribe = bridge?.onState(render);
const unsubscribePointer = bridge?.onPointer?.(({ hover, pressed, seekPreview }) => {
  buttons.forEach(button => {
    button.classList.toggle('is-hovered', button.dataset.action === hover);
    button.classList.toggle('is-pressed', button.dataset.action === pressed);
  });
  coverBox.classList.toggle('is-hovered', hover === 'wake');
  coverBox.classList.toggle('is-pressed', pressed === 'wake');
  progress.classList.toggle('is-hovered', hover === 'seek');
  nativePreview = seekPreview?.songKey === snapshot.songKey && canSeek() && Number.isFinite(seekPreview.position) ? seekPreview : null;
  renderTimeline();
});
function reportGeometry() {
  const seek = progress.getBoundingClientRect();
  const value = { width: innerWidth, height: innerHeight, scaleFactor: devicePixelRatio,
    seek: canSeek() && seek.width > 0 && seek.height > 0 ? { x: seek.x, y: seek.y, width: seek.width, height: seek.height, enabled: true } : null,
    reveal: null,
    buttons: (isWaiting() ? [coverBox] : [
      ...(snapshot.coverCanOpen ? [coverBox] : []),
      ...buttons,
    ]).map(button => {
    const rect = button.getBoundingClientRect();
    return { action: button === coverBox ? (isWaiting() ? 'wake' : 'open-cover') : button.dataset.action, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }) };
  const key = JSON.stringify(value);
  if (key !== geometryKey) { geometryKey = key; bridge?.geometry?.(value); }
}
const geometryObserver = new ResizeObserver(() => { layoutControls(); measureWords(); renderTimeline(); reportGeometry(); });
geometryObserver.observe(document.documentElement);
geometryObserver.observe(lyrics);
geometryObserver.observe(songInfo);
geometryObserver.observe(playerGroup);
geometryObserver.observe(progress);
document.fonts.ready.then(() => { if (!disposed) { layoutControls(); measureWords(); renderTimeline(); reportGeometry(); } });
layoutControls();
reportGeometry();
bridge?.ready();
window.addEventListener('beforeunload', () => { disposed = true; endLocalDrag(false); clearTimeout(timer); unsubscribe?.(); unsubscribePointer?.(); geometryObserver.disconnect(); });
