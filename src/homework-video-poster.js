'use strict';

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { promisify } = require('node:util');
const ffmpeg = process.env.FFMPEG_PATH || require('ffmpeg-static');
const extract = promisify(execFile);

const pending = new Map();
const queue = [];
const maxWorkers = 2;
let workers = 0;

function nextPoster() {
  if (workers >= maxWorkers || !queue.length) return;
  workers++;
  queue.shift()().finally(() => {
    workers--;
    nextPoster();
  });
}

async function generateVideoPoster(source, target) {
  const { stdout } = await extract(ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-threads', '1', '-filter_threads', '1', '-i', source, '-map', '0:v:0',
    '-vf', 'scale=480:480:force_original_aspect_ratio=decrease', '-frames:v', '1',
    '-c:v', 'mjpeg', '-f', 'image2pipe', '-q:v', '3', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 256 * 1024, timeout: 6000, windowsHide: true });
  if (!stdout.length) return null;
  const temporary = target + '.' + randomUUID();
  try {
    await writeFile(temporary, stdout, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return stdout;
}

async function videoPoster(source) {
  const target = source + '.poster.jpg';
  try {
    return await readFile(target);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  if (pending.has(source)) return pending.get(source);
  if (!ffmpeg || queue.length >= 40) return null;
  const result = new Promise(resolve => {
    queue.push(async () => {
      try {
        resolve(await generateVideoPoster(source, target));
      } catch {
        resolve(null);
      } finally {
        pending.delete(source);
      }
    });
  });
  pending.set(source, result);
  nextPoster();
  return result;
}

async function sendHomeworkPoster(res, asset) {
  const poster = asset.kind === 'video' && await videoPoster(asset.absolutePath);
  if (!poster) return res.sendStatus(404);
  return res.set('Cache-Control', 'private, no-store').type('image/jpeg').send(poster);
}

module.exports = { sendHomeworkPoster };
