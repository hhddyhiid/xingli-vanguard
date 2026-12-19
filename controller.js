// xingli-vanguard — battle.training Armor controller (Season 3 "Combined Arms", rules s3.0.1)
//
// v26 — DDMM over-the-horizon kite (2x missile carrier + 2x drone)
//   * Draft: missile, missile, drone, drone (12 pts).
//   * Drones are the eyes. With contacts in sight they re-pick an eye spot around themselves
//     every ~10 ticks (25-point ring scan, 5 candidates per tick to stay inside the CPU budget):
//     keep the squad's focus target in real line of sight (exact height/forest/fog LOS), stay
//     inside the 36-tile sensor, keep out of anti-air reach (scout 18, APC 14, secondary MG 8),
//     and once an enemy missile has been seen, break the enemy's 2.5 s lock window by ducking
//     out of their sensor reach. With no contacts they scout the last seen spot / centre, and
//     do not outrun the missile carriers.
//   * Missile carriers lock whatever the squad sees (data link): in-range target first, sticky,
//     one salvo per target that is not already covered by an in-flight missile — one-hit targets
//     (drone / scout) never get a double launch, two-hit targets (missile / APC / artillery /
//     engineer) get volleyed.
//   * Missile carriers kite: firing band ~29..39 tiles, back off from anything that can actually
//     shoot back (MBT 30, scout 18, APC 14, engineer 8, enemy missile 24), dodge incoming
//     artillery, fan around rock pockets when a straight escape is blocked, one carrier anchors
//     our near flank objective for points while the other supports the drones; if blind with no
//     eyes left it contests the nearest enemy-held objective. Empty magazines walk home to
//     resupply (1 round / 2 s parked cold at spawn).
//
// Local (2026-12-19): local-test --rules s3 --seeds 20 -> 157-3 (98.1%); vs v25-final4
// (2 MBT + 2 scout) on s3.0.1 seeds: 39-1 (20 seeds / 40 games), 45-3 (24 seeds / 48 games).
const FP = 65536;
const FULL = 4096;
const TAU = Math.PI * 2;

let R = null, M = null, SD = 0, W = 0, H = 0;
let HGT = null, TER = null, PASS = null, FOG = null;
let OBJ = null, cIdx = -1;
let HOME = null, FOE = null;                 // {tx,ty,xf,yf} own / enemy spawn centre
let nearFlank = -1, farFlank = -1;
let fields = null;                            // { home, obj: [] }
let perUnit = null, rolesDone = false;
let mem = null;                               // enemy id -> {id,kind,x,y,vx,vy,tick,hpFrac}
let inFlight = null;                          // our launched rounds [{tid,by,fire,eta,dmg}]
let lastSeenKind = null;                      // kind -> tick last seen
let lastContactTick = -1e6, lastContactPos = null;
let prevFocus = -1;
let revealedUntil = 0;                        // last tick our squad was muzzle-revealed
let TICK = 0;
let smokeList = [];

const VAL = { drone: 100, scout: 85, missile: 80, artillery: 65, apc: 50, engineer: 45, mbt: 55 };
const AA_RANGE = { scout: 18, apc: 14, artillery: 8, engineer: 8, missile: 40 };  // anti-drone reach (missile homing kills in 1)
const GUN_RANGE = { mbt: 30, scout: 18, apc: 14, engineer: 8 };

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function angTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / TAU * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(fp) { return Math.floor(fp / FP); }
function passAt(tx, ty) { return tx >= 0 && ty >= 0 && tx < W && ty < H && PASS[ty * W + tx] === 1; }
function hAt(tx, ty) { tx = tx < 0 ? 0 : tx >= W ? W - 1 : tx; ty = ty < 0 ? 0 : ty >= H ? H - 1 : ty; return HGT[ty * W + tx]; }
function distF(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay) / FP; }

function buildGrid() {
  PASS = new Uint8Array(W * H);
  FOG = new Uint8Array(W * H);
  HGT = M.heights; TER = M.terrain;
  for (let i = 0; i < W * H; i++) {
    PASS[i] = (R.terrainSpeed[TER[i]] ?? 0) > 0 ? 1 : 0;
    FOG[i] = (M.fog && M.fog[i] === 1) ? 1 : 0;
  }
}

// effective drone sensor reach (tiles) towards a point: forest tiles on the line cut it
function effVisionRange(ox, oy, tx, ty) {
  let r = R.units.drone.sensorRange / FP;
  const fF = (R.forestSensorFactor || 55706) / FP;
  const dx = tx - ox, dy = ty - oy;
  const d = Math.hypot(dx, dy);
  const n = Math.max(1, Math.ceil(d / 0.4));
  let last = -1, cnt = 0;
  for (let i = 1; i < n; i++) {
    const f = i / n;
    const px = ox + dx * f, py = oy + dy * f;
    const txI = Math.max(0, Math.min(W - 1, px | 0)), tyI = Math.max(0, Math.min(H - 1, py | 0));
    const tile = tyI * W + txI;
    if (tile !== last) { last = tile; if (TER[tile] === 1) cnt++; }
  }
  const tt = Math.max(0, Math.min(H - 1, ty | 0)) * W + Math.max(0, Math.min(W - 1, tx | 0));
  if (TER[tt] === 1) cnt++;
  if (cnt) r *= Math.pow(fF, cnt);
  return r;
}

// incremental drone eye-spot scan: 25 candidates around the drone (current tile + 3 rings x 8),
// evaluated 5 per tick so one tick stays far inside the CPU budget
const SCAN_N = 25, SCAN_K = 5;
function droneCandPos(idx, bx, by, stIdx) {
  if (idx === 0) return [bx, by];
  const k = (idx - 1) % 8, ring = ((idx - 1) / 8) | 0;
  const r = ring === 0 ? 2.5 : ring === 1 ? 5.5 : 9;
  const a = (k + stIdx * 0.5) / 8 * TAU;
  return [bx + Math.cos(a) * r, by + Math.sin(a) * r];
}
function droneCandScore(cx, cy, bx, by, vt, cont, st, enemyMissiles) {
  if (cx < 1 || cy < 1 || cx > W - 1 || cy > H - 1) return -1e9;
  const SENS = R.units.drone.sensorRange / FP;
  const eye = R.units.drone.eyeHeight;
  const vtX = vt.x / FP, vtY = vt.y / FP;
  const dRaw = Math.hypot(cx - vtX, cy - vtY);
  let s = 0;
  let sees = false;
  if (dRaw <= SENS) sees = losClear(cx, cy, eye, vtX, vtY, R.units[vt.kind].eyeHeight >> 1, SENS) && !smokeBlocks(cx, cy, vtX, vtY);
  if (sees) {
    s += 12;
    if (dRaw > 33) s -= (dRaw - 33) * 0.7;
    else if (dRaw < 24) s -= (24 - dRaw) * 0.4;
    else s += 2;
  } else s -= 9;
  for (let i = 0; i < cont.length; i++) {
    const c = cont[i];
    const ar = AA_RANGE[c.kind];
    if (ar !== undefined) {
      const dd = Math.hypot(cx - c.x / FP, cy - c.y / FP);
      const reach = ar + 4;
      if (dd < reach) s -= (reach - dd) * 1.6;
    }
  }
  const duck = st.duck > 0;
  // always prefer a spot the enemy cannot see us from (asymmetric vision), stronger while ducking
  let exposed = 0;
  for (let i = 0; i < cont.length; i++) {
    const c = cont[i];
    if (canSeeUnit(c.kind, c.x / FP, c.y / FP, 'drone', cx, cy) && !smokeBlocks(c.x / FP, c.y / FP, cx, cy)) exposed++;
  }
  s -= exposed * (duck ? 9.0 : 1.5);
  return s - Math.hypot(cx - bx, cy - by) * 0.12;
}

// fan around a desired heading to find a direction whose next ~4 tiles are passable (escapes rock pockets)
function clearFan(u, ang) {
  for (let k = 0; k < 18; k++) {
    const da = k === 0 ? 0 : (k & 1 ? 1 : -1) * Math.ceil(k / 2) * 140;
    const a = (ang + da) & (FULL - 1);
    const ra = a / FULL * TAU;
    const tx = u.x + Math.cos(ra) * 4 * FP, ty = u.y + Math.sin(ra) * 4 * FP;
    const ttx = clamp(tileOf(tx), 0, W - 1), tty = clamp(tileOf(ty), 0, H - 1);
    if (passAt(ttx, tty) && corridorClear(u.x, u.y, tx, ty)) return a;
  }
  return ang;
}

// ---- line of sight (float tiles, mirrors lineOfSightUrban) ----
// oh = observer eye height above its tile; th = target height above its tile
function losClear(ox, oy, oh, tx, ty, th, range) {
  const dx = tx - ox, dy = ty - oy;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist > range) return false;
  const fF = (R.forestSensorFactor || 55706) / FP;
  const gF = (R.fogSensorFactor || 32768) / FP;
  let eff = range;
  const otx = ox | 0, oty = oy | 0, ttx = tx | 0, tty = ty | 0;
  if (otx < 0 || oty < 0 || otx >= W || oty >= H || ttx < 0 || tty < 0 || ttx >= W || tty >= H) return false;
  let fogged = FOG[oty * W + otx] === 1;
  if (fogged) { eff *= gF; if (dist > eff) return false; }
  const h0 = HGT[oty * W + otx] + oh, h1 = HGT[tty * W + ttx] + th;
  const targetTile = tty * W + ttx;
  const lineH = (t) => h0 + (h1 - h0) * t;
  const above = (tile, t) => tile >= 0 && (TER[tile] === 6 || HGT[tile] > lineH(t));
  if (dist < 1e-6) return true;
  let ix = otx, iy = oty;
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const tdx = sx === 0 ? 1e18 : 1 / Math.abs(dx);
  const tdy = sy === 0 ? 1e18 : 1 / Math.abs(dy);
  let tMaxX = sx === 0 ? 1e18 : ((sx > 0 ? ix + 1 : ix) - ox) / dx;
  let tMaxY = sy === 0 ? 1e18 : ((sy > 0 ? iy + 1 : iy) - oy) / dy;
  const limit = Math.abs(ttx - otx) + Math.abs(tty - oty) + 2;
  for (let n = 0; n < limit && (ix !== ttx || iy !== tty); n++) {
    let tIn, tOut;
    if (Math.abs(tMaxX - tMaxY) < 1e-12) {
      tIn = tMaxX;
      if (tIn > 1) break;
      // corner rule
      const ax = (iy + sy) * W + (ix + sx), bx = iy * W + (ix + sx);
      const a2 = (ix + sx >= 0 && ix + sx < W && iy + sy >= 0 && iy + sy < H) ? ax : -1;
      const b2 = (ix + sx >= 0 && ix + sx < W) ? bx : -1;
      if (a2 >= 0 && b2 >= 0 && a2 !== targetTile && b2 !== targetTile && above(a2, tIn) && above(b2, tIn)) return false;
      ix += sx; iy += sy;
      tMaxX = tdx === 1e18 ? 1e18 : ((sx > 0 ? ix + 1 : ix) - ox) / dx;
      tMaxY = tdy === 1e18 ? 1e18 : ((sy > 0 ? iy + 1 : iy) - oy) / dy;
      tOut = Math.min(1, tMaxX, tMaxY);
    } else if (tMaxX < tMaxY) {
      tIn = tMaxX; if (tIn > 1) break;
      ix += sx; tMaxX = ((sx > 0 ? ix + 1 : ix) - ox) / dx; tOut = Math.min(1, tMaxX, tMaxY);
    } else {
      tIn = tMaxY; if (tIn > 1) break;
      iy += sy; tMaxY = ((sy > 0 ? iy + 1 : iy) - oy) / dy; tOut = Math.min(1, tMaxX, tMaxY);
    }
    if (ix < 0 || iy < 0 || ix >= W || iy >= H) return false;
    const tile = iy * W + ix;
    if (tile === targetTile) continue;
    // exact crossing over this tile: test both ends (min line height on the tile)
    const tA = ix === ttx && iy === tty ? tIn : tIn;
    if (above(tile, tA) || above(tile, tOut)) return false;
    if (TER[tile] === 1) { eff *= fF; if (dist > eff) return false; }
    if (!fogged && FOG[tile] === 1) { fogged = true; eff *= gF; if (dist > eff) return false; }
  }
  if (TER[targetTile] === 1) { eff *= fF; if (dist > eff) return false; }
  if (!fogged && FOG[targetTile] === 1) { eff *= gF; if (dist > eff) return false; }
  return true;
}

function smokeBlocks(ax, ay, bx, by) {
  for (let i = 0; i < smokeList.length; i++) {
    const s = smokeList[i];
    const sx = s.x / FP, sy = s.y / FP, r = s.radius / FP;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 > 0 ? ((sx - ax) * dx + (sy - ay) * dy) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - sx, py = ay + dy * t - sy;
    if (px * px + py * py <= r * r) return true;
  }
  return false;
}

// can observer `oKind` at (ox,oy) see a unit of `tKind` at (tx,ty) with sensor multiplier mult
function canSeeUnit(oKind, ox, oy, tKind, tx, ty, mult) {
  const so = R.units[oKind], se = R.units[tKind];
  const range = so.sensorRange / FP * (mult || 1);
  return losClear(ox, oy, so.eyeHeight, tx, ty, se.eyeHeight >> 1, range);
}

// ---- flow field (ground pathing) ----
function flowField(seedTiles) {
  const n = W * H;
  const dist = new Float32Array(n); dist.fill(1e9);
  const speed = R.terrainSpeed;
  const hc = [], ht = [];
  const push = (c, t) => {
    hc.push(c); ht.push(t);
    let i = hc.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hc[p] <= hc[i]) break;
      const cc = hc[p], tt = ht[p];
      hc[p] = hc[i]; ht[p] = ht[i]; hc[i] = cc; ht[i] = tt;
      i = p;
    }
  };
  const pop = () => {
    const topT = ht[0];
    const lc = hc.pop(), lt = ht.pop();
    if (hc.length) {
      hc[0] = lc; ht[0] = lt;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let s = i;
        if (l < hc.length && hc[l] < hc[s]) s = l;
        if (r < hc.length && hc[r] < hc[s]) s = r;
        if (s === i) break;
        const cc = hc[s], tt = ht[s];
        hc[s] = hc[i]; ht[s] = ht[i]; hc[i] = cc; ht[i] = tt;
        i = s;
      }
    }
    return topT;
  };
  for (const s of seedTiles) {
    let sx = s[0], sy = s[1];
    if (!passAt(sx, sy)) {
      let done = false;
      for (let r = 1; r <= 6 && !done; r++) {
        for (let dy = -r; dy <= r && !done; dy++) for (let dx = -r; dx <= r && !done; dx++) {
          if (passAt(sx + dx, sy + dy)) { sx += dx; sy += dy; done = true; }
        }
      }
      if (!done) continue;
    }
    const t = sy * W + sx;
    dist[t] = 0; push(0, t);
  }
  const seen = new Uint8Array(n);
  while (hc.length) {
    const d = hc[0];
    const t = pop();
    if (seen[t]) continue;
    seen[t] = 1;
    const x = t % W, y = (t - x) / W;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (!passAt(nx, ny)) continue;
      if (dx && dy && (!passAt(x + dx, y) || !passAt(x, y + dy))) continue;
      const sp = (speed[TER[ny * W + nx]] || 0) / FP;
      if (sp <= 0) continue;
      const step = (dx && dy ? 1.4142 : 1) / sp;
      const nt = ny * W + nx;
      const nd = d + step;
      if (nd < dist[nt] - 1e-6) { dist[nt] = nd; push(nd, nt); }
    }
  }
  return dist;
}

function corridorClear(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const d = Math.hypot(dx, dy) / FP;
  const n = Math.max(2, Math.ceil(d / 0.5));
  for (let i = 1; i <= n; i++) {
    const f = i / n;
    const sx = ax + dx * f, sy = ay + dy * f;
    if (!passAt(tileOf(sx), tileOf(sy))) return false;
    const nxv = -dy / (d * FP || 1), nyv = dx / (d * FP || 1);
    if (i < n) {
      if (!passAt(tileOf(sx + nxv * FP * 0.45), tileOf(sy + nyv * FP * 0.45))) return false;
      if (!passAt(tileOf(sx - nxv * FP * 0.45), tileOf(sy - nyv * FP * 0.45))) return false;
    }
  }
  return true;
}

function descend(u, field) {
  let tx = clamp(tileOf(u.x), 0, W - 1), ty = clamp(tileOf(u.y), 0, H - 1);
  const pts = [];
  for (let step = 0; step < 4; step++) {
    const cur = field[ty * W + tx];
    let best = cur, bx = 0, by = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = tx + dx, ny = ty + dy;
      if (!passAt(nx, ny)) continue;
      if (dx && dy && (!passAt(tx + dx, ty) || !passAt(tx, ty + dy))) continue;
      const d = field[ny * W + nx];
      if (d < best - 0.01) { best = d; bx = dx; by = dy; }
    }
    if (!bx && !by) break;
    tx += bx; ty += by;
    pts.push([tx * FP + FP / 2, ty * FP + FP / 2]);
  }
  if (!pts.length) return null;
  let aim = pts[0];
  for (let i = pts.length - 1; i > 0; i--) {
    if (corridorClear(u.x, u.y, pts[i][0], pts[i][1])) { aim = pts[i]; break; }
  }
  return { angle: angTo(u.x, u.y, aim[0], aim[1]) };
}

// pick a post tile inside an objective: the inner edge closest to the map centre (so the post is
// still inside our 40-tile reach of the centre fight), high ground and forest cover preferred
function choosePost(ob, seedSide) {
  const cx = ob.x / FP, cy = ob.y / FP;
  const maxR = Math.max(1.2, ob.radius / FP - 0.6);
  const sx = W / 2, sy = H / 2;
  let ux = sx - cx, uy = sy - cy; const ul = Math.hypot(ux, uy) || 1; ux /= ul; uy /= ul;
  let best = null, bestS = -1e9;
  const x0 = Math.max(0, Math.floor(cx - maxR)), x1 = Math.min(W - 1, Math.ceil(cx + maxR));
  const y0 = Math.max(0, Math.floor(cy - maxR)), y1 = Math.min(H - 1, Math.ceil(cy + maxR));
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
    if (!passAt(tx, ty)) continue;
    const dx = tx + 0.5 - cx, dy = ty + 0.5 - cy;
    const dd = Math.hypot(dx, dy);
    if (dd > maxR) continue;
    const side = (dx * ux + dy * uy) / (dd || 1);
    let s = side * 2.2 + (HGT[ty * W + tx] - hAt(Math.floor(cx), Math.floor(cy))) * 0.06;
    if (TER[ty * W + tx] === 1) s += 0.8;          // forest hides from sensors
    s -= dd * 0.02;
    if (s > bestS) { bestS = s; best = { tx, ty, x: tx * FP + FP / 2, y: ty * FP + FP / 2, xf: tx + 0.5, yf: ty + 0.5 }; }
  }
  if (!best) {
    let bx = Math.floor(cx), by = Math.floor(cy);
    if (!passAt(bx, by)) { for (let r = 1; r <= 6 && !passAt(bx, by); r++) { for (let dy = -r; dy <= r && !passAt(bx, by); dy++) for (let dx = -r; dx <= r && !passAt(bx, by); dx++) if (passAt(bx + dx, by + dy)) { bx += dx; by += dy; } } }
    best = { tx: bx, ty: by, x: bx * FP + FP / 2, y: by * FP + FP / 2, xf: bx + 0.5, yf: by + 0.5 };
  }
  return best;
}

function assignRoles(units, tick) {
  perUnit = {};
  const drones = [], missiles = [];
  for (const u of units) {
    if (u.kind === 'drone') drones.push(u);
    else if (u.kind === 'missile') missiles.push(u);
  }
  drones.sort((a, b) => a.id - b.id);
  missiles.sort((a, b) => a.id - b.id);
  for (let i = 0; i < drones.length; i++) perUnit[drones[i].id] = { role: 'drone', idx: i, orbit: i === 0 ? 1 : -1 };
  for (let i = 0; i < missiles.length; i++) perUnit[missiles[i].id] = { role: i === 0 ? 'anchor' : 'fighter', idx: i };
  for (const u of units) if (!perUnit[u.id]) perUnit[u.id] = { role: 'other', idx: 0 };
}

// ---------- target scoring ----------
function estHpHiOf(c) {
  const hpMax = R.units[c.kind].hp;
  if (c.kind === 'drone') return hpMax;
  const hpFrac = c.hpFrac === undefined ? 65536 : c.hpFrac;
  const k = Math.floor(hpFrac / 8192);
  return Math.min(hpMax, (k + 0.5) / 8 * hpMax);
}
function dmgMinFor(kind) {
  if (kind === 'drone') return 140;
  return Math.max(1, R.units.missile.gun.damage - (R.units[kind].armor ? R.units[kind].armor[0] : 0));
}
function hitsNeeded(c) {
  if (c.kind === 'drone') return 1;
  return Math.max(1, Math.ceil(estHpHiOf(c) / dmgMinFor(c.kind)));
}
function targetPrio(c, u, myAlive) {
  const hits = hitsNeeded(c);
  let s = VAL[c.kind] / hits;
  if (u) {
    const d = Math.hypot(c.x - u.x, c.y - u.y) / FP;
    // prefer what this carrier can actually shoot
    if (d <= R.units.missile.gun.maxRange / FP) s *= 1.25; else s *= 0.55;
    if (d < R.units.missile.gun.minRange) s *= 0.4;
  }
  // threat weighting
  if (c.kind === 'mbt') {
    for (const a of myAlive) if (a.kind !== 'drone' && Math.hypot(c.x - a.x, c.y - a.y) / FP <= 30) { s *= 1.5; break; }
  } else if (c.kind === 'scout') {
    for (const a of myAlive) if (a.kind === 'drone' && Math.hypot(c.x - a.x, c.y - a.y) / FP <= 22) { s *= 1.5; break; }
  } else if (c.kind === 'missile') {
    s *= 1.15;
  }
  return s;
}
function inFlightDmg(id, exceptUnit) {
  let s = 0;
  for (const e of inFlight) if (e.tid === id && e.by !== exceptUnit) s += e.dmg;
  return s;
}

// ---------- movement helpers ----------
function steerTo(u, spec, order, ang, throttleFrac) {
  const d = angDiff(u.heading, ang);
  order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
  let thr = throttleFrac;
  if (Math.abs(d) > 1400) thr = Math.min(thr, 0.15);
  else if (Math.abs(d) > 620) thr = Math.min(thr, 0.5);
  order.throttle = clamp(Math.round(thr * FP), -FP, FP);
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["missile", "missile", "drone", "drone"];
    if (!pick.every(k => d.roster.includes(k))) return undefined;
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SD = h.side; W = M.width; H = M.height;
    perUnit = {}; rolesDone = false; mem = {}; inFlight = []; lastSeenKind = {};
    revealedUntil = 0; TICK = 0; smokeList = []; lastContactTick = -1e6; lastContactPos = null; prevFocus = -1;
    buildGrid();
    OBJ = (h.objectives || []).map(o => ({ x: o.x, y: o.y, radius: o.radius, weight: o.weight, xf: o.x / FP, yf: o.y / FP, rf: o.radius / FP }));
    let best = 1e18; cIdx = -1;
    const mcx = (W * FP) / 2, mcy = (H * FP) / 2;
    for (let i = 0; i < OBJ.length; i++) {
      const d = Math.hypot(OBJ[i].x - mcx, OBJ[i].y - mcy);
      if (d < best) { best = d; cIdx = i; }
    }
    const sp = M.spawns[SD], ep = M.spawns[1 - SD];
    HOME = { tx: sp[0], ty: sp[1], xf: sp[0] + 0.5, yf: sp[1] + 0.5 };
    FOE = { tx: ep[0], ty: ep[1], xf: ep[0] + 0.5, yf: ep[1] + 0.5 };
    nearFlank = -1; farFlank = -1;
    let nearD = 1e18, farD = -1;
    for (let i = 0; i < OBJ.length; i++) {
      if (i === cIdx) continue;
      const d = Math.hypot(OBJ[i].xf - HOME.xf, OBJ[i].yf - HOME.yf);
      if (d < nearD) { nearD = d; nearFlank = i; }
      if (d > farD) { farD = d; farFlank = i; }
    }
    fields = { home: flowField([[HOME.tx, HOME.ty]]), obj: [] };
    for (const o of OBJ) fields.obj.push(flowField([[tileOf(o.x), tileOf(o.y)]]));
    // posts
    for (let i = 0; i < OBJ.length; i++) {
      OBJ[i].post = choosePost(OBJ[i], i);
    }
    if (nearFlank >= 0) OBJ[nearFlank].postField = flowField([[OBJ[nearFlank].post.tx, OBJ[nearFlank].post.ty]]);
  },

  tick(o) {
    TICK = o.tick;
    const out = [];
    const canMove = o.canMove !== false;
    const cont = o.contacts || [];
    smokeList = o.smokes || [];
    const myAlive = [];
    for (const u of o.units) if (u.alive) myAlive.push(u);
    if (!rolesDone && myAlive.length) { assignRoles(o.units, o.tick); rolesDone = true; }

    // memory of contacts
    const cById = {};
    if (cont.length) { lastContactTick = o.tick; lastContactPos = { x: cont[0].x, y: cont[0].y }; }
    for (const c of cont) {
      cById[c.id] = c;
      const m = mem[c.id] || (mem[c.id] = { id: c.id, kind: c.kind, x: c.x, y: c.y, tick: o.tick });
      if (m.tick > 0 && o.tick > m.tick) {
        const dt = o.tick - m.tick;
        m.vx = (c.x - m.x) / dt; m.vy = (c.y - m.y) / dt;
      }
      m.kind = c.kind; m.x = c.x; m.y = c.y; m.tick = o.tick; m.hpFrac = c.hpFrac;
      lastSeenKind[c.kind] = o.tick;
    }
    // prune in-flight missiles once their flight must have ended
    if (inFlight.length) inFlight = inFlight.filter(e => e.eta + 20 > o.tick);

    // squad-level focus choice (shared)
    let focusId = -1, focusBest = -1e9;
    for (const c of cont) {
      let sc = 0;
      for (const u of myAlive) if (u.kind === 'missile') sc += targetPrio(c, u, myAlive);
      if (sc > focusBest) { focusBest = sc; focusId = c.id; }
    }

    // ======================= DRONES =======================
    for (const u of o.units) {
      if (!u.alive) continue;
      if (u.kind !== 'drone') continue;
      const spec = R.units.drone;
      const st = perUnit[u.id] || (perUnit[u.id] = { role: 'drone', idx: 0, orbit: 1 });
      const order = { id: u.id };
      const ux = u.x / FP, uy = u.y / FP;
      // enemies that can shoot this drone (visible contacts)
      let avoidX = 0, avoidY = 0, exposed = false, nearestObs = null, nearestObsD = 1e18;
      for (const c of cont) {
        const d = Math.hypot(c.x - u.x, c.y - u.y) / FP;
        const cKind = c.kind;
        // anti-air reach
        const ar = AA_RANGE[cKind];
        if (ar !== undefined && d < ar + 4) {
          const w = Math.sqrt((ar + 4 - d) / (ar + 4)) * 2.6 + 0.35;
          avoidX += (ux - c.x / FP) / (d || 1) * w;
          avoidY += (uy - c.y / FP) / (d || 1) * w;
        }
        // is this unit seeing us?
        const mult = (c.revealedUntil && c.revealedUntil > o.tick) ? 1.5 : 1;
        if (d <= R.units[cKind].sensorRange / FP * mult + 0.2) {
          if (canSeeUnit(cKind, c.x / FP, c.y / FP, 'drone', ux, uy) && !smokeBlocks(c.x / FP, c.y / FP, ux, uy)) {
            exposed = true;
            if (d < nearestObsD) { nearestObsD = d; nearestObs = c; }
          }
        }
      }
      if (exposed) st.exposure = (st.exposure || 0) + 1; else st.exposure = 0;

      let wantAng = null, thr = 1;
      if (cont.length === 0) {
        // scout: last-known enemy pos, else patrol (drone 0 -> centre objective, drone 1 -> enemy-side flank)
        let gx, gy;
        let freshest = -1, fm = null;
        for (const id in mem) { const m = mem[id]; if (m.tick > freshest) { freshest = m.tick; fm = m; } }
        if (fm && o.tick - fm.tick < 400) { gx = fm.x / FP; gy = fm.y / FP; }
        else if (st.idx === 0) {
          const co = OBJ[cIdx];
          gx = co.xf; gy = co.yf;
        } else {
          let enFlank = -1, enD = 1e18;
          for (let i = 0; i < OBJ.length; i++) {
            if (i === cIdx) continue;
            const dd = Math.hypot(OBJ[i].xf - FOE.xf, OBJ[i].yf - FOE.yf);
            if (dd < enD) { enD = dd; enFlank = i; }
          }
          if (enFlank >= 0) { gx = OBJ[enFlank].post.xf; gy = OBJ[enFlank].post.yf; }
          else { gx = FOE.xf; gy = FOE.yf; }
        }
        const dg = Math.hypot(gx - ux, gy - uy);
        if (dg > 3) {
          // do not outrun the missile support: wait for the nearest carrier to close up
          let nearM = null, nearMD = 1e9;
          for (const a of myAlive) if (a.kind === 'missile') {
            const dd = Math.hypot(a.x - u.x, a.y - u.y) / FP;
            if (dd < nearMD) { nearMD = dd; nearM = a; }
          }
          if (nearM && nearMD > 16) { gx = nearM.x / FP; gy = nearM.y / FP; }
          wantAng = angTo(u.x, u.y, gx * FP, gy * FP);
        }
        else wantAng = angTo(u.x, u.y, u.x + (uy - gy) * FP * st.orbit, u.y + (gx - ux) * FP * st.orbit);
      } else {
        // vision target: the squad's focus target (what the missiles are locking)
        let vt = null;
        for (const c of cont) if (c.id === focusId) vt = c;
        if (!vt) {
          let vb = -1e9;
          for (const c of cont) {
            let s = VAL[c.kind];
            if (c.kind === 'drone') s *= 1.5;
            const dd = Math.hypot(c.x - u.x, c.y - u.y) / FP;
            s -= dd * 0.3;
            if (s > vb) { vb = s; vt = c; }
          }
        }
        // exposure: only a live enemy missile carrier can turn "seen" into a kill
        const enemyMissilesAlive = lastSeenKind['missile'] !== undefined && o.tick - lastSeenKind['missile'] < 500;
        st.enemyMissiles = enemyMissilesAlive;
        if (enemyMissilesAlive && st.exposure > 38 && nearestObs) st.duck = 14;
        if (st.duck > 0) st.duck--;
        // re-pick an eye spot around us every few ticks: must see the target, stay out of AA reach,
        // pull it out of enemy sensor reach while ducking
        if (!st.scan && o.tick >= (st.nextPick || 0)) {
          st.scan = { i: 0, bx: ux, by: uy, bestS: -1e9, bestX: ux, bestY: uy };
          st.nextPick = o.tick + 10;
        }
        if (st.scan) {
          const sc = st.scan;
          for (let n = 0; n < SCAN_K && sc.i < SCAN_N; n++, sc.i++) {
            const cp = droneCandPos(sc.i, sc.bx, sc.by, st.idx);
            const cs = droneCandScore(cp[0], cp[1], sc.bx, sc.by, vt, cont, st, enemyMissilesAlive);
            if (cs > sc.bestS) { sc.bestS = cs; sc.bestX = cp[0]; sc.bestY = cp[1]; }
          }
          if (sc.i >= SCAN_N) { st.spot = { x: sc.bestX, y: sc.bestY }; st.scan = null; }
        }
        if (st.spot) {
          const sdx = st.spot.x - ux, sdy = st.spot.y - uy;
          const sd = Math.hypot(sdx, sdy);
          if (sd > 0.7) wantAng = Math.round(Math.atan2(sdy, sdx) / TAU * FULL) & (FULL - 1);
        }
      }
      if (wantAng !== null && canMove) {
        steerTo(u, spec, order, wantAng, thr);
      } else if (canMove) {
        order.throttle = 0;
      }
      // stuck escape (drones fly freely; only other drones block them)
      if (u.blocked) st.block = (st.block || 0) + 1; else st.block = 0;
      if (st.block >= 3 && canMove) {
        st.block = 0; st.unstick = 10; st.unstickDir = -(st.unstickDir || 1);
      }
      if (st.unstick > 0) {
        st.unstick--;
        order.steer = st.unstickDir * Math.round(FP * 0.85);
        order.throttle = -Math.round(FP * 0.7);
      }
      out.push(order);
    }

    // ======================= MISSILES =======================
    for (const u of o.units) {
      if (!u.alive) continue;
      if (u.kind !== 'missile') continue;
      const spec = R.units.missile, gun = spec.gun;
      const st = perUnit[u.id] || (perUnit[u.id] = { role: 'fighter', idx: 1 });
      const order = { id: u.id };
      const ux = u.x / FP, uy = u.y / FP;
      const maxRange = gun.maxRange / FP, minRange = gun.minRange / FP;

      // ---- target choice: prefer what this carrier can actually shoot now; sticky ----
      let cur = (st.targetId !== undefined && cById[st.targetId]) ? cById[st.targetId] : null;
      if (cur && inFlightDmg(cur.id, u.id) >= estHpHiOf(cur)) cur = null; // already doomed by teammate
      const maxR = maxRange * 0.998;
      let inBest = null, inBestS = -1e9, anyBest = null, anyBestS = -1e9;
      for (const c of cont) {
        if (inFlightDmg(c.id, u.id) >= estHpHiOf(c) && (c.kind === 'drone' || hitsNeeded(c) <= 1)) continue;
        const cd = Math.hypot(c.x - u.x, c.y - u.y) / FP;
        const s = targetPrio(c, u, myAlive) * (c.id === focusId ? 1.15 : 1);
        if (s > anyBestS) { anyBestS = s; anyBest = c; }
        if (cd <= maxR && cd >= minRange && s > inBestS) { inBestS = s; inBest = c; }
      }
      let tgt = null;
      if (inBest) {
        let keepCur = false;
        if (cur) {
          const cd0 = Math.hypot(cur.x - u.x, cur.y - u.y) / FP;
          if (cd0 <= maxR && cd0 >= minRange) {
            const curS = targetPrio(cur, u, myAlive) * (cur.id === focusId ? 1.15 : 1);
            keepCur = curS >= inBestS * 0.72;
          }
        }
        tgt = keepCur ? cur : inBest;
      } else if (cur) tgt = cur;
      else tgt = anyBest;
      st.targetId = tgt ? tgt.id : undefined;
      if (tgt) order.target = tgt.id;

      const dT = tgt ? Math.hypot(tgt.x - u.x, tgt.y - u.y) / FP : 999;
      const inRange = !!tgt && dT <= maxRange * 0.998 && dT >= minRange;

      // ---- fire ----
      if (tgt && u.reload === 0 && u.ammo > 0 && u.lockTicks >= gun.lockTicks && inRange) {
        const est = estHpHiOf(tgt);
        if (inFlightDmg(tgt.id, u.id) < est) {
          order.fire = true;
          const eta = o.tick + Math.ceil(dT / (gun.shellSpeed / FP) * 1.3) + 6;
          inFlight.push({ tid: tgt.id, by: u.id, fire: o.tick, eta, dmg: dmgMinFor(tgt.kind) });
          revealedUntil = Math.max(revealedUntil, o.tick + (R.muzzleReveal ? R.muzzleReveal.ticks : 40));
        }
      }

      // ---------- movement ----------
      // resupply state
      const homeD = Math.hypot(HOME.xf - ux, HOME.yf - uy);
      if (u.ammo === 0) { if (!st.resupply) st.resupplySince = o.tick; st.resupply = true; }
      if (st.resupply && u.ammo >= 6) st.resupply = false;
      if (st.resupply && u.ammo >= 3 && o.tick > (st.resupplySince || 0) + 220) st.resupply = false;

      // threat escape vector (things that can actually shoot us)
      let escX = 0, escY = 0, danger = 0;
      for (const c of cont) {
        const d = Math.hypot(c.x - u.x, c.y - u.y) / FP;
        let reach = 0;
        if (c.kind === 'missile') reach = 24;            // their 18-tile sensor sees & locks us inside it
        else if (GUN_RANGE[c.kind] !== undefined) reach = GUN_RANGE[c.kind] + 3;
        if (reach > 0 && d < reach) {
          const w = (reach - d) / reach;
          escX -= (c.x - u.x) / (d || 1) * w * 4;
          escY -= (c.y - u.y) / (d || 1) * w * 4;
          danger = Math.max(danger, w);
        }
      }
      // artillery incoming
      let inc = null;
      for (const s of o.incoming || []) {
        const d = Math.hypot(s.x - u.x, s.y - u.y) / FP;
        if (d < 4.0) { inc = s; break; }
      }

      let wantAng = null, thr = 1;
      if (inc && inc.ticks > 2) {
        // sidestep perpendicular to the incoming shell
        const ax = u.x - inc.x, ay = u.y - inc.y;
        wantAng = (angTo(u.x, u.y, u.x + (-ay), u.y + ax)) & (FULL - 1);
        thr = 1;
      } else if (st.resupply) {
        if (homeD <= 2.2) {
          // park on spawn, cold gun
          order.throttle = 0;
          wantAng = null;
        } else {
          const step = descend(u, fields.home);
          if (step) wantAng = step.angle;
        }
      } else {
        let vx = 0, vy = 0, flowMode = false;
        let nMiss = 0;
        for (const a of myAlive) if (a.kind === 'missile') nMiss++;
        const anchor = st.role === 'anchor' && nearFlank >= 0 && nMiss > 1;
        let atPost = false;
        if (anchor) {
          const ob = OBJ[nearFlank];
          const dpx = (ob.post.x - u.x) / FP, dpy = (ob.post.y - u.y) / FP;
          const dp = Math.hypot(dpx, dpy);
          atPost = dp <= 1.0;
          if (!atPost) {
            if (corridorClear(u.x, u.y, ob.post.x, ob.post.y)) { vx += dpx / dp; vy += dpy / dp; }
            else { const step = descend(u, ob.postField); if (step) { wantAng = step.angle; flowMode = true; } }
          }
        } else {
          let gx = null, gy = null;
          let hasEye = false;
          for (const a of myAlive) if (a.kind === 'drone') { hasEye = true; break; }
          const blind = (!hasEye && o.tick - lastContactTick > 90) || (o.tick - lastContactTick > 420 && smokeList.length === 0);
          if (blind && o.tick > 450) {
            // hunt in the dark: contest the nearest enemy-held objective, else the last known enemy spot
            let gi = -1, gd = 1e9;
            const obs = o.objectives || [];
            for (let i = 0; i < OBJ.length; i++) {
              const so = obs[i];
              if (so && so.owner === (1 - SD) && so.state === 'held') {
                const dd = Math.hypot(OBJ[i].x - u.x, OBJ[i].y - u.y) / FP;
                if (dd < gd) { gd = dd; gi = i; }
              }
            }
            if (gi >= 0) { gx = OBJ[gi].xf; gy = OBJ[gi].yf; }
            else if (lastContactPos && o.tick - lastContactTick < 800) { gx = lastContactPos.x / FP; gy = lastContactPos.y / FP; }
          }
          if (gx === null) {
            // support the lead drone
            let lead = null, leadD = 1e9;
            for (const a of myAlive) if (a.kind === 'drone') {
              const dd = Math.hypot(a.x - u.x, a.y - u.y) / FP;
              if (dd < leadD) { leadD = dd; lead = a; }
            }
            if (lead) {
              const lx = lead.x / FP, ly = lead.y / FP;
              const dxh = HOME.xf - lx, dyh = HOME.yf - ly; const dl = Math.hypot(dxh, dyh) || 1;
              const back = Math.min(8, Math.max(0, dl - 4));
              gx = lx + dxh / dl * back; gy = ly + dyh / dl * back;
            } else { gx = (HOME.xf + OBJ[cIdx].xf) / 2; gy = (HOME.yf + OBJ[cIdx].yf) / 2; }
            // when no contact at all, hold the staging point midway to the centre instead of chasing drones
            if (blind || !lead) { gx = (HOME.xf + OBJ[cIdx].xf) / 2; gy = (HOME.yf + OBJ[cIdx].yf) / 2; }
          }
          const dg = Math.hypot(gx - ux, gy - uy);
          if (dg > 2.5) {
            if (corridorClear(u.x, u.y, gx * FP, gy * FP)) { vx += (gx - ux) / dg; vy += (gy - uy) / dg; }
            else {
              let bi = cIdx, bd = 1e9;
              for (let i = 0; i < OBJ.length; i++) { const dd = Math.hypot(OBJ[i].xf - gx, OBJ[i].yf - gy); if (dd < bd) { bd = dd; bi = i; } }
              const step = descend(u, fields.obj[bi]);
              if (step) { wantAng = step.angle; flowMode = true; }
            }
          }
        }
        if (tgt && !flowMode) {
          const dx = (tgt.x - u.x) / FP / (dT || 1), dy = (tgt.y - u.y) / FP / (dT || 1);
          let advOk = true;
          if (anchor) {
            const ob2 = OBJ[nearFlank];
            advOk = Math.hypot(ux + dx * 2.0 - ob2.xf, uy + dy * 2.0 - ob2.yf) <= ob2.rf - 0.3;
          }
          if (dT > 39.2) { if (advOk) { vx += dx * 1.2; vy += dy * 1.2; } }
          else if (dT < 29) { vx -= dx * 1.4; vy -= dy * 1.4; }
        }
        vx += escX; vy += escY;
        // avoid piling into own hulls while fleeing
        for (const a of myAlive) {
          if (a.id === u.id || a.kind === 'drone') continue;
          const dd = Math.hypot(u.x - a.x, u.y - a.y) / FP;
          if (dd < 2.4) { const w = (2.4 - dd) / 2.4 * 1.6; vx += (u.x - a.x) / (dd * FP || 1) * w; vy += (u.y - a.y) / (dd * FP || 1) * w; }
        }
        if (vx * vx + vy * vy > 1e-4) wantAng = Math.round(Math.atan2(vy, vx) / TAU * FULL) & (FULL - 1);
      }

      // ---- stuck escape ----
      if (st.unstick > 0) {
        st.unstick--;
        wantAng = null;
        order.steer = (st.unstickDir || 1) * Math.round(FP * 0.85);
        order.throttle = -Math.round(FP * 0.7);
      } else {
        if (u.blocked) st.block = (st.block || 0) + 1; else st.block = 0;
        if (wantAng !== null) {
          if (Math.abs(u.speed) < 300) st.still = (st.still || 0) + 1; else st.still = 0;
        } else st.still = 0;
        if ((st.block >= 3 || st.still >= 42) && canMove) {
          st.block = 0; st.still = 0; st.unstick = 8;
          st.unstickDir = -(st.unstickDir || 1);
          wantAng = null;
          order.steer = st.unstickDir * Math.round(FP * 0.85);
          order.throttle = -Math.round(FP * 0.5);
        }
      }

      if (wantAng !== null && order.throttle === undefined && canMove) {
        steerTo(u, spec, order, clearFan(u, wantAng), thr);
      } else if (order.throttle === undefined && canMove) {
        order.throttle = 0;
      }
      out.push(order);
    }

    return { units: out };
  },
};
