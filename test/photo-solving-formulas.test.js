'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { createPhotoSolving } = require('../src/photo-solving');
const { renderAnswerFormulas } = require('../src/photo-solving-formulas');

test('拍照解题把数学公式实际绘制为 PNG，保留货币、围栏及转义文本', async () => {
  const inline = '$\\frac{3}{4}$';
  const root = '\\(\\sqrt{x_1^2}\\)';
  const equations = '$$\\begin{aligned}x+2&=5\\\\x&=3\\end{aligned}$$';
  const matrix = '\\[\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\]';
  const longInline = '\\(3x+7=25\\)';
  const compoundInline = '\\(\\frac{1}{2}x^2+\\sqrt{5}\\le \\pi\\)';
  const answer = [
    '售价 $12.50，另收 $20.00。这里是转义符 \\$x\\$。',
    `解题用 ${inline} 和 ${root}，再次出现 ${inline}。`,
    equations, matrix, longInline, compoundInline, '`$代码$`', '```tex', '$围栏$', '```',
    '~~~tex', '$另一个围栏$', '~~~', '$\\unknownCommand{1}$',
  ].join('\n');
  const formulas = await renderAnswerFormulas(answer);
  assert.deepEqual(formulas.map(({ source, display }) => [source, display]), [
    [inline, false], [root, false], [equations, true], [matrix, true], [longInline, false], [compoundInline, false],
  ]);
  assert.ok(formulas.find(({ source }) => source === longInline).width >= 75);
  assert.ok(formulas.find(({ source }) => source === compoundInline).width >= 90);
  assert.deepEqual(await renderAnswerFormulas(answer), formulas);
  for (const { src, width, height } of formulas) {
    assert.match(src, /^data:image\/png;base64,/);
    const png = Buffer.from(src.split(',')[1], 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 2 * width);
    assert.equal(png.readUInt32BE(20), 2 * height);
    const image = await loadImage(png);
    const ctx = createCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    assert.ok(pixels.some((value, index) => index % 4 === 3 && value > 0));
    assert.ok(pixels.some((value, index) => index % 4 === 3 && value === 0));
  }
  assert.deepEqual(await renderAnswerFormulas('纯中文、普通符号 × ÷ ≥ 和价格 $23.50。'), []);
});

test('拍照解题原样保留三段正文并附公式位图', async () => {
  const bytes = createCanvas(100, 100).toBuffer('image/png');
  const answer = '## 解题分析\n先通分。\n## 题目\n计算。\n## 答案\n$\\frac{3}{4}$';
  const solving = createPhotoSolving({
    settings: { read: async () => ({ enabled: true, botId: '123456', accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret' }) },
    async fetchImpl() {
      const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;
      const result = frame({ value_add_signal: { learning: true }, choices: [{ delta: { reasoning_content: 'internal' } }] })
        + frame({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }] });
      return new Response(result);
    },
  });
  const response = await solving.solve(bytes);
  assert.equal(response.answer, answer);
  assert.equal(response.learning, true);
  assert.deepEqual(response.formulas.map(({ source }) => source), ['$\\frac{3}{4}$']);
});
