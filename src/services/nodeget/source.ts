import type { LoadRecord, NodeInfo, NodeStatus } from "@/types/models";
import { isAccessDeniedError } from "@/services/requestErrors";
import { HistoryScheduler, queryCompleteWindow } from "./history";
import {
  COST_KEYS, DYNAMIC_FIELDS, METADATA_KEYS, TRAFFIC_KEYS, globalUuid, metricsFromData, metadataByUuid,
  nodeFromData, number, row, rows, text, timestamp, withTrafficDeltas, type Row,
} from "./normalize";
import { PingReader } from "./ping";
import { aborted, NodeGetRpcError, waitFor, type RequestOptions, type RpcCaller } from "./rpc";
import { readExtensionTrafficPeriod, TrafficReader } from "./traffic";

export interface SourceStatus {
  id: string;
  name: string;
  status: "loading" | "connected" | "error" | "unconfigured";
  error?: string;
}

export class NodeGetSource {
  readonly ping: PingReader;
  readonly traffic: TrafficReader;
  nodes: NodeInfo[] = [];
  private uuids: string[] = [];
  private metadata = new Map<string, Row>();
  private dynamics = new Map<string, Row>();
  private dynamicUpdatedAt = 0;
  private nodesUpdatedAt = 0;
  private trafficMetadata = new Map<string, Row>();
  private trafficMetadataStatus = "unavailable";
  private nodesPending: Promise<NodeInfo[]> | null = null;
  private dynamicsPending: Promise<Map<string, Row>> | null = null;
  private discoveryPending: Promise<void> | null = null;
  private discoveryUpdatedAt = 0;
  private closed = false;

  constructor(
    readonly id: string,
    readonly name: string,
    private readonly rpc: RpcCaller,
    private readonly scheduler: HistoryScheduler,
    private readonly costsVisible: boolean,
    private readonly update: (status: SourceStatus) => void,
  ) {
    this.ping = new PingReader(id, rpc, scheduler);
    this.traffic = new TrafficReader(rpc, scheduler);
  }

  nativeIds(): string[] { return [...this.uuids]; }

  async getNodes(options: RequestOptions = {}): Promise<NodeInfo[]> {
    aborted(options.signal);
    if (Date.now() - this.nodesUpdatedAt < 25_000) return this.nodes;
    if (!this.nodesPending) {
      const operation = this.loadNodes();
      this.nodesPending = operation;
      void operation.then(
        () => { if (this.nodesPending === operation) this.nodesPending = null; },
        () => { if (this.nodesPending === operation) this.nodesPending = null; },
      );
    }
    return waitFor(this.nodesPending, options);
  }

  private async loadNodes(): Promise<NodeInfo[]> {
    try {
      // 官方公开主题预设授予 NodeGet::ListAllAgentUuid；UUID 管理接口使用不同权限。
      const payload = await this.rpc.call("nodeget-server_list_all_agent_uuid");
      const raw = Array.isArray(payload) ? payload : row(payload).uuids;
      if (!Array.isArray(raw)) throw new Error("主控返回了无效节点列表");
      this.uuids = [...new Set(raw.map(item => typeof item === "string" ? item : text(row(item).uuid)).filter(Boolean))].sort();
      if (!this.uuids.length) {
        this.nodes = [];
        this.nodesUpdatedAt = Date.now();
        this.setStatus("connected");
        return [];
      }
      // 主控会因任一未授权字段拒绝整批请求，各用途独立查询。
      const readMetadata = (keys: string[]) => this.rpc.call("kv_get_multi_value", {
        namespace_key: this.uuids.flatMap(namespace => keys.map(key => ({ namespace, key }))),
      }).then(metadataByUuid);
      const [staticResult, metadataResult, dynamicResult, trafficResult, expiryResult, costResult] = await Promise.allSettled([
        this.rpc.call("agent_static_data_multi_last_query", { uuids: this.uuids, fields: ["cpu", "system"] }),
        readMetadata(METADATA_KEYS),
        this.loadDynamics(),
        readMetadata(TRAFFIC_KEYS),
        readMetadata(["metadata_expire_time"]),
        this.costsVisible ? readMetadata(COST_KEYS) : Promise.resolve(new Map<string, Row>()),
      ]);
      const statics = staticResult.status === "fulfilled" ? new Map(rows(staticResult.value).map(item => [text(item.uuid), item])) : new Map<string, Row>();
      const statusOf = (result: PromiseSettledResult<unknown>) => result.status === "fulfilled" ? "ready" : isAccessDeniedError(result.reason) ? "forbidden" : "unavailable";
      const metadataStatus = statusOf(metadataResult);
      if (metadataResult.status === "fulfilled") this.metadata = metadataResult.value;
      else if (metadataStatus === "forbidden") this.metadata.clear();
      this.trafficMetadataStatus = statusOf(trafficResult);
      if (trafficResult.status === "fulfilled") this.trafficMetadata = trafficResult.value;
      else if (this.trafficMetadataStatus === "forbidden") this.trafficMetadata.clear();
      const oldNodes = new Map(this.nodes.map(node => [text(node.native_uuid), node]));
      this.nodes = this.uuids.map(uuid => {
        const node = nodeFromData(this.id, this.name, uuid, {
          ...this.metadata.get(uuid),
          ...this.trafficMetadata.get(uuid),
          ...(costResult.status === "fulfilled" ? costResult.value.get(uuid) : {}),
          metadata_expire_time: expiryResult.status === "fulfilled" ? expiryResult.value.get(uuid)?.metadata_expire_time : undefined,
        }, statics.get(uuid) ?? {}, this.dynamics.get(uuid) ?? {}, {
          metadata: metadataStatus, static: statusOf(staticResult), costs: this.costsVisible, costStatus: this.costsVisible ? statusOf(costResult) : undefined,
        });
        if (metadataStatus !== "ready" && oldNodes.get(uuid)?.hidden) node.hidden = true;
        if (staticResult.status === "rejected" && !isAccessDeniedError(staticResult.reason)) {
          const old = oldNodes.get(uuid);
          if (old) for (const key of ["cpu_name", "cpu_cores", "arch", "os", "kernel_version", "virtualization"] as const) Object.assign(node, { [key]: old[key] });
        }
        return node;
      });
      this.nodesUpdatedAt = Date.now();
      if (dynamicResult.status === "rejected") this.setStatus("error", publicError(dynamicResult.reason));
      else this.setStatus("connected");
      return this.nodes;
    } catch (error) {
      this.setStatus("error", publicError(error));
      throw error;
    }
  }

  private async loadDynamics(): Promise<Map<string, Row>> {
    if (Date.now() - this.dynamicUpdatedAt < 1000) return this.dynamics;
    if (!this.dynamicsPending) {
      const operation = this.rpc.call("agent_dynamic_summary_multi_last_query", { uuids: this.uuids, fields: DYNAMIC_FIELDS }).then(payload => {
        this.dynamics = new Map(rows(payload).map(item => [text(item.uuid), item]));
        this.dynamicUpdatedAt = Date.now();
        return this.dynamics;
      });
      this.dynamicsPending = operation;
      void operation.then(
        () => { if (this.dynamicsPending === operation) this.dynamicsPending = null; },
        () => { if (this.dynamicsPending === operation) this.dynamicsPending = null; },
      );
    }
    return this.dynamicsPending;
  }

  async latest(requested?: string[], options: RequestOptions = {}): Promise<Record<string, NodeStatus>> {
    if (!this.nodesUpdatedAt) await this.getNodes(options);
    const ids = requested ?? this.uuids;
    if (!ids.length) return {};
    try {
      const data = await waitFor(this.loadDynamics(), options);
      this.setStatus("connected");
      this.traffic.refreshCurrent(ids);
      const now = Date.now();
      return Object.fromEntries(ids.map((uuid): [string, NodeStatus] => {
        const key = globalUuid(this.id, uuid);
        const dynamic = data.get(uuid);
        if (!dynamic) return [key, { online: null, dataStatus: "unavailable", metrics: null }];
        const time = timestamp(dynamic.timestamp ?? dynamic.storage_time);
        const missingFields = ["cpu_usage", "used_memory", "total_memory", "total_space", "available_space", "receive_speed", "transmit_speed", "uptime"]
          .filter(field => !Number.isFinite(number(dynamic[field])));
        // 缺少主指标时不把不完整的快照灌进数字 Store，否则默认值会伪造成 0。
        // 保留字段清单供界面解释，之前的有效快照可继续以“数据不完整”状态展示。
        if (!time || missingFields.length) return [key, {
          online: null, dataStatus: time ? "partial" : "unavailable",
          missingFields, metrics: null,
        }];
        const current = this.traffic.readCurrent(uuid);
        const metadata = this.trafficMetadata.get(uuid) ?? {};
        const extension = readExtensionTrafficPeriod(metadata, now);
        const periodStart = extension?.start ?? timestamp(metadata.metadata_traffic_period_start);
        const period = !extension || extension.canReadSnapshots ? this.traffic.readPeriod(uuid, periodStart) : undefined;
        const cycleUsed = extension?.used;
        const cycleAvailable = cycleUsed !== undefined || period !== undefined;
        const cyclePartial = this.trafficMetadataStatus !== "ready" || (cycleUsed !== undefined ? extension!.partial : period?.partial);
        const cycleReason = cycleAvailable && this.trafficMetadataStatus !== "ready"
          ? "流量配置读取失败，显示上次周期用量"
          : this.trafficMetadataStatus === "forbidden" ? "无权读取周期流量配置"
          : period ? undefined : extension?.reason;
        const metrics = metricsFromData(dynamic);
        if (current && current.updatedAt >= time - 120_000) {
          metrics.trafficUp = current.up;
          metrics.trafficDown = current.down;
        }
        metrics.cycleUsed = cycleUsed ?? null;
        if (cycleUsed === undefined && period) {
          metrics.cycleUp = period.up;
          metrics.cycleDown = period.down;
        }
        metrics.cyclePartial = cycleAvailable && Boolean(cyclePartial);
        metrics.cycleReason = cycleReason;
        metrics.trafficCycleMode = extension?.mode ?? null;
        metrics.trafficCycleStart = extension?.end ? extension.start : null;
        metrics.trafficCycleEnd = extension?.end ?? null;
        metrics.trafficCalibrated = false;
        return [key, {
          online: now - time < 30_000 && time < now + 300_000,
          dataStatus: "ready", metrics,
        }];
      }));
    } catch (error) {
      aborted(options.signal);
      this.setStatus("error", publicError(error));
      return Object.fromEntries(ids.map((uuid): [string, NodeStatus] => [globalUuid(this.id, uuid), {
        online: null, dataStatus: isAccessDeniedError(error) ? "forbidden" : "error", metrics: null,
      }]));
    }
  }

  async history(uuid: string, start: number, end: number, options: RequestOptions = {}): Promise<LoadRecord[]> {
    const query = async (from: number, to: number) => rows(await this.scheduler.call(this.rpc, "agent_query_dynamic_summary", {
      query: { fields: DYNAMIC_FIELDS, condition: [{ uuid }, { timestamp_from_to: [from, to] }, { limit: 10_000 }] },
    }, options));
    const data = await queryCompleteWindow(start, end, query);
    aborted(options.signal);
    // 只额外读一个前驱点，避免为了首个差值拉取范围之前的大量记录。
    const predecessor = rows(await this.scheduler.call(this.rpc, "agent_query_dynamic_summary", {
      query: { fields: DYNAMIC_FIELDS, condition: [{ uuid }, { timestamp_to: start - 1 }, { limit: 1 }] },
    }, options));
    return withTrafficDeltas(globalUuid(this.id, uuid), [...predecessor, ...data])
      .filter(item => timestamp(item.time) >= start && timestamp(item.time) <= end);
  }

  async discoverTasks(options: RequestOptions = {}): Promise<void> {
    aborted(options.signal);
    if (Date.now() - this.discoveryUpdatedAt < 60_000) return;
    if (!this.discoveryPending) {
      const operation = (async () => {
        await this.getNodes();
        const end = Math.floor(Date.now() / 15_000) * 15_000;
        const results = await Promise.allSettled(this.uuids.map(async uuid => {
          const recent = await this.ping.query(uuid, end - 3_600_000, end);
          if (!recent.records.length) await this.ping.discover(uuid, end);
        }));
        const failure = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
        if (failure && !this.ping.tasks().length) throw failure.reason;
        this.discoveryUpdatedAt = Date.now();
      })();
      this.discoveryPending = operation;
      void operation.then(
        () => { if (this.discoveryPending === operation) this.discoveryPending = null; },
        () => { if (this.discoveryPending === operation) this.discoveryPending = null; },
      );
    }
    return waitFor(this.discoveryPending, options);
  }

  close() { this.closed = true; this.traffic.close(); this.rpc.close(); }

  private setStatus(status: SourceStatus["status"], error?: string) {
    if (!this.closed) this.update({ id: this.id, name: this.name, status, ...(error ? { error } : {}) });
  }
}

export function publicError(error: unknown): string {
  if (isAccessDeniedError(error)) return "没有权限读取主控数据";
  if (error instanceof NodeGetRpcError && error.status === 404) return "暂无数据或尚未配置";
  if (error instanceof Error && error.name === "TimeoutError") return "主控响应超时";
  return "主控连接或数据请求失败";
}

/** 限制曲线规模，同时保留流量增量的和；统计使用原始数据另行完成。 */
export function downsampleLoad(records: LoadRecord[], maximum = 1500): LoadRecord[] {
  if (records.length <= maximum) return records;
  const width = Math.ceil(records.length / maximum);
  const output: LoadRecord[] = [];
  for (let offset = 0; offset < records.length; offset += width) {
    const group = records.slice(offset, offset + width);
    const record = { ...group[group.length - 1]! };
    for (const key of ["cpu", "gpu", "ram", "swap", "load", "disk", "net_in", "net_out", "process", "connections", "connections_udp"] as const) {
      const values = group.map(item => number(item[key])).filter(Number.isFinite);
      record[key] = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.NaN;
    }
    for (const key of ["traffic_up", "traffic_down"] as const) {
      const values = group.map(item => number(item[key])).filter(Number.isFinite);
      record[key] = values.length ? values.reduce((sum, value) => sum + value, 0) : Number.NaN;
    }
    output.push(record);
  }
  return output;
}
