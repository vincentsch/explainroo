// Lays scenes end to end. A scene lasts for its lead-in, its narration and a
// short hold; scenes without narration last `min` seconds (default 3).
// `pace` shortens every lead-in, hold and transition (the voice is already
// faster). All times are snapped to the frame grid. With "targetSeconds", a
// video that comes out shorter gets the missing time spread over the holds of
// its scenes.
import path from 'node:path';
import { normWord, speechChunks, spokenWords } from './script.js';
import { musicPlan, MUSIC_START } from '../engine/audio/music.js';
import { ProjectError } from './errors.js';

export const TRANSITION_SECONDS = 0.7;

// A folder of the project as the engine page asks for it, like "build/es/voice".
export function projectUrl(project, dir) {
  return path.relative(project.dir, dir).split(path.sep).join('/');
}

// The beat grid of the video's music: when its first beat sounds and how long
// a beat and a bar of four beats last, in seconds. The built-in music knows its
// tempo, after pace. A music file has a grid when its "music" block gives "bpm",
// with "offset" for its first beat. null without music or without a tempo.
export function musicGrid(config) {
  const m = config.music;
  if (!m) return null;
  if (m.src !== undefined && !m.bpm) return null;
  const bpm = m.src !== undefined ? m.bpm : musicPlan(m).bpm;
  const beat = 60 / bpm;
  return { bpm: Math.round(bpm * 1000) / 1000, start: m.src !== undefined ? m.offset ?? 0 : MUSIC_START, beat, bar: beat * 4 };
}

export function buildTimeline(project, voices) {
  if (project.config.footage) return footageTimeline(project, voices);
  const { config, script } = project;
  const grid = musicGrid(config);
  const barred = script.scenes.find((sc) => sc.attrs.bars !== undefined);
  if (barred && !grid) {
    throw new ProjectError(config.music?.src
      ? `scene "${barred.id}" lasts {bars=${barred.attrs.bars}}, and bars need the tempo of the music file. Add "bpm" to the "music" block in video.json, and "offset" when its first beat isn't at 0`
      : `scene "${barred.id}" lasts {bars=${barred.attrs.bars}}, and bars need music. Turn on the built-in music with "music": true, or use a music file with its "bpm"`);
  }
  const voiceDir = project.paths ? projectUrl(project, project.paths.voice) : 'build/voice';
  const fps = config.fps;
  const pace = config.pace || 1;
  const snap = (t) => Math.round(t * fps) / fps;
  const voiceOf = (scene) => voices[scene.id] || { duration: 0, words: [], marks: {}, chunks: [] };
  const leadOf = (scene) => (voiceOf(scene).duration ? (scene.attrs.lead ?? config.lead) / pace : 0);
  const durs = script.scenes.map((scene, index) => {
    const v = voiceOf(scene);
    const a = scene.attrs;
    const isLast = index === script.scenes.length - 1;
    const hold = ((a.hold ?? config.hold) + (isLast ? config.end : 0)) / pace;
    let dur = v.duration ? leadOf(scene) + v.duration + hold : ((a.min ?? 3) + (isLast ? config.end : 0)) / pace;
    if (a.min) dur = Math.max(dur, a.min / pace);
    return Math.max(snap(dur), 1);
  });
  const target = config.targetSeconds ? fitTarget(durs, config.targetSeconds, fps) : null;
  const scenes = [];
  const voiceSpans = [];
  // The bar line where the last scene ends when it lasts bars: the music's
  // closing hit goes there.
  let closing = null;
  let t = 0;
  script.scenes.forEach((scene, index) => {
    const v = voiceOf(scene);
    const shown = scene.units.filter((u) => u.type === 'word');
    const a = scene.attrs;
    const lead = leadOf(scene);
    const start = snap(t);
    let dur = target ? target.durs[index] : durs[index];
    // {bars=4} ends the scene on the bar line 4 bars after the one nearest its
    // start, or on a later one when its narration needs longer. The end of the
    // video holds after that. Each end comes from the grid itself, so cuts
    // stay on the beat however many scenes come before.
    if (a.bars !== undefined && grid) {
      const isLast = index === script.scenes.length - 1;
      const tail = isLast ? config.end / pace : 0;
      const needed = start + durs[index] - tail;
      // Never before the music's first beat, which a file's offset can put late.
      let line = Math.max(0, Math.round((start - grid.start) / grid.bar)) + a.bars;
      while (grid.start + line * grid.bar < needed - 1e-6 && v.duration) line++;
      dur = Math.max(1 / fps, snap(grid.start + line * grid.bar + tail) - start);
      closing = isLast ? line : null;
    }
    const transition = index === 0 ? 'none' : (a.transition || config.transition);
    scenes.push({
      id: scene.id,
      index,
      start,
      dur,
      lead,
      text: scene.text,
      transition,
      voice: v.duration ? { url: `${voiceDir}/${scene.id}.wav`, start: start + lead, dur: v.duration } : null,
      // A keyword for bold captions is display information. It always comes from
      // the current script and never from a voice cache, matched to the cached
      // words by position, so adding or removing *stars* needs no new voice.
      // A start that the speech check estimated, for check's note on cues.
      words: v.words.map((w, k) => ({ text: w.text, start: lead + w.start, end: lead + w.end, ...(shown[k]?.key && shown[k].display === w.text ? { key: true } : {}), ...(w.estimated ? { estimated: true } : {}) })),
      marks: Object.fromEntries(Object.entries(v.marks || {}).map(([k, m]) => [k, lead + m])),
      attrs: a,
      // The hold that targetSeconds adds at the end of the scene.
      ...(target && dur > durs[index] ? { added: Math.round((dur - durs[index]) * 1000) / 1000 } : {}),
    });
    for (const c of v.chunks || []) voiceSpans.push({ start: start + lead + c.start, end: start + lead + c.end });
    t = start + dur;
  });
  return {
    fps,
    ...(['ja', 'zh'].includes(config.language) ? { language: config.language } : {}),
    width: config.width,
    height: config.height,
    duration: snap(t),
    frames: Math.round(snap(t) * fps),
    transitionSeconds: TRANSITION_SECONDS / pace,
    pace,
    scenes,
    voiceSpans,
    // The music's beats, for s.beat and s.bar.
    ...(grid ? { music: closing === null ? grid : { ...grid, close: closing } } : {}),
    // Only a video with "targetSeconds" has this, so every other timeline stays as it was.
    ...(target ? { target: target.report } : {}),
  };
}

// The timeline of a footage project: each scene is its span of the recording
// in whole frames, and the next one starts on the frame where it ends, so
// picture and sound stay together across every cut. There is no lead, hold,
// end or minimum, and every cut is hard.
function footageTimeline(project, voices) {
  const { config, script } = project;
  const voiceDir = project.paths ? projectUrl(project, project.paths.voice) : 'build/voice';
  const fps = config.fps;
  const grid = musicGrid(config);
  const scenes = [];
  const voiceSpans = [];
  let frame = 0;
  script.scenes.forEach((scene, index) => {
    const v = voices[scene.id] || { duration: 0, words: [], marks: {}, chunks: [] };
    const frames = v.footage?.frames ?? Math.max(1, Math.round(scene.attrs.to * fps) - Math.round(scene.attrs.from * fps));
    const start = frame / fps;
    const dur = frames / fps;
    const shown = scene.units.filter((u) => u.type === 'word');
    scenes.push({
      id: scene.id,
      index,
      start,
      dur,
      lead: 0,
      text: scene.text,
      transition: index === 0 ? 'none' : 'cut',
      voice: v.duration ? { url: `${voiceDir}/${scene.id}.wav`, start, dur: v.duration } : null,
      words: v.words.map((w, k) => ({ text: w.text, start: w.start, end: w.end, ...(shown[k]?.key && shown[k].display === w.text ? { key: true } : {}), ...(w.estimated ? { estimated: true } : {}) })),
      marks: v.marks || {},
      attrs: scene.attrs,
      // Which seconds of the recording the scene shows, for s.footage.
      footage: { from: v.footage?.from ?? Math.round(scene.attrs.from * fps) / fps, frames },
    });
    for (const c of v.chunks || []) voiceSpans.push({ start: start + c.start, end: start + c.end });
    frame += frames;
  });
  return {
    fps,
    ...(['ja', 'zh'].includes(config.language) ? { language: config.language } : {}),
    width: config.width,
    height: config.height,
    duration: frame / fps,
    frames: frame,
    transitionSeconds: 0,
    pace: 1,
    scenes,
    voiceSpans,
    ...(grid ? { music: grid } : {}),
  };
}

// Spreads the time a video lacks to reach `seconds` evenly over its scenes, in
// whole frames, so it ends at the target. A longer video stays as it is.
function fitTarget(durs, seconds, fps) {
  const frames = durs.map((d) => Math.round(d * fps));
  const natural = frames.reduce((a, b) => a + b, 0);
  const missing = Math.round(seconds * fps) - natural;
  const round = (v) => Math.round(v * 100) / 100;
  if (missing <= 0) return { durs, report: { seconds, natural: round(natural / fps), added: 0, ...(missing < 0 ? { over: round(-missing / fps) } : {}) } };
  const each = Math.floor(missing / frames.length);
  const rest = missing - each * frames.length;
  return {
    durs: frames.map((f, k) => (f + each + (k < rest ? 1 : 0)) / fps),
    report: { seconds, natural: round(natural / fps), added: round(missing / frames.length / fps) },
  };
}

// How fast Kokoro's voices speak at their default speed of 0.9, in letters a
// second. Letters say more than words, whose length differs from text to text and
// from language to language: the same rate fits English and Spanish within a few
// percent. A digit counts as LETTERS_A_DIGIT letters, because the voice reads
// "1972" as "nineteen seventy-two". Faster speech says more, though not in step
// with the speed: 15% faster says about 9% more.
const LETTERS_A_SECOND = 12.7;
// How far the voice's real time strays from the estimate: within 6% either way
// for the speech of nearly every script made with Kokoro, the letter rate set
// so short, punchy scripts don't come out longer than it says. The estimate
// gives the range this makes.
const SPREAD = 0.06;
const LETTERS_A_DIGIT = 4;
// How fast each English voice speaks next to af_heart, measured on the same
// sentences at speed 0.9. The others count as 1.
const VOICE_RATES = {
  af_bella: 0.95, af_nicole: 0.62, af_aoede: 1.01, af_kore: 0.97, af_sarah: 0.99, af_nova: 1.04, af_alloy: 0.98, af_jessica: 1.11, af_river: 1.09,
  am_michael: 0.88, am_fenrir: 0.97, am_puck: 0.97, am_echo: 0.99, am_eric: 1.09, am_liam: 1.05, am_onyx: 1.03, am_santa: 0.87,
  bf_emma: 1.02, bf_alice: 0.96, bf_lily: 0.97, bm_george: 0.87, bm_fable: 0.9, bm_lewis: 0.91,
};
// Hindi writes many of its sounds as marks on a letter, and Japanese and Chinese
// count characters, so these count words or characters a minute instead.
const SPOKEN_A_MINUTE = { hi: 150, ja: 300, zh: 230 };

// How long the voice speaks a text, in seconds, at `factor` times its normal rate.
function talkSeconds(text, language, count, factor) {
  if (Object.hasOwn(SPOKEN_A_MINUTE, language)) return (count / (SPOKEN_A_MINUTE[language] * factor)) * 60;
  const letters = (text.match(/\p{L}/gu) || []).length + LETTERS_A_DIGIT * (text.match(/\p{N}/gu) || []).length;
  return letters / (LETTERS_A_SECOND * factor);
}

// How long a video will be about, from its script and settings alone, before
// any narration exists: the speech, and per scene its lead, its hold and the
// pauses between its sentences, and the end. A recording has its own length, so
// it has none. Each part comes from the settings the video uses.
export function estimateLength(project) {
  const { config, script } = project;
  if (config.voice?.provider === 'recording') return null;
  const cjk = ['ja', 'zh'].includes(config.language);
  const pace = config.pace || 1;
  const normal = typeof config.voice === 'string' ? 0.9 : 1;
  const factor = ((config.speed * pace) / normal) ** 0.65 * (VOICE_RATES[config.voice] ?? 1);
  let words = 0;
  let speech = 0;
  let leads = 0;
  let narrated = 0;
  let pauses = 0;
  let total = 0;
  // Each scene's length, for chapters that will likely be short.
  const lengths = {};
  script.scenes.forEach((scene, index) => {
    const a = scene.attrs;
    const isLast = index === script.scenes.length - 1;
    const count = cjk ? Array.from(normWord(scene.spoken).normalize('NFC')).length : spokenWords(scene.spoken).length;
    let dur;
    if (count) {
      const talk = talkSeconds(scene.spoken, config.language, count, factor);
      const chunks = speechChunks(scene.units, { sentenceGap: config.sentenceGap, paragraphGap: config.paragraphGap, pace, language: config.language });
      const gaps = chunks.slice(1).reduce((n, c) => n + c.gapBefore, 0);
      const around = ((a.lead ?? config.lead) + (a.hold ?? config.hold)) / pace;
      dur = around + (isLast ? config.end / pace : 0) + talk + gaps;
      words += count;
      speech += talk;
      leads += around;
      narrated++;
      pauses += gaps;
    } else dur = ((a.min ?? 3) + (isLast ? config.end : 0)) / pace;
    if (a.min) dur = Math.max(dur, a.min / pace);
    total += Math.max(dur, 1);
    lengths[scene.id] = Math.round(Math.max(dur, 1) * 10) / 10;
  });
  if (!words) return null;
  const tenth = (v) => Math.round(v * 10) / 10;
  const end = config.end / pace;
  return {
    seconds: tenth(total),
    // The range the length will likely fall in, from the spread of the speech.
    low: tenth(total - speech + speech / (1 + SPREAD)),
    high: tenth(total - speech + speech / (1 - SPREAD)),
    [cjk ? 'characters' : 'words']: words,
    // For this text: its words, or characters, over the time the voice speaks them.
    perMinute: Math.round((words / speech) * 60),
    speechSeconds: tenth(speech),
    // Each narrated scene's lead and hold, as the settings give them.
    perScene: Math.round((leads / narrated) * 100) / 100,
    scenes: narrated,
    pauses: tenth(pauses),
    end: tenth(end),
    // What a min on a scene, or a scene without narration, adds.
    other: tenth(Math.max(0, total - speech - leads - pauses - end)),
    ...(config.targetSeconds ? { targetSeconds: config.targetSeconds } : {}),
    sceneSeconds: lengths,
  };
}

// "about 46 s (44 to 48 s): 105 words of speech at about 180 a minute take 35.0 s. The 6
// scenes add 1.05 s each for their lead and hold, and the pauses between
// sentences add 2.1 s. The end of the video adds 1.4 s." And what that means for
// targetSeconds.
export function estimateLine(e) {
  const unit = e.characters !== undefined ? 'characters' : 'words';
  const count = e.characters ?? e.words;
  const scenes = e.scenes === 1 ? `The scene adds ${e.perScene} s for its lead and hold` : `The ${e.scenes} scenes add ${e.perScene} s each for their lead and hold`;
  const pauses = e.pauses ? `, and the pauses between sentences add ${e.pauses.toFixed(1)} s` : '';
  const other = e.other ? ` Scenes with a min, or without narration, add ${e.other.toFixed(1)} s more.` : '';
  const range = e.low === undefined ? '' : ` (${Math.min(Math.round(e.seconds), Math.floor(e.low))} to ${Math.max(Math.round(e.seconds), Math.ceil(e.high))} s)`;
  const line = `about ${Math.round(e.seconds)} s${range}: ${count} ${unit} of speech at about ${e.perMinute} a minute take ${e.speechSeconds.toFixed(1)} s. ${scenes}${pauses}. The end of the video adds ${e.end.toFixed(1)} s.${other}`;
  if (!e.targetSeconds) return line;
  const over = e.seconds - e.targetSeconds;
  if (over > 0.5) return `${line} That is about ${Math.round(over)} s over targetSeconds ${e.targetSeconds}, so cut about ${Math.max(1, Math.round((over / 60) * e.perMinute))} ${unit}.`;
  return `${line} The holds get longer to reach targetSeconds ${e.targetSeconds}.`;
}

// A time to wait, rounded the way a person says it: "5 s", "40 s", "1 min 40 s".
export function roughTime(seconds) {
  const rounded = seconds < 60 ? Math.max(5, Math.round(seconds / 5) * 5) : Math.round(seconds / 10) * 10;
  return rounded < 60 ? `${rounded} s` : `${Math.floor(rounded / 60)} min${rounded % 60 ? ` ${rounded % 60} s` : ''}`;
}

// What voice and check say about "targetSeconds": a video that is longer, with
// its three longest scenes, and holds that grew by more than 3 seconds.
export function targetNotes(timeline, perMinute = null) {
  const t = timeline.target;
  if (!t) return [];
  // Half a second over is as close as the voice can be aimed.
  if (t.over > 0.5) {
    const longest = [...timeline.scenes].sort((a, b) => b.dur - a.dur).slice(0, 3).map((s) => `${s.id} (${s.dur.toFixed(1)} s)`);
    const list = longest.length > 1 ? `${longest.slice(0, -1).join(', ')} and ${longest.at(-1)}` : longest[0];
    const cut = perMinute ? ` Cut about ${Math.max(1, Math.round((t.over / 60) * perMinute))} words, or raise targetSeconds.` : '';
    return [{ level: 'warn', message: `the video runs ${t.natural.toFixed(1)} s, ${t.over.toFixed(1)} s over targetSeconds ${t.seconds}. The longest ${longest.length === 1 ? 'scene is' : 'scenes are'} ${list}.${cut}` }];
  }
  const narrated = timeline.scenes.some((sc) => sc.voice);
  if (t.added > 3) return [{ level: 'warn', message: narrated
    ? `targetSeconds ${t.seconds} adds ${t.added.toFixed(1)} s to the hold of every scene, because the narration with its pauses runs ${t.natural.toFixed(1)} s. Write more narration, or lower targetSeconds.`
    : `targetSeconds ${t.seconds} adds ${t.added.toFixed(1)} s to every scene, which runs ${t.natural.toFixed(1)} s without it. Give the scenes more to show, or lower targetSeconds.` }];
  // Less a scene, but a lot in all: a narrated video padded by a sixth or
  // more, with holds of 1.5 s more a scene, has seconds where nothing is said.
  const short = t.seconds - t.natural;
  if (narrated && t.added >= 1.5 && short >= t.seconds / 6 - 1e-6) {
    const more = perMinute ? ` Write about ${Math.max(1, Math.round((short / 60) * perMinute))} more words, or lower targetSeconds.` : ' Write more narration, or lower targetSeconds.';
    return [{ level: 'warn', message: `targetSeconds ${t.seconds} adds ${short.toFixed(1)} s in all, ${t.added.toFixed(1)} s to the hold of each scene, because the narration with its pauses runs ${t.natural.toFixed(1)} s: holds that long read as dead air.${more}` }];
  }
  return [];
}
