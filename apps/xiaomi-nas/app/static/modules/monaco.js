/**
 * Monaco 的加载与实例管理。
 *
 * 面板跑在 shadow DOM 里，而 monaco 的 editor.main.css 是要页面自己引入的；
 * 引到 document.head 进不了 shadowRoot，样式会整个失效。所以这里把 CSS 抓下来
 * 塞进 shadowRoot，并把其中的相对 url() 重写成绝对地址（codicon 字体靠它）。
 *
 * 语言服务（JSON / CSS / HTML / TS）在 worker 里跑，worker 由 loader 用
 * MonacoEnvironment.getWorkerUrl 拿地址，所以 worker 路径必须指到 vendor 下。
 */

// 末尾不留斜杠：require.config 的 paths 会自己补 "/"，留了就变成 vendor/vs//editor/…，
// 本地文件系统会吞掉双斜杠，HA 的 Ingress 反代不会，直接 404。
const VS = new URL("./vendor/vs/", import.meta.url).href.replace(/\/$/, "");

let booting = null;
let monacoRef = null;

/** 语言 id 映射：按扩展名给 monaco 一个它认识的 id */
const LANG = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  md: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
  jsonc: "json",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  less: "less",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  ini: "ini",
  toml: "ini",
  conf: "ini",
  env: "ini",
  go: "go",
  rs: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  sql: "sql",
  lua: "lua",
  txt: "plaintext",
  log: "plaintext",
  csv: "plaintext",
};

export function languageFor(name) {
  const ext = String(name || "")
    .toLowerCase()
    .split(".")
    .pop();
  return LANG[ext] || "plaintext";
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`无法加载 ${src}`));
    document.head.appendChild(script);
  });
}

async function injectCss(shadow) {
  if (shadow.querySelector('style[data-monaco="1"]')) return;
  const url = `${VS}/editor/editor.main.css`;
  const text = await (await fetch(url)).text();
  const css = text.replace(/url\((['"]?)([^'")]+)\1\)/g, (match, quote, target) => {
    if (/^(data:|https?:|\/)/i.test(target)) return match;
    return `url("${new URL(target, url).href}")`;
  });
  const style = document.createElement("style");
  style.dataset.monaco = "1";
  style.textContent = css;
  shadow.appendChild(style);
}

function setupWorkers() {
  if (window.MonacoEnvironment) return;
  window.MonacoEnvironment = {
    getWorkerUrl(moduleId, label) {
      // 用 data URL 包一层：monaco 的 worker 需要知道自己从哪取其余模块
      const main = `${VS}/base/worker/workerMain.js`;
      const boot =
        `self.MonacoEnvironment={baseUrl:'${VS}/'};` + `importScripts('${main}');`;
      return `data:text/javascript;charset=utf-8,${encodeURIComponent(boot)}`;
    },
  };
}

/** #rgb / #rrggbb / rgb(...) 统一成 #rrggbb，认不出来就返回 null */
function parseColor(text) {
  const s = String(text || "").trim();
  let m = s.match(/^#([0-9a-f]{6})$/i);
  if (m) return `#${m[1]}`.toLowerCase();
  m = s.match(/^#([0-9a-f]{3})$/i);
  if (m) {
    const h = m[1];
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toLowerCase();
  }
  m = s.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
  if (m) {
    const hex = (n) => Number(n).toString(16).padStart(2, "0");
    return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
  }
  return null;
}

/**
 * 把面板上的主题变量（--fe-bg / --fe-text）解析成 #rrggbb。
 * 编辑器底色必须和编辑区底色一致，深浅主题跟随 HA 走，不能写死一种。
 */
function readColor(el, name, fallback) {
  try {
    // 变量就定义在 :host 上，先从元素自己身上取（这里已是最终颜色值）
    const own = parseColor(getComputedStyle(el).getPropertyValue(name));
    if (own) return own;
  } catch (error) {
    /* 静态预览里没有主题变量，接着试下一招 */
  }
  try {
    const host = el.getRootNode().host || document.documentElement;
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    host.appendChild(probe);
    const painted = parseColor(getComputedStyle(probe).color);
    probe.remove();
    if (painted) return painted;
  } catch (error) {
    /* 同样退回默认值 */
  }
  return fallback;
}

function luminance(hex) {
  const n = parseInt(String(hex).replace("#", ""), 16);
  return (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000;
}

const DARK_RULES = [
  { token: "comment", foreground: "6a6a76", fontStyle: "italic" },
  { token: "string", foreground: "8ec07c" },
  { token: "number", foreground: "b5cea8" },
  { token: "keyword", foreground: "c586c0" },
  { token: "type", foreground: "4ec9b0" },
  { token: "function", foreground: "dcdcaa" },
  { token: "variable", foreground: "9cdcfe" },
];

const LIGHT_RULES = [
  { token: "comment", foreground: "6a737d", fontStyle: "italic" },
  { token: "string", foreground: "a31515" },
  { token: "number", foreground: "098658" },
  { token: "keyword", foreground: "af00db" },
  { token: "type", foreground: "267f99" },
  { token: "function", foreground: "795e26" },
  { token: "variable", foreground: "001080" },
];

/** 深浅各一套，底色取面板的 --fe-bg，保证编辑器与编辑区没有色差 */
function defineTheme(monaco, dark, bg, fg) {
  const name = dark ? "xiaomi-nas" : "xiaomi-nas-light";
  monaco.editor.defineTheme(name, {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: dark ? DARK_RULES : LIGHT_RULES,
    colors: dark
      ? {
          "editor.background": bg,
          "editor.foreground": fg,
          "editorLineNumber.foreground": "#5c5c66",
          "editorLineNumber.activeForeground": "#9a9aa2",
          "editor.lineHighlightBackground": "#ffffff0a",
          "editor.selectionBackground": "#2b3a52",
          "editorCursor.foreground": "#4c8dff",
          "editorIndentGuide.background1": "#ffffff12",
          "editorWidget.background": "#242429",
          "editorWidget.border": "#33333a",
          "editorSuggestWidget.background": "#242429",
          "editorSuggestWidget.selectedBackground": "#2b3a52",
          "editorHoverWidget.background": "#242429",
          "editorHoverWidget.border": "#33333a",
          "scrollbarSlider.background": "#ffffff20",
          "scrollbarSlider.hoverBackground": "#ffffff33",
          "minimap.background": bg,
        }
      : {
          "editor.background": bg,
          "editor.foreground": fg,
          "editorLineNumber.foreground": "#9aa1ad",
          "editorLineNumber.activeForeground": "#4b5563",
          "editor.lineHighlightBackground": "#00000008",
          "editor.selectionBackground": "#b6d9ff",
          "editorCursor.foreground": "#0078d4",
          "editorIndentGuide.background1": "#00000014",
          "editorWidget.background": "#ffffff",
          "editorWidget.border": "#d8dbe0",
          "editorSuggestWidget.background": "#ffffff",
          "editorSuggestWidget.selectedBackground": "#e8f1fb",
          "editorHoverWidget.background": "#ffffff",
          "editorHoverWidget.border": "#d8dbe0",
          "scrollbarSlider.background": "#00000026",
          "scrollbarSlider.hoverBackground": "#00000040",
          "minimap.background": bg,
        },
  });
  return name;
}

/**
 * 宿主切了深浅主题后重算配色：底色依旧取编辑区当前的 --fe-bg，
 * 所以编辑器永远和周围同色。配色没变就什么都不做。
 */
export function applyTheme(mon) {
  if (!mon || !mon.monaco || !mon.editor || !mon.container) return;
  const bg = readColor(mon.container, "--fe-bg", "#1e1e1e");
  const fg = readColor(mon.container, "--fe-text", "#e8e8ea");
  const signature = `${bg}|${fg}`;
  if (mon.themeSignature === signature) return;
  mon.themeSignature = signature;
  mon.theme = defineTheme(mon.monaco, luminance(bg) < 140, bg, fg);
  mon.monaco.editor.setTheme(mon.theme);
}

/** 首次调用把 monaco 拉起来（CSS 需要 shadowRoot 作为落点） */export async function ensureMonaco(shadow) {
  if (monacoRef) return monacoRef;
  if (!booting) {
    booting = (async () => {
      await injectCss(shadow);
      setupWorkers();
      if (!window.require) await loadScript(`${VS}/loader.js`);
      window.require.config({ paths: { vs: VS } });
      const monaco = await new Promise((resolve, reject) => {
        window.require(["vs/editor/editor.main"], resolve, reject);
      });
      monacoRef = monaco;
      return monaco;
    })().catch((err) => {
      booting = null;
      throw err;
    });
  }
  return booting;
}

/**
 * 在 container 里建一个编辑器。返回的东西够面板用：
 * getValue / setValue / focus / layout / dispose / getPosition / onDidChange。
 */
export async function createEditor(shadow, container, options) {
  const monaco = await ensureMonaco(shadow);
  const bg = readColor(container, "--fe-bg", "#1e1e1e");
  const fg = readColor(container, "--fe-text", "#e8e8ea");
  const theme = defineTheme(monaco, luminance(bg) < 140, bg, fg);
  const model = monaco.editor.createModel(
    options.value || "",
    options.language || "plaintext"
  );
  container.innerHTML = "";
  const editor = monaco.editor.create(container, {
    model,
    theme,
    automaticLayout: true,
    fontSize: 13,
    lineHeight: 22,
    fontFamily: '"Cascadia Code", Consolas, "Courier New", monospace',
    minimap: { enabled: options.minimap !== false, renderCharacters: false, maxColumn: 60, scale: 1, showSlider: "mouseover" },
    scrollBeyondLastLine: false,
    renderWhitespace: "selection",
    tabSize: 2,
    wordWrap: options.wrap ? "on" : "off",
    readOnly: Boolean(options.readOnly),
    contextmenu: true,
    smoothScrolling: true,
  });
  if (options.onChange) {
    editor.onDidChangeModelContent(() => options.onChange(editor.getValue()));
  }
  return {
    editor,
    model,
    monaco,
    container,
    theme,
    themeSignature: `${bg}|${fg}`,
    getValue: () => editor.getValue(),
    setValue: (text) => {
      if (editor.getValue() === text) return;
      editor.setValue(text);
    },
    setLanguage: (id) => monaco.editor.setModelLanguage(model, id),
    focus: () => editor.focus(),
    layout: () => editor.layout(),
    position: () => editor.getPosition(),
    dispose: () => {
      editor.dispose();
      model.dispose();
    },
  };
}
