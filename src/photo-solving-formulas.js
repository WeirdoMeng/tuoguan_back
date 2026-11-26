'use strict';

const { createCanvas, loadImage } = require('@napi-rs/canvas');

const fontSize = 17;
const exSize = 7.5;
const displayResolution = 2;
const maxAnswerScanLength = 96_000;
const maxFormulaLength = 1024;
const maxFormulaCount = 24;
const maxFormulaBytes = 64 * 1024;
const maxResponseImages = 512 * 1024;
const maxCacheSize = 128;
const cache = new Map();
let math;

const closingDelimiter = new Map([['$', '$'], ['$$', '$$'], ['\\(', '\\)'], ['\\[', '\\]']]);

function isEscaped(text, index) {
  let slashes = 0;
  for (let i = index - 1; text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function* outsideFences(markdown) {
  let cursor = 0;
  let opening;
  for (const match of markdown.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [, mark, suffix] = match;
    if (!opening) {
      if (mark[0] === '`' && suffix.includes('`')) continue;
      yield markdown.slice(cursor, match.index);
      opening = mark;
    } else if (opening[0] === mark[0] && opening.length <= mark.length && !suffix.trim()) {
      opening = undefined;
      cursor = match.index + match[0].length;
    }
  }
  if (!opening) yield markdown.slice(cursor);
}

function* outsideInlineCode(markdown) {
  const ticks = Array.from(markdown.matchAll(/`+/g));
  const nextByWidth = new Map();
  const closing = new Array(ticks.length);
  for (let index = ticks.length - 1; index >= 0; index -= 1) {
    const width = ticks[index][0].length;
    closing[index] = nextByWidth.get(width);
    nextByWidth.set(width, index);
  }
  let cursor = 0;
  for (let index = 0; index < ticks.length; index += 1) {
    const start = ticks[index].index;
    if (isEscaped(markdown, start) || closing[index] === undefined) continue;
    yield markdown.slice(cursor, start);
    index = closing[index];
    cursor = ticks[index].index + ticks[index][0].length;
  }
  yield markdown.slice(cursor);
}

function looksLikeCurrency(body) {
  return /^\d[\d.,]*(?:\s+[a-z]{2,}|\s*\p{Script=Han})/iu.test(body) && !/[=<>^_+*/\\{}×÷]/.test(body);
}

function* formulaCandidates(text) {
  let opener;
  for (const match of text.matchAll(/\$\$|\$|\\[()[\]]/g)) {
    const [delimiter] = match;
    const start = match.index;
    const end = start + delimiter.length;
    if (isEscaped(text, start)) continue;
    if (opener && (start - opener.end > maxFormulaLength ||
      (!opener.display && text.slice(opener.end, start).includes('\n')))) opener = undefined;

    if (opener && closingDelimiter.get(opener.delimiter) === delimiter &&
      (delimiter !== '$' || (!/\s/.test(text[start - 1] || '') && !/\d/.test(text[end] || '')))) {
      const body = text.slice(opener.end, start).trim();
      const previous = opener;
      opener = undefined;
      if (body && (delimiter !== '$' || !looksLikeCurrency(body))) {
        yield { source: text.slice(previous.start, end), body, display: previous.display };
        continue;
      }
    }
    if (opener?.display || !closingDelimiter.has(delimiter)) continue;
    if (delimiter === '$' && (!text[end] || /[\s$]/.test(text[end]))) continue;
    opener = { delimiter, start, end, display: delimiter === '$$' || delimiter === '\\[' };
  }
}

function getMathEngine() {
  if (math) return math;
  const { mathjax } = require('@mathjax/src/js/mathjax.js');
  const { TeX } = require('@mathjax/src/js/input/tex.js');
  const { SVG } = require('@mathjax/src/js/output/svg.js');
  const { liteAdaptor } = require('@mathjax/src/js/adaptors/liteAdaptor.js');
  const { RegisterHTMLHandler } = require('@mathjax/src/js/handlers/html.js');
  require('@mathjax/src/js/input/tex/ams/AmsConfiguration.js');
  require('@mathjax/src/js/util/asyncLoad/node.js');
  const adaptor = liteAdaptor({ fontSize });
  RegisterHTMLHandler(adaptor);
  const document = mathjax.document('', {
    InputJax: new TeX({ packages: ['base', 'ams'], maxBuffer: 4096, maxTemplateSubtitutions: 1000,
      formatError: (_jax, error) => { throw error; } }),
    OutputJax: new SVG({ fontCache: 'none', linebreaks: { inline: false } }),
  });
  math = { adaptor, document, mathjax };
  return math;
}

async function drawFormula(body, display) {
  const { adaptor, document, mathjax } = getMathEngine();
  const node = await mathjax.handleRetriesFor(() => document.convert(body, { display, em: fontSize, ex: exSize }));
  const svgs = adaptor.childNodes(node).filter(child => adaptor.kind(child) === 'svg');
  if (svgs.length !== 1) return null;
  const [svg] = svgs;
  const width = Number.parseFloat(adaptor.getAttribute(svg, 'width')) * exSize;
  const height = Number.parseFloat(adaptor.getAttribute(svg, 'height')) * exSize;
  if (!Number.isFinite(width + height) || width <= 0 || height <= 0) return null;
  const scale = Math.min(1, 700 / width, 300 / height);
  const imageWidth = Math.max(1, Math.ceil(width * scale));
  const imageHeight = Math.max(1, Math.ceil(height * scale));
  const pixelsWide = imageWidth * displayResolution;
  const pixelsHigh = imageHeight * displayResolution;
  adaptor.setAttribute(svg, 'width', String(pixelsWide));
  adaptor.setAttribute(svg, 'height', String(pixelsHigh));
  adaptor.setAttribute(svg, 'color', '#1d2631');
  const image = await loadImage(Buffer.from(adaptor.outerHTML(svg)));
  const canvas = createCanvas(pixelsWide, pixelsHigh);
  canvas.getContext('2d').drawImage(image, 0, 0);
  const bytes = canvas.toBuffer('image/png');
  if (bytes.length > maxFormulaBytes) return null;
  return { src: `data:image/png;base64,${bytes.toString('base64')}`, width: imageWidth, height: imageHeight, display };
}

function cachedFormula(body, display) {
  const key = `${Number(display)}:${body}`;
  const image = cache.get(key) ?? drawFormula(body, display).catch(() => null);
  cache.delete(key);
  cache.set(key, image);
  if (cache.size > maxCacheSize) cache.delete(cache.keys().next().value);
  return image;
}

async function renderAnswerFormulas(answer) {
  const formulas = [];
  const seen = new Set();
  let responseSize = 0;
  for (const outsideFence of outsideFences(answer.slice(0, maxAnswerScanLength))) {
    for (const outsideCode of outsideInlineCode(outsideFence)) {
      for (const { source, body, display } of formulaCandidates(outsideCode)) {
        if (seen.has(source)) continue;
        if (seen.size >= maxFormulaCount) return formulas;
        seen.add(source);
        const image = await cachedFormula(body, display);
        if (!image) continue;
        responseSize += image.src.length;
        if (responseSize > maxResponseImages) return formulas;
        formulas.push({ source, ...image });
      }
    }
  }
  return formulas;
}

module.exports = { renderAnswerFormulas };
