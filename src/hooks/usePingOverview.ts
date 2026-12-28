import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useMinuteClock } from "@/hooks/useClock";
import { useVisibleNodes } from "@/hooks/useVisibleNodes";
import { useNodeGetCacheScope } from "@/hooks/useNodeGetCacheScope";
import { useThemeSettings } from "@/hooks/useThemeSettings";
import {
  getCachedPublicPingTasks,
  getNodeGetCacheScope,
  getPingOverview,
  getPingOverviewStats,
  getPublicPingTasks,
} from "@/services/api";
import type {
  HomepagePingLine,
  PingOverviewBucket,
  PingOverviewItem,
  PingOverviewTaskLoadState,
  PingDataIssue,
  PingRecord,
  PingTask,
  PingTaskStats,
} from "@/types/models";
import { withTimeoutSignal } from "@/utils/abort";
import { resolvePingSampleCounts } from "@/utils/pingMetrics";
import { pingRequestIssue } from "@/utils/pingStatus";
import {
  isFallbackTaskName,
  isHomepageMultiPingConfigured,
  resolveHomepagePingSelections,
  type HomepagePingTaskBindings,
} from "@/utils/pingTasks";
import type { NodeViewMode } from "@/utils/themeSettings";

const DEFAULT_PING_REFRESH_INTERVAL = 60_000;
const MIN_PING_REFRESH_INTERVAL = 10_000;
const MAX_PING_REFRESH_INTERVAL = 300_000;
// 首页延迟图表最多显示 24 个 bucket。原生任务记录在适配层按时间聚合，
// 绘制时把聚合区间投影到它覆盖的可视 bucket，同时保持卡片密度一致。
const MAX_VISIBLE_HOMEPAGE_PING_BUCKETS = 24;

const EMPTY_PING: PingOverviewItem = {
  client: "",
  isAssigned: false,
  loadState: "pending",
  lastValue: null,
  samples: [],
  max: 1,
  loss: null,
};
const EMPTY_PING_LINES: HomepagePingLine[] = [];
const EMPTY_PING_BUCKETS: PingOverviewBucket[] = [];
const EMPTY_TASK_IDS: number[] = [];
const EMPTY_BINDINGS: HomepagePingTaskBindings = {};

type HomepagePingRequestMode = "single" | "multi";

export function resolveHomepagePingRequestMode(
  _viewMode: NodeViewMode,
  multiPingEnabled: boolean,
  multiTaskIds: number[],
): HomepagePingRequestMode {
  return multiPingEnabled && isHomepageMultiPingConfigured(multiTaskIds)
    ? "multi"
    : "single";
}

export interface PingOverviewMapResult {
  assignmentKey: string;
  intervalMs: number;
  singleItems: Map<string, PingOverviewItem>;
  multiLines: Map<string, HomepagePingLine[]>;
  successfulTaskIds: number[];
  failedTaskIds: number[];
  pendingTaskIds: number[];
  /** 进度提交时仅包含本次被任务状态/数据更新影响的节点。 */
  changedUuids?: string[];
}

export type PingOverviewLoadState = "idle" | "loading" | "ready" | "error";

export interface PingOverviewStatusSnapshot {
  status: PingOverviewLoadState;
  isRefreshing: boolean;
}

const EMPTY_PING_STATUS: PingOverviewStatusSnapshot = {
  status: "idle",
  isRefreshing: false,
};

type Listener = () => void;

function toTimestamp(value: string | number) {
  if (typeof value === "number") {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeRefreshInterval(seconds: number | null | undefined) {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) {
    return DEFAULT_PING_REFRESH_INTERVAL;
  }

  return Math.min(
    MAX_PING_REFRESH_INTERVAL,
    Math.max(MIN_PING_REFRESH_INTERVAL, seconds * 1000),
  );
}

function normalizeVisibleUuids(uuids: string[]) {
  return Array.from(new Set(uuids.filter(Boolean))).sort((left, right) =>
    left.localeCompare(right),
  );
}

function stringifyBindings(bindings: HomepagePingTaskBindings) {
  return JSON.stringify(
    Object.entries(bindings)
      .map(([taskId, clients]) => [taskId, [...clients].sort((left, right) => left.localeCompare(right))])
      .sort(([left], [right]) => Number(left) - Number(right)),
  );
}

function equalSamples(
  a: PingOverviewItem["samples"],
  b: PingOverviewItem["samples"],
) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]?.time !== b[i]?.time ||
      a[i]?.value !== b[i]?.value ||
      a[i]?.count !== b[i]?.count ||
      a[i]?.loss !== b[i]?.loss
    ) {
      return false;
    }
  }
  return true;
}

function equalPingItem(a: PingOverviewItem | undefined, b: PingOverviewItem | undefined) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.client === b.client &&
    a.isAssigned === b.isAssigned &&
    a.loadState === b.loadState &&
    a.dataIssue?.status === b.dataIssue?.status &&
    a.dataIssue?.message === b.dataIssue?.message &&
    a.lastValue === b.lastValue &&
    a.metricIntervalMs === b.metricIntervalMs &&
    a.max === b.max &&
    a.loss === b.loss &&
    equalSamples(a.samples, b.samples)
  );
}

function equalPingLine(a: HomepagePingLine | undefined, b: HomepagePingLine | undefined) {
  return (
    a?.taskId === b?.taskId &&
    a?.taskName === b?.taskName &&
    equalPingItem(a, b)
  );
}

export function buildPingOverviewItems(
  taskId: number,
  records: PingRecord[],
  metricStats: PingTaskStats[] = [],
  metricIntervalSeconds?: number,
) {
  const metricIntervalMs =
    typeof metricIntervalSeconds === "number" &&
    Number.isFinite(metricIntervalSeconds) &&
    metricIntervalSeconds > 0
      ? metricIntervalSeconds * 1000
      : undefined;
  const selectedRecords = records.filter((record) => record.task_id === taskId);
  const grouped = new Map<string, Array<(typeof selectedRecords)[number]>>();
  const lossStatsByClient = new Map<string, { total: number; lost: number }>();

  for (const record of selectedRecords) {
    if (!record.client) continue;
    const current = grouped.get(record.client);
    if (current) current.push(record);
    else grouped.set(record.client, [record]);

    const stats = lossStatsByClient.get(record.client) ?? { total: 0, lost: 0 };
    const counts = resolvePingSampleCounts(record);
    stats.total += counts.total;
    stats.lost += counts.lost;
    lossStatsByClient.set(record.client, stats);
  }

  const result = new Map<string, PingOverviewItem>();
  const statsByClient = new Map(
    metricStats
      .filter((stat) => stat.taskId === taskId)
      .map((stat) => [stat.client, stat] as const),
  );
  const clients = new Set([...grouped.keys(), ...statsByClient.keys()]);

  for (const client of clients) {
    const clientRecords = grouped.get(client) ?? [];
    const sorted = [...clientRecords].sort(
      (left, right) => toTimestamp(left.time) - toTimestamp(right.time),
    );
    const latestRecord = sorted[sorted.length - 1];
    const samples: PingOverviewItem["samples"] = [];
    let max = 1;

    for (let i = 0; i < sorted.length; i++) {
      const record = sorted[i];
      const value = record.value;
      const time = toTimestamp(record.time);
      if (time > 0) {
        samples.push({
          time,
          value,
          count: "count" in record && typeof record.count === "number" ? record.count : undefined,
          loss: "loss" in record && typeof record.loss === "number" ? record.loss : undefined,
        });
      }
      if (value > max) {
        max = value;
      }
    }

    const lossStats = lossStatsByClient.get(client);
    const serverStats = statsByClient.get(client);
    result.set(client, {
      client,
      isAssigned: true,
      lastValue: serverStats
        ? serverStats.latest
        : (latestRecord && latestRecord.value >= 0 ? latestRecord.value : null),
      metricIntervalMs,
      samples,
      max: serverStats?.max ?? max,
      loss:
        serverStats?.loss ??
        (lossStats?.total ? (lossStats.lost / lossStats.total) * 100 : null),
    });
  }

  return result;
}

function buildAssignmentKey(selectedTaskIdsByClient: Map<string, number[]>) {
  return Array.from(selectedTaskIdsByClient.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([uuid, taskIds]) => `${uuid}:${taskIds.join(",")}`)
    .join("|");
}

function resolvePingAssignmentKey(
  clientUuids: string[],
  bindings: HomepagePingTaskBindings,
  multiTaskIds: number[],
) {
  const normalizedUuids = normalizeVisibleUuids(clientUuids);
  const {
    singleTaskIdsByClient,
    multiTaskIdsByClient,
    requestedTaskIdsByClient,
  } = resolveHomepagePingSelections(normalizedUuids, bindings, multiTaskIds);
  if (!normalizedUuids.length) return "";
  const automaticUuids = normalizedUuids.filter(uuid => !requestedTaskIdsByClient.has(uuid));
  return [
    `single:${buildAssignmentKey(singleTaskIdsByClient)}`,
    `multi:${buildAssignmentKey(multiTaskIdsByClient)}`,
    ...(automaticUuids.length ? [`auto:${automaticUuids.join(",")}`] : []),
  ].join("|");
}

// 限制原生任务查询的等待时间，避免一次刷新长期占住轮询。
const PING_REQUEST_TIMEOUT_MS = 35_000;
function pingCacheStorageKey() {
  const scope = getNodeGetCacheScope();
  if (!scope || scope.startsWith("session-") || typeof window === "undefined") return null;
  return `nodeget:sao:homepage-ping:v2:${window.location.pathname}:${scope}`;
}
const PING_CACHE_TTL_MS = 5 * 60_000;

interface PingOverviewCachePayload {
  version: 1;
  savedAt: number;
  assignmentKey: string;
  intervalMs: number;
  singleItems: Array<[string, PingOverviewItem]>;
  multiLines: Array<[string, HomepagePingLine[]]>;
}

export interface PersistablePingOverviewData {
  singleItems: Array<[string, PingOverviewItem]>;
  multiLines: Array<[string, HomepagePingLine[]]>;
}

interface PreviousPingOverview {
  assignmentKey: string;
  singleItems: ReadonlyMap<string, PingOverviewItem>;
  multiLines: ReadonlyMap<string, HomepagePingLine[]>;
}

function assignedEmptyPing(
  client: string,
  loadState: PingOverviewTaskLoadState = "pending",
): PingOverviewItem {
  return {
    client,
    isAssigned: true,
    loadState,
    lastValue: null,
    samples: [],
    max: 1,
    loss: null,
  };
}

function assignedEmptyLine(
  client: string,
  taskId: number,
  taskName = `任务 #${taskId}`,
  loadState: PingOverviewTaskLoadState = "pending",
): HomepagePingLine {
  return {
    taskId,
    taskName,
    ...assignedEmptyPing(client, loadState),
  };
}

function mergePingOverviewStats(
  taskId: number,
  entityIds: string[],
  localStats: PingTaskStats[] | undefined,
  batchedStats: PingTaskStats[],
) {
  const allowedClients = new Set(entityIds);
  const merged = new Map<string, PingTaskStats>();
  for (const stat of localStats ?? []) {
    if (stat.taskId === taskId && allowedClients.has(stat.client)) {
      merged.set(stat.client, stat);
    }
  }
  // 批量接口包含更完整的分位数与标准差，应覆盖 records 本地推导出的同节点统计。
  for (const stat of batchedStats) {
    if (stat.taskId === taskId && allowedClients.has(stat.client)) {
      merged.set(stat.client, stat);
    }
  }
  return [...merged.values()];
}

export async function buildPingOverviewMap(
  hours: number,
  clientUuids: string[],
  bindings: HomepagePingTaskBindings,
  multiTaskIds: number[],
  signal?: AbortSignal,
  previous?: PreviousPingOverview,
  loadOverview: typeof getPingOverview = getPingOverview,
  loadStats?: typeof getPingOverviewStats,
  onProgress?: (result: PingOverviewMapResult) => void,
  loadTasks?: typeof getPublicPingTasks,
): Promise<PingOverviewMapResult> {
  const normalizedUuids = normalizeVisibleUuids(clientUuids);
  if (normalizedUuids.length === 0) {
    return {
      assignmentKey: "",
      intervalMs: DEFAULT_PING_REFRESH_INTERVAL,
      singleItems: new Map<string, PingOverviewItem>(),
      multiLines: new Map<string, HomepagePingLine[]>(),
      successfulTaskIds: [],
      failedTaskIds: [],
      pendingTaskIds: [],
    };
  }

  const {
    singleTaskIdsByClient,
    multiTaskIdsByClient,
    requestedTaskIdsByClient,
  } = resolveHomepagePingSelections(
    normalizedUuids,
    bindings,
    multiTaskIds,
  );
  const selectedTaskIds = Array.from(
    new Set(Array.from(requestedTaskIdsByClient.values()).flat()),
  ).sort((left, right) => left - right);
  const automaticUuids = normalizedUuids.filter(uuid => !requestedTaskIdsByClient.has(uuid));
  const assignmentKey = resolvePingAssignmentKey(normalizedUuids, bindings, multiTaskIds);

  type LoadedPingOverviewTask = {
    taskId: number;
    entityIds: string[];
    overview: Awaited<ReturnType<typeof getPingOverview>>;
  };

  const itemsByTask = new Map<number, Map<string, PingOverviewItem>>();
  const taskNames = new Map<number, string>();
  const cachedTasks = getCachedPublicPingTasks();
  if (cachedTasks) {
    for (const task of cachedTasks) {
      if (task.name && !isFallbackTaskName(task.name)) {
        taskNames.set(task.id, task.name);
      }
    }
  }
  const successfulTaskIds = new Set<number>();
  const failedTaskIds = new Set<number>();
  const taskStates = new Map<number, PingOverviewTaskLoadState>(
    selectedTaskIds.map((taskId) => [taskId, "pending"]),
  );
  const taskIssues = new Map<number, PingDataIssue>();
  const refreshIntervals = new Map<number, number>();
  const loadedByTask = new Map<number, LoadedPingOverviewTask>();
  let batchedStats: PingTaskStats[] = [];

  // 结果 Map 只初始化一次。后续任务完成时通过反向索引更新受影响的节点，
  // 避免每个任务都重新遍历全部节点并重建占位对象。
  const singleItems = new Map<string, PingOverviewItem>();
  const multiLines = new Map<string, HomepagePingLine[]>();
  const singleUuidsByTask = new Map<number, string[]>();
  const multiUuidsByTask = new Map<number, string[]>();
  const changedUuids = new Set<string>();
  const hasPrevious = previous?.assignmentKey === assignmentKey;

  const addTaskUuid = (index: Map<number, string[]>, taskId: number, uuid: string) => {
    const uuids = index.get(taskId);
    if (uuids) uuids.push(uuid);
    else index.set(taskId, [uuid]);
  };

  for (const [uuid, taskIds] of singleTaskIdsByClient) {
    const taskId = taskIds[0];
    if (taskId == null) continue;
    addTaskUuid(singleUuidsByTask, taskId, uuid);
    const previousItem = hasPrevious ? previous?.singleItems.get(uuid) : undefined;
    const taskState = taskStates.get(taskId) ?? "pending";
    const displayState = taskState === "pending" && previousItem
      ? (previousItem.loadState ?? "ready")
      : taskState;
    singleItems.set(
      uuid,
      previousItem ? { ...previousItem, loadState: displayState } : assignedEmptyPing(uuid, displayState),
    );
    changedUuids.add(uuid);
  }

  for (const uuid of automaticUuids) {
    const previousItem = hasPrevious ? previous?.singleItems.get(uuid) : undefined;
    singleItems.set(uuid, previousItem ?? assignedEmptyPing(uuid));
    changedUuids.add(uuid);
  }

  for (const [uuid, taskIds] of multiTaskIdsByClient) {
    const previousLines = hasPrevious ? previous?.multiLines.get(uuid) : undefined;
    const lines = taskIds.map((taskId) => {
      addTaskUuid(multiUuidsByTask, taskId, uuid);
      const previousLine = previousLines?.find((line) => line.taskId === taskId);
      if (
        previousLine?.taskName &&
        !isFallbackTaskName(previousLine.taskName) &&
        !taskNames.has(taskId)
      ) {
        taskNames.set(taskId, previousLine.taskName);
      }
      const taskState = taskStates.get(taskId) ?? "pending";
      const displayState = taskState === "pending" && previousLine
        ? (previousLine.loadState ?? "ready")
        : taskState;
      const initialTaskName =
        taskNames.get(taskId) ?? previousLine?.taskName ?? `任务 #${taskId}`;
      return previousLine
        ? { ...previousLine, taskName: initialTaskName, loadState: displayState }
        : assignedEmptyLine(uuid, taskId, initialTaskName, displayState);
    });
    multiLines.set(uuid, lines);
    changedUuids.add(uuid);
  }

  const updateSingleItem = (uuid: string, taskId: number) => {
    const current = singleItems.get(uuid);
    if (!current) return;
    const taskState = taskStates.get(taskId) ?? "pending";
    const displayState = taskState === "pending" ? (current.loadState ?? "ready") : taskState;
    const loaded = loadedByTask.get(taskId);
    const hasNodeResult = loaded?.entityIds.includes(uuid) ?? false;
    const taskIssue = taskIssues.get(taskId);
    const nodeIssue = loaded?.overview.issues?.[uuid] ?? (taskIssue?.status === "partial" || !hasNodeResult ? taskIssue : undefined);
    const next = hasNodeResult
      ? {
          ...(itemsByTask.get(taskId)?.get(uuid) ?? assignedEmptyPing(uuid, "ready")),
          loadState: nodeIssue && nodeIssue.status !== "partial" ? "error" as const : "ready" as const,
          dataIssue: nodeIssue,
        }
      : { ...current, loadState: displayState, dataIssue: taskIssues.get(taskId) ?? current.dataIssue };
    if (!equalPingItem(current, next)) {
      singleItems.set(uuid, next);
      changedUuids.add(uuid);
    }
  };

  const updateMultiLine = (uuid: string, taskId: number) => {
    const taskIds = multiTaskIdsByClient.get(uuid);
    const lines = multiLines.get(uuid);
    if (!taskIds || !lines) return;
    const index = taskIds.indexOf(taskId);
    if (index < 0) return;
    const current = lines[index];
    if (!current) return;
    const taskState = taskStates.get(taskId) ?? "pending";
    const displayState = taskState === "pending" ? (current.loadState ?? "ready") : taskState;
    const currentName = !isFallbackTaskName(current.taskName) ? current.taskName : undefined;
    const resolvedName = taskNames.get(taskId) ?? currentName ?? `任务 #${taskId}`;
    const loaded = loadedByTask.get(taskId);
    const hasNodeResult = loaded?.entityIds.includes(uuid) ?? false;
    const taskIssue = taskIssues.get(taskId);
    const nodeIssue = loaded?.overview.issues?.[uuid] ?? (taskIssue?.status === "partial" || !hasNodeResult ? taskIssue : undefined);
    const next = hasNodeResult
      ? {
          taskId,
          taskName: resolvedName,
          ...(itemsByTask.get(taskId)?.get(uuid) ?? assignedEmptyPing(uuid, "ready")),
          loadState: nodeIssue && nodeIssue.status !== "partial" ? "error" as const : "ready" as const,
          dataIssue: nodeIssue,
        }
      : { ...current, taskName: resolvedName, loadState: displayState, dataIssue: taskIssues.get(taskId) ?? current.dataIssue };
    if (equalPingLine(current, next)) return;
    const nextLines = [...lines];
    nextLines[index] = next;
    multiLines.set(uuid, nextLines);
    changedUuids.add(uuid);
  };

  const updateTaskOutputs = (taskId: number) => {
    for (const uuid of singleUuidsByTask.get(taskId) ?? []) updateSingleItem(uuid, taskId);
    for (const uuid of multiUuidsByTask.get(taskId) ?? []) updateMultiLine(uuid, taskId);
  };

  const buildResult = (changed?: readonly string[]): PingOverviewMapResult => ({
    assignmentKey,
    intervalMs:
      refreshIntervals.size > 0
        ? Math.min(...refreshIntervals.values())
        : DEFAULT_PING_REFRESH_INTERVAL,
    singleItems,
    multiLines,
    successfulTaskIds: [...successfulTaskIds].sort((left, right) => left - right),
    failedTaskIds: [...failedTaskIds].sort((left, right) => left - right),
    pendingTaskIds: selectedTaskIds.filter((taskId) => taskStates.get(taskId) === "pending"),
    changedUuids: changed ? [...changed] : undefined,
  });

  const emitProgress = () => {
    if (!onProgress) return;
    const touched = [...changedUuids];
    changedUuids.clear();
    try {
      onProgress(buildResult(touched));
    } catch {
      // 进度订阅者不应改变 overview 请求的最终结果。
    }
  };

  const applyOverview = (loaded: LoadedPingOverviewTask) => {
    loadedByTask.set(loaded.taskId, loaded);
    const requested = normalizedUuids.filter(uuid => requestedTaskIdsByClient.get(uuid)?.includes(loaded.taskId));
    const complete = requested.every(uuid => loaded.entityIds.includes(uuid));
    if (complete) {
      successfulTaskIds.add(loaded.taskId);
      failedTaskIds.delete(loaded.taskId);
      taskStates.set(loaded.taskId, "ready");
    }
    if (loaded.overview.quality === "partial" && !loaded.overview.issues) {
      taskIssues.set(loaded.taskId, {
        status: "partial",
        message: loaded.overview.message || "部分 Ping 数据无法读取，统计不完整",
      });
    } else {
      taskIssues.delete(loaded.taskId);
    }
    const {
      taskId,
      entityIds,
      overview: { records, tasks, stats, intervalSeconds },
    } = loaded;
    const effectiveStats = mergePingOverviewStats(
      taskId,
      entityIds,
      stats,
      batchedStats,
    );
    const candidateName =
      tasks.find((task) => task.id === taskId)?.name ||
      effectiveStats.find((stat) => stat.taskId === taskId)?.name;
    if (candidateName && !isFallbackTaskName(candidateName)) {
      taskNames.set(taskId, candidateName);
    }
    itemsByTask.set(
      taskId,
      buildPingOverviewItems(taskId, records, effectiveStats, intervalSeconds),
    );

    const taskInterval =
      tasks.find((task) => task.id === taskId)?.interval ??
      effectiveStats.find((stat) => stat.taskId === taskId)?.interval;
    refreshIntervals.set(taskId, normalizeRefreshInterval(taskInterval));
    updateTaskOutputs(taskId);
  };

  const applyProgress = (loaded: LoadedPingOverviewTask) => {
    if (signal?.aborted) return;
    const previous = loadedByTask.get(loaded.taskId);
    if (!previous) {
      applyOverview(loaded);
    } else {
      const completed = new Set(loaded.entityIds);
      const issues = { ...previous.overview.issues };
      for (const uuid of completed) delete issues[uuid];
      Object.assign(issues, loaded.overview.issues);
      applyOverview({
        ...loaded,
        entityIds: [...new Set([...previous.entityIds, ...loaded.entityIds])],
        overview: {
          ...loaded.overview,
          records: [...previous.overview.records.filter(record => !completed.has(record.client)), ...loaded.overview.records],
          tasks: [...new Map([...previous.overview.tasks, ...loaded.overview.tasks].map(task => [task.id, task])).values()],
          stats: [...(previous.overview.stats ?? []).filter(stat => !completed.has(stat.client)), ...(loaded.overview.stats ?? [])],
          issues,
        },
      });
    }
    emitProgress();
  };

  const rebuildLoadedItems = () => {
    for (const loaded of loadedByTask.values()) applyOverview(loaded);
  };

  const batchStatsLoader = selectedTaskIds.length > 0
    ? loadStats ?? null
    : null;
  const batchStatsRequest = batchStatsLoader
    ? withTimeoutSignal(
        (requestSignal) =>
          batchStatsLoader(hours, selectedTaskIds, {
            signal: requestSignal,
            entityIds: normalizedUuids,
          }),
        PING_REQUEST_TIMEOUT_MS,
        signal,
      )
        .then((stats) => {
          batchedStats = stats;
          rebuildLoadedItems();
          emitProgress();
          return stats;
        })
        .catch(() => [] as PingTaskStats[])
    : Promise.resolve([] as PingTaskStats[]);

  const batchTasksLoader = selectedTaskIds.length > 0
    ? loadTasks ?? null
    : null;
  const batchTasksRequest = batchTasksLoader
    ? withTimeoutSignal(
        (requestSignal) =>
          batchTasksLoader({
            signal: requestSignal,
          }),
        PING_REQUEST_TIMEOUT_MS,
        signal,
      )
        .then((tasks) => {
          let hasNewName = false;
          for (const task of tasks) {
            if (task.name && !isFallbackTaskName(task.name)) {
              if (taskNames.get(task.id) !== task.name) {
                taskNames.set(task.id, task.name);
                hasNewName = true;
              }
            }
          }
          if (hasNewName) {
            for (const taskId of selectedTaskIds) {
              updateTaskOutputs(taskId);
            }
            emitProgress();
          }
          return tasks;
        })
        .catch(() => [] as PingTask[])
    : Promise.resolve([] as PingTask[]);

  // 先提交每个任务的 pending 状态，让首帧和后续轮询都能保留固定的柱状区域；
  // 之后每个任务完成或失败时再按任务更新状态。
  emitProgress();

  const overviewRequest = Promise.all(
    selectedTaskIds.map(async (taskId) => {
      try {
        const loaded = await withTimeoutSignal(
          async (requestSignal) => {
            const entityIds = normalizedUuids.filter(
              (uuid) => requestedTaskIdsByClient.get(uuid)?.includes(taskId),
            );
            return {
              taskId,
              entityIds,
              overview: await loadOverview(hours, taskId, {
                signal: requestSignal,
                entityIds,
                includeStats: batchStatsLoader == null,
                onProgress: (overview, completed) => applyProgress({ taskId, entityIds: completed, overview }),
              }),
            };
          },
          PING_REQUEST_TIMEOUT_MS,
          signal,
        );
        applyOverview(loaded);
        emitProgress();
        return { status: "fulfilled" as const, value: loaded };
      } catch (reason) {
        failedTaskIds.add(taskId);
        successfulTaskIds.delete(taskId);
        taskStates.set(taskId, "error");
        taskIssues.set(taskId, pingRequestIssue(reason));
        updateTaskOutputs(taskId);
        emitProgress();
        return { status: "rejected" as const, reason };
      }
    }),
  );

  const completedAutomaticUuids = new Set<string>();
  const applyAutomatic = (overview: Awaited<ReturnType<typeof getPingOverview>>, entityIds: string[]) => {
    if (signal?.aborted) return;
    for (const uuid of entityIds) {
      completedAutomaticUuids.add(uuid);
      const sampledTaskIds = new Set(overview.records.filter(record => record.client === uuid).map(record => record.task_id));
      // 每个节点的完整当前窗口独立返回；其他节点仍在查询时即可展示真实丢包。
      const candidates = overview.tasks
        .filter(task => task.clients.includes(uuid) || sampledTaskIds.has(task.id))
        .sort((left, right) =>
          Number(sampledTaskIds.has(right.id)) - Number(sampledTaskIds.has(left.id)) ||
          Number(right.type === "icmp") - Number(left.type === "icmp") ||
          left.name.localeCompare(right.name) || left.id - right.id,
        );
      const task = candidates[0];
      const dataIssue = overview.issues?.[uuid] ?? (overview.quality === "partial" && !overview.issues
        ? { status: "partial" as const, message: overview.message || "部分 Ping 数据无法读取，统计不完整" }
        : undefined);
      const failed = dataIssue && dataIssue.status !== "partial";
      const item = task ? buildPingOverviewItems(task.id, overview.records, overview.stats, overview.intervalSeconds).get(uuid) : undefined;
      const previousItem = singleItems.get(uuid);
      singleItems.set(uuid, {
        ...(item ?? (failed && previousItem ? previousItem : assignedEmptyPing(uuid, "ready"))),
        isAssigned: Boolean(task || dataIssue),
        loadState: failed ? "error" : "ready",
        dataIssue,
      });
      if (task) {
        if (failed) failedTaskIds.add(task.id);
        else successfulTaskIds.add(task.id);
        refreshIntervals.set(task.id, normalizeRefreshInterval(task.interval));
      }
      changedUuids.add(uuid);
    }
    emitProgress();
  };
  const automaticRequest = automaticUuids.length > 0
    ? withTimeoutSignal(
        requestSignal => loadOverview(hours, undefined, {
          signal: requestSignal,
          entityIds: automaticUuids,
          includeStats: true,
          onProgress: applyAutomatic,
        }),
        PING_REQUEST_TIMEOUT_MS,
        signal,
      ).then(overview => applyAutomatic(overview, automaticUuids)).catch(error => {
        if (signal?.aborted) return;
        for (const uuid of automaticUuids) {
          if (completedAutomaticUuids.has(uuid)) continue;
          singleItems.set(uuid, {
            ...(singleItems.get(uuid) ?? assignedEmptyPing(uuid)),
            isAssigned: true,
            loadState: "error",
            dataIssue: pingRequestIssue(error),
          });
          changedUuids.add(uuid);
        }
        emitProgress();
      })
    : Promise.resolve();

  await Promise.all([batchTasksRequest, batchStatsRequest, overviewRequest, automaticRequest]);
  return buildResult();
}

interface PingOverviewStoreState {
  assignmentKey: string;
  intervalMs: number;
  singleItems: Map<string, PingOverviewItem>;
  multiLines: Map<string, HomepagePingLine[]>;
}

let pingOverviewState: PingOverviewStoreState = {
  assignmentKey: "",
  intervalMs: DEFAULT_PING_REFRESH_INTERVAL,
  singleItems: new Map(),
  multiLines: new Map(),
};
let pingOverviewStatus: PingOverviewStatusSnapshot = EMPTY_PING_STATUS;
let scheduledVisibleUuids: string[] = [];
let scheduledVisibleKey = "";
let scheduledBindings: HomepagePingTaskBindings = {};
let scheduledMultiTaskIds: number[] = [];
let scheduledSelectionKey = `${stringifyBindings({})}|multi:`;
let pingRefreshInFlight = false;
let pingRefreshTimer: number | null = null;
let pingAbortController: AbortController | null = null;
let activeConsumers = 0;
let pingHiddenSince = 0;
let pingLastCompletedAt = 0;
let pingResumeListening = false;
const PING_RESUME_STALE_MS = 15_000;
// HMR dispose 后置真:阻止 in-flight 请求的 finally 恢复逻辑在旧模块实例上复活轮询。
let pingPollingDisposed = false;
const pingListeners = new Map<string, Set<Listener>>();
const allPingListeners = new Set<Listener>();

function setPingOverviewStatus(
  status: PingOverviewLoadState,
  isRefreshing: boolean,
) {
  if (
    pingOverviewStatus.status === status &&
    pingOverviewStatus.isRefreshing === isRefreshing
  ) {
    return;
  }
  pingOverviewStatus = { status, isRefreshing };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCachedPingItem(value: unknown): PingOverviewItem | null {
  if (!isRecord(value)) return null;
  if (typeof value.client !== "string" || value.client.length === 0) return null;
  if (value.isAssigned !== true) return null;
  if (!Array.isArray(value.samples)) return null;
  const samples = value.samples.map((sample) => {
    if (!isRecord(sample)) return null;
    if (
      typeof sample.time !== "number" ||
      !Number.isFinite(sample.time) ||
      typeof sample.value !== "number" ||
      !Number.isFinite(sample.value)
    ) {
      return null;
    }
    return {
      time: sample.time,
      value: sample.value,
      ...(typeof sample.count === "number" && Number.isFinite(sample.count)
        ? { count: sample.count }
        : {}),
      ...(typeof sample.loss === "number" && Number.isFinite(sample.loss)
        ? { loss: sample.loss }
        : {}),
    };
  });
  if (samples.some((sample) => sample == null)) return null;

  const lastValue =
    value.lastValue == null
      ? null
      : typeof value.lastValue === "number" && Number.isFinite(value.lastValue)
        ? value.lastValue
        : undefined;
  const loss =
    value.loss == null
      ? null
      : typeof value.loss === "number" && Number.isFinite(value.loss)
        ? value.loss
        : undefined;
  if (lastValue === undefined || loss === undefined) return null;

  const issue = value.dataIssue;
  const dataIssue = isRecord(issue) &&
    ["partial", "forbidden", "unavailable", "error"].includes(String(issue.status)) &&
    typeof issue.message === "string"
    ? { status: issue.status as PingDataIssue["status"], message: issue.message }
    : undefined;

  return {
    client: value.client,
    isAssigned: true,
    loadState: "ready",
    ...(dataIssue ? { dataIssue } : {}),
    lastValue,
    ...(typeof value.metricIntervalMs === "number" &&
    Number.isFinite(value.metricIntervalMs) &&
    value.metricIntervalMs > 0
      ? { metricIntervalMs: value.metricIntervalMs }
      : {}),
    samples: samples as PingOverviewItem["samples"],
    max:
      typeof value.max === "number" && Number.isFinite(value.max) && value.max >= 0
        ? value.max
        : 1,
    loss,
  };
}

function readPingOverviewCache(
  assignmentKey: string,
): Omit<PingOverviewCachePayload, "version" | "savedAt" | "assignmentKey"> | null {
  if (!assignmentKey || typeof window === "undefined") return null;
  try {
    const key = pingCacheStorageKey();
    if (!key) return null;
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    if (
      parsed.version !== 1 ||
      parsed.assignmentKey !== assignmentKey ||
      typeof parsed.savedAt !== "number" ||
      !Number.isFinite(parsed.savedAt) ||
      Date.now() - parsed.savedAt > PING_CACHE_TTL_MS ||
      !Array.isArray(parsed.singleItems) ||
      !Array.isArray(parsed.multiLines)
    ) {
      return null;
    }

    const singleItems: Array<[string, PingOverviewItem]> = [];
    for (const entry of parsed.singleItems) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
        return null;
      }
      const item = parseCachedPingItem(entry[1]);
      if (!item || item.client !== entry[0]) return null;
      singleItems.push([entry[0], item]);
    }

    const multiLines: Array<[string, HomepagePingLine[]]> = [];
    for (const entry of parsed.multiLines) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
        return null;
      }
      if (!Array.isArray(entry[1])) return null;
      const lines: HomepagePingLine[] = [];
      for (const line of entry[1]) {
        if (
          !isRecord(line) ||
          typeof line.taskId !== "number" ||
          !Number.isSafeInteger(line.taskId) ||
          line.taskId <= 0
        ) {
          return null;
        }
        if (typeof line.taskName !== "string") return null;
        const item = parseCachedPingItem(line);
        if (!item || item.client !== entry[0]) return null;
        lines.push({ taskId: line.taskId, taskName: line.taskName, ...item });
      }
      multiLines.push([entry[0], lines]);
    }

    return {
      intervalMs:
        typeof parsed.intervalMs === "number" &&
        Number.isFinite(parsed.intervalMs) &&
        parsed.intervalMs > 0
          ? parsed.intervalMs
          : DEFAULT_PING_REFRESH_INTERVAL,
      singleItems,
      multiLines,
    };
  } catch {
    return null;
  }
}

export function selectPersistablePingOverview(
  result: PingOverviewMapResult,
): PersistablePingOverviewData | null {
  // 全部失败时保留旧缓存，避免把空占位写成“成功”并刷新旧数据的寿命。
  if (!result.assignmentKey || result.successfulTaskIds.length === 0) {
    return null;
  }

  // 失败任务可能仍在内存里显示上一轮数据，但不能把它们带回缓存；否则下一次刷新
  // 会把失败的旧值当成新鲜数据。每个成功任务的数据独立写入同一个 assignment 缓存。
  const singleItems = Array.from(result.singleItems.entries()).filter(
    ([, item]) => item.loadState === "ready",
  );
  const multiLines = Array.from(result.multiLines.entries())
    .map(([uuid, lines]) => [
      uuid,
      lines.filter((line) => line.loadState === "ready"),
    ] as [string, HomepagePingLine[]])
    .filter(([, lines]) => lines.length > 0);

  return { singleItems, multiLines };
}

function persistPingOverviewCache(result: PingOverviewMapResult) {
  if (!result.assignmentKey || typeof window === "undefined") return;
  try {
    const persistable = selectPersistablePingOverview(result);
    if (!persistable) return;
    const payload: PingOverviewCachePayload = {
      version: 1,
      savedAt: Date.now(),
      assignmentKey: result.assignmentKey,
      intervalMs: result.intervalMs,
      ...persistable,
    };
    const key = pingCacheStorageKey();
    if (key) window.localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // 隐私模式或存储配额不足时继续使用内存数据。
  }
}

function schedulePingRefresh(intervalMs: number) {
  if (pingRefreshTimer != null) {
    window.clearTimeout(pingRefreshTimer);
    pingRefreshTimer = null;
  }
  // 没有组件消费 overview 时就停止轮询。等有消费者再次挂载时，
  // 由 ensurePingOverviewStarted 重新启动整条链路。
  if (pingPollingDisposed || activeConsumers <= 0) return;
  pingRefreshTimer = window.setTimeout(() => {
    pingRefreshTimer = null;
    void refreshPingOverview();
  }, intervalMs);
}

function triggerPingOverviewResumeRefresh(force: boolean) {
  if (pingPollingDisposed || activeConsumers <= 0 || scheduledVisibleUuids.length === 0) return;
  const now = Date.now();
  const awayMs = pingHiddenSince > 0 ? now - pingHiddenSince : 0;
  pingHiddenSince = 0;
  const staleMs =
    pingLastCompletedAt > 0 ? now - pingLastCompletedAt : Number.POSITIVE_INFINITY;
  const staleThreshold = Math.min(PING_RESUME_STALE_MS, pingOverviewState.intervalMs);
  if (!force && awayMs < staleThreshold && staleMs < pingOverviewState.intervalMs) {
    return;
  }
  if (pingRefreshTimer != null) {
    window.clearTimeout(pingRefreshTimer);
    pingRefreshTimer = null;
  }
  if (pingRefreshInFlight) {
    // 移动端后台冻结期间挂死的请求立刻中止，让 finally 分支重新拉取最新窗口，避免右端方格缺失。
    pingAbortController?.abort();
    return;
  }
  void refreshPingOverview();
}

function handlePingOverviewVisibilityChange() {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    if (pingHiddenSince === 0) pingHiddenSince = Date.now();
    return;
  }
  triggerPingOverviewResumeRefresh(false);
}

function handlePingOverviewPageShow(event: PageTransitionEvent) {
  if (!event.persisted || (typeof document !== "undefined" && document.hidden)) return;
  triggerPingOverviewResumeRefresh(true);
}

function attachPingResumeListeners() {
  if (pingResumeListening) return;
  pingResumeListening = true;
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handlePingOverviewVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pageshow", handlePingOverviewPageShow);
  }
}

function detachPingResumeListeners() {
  if (!pingResumeListening) return;
  pingResumeListening = false;
  pingHiddenSince = 0;
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handlePingOverviewVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.removeEventListener("pageshow", handlePingOverviewPageShow);
  }
}

function stopPingPolling() {
  detachPingResumeListeners();
  if (pingRefreshTimer != null) {
    window.clearTimeout(pingRefreshTimer);
    pingRefreshTimer = null;
  }
  // 中止进行中的 refresh（如果有），让它的请求和带宽在 teardown 时立刻释放；
  // refreshPingOverview 会把已 abort 的 signal 当成非当前，跳过 commit/重新调度。
  if (pingAbortController) {
    pingAbortController.abort();
    pingAbortController = null;
  }
}

function commitPingOverview(
  assignmentKey: string,
  intervalMs: number,
  singleItems: Map<string, PingOverviewItem>,
  multiLines: Map<string, HomepagePingLine[]>,
  options: {
    status?: PingOverviewLoadState;
    isRefreshing?: boolean;
    changedUuids?: readonly string[];
  } = {},
) {
  const touched = new Set<string>();
  const prevSingleItems = pingOverviewState.singleItems;
  const prevMultiLines = pingOverviewState.multiLines;
  const assignmentChanged = pingOverviewState.assignmentKey !== assignmentKey;
  const keys = options.changedUuids
    ? new Set(options.changedUuids)
    : new Set<string>([
        ...prevSingleItems.keys(),
        ...singleItems.keys(),
        ...prevMultiLines.keys(),
        ...multiLines.keys(),
      ]);
  const keysToCompare = assignmentChanged
    ? new Set<string>([
        ...keys,
        ...prevSingleItems.keys(),
        ...singleItems.keys(),
        ...prevMultiLines.keys(),
        ...multiLines.keys(),
      ])
    : keys;
  let nextSingleItems = prevSingleItems;
  let nextMultiLines = prevMultiLines;
  let singleCloned = false;
  let multiCloned = false;

  for (const key of keysToCompare) {
    const prev = prevSingleItems.get(key);
    const next = singleItems.get(key);
    if (!next) {
      if (prev) {
        if (!singleCloned) {
          nextSingleItems = new Map(prevSingleItems);
          singleCloned = true;
        }
        nextSingleItems.delete(key);
        touched.add(key);
      }
    } else if (!equalPingItem(prev, next)) {
      if (!singleCloned) {
        nextSingleItems = new Map(prevSingleItems);
        singleCloned = true;
      }
      nextSingleItems.set(key, next);
      touched.add(key);
    }

    const prevLines = prevMultiLines.get(key);
    const nextLines = multiLines.get(key);
    if (!nextLines) {
      if (prevLines) {
        if (!multiCloned) {
          nextMultiLines = new Map(prevMultiLines);
          multiCloned = true;
        }
        nextMultiLines.delete(key);
        touched.add(key);
      }
      continue;
    }
    const stable = nextLines.map((line, index) =>
      equalPingLine(prevLines?.[index], line) ? (prevLines?.[index] ?? line) : line,
    );
    const unchanged =
      prevLines?.length === stable.length &&
      stable.every((line, index) => line === prevLines[index]);
    if (!unchanged || !prevLines) {
      if (!multiCloned) {
        nextMultiLines = new Map(prevMultiLines);
        multiCloned = true;
      }
      nextMultiLines.set(key, stable);
      touched.add(key);
    }
  }

  const nextStatus =
    options.status ?? (options.isRefreshing ? "loading" : "ready");
  const nextIsRefreshing = options.isRefreshing ?? false;
  const dataUnchanged =
    pingOverviewState.assignmentKey === assignmentKey &&
    pingOverviewState.intervalMs === intervalMs &&
    touched.size === 0 &&
    nextSingleItems.size === prevSingleItems.size &&
    nextMultiLines.size === prevMultiLines.size;
  const statusUnchanged =
    pingOverviewStatus.status === nextStatus &&
    pingOverviewStatus.isRefreshing === nextIsRefreshing;

  if (dataUnchanged && statusUnchanged) {
    return;
  }

  if (!dataUnchanged) {
    pingOverviewState = {
      assignmentKey,
      intervalMs,
      singleItems: nextSingleItems,
      multiLines: nextMultiLines,
    };
  }

  setPingOverviewStatus(nextStatus, nextIsRefreshing);

  for (const listener of allPingListeners) listener();
  for (const key of touched) {
    const listeners = pingListeners.get(key);
    if (!listeners) continue;
    for (const listener of listeners) listener();
  }
}

async function refreshPingOverview() {
  if (pingPollingDisposed || pingRefreshInFlight) return;

  pingRefreshInFlight = true;
  const hasCachedOverview =
    pingOverviewStatus.status === "ready" &&
    (pingOverviewState.singleItems.size > 0 || pingOverviewState.multiLines.size > 0);
  setPingOverviewStatus(hasCachedOverview ? "ready" : "loading", true);
  const requestScope = getNodeGetCacheScope();
  const visibleKey = scheduledVisibleKey;
  const selectionKey = scheduledSelectionKey;
  const controller = new AbortController();
  pingAbortController = controller;
  const { signal } = controller;
  // 判断当前请求是否仍然有效（没被 stopPingPolling 中止，
  // 且 visible/binding 分配在执行期间没有被改掉）。
  const isCurrent = () =>
    !signal.aborted &&
    requestScope === getNodeGetCacheScope() &&
    visibleKey === scheduledVisibleKey &&
    selectionKey === scheduledSelectionKey;

  try {
    if (scheduledVisibleUuids.length === 0) {
      commitPingOverview(
        "",
        DEFAULT_PING_REFRESH_INTERVAL,
        new Map(),
        new Map(),
      );
      return;
    }

    const next = await buildPingOverviewMap(
      1,
      scheduledVisibleUuids,
      scheduledBindings,
      scheduledMultiTaskIds,
      signal,
      pingOverviewState,
      getPingOverview,
      undefined,
      (progress) => {
        if (!isCurrent()) return;
        commitPingOverview(
          progress.assignmentKey,
          progress.intervalMs,
          progress.singleItems,
          progress.multiLines,
          {
            status: hasCachedOverview ? "ready" : "loading",
            isRefreshing: true,
            changedUuids: progress.changedUuids,
          },
        );
      },
    );
    if (isCurrent()) {
      const hasRequestedTasks = next.assignmentKey.length > 0;
      const nextStatus: PingOverviewLoadState = !hasRequestedTasks
        ? "ready"
        : next.successfulTaskIds.length > 0 || [...next.singleItems.values()].some(item => item.loadState === "ready")
          ? "ready"
          : "error";
      commitPingOverview(
        next.assignmentKey,
        next.intervalMs,
        next.singleItems,
        next.multiLines,
        {
          status: nextStatus,
          isRefreshing: false,
        },
      );
      if (nextStatus === "ready") {
        pingLastCompletedAt = Date.now();
      }
      persistPingOverviewCache(next);
      schedulePingRefresh(
        next.successfulTaskIds.length > 0
          ? next.intervalMs
          : DEFAULT_PING_REFRESH_INTERVAL,
      );
    }
  } catch {
    if (isCurrent()) {
      setPingOverviewStatus(
        hasCachedOverview ? "ready" : "error",
        false,
      );
      schedulePingRefresh(DEFAULT_PING_REFRESH_INTERVAL);
    }
  } finally {
    pingRefreshInFlight = false;
    if (pingAbortController === controller) pingAbortController = null;
    // 只要消费者还想轮询但队列里没有任务，就恢复轮询。这覆盖了执行中途 assignment
    // 变化（上面那次跑会跳过 commit）以及 abort/重新挂载竞态（如 StrictMode:
    // mount→stop(abort)→mount），后者里被 abort 的那次不能负责重新调度。成功或失败
    // 的一次已经设过 timer，所以稳态下这里是 no-op。
    if (
      activeConsumers > 0 &&
      scheduledVisibleUuids.length > 0 &&
      pingRefreshTimer == null
    ) {
      void refreshPingOverview();
    }
  }
}

function ensurePingOverviewStarted(
  visibleUuids: string[],
  bindings: HomepagePingTaskBindings,
  multiTaskIds: number[],
) {
  const normalizedVisibleUuids = normalizeVisibleUuids(visibleUuids);
  const visibleKey = `${getNodeGetCacheScope()}:${normalizedVisibleUuids.join("|")}`;
  const selectionKey = `${stringifyBindings(bindings)}|multi:${multiTaskIds.join(",")}`;

  if (
    scheduledVisibleKey !== visibleKey ||
    scheduledSelectionKey !== selectionKey
  ) {
    scheduledVisibleUuids = normalizedVisibleUuids;
    scheduledVisibleKey = visibleKey;
    scheduledBindings = bindings;
    scheduledMultiTaskIds = multiTaskIds;
    scheduledSelectionKey = selectionKey;

    pingAbortController?.abort();

    if (pingRefreshTimer != null) {
      window.clearTimeout(pingRefreshTimer);
      pingRefreshTimer = null;
    }
    const assignmentKey = resolvePingAssignmentKey(
      normalizedVisibleUuids,
      bindings,
      multiTaskIds,
    );
    const cached = readPingOverviewCache(assignmentKey);
    commitPingOverview(
      assignmentKey,
      cached?.intervalMs ?? DEFAULT_PING_REFRESH_INTERVAL,
      cached ? new Map(cached.singleItems) : new Map(),
      cached ? new Map(cached.multiLines) : new Map(),
      {
        status: cached ? "ready" : "loading",
        isRefreshing: true,
      },
    );
    void refreshPingOverview();
    return;
  }

  // 只要没有待处理请求、也没有已调度的 tick 就重启——这同时覆盖首次挂载
  // 和轮询被停止后的恢复。
  if (
    normalizedVisibleUuids.length > 0 &&
    !pingRefreshInFlight &&
    pingRefreshTimer == null
  ) {
    void refreshPingOverview();
  }
}

function subscribeToPingItem(uuid: string, listener: Listener) {
  let listeners = pingListeners.get(uuid);
  if (!listeners) {
    listeners = new Set();
    pingListeners.set(uuid, listeners);
  }
  listeners.add(listener);

  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      pingListeners.delete(uuid);
    }
  };
}

function getPingSnapshot(uuid: string) {
  return pingOverviewState.singleItems.get(uuid) ?? EMPTY_PING;
}

function getPingLinesSnapshot(uuid: string) {
  return pingOverviewState.multiLines.get(uuid) ?? EMPTY_PING_LINES;
}

export function useHomepagePingOverview(viewMode: NodeViewMode) {
  const visibleNodes = useVisibleNodes();
  const effectiveUuids = useMemo(() => visibleNodes.map(node => node.uuid), [visibleNodes]);
  const scope = useNodeGetCacheScope();
  const themeSettings = useThemeSettings();
  const requestMode = resolveHomepagePingRequestMode(
    viewMode,
    themeSettings.enableHomepageMultiPing,
    themeSettings.homepageMultiPingTaskIds,
  );
  const requestedBindings =
    requestMode === "single"
      ? themeSettings.homepagePingBindings
      : EMPTY_BINDINGS;
  const requestedMultiTaskIds =
    requestMode === "multi"
      ? themeSettings.homepageMultiPingTaskIds
      : EMPTY_TASK_IDS;
  useLayoutEffect(() => {
    if (!themeSettings.isReady) return;
    activeConsumers += 1;
    attachPingResumeListeners();
    ensurePingOverviewStarted(
      effectiveUuids,
      requestedBindings,
      requestedMultiTaskIds,
    );
    return () => {
      activeConsumers -= 1;
      if (activeConsumers <= 0) {
        activeConsumers = 0;
        stopPingPolling();
      }
    };
  }, [
    scope,
    effectiveUuids,
    requestMode,
    requestedBindings,
    requestedMultiTaskIds,
    themeSettings.isReady,
  ]);
}

function subscribeAllPing(listener: Listener) {
  allPingListeners.add(listener);
  return () => { allPingListeners.delete(listener); };
}
const getAllPing = () => pingOverviewState;

export function useAllPingOverview() {
  return useSyncExternalStore(subscribeAllPing, getAllPing, getAllPing);
}

export function useNodePingOverview(
  uuid: string,
  enabled = true,
): PingOverviewItem {
  const subscribe = useCallback(
    (cb: Listener) =>
      uuid && enabled ? subscribeToPingItem(uuid, cb) : () => undefined,
    [enabled, uuid],
  );
  const getSnapshot = useCallback(
    () => (uuid && enabled ? getPingSnapshot(uuid) : EMPTY_PING),
    [enabled, uuid],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useNodePingOverviewLines(
  uuid: string,
  enabled = true,
): HomepagePingLine[] {
  const subscribe = useCallback(
    (cb: Listener) =>
      uuid && enabled ? subscribeToPingItem(uuid, cb) : () => undefined,
    [enabled, uuid],
  );
  const getSnapshot = useCallback(
    () => (uuid && enabled ? getPingLinesSnapshot(uuid) : EMPTY_PING_LINES),
    [enabled, uuid],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function buildPingBuckets(
  ping: Pick<PingOverviewItem, "samples" | "metricIntervalMs">,
  count?: number,
  now = Date.now(),
): PingOverviewBucket[] {
  const totalWindowMs = 60 * 60 * 1000;
  const requestedCount = count ?? MAX_VISIBLE_HOMEPAGE_PING_BUCKETS;
  const boundedRequestedCount =
    Number.isFinite(requestedCount) && requestedCount > 0
      ? Math.min(240, Math.max(1, Math.round(requestedCount)))
      : MAX_VISIBLE_HOMEPAGE_PING_BUCKETS;
  const metricIntervalMs =
    typeof ping.metricIntervalMs === "number" &&
    Number.isFinite(ping.metricIntervalMs) &&
    ping.metricIntervalMs > 0
      ? ping.metricIntervalMs
      : 0;
  const resolvedCount = boundedRequestedCount;
  const bucketMs = totalWindowMs / resolvedCount;
  const windowStart = now - totalWindowMs;
  const totals = new Array<number>(resolvedCount).fill(0);
  const losts = new Array<number>(resolvedCount).fill(0);
  const positiveSums = new Array<number>(resolvedCount).fill(0);
  const positiveCounts = new Array<number>(resolvedCount).fill(0);

  const addSampleToBucket = (
    bucketIndex: number,
    sample: PingOverviewItem["samples"][number],
  ) => {
    const { total: sampleCount, lost: sampleLost, valid: sampleValid } =
      resolvePingSampleCounts(sample);

    totals[bucketIndex] += sampleCount;
    losts[bucketIndex] += sampleLost;
    // 聚合点的 value 是原生任务成功样本均值，这里按 valid count
    // 加权；没有聚合的记录按一个真实样本累计。
    if (sample.value >= 0 && sampleValid > 0) {
      positiveSums[bucketIndex] += sample.value * sampleValid;
      positiveCounts[bucketIndex] += sampleValid;
    }
  };

  for (const sample of ping.samples ?? []) {
    if (metricIntervalMs > bucketMs) {
      const sampleEnd = sample.time + metricIntervalMs;
      if (sampleEnd <= windowStart || sample.time > now) continue;

      // 后端时间戳是聚合桶起点。以每个可视 bucket 的中点判断它属于哪个
      // 聚合区间，相当于对粗粒度数据做 sample-and-hold：不会制造规律性空洞，
      // 也不会因为减少 DOM 数量而让不同节点的柱宽不一致。
      for (let index = 0; index < resolvedCount; index += 1) {
        const midpoint = windowStart + (index + 0.5) * bucketMs;
        if (midpoint >= sample.time && midpoint < sampleEnd) {
          addSampleToBucket(index, sample);
        }
      }
      continue;
    }

    let sampleTime = sample.time;
    if (metricIntervalMs > 0) {
      const sampleEnd = sample.time + metricIntervalMs;
      if (sampleEnd <= windowStart || sample.time > now) continue;
      const overlapStart = Math.max(sample.time, windowStart);
      const overlapEnd = Math.min(sampleEnd, now);
      if (overlapEnd < overlapStart) continue;
      sampleTime = overlapStart + (overlapEnd - overlapStart) / 2;
    } else if (sample.time < windowStart || sample.time > now) {
      continue;
    }

    let bucketIndex = Math.floor((sampleTime - windowStart) / bucketMs);
    if (bucketIndex < 0) continue;
    if (bucketIndex >= resolvedCount) bucketIndex = resolvedCount - 1;
    addSampleToBucket(bucketIndex, sample);
  }

  return Array.from({ length: resolvedCount }, (_, index) => {
    const startAt = windowStart + index * bucketMs;
    const endAt = startAt + bucketMs;
    const total = totals[index];
    const lost = Math.round(losts[index]);
    const positiveCount = positiveCounts[index];

    return {
      index,
      value: positiveCount > 0 ? positiveSums[index] / positiveCount : null,
      loss: total > 0 ? (lost / total) * 100 : null,
      total,
      lost,
      startAt,
      endAt,
    };
  });
}

export function usePingBuckets(
  ping: Pick<PingOverviewItem, "samples" | "metricIntervalMs">,
  count?: number,
  enabled = true,
): PingOverviewBucket[] {
  const { samples, metricIntervalMs } = ping;
  // 轮询返回同引用数据时窗口也要随时间前移,否则时间轴最多滞后约 2 个桶;分钟粒度足够
  // (桶宽 ≥150s),也避免每个 ws tick 都重算。
  const now = useMinuteClock(enabled);
  return useMemo(
    () =>
      enabled
        ? buildPingBuckets({ samples, metricIntervalMs }, count, now)
        : EMPTY_PING_BUCKETS,
    [count, enabled, metricIntervalMs, now, samples],
  );
}

// 模块级定时器/请求在热更新时必须停掉,否则新旧两个模块实例会并行轮询。
// disposed 标志 + 清零消费者计数:in-flight 请求的 finally 恢复逻辑不会再重启旧模块的轮询。
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    pingPollingDisposed = true;
    activeConsumers = 0;
    stopPingPolling();
  });
}
