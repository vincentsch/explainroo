import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ffmpeg, ffmpegPath, probe } from './ffmpeg.js';

export const VIDEO_FILE = /\.(mp4|mov|webm|m4v)$/i;

// The file in each folder of build/clips/ that names the video its frames come from.
export const CLIP_SOURCE = 'source.json';

// Takes out the frames in build/clips/ of the video `src`, a path like
// "assets/recordings/tour.webm", except those in the folder `keep`. A folder
// for the same file at another frame rate stays, as its frames still match.
export function dropClipFrames(projectDir, src, keep = null) {
  const root = path.join(projectDir, 'build', 'clips');
  // Never through a link, which could lead out of the project.
  if (![path.dirname(root), root].every((p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory())) return [];
  const kept = keep ? clipSource(path.join(root, keep)) : null;
  const dropped = [];
  for (const name of fs.readdirSync(root)) {
    if (name === keep) continue;
    const source = clipSource(path.join(root, name));
    if (source?.src !== src || (kept && source.content === kept.content)) continue;
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
    dropped.push(name);
  }
  return dropped;
}

function clipSource(folder) {
  try { return JSON.parse(fs.readFileSync(path.join(folder, CLIP_SOURCE), 'utf8')); } catch { return null; }
}

// The frames of a clip as JPEG files at `fps`. With `colors` (`"defaults": "0.10"`),
// they show the clip's colours as a footage project shows its recording: the
// browser reads a JPEG as BT.601, so a BT.709 clip, as HD video is, is turned
// for it, an HDR clip is brought to normal brightness first, and the frames
// are at most 1920 pixels on their long side, also for a tall clip.
export async function extractClip(file, dir, fps, { colors = false } = {}) {
  const input = await probe(file);
  const video = input.streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error('this clip has no video. Use an MP4, MOV, WebM or M4V with video.');
  const filter = colors ? `fps=${fps},${clipColors(video)}` : `fps=${fps},scale=min(1920\\,iw):-1`;
  await ffmpeg(['-loglevel', 'error', '-i', file, '-map', '0:v:0', '-vf', filter, '-q:v', '2', '-threads', '1', '-start_number', '0', path.join(dir, '%08d.jpg')]);
  const frames = fs.readdirSync(dir).filter((n) => n.endsWith('.jpg')).length;
  if (!frames) throw new Error('this clip has no frames. Use a video with at least one frame.');
  const frame = await probe(path.join(dir, '00000000.jpg'));
  const { width, height } = frame.streams[0];
  const hasAudio = input.streams.some((s) => s.codec_type === 'audio');
  if (hasAudio) await ffmpeg(['-loglevel', 'error', '-i', file, '-map', '0:a:0', '-vn', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', path.join(dir, 'audio.wav')]);
  return { frames, fps, width, height, duration: frames / fps, hasAudio, source: sourceSize(video, width, height), still: await stillSpans(dir, fps, frames) };
}

let zscaleSeen;
function hasZscale() {
  zscaleSeen ??= /\bzscale\b/.test(spawnSync(ffmpegPath(), ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout ?? '');
  return zscaleSeen;
}

// The filters that bring a clip's picture to what the browser shows right.
export function clipColors(video) {
  const hdr = ['smpte2084', 'arib-std-b67'].includes(video.color_transfer);
  const tone = hdr && hasZscale() ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,' : '';
  // Untagged video is BT.709 from 720p up and BT.601 below, as players take it.
  const tagged = { bt709: 'bt709', smpte170m: 'bt601', bt470bg: 'bt601' }[video.color_space];
  const matrix = tone ? 'bt709' : tagged ?? (Math.min(video.width ?? 0, video.height ?? 0) >= 720 ? 'bt709' : 'bt601');
  const range = !tone && (video.color_range === 'pc' || /^yuvj/.test(video.pix_fmt ?? '')) ? ':in_range=pc' : '';
  // To RGB, with the clip's own matrix; the JPEG encoder then writes the BT.601
  // a browser reads. (scale's out_color_matrix doesn't reach the JPEG on ffmpeg 7.)
  return `${tone}scale='if(gte(iw,ih),min(1920,iw),-2)':'if(gte(iw,ih),-2,min(1920,ih))':in_color_matrix=${matrix}${range},format=rgb24`;
}

// The file's own size in pixels, which a crop is given in. The frames are at
// most 1920 pixels wide, and turned like the video plays.
export function sourceSize(video, width, height) {
  if (Math.max(width, height) < 1920 || !video?.width || !video?.height) return { width, height };
  const [a, b] = [video.width, video.height];
  return Math.abs(a / b - width / height) <= Math.abs(b / a - width / height) ? { width: a, height: b } : { width: b, height: a };
}

// A clip's info from an older cache, which doesn't say the file's own size.
export async function withSourceSize(file, info) {
  if (info.source) return info;
  if (Math.max(info.width, info.height) < 1920) return { ...info, source: { width: info.width, height: info.height } };
  try {
    const video = (await probe(file)).streams.find((s) => s.codec_type === 'video');
    return { ...info, source: sourceSize(video, info.width, info.height) };
  } catch {
    return info;
  }
}

// The stretches of half a second or more where the picture of the frames in
// `dir` holds still, as [from, to] in seconds of the clip. check doesn't count
// a clip as something happening while it shows a still picture. Each frame is
// read as a grid of 32 by 18 cells. A frame shows something new when one of
// its cells differs clearly from every frame of the last one and a half
// seconds, and the picture before it doesn't come back in the one and a half
// seconds after: a typed letter does, and a blinking cursor doesn't.
export async function stillSpans(dir, fps, frames) {
  const duration = frames / fps;
  const ms = (t) => Math.round(t * 1000) / 1000;
  if (frames <= 1) return [[0, ms(duration)]];
  const [W, H] = [32, 18];
  const { stdout } = await ffmpeg(['-loglevel', 'error', '-framerate', String(fps), '-start_number', '0', '-i', path.join(dir, '%08d.jpg'), '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { binary: true });
  const n = Math.floor(stdout.length / (W * H));
  const differs = (k, j) => {
    for (let i = 0; i < W * H; i++) if (Math.abs(stdout[k * W * H + i] - stdout[j * W * H + i]) > STILL_STEP) return true;
    return false;
  };
  const back = Math.max(1, Math.round(fps * 1.5));
  const changed = (k) => {
    for (let j = Math.max(0, k - back); j < k; j++) if (!differs(k, j)) return false;
    for (let j = k + 1; j < Math.min(n, k + 1 + back); j++) if (!differs(k - 1, j)) return false;
    return true;
  };
  const spans = [];
  let from = 0;
  for (let k = 1; k <= n; k++) {
    if (k < n && !changed(k)) continue;
    if ((k - from) / fps >= 0.5) spans.push([from / fps, k === n ? duration : k / fps]);
    from = k;
  }
  return spans.map(([a, b]) => [ms(a), ms(Math.min(b, duration))]);
}

// How much a cell of the grid may change, of 255, while the picture holds still.
const STILL_STEP = 8;
