package rwagent;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.lang.instrument.Instrumentation;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;

/**
 * RustZero AgentV17：独立的只读玩家视野探针（新类，不修改、不引用 AgentV16 的 class）。
 *
 * 与 AgentV16 的关系：
 *  - 旧只读命令 info / dump / dump full 的输出字段与格式完全沿用 AgentV16；
 *    （注意：旧 `dump`/`dump full` 同样含全量单位，不能当玩家视野观测；安全观测只走 filter_dump）
 *  - 不包含 command / startskirmish 等任何写动作（旧版写命令在本类里显式拒绝，返回 read_only）；
 *  - 新增只读命令 dump seen / dump visible / seen / visible，输出全局单位表并给每行附加
 *    vis / fog / visReason / ownTeam，用于判断“本地玩家队伍此刻能否通过战争迷雾看见该单位”。
 *
 * 新命令的实现（本文件 vision 部分）：
 *  - 在桌面游戏帧回调（游戏线程）生成整份快照；
 *    TCP 线程只读不可变快照对象，不跨线程遍历对象图/网格。
 *  - 每次请求都要求在其之后生成的新快照（不复用旧快照）；超时/探针未注册/异常时返回
 *    snapshot=false、units=[]，不会回退到直读，也不会输出任何可见单位。
 *  - 可见性只信本地玩家队伍对象 engine.bs 的战争迷雾网格 bs.N 的 0..4；
 *    结构/参数/坐标/格值任何异常都输出 unknown（详见 V17VisionRules）。
 *  - 本探针输出的是“带可见性标签的全局单位表”：fogged/unknown 行仍含坐标，仅供离线审计。
 *    【安全边界 · 必读】`dump seen` / `dump visible` 的原始回包按设计包含全量单位（含
 *    fogged/unknown 敌人的 id/x/y/hp/cmd 等），**不是玩家安全观测，默认不得直接喂给策略或
 *    模型**。训练层只能通过 rustzero_training.visible_obs.filter_dump(raw) 取得过滤后的
 *    units（仅保留 vis=="visible"：普通己方 + 本队迷雾格 0..4 的可见对象；fogged 与
 *    unknown 一律排除，且 non-own 的 visible 必须有非 null 的 fog 证据）。该过滤在客户端
 *    完成；本探针为了“可审计的全量标签表”这一用途，仍会在原始回包中携带不可见行。
 *    若需要协议层面的隔离，请使用经 filter_dump 包装的只读适配层，而不是直连本命令。
 *
 * 静态依据（_decompiled/sources/com/corrodinggames/rts/...）：
 *  - gameFramework/l.java:60,71,364-366  l.B() 当前引擎；bs 本地玩家队伍；bL 地图/迷雾对象。
 *  - game/b/b.java:58-71,369-379,421-423   E 迷雾开关、C/D 格数、r/s=1/格子像素尺寸、N 网格缓存、
 *      a(float,float) 将 (x,y) 截断为格 (T,U)、c(i,j) 边界判断、a(i,j,team) 用 team.N[i][j]>=5 判不可见。
 *  - game/units/am.java:1208-1224  cf()/d(team)：己方队伍对象直接可见；否则用 bL 的坐标格判定。
 *  - gameFramework/w.java:14-31  w.er 全局对象表；eh/eo/ep 为 id/x/y。
 *  - game/units/am.java:1212-1224  d(team)：己方对象相同但 cO!=null（被载具/运输体等承载）
 *    时仍走迷雾格分支，fog>=5 判不可见；本探针对这类己方单位按网格给 fogged/unknown，
 *    只有 cO==null 的普通己方单位才直接 visible/friend（见 V17VisionRules.classifyOwn）。
 */
public final class AgentV17 {

    private AgentV17() {}

    /** 被动语音顾问默认端口；仍可用 args=port=N 覆盖。 */
    public static final int DEFAULT_PORT = 27831;
    /** 新视野命令等待游戏线程下一帧快照的最长时间。 */
    static final long VISION_TIMEOUT_MS = 1500L;
    /** 旧 dump 命令沿用 V16 的“快照优先、直读兜底”，只短暂等待新快照。 */
    static final long LEGACY_SNAPSHOT_WAIT_MS = 500L;
    static final int SENTINEL_UNKNOWN = -100;
    static final String READ_ONLY_ERROR =
            "{\"error\":\"read_only\",\"message\":\"AgentV17 is a read-only vision probe: command/startskirmish are not provided\"}";

    private static boolean installed;

    public static synchronized void agentmain(String args, Instrumentation inst) throws Exception {
        if (installed) return;
        try {
            int port = DEFAULT_PORT;
            if (args != null && args.startsWith("port=")) {
                port = Integer.parseInt(args.substring(5).trim());
            }
            ServerSocket listener = new ServerSocket(port, 4, InetAddress.getLoopbackAddress());
            try {
                inst.redefineModule(Object.class.getModule(), Set.of(),
                        Map.of("jdk.internal.org.objectweb.asm", Set.of(AgentV17.class.getModule())),
                        Map.of(), Set.of(), Map.of());
                GameHudHook.install(inst);
                Thread t = new Thread(() -> serve(listener), "rw-agent17");
                t.setDaemon(true);
                t.start();
                installed = true;
            } finally {
                if (!installed) listener.close();
            }
        } catch (Throwable t) {
            try (java.io.PrintWriter pw = new java.io.PrintWriter(
                    new java.io.File(System.getProperty("java.io.tmpdir"), "rw-agent17-attach-error.log"), "UTF-8")) {
                t.printStackTrace(pw);
            } catch (Throwable ignore) {
                // 诊断日志写入失败不影响异常向上抛出
            }
            if (t instanceof Exception) throw (Exception) t;
            if (t instanceof Error) throw (Error) t;
            throw new RuntimeException(t);
        }
    }

    static void serve(ServerSocket listener) {
        try (ServerSocket ss = listener) {
            while (true) {
                try (Socket s = ss.accept();
                     BufferedReader br = new BufferedReader(
                             new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
                     Writer w = new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8)) {
                    s.setSoTimeout(1000);
                    String line = br.readLine();
                    String cmd = (line == null) ? "" : line.trim();
                    if (cmd.equals("voice events v2")) {
                        w.write(VoiceEvents.pollPlayer(true));
                    } else if (cmd.equals("voice events")) {
                        w.write(VoiceEvents.pollPlayer(false));
                    } else if (cmd.startsWith("voice state")) {
                        String payload = cmd.length() > "voice state".length()
                                ? cmd.substring("voice state".length()).trim() : "";
                        VoiceEvents.updatePlayback(payload);
                        w.write("ok");
                    } else if (cmd.equals("events")) {
                        // 只返回游戏线程已采集的事件文本；TCP 线程不读取游戏对象。
                        w.write(VoiceEvents.drain(false));
                    } else if (cmd.equals("dump seen") || cmd.equals("dump visible")
                            || cmd.equals("seen") || cmd.equals("visible")) {
                        // 新只读视野命令：只返回游戏线程新生成的快照，绝不直读/兜底。
                        w.write(visionCommand());
                    } else if (cmd.equals("dump full")) {
                        // 旧命令原行为：全量直读（含 wps 与工厂反射字段），不含视野字段。
                        w.write(dumpLegacy(true));
                    } else if (cmd.equals("dump")) {
                        // 旧命令原行为：优先游戏线程精简快照，短等待超时后按 V16 方式直读兜底。
                        w.write(legacyDumpCommand());
                    } else if (cmd.startsWith("info")) {
                        w.write(info());
                    } else if (cmd.startsWith("command") || cmd.startsWith("startskirmish")) {
                        // AgentV17 只读：不消费后续 JSON 行，不执行任何写动作。
                        w.write(READ_ONLY_ERROR);
                    } else {
                        w.write("{\"error\":\"unknown command\"}");
                    }
                    w.flush();
                } catch (IOException ignore) {
                    // 单个连接失败不影响服务
                }
            }
        } catch (IOException e) {
            System.err.println("[rw-agent17] 服务失败: " + e);
        }
    }

    static String esc(String s) {
        if (s == null) return "";
        StringBuilder b = new StringBuilder(s.length() + 8);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n");  break;
                case '\r': b.append("\\r");  break;
                case '\t': b.append("\\t");  break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        return b.toString();
    }

    /** 旧 info 命令：字段与 AgentV16.info() 一致。 */
    static String info() {
        StringBuilder sb = new StringBuilder(256);
        sb.append('{');
        try {
            com.corrodinggames.rts.gameFramework.l e = com.corrodinggames.rts.gameFramework.l.B();
            String map = (e == null) ? null : e.dl;
            sb.append("\"map\":\"").append(esc(map == null ? "" : map)).append('"');
            sb.append(",\"inGame\":").append(e != null);
            int myTeam = SENTINEL_UNKNOWN;
            try { myTeam = (e != null && e.bs != null) ? e.bs.k : SENTINEL_UNKNOWN; } catch (Throwable ignore) {}
            sb.append(",\"myTeam\":").append(myTeam);
            int myGrp = SENTINEL_UNKNOWN;
            try { myGrp = (e != null && e.bs != null) ? e.bs.r : SENTINEL_UNKNOWN; } catch (Throwable ignore) {}
            sb.append(",\"myGroup\":").append(myGrp);
            double money = -1;
            try { money = e.bs.o; } catch (Throwable ignore) {}
            sb.append(",\"money\":").append(money);
            int objs = -1;
            try { objs = com.corrodinggames.rts.gameFramework.w.er.size(); } catch (Throwable ignore) {}
            sb.append(",\"objects\":").append(objs);
        } catch (Throwable t) {
            sb.append("\"error\":\"").append(esc(String.valueOf(t))).append('"');
        }
        sb.append('}');
        return sb.toString();
    }

    // =====================================================================================
    // 快照通道：TCP 线程只做“发布请求序号 + 等新快照”，游戏线程在桌面帧回调内构建。
    // =====================================================================================

    /** 不可变快照；legacy=旧精简 dump JSON，seen=带视野字段的新 JSON，error=视野构建异常。 */
    static final class VisionSnapshot {
        final String legacy;
        final String seen;
        final String error;
        final long builtAt;
        final long seq;
        /** 本快照覆盖到的请求序号（requestedSeq 的值）；只有 req >= 调用方 my 才可交给该调用方。 */
        final long req;

        VisionSnapshot(String legacy, String seen, String error, long builtAt, long seq, long req) {
            this.legacy = legacy;
            this.seen = seen;
            this.error = error;
            this.builtAt = builtAt;
            this.seq = seq;
            this.req = req;
        }
    }

    /** 请求序号：TCP 线程递增；游戏线程读取后为该序号（或更新的序号）生成一次新快照。 */
    static final AtomicLong requestedSeq = new AtomicLong(0L);
    /**
     * 已发布的最后一次请求序号（由游戏线程在 lastSnap 写好后写入）。
     * 注意：回调一次只服务“当时看到的”最高请求序号 req，可能把多个并发请求合并进同一份快照；
     * 所以这里记录的是精确覆盖到的 req，而不是“>= 某值都覆盖”。请求方必须等 servedSeq >= my
     * 且读取的 VisionSnapshot.req == my（或 >= my 且其 builtAt 晚于己方请求），否则按失败关闭处理。
     */
    static volatile long servedSeq = 0L;
    /** 最新快照对象（不可变）；读取前须先看到 servedSeq 达标。 */
    static volatile VisionSnapshot lastSnap = null;
    /** 诊断用：被后续请求合并/覆盖而超时的等待数（只增不减，仅供观察）。 */
    static final AtomicLong coalescedTimeouts = new AtomicLong(0L);
    static long snapshotSeqCounter = 0L;

    /**
     * TCP 线程调用：为请求序号 my 等待配对的新快照；超时返回 null。
     * 只读取不可变快照引用做校验，不做任何游戏数据读取。
     *
     * 保守语义（修复 review 指出的“返回不同请求快照”风险）：
     *  - 只接受“请求序号精确等于 my”且已由 servedSeq 发布的最新快照：snap.req == my。
     *    旧请求的残留快照（req < my）不满足；被更高序号并发请求合并的超前快照（req > my）
     *    也不满足——此时本请求超时并 fail-closed，绝不复用、绝不把别次请求的快照当成本次结果。
     *  - 返回前还要求 seenServed >= my（volatile 写先于读的可见性配对；见 onFrame 发布顺序）。
     */
    static VisionSnapshot awaitSnapshot(long my, long timeoutMs) {
        if (my <= 0L) return null;
        long deadline = System.nanoTime() + timeoutMs * 1000000L;
        while (true) {
            long seenServed = servedSeq;
            VisionSnapshot s = lastSnap;
            if (s != null && s.req == my && seenServed == my) return s;
            // 注：游戏线程先写 lastSnap，再写 servedSeq；两者都达标才算发布完成。
            long remainNs = deadline - System.nanoTime();
            if (remainNs <= 0L) break;
            long sleepMs = Math.min(2L, Math.max(1L, remainNs / 1000000L));
            try {
                Thread.sleep(sleepMs);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                return null;
            }
        }
        if (requestedSeq.get() > my) coalescedTimeouts.incrementAndGet();
        return null;
    }

    /**
     * 回包文本必须与快照对象的 (seq, req) 严格配对：文本里同时含 "snapshotSeq":<seq>,
     * 与 "snapshotReq":<req>,，且二者为正。任何不一致 → false（调用方 fail-closed）。
     */
    static boolean isSnapshotPaired(VisionSnapshot s) {
        if (s == null || s.seen == null || s.seq <= 0L || s.req <= 0L) return false;
        String expectedSeq = "\"snapshotSeq\":" + s.seq + ",";
        String expectedReq = "\"snapshotReq\":" + s.req + ",";
        return s.seen.contains(expectedSeq) && s.seen.contains(expectedReq);
    }

    /** 申请一个新请求序号并等它的快照；超时返回 null。测试可 stub。 */
    static VisionSnapshot requestFreshSnapshot(long timeoutMs) {
        long my = requestedSeq.incrementAndGet();
        return awaitSnapshot(my, timeoutMs);
    }

    /**
     * 旧 dump：与 V16 相同——等游戏线程快照，超时则按旧路径 dumpLegacy(false) 直读兜底。
     * 旧命令不附加任何视野字段。
     */
    static String legacyDumpCommand() {
        VisionSnapshot s = requestFreshSnapshot(LEGACY_SNAPSHOT_WAIT_MS);
        if (s != null && s.legacy != null) return s.legacy;
        return dumpLegacy(false);
    }

    /**
     * 新视野命令：只返回本次请求配对的新快照；任何失败都 fail-closed。
     * 【不是安全观测】成功回包是带 vis/fog 标签的全量单位表（fogged/unknown 行仍含坐标/HP）。
     * 策略/模型观测必须经 rustzero_training.visible_obs.filter_dump(raw) 过滤后再使用；
     * 不要把这个原始回包直接喂给决策层。
     */
    static String visionCommand() {
        VisionSnapshot s = requestFreshSnapshot(VISION_TIMEOUT_MS);
        if (s == null) {
            return visionUnavailable("snapshot_timeout: no fresh game-thread snapshot paired to this request within "
                    + VISION_TIMEOUT_MS + "ms (probe not registered, not in game, game paused, or concurrent request superseded)");
        }
        if (s.seen == null) {
            return visionUnavailable(s.error == null ? "vision_build_failed" : s.error);
        }
        // 回包文本内同时核对：snapshotSeq/snapshotReq 必须与快照对象的 (seq, req) 一致。
        // 正常情况下一定成立；若不一致说明快照/字符串不配对或被打断，宁可 fail-closed 也不返回错配数据。
        if (!isSnapshotPaired(s)) {
            return visionUnavailable("snapshot_seq_mismatch: response not paired with this request");
        }
        // 在已完整的 JSON 末尾追加响应时刻的年龄（不修改快照本身）。
        String base = s.seen;
        long now = System.currentTimeMillis();
        long age = Math.max(0L, now - s.builtAt);
        if (base.endsWith("}")) {
            return base.substring(0, base.length() - 1)
                    + ",\"snapshotAgeMs\":" + age + ",\"responseAt\":" + now + "}";
        }
        return base;
    }

    /** 快照不可用时的回包：不含任何单位、不携带上次快照的队伍/坐标信息。 */
    static String visionUnavailable(String detail) {
        return "{\"v\":17,\"units\":[],\"count\":0,\"myTeam\":-100,\"myGroup\":-100,"
                + "\"snapshot\":false,\"error\":\"vision_snapshot_unavailable\",\"detail\":\""
                + esc(detail == null ? "" : detail) + "\",\"fogAvailable\":false}";
    }

    // =====================================================================================
    // 旧命令实现：字段/格式与 AgentV16.dumpUnits 完全一致（为了旧下游不回归，原样保留）。
    // =====================================================================================

    /**
     * full=false 精简字段: id/x/y/hp/maxHp/team/side/name/cls/wp/cmd（与 AgentV16 相同）。
     * full=true 追加 wps 与 prog/qlen/cur（反射），与 AgentV16 相同。
     */
    static String dumpLegacy(boolean full) {
        StringBuilder sb = new StringBuilder(1 << 20);
        sb.append("{\"units\":[");
        try {
            List<?> list = com.corrodinggames.rts.gameFramework.w.er;
            int myGrp = SENTINEL_UNKNOWN;
            try {
                com.corrodinggames.rts.gameFramework.l e = com.corrodinggames.rts.gameFramework.l.B();
                if (e != null && e.bs != null) myGrp = e.bs.r;
            } catch (Throwable ignore) {}
            int n = list.size();
            int count = 0;
            for (int i = 0; i < n; i++) {
                Object o = list.get(i);
                if (!(o instanceof com.corrodinggames.rts.game.units.y)) continue;
                com.corrodinggames.rts.game.units.y u = (com.corrodinggames.rts.game.units.y) o;
                if (count++ > 0) sb.append(',');
                int team = -1;
                try { team = (u.bX == null) ? -1 : u.bX.k; } catch (Throwable ignore) {}
                String side;
                try {
                    int grp = (u.bX == null) ? Integer.MIN_VALUE : u.bX.r;
                    if (u.bX == null || team < 0) side = "neutral";
                    else if (grp == myGrp) side = "friend";
                    else side = "foe";
                } catch (Throwable t) { side = "neutral"; }
                sb.append("{\"id\":").append(u.eh);
                sb.append(",\"x\":").append(u.eo);
                sb.append(",\"y\":").append(u.ep);
                sb.append(",\"hp\":").append(u.cu);
                sb.append(",\"maxHp\":").append(u.cv);
                sb.append(",\"team\":").append(team);
                sb.append(",\"side\":\"").append(side).append('"');
                String name = "?";
                try { name = u.c(); } catch (Throwable ignore) {}
                if (name == null || name.isEmpty()) name = "?";
                sb.append(",\"name\":\"").append(esc(name)).append('"');
                sb.append(",\"cls\":\"").append(esc(u.getClass().getSimpleName())).append('"');
                int wp = -1;
                try { wp = u.av(); } catch (Throwable ignore) {}
                String cmd = "?";
                try {
                    com.corrodinggames.rts.game.units.au cw = u.ar();
                    if (cw == null) cmd = "idle";
                    else {
                        com.corrodinggames.rts.game.units.av avv = cw.d();
                        cmd = (avv == null) ? "null" : avv.name();
                    }
                } catch (Throwable ignore) {}
                sb.append(",\"wp\":").append(wp);
                sb.append(",\"cmd\":\"").append(esc(cmd)).append('"');
                if (full) {
                    try {
                        StringBuilder wps = new StringBuilder("[");
                        int wn = Math.min(wp < 0 ? 0 : wp, 5);
                        for (int wi = 0; wi < wn; wi++) {
                            com.corrodinggames.rts.game.units.au wu = u.k(wi); // y.k(i)=g[i]
                            if (wu == null) continue;
                            if (wi > 0) wps.append(',');
                            com.corrodinggames.rts.game.units.av wv = wu.d();
                            wps.append("{\"t\":\"").append(wv == null ? "null" : wv.name()).append('"');
                            try {
                                if (wu.i() != null) wps.append(",\"tgt\":").append(wu.i().eh);
                                else wps.append(",\"x\":").append((int) wu.g()).append(",\"y\":").append((int) wu.h());
                            } catch (Throwable ignore) {}
                            wps.append('}');
                        }
                        wps.append(']');
                        sb.append(",\"wps\":\"").append(esc(wps.toString())).append('"');
                    } catch (Throwable ignore) {}
                    try {
                        Object q = null;
                        for (Class<?> cz = u.getClass(); cz != null && q == null; cz = cz.getSuperclass()) {
                            try {
                                java.lang.reflect.Field fz = cz.getDeclaredField("z");
                                fz.setAccessible(true);
                                Object v = fz.get(u);
                                if (v != null && v.getClass().getName()
                                        .equals("com.corrodinggames.rts.game.units.d.k")) q = v;
                            } catch (Throwable ignore) {}
                        }
                        if (q != null) {
                            double prog = -1;
                            int qlen = -1;
                            boolean cur = false;
                            try { java.lang.reflect.Field fe = q.getClass().getField("e"); prog = fe.getFloat(q); } catch (Throwable ignore) {}
                            try {
                                Object cList = q.getClass().getField("c").get(q);
                                qlen = ((Number) cList.getClass().getMethod("size").invoke(cList)).intValue();
                            } catch (Throwable ignore) {}
                            try { cur = q.getClass().getDeclaredField("f").get(q) != null; } catch (Throwable ignore) {}
                            sb.append(",\"prog\":").append(String.format(java.util.Locale.ROOT, "%.3f", prog));
                            sb.append(",\"qlen\":").append(qlen);
                            sb.append(",\"cur\":").append(cur);
                        }
                    } catch (Throwable ignore) {}
                }
                sb.append('}');
            }
            sb.append("],\"count\":").append(count);
        } catch (Throwable t) {
            sb.append("],\"error\":\"").append(esc(String.valueOf(t))).append('"');
        }
        sb.append('}');
        return sb.toString();
    }

    // =====================================================================================
    // 新命令实现：带战争迷雾可见性字段的单位表。只在游戏线程回调内调用。
    // =====================================================================================

    /**
     * 原版绘制门 `a(l)` 中与“迷雾”无关的那部分隐藏条件（不含相机视野 `l.cO.b(...)`）：
     * cN 运输舱、cP 附件槽、custom.j.dG()。命中时调用方把 visible 降为 unknown。
     * 任何读取失败都当不可见（fail-closed），不会多交给策略单位。
     */
    private static String hiddenDrawReason(com.corrodinggames.rts.game.units.y u) {
        try {
            if (u.cN != null) return V17VisionRules.R_HIDDEN_TRANSPORT;
        } catch (Throwable t) { return V17VisionRules.R_HIDDEN_UNREADABLE; }
        boolean custom;
        try {
            custom = u instanceof com.corrodinggames.rts.game.units.custom.j;
        } catch (Throwable t) { return V17VisionRules.R_HIDDEN_UNREADABLE; }
        try {
            if (u.cP != null) {
                // am.a(l): cN==null && !(cP.I || cP.C)；custom.j.a(l) 只看 cP.I。
                if (custom ? u.cP.I : (u.cP.I || u.cP.C)) return V17VisionRules.R_HIDDEN_ATTACHMENT;
            }
        } catch (Throwable t) { return V17VisionRules.R_HIDDEN_UNREADABLE; }
        if (custom) {
            try {
                if (!((com.corrodinggames.rts.game.units.custom.j) u).dG())
                    return V17VisionRules.R_HIDDEN_CUSTOM_GATE;
            } catch (Throwable t) { return V17VisionRules.R_HIDDEN_UNREADABLE; }
        }
        return null;
    }

    /**
     * 在游戏线程回调内生成整份视野快照。同一回调内遍历同一个 w.er、读取同一个引擎/本地队伍/
     * 迷雾网格，不 sleep、不等待其它线程、不调用任何写方法。异常由调用方捕获并作废整份快照。
     *
     * @param seqNo   快照序号（调用方在游戏线程内赋值）
     * @param reqNo   本快照覆盖到的请求序号（调用方在游戏线程内读取 requestedSeq）
     * @param builtAt 生成开始时刻（调用方在游戏线程内取毫秒）
     */
    /** Validated local fog-grid snapshot used to classify visible enemy units. */
    static final class FoeVisibility {
        private final com.corrodinggames.rts.game.n team;
        private final byte[][] grid;
        private final int gridW;
        private final int gridH;
        private final float scaleX;
        private final float scaleY;

        private FoeVisibility(com.corrodinggames.rts.game.n team, byte[][] grid,
                              int gridW, int gridH, float scaleX, float scaleY) {
            this.team = team;
            this.grid = grid;
            this.gridW = gridW;
            this.gridH = gridH;
            this.scaleX = scaleX;
            this.scaleY = scaleY;
        }

        boolean isVisible(com.corrodinggames.rts.game.units.y target) {
            return target != null && !target.bV && isVoiceObservable(target);
        }

        // Voice checks the same gates on the final position of a previously visible unit.
        boolean isVoiceObservable(com.corrodinggames.rts.game.units.y target) {
            try {
                if (target == null || target.bX == null) return false;
                if (target.bX.k < 0 || target.bX.r == team.r) return false;
                if (grid == null) {
                    return Float.isFinite(target.eo) && Float.isFinite(target.ep)
                            && target.eo >= 0 && target.ep >= 0
                            && target.eo * scaleX < gridW && target.ep * scaleY < gridH
                            && hiddenDrawReason(target) == null;
                }
                V17VisionRules.Classification c = V17VisionRules.classifyInValidatedGrid(
                        grid, gridW, gridH, scaleX, scaleY, target.eo, target.ep);
                return V17VisionRules.VIS_VISIBLE.equals(c.vis) && hiddenDrawReason(target) == null;
            } catch (Throwable t) {
                return false;
            }
        }
    }

    static FoeVisibility voiceFoeVisibility(com.corrodinggames.rts.game.n team) {
        return foeVisibility(team, true);
    }

    static FoeVisibility foeVisibility(com.corrodinggames.rts.game.n team) {
        return foeVisibility(team, false);
    }

    private static FoeVisibility foeVisibility(com.corrodinggames.rts.game.n team, boolean allowNoFog) {
        try {
            com.corrodinggames.rts.gameFramework.l engine = com.corrodinggames.rts.gameFramework.l.B();
            if (engine == null || engine.bs == null || engine.bL == null || team == null) return null;
            Class<?> fc = engine.bL.getClass();
            int gridW = fc.getField("C").getInt(engine.bL);
            int gridH = fc.getField("D").getInt(engine.bL);
            float scaleX = fc.getField("r").getFloat(engine.bL);
            float scaleY = fc.getField("s").getFloat(engine.bL);
            boolean enabled = fc.getField("E").getBoolean(engine.bL);
            byte[][] grid = team.N;
            if (allowNoFog && !enabled && gridW > 0 && gridH > 0
                    && Float.isFinite(scaleX) && Float.isFinite(scaleY) && scaleX > 0 && scaleY > 0) {
                return new FoeVisibility(team, null, gridW, gridH, scaleX, scaleY);
            }
            if (!V17VisionRules.R_OK.equals(
                    V17VisionRules.gridProblem(grid, gridW, gridH, scaleX, scaleY, enabled))) return null;
            return new FoeVisibility(team, grid, gridW, gridH, scaleX, scaleY);
        } catch (Throwable t) {
            return null;
        }
    }

    static boolean isCurrentlyVisibleFoe(com.corrodinggames.rts.game.units.y target,
                                         com.corrodinggames.rts.game.n attackerTeam) {
        FoeVisibility visibility = foeVisibility(attackerTeam);
        return visibility != null && visibility.isVisible(target);
    }

    static String dumpVision(long seqNo, long reqNo, long builtAt) {
        return dumpVision(seqNo, reqNo, builtAt, Integer.MIN_VALUE);
    }

    /**
     * 以指定同组 AI 队友队为“本地队”生成 V17 快照（队友自己的迷雾网格与 ownTeam 标记）。
     * requestedTeamId=Integer.MIN_VALUE 时保持原行为：本轮训练玩家队 engine.bs。
     */
    static String dumpVision(long seqNo, long reqNo, long builtAt, int requestedTeamId) {
        StringBuilder sb = new StringBuilder(1 << 20);
        sb.append("{\"v\":17,\"snapshotSeq\":").append(seqNo);
        sb.append(",\"snapshotReq\":").append(reqNo);
        sb.append(",\"units\":[");
        int myTeam = SENTINEL_UNKNOWN;
        int myGrp = SENTINEL_UNKNOWN;
        int count = 0;
        boolean fogAvailable = false;
        String fogReason = V17VisionRules.R_NO_ENGINE;

        com.corrodinggames.rts.game.n localTeam = null;
        byte[][] grid = null;
        int gridW = 0, gridH = 0;
        float scaleX = 0.0f, scaleY = 0.0f;
        // preReason==null 表示本地队网格已通过全部校验，可对非己方单位查格值。
        String preReason = V17VisionRules.R_NO_ENGINE;

        try {
            com.corrodinggames.rts.gameFramework.l engine = com.corrodinggames.rts.gameFramework.l.B();
            if (engine == null) {
                fogReason = V17VisionRules.R_NO_ENGINE;
            } else {
                if (requestedTeamId == Integer.MIN_VALUE) {
                    localTeam = engine.bs;
                } else if (requestedTeamId >= 0 && requestedTeamId < com.corrodinggames.rts.game.n.c) {
                    localTeam = com.corrodinggames.rts.game.n.k(requestedTeamId);
                } else {
                    localTeam = null;
                }
                if (localTeam == null) {
                    fogReason = V17VisionRules.R_NO_LOCAL_TEAM;
                } else {
                    try { myTeam = localTeam.k; } catch (Throwable ignore) {}
                    try { myGrp = localTeam.r; } catch (Throwable ignore) {}
                    // 注意：javac 在源码里把 com.corrodinggames.rts.game.b.b 解析成包 game.b 下的
                    // 不存在类 b（包名 game.b 与类名 b 同名遮蔽），故这里以 Object 接收后按字段名
                    // 反射读取。只在每次视野快照内读一次 5 个 public 字段，不缓存字段对象/不跨帧缓存值。
                    // 字段名/类型来自 _decompiled/.../game/b/b.java:62-63,65-66,70,116 与 javap 核对。
                    Object fog = engine.bL;
                    if (fog == null) {
                        fogReason = V17VisionRules.R_NO_FOG_MANAGER;
                    } else {
                        // 全部来自同一个 b 对象的同一次读取；结构校验在 V17VisionRules 内。
                        Class<?> fc = fog.getClass();
                        int gw = fc.getField("C").getInt(fog);
                        int gh = fc.getField("D").getInt(fog);
                        float sx = fc.getField("r").getFloat(fog);
                        float sy = fc.getField("s").getFloat(fog);
                        boolean enabled = fc.getField("E").getBoolean(fog);
                        byte[][] g = localTeam.N;
                        String problem = V17VisionRules.gridProblem(g, gw, gh, sx, sy, enabled);
                        fogReason = problem;
                        if (V17VisionRules.R_OK.equals(problem)) {
                            fogAvailable = true;
                            grid = g;
                            gridW = gw;
                            gridH = gh;
                            scaleX = sx;
                            scaleY = sy;
                            preReason = null;
                        } else {
                            // 原因统一为网格问题（fog_disabled / bad_fog_params / bad_grid）；
                            // localTeam 已取得，myTeam/myGrp 仍如实输出，便于诊断。
                            preReason = problem;
                        }
                    }
                }
            }

            List<?> list = com.corrodinggames.rts.gameFramework.w.er;
            int n = list.size();
            for (int i = 0; i < n; i++) {
                Object o = list.get(i);
                if (!(o instanceof com.corrodinggames.rts.game.units.y)) continue;
                com.corrodinggames.rts.game.units.y u = (com.corrodinggames.rts.game.units.y) o;
                if (count++ > 0) sb.append(',');

                // ---- 与 V16 相同的旧字段，一个不少、顺序不变 ----
                int team = -1;
                try { team = (u.bX == null) ? -1 : u.bX.k; } catch (Throwable ignore) {}
                String side;
                try {
                    int grp = (u.bX == null) ? Integer.MIN_VALUE : u.bX.r;
                    if (u.bX == null || team < 0) side = "neutral";
                    else if (grp == myGrp) side = "friend";
                    else side = "foe";
                } catch (Throwable t) { side = "neutral"; }
                sb.append("{\"id\":").append(u.eh);
                sb.append(",\"x\":").append(u.eo);
                sb.append(",\"y\":").append(u.ep);
                sb.append(",\"hp\":").append(u.cu);
                sb.append(",\"maxHp\":").append(u.cv);
                sb.append(",\"team\":").append(team);
                sb.append(",\"side\":\"").append(side).append('"');
                String name = "?";
                try { name = u.c(); } catch (Throwable ignore) {}
                if (name == null || name.isEmpty()) name = "?";
                sb.append(",\"name\":\"").append(esc(name)).append('"');
                sb.append(",\"cls\":\"").append(esc(u.getClass().getSimpleName())).append('"');
                int wp = -1;
                try { wp = u.av(); } catch (Throwable ignore) {}
                String cmd = "?";
                try {
                    com.corrodinggames.rts.game.units.au cw = u.ar();
                    if (cw == null) cmd = "idle";
                    else {
                        com.corrodinggames.rts.game.units.av avv = cw.d();
                        cmd = (avv == null) ? "null" : avv.name();
                    }
                } catch (Throwable ignore) {}
                sb.append(",\"wp\":").append(wp);
                sb.append(",\"cmd\":\"").append(esc(cmd)).append('"');

                // ---- V17 新增字段：ownTeam / vis / fog / visReason ----
                boolean own = false;
                try { own = (localTeam != null && u.bX == localTeam); } catch (Throwable ignore) {}
                String vis;
                String why;
                Integer fogRaw = null;
                if (own) {
                    // 己方单位：对应 am.cf()/d(team) 的己方分支。但引擎 d(team) 的条件是
                    //   (u.bX != team || u.cO != null) && bL.E && team.N != null
                    // 只有“队伍对象相同且 cO==null（未被载具/运输体等承载）”才直接返回 true；
                    // 己方且 u.cO != null 的单位，若格子合法且 fog>=5，引擎会判不可见。
                    // 为保证探针不把引擎认为不可见的单位标成 visible，这里：
                    //   - cO==null 的普通己方单位：visible/friend（身份可见，不依赖迷雾格）；
                    //     其 fog 仍仅在原格值确为 0..4 时给出，否则 null（不伪造可见证据）。
                    //   - u.cO != null 的己方单位：不再直接标 visible，改走与敌人相同的本队迷雾格
                    //     判定；格值 >=5/越界/网格不可用/读取失败一律 fogged 或 unknown。
                    //     cO 是 am 上的 public 字段（javap 核对存在且可编译读取）。
                    // 注意：此分支的局部判断绝不能改写 preReason（它是整张快照共享的网格状态）。
                    boolean attached = true;
                    boolean attachedReadFailed = false;
                    try {
                        attached = (u.cO != null);
                    } catch (Throwable t) {
                        attachedReadFailed = true;
                    }
                    V17VisionRules.Classification ownC = V17VisionRules.classifyOwn(
                            attached, attachedReadFailed, grid, gridW, gridH, scaleX, scaleY,
                            preReason == null, u.eo, u.ep);
                    vis = ownC.vis;
                    fogRaw = ownC.fog;
                    why = ownC.reason;
                } else if (preReason != null) {
                    vis = V17VisionRules.VIS_UNKNOWN;
                    why = preReason;
                } else {
                    V17VisionRules.Classification c = V17VisionRules.classifyInValidatedGrid(
                            grid, gridW, gridH, scaleX, scaleY, u.eo, u.ep);
                    vis = c.vis;
                    fogRaw = c.fog;
                    why = c.reason;
                }
                if (V17VisionRules.VIS_VISIBLE.equals(vis)) {
                    // 只看 d(team) 会把装在运输舱里、带隐藏附件的敌人也标成 visible。
                    // 原版还要过 a(l) 的绘制门（相机视野部分不抄）：这里命中即降为 unknown。
                    String hidden = hiddenDrawReason(u);
                    if (hidden != null) {
                        vis = V17VisionRules.VIS_UNKNOWN;
                        fogRaw = null;
                        why = hidden;
                    }
                }
                sb.append(",\"ownTeam\":").append(own);
                sb.append(",\"vis\":\"").append(vis).append('"');
                sb.append(",\"fog\":").append(fogRaw == null ? "null" : fogRaw.toString());
                sb.append(",\"visReason\":\"").append(esc(why)).append('"');
                sb.append('}');
            }
            sb.append("],\"count\":").append(count);
            sb.append(",\"myTeam\":").append(myTeam);
            sb.append(",\"myGroup\":").append(myGrp);
            sb.append(",\"snapshot\":true");
            sb.append(",\"snapshotBuiltAt\":").append(builtAt);
            sb.append(",\"fogAvailable\":").append(fogAvailable);
            sb.append(",\"fogReason\":\"").append(esc(fogReason)).append('"');
        } catch (Throwable t) {
            // 半成品不可作为快照发布：调用方据异常作废整份快照。
            throw new RuntimeException("vision snapshot build failed: " + t, t);
        }
        sb.append('}');
        return sb.toString();
    }

    static void onFrame() {
        try {
            VoiceEvents.observe();
            long req = requestedSeq.get();
            if (req <= servedSeq) return; // 没有等待中的快照请求
            long builtAt = System.currentTimeMillis();
            long seq = ++snapshotSeqCounter;
            String legacy = null;
            String seen = null;
            String error = null;
            try {
                legacy = dumpLegacy(false);
            } catch (Throwable t) {
                legacy = null;
            }
            try {
                seen = dumpVision(seq, req, builtAt);
            } catch (Throwable t) {
                seen = null;
                error = String.valueOf(t);
            }
            // 先写好不可变快照，再发布 servedSeq（volatile 写保证读取方可见）。
            // lastSnap 带本快照实际覆盖的请求序号 req；等待方只接受 req >= 自己的 my 的快照。
            lastSnap = new VisionSnapshot(legacy, seen, error, builtAt, seq, req);
            servedSeq = req;
            long done = System.currentTimeMillis();
            if (nowDebug()) {
                System.err.println("[rw-agent17] snapshot seq=" + seq + " req=" + req
                        + " buildMs=" + (done - builtAt)
                        + (seen == null ? " error=" + error : " chars=" + seen.length()));
            }
        } catch (Throwable ignore) {
        }
    }

    static boolean nowDebug() {
        try {
            return Boolean.getBoolean("rwagent17.debug");
        } catch (Throwable t) {
            return false;
        }
    }
}
