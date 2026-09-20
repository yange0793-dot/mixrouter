'use strict';
// TOML 基本字符串 + config.toml 顶层键读取。
//
// 搬家原因:codexTopLevel 与 tomlStr 是**一对**——读的时候要认哪些写法,写的时候就要能
// 生成哪些写法;分成两处放,任何一边放宽(比如允许前导空白)另一边就会漏。原来它们一个在
// writeCodexConfig 上面、一个在下面,liveState() 又隔着两百行用它们,改一处得记住三处。
//
// 顶层键 = 第一个 [section] 之前的那些键。Codex 的 model / model_provider 就在这一层。

// TOML 基本字符串转义。反斜杠必须先转,否则 `a"b\c` 会转出 `"a\"b\c"`——结尾的 \c 是非法转义。
const tomlStr = s => '"' + String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

// 读 config.toml 的顶层键(第一个 [section] 之前的那些)。
// 顶层键允许前导空白(Toml 规范:键值对两侧空白随意),所以这里和写入侧一样用 \s*,
// 否则带缩进的 `  model = "x"` 会被当成没读过,写入时又追加一条同名键。
// key 只接受裸键名(调用方传的恒是字面量),这里不为它做转义——真把正则元字符当键名传进来,
// 该修的是调用方,而不是让这个纯读函数多带一层转义语义。
function codexTopLevel(text, key) {
  let sawSection = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*\[/.test(line)) sawSection = true;
    if (sawSection) continue;
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*"([^"]*)"'));
    if (m) return m[1];
  }
  return '';
}

module.exports = { tomlStr, codexTopLevel };
