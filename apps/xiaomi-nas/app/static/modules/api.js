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
  // 本加载项只走 Ingress，宿主不注入 apiBase，所以这里用相对路径；
  // 留这个口子是为了页面被别的端口直接引用时还能指到 8109。
  const base = String((hass && hass.apiBase) || "").replace(/\/+$/, "");
  // 宿主可能先把 hass 交过来、稍后才把 fetchWithAuth 换成自己的实现，
  // 所以这里只能在调用时取，不能创建时闭包捕获（否则会拿到 HA 原生那版，
  // 它按 origin + path 拼地址，相对路径会拼成 http://host:8123api/list）。
  const fetchWithAuth = (path, init) => {
    const fn = hass && typeof hass.fetchWithAuth === "function" ? hass.fetchWithAuth : null;
    return fn ? fn.call(hass, path, init) : fetch(path, init);
  };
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

  // 换一个短时只读签名，拼成 /api/file 的地址。
  // <video src>/<img src> 是浏览器自己发请求，挂不上 Authorization 头，
  // 有了这个地址就能让它直接发 Range 请求：边下边播、能拖进度、不占整份内存。
  // 后端没有 /api/sign 时只试一次，之后一律走整份读 blob，避免每次都白打一个请求
  let signSupported = true;
  const signFile = async (real) => {
    if (!signSupported) return "";
    const res = await fetchWithAuth(url("sign", { path: real, t: Date.now() }));
    if (!res.ok) {
      signSupported = false;
      return "";
    }
    const body = await res.json().catch(() => ({}));
    if (!body || body.ok === false || !body.sig) return "";
    return url("file", { path: real, exp: body.exp, sig: body.sig });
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
      const real = toReal(path);
      // 优先走签名地址：浏览器自己发 Range，视频边下边播、可拖进度条。
      let signed = "";
      try {
        signed = await signFile(real);
      } catch (e) {
        signed = "";
      }
      if (signed) {
        return {
          url: signed,
          revoke() {
            /* 签名地址不是 object URL，没有要回收的东西 */
          },
        };
      }
      // 兜底：后端没有 /api/sign（老版本）就退回整份读成 blob
      const res = await fetchWithAuth(url("file", { path: real, t: Date.now() }));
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
