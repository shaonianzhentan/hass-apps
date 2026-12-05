/**
 * cookie 相关的纯函数：域名匹配、登录态判定、请求头拼装。
 * 站点可以随意加，只有内置配方的那几个站点能精确判断「已登录」，
 * 其余站点退化成「有 cookie / 无 cookie」。
 */

// 判定登录态的标记 cookie：命中任意一个就算已登录
const RECIPES = [
  { suffix: 'music.163.com', markers: ['MUSIC_U'], loginUrl: 'https://music.163.com/' },
  { suffix: '163.com', markers: ['MUSIC_U'], loginUrl: 'https://music.163.com/' },
  { suffix: 'ximalaya.com', markers: ['1&_token', '1%26_token', 'token'], loginUrl: 'https://www.ximalaya.com/' },
  { suffix: 'bilibili.com', markers: ['SESSDATA'], loginUrl: 'https://passport.bilibili.com/login' },
  { suffix: 'weixin.qq.com', markers: ['wwrtx.sid', 'wwrtx.vid'], loginUrl: 'https://work.weixin.qq.com/' },
  // 网页版助手的登录态：命中任一标记即视为已登录
  {
    suffix: 'doubao.com',
    markers: ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'uid_tt_ss'],
    loginUrl: 'https://www.doubao.com/chat/',
  },
  {
    suffix: 'yuanbao.tencent.com',
    markers: ['hy_user', 'hy_token', 'hy_source', 'uin', 'skey'],
    loginUrl: 'https://yuanbao.tencent.com/chat/',
  },
];

export function normalizeDomain(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return '';
  let host = raw;
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname;
    } catch {
      host = host.replace(/^[a-z]+:\/\//, '').split('/')[0];
    }
  }
  host = host.replace(/^\.+/, '').split('/')[0].split(':')[0];
  return host;
}

export function recipe(domain) {
  const host = normalizeDomain(domain);
  return RECIPES.find((item) => host === item.suffix || host.endsWith(`.${item.suffix}`)) || null;
}

function cookieMatch(cookieDomain, siteDomain) {
  const cd = String(cookieDomain || '').replace(/^\.+/, '').toLowerCase();
  const sd = normalizeDomain(siteDomain);
  if (!cd || !sd) return false;
  return sd === cd || sd.endsWith(`.${cd}`) || cd.endsWith(`.${sd}`);
}

/**
 * cookie 排序键：CDP 的返回顺序不稳定，不排序的话每次拼出来的 header 都可能不同，
 * 上层「登录态变没变」的整串比较就会每 5 秒误判一次。
 */
function cookieSortKey(cookie) {
  return [cookie.name || '', cookie.domain || '', cookie.path || ''].join('\u0000');
}

export function cookiesFor(domain, cookies) {
  return (cookies || [])
    .filter((cookie) => cookieMatch(cookie.domain, domain))
    .sort((a, b) => cookieSortKey(a).localeCompare(cookieSortKey(b)));
}

export function headerFor(domain, cookies) {
  return cookiesFor(domain, cookies)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

export function loggedIn(domain, cookies) {
  const list = cookiesFor(domain, cookies);
  if (!list.length) return false;
  const known = recipe(domain);
  if (!known) return list.length > 0 ? null : false; // null = 有 cookie 但没法判断是否登录
  return known.markers.some((marker) =>
    list.some((cookie) => cookie.name === marker || cookie.name.includes(marker)),
  );
}

export function describeDomain(domain, cookies) {
  const list = cookiesFor(domain, cookies);
  return {
    domain: normalizeDomain(domain),
    cookieCount: list.length,
    loggedIn: loggedIn(domain, cookies),
    cookieHeader: headerFor(domain, cookies),
    names: list.map((cookie) => cookie.name),
    httpOnly: list.filter((cookie) => cookie.httpOnly).map((cookie) => cookie.name),
  };
}

export function defaultLoginUrl(domain) {
  const known = recipe(domain);
  if (known) return known.loginUrl;
  const host = normalizeDomain(domain);
  return host ? `https://${host}/` : '';
}

export function looksLikeUrl(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) return true;
  return /^[^\s/]+\.[^\s/]{2,}/.test(value) && !value.includes(' ');
}
