package rwagent;

/**
 * AgentV17 的纯规则层：不依赖游戏类，可离线单测。
 *
 * 静态依据（本机 _decompiled/sources，均来自 game-lib.jar 反编译树）：
 *  - com/corrodinggames/rts/game/b/b.java:58-71
 *      n/o=格子像素尺寸, r/s=1/n、1/o, C/D=地图格数, E=队伍迷雾开关, N=平滑缓存网格。
 *  - 同文件:376-379  a(float,float) 把世界坐标按 (int)(坐标 * r/s) 截断成格坐标 T/U。
 *  - 同文件:369-374  a(int,int,n)：E && n.N!=null && c(i,j) && n.N[i][j]>=5 时返回 false(不可见)。
 *  - 同文件:421-423  c(i,j)：0<=i<C 且 0<=j<D。
 *  - game/units/am.java:1208-1224  cf()/d(team)：己方队伍对象直接 true；否则读队伍 N 网格，
 *      格值 >=5 不可见、0..4 可见。
 *  - game/b/b.java:784-807  无迷雾地图会把各队 N 置 null、E=false；:1241-1247 缓存重建为 127。
 *
 * 这里刻意不调用引擎的 d(team)/b.a(...)：它们在网格为 null、越界或关闭迷雾时默认返回 true，
 * 对“只读探针”而言那是 fail-open。本类只信本队网格里读到的 0..4；其余情况一律 unknown，
 * 或在“未激活/结构损坏”时由上层统一判 unknown。
 */
public final class V17VisionRules {

    private V17VisionRules() {}

    public static final String VIS_VISIBLE = "visible";
    public static final String VIS_FOGGED = "fogged";
    public static final String VIS_UNKNOWN = "unknown";

    /** 原因字符串：同时写入顶层 fogReason 和单位 visReason（仅用于诊断）。 */
    public static final String R_OK = "ok";
    public static final String R_FRIEND = "friend";
    /** 己方但被载具/运输体等承载（am.cO != null），按本队迷雾格判定可见。 */
    public static final String R_ATTACHED_VISIBLE = "attached_fog_visible";
    public static final String R_ATTACHED_FOG = "attached_fog";
    public static final String R_ATTACHED_UNKNOWN = "attached_unknown";
    public static final String R_FOG_GRID = "fog_grid";
    public static final String R_NO_ENGINE = "no_engine";
    public static final String R_NO_LOCAL_TEAM = "no_local_team";
    public static final String R_NO_FOG_MANAGER = "no_fog_manager";
    public static final String R_FOG_DISABLED = "fog_disabled";
    public static final String R_BAD_FOG_PARAMS = "bad_fog_params";
    public static final String R_BAD_GRID = "bad_grid";
    public static final String R_BAD_COORDS = "bad_coords";
    public static final String R_OUT_OF_BOUNDS = "out_of_bounds";
    public static final String R_FOG_VALUE_INVALID = "fog_value_invalid";
    /** 画面绘制门（不含相机视野）额外隐藏：运输舱、附件槽、自定义 dG() 或读取失败。 */
    public static final String R_HIDDEN_TRANSPORT = "hidden_in_transport";
    public static final String R_HIDDEN_ATTACHMENT = "hidden_attachment";
    public static final String R_HIDDEN_CUSTOM_GATE = "hidden_dG";
    public static final String R_HIDDEN_UNREADABLE = "hidden_gate_unreadable";

    /** 非己方单位的分类结果。fog 为 null 表示没有可用的原始格值（不是 0）。 */
    public static final class Classification {
        public final String vis;
        public final Integer fog;
        public final String reason;

        public Classification(String vis, Integer fog, String reason) {
            this.vis = vis;
            this.fog = fog;
            this.reason = reason;
        }

        public boolean isVisible() {
            return VIS_VISIBLE.equals(vis);
        }

        @Override
        public String toString() {
            return "Classification{" + vis + ", fog=" + fog + ", reason=" + reason + "}";
        }
    }

    private static Classification unknown(String reason) {
        return new Classification(VIS_UNKNOWN, null, reason);
    }

    /**
     * 校验战争迷雾网格是否可作为本地队的可靠证据。
     * 返回 R_OK 或具体原因；任何异常形状都不得放行。
     *
     * @param grid    本地玩家队伍对象的 N（byte[][]）
     * @param gridW   b.C 地图宽格数
     * @param gridH   b.D 地图高格数
     * @param scaleX  b.r（=1/格子像素宽）
     * @param scaleY  b.s
     * @param enabled b.E（队伍迷雾开关）
     */
    public static String gridProblem(byte[][] grid, int gridW, int gridH,
                                     float scaleX, float scaleY, boolean enabled) {
        if (!enabled) return R_FOG_DISABLED;
        if (!(scaleX > 0.0f) || !(scaleY > 0.0f)
                || Float.isInfinite(scaleX) || Float.isInfinite(scaleY)
                || Float.isNaN(scaleX) || Float.isNaN(scaleY)) {
            return R_BAD_FOG_PARAMS;
        }
        if (gridW <= 0 || gridH <= 0) return R_BAD_GRID;
        if (grid == null) return R_BAD_GRID;
        if (grid.length != gridW) return R_BAD_GRID;
        // 逐行检查：只检查 N.length 不够，锯齿数组/空行必须在读取前就拒绝。
        for (int i = 0; i < gridW; i++) {
            byte[] row = grid[i];
            if (row == null || row.length != gridH) return R_BAD_GRID;
        }
        return R_OK;
    }

    /**
     * 非己方单位（或需要按格判定的友军/中立）的可见性。
     * 会先完整校验网格；任何不可判定情况都返回 unknown + fog=null。
     */
    public static Classification classify(byte[][] grid, int gridW, int gridH,
                                          float scaleX, float scaleY, boolean enabled,
                                          float x, float y) {
        String problem = gridProblem(grid, gridW, gridH, scaleX, scaleY, enabled);
        if (!R_OK.equals(problem)) return unknown(problem);
        return classifyInValidatedGrid(grid, gridW, gridH, scaleX, scaleY, x, y);
    }

    /** 已由 gridProblem 校验后的快速路径；上层每个快照只校验一次网格。 */
    public static Classification classifyInValidatedGrid(byte[][] grid, int gridW, int gridH,
                                                         float scaleX, float scaleY,
                                                         float x, float y) {
        if (Float.isNaN(x) || Float.isNaN(y) || Float.isInfinite(x) || Float.isInfinite(y)) {
            return unknown(R_BAD_COORDS);
        }
        // 引擎的 (int) 截断会把 (-1,0) 内的负坐标也压到格 0；这里先显式拒绝负坐标，
        // 保证“地图外”永远不会因为截断而借用格 0 的可见性。
        // 注：-0.0f < 0 为 false，按 0 处理与引擎一致。
        if (x < 0.0f || y < 0.0f) return unknown(R_OUT_OF_BOUNDS);

        int gx = (int) (x * scaleX);
        int gy = (int) (y * scaleY);
        if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) {
            return unknown(R_OUT_OF_BOUNDS);
        }
        return fogValueToClassification(grid[gx][gy]);
    }

    /**
     * 单个原始格值 -> 分类。
     * 0..4 = 当前可见；5..127 = 已探索遮雾或未探索（都不是当前可见）。
     * Java byte 为有符号；负值不属于游戏正常填写的 0..127，按 unknown 处理。
     */
    public static Classification fogValueToClassification(byte raw) {
        int v = raw; // 有符号扩展：合法游戏值 0..127 保持原值
        if (v < 0 || v > 127) return unknown(R_FOG_VALUE_INVALID);
        if (v <= 4) return new Classification(VIS_VISIBLE, Integer.valueOf(v), R_FOG_GRID);
        return new Classification(VIS_FOGGED, Integer.valueOf(v), R_FOG_GRID);
    }

    /**
     * 己方单位由“队伍对象同一性”直接判为 visible/friend，不依赖网格。
     * fog 只在该己方格子的原始值也是 0..4 时给出；若格值为 5..127/负值/越界/网格不可用，
     * 返回 null。这样调用方拿到的 (vis=visible, fog!=null) 始终保持一致，避免过滤器把
     * “己方 visible 但原始格值 127”判为矛盾；己方的可见性依据是身份，不是雾格。
     */
    public static Integer ownFogIfConsistent(byte[][] grid, int gridW, int gridH,
                                             float scaleX, float scaleY,
                                             float x, float y) {
        if (!R_OK.equals(gridProblem(grid, gridW, gridH, scaleX, scaleY, true))) return null;
        if (Float.isNaN(x) || Float.isNaN(y) || Float.isInfinite(x) || Float.isInfinite(y)) return null;
        if (x < 0.0f || y < 0.0f) return null;
        int gx = (int) (x * scaleX);
        int gy = (int) (y * scaleY);
        if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) return null;
        int v = grid[gx][gy];
        return (v >= 0 && v <= 4) ? Integer.valueOf(v) : null;
    }

    /**
     * 己方单位（u.bX == localTeam）的可见性。对应引擎 am.d(team) 的真实条件：
     * <pre>
     *   if ((this.bX != nVar || this.cO != null) && bVar.E && nVar.N != null) {
     *       bVar.a(this.eo, this.ep);
     *       if (bVar.c(i, i2) && nVar.N[i][i2] >= 5) return false;
     *       return true;
     *   }
     *   return true;
     * </pre>
     * 因此：
     *  - cO == null（普通己方单位）：直接 true —— 由身份判 visible/friend；
     *  - cO != null（被载具/运输体等承载中的己方单位）：进入迷雾格分支，格值 >=5 引擎判不可见。
     *    探针对这一分支不再直接标 visible，而按本队网格如实给 visible/fogged/unknown。
     *  - 读 cO 失败：保守 unknown（attached_unknown）。
     *
     * @param attached       u.cO != null
     * @param cOReadFailed   读 u.cO 时抛异常（此时 attached 值无意义）
     */
    public static Classification classifyOwn(boolean attached, boolean cOReadFailed,
                                              byte[][] grid, int gridW, int gridH,
                                              float scaleX, float scaleY, boolean enabled,
                                              float x, float y) {
        if (cOReadFailed) return new Classification(VIS_UNKNOWN, null, R_ATTACHED_UNKNOWN);
        if (!attached) {
            Integer fog = ownFogIfConsistent(grid, gridW, gridH, scaleX, scaleY, x, y);
            return new Classification(VIS_VISIBLE, fog, R_FRIEND);
        }
        String problem = gridProblem(grid, gridW, gridH, scaleX, scaleY, enabled);
        if (!R_OK.equals(problem)) return unknown(problem);
        Classification c = classifyInValidatedGrid(grid, gridW, gridH, scaleX, scaleY, x, y);
        if (VIS_VISIBLE.equals(c.vis)) return new Classification(c.vis, c.fog, R_ATTACHED_VISIBLE);
        if (VIS_FOGGED.equals(c.vis)) return new Classification(c.vis, c.fog, R_ATTACHED_FOG);
        return c; // unknown: bad_coords/out_of_bounds/fog_value_invalid
    }
}
