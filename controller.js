// xingli-vanguard — battle.training Armor controller (Season 3 "Combined Arms", rules s3.0.1)
//
// Draft: 2 MBT + APC (11 pts). The APC (captureWeight 2) sits on the contested point; the two MBTs
// hold an overwatch ring around it, stop to shoot (moving hulls spread the gun), keep their thick
// front armour towards the threat, and lead moving targets by shell flight time. Dijkstra flow
// fields, computed once in hello(), route the hulls around water, buildings (terrain 8) and ruins.
const FP = 65536;
const FULL = 4096;
const TAU = Math.PI * 2;

let R = null, M = null, SD = 0, W = 0, H = 0;
let PASS = null, HGT = null, TER = null;
let fields = null, home = null, foe = null;
let midX = 0, midY = 0, midTile = 0;
let holdSpots = null;    // [ {x,y}, ... ] per MBT index, precomputed in hello
let perUnit = null, mem = null;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function angTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / TAU * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passAt(tx, ty) { return tx >= 0 && ty >= 0 && tx < W && ty < H && PASS[ty * W + tx] === 1; }
function tileOf(fp) { return fp >> 16; }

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
      for (let r = 1; r <= 5 && !done; r++) {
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

function losClear(ax, ay, bx, by, hShoot, hTarget) {
  const dx = bx - ax, dy = by - ay;
  const d = Math.hypot(dx, dy);
  const steps = Math.max(2, Math.floor(d / FP));
  const h0 = HGT[clamp(tileOf(ay), 0, H - 1) * W + clamp(tileOf(ax), 0, W - 1)] + hShoot;
  const h1 = HGT[clamp(tileOf(by), 0, H - 1) * W + clamp(tileOf(bx), 0, W - 1)] + hTarget;
  let last = -1;
  for (let i = 1; i < steps; i++) {
    const f = i / steps;
    const sx = ax + dx * f, sy = ay + dy * f;
    const tile = clamp(tileOf(sy), 0, H - 1) * W + clamp(tileOf(sx), 0, W - 1);
    const line = h0 + (h1 - h0) * f;
    if (HGT[tile] > line) return false;
    if (tile !== last) { last = tile; if (TER[tile] === 6) return false; }
  }
  return true;
}

// pick two overwatch tiles near the centre: passable, high ground, a few tiles apart from the point
function chooseHoldSpots() {
  const cx = Math.floor(W / 2), cy = Math.floor(H / 2);
  const cands = [];
  for (let r = 4; r <= 9; r++) {
    for (let a = 0; a < 16; a++) {
      const ang = a / 16 * TAU;
      const tx = Math.round(cx + Math.cos(ang) * r), ty = Math.round(cy + Math.sin(ang) * r);
      if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
      if (!passAt(tx, ty)) continue;
      // prefer ground above the point, and a side that is not our own spawn side rare
      const h = HGT[ty * W + tx] - HGT[cy * W + cx];
      const score = h * 0.8 - Math.abs(r - 6) * 2 + (TER[ty * W + tx] === 1 ? 3 : 0);
      cands.push({ tx, ty, score });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of cands) {
    let ok = true;
    for (const p of picked) if (Math.hypot(p.tx - c.tx, p.ty - c.ty) < 5) ok = false;
    if (ok) picked.push(c);
    if (picked.length === 2) break;
  }
  while (picked.length < 2 && cands.length) picked.push(cands[picked.length]);
  return picked.map(p => [p.tx * FP + FP / 2, p.ty * FP + FP / 2]);
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];
    if (!pick.every(k => d.roster.includes(k))) return undefined;
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SD = h.side; W = M.width; H = M.height;
    perUnit = {}; mem = {};
    buildGrid();
    const sp = M.spawns[SD], ep = M.spawns[1 - SD];
    home = [sp[0], sp[1]]; foe = [ep[0], ep[1]];
    midX = Math.floor(W / 2) * FP + FP / 2;
    midY = Math.floor(H / 2) * FP + FP / 2;
    midTile = Math.floor(H / 2) * W + Math.floor(W / 2);
    holdSpots = chooseHoldSpots();
    fields = { home: flowField([[home[0], home[1]]]), obj: [] };
    for (const o of h.objectives || []) fields.obj.push(flowField([[tileOf(o.x), tileOf(o.y)]]));
    fields.centre = flowField([[Math.floor(W / 2), Math.floor(H / 2)]]);
    for (const s of holdSpots) {
      // route each hold spot to the point via its own field
    }
    fields.holds = holdSpots.map(s => flowField([[tileOf(s[0]), tileOf(s[1])]]));
  },

  tick(o) {
    const out = [];
    const canMove = o.canMove !== false;
    for (const c of o.contacts) mem[c.id] = { x: c.x, y: c.y, t: o.tick, kind: c.kind, hpFrac: c.hpFrac, heading: c.heading, speed: c.speed };
    const myAlive = [];
    for (const u of o.units) if (u.alive) myAlive.push(u);

    let holder = null, mbtIdx = 0;
    for (const u of myAlive) if (u.kind === "apc" && !holder) holder = u;
    if (!holder) for (const u of myAlive) if (!holder || u.hp > holder.hp) holder = u;

    // squad focus: the hull everyone should be shooting at this tick
    let focus = null, fScore = -1e9;
    if (o.contacts && o.contacts.length) {
      let cx = 0, cy = 0;
      for (const u of myAlive) { cx += u.x; cy += u.y; }
      cx /= Math.max(1, myAlive.length); cy /= Math.max(1, myAlive.length);
      for (const c of o.contacts) {
        const heavy = c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery" || c.kind === "apc";
        const d = Math.hypot(c.x - cx, c.y - cy) / FP;
        const s = (heavy ? 2.2 : 1) * (1 + (1 - c.hpFrac / 65536)) / (1 + d * 0.05);
        if (s > fScore) { fScore = s; focus = c; }
      }
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind], gun = spec.gun;
      const st = perUnit[u.id] || (perUnit[u.id] = { stuck: 0, back: 0, jink: 1, holdIdx: -1 });
      const order = { id: u.id };
      let myHold = null;
      if (u.kind === "mbt" && holdSpots) {
        if (st.holdIdx < 0) st.holdIdx = (mbtIdx++) % holdSpots.length;
        myHold = holdSpots[st.holdIdx];
      }

      // ---- target: heavy threats first (a scout's 8 dmg bounces off MBT armour), finish the wounded ----
      let target = null, bestScore = -1e9;
      const dmg = gun.damage || 0;
      for (const c of o.contacts) {
        const dt = Math.hypot(c.x - u.x, c.y - u.y) / FP;
        if (dt > gun.maxRange / FP * 1.02) continue;
        if (c.kind === "drone" && gun.antiAir === false) continue;
        const threat = c.kind === "mbt" ? 6 : c.kind === "artillery" ? 5.5 : c.kind === "missile" ? 5
          : c.kind === "apc" ? 2.5 : c.kind === "engineer" ? 2 : c.kind === "drone" ? 1 : 1.2;
        const estHp = c.hpFrac / 65536 * (R.units[c.kind] ? R.units[c.kind].hp : 60);
        const finish = estHp <= dmg * 1.05 ? 1.35 : 1; // a shot that kills is worth more than a chip
        const shared = focus && c.id === focus.id ? 1.7 : 1; // the whole squad shoots the same hull
        const s = threat * finish * shared / (1 + dt * 0.03);
        if (s > bestScore) { bestScore = s; target = c; }
      }
      const tDist = target ? Math.hypot(target.x - u.x, target.y - u.y) / FP : 999;
      const inRange = target ? tDist <= gun.maxRange / FP : false;

      // ---- movement ----
      let wantAngle = null, throttle = 0, dodging = false;
      for (const inc of o.incoming || []) {
        const d = Math.hypot(inc.x - u.x, inc.y - u.y) / FP;
        if (d < 3.4 && inc.ticks > 5) {
          wantAngle = (angTo(inc.x, inc.y, u.x, u.y) + (st.jink ? 760 : -760) + FULL) & (FULL - 1);
          throttle = FP; dodging = true; break;
        }
      }

      if (!dodging && canMove) {
        // back off when the gun is empty and the enemy is close
        if (target && tDist < 5.2 && u.reload > 25) st.back = 14;
        if (st.back > 0 && target) {
          st.back--;
          wantAngle = angTo(target.x, target.y, u.x, u.y);
          throttle = Math.round(FP * 0.65);
        } else if (u.hp < spec.hp * 0.3 && target && tDist < 11) {
          // badly hurt and still under the guns: pull back towards home rather than trade and die
          const step = descend(u, fields.home);
          if (step) { wantAngle = step.angle; throttle = Math.round(FP * 0.8); }
        } else if (u.ammo === 0) {
          const step = descend(u, fields.home);
          if (step) { wantAngle = step.angle; throttle = FP; }
        } else if (u === holder) {
          // the APC is a scorer, not a brawler: it takes the far flank point (captureWeight 2) and
          // leaves the centre fight to the MBTs, backing off when a heavy hull comes for it
          const idx = pickFlank(u, o, st);
          let flee = false;
          for (const c of o.contacts) {
            const dt = Math.hypot(c.x - u.x, c.y - u.y) / FP;
            if (dt < 7 && (c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery")) flee = true;
          }
          if (flee) {
            let nx = 0, ny = 0;
            for (const c of o.contacts) { nx += u.x - c.x; ny += u.y - c.y; }
            wantAngle = angTo(0, 0, nx, ny);
            throttle = FP;
          } else if (idx >= 0 && fields.obj[idx]) {
            const step = descend(u, fields.obj[idx]);
            const ob = o.objectives[idx];
            const dGoal = ob ? Math.hypot(ob.x - u.x, ob.y - u.y) / FP : 99;
            if (step && dGoal > 1.5) { wantAngle = step.angle; throttle = FP; }
          } else {
            const step = descend(u, fields.centre);
            if (step) { wantAngle = step.angle; throttle = FP; }
          }
        } else if (myHold) {
          const step = descend(u, fields.holds[st.holdIdx]);
          const dHold = Math.hypot(myHold[0] - u.x, myHold[1] - u.y) / FP;
          if (step && dHold > 1.8) { wantAngle = step.angle; throttle = FP; }
        } else {
          const step = descend(u, fields.centre);
          if (step) { wantAngle = step.angle; throttle = FP; }
        }
      }

      if (u.blocked) st.stuck = 10;
      if (st.stuck > 0) {
        st.stuck--;
        if (wantAngle !== null) wantAngle = (wantAngle + 1100) & (FULL - 1);
        throttle = -Math.round(FP * 0.55);
      }

      if (wantAngle !== null && canMove) {
        const d = angDiff(u.heading, wantAngle);
        order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
        if (Math.abs(d) > 1400) throttle = Math.min(throttle, Math.round(FP * 0.15));
        else if (Math.abs(d) > 620) throttle = Math.min(throttle, Math.round(FP * 0.5));
        order.throttle = clamp(Math.round(throttle), -FP, FP);
      } else if (canMove) {
        // holding: keep the thick front armour towards the nearest threat while the gun reloads
        if (target && tDist < 16 && u.reload > 30) {
          const d = angDiff(u.heading, angTo(u.x, u.y, target.x, target.y));
          if (Math.abs(d) > 260) order.steer = clamp(Math.round(d / spec.turnRate * FP), -Math.round(FP * 0.8), Math.round(FP * 0.8));
        }
        order.throttle = 0;
      }

      // ---- guns ----
      if (target && gun.mode === "direct") {
        const shellSpd = gun.shellSpeed / FP;
        let px = target.x, py = target.y;
        for (let i = 0; i < 3; i++) {
          const d = Math.hypot(px - u.x, py - u.y) / FP;
          const ft = d / shellSpd;
          const rad = target.heading / FULL * TAU;
          px = target.x + Math.cos(rad) * target.speed * ft;
          py = target.y + Math.sin(rad) * target.speed * ft;
        }
        order.aimAt = [Math.round(px), Math.round(py)];
        const aimOk = Math.abs(angDiff(u.turret, angTo(u.x, u.y, px, py))) <= gun.aimTolerance * 1.2;
        if (u.reload === 0 && aimOk && inRange && !laneBlocked(u, px, py, myAlive)) {
          if (losClear(u.x, u.y, target.x, target.y, spec.eyeHeight, R.units[target.kind].eyeHeight >> 1)) order.fire = true;
        }
      }
      out.push(order);
    }
    return { units: out };
  },
};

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

// is the straight line from (ax,ay) to (bx,by) free of impassable tiles, with half a tile of margin?
function corridorClear(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const d = Math.hypot(dx, dy) / FP;
  const n = Math.max(2, Math.ceil(d / 0.5));
  const nxv = -dy / (d * FP || 1), nyv = dx / (d * FP || 1);
  for (let i = 1; i <= n; i++) {
    const f = i / n;
    const sx = ax + dx * f, sy = ay + dy * f;
    if (!passAt(tileOf(sx), tileOf(sy))) return false;
    if (i < n) {
      // the hull has a radius: look half a tile to either side
      if (!passAt(tileOf(sx + nxv * FP * 0.45), tileOf(sy + nyv * FP * 0.45))) return false;
      if (!passAt(tileOf(sx - nxv * FP * 0.45), tileOf(sy - nyv * FP * 0.45))) return false;
    }
  }
  return true;
}

function pickFlank(u, o, st) {
  const objs = o.objectives || [];
  let best = st.objIdx ?? -1, bestScore = -1e9;
  for (let i = 0; i < objs.length; i++) {
    const ob = objs[i];
    if (Math.abs(ob.x - midX) < FP * 3 && Math.abs(ob.y - midY) < FP * 3) continue; // skip the centre point
    const d = Math.hypot(ob.x - u.x, ob.y - u.y) / FP;
    let pressure = 0;
    for (const c of o.contacts) {
      const dc = Math.hypot(c.x - ob.x, c.y - ob.y) / FP;
      if (dc < 8) pressure += 1 + (8 - dc) * 0.2;
    }
    if (ob.owner === SD && ob.state === "held") pressure -= 2;
    const s = ob.weight * 2 / (1 + d * 0.05) - pressure * 1.6;
    // hysteresis: keep the current point unless another is clearly better
    const bonus = i === st.objIdx ? 0.8 : 0;
    if (s + bonus > bestScore) { bestScore = s + bonus; best = i; }
  }
  st.objIdx = best;
  return best;
}

function laneBlocked(u, px, py, myAlive) {
  const ax = u.x / FP, ay = u.y / FP, bx = px / FP, by = py / FP;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1) return false;
  for (const f of myAlive) {
    if (f.id === u.id) continue;
    const fx = f.x / FP, fy = f.y / FP;
    const t = ((fx - ax) * dx + (fy - ay) * dy) / len2;
    if (t <= 0.05 || t >= 1.0) continue;
    const qx = ax + dx * t, qy = ay + dy * t;
    if (Math.hypot(fx - qx, fy - qy) < 1.1) return true;
  }
  return false;
}
