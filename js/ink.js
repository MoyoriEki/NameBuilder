/* ============================================================
   ストローク(線)の幾何
   stroke = { c:'#rrggbb', w:最大太さ(page-px), t:筆圧の効き(0=一定), p:Float32Array[x,y,pr, …],
              o?:筆圧0のときの濃さ(0..1。あれば「筆圧で濃さが変わる線」),
              of?:真っ黒(濃さ100%)になる筆圧(0..1。無ければ1), og?:濃さのカーブ(無ければ1),
              x?:1 なら文字ペンの線(オートレイヤー: いつも一番上に描く), b?:文字ペンのフチの太さ(page-px),
              k?:'f' なら塗り(バケツ)。p は輪郭の点列で、筆圧の欄が1の点から新しい輪郭が始まる。w=0
              k?:'i' なら画像。p は四隅の点(左上・右上・右下・左下)、img に画像のBlob(作品の中に持つ)。w=0
              u?:1 なら塗りペンの線(オートレイヤー: いつも一番下に描く),
              s?:1 なら影(影ペン・影の塗り)。線画の上に乗算で重ねる,
              h?:1 なら白(白ペン・白の塗り)。線画・影の上、文字の下に描く,
              k?:'d' ならスプレーの粒。p は [x, y, 粒の半径/(w/2), …]、w はスプレーの直径,
              k?:'r' なら画像の段(塗り・影・白)。ページごと・段ごとに1枚。p はページの左上と右下、
                    img に PNG(保存・同期用)、cv に編集・表示用のキャンバス(半分の解像度),
              bl?:ぼかし(page-px。ブラウザの blur の半径), a?:濃さ(0..1。半透明で重ねる) }
   - 塗り・影・白は画像の段(k:'r')。前の版の線データ(塗りペンの線・影ペンの線・白ペンの線・塗る先が塗り/影/白の塗り)は、
     その段を初めて編集したときに画像へ焼き込む(それまでは線のまま描く)
   - レイヤー(段)は 塗り(u) → 影(s) → 線画(ふつうの線・塗り・画像) → 白(h) → 文字(x)。配列もこの順に並べておく(addStrokes)。
     描くときは 塗り → 線画 → 影(乗算) → 白 → 文字 の順(影は線画の後に乗算で重ねるので、黒い線は黒いまま残る)
   - 文字ペンの線は、ほかの線・塗りより必ず上に描く。フチ(白)を全部描いてから中身を描くので、
     フチが隣の文字を隠さない。配列の中でも文字ペンの線は後ろにまとめる(addStrokes)
   - 点列はページ座標(0..W, 0..H)。手ブレ補正は入力時に済ませた後の座標を保存する
     (描き直し・部分消しで形が変わらないよう、描画側では平滑化をかけない)
   - 輪郭は perfect-freehand で生成し、Path2D をストロークごとにキャッシュ
   ============================================================ */
import { getStroke } from '../vendor/perfect-freehand.mjs';

const pathCache = new WeakMap();
const bboxCache = new WeakMap();

/** 最大太さ w を perfect-freehand の size に換算(筆圧1.0で直径がwになる) */
export const pfSize = (st) => st.w / (1 + st.t);

function pfOptions(st, last) {
  return {
    size: pfSize(st),
    thinning: st.t,
    smoothing: 0.5,
    streamline: 0,
    simulatePressure: false,
    last,
    start: { cap: true, taper: 0 },
    end: { cap: true, taper: 0 },
  };
}

/** 点(x,y,筆圧)における描画半径 */
export const radiusAt = (st, pr) => pfSize(st) * (0.5 - st.t * (0.5 - pr));

function toInput(p, n = p.length) {
  const out = new Array(n / 3);
  for (let i = 0, j = 0; i < n; i += 3, j++) out[j] = [p[i], p[i + 1], p[i + 2]];
  return out;
}

function outlineToPath(pts, path = new Path2D()) {
  const n = pts.length;
  if (n < 2) return path;
  path.moveTo(pts[0][0], pts[0][1]);
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    path.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  }
  path.closePath();
  return path;
}

/** 点が1つだけ(タップ)のときは円を描く */
function dotPath(st, p) {
  const path = new Path2D();
  path.arc(p[0], p[1], Math.max(0.5, radiusAt(st, p[2])), 0, Math.PI * 2);
  return path;
}

export function strokePath(st) {
  let path = pathCache.get(st);
  if (!path) {
    path = st.p.length <= 3 ? dotPath(st, st.p) : outlineToPath(getStroke(toInput(st.p), pfOptions(st, true)));
    pathCache.set(st, path);
  }
  return path;
}

/** 描画中(未確定)の線。points は [x,y,pr] の配列 */
export function livePath(st, points, last = false) {
  if (points.length === 1) return dotPath(st, points[0]);
  return outlineToPath(getStroke(points, pfOptions(st, last)));
}

/* ---- 筆圧で濃さが変わる線 ----
   半透明の部品を重ねると重なった所だけ濃くなって数珠状になるので、
   「白と混ぜた不透明な色」で描き、合成を darken(各チャンネルの小さい方=濃い方を残す)にする。
   白い紙の上ではクリスタの「筆圧→不透明度」とほぼ同じ見え方になり、同じ線の中で
   重なっても濃くならない。濃さは32段階に丸め、段階ごとに1つの Path2D にまとめて塗る */
export const isOpacityStroke = (st) => st.o !== undefined && st.o < 1;
/** 筆圧 pr での濃さ(0..1)。筆圧 of 以上で100%、カーブ og が1未満なら軽い力で早く濃くなる */
export function opacityAt(st, pr) {
  const full = st.of ?? 1, g = st.og ?? 1;
  const t = Math.min(1, Math.max(0, pr) / Math.max(0.05, full));
  return st.o + (1 - st.o) * Math.pow(t, g);
}
const LEVELS = 32;
const groupCache = new WeakMap();

function mixWhite(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  const ch = (v) => Math.round(255 - a * (255 - v));
  return `rgb(${ch((n >> 16) & 255)},${ch((n >> 8) & 255)},${ch(n & 255)})`;
}
function addCircle(path, x, y, r) {
  path.moveTo(x + r, y);
  path.arc(x, y, r, 0, Math.PI * 2, true);
}
/** points: [[x,y,pr], …] → [{ color, path }] (濃さの段階ごと) */
function buildGroups(st, points) {
  const groups = new Map();
  const pathOf = (lvl) => {
    let p = groups.get(lvl);
    if (!p) { p = new Path2D(); groups.set(lvl, p); }
    return p;
  };
  const level = (pr) => Math.round(opacityAt(st, pr) * LEVELS);
  const rad = (pr) => Math.max(0.3, radiusAt(st, pr));
  const n = points.length;
  if (n === 1) {
    const [x, y, pr] = points[0];
    addCircle(pathOf(level(pr)), x, y, rad(pr));
  }
  for (let i = 0; i < n - 1; i++) {
    const [ax, ay, ap] = points[i], [bx, by, bp] = points[i + 1];
    const ra = rad(ap), rb = rad(bp);
    const path = pathOf(level((ap + bp) / 2));
    addCircle(path, ax, ay, ra);
    if (i === n - 2) addCircle(path, bx, by, rb);
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 1e-6) continue;
    const nx = -(by - ay) / len, ny = (bx - ax) / len;
    // 円(反時計回り)と同じ向きで四角形を作る。向きが揃っていれば非ゼロ規則で穴があかない
    path.moveTo(ax + nx * ra, ay + ny * ra);
    path.lineTo(bx + nx * rb, by + ny * rb);
    path.lineTo(bx - nx * rb, by - ny * rb);
    path.lineTo(ax - nx * ra, ay - ny * ra);
    path.closePath();
  }
  return [...groups].map(([lvl, path]) => ({ color: mixWhite(st.c, lvl / LEVELS), path }));
}
function fillGroups(ctx, groups, thicken) {
  const prev = ctx.globalCompositeOperation;
  ctx.globalCompositeOperation = 'darken';
  for (const { color, path } of groups) {
    ctx.fillStyle = color;
    ctx.fill(path);
    if (thicken) { ctx.strokeStyle = color; ctx.lineWidth = thicken; ctx.stroke(path); }
  }
  ctx.globalCompositeOperation = prev;
}

/* ---- 塗り(バケツ) ---- */
export const isFill = (st) => st.k === 'f';
export const isText = (st) => !!st.x;
const fillCache = new WeakMap();
/** 塗りの輪郭を Path2D に。偶奇規則で塗るので、穴(線の内側など)はそのまま穴になる */
export function fillPath(st) {
  let path = fillCache.get(st);
  if (!path) {
    path = new Path2D();
    const p = st.p;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i + 2] > 0.5 || i === 0) { if (i) path.closePath(); path.moveTo(p[i], p[i + 1]); }
      else path.lineTo(p[i], p[i + 1]);
    }
    path.closePath();
    fillCache.set(st, path);
  }
  return path;
}
/** 輪郭の配列 [[x,y,x,y,…], …] → 塗りのストローク */
export function makeFill(c, contours) {
  const n = contours.reduce((a, q) => a + q.length / 2, 0);
  const p = new Float32Array(n * 3);
  let k = 0;
  for (const q of contours) {
    for (let i = 0; i < q.length; i += 2, k += 3) {
      p[k] = q[i]; p[k + 1] = q[i + 1]; p[k + 2] = i === 0 ? 1 : 0;
    }
  }
  return { c, w: 0, t: 0, k: 'f', p };
}
/** 塗りの中に点があるか(偶奇規則) */
function inFill(st, x, y) {
  const p = st.p;
  let inside = false, start = 0;
  for (let i = 0; i < p.length; i += 3) {
    const next = i + 3 >= p.length || p[i + 5] > 0.5 ? start : i + 3; // 輪郭の最後の点は最初の点へつなぐ
    const xi = p[i], yi = p[i + 1], xj = p[next], yj = p[next + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    if (next === start) start = i + 3;
  }
  return inside;
}
function fillEdgeNear(st, x, y, r) {
  const p = st.p, rr = r * r;
  let start = 0;
  for (let i = 0; i < p.length; i += 3) {
    const next = i + 3 >= p.length || p[i + 5] > 0.5 ? start : i + 3;
    if (segDist2(x, y, p[i], p[i + 1], p[next], p[next + 1]) <= rr) return true;
    if (next === start) start = i + 3;
  }
  return false;
}

/** 文字ペンのフチ(白)。中身より先に描く */
function drawBorder(ctx, path, b) {
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = b * 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke(path);
}

/** レイヤー(段)の番号。配列はこの順に並べる: 塗り0 / 影1 / 線画2 / 白3 / 文字4 */
export const bandOf = (st) => (st.u ? 0 : st.s ? 1 : st.h ? 3 : st.x ? 4 : 2);
const DRAW_ORDER = [0, 2, 1, 3]; // 描く順(文字は最後に別扱い)。影は線画の後に乗算で重ねる

/** 線の並びを描く。文字ペンの線は最後に、フチ → 中身 の順でまとめて描く。
 *  skip: 描かない線の Set(動かしている最中の線など)。
 *  opt.swap: 画像の段の差し替え(Map: 段の画像 → 代わりに描く物。囲んで動かしている間の穴あき画像)。
 *  opt.live: 描いている最中の塗り・影・白の線 { st, erase, box }。その段の画像とまとめて(グループにして)から重ねる。
 *            影の乗算が、描きかけの線と既にある影の重なりで二重に掛からないように。
 *  opt.region: 描き直す範囲(page座標)。画像の段はこの範囲の画素だけ読む(一部だけ描き直すとき。段の画像まるごとを
 *            扱うと、直前に書き換えた画像ではブラウザが毎回まるごと写し直すので重い)。
 *  opt.cut: 消しゴムの部分消しで当たった塗り { fills:Set, circles:[[x,y,r]] }。離すまでは、その塗りだけを円で抜いて描く */
export function drawStrokes(ctx, strokes, thicken = 0, skip = null, opt = null) {
  const bands = [null, null, null, null, null];
  for (const st of strokes) {
    if (skip && skip.has(st)) continue;
    (bands[bandOf(st)] ||= []).push(opt?.swap?.get(st) || st);
  }
  const region = opt?.region || null, cut = opt?.cut || null;
  const one = (st) => {
    if (cut && cut.fills.has(st)) drawCutFill(ctx, st, cut.circles, region);
    else drawStroke(ctx, st, thicken, region);
  };
  const liveBand = opt?.live ? bandOf(opt.live.st) : -1;
  for (const b of DRAW_ORDER) {
    if (b === liveBand) { drawLiveGroup(ctx, bands[b] || [], opt.live); continue; }
    if (bands[b]) for (const st of bands[b]) one(st);
  }
  const text = bands[4];
  if (!text) return;
  // 文字レイヤーの塗り(フキダシの中など)は文字より下に。文字の線が塗りに隠れないように
  for (const st of text) if (st.k === 'f') one(st);
  for (const st of text) if (st.b > 0 && st.k !== 'f') drawBorder(ctx, strokePath(st), st.b);
  for (const st of text) if (st.k !== 'f') drawStroke(ctx, st, thicken);
}
/** 作業用の小さなキャンバス(大きくするだけで縮めない) */
function scratch(cv, w, h) {
  if (!cv) cv = document.createElement('canvas');
  if (cv.width < w || cv.height < h) { cv.width = Math.max(cv.width, w); cv.height = Math.max(cv.height, h); }
  return cv;
}
/** page座標の矩形 → 今の変換での、キャンバスの画素に揃えた矩形 [x0,y0,x1,y1](キャンバスの外は切る) */
function deviceRect(ctx, b) {
  const m = ctx.getTransform();
  const x0 = Math.max(0, Math.floor(m.a * b[0] + m.e)), y0 = Math.max(0, Math.floor(m.d * b[1] + m.f));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(m.a * b[2] + m.e)), y1 = Math.min(ctx.canvas.height, Math.ceil(m.d * b[3] + m.f));
  return [x0, y0, x1, y1];
}
/** 消しゴムで当たった塗り(離すまで): 別のキャンバスに塗りを描き、当たった円を抜いてから重ねる。
 *  まとめて描いた絵(キャッシュ)から円を抜くと、塗りの上下の線や段まで消えて見えるので、塗りだけを抜く */
let cutCv = null;
function drawCutFill(ctx, st, circles, region) {
  let [x0, y0, x1, y1] = bbox(st);
  if (region) { x0 = Math.max(x0, region[0]); y0 = Math.max(y0, region[1]); x1 = Math.min(x1, region[2]); y1 = Math.min(y1, region[3]); }
  if (x1 <= x0 || y1 <= y0) return;
  const [dx0, dy0, dx1, dy1] = deviceRect(ctx, [x0, y0, x1, y1]);
  const w = dx1 - dx0, h = dy1 - dy0;
  if (w <= 0 || h <= 0) return;
  const m = ctx.getTransform();
  cutCv = scratch(cutCv, w, h);
  const g = cutCv.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  g.setTransform(m.a, m.b, m.c, m.d, m.e - dx0, m.f - dy0);
  drawStroke(g, st);
  g.globalCompositeOperation = 'destination-out';
  g.beginPath();
  for (const [cx, cy, r] of circles) {
    if (cx + r < x0 || cx - r > x1 || cy + r < y0 || cy - r > y1) continue;
    g.moveTo(cx + r, cy);
    g.arc(cx, cy, r, 0, Math.PI * 2);
  }
  g.fill();
  g.globalCompositeOperation = 'source-over';
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(cutCv, 0, 0, w, h, dx0, dy0, w, h);
  ctx.restore();
}
/** 新しい線を足した配列を返す。並びは [塗り | 影 | 線画 | 白 | 文字] に保つ。
 *  それぞれの段のいちばん上に入れる。bottom=true なら段のいちばん下に入れる(背面へ・画像の取り込み) */
export function addStrokes(arr, news, bottom = false) {
  const bands = [[], [], [], [], []], add = [[], [], [], [], []];
  for (const st of arr) bands[bandOf(st)].push(st);
  for (const st of news) add[bandOf(st)].push(st);
  return bands.flatMap((b, i) => (bottom ? add[i].concat(b) : b.concat(add[i])));
}

/* ---- 画像 ----
   Blob を作品のデータの中に持つ(元のファイルとは紐づけない)。表示用の ImageBitmap は初めて要るときに
   非同期で作り、できたら setImageReady で渡した関数を呼ぶ(そのページを描き直してもらう) */
export const isImage = (st) => st.k === 'i';
const bitmaps = new WeakMap(); // Blob -> ImageBitmap | Promise | 'bad'
let imageReady = null;
export function setImageReady(fn) { imageReady = fn; }
function bitmapOf(st) {
  const v = bitmaps.get(st.img);
  if (v && !(v instanceof Promise)) return v === 'bad' ? null : v;
  if (!v && st.img) {
    const pr = createImageBitmap(st.img)
      .then((bm) => { bitmaps.set(st.img, bm); imageReady?.(st); })
      .catch(() => { bitmaps.set(st.img, 'bad'); });
    bitmaps.set(st.img, pr);
  }
  return null;
}
/** 展開した画像(ImageBitmap)を手放す。同期で取り込んだページのサムネイルを作った後など、
 *  もう表示しない線に使う(段1枚で約9MB。GCまで残るとAndroidではメモリが足りなくなる) */
export function freeImages(strokes) {
  for (const st of strokes) {
    if (!st.img || (st.k !== 'i' && st.k !== 'r')) continue;
    const bm = bitmaps.get(st.img);
    if (bm && !(bm instanceof Promise) && bm !== 'bad') bm.close?.();
    bitmaps.delete(st.img);
  }
}
/** 画像(取り込んだ画像・画像の段)を全部読み込んでおく(書き出し・塗りつぶし・ページを開く前に) */
export function ensureImages(strokes, rastersOnly = false) {
  const waits = [];
  for (const st of strokes) {
    if (st.k !== 'r' && (rastersOnly || st.k !== 'i')) continue;
    if (st.k === 'r' && st.cv) continue;
    if (!st.img && st.enc) { waits.push(st.enc.then(() => (st.cv ? null : ensureImages([st])))); continue; }
    bitmapOf(st);
    const v = bitmaps.get(st.img);
    if (v instanceof Promise) waits.push(v);
  }
  return Promise.all(waits);
}
/** 画像の四隅 → [x0,y0,x1,y1] */
export function imageRect(st) {
  const p = st.p;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
    y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
  }
  return [x0, y0, x1, y1];
}
export function makeImage(blob, x0, y0, x1, y1) {
  return { c: '#000000', w: 0, t: 0, k: 'i', img: blob, p: new Float32Array([x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0]) };
}

/* ---- 画像の段(塗り・影・白) ----
   ページごと・段ごとに1枚の画像(半分の解像度)。段の中は普通に重ね(同じ色なら何回塗っても濃くならない)、
   段まるごとを ふつう(塗り・白)/乗算(影) でページに重ねる。
   - 編集するたびに新しいオブジェクト(新しいキャンバス)を作る。古いオブジェクトは取り消し用に PNG だけ持つ
   - 表示・編集には cv(キャンバス)、無ければ img(PNG)を展開した ImageBitmap を使う */
export const isRaster = (st) => st.k === 'r';
/** 段の画像の解像度(ページに対する倍率)。2508×3541 → 1254×1771 */
export const RS = 0.5;
/** 画像の段のオブジェクトを作る。L: 'u' | 's' | 'h'、cv: キャンバス、W,H: ページの大きさ */
export function makeRaster(L, cv, W, H) {
  return { c: '#000000', w: 0, t: 0, k: 'r', [L]: 1, p: new Float32Array([0, 0, 0, W, H, 0]), img: null, cv };
}
/** 表示に使う画素(キャンバスか展開済みの画像)。まだ無ければ展開を始めて null */
export function rasterSource(st) {
  return st.cv || (st.img ? bitmapOf(st) : null);
}
/** 保存用の PNG を作り始める(toBlob は呼んだ時点の画素を写すので、この後キャンバスを変えてもよい)。
 *  force: 作り直す(なぞっている途中に保存で PNG を作っていたら、その後の変更が入っていないので)。
 *  遅れて届いた古い PNG で上書きしないよう、番号(gen)で見分ける */
export function startEncode(st, force = false) {
  if (force) { st.img = null; st.enc = null; }
  if (st.img || st.enc || !st.cv) return st.enc;
  const gen = (st.gen = (st.gen || 0) + 1);
  st.enc = encodePng(st.cv).then((b) => { if (st.gen === gen) st.img = b; return b; });
  return st.enc;
}
/* PNG にする: toBlob はメインスレッドで圧縮するので、段の大きさ(1254×1771)だと 40ms 以上止まる(実機ではもっと)。
   画素を ImageBitmap に写して(呼んだ時点の画素。この後キャンバスを変えてもよい)ワーカーに渡し、そこで圧縮する。
   ワーカー・OffscreenCanvas が使えなければ toBlob */
let pngWorker = null, pngSeq = 0;
const pngWait = new Map();
// ワーカーの中のキャンバスは使い回す(毎回作ると、段1枚ぶん(9MB)のゴミが描くたびに出る)。1枚ずつ順に処理する
const PNG_WORKER_SRC = `let oc = null, g = null, chain = Promise.resolve();
onmessage = (e) => { chain = chain.then(() => run(e.data)); };
async function run({ id, bm }) {
  try {
    if (!oc || oc.width !== bm.width || oc.height !== bm.height) { oc = new OffscreenCanvas(bm.width, bm.height); g = oc.getContext('2d'); }
    g.clearRect(0, 0, oc.width, oc.height);
    g.drawImage(bm, 0, 0);
    bm.close();
    postMessage({ id, blob: await oc.convertToBlob({ type: 'image/png' }) });
  } catch (err) { try { bm.close(); } catch (_) {} postMessage({ id, error: String(err) }); }
}`;
function pngByToBlob(cv) {
  return new Promise((res) => cv.toBlob(res, 'image/png'));
}
function encodePng(cv) {
  if (pngWorker === false || typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined' || typeof createImageBitmap === 'undefined') {
    return pngByToBlob(cv);
  }
  if (!pngWorker) {
    try {
      pngWorker = new Worker(URL.createObjectURL(new Blob([PNG_WORKER_SRC], { type: 'text/javascript' })));
      pngWorker.onmessage = (e) => {
        const w = pngWait.get(e.data.id);
        if (!w) return;
        pngWait.delete(e.data.id);
        if (e.data.blob) w.res(e.data.blob); else w.fallback();
      };
      pngWorker.onerror = () => {
        // ワーカーが動かない環境: 待っている物も含めて toBlob に切り替える
        pngWorker = false;
        for (const w of pngWait.values()) w.fallback();
        pngWait.clear();
      };
    } catch (_) { pngWorker = false; return pngByToBlob(cv); }
  }
  let bmp;
  try { bmp = createImageBitmap(cv); } catch (_) { return pngByToBlob(cv); }
  return bmp.then((bm) => new Promise((res) => {
    const id = ++pngSeq;
    // 失敗したら、その時点の画素ではなくなるが toBlob で作る(保存できないよりよい)
    pngWait.set(id, { res, fallback: () => { pngByToBlob(cv).then(res); } });
    if (pngWorker) pngWorker.postMessage({ id, bm }, [bm]);
    else { pngWait.delete(id); pngByToBlob(cv).then(res); }
  }), () => pngByToBlob(cv));
}
/** 保存・同期用の PNG(できるまで待つ) */
export async function rasterBlob(st) {
  if (st.img) return st.img;
  if (!st.enc) startEncode(st);
  return st.enc ? st.enc : null;
}
/** 表示用の画素を手放す(PNG は残す。取り消し・同じ物を使うほかのページでは、要るときに展開し直す)。
 *  ページから外れた古い版に使う。PNG がまだ無ければ作ってから手放す */
export function releaseRaster(st) {
  if (st.k !== 'r') return;
  st.retired = true;
  if (!st.img && !st.enc && st.cv) startEncode(st);
  const drop = () => {
    st.cv = null;
    const bm = st.img && bitmaps.get(st.img);
    if (bm && !(bm instanceof Promise) && bm !== 'bad') bm.close?.();
    if (st.img) bitmaps.delete(st.img);
  };
  if (st.img) drop();
  else if (st.enc) st.enc.then(() => { if (st.retired) drop(); });
}
/** 取り消し・やり直しでページに戻った段は、手放す予定を取り消す */
export function adoptRasters(strokes) {
  for (const st of strokes) if (st.k === 'r') st.retired = false;
}
/** 保存(IndexedDB・ほかのネームへ送る)用に、画像の段を PNG だけの形にする */
export async function persistStrokes(strokes) {
  const out = [];
  for (const st of strokes) {
    if (st.k !== 'r') { out.push(st); continue; }
    const img = await rasterBlob(st);
    if (!img) continue;
    const { cv, enc, retired, gen, ...rest } = st;
    out.push({ ...rest, img });
  }
  return out;
}
/** 画像 src を (x, y, w, h) に描く。region(同じ座標系の矩形)があれば、その範囲の画素だけを読む。
 *  直前に書き換えた大きな画像(段の画像・ページのキャッシュ)をまるごと描くと、切り抜いていても毎回画像全体を
 *  扱うのでとても重い。読む範囲は まわり8画素ぶん広げ、8の倍数に揃える(拡大・縮小の補間が、まるごと描いたときと
 *  同じ画素を見るように。ずれると描き直した所の境目に筋が出る) */
const SRC_MARGIN = 8;
export function drawImageIn(ctx, src, x, y, w, h, region = null) {
  if (!region) { ctx.drawImage(src, x, y, w, h); return; }
  const kx = src.width / w, ky = src.height / h, M = SRC_MARGIN;
  const sx0 = Math.max(0, Math.floor(((region[0] - x) * kx - M) / M) * M);
  const sy0 = Math.max(0, Math.floor(((region[1] - y) * ky - M) / M) * M);
  const sx1 = Math.min(src.width, Math.ceil(((region[2] - x) * kx + M) / M) * M);
  const sy1 = Math.min(src.height, Math.ceil(((region[3] - y) * ky + M) / M) * M);
  if (sx1 > sx0 && sy1 > sy0) ctx.drawImage(src, sx0, sy0, sx1 - sx0, sy1 - sy0, x + sx0 / kx, y + sy0 / ky, (sx1 - sx0) / kx, (sy1 - sy0) / ky);
}
/** 画像の段を描く。region(page座標)があれば、その範囲の画素だけを読む。
 *  段の1画素 = ページの 1/RS 画素(塗るときと同じ倍率)で置く。ページの大きさ(2508×3541)に引き伸ばすと
 *  縦がわずかに(1771画素 → 1770.5画素ぶん)縮んで補間がかかり、一部だけ描き直した所と継ぎ目が出る */
function drawRaster(ctx, st, region = null) {
  const src = rasterSource(st);
  if (!src) return;
  const p = st.p;
  ctx.save();
  if (st.s) ctx.globalCompositeOperation = 'multiply';
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  drawImageIn(ctx, src, p[0], p[1], src.width / RS, src.height / RS, region);
  ctx.restore();
}
/** 線(輪郭・塗り・粒)を、段の画像に焼き込む形で描く。段の重ね方(乗算)は使わず、ふつう/消す(erase)で */
export function paintInto(ctx, st, erase = false) {
  ctx.save();
  ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
  if (st.a !== undefined && st.a < 1) ctx.globalAlpha *= Math.max(0, st.a);
  if (st.bl > 0) {
    const r = st.bl * scaleOf(ctx);
    if (r >= 0.3) ctx.filter = `blur(${r.toFixed(2)}px)`;
  }
  if (isOpacityStroke(st)) {
    // 前の版の「筆圧で濃さ」の線(塗り・影・白には無いはずだが念のため): 白と混ぜた色のままふつうに描く
    const g = buildGroups(st, toInput(st.p));
    for (const { color, path } of g) { ctx.fillStyle = color; ctx.fill(path); }
  } else drawBody(ctx, st, 0);
  ctx.restore();
}
/** 描いている最中の線と、その段の画像を、別のキャンバスでまとめてから重ねる(drawStrokes の opt.live) */
let groupCv = null;
function drawLiveGroup(ctx, band, live) {
  const m = ctx.getTransform();
  const [x0, y0, x1, y1] = live.box;
  const dx0 = Math.max(0, Math.floor(m.a * x0 + m.e)), dy0 = Math.max(0, Math.floor(m.d * y0 + m.f));
  const dx1 = Math.min(ctx.canvas.width, Math.ceil(m.a * x1 + m.e)), dy1 = Math.min(ctx.canvas.height, Math.ceil(m.d * y1 + m.f));
  const w = dx1 - dx0, h = dy1 - dy0;
  if (w <= 0 || h <= 0) return;
  if (!groupCv) groupCv = document.createElement('canvas');
  if (groupCv.width < w || groupCv.height < h) {
    groupCv.width = Math.max(groupCv.width, w);
    groupCv.height = Math.max(groupCv.height, h);
  }
  const g = groupCv.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  g.setTransform(m.a, m.b, m.c, m.d, m.e - dx0, m.f - dy0);
  // 段の中は普通に重ねる(画像の段も、まだ焼き込んでいない前の版の線も)
  for (const st of band) {
    if (st.k === 'r') { const src = rasterSource(st); if (src) g.drawImage(src, st.p[0], st.p[1], src.width / RS, src.height / RS); }
    else paintInto(g, st);
  }
  paintInto(g, live.st, live.erase);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (live.st.s) ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(groupCv, 0, 0, w, h, dx0, dy0, w, h);
  ctx.restore();
}

/** 今の変換行列の倍率(page-px → canvas-px) */
const scaleOf = (ctx) => { const m = ctx.getTransform(); return Math.hypot(m.a, m.b); };
const hasStyle = (st) => st.s || st.bl > 0 || (st.a !== undefined && st.a < 1);

/** thicken: 輪郭をこの太さで縁取って太らせる(縮小サムネ用)。
 *  影は乗算で重ねる。ぼかしはブラウザの blur で(変換行列が効かないので倍率を掛ける)。濃さは半透明で */
export function drawStroke(ctx, st, thicken = 0, region = null) {
  if (st.k === 'r') { drawRaster(ctx, st, region); return; }
  if (!hasStyle(st)) { drawBody(ctx, st, thicken); return; }
  ctx.save();
  if (st.s) ctx.globalCompositeOperation = 'multiply';
  if (st.a !== undefined && st.a < 1) ctx.globalAlpha *= Math.max(0, st.a);
  if (st.bl > 0) {
    const r = st.bl * scaleOf(ctx);
    if (r >= 0.3) ctx.filter = `blur(${r.toFixed(2)}px)`;
  }
  drawBody(ctx, st, thicken);
  ctx.restore();
}
function drawBody(ctx, st, thicken) {
  if (st.k === 'd') {
    ctx.fillStyle = st.c;
    ctx.fill(dotsPath(st));
    return;
  }
  if (st.k === 'i') {
    const [x0, y0, x1, y1] = imageRect(st);
    const bm = bitmapOf(st);
    if (bm) ctx.drawImage(bm, x0, y0, x1 - x0, y1 - y0);
    else { ctx.fillStyle = 'rgba(150,160,170,0.25)'; ctx.fillRect(x0, y0, x1 - x0, y1 - y0); } // 読み込み中
    return;
  }
  if (st.k === 'f') {
    const path = fillPath(st);
    ctx.fillStyle = st.c;
    ctx.fill(path, 'evenodd');
    if (thicken) { ctx.strokeStyle = st.c; ctx.lineWidth = thicken; ctx.stroke(path); }
    return;
  }
  if (isOpacityStroke(st)) {
    let g = groupCache.get(st);
    if (!g) { g = buildGroups(st, toInput(st.p)); groupCache.set(st, g); }
    fillGroups(ctx, g, thicken);
    return;
  }
  const path = strokePath(st);
  ctx.fillStyle = st.c;
  ctx.fill(path);
  if (thicken) {
    ctx.strokeStyle = st.c;
    ctx.lineWidth = thicken;
    ctx.lineJoin = 'round';
    ctx.stroke(path);
  }
}

/** 描画中(未確定)の線を描く。points は [x,y,pr] の配列。
 *  文字ペンの線は フチ → under()(既にある文字の中身を描き直す) → 中身 の順 */
export function drawLiveStroke(ctx, st, points, last = false, under = null) {
  if (isOpacityStroke(st)) { fillGroups(ctx, buildGroups(st, points), 0); return; }
  const path = livePath(st, points, last);
  if (st.x && st.b > 0) { drawBorder(ctx, path, st.b); under?.(); }
  ctx.fillStyle = st.c;
  ctx.fill(path);
}

/** 文字ペンの描画中の線(フチあり)を、画面の上の重ねキャンバスに描く。
 *  ページの文字レイヤーは 塗り → フチ → 中身 の順なので、描いている線のフチは、既にある文字の中身より下・塗りより上。
 *  フチを別のキャンバスに描き、その上(フチのある所だけ = source-atop)に近くの文字の中身を描き直してから重ね、
 *  最後に描いている線の中身を描く。文字レイヤーの塗りは描き直さない(描き直すと、塗りより前に書いた文字を覆って
 *  描いている間だけ文字が消えて見えた)。near: 描いている線の近くにある文字の線(塗りは除く) */
let textCv = null;
export function drawLiveText(ctx, st, points, near) {
  const path = livePath(st, points, false);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const pad = st.w + st.b + 2;
  const [dx0, dy0, dx1, dy1] = deviceRect(ctx, [x0 - pad, y0 - pad, x1 + pad, y1 + pad]);
  const w = dx1 - dx0, h = dy1 - dy0;
  if (w > 0 && h > 0) {
    const m = ctx.getTransform();
    textCv = scratch(textCv, w, h);
    const g = textCv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    g.setTransform(m.a, m.b, m.c, m.d, m.e - dx0, m.f - dy0);
    drawBorder(g, path, st.b);
    g.globalCompositeOperation = 'source-atop';
    for (const q of near) drawStroke(g, q);
    g.globalCompositeOperation = 'source-over';
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(textCv, 0, 0, w, h, dx0, dy0, w, h);
    ctx.restore();
  }
  ctx.fillStyle = st.c;
  ctx.fill(path);
}

/** [minX, minY, maxX, maxY](太さ込み) */
export function bbox(st) {
  let b = bboxCache.get(st);
  if (!b) {
    const p = st.p;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i], y = p[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const pad = st.w * 0.6 + 1 + (st.b || 0) + (st.bl || 0) * 3; // ぼかしは半径の3倍まで広がる
    b = [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
    bboxCache.set(st, b);
  }
  return b;
}

export const bboxHit = (b, x0, y0, x1, y1) => !(b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1);

function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px, qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

/** 消しゴム円(x,y,r)が線に触れているか */
export function hitStroke(st, x, y, r) {
  const b = bbox(st);
  if (x + r < b[0] || x - r > b[2] || y + r < b[1] || y - r > b[3]) return false;
  if (st.k === 'f') return inFill(st, x, y) || fillEdgeNear(st, x, y, r);
  if (st.k === 'i') return true; // 外接矩形 = 画像の範囲
  if (st.k === 'r') return false; // 画像の段は線として拾わない(消しゴム・囲んで動かすで別扱い)
  if (st.k === 'd') return dotsHit(st, x, y, r, 1) >= 0;

  const p = st.p;
  if (p.length === 3) {
    const rr = r + radiusAt(st, p[2]);
    return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= rr * rr;
  }
  for (let i = 3; i < p.length; i += 3) {
    const rr = r + radiusAt(st, Math.max(p[i - 1], p[i + 2]));
    if (segDist2(x, y, p[i - 3], p[i - 2], p[i], p[i + 1]) <= rr * rr) return true;
  }
  return false;
}

/** 部分消し: 円に入った区間を取り除き、残りを別々の線として返す。
 *  触れていなければ null。点の間隔が粗いと削れ方が粗くなるので、
 *  触れた線だけ細かく補間してから判定する */
export function eraseSplit(st, x, y, r) {
  if (st.k === 'f' || st.k === 'i' || st.k === 'r') return null; // 塗りの部分消しは別扱い(消しゴムを離したときに削る)。画像は消さない
  if (!hitStroke(st, x, y, r)) return null;
  if (st.k === 'd') {
    // スプレー: 円に入った粒だけを消す(残りの粒の位置は変わらない)
    const p = st.p, R = st.w / 2, keep = [];
    for (let i = 0; i < p.length; i += 3) {
      const rr = r + p[i + 2] * R * 0.5;
      if ((p[i] - x) ** 2 + (p[i + 1] - y) ** 2 > rr * rr) keep.push(p[i], p[i + 1], p[i + 2]);
    }
    if (keep.length === p.length) return null;
    return keep.length ? [{ ...st, p: new Float32Array(keep) }] : [];
  }
  const p = st.p;
  const step = Math.max(0.75, Math.min(r * 0.35, st.w * 0.35));
  const pieces = [];
  let cur = [];
  const inside = (px, py, pr) => {
    const rr = r + radiusAt(st, pr) * 0.6;
    return (px - x) ** 2 + (py - y) ** 2 <= rr * rr;
  };
  const push = (px, py, pr) => {
    if (inside(px, py, pr)) {
      if (cur.length) { pieces.push(cur); cur = []; }
    } else {
      cur.push(px, py, pr);
    }
  };
  push(p[0], p[1], p[2]);
  for (let i = 3; i < p.length; i += 3) {
    const ax = p[i - 3], ay = p[i - 2], ap = p[i - 1];
    const bx = p[i], by = p[i + 1], bp = p[i + 2];
    const len = Math.hypot(bx - ax, by - ay);
    const n = Math.ceil(len / step);
    // 区間の端が両方とも円から十分遠ければ補間しない
    const far = segDist2(x, y, ax, ay, bx, by) > (r + st.w) ** 2;
    if (!far && n > 1) {
      for (let k = 1; k < n; k++) {
        const t = k / n;
        push(ax + (bx - ax) * t, ay + (by - ay) * t, ap + (bp - ap) * t);
      }
    }
    push(bx, by, bp);
  }
  if (cur.length) pieces.push(cur);
  // 1点だけ残った切れ端は点として残ると汚いので捨てる
  return pieces
    .filter((a) => a.length >= 6)
    .map((a) => ({ ...st, p: new Float32Array(a) }));
}

/** 部分消しで線 st を円(中心の並び circles・半径 r)で切ったとき、見た目が変わる範囲(page座標)。
 *  消えた所は円のまわり(線の太さぶん)。残った所の輪郭は、切れ目の前後の数点だけ形が変わる
 *  (輪郭は前後の点の向きで決まるので)。線の外接矩形まるごとより狭いので、描き直しが軽い */
export function splitBox(st, circles, r) {
  const p = st.p, n = p.length / 3, pad = st.w + 2, rr = (r + pad) ** 2, K = 3;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const addPt = (i) => {
    const x = p[i * 3], y = p[i * 3 + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  };
  for (const [cx, cy] of circles) {
    if (cx - r - pad < x0) x0 = cx - r - pad; if (cx + r + pad > x1) x1 = cx + r + pad;
    if (cy - r - pad < y0) y0 = cy - r - pad; if (cy + r + pad > y1) y1 = cy + r + pad;
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1);
    let near = false;
    for (const [cx, cy] of circles) {
      if (segDist2(cx, cy, p[a * 3], p[a * 3 + 1], p[i * 3], p[i * 3 + 1]) <= rr) { near = true; break; }
    }
    if (!near) continue;
    for (let j = Math.max(0, a - K); j <= Math.min(n - 1, i + K); j++) addPt(j);
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

/** 消しゴムのドラッグ1区間(前回位置→今回位置)を、半径の半分刻みで補間した円の列にする */
export function sweep(x0, y0, x1, y1, r) {
  const d = Math.hypot(x1 - x0, y1 - y0);
  const n = Math.max(1, Math.ceil(d / Math.max(1, r * 0.5)));
  const out = [];
  for (let k = 1; k <= n; k++) out.push([x0 + (x1 - x0) * (k / n), y0 + (y1 - y0) * (k / n)]);
  return out;
}

/* ---- 選択(投げ縄・四角)と変形 ---- */

/** 点(x,y)が多角形 poly([[x,y], …])の中か(偶奇規則) */
export function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 線の点のうち、多角形の中にある割合(0..1)。pb は多角形の外接矩形 [x0,y0,x1,y1] */
export function fractionInPoly(st, poly, pb) {
  if (st.k === 'r') return 0;
  const b = bbox(st);
  if (!bboxHit(b, pb[0], pb[1], pb[2], pb[3])) return 0;
  const p = st.p;
  const n = p.length / 3;
  // 長い線は間引いて調べる(最大400点)
  const step = Math.max(1, Math.floor(n / 400));
  let hit = 0, total = 0;
  for (let i = 0; i < n; i += step) {
    const x = p[i * 3], y = p[i * 3 + 1];
    total++;
    if (x >= pb[0] && x <= pb[2] && y >= pb[1] && y <= pb[3] && pointInPoly(x, y, poly)) hit++;
  }
  return total ? hit / total : 0;
}

/** 点(x,y)から r 以内にある線のうち、いちばん上(最後に描いた)もの */
export function topStrokeAt(strokes, x, y, r) {
  for (let i = strokes.length - 1; i >= 0; i--) if (hitStroke(strokes[i], x, y, r)) return strokes[i];
  return null;
}

/** 線の集まりの外接矩形(太さ込み) */
export function unionBox(strokes) {
  let b = null;
  for (const st of strokes) {
    const s = bbox(st);
    b = b ? [Math.min(b[0], s[0]), Math.min(b[1], s[1]), Math.max(b[2], s[2]), Math.max(b[3], s[3])] : s.slice();
  }
  return b;
}

/** 変形した新しい線を返す: (ax,ay) を中心に s 倍し、(dx,dy) ずらす。太さも s 倍 */
export function transformStroke(st, ax, ay, s, dx, dy) {
  const p = st.p, q = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    q[i] = ax + (p[i] - ax) * s + dx;
    q[i + 1] = ay + (p[i + 1] - ay) * s + dy;
    q[i + 2] = p[i + 2];
  }
  const out = { ...st, p: q };
  // スプレーの粒の大きさは w に対する割合で持っているので、w を変えれば粒も一緒に変わる
  if (s !== 1 && (!st.k || st.k === 'd')) out.w = Math.max(0.3, Math.round(st.w * s * 100) / 100);
  if (s !== 1 && st.b) out.b = Math.round(st.b * s * 100) / 100;
  if (s !== 1 && st.bl) out.bl = Math.round(st.bl * s * 100) / 100;
  return out;
}

/* ---- スプレー(粒) ----
   粒は描いたときに位置と大きさを決めて保存する(乱数を使うのは入力のときだけ)。
   手ブレ補正を入力時にかけているのと同じ考え方で、移動・拡大縮小・同期で模様が変わらず、
   部分消しは「円に入った粒を消す」だけになる */
const SPRAY_MAX = 30000; // 1本の線の粒の上限(描画とファイルが重くなりすぎないように)
const dotsCache = new WeakMap();
function dotsPath(st) {
  let path = dotsCache.get(st);
  if (!path) {
    path = new Path2D();
    const p = st.p, R = st.w / 2;
    for (let i = 0; i < p.length; i += 3) addCircle(path, p[i], p[i + 1], Math.max(0.3, p[i + 2] * R));
    dotsCache.set(st, path);
  }
  return path;
}
/** 描画中のスプレー: 粒の形(Path2D)を作り直さずに使わせる */
export function primeDots(st, path) { dotsCache.set(st, path); }
/** 円(x,y,r)に触れている粒の番号(無ければ -1)。k: 粒の大きさをどれだけ当たりに含めるか */
function dotsHit(st, x, y, r, k) {
  const p = st.p, R = st.w / 2;
  for (let i = 0; i < p.length; i += 3) {
    const rr = r + p[i + 2] * R * k;
    if ((p[i] - x) ** 2 + (p[i + 1] - y) ** 2 <= rr * rr) return i;
  }
  return -1;
}
/** スプレーの粒を出す係。add(x, y, 筆圧) を呼ぶたびに、前の位置からの区間に粒を足していく。
 *  pen: { w:直径, ds:粒の半径(page-px), dn:粒の量(1..10), pr:筆圧で量を変えるか } */
export function sprayer(pen, rng = Math.random) {
  const R = Math.max(1, pen.w / 2);
  const rd = Math.min(R, Math.max(0.5, pen.ds ?? 3));
  const cover = 0.035 * (pen.dn ?? 4);         // 1回なぞったときに粒で覆う割合の目安
  const area = Math.PI * (rd * 0.7) ** 2;      // 粒1つの平均の面積
  const dots = [];
  const path = new Path2D(); // 描画中の表示用(粒を出すたびに足す)
  let last = null, carry = 0;
  return {
    dots,
    path,
    add(x, y, p) {
      const amount = pen.pr ? Math.max(0.08, p) : 1;
      const len = last ? Math.hypot(x - last[0], y - last[1]) : R * 0.4; // 置いただけでも少し出す
      carry += (cover * amount * len * 2 * R) / area;
      let n = Math.floor(carry);
      carry -= n;
      n = Math.min(n, Math.max(0, SPRAY_MAX - dots.length / 3));
      for (let i = 0; i < n; i++) {
        const t = rng();
        const cx = last ? last[0] + (x - last[0]) * t : x, cy = last ? last[1] + (y - last[1]) * t : y;
        const ang = rng() * Math.PI * 2, d = R * Math.pow(rng(), 0.65); // 真ん中ほど少し密に
        const px = cx + Math.cos(ang) * d, py = cy + Math.sin(ang) * d, q = Math.min(1, (rd * (0.35 + 0.65 * rng())) / R);
        dots.push(px, py, q);
        addCircle(path, px, py, Math.max(0.3, q * R));
      }
      last = [x, y];
      return n;
    },
  };
}
/** 決まった並びの乱数(ペン設定の試し描きで、描き直しても粒が動かないように) */
export function seededRandom(seed) {
  let v = (seed >>> 0) || 1;
  return () => { v ^= v << 13; v ^= v >>> 17; v ^= v << 5; return (v >>> 0) / 4294967296; };
}
