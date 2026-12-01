'use strict';

const { fail } = require('./validation');

const MiB = 1024 * 1024;
const maxVideoBytes = 30 * MiB;
const maxDocumentBytes = 20 * MiB;
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const zipOffice = {
  docx: ['word/', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  docm: ['word/', 'application/vnd.ms-word.document.macroEnabled.12'],
  xlsx: ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  xlsm: ['xl/', 'application/vnd.ms-excel.sheet.macroEnabled.12'],
  pptx: ['ppt/', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  pptm: ['ppt/', 'application/vnd.ms-powerpoint.presentation.macroEnabled.12'],
};
const legacyOffice = {
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  wps: 'application/vnd.ms-works', et: 'application/vnd.ms-excel', dps: 'application/vnd.ms-powerpoint',
};
const openDocuments = {
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  epub: 'application/epub+zip',
};
const iWork = {
  pages: 'application/vnd.apple.pages', numbers: 'application/vnd.apple.numbers', key: 'application/vnd.apple.keynote',
};
const textDocuments = { txt: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', md: 'text/markdown' };
const videos = { mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', '3gp': 'video/3gpp' };
const starts = (buffer, header) => buffer.subarray(0, header.length).equals(header);

function videoMime(ext, buffer) {
  if (ext === 'webm' && starts(buffer, Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) &&
      buffer.subarray(0, 256).includes('webm')) return 'video/webm';
  if (!Object.hasOwn(videos, ext) || buffer.length < 12 || !buffer.subarray(4, 8).equals(Buffer.from('ftyp'))) return null;
  if (/^(?:heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/.test(buffer.toString('ascii', 8, 12))) return null;
  return videos[ext];
}

function documentMime(ext, buffer) {
  const head = buffer.subarray(0, 1024);
  if (ext === 'pdf' && head.includes('%PDF-')) return 'application/pdf';
  if (ext === 'rtf' && starts(buffer, Buffer.from('{\\rtf'))) return 'application/rtf';
  if (Object.hasOwn(legacyOffice, ext) && starts(buffer, ole)) return legacyOffice[ext];
  if (starts(buffer, zip)) {
    if (Object.hasOwn(zipOffice, ext) && buffer.includes('[Content_Types].xml') && buffer.includes(zipOffice[ext][0])) {
      return zipOffice[ext][1];
    }
    if (Object.hasOwn(openDocuments, ext) && head.includes(openDocuments[ext])) return openDocuments[ext];
    if (Object.hasOwn(iWork, ext) && buffer.includes('Index/')) return iWork[ext];
    if (['wps', 'et', 'dps'].includes(ext) && buffer.includes('[Content_Types].xml')) return legacyOffice[ext];
  }
  if (Object.hasOwn(textDocuments, ext) &&
      (!head.includes(0) || starts(head, Buffer.from([0xff, 0xfe])) || starts(head, Buffer.from([0xfe, 0xff])))) {
    return textDocuments[ext];
  }
  return null;
}

function inspectHomeworkAttachment(kind, originalName, buffer) {
  if (!['video', 'file'].includes(kind) || !Buffer.isBuffer(buffer) || !buffer.length) {
    fail('INVALID_UPLOAD', '请选择要上传的视频或文档。');
  }
  const name = typeof originalName === 'string' ? originalName.trim() : '';
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (!ext || name.length > 160 || /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) {
    fail('INVALID_UPLOAD', '文件名无效，请重新选择。');
  }
  const limit = kind === 'video' ? maxVideoBytes : maxDocumentBytes;
  if (buffer.length > limit) fail('INPUT_TOO_LARGE', kind === 'video' ? '单个视频请控制在 30 MB 以内。' : '单个文档请控制在 20 MB 以内。');
  const mime = kind === 'video' ? videoMime(ext, buffer) : documentMime(ext, buffer);
  if (!mime) fail('INVALID_UPLOAD', kind === 'video' ? '视频格式无效，请选择 MP4、MOV、M4V、3GP 或 WebM。'
    : '文档格式无效，请选择 PDF、Word、Excel、PPT、WPS 或其他支持的文档。');
  return { mime, attachment: { kind, name, size: buffer.length } };
}

function describeHomeworkAsset(id, url, attachment) {
  return {
    id, url, ...attachment,
    ...(attachment?.kind === 'video' ? { posterUrl: url + (url.includes('?') ? '&' : '?') + 'poster=1' } : {}),
  };
}

function applyAttachmentHeaders(res, asset) {
  if (asset.kind === 'file') res.attachment(asset.name);
  res.type(asset.mime);
}

module.exports = { maxVideoBytes, inspectHomeworkAttachment, applyAttachmentHeaders, describeHomeworkAsset };
