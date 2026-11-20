'use strict';

const { chmod, readFile, writeFile } = require('node:fs/promises');
const { isIPv4 } = require('node:net');
const { join, resolve } = require('node:path');

async function main() {
  const [address, projectDir = join(__dirname, '..', '..', 'wx_mmw')] = process.argv.slice(2);
  if (!isIPv4(address)) throw new Error('用法：npm run dev:link -- <本机私有 IPv4> [小程序目录]');
  const keyFile = join(__dirname, '..', 'data', 'dev', `lan-${address}.key`);
  const key = (await readFile(keyFile, 'utf8')).trim();
  if (!/^[a-zA-Z0-9_-]{43}$/.test(key)) throw new Error('联调凭据无效，请先启动本机的 Wi-Fi 联调服务。');

  const file = resolve(projectDir, 'project.private.config.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const old = config.condition?.miniprogram?.list || [];
  const mode = {
    name: '本地真机联调',
    pathName: 'pages/index/index',
    query: new URLSearchParams({ localApi: address, localKey: key }).toString(),
    launchMode: 'default',
    scene: 1001,
  };
  const list = old.some((item) => item.name === mode.name)
    ? old.map((item) => item.name === mode.name ? { ...item, ...mode } : item)
    : [...old, mode];
  config.condition ||= {};
  config.condition.miniprogram = { ...config.condition.miniprogram, list };
  await chmod(file, 0o600);
  await writeFile(file, JSON.stringify(config, null, 2) + '\n');
  console.log('已更新开发者工具的「本地真机联调」编译模式。');
}

main().catch((error) => {
  if (error.code === 'ENOENT') {
    console.error('找不到本机联调凭据或小程序配置。先启动 Wi-Fi 联调服务并检查小程序目录。');
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
