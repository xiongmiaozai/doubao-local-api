#!/usr/bin/env node
'use strict';

// Build a single-file Windows executable with Node's Single Executable
// Application (SEA) support: server.js + public/index.html + the Node runtime
// are packed into dist/doubao-api.exe.
//
// Usage: node build-exe.js [--out <path>] [--no-postject]

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = __dirname;
const OUT_DIR = path.join(ROOT, 'dist');
const BUILD_DIR = path.join(ROOT, 'build');
const BLOB = path.join(BUILD_DIR, 'sea-prep.blob');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const args = process.argv.slice(2);
function flagValue(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}
const outFile = path.resolve(ROOT, flagValue('--out') || path.join('dist', 'doubao-api.exe'));
const skipPostject = args.includes('--no-postject');

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    windowsHide: false,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} 失败，退出码 ${result.status}`);
  }
}

function step(text) {
  console.log(`\n== ${text}`);
}

function main() {
  if (process.platform !== 'win32') {
    console.warn('提示：当前不在 Windows 上，产物仍是可执行文件，但扩展名按 --out 指定为准。');
  }
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  step('1/4 生成 SEA blob（内嵌 server.js 与 public/index.html）');
  fs.rmSync(BLOB, { force: true });
  run(process.execPath, ['--experimental-sea-config', 'sea-config.json']);
  const blobSize = fs.statSync(BLOB).size;
  console.log(`blob: ${(blobSize / 1024).toFixed(1)} KB`);

  step('2/4 复制 Node 运行时作为 exe 骨架');
  fs.rmSync(outFile, { force: true });
  fs.copyFileSync(process.execPath, outFile);
  console.log(`骨架: ${process.execPath}`);
  console.log(`输出: ${outFile}`);

  if (!skipPostject) {
    step('3/4 注入 blob（postject，首次运行会临时下载）');
    run('npx', ['--yes', 'postject@1.0.0-alpha.6', outFile, 'NODE_SEA_BLOB', BLOB, '--sentinel-fuse', SEA_FUSE]);
  } else {
    step('3/4 跳过 postject（--no-postject）');
  }

  step('4/4 完成');
  const size = fs.statSync(outFile).size;
  console.log(`exe: ${outFile}`);
  console.log(`大小: ${(size / 1024 / 1024).toFixed(1)} MB`);
  console.log('\n直接双击或在终端运行该 exe 即可启动服务（首次启动会在同目录创建 data/ 保存密钥）。');
}

try {
  main();
} catch (error) {
  console.error(`\n打包失败：${error.message}`);
  process.exit(1);
}
