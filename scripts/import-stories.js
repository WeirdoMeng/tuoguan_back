'use strict';

const { randomBytes } = require('node:crypto');
const { lstat, readFile, readdir } = require('node:fs/promises');
const path = require('node:path');
const { loadEnv, configFrom } = require('../src/config');
const { createMediaStorage } = require('../src/media');
const {
  createStoryLibrary, storyKey, idiomStoryToolKey, maxTranscriptLength, maxStoryCoverBytes, maxStoryAudioBytes,
} = require('../src/story-library');
const { openStore } = require('../src/store');

async function asset(root, relativePath, extensions, maxBytes) {
  if (typeof relativePath !== 'string' || !/^media\/[^/\\\0]+$/.test(relativePath)
    || !extensions.includes(path.extname(relativePath).toLowerCase())) {
    throw new Error('素材路径或扩展名无效：' + relativePath);
  }
  return localAsset(root, relativePath, maxBytes);
}

async function localAsset(root, relativePath, maxBytes) {
  const filename = path.join(root, relativePath);
  const info = await lstat(filename);
  if (!info.isFile() || !info.size || info.size > maxBytes) throw new Error('素材文件无效或超过大小限制：' + relativePath);
  return filename;
}

async function inspectPackage(root) {
  const manifest = JSON.parse((await readFile(path.join(root, 'story.json'), 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(manifest?.modules) || !manifest.modules.length) throw new Error('story.json 没有故事清单。');
  if (!(await lstat(path.join(root, 'media'))).isDirectory()) throw new Error('素材包中缺少 media 目录。');
  const ids = new Set();
  const entries = [];
  for (const [index, item] of manifest.modules.entries()) {
    const { id, title, description = '', coverImage, audioUrl } = item ?? {};
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)) {
      throw new Error(`清单第 ${index + 1} 项的故事标识无效或重复。`);
    }
    if (typeof title !== 'string' || !title.trim() || typeof description !== 'string') {
      throw new Error(`清单第 ${index + 1} 项的标题或简介无效。`);
    }
    ids.add(id);
    entries.push({
      id, title, description, order: index + 1,
      coverPath: await asset(root, coverImage, ['.jpg', '.jpeg', '.png', '.webp'], maxStoryCoverBytes),
      audioPath: await asset(root, audioUrl || `media/${id}-full.mp3`, ['.mp3'], maxStoryAudioBytes),
    });
  }
  return entries;
}

async function numberedMaterials(directory, extension) {
  const files = new Map();
  const pattern = new RegExp(`^(\\d{2}) (.+)\\.${extension}$`, 'i');
  for (const filename of await readdir(directory)) {
    const match = filename.match(pattern);
    if (!match) continue;
    const number = Number(match[1]);
    if (files.has(number)) throw new Error(`第 ${match[1]} 条在 ${directory} 有重复的素材。`);
    files.set(number, { filename, title: match[2] });
  }
  if (files.size !== 88) throw new Error(`${directory} 应有 88 个编号的 ${extension.toUpperCase()} 文件，实际有 ${files.size} 个。`);
  return files;
}

async function inspectIdioms(root, transcriptDirectory) {
  const coverDirectory = path.join(root, '封面');
  const [covers, audios, texts] = await Promise.all([
    numberedMaterials(coverDirectory, 'jpg'), numberedMaterials(root, 'mp3'), numberedMaterials(transcriptDirectory, 'txt'),
  ]);
  const entries = [];
  for (let order = 1; order <= 88; order++) {
    const cover = covers.get(order);
    const audio = audios.get(order);
    const original = texts.get(order);
    if (!cover || !audio || !original || audio.title !== cover.title || audio.title !== original.title) {
      throw new Error(`第 ${order} 条的封面、音频或原文文件名不匹配。`);
    }
    const textPath = await localAsset(transcriptDirectory, original.filename, 64 * 1024);
    const transcript = (await readFile(textPath, 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    const firstBreak = transcript.indexOf('\n');
    const heading = firstBreak >= 0 ? transcript.slice(0, firstBreak).trim() : '';
    const body = firstBreak >= 0 ? transcript.slice(firstBreak + 1).trim() : '';
    const shortHeading = order === 84 && original.title === '螳螂捕蝉，黄雀在后' && heading.trim() === '螳螂捕蝉';
    if ((!shortHeading && heading !== original.title) || !body || transcript.length > maxTranscriptLength
      || transcript.includes('\uFFFD')) {
      throw new Error(`第 ${order} 条的原文首行、内容或编码无效。`);
    }
    entries.push({
      id: 'idiom-' + String(order).padStart(3, '0'), order, title: audio.title, transcript,
      adEnabled: order > 5, adProbability: order > 5 ? 100 : 0,
      coverPath: await localAsset(coverDirectory, cover.filename, maxStoryCoverBytes),
      audioPath: await localAsset(root, audio.filename, maxStoryAudioBytes),
    });
  }
  return entries;
}

async function main() {
  const [source, ...flags] = process.argv.slice(2);
  const tool = storyKey(flags.find(flag => flag.startsWith('--tool='))?.slice('--tool='.length));
  const idioms = tool === idiomStoryToolKey;
  const transcripts = flags.find(flag => flag.startsWith('--transcripts='))?.slice('--transcripts='.length);
  const allowed = new Set(['--dev', '--publish', '--dry-run', '--tool=' + tool, ...(transcripts ? ['--transcripts=' + transcripts] : [])]);
  if (!source || source.startsWith('-') || flags.some(flag => !allowed.has(flag)) || idioms !== Boolean(transcripts)) {
    throw new Error('用法：npm run stories:import -- <素材目录> [--tool=idiom-stories --transcripts=<原文目录>] [--dev] [--publish] [--dry-run]');
  }
  const entries = idioms ? await inspectIdioms(path.resolve(source), path.resolve(transcripts)) : await inspectPackage(path.resolve(source));
  console.log(`素材清单和文件配对检查通过，共 ${entries.length} 篇。`);
  if (idioms) console.log(`已核对 ${entries.length} 个原文标题，新增记录前 5 篇关闭播放广告，其余 ${entries.length - 5} 篇为 100%。`);
  if (flags.includes('--dry-run')) return;

  const config = flags.includes('--dev') ? {
    directory: path.join(__dirname, '..', 'data', 'dev'),
    ticketKey: randomBytes(32),
    publicOrigin: 'http://127.0.0.1:3000',
  } : configFrom(loadEnv());
  const published = flags.includes('--publish');
  const store = openStore({ filename: path.join(config.directory, 'tuoguan.sqlite') });
  try {
    const mediaStorage = createMediaStorage({
      directory: path.join(config.directory, 'media'), publicOrigin: config.publicOrigin, secret: config.ticketKey,
    });
    const library = createStoryLibrary(store, { mediaStorage });
    let imported = 0;
    let skipped = 0;
    const failed = [];
    for (const { id, coverPath, audioPath, ...fields } of entries) {
      try {
        if (await library.find(id, tool)) {
          skipped++;
          continue;
        }
        const [cover, audio] = await Promise.all([readFile(coverPath), readFile(audioPath)]);
        await library.create({ id, ...fields, toolKey: tool, published }, { cover, audio });
        imported++;
      } catch (error) {
        if (error.code === 'ALREADY_EXISTS') skipped++;
        else failed.push(`${id} ${error.message}`);
      }
    }
    const status = imported ? `新导入故事${published ? '已上架' : '保存为草稿'}。` : '';
    console.log(`导入 ${imported} 篇，跳过 ${skipped} 篇，失败 ${failed.length} 篇。${status}`);
    if (failed.length) throw new Error(failed.join('\n'));
  } finally {
    await store.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
