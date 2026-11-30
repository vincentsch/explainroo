// With "defaults": "0.10", the frames of a clip are JPEG files that a browser
// reads as BT.601, so a BT.709 clip must come out as its colours, on every
// ffmpeg: on 7.0, scale's out_color_matrix doesn't reach the JPEG.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffmpeg } from '../src/ffmpeg.js';
import { extractClip } from '../src/clips.js';

test('the frames of an HD clip show its colours, tall clips at most 1920 high', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainroo-clip-colors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const colours = [[200, 50, 50], [46, 139, 87], [224, 172, 150]];
  const hex = (c) => '0x' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
  const file = path.join(dir, 'bars.mp4');
  await ffmpeg(['-loglevel', 'error', '-y', ...colours.flatMap((c) => ['-f', 'lavfi', '-i', `color=c=${hex(c)}:s=480x720:d=0.2`]),
    '-filter_complex', '[0:v][1:v][2:v]hstack=3,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]', '-map', '[v]',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:v', 'libx264', file]);
  const frames = path.join(dir, 'frames');
  fs.mkdirSync(frames);
  const info = await extractClip(file, frames, 25, { colors: true });
  assert.deepEqual([info.width, info.height], [1440, 720]);
  const raw = path.join(dir, 'frame.rgb');
  await ffmpeg(['-loglevel', 'error', '-y', '-i', path.join(frames, '00000000.jpg'), '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  const bytes = fs.readFileSync(raw);
  colours.forEach((c, i) => {
    const at = (360 * 1440 + 240 + i * 480) * 3;
    const seen = [...bytes.subarray(at, at + 3)];
    assert.ok(seen.every((v, k) => Math.abs(v - c[k]) <= 6), `bar ${i + 1} should be ${c}, and it is ${seen}`);
  });
  // A tall 4K clip: 1080 wide and 1920 high, not 1920 wide.
  const tall = path.join(dir, 'tall.mp4');
  await ffmpeg(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=gray:s=2160x3840:d=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tall]);
  const tallFrames = path.join(dir, 'tall');
  fs.mkdirSync(tallFrames);
  const tallInfo = await extractClip(tall, tallFrames, 25, { colors: true });
  assert.deepEqual([tallInfo.width, tallInfo.height], [1080, 1920]);
});
