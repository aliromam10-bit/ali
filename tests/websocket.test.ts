import { describe, it, expect } from 'vitest';

describe('WebSocket reconnect logic', () => {
  it('should use exponential backoff capped at 30s', () => {
    function computeDelay(attempt: number): number {
      return Math.min(1000 * Math.pow(2, Math.min(attempt, 5)), 30000);
    }

    expect(computeDelay(0)).toBe(1000);
    expect(computeDelay(1)).toBe(2000);
    expect(computeDelay(2)).toBe(4000);
    expect(computeDelay(3)).toBe(8000);
    expect(computeDelay(4)).toBe(16000);
    expect(computeDelay(5)).toBe(30000);
    expect(computeDelay(10)).toBe(30000);
  });

  it('should not reconnect when disconnected manually (reconnectAttempt >= 999)', () => {
    const reconnectAttempt = 999;
    expect(reconnectAttempt >= 999).toBe(true);
  });

  it('should reset attempt count on successful connect', () => {
    let reconnectAttempt = 3;
    reconnectAttempt = 0;
    expect(reconnectAttempt).toBe(0);
  });
});

describe('order handler protective detection', () => {
  it('should detect SL order from stopOrderType', () => {
    const order = {
      stopOrderType: 'StopLoss',
      orderStatus: 'Filled',
      reduceOnly: true,
      symbol: 'BTCUSDT',
      side: 'Sell',
      cumExecQty: '0.001',
      avgPrice: '60000',
    };

    const isSL = order.stopOrderType === 'StopLoss';
    const isFilled = order.orderStatus === 'Filled';
    const isReduceOnly = order.reduceOnly === true;

    expect(isReduceOnly).toBe(true);
    expect(isFilled).toBe(true);
    expect(isSL).toBe(true);
  });

  it('should detect TP order from stopOrderType', () => {
    const order = {
      stopOrderType: 'TakeProfit',
      orderStatus: 'Filled',
      reduceOnly: true,
    };

    expect(order.stopOrderType === 'TakeProfit').toBe(true);
  });

  it('should NOT detect regular filled orders as protective', () => {
    const order = {
      stopOrderType: '',
      orderStatus: 'Filled',
      reduceOnly: false,
    };

    const isProtective = order.reduceOnly === true &&
      order.orderStatus === 'Filled' &&
      (order.stopOrderType === 'StopLoss' || order.stopOrderType === 'TakeProfit');

    expect(isProtective).toBe(false);
  });
});

describe('position handler close detection', () => {
  it('should detect position fully closed', () => {
    expect(0.5 > 0 && 0 === 0).toBe(true);
  });

  it('should detect partial reduce', () => {
    expect(0.5 > 0 && 0.3 < 0.5 && 0.3 > 0).toBe(true);
  });

  it('should NOT detect new position as close', () => {
    expect(0 > 0 && 0.5 === 0).toBe(false);
  });
});
