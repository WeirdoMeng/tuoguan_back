'use strict';

const { join } = require('node:path');
const { Worker } = require('node:worker_threads');

const pdfBytesLimit = 1536 * 1024;
const handwritingPdfPreviewBytesLimit = 10 * 1024 * 1024;
const pdfPreviewRequestLimit = 2100 * 1024;
const pdfPreviewPageLimit = 100;
const timeoutMs = 12000;
const workerLimit = 2;
const toolKeys = new Set([
  'sst-make', 'zitie-strokes', 'zitie-hanzi', 'zitie-number',
  'zitie-pinyin', 'zitie-letters', 'zitie-words',
  'sd-make', 'pybz', 'kpyxhz', 'handwriting-erase',
]);
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const errorDetails = {
  INVALID_INPUT: [400, 'PDF 预览请求格式有误，请重新生成。'],
  INPUT_TOO_LARGE: [413, 'PDF 文件太大，请减少练习内容后重试。'],
  PDF_PREVIEW_INVALID: [422, '暂时无法读取 PDF，请重新生成。'],
  PDF_PREVIEW_PAGE: [422, 'PDF 页码超出范围，请重新生成。'],
  PDF_PREVIEW_BUSY: [503, 'PDF 预览服务正在处理其他请求，请稍后重试。'],
  PDF_PREVIEW_FAILED: [503, '暂时无法渲染 PDF 预览，请重试。'],
};
let activeWorkers = 0;

class PdfPreviewError extends Error {
  constructor(code) {
    const [status, message] = errorDetails[code];
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validatePdfPreviewFields(categoryId, toolKey, page) {
  if (typeof categoryId !== 'string' || !idPattern.test(categoryId) || !toolKeys.has(toolKey) ||
      !Number.isSafeInteger(page) || page < 1 || page > pdfPreviewPageLimit) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
}

function validatePdfBytes(pdf, byteLimit) {
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw new PdfPreviewError('INVALID_INPUT');
  if (pdf.length > byteLimit) throw new PdfPreviewError('INPUT_TOO_LARGE');
  if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new PdfPreviewError('PDF_PREVIEW_INVALID');
}

function parsePdfPreviewInput(input) {
  const { categoryId, toolKey, pdfBase64, page } = input ?? {};
  validatePdfPreviewFields(categoryId, toolKey, page);
  if (typeof pdfBase64 !== 'string') throw new PdfPreviewError('INVALID_INPUT');
  if (pdfBase64.length > Math.ceil(pdfBytesLimit / 3) * 4) throw new PdfPreviewError('INPUT_TOO_LARGE');
  if (!pdfBase64 || pdfBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64)) {
    throw new PdfPreviewError('INVALID_INPUT');
  }
  const pdf = Buffer.from(pdfBase64, 'base64');
  validatePdfBytes(pdf, pdfBytesLimit);
  return { categoryId, toolKey, pdf, page };
}

function parseHandwritingPdfPreviewUpload(input, pdf) {
  const { categoryId, page: pageField } = input ?? {};
  const page = typeof pageField === 'string' && /^\d{1,3}$/.test(pageField) ? Number(pageField) : NaN;
  const toolKey = 'handwriting-erase';
  validatePdfPreviewFields(categoryId, toolKey, page);
  validatePdfBytes(pdf, handwritingPdfPreviewBytesLimit);
  return { categoryId, toolKey, pdf, page };
}

async function renderPdfPreview(pdf, page) {
  if (activeWorkers >= workerLimit) throw new PdfPreviewError('PDF_PREVIEW_BUSY');
  activeWorkers += 1;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(join(__dirname, 'pdf-preview-worker.js'), {
        workerData: { pdf, page, pageLimit: pdfPreviewPageLimit },
        env: { DISABLE_SYSTEM_FONTS_LOAD: '1' },
        resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
      });
      let finished = false;
      const fail = () => finish(reject, new PdfPreviewError('PDF_PREVIEW_FAILED'));
      const deadline = setTimeout(fail, timeoutMs);
      function finish(settle, value) {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        void worker.terminate().catch(() => {}).then(() => settle(value));
      }
      worker.once('message', ({ data, error }) => {
        if (data) return finish(resolve, data);
        finish(reject, new PdfPreviewError(Object.hasOwn(errorDetails, error) ? error : 'PDF_PREVIEW_FAILED'));
      });
      worker.once('error', fail);
      worker.once('exit', fail);
    });
  } finally {
    activeWorkers -= 1;
  }
}

module.exports = {
  parsePdfPreviewInput, parseHandwritingPdfPreviewUpload, renderPdfPreview, PdfPreviewError,
  pdfPreviewRequestLimit, handwritingPdfPreviewBytesLimit,
};
