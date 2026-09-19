'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const modulePath = require.resolve('../lib/image-relay');
const ENV_KEYS = ['HOME', 'MIXR_IMAGE_INBOX', 'MIXR_VISION_HELPER'];

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-relay-'));
  const inbox = path.join(root, "inbox with ' quote");
  const helper = path.join(root, "vision with ' quote");
  const previous = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.MIXR_IMAGE_INBOX = inbox;
  process.env.MIXR_VISION_HELPER = helper;
  if (options.helper) fs.writeFileSync(helper, '#!/bin/sh\nprintf "image description"\n', { mode: 0o700 });
  delete require.cache[modulePath];
  const relay = require(modulePath);
  t.after(() => {
    delete require.cache[modulePath];
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, inbox, helper, relay };
}

function image(data = 'aW1hZ2U=') {
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
}
function bodyWith(blocks) {
  return { messages: [{ role: 'user', content: blocks }] };
}
function storedName(data) {
  return crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '.png';
}
function quote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

test('识图中继:无 HOME 时仍可 require,不会因为 os 未导入崩溃', t => {
  const { root } = fixture(t);
  const env = { ...process.env };
  delete env.HOME;
  delete env.MIXR_IMAGE_INBOX;
  delete env.MIXR_VISION_HELPER;
  const run = spawnSync(process.execPath, ['-e',
    'const p=require("node:path"),o=require("node:os");' +
    'o.homedir=()=>process.argv[2];' +
    'const m=require(process.argv[1]);' +
    'if(m.INBOX!==p.join(process.argv[2],".claude","vision-inbox")) process.exit(2);',
    modulePath, root], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readdirSync(root), [], 'require 本身不写图片或目录');
});

test('识图中继:count 只读,只遍历可改写的消息与 tool_result,跳过业务载荷', t => {
  const { relay, root } = fixture(t);
  const blocks = [
    image(),
    { type: 'tool_result', content: [image(), { type: 'image', source: { type: 'url', url: 'https://images.example.test/a.png' } }] },
    { type: 'tool_use', input: { content: [image()] }, content: [image()] },
    { type: 'text', text: '业务结构', content: [image()] },
    { type: 'image', source: { type: 'base64', data: null } },
    { type: 'image', source: { type: 'file', path: 'local' } }
  ];
  const body = bodyWith(blocks);
  const before = JSON.stringify(body);
  assert.equal(relay.count(body), 3);
  assert.equal(JSON.stringify(body), before);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(relay.rewrite(body), 3);
  assert.equal(relay.count(body), 0);
  assert.equal(blocks[2].content[0].type, 'image');
  assert.equal(blocks[3].content[0].type, 'image');
  assert.equal(relay.rewrite(body), 0, '重复调用不重复改写');
});

test('识图中继:深嵌套和自引用数组均能结束,不回退为递归', t => {
  const { relay } = fixture(t);
  let blocks = [image()];
  for (let i = 0; i < 16000; i++) blocks = [{ type: 'tool_result', content: blocks }];
  const body = bodyWith(blocks);
  assert.equal(relay.count(body), 1);
  assert.equal(relay.rewrite(body), 1);
  assert.equal(relay.count(body), 0);
  const cyclic = [image()];
  cyclic.push({ type: 'tool_result', content: cyclic });
  assert.equal(relay.count(bodyWith(cyclic)), 1);
  assert.equal(relay.rewrite(bodyWith(cyclic)), 1);
  assert.equal(relay.count(bodyWith(cyclic)), 0);
});

test('识图中继:图片按内容去重,权限仅本人,已存在图片不覆写', t => {
  const { relay, inbox } = fixture(t);
  const block = image();
  assert.equal(relay.rewrite(bodyWith([block])), 1);
  const names = fs.readdirSync(inbox);
  assert.deepEqual(names, [storedName(block.source.data)]);
  const file = path.join(inbox, names[0]);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(block.source.data, 'base64'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(inbox).mode & 0o777, 0o700);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  fs.chmodSync(file, 0o644);
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(relay.rewrite(bodyWith([image()])), 1);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(inbox).length, 1);
});

test('识图中继:只有可执行的工具才提供调用指令,路径空格与引号安全引用', t => {
  const { relay, helper, inbox } = fixture(t, { helper: true });
  const body = bodyWith([image()]);
  assert.equal(relay.rewrite(body), 1);
  const file = path.join(inbox, storedName('aW1hZ2U='));
  const command = `${quote(helper)} ${quote(file)}`;
  assert.ok(body.messages[0].content[0].text.includes(command));
  assert.ok(!body.messages[0].content[0].text.includes('当前会话模型没有视觉能力'));
  const parsed = spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8', timeout: 5000 });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.deepEqual(parsed.stdout.trimEnd().split('\n'), [helper, file], 'shell 不执行工具,只验证两个参数');
});

test('识图中继:支持 ~/ 工具路径,默认可用的 grok-vision 保持兼容', t => {
  const { root, inbox } = fixture(t);
  const bin = path.join(root, '.claude', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const helper = path.join(bin, 'grok-vision');
  fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  for (const value of [undefined, '~/.claude/bin/grok-vision']) {
    if (value === undefined) delete process.env.MIXR_VISION_HELPER;
    else process.env.MIXR_VISION_HELPER = value;
    delete require.cache[modulePath];
    const relay = require(modulePath);
    const body = bodyWith([image()]);
    assert.equal(relay.rewrite(body), 1);
    const command = `${quote(helper)} ${quote(path.join(inbox, storedName('aW1hZ2U=')))}`;
    assert.ok(body.messages[0].content[0].text.includes(command));
  }
});

test('识图中继:相对配置按服务目录解析,给客户端的路径不随客户端 cwd 变化', t => {
  const { inbox, helper } = fixture(t, { helper: true });
  process.env.MIXR_IMAGE_INBOX = path.relative(process.cwd(), inbox);
  process.env.MIXR_VISION_HELPER = path.relative(process.cwd(), helper);
  delete require.cache[modulePath];
  const relay = require(modulePath);
  assert.equal(relay.INBOX, inbox);
  const body = bodyWith([image()]);
  assert.equal(relay.rewrite(body), 1);
  const file = path.join(inbox, storedName('aW1hZ2U='));
  assert.ok(body.messages[0].content[0].text.includes(`${quote(helper)} ${quote(file)}`));
});

test('识图中继:缺少工具不会杜撰作者本机命令,非可执行文件也不提供命令', t => {
  const { relay, helper } = fixture(t);
  for (const state of ['absent', 'non-executable']) {
    if (state === 'non-executable') fs.writeFileSync(helper, 'not executable', { mode: 0o600 });
    const body = bodyWith([image()]);
    assert.equal(relay.rewrite(body), 1);
    const text = body.messages[0].content[0].text;
    assert.match(text, /未配置可执行的识图工具/);
    assert.ok(!text.includes('请立即运行'));
    assert.ok(!text.includes('~/.claude/bin/grok-vision'));
  }
});

test('识图中继:URL 作为数据保留,不拼 curl 或执行式文本,不写本地图片', t => {
  const { relay, root } = fixture(t);
  const url = "https://images.example.test/a'b.png?caption=two words\nnext line";
  const body = bodyWith([{ type: 'image', source: { type: 'url', url } }]);
  assert.equal(relay.count(body), 1);
  assert.equal(relay.rewrite(body), 1);
  const text = body.messages[0].content[0].text;
  assert.ok(text.includes(JSON.stringify(url)));
  assert.ok(!text.includes('\n'));
  assert.ok(!text.includes('curl '));
  assert.ok(!text.includes('grok-vision'));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('识图中继:清理只碰自己的过期普通文件,保留其他文件、目录和符号链接', t => {
  const { relay, root, inbox } = fixture(t);
  fs.mkdirSync(inbox);
  const expired = path.join(inbox, '1111111111111111.png');
  const unrelated = path.join(inbox, 'notes.txt');
  const external = path.join(root, 'external.txt');
  fs.writeFileSync(expired, 'expired');
  fs.writeFileSync(unrelated, 'keep');
  fs.writeFileSync(external, 'keep external');
  const old = new Date(Date.now() - 5 * 24 * 3600 * 1000);
  for (const file of [expired, unrelated, external]) fs.utimesSync(file, old, old);
  const directory = path.join(inbox, '2222222222222222.png');
  fs.mkdirSync(directory);
  fs.utimesSync(directory, old, old);
  const link = path.join(inbox, '3333333333333333.png');
  fs.symlinkSync(external, link);
  assert.equal(relay.rewrite(bodyWith([image()])), 1);
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(external, 'utf8'), 'keep external');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.statSync(directory).isDirectory(), true);
});

test('识图中继:落盘目标是链接时保留原图,不覆盖链接目标', t => {
  const { relay, root, inbox } = fixture(t);
  fs.mkdirSync(inbox);
  const external = path.join(root, 'outside.txt');
  fs.writeFileSync(external, 'untouched');
  fs.symlinkSync(external, path.join(inbox, storedName('aW1hZ2U=')));
  const body = bodyWith([image()]);
  const before = JSON.stringify(body);
  assert.equal(relay.rewrite(body), 0);
  assert.equal(JSON.stringify(body), before);
  assert.equal(fs.readFileSync(external, 'utf8'), 'untouched');
});

test('识图中继:INBOX 不可用不抛异常,原图片块不丢失', t => {
  const { relay, inbox } = fixture(t);
  fs.writeFileSync(inbox, 'not a directory');
  const body = bodyWith([image()]);
  const before = JSON.stringify(body);
  assert.equal(relay.rewrite(body), 0);
  assert.equal(JSON.stringify(body), before);
  assert.equal(fs.readFileSync(inbox, 'utf8'), 'not a directory');
});
