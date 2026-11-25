'use strict';

const { dirname, join } = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { GlobalFonts } = require('@napi-rs/canvas');

const pdfjsDirectory = dirname(require.resolve('pdfjs-dist/package.json'));
const songti = join(__dirname, '..', 'assets', 'pdf-preview', 'worksheet-songti.woff2');
const outputWidth = 900;
const outputHeight = 1280;

async function renderPage() {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const font = GlobalFonts.registerFromPath(songti, 'STSong-Light');
  if (!font) throw new Error('PDF preview font registration failed');
  let task;
  try {
    task = getDocument({
      data: workerData.pdf,
      // PDF.js requires a trailing forward slash even on native Windows paths.
      cMapUrl: join(pdfjsDirectory, 'cmaps') + '/',
      cMapPacked: true,
      standardFontDataUrl: join(pdfjsDirectory, 'standard_fonts') + '/',
      wasmUrl: join(pdfjsDirectory, 'wasm') + '/',
      useSystemFonts: true,
      isEvalSupported: false,
      stopAtErrors: true,
      verbosity: 0,
      maxImageSize: 4 * 1024 * 1024,
      canvasMaxAreaInBytes: 16 * 1024 * 1024,
    });
    const document = await task.promise.catch(() => null);
    if (!document || document.numPages > workerData.pageLimit) return { error: 'PDF_PREVIEW_INVALID' };
    if (workerData.page > document.numPages) return { error: 'PDF_PREVIEW_PAGE' };
    const page = await document.getPage(workerData.page);
    const { width, height } = page.getViewport({ scale: 1 });
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { error: 'PDF_PREVIEW_INVALID' };
    }
    const scale = Math.min(outputWidth / width, outputHeight / height);
    const viewport = page.getViewport({ scale });
    const size = {
      width: Math.min(outputWidth, Math.ceil(viewport.width)),
      height: Math.min(outputHeight, Math.ceil(viewport.height)),
    };
    const target = document.canvasFactory.create(size.width, size.height);
    try {
      await page.render({ canvas: target.canvas, canvasContext: target.context, viewport }).promise;
      const imageBase64 = target.canvas.toBuffer('image/png').toString('base64');
      return { data: { page: workerData.page, pageCount: document.numPages, ...size, imageBase64 } };
    } finally {
      document.canvasFactory.destroy(target);
    }
  } finally {
    try {
      await task?.destroy();
    } finally {
      GlobalFonts.remove(font);
    }
  }
}

renderPage().then(
  result => parentPort.postMessage(result),
  () => parentPort.postMessage({ error: 'PDF_PREVIEW_FAILED' }),
);
