'use strict';
const fs = require('node:fs');
const http = require('node:http');
const { EXPLAIN_USAGE } = require('./usage');

// explain 单独走结构化协议,不复用会把 error 对象变成 [object Object] 的 apiPost。
// (EXPLAIN_USAGE 等用法串在 lib/cli/usage.js,与顶层总览同处维护)
const EXPLAIN_INPUT_LIMIT = 1024 * 1024;
const EXPLAIN_RESPONSE_LIMIT = 2 * 1024 * 1024;
const EXPLAIN_TIMEOUT_MS = 5000;
const explainError = (code, message) => Object.assign(new Error(message), { code });

function explainArgs(args) {
  const opts = {}, positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') {
      if (opts.json) throw explainError('invalid_arguments', '--json 不能重复');
      opts.json = true;
    } else if (['--kind', '--session', '--input', '--ua', '--body'].includes(arg)) {
      const key = arg.slice(2);
      if (opts[key] !== undefined) throw explainError('invalid_arguments', `${arg} 不能重复`);
      const value = args[++i];
      if (!value || value.startsWith('--')) throw explainError('invalid_arguments', `${arg} 缺少值`);
      opts[key] = value;
    } else if (arg.startsWith('-')) {
      throw explainError('invalid_arguments', '无法识别的 explain 选项;仅支持 --kind / --session / --input / --ua / --body / --json');
    } else positional.push(arg);
  }
  if (opts.input !== undefined) {
    if (positional.length || opts.kind !== undefined || opts.session !== undefined
        || opts.ua !== undefined || opts.body !== undefined)
      throw explainError('invalid_arguments', '--input 与位置参数、--kind、--session、--ua、--body 互斥');
  } else {
    // 两种位置式写法都认:
    //   · `explain <app> <model>`(app 显式给)—— 校验 app 取值;
    //   · `explain <model> [codex]`(本地旧写法,app 缺省 claude)—— 'codex' 只作为组选择器,
    //     且只认最后一个位置参数,免得把恰好叫 codex 的模型名吃掉。
    let app = 'claude', model;
    if (positional.length === 2) {
      // app 取值不在这里判:交给 validateExplainInput,好让"app 非法"与 kind/context 的
      // 非法一样落在 invalid_input 这一档(错误码是接口契约,同一个错因不能有两个码)。
      [app, model] = positional;
    } else if (positional.length === 1 && !['claude', 'codex'].includes(positional[0])) {
      // 单个位置参数:本地写法里的裸模型名(app 缺省 claude)。
      // 'claude'/'codex' 除外 —— 它们是组名,单独出现只可能是 main 那条写法漏了 model,
      // 当成模型名会让 `explain claude` 静默变成一次成功的预览,与"缺 model 要报错"相反。
      model = positional[0];
    } else {
      throw explainError('invalid_arguments', '必须提供 app 和 model 两个位置参数,或只给模型名');
    }
    if (typeof model !== 'string' || !model) throw explainError('invalid_arguments', '必须提供模型名');
    // context 只在真有内容时才出现:空对象不是"没给上下文"的对等物,预览接口对
    // "字段在不在"敏感(缺省走新会话预览,给空对象等于声称给了一份上下文)。
    const context = {};
    if (opts.session !== undefined) context.session = opts.session;
    if (opts.ua !== undefined) context.ua = opts.ua;
    if (opts.body !== undefined) context.bodyText = opts.body;
    opts.body = { app, model,
      ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
      ...(Object.keys(context).length ? { context } : {}) };
  }
  return opts;
}

function validateExplainInput(body) {
  const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const invalid = message => { throw explainError('invalid_input', message); };
  if (!object(body)) invalid('预览输入必须是 JSON 对象');
  if (Object.keys(body).some(k => !['app', 'model', 'kind', 'context'].includes(k))) invalid('预览输入含未知字段');
  if (!['claude', 'codex'].includes(body.app)) invalid('app 必须是 claude 或 codex');
  if (body.model !== undefined && typeof body.model !== 'string') invalid('model 必须是字符串');
  const kinds = body.app === 'claude' ? ['messages', 'count_tokens'] : ['responses', 'chat/completions'];
  if (body.kind !== undefined && !kinds.includes(body.kind)) invalid(`kind 必须是 ${kinds.join(' / ')}`);
  if (body.context !== undefined) {
    if (!object(body.context)) invalid('context 必须是对象');
    for (const [key, value] of Object.entries(body.context)) {
      if (key === 'compactTexts') {
        if (!Array.isArray(value) || value.some(t => typeof t !== 'string')) invalid('context.compactTexts 必须是字符串数组');
        continue;
      }
      if (!['session', 'ua', 'token', 'bodyText'].includes(key)) invalid('context 含未知字段');
      if (typeof value !== 'string') invalid(`context.${key} 必须是字符串`);
    }
    if (body.context.session !== undefined && !/^(?:cc|cx|fp|cxf):\S+$/.test(body.context.session))
      invalid('session 必须是带 cc:/cx:/fp:/cxf: 前缀的完整会话键,不能用短 id');
  }
  return body;
}

function readExplainInput(file) {
  if (file !== '-') {
    let stat;
    try { stat = fs.statSync(file); }
    catch { throw explainError('input_read_error', '无法读取预览输入文件'); }
    if (!stat.isFile()) throw explainError('input_read_error', '--input 必须指向普通文件,或用 - 读取 stdin');
    if (stat.size > EXPLAIN_INPUT_LIMIT) throw explainError('input_too_large', '预览输入超过 1 MiB 上限');
  }
  return new Promise((resolve, reject) => {
    const stream = file === '-' ? process.stdin : fs.createReadStream(file);
    const chunks = [];
    let bytes = 0, settled = false;
    const finish = (error, text) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) { stream.destroy(); reject(error); } else resolve(text);
    };
    const timer = setTimeout(() => finish(explainError('input_timeout', '读取预览输入超过 5000ms')), EXPLAIN_TIMEOUT_MS);
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > EXPLAIN_INPUT_LIMIT) return finish(explainError('input_too_large', '预览输入超过 1 MiB 上限'));
      chunks.push(chunk);
    });
    stream.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    stream.on('error', () => finish(explainError('input_read_error', '读取预览输入失败')));
    stream.on('close', () => { if (!settled) finish(explainError('input_read_error', '预览输入在读完前关闭')); });
  });
}

function previewRequest(body, port) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return reject(explainError('invalid_port', 'MIXUI_PORT 必须是 1–65535 的端口号'));
    const data = JSON.stringify(body);
    if (Buffer.byteLength(data) > EXPLAIN_INPUT_LIMIT)
      return reject(explainError('input_too_large', '预览输入超过 1 MiB 上限'));
    let settled = false, responded = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const req = http.request({ hostname: '127.0.0.1', port, path: '/api/routing/preview', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      responded = true;
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > EXPLAIN_RESPONSE_LIMIT) {
          finish(explainError('response_too_large', '预览响应超过 2 MiB 上限'));
          res.destroy(); req.destroy(); return;
        }
        chunks.push(chunk);
      });
      res.on('aborted', () => finish(explainError('response_aborted', '预览响应在收完前被中断')));
      res.on('error', () => finish(explainError('response_error', '读取预览响应失败')));
      res.on('close', () => { if (!res.complete) finish(explainError('response_aborted', '预览响应在收完前关闭')); });
      res.on('end', () => {
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return finish(explainError('invalid_response_json', '预览接口返回的不是合法 JSON')); }
        if (!result || typeof result !== 'object' || Array.isArray(result))
          return finish(explainError('invalid_response', '预览接口返回的不是结果对象'));
        if (typeof result.ok !== 'boolean' || (!result.ok && (!result.error || typeof result.error.message !== 'string'))) {
          if (res.statusCode >= 400) return finish(null, { ok: false, error: { code: 'preview_http_error',
            httpStatus: res.statusCode, message: typeof result.error === 'string' ? result.error : `HTTP ${res.statusCode}` } });
          return finish(explainError('invalid_response', '预览接口响应缺少 ok/error 字段'));
        }
        if (res.statusCode >= 400 && result.ok)
          return finish(explainError('invalid_response', '预览接口 HTTP 状态与结果不一致'));
        finish(null, result);
      });
    });
    // 总时限不随零碎响应重置,避免一直滴数据把命令吊住;旧 api/apiPost 行为保持不动。
    const timer = setTimeout(() => {
      finish(explainError('request_timeout', '路由预览请求超过 5000ms')); req.destroy();
    }, EXPLAIN_TIMEOUT_MS);
    // 已经收到响应头之后再断流,是"响应被截断",不能说成连不上——服务器中途 reset 时
    // req 的 error 常常先于 res 的 close 到达,只看 req.error 会把真实原因盖掉。
    // 一个字节响应头都没收到时也分两种:连不上(拒绝/找不到)与连上了但被对端 reset,
    // 前者该去查服务在不在跑,后者该去查它是不是刚重启,处理方法不同。
    req.on('error', err => {
      if (responded) return finish(explainError('response_aborted', '预览响应在收完前被中断'));
      const reset = ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(err && err.code);
      finish(reset
        ? explainError('connection_reset', '与本机路由预览接口的连接在读到头之前被中断(服务可能在处理中重启)')
        : explainError('request_failed', '无法连接本机路由预览接口'));
    });
    req.end(data);
  });
}

function printPreview(result) {
  if (!result.ok) console.log(`预览失败 [${result.error.code}]: ${result.error.message}`);
  // 分发只有"精确槽位"与"已登记模型"两条依据,没有兜底规则:不再打印 (兜底) 这种
  // 已经不存在的落点名字,只照服务端给的 via / 槽位 / 规则 id 原样显示。
  if (result.matched) {
    const m = result.matched;
    console.log(`命中: ${m.via}${m.ruleId ? ' ' + m.ruleId : ''}${m.slot ? '  槽位 ' + m.slot : ''}`);
  }
  if (result.selection) {
    const s = result.selection, p = s.predicted;
    console.log(`首选来源: ${s.source}  策略: ${s.strategy}  ${s.deterministic ? '当前快照可确定' : '不确定'}`);
    console.log(p ? `首选: ${p.providerName || p.providerId} (${p.providerId}) @ ${p.model || '(透传请求模型)'}`
      : `可选渠道: ${(s.candidates || []).join(' / ') || '(无)'}`);
    console.log(s.note);
  }
  for (const w of result.warnings || []) console.log(`提醒 [${w.code}]: ${w.message}`);
}

async function explainCmd(args, port) {
  const json = args.includes('--json');
  if (args.length === 1 && args[0] === '--help') return console.log(EXPLAIN_USAGE);
  try {
    const opts = explainArgs(args);
    let body = opts.body;
    if (opts.input !== undefined) {
      const text = await readExplainInput(opts.input);
      try { body = JSON.parse(text); }
      catch { throw explainError('invalid_input_json', '预览输入不是合法 JSON'); }
    }
    const result = await previewRequest(validateExplainInput(body), Number(port));
    if (json) console.log(JSON.stringify(result, null, 2)); else printPreview(result);
    if (!result.ok) process.exitCode = 1;
  } catch (e) {
    const result = { ok: false, error: { code: e.code || 'preview_failed', message: e.message } };
    if (json) console.log(JSON.stringify(result, null, 2));
    else { printPreview(result); if (e.code === 'invalid_arguments') console.log(EXPLAIN_USAGE); }
    process.exitCode = 1;
  }
}

module.exports = { explainCmd };
