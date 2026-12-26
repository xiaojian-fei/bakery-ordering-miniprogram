'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shopFixture, buyer, owner, staff } = require('./support/shop-fixture');

test('店主售后按申请关联旧订单，跨页仍能用最新订单版本执行退款', async () => {
  const { paid, orders, queries, afterSales, fulfillment, refunds, setTime } = shopFixture();
  const old = await paid({ delivery: true });
  setTime(1000100);
  const newer = await paid();
  for (let index = 0; index < 49; index++) {
    await orders.create(buyer, {
      requestId: 'extra-order-' + index, deliveryType: 'pickup',
      items: [{ productId: 'cookie', quantity: 1 }]
    });
  }
  const recent = await queries.list(owner, { manage: true, limit: 50 });
  assert.ok(!recent.items.some(order => order._id === old._id));
  const target = await afterSales.apply(buyer, {
    orderId: old._id, requestId: 'old-order-apply', reason: '取消配送'
  });
  const accepted = await fulfillment.act(staff, 'accept', {
    orderId: old._id, expectedVersion: old.version, requestId: 'old-order-accept'
  });
  await afterSales.review(owner, {
    afterSaleId: target._id, expectedVersion: target.version, decision: 'approve',
    reason: '同意退款', requestId: 'old-order-review'
  });
  setTime(1000200);
  await afterSales.apply(buyer, { orderId: newer._id, requestId: 'new-order-apply', reason: '取消自取' });

  const first = await afterSales.list(owner, { manage: true, limit: 1 });
  assert.equal(first.items[0].orderId, newer._id);
  assert.ok(first.nextCursor);
  const second = await afterSales.list(owner, { manage: true, limit: 1, cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  const [record] = second.items;
  assert.equal(record._id, target._id);
  assert.deepEqual(record.orderSummary, {
    status: accepted.status, version: accepted.version, totalCents: old.amounts.totalCents,
    items: [{ name: '测试司康', quantity: 2 }]
  });
  const refund = await refunds.refundApproved(owner, record._id, { expectedOrderVersion: record.orderSummary.version });
  assert.equal(refund.status, 'SUCCEEDED');
  assert.equal(refund.orderId, old._id);
  assert.equal(refund.amountCents, old.amounts.totalCents);
  const personal = await afterSales.list(buyer);
  assert.ok(personal.items.every(item => !Object.hasOwn(item, 'orderSummary')));
});

test('经营统计按本地自然日默认包含今天，跨月查询保留 31 天上限', async t => {
  const { defaultStatisticsDates, statisticsRange } = await import('../web/views/owner.js');
  const originalZone = process.env.TZ;
  t.after(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  });
  process.env.TZ = 'Asia/Shanghai';
  for (const time of ['00:00', '07:59', '08:00']) {
    assert.deepEqual(defaultStatisticsDates(new Date('2026-12-01T' + time + ':00+08:00')),
      { start: '2026-11-25', end: '2026-12-01' });
  }
  assert.deepEqual(statisticsRange('2026-11-01', '2026-12-01'), {
    startAt: Date.parse('2026-11-01T00:00:00+08:00'), endAt: Date.parse('2026-12-02T00:00:00+08:00')
  });
  assert.throws(() => statisticsRange('2026-10-31', '2026-12-01'), /31 天/);
  assert.throws(() => statisticsRange('', '2026-12-01'), /有效的日期范围/);
  assert.throws(() => statisticsRange('2026-12-02', '2026-12-01'), /有效的日期范围/);
});
