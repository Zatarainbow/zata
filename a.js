// ==UserScript==
// @name         Gemini Corner Chat
// @namespace    https://tampermonkey.net/
// @version      2.4.0
// @description  Bảng chat Gemini gọn nhẹ ở góc màn hình: hỗ trợ streaming SSE, hiển thị công thức toán, dán ảnh (Ctrl+V) và đọc trang web.
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      aiplatform.googleapis.com
// @connect      generativelanguage.googleapis.com
// @noframes
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const HOST_ID = 'gm-gemini-chat-host';
  if (document.getElementById(HOST_ID)) return;

  const API_KEY = 'AQ.Ab8RN6Jdrxw-Rf0KOEUvdZNvwlUDkw_zSe93BoA6WXlP6Our_'g';
  const MAX_PAGE_CHARS = 12000;
  const MAX_IMAGES = 4;
  const MAX_IMAGE_BYTES = 400 * 1024;
  const MAX_IMAGE_DIM = 1280;
  const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const STORAGE_MODEL_KEY = 'gemini_model';
  const STORAGE_FAST_KEY = 'gemini_fast_mode';
  const STORAGE_PROVIDER_KEY = 'gemini_provider';
  const DEFAULT_MODEL = 'gemini-3.8-flash';

  const MODEL_GROUPS = [
    {
      label: 'Gemini 4',
      models: [
        'gemini-4-hydrogen',
        'gemini-4-neon',
        'gemini-4-carbon'
      ]
    },
    {
      label: 'Gemini 3 / 3.1 / 3.8',
      models: [
        'gemini-3.8-flash',
        'gemini-3.8-flash-lite',
        'gemini-3.1-pro-preview',
        'gemini-3.1-flash-lite-preview',
        'gemini-3-pro-preview',
        'gemini-3-flash-preview'
      ]
    }
  ];

  const VALID_MODELS = new Set(MODEL_GROUPS.flatMap((group) => group.models));
  const savedModel = String(GM_getValue(STORAGE_MODEL_KEY, DEFAULT_MODEL) || '').trim();
  let selectedModel = VALID_MODELS.has(savedModel) ? savedModel : DEFAULT_MODEL;
  if (savedModel && !VALID_MODELS.has(savedModel)) {
    GM_setValue(STORAGE_MODEL_KEY, selectedModel);
  }

  let fastMode = GM_getValue(STORAGE_FAST_KEY, true) !== false;
  let preferredProvider = String(GM_getValue(STORAGE_PROVIDER_KEY, '') || '');
  const noLowThinkingModels = new Set();

  let includePage = true;
  let isOpen = false;
  let isLoading = false;
  let history = [];
  let pendingImages = [];
  let lastSelection = '';
  let dismissSelection = false;
  let lastExtractedUrl = '';
  let pageSnapshot = { title: '', url: '', description: '', content: '', truncated: false };

  const el = (tag, attrs, children) => {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'checked' || k === 'disabled' || k === 'value') node[k] = v;
        else node.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        node.appendChild(typeof child === 'string' || typeof child === 'number'
          ? document.createTextNode(String(child))
          : child);
      }
    }
    return node;
  };

  const sparkleSvg = (size = 16) => {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M12 2L14.8 9.2L22 12L14.8 14.8L12 22L9.2 14.8L2 12L9.2 9.2L12 2Z');
    svg.appendChild(path);
    return svg;
  };

  // Image reader + fast compression for crisp low-latency vision uploads
  const readAsDataUrl = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Không thể đọc tệp ảnh.'));
    reader.readAsDataURL(file);
  });

  const downscaleDataUrl = (dataUrl) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxSide = Math.max(img.width, img.height) || 1;
      const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1;
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Không thể xử lý ảnh.'));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => reject(new Error('Tệp ảnh không hợp lệ.'));
    img.src = dataUrl;
  });

  const readImageFile = async (file) => {
    const rawDataUrl = await readAsDataUrl(file);
    const needsConvert = file.size > MAX_IMAGE_BYTES || !SUPPORTED_IMAGE_MIMES.has(file.type);
    const dataUrl = needsConvert ? await downscaleDataUrl(rawDataUrl) : rawDataUrl;
    const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const data = dataUrl.replace(/^data:[^;]+;base64,/, '');
    return { mimeType, data, dataUrl };
  };

  const extractClipboardImages = (clipboardData) => {
    const files = [];
    if (clipboardData?.items) {
      for (const item of clipboardData.items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && clipboardData?.files) {
      for (const f of clipboardData.files) {
        if (f.type.startsWith('image/')) files.push(f);
      }
    }
    return files;
  };

  // Smart webpage content extractor
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'CANVAS', 'AUDIO', 'VIDEO', 'OPTION', 'SELECT']);
  const CHROME_TAGS = new Set(['NAV', 'FOOTER', 'ASIDE']);
  const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'MAIN', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TR', 'DT', 'DD']);

  const walkDomText = (rootNode, skipChrome) => {
    const chunks = [];
    const visit = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.nodeValue) chunks.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.id === HOST_ID || SKIP_TAGS.has(node.tagName)) return;
      if (skipChrome && CHROME_TAGS.has(node.tagName)) return;
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return;
      if (node.style && node.style.display === 'none') return;
      if (node.tagName === 'BR' || node.tagName === 'HR') {
        chunks.push('\n');
        return;
      }
      const isBlock = BLOCK_TAGS.has(node.tagName);
      if (isBlock) chunks.push('\n');
      for (const child of node.childNodes) visit(child);
      if (isBlock) chunks.push('\n');
    };
    visit(rootNode);
    return chunks.join('').replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  const pickMainContainer = () => {
    let best = '';
    for (const sel of ['article', 'main', '[role="main"]']) {
      for (const node of document.querySelectorAll(sel)) {
        const text = walkDomText(node, false);
        if (text.length >= 300 && text.length > best.length) best = text;
      }
    }
    if (best.length >= 300) return best;
    const root = document.body || document.documentElement;
    if (!root) return '';
    const cleaned = walkDomText(root, true);
    return cleaned.length >= 200 ? cleaned : walkDomText(root, false);
  };

  const extractPageContext = (maxChars = MAX_PAGE_CHARS) => {
    const limit = Math.max(1000, Number(maxChars) || MAX_PAGE_CHARS);
    const metaEl = document.querySelector('meta[name="description"]') || document.querySelector('meta[property="og:description"]');
    const description = metaEl ? String(metaEl.getAttribute('content') || '').trim() : '';
    const rawText = pickMainContainer();
    const truncated = rawText.length > limit;
    const content = truncated
      ? rawText.slice(0, limit) + '\n\n[... Đã rút gọn ở mức ' + limit + ' ký tự ...]'
      : rawText;

    lastExtractedUrl = location.href;
    pageSnapshot = {
      title: document.title || '(Không có tiêu đề)',
      url: location.href,
      description,
      content,
      truncated
    };
    return pageSnapshot;
  };

  const copyText = (text, onDone) => {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(() => onDone?.(true)).catch(() => fallbackCopy(text, onDone));
      return;
    }
    fallbackCopy(text, onDone);
  };

  const fallbackCopy = (text, onDone) => {
    const ta = el('textarea', {
      value: text,
      style: { position: 'fixed', top: '-9999px', left: '-9999px', opacity: '0' }
    });
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    onDone?.(ok);
  };

  // Pure-DOM LaTeX Math Renderer (zero HTML string parsing)
  const MATH_SYMBOLS = {
    iiint: '∭', iint: '∬', oint: '∮', int: '∫', sum: '∑', prod: '∏',
    partial: '∂', nabla: '∇', infty: '∞',
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
    approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
    pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷', ast: '∗', circ: '∘',
    implies: '⇒', Rightarrow: '⇒', iff: '⇔', Leftrightarrow: '⇔',
    to: '→', rightarrow: '→', leftarrow: '←', mapsto: '↦',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
    cup: '∪', cap: '∩', forall: '∀', exists: '∃', nexists: '∄',
    emptyset: '∅', varnothing: '∅', land: '∧', lor: '∨', lnot: '¬', neg: '¬',
    ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮',
    angle: '∠', triangle: '△', perp: '⊥', parallel: '∥', degree: '°',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ρ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
    Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω'
  };

  const MATH_FUNCS = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'ln', 'log', 'lim', 'exp', 'max', 'min',
    'sup', 'inf', 'det', 'arg', 'deg', 'gcd', 'mod'
  ]);

  const BLACKBOARD_MAP = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼' };

  const renderMathSafe = (latexInput, isDisplay) => {
    const src = String(latexInput || '').trim();
    let i = 0;

    const skipWs = () => {
      while (i < src.length && /\s/.test(src[i])) i++;
    };

    const readRawBraced = () => {
      skipWs();
      if (src[i] !== '{') return '';
      i++;
      let depth = 1;
      const start = i;
      while (i < src.length && depth > 0) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
        if (depth > 0) i++;
      }
      const content = src.slice(start, i);
      if (src[i] === '}') i++;
      return content;
    };

    const readBracketedRaw = () => {
      skipWs();
      if (src[i] !== '[') return '';
      i++;
      const start = i;
      while (i < src.length && src[i] !== ']') i++;
      const content = src.slice(start, i);
      if (src[i] === ']') i++;
      return content;
    };

    const readCommandName = () => {
      i++;
      if (i >= src.length) return '';
      if (!/[a-zA-Z]/.test(src[i])) {
        return src[i++];
      }
      const start = i;
      while (i < src.length && /[a-zA-Z]/.test(src[i])) i++;
      return src.slice(start, i);
    };

    const parseAtom = () => {
      skipWs();
      if (i >= src.length) return null;
      const ch = src[i];

      if (ch === '{') {
        i++;
        const span = el('span');
        span.appendChild(parseSequence('}'));
        if (src[i] === '}') i++;
        return span;
      }

      if (ch !== '\\') {
        i++;
        if (ch === ',') return document.createTextNode(', ');
        if (ch === ';') return document.createTextNode('; ');
        if (ch === '-') return document.createTextNode('−');
        if (/[=+\-<>*/]/.test(ch)) {
          return el('span', { className: 'gm-math-op', textContent: ' ' + (ch === '-' ? '−' : ch) + ' ' });
        }
        return document.createTextNode(ch);
      }

      const cmdStart = i;
      const cmd = readCommandName();

      if (cmd === ',' || cmd === 'thinspace') return document.createTextNode('\u2009');
      if (cmd === ':' || cmd === ';') return document.createTextNode('\u2005');
      if (cmd === 'quad') return document.createTextNode('\u2003');
      if (cmd === 'qquad') return document.createTextNode('\u2003\u2003');
      if (cmd === '!') return document.createTextNode('');
      if (cmd === '\\') return el('br');
      if (cmd === '{' || cmd === '}' || cmd === '$' || cmd === '%' || cmd === '&' || cmd === '#') {
        return document.createTextNode(cmd);
      }
      if (cmd === '|') return document.createTextNode('‖');

      if (cmd === 'left' || cmd === 'right') {
        skipWs();
        if (src[i] === '.') {
          i++;
          return document.createTextNode('');
        }
        if (src[i] === '\\') {
          const delim = readCommandName();
          return document.createTextNode(delim === '{' || delim === '}' ? delim : (delim === '|' ? '‖' : (MATH_SYMBOLS[delim] || delim)));
        }
        if (i < src.length) return document.createTextNode(src[i++]);
        return document.createTextNode('');
      }

      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = parseGroupOrAtom();
        const den = parseGroupOrAtom();
        return el('span', { className: 'gm-frac' }, [
          el('span', { className: 'gm-frac-num' }, num),
          el('span', { className: 'gm-frac-den' }, den)
        ]);
      }

      if (cmd === 'sqrt') {
        const idxRaw = readBracketedRaw();
        const body = parseGroupOrAtom();
        const parts = [];
        if (idxRaw) parts.push(el('sup', { className: 'gm-sqrt-idx', textContent: idxRaw }));
        parts.push(el('span', { className: 'gm-sqrt-sign', textContent: '√' }));
        parts.push(el('span', { className: 'gm-sqrt-body' }, body));
        return el('span', { className: 'gm-sqrt' }, parts);
      }

      if (cmd === 'begin') {
        const env = readRawBraced().trim();
        const endToken = '\\end{' + env + '}';
        const endPos = src.indexOf(endToken, i);
        const bodyRaw = endPos >= 0 ? src.slice(i, endPos) : src.slice(i);
        i = endPos >= 0 ? endPos + endToken.length : src.length;
        const rows = bodyRaw.split(/\\\\/).map((r) => r.trim()).filter(Boolean);
        const rowNodes = rows.map((rowStr) => {
          const cells = rowStr.split('&').map((c) => renderMathSafe(c.trim(), false));
          const rowEl = el('div', { className: 'gm-cases-row' });
          cells.forEach((cellNode, cIdx) => {
            if (cIdx > 0) rowEl.appendChild(document.createTextNode('\u2003'));
            rowEl.appendChild(cellNode);
          });
          return rowEl;
        });
        if (env === 'cases') {
          return el('span', { className: 'gm-cases' }, [
            el('span', { className: 'gm-cases-brace', textContent: '{' }),
            el('span', { className: 'gm-cases-rows' }, rowNodes)
          ]);
        }
        return el('span', { className: 'gm-cases-rows' }, rowNodes);
      }

      if (cmd === 'text' || cmd === 'textrm' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'textbf' || cmd === 'operatorname') {
        const txt = readRawBraced();
        return el('span', {
          className: (cmd === 'mathbf' || cmd === 'textbf') ? 'gm-math-bold' : 'gm-math-text',
          textContent: txt
        });
      }

      if (cmd === 'mathbb') {
        const inner = readRawBraced().trim();
        const mapped = inner.split('').map((c) => BLACKBOARD_MAP[c] || c).join('');
        return el('span', { className: 'gm-math-text', textContent: mapped });
      }

      if (cmd === 'overline' || cmd === 'bar') {
        return el('span', { className: 'gm-math-over' }, parseGroupOrAtom());
      }

      if (cmd === 'vec' || cmd === 'hat') {
        const target = parseGroupOrAtom();
        return el('span', { className: 'gm-math-accent' }, [
          target,
          document.createTextNode(cmd === 'vec' ? '\u20D7' : '\u0302')
        ]);
      }

      if (MATH_FUNCS.has(cmd)) {
        return el('span', { className: 'gm-math-func', textContent: cmd });
      }

      if (MATH_SYMBOLS[cmd]) {
        const sym = MATH_SYMBOLS[cmd];
        const spaced = ['≤', '≥', '≠', '≈', '≡', '⇒', '⇔', '→', '←', '∈', '∉', '⊂', '⊆', '⊃', '⊇', '±', '∓', '×', '÷'].includes(sym);
        if (!spaced) return document.createTextNode(sym);
        return document.createTextNode((cmdStart > 0 ? ' ' : '') + sym + (i < src.length ? ' ' : ''));
      }

      return document.createTextNode(cmd);
    };

    const parseGroupOrAtom = () => {
      skipWs();
      if (i >= src.length) return document.createTextNode('');
      if (src[i] === '{') {
        i++;
        const frag = parseSequence('}');
        if (src[i] === '}') i++;
        return frag;
      }
      return parseAtom() || document.createTextNode('');
    };

    const parseAtomWithScripts = () => {
      const base = parseAtom();
      if (!base) return null;
      const wrap = el('span', { className: 'gm-math-term' }, base);
      let hasScript = false;

      while (true) {
        const saved = i;
        skipWs();
        if (i < src.length && (src[i] === '^' || src[i] === '_')) {
          hasScript = true;
          const isSup = src[i] === '^';
          i++;
          const scriptContent = parseGroupOrAtom();
          wrap.appendChild(el(isSup ? 'sup' : 'sub', { className: isSup ? 'gm-math-sup' : 'gm-math-sub' }, scriptContent));
        } else {
          i = saved;
          break;
        }
      }
      return hasScript ? wrap : base;
    };

    function parseSequence(stopChar) {
      const frag = document.createDocumentFragment();
      while (i < src.length) {
        skipWs();
        if (i >= src.length) break;
        if (stopChar && src[i] === stopChar) break;
        if (src.startsWith('\\end{', i)) break;
        const term = parseAtomWithScripts();
        if (!term) break;
        frag.appendChild(term);
      }
      return frag;
    }

    const wrapper = el(isDisplay ? 'div' : 'span', {
      className: isDisplay ? 'gm-math-block' : 'gm-math-inline'
    });
    wrapper.appendChild(parseSequence(null));
    return wrapper;
  };

  // Safe DOM Markdown + Inline/Block Math Renderer (zero HTML string parsing)
  const appendInlineFormatted = (parent, text, depth = 0) => {
    const tokenRe = /(\\\([\s\S]+?\\\)|\$(?!\s)(?:\\\$|[^$\n])+?(?<!\s)\$|\$\s*\\[a-zA-Z][^$\n]*\$|\*\*(?:(?!\*\*).)+?\*\*|`[^`]+`|\*[^*\n]+\*|https?:\/\/[^\s)<>]+)/g;
    let lastIdx = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
      }
      const tok = match[0];
      if (tok.startsWith('\\(') && tok.endsWith('\\)')) {
        parent.appendChild(renderMathSafe(tok.slice(2, -2), false));
      } else if (tok.startsWith('$') && tok.endsWith('$') && tok.length >= 3) {
        parent.appendChild(renderMathSafe(tok.slice(1, -1), false));
      } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
        const strongEl = el('strong');
        if (depth < 4) appendInlineFormatted(strongEl, tok.slice(2, -2), depth + 1);
        else strongEl.textContent = tok.slice(2, -2);
        parent.appendChild(strongEl);
      } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
        parent.appendChild(el('code', { className: 'gm-inline-code', textContent: tok.slice(1, -1) }));
      } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
        const emEl = el('em');
        if (depth < 4) appendInlineFormatted(emEl, tok.slice(1, -1), depth + 1);
        else emEl.textContent = tok.slice(1, -1);
        parent.appendChild(emEl);
      } else if (tok.startsWith('https://') || tok.startsWith('http://')) {
        parent.appendChild(el('a', { href: tok, target: '_blank', rel: 'noopener noreferrer', className: 'gm-link', textContent: tok }));
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
      lastIdx = tokenRe.lastIndex;
    }
    if (lastIdx < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
  };

  const renderMarkdownSafe = (markdownText) => {
    const container = el('div', { className: 'gm-md' });
    const raw = String(markdownText || '');
    const fenceRe = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
    let cursor = 0;
    let match;

    const appendLinesBlock = (proseText) => {
      let listEl = null;
      let listTag = '';
      const flushList = () => {
        if (listEl) {
          container.appendChild(listEl);
          listEl = null;
          listTag = '';
        }
      };

      for (const line of proseText.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) {
          flushList();
          continue;
        }
        if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
          flushList();
          container.appendChild(el('hr', { className: 'gm-hr' }));
          continue;
        }
        const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
        if (hMatch) {
          flushList();
          const hNode = el('div', { className: 'gm-md-heading gm-md-h' + hMatch[1].length });
          appendInlineFormatted(hNode, hMatch[2]);
          container.appendChild(hNode);
          continue;
        }
        const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
        if (ulMatch) {
          if (listTag !== 'ul') {
            flushList();
            listEl = el('ul', { className: 'gm-md-list' });
            listTag = 'ul';
          }
          const li = el('li');
          appendInlineFormatted(li, ulMatch[1]);
          listEl.appendChild(li);
          continue;
        }
        const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
        if (olMatch) {
          if (listTag !== 'ol') {
            flushList();
            listEl = el('ol', { className: 'gm-md-list' });
            listTag = 'ol';
          }
          const li = el('li');
          appendInlineFormatted(li, olMatch[1]);
          listEl.appendChild(li);
          continue;
        }
        flushList();
        const p = el('p', { className: 'gm-md-p' });
        appendInlineFormatted(p, trimmed);
        container.appendChild(p);
      }
      flushList();
    };

    const appendProseWithDisplayMath = (blockText) => {
      const displayMathRe = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])/g;
      let pos = 0;
      let m;
      while ((m = displayMathRe.exec(blockText)) !== null) {
        if (m.index > pos) appendLinesBlock(blockText.slice(pos, m.index));
        const tok = m[0];
        const inner = tok.slice(2, -2);
        container.appendChild(renderMathSafe(inner, true));
        pos = displayMathRe.lastIndex;
      }
      if (pos < blockText.length) appendLinesBlock(blockText.slice(pos));
    };

    while ((match = fenceRe.exec(raw)) !== null) {
      if (match.index > cursor) appendProseWithDisplayMath(raw.slice(cursor, match.index));
      const lang = match[1] || 'code';
      const codeBody = match[2];
      const copyBtn = el('button', {
        type: 'button',
        className: 'gm-code-copy',
        textContent: 'Sao chép',
        onclick: () => copyText(codeBody, (ok) => {
          copyBtn.textContent = ok ? 'Đã chép' : 'Lỗi';
          setTimeout(() => { copyBtn.textContent = 'Sao chép'; }, 1500);
        })
      });
      container.appendChild(el('div', { className: 'gm-code-wrap' }, [
        el('div', { className: 'gm-code-head' }, [el('span', { textContent: lang }), copyBtn]),
        el('pre', { className: 'gm-code-pre' }, el('code', { textContent: codeBody }))
      ]));
      cursor = fenceRe.lastIndex;
    }

    if (cursor < raw.length) appendProseWithDisplayMath(raw.slice(cursor));
    return container;
  };

  // Dual-endpoint SSE Streaming Gemini Client
  const buildSystemInstructionText = () => {
    const parts = [
      'Bạn là trợ lý Gemini ở góc trình duyệt. Trả lời ngắn gọn, rõ ràng bằng tiếng Việt trừ khi người dùng yêu cầu ngôn ngữ khác.'
    ];
    if (includePage) {
      if (location.href !== lastExtractedUrl || !pageSnapshot.content) extractPageContext(MAX_PAGE_CHARS);
      parts.push(
        '\n\n[NỘI DUNG TRANG WEB HIỆN TẠI]\n' +
        'Tiêu đề: ' + pageSnapshot.title + '\n' +
        'URL: ' + pageSnapshot.url + '\n' +
        (pageSnapshot.description ? 'Mô tả: ' + pageSnapshot.description + '\n' : '') +
        'Nội dung:\n"""\n' + (pageSnapshot.content || '(Không đọc được văn bản trên trang)') + '\n"""'
      );
    }
    const activeSel = !dismissSelection && lastSelection ? lastSelection : '';
    if (activeSel) {
      parts.push('\n\n[ĐOẠN VĂN BẢN ĐANG BÔI ĐEN]\n"""\n' + activeSel + '\n"""');
    }
    return parts.join('');
  };

  const getEndpointUrl = (provider, modelId) => {
    const encoded = encodeURIComponent(modelId);
    return provider === 'vertex'
      ? 'https://aiplatform.googleapis.com/v1/publishers/google/models/' + encoded + ':streamGenerateContent?alt=sse'
      : 'https://generativelanguage.googleapis.com/v1beta/models/' + encoded + ':streamGenerateContent?alt=sse';
  };

  const getProviderOrder = () => {
    if (preferredProvider === 'vertex') return ['vertex', 'aistudio'];
    if (preferredProvider === 'aistudio') return ['aistudio', 'vertex'];
    return API_KEY.startsWith('AQ.') ? ['vertex', 'aistudio'] : ['aistudio', 'vertex'];
  };

  const sendProviderStream = (provider, payload, onChunk) => new Promise((resolve, reject) => {
    let processedLen = 0;
    let lineBuffer = '';
    let fullText = '';
    let blockErr = '';

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') return;
      let frame;
      try {
        frame = JSON.parse(jsonStr);
      } catch {
        return;
      }
      if (frame.promptFeedback?.blockReason) {
        blockErr = 'Bị chặn bởi bộ lọc an toàn: ' + frame.promptFeedback.blockReason;
        return;
      }
      const candidate = frame.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason === 'SAFETY') {
        blockErr = 'Phản hồi bị chặn bởi bộ lọc an toàn (SAFETY).';
        return;
      }
      const parts = candidate.content?.parts || [];
      let added = '';
      for (const p of parts) {
        if (!p.thought && p.text) added += p.text;
      }
      if (added) {
        fullText += added;
        onChunk?.(fullText);
      }
    };

    const consumeIncoming = (rawText, flush) => {
      if (!rawText || rawText.length < processedLen) return;
      const chunk = rawText.slice(processedLen);
      processedLen = rawText.length;
      const combined = lineBuffer + chunk;
      const lines = combined.split(/\r?\n/);
      lineBuffer = flush ? '' : (lines.pop() || '');
      for (const line of lines) processLine(line);
      if (flush && lineBuffer) {
        processLine(lineBuffer);
        lineBuffer = '';
      }
    };

    GM_xmlhttpRequest({
      method: 'POST',
      url: getEndpointUrl(provider, selectedModel),
      timeout: 60000,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'x-goog-api-key': API_KEY
      },
      data: JSON.stringify(payload),
      onprogress: (res) => {
        if (res.status >= 400) return;
        consumeIncoming(res.responseText || '', false);
      },
      onload: (res) => {
        if (res.status < 200 || res.status >= 300) {
          let errMsg = 'HTTP ' + res.status;
          try {
            const errJson = JSON.parse(res.responseText || '{}');
            if (errJson?.error?.message) errMsg = errJson.error.message;
          } catch {
            // Keep default HTTP status message
          }
          reject({ status: res.status, message: errMsg });
          return;
        }
        consumeIncoming(res.responseText || '', true);
        if (blockErr && !fullText) {
          reject({ status: 200, message: blockErr });
          return;
        }
        if (!fullText) {
          reject({ status: 200, message: 'Phản hồi rỗng từ Gemini.' });
          return;
        }
        preferredProvider = provider;
        GM_setValue(STORAGE_PROVIDER_KEY, provider);
        resolve(fullText);
      },
      onerror: () => reject({ status: 0, message: 'Lỗi kết nối mạng tới ' + provider + '.' }),
      ontimeout: () => reject({ status: 408, message: 'Quá thời gian chờ phản hồi (60s).' })
    });
  });

  const buildApiPayload = (conversationHistory, useLowThinking) => {
    const generationConfig = { temperature: 0.5 };
    if (useLowThinking) {
      generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
    }
    return {
      systemInstruction: { parts: [{ text: buildSystemInstructionText() }] },
      contents: conversationHistory.map((msg) => {
        const parts = (msg.images || []).map((img) => ({
          inlineData: { mimeType: img.mimeType, data: img.data }
        }));
        if (msg.text) parts.push({ text: msg.text });
        else if (msg.role === 'user') parts.push({ text: 'Phân tích hình ảnh này.' });
        return { role: msg.role === 'model' ? 'model' : 'user', parts };
      }),
      generationConfig
    };
  };

  const callGeminiAPI = async (conversationHistory, onChunk) => {
    const attemptWithOrder = async (useLowThinking) => {
      const payload = buildApiPayload(conversationHistory, useLowThinking);
      const [first, second] = getProviderOrder();
      try {
        return await sendProviderStream(first, payload, onChunk);
      } catch (firstErr) {
        const canFallback = [400, 401, 403, 404].includes(firstErr?.status);
        if (!canFallback || !second) throw firstErr;
        return await sendProviderStream(second, payload, onChunk);
      }
    };

    const tryLowThinking = fastMode && !noLowThinkingModels.has(selectedModel);
    try {
      return await attemptWithOrder(tryLowThinking);
    } catch (err) {
      if (tryLowThinking && err?.status === 400) {
        noLowThinkingModels.add(selectedModel);
        try {
          return await attemptWithOrder(false);
        } catch (retryErr) {
          throw new Error('Lỗi Gemini (' + (retryErr?.status || 'API') + '): ' + (retryErr?.message || 'Lỗi gọi API.'));
        }
      }
      throw new Error('Lỗi Gemini (' + (err?.status || 'API') + '): ' + (err?.message || 'Lỗi gọi API.'));
    }
  };

  // Shadow DOM UI
  const host = el('div', {
    id: HOST_ID,
    style: { position: 'fixed', bottom: '0', right: '0', width: '0', height: '0', zIndex: '2147483647' }
  });
  (document.body || document.documentElement).appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });

  const CSS_TEXT = `
    :host {
      all: initial;
    }
    * { box-sizing: border-box; }
    .gm-root {
      --bg: #ffffff;
      --surface: #f8fafc;
      --fg: #0f172a;
      --muted: #64748b;
      --border: #cbd5e1;
      --primary: #2563eb;
      --primary-fg: #ffffff;
      --secondary: #f1f5f9;
      --secondary-fg: #1e293b;
      --accent: #dbeafe;
      --danger: #dc2626;
      --shadow: 0 16px 40px rgba(15, 23, 42, 0.22);
      font-family: "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      position: fixed;
      bottom: 16px;
      right: 16px;
      z-index: 2147483647;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      color: var(--fg);
    }
    .gm-root button, .gm-root textarea, .gm-root input {
      font-family: inherit;
    }
    @media (prefers-color-scheme: dark) {
      .gm-root {
        --bg: #111827;
        --surface: #1f2937;
        --fg: #f9fafb;
        --muted: #9ca3af;
        --border: #374151;
        --primary: #3b82f6;
        --primary-fg: #ffffff;
        --secondary: #1e293b;
        --secondary-fg: #e2e8f0;
        --accent: #1e3a8a;
        --danger: #f87171;
        --shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
      }
    }
    .gm-panel {
      width: min(360px, calc(100vw - 24px));
      height: min(490px, calc(100vh - 84px));
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
      display: none;
      flex-direction: column;
      overflow: hidden;
    }
    .gm-panel.open { display: flex; }
    .gm-panel.drag-over { border: 2px dashed var(--primary); }
    .gm-header {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      background: var(--bg);
    }
    .gm-select {
      flex: 1;
      min-width: 0;
      padding: 5px 8px;
      border-radius: 8px;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      background: var(--surface);
      color: var(--fg);
      border: 1px solid var(--border);
      outline: none;
    }
    .gm-header-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .gm-icon-btn {
      background: transparent;
      color: var(--muted);
      border: none;
      border-radius: 6px;
      padding: 4px 7px;
      font-size: 12px;
      cursor: pointer;
    }
    .gm-icon-btn:hover { background: var(--secondary); color: var(--fg); }
    .gm-ctx-bar {
      padding: 6px 10px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
    }
    .gm-ctx-left {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .gm-ctx-toggle { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
    .gm-muted { color: var(--muted); font-size: 12px; }
    .gm-btn-mini {
      background: var(--secondary);
      color: var(--secondary-fg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 2px 7px;
      font-size: 12px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .gm-btn-mini:hover { opacity: 0.85; }
    .gm-sel-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 10px;
      background: var(--accent);
      border-bottom: 1px solid var(--border);
      font-size: 12px;
    }
    .gm-sel-bar.visible { display: flex; }
    .gm-sel-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
    .gm-messages {
      flex: 1;
      overflow-y: auto;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      scrollbar-width: thin;
      scrollbar-color: var(--border) transparent;
    }
    .gm-messages::-webkit-scrollbar { width: 6px; }
    .gm-messages::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }
    .gm-msg {
      max-width: 92%;
      padding: 8px 11px;
      border-radius: 12px;
      font-size: 13px;
      word-break: break-word;
    }
    .gm-msg.user {
      align-self: flex-end;
      background: var(--primary);
      color: var(--primary-fg);
      border-bottom-right-radius: 4px;
    }
    .gm-msg.model {
      align-self: flex-start;
      background: var(--surface);
      color: var(--fg);
      border: 1px solid var(--border);
      border-bottom-left-radius: 4px;
    }
    .gm-msg.error {
      align-self: stretch;
      background: var(--surface);
      color: var(--danger);
      border: 1px solid var(--danger);
    }
    .gm-msg-imgs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
    .gm-msg-imgs:last-child { margin-bottom: 0; }
    .gm-msg-img {
      width: 84px;
      height: 84px;
      object-fit: cover;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.25);
      display: block;
    }
    .gm-img-bar {
      display: none;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border-top: 1px solid var(--border);
      background: var(--surface);
      overflow-x: auto;
    }
    .gm-img-bar.visible { display: flex; }
    .gm-img-thumb-wrap { position: relative; width: 48px; height: 48px; flex-shrink: 0; }
    .gm-img-thumb {
      width: 48px;
      height: 48px;
      object-fit: cover;
      border-radius: 8px;
      border: 1px solid var(--border);
      display: block;
    }
    .gm-img-remove {
      position: absolute;
      top: -5px;
      right: -5px;
      width: 18px;
      height: 18px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 12px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
    }
    .gm-form {
      padding: 8px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: flex-end;
      gap: 6px;
      background: var(--bg);
    }
    .gm-textarea {
      flex: 1;
      min-width: 0;
      resize: none;
      padding: 6px 9px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      font-size: 13px;
      max-height: 92px;
      outline: none;
    }
    .gm-send-btn {
      background: var(--primary);
      color: var(--primary-fg);
      border: none;
      border-radius: 9px;
      padding: 7px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
    }
    .gm-send-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .gm-fab {
      background: var(--primary);
      color: var(--primary-fg);
      border: none;
      border-radius: 999px;
      height: 44px;
      padding: 0 15px;
      box-shadow: var(--shadow);
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .gm-fab:hover { opacity: 0.94; }
    .gm-md-p { margin: 0 0 6px; }
    .gm-md-p:last-child { margin-bottom: 0; }
    .gm-md-heading { font-weight: 700; margin: 6px 0 4px; }
    .gm-md-h1 { font-size: 14px; }
    .gm-md-h2, .gm-md-h3 { font-size: 13px; }
    .gm-md-list { margin: 4px 0 6px; padding-left: 18px; }
    .gm-inline-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      padding: 1px 4px;
      border-radius: 4px;
      background: var(--secondary);
      color: var(--secondary-fg);
    }
    .gm-code-wrap {
      margin: 6px 0;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      background: var(--bg);
    }
    .gm-code-head {
      padding: 4px 8px;
      background: var(--secondary);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
    }
    .gm-code-copy {
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1px 6px;
      font-size: 12px;
      cursor: pointer;
    }
    .gm-code-pre {
      margin: 0;
      padding: 8px;
      overflow-x: auto;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .gm-link { color: var(--primary); text-decoration: underline; }
    .gm-hr { border: none; border-top: 1px solid var(--border); margin: 8px 0; }
    .gm-math-inline, .gm-math-block {
      font-family: "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, Roboto, "Cambria Math", "Segoe UI Symbol", Arial, sans-serif;
    }
    .gm-math-inline { display: inline; }
    .gm-math-block {
      display: block;
      overflow-x: auto;
      padding: 7px 10px;
      margin: 6px 0;
      text-align: center;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 14px;
      line-height: 1.5;
    }
    .gm-math-term { display: inline; white-space: nowrap; }
    .gm-math-sup, .gm-math-sub { font-size: 75%; line-height: 0; }
    .gm-math-text { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
    .gm-math-bold { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; font-weight: 700; }
    .gm-math-func { font-style: normal; margin: 0 1px; }
    .gm-math-over { text-decoration: overline; }
    .gm-math-accent { display: inline-block; }
    .gm-frac {
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      vertical-align: middle;
      margin: 0 2px;
      font-size: 88%;
      line-height: 1.15;
    }
    .gm-frac-num {
      padding: 0 3px 1px;
      border-bottom: 1px solid currentColor;
    }
    .gm-frac-den { padding: 1px 3px 0; }
    .gm-sqrt { display: inline-flex; align-items: stretch; vertical-align: middle; margin: 0 2px; }
    .gm-sqrt-idx { font-size: 72%; margin-right: 1px; }
    .gm-sqrt-sign { line-height: 1.1; }
    .gm-sqrt-body { border-top: 1px solid currentColor; padding: 0 2px; }
    .gm-cases { display: inline-flex; align-items: center; gap: 4px; vertical-align: middle; }
    .gm-cases-brace { font-size: 190%; line-height: 1; font-weight: 300; }
    .gm-cases-rows { display: inline-flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; }
    .gm-cases-row { white-space: nowrap; }
  `;

  shadow.appendChild(el('style', { textContent: CSS_TEXT }));

  const matchesShortcut = (e) =>
    (e.key || '').toLowerCase() === 'g' && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey;

  const rootEl = el('div', { className: 'gm-root' });
  for (const evtName of ['keydown', 'keyup', 'keypress']) {
    rootEl.addEventListener(evtName, (e) => {
      if (evtName === 'keydown') {
        if (e.key === 'Escape' && isOpen) {
          e.preventDefault();
          toggleOpen(false);
        } else if (matchesShortcut(e)) {
          e.preventDefault();
          toggleOpen();
        }
      }
      e.stopPropagation();
    });
  }

  const modelSelectEl = el('select', {
    className: 'gm-select',
    'aria-label': 'Chọn model Gemini',
    onchange: () => {
      selectedModel = modelSelectEl.value;
      GM_setValue(STORAGE_MODEL_KEY, selectedModel);
    }
  }, MODEL_GROUPS.map((grp) =>
    el('optgroup', { label: grp.label }, grp.models.map((id) => el('option', { value: id, textContent: id })))
  ));
  modelSelectEl.value = selectedModel;

  const includeCheckbox = el('input', {
    type: 'checkbox',
    checked: includePage,
    onchange: () => { includePage = includeCheckbox.checked; }
  });
  const charCountEl = el('span', { className: 'gm-muted', textContent: '(0 ký tự)' });

  const fastCheckbox = el('input', {
    type: 'checkbox',
    checked: fastMode,
    onchange: () => {
      fastMode = fastCheckbox.checked;
      GM_setValue(STORAGE_FAST_KEY, fastMode);
    }
  });

  const selTextLabelEl = el('span', { className: 'gm-sel-text' });
  const selBarEl = el('div', { className: 'gm-sel-bar' }, [
    selTextLabelEl,
    el('button', {
      type: 'button',
      className: 'gm-btn-mini',
      textContent: '✕',
      onclick: () => {
        dismissSelection = true;
        updateSelectionUi();
      }
    })
  ]);

  const messagesEl = el('div', { className: 'gm-messages' });
  const imgBarEl = el('div', { className: 'gm-img-bar' });
  const inputEl = el('textarea', {
    className: 'gm-textarea',
    rows: '1',
    placeholder: 'Nhập câu hỏi hoặc dán ảnh (Ctrl+V)...',
    oninput: () => {
      inputEl.style.height = 'auto';
      inputEl.style.height = Math.min(inputEl.scrollHeight, 92) + 'px';
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitPrompt(inputEl.value);
      }
    }
  });
  const sendBtnEl = el('button', { type: 'submit', className: 'gm-send-btn', textContent: 'Gửi' });

  const panelEl = el('div', { className: 'gm-panel' }, [
    el('div', { className: 'gm-header' }, [
      modelSelectEl,
      el('div', { className: 'gm-header-actions' }, [
        el('button', {
          type: 'button',
          className: 'gm-icon-btn',
          textContent: 'Xóa',
          onclick: () => {
            history = [];
            pendingImages = [];
            renderImageBar();
            renderMessages();
          }
        }),
        el('button', {
          type: 'button',
          className: 'gm-icon-btn',
          'aria-label': 'Đóng',
          textContent: '✕',
          onclick: () => toggleOpen(false)
        })
      ])
    ]),
    el('div', { className: 'gm-ctx-bar' }, [
      el('div', { className: 'gm-ctx-left' }, [
        el('label', { className: 'gm-ctx-toggle' }, [
          includeCheckbox,
          el('span', { textContent: 'Đọc trang' }),
          charCountEl
        ]),
        el('label', { className: 'gm-ctx-toggle', title: 'Tắt suy luận sâu để trả lời tức thì' }, [
          fastCheckbox,
          el('span', { textContent: 'Nhanh' })
        ])
      ]),
      el('button', {
        type: 'button',
        className: 'gm-btn-mini',
        title: 'Đọc lại trang',
        textContent: '↻',
        onclick: () => refreshPageUi()
      })
    ]),
    selBarEl,
    messagesEl,
    imgBarEl,
    el('form', {
      className: 'gm-form',
      onsubmit: (e) => {
        e.preventDefault();
        submitPrompt(inputEl.value);
      }
    }, [inputEl, sendBtnEl])
  ]);

  const renderImageBar = () => {
    while (imgBarEl.firstChild) imgBarEl.removeChild(imgBarEl.firstChild);
    imgBarEl.classList.toggle('visible', pendingImages.length > 0);
    pendingImages.forEach((img, idx) => {
      imgBarEl.appendChild(el('div', { className: 'gm-img-thumb-wrap' }, [
        el('img', { className: 'gm-img-thumb', src: img.dataUrl, alt: 'Ảnh đính kèm' }),
        el('button', {
          type: 'button',
          className: 'gm-img-remove',
          'aria-label': 'Xóa ảnh',
          textContent: '✕',
          onclick: () => {
            pendingImages.splice(idx, 1);
            renderImageBar();
          }
        })
      ]));
    });
  };

  const addImageFiles = async (files) => {
    const slots = MAX_IMAGES - pendingImages.length;
    if (slots <= 0) return;
    const validFiles = Array.from(files || []).filter((f) => f && f.type && f.type.startsWith('image/')).slice(0, slots);
    if (validFiles.length === 0) return;
    try {
      const processed = await Promise.all(validFiles.map(readImageFile));
      pendingImages.push(...processed);
      renderImageBar();
    } catch (err) {
      history.push({ role: 'error', text: err?.message || 'Không thể đọc ảnh vừa dán.' });
      renderMessages();
    }
  };

  panelEl.addEventListener('paste', (e) => {
    const imgs = extractClipboardImages(e.clipboardData);
    if (imgs.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      addImageFiles(imgs);
    }
  });

  panelEl.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      panelEl.classList.add('drag-over');
    }
  });

  panelEl.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !panelEl.contains(e.relatedTarget)) {
      panelEl.classList.remove('drag-over');
    }
  });

  panelEl.addEventListener('drop', (e) => {
    panelEl.classList.remove('drag-over');
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      addImageFiles(files);
    }
  });

  const fabEl = el('button', {
    type: 'button',
    className: 'gm-fab',
    title: 'Gemini Corner Chat (Alt+G)',
    onclick: () => toggleOpen()
  }, [sparkleSvg(16), el('span', { textContent: 'Gemini' })]);

  rootEl.appendChild(panelEl);
  rootEl.appendChild(fabEl);
  shadow.appendChild(rootEl);

  const updateSelectionUi = () => {
    const active = !dismissSelection && lastSelection;
    selBarEl.classList.toggle('visible', Boolean(active));
    if (active) selTextLabelEl.textContent = '✂ ' + active.length + ' ký tự: ' + active.slice(0, 42);
  };

  const refreshPageUi = () => {
    const snap = extractPageContext(MAX_PAGE_CHARS);
    const len = snap.content.length;
    const compact = len >= 1000 ? (len / 1000).toFixed(1) + 'k' : String(len);
    charCountEl.textContent = '(' + compact + (snap.truncated ? '+' : '') + ')';
  };

  let streamingBubbleEl = null;

  const renderMessages = () => {
    while (messagesEl.firstChild) messagesEl.removeChild(messagesEl.firstChild);
    streamingBubbleEl = null;

    for (const item of history) {
      if (item.role === 'user') {
        const userChildren = [];
        if (item.images && item.images.length > 0) {
          userChildren.push(el('div', { className: 'gm-msg-imgs' }, item.images.map((img) =>
            el('img', { className: 'gm-msg-img', src: img.dataUrl, alt: 'Ảnh đã gửi' })
          )));
        }
        if (item.text) {
          userChildren.push(el('div', { textContent: item.text }));
        }
        messagesEl.appendChild(el('div', { className: 'gm-msg user' }, userChildren));
      } else if (item.role === 'error') {
        messagesEl.appendChild(el('div', { className: 'gm-msg error', textContent: item.text }));
      } else {
        const msgNode = el('div', { className: 'gm-msg model' });
        if (item.streaming && !item.text) {
          msgNode.appendChild(el('span', { className: 'gm-muted', textContent: 'Đang trả lời...' }));
          streamingBubbleEl = msgNode;
        } else {
          msgNode.appendChild(renderMarkdownSafe(item.text));
          if (item.streaming) streamingBubbleEl = msgNode;
        }
        messagesEl.appendChild(msgNode);
      }
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  const submitPrompt = async (rawText) => {
    const text = String(rawText || '').trim();
    if ((!text && pendingImages.length === 0) || isLoading) return;
    if (location.href !== lastExtractedUrl) refreshPageUi();

    const images = pendingImages.slice();
    pendingImages = [];
    renderImageBar();

    inputEl.value = '';
    inputEl.style.height = 'auto';
    history.push({ role: 'user', text, images });
    const streamItem = { role: 'model', text: '', streaming: true };
    history.push(streamItem);
    isLoading = true;
    sendBtnEl.disabled = true;
    renderMessages();

    const apiHistory = history.slice(0, -1).filter((m) => m.role === 'user' || m.role === 'model');
    let rafPending = false;
    const scheduleStreamPaint = () => {
      if (rafPending || !streamingBubbleEl) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        if (!streamingBubbleEl) return;
        while (streamingBubbleEl.firstChild) streamingBubbleEl.removeChild(streamingBubbleEl.firstChild);
        streamingBubbleEl.appendChild(renderMarkdownSafe(streamItem.text));
        messagesEl.scrollTop = messagesEl.scrollHeight;
      });
    };

    try {
      const reply = await callGeminiAPI(apiHistory, (partialText) => {
        streamItem.text = partialText;
        scheduleStreamPaint();
      });
      streamItem.text = reply;
      streamItem.streaming = false;
    } catch (err) {
      history.pop();
      history.push({ role: 'error', text: err?.message || 'Đã xảy ra lỗi không xác định.' });
    } finally {
      isLoading = false;
      sendBtnEl.disabled = false;
      renderMessages();
    }
  };

  function toggleOpen(forceState) {
    isOpen = typeof forceState === 'boolean' ? forceState : !isOpen;
    panelEl.classList.toggle('open', isOpen);
    if (isOpen) {
      refreshPageUi();
      updateSelectionUi();
      renderImageBar();
      renderMessages();
      setTimeout(() => inputEl.focus(), 30);
    }
  }

  const captureHostSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const anchor = sel.anchorNode;
    if (anchor && (host === anchor || host.contains(anchor) || anchor.getRootNode?.() === shadow)) return;
    const text = sel.toString().trim();
    if (text.length >= 2) {
      lastSelection = text.slice(0, 6000);
      dismissSelection = false;
      updateSelectionUi();
    }
  };

  document.addEventListener('selectionchange', captureHostSelection);
  document.addEventListener('mouseup', captureHostSelection);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) toggleOpen(false);
    else if (matchesShortcut(e)) {
      e.preventDefault();
      toggleOpen();
    }
  });

  window.addEventListener('popstate', () => { if (isOpen) refreshPageUi(); });
  window.addEventListener('hashchange', () => { if (isOpen) refreshPageUi(); });
})();
