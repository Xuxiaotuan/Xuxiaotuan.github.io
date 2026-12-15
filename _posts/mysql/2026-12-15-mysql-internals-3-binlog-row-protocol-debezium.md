---
layout: post
title: "MySQL 复制内核精讲（三）：Binlog ROW 线协议拆包——Event 结构、行镜像与 Debezium 流式解码"
description: "手拆 MySQL 复制协议握手（COM_BINLOG_DUMP / COM_BINLOG_DUMP_GTID）与 Binlog Event 19 字节通用头、Body、CRC32 字节布局，剖析 binlog_row_image 与 binlog_row_metadata=FULL 对 CDC 的影响，以及 Debezium 内存 Schema 历史与流式行解码全流程。"
permalink: "/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/"
keywords: MySQL, Binlog, ROW Format, Wire Protocol, COM_BINLOG_DUMP_GTID, TableMapEvent, Debezium, CDC
categories: [MySQL]
tags: [MySQL, InnoDB, Binlog, CDC, Debezium, Protocol]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[MySQL 专栏总目录](/mysql-internals-series/) · [01. MVCC 与 ReadView](/2026/12/15/mysql-internals-1-innodb-mvcc-readview/) · [02. Redo/Binlog 与 2PC](/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/) · [03. Binlog ROW 协议与 Debezium](/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/) · [04. GTID 演算与锁体系](/2026/12/15/mysql-internals-4-gtid-failover-and-locks/) · [05. Online DDL 与 CDC 十大深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/) · [Pekko CDC 内核](/pekko-cdc-series/) · [Flink CDC 专栏](/flink-cdc-series/)

无论是 MySQL 原生从库、Canal、Maxwell，还是 Debezium / Flink CDC / [Pekko CDC](/pekko-cdc-series/)，它们接入 MySQL 增量变更的方式其实完全一致：**把自己伪装成一台普通的 MySQL Replica（从库）**，通过 TCP 直连主库发起复制协议握手，由主库的 `Binlog Dump` 线程持续推送原始 Binlog Event 字节流。

为什么生产级 CDC 强制要求 `binlog_format=ROW`？因为 `STATEMENT` 模式只传 SQL 文本，遇到 `UUID()`、`NOW()`、存储过程或主从状态漂移会瞬间造成数据分叉；而 `ROW` 模式直接把每一行变更前后的原始二进制镜像塞进 Event。本文直接深入线协议字节层面，把一次 Binlog 流式拉取与解码拆个底朝天。

---

## 1 MySQL 复制协议握手：`COM_BINLOG_DUMP` 与 `COM_BINLOG_DUMP_GTID`

一个 CDC 客户端从建连到收到第一条行变更事件，需完成标准 4 步握手：

```mermaid
sequenceDiagram
    participant C as "CDC 客户端 (伪装从库)"
    participant M as "MySQL 主库 (Dump Thread)"

    C->>M: "1. TCP 建连 + MySQL 认证 (REPLICATION SLAVE 权限)"
    C->>M: "2. 协商校验和: SET @master_binlog_checksum = @@global.binlog_checksum"
    C->>M: "3. COM_REGISTER_SLAVE (0x15): 注册全局唯一 server_id 与 host/port"
    alt 位点模式 (File/Pos)
        C->>M: "4a. COM_BINLOG_DUMP (0x12): binlog_file + position + server_id"
    else GTID 模式 (推荐)
        C->>M: "4b. COM_BINLOG_DUMP_GTID (0x1e): 已执行 GTID 集合 (gtid_executed)"
    end
    M-->>C: "持续推送 Network Packet: [0x00 OK标志(1B)] + [Binlog Event 完整字节]"
    Note over C,M: "若主库 2 台从库/CDC 使用相同 server_id，旧连接会被主库立刻踢断！"
```

> **经典踩坑点**：`COM_REGISTER_SLAVE` 中的 `server_id` 在同一台 MySQL 主库上必须**全局唯一**！如果 K8s 里两个 CDC Pod 误配了相同的 `server_id`，主库会不断互相踢断对方连接，表现为死循环重连与 `EOFException` 风暴。

---

## 2 Binlog Event 字节布局：19 字节通用头、Body 与 CRC32

所有 Binlog v4（MySQL 5.0+ 及 8.0）事件都严格遵循 **Common Header (19B) + Post-Header (定长) + Payload (变长) + Checksum (4B)** 的小端序（Little-Endian）二进制结构：

```text
 0       4   5       9       13      17  19                N-4      N
 +-------+---+-------+-------+-------+---+------------------+--------+
 | ts(4) |t(1)|sid(4) |size(4)|pos(4) |f(2)| Post-Hdr+Payload |CRC32(4)|
 +-------+---+-------+-------+-------+---+------------------+--------+
 |<-------- 19 字节 Common Event Header --------->|
```

- **`timestamp` (4B)**：事件发生的 Unix 秒级时间戳（注意：精度只到秒；毫秒级需参考 MySQL 8.0 `GTID_LOG_EVENT` 里的 `original_commit_timestamp`）。
- **`event_type` (1B)**：事件类型枚举码（如 `0x0f`=FormatDescription、`0x13`=TableMap、`0x1e`=WriteRowsV2、`0x10`=Xid）。
- **`server_id` (4B)**：产生该事件的源 MySQL 实例 `server_id`（双主/环形复制防回环核心依据）。
- **`event_size` (4B)**：整个 Event 的总字节长度（含 19B 头与 4B CRC32）。
- **`log_pos` (4B)**：**下一个** Event 在当前 Binlog 文件中的起始偏移量（用于推进客户端消费位点）。
- **`flags` (2B)**：如 `LOG_EVENT_BINLOG_IN_USE_F`、`LOG_EVENT_ARTIFICIAL_F`（主库伪造的 Rotate 心跳事件）。
- **`CRC32` (4B)**：默认 `binlog_checksum=CRC32`，用于端到端校验传输是否发生比特翻转。

### 一笔标准 InnoDB 事务的完整 Event 流

在 `ROW` + `GTID` 模式下，哪怕只执行一条单行 `UPDATE`，Binlog 中也会按严格顺序落盘以下事件序列：

| 序号 | Event 类型 | 类型码 | 核心作用与载荷要点 |
| --- | --- | --- | --- |
| 0 | `FORMAT_DESCRIPTION_EVENT` | `0x0f` | 每个 Binlog 文件开头第 1 条（pos=4），声明 MySQL 版本、Event Header 长度表与校验和算法 |
| 0' | `ROTATE_EVENT` | `0x04` | 文件切分或建连初始推送，告知下一份 `mysql-bin.000xxx` 文件名与起始位置 |
| 1 | `GTID_LOG_EVENT` | `0x21` | 事务边界起点：携带 `UUID:GNO`、`last_committed` / `sequence_number`（并行复制逻辑时钟） |
| 2 | `QUERY_EVENT (BEGIN)` | `0x02` | 标记事务开启（`BEGIN`），含默认数据库名与 Session 环境变量 |
| 3 | `TABLE_MAP_EVENT` | `0x13` | **极其关键**：将短整数 `table_id` 映射到 `db.table`、各列类型数组、元数据长度及 NULL 位图 |
| 4 | `WRITE/UPDATE/DELETE_ROWS_EVENT_V2` | `0x1e/1f/20` | 承载实际行数据！携带 `table_id`、列存在位图（Columns Present Bitmap）与紧凑二进制行镜像（可能拆为多个 Event，每块约 8KB） |
| 5 | `XID_EVENT` | `0x10` | InnoDB 事务的原子提交标记，携带内部 2PC 的 64 位 `XID`；收到它才代表整笔事务提交完成 |

> **关键细节**：`TABLE_MAP_EVENT` 中的 `table_id` **并不是持久不变的**！表发生 DDL、表缓存被 LRU 淘汰或 MySQL 重启后，`table_id` 都会重新递增分配。因此每次 `ROWS_EVENT` 前都会紧跟对应的 `TABLE_MAP_EVENT`，CDC 客户端必须以最新 `TABLE_MAP_EVENT` 动态刷新 `table_id -> TableSchema` 映射。

---

## 3 `binlog_row_image` 与 `binlog_row_metadata=FULL` 对 CDC 的影响

两个极易被忽略的 Server 参数，直接决定下游 CDC 拿到的字段到底“全不全”以及能不能无痛自描述：

| 参数配置 | Binlog 记录内容（以 `UPDATE` 为例） | 对下游 CDC / 数仓的影响 |
| --- | --- | --- |
| `binlog_row_image=FULL`（**CDC 必选**） | Before Image 记录**修改前所有列**；After Image 记录**修改后所有列** | 下游 Kafka / Flink / ClickHouse 可直接拿到完整宽行进行 Upsert，零数据残缺 |
| `binlog_row_image=MINIMAL` | Before Image **只记主键/定位列**；After Image **只记被改动的列** | 极大节省磁盘，但下游 CDC 收到残缺行（未改字段全为 `null`/缺失），无法直接覆盖写目标表！ |
| `binlog_row_image=NOBLOB` | 类似 `FULL`，但未改动的 `TEXT/BLOB` 大字段不记入镜像 | 下游若按整行覆盖更新，会把目标库原本的 `BLOB/TEXT` 覆写成空 |
| `binlog_row_metadata=MINIMAL`（默认） | `TABLE_MAP_EVENT` **不含列名、字符集名、ENUM/SET 文本值**，只有列序号与底层物理类型码 | CDC 必须额外维护一套与 Binlog 严格同步的 DDL 历史，否则解码出来全是 `@1, @2, @3` |
| `binlog_row_metadata=FULL`（MySQL 8.0+） | `TABLE_MAP_EVENT` 的 Optional Metadata 区完整注入**列名、字符集、UNSIGNED 标志、主键值索引与 ENUM/SET 枚举值** | 略增 `TABLE_MAP` 体积，但极大增强流式自描述能力，显著降低 Schema 漂移风险 |

用 `mysqlbinlog -vv --base64-output=DECODE-ROWS` 实际观察一次 `UPDATE` 事件，可以直观看到列位图与前后镜像的对应关系：

```text
### UPDATE `shop`.`orders`
### WHERE               <-- Before Image (由 Columns-Before-Bitmap 定位)
###   @1=10086          /* BIGINT meta=0 nullable=0 is_null=0 */
###   @2='PENDING'      /* VARSTRING(64) meta=64 nullable=0 is_null=0 */
###   @3=99.50          /* DECIMAL(10,2) meta=2562 nullable=0 is_null=0 */
### SET                 <-- After Image (由 Columns-After-Bitmap 定位)
###   @1=10086          /* BIGINT meta=0 nullable=0 is_null=0 */
###   @2='PAID'         /* VARSTRING(64) meta=64 nullable=0 is_null=0 */
###   @3=99.50          /* DECIMAL(10,2) meta=2562 nullable=0 is_null=0 */
```

---

## 4 Debezium MySQL Connector：内存 Schema 历史与二进制行解码引擎

既然默认的 `binlog_row_metadata=MINIMAL` 连列名都不发给客户端，**Debezium（以及封装它的 Flink CDC）究竟是怎么把 `@1, @2, @3` 精准还原成 `{"id": 10086, "status": "PAID", "amount": "99.50"}` 的？**

答案是**双轨状态机**：Debezium 在客户端内存里维护了一套随 Binlog 时间线精确演进的 **`MySqlDatabaseSchema`（内存表结构字典）**，并将其持久化到高可用日志中（如 Kafka 的 `schema_history_internal` 单分区无限保留 Topic 或 Flink State）：

1. **全量快照期**：在 `FTWRL` / 水位线锚点处抓取所有表的 `SHOW CREATE TABLE`，用内置的 **ANTLR MySQL DDL Parser** 解析为内存 `Table` 对象，连同当前位点写入 Schema History；
2. **增量流式期**：每当 Binlog 中流过一条 `QUERY_EVENT`（如 `ALTER TABLE orders ADD COLUMN coupon_id BIGINT`），Debezium 立刻在流式主线程上用 ANTLR Parser 原地演进内存 `MySqlDatabaseSchema` 并追加落盘到 Schema History；
3. **行载荷解码期**：紧随其后的 `TABLE_MAP_EVENT` + `ROWS_EVENT` 抵达时，底层 `mysql-binlog-connector-java` 按列类型解出原始字节，再由 Debezium 对齐当前时刻的 `Table` 定义包装成标准 `Envelope`：

```java
// Debezium MySqlStreamingChangeEventSource 核心事件分发简化逻辑
void handleEvent(Event event) {
    EventType type = event.getHeader().getEventType();
    if (type == EventType.QUERY) {
        String sql = ((QueryEventData) event.getData()).getSql();
        if (isDdl(sql)) {
            // 严格按 Binlog 物理顺序演化内存 Schema 并持久化，保证后续行解码列序绝对吻合
            databaseSchema.applyDdl(offsetContext, dbName, sql);
        }
    } else if (type == EventType.TABLE_MAP) {
        TableMapEventData tm = event.getData();
        tableIdCache.put(tm.getTableId(), new TableId(tm.getDatabase(), null, tm.getTable()));
    } else if (type == EventType.EXT_UPDATE_ROWS) {
        UpdateRowsEventData rows = event.getData();
        Table schema = databaseSchema.tableFor(tableIdCache.get(rows.getTableId()));
        for (Map.Entry<Serializable[], Serializable[]> row : rows.getRows()) {
            // 按列位图 + schema 列定义：解码 packed DECIMAL、DATETIME2、JSON binary DOM、UNSIGNED 提升
            Struct before = valueConverter.convert(schema, rows.getIncludedColumnsBeforeUpdate(), row.getKey());
            Struct after  = valueConverter.convert(schema, rows.getIncludedColumns(), row.getValue());
            dispatcher.dispatchDataChangeEvent(schema.id(), Envelope.update(before, after, sourceInfo, tsMs));
        }
    }
}
```

解码过程中有四类高频“隐形炸弹”值得特别留意：
- **`DECIMAL(M, D)` 压缩二进制**：MySQL 以每 9 位十进制数压入 4 字节大端整数的特殊格式存储 `DECIMAL`，解码器若未正确读取 `TABLE_MAP` 中的 2 字节 `meta`（高字节存精度 `M`，低字节存标度 `D`），金额会直接错位。
- **`DATETIME2` / `TIMESTAMP2` 小数秒精度**：MySQL 5.6.4+ 支持 0~6 位微秒（占 0~3 字节），同样依赖 `TABLE_MAP` 的 `meta` 决定尾部字节数。
- **`JSON` 二进制 DOM**：Binlog 中 `JSON` 并非 UTF-8 字符串，而是 MySQL 自定义的二进制树格式（`json_binary`），客户端需递归遍历 Offset Table 还原成标准 JSON 文本。
- **`UNSIGNED` 无符号整数提升**：`TABLE_MAP`（在 `MINIMAL` 元数据下）只传 `INT`，不传 `UNSIGNED`！全靠 `MySqlDatabaseSchema` 记录的 `UNSIGNED` 属性，才能把 Java 有符号 `int` 的负数正确无符号提升为 `long`（如 `INT UNSIGNED` -> `INT64`）。

---

## 小结

第三篇我们沿着 TCP 复制握手一路拆解到 19 字节 Event Header、七类核心事务事件、`binlog_row_image` / `binlog_row_metadata` 镜像规范，以及 Debezium 如何用“内存 DDL 状态机 + 二进制类型解码器”把原始字节流还原为强类型 CDC 事件。

当整条链路进入真实多机房高可用架构——主库突然宕机、VIP 漂移切主、半同步复制遇到网络分区、或者线上突然爆出 `Error 1236` 与大规模 MDL/间隙锁阻塞——我们该如何用数学化的集合演算和 `performance_schema` 稳住局面？下一篇揭晓——见[第四篇：GTID 集合演算、主从切换边界与 InnoDB 锁体系排障](/2026/12/15/mysql-internals-4-gtid-failover-and-locks/)。
