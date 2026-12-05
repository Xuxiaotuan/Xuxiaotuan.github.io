import com.company.paimon.queryserver.config.CatalogSettings;
import com.company.paimon.queryserver.paimon.CatalogRegistry;
import com.company.paimon.queryserver.paimon.PaimonScanPlanner;
import com.company.paimon.queryserver.paimon.PlannedScan;
import com.company.paimon.queryserver.plan.PhysicalQuery;
import com.company.paimon.queryserver.plan.PredicateCompiler;
import com.company.paimon.queryserver.protocol.QueryIdentity;
import com.company.paimon.queryserver.protocol.QueryLimits;
import com.company.paimon.queryserver.protocol.QueryRequest;
import com.company.paimon.queryserver.runtime.PaimonSplitSource;
import com.company.paimon.queryserver.sql.SqlPlanner;
import com.typesafe.config.ConfigFactory;
import org.apache.paimon.Snapshot;
import org.apache.paimon.catalog.Catalog;
import org.apache.paimon.catalog.CatalogContext;
import org.apache.paimon.catalog.CatalogFactory;
import org.apache.paimon.catalog.Identifier;
import org.apache.paimon.data.BinaryRow;
import org.apache.paimon.data.BinaryRowWriter;
import org.apache.paimon.data.BinaryString;
import org.apache.paimon.data.GenericRow;
import org.apache.paimon.data.InternalRow;
import org.apache.paimon.deletionvectors.DeletionVector;
import org.apache.paimon.disk.IOManager;
import org.apache.paimon.fs.FileIO;
import org.apache.paimon.fs.FileStatus;
import org.apache.paimon.fs.Path;
import org.apache.paimon.io.DataFileMeta;
import org.apache.paimon.options.Options;
import org.apache.paimon.reader.RecordReader;
import org.apache.paimon.schema.Schema;
import org.apache.paimon.table.FileStoreTable;
import org.apache.paimon.table.Table;
import org.apache.paimon.table.sink.BatchTableCommit;
import org.apache.paimon.table.sink.BatchTableWrite;
import org.apache.paimon.table.sink.CommitMessage;
import org.apache.paimon.table.sink.StreamTableCommit;
import org.apache.paimon.table.sink.StreamTableWrite;
import org.apache.paimon.table.source.DataSplit;
import org.apache.paimon.table.source.DeletionFile;
import org.apache.paimon.table.source.Split;
import org.apache.paimon.types.DataTypes;
import org.apache.paimon.types.RowKind;
import org.apache.pekko.actor.ActorSystem;
import org.apache.pekko.stream.Materializer;
import org.apache.pekko.stream.SystemMaterializer;
import org.apache.pekko.stream.scaladsl.Sink;
import scala.Option;
import scala.collection.JavaConverters;
import scala.concurrent.Await;
import scala.concurrent.duration.Duration;

import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.*;
import java.util.concurrent.*;

public class LabPart1And2 {

    private static Properties loadEnv(String path) throws Exception {
        Properties props = new Properties();
        try (FileInputStream fis = new FileInputStream(path)) {
            props.load(fis);
        }
        return props;
    }

    private static Map<String, String> jdbcCatalogProps(Properties env, String warehouse, String catalogKey) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("metastore", "jdbc");
        m.put("uri", env.getProperty("PAIMON_JDBC_URL"));
        m.put("jdbc.user", env.getProperty("PAIMON_USER"));
        m.put("jdbc.password", env.getProperty("PAIMON_PASSWORD"));
        m.put("catalog-key", catalogKey);
        m.put("warehouse", warehouse);
        m.put("s3.endpoint", env.getProperty("RUSTFS_ENDPOINT"));
        m.put("s3.access-key", env.getProperty("RUSTFS_ACCESS_KEY"));
        m.put("s3.secret-key", env.getProperty("RUSTFS_SECRET_KEY"));
        m.put("s3.path.style.access", "true");
        return m;
    }

    private static Map<String, String> fsCatalogProps(Properties env, String warehouse) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("metastore", "filesystem");
        m.put("warehouse", warehouse);
        m.put("s3.endpoint", env.getProperty("RUSTFS_ENDPOINT"));
        m.put("s3.access-key", env.getProperty("RUSTFS_ACCESS_KEY"));
        m.put("s3.secret-key", env.getProperty("RUSTFS_SECRET_KEY"));
        m.put("s3.path.style.access", "true");
        return m;
    }

    private static GenericRow orderRow(RowKind kind, String dt, long orderId, long userId, long amount, String status) {
        return GenericRow.ofKind(
            kind,
            BinaryString.fromString(dt),
            Long.valueOf(orderId),
            Long.valueOf(userId),
            Long.valueOf(amount),
            BinaryString.fromString(status)
        );
    }

    private static List<String> listAllObjects(FileIO fileIO, Path root) throws Exception {
        List<String> out = new ArrayList<>();
        if (!fileIO.exists(root)) return out;
        Deque<Path> stack = new ArrayDeque<>();
        stack.push(root);
        String prefix = root.toString();
        while (!stack.isEmpty()) {
            Path cur = stack.pop();
            FileStatus[] statuses = fileIO.listStatus(cur);
            if (statuses == null) continue;
            for (FileStatus st : statuses) {
                if (st.isDir()) {
                    stack.push(st.getPath());
                } else {
                    String rel = st.getPath().toString();
                    if (rel.startsWith(prefix)) rel = rel.substring(prefix.length());
                    if (rel.startsWith("/")) rel = rel.substring(1);
                    out.add(rel + " (" + st.getLen() + "B)");
                }
            }
        }
        Collections.sort(out);
        return out;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static List<scala.collection.immutable.Vector<Object>> queryViaPekkoServer(
            ActorSystem system,
            CatalogRegistry registry,
            String sql,
            int maxSplits) throws Exception {
        SqlPlanner sqlPlanner = new SqlPlanner(registry, 10000);
        PaimonScanPlanner scanPlanner = new PaimonScanPlanner(registry, maxSplits);

        QueryRequest req = new QueryRequest(
            "v1",
            UUID.randomUUID(),
            1,
            "t-lab",
            "lab",
            "lab_storage_kernel",
            sql,
            Option.empty(),
            new QueryLimits(10000, 30000L, maxSplits, 2, 2097152L)
        );
        scala.util.Either<com.company.paimon.queryserver.protocol.EngineError, PhysicalQuery> plannedEither =
            sqlPlanner.plan(req);
        if (plannedEither.isLeft()) {
            throw new RuntimeException("SqlPlanner failed: " + plannedEither.left().get());
        }
        PhysicalQuery pq = plannedEither.right().get();

        Option compiledPred = Option.empty();
        if (pq.filter().isDefined()) {
            Table tbl = registry.table(pq.table()).right().get();
            scala.util.Either predEither = new PredicateCompiler().compile(
                (org.apache.calcite.rex.RexNode) pq.filter().get(),
                tbl.rowType(),
                pq.requiredSourceFields()
            );
            if (predEither.isLeft()) throw new RuntimeException("Predicate compile failed");
            compiledPred = Option.apply(predEither.right().get());
        }

        scala.util.Either<com.company.paimon.queryserver.protocol.EngineError, PlannedScan> scanEither =
            scanPlanner.plan(pq, compiledPred, maxSplits);
        if (scanEither.isLeft()) {
            throw new RuntimeException("ScanPlanner failed: " + scanEither.left().get());
        }
        PlannedScan scan = scanEither.right().get();

        scala.util.Either sourceEither = PaimonSplitSource.create(scan, 2);
        if (sourceEither.isLeft()) {
            throw new RuntimeException("SplitSource failed: " + sourceEither.left().get());
        }
        org.apache.pekko.stream.scaladsl.Source<scala.collection.immutable.Vector<Object>, ?> src =
            (org.apache.pekko.stream.scaladsl.Source<scala.collection.immutable.Vector<Object>, ?>) sourceEither.right().get();

        Materializer mat = SystemMaterializer.get(system).materializer();
        scala.collection.immutable.Seq<scala.collection.immutable.Vector<Object>> seq =
            Await.result(src.runWith(Sink.seq(), mat), Duration.create(30, TimeUnit.SECONDS));
        return JavaConverters.seqAsJavaList(seq);
    }

    public static void main(String[] args) throws Exception {
        Properties env = loadEnv(args[0]);
        String outDir = args[1];
        Files.createDirectories(Paths.get(outDir));

        String jdbcWarehouse = "s3://warehouse/paimon-storage-kernel";
        String fsWarehouse = "s3://warehouse/paimon-storage-kernel-nolock";
        String catalogKey = "lab-storage-kernel";
        String dbName = "lab_storage_kernel";

        Map<String, String> jdbcMap = jdbcCatalogProps(env, jdbcWarehouse, catalogKey);
        Map<String, String> fsMap = fsCatalogProps(env, fsWarehouse);

        ActorSystem system = ActorSystem.create(
            "paimon-kernel-lab",
            ConfigFactory.parseString(
                "pekko-query-server.blocking-dispatcher {\n" +
                "  type = Dispatcher\n" +
                "  executor = \"thread-pool-executor\"\n" +
                "  thread-pool-executor { fixed-pool-size = 4 }\n" +
                "  throughput = 1\n" +
                "}\n"
            ).withFallback(ConfigFactory.load())
        );

        StringBuilder report = new StringBuilder();
        report.append("=== PAIMON 1.2.0 x RUSTFS 1.0.0 x PEKKO QUERY SERVER: PART 1 & 2 EVIDENCE ===\n");

        try (Catalog jdbcCatalog = CatalogFactory.createCatalog(CatalogContext.create(Options.fromMap(jdbcMap)));
             Catalog fsCatalog = CatalogFactory.createCatalog(CatalogContext.create(Options.fromMap(fsMap)))) {

            // Clean isolated database & S3 prefix if left over from a previous run
            for (Catalog cat : Arrays.asList(jdbcCatalog, fsCatalog)) {
                try {
                    for (String tbl : cat.listTables(dbName)) {
                        cat.dropTable(Identifier.create(dbName, tbl), true);
                    }
                    cat.dropDatabase(dbName, true, true);
                } catch (Exception ignored) {}
            }
            try {
                FileIO fio = FileIO.get(new Path(jdbcWarehouse), CatalogContext.create(Options.fromMap(jdbcMap)));
                fio.delete(new Path(jdbcWarehouse + "/" + dbName + ".db"), true);
                fio.delete(new Path(fsWarehouse + "/" + dbName + ".db"), true);
            } catch (Exception ignored) {}
            jdbcCatalog.createDatabase(dbName, true);
            fsCatalog.createDatabase(dbName, true);

            // Configure Pekko Query Server CatalogRegistry pointing at live bigdata-lab JdbcCatalog + RustFS
            scala.collection.immutable.Map<String, String> scalaJdbcOpts =
                scala.collection.immutable.Map$.MODULE$.from(JavaConverters.mapAsScalaMapConverter(jdbcMap).asScala());
            CatalogSettings cs = new CatalogSettings("lab", "jdbc", jdbcWarehouse, scalaJdbcOpts);
            CatalogRegistry registry = CatalogRegistry.create(
                JavaConverters.asScalaBufferConverter(Collections.singletonList(cs)).asScala().toSeq()
            ).right().get();

            // =========================================================================
            // EXPERIMENT 1A: Object Publication Order & Uncommitted Isolation on RustFS
            // =========================================================================
            Identifier ordersId = Identifier.create(dbName, "orders_visibility");
            Schema ordersSchema = Schema.newBuilder()
                .column("dt", DataTypes.STRING())
                .column("order_id", DataTypes.BIGINT())
                .column("user_id", DataTypes.BIGINT())
                .column("amount", DataTypes.BIGINT())
                .column("status", DataTypes.STRING())
                .partitionKeys("dt")
                .primaryKey("dt", "order_id")
                .option("bucket", "2")
                .build();
            jdbcCatalog.createTable(ordersId, ordersSchema, false);
            FileStoreTable ordersTable = (FileStoreTable) jdbcCatalog.getTable(ordersId);

            BatchTableWrite write1 = ordersTable.newBatchWriteBuilder().newWrite();
            for (int i = 1; i <= 10; i++) {
                write1.write(orderRow(RowKind.INSERT, "2026-12-05", i, 100L + i, i * 100L, "PAID"));
            }
            List<CommitMessage> uncommittedMsgs = write1.prepareCommit();

            List<String> objectsBeforeCommit = listAllObjects(ordersTable.fileIO(), ordersTable.location());
            List<scala.collection.immutable.Vector<Object>> rowsBeforeCommit =
                queryViaPekkoServer(system, registry, "SELECT order_id, amount, status FROM orders_visibility LIMIT 100", 64);

            try (BatchTableCommit commit1 = ordersTable.newBatchWriteBuilder().newCommit()) {
                commit1.commit(uncommittedMsgs);
            }
            write1.close();

            List<String> objectsAfterCommit = listAllObjects(ordersTable.fileIO(), ordersTable.location());
            List<scala.collection.immutable.Vector<Object>> rowsAfterCommit =
                queryViaPekkoServer(system, registry, "SELECT order_id, amount, status FROM orders_visibility LIMIT 100", 64);

            report.append("\n[EXP-1A] Uncommitted vs Committed Visibility on RustFS:\n");
            report.append("  Objects BEFORE commit (" + objectsBeforeCommit.size() + "):\n");
            for (String s : objectsBeforeCommit) report.append("    - ").append(s).append("\n");
            report.append("  Pekko Query Server rows BEFORE commit: ").append(rowsBeforeCommit.size()).append("\n");
            report.append("  Objects AFTER commit (" + objectsAfterCommit.size() + "):\n");
            for (String s : objectsAfterCommit) report.append("    - ").append(s).append("\n");
            report.append("  Pekko Query Server rows AFTER commit: ").append(rowsAfterCommit.size()).append("\n");
            if (rowsBeforeCommit.size() != 0 || rowsAfterCommit.size() != 10) {
                throw new AssertionError("EXP-1A assertion failed!");
            }

            // =========================================================================
            // EXPERIMENT 1B: Lockless S3 filesystem Catalog Race vs JdbcCatalogLock
            // =========================================================================
            Identifier fsRaceId = Identifier.create(dbName, "orders_s3_nolock");
            Identifier jdbcRaceId = Identifier.create(dbName, "orders_s3_jdbclock");
            Schema raceSchema = Schema.newBuilder()
                .column("dt", DataTypes.STRING())
                .column("order_id", DataTypes.BIGINT())
                .column("user_id", DataTypes.BIGINT())
                .column("amount", DataTypes.BIGINT())
                .column("status", DataTypes.STRING())
                .partitionKeys("dt")
                .primaryKey("dt", "order_id")
                .option("bucket", "2")
                .option("write-only", "true")
                .build();

            fsCatalog.createTable(fsRaceId, raceSchema, false);
            jdbcCatalog.createTable(jdbcRaceId, raceSchema, false);

            int rounds = 5;
            int writersPerRound = 2;
            int rowsPerWriter = 5;
            int expectedTotalRows = rounds * writersPerRound * rowsPerWriter; // 50 rows

            int fsExceptions = runConcurrentCommitRace((FileStoreTable) fsCatalog.getTable(fsRaceId), rounds, writersPerRound, rowsPerWriter);
            int jdbcExceptions = runConcurrentCommitRace((FileStoreTable) jdbcCatalog.getTable(jdbcRaceId), rounds, writersPerRound, rowsPerWriter);

            FileStoreTable fsRaceTable = (FileStoreTable) fsCatalog.getTable(fsRaceId);
            FileStoreTable jdbcRaceTable = (FileStoreTable) jdbcCatalog.getTable(jdbcRaceId);
            int fsActualRows = countTableRows(fsRaceTable);
            int jdbcActualRows = countTableRows(jdbcRaceTable);
            long fsLatestSnap = fsRaceTable.snapshotManager().latestSnapshotId();
            long jdbcLatestSnap = jdbcRaceTable.snapshotManager().latestSnapshotId();

            List<scala.collection.immutable.Vector<Object>> pekkoJdbcRows =
                queryViaPekkoServer(system, registry, "SELECT order_id, amount FROM orders_s3_jdbclock LIMIT 500", 128);

            report.append("\n[EXP-1B] Concurrent Commit Race on RustFS (" + rounds + " rounds x 2 writers x 5 rows = " + expectedTotalRows + " expected rows):\n");
            report.append("  1) filesystem Catalog on S3 (Lock.empty()):\n");
            report.append("     - Thrown exceptions: ").append(fsExceptions).append("\n");
            report.append("     - Latest snapshot ID: ").append(fsLatestSnap).append(" (expected 10 if serialized)\n");
            report.append("     - Surviving visible rows: ").append(fsActualRows).append(" / ").append(expectedTotalRows)
                  .append(" (SILENT LOST ROWS = ").append(expectedTotalRows - fsActualRows).append(")\n");
            report.append("  2) JdbcCatalog on MySQL + RustFS (JdbcCatalogLock):\n");
            report.append("     - Thrown exceptions: ").append(jdbcExceptions).append("\n");
            report.append("     - Latest snapshot ID: ").append(jdbcLatestSnap).append("\n");
            report.append("     - Surviving visible rows: ").append(jdbcActualRows).append(" / ").append(expectedTotalRows).append("\n");
            report.append("     - Pekko Query Server verified rows: ").append(pekkoJdbcRows.size()).append("\n");

            if (jdbcActualRows != expectedTotalRows || pekkoJdbcRows.size() != expectedTotalRows) {
                throw new AssertionError("EXP-1B JdbcCatalog lost rows!");
            }

            // =========================================================================
            // EXPERIMENT 2: LSM Multi-Run Merge-on-Read vs Deletion Vectors on RustFS
            // =========================================================================
            Identifier morId = Identifier.create(dbName, "orders_mor");
            Identifier dvId = Identifier.create(dbName, "orders_dv");

            Schema morSchema = Schema.newBuilder()
                .column("dt", DataTypes.STRING())
                .column("order_id", DataTypes.BIGINT())
                .column("user_id", DataTypes.BIGINT())
                .column("amount", DataTypes.BIGINT())
                .column("status", DataTypes.STRING())
                .partitionKeys("dt")
                .primaryKey("dt", "order_id")
                .option("bucket", "1")
                .option("write-only", "true")
                .option("deletion-vectors.enabled", "false")
                .build();

            Schema dvSchema = Schema.newBuilder()
                .column("dt", DataTypes.STRING())
                .column("order_id", DataTypes.BIGINT())
                .column("user_id", DataTypes.BIGINT())
                .column("amount", DataTypes.BIGINT())
                .column("status", DataTypes.STRING())
                .partitionKeys("dt")
                .primaryKey("dt", "order_id")
                .option("bucket", "1")
                .option("deletion-vectors.enabled", "true")
                .build();

            jdbcCatalog.createTable(morId, morSchema, false);
            jdbcCatalog.createTable(dvId, dvSchema, false);

            FileStoreTable morTable = (FileStoreTable) jdbcCatalog.getTable(morId);
            FileStoreTable dvTable = (FileStoreTable) jdbcCatalog.getTable(dvId);

            Map<Long, Long> expectedAmounts = applySixBatchWorkload(morTable, false);
            Map<Long, Long> expectedAmountsDv = applySixBatchWorkload(dvTable, true);

            // Inspect MOR Splits & Reader class
            List<Split> morSplits = morTable.newReadBuilder().newScan().plan().splits();
            DataSplit morSplit = (DataSplit) morSplits.get(0);
            String morReaderClass;
            try (RecordReader<InternalRow> r = morTable.newReadBuilder().newRead().createReader(morSplit)) {
                morReaderClass = r.getClass().getName();
            }

            // Inspect DV Splits, DeletionFile bitmap & Reader class
            List<Split> dvSplits = dvTable.newReadBuilder().newScan().plan().splits();
            DataSplit dvSplit = (DataSplit) dvSplits.get(0);
            String dvReaderClass;
            try (RecordReader<InternalRow> r = dvTable.newReadBuilder().newRead().createReader(dvSplit)) {
                dvReaderClass = r.getClass().getName();
            }

            List<String> dvDetails = new ArrayList<>();
            long totalMarkedDeletedBits = 0;
            if (dvSplit.deletionFiles().isPresent()) {
                List<DeletionFile> dfiles = dvSplit.deletionFiles().get();
                for (int i = 0; i < dfiles.size(); i++) {
                    DeletionFile df = dfiles.get(i);
                    DataFileMeta dfm = dvSplit.dataFiles().get(i);
                    if (df != null) {
                        DeletionVector dv = DeletionVector.read(dvTable.fileIO(), df);
                        long card = countDeletedBits(dv, (int) dfm.rowCount());
                        totalMarkedDeletedBits += card;
                        dvDetails.add("dataFile=" + dfm.fileName() + " (level=" + dfm.level() + ", rows=" + dfm.rowCount() + ")" +
                            " -> dvIndex=" + new Path(df.path()).getName() + " [offset=" + df.offset() + ", len=" + df.length() +
                            ", cardinality=" + df.cardinality() + ", verifiedBits=" + card + "]");
                    } else {
                        dvDetails.add("dataFile=" + dfm.fileName() + " (level=" + dfm.level() + ", rows=" + dfm.rowCount() + ") -> dv=null");
                    }
                }
            }

            // Benchmark & reconcile both via Pekko Query Server over RustFS
            long t0 = System.nanoTime();
            List<scala.collection.immutable.Vector<Object>> morRows =
                queryViaPekkoServer(system, registry, "SELECT order_id, amount FROM orders_mor LIMIT 1000", 64);
            long morReadMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);

            long t1 = System.nanoTime();
            List<scala.collection.immutable.Vector<Object>> dvRows =
                queryViaPekkoServer(system, registry, "SELECT order_id, amount FROM orders_dv LIMIT 1000", 64);
            long dvReadMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t1);

            verifyExactMap(morRows, expectedAmounts, "MOR");
            verifyExactMap(dvRows, expectedAmountsDv, "DV");

            report.append("\n[EXP-2] LSM Merge-on-Read (6 L0 Runs) vs Deletion Vectors on RustFS (Ground truth = " + expectedAmounts.size() + " live rows):\n");
            report.append("  1) orders_mor (deletion-vectors.enabled = false, write-only = true):\n");
            report.append("     - Snapshot count: ").append(morTable.snapshotManager().latestSnapshotId()).append("\n");
            report.append("     - DataSplit dataFiles count: ").append(morSplit.dataFiles().size()).append(" (levels: ");
            for (DataFileMeta m : morSplit.dataFiles()) report.append("L").append(m.level()).append(" ");
            report.append(")\n");
            report.append("     - DataSplit.rawConvertible: ").append(morSplit.rawConvertible()).append("\n");
            report.append("     - Runtime RecordReader class: ").append(morReaderClass).append("\n");
            report.append("     - Pekko Query Server read: ").append(morRows.size()).append(" rows in ").append(morReadMs).append(" ms (0 field diffs)\n");

            report.append("  2) orders_dv (deletion-vectors.enabled = true):\n");
            report.append("     - Snapshot count: ").append(dvTable.snapshotManager().latestSnapshotId()).append("\n");
            report.append("     - DataSplit dataFiles count: ").append(dvSplit.dataFiles().size()).append("\n");
            report.append("     - DataSplit.rawConvertible: ").append(dvSplit.rawConvertible()).append("\n");
            report.append("     - Runtime RecordReader class: ").append(dvReaderClass).append("\n");
            report.append("     - DeletionFile bindings:\n");
            for (String d : dvDetails) report.append("       * ").append(d).append("\n");
            report.append("     - Pekko Query Server read: ").append(dvRows.size()).append(" rows in ").append(dvReadMs).append(" ms (0 field diffs)\n");

            registry.close();
        } finally {
            Await.result(system.terminate(), Duration.create(10, TimeUnit.SECONDS));
        }

        String resultText = report.toString();
        System.out.println(resultText);
        Files.write(Paths.get(outDir, "part1-2-results.txt"), resultText.getBytes(StandardCharsets.UTF_8));
    }

    private static int runConcurrentCommitRace(FileStoreTable table, int rounds, int writers, int rowsPerWriter) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(writers);
        int exceptions = 0;
        try {
            for (int r = 0; r < rounds; r++) {
                final int roundIdx = r;
                CyclicBarrier barrier = new CyclicBarrier(writers);
                List<Future<Boolean>> futures = new ArrayList<>();
                for (int w = 0; w < writers; w++) {
                    final int writerIdx = w;
                    futures.add(pool.submit(() -> {
                        String user = "writer-" + writerIdx + "-" + UUID.randomUUID();
                        StreamTableWrite write = table.newStreamWriteBuilder().withCommitUser(user).newWrite();
                        StreamTableCommit commit = table.newStreamWriteBuilder().withCommitUser(user).newCommit();
                        try {
                            long baseId = (roundIdx * 1000L) + (writerIdx * 100L);
                            for (int i = 1; i <= rowsPerWriter; i++) {
                                write.write(orderRow(RowKind.INSERT, "2026-12-05", baseId + i, 1L, 10L * i, "NEW"));
                            }
                            List<CommitMessage> msgs = write.prepareCommit(false, 1L);
                            barrier.await(15, TimeUnit.SECONDS);
                            commit.commit(1L, msgs);
                            return true;
                        } finally {
                            write.close();
                            commit.close();
                        }
                    }));
                }
                for (Future<Boolean> f : futures) {
                    try {
                        f.get(30, TimeUnit.SECONDS);
                    } catch (ExecutionException ee) {
                        exceptions++;
                    }
                }
            }
        } finally {
            pool.shutdownNow();
        }
        return exceptions;
    }

    private static int countTableRows(FileStoreTable table) throws Exception {
        List<Split> splits = table.newReadBuilder().newScan().plan().splits();
        int count = 0;
        try (RecordReader<InternalRow> reader = table.newReadBuilder().newRead().createReader(splits)) {
            RecordReader.RecordIterator<InternalRow> batch;
            while ((batch = reader.readBatch()) != null) {
                while (batch.next() != null) count++;
                batch.releaseBatch();
            }
        }
        return count;
    }

    private static Map<Long, Long> applySixBatchWorkload(FileStoreTable table, boolean compactBaseFirst) throws Exception {
        Map<Long, Long> truth = new TreeMap<>();
        String commitUser = "workload-" + UUID.randomUUID();
        java.nio.file.Path localTmp = Files.createTempDirectory("paimon-dv-iomgr-");
        IOManager ioManager = IOManager.create(localTmp.toString());
        StreamTableWrite write = (StreamTableWrite) table.newStreamWriteBuilder().withCommitUser(commitUser).newWrite().withIOManager(ioManager);
        StreamTableCommit commit = table.newStreamWriteBuilder().withCommitUser(commitUser).newCommit();
        long cid = 1L;
        BinaryRow partRow = new BinaryRow(1);
        BinaryRowWriter partWriter = new BinaryRowWriter(partRow);
        partWriter.writeString(0, BinaryString.fromString("2026-12-05"));
        partWriter.complete();
        try {
            // Batch 1: Insert 200 rows (1..200)
            for (long id = 1; id <= 200; id++) {
                long amt = id * 10L;
                write.write(orderRow(RowKind.INSERT, "2026-12-05", id, id, amt, "CREATED"));
                truth.put(id, amt);
            }
            if (compactBaseFirst) {
                write.compact(partRow, 0, true);
            }
            commit.commit(cid, write.prepareCommit(compactBaseFirst, cid));
            cid++;

            // Batches 2..5: 4 overlapping update waves (25 rows each: 1..100)
            for (int b = 0; b < 4; b++) {
                long start = b * 25L + 1;
                long end = start + 24;
                for (long id = start; id <= end; id++) {
                    long newAmt = id * 10L + 999L + b;
                    write.write(orderRow(RowKind.UPDATE_AFTER, "2026-12-05", id, id, newAmt, "UPDATED"));
                    truth.put(id, newAmt);
                }
                commit.commit(cid, write.prepareCommit(compactBaseFirst, cid));
                cid++;
            }

            // Batch 6: Delete 20 rows (181..200) + trigger lookup/DV compaction without rewriting L5 base
            for (long id = 181; id <= 200; id++) {
                write.write(orderRow(RowKind.DELETE, "2026-12-05", id, id, id * 10L, "DELETED"));
                truth.remove(id);
            }
            if (compactBaseFirst) {
                write.compact(partRow, 0, false);
            }
            commit.commit(cid, write.prepareCommit(compactBaseFirst, cid));
        } finally {
            write.close();
            commit.close();
            ioManager.close();
        }
        return truth;
    }

    private static long countDeletedBits(DeletionVector dv, int totalRows) {
        long c = 0;
        for (int i = 0; i < totalRows; i++) {
            if (dv.isDeleted(i)) c++;
        }
        return c;
    }

    private static void verifyExactMap(List<scala.collection.immutable.Vector<Object>> rows, Map<Long, Long> expected, String tag) {
        if (rows.size() != expected.size()) {
            throw new AssertionError(tag + " row count mismatch: got " + rows.size() + ", expected " + expected.size());
        }
        Map<Long, Long> actual = new TreeMap<>();
        for (scala.collection.immutable.Vector<Object> r : rows) {
            long id = ((Number) r.apply(0)).longValue();
            long amt = ((Number) r.apply(1)).longValue();
            actual.put(id, amt);
        }
        if (!actual.equals(expected)) {
            throw new AssertionError(tag + " field reconciliation mismatch!");
        }
    }
}
