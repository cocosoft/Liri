/**
 * GitHub #289：MemoryPerformanceMonitor 统计边界（同毫秒、bucketCount=0、limit=0）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryPerformanceMonitor } from '@openliri/infra/memory/utils/MemoryPerformanceMonitor';

type MonitorWithRecords = {
  operationRecords: Array<{
    timestamp: Date;
    operation: 'create' | 'read' | 'update' | 'delete' | 'search';
    success: boolean;
    duration: number;
  }>;
};

afterEach(() => {
  MemoryPerformanceMonitor.getInstance().clear();
});

describe('MemoryPerformanceMonitor 边界（#289）', () => {
  it('同毫秒两条记录 operationsPerSecond 为有限值', () => {
    const monitor = MemoryPerformanceMonitor.getInstance();
    const records = (monitor as unknown as MonitorWithRecords).operationRecords;
    const ts = new Date('2026-01-01T00:00:00.000Z');
    records.push(
      {
        timestamp: new Date(ts),
        operation: 'read',
        success: true,
        duration: 5,
      },
      { timestamp: new Date(ts), operation: 'read', success: true, duration: 5 }
    );

    const stats = monitor.getOperationStats();
    expect(Number.isFinite(stats.operationsPerSecond)).toBe(true);
  });

  it('bucketCount=0 / timeWindowMs=0 返回空数组不抛异常', () => {
    const monitor = MemoryPerformanceMonitor.getInstance();
    monitor.recordOperation({
      operation: 'search',
      success: true,
      duration: 1,
      resultCount: 0,
    });
    expect(monitor.getOperationTrend(1000, 0)).toEqual([]);
    expect(monitor.getOperationTrend(0, 5)).toEqual([]);
  });

  it('getOperationRecords limit=0 返回空数组', () => {
    const monitor = MemoryPerformanceMonitor.getInstance();
    monitor.recordOperation({ operation: 'read', success: true, duration: 1 });
    expect(monitor.getOperationRecords(undefined, 0)).toEqual([]);
  });
});
