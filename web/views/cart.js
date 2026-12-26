import { el, clear, money, pageHead, empty, errorToast, toast, requestId } from '../ui.js';

export async function render(ctx, mount, param, route) {
  if (route === 'checkout') return checkout(ctx, mount);
  return cart(ctx, mount);
}

async function cart(ctx, mount) {
  clear(mount).appendChild(el('p', { class: 'loading' }, '加载中…'));
  let data;
  try {
    data = await ctx.api.cart.get();
  } catch (error) {
    clear(mount).appendChild(el('div', { class: 'card' }, el('p', {}, error.message || '购物车加载失败')));
    return;
  }
  await ctx.refreshCartCount();

  clear(mount);
  mount.appendChild(pageHead('购物车', data.items.length ? `共 ${data.items.length} 种商品` : '还没有挑选商品'));

  if (data.items.length === 0) {
    mount.appendChild(el('div', { class: 'card' }, empty('购物车是空的。'), el('a', { href: '#/' }, '去挑选商品 →')));
    return;
  }

  const card = el('div', { class: 'card' });
  const subtotalValue = el('span', {}, money(data.estimatedSubtotalCents));
  const checkoutButton = data.canCheckout
    ? el('button', { class: 'primary' }, '去结算')
    : el('button', { class: 'primary', disabled: true, title: '请先处理库存或下架问题' }, '暂时无法结算');

  let version = data.version;
  let queue = Promise.resolve();
  let pendingCount = 0;
  let aborted = false;
  const lines = new Map(data.items.map(item => [item.productId, { ...item }]));

  const refreshLocalSubtotal = () => {
    let total = 0;
    for (const line of lines.values()) {
      total += (line.unitPriceCents || 0) * line.quantity;
    }
    subtotalValue.textContent = money(total);
  };

  // 将连续的增减、移除和清空操作按顺序串行化，每步使用上一步返回的新版本号，
  // 避免同一商品或不同商品连续快速点击触发 VERSION_CONFLICT。
  const enqueue = work => {
    pendingCount += 1;
    checkoutButton.disabled = true;
    const task = queue.then(async () => {
      if (aborted) return;
      try {
        const result = await work(version);
        if (result && Number.isSafeInteger(result.version)) version = result.version;
      } catch (error) {
        aborted = true;
        errorToast(error);
      }
    }).finally(async () => {
      pendingCount -= 1;
      if (pendingCount === 0) {
        if (location.hash === '#/cart') await cart(ctx, mount);
        else await ctx.refreshCartCount();
      }
    });
    queue = task.catch(() => {});
  };

  if (data.canCheckout) {
    checkoutButton.addEventListener('click', async () => {
      await queue;
      if (!aborted && lines.size > 0) ctx.navigate('#/checkout');
    });
  }

  for (const item of data.items) {
    const line = lines.get(item.productId);
    const value = el('span', { class: 'value' }, line.quantity);
    const lineTotal = el('div', { style: 'min-width:80px;text-align:right;font-weight:600' }, money(line.lineTotalCents));
    const dec = el('button', { class: 'small' }, '－');
    const inc = el('button', { class: 'small' }, '＋');
    const remove = el('button', { class: 'ghost small' }, '移除');

    const updateQty = nextQuantity => {
      if (aborted || line.quantity <= 0) return;
      if (nextQuantity > 99) { toast('单个商品最多 99 件', 'error'); return; }
      const clamped = Math.max(0, nextQuantity);
      if (clamped === line.quantity) return;
      line.quantity = clamped;
      value.textContent = clamped;
      lineTotal.textContent = money((line.unitPriceCents || 0) * clamped);
      if (clamped === 0) {
        dec.disabled = true;
        inc.disabled = true;
        remove.disabled = true;
      }
      refreshLocalSubtotal();
      enqueue(currentVersion => ctx.api.cart.setLine({
        productId: item.productId, quantity: clamped, expectedVersion: currentVersion, requestId: requestId()
      }));
    };

    dec.addEventListener('click', () => updateQty(line.quantity - 1));
    inc.addEventListener('click', () => updateQty(line.quantity + 1));
    remove.addEventListener('click', () => updateQty(0));

    card.appendChild(el('div', { class: 'line-item' },
      el('div', { class: 'grow' },
        el('div', { class: 'name' }, item.name),
        el('div', { class: 'desc', style: 'color:#8a7a68;font-size:13px' },
          money(item.unitPriceCents) + ' × ' + item.quantity + '　可售 ' + item.available),
        item.issue ? el('div', { style: 'color:#a8443a;font-size:13px' }, issueText(item.issue)) : null),
      el('div', { class: 'qty' }, dec, value, inc),
      lineTotal,
      remove));
  }

  const clearButton = el('button', { class: 'ghost small' }, '清空购物车');
  clearButton.addEventListener('click', () => {
    if (aborted) return;
    clearButton.disabled = true;
    for (const line of lines.values()) line.quantity = 0;
    refreshLocalSubtotal();
    enqueue(async currentVersion => {
      const result = await ctx.api.cart.clear({ expectedVersion: currentVersion, requestId: requestId() });
      toast('购物车已清空', 'ok');
      return result;
    });
  });

  mount.appendChild(card);
  mount.appendChild(el('div', { class: 'card' },
    el('div', { class: 'summary' },
      el('div', {}, el('span', {}, '商品合计（不含运费）'), subtotalValue)),
    el('div', { class: 'actions', style: 'margin-top:16px;justify-content:space-between' },
      clearButton,
      checkoutButton)));
}

const issueText = code => ({
  PRODUCT_NOT_FOUND: '商品已不存在，请移除',
  PRODUCT_UNAVAILABLE: '商品已下架，请移除',
  OUT_OF_STOCK: '库存不足，请调整数量'
})[code] || '该项暂时无法结算';

async function checkout(ctx, mount) {
  clear(mount).appendChild(el('p', { class: 'loading' }, '加载中…'));
  let cartData;
  let addresses = [];
  try {
    [cartData] = await Promise.all([ctx.api.cart.get()]);
    const page = await ctx.api.addresses.list({ limit: 50 });
    addresses = page.items;
  } catch (error) {
    clear(mount).appendChild(el('div', { class: 'card' }, el('p', {}, error.message || '加载失败')));
    return;
  }
  if (cartData.items.length === 0) {
    clear(mount).appendChild(el('div', { class: 'card' }, empty('购物车为空，无法结算。'), el('a', { href: '#/' }, '去挑选商品 →')));
    return;
  }

  let deliveryType = addresses.length > 0 ? 'delivery' : 'pickup';
  let addressId = (addresses.find(item => item.isDefault) || addresses[0])?._id || '';
  const items = cartData.items.map(item => ({ productId: item.productId, quantity: item.quantity }));

  const summaryBox = el('div', { class: 'summary' });
  const addressBox = el('div', {});
  const submit = el('button', { class: 'primary', disabled: true }, '提交订单');
  let displayedQuote = null;
  let quoteSequence = 0;
  // 存在未确认草稿时锁定提交；报价完成后不能把它重新解禁。
  let submitLocked = false;
  const remark = el('textarea', { placeholder: '备注（选填，最多 200 字）' });

  const quote = async () => {
    const sequence = ++quoteSequence;
    displayedQuote = null;
    submit.disabled = true;
    clear(summaryBox).appendChild(el('div', {}, el('span', {}, '计算中…'), el('span', {}, '')));
    try {
      const data = await ctx.api.orders.quote({
        items,
        deliveryType,
        ...(deliveryType === 'delivery' ? { addressId } : {})
      });
      if (sequence !== quoteSequence) return;
      clear(summaryBox);
      for (const line of data.items) {
        summaryBox.appendChild(el('div', {},
          el('span', {}, line.name + ' × ' + line.quantity), el('span', {}, money(line.lineTotalCents))));
      }
      summaryBox.appendChild(el('div', {}, el('span', {}, '运费'),
        el('span', {}, data.shippingCents > 0 ? money(data.shippingCents) : '包邮')));
      summaryBox.appendChild(el('div', { class: 'total' },
        el('span', {}, '应付总额'), el('span', {}, money(data.totalCents))));
      displayedQuote = data;
      submit.disabled = submitLocked;
    } catch (error) {
      if (sequence !== quoteSequence) return;
      clear(summaryBox).appendChild(el('div', {}, el('span', {}, error.message || '报价失败'), el('span', {}, '')));
      submit.disabled = true;
    }
  };

  const drawAddress = () => {
    clear(addressBox);
    if (deliveryType !== 'delivery') {
      addressBox.appendChild(el('p', { class: 'desc', style: 'color:#8a7a68;font-size:13px;margin:0' },
        '自取订单无需地址，到店后凭核销码提货。'));
      return;
    }
    if (addresses.length === 0) {
      addressBox.appendChild(el('p', { style: 'color:#a8443a;margin:0' },
        '还没有收货地址，请先 ', el('a', { href: '#/addresses' }, '添加地址'), '。'));
      return;
    }
    const select = el('select', {
      onchange: event => { addressId = event.target.value; quote(); }
    }, ...addresses.map(item => el('option', { value: item._id, selected: item._id === addressId },
      `${item.name}　${item.phone}　${item.province}${item.city}${item.district}${item.detail}`)));
    addressBox.appendChild(select);
  };

  const radio = value => el('label', { style: 'display:inline-flex;gap:6px;align-items:center;margin-right:18px' },
    el('input', {
      type: 'radio', name: 'delivery', value, checked: deliveryType === value,
      onchange: () => {
        deliveryType = value;
        if (deliveryType === 'delivery' && !addressId) addressId = addresses[0]?._id || '';
        drawAddress();
        quote();
      }
    }), value === 'delivery' ? '配送' : '到店自取');

  submit.addEventListener('click', async () => {
    if (submit.disabled || !displayedQuote) return;
    if (deliveryType === 'delivery' && !addressId) { toast('请选择收货地址', 'error'); return; }
    submit.disabled = true;
    submit.textContent = '提交中…';
    const controls = mount.querySelectorAll('input[name="delivery"], select, textarea');
    for (const control of controls) control.disabled = true;
    const recovery = ctx.recovery().checkout;
    const api = ctx.api;
    let order;
    try {
      // 先落草稿再发送：断网或关闭页面后可用同一 requestId 找回，不会重复下单。
      const attempt = await recovery.prepare({
        requestId: requestId(), items, deliveryType,
        ...(deliveryType === 'delivery' ? { addressId } : {}),
        ...(remark.value.trim() ? { remark: remark.value.trim() } : {})
      }, { confirmedQuote: displayedQuote });
      order = await attempt.submit();
    } catch (error) {
      if (!mount.isConnected) return;
      errorToast(error);
      if (error.code === 'CHECKOUT_RECOVERY_REQUIRED' || error.uncertain === true) {
        return checkout(ctx, mount);
      }
      for (const control of controls) control.disabled = false;
      submit.textContent = '提交订单';
      if (error.code === 'PRICE_CHANGED') return quote();
      submit.disabled = false;
      return;
    }

    // 订单已经创建。购物车被其他页面改动时保留新内容，清理失败也不能再次开放提交。
    let message = '下单成功，请在 15 分钟内完成支付';
    try {
      await api.cart.clear({ expectedVersion: cartData.version, requestId: requestId() });
    } catch (error) {
      message = error.code === 'VERSION_CONFLICT'
        ? '下单成功，购物车有新改动，已保留'
        : '下单成功，购物车清理结果未确认，请核对购物车';
    }
    try {
      await recovery.discard({ confirmedOrderId: order._id });
    } catch (_) {
      message += '。本机结算草稿未清除，请稍后核对';
    }
    if (ctx.api !== api) return;
    await ctx.refreshCartCount();
    if (!mount.isConnected) return;
    toast(message, 'ok');
    ctx.navigate('#/order/' + order._id);
  });

  clear(mount);
  mount.appendChild(el('p', { style: 'margin:0 0 14px' }, el('a', { href: '#/cart' }, '← 返回购物车')));
  mount.appendChild(pageHead('确认订单', '配送按省份计算运费，满额包邮。'));

  // 上次结算如果中断在这里，先让用户确认，再决定是否开新的结算。
  let draft = null;
  try { draft = await ctx.recovery().checkout.inspect(); }
  catch (error) {
    // 身份类错误由全局会话处理；只提示草稿本身的问题
    if (!['UNAUTHENTICATED', 'SESSION_CHANGED', 'FORBIDDEN', 'CHECKOUT_IDENTITY_MISMATCH'].includes(error.code)) {
      toast(error.message || '本机草稿不可读', 'error');
    }
  }
  if (draft) {
    submitLocked = true;
    mount.appendChild(draftBanner(ctx, draft, () => checkout(ctx, mount)));
    submit.disabled = true;
    submit.textContent = '请先处理上次的结算';
  }

  mount.appendChild(el('div', { class: 'card' },
    el('h2', {}, '履约方式'),
    el('div', {}, radio('delivery'), radio('pickup')),
    el('div', { style: 'margin-top:14px' }, addressBox)));

  mount.appendChild(el('div', { class: 'card' },
    el('h2', {}, '订单备注'),
    el('label', { class: 'field' }, el('span', {}, '给店里的说明'), remark)));

  mount.appendChild(el('div', { class: 'card' },
    el('h2', {}, '费用明细'),
    summaryBox,
    el('div', { class: 'actions', style: 'margin-top:16px' }, submit)));

  drawAddress();
  await quote();
}
const DRAFT_TEXT = {
  PREPARED: ['有一份尚未提交的结算', '上次填好的订单还没有提交，可以继续提交，也可以放弃后重新选购。'],
  SUBMITTING: ['上次提交结果未确认', '请求已发出但没有收到确认。请先核对，再决定是否用同一请求重试，避免重复下单。'],
  UNCERTAIN: ['上次提交结果未确认', '网络或服务异常导致结果不明。重试会复用原请求，不会产生第二张订单。'],
  CONFIRMED: ['上次结算已成功', '订单已经创建成功但页面没有跟上，可以直接查看该订单。'],
  REJECTED: ['上次结算已被拒绝', '上次提交被服务端明确拒绝，可以放弃这份草稿后重新结算。']
};

function draftBanner(ctx, draft, reload) {
  const [title, message] = DRAFT_TEXT[draft.state] || ['存在未完成的结算', '请先处理本机草稿。'];
  const actions = el('div', { class: 'actions', style: 'margin-top:12px' });

  const resolve = button => {
    button.disabled = true;
    return {
      done: () => { button.disabled = false; },
      fail: error => { errorToast(error); button.disabled = false; }
    };
  };

  if (draft.state === 'CONFIRMED' && draft.orderId) {
    actions.appendChild(el('button', {
      class: 'primary',
      onclick: async () => {
        const kit = resolve(actions.firstChild);
        try {
          await ctx.recovery().checkout.discard({ confirmedOrderId: draft.orderId });
          ctx.navigate('#/order/' + draft.orderId);
        } catch (error) { kit.fail(error); }
      }
    }, '查看该订单'));
  }

  if (draft.state !== 'REJECTED') {
    actions.appendChild(el('button', {
      class: 'primary',
      onclick: async () => {
        const kit = resolve(actions.firstChild);
        try {
          const attempt = await ctx.recovery().checkout.restore();
          if (!attempt) throw new Error('草稿已不存在，请刷新');
          const order = await attempt.submit();
          try { await ctx.recovery().checkout.discard({ confirmedOrderId: order._id }); } catch (_) { /* 忽略清理失败 */ }
          toast('已找回并提交成功', 'ok');
          ctx.navigate('#/order/' + order._id);
        } catch (error) { kit.fail(error); }
      }
    }, draft.state === 'CONFIRMED' ? '重新核对并获取订单' : '重试找回（复用原请求）'));
  }

  actions.appendChild(el('button', {
    class: 'danger',
    onclick: async () => {
      const uncertain = ['SUBMITTING', 'UNCERTAIN'].includes(draft.state);
      const question = uncertain
        ? '放弃后不再保留这次请求的记录。如果服务端其实已经创建了订单，它会出现在「我的订单」里。确定放弃？'
        : '放弃这份结算草稿？';
      if (!window.confirm(question)) return;
      const kit = resolve(actions.lastChild);
      try {
        await ctx.recovery().checkout.discard({ acknowledgeUncertain: uncertain });
        toast('已放弃本机草稿', 'ok');
        reload();
      } catch (error) { kit.fail(error); }
    }
  }, '放弃草稿'));

  return el('div', { class: 'card', style: 'border-color:#e3c3bd;background:#fdf6f4' },
    el('h2', {}, title), el('p', { style: 'margin:0;color:#6b5a46' }, message), actions);
}
