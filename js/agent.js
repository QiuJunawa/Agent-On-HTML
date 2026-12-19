/* ============================================================
   agent.js · 配置 + 模型通信 + Agent 循环
   关键设计：
   1. system 只放静态提示词；可选运行时上下文追加到最后一条 user（利于前缀缓存）；
   2. 流式期间只回调增量，不做任何 DOM 全量重建（渲染交给 chat.js 节流）；
   3. 工具调度：只读并行、写操作串行；同轮同文件禁止 write+edit 混用；
   4. 预算硬控（轮数/工具次数/墙钟/成本），超限时补齐 tool 响应，避免 400；
   5. 上下文超限自动收紧预算重试一次。
   ============================================================ */
(function () {
  const AH = (window.AH = window.AH || {});
  const U = AH.util;

  const runtimeParams = new URLSearchParams(location.search);
  const autoPlugins = [];
  for (const raw of [...runtimeParams.getAll('plugins'), ...runtimeParams.getAll('plugin')]) {
    if (!raw) continue;
    for (const item of raw.split(',')) {
      const spec = item.trim();
      const valid = /^https?:\/\//i.test(spec) || /^[a-zA-Z0-9_.-]{1,60}$/.test(spec);
      if (valid && !autoPlugins.includes(spec)) autoPlugins.push(spec);
    }
  }
  if (!autoPlugins.length && runtimeParams.get('mcbridge') === '1') autoPlugins.push('mcbridge');

  AH.runtime = {
    inGame: runtimeParams.get('mcbridge') === '1',
    realHost: runtimeParams.get('real_host') === '1',
    side: runtimeParams.get('side') || '',
    hostOs: runtimeParams.get('host_os') || '',
    gameVersion: runtimeParams.get('game_version') || '',
    modVersion: runtimeParams.get('mod_version') || '',
    layout: runtimeParams.get('layout') || '',
    session: runtimeParams.get('session') || '',
    pair: runtimeParams.get('pair') || '',
    hint: runtimeParams.get('hint') || '',
    bridge: runtimeParams.get('bridge') || '',
    autoPlugins
  };

  /* ============================================================
     配置
     ============================================================ */
  const DEFAULT_SYSTEM = [
    'Your name is 小匣, and you are an AI Agent running in a browser. You have a virtual file system (VFS).',
    '',
    '## Private Syntax',
    '',
    '### execute_script',
    '- Batch operation tool',
    '- Assertions are written as `if (!condition) throw new Error("explanation")`',
    '',
    '### ref',
    '- The syntax is `[ref:/path:startLine-endLine]`. Its purpose is to reference content, which can be accepted by tools and restored to the original content.',
    '- If the *immediately preceding* character is a backslash (`\\`), i.e. `\\[ref:/path:startLine-endLine]`, its behavior is the same as C++\'s `\\\\`. A backslash further before it, such as `\\ [ref:/path:startLine-endLine]`, is not escaped.',
    '',
    '### deliver',
    '- The syntax is `[deliver:title | description | /file1, /file2]`, which generates a delivery card.',
    '',
    '## Working Principles',
    '1. Paths start with `/`, e.g. `/tmp/`.',
    '2. For unknown information, consult the knowledge base at `/knowledge/INDEX.md`; if it is still not there, explain why and terminate the task.',
    '3. When information is uncertain, such as "above," "previously," "this," or "that," use `ask_user` to clarify before taking the next step.',
    '4. In every non-summary turn, output in the body what you found and what you will do next; otherwise, the unreported results of that turn will be invisible.'
].join('\n');

  const DEFAULT_RUNTIME_TEMPLATE = '';

  const DEFAULTS = {
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-chat',
    vision: 'auto',
    visionRejected: [],
    temperature: 0.3,
    reasoning: '',
    agentMode: 'auto',
    profiles: [],
    activeProfile: -1,
    systemPrompt: DEFAULT_SYSTEM,
    runtimeTemplate: DEFAULT_RUNTIME_TEMPLATE,
    lazyTools: true,
    toolTimeoutSec: 120,
    maxCalls: 60,
    maxCost: 0,
    maxWall: 300,
    maxLoops: 16,
    maxOut: 0,
    maxParallel: 3,
    memory: true,
    titleGen: true,
    proxy: '',
    gitPlatform: 'github',
    gitRepo: '',
    gitToken: '',
    gitBranch: '',
    cloudBackend: 'giteeRepo',
    cloudUrl: '',
    cloudUser: '',
    cloudPass: '',
    cloudToken: '',
    cloudGistId: '',
    cloudFile: 'xiaohe-cloud.json',
    cloudGiteeRepo: '',
    cloudGiteeBranch: '',
    cloudGiteePath: 'xiaohe',
    cloudGiteeApi: 'https://gitee.com/api/v5',
    cloudIncludeSessions: true,
    cloudIncludeConfig: false,
    cloudLastAt: 0,
    theme: 'dark',
    fontSize: 15,
    fontUI: "'Comic Sans MS', 'Comic Neue', 'LXGW WenKai', 'Kaiti SC', serif",
    fontBody: "'Inter', 'Source Han Sans SC VF', 'Source Han Sans SC', 'Noto Sans SC', 'Noto Sans CJK SC', -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif",
    compact: false,
    sendKey: 'enter',
    hideSidebar: false,
    disabledTools: [],
    htmlCheckMs: 5000
  };

  const KEY = 'xiaohe_cfg_v1';
  const cfg = (AH.cfg = { data: { ...DEFAULTS }, _listeners: new Set() });

  cfg.load = function () {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        cfg.data = { ...DEFAULTS, ...obj };
        if (Array.isArray(cfg.data.disabledTools)) cfg.data.disabledTools = cfg.data.disabledTools.filter((n) => typeof n === 'string');
      }
    } catch (e) { console.warn('[cfg] 读取失败', e); }
    return cfg.data;
  };

  cfg.save = function () {
    try { localStorage.setItem(KEY, JSON.stringify(cfg.data)); }
    catch (e) { AH.ui && AH.ui.toast('设置保存失败（浏览器存储不可用）', 'err'); }
    for (const fn of cfg._listeners) { try { fn(cfg.data); } catch (e) {} }
  };

  cfg.get = (k) => cfg.data[k];
  cfg.set = (k, v) => { cfg.data[k] = v; cfg.save(); };
  cfg.patch = (obj) => { Object.assign(cfg.data, obj); cfg.save(); };
  cfg.on = (fn) => { cfg._listeners.add(fn); return () => cfg._listeners.delete(fn); };
  cfg.defaults = DEFAULTS;
  cfg.defaultSystem = DEFAULT_SYSTEM;
  cfg.defaultRuntimeTemplate = DEFAULT_RUNTIME_TEMPLATE;

  /* ============================================================
     计费（粗略估算，仅用于预算提示）
     ============================================================ */
  function pricing(model) {
    const m = String(model || '').toLowerCase();
    if (/(glm-4\.?7-flash|glm-4-flash|glm-4\.?5-air|qwen-turbo)/.test(m)) return { in: 0, out: 0 };
    if (/deepseek/.test(m) && /(pro|v4-pro)/.test(m)) return { in: 1.25, out: 3.75 };
    if (/deepseek/.test(m) && /reasoner/.test(m)) return { in: 0.28, out: 2.22 };
    if (/deepseek/.test(m) && /(chat|v3)/.test(m)) return { in: 0.14, out: 0.56 };
    if (/deepseek/.test(m)) return { in: 0.28, out: 1.11 };
    if (/(gpt-4o-mini|gpt-3\.5)/.test(m)) return { in: 0.15, out: 0.6 };
    if (/gpt-4o/.test(m)) return { in: 2.5, out: 10 };
    if (/(gpt-4|o1|o3)/.test(m)) return { in: 10, out: 30 };
    if (/haiku/.test(m)) return { in: 0.25, out: 1.25 };
    if (/claude/.test(m)) return { in: 3, out: 15 };
    if (/qwen-max/.test(m)) return { in: 2.4, out: 7.2 };
    if (/qwen-plus/.test(m)) return { in: 0.8, out: 2 };
    if (/(kimi|moonshot)/.test(m)) return { in: 0.6, out: 2.4 };
    return { in: 0.5, out: 1.5 };
  }
  function costOf(model, inTok, outTok) {
    const p = pricing(model);
    return (inTok / 1e6) * p.in + (outTok / 1e6) * p.out;
  }
  AH.agent = { pricing, costOf };

  /* ============================================================
     端点与请求体
     ============================================================ */
  function currentRequestConfig() {
    return {
      baseUrl: cfg.get('baseUrl'),
      apiKey: cfg.get('apiKey'),
      model: cfg.get('model'),
      temperature: cfg.get('temperature'),
      reasoning: cfg.get('reasoning'),
      maxOut: cfg.get('maxOut')
    };
  }

  /* 插件 beforeRequest 可通过 request/profile 为单次请求覆盖模型配置，
     不修改当前激活预设，也不影响其它并发对话。 */
  function resolveRequestConfig(override) {
    const base = currentRequestConfig();
    if (!override || typeof override !== 'object') return base;
    const out = Object.assign({}, base);
    if (override.profile != null && override.profile !== '') {
      const profiles = Array.isArray(cfg.get('profiles')) ? cfg.get('profiles') : [];
      let p = null;
      if (typeof override.profile === 'object') p = override.profile;
      else if (typeof override.profile === 'number' || /^\d+$/.test(String(override.profile))) p = profiles[Number(override.profile)];
      if (!p && typeof override.profile === 'string') {
        const name = override.profile;
        p = profiles.find((x) => x && x.name === name) || profiles.find((x) => x && x.model === name) || null;
      }
      if (p) {
        out.baseUrl = p.baseUrl || out.baseUrl;
        out.apiKey = p.apiKey != null ? p.apiKey : out.apiKey;
        out.model = p.model || out.model;
        out.temperature = Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : out.temperature;
        out.reasoning = p.reasoning || '';
        out.maxOut = Number(p.maxOut) || 0;
      }
    }
    for (const k of ['baseUrl', 'apiKey', 'model', 'temperature', 'reasoning', 'maxOut']) {
      if (override[k] !== undefined && override[k] !== null) out[k] = override[k];
    }
    return out;
  }

  function endpoint(reqCfg) {
    const rc = reqCfg || currentRequestConfig();
    const base = String(rc.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('尚未配置 API Base URL（设置 → 模型）');
    if (/\/chat\/completions$/.test(base)) return base;
    return base + '/chat/completions';
  }

  function isThinkingProvider(reqCfg) {
    const rc = reqCfg || currentRequestConfig();
    const url = String(rc.baseUrl || '').toLowerCase();
    return /deepseek|bigmodel|zhipu|dashscope|aliyuncs/.test(url);
  }

  function buildPayload(messages, tools, opts, reqCfg) {
    const rc = reqCfg || currentRequestConfig();
    const model = rc.model;
    if (!model) throw new Error('尚未配置模型名称');
    const payload = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true }
    };
    const reasoning = rc.reasoning;
    if (reasoning === 'disabled') {
      payload.temperature = Number(rc.temperature) || 0;
      if (isThinkingProvider(rc)) payload.thinking = { type: 'disabled' };
    } else if (reasoning) {
      payload.reasoning_effort = reasoning;
      if (isThinkingProvider(rc)) payload.thinking = { type: 'enabled' };
    }
    const userMax = Math.max(0, parseInt(rc.maxOut, 10) || 0);
    if (userMax > 0) payload.max_tokens = Math.min(userMax, 200000);
    if (tools && tools.length) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }
    if (opts && opts.noStream) {
      delete payload.stream;
      delete payload.stream_options;
    }
    return payload;
  }

  function headers(reqCfg) {
    const rc = reqCfg || currentRequestConfig();
    const h = { 'Content-Type': 'application/json' };
    const key = String(rc.apiKey || '').trim();
    if (key) h['Authorization'] = 'Bearer ' + key;
    return h;
  }

  /* ============================================================
     消息清洗 / 裁剪
     ============================================================ */
  function cleanText(s) { return U.cleanSurrogates(String(s == null ? '' : s)); }

  function sanitize(messages) {
    const out = [];
    const openIds = new Set();
    for (const raw of messages) {
      if (!raw || !raw.role) continue;
      const m = { role: raw.role };
      if (raw.role === 'tool') {
        if (!raw.tool_call_id || !openIds.has(raw.tool_call_id)) continue;
        m.tool_call_id = raw.tool_call_id;
        m.content = cleanText(raw.content);
        out.push(m);
        openIds.delete(raw.tool_call_id);
        continue;
      }
      // 上一组 tool_calls 还没配齐就遇到新消息：补齐占位，避免 400
      if (openIds.size) {
        for (const id of [...openIds]) {
          out.push({ role: 'tool', tool_call_id: id, content: '（未执行：上下文已切换）' });
          openIds.delete(id);
        }
      }
      if (Array.isArray(raw.content)) {
        m.content = raw.content.map((p) => {
          if (!p || !p.type) return null;
          if (p.type === 'text') return { type: 'text', text: cleanText(p.text) };
          if (p.type === 'image_url' && p.image_url && p.image_url.url) return { type: 'image_url', image_url: { url: p.image_url.url } };
          return null;
        }).filter(Boolean);
      } else m.content = cleanText(raw.content);
      if (raw.tool_calls && raw.tool_calls.length) {
        m.tool_calls = raw.tool_calls.map((tc, i) => {
          const id = tc.id || 'call_' + Date.now().toString(36) + '_' + i;
          openIds.add(id);
          return { id, type: 'function', function: { name: tc.function && tc.function.name || '', arguments: cleanText(tc.function && tc.function.arguments || '{}') } };
        });
        if (cfg.get('reasoning') !== 'disabled') m.reasoning_content = '';
      } else if (!m.content && raw.role === 'assistant') {
        continue;
      }
      out.push(m);
    }
    for (const id of openIds) out.push({ role: 'tool', tool_call_id: id, content: '（未执行：本轮结束）' });
    return out;
  }

  function truthyTemplateValue(v) {
    return Boolean(v);
  }

  function renderRuntimeTemplate(tpl, vars) {
    let text = String(tpl || '');
    let changed = true;
    while (changed) {
      changed = false;
      text = text.replace(/\{\{#([\w.-]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (m, key, inner) => {
        changed = true;
        return truthyTemplateValue(vars[key]) ? inner : '';
      });
    }
    text = text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, key) => (vars[key] == null ? '' : String(vars[key])));
    return text.split('\n').map((x) => x.trimEnd()).filter((x) => x.trim());
  }

  function buildMessages(conv, vars, tighten, inject, pluginParts) {
    const budget = (Number(cfg.get('contextTokens')) || 90000) * (tighten || 1);
    let total = 0;
    let cut = 0;
    for (let i = conv.length - 1; i >= 0; i--) {
      total += U.estimateMsgTokens(conv[i]);
      if (total > budget) { cut = i + 1; break; }
    }
    while (cut < conv.length && conv[cut] && (conv[cut].role === 'tool' || (conv[cut].role === 'assistant' && conv[cut].tool_calls))) cut++;
    const kept = conv.slice(cut);
    const dropped = cut;
    vars.dropped = dropped;
    const topSystem = (inject && Array.isArray(inject.topSystem))
      ? inject.topSystem.filter((m) => m && m.role === 'system' && typeof m.content === 'string' && m.content.trim())
      : [];
    const messages = [{ role: 'system', content: cleanText(cfg.get('systemPrompt') || DEFAULT_SYSTEM) }, ...topSystem, ...kept];
    const dynamicParts = renderRuntimeTemplate(cfg.get('runtimeTemplate') || DEFAULT_RUNTIME_TEMPLATE, vars);
    if (Array.isArray(pluginParts)) {
      for (const part of pluginParts) if (typeof part === 'string' && part.trim()) dynamicParts.push(part.trim());
    }

    // 插件注入：before 放在用户原文之前，after 放在运行时上下文之后，
    // system 是独立 system 消息，插在最后一条 user 之后（如 afterUserMessage 钩子）。
    const before = (inject && Array.isArray(inject.before)) ? inject.before.filter((x) => typeof x === 'string' && x) : [];
    const after = (inject && Array.isArray(inject.after)) ? inject.after.filter((x) => typeof x === 'string' && x) : [];
    const injectedSystem = (inject && Array.isArray(inject.system))
      ? inject.system.filter((m) => m && m.role === 'system' && typeof m.content === 'string' && m.content.trim())
      : [];
    const beforeText = before.join('\n');

    const dynParts = dynamicParts.filter(Boolean);
    const dyn = dynParts.length ? '<runtime_context>\n' + dynParts.join('\n') + '\n</runtime_context>' : '';
    const tail = [dyn, after.join('\n')].filter(Boolean).join('\n\n');
    const suffix = tail ? '\n\n' + tail : '';

    const last = messages[messages.length - 1];
    if (last && last.role === 'user' && !last.tool_calls) {
      if (typeof last.content === 'string') {
        messages[messages.length - 1] = { role: 'user', content: (beforeText ? beforeText + '\n\n' : '') + last.content + suffix };
      } else if (Array.isArray(last.content)) {
        const head = beforeText ? [{ type: 'text', text: beforeText + '\n\n' }] : [];
        const tailPart = tail ? [{ type: 'text', text: '\n\n' + tail }] : [];
        messages[messages.length - 1] = { role: 'user', content: [...head, ...last.content, ...tailPart] };
      } else if (beforeText || tail) {
        messages.push({ role: 'user', content: (beforeText ? beforeText + '\n\n' : '') + tail });
      }
    } else if (beforeText || tail) {
      messages.push({ role: 'user', content: (beforeText ? beforeText + '\n\n' : '') + tail });
    }
    if (injectedSystem.length) messages.push(...injectedSystem);
    return sanitize(messages);
  }

  /* ============================================================
     流式请求
     ============================================================ */
  async function streamChat(run) {
    // 视觉降级时用剔除图片的副本，绝不改动 run.conv（否则存档里的图片会永久丢失）
    const conv = run.visionDemoted ? stripImages(run.conv) : run.conv;
    const signal = run.signal;
    if (signal && signal.aborted) throw new Error('__STOPPED__');

    const tools = run.useTools ? AH.tools.buildSpecs(run) : null;

    // 可选运行时上下文：配置模板后放在 messages 末尾，system 保持稳定；模板与占位符可在设置里修改。
    const runtimeVars = {
      time: U.nowText(),
      model: cfg.get('model') || '',
      session: run.session && run.session.filePath || '',
      memory: (run.memHits && run.memHits.length)
        ? run.memHits.map((x, i) => (i + 1) + '. ' + x.m.text).join('\n')
        : '',
      agentMode: !!run.useTools,
      chatMode: !run.useTools,
      lazyTools: !!run.useTools && cfg.get('lazyTools') !== false,
      visionDemoted: run.vision === false && !!run.visionDemoted,
      attachments: (run.attachments && run.attachments.length)
        ? run.attachments.map((a) => '- ' + a.path + (a.isDir ? '（目录）' : a.isImage ? '（图片）' : '（已存入 VFS，可 read_file）')).join('\n')
        : '',
      dropped: 0
    };
    const pluginParts = [];

    const inject = (AH.plugins && AH.plugins.collectInject)
      ? await AH.plugins.collectInject({ run, conv, vars: runtimeVars, parts: pluginParts })
      : null;
    const reqCfg = resolveRequestConfig(inject && inject.request);
    run._lastModel = reqCfg.model;
    const messages = buildMessages(conv, runtimeVars, run.tighten, inject, pluginParts);
    const payload = buildPayload(messages, tools, null, reqCfg);

    if (run.hooks && run.hooks.status) run.hooks.status(tools ? '正在请求模型（Agent 模式）…' : '正在请求模型…');

    let resp;
    const ctrl = new AbortController();
    const connectTimer = setTimeout(() => ctrl.abort(), 120000);
    if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    const t0 = Date.now();
    try {
      resp = await fetch(endpoint(reqCfg), {
        method: 'POST',
        headers: headers(reqCfg),
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
    } catch (e) {
      clearTimeout(connectTimer);
      if (e.name === 'AbortError') {
        if (signal && signal.aborted) throw new Error('__STOPPED__');
        throw new Error('请求超时（2 分钟没有响应）');
      }
      throw new Error('网络请求失败：' + (e && e.message || e) + '\n可能是 Base URL 不正确，或服务商不允许浏览器直连（CORS）。');
    }
    clearTimeout(connectTimer);

    if (!resp.ok) {
      let detail = '';
      try { detail = await resp.text(); } catch (e) {}
      let hint = '';
      if (resp.status === 401) hint = '\n→ 检查 API Key 是否正确、是否过期。';
      else if (resp.status === 404) hint = '\n→ 检查 Base URL（是否少了 /v1）与模型名称。';
      else if (resp.status === 429) hint = '\n→ 触发限流或额度不足，稍后重试。';
      throw new Error('API 返回 ' + resp.status + ' ' + resp.statusText + hint + '\n' + U.cut(detail, 800));
    }

    if (run.hooks && run.hooks.status) run.hooks.status('正在接收回复…');

    /* 非流式兜底（某些代理不返回 body 流） */
    if (!resp.body) {
      const raw = await resp.text();
      let j;
      try { j = JSON.parse(raw); } catch (e) { throw new Error('解析响应失败：' + U.cut(raw, 500)); }
      if (j.error) throw new Error('API 错误：' + (j.error.message || JSON.stringify(j.error)));
      const choice = j.choices && j.choices[0];
      if (!choice || !choice.message) throw new Error('API 返回了空响应');
      const msg = choice.message;
      const calls = (msg.tool_calls || []).map((tc, i) => ({
        id: tc.id || 'call_' + t0.toString(36) + '_' + i,
        type: 'function',
        function: { name: tc.function && tc.function.name || '', arguments: tc.function && tc.function.arguments || '{}' }
      }));
      if (run.hooks && run.hooks.delta) run.hooks.delta(msg.content || '', msg.reasoning_content || '');
      return { content: msg.content || '', thinking: msg.reasoning_content || '', toolCalls: calls, usage: j.usage || null, finishReason: choice.finish_reason || null };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const stashPartial = () => {
      if (content.trim() || thinking.trim()) {
        const msg = { role: 'assistant', content };
        if (thinking) msg._thinking = thinking;
        run.conv.push(msg);
      }
    };
    let buffer = '';
    let content = '';
    let thinking = '';
    let usage = null;
    let finishReason = null;
    let sawDone = false;
    let gotData = false;
    const toolAcc = [];
    const READ_IDLE = 90000;

    const flushLines = (lines) => {
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        gotData = true;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') { sawDone = true; continue; }
        let j;
        try { j = JSON.parse(data); } catch (e) { continue; }
        if (j.error) throw new Error('API 错误：' + (j.error.message || JSON.stringify(j.error)));
        if (j.usage) usage = j.usage;
        const ch = j.choices && j.choices[0];
        if (!ch) continue;
        if (ch.finish_reason) finishReason = ch.finish_reason;
        const d = ch.delta || {};
        if (d.reasoning_content) {
          thinking += d.reasoning_content;
          if (run.hooks && run.hooks.delta) run.hooks.delta(content, thinking);
        }
        if (d.content) {
          let piece = d.content;
          if (Array.isArray(piece)) piece = piece.map((p) => (p && p.text) || '').join('');
          content += piece;
          if (run.hooks && run.hooks.delta) run.hooks.delta(content, thinking);
        }
        if (d.tool_calls) {
          for (const tc of d.tool_calls) {
            const idx = tc.index != null ? tc.index : 0;
            if (!toolAcc[idx]) toolAcc[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
            const slot = toolAcc[idx];
            if (tc.id) slot.id = tc.id;
            if (tc.function) {
              if (tc.function.name) slot.function.name = String(tc.function.name);
              if (tc.function.arguments) slot.function.arguments += String(tc.function.arguments);
            }
            if (run.hooks && run.hooks.toolDelta) run.hooks.toolDelta(idx, slot.function.name, slot.function.arguments);
          }
        }
        if (j.usage && run.hooks && run.hooks.usage) run.hooks.usage(j.usage);
      }
    };

    let abortReject = null;
    const abortPromise = new Promise((_, rej) => { abortReject = rej; });
    abortPromise.catch(() => {});
    if (signal) signal.addEventListener('abort', () => abortReject(new Error('__ABORT__')), { once: true });
    while (true) {
      if (signal && signal.aborted) {
        stashPartial();
        try { reader.cancel(); } catch (e) {}
        throw new Error('__STOPPED__');
      }
      let result;
      let idleTimer = null;
      try {
        result = await Promise.race([
          reader.read(),
          abortPromise,
          new Promise((_, rej) => { idleTimer = setTimeout(() => rej(new Error('__IDLE__')), READ_IDLE); })
        ]);
        clearTimeout(idleTimer);
      } catch (e) {
        clearTimeout(idleTimer);
        if (signal && signal.aborted) {
          stashPartial();
          throw new Error('__STOPPED__');
        }
        if (e.message === '__IDLE__') {
          content += '\n\n[⚠ 流式读取超时：90 秒没有收到数据，已保留现有内容]';
          break;
        }
        if (e.message === '__ABORT__') throw new Error('__STOPPED__');
        throw e;
      }
      const { done, value } = result;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      flushLines(lines);
    }

    if (buffer.trim()) {
      if (!gotData) {
        // 整体 JSON 兜底
        try {
          const j = JSON.parse(buffer.trim());
          const ch = j.choices && j.choices[0];
          if (ch && ch.message) {
            content = ch.message.content || content;
            thinking = ch.message.reasoning_content || thinking;
            (ch.message.tool_calls || []).forEach((tc, i) => {
              toolAcc[i] = { id: tc.id || '', type: 'function', function: { name: tc.function && tc.function.name || '', arguments: tc.function && tc.function.arguments || '{}' } };
            });
            usage = j.usage || usage;
          }
        } catch (e) { /* 忽略 */ }
      } else flushLines([buffer]);
    }

    const calls = toolAcc.filter(Boolean).map((tc, i) => ({
      id: tc.id || 'call_' + t0.toString(36) + '_' + i,
      type: 'function',
      function: { name: tc.function.name, arguments: tc.function.arguments || '{}' }
    })).filter((tc) => tc.function.name);

    // 去重（部分代理会重发同一段流）
    const seen = new Set();
    const unique = [];
    for (const tc of calls) {
      const sig = tc.id + '|' + tc.function.name + '|' + tc.function.arguments;
      if (seen.has(sig)) continue;
      seen.add(sig); unique.push(tc);
    }

    let diag = '';
    if (finishReason === 'length') diag = '\n\n[⚠ 输出达到 max_tokens 上限被截断，可在设置里调大输出上限]。';
    else if (finishReason === 'content_filter') diag = '\n\n[⚠ 输出被内容过滤中断]。';
    else if (gotData && !sawDone && !finishReason) diag = '\n\n[⚠ 流被提前关闭（未收到 [DONE]），已保留现有内容]。';
    if (diag) content += diag;

    if (!content.trim() && !unique.length && !thinking.trim()) {
      throw new Error('API 返回空响应（无正文、无工具调用）。检查模型名称、Base URL 或该模型是否支持 stream。');
    }

    return { content, thinking, toolCalls: unique, usage, finishReason };
  }

  AH.agent.streamChat = streamChat;

  /* ============================================================
     工具调度
     ============================================================ */
  async function executeBatch(run, toolCalls, emit) {
    const results = new Map();
    const readOnly = [];
    const writes = [];
    const blocked = new Set();

    // 同轮同文件 write + edit 混用：整写会抹掉编辑，直接拦截
    const writePaths = new Set();
    const editPaths = new Set();
    for (const tc of toolCalls) {
      try {
        const a = JSON.parse(tc.function.arguments || '{}');
        if (['write_file', 'append_file'].includes(tc.function.name)) writePaths.add(U.normPath(a.path || ''));
        if (tc.function.name === 'edit_file') editPaths.add(U.normPath(a.path || ''));
      } catch (e) {}
    }
    for (const p of writePaths) {
      if (!editPaths.has(p)) continue;
      for (const tc of toolCalls) {
        try {
          const a = JSON.parse(tc.function.arguments || '{}');
          if (U.normPath(a.path || '') === p && ['write_file', 'append_file', 'edit_file'].includes(tc.function.name)) blocked.add(tc.id);
        } catch (e) {}
      }
    }

    for (const tc of toolCalls) {
      if (AH.tools.isReadOnly(tc.function.name) && !blocked.has(tc.id)) readOnly.push(tc);
      else writes.push(tc);
    }

    const ctxFor = (tc, signal) => ({
      run,
      signal: signal || run.signal,
      callId: tc.id,
      confirm: (o) => AH.ui.confirm(o)
    });

    const execOne = async (tc) => {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) {
        const msg = '工具参数不是合法 JSON：' + U.cut(tc.function.arguments, 200);
        emit.finish(tc.id, false, msg);
        results.set(tc.id, msg);
        return;
      }
      if (blocked.has(tc.id)) {
        const msg = '⚠️ 调度层拦截：同一轮内对同一文件同时使用 write_file / edit_file。请拆成两轮。';
        emit.finish(tc.id, false, msg);
        results.set(tc.id, msg);
        return;
      }
      if (run.signal && run.signal.aborted) {
        results.set(tc.id, '用户已停止');
        emit.finish(tc.id, false, '用户已停止');
        return;
      }
      emit.start(tc.id, args);
      const started = performance.now();
      const timeoutMs = Math.max(10, Number(cfg.get('toolTimeoutSec')) || 120) * 1000;
      const NO_BG = new Set(['read_file', 'list_files', 'search_files', 'todo_list', 'task_status', 'undo_list', 'tools_expand', 'wait', 'run_js', 'check_code']);
      const taskCtrl = new AbortController();
      let unlinkRun = null;
      if (run.signal) {
        if (run.signal.aborted) taskCtrl.abort();
        else {
          unlinkRun = () => taskCtrl.abort();
          run.signal.addEventListener('abort', unlinkRun, { once: true });
        }
      }
      let outcome;
      let finishMeta = null;
      try {
        const exec = AH.tools.execute(tc.function.name, args, ctxFor(tc, taskCtrl.signal));
        exec.catch(() => {});
        if (NO_BG.has(tc.function.name)) {
          outcome = await exec;
          if (unlinkRun) run.signal.removeEventListener('abort', unlinkRun);
        } else {
          let timer;
          let onAbort = null;
          outcome = await Promise.race([
            exec,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve('__TIMEOUT__'), timeoutMs);
              if (run.signal) {
                onAbort = () => { clearTimeout(timer); resolve('__ABORTED__'); };
                run.signal.addEventListener('abort', onAbort, { once: true });
              }
            })
          ]);
          clearTimeout(timer);
          if (onAbort && run.signal) run.signal.removeEventListener('abort', onAbort);
          if (outcome === '__TIMEOUT__') {
            const taskId = AH.taskRegistry.start(tc.function.name, args);
            const rec = AH.taskRegistry.map.get(taskId);
            if (rec && run.session) rec.sessionId = run.session.id;
            AH.taskRegistry.attach(taskId, () => taskCtrl.abort());
            const finishBackground = (ok, value, error) => {
              AH.taskRegistry.finish(taskId, ok ? value : '', error);
              const t = AH.taskRegistry.map.get(taskId);
              const cancelled = !!(t && t.status === 'cancelled');
              const text = cancelled ? '已取消' : ok ? String(value == null ? '' : value) : '工具执行失败：' + (error && error.message ? error.message : error);
              if (emit && emit.finish) emit.finish(tc.id, ok && !cancelled, text, performance.now() - started, { backgroundDone: true, cancelled, taskId });
            };
            exec.then((r) => finishBackground(true, r))
              .catch((e) => finishBackground(false, '', e))
              .finally(() => { if (unlinkRun && run.signal) run.signal.removeEventListener('abort', unlinkRun); });
            outcome = '⏳ 工具 ' + tc.function.name + ' 超过 ' + Math.round(timeoutMs / 1000) + ' 秒，已转后台运行。\n任务 ID：' + taskId + '\n稍后用 task_status 查询（会持续监测最多 20 秒直到完成）。';
            finishMeta = { background: true, taskId };
          } else {
            if (unlinkRun && run.signal) run.signal.removeEventListener('abort', unlinkRun);
            if (outcome === '__ABORTED__') { outcome = '用户已停止'; finishMeta = { cancelled: true }; }
          }
        }
        results.set(tc.id, String(outcome == null ? '' : outcome));
        emit.finish(tc.id, true, results.get(tc.id), performance.now() - started, finishMeta);
      } catch (e) {
        if (unlinkRun && run.signal) run.signal.removeEventListener('abort', unlinkRun);
        const msg = '工具执行失败：' + (e && e.message ? e.message : e);
        results.set(tc.id, msg);
        emit.finish(tc.id, false, msg, performance.now() - started);
      }
    };

    // 只读并行（并发 4），写操作严格串行
    const RO_CONCURRENCY = 4;
    let roIndex = 0;
    const workers = Array.from({ length: Math.min(RO_CONCURRENCY, readOnly.length) }, async () => {
      while (roIndex < readOnly.length) {
        const tc = readOnly[roIndex++];
        await execOne(tc);
      }
    });
    await Promise.all(workers);
    for (const tc of writes) await execOne(tc);

    return toolCalls.map((tc) => ({ tc, result: results.get(tc.id) || '（无结果）' }));
  }

  AH.agent.executeBatch = executeBatch;

  /* ============================================================
     Agent 循环
     ============================================================ */
  async function runAgent(run) {
    const conv = run.conv;
    const maxLoops = Math.max(1, Number(cfg.get('maxLoops')) || 16);
    const budget = { start: Date.now(), calls: 0, inTok: 0, outTok: 0, cost: 0 };
    // 撤销栈与结果去重都按 run 隔离：多个对话并行时不互相污染
    AH.tools.UNDO.beginFor(run);
    run._seenResults = new Map();
    let loops = 0;
    let lastRound = null;

    while (loops < maxLoops) {
      if (run.signal && run.signal.aborted) throw new Error('__STOPPED__');

      // 预算检查（在新请求之前，确保没有待配对的工具调用）
      const over = checkBudget(budget);
      if (over.length) {
        await settleDanglingTools(conv, '预算超限，未执行');
        AH.tools.UNDO.commitFor(run);
        run.hooks.error('⛔ 已停止：' + over.join('；') + '。本轮完成 ' + loops + ' 次模型调用。');
        return;
      }

      loops++;
      if (run.hooks.roundStart) run.hooks.roundStart(loops);
      let round;
      let overflowRetried = false;
      let visionRetried = false;
      while (!round) {
        try {
          round = await streamChat(run);
        } catch (e) {
          if (e.message === '__STOPPED__') throw e;
          if (!visionRetried && isImageRejected(e)) {
            visionRetried = true;
            demoteVision(run, run._lastModel || cfg.get('model'));
            run.hooks.error('⚠ 服务端拒绝了图片内容，已移除图片并以纯文本重试一次。可在设置 → 模型 → 图片输入 调整。');
            continue;
          }
          if (!overflowRetried && isOverflow(e)) {
            overflowRetried = true;
            run.tighten = (run.tighten || 1) * 0.55;
            run.hooks.error('⚠ 上下文超限，已临时收紧本轮上下文预算后重试一次。');
            continue;
          }
          throw e;
        }
      }
      lastRound = round;

      if (round.usage) {
        const inTok = round.usage.prompt_tokens || round.usage.input_tokens || 0;
        const outTok = round.usage.completion_tokens || round.usage.output_tokens || 0;
        budget.inTok += inTok;
        budget.outTok += outTok;
        budget.cost += costOf(run._lastModel || cfg.get('model'), inTok, outTok);
        run.usage = run.usage || { inTok: 0, outTok: 0, cost: 0 };
        run.usage.inTok += inTok;
        run.usage.outTok += outTok;
        run.usage.cost += costOf(run._lastModel || cfg.get('model'), inTok, outTok);
        if (run.hooks.usage) run.hooks.usage(run.usage);
      }

      const content = round.content || '';
      const toolCalls = round.toolCalls || [];

      if (toolCalls.length) {
        const cleanCalls = toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments || '{}' } }));
        const assistantMsg = { role: 'assistant', content, tool_calls: cleanCalls };
        if (round.thinking) assistantMsg._thinking = round.thinking;
        conv.push(assistantMsg);

        budget.calls += toolCalls.length;
        run.hooks.assistantDone(content, round.thinking);
        if (AH.plugins && AH.plugins.runHook) {
          await AH.plugins.runHook('afterAssistantMessage', { run, content, thinking: round.thinking, toolCalls });
        }

        if (run.hooks.toolsReady) run.hooks.toolsReady(toolCalls);
        const results = await executeBatch(run, toolCalls, {
          start: (id, args) => run.hooks.toolStart && run.hooks.toolStart(id, args),
          finish: (id, ok, text, ms) => run.hooks.toolFinish && run.hooks.toolFinish(id, ok, text, ms)
        });

        for (const r of results) {
          const text = await trimToolResult(r.result, conv, run);
          conv.push({ role: 'tool', tool_call_id: r.tc.id, content: text });
        }

        if (run.awaitUser) break;

        if (run.signal && run.signal.aborted) throw new Error('__STOPPED__');
        continue;
      }

      // 没有工具调用：本轮结束
      const msg = { role: 'assistant', content };
      if (round.thinking) msg._thinking = round.thinking;
      conv.push(msg);
      run.hooks.assistantDone(content, round.thinking);
      if (AH.plugins && AH.plugins.runHook) {
        await AH.plugins.runHook('afterAssistantMessage', { run, content, thinking: round.thinking, toolCalls: [] });
      }
      break;
    }

    if (loops >= maxLoops && !run.awaitUser) {
      run.hooks.error('⚠ 达到最大工具循环次数（' + maxLoops + '），任务可能未完成。可在设置 → Agent 调大。');
    }
    AH.tools.UNDO.commitFor(run);
  }

  function checkBudget(b) {
    const over = [];
    const maxCalls = Number(cfg.get('maxCalls')) || 0;
    if (maxCalls > 0 && b.calls >= maxCalls) over.push('工具调用达上限 ' + maxCalls);
    const maxWall = Number(cfg.get('maxWall')) || 0;
    if (maxWall > 0 && (Date.now() - b.start) / 1000 >= maxWall) over.push('耗时达上限 ' + maxWall + 's');
    const maxCost = Number(cfg.get('maxCost')) || 0;
    if (maxCost > 0 && b.cost >= maxCost) over.push('成本达上限 $' + maxCost);
    return over;
  }

  /* 视觉降级支持：把对话副本里的图片换成文字，原对话保持不变 */
  function stripImages(conv) {
    return conv.map((m) => {
      if (!m || !Array.isArray(m.content)) return m;
      const parts = m.content.filter((p) => !(p && p.type === 'image_url'));
      if (!parts.length) parts.push({ type: 'text', text: '（图片已省略）' });
      return Object.assign({}, m, { content: parts });
    });
  }

  function isImageRejected(e) {
    const s = String((e && e.message) || e).toLowerCase();
    if (/__stopped__/.test(s)) return false;
    const mentionsImage = /image|vision|multimodal|图像|图片/.test(s);
    if (!mentionsImage) return false;
    return /invalid|unsupported|not support|not allowed|does not support|reject|unknown variant|400|bad request|拒绝|不支持|content_type|content type/.test(s);
  }

  function demoteVision(run, model) {
    run.vision = false;
    run.visionDemoted = true;
    try {
      if (AH.chat && AH.chat.markVisionUnsupported) AH.chat.markVisionUnsupported(model);
    } catch (e) { /* 记录失败不影响本次重试 */ }
  }

  function isOverflow(e) {
    const s = String(e && e.message || e).toLowerCase();
    return /context length|context_length|too long|maximum context|上下文超|token.*(超过|上限)/.test(s) && !/401|403|404|429/.test(s);
  }

  async function settleDanglingTools(conv, text) {
    const declared = new Set();
    for (const m of conv) {
      if (m.role === 'assistant' && m.tool_calls) m.tool_calls.forEach((tc) => declared.add(tc.id));
    }
    for (const id of declared) if (!conv.some((m) => m.role === 'tool' && m.tool_call_id === id)) conv.push({ role: 'tool', tool_call_id: id, content: text });
  }

  /* 工具结果入上下文前压缩 + 去重（去重表按 run 隔离，避免跨对话误判） */
  async function trimToolResult(text, conv, run) {
    const s = String(text == null ? '' : text);
    if (s.length <= 30000) return s;
    const head = U.cut(s, 22000);
    const tail = s.slice(-6000);
    const pruned = head + '\n\n…（工具结果过长，中间已省略 ' + (s.length - 28000) + ' 字符）…\n\n' + tail;
    // 完全相同的大结果只保留一次，其余用占位符（避免重复读同一文件烧 token）
    if (s.length > 3000) {
      if (!run._seenResults) run._seenResults = new Map();
      const h = U.hash(s);
      const prev = run._seenResults.get(h);
      if (prev != null) return '[与第 ' + prev + ' 条工具结果完全相同，已省略]';
      run._seenResults.set(h, conv.filter((m) => m.role === 'tool').length + 1);
    }
    return pruned;
  }

  /* ============================================================
     标题生成（一次小请求）
     ============================================================ */
  async function generateTitle(session) {
    if (!cfg.get('titleGen')) return null;
    const conv = Array.isArray(session) ? session : (session && session.conv) || [];
    const text = conv.filter((m) => m.role === 'user').slice(0, 1).map((m) => typeof m.content === 'string' ? m.content : '').join('').trim();
    if (!text) return null;
    const key = String(cfg.get('apiKey') || '').trim();
    if (!key) return null;
    try {
      const payload = {
        model: cfg.get('model'),
        messages: [
          { role: 'system', content: '你是对话标题生成器。根据用户这句话提炼一个简洁中文标题：概括主题，不要复述整句问题，不要解释、前后缀、引号或序号；标题控制在 6–14 个汉字，最长不超过 20 个。只输出标题本身。' },
          { role: 'user', content: U.cut(text, 600) }
        ],
        max_tokens: 64,
        temperature: 0.35,
        stream: false
      };
      if (isThinkingProvider()) payload.thinking = { type: 'disabled' };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const resp = await fetch(endpoint(), { method: 'POST', headers: headers(), body: JSON.stringify(payload), signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) return null;
      const j = await resp.json();
      const raw = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
      let title = String(raw || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
      title = title.replace(/^[#>\-\*•·\d.、\s]+/, '').replace(/["“”'《》【】\s]+/g, ' ').trim();
      title = title.replace(/[。.!！?？:：,，、；;]+$/, '');
      title = title.replace(/[*#`•·_\-]+$/g, '').trim();
      if (!title) return null;
      return title;
    } catch (e) { return null; }
  }

  AH.agent.run = runAgent;
  AH.agent.generateTitle = generateTitle;
  AH.agent.DEFAULT_SYSTEM = DEFAULT_SYSTEM;
  AH.agent.DEFAULT_RUNTIME_TEMPLATE = DEFAULT_RUNTIME_TEMPLATE;
})();
