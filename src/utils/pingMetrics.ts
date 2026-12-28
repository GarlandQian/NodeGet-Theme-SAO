import type { PingRecord } from "@/types/models";

export function resolvePingSampleCounts(
  sample: Pick<PingRecord, "value" | "count" | "loss">,
) {
  const total =
    typeof sample.count === "number" && Number.isFinite(sample.count) && sample.count > 0
      ? Math.max(1, Math.round(sample.count))
      : 1;
  const reportedLoss = sample.loss;
  const lost =
    typeof reportedLoss === "number" && Number.isFinite(reportedLoss)
      ? Math.min(total, Math.max(0, Math.round((reportedLoss / 100) * total)))
      : sample.value < 0
        ? total
        : 0;
  return { total, lost, valid: total - lost };
}

export interface PingLossSample {
  time: number;
  lost: number;
  total: number;
}

function nearestIndex(sorted: number[], value: number): number {
  let low = 0;
  let high = sorted.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] < value) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && Math.abs(sorted[low - 1] - value) <= Math.abs(sorted[low] - value)) {
    return low - 1;
  }
  return low;
}

/** 将原始丢包样本按样本数加权归并到图表降采样后的时间格上。 */
export function bucketPingLoss(
  samples: PingLossSample[],
  targetTimes: number[],
): Array<number | null> {
  const out = new Array<number | null>(targetTimes.length).fill(null);
  if (targetTimes.length === 0 || samples.length === 0) return out;

  const lost = new Array<number>(targetTimes.length).fill(0);
  const total = new Array<number>(targetTimes.length).fill(0);

  for (const sample of samples) {
    if (!Number.isFinite(sample.time) || sample.total <= 0) continue;
    const index = nearestIndex(targetTimes, sample.time);
    lost[index] += sample.lost;
    total[index] += sample.total;
  }

  for (let index = 0; index < targetTimes.length; index += 1) {
    if (total[index] > 0) {
      out[index] = Math.min(100, Math.max(0, (lost[index] / total[index]) * 100));
    }
  }
  return out;
}

/** 丢包百分比：不足 1% 保留一位小数，其余取整。 */
export function formatPingLoss(pct: number) {
  return pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

/** 详情页 Ping tooltip 单行显示文案：同时呈现丢包率与延迟。 */
export function formatPingTooltipValue(
  latencyMs: number | null,
  lossPct: number | null,
): string {
  const isTimeout = latencyMs != null && latencyMs < 0;
  const hasLoss = lossPct != null && lossPct > 0;
  if (isTimeout) {
    return hasLoss ? `超时 (${formatPingLoss(lossPct)} 丢包)` : "超时";
  }
  if (latencyMs == null) return hasLoss ? `丢包 ${formatPingLoss(lossPct)}` : "—";
  const latency = `${latencyMs.toFixed(1)} ms`;
  return hasLoss ? `丢包 ${formatPingLoss(lossPct)} · ${latency}` : latency;
}

/** 长区间图表必须优先使用数据聚合间隔，而不是原始 Ping 任务周期。 */
export function resolvePingChartInterval(
  metricIntervalSeconds: number | null | undefined,
  taskIntervalSeconds: number | null | undefined,
  fallbackSeconds = 60,
) {
  for (const value of [metricIntervalSeconds, taskIntervalSeconds, fallbackSeconds]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 60;
}
