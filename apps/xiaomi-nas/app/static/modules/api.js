/**
 * 小米 NAS加载项的 API 适配层。
 *
 * 复用 ha_file_explorer 的界面组件，但数据源换成本加载项的 /api/*。
 * 组件看到的是以 "/" 为根的虚拟树，内部再映射到设备上的 root_path（默认 /pool0/data）。
 * 所有请求用 Basic 认证，凭据由宿主页（bootstrap.js）注入。
 */
const API = "api"; // 相对路径：兼容 Ingress 前缀

export function createApi(hass) {
  const root = ((hass && hass.rootPath) || "/pool0/data").replace(/\/+$/, "");
  // panel_custom（非 iframe）时页面在 HA 上，接口在 8109，必须用绝对地址；
  // Ingress 与独立打开时这里为空，继续用相对路径。
  const base = String((hass && hass.apiBase) || "").replace(/\/+$/, "");
  const fetchWithAuth =
    hass && typeof hass.fetchWithAuth === "function"
      ? hass.fetchWithAuth
      : (path, init) => fetch(path, init);
  const toReal = (path) => {
    if (!path || path === "/") return root;
    const clean = String(path).replace(/^\/+/, "");
    return `${root}/${clean}`;
  };

  const url = (action, params) => {
    const qs = new URLSearchParams(params || {}).toString();
    const path = `${API}/${action}`;
    const full = base ? `${base}/${path}` : path;
    return qs ? `${full}?${qs}` : full;
  };

  const readJson = async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
    if (body && body.ok === false) {
      throw new Error(body.error || "请求失败");
    }
    return body;
  };

  const jsonPost = (action, payload) =>
    fetchWithAuth(url(action), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    }).then(readJson);

  return {
    /** 目录列表：组件要 [{name, type: "dir"|"file", size}] */
    async list(path) {
      const real = toReal(path);
      const res = await fetchWithAuth(url("list", { path: real, t: Date.now() }));
      const body = await readJson(res);
      return (body.items || []).map((it) => ({
        name: it.name,
        type: it.is_dir ? "dir" : "file",
        size: it.is_dir ? 0 : it.size || 0,
        mtime: it.modified || "",
      }));
    },

    /** 读取文本：{code: 0, data} */
    async content(path) {
      const res = await fetchWithAuth(url("text", { path: toReal(path), t: Date.now() }));
      const body = await readJson(res);
      return { code: 0, data: body.data || "", msg: "" };
    },

    /** 保存文本 */
    async save(path, data) {
      const res = await fetchWithAuth(url("text", { path: toReal(path) }), {
        method: "PUT",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: data,
      });
      await readJson(res);
      return { code: 0, msg: "" };
    },

    /** 上传单个文件 */
    async upload(path, file) {
      const res = await fetchWithAuth(url("upload", { path: toReal(path) }), {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      await readJson(res);
      return { code: 0, msg: "" };
    },

    /** 新建文件或文件夹 */
    async create(act, path) {
      if (act === "folder") {
        await jsonPost("mkdir", { path: toReal(path) });
        return { code: 0, msg: "" };
      }
      const res = await fetchWithAuth(url("upload", { path: toReal(path) }), {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "",
      });
      await readJson(res);
      return { code: 0, msg: "" };
    },

    /** 重命名 / 移动 */
    async rename(path, newPath) {
      await jsonPost("move", { from: toReal(path), to: toReal(newPath) });
      return { code: 0, msg: "" };
    },

    /** 删除（设备端不支持递归删非空目录，会返回错误） */
    async remove(path) {
      const res = await fetchWithAuth(url("file", { path: toReal(path) }), { method: "DELETE" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) {
        return { code: -1, msg: (body && body.error) || `HTTP ${res.status}` };
      }
      return { code: 0, msg: "" };
    },

    /** 文件信息：设备不提供 stat，用父目录列表里的一条 */
    async info(path) {
      const real = toReal(path);
      const parentReal = real.split("/").slice(0, -1).join("/") || root;
      const name = real.split("/").pop();
      let entry = null;
      try {
        const res = await fetchWithAuth(url("list", { path: parentReal, t: Date.now() }));
        const body = await readJson(res);
        entry = (body.items || []).find((it) => it.name === name) || null;
      } catch (_err) {
        entry = null;
      }
      if (!entry) throw new Error("找不到该项目");
      return {
        code: 0,
        msg: "",
        data: {
          type: entry.is_dir ? "dir" : "file",
          size: entry.is_dir ? 0 : entry.size || 0,
          files: 0,
          folders: 0,
          created: entry.modified || "",
          modified: entry.modified || "",
          accessed: entry.modified || "",
          mode: entry.is_dir ? "drwx" : "-rw-",
          writable: true,
          path,
        },
      };
    },

    /** 图片 / 视频预览：取整个文件的 blob URL */
    async media(path) {
      const res = await fetchWithAuth(url("file", { path: toReal(path), t: Date.now() }));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const objectUrl = URL.createObjectURL(await res.blob());
      return {
        url: objectUrl,
        revoke() {
          URL.revokeObjectURL(objectUrl);
        },
      };
    },

    /** 文档预览：取原始字节，交给 docx-preview / SheetJS 在浏览器里解析 */
    async bytes(path) {
      const res = await fetchWithAuth(url("file", { path: toReal(path), t: Date.now() }));
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body && body.error) || `HTTP ${res.status}`);
      }
      return res.arrayBuffer();
    },

    /** 解压：在设备本机解到压缩包旁边，加载项不碰数据 */
    async unzip(path) {
      return jsonPost("unzip", { path: toReal(path) });
    },

    /** 压缩：设备本机压成 zip，命名由设备决定 */
    async zip(path) {
      return jsonPost("zip", { path: toReal(path) });
    },

    /** 下载到浏览器（目录不支持打包） */
    async download(path) {
      const real = toReal(path);
      const res = await fetchWithAuth(url("file", { path: real, t: Date.now() }));
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body && body.error) || "下载失败（目录不支持直接下载）");
      }
      const blobUrl = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = real.split("/").pop() || "download";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    },

    /** NAS 上没有集成品牌图标 */
    async brand() {
      throw new Error("no brand");
    },
  };
}
