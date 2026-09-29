'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BACKUPS_USAGE, ROUTE_USAGE } = require('../lib/cli/usage');

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
const overview = readme.split('## 运行\n')[1].split('\n- **代理端口')[0];

test('README 命令总览包含备份清点与差异预览的完整参数', () => {
  for (const line of BACKUPS_USAGE.split('\n').slice(0, 2)) {
    assert.ok(overview.includes(`./${line}`), `README 缺少 ${line}`);
  }
});

test('README 命令总览与 route 帮助中的协议参数一致', () => {
  const command = ROUTE_USAGE.replace(/^用法: /, '');
  assert.ok(overview.includes(`./${command}`), `README 缺少 ${command}`);
});
