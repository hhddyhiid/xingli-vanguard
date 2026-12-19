// xingli-vanguard — battle.training Armor controller (Season 3 "Combined Arms", rules s3.0.1)
//
// v25 — centre-holding (v24) + five refinements:
//  * Draft: 2 MBT + 2 scouts (12 pts); 2 MBT + 1 scout hold three distinct tiles inside the
//    centre capture radius, the second scout banks the nearer flank point.
//  * traceShot now mirrors the engine's exactShellFlies z path with the right Q16 units
//    (dz = (zt - z0) * FP * shellSpeed / dist) and enforces the target hit band, so the squad
//    stops firing shells that would ground on a slope or fly over the target.
//  * Blocked-shot repositioning: when a short-range shot (<=16 tiles) at the hold point is stopped
//    by terrain (city monument, ruin, ridge) or by a friendly hull in the lane, pick the nearest
//    free tile that keeps the unit inside its capture circle and has a clear firing line
//    (shellPathClear + corridorClear), and shift there for a shot instead of standing idle.
//    (Long-range blocked shots do not drag the hull out of position.)
//  * Anti-flank response: when an enemy APC has been in sight in the last 900 ticks (the 2-APC
//    flank board) and the centre is not contested while a side objective is enemy-held or
//    contested, the healthiest armed MBT hunts that point down while the other holds — but
//    never when the point is visibly held by two or more enemy hulls (no charging a 3x MBT ball).
//  * Brawl focus: the squad focus target is weighted by how wounded it is (finish kills),
//    hulls keep the thick front plate turned on the threat through the whole reload, and the
//    second scout keeps contesting with its hull low.
//  * Stop-to-shoot, lead by shell flight time, squad focus fire, artillery dodge, distinct
//    spots, departure stagger and a proper stuck-escape (all kept from v24).
const FP = 65536;
const FULL = 4096;
const TAU = Math.PI * 2;

let R = null, M = null, SD = 0, W = 0, H = 0;
let PASS = null, HGT = null, TER = null;
let OBJ = null, cIdx = -1;
let spots = null;          // three centre hold tiles [{tx,ty,x,y}]
let fields = null;         // { home, obj:[], spot:[] }
let home = null, foe = null;
let perUnit = null, rolesDone = false;
let lastApcTick = -1e9;     // v25: last tick an enemy APC was in sight (anti-flank hunt is for APC boards)

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function angTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / TAU * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(fp) { return fp >> 16; }
function passAt(tx, ty) { return tx >= 0 && ty >= 0 && tx < W && ty < H && PASS[ty * W + tx] === 1; }

function buildGrid() {
  PASS = new Uint8Array(W * H);
  HGT = M.heights; TER = M.terrain;
  for (let i = 0; i < W * H; i++) PASS[i] = (R.terrainSpeed[TER[i]] ?? 0) > 0 ? 1 : 0;
}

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

// three distinct hold tiles inside the centre capture radius, on our half of the ring,
// preferring high ground and fast ground.
function chooseSpots() {
  const co = OBJ[cIdx];
  const cfx = co.x / FP, cfy = co.y / FP;
  const ccx = clamp(Math.floor(cfx), 0, W - 1), ccy = clamp(Math.floor(cfy), 0, H - 1);
  const cH = HGT[ccy * W + ccx];
  const maxR = Math.max(1.8, co.radius / FP - 1.7);
  const sp = M.spawns[SD];
  const ux0 = sp[0] + 0.5 - cfx, uy0 = sp[1] + 0.5 - cfy;
  const ul = Math.hypot(ux0, uy0) || 1;
  const ux = ux0 / ul, uy = uy0 / ul;
  const hf = fields.home;
  const cands = [];
  const x0 = Math.max(0, Math.floor(cfx - maxR)), x1 = Math.min(W - 1, Math.ceil(cfx + maxR));
  const y0 = Math.max(0, Math.floor(cfy - maxR)), y1 = Math.min(H - 1, Math.ceil(cfy + maxR));
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
    if (!passAt(tx, ty)) continue;
    const dx = tx + 0.5 - cfx, dy = ty + 0.5 - cfy;
    const d = Math.hypot(dx, dy);
    if (d > maxR || d < 1.0) continue;
    const fd = hf[ty * W + tx];
    if (!(fd < 1e8)) continue;
    const hrel = HGT[ty * W + tx] - cH;
    const side = (dx * ux + dy * uy) / (d || 1);
    const spd = (R.terrainSpeed[TER[ty * W + tx]] || 0) / FP;
    const s = side * 3.0 + hrel * 0.22 - fd * 0.05 + (spd - 1) * 1.2;
    cands.push({ tx, ty, x: tx * FP + FP / 2, y: ty * FP + FP / 2, s, side });
  }
  cands.sort((a, b) => b.s - a.s);
  const picked = [];
  for (const c of cands) {
    let ok = true;
    for (const p of picked) if (Math.hypot(p.tx - c.tx, p.ty - c.ty) < 2.4) { ok = false; break; }
    if (ok) picked.push(c);
    if (picked.length === 3) break;
  }
  for (const c of cands) { if (picked.length >= 3) break; if (picked.indexOf(c) < 0) picked.push(c); }
  if (!picked.length) {
    // last resort: the centre tile itself
    picked.push({ tx: ccx, ty: ccy, x: ccx * FP + FP / 2, y: ccy * FP + FP / 2 });
  }
  while (picked.length < 3) picked.push(picked[0]);
  return picked.slice(0, 3);
}

function assignRoles(units, tick) {
  const ms = [], ss = [], others = [];
  for (const u of units) {
    if (!u.alive) continue;
    if (u.kind === "mbt") ms.push(u);
    else if (u.kind === "scout") ss.push(u);
    else others.push(u);
  }
  perUnit = {};
  for (let i = 0; i < ms.length; i++) perUnit[ms[i].id] = { role: i < 2 ? "centre" : "flank", spotIdx: i % 3, sidx: i };
  for (let i = 0; i < ss.length; i++) perUnit[ss[i].id] = ss.length >= 2 && i === 0 ? { role: "centre", spotIdx: 2 } : { role: "flank", spotIdx: 0 };
  for (const u of others) perUnit[u.id] = { role: "flank", spotIdx: 0 };
  // departure queue: the units nearest the enemy (front rank) pull out first so the
  // spawn column does not jam into itself
  const all = units.filter(u => u.alive);
  all.sort((a, b) => (Math.hypot(a.x - foe[0] * FP, a.y - foe[1] * FP) - Math.hypot(b.x - foe[0] * FP, b.y - foe[1] * FP)) || a.id - b.id);
  for (let i = 0; i < all.length; i++) perUnit[all[i].id].startAt = Math.max(tick || 0, R.startupTicks || 40) + 6 + i * 34;
}

// ---- exact S3 direct-fire trace (mirrors the engine's exactShellFlies) ----
// returns: 0 = the shell reaches the target's hit circle first, 1 = blocked/miss,
//          2 = hits a friendly ground unit first (friendly fire is on in S3)
function traceShot(u, spec, gun, ax, ay, target, myAlive) {
  const rad = u.turret / FULL * TAU;
  const c = Math.cos(rad), s = Math.sin(rad);
  const off = spec.radius + Math.round(0.2 * FP);
  let x = u.x + Math.round(off * c), y = u.y + Math.round(off * s);
  const spd = gun.shellSpeed;                 // Q16.16 tiles per tick
  const vx = Math.round(spd * c), vy = Math.round(spd * s);
  const z0 = HGT[clamp(tileOf(u.y), 0, H - 1) * W + clamp(tileOf(u.x), 0, W - 1)] + spec.eyeHeight;
  const atx = clamp(tileOf(ax), 0, W - 1), aty = clamp(tileOf(ay), 0, H - 1);
  const zt = HGT[aty * W + atx] + 3;
  const dist = Math.max(1, Math.hypot(ax - x, ay - y));
  let zFx = z0 * FP;
  // per-tick z change in Q16.16 height units (mirrors the engine's dzFx: (zt - z) * FP * shellSpeed / dist)
  const dz = Math.round((zt - z0) * FP * spd / dist);
  const ticks = Math.ceil(gun.maxRange / spd) + 1;
  let forest = 0;
  const friendly = [];
  for (const f of myAlive) if (f.id !== u.id && f.kind !== "drone") friendly.push(f);
  const tR = R.units[target.kind].radius + Math.round(0.15 * FP);
  for (let k = 0; k < ticks; k++) {
    const ox = x, oy = y, ozFx = zFx;
    x += vx; y += vy; zFx += dz;
    const nzFx = zFx;
    const zAt = (t) => ozFx + Math.trunc((nzFx - ozFx) * t / FP);
    // terrain trace
    let wallT = -1, treedT = -1;
    const ix0 = ox >> 16, iy0 = oy >> 16;
    if (ix0 >= 0 && iy0 >= 0 && ix0 < W && iy0 < H && (TER[iy0 * W + ix0] === 6 || (HGT[iy0 * W + ix0] << 16) > ozFx)) {
      wallT = 0;
    } else {
      wallT = traceSeg(ox, oy, x, y, (tile, tIn, tOut) => {
        if (tile < 0) return true;
        if (TER[tile] === 6 || (HGT[tile] << 16) > Math.min(zAt(tIn), zAt(tOut))) return true;
        if (TER[tile] === 1 && treedT < 0 && ++forest >= (R.forestStopsShellsAfter || 4)) treedT = tIn;
        return false;
      });
    }
    const stopT = wallT >= 0 && (treedT < 0 || wallT < treedT) ? wallT : treedT;
    // friendly fire check (shells hit any ground unit in the lane, friendly included)
    for (const f of friendly) {
      const rx = R.units[f.kind].radius + Math.round(0.15 * FP);
      const t = segHit(ox, oy, x, y, f.x, f.y, rx);
      if (t === null) continue;
      if (stopT >= 0 && t > stopT) continue;
      if (zAt(t) > ((HGT[clamp(tileOf(f.y), 0, H - 1) * W + clamp(tileOf(f.x), 0, W - 1)] + R.units[f.kind].eyeHeight + 4) << 16)) continue;
      return 2;
    }
    // does this tick's segment reach the target's hit circle before any stop?
    const th = segHit(ox, oy, x, y, ax, ay, tR);
    if (th !== null && (stopT < 0 || th <= stopT)) {
      // the engine only lets a shell hit a ground unit when it is at/below that unit's hit band
      const tx0 = clamp(tileOf(target.x), 0, W - 1), ty0 = clamp(tileOf(target.y), 0, H - 1);
      if (!(zAt(th) > ((HGT[ty0 * W + tx0] + R.units[target.kind].eyeHeight + 4) << 16))) return 0;
    }
    if (stopT >= 0) return 1;
  }
  return 1;
}

// grid traversal identical to the simulator's traceSegment: visit(tile, tIn, tOut) -> true stops
function traceSeg(ox, oy, tx, ty, visit) {
  let ix = ox >> 16, iy = oy >> 16;
  const ex = tx >> 16, ey = ty >> 16;
  const dx = tx - ox, dy = ty - oy;
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const nextT = (i, s, o, d) => {
    if (s === 0) return 2147483647;
    const b = (s > 0 ? i + 1 : i) << 16;
    return Math.trunc((b - o) * FP / d);
  };
  let tMaxX = nextT(ix, sx, ox, dx), tMaxY = nextT(iy, sy, oy, dy);
  const limit = Math.abs(ex - ix) + Math.abs(ey - iy) + 2;
  for (let n = 0; n < limit && (ix !== ex || iy !== ey); n++) {
    let t;
    if (tMaxX === tMaxY) {
      t = tMaxX;
      if (t > FP) break;
      ix += sx; iy += sy;
      tMaxX = nextT(ix, sx, ox, dx);
      tMaxY = nextT(iy, sy, oy, dy);
    } else if (tMaxX < tMaxY) {
      t = tMaxX;
      if (t > FP) break;
      ix += sx;
      tMaxX = nextT(ix, sx, ox, dx);
    } else {
      t = tMaxY;
      if (t > FP) break;
      iy += sy;
      tMaxY = nextT(iy, sy, oy, dy);
    }
    const out = Math.min(FP, tMaxX, tMaxY);
    const tile = ix < 0 || iy < 0 || ix >= W || iy >= H ? -1 : iy * W + ix;
    if (visit(tile, t, out)) return t;
  }
  return -1;
}

// 2-D segment vs circle (the engine's segmentHitT)
function segHit(ax, ay, bx, by, cx, cy, r) {
  const dx = bx - ax, dy = by - ay;
  const fx = ax - cx, fy = ay - cy;
  const A = dx * dx + dy * dy;
  if (A === 0) return fx * fx + fy * fy <= r * r ? 0 : null;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  const t0 = (-B - sq) / (2 * A);
  const t = t0 < 0 ? (C <= 0 ? 0 : null) : t0 <= 1 ? t0 : null;
  if (t === null) return null;
  return Math.round(t * FP);
}

function unitScore(kind, c, dt) {
  const gun = R.units[kind].gun;
  const k = c.kind;
  const us = R.units[k];
  const estHp = c.hpFrac / 65536 * us.hp;
  const dmg = gun.damage || 0;
  let th;
  if (kind === "scout") {
    th = k === "drone" ? 4.5 : k === "scout" ? 2.6 : k === "engineer" ? 2.2 : k === "artillery" ? 1.6
      : k === "missile" ? 1.3 : k === "apc" ? 1.0 : 0.9;
  } else {
    th = k === "mbt" ? 6 : k === "missile" ? 5.6 : k === "artillery" ? 5.2 : k === "apc" ? 2.8
      : k === "engineer" ? 2.0 : k === "drone" ? 0 : 1.5;
  }
  let eff;
  if (k === "drone") eff = dmg * 2;
  else eff = Math.max(1, dmg - (us.armor ? us.armor[0] : 0));
  const finish = estHp <= eff * 1.15 ? 1.5 : 1.0;
  return th * finish / (1 + dt * 0.03);
}

function pickFlank(u, o, st) {
  const objs = o.objectives || [];
  let best = st.objIdx ?? -1, bestScore = -1e9;
  for (let i = 0; i < objs.length; i++) {
    if (i === cIdx) continue;
    const ob = objs[i];
    const d = Math.hypot(ob.x - u.x, ob.y - u.y) / FP;
    let pressure = 0;
    for (const c of o.contacts) {
      const dc = Math.hypot(c.x - ob.x, c.y - ob.y) / FP;
      if (dc < 8) pressure += 1 + (8 - dc) * 0.2;
    }
    if (ob.owner === SD && ob.state === "held") pressure -= 2;
    const s = ob.weight * 2 / (1 + d * 0.05) - pressure * 1.6;
    const bonus = i === st.objIdx ? 0.8 : 0;
    if (s + bonus > bestScore) { bestScore = s + bonus; best = i; }
  }
  st.objIdx = best;
  return best;
}

// walk the flow field a few tiles ahead and aim at the farthest waypoint we can reach in a
// straight line, so a hull follows the corridor instead of cutting into building corners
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


// --- v25: firing-line repositioning ------------------------------------------
// Coarse terrain check for a direct shell from (fx,fy) aimed at (tx,ty), mirroring the
// engine's exactShellFlies z path (descends toward the aim tile's height+3 and keeps
// descending at the same slope for the rest of the first flight tick when the target is
// closer than one shell step). Returns true when no ridge / ruin / 4-forest stops it.
function shellPathClear(fx, fy, tx, ty, eyeH, gun) {
  const s0 = clamp(tileOf(fy), 0, H - 1) * W + clamp(tileOf(fx), 0, W - 1);
  const tx0 = clamp(tileOf(tx), 0, W - 1), ty0 = clamp(tileOf(ty), 0, H - 1);
  const z0 = HGT[s0] + eyeH, zt = HGT[ty0 * W + tx0] + 3;
  const dx = tx - fx, dy = ty - fy;
  const dist = Math.max(1, Math.hypot(dx, dy));
  const limit = Math.max(dist, gun.shellSpeed) / FP;   // tiles covered by the first tick (or the full flight)
  const step = 0.25;
  const n = Math.ceil(limit / step);
  let forest = 0, lastT = -1;
  for (let i = 1; i <= n; i++) {
    const s = i * step * FP;
    if (s > limit * FP + 16) break;
    const f = s / dist;
    const x = fx + dx * f, y = fy + dy * f;
    const t = clamp(tileOf(y), 0, H - 1) * W + clamp(tileOf(x), 0, W - 1);
    if (t !== lastT) {
      lastT = t;
      if (TER[t] === 6) return false;                        // ruin blocks sight
      if (TER[t] === 1 && ++forest >= (R.forestStopsShellsAfter || 4)) return false;
    }
    if (HGT[t] > z0 + (zt - z0) * f) return false;           // ridge / building above the shell path
  }
  return true;
}

// Find the nearest free tile inside/around the unit's hold area that has a clear firing line
// to (tx,ty). Returns {x,y} or null. Keeps centre holders inside the capture circle.
function findFiringSpot(u, spec, gun, tx, ty, restrictIdx) {
  const uH = HGT[clamp(tileOf(u.y), 0, H - 1) * W + clamp(tileOf(u.x), 0, W - 1)];
  const ob = restrictIdx >= 0 ? OBJ[restrictIdx] : null;
  const inside = ob && Math.hypot(u.x - ob.x, u.y - ob.y) <= ob.radius + 0.5 * FP;
  const rangeMax = gun.maxRange / FP * 0.96;
  let best = null, bestS = -1e9;
  for (let r = 1; r <= 4; r++) {
    const n = r === 1 ? 8 : 16;
    for (let k = 0; k < n; k++) {
      const a = (k + (r & 1) * 0.5) / n * TAU;
      const px0 = u.x + Math.cos(a) * r * FP, py0 = u.y + Math.sin(a) * r * FP;
      const txx = tileOf(px0), tyy = tileOf(py0);
      if (!passAt(txx, tyy)) continue;
      const px = txx * FP + FP / 2, py = tyy * FP + FP / 2;
      if (inside && Math.hypot(px - ob.x, py - ob.y) > ob.radius - 0.5 * FP) continue;
      if (!corridorClear(u.x, u.y, px, py)) continue;
      const dT = Math.hypot(tx - px, ty - py) / FP;
      if (dT > rangeMax) continue;
      if (!shellPathClear(px, py, tx, ty, spec.eyeHeight, gun)) continue;
      const s = -r + (HGT[tyy * W + txx] - uH) * 0.08;
      if (s > bestS) { bestS = s; best = { x: px, y: py }; }
    }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    if (!pick.every(k => d.roster.includes(k))) return undefined;
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SD = h.side; W = M.width; H = M.height;
    perUnit = {}; rolesDone = false;
    buildGrid();
    OBJ = (h.objectives || []).map(o => ({ x: o.x, y: o.y, radius: o.radius, weight: o.weight }));
    let best = 1e18; cIdx = -1;
    const mcx = (W * FP) / 2, mcy = (H * FP) / 2;
    for (let i = 0; i < OBJ.length; i++) {
      const d = Math.hypot(OBJ[i].x - mcx, OBJ[i].y - mcy);
      if (d < best) { best = d; cIdx = i; }
    }
    const sp = M.spawns[SD], ep = M.spawns[1 - SD];
    home = [sp[0], sp[1]]; foe = [ep[0], ep[1]];
    fields = { home: flowField([[sp[0], sp[1]]]), obj: [], spot: [] };
    for (const o of OBJ) fields.obj.push(flowField([[tileOf(o.x), tileOf(o.y)]]));
    spots = chooseSpots();
    for (const s of spots) fields.spot.push(flowField([[s.tx, s.ty]]));
  },

  tick(o) {
    const out = [];
    const canMove = o.canMove !== false;
    const cont = o.contacts || [];
    const myAlive = [];
    for (const u of o.units) if (u.alive) myAlive.push(u);
    if (!rolesDone) { assignRoles(o.units, o.tick); rolesDone = true; }

    // squad focus target: the contact that is worth most summed over the whole squad
    let focusId = -1, focusBest = -1e9;
    for (const c of cont) {
      let sc = 0;
      for (const u of myAlive) sc += unitScore(u.kind, c, Math.hypot(c.x - u.x, c.y - u.y) / FP);
      // v25: finish the wounded — a hurt contact is worth more as the squad focus
      if (c.hpFrac !== undefined) sc *= 1 + 1.5 * (1 - c.hpFrac / 65536);
      if (sc > focusBest) { focusBest = sc; focusId = c.id; }
    }

    for (const c of cont) if (c.kind === "apc") lastApcTick = o.tick;

    // ---------- v25: anti-flank response ----------
    // Is the centre contested by a visible enemy?  If not, and enemy capture vehicles (above all
    // APCs, whose captureWeight 2 doubles a side point to 4/tick) are sitting on a side objective,
    // send one of our two MBTs to kill them while the other keeps holding the centre.
    let centreHot = false;
    const cObs = (o.objectives || [])[cIdx];
    if (cObs) centreHot = cObs.state === "contested" || cObs.owner === (1 - SD);
    if (!centreHot) {
      for (const c of cont) {
        if (Math.hypot(c.x - OBJ[cIdx].x, c.y - OBJ[cIdx].y) <= OBJ[cIdx].radius + 2.5 * FP) { centreHot = true; break; }
      }
    }
    let sideThreatIdx = -1, sideThreatD = Infinity;
    if (!centreHot && OBJ.length > 1 && o.tick - lastApcTick <= 900) {
      const obs = o.objectives || [];
      for (let i = 0; i < OBJ.length; i++) {
        if (i === cIdx) continue;
        const ob = obs[i];
        let threat = false, pri = 1e8;
        if (ob && ob.owner === (1 - SD) && ob.state === "held") { threat = true; pri = 1e8; }
        if (ob && ob.state === "contested") { threat = true; pri = 6 * FP; }
        for (const c of cont) {
          if (c.kind !== "apc" && c.kind !== "mbt" && c.kind !== "engineer") continue;
          const d = Math.hypot(c.x - OBJ[i].x, c.y - OBJ[i].y);
          if (d <= OBJ[i].radius + 3.0 * FP) {
            threat = true;
            const p2 = d - (c.kind === "apc" ? 4.0 * FP : 0);
            if (p2 < pri) pri = p2;
          }
        }
        if (threat) {
          // prefer the nearer objective to our side (shorter trip) when priorities tie
          const dHome = Math.hypot(OBJ[i].x - home[0] * FP, OBJ[i].y - home[1] * FP);
          const p3 = pri + dHome * 0.001;
          if (p3 < sideThreatD) { sideThreatD = p3; sideThreatIdx = i; }
        }
      }
    }
    // the healthiest armed MBT takes the hunt, the other keeps the ring
    let hunterId = -1, hunterHp = -1, armedMbts = 0, minMbtHpFrac = 1;
    if (sideThreatIdx >= 0) {
      for (const u of myAlive) {
        if (u.kind !== "mbt" || u.ammo < 5) continue;
        armedMbts++;
        if (u.hp > hunterHp) { hunterHp = u.hp; hunterId = u.id; }
        const hf = u.hp / (R.units.mbt.hp || 160);
        if (hf < minMbtHpFrac) minMbtHpFrac = hf;
      }
      if (armedMbts < 2) hunterId = -1;   // never leave the centre empty
      // do not charge a side point we can see is held by two or more enemy hulls
      if (hunterId >= 0) {
        let near = 0;
        for (const c of cont) {
          if (Math.hypot(c.x - OBJ[sideThreatIdx].x, c.y - OBJ[sideThreatIdx].y) <= OBJ[sideThreatIdx].radius + 4.0 * FP) near++;
        }
        if (near >= 2) hunterId = -1;
      }
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind], gun = spec.gun;
      const st = perUnit[u.id] || (perUnit[u.id] = { role: "centre", spotIdx: 0 });
      const order = { id: u.id };

      // ---------- v25: hunter role for the second MBT when a side objective is being taken ----------
      if (st.role !== "flank" && u.kind === "mbt") {
        const wantHunt = (u.id === hunterId) ? sideThreatIdx : -1;
        if (wantHunt !== st.huntObj) { st.huntObj = wantHunt; if (wantHunt >= 0) st.hx = undefined; }
      }

      // ---------- target ----------
      let target = null, bestScore = -1e9;
      for (const c of cont) {
        if (c.kind === "drone" && gun.antiAir !== true) continue;
        if (gun.mode !== "direct") continue;
        const dt = Math.hypot(c.x - u.x, c.y - u.y) / FP;
        if (dt > gun.maxRange / FP * 1.02) continue;
        let s = unitScore(u.kind, c, dt);
        if (c.id === focusId) s *= 1.25;
        if (s > bestScore) { bestScore = s; target = c; }
      }
      const tDist = target ? Math.hypot(target.x - u.x, target.y - u.y) / FP : 999;
      const inRange = !!target && tDist <= gun.maxRange / FP * 0.99;

      let px = 0, py = 0, aimAng = null, aimOk = false;
      if (target) {
        const shellSpd = gun.shellSpeed / FP;
        px = target.x; py = target.y;
        for (let i = 0; i < 3; i++) {
          const d = Math.hypot(px - u.x, py - u.y) / FP;
          const ft = d / (shellSpd || 1);
          const rad = target.heading / FULL * TAU;
          px = target.x + Math.cos(rad) * target.speed * ft;
          py = target.y + Math.sin(rad) * target.speed * ft;
        }
        px = Math.round(px); py = Math.round(py);
        aimAng = angTo(u.x, u.y, px, py);
        aimOk = Math.abs(angDiff(u.turret, aimAng)) <= gun.aimTolerance;
        order.aimAt = [px, py];
      }
      const stopped = Math.abs(u.speed) < 150;

      // ---------- goal ----------
      let goalX = 0, goalY = 0, goalField = null, arriveR = 0.9, atGoal = false;
      if (u.ammo === 0) {
        goalX = home[0] * FP + FP / 2; goalY = home[1] * FP + FP / 2; goalField = fields.home; arriveR = 2.2;
      } else if (st.role === "flank") {
        const idx = pickFlank(u, o, st);
        if (idx >= 0) {
          const ob = OBJ[idx];
          if (st.hx !== undefined) { goalX = st.hx; goalY = st.hy; arriveR = 0.8; }
          else { goalX = ob.x; goalY = ob.y; goalField = fields.obj[idx]; arriveR = 1.4; }
        } else { goalField = fields.home; goalX = home[0] * FP; goalY = home[1] * FP; }
      } else if (st.huntObj !== undefined && st.huntObj >= 0) {
        const ob = OBJ[st.huntObj];
        if (st.hx !== undefined) { goalX = st.hx; goalY = st.hy; arriveR = 0.8; }
        else { goalX = ob.x; goalY = ob.y; goalField = fields.obj[st.huntObj]; arriveR = 1.8; }
      } else {
        const sp2 = spots[st.spotIdx % spots.length];
        if (st.hx !== undefined) { goalX = st.hx; goalY = st.hy; arriveR = 0.8; }
        else { goalX = sp2.x; goalY = sp2.y; goalField = fields.spot[st.spotIdx % spots.length]; arriveR = 0.8; }
      }
      let dGoal = Math.hypot(goalX - u.x, goalY - u.y) / FP;
      atGoal = dGoal <= arriveR;
      const holdNear = dGoal <= arriveR + 0.8;

      // ---------- shooting ----------
      let shotOK = false, standForShot = false, shotBlocked = false;
      if (inRange && aimOk && u.reload <= 46) {
        const tr = traceShot(u, spec, gun, px, py, target, myAlive);
        shotOK = tr === 0;
        if (shotOK) {
          standForShot = true;
          if (u.reload === 0 && stopped) order.fire = true;
        } else if (tr === 1 || tr === 2) shotBlocked = true;   // terrain/monument in the way, or a friendly hull in the lane
      }
      const firingNow = order.fire === true;

      // ---------- v25: when the shot is blocked at the hold point, shift to a nearby tile with a firing line ----------
      if (shotBlocked && holdNear && tDist <= 16 && !(st.huntObj >= 0) && u.ammo !== 0 && !standForShot && o.tick >= (st.repostEval || 0)) {
        st.repostEval = o.tick + 10;
        let rIdx = -1;
        if (st.role !== "flank") rIdx = cIdx;
        else if (st.objIdx !== undefined && st.objIdx >= 0) rIdx = st.objIdx;
        const cand = findFiringSpot(u, spec, gun, px, py, rIdx);
        if (cand) {
          st.hx = cand.x; st.hy = cand.y;
          goalX = cand.x; goalY = cand.y; goalField = null; arriveR = 0.8;
          dGoal = Math.hypot(goalX - u.x, goalY - u.y) / FP;
          atGoal = dGoal <= arriveR;
        }
      }

      // ---------- movement ----------
      let wantAngle = null, throttle = 0, dodging = false;
      for (const inc of o.incoming || []) {
        const d = Math.hypot(inc.x - u.x, inc.y - u.y) / FP;
        if (d < 3.6 && inc.ticks > 3) {
          wantAngle = (angTo(inc.x, inc.y, u.x, u.y) + FULL / 4) & (FULL - 1);
          throttle = FP; dodging = true; break;
        }
      }

      let moving = false, trafficHold = false;
      const ready = o.tick >= (st.startAt || 0);
      if (!dodging && !firingNow && canMove && ready) {
        if (u.ammo === 0) {
          if (!atGoal && goalField) { const step = descend(u, goalField); if (step) { wantAngle = step.angle; throttle = FP; moving = true; } }
        } else if (standForShot) {
          // brake and hold the hull steady for the shot; while reloading, keep the thick front plate on the threat
          if (u.reload > 0 && target && tDist < 22) {
            const d = angDiff(u.heading, angTo(u.x, u.y, target.x, target.y));
            if (Math.abs(d) > 120) order.steer = clamp(Math.round(d / spec.turnRate * FP), -Math.round(FP * 0.8), Math.round(FP * 0.8));
          }
        } else if (atGoal) {
          // hold position: face the threat with the thick front plate while reloading
          if (target && tDist < 22 && u.reload > 0) {
            const d = angDiff(u.heading, angTo(u.x, u.y, target.x, target.y));
            if (Math.abs(d) > 120) order.steer = clamp(Math.round(d / spec.turnRate * FP), -Math.round(FP * 0.8), Math.round(FP * 0.8));
          }
        } else if (goalField) {
          const step = descend(u, goalField);
          if (step) { wantAngle = step.angle; throttle = FP; moving = true; }
        } else if (goalX || goalY) {
          if (corridorClear(u.x, u.y, goalX, goalY)) {
            wantAngle = angTo(u.x, u.y, goalX, goalY); throttle = FP; moving = true;
          } else {
            const step = descend(u, fields.spot[st.spotIdx % spots.length] || fields.home);
            if (step) { wantAngle = step.angle; throttle = FP; moving = true; }
          }
        }
      }

      // ---------- stuck escape ----------
      if (st.unstick > 0) {
        st.unstick--;
        wantAngle = null; moving = false;
        order.steer = (st.unstickDir || 1) * Math.round(FP * 0.85);
        order.throttle = -Math.round(FP * 0.75);
      } else {
        if (u.blocked) st.block = (st.block || 0) + 1; else st.block = 0;
        // genuine stall: pushing forward for ~2 s without gathering speed
        if (moving && !trafficHold && throttle > FP * 0.5 && Math.abs(u.speed) < 300) st.still = (st.still || 0) + 1; else st.still = 0;
        if ((st.block >= 3 || st.still >= 42) && canMove) {
          st.block = 0; st.still = 0;
          st.unstick = 14;
          st.unstickDir = -(st.unstickDir || 1);
          wantAngle = null; moving = false;
          order.steer = st.unstickDir * Math.round(FP * 0.85);
          order.throttle = -Math.round(FP * 0.75);
        }
      }

      if (order.throttle === undefined && wantAngle !== null && canMove) {
        const d = angDiff(u.heading, wantAngle);
        order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
        if (Math.abs(d) > 1400) throttle = Math.min(throttle, Math.round(FP * 0.15));
        else if (Math.abs(d) > 620) throttle = Math.min(throttle, Math.round(FP * 0.5));
        order.throttle = clamp(Math.round(throttle), -FP, FP);
      } else if (order.throttle === undefined && canMove) {
        order.throttle = 0;
      }

      out.push(order);
    }
    return { units: out };
  },
};
