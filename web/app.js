import * as auth from './views/auth.js';
import * as catalog from './views/catalog.js';
import * as cartView from './views/cart.js';
import * as addresses from './views/addresses.js';
import * as orders from './views/orders.js';
import * as staff from './views/staff.js';
import * as owner from './views/owner.js';
import * as passwordView from './views/password.js';
import { el, clear, toast, errorToast, apiError } from './ui.js';
import { createBrowserStorage } from './storage.js';

const state = { session: null, api: null, cartCount: 0, loading: false };
const CHECKOUT_NAMESPACE = 'bakery.checkout.v1';
const ROLE_KEY = 'bakery.activeRole';

/**
 * 多角色标签页支持。
 *
 * 每个标签页在 sessionStorage 里记住自己的角色（customer / staff / owner），并在同源请求上
 * 通过 X-Active-Role 声明它。服务端据此选择该角色专属的 Cookie，于是同一浏览器打开三个标签页
 * 就能同时登录三个角色，而且令牌仍然只存在 HttpOnly Cookie 里，页面脚本拿不到原文。
 *
 * sessionStorage 是"每个标签页一份"的，所以互不干扰。
 */
const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const sameOrigin = url.startsWith('/') || url.startsWith(location.origin);
  const role = sessionStorage.getItem(ROLE_KEY);
  if (!sameOrigin || !role) return nativeFetch(input, init);
  const headers = new Headers(init.headers || {});
  headers.set('X-Active-Role', role);
  return nativeFetch(input, { ...init, headers });
};
// 恢复模块的存储由浏览器提供；不可用时读写会抛错并被映射成存储错误提示。
const storage = createBrowserStorage();

const ROUTES = [
  { pattern: /^\/?$/, view: catalog, route: 'catalog', nav: '商品', open: true },
  { pattern: /^\/product\/([A-Za-z0-9_-]{1,80})$/, view: catalog, route: 'product', open: true },
  { pattern: /^\/cart$/, view: cartView, route: 'cart', nav: '购物车', badge: true },
  { pattern: /^\/checkout$/, view: cartView, route: 'checkout' },
  { pattern: /^\/addresses$/, view: addresses, route: 'addresses', nav: '收货地址' },
  { pattern: /^\/orders$/, view: orders, route: 'orders', nav: '我的订单' },
  { pattern: /^\/password$/, view: passwordView, route: 'password' },
  { pattern: /^\/order\/([A-Za-z0-9_-]{1,80})$/, view: orders, route: 'order' },
  { pattern: /^\/staff$/, view: staff, route: 'staff', nav: '履约工作台', staff: true },
  { pattern: /^\/owner(?:\/([a-z-]+))?$/, view: owner, route: 'owner', nav: '店铺管理', owner: true }
];

function currentPath() {
  const raw = location.hash.replace(/^#/, '');
  return raw === '' ? '/' : raw;
}

function matchRoute() {
  const path = currentPath();
  for (const route of ROUTES) {
    const found = route.pattern.exec(path);
    if (found) return { ...route, param: found[1] || null };
  }
  return null;
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function buildClient(session) {
  if (!window.Bakery || typeof window.Bakery.createTradeClient !== 'function') {
    throw new Error('客户端脚本未加载，请刷新页面');
  }
  return window.Bakery.createTradeClient({
    // 员工令牌保存在服务端 HttpOnly Cookie 中，这里只声明已具备的权限。
    staffSession: session.staffRole ? { role: session.staffRole, expiresAt: session.expiresAt } : null,
    send: async envelope => {
      const response = await fetch('/api/action', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope)
      });
      if (response.status === 401) onSessionLost('登录状态已失效，请重新登录');
      return response.json();
    }
  });
}

let losing = false;
/**
 * 会话失效处理。
 *
 * 同一个浏览器只有一份会话 Cookie，另一个标签页登录别的账号会把当前会话覆盖掉。
 * 这里先确认服务端现状：仍是同一个账号就不打断用户；换成了别的账号就明确告知并回到登录页。
 */
async function onSessionLost(reason) {
  if (losing || !state.session?.authenticated) return;
  losing = true;
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin' });
    const session = await response.json();
    if (session.authenticated && state.session.openid && session.openid !== state.session.openid) {
      ctx.forceLogout(`账号已在其它标签页切换为「${session.username || '其他账号'}」，请重新登录`);
      return;
    }
    if (session.authenticated) return;  // 会话其实还在，交给这次请求自己报错
    ctx.forceLogout(reason || '登录状态已失效，请重新登录');
  } catch (_) {
    ctx.forceLogout(reason || '网络异常，请重新登录');
  } finally {
    setTimeout(() => { losing = false; }, 500);
  }
}

// 切回标签页时校验一次会话：账号被其它标签页换掉的话，立刻回到登录页。
let lastIdentityCheck = 0;
async function validateSessionOnFocus() {
  if (!state.session?.authenticated) return;
  const now = Date.now();
  if (now - lastIdentityCheck < 1000) return;
  lastIdentityCheck = now;
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin' });
    const session = await response.json();
    if (!session.authenticated) return ctx.forceLogout('登录状态已失效，请重新登录');
    if (state.session.openid && session.openid !== state.session.openid) {
      ctx.forceLogout(`账号已在其它标签页切换为「${session.username || '其他账号'}」，请重新登录`);
    }
  } catch (_) { /* 离线时不做处理 */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') validateSessionOnFocus();
});
window.addEventListener('focus', validateSessionOnFocus);

const ctx = {
  get api() { return state.api; },
  /**
   * 恢复工具集：把“先记录后发送”的三条路径接到浏览器存储上。
   * runtime 只提供可信身份与客户端，恢复模块本身不感知平台。
   */
  recovery() {
    const session = state.session;
    const api = state.api;
    const TradeApiError = window.Bakery.TradeApiError;
    const runtime = {
      client: api,
      subjectId: session.openid,
      checkoutNamespace: CHECKOUT_NAMESPACE,
      async assertIdentity() {
        const actor = await api.identity.me();
        if (actor?.openid !== session.openid) throw new TradeApiError('SESSION_CHANGED');
      }
    };
    return {
      checkout: window.Bakery.createCheckoutRecovery({
        client: api, storage, subjectId: session.openid, namespace: CHECKOUT_NAMESPACE
      }),
      fulfillment: window.Bakery.createFulfillmentRecovery({ runtime, storage }),
      afterSale: window.Bakery.createAfterSaleRecovery({ runtime, storage }),
      ownerAfterSale: window.Bakery.createAfterSaleRecovery({ runtime, storage, owner: true })
    };
  },
  get session() { return state.session; },
  get isStaff() { return Boolean(state.session && state.session.staffRole); },
  get isOwner() { return Boolean(state.session && state.session.staffRole === 'owner'); },
  get cartCount() { return state.cartCount; },
  navigate(hash) {
    const target = hash.startsWith('#') ? hash : '#' + hash;
    if (location.hash === target) render();
    else location.hash = target;
  },
  async refreshSession() {
    const response = await fetch('/api/session', { credentials: 'same-origin' });
    state.session = await response.json();
    if (state.session.authenticated) {
      state.api = buildClient(state.session);
      await ctx.refreshCartCount();
    } else {
      state.api = null;
      state.cartCount = 0;
    }
    return state.session;
  },
  async refreshCartCount() {
    if (!state.api) { state.cartCount = 0; renderNav(); return 0; }
    try {
      const cart = await state.api.cart.get();
      state.cartCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    } catch (_) {
      state.cartCount = 0;
    }
    renderNav();
    return state.cartCount;
  },
  async login(username, password) {
    const { status, body } = await postJson('/api/login', { username, password });
    if (status !== 200) throw new Error(apiError(body, '登录失败'));
    if (body.role) sessionStorage.setItem(ROLE_KEY, body.role);
    state.session = { ...body, expiresAt: body.expiresAt };
    await ctx.refreshSession();
    return state.session;
  },
  async register(username, password) {
    const { status, body } = await postJson('/api/register', { username, password });
    if (status !== 201) throw new Error(apiError(body, '注册失败'));
    if (body.role) sessionStorage.setItem(ROLE_KEY, body.role);
    await ctx.refreshSession();
    return state.session;
  },
  /** 服务端已经注销（例如改密后强制重新登录）时清空本地状态并回到登录页。 */
  forceLogout(message) {
    Promise.resolve(storage.clearNamespace(CHECKOUT_NAMESPACE)).catch(() => {});
    sessionStorage.removeItem(ROLE_KEY);
    state.session = { authenticated: false };
    state.api = null;
    state.cartCount = 0;
    location.hash = '#/';
    render();
    if (message) toast(message, 'ok');
  },
  async logout() {
    try {
      await postJson('/api/logout', {});
    } finally {
      // 先让服务端按本标签页的角色注销，再清本地角色与草稿；即使网络失败也确保本地态清理
      sessionStorage.removeItem(ROLE_KEY);
      try { await storage.clearNamespace(CHECKOUT_NAMESPACE); } catch (_) { /* 存储不可用时忽略 */ }
      state.session = { authenticated: false };
      state.api = null;
      state.cartCount = 0;
      location.hash = '#/';
      render();
    }
  }
};

const ROLE_TEXT = { customer: '顾客', staff: '店员', owner: '店主' };

function renderNav() {
  const nav = document.getElementById('nav');
  const account = document.getElementById('account');
  clear(nav);
  clear(account);
  if (!state.session?.authenticated) return;

  const active = currentPath();
  const items = ROUTES.filter(route => route.nav);
  for (const route of items) {
    if (route.staff && !ctx.isStaff) continue;
    if (route.owner && !ctx.isOwner) continue;
    const target = route.route === 'owner' ? '#/owner' : ({ catalog: '#/', cart: '#/cart',
      addresses: '#/addresses', orders: '#/orders', staff: '#/staff' })[route.route];
    const isActive = route.route === 'owner' ? active.startsWith('/owner')
      : (route.route === 'catalog' ? active === '/' : active === target.replace(/^#/, ''));
    const link = el('a', { href: target, class: isActive ? 'active' : '' }, route.nav);
    if (route.badge && state.cartCount > 0) link.appendChild(el('span', { class: 'count' }, state.cartCount));
    nav.appendChild(link);
  }

  account.appendChild(el('span', { class: 'role-tag' },
    ROLE_TEXT[state.session.staffRole || state.session.role] || '顾客'));
  account.appendChild(el('span', {}, state.session.username || ''));
  account.appendChild(el('button', {
    class: 'ghost small',
    onclick: () => ctx.navigate('#/password')
  }, '修改密码'));
  account.appendChild(el('button', {
    class: 'ghost small',
    onclick: async () => { try { await ctx.logout(); } catch (error) { errorToast(error); } }
  }, '退出'));
}

async function render() {
  const mount = document.getElementById('main');
  const route = matchRoute();
  renderNav();

  const session = state.session;
  if (!session?.authenticated) {
    // 员工页面也要先登录，登录后按角色决定能否进入。
    if (route && (route.staff || route.owner)) history.replaceState(null, '', '#/');
    auth.render(ctx, mount);
    return;
  }
  if (!route) {
    clear(mount).appendChild(el('p', { class: 'empty' }, '页面不存在，返回 ', el('a', { href: '#/' }, '商品列表')));
    return;
  }
  if (route.staff && !ctx.isStaff) {
    toast('当前身份无权访问履约工作台', 'error');
    location.hash = '#/';
    return;
  }
  if (route.owner && !ctx.isOwner) {
    toast('当前身份无权访问店铺管理', 'error');
    location.hash = '#/';
    return;
  }
  if (state.loading) return;
  state.loading = true;
  clear(mount).appendChild(el('p', { class: 'loading' }, '加载中…'));
  try {
    await route.view.render(ctx, mount, route.param, route.route);
  } catch (error) {
    clear(mount).appendChild(el('div', { class: 'card' },
      el('h2', {}, '页面加载失败'),
      el('p', { class: 'desc' }, error && error.message ? error.message : '请稍后重试'),
      el('button', { class: 'primary', onclick: () => render() }, '重试')));
  } finally {
    state.loading = false;
  }
}

async function boot() {
  try {
    await ctx.refreshSession();
  } catch (error) {
    errorToast(error);
  }
  window.addEventListener('hashchange', render);
  await render();
}

boot();