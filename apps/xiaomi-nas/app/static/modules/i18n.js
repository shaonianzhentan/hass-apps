/**
 * 界面文案只有一份简体中文包，不做语言协商。
 *
 * 之前这里会向 HA 要 integration 翻译、按 hass.language 选包、异步就绪后再重绘一次。
 * 加载项只面向中文用户，那些分支都是多余开销，已删掉：t() 同步返回中文。
 */
import { ZH } from "./strings.zh.js";

/** Positional arguments -> named placeholders, so call sites stay unchanged. */
const ARGS = {
  queue_title: ["count"],
  queue_added: ["added", "total"],
  queue_folder_meta: ["files", "size"],
  queue_total: ["rows", "size"],
  queue_progress: ["done", "total"],
  queue_open: ["count"],
  folder_unreadable_some: ["count"],
  upload_total: ["total", "size"],
  lint_issues_one: ["count"],
  lint_issues_other: ["count"],
  lint_line: ["line", "message"],
  line_col: ["line", "column"],
  lint_syntax: ["message"],
  lint_odd_indent: ["indent"],
  lint_no_colon_space: ["key"],
  lint_duplicate_key: ["key", "line"],
  new_name: ["type"],
  upload_success: ["total", "success"],
  download_confirm: ["name"],
  download_confirm_folder: ["name"],
  delete_confirm: ["name"],
  unzip_running: ["name"],
  compress_running: ["name"],
  unzip_done: ["name"],
  compress_done: ["name"],
  archive_slow: ["name"],
  items: ["count"],
};

function snake(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function format(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
  );
}

export function createI18n() {
  return {
    t(key, ...args) {
      let id = snake(key);
      // 中文没有单复数，两个键共用一条模板，取值靠 ARGS。
      if (id === "lint_issues") {
        id = args[0] === 1 ? "lint_issues_one" : "lint_issues_other";
      }
      const names = ARGS[id] || [];
      const values = {};
      names.forEach((name, index) => {
        values[name] = args[index];
      });
      return format(ZH[id] ?? key, values);
    },
  };
}
