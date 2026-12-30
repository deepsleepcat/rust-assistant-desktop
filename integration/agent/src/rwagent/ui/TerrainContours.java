package rwagent.ui;

import java.awt.Shape;
import java.awt.geom.AffineTransform;
import java.awt.geom.Path2D;
import java.util.ArrayList;
import java.util.List;

/**
 * 连续山体模型的等高线生成器：5 阶梯度 fBm + 脊状分形 + 两级域翘曲 + Marching Squares。
 * 与 endfield-ui-skill 的 terrain-engine.js 同一算法，纯 Java 实现，不依赖任何资源。
 */
final class TerrainContours {
    private static final double[][] DIRS = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {0.7071, 0.7071}, {-0.7071, 0.7071}, {0.7071, -0.7071}, {-0.7071, -0.7071},
    };

    private final int[] perm = new int[512];

    TerrainContours(int seed) {
        long state = seed & 0xFFFFFFFFL;
        int[] p = new int[256];
        for (int i = 0; i < 256; i++) p[i] = i;
        for (int i = 255; i > 0; i--) {
            state = (state + 0x6D2B79F5L) & 0xFFFFFFFFL;
            long t = state;
            t = ((t ^ (t >>> 15)) * (t | 1)) & 0xFFFFFFFFL;
            t ^= (t + (((t ^ (t >>> 7)) * (t | 61)) & 0xFFFFFFFFL)) & 0xFFFFFFFFL;
            double r = ((t ^ (t >>> 14)) & 0xFFFFFFFFL) / 4294967296.0;
            int j = (int) Math.floor(r * (i + 1));
            int tmp = p[i];
            p[i] = p[j];
            p[j] = tmp;
        }
        for (int i = 0; i < 512; i++) perm[i] = p[i & 255];
    }

    private static double fade(double t) {
        return t * t * t * (t * (t * 6 - 15) + 10);
    }

    private static double lerp(double a, double b, double t) {
        return a + t * (b - a);
    }

    private double noise(double x, double y) {
        int xi = (int) Math.floor(x);
        int yi = (int) Math.floor(y);
        double xf = x - xi;
        double yf = y - yi;
        int X = xi & 255;
        int Y = yi & 255;
        double[] g00 = DIRS[perm[(perm[X & 255] + Y) & 255] & 7];
        double[] g10 = DIRS[perm[(perm[(X + 1) & 255] + Y) & 255] & 7];
        double[] g01 = DIRS[perm[(perm[X & 255] + Y + 1) & 255] & 7];
        double[] g11 = DIRS[perm[(perm[(X + 1) & 255] + Y + 1) & 255] & 7];
        double u = fade(xf);
        double v = fade(yf);
        return lerp(
                lerp(g00[0] * xf + g00[1] * yf, g10[0] * (xf - 1) + g10[1] * yf, u),
                lerp(g01[0] * xf + g01[1] * (yf - 1), g11[0] * (xf - 1) + g11[1] * (yf - 1), u),
                v);
    }

    private double fbm(double x, double y, int octaves) {
        double val = 0;
        double amp = 0.5;
        double freq = 1;
        double norm = 0;
        for (int i = 0; i < octaves; i++) {
            val += amp * noise(x * freq, y * freq);
            norm += amp;
            freq *= 2.05;
            amp *= 0.5;
        }
        return (val / norm) * 0.5 + 0.5;
    }

    private double ridged(double x, double y, int octaves) {
        double val = 0;
        double amp = 0.55;
        double freq = 1;
        double norm = 0;
        for (int i = 0; i < octaves; i++) {
            double n = 1 - Math.abs(noise(x * freq, y * freq) * 1.45);
            val += amp * Math.pow(Math.max(0, n), 1.8);
            norm += amp;
            freq *= 2.12;
            amp *= 0.48;
        }
        return val / norm;
    }

    double sample(double wx, double wy) {
        double qx = fbm(wx + 0.4, wy + 2.7, 3);
        double qy = fbm(wx + 5.2, wy + 1.3, 3);
        double rx = fbm(wx + 1.35 * qx + 1.7, wy + 1.35 * qy + 9.2, 3);
        double ry = fbm(wx + 1.35 * qx + 8.3, wy + 1.35 * qy + 2.8, 3);
        double macro = fbm(wx + 1.15 * rx, wy + 1.15 * ry, 4);
        double ridge = ridged(wx * 1.15 + 0.85 * qx, wy * 1.15 + 0.85 * qy, 3);
        return 0.55 * macro + 0.45 * ridge;
    }

    static final class Crop {
        final List<Shape> minor = new ArrayList<Shape>();
        final List<Shape> major = new ArrayList<Shape>();
    }

    Crop crop(double width, double height, double cropX, double cropY, double zoom,
              int levels, int cols, int rows, int majorEvery) {
        int stride = cols + 1;
        double[] field = new double[stride * (rows + 1)];
        double minV = Double.MAX_VALUE;
        double maxV = -Double.MAX_VALUE;
        double aspect = height / width;
        for (int j = 0; j <= rows; j++) {
            double wy = cropY + (j / (double) rows) * zoom * aspect;
            for (int i = 0; i <= cols; i++) {
                double wx = cropX + (i / (double) cols) * zoom;
                double v = sample(wx, wy);
                field[j * stride + i] = v;
                if (v < minV) minV = v;
                if (v > maxV) maxV = v;
            }
        }

        double dx = width / cols;
        double dy = height / rows;
        int edgeCount = stride * (rows + 1) * 2;
        int vOffset = stride * (rows + 1);
        Crop result = new Crop();

        for (int lv = 1; lv <= levels; lv++) {
            double iso = minV + ((maxV - minV) * lv) / (levels + 1);
            boolean isMajor = lv % majorEvery == 0;

            double[] px = new double[edgeCount];
            double[] py = new double[edgeCount];
            boolean[] has = new boolean[edgeCount];
            @SuppressWarnings("unchecked")
            List<Integer>[] adj = new List[edgeCount];

            for (int j = 0; j < rows; j++) {
                for (int i = 0; i < cols; i++) {
                    double tl = field[j * stride + i];
                    double tr = field[j * stride + i + 1];
                    double br = field[(j + 1) * stride + i + 1];
                    double bl = field[(j + 1) * stride + i];
                    int mask = (tl > iso ? 8 : 0) | (tr > iso ? 4 : 0) | (br > iso ? 2 : 0) | (bl > iso ? 1 : 0);
                    if (mask == 0 || mask == 15) continue;
                    int T = hEdge(i, j, stride);
                    int B = hEdge(i, j + 1, stride);
                    int L = vOffset + j * stride + i;
                    int R = vOffset + j * stride + i + 1;
                    ensure(px, py, has, T, iso, i, j, tl, tr, dx, dy, true);
                    ensure(px, py, has, B, iso, i, j + 1, bl, br, dx, dy, true);
                    ensure(px, py, has, L, iso, i, j, tl, bl, dx, dy, false);
                    ensure(px, py, has, R, iso, i + 1, j, tr, br, dx, dy, false);
                    boolean mid = (tl + tr + br + bl) * 0.25 > iso;
                    switch (mask) {
                        case 1: case 14: link(adj, L, B); break;
                        case 2: case 13: link(adj, B, R); break;
                        case 3: case 12: link(adj, L, R); break;
                        case 4: case 11: link(adj, T, R); break;
                        case 5:
                            if (mid) { link(adj, T, L); link(adj, B, R); }
                            else { link(adj, T, R); link(adj, L, B); }
                            break;
                        case 6: case 9: link(adj, T, B); break;
                        case 7: case 8: link(adj, T, L); break;
                        case 10:
                            if (mid) { link(adj, T, R); link(adj, L, B); }
                            else { link(adj, T, L); link(adj, B, R); }
                            break;
                        default: break;
                    }
                }
            }

            List<Integer> openStarts = new ArrayList<Integer>();
            List<Integer> keys = new ArrayList<Integer>();
            for (int e = 0; e < edgeCount; e++) {
                if (adj[e] != null) {
                    keys.add(e);
                    if (adj[e].size() == 1) openStarts.add(e);
                }
            }

            boolean[] used = new boolean[edgeCount * 2];
            for (int s : openStarts) {
                int[] chain = trace(s, adj, used);
                if (chain != null && chain.length >= 4) {
                    emit(result, isMajor, chain, px, py);
                }
            }
            for (int k : keys) {
                List<Integer> nexts = adj[k];
                if (nexts == null) continue;
                for (int n : nexts) {
                    int eid = edgeId(k, n);
                    if (!used[eid]) {
                        int[] chain = trace(k, adj, used);
                        if (chain != null && chain.length >= 4) {
                            emit(result, isMajor, chain, px, py);
                        }
                    }
                }
            }
        }
        return result;
    }

    private static int hEdge(int i, int j, int stride) {
        return j * stride + i;
    }

    private static void ensure(double[] px, double[] py, boolean[] has, int id, double iso,
                               int i, int j, double a, double b, double dx, double dy, boolean horizontal) {
        if (has[id]) return;
        has[id] = true;
        double d = b - a;
        double t = Math.abs(d) < 1e-9 ? 0.5 : (iso - a) / d;
        t = Math.max(0.01, Math.min(0.99, t));
        if (horizontal) {
            px[id] = (i + t) * dx;
            py[id] = j * dy;
        } else {
            px[id] = i * dx;
            py[id] = (j + t) * dy;
        }
    }

    private static void link(List<Integer>[] adj, int a, int b) {
        if (a == b) return;
        if (adj[a] == null) adj[a] = new ArrayList<Integer>(2);
        if (adj[b] == null) adj[b] = new ArrayList<Integer>(2);
        adj[a].add(b);
        adj[b].add(a);
    }

    private static int edgeId(int a, int b) {
        return a < b ? a * 2 : b * 2 + 1;
    }

    private static int[] trace(int start, List<Integer>[] adj, boolean[] used) {
        int[] buf = new int[4096];
        int len = 0;
        buf[len++] = start;
        int cur = start;
        while (true) {
            List<Integer> nexts = adj[cur];
            if (nexts == null) break;
            int picked = -1;
            for (int n : nexts) {
                int eid = edgeId(cur, n);
                if (!used[eid]) {
                    used[eid] = true;
                    picked = n;
                    break;
                }
            }
            if (picked < 0) break;
            if (len >= buf.length) {
                int[] bigger = new int[buf.length * 2];
                System.arraycopy(buf, 0, bigger, 0, len);
                buf = bigger;
            }
            buf[len++] = picked;
            cur = picked;
            if (cur == start) break;
        }
        int[] out = new int[len];
        System.arraycopy(buf, 0, out, 0, len);
        return out;
    }

    private static void emit(Crop result, boolean isMajor, int[] chain, double[] px, double[] py) {
        boolean closed = chain[0] == chain[chain.length - 1];
        int count = closed ? chain.length - 1 : chain.length;
        if (count < 3) return;
        Path2D.Double path = new Path2D.Double();
        if (closed) {
            double lastX = px[chain[count - 1]];
            double lastY = py[chain[count - 1]];
            double firstX = px[chain[0]];
            double firstY = py[chain[0]];
            path.moveTo((lastX + firstX) / 2, (lastY + firstY) / 2);
            for (int i = 0; i < count; i++) {
                int a = chain[i];
                int b = chain[(i + 1) % count];
                path.quadTo(px[a], py[a], (px[a] + px[b]) / 2, (py[a] + py[b]) / 2);
            }
            path.closePath();
        } else {
            path.moveTo(px[chain[0]], py[chain[0]]);
            for (int i = 1; i < count - 1; i++) {
                int a = chain[i];
                int b = chain[i + 1];
                path.quadTo(px[a], py[a], (px[a] + px[b]) / 2, (py[a] + py[b]) / 2);
            }
            int tail = chain[count - 1];
            path.lineTo(px[tail], py[tail]);
        }
        if (isMajor) result.major.add(path);
        else result.minor.add(path);
    }

    static Shape translate(Shape shape, double tx, double ty) {
        return AffineTransform.getTranslateInstance(tx, ty).createTransformedShape(shape);
    }
}
