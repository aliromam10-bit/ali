import { describe, it, expect, beforeEach } from 'vitest';
import { TradeGuard } from '../src/trade/guard';

const SYMBOL = 'BTC/USDT:USDT';

describe('TradeGuard', () => {
  let guard: TradeGuard;

  beforeEach(() => {
    guard = new TradeGuard(5 * 60 * 1000);
  });

  it('allows a trade when nothing is active and no cooldown', () => {
    const result = guard.canPlaceOrder(SYMBOL);
    expect(result.allowed).toBe(true);
  });

  it('blocks a new order while a position is open', () => {
    guard.markFilled(SYMBOL, 'order-1');
    const result = guard.canPlaceOrder(SYMBOL);
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/position already open/);
  });

  it('blocks a new order while an order is pending', () => {
    guard.beginOrder(SYMBOL, 'BUY', 'order-1');
    expect(guard.isPendingOrder(SYMBOL)).toBe(true);
    const result = guard.canPlaceOrder(SYMBOL);
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/pending order|cooldown/);
  });

  it('starts a cooldown as soon as an order is submitted (beginOrder)', () => {
    guard.beginOrder(SYMBOL, 'BUY', 'order-1');

    expect(guard.isInCooldown(SYMBOL)).toBe(true);
    expect(guard.getRemainingCooldownMs(SYMBOL)).toBeGreaterThan(0);

    const result = guard.canPlaceOrder(SYMBOL);
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/cooldown/);
  });

  it('blocks new trades while the cooldown is running even after the position is closed', () => {
    guard.beginOrder(SYMBOL, 'BUY', 'order-1');
    guard.markFilled(SYMBOL, 'order-1');
    guard.closePosition(SYMBOL);

    expect(guard.isPositionOpen(SYMBOL)).toBe(false);
    expect(guard.isInCooldown(SYMBOL)).toBe(true);

    const result = guard.canPlaceOrder(SYMBOL);
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/cooldown/);
  });

  it('clears the pending order (and its cooldown) when the order never fills', () => {
    guard.beginOrder(SYMBOL, 'BUY', 'order-1');
    guard.clearPending(SYMBOL);
    expect(guard.canPlaceOrder(SYMBOL).allowed).toBe(true);
    expect(guard.isInCooldown(SYMBOL)).toBe(false);
  });

  it('serializes order placement with the mutex', () => {
    expect(guard.acquireLock()).toBe(true);
    expect(guard.acquireLock()).toBe(false);
    expect(guard.placingOrder).toBe(true);
    guard.releaseLock();
    expect(guard.acquireLock()).toBe(true);
    guard.releaseLock();
  });

  it('deduplicates by signal id so the same signal cannot open two orders', () => {
    expect(guard.hasProcessedSignal('sig-1')).toBe(false);
    expect(guard.canPlaceOrder(SYMBOL).allowed).toBe(true);
    guard.markSignalProcessed('sig-1');
    expect(guard.hasProcessedSignal('sig-1')).toBe(true);
  });

  it('deduplicates order ids', () => {
    expect(guard.hasSeenOrderId('o1')).toBe(false);
    guard.markOrderId('o1');
    expect(guard.hasSeenOrderId('o1')).toBe(true);
  });

  it('deduplicates execution ids', () => {
    expect(guard.hasSeenExecutionId('e1')).toBe(false);
    guard.markExecutionId('e1');
    expect(guard.hasSeenExecutionId('e1')).toBe(true);
  });

  it('notifies only once per key within the TTL', () => {
    expect(guard.shouldNotify('sl_tp:BTCUSDT:e1')).toBe(true);
    expect(guard.shouldNotify('sl_tp:BTCUSDT:e1')).toBe(false);
    expect(guard.shouldNotify('sl_tp:BTCUSDT:e2')).toBe(true);
  });
});
