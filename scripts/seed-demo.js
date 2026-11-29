'use strict';
/**
 * 一键铺演示数据（仅用于本地演示与录屏，不要在生产环境运行）。
 *
 *   node scripts/seed-demo.js
 *   BASE=http://127.0.0.1:8080 OWNER_PASSWORD='你的店主密码' node scripts/seed-demo.js
 *
 * 会创建：
 *   - 店员账号 staff
 *   - 顾客账号 demo（含默认收货地址）
 *   - 5 张覆盖不同状态的订单：待接单 / 配送中 / 待自取（含核销码）/ 已完成 / 已完成已退款
 *
 * 可重复执行：账号已存在则复用，订单已存在则跳过，不会重复铺。
 */
const { ApiClient } = require('./lib/api-client');

const BASE = process.env.BASE || process.env.SMOKE_BASE || 'http://127.0.0.1:8080';
const OWNER_USERNAME = process.env.OWNER_USERNAME || 'owner';
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || '';
const STAFF = { username: 'staff', password: process.env.DEMO_STAFF_PASSWORD || 'StaffDemo2026' };
const CUSTOMER = { username: 'demo', password: process.env.DEMO_CUSTOMER_PASSWORD || 'Customer2026' };
const ADDRESS_ID = 'addr-demo-1';

const rid = tag => ('seed-' + tag + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 40);
const yuan = cents => '¥' + (cents / 100).toFixed(2);

async function main() {
  const owner = new ApiClient(BASE);
  const ownerSession = await owner.login(OWNER_USERNAME, OWNER_PASSWORD);
  console.log(`店主登录成功（${ownerSession.username}）`);

  // 店员账号
  const staffList = await owner.call('GET', '/api/staff');
  if (staffList.body.staff.some(person => person.username === STAFF.username)) {
    console.log(`店员 ${STAFF.username} 已存在，跳过创建`);
  } else {
    const created = await owner.call('POST', '/api/staff', STAFF);
    console.log(`店员 ${STAFF.username}:`, created.status === 201 ? '已创建' : JSON.stringify(created.body));
  }

  // 顾客账号
  const demo = new ApiClient(BASE);
  const registered = await demo.call('POST', '/api/register', CUSTOMER);
  if (registered.status === 201) {
    console.log(`顾客 ${CUSTOMER.username}: 已创建`);
  } else if (registered.body?.error?.code === 'USERNAME_TAKEN') {
    await demo.login(CUSTOMER.username, CUSTOMER.password);
    console.log(`顾客 ${CUSTOMER.username}: 已存在，直接登录`);
  } else {
    throw new Error('创建顾客失败：' + JSON.stringify(registered.body));
  }

  const existing = await demo.action('orders.list', { limit: 20 });
  if (existing.items.length >= 5) {
    console.log(`顾客已有 ${existing.items.length} 张订单，跳过订单铺设`);
    printSummary(existing.items);
    return;
  }

  // 默认收货地址
  const addresses = await demo.action('addresses.list', { limit: 10 });
  if (!addresses.items.some(item => item._id === ADDRESS_ID)) {
    await demo.action('addresses.save', {
      addressId: ADDRESS_ID, requestId: rid('addr'), expectedVersion: 0,
      name: '演示顾客', phone: '13800001111', province: '北京市', city: '北京市',
      district: '朝阳区', detail: '建国路 88 号 6 单元 502', makeDefault: true
    });
    console.log('默认收货地址已创建');
  }

  const staff = new ApiClient(BASE);
  await staff.login(STAFF.username, STAFF.password);

  const create = (tag, items, deliveryType, extra = {}) => demo.action('orders.create', {
    requestId: rid(tag), items, deliveryType,
    ...(deliveryType === 'delivery' ? { addressId: ADDRESS_ID } : {}), ...extra
  });
  const pay = order => demo.action('orders.pay', { orderId: order._id, outcome: 'success', expectedVersion: order.version });
  const fulfil = (action, order, extra = {}) => staff.action('fulfillment.' + action, {
    orderId: order._id, expectedVersion: order.version, requestId: rid(action), ...extra
  });

  // 1. 待接单（自取）—— 录制时由店员点「接单」
  const pending = await pay(await create('pending',
    [{ productId: 'scone-berry', quantity: 1 }], 'pickup', { remark: '下午 3 点后来取' }));

  // 2. 配送中 —— 展示发货与运单号
  let shipping = await pay(await create('shipping',
    [{ productId: 'bread-milk', quantity: 2 }], 'delivery', { remark: '请放前台' }));
  shipping = await fulfil('accept', shipping);
  shipping = await fulfil('ship', shipping, { carrier: '顺丰速运', trackingNo: 'SF8877665544' });

  // 3. 待自取 —— 录制时由店员用核销码完成
  let pickup = await pay(await create('pickup', [{ productId: 'cake-roll', quantity: 1 }], 'pickup'));
  pickup = await fulfil('accept', pickup);
  pickup = await fulfil('readyForPickup', pickup);
  const pickupCode = await demo.action('orders.pickupCode', { orderId: pickup._id });

  // 4. 已完成 —— 留给录制时「申请售后」
  let completed = await pay(await create('completed', [{ productId: 'cookie-butter', quantity: 3 }], 'pickup'));
  completed = await fulfil('accept', completed);
  completed = await fulfil('readyForPickup', completed);
  const code4 = await demo.action('orders.pickupCode', { orderId: completed._id });
  completed = await fulfil('complete', completed, { pickupCode: code4.code });

  // 5. 已完成并已退款 —— 让经营统计里有退款数据
  let refunded = await pay(await create('refunded', [{ productId: 'bagel-plain', quantity: 2 }], 'pickup'));
  refunded = await fulfil('accept', refunded);
  refunded = await fulfil('readyForPickup', refunded);
  const code5 = await demo.action('orders.pickupCode', { orderId: refunded._id });
  refunded = await fulfil('complete', refunded, { pickupCode: code5.code });
  const applied = await demo.action('afterSales.apply', {
    orderId: refunded._id, requestId: rid('as'), reason: '门店取货时发现包装破损'
  });
  await owner.action('afterSales.review', {
    afterSaleId: applied._id, expectedVersion: applied.version,
    requestId: rid('review'), decision: 'approve', reason: '确认破损，同意整单退款'
  });
  const managed = await owner.action('orders.list', { manage: true, limit: 50 });
  const target = managed.items.find(order => order._id === refunded._id);
  await owner.action('refunds.executeApproved', {
    afterSaleId: applied._id, expectedOrderVersion: target.version
  });

  const stats = await owner.action('statistics.summary', {
    startAt: Date.now() - 7 * 86400000, endAt: Date.now() + 86400000
  });

  console.log('');
  console.log('=== 演示数据已就绪 ===');
  console.log(`  待接单     : ${pending._id.slice(0, 20)}…  ${yuan(pending.amounts.totalCents)}  自取`);
  console.log(`  配送中     : ${shipping._id.slice(0, 20)}…  ${yuan(shipping.amounts.totalCents)}  运单 SF8877665544`);
  console.log(`  待自取     : ${pickup._id.slice(0, 20)}…  ${yuan(pickup.amounts.totalCents)}  核销码 ${pickupCode.code}`);
  console.log(`  已完成     : ${completed._id.slice(0, 20)}…  ${yuan(completed.amounts.totalCents)}  ← 录制时申请售后`);
  console.log(`  已完成退款 : ${refunded._id.slice(0, 20)}…  ${yuan(refunded.amounts.totalCents)}`);
  console.log(`  经营统计   : 收款 ${yuan(stats.grossCents)}　退款 ${yuan(stats.refundCents)}　净额 ${yuan(stats.netCents)}　已完成 ${stats.completedOrderCount} 单`);
  console.log('');
  console.log('账号：');
  console.log(`  店主 ${OWNER_USERNAME}（用你启动时设的密码）`);
  console.log(`  店员 ${STAFF.username} / ${STAFF.password}`);
  console.log(`  顾客 ${CUSTOMER.username} / ${CUSTOMER.password}`);
}

function printSummary(orders) {
  const byStatus = new Map();
  for (const order of orders) byStatus.set(order.status, (byStatus.get(order.status) || 0) + 1);
  console.log('当前订单：' + [...byStatus].map(([status, count]) => `${status}×${count}`).join('　'));
}

main().catch(error => {
  console.error('铺演示数据失败：' + (error && error.message ? error.message : error));
  process.exitCode = 1;
});