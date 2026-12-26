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

const VS = new URL("./vendor/vs/", import.meta.url).href;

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
  const url = `${VS}editor/editor.main.css`;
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
      const main = `${VS}base/worker/workerMain.js`;
      const boot =
        `self.MonacoEnvironment={baseUrl:'${VS}'};` + `importScripts('${main}');`;
      return `data:text/javascript;charset=utf-8,${encodeURIComponent(boot)}`;
    },
  };
}

function defineTheme(monaco) {
  monaco.editor.defineTheme("xiaomi-nas", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "6a6a76", fontStyle: "italic" },
      { token: "string", foreground: "8ec07c" },
      { token: "number", foreground: "b5cea8" },
      { token: "keyword", foreground: "c586c0" },
      { token: "type", foreground: "4ec9b0" },
      { token: "function", foreground: "dcdcaa" },
      { token: "variable", foreground: "9cdcfe" },
    ],
    colors: {
      "editor.background": "#1b1b1f",
      "editor.foreground": "#e8e8ea",
      "editorLineNumber.foreground": "#5c5c66",
      "editorLineNumber.activeForeground": "#9a9aa2",
      "editor.lineHighlightBackground": "#22222a",
      "editor.selectionBackground": "#2b3a52",
      "editorCursor.foreground": "#4c8dff",
      "editorIndentGuide.background1": "#2a2a30",
      "editorWidget.background": "#242429",
      "editorWidget.border": "#33333a",
      "editorSuggestWidget.background": "#242429",
      "editorSuggestWidget.selectedBackground": "#2b3a52",
      "editorHoverWidget.background": "#242429",
      "editorHoverWidget.border": "#33333a",
      "scrollbarSlider.background": "#3a3a44",
      "scrollbarSlider.hoverBackground": "#4a4a56",
      "minimap.background": "#1b1b1f",
    },
  });
}

/** 首次调用把 monaco 拉起来（CSS 需要 shadowRoot 作为落点） */
export async function ensureMonaco(shadow) {
  if (monacoRef) return monacoRef;
  if (!booting) {
    booting = (async () => {
      await injectCss(shadow);
      setupWorkers();
      if (!window.require) await loadScript(`${VS}loader.js`);
      window.require.config({ paths: { vs: VS } });
      const monaco = await new Promise((resolve, reject) => {
        window.require(["vs/editor/editor.main"], resolve, reject);
      });
      defineTheme(monaco);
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
  const model = monaco.editor.createModel(
    options.value || "",
    options.language || "plaintext"
  );
  container.innerHTML = "";
  const editor = monaco.editor.create(container, {
    model,
    theme: "xiaomi-nas",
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
