
/* 第 11 项 · 半随机地图生成、通航检查、局部重排与存档复原（纯 JS，无外部依赖，Node/浏览器通用） */
'use strict';

const MapGen = (() => {
  const GENERATOR_VERSION = 'gen11-1';
  const SCHEMA_VERSION = 1;
  const MAX_ZONE_RETRIES = 8;

  // 确定性 32 位 PRNG（Mulberry32），每个海区独立派发种子
  function hashSeed(seed, salt) {
    let h = (seed >>> 0) ^ 0x9e3779b9;
    const str = String(salt);
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 0x85ebca6b) >>> 0;
      h = (h ^ (h >>> 13)) >>> 0;
    }
    return h >>> 0;
  }

  function makeRng(seed) {
    let s = seed >>> 0;
    return {
      state: () => s,
      next: () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      range: function (min, max) {
        return min + (max - min) * this.next();
      },
      int: function (min, max) {
        return Math.floor(this.range(min, max + 1));
      }
    };
  }

  const wrapX = (x, width) => ((x % width) + width) % width;
  const deltaX = (a, b, width) => wrapX(b - a + width / 2, width) - width / 2;

  // 射线法判断点是否在闭合多边形内
  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const intersect = ((yi > y) !== (yj > y)) &&
        (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  // 点到线段最短距离
  function distPointToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-12) return Math.hypot(px - ax, py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  // 点到折线最短距离
  function distPointToPolyline(px, py, pts) {
    let best = Infinity;
    for (let i = 1; i < pts.length; i++) {
      const d = distPointToSeg(px, py, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      if (d < best) best = d;
    }
    return best;
  }

  // 点到闭合多边形边界的最短距离
  function distPointToRingEdge(px, py, ring) {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const d = distPointToSeg(px, py, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
    return best;
  }

  function ringBBox(ring) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return { minX, minY, maxX, maxY };
  }

  // 检查圆 (cx, cy, r) 是否完整落在候选海区有效区内（在 ring 内、离边界 >= r、不在 holes 内）
  function circleInsideZone(cx, cy, r, zone) {
    if (!pointInRing(cx, cy, zone.ring)) return false;
    if (distPointToRingEdge(cx, cy, zone.ring) < r) return false;
    for (const hole of (zone.holes || [])) {
      if (pointInRing(cx, cy, hole)) return false;
      if (distPointToRingEdge(cx, cy, hole) < r) return false;
    }
    return true;
  }

  // 检查圆是否与任何固定大陆（含横向相邻世界副本以处理 LAND_08 跨缝岛）碰撞
  function circleClearOfLand(cx, cy, r, world, clearance = 2) {
    const W = world.width;
    const minDist = r + clearance;
    for (const land of world.land) {
      for (const shift of [-W, 0, W]) {
        const px = cx - shift;
        const bb = land._bbox || (land._bbox = ringBBox(land.ring));
        if (px + minDist < bb.minX || px - minDist > bb.maxX || cy + minDist < bb.minY || cy - minDist > bb.maxY) {
          continue;
        }
        if (pointInRing(px, cy, land.ring)) return false;
        if (distPointToRingEdge(px, cy, land.ring) < minDist) return false;
      }
    }
    return true;
  }

  // 检查圆是否与所有 13 条保留航道及 13 座主港泊位安全区分离
  function circleClearOfRoutesAndPorts(cx, cy, r, world) {
    const W = world.width;
    const half = world.reservedHalfWidth || 16;
    const routeClear = r + half;
    for (const leg of world.legs) {
      for (const shift of [-W, 0, W]) {
        const d = distPointToPolyline(cx - shift, cy, leg.points);
        if (d < routeClear) return false;
      }
    }
    const portClear = r + half + 4;
    for (const pid of Object.keys(world.ports)) {
      const p = world.ports[pid];
      const dx = deltaX(cx, p.x, W);
      const dy = cy - p.y;
      if (Math.hypot(dx, dy) < portClear) return false;
    }
    return true;
  }

  // 第 03 项美术组件规格（与 anchors.json 对齐，世界单位换算：8 px = 1 格）
  const ASSET_SPECS = {
    island_01: { sprite: 'island_01.png', surf: 'island_01_surf.png', pxSize: 512, anchorPx: [256, 256], worldRadius: 16 },
    island_02: { sprite: 'island_02.png', surf: 'island_02_surf.png', pxSize: 512, anchorPx: [256, 256], worldRadius: 14 },
    reef_01:   { sprite: 'reef_01.png',   surf: 'reef_01_surf.png',   pxSize: 256, anchorPx: [128, 128], worldRadius: 10 },
    hidden_cove: { sprite: 'island_02.png', surf: 'island_02_surf.png', pxSize: 512, anchorPx: [256, 256], worldRadius: 15 }
  };

  // 每海区预验的备用安全布局（当随机抽样达到上限仍无解时回退使用）
  function buildFallbackForZone(zone, world) {
    const bb = ringBBox(zone.ring);
    const cx = (bb.minX + bb.maxX) / 2;
    const cy = (bb.minY + bb.maxY) / 2;
    // 在网格上搜索一个保证合法的保守点位
    const candidates = [[cx, cy]];
    for (let dy = -60; dy <= 60; dy += 15) {
      for (let dx = -60; dx <= 60; dx += 15) {
        candidates.push([cx + dx, cy + dy]);
      }
    }
    const r = 12;
    for (const [x, y] of candidates) {
      if (circleInsideZone(x, y, r, zone) &&
          circleClearOfLand(x, y, r, world, 2) &&
          circleClearOfRoutesAndPorts(x, y, r, world)) {
        return [{
          id: `SITE_${zone.id}_FB_01`,
          zoneId: zone.id,
          name: `${zone.id}备用补水屿`,
          kind: 'water_island',
          assetId: 'island_01',
          x: Number(x.toFixed(2)),
          y: Number(y.toFixed(2)),
          radius: r,
          rotationDeg: 0,
          scale: 0.75,
          depthPassableDraft: 0,
          services: { freshWater: true, food: false, berth: true },
          fallback: true
        }];
      }
    }
    return [];
  }

  // 根据种子与海区决定本区待放物件模板列表
  // 特别保证：偶数/特定种子在 ZONE_01 区分「有双礁局」与「无双礁局」(F11/F14)
  function zonePlan(zone, rng, seed) {
    const isZone1 = zone.id === 'ZONE_01';
    if (isZone1) {
      const hasDoubleReef = (seed % 2) === 1; // 奇数种子(如 101)有双礁；偶数种子(如 202)无双礁
      if (hasDoubleReef) {
        return [
          { slot: 'REEF_01', name: '双礁', kind: 'reef', assetId: 'reef_01', radius: 10, depthPassableDraft: 2, services: { freshWater: false, food: false, berth: false } },
          { slot: 'WATER_01', name: '淡泉小屿', kind: 'water_island', assetId: 'island_01', radius: 14, depthPassableDraft: 0, services: { freshWater: true, food: false, berth: true } }
        ];
      }
      return [
        { slot: 'WATER_01', name: '东沙补水屿', kind: 'water_island', assetId: 'island_02', radius: 13, depthPassableDraft: 0, services: { freshWater: true, food: false, berth: true } },
        { slot: 'COVE_01', name: '隐苇锚湾', kind: 'hidden_port', assetId: 'hidden_cove', radius: 14, depthPassableDraft: 3, services: { freshWater: true, food: false, berth: true, hiddenHarbor: true } }
      ];
    }
    // 其余海区 ZONE_02 ~ ZONE_06：每区生成 2～3 个可变点（无人岛/补水点、暗礁、隐港）
    const templates = [
      { slot: 'WATER_01', name: `${zone.id}补水屿`, kind: 'water_island', assetId: rng.next() < 0.5 ? 'island_01' : 'island_02', radius: 14, depthPassableDraft: 0, services: { freshWater: true, food: false, berth: true } },
      { slot: 'REEF_01', name: `${zone.id}暗礁群`, kind: 'reef', assetId: 'reef_01', radius: 10, depthPassableDraft: 2, services: { freshWater: false, food: false, berth: false } }
    ];
    if (rng.next() < 0.65) {
      templates.push({ slot: 'COVE_01', name: `${zone.id}隐港`, kind: 'hidden_port', assetId: 'hidden_cove', radius: 14, depthPassableDraft: 3, services: { freshWater: true, food: false, berth: true, hiddenHarbor: true } });
    }
    return templates;
  }

  // 对单局全部落定物件与 13 条保留航道做完整通航校验（支持注入额外障碍物测试 G05）
  function checkNavigability(world, sites, extraObstacles = []) {
    const allSites = Object.values(sites).concat(extraObstacles);
    const W = world.width;
    const half = world.reservedHalfWidth || 16;
    const issues = [];

    // 1. 校验 13 条固定航道（R01~R12 双向环球 + B01 近海首航）未被任何随机障碍侵入缓冲区
    for (const leg of world.legs) {
      for (const s of allSites) {
        const minClear = (s.radius || 10) + half;
        for (const shift of [-W, 0, W]) {
          const d = distPointToPolyline(s.x - shift, s.y, leg.points);
          if (d < minClear) {
            issues.push({
              code: 'ROUTE_BLOCKED',
              legId: leg.id,
              siteId: s.id,
              distance: Number(d.toFixed(2)),
              required: minClear
            });
          }
        }
      }
    }

    // 2. 校验 13 座固定港口泊位与近岸出入口畅通
    for (const pid of Object.keys(world.ports)) {
      const p = world.ports[pid];
      for (const s of allSites) {
        const dx = deltaX(s.x, p.x, W);
        const dy = s.y - p.y;
        const d = Math.hypot(dx, dy);
        const req = (s.radius || 10) + half + 4;
        if (d < req) {
          issues.push({ code: 'PORT_BLOCKED', portId: pid, siteId: s.id, distance: Number(d.toFixed(2)), required: req });
        }
      }
    }

    // 3. 校验船型可达性：沿海艇(draft=2)可走 B01 往返；远洋商船(draft=6)可走 R01~R12 闭环
    const coastalLegs = world.legs.filter(l => l.class === 'coastal');
    const oceanLegs = world.legs.filter(l => l.class !== 'coastal');
    const coastalPass = coastalLegs.every(l => l.depth >= 2 && !issues.some(i => i.legId === l.id));
    const oceanLoopPass = oceanLegs.length === 12 &&
      oceanLegs.every(l => l.depth >= 6 && !issues.some(i => i.legId === l.id));

    return {
      ok: issues.length === 0 && coastalPass && oceanLoopPass,
      coastalPass,
      oceanLoopPass,
      checkedLegs: world.legs.length,
      checkedPorts: Object.keys(world.ports).length,
      checkedSites: allSites.length,
      issues
    };
  }

  // 为单个海区尝试放置；支持注入失败测试钩子 (forceFailZones) 以验证局部重排与回退
  function generateZone(zone, world, seed, options = {}) {
    const forceFail = options.forceFailZones && options.forceFailZones[zone.id] ? options.forceFailZones[zone.id] : 0;
    const bb = ringBBox(zone.ring);
    const baseSeed = hashSeed(seed, zone.id);
    let retries = 0;

    for (let attempt = 0; attempt < MAX_ZONE_RETRIES; attempt++) {
      const rng = makeRng(hashSeed(baseSeed, `try_${attempt}`));
      if (attempt < forceFail) {
        retries++;
        continue; // 模拟本轮抽样通道被堵，触发局部重排
      }

      const plan = zonePlan(zone, rng, seed);
      const placed = [];
      let allPlaced = true;

      for (const spec of plan) {
        let found = null;
        for (let sample = 0; sample < 60; sample++) {
          const x = rng.range(bb.minX + spec.radius, bb.maxX - spec.radius);
          const y = rng.range(bb.minY + spec.radius, bb.maxY - spec.radius);
          if (!circleInsideZone(x, y, spec.radius, zone)) continue;
          if (!circleClearOfLand(x, y, spec.radius, world, 2)) continue;
          if (!circleClearOfRoutesAndPorts(x, y, spec.radius, world)) continue;
          // 与同区已放对象保持至少 10 格通航缝隙
          const overlap = placed.some(o => Math.hypot(o.x - x, o.y - y) < (o.radius + spec.radius + 10));
          if (overlap) continue;

          const rot = spec.kind === 'reef' ? rng.int(0, 359) : rng.int(-25, 25);
          const scale = Number(rng.range(0.85, 1.15).toFixed(2));
          found = {
            id: `SITE_${zone.id}_${spec.slot}`,
            zoneId: zone.id,
            name: spec.name,
            kind: spec.kind,
            assetId: spec.assetId,
            x: Number(x.toFixed(2)),
            y: Number(y.toFixed(2)),
            radius: Number((spec.radius * scale).toFixed(2)),
            rotationDeg: rot,
            scale,
            depthPassableDraft: spec.depthPassableDraft,
            services: Object.assign({}, spec.services),
            fallback: false
          };
          // 缩放后二次复核边界与航道
          if (!circleInsideZone(found.x, found.y, found.radius, zone) ||
              !circleClearOfLand(found.x, found.y, found.radius, world, 2) ||
              !circleClearOfRoutesAndPorts(found.x, found.y, found.radius, world) ||
              placed.some(o => Math.hypot(o.x - found.x, o.y - found.y) < (o.radius + found.radius + 8))) {
            found = null;
            continue;
          }
          break;
        }
        if (!found) { allPlaced = false; break; }
        placed.push(found);
      }

      if (allPlaced) {
        const map = {};
        for (const p of placed) map[p.id] = p;
        const nav = checkNavigability(world, map);
        if (nav.ok) {
          return { sites: placed, retries, usedFallback: false, zoneSeed: baseSeed };
        }
      }
      retries++;
    }

    // 达到重试上限：使用预验备用布局
    const fb = buildFallbackForZone(zone, world);
    const fbMap = {};
    for (const p of fb) fbMap[p.id] = p;
    const nav = checkNavigability(world, fbMap);
    if (!nav.ok || fb.length === 0) {
      throw new Error(`海区 ${zone.id} 局部重排与备用布局均未通过通航检查`);
    }
    return { sites: fb, retries, usedFallback: true, zoneSeed: baseSeed };
  }

  // 生成完整新局布局（与第 01 项 origin.layout 结构对齐）
  function generateWorldLayout(world, worldId, seed, options = {}) {
    if (!world || !world.ports || !world.zones) throw new Error('缺少第 02 项固定世界数据');
    const fixedPorts = {};
    for (const pid of Object.keys(world.ports)) {
      const p = world.ports[pid];
      fixedPorts[pid] = {
        id: pid,
        name: p.name,
        kind: 'port',
        fixed: true,
        landId: p.land || p.landId || null,
        x: p.x,
        y: p.y,
        light: p.light ? [p.light[0], p.light[1]] : null,
        supply: !!p.supply
      };
    }

    const dynamicSites = {};
    const zoneReports = {};
    for (const zone of world.zones) {
      const res = generateZone(zone, world, seed, options);
      zoneReports[zone.id] = {
        zoneSeed: res.zoneSeed,
        retries: res.retries,
        usedFallback: res.usedFallback,
        count: res.sites.length,
        siteIds: res.sites.map(s => s.id)
      };
      for (const s of res.sites) {
        dynamicSites[s.id] = s;
      }
    }

    const navCheck = checkNavigability(world, dynamicSites);
    if (!navCheck.ok) {
      throw new Error('全局通航检查未通过: ' + JSON.stringify(navCheck.issues));
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      worldId,
      seed: seed >>> 0,
      mapVersion: world.version || 'chart02-1',
      generatorVersion: options.generatorVersion || GENERATOR_VERSION,
      fixedPorts,
      sites: dynamicSites,
      zoneReports,
      navCheck
    };
  }

  // 存档序列化与复原：只读存档里落定的 sites 与 fixedPorts，严禁调用生成器重抽（对应 F13）
  function serializeLayout(layout) {
    return JSON.stringify(layout, null, 2);
  }

  function restoreLayout(rawJson, world) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : JSON.parse(JSON.stringify(rawJson));
    if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION || !parsed.sites || !parsed.fixedPorts) {
      throw new Error('布局存档格式无效，拒绝加载');
    }
    // 校验固定主港坐标未被篡改
    for (const pid of Object.keys(world.ports)) {
      const saved = parsed.fixedPorts[pid];
      const base = world.ports[pid];
      if (!saved || Math.abs(saved.x - base.x) > 1e-6 || Math.abs(saved.y - base.y) > 1e-6) {
        throw new Error(`固定主港 ${pid} 坐标与底图不一致`);
      }
    }
    // 保留原 generatorVersion 和全部 sites，哪怕当前代码版本已升级也不重抽
    return {
      restored: true,
      currentEngineGenerator: GENERATOR_VERSION,
      savedGeneratorVersion: parsed.generatorVersion,
      reGenerated: false,
      layout: parsed
    };
  }

  return {
    GENERATOR_VERSION,
    SCHEMA_VERSION,
    MAX_ZONE_RETRIES,
    ASSET_SPECS,
    wrapX,
    deltaX,
    pointInRing,
    distPointToPolyline,
    checkNavigability,
    generateWorldLayout,
    serializeLayout,
    restoreLayout
  };
})();

if (typeof module !== 'undefined') module.exports = MapGen;

/* 第 11 项 · 三层状态隔离（世界实况 / 持久见闻 / 实时视野）与防泄露视图（Node/浏览器通用） */
'use strict';

// 1E.14 船型参数（占位值，待数值书定）：视距倍率/航速倍率随船型，船越好雾散越多。
// 船队覆盖先留数据结构：rig.fleet=[{shipId,type,dx,dy}]，多船视野并集后续接入。
const SHIP_SPECS=[
 {name:'旧沿海艇',vision:.83,speed:.8},
 {name:'双桅快船',vision:1.17,speed:1.2},
 {name:'远洋商船',vision:1.5,speed:1.0}
];
const damageFactor=d=>1-.55*Math.min(1,Math.max(0,d||0)); // 破损降速占位：全损约剩45%
// 1E.14 坐标：经度绕圈 -180~180，纬度南北 -90~90。坐标本身不含地名信息。
const Coord={
 toLonLat(x,y,W,H){return {lon:((x%W)+W)%W/W*360-180,lat:90-y/H*180}},
 toXY(lon,lat,W,H){return {x:(((lon+180)%360)+360)%360/360*W,y:(90-Math.max(-90,Math.min(90,lat)))/180*H}},
 fmt(x,y,W,H){const {lon,lat}=this.toLonLat(x,y,W,H);return (lon<0?'西经 ':'东经 ')+Math.abs(lon).toFixed(1)+'° · '+(lat<0?'南纬 ':'北纬 ')+Math.abs(lat).toFixed(1)+'°'}
};
const FogSystem = (() => {
  // 视距参数：基准 1 格 = 12 世界单位。1E.21 chenjun 实机要求开过处至少一屏：晴昼基数 3 格→12 格（半径144、直径288），浓雾 1 格→4 格（半径48）仍收窄为晴昼 1/3；船型倍率比例不变。
  const GRID_UNIT = 12;

  function wrapX(x, width) { return ((x % width) + width) % width; }
  function deltaX(a, b, width) { return wrapX(b - a + width / 2, width) - width / 2; }
  function distWrap(ax, ay, bx, by, width) {
    return Math.hypot(deltaX(ax, bx, width), by - ay);
  }

  function visionRadius(weather = 'clear', isNight = false, lookout = false, visionFactor = 1) {
    const baseGrid = (weather === 'fog' || isNight) ? 4 : 12;
    const totalGrid = baseGrid + (lookout ? 4 : 0);
    return Math.round(totalGrid * GRID_UNIT * (visionFactor || 1));
  }

  // 创建完整的三层隔离状态
  function createState(world, layout, options = {}) {
    const homePortId = options.homePortId || 'PORT_001';
    const home = layout.fixedPorts[homePortId];
    const actorId = options.actorId || 'H01';

    // 第一层：世界实况（绝不直接暴露给前端/AI）
    const worldTruth = {
      worldId: layout.worldId,
      seed: layout.seed,
      hour: 0,
      weather: 'clear',
      isNight: false,
      ports: JSON.parse(JSON.stringify(layout.fixedPorts)),
      sites: JSON.parse(JSON.stringify(layout.sites)),
      ships: {
        SHIP_001: { id: 'SHIP_001', role: 'player', x: home.x, y: home.y, u: home.x, heading: 0, lookout: false },
        SHIP_NPC_01: { id: 'SHIP_NPC_01', role: 'merchant', name: '过路商船', x: home.x + 28, y: home.y + 8, heading: 0.2 }
      }
    };

    // 第二层：持久见闻（按人物隔离，四级状态：unknown / rumor / chart / visited）
    const knowledge = {
      [actorId]: {
        places: {
          [homePortId]: {
            placeId: homePortId,
            state: 'visited',
            name: home.name,
            x: home.x,
            y: home.y,
            coastSeen: true,
            depthSurveyed: true,
            sourceId: 'HOME',
            sourceLabel: '家乡自幼熟知',
            observedHour: 0,
            receivedHour: 0
          }
        },
        tracks: [[0, home.x, home.y]],
        rumors: [],
        charts: []
      }
    };

    return {
      width: world.width,
      height: world.height,
      actorId,
      worldTruth,
      knowledge
    };
  }

  // 写入口述线索（rumor）：只记粗略方位弧与来源日期，绝不写入精确坐标（对应 F02）
  function addRumor(state, actorId, rumor) {
    const k = state.knowledge[actorId];
    if (!k) throw new Error('未知角色');
    // 同源去重（对应 F06）
    if (k.rumors.some(r => r.sourceId === rumor.sourceId && r.topic === rumor.topic)) {
      return false;
    }
    k.rumors.push({
      id: `RUMOR_${k.rumors.length + 1}`,
      topic: rumor.topic,
      bearingDeg: rumor.bearingDeg,      // 仅粗略方位角
      approxBand: rumor.approxBand,      // 例如 "东南偏南 1～2 日程"
      speaker: rumor.speaker,
      sourceId: rumor.sourceId,
      observedHour: rumor.observedHour,
      receivedHour: state.worldTruth.hour,
      note: rumor.note
    });
    return true;
  }

  // 写入抄来旧图（chart）：虚线+空心锚+制图日期，允许与本局实况不符（如旧图画了已不存在的礁）
  function addChart(state, actorId, chartEntry) {
    const k = state.knowledge[actorId];
    if (!k) throw new Error('未知角色');
    if (k.charts.some(c => c.chartId === chartEntry.chartId)) return false;
    k.charts.push({
      chartId: chartEntry.chartId,
      maker: chartEntry.maker,
      madeDay: chartEntry.madeDay,
      receivedHour: state.worldTruth.hour,
      dashedRoute: chartEntry.dashedRoute || [],
      markedPoints: (chartEntry.markedPoints || []).map(p => ({
        label: p.label,
        x: p.x,
        y: p.y,
        verified: false
      }))
    });
    return true;
  }

  // 推进船只位置并更新实时视野 + 亲历记录（看见地标 coastSeen，但默认未测深 depthSurveyed=false，对应 F03）
  function movePlayerShip(state, x, y, options = {}) {
    const W = state.width;
    const ship = state.worldTruth.ships.SHIP_001;
    ship.u = (typeof options.u === 'number') ? options.u : x;
    ship.x = wrapX(x, W);
    ship.y = y;
    if (typeof options.weather === 'string') state.worldTruth.weather = options.weather;
    if (typeof options.isNight === 'boolean') state.worldTruth.isNight = options.isNight;
    if (typeof options.lookout === 'boolean') ship.lookout = options.lookout;
    if (typeof options.visionFactor === 'number') ship.visionFactor = options.visionFactor;
    if (typeof options.hour === 'number') state.worldTruth.hour = options.hour;

    const k = state.knowledge[state.actorId];
    k.tracks.push([state.worldTruth.hour, ship.x, ship.y]);

    const r = visionRadius(state.worldTruth.weather, state.worldTruth.isNight, ship.lookout, ship.visionFactor);

    // 扫描进入实时视野的固定港口与可变地点 -> 升格为 visited（看见海岸/水面地标，但不自动测深）
    const allTargets = Object.values(state.worldTruth.ports).concat(Object.values(state.worldTruth.sites));
    for (const t of allTargets) {
      const d = distWrap(ship.x, ship.y, t.x, t.y, W);
      if (d <= r + (t.radius || 0)) {
        const existing = k.places[t.id];
        if (!existing || existing.state !== 'visited') {
          k.places[t.id] = {
            placeId: t.id,
            state: 'visited',
            kind: t.kind,
            name: t.name,
            x: t.x,
            y: t.y,
            radius: t.radius || 0,
            assetId: t.assetId || null,
            coastSeen: true,
            depthSurveyed: t.kind === 'port', // 进港确认泊位；海上礁石/隐港未测深前仍为 false (F03)
            sourceId: `SIGHT_${state.worldTruth.hour}`,
            sourceLabel: '亲眼目击',
            observedHour: state.worldTruth.hour,
            receivedHour: state.worldTruth.hour
          };
        }
      }
    }
    return computeLiveVision(state);
  }

  // 手动执行停船测深（需要耗时，只核实当前附近目标的水深，对应 F03）
  function surveyDepth(state, placeId) {
    const k = state.knowledge[state.actorId];
    const p = k.places[placeId];
    if (!p || !p.coastSeen) throw new Error('尚未亲见该地点，无法测深');
    const ship = state.worldTruth.ships.SHIP_001;
    const d = distWrap(ship.x, ship.y, p.x, p.y, state.width);
    if (d > visionRadius('clear', false, false)) throw new Error('距离过远，须靠近后测深');
    const truth = state.worldTruth.sites[placeId] || state.worldTruth.ports[placeId];
    p.depthSurveyed = true;
    p.passableDraft = truth ? (truth.depthPassableDraft ?? 9) : null;
    p.surveyedHour = state.worldTruth.hour;
    return p;
  }

  // 第三层：实时视野（每次动态计算，不进存档；视野外动态船影不输出，对应 F04）
  function computeLiveVision(state) {
    const W = state.width;
    const ship = state.worldTruth.ships.SHIP_001;
    const r = visionRadius(state.worldTruth.weather, state.worldTruth.isNight, ship.lookout, ship.visionFactor);
    const visibleShips = [];
    for (const s of Object.values(state.worldTruth.ships)) {
      if (s.id === ship.id) continue;
      if (distWrap(ship.x, ship.y, s.x, s.y, W) <= r) {
        visibleShips.push({ id: s.id, name: s.name, x: s.x, y: s.y, heading: s.heading });
      }
    }
    return {
      center: [ship.x, ship.y],
      radius: r,
      weather: state.worldTruth.weather,
      isNight: state.worldTruth.isNight,
      lookout: ship.lookout,
      visibleShips
    };
  }

  // 玩家安全视图：严格隔离 worldTruth，绝不包含未探索地点名称/坐标/碰撞体
  function getPlayerView(state, actorId = state.actorId, omitTracks=false) {
    const k = state.knowledge[actorId];
    const live = computeLiveVision(state);
    return {
      hour: state.worldTruth.hour,
      actorId,
      selfShip: {
        x: state.worldTruth.ships.SHIP_001.x,
        y: state.worldTruth.ships.SHIP_001.y,
        u: state.worldTruth.ships.SHIP_001.u
      },
      liveVision: live,
      knownPlaces: JSON.parse(JSON.stringify(k.places)),
      rumors: JSON.parse(JSON.stringify(k.rumors)),
      charts: JSON.parse(JSON.stringify(k.charts)),
      tracks: omitTracks?[]:JSON.parse(JSON.stringify(k.tracks))
    };
  }

  // 地图悬停查询：未知区域绝不泄露任何隐藏港口、岛礁名称或坐标（对应 03 美术手册 & 验收标准）
  function hoverQuery(state, actorId, x, y) {
    const view = getPlayerView(state, actorId);
    const W = state.width;
    for (const p of Object.values(view.knownPlaces)) {
      const hitR = Math.max(12, p.radius || 0);
      if (distWrap(x, y, p.x, p.y, W) <= hitR) {
        return {
          state: 'visited',
          placeId: p.placeId,
          name: p.name,
          coastSeen: p.coastSeen,
          depthSurveyed: p.depthSurveyed,
          observedHour: p.observedHour
        };
      }
    }
    for (const c of view.charts) {
      for (const mp of c.markedPoints) {
        if (distWrap(x, y, mp.x, mp.y, W) <= 12) {
          return {
            state: 'chart',
            label: mp.label,
            maker: c.maker,
            madeDay: c.madeDay,
            verified: mp.verified
          };
        }
      }
    }
    // 即使 (x, y) 恰好命中 worldTruth 里的未知岛礁/隐港，也必须返回 unknown
    return { state: 'unknown', label: '未知海域' };
  }

  // 玩家视角寻路/碰撞预览：只能检查已知障碍物，绝不用 worldTruth 替玩家自动绕过未知礁石
  function previewCollisionOnPlayerChart(state, actorId, x1, y1, x2, y2) {
    const view = getPlayerView(state, actorId);
    const knownHazards = [];
    for (const p of Object.values(view.knownPlaces)) {
      if (p.kind === 'reef' || p.kind === 'water_island') {
        // 简单线段距离检查
        const dx = x2 - x1, dy = y2 - y1;
        const len2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((p.x - x1) * dx + (p.y - y1) * dy) / len2));
        const d = Math.hypot(p.x - (x1 + t * dx), p.y - (y1 + t * dy));
        if (d <= (p.radius || 10)) {
          knownHazards.push(p.placeId);
        }
      }
    }
    return { knownHazards, usesWorldTruth: false };
  }

  return {
    GRID_UNIT,
    visionRadius,
    createState,
    addRumor,
    addChart,
    movePlayerShip,
    surveyDepth,
    computeLiveVision,
    getPlayerView,
    hoverQuery,
    previewCollisionOnPlayerChart
  };
})();

if (typeof module !== 'undefined') module.exports = FogSystem;

const items=[["远洋青靛细涌", "海洋水面", 1024, 1024, "外海低对比底层"], ["内湾薄荷碎光", "海洋水面", 1024, 1024, "苇湾内港水面试色"], ["赭黄细沙岸料", "海岸材质", 1024, 1024, "苇湾的沙岸裁切层"], ["板岩断层岸料", "海岸材质", 1024, 1024, "盐灯埠外岬裁切层"], ["折背双峰", "山脉丘陵", 512, 512, "大块陆地的内陆分水岭"], ["玄武岩火山口", "山脉丘陵", 512, 512, "火山地貌试验区"], ["松杉楔形林", "植被地表", 512, 512, "凉湿陆地林缘"], ["旱草金色坡", "植被地表", 512, 512, "干暖草原"], ["弯豆形淡水湖", "河流湖泊", 512, 512, "低地内陆洼地"], ["叉尾风蚀岛", "岛屿", 512, 512, "可变岛区的湾口辨识测试"], ["双丘细颈岛", "岛屿", 512, 512, "可替换岛区的轮廓测试"], ["斜列三齿礁", "礁石浅滩", 256, 256, "近海礁区"], ["苇湾货栈港标", "港口聚落", 512, 512, "苇湾的海图港标试样"], ["岬顶石烽台", "地标遗迹", 256, 256, "岸上固定航标的试样"], ["风弯海草簇", "地表装饰", 256, 256, "苇湾岸上空隙"], ["浅海纸纹", "海洋水面", 1024, 1024, "近岸通用水面"], ["苇湾共边海岸", "海岸材质", 1024, 1024, "首航支线左幅海岸"], ["盐灯埠共边海岸", "海岸材质", 1024, 1024, "首航支线右幅海岸"], ["圆形松林岛", "岛屿", 512, 512, "可变岛区"], ["弯月沙洲岛", "岛屿", 512, 512, "可变岛区"], ["双礁", "礁石浅滩", 256, 256, "近海双礁事件"], ["圆顶石灯塔", "地标遗迹", 256, 256, "首航两港航标"], ["冷海细冰纹", "海洋水面", 1024, 1024, "寒冷外海"], ["乳蓝潟湖纹", "海洋水面", 1024, 1024, "暖海湾"], ["松绿潮纹", "海洋水面", 1024, 1024, "背风水域"], ["灰蓝长涌", "海洋水面", 1024, 1024, "大洋风带"], ["暗碧碎纹", "海洋水面", 1024, 1024, "外岛水面"], ["茶青河湾", "海洋水面", 1024, 1024, "河海交界"], ["铅灰小浪", "海洋水面", 1024, 1024, "高纬海盆"], ["孔雀青绸纹", "海洋水面", 1024, 1024, "温暖海盆"], ["雾蓝静水", "海洋水面", 1024, 1024, "背风港池"], ["珊瑚砂疏点", "海岸材质", 1024, 1024, "暖海沙岸"], ["珊瑚砂叠层", "海岸材质", 1024, 1024, "暖海沙岸"], ["珊瑚砂团块", "海岸材质", 1024, 1024, "暖海沙岸"], ["珊瑚砂雨蚀", "海岸材质", 1024, 1024, "暖海沙岸"], ["红砾疏点", "海岸材质", 1024, 1024, "干燥高岸"], ["红砾叠层", "海岸材质", 1024, 1024, "干燥高岸"], ["红砾团块", "海岸材质", 1024, 1024, "干燥高岸"], ["红砾雨蚀", "海岸材质", 1024, 1024, "干燥高岸"], ["河泥疏点", "海岸材质", 1024, 1024, "河口岸带"], ["河泥叠层", "海岸材质", 1024, 1024, "河口岸带"], ["河泥团块", "海岸材质", 1024, 1024, "河口岸带"], ["河泥雨蚀", "海岸材质", 1024, 1024, "河口岸带"], ["冰碛疏点", "海岸材质", 1024, 1024, "高纬岸边"], ["冰碛叠层", "海岸材质", 1024, 1024, "高纬岸边"], ["冰碛团块", "海岸材质", 1024, 1024, "高纬岸边"], ["冰碛雨蚀", "海岸材质", 1024, 1024, "高纬岸边"], ["黑火山砂疏点", "海岸材质", 1024, 1024, "火山海岸"], ["黑火山砂叠层", "海岸材质", 1024, 1024, "火山海岸"], ["黑火山砂团块", "海岸材质", 1024, 1024, "火山海岸"], ["黑火山砂雨蚀", "海岸材质", 1024, 1024, "火山海岸"], ["灰白石灰岩疏点", "海岸材质", 1024, 1024, "石灰岩海岸"], ["灰白石灰岩叠层", "海岸材质", 1024, 1024, "石灰岩海岸"], ["灰白石灰岩团块", "海岸材质", 1024, 1024, "石灰岩海岸"], ["灰白石灰岩雨蚀", "海岸材质", 1024, 1024, "石灰岩海岸"], ["绿苔岩疏点", "海岸材质", 1024, 1024, "潮湿迎风岸"], ["绿苔岩叠层", "海岸材质", 1024, 1024, "潮湿迎风岸"], ["绿苔岩团块", "海岸材质", 1024, 1024, "潮湿迎风岸"], ["绿苔岩雨蚀", "海岸材质", 1024, 1024, "潮湿迎风岸"], ["云母砂疏点", "海岸材质", 1024, 1024, "避风细砂湾"], ["云母砂叠层", "海岸材质", 1024, 1024, "避风细砂湾"], ["云母砂团块", "海岸材质", 1024, 1024, "避风细砂湾"], ["云母砂雨蚀", "海岸材质", 1024, 1024, "避风细砂湾"], ["白雪孤峰", "山脉丘陵", 512, 512, "寒冷高地"], ["白雪曲脊", "山脉丘陵", 512, 512, "寒冷高地"], ["白雪山口", "山脉丘陵", 512, 512, "寒冷高地"], ["白雪台地", "山脉丘陵", 512, 512, "寒冷高地"], ["棕红孤峰", "山脉丘陵", 512, 512, "干热山地"], ["棕红曲脊", "山脉丘陵", 512, 512, "干热山地"], ["棕红山口", "山脉丘陵", 512, 512, "干热山地"], ["棕红台地", "山脉丘陵", 512, 512, "干热山地"], ["青黛孤峰", "山脉丘陵", 512, 512, "温润内陆"], ["青黛曲脊", "山脉丘陵", 512, 512, "温润内陆"], ["青黛山口", "山脉丘陵", 512, 512, "温润内陆"], ["青黛台地", "山脉丘陵", 512, 512, "温润内陆"], ["灰岩孤峰", "山脉丘陵", 512, 512, "高原边缘"], ["灰岩曲脊", "山脉丘陵", 512, 512, "高原边缘"], ["灰岩山口", "山脉丘陵", 512, 512, "高原边缘"], ["灰岩台地", "山脉丘陵", 512, 512, "高原边缘"], ["砂金孤峰", "山脉丘陵", 512, 512, "半荒漠高地"], ["砂金曲脊", "山脉丘陵", 512, 512, "半荒漠高地"], ["砂金山口", "山脉丘陵", 512, 512, "半荒漠高地"], ["砂金台地", "山脉丘陵", 512, 512, "半荒漠高地"], ["黑熔岩曲脊", "山脉丘陵", 512, 512, "火山带"], ["黑熔岩山口", "山脉丘陵", 512, 512, "火山带"], ["黑熔岩台地", "山脉丘陵", 512, 512, "火山带"], ["紫页岩孤峰", "山脉丘陵", 512, 512, "古老山地"], ["紫页岩曲脊", "山脉丘陵", 512, 512, "古老山地"], ["紫页岩山口", "山脉丘陵", 512, 512, "古老山地"], ["紫页岩台地", "山脉丘陵", 512, 512, "古老山地"], ["草被曲脊", "山脉丘陵", 512, 512, "丘陵地带"], ["草被山口", "山脉丘陵", 512, 512, "丘陵地带"], ["草被台地", "山脉丘陵", 512, 512, "丘陵地带"], ["霜褐孤峰", "山脉丘陵", 512, 512, "冻原边缘"], ["霜褐曲脊", "山脉丘陵", 512, 512, "冻原边缘"], ["霜褐山口", "山脉丘陵", 512, 512, "冻原边缘"], ["霜褐台地", "山脉丘陵", 512, 512, "冻原边缘"], ["铜绿孤峰", "山脉丘陵", 512, 512, "矿脉山地"], ["铜绿曲脊", "山脉丘陵", 512, 512, "矿脉山地"], ["铜绿山口", "山脉丘陵", 512, 512, "矿脉山地"], ["铜绿台地", "山脉丘陵", 512, 512, "矿脉山地"], ["深苔针林密片", "植被地表", 512, 512, "凉湿坡地"], ["深苔针林疏带", "植被地表", 512, 512, "凉湿坡地"], ["深苔针林弯缘", "植被地表", 512, 512, "凉湿坡地"], ["深苔针林散斑", "植被地表", 512, 512, "凉湿坡地"], ["黄叶阔林密片", "植被地表", 512, 512, "温带河谷"], ["黄叶阔林疏带", "植被地表", 512, 512, "温带河谷"], ["黄叶阔林弯缘", "植被地表", 512, 512, "温带河谷"], ["黄叶阔林散斑", "植被地表", 512, 512, "温带河谷"], ["矮棕林密片", "植被地表", 512, 512, "湿热低地"], ["矮棕林疏带", "植被地表", 512, 512, "湿热低地"], ["矮棕林弯缘", "植被地表", 512, 512, "湿热低地"], ["矮棕林散斑", "植被地表", 512, 512, "湿热低地"], ["滨岸灌丛密片", "植被地表", 512, 512, "临海陆侧"], ["滨岸灌丛疏带", "植被地表", 512, 512, "临海陆侧"], ["滨岸灌丛弯缘", "植被地表", 512, 512, "临海陆侧"], ["滨岸灌丛散斑", "植被地表", 512, 512, "临海陆侧"], ["石楠原密片", "植被地表", 512, 512, "酸性高地"], ["石楠原疏带", "植被地表", 512, 512, "酸性高地"], ["石楠原弯缘", "植被地表", 512, 512, "酸性高地"], ["石楠原散斑", "植被地表", 512, 512, "酸性高地"], ["水草甸密片", "植被地表", 512, 512, "淡水湖缘"], ["水草甸疏带", "植被地表", 512, 512, "淡水湖缘"], ["水草甸弯缘", "植被地表", 512, 512, "淡水湖缘"], ["水草甸散斑", "植被地表", 512, 512, "淡水湖缘"], ["芦苇荡密片", "植被地表", 512, 512, "内陆湿地"], ["芦苇荡疏带", "植被地表", 512, 512, "内陆湿地"], ["芦苇荡弯缘", "植被地表", 512, 512, "内陆湿地"], ["芦苇荡散斑", "植被地表", 512, 512, "内陆湿地"], ["红土疏林密片", "植被地表", 512, 512, "干暖平原"], ["红土疏林疏带", "植被地表", 512, 512, "干暖平原"], ["红土疏林弯缘", "植被地表", 512, 512, "干暖平原"], ["红土疏林散斑", "植被地表", 512, 512, "干暖平原"], ["金沙丘密片", "植被地表", 512, 512, "干旱沙地"], ["金沙丘疏带", "植被地表", 512, 512, "干旱沙地"], ["金沙丘弯缘", "植被地表", 512, 512, "干旱沙地"], ["盐漠密片", "植被地表", 512, 512, "内陆盐盆"], ["盐漠疏带", "植被地表", 512, 512, "内陆盐盆"], ["盐漠弯缘", "植被地表", 512, 512, "内陆盐盆"], ["盐漠散斑", "植被地表", 512, 512, "内陆盐盆"], ["浅雪原密片", "植被地表", 512, 512, "北部冻原"], ["浅雪原疏带", "植被地表", 512, 512, "北部冻原"], ["浅雪原弯缘", "植被地表", 512, 512, "北部冻原"], ["黑石苔原密片", "植被地表", 512, 512, "寒凉碎石带"], ["黑石苔原疏带", "植被地表", 512, 512, "寒凉碎石带"], ["黑石苔原弯缘", "植被地表", 512, 512, "寒凉碎石带"], ["黑石苔原散斑", "植被地表", 512, 512, "寒凉碎石带"], ["镜面圆湖", "河流湖泊", 512, 512, "高原湖盆"], ["狭长冰湖", "河流湖泊", 512, 512, "冰川谷底"], ["盐花浅湖", "河流湖泊", 512, 512, "内陆干盆"], ["青石直河段", "河流湖泊", 512, 512, "山麓内河"], ["青石右弯河段", "河流湖泊", 512, 512, "山麓内河"], ["青石合流段", "河流湖泊", 512, 512, "山麓内河"], ["青石泉源段", "河流湖泊", 512, 512, "山麓内河"], ["红壤直河段", "河流湖泊", 512, 512, "红土河谷"], ["红壤右弯河段", "河流湖泊", 512, 512, "红土河谷"], ["红壤合流段", "河流湖泊", 512, 512, "红土河谷"], ["红壤泉源段", "河流湖泊", 512, 512, "红土河谷"], ["柳岸直河段", "河流湖泊", 512, 512, "温带平原"], ["柳岸右弯河段", "河流湖泊", 512, 512, "温带平原"], ["柳岸合流段", "河流湖泊", 512, 512, "温带平原"], ["柳岸泉源段", "河流湖泊", 512, 512, "温带平原"], ["冻土直河段", "河流湖泊", 512, 512, "北方冻土河谷"], ["冻土右弯河段", "河流湖泊", 512, 512, "北方冻土河谷"], ["冻土合流段", "河流湖泊", 512, 512, "北方冻土河谷"], ["冻土泉源段", "河流湖泊", 512, 512, "北方冻土河谷"], ["雨林直河段", "河流湖泊", 512, 512, "湿热谷地"], ["雨林右弯河段", "河流湖泊", 512, 512, "湿热谷地"], ["雨林合流段", "河流湖泊", 512, 512, "湿热谷地"], ["雨林泉源段", "河流湖泊", 512, 512, "湿热谷地"], ["针叶盾岛", "岛屿", 512, 512, "凉湿海区"], ["针叶钩岛", "岛屿", 512, 512, "凉湿海区"], ["针叶三岬岛", "岛屿", 512, 512, "凉湿海区"], ["针叶梭岛", "岛屿", 512, 512, "凉湿海区"], ["金砂盾岛", "岛屿", 512, 512, "温暖沙洲带"], ["金砂钩岛", "岛屿", 512, 512, "温暖沙洲带"], ["金砂三岬岛", "岛屿", 512, 512, "温暖沙洲带"], ["金砂梭岛", "岛屿", 512, 512, "温暖沙洲带"], ["红崖盾岛", "岛屿", 512, 512, "干热近海"], ["红崖钩岛", "岛屿", 512, 512, "干热近海"], ["红崖三岬岛", "岛屿", 512, 512, "干热近海"], ["红崖梭岛", "岛屿", 512, 512, "干热近海"], ["黑岩盾岛", "岛屿", 512, 512, "火山海域"], ["黑岩钩岛", "岛屿", 512, 512, "火山海域"], ["黑岩三岬岛", "岛屿", 512, 512, "火山海域"], ["黑岩梭岛", "岛屿", 512, 512, "火山海域"], ["雪岭盾岛", "岛屿", 512, 512, "寒冷岛弧"], ["雪岭钩岛", "岛屿", 512, 512, "寒冷岛弧"], ["雪岭三岬岛", "岛屿", 512, 512, "寒冷岛弧"], ["雪岭梭岛", "岛屿", 512, 512, "寒冷岛弧"], ["珊瑚盾岛", "岛屿", 512, 512, "暖水浅海"], ["珊瑚钩岛", "岛屿", 512, 512, "暖水浅海"], ["珊瑚三岬岛", "岛屿", 512, 512, "暖水浅海"], ["珊瑚梭岛", "岛屿", 512, 512, "暖水浅海"], ["棕榈盾岛", "岛屿", 512, 512, "热带背风海"], ["棕榈钩岛", "岛屿", 512, 512, "热带背风海"], ["棕榈三岬岛", "岛屿", 512, 512, "热带背风海"], ["棕榈梭岛", "岛屿", 512, 512, "热带背风海"], ["泥滩盾岛", "岛屿", 512, 512, "大河外海"], ["泥滩钩岛", "岛屿", 512, 512, "大河外海"], ["泥滩三岬岛", "岛屿", 512, 512, "大河外海"], ["泥滩梭岛", "岛屿", 512, 512, "大河外海"], ["白岩盾岛", "岛屿", 512, 512, "石灰岩群岛"], ["白岩钩岛", "岛屿", 512, 512, "石灰岩群岛"], ["白岩三岬岛", "岛屿", 512, 512, "石灰岩群岛"], ["白岩梭岛", "岛屿", 512, 512, "石灰岩群岛"], ["雾紫盾岛", "岛屿", 512, 512, "凉海岩岸"], ["雾紫钩岛", "岛屿", 512, 512, "凉海岩岸"], ["雾紫三岬岛", "岛屿", 512, 512, "凉海岩岸"], ["雾紫梭岛", "岛屿", 512, 512, "凉海岩岸"], ["灌木盾岛", "岛屿", 512, 512, "季风海区"], ["灌木钩岛", "岛屿", 512, 512, "季风海区"], ["灌木三岬岛", "岛屿", 512, 512, "季风海区"], ["灌木梭岛", "岛屿", 512, 512, "季风海区"], ["风沙盾岛", "岛屿", 512, 512, "干风洋面"], ["风沙钩岛", "岛屿", 512, 512, "干风洋面"], ["风沙三岬岛", "岛屿", 512, 512, "干风洋面"], ["风沙梭岛", "岛屿", 512, 512, "干风洋面"], ["碧苔盾岛", "岛屿", 512, 512, "多雨高纬海区"], ["碧苔钩岛", "岛屿", 512, 512, "多雨高纬海区"], ["碧苔三岬岛", "岛屿", 512, 512, "多雨高纬海区"], ["碧苔梭岛", "岛屿", 512, 512, "多雨高纬海区"], ["石柱盾岛", "岛屿", 512, 512, "断裂岛带"], ["石柱钩岛", "岛屿", 512, 512, "断裂岛带"], ["石柱三岬岛", "岛屿", 512, 512, "断裂岛带"], ["石柱梭岛", "岛屿", 512, 512, "断裂岛带"], ["青灰孤牙", "礁石浅滩", 256, 256, "冷水近岸"], ["青灰缺口环礁", "礁石浅滩", 256, 256, "冷水近岸"], ["青灰狭长浅脊", "礁石浅滩", 256, 256, "冷水近岸"], ["青灰阶梯礁", "礁石浅滩", 256, 256, "冷水近岸"], ["锈红孤牙", "礁石浅滩", 256, 256, "干热近岸"], ["锈红缺口环礁", "礁石浅滩", 256, 256, "干热近岸"], ["锈红狭长浅脊", "礁石浅滩", 256, 256, "干热近岸"], ["锈红阶梯礁", "礁石浅滩", 256, 256, "干热近岸"], ["墨黑孤牙", "礁石浅滩", 256, 256, "火山浅海"], ["墨黑缺口环礁", "礁石浅滩", 256, 256, "火山浅海"], ["墨黑狭长浅脊", "礁石浅滩", 256, 256, "火山浅海"], ["墨黑阶梯礁", "礁石浅滩", 256, 256, "火山浅海"], ["骨白孤牙", "礁石浅滩", 256, 256, "暖水礁区"], ["骨白缺口环礁", "礁石浅滩", 256, 256, "暖水礁区"], ["骨白狭长浅脊", "礁石浅滩", 256, 256, "暖水礁区"], ["骨白阶梯礁", "礁石浅滩", 256, 256, "暖水礁区"], ["灰金孤牙", "礁石浅滩", 256, 256, "沙岸外缘"], ["灰金缺口环礁", "礁石浅滩", 256, 256, "沙岸外缘"], ["灰金狭长浅脊", "礁石浅滩", 256, 256, "沙岸外缘"], ["灰金阶梯礁", "礁石浅滩", 256, 256, "沙岸外缘"], ["苔绿孤牙", "礁石浅滩", 256, 256, "背风浅湾"], ["苔绿缺口环礁", "礁石浅滩", 256, 256, "背风浅湾"], ["苔绿狭长浅脊", "礁石浅滩", 256, 256, "背风浅湾"], ["苔绿阶梯礁", "礁石浅滩", 256, 256, "背风浅湾"], ["紫褐孤牙", "礁石浅滩", 256, 256, "狭窄水道"], ["紫褐缺口环礁", "礁石浅滩", 256, 256, "狭窄水道"], ["紫褐狭长浅脊", "礁石浅滩", 256, 256, "狭窄水道"], ["紫褐阶梯礁", "礁石浅滩", 256, 256, "狭窄水道"], ["盐灯埠晒场港标", "港口聚落", 512, 512, "盐灯埠的候选海图港标"], ["杉木渔村", "港口聚落", 512, 512, "凉海港口"], ["杉木商埠", "港口聚落", 512, 512, "凉海港口"], ["杉木船坞", "港口聚落", 512, 512, "凉海港口"], ["杉木驿站", "港口聚落", 512, 512, "凉海港口"], ["夯土渔村", "港口聚落", 512, 512, "干热海湾"], ["夯土商埠", "港口聚落", 512, 512, "干热海湾"], ["夯土船坞", "港口聚落", 512, 512, "干热海湾"], ["夯土驿站", "港口聚落", 512, 512, "干热海湾"], ["青瓦渔村", "港口聚落", 512, 512, "温带河口"], ["青瓦商埠", "港口聚落", 512, 512, "温带河口"], ["青瓦船坞", "港口聚落", 512, 512, "温带河口"], ["青瓦驿站", "港口聚落", 512, 512, "温带河口"], ["椰叶渔村", "港口聚落", 512, 512, "热带群岛"], ["椰叶商埠", "港口聚落", 512, 512, "热带群岛"], ["椰叶船坞", "港口聚落", 512, 512, "热带群岛"], ["椰叶驿站", "港口聚落", 512, 512, "热带群岛"], ["白石渔村", "港口聚落", 512, 512, "暖海石岸"], ["白石商埠", "港口聚落", 512, 512, "暖海石岸"], ["白石船坞", "港口聚落", 512, 512, "暖海石岸"], ["白石驿站", "港口聚落", 512, 512, "暖海石岸"], ["暗板渔村", "港口聚落", 512, 512, "迎风高纬海岸"], ["暗板商埠", "港口聚落", 512, 512, "迎风高纬海岸"], ["暗板船坞", "港口聚落", 512, 512, "迎风高纬海岸"], ["暗板驿站", "港口聚落", 512, 512, "迎风高纬海岸"], ["竹篾渔村", "港口聚落", 512, 512, "湿润三角洲"], ["竹篾商埠", "港口聚落", 512, 512, "湿润三角洲"], ["竹篾船坞", "港口聚落", 512, 512, "湿润三角洲"], ["竹篾驿站", "港口聚落", 512, 512, "湿润三角洲"], ["断桅沉船", "地标遗迹", 256, 256, "水面可发现物"], ["空心石拱", "地标遗迹", 256, 256, "岸侧地标"], ["风蚀石柱苔痕", "地标遗迹", 256, 256, "海岬陆侧"], ["风蚀石柱沙埋", "地标遗迹", 256, 256, "海岬陆侧"], ["风蚀石柱霜封", "地标遗迹", 256, 256, "海岬陆侧"], ["风蚀石柱焦痕", "地标遗迹", 256, 256, "海岬陆侧"], ["残墙苔痕", "地标遗迹", 256, 256, "无人岛内陆"], ["残墙沙埋", "地标遗迹", 256, 256, "无人岛内陆"], ["残墙霜封", "地标遗迹", 256, 256, "无人岛内陆"], ["残墙焦痕", "地标遗迹", 256, 256, "无人岛内陆"], ["废井苔痕", "地标遗迹", 256, 256, "淡水遗迹"], ["废井沙埋", "地标遗迹", 256, 256, "淡水遗迹"], ["废井霜封", "地标遗迹", 256, 256, "淡水遗迹"], ["废井焦痕", "地标遗迹", 256, 256, "淡水遗迹"], ["瞭望木架苔痕", "地标遗迹", 256, 256, "山脊观测点"], ["瞭望木架沙埋", "地标遗迹", 256, 256, "山脊观测点"], ["瞭望木架霜封", "地标遗迹", 256, 256, "山脊观测点"], ["瞭望木架焦痕", "地标遗迹", 256, 256, "山脊观测点"], ["旧货堆苔痕", "地标遗迹", 256, 256, "岸上遗落物"], ["旧货堆沙埋", "地标遗迹", 256, 256, "岸上遗落物"], ["旧货堆霜封", "地标遗迹", 256, 256, "岸上遗落物"], ["旧货堆焦痕", "地标遗迹", 256, 256, "岸上遗落物"], ["翻覆小艇苔痕", "地标遗迹", 256, 256, "搁浅事件点"], ["翻覆小艇沙埋", "地标遗迹", 256, 256, "搁浅事件点"], ["翻覆小艇霜封", "地标遗迹", 256, 256, "搁浅事件点"], ["翻覆小艇焦痕", "地标遗迹", 256, 256, "搁浅事件点"], ["石阶苔痕", "地标遗迹", 256, 256, "遗址入口"], ["石阶沙埋", "地标遗迹", 256, 256, "遗址入口"], ["石阶霜封", "地标遗迹", 256, 256, "遗址入口"], ["石阶焦痕", "地标遗迹", 256, 256, "遗址入口"], ["路碑苔痕", "地标遗迹", 256, 256, "旧路节点"], ["路碑沙埋", "地标遗迹", 256, 256, "旧路节点"], ["路碑霜封", "地标遗迹", 256, 256, "旧路节点"], ["路碑焦痕", "地标遗迹", 256, 256, "旧路节点"], ["废索桥塔苔痕", "地标遗迹", 256, 256, "河谷遗迹"], ["废索桥塔沙埋", "地标遗迹", 256, 256, "河谷遗迹"], ["废索桥塔霜封", "地标遗迹", 256, 256, "河谷遗迹"], ["废索桥塔焦痕", "地标遗迹", 256, 256, "河谷遗迹"], ["盐袋麻绳", "地表装饰", 256, 256, "盐灯埠港标旁"], ["圆砾单簇", "地表装饰", 256, 256, "干河床"], ["圆砾双簇", "地表装饰", 256, 256, "干河床"], ["圆砾弧列", "地表装饰", 256, 256, "干河床"], ["圆砾散落", "地表装饰", 256, 256, "干河床"], ["蕨丛单簇", "地表装饰", 256, 256, "潮湿林下"], ["蕨丛双簇", "地表装饰", 256, 256, "潮湿林下"], ["蕨丛弧列", "地表装饰", 256, 256, "潮湿林下"], ["蕨丛散落", "地表装饰", 256, 256, "潮湿林下"], ["矮蒿单簇", "地表装饰", 256, 256, "旱坡"], ["矮蒿双簇", "地表装饰", 256, 256, "旱坡"], ["矮蒿弧列", "地表装饰", 256, 256, "旱坡"], ["矮蒿散落", "地表装饰", 256, 256, "旱坡"], ["针叶落枝单簇", "地表装饰", 256, 256, "针林边缘"], ["针叶落枝双簇", "地表装饰", 256, 256, "针林边缘"], ["针叶落枝弧列", "地表装饰", 256, 256, "针林边缘"], ["针叶落枝散落", "地表装饰", 256, 256, "针林边缘"], ["白珊瑚枝单簇", "地表装饰", 256, 256, "暖海滩顶"], ["白珊瑚枝双簇", "地表装饰", 256, 256, "暖海滩顶"], ["白珊瑚枝弧列", "地表装饰", 256, 256, "暖海滩顶"], ["白珊瑚枝散落", "地表装饰", 256, 256, "暖海滩顶"], ["枯木段单簇", "地表装饰", 256, 256, "林地空缺"], ["枯木段双簇", "地表装饰", 256, 256, "林地空缺"], ["枯木段弧列", "地表装饰", 256, 256, "林地空缺"], ["枯木段散落", "地表装饰", 256, 256, "林地空缺"], ["浮木单簇", "地表装饰", 256, 256, "岸上潮线内侧"], ["浮木双簇", "地表装饰", 256, 256, "岸上潮线内侧"], ["浮木弧列", "地表装饰", 256, 256, "岸上潮线内侧"], ["浮木散落", "地表装饰", 256, 256, "岸上潮线内侧"], ["盐晶单簇", "地表装饰", 256, 256, "盐碱地"], ["盐晶双簇", "地表装饰", 256, 256, "盐碱地"], ["盐晶弧列", "地表装饰", 256, 256, "盐碱地"], ["盐晶散落", "地表装饰", 256, 256, "盐碱地"], ["碎瓦单簇", "地表装饰", 256, 256, "旧港遗址"], ["碎瓦双簇", "地表装饰", 256, 256, "旧港遗址"], ["碎瓦弧列", "地表装饰", 256, 256, "旧港遗址"], ["碎瓦散落", "地表装饰", 256, 256, "旧港遗址"], ["风滚草单簇", "地表装饰", 256, 256, "干草原"], ["风滚草双簇", "地表装饰", 256, 256, "干草原"], ["风滚草弧列", "地表装饰", 256, 256, "干草原"], ["风滚草散落", "地表装饰", 256, 256, "干草原"], ["雪块单簇", "地表装饰", 256, 256, "寒地"], ["雪块双簇", "地表装饰", 256, 256, "寒地"], ["雪块弧列", "地表装饰", 256, 256, "寒地"], ["雪块散落", "地表装饰", 256, 256, "寒地"], ["芦花单簇", "地表装饰", 256, 256, "内湾湿地"], ["芦花双簇", "地表装饰", 256, 256, "内湾湿地"], ["芦花弧列", "地表装饰", 256, 256, "内湾湿地"], ["芦花散落", "地表装饰", 256, 256, "内湾湿地"]], marks=[[363, 624, 114, 9, ""], [363, 538, 124, 19, ""], [300, 3300, 128, 29, ""], [363, 478, 140, 8, ""], [363, 3254, 140, 18, ""], [365, 522, 144, 10, ""], [363, 3326, 142, 15, ""], [366, 496, 154, 12, ""], [365, 3164, 160, 9, ""], [365, 454, 170, 9, ""], [365, 2358, 166, 18, ""], [363, 5000, 168, 14, ""], [364, 5062, 184, 12, ""], [364, 4992, 188, 13, ""], [366, 3322, 190, 13, ""], [365, 3336, 196, 10, ""], [365, 3122, 194, 20, ""], [297, 736, 196, 17, ""], [366, 1516, 196, 19, ""], [365, 5086, 202, 9, ""], [363, 438, 204, 8, ""], [366, 6460, 206, 8, ""], [363, 654, 208, 12, ""], [307, 2414, 202, 32, ""], [366, 366, 214, 9, ""], [304, 3146, 206, 27, ""], [366, 3336, 212, 15, ""], [364, 4956, 214, 13, ""], [365, 1484, 218, 11, ""], [365, 6482, 218, 13, ""], [365, 1406, 218, 13, ""], [366, 5026, 220, 10, ""], [364, 5056, 222, 8, ""], [363, 3364, 220, 21, ""], [365, 2370, 228, 10, ""], [363, 634, 224, 19, ""], [366, 3098, 230, 9, ""], [366, 2438, 230, 20, ""], [359, 1274, 232, 18, ""], [365, 3410, 238, 14, ""], [290, 4924, 234, 28, ""], [340, 2938, 242, 12, ""], [93, 3232, 200, 98, ""], [365, 2578, 244, 11, ""], [364, 4888, 240, 20, ""], [366, 5042, 248, 9, ""], [365, 2504, 248, 13, ""], [66, 556, 206, 100, ""], [314, 4956, 246, 26, ""], [361, 2914, 250, 18, ""], [363, 1246, 256, 9, ""], [365, 2488, 262, 12, ""], [364, 1188, 262, 15, ""], [365, 1218, 264, 11, ""], [364, 2354, 266, 10, ""], [364, 398, 264, 14, ""], [352, 2742, 266, 17, ""], [329, 2902, 270, 9, ""], [364, 3072, 268, 13, ""], [103, 1548, 252, 47, ""], [363, 1604, 274, 8, ""], [330, 5732, 274, 13, ""], [366, 5578, 278, 9, ""], [363, 372, 274, 19, ""], [293, 4876, 276, 18, ""], [365, 2474, 282, 9, ""], [354, 5754, 278, 19, ""], [329, 2786, 280, 15, ""], [67, 674, 254, 69, ""], [365, 2688, 282, 17, ""], [366, 3072, 286, 11, ""], [333, 3468, 286, 13, ""], [363, 4922, 282, 21, ""], [366, 2538, 284, 19, ""], [328, 2868, 290, 9, ""], [327, 7136, 286, 19, ""], [366, 2494, 294, 9, ""], [364, 4894, 290, 18, ""], [364, 2650, 294, 11, ""], [364, 3400, 298, 9, ""], [365, 3418, 296, 14, ""], [363, 5550, 294, 21, ""], [366, 2910, 296, 19, ""], [363, 7096, 298, 16, ""], [365, 6534, 296, 21, ""], [364, 2518, 302, 11, ""], [304, 5624, 296, 24, ""], [366, 732, 298, 20, ""], [350, 4824, 302, 20, ""], [64, 1336, 270, 85, ""], [363, 1112, 304, 19, ""], [365, 1144, 304, 19, ""], [364, 4878, 306, 20, ""], [366, 420, 308, 19, ""], [365, 3034, 310, 17, ""], [352, 2776, 310, 18, ""], [366, 1672, 314, 12, ""], [363, 2962, 316, 12, ""], [95, 3162, 272, 105, ""], [352, 7052, 318, 13, ""], [366, 2456, 316, 18, ""], [366, 5518, 318, 14, ""], [350, 4838, 320, 12, ""], [366, 2756, 320, 13, ""], [340, 4536, 318, 18, ""], [364, 3216, 320, 15, ""], [318, 698, 316, 26, ""], [336, 4786, 322, 17, ""], [294, 5552, 320, 22, ""], [365, 2418, 326, 18, ""], [92, 476, 288, 97, ""], [306, 2622, 320, 33, ""], [120, 1740, 314, 47, ""], [366, 724, 328, 19, ""], [67, 5070, 308, 62, ""], [363, 7078, 330, 20, ""], [365, 4658, 332, 17, ""], [352, 3698, 334, 13, ""], [353, 3632, 336, 11, ""], [364, 2596, 334, 18, ""], [323, 870, 338, 10, ""], [93, 5686, 310, 69, ""], [353, 2806, 342, 10, ""], [363, 5168, 338, 20, ""], [326, 4464, 342, 16, ""], [366, 3192, 342, 19, ""], [67, 778, 320, 64, ""], [331, 4520, 344, 17, ""], [364, 4610, 344, 17, ""], [348, 228, 348, 14, ""], [364, 6550, 346, 21, ""], [364, 5148, 352, 9, ""], [364, 5108, 352, 10, ""], [324, 3904, 350, 15, ""], [66, 1478, 310, 96, ""], [364, 4890, 350, 16, ""], [119, 324, 338, 45, ""], [329, 2906, 354, 14, ""], [66, 4982, 310, 104, ""], [364, 808, 356, 13, ""], [338, 2822, 354, 18, ""], [313, 5726, 348, 32, ""], [366, 702, 358, 12, ""], [103, 4710, 340, 49, ""], [295, 5572, 354, 27, ""], [364, 262, 360, 17, ""], [340, 3876, 360, 20, ""], [341, 1722, 364, 14, ""], [365, 5132, 366, 10, ""], [365, 2860, 364, 15, ""], [364, 4914, 368, 8, ""], [332, 6408, 368, 11, ""], [363, 3714, 366, 17, ""], [366, 832, 366, 18, ""], [306, 398, 366, 22, ""], [363, 3562, 370, 15, ""], [323, 6996, 374, 8, ""], [361, 3824, 368, 20, ""], [328, 4458, 372, 14, ""], [365, 422, 374, 10, ""], [338, 4502, 370, 18, ""], [64, 1610, 338, 91, ""], [92, 3338, 344, 81, ""], [363, 7034, 376, 17, ""], [312, 222, 372, 27, ""], [338, 6916, 378, 15, ""], [64, 1138, 354, 65, ""], [295, 2632, 372, 29, ""], [328, 3796, 380, 13, ""], [93, 3506, 354, 66, ""], [365, 7076, 378, 18, ""], [337, 7140, 380, 15, ""], [325, 6836, 382, 14, ""], [299, 7104, 376, 27, ""], [67, 6490, 348, 87, ""], [364, 902, 382, 20, ""], [363, 3866, 388, 10, ""], [364, 5750, 390, 17, ""], [312, 5364, 384, 31, ""], [95, 2508, 368, 66, ""], [290, 822, 390, 23, ""], [338, 940, 396, 14, ""], [364, 866, 400, 8, ""], [330, 1694, 398, 12, ""], [92, 1270, 368, 75, ""], [365, 1562, 400, 15, ""], [366, 1644, 400, 17, ""], [359, 6898, 402, 13, ""], [355, 7218, 404, 11, ""], [363, 1674, 402, 15, ""], [365, 3740, 400, 21, ""], [366, 2454, 402, 20, ""], [94, 3088, 374, 80, ""], [327, 7146, 410, 12, ""], [65, 656, 386, 63, ""], [347, 4450, 408, 20, ""], [323, 264, 412, 12, ""], [65, 2788, 390, 63, ""], [92, 3242, 390, 63, ""], [66, 2708, 378, 88, ""], [363, 2658, 414, 21, ""], [330, 5758, 420, 12, ""], [298, 5336, 414, 25, ""], [368, 6716, 420, 13, ""], [334, 236, 418, 20, ""], [363, 5558, 422, 13, ""], [104, 6766, 406, 46, ""], [364, 3842, 420, 18, ""], [323, 6398, 420, 20, ""], [348, 5394, 420, 21, ""], [340, 3922, 422, 20, ""], [350, 5292, 426, 18, ""], [369, 6932, 428, 14, ""], [94, 4648, 392, 88, ""], [364, 3272, 426, 21, ""], [339, 5196, 432, 12, ""], [94, 552, 392, 98, ""], [149, 2846, 418, 52, ""], [314, 2970, 436, 21, ""], [67, 6600, 408, 78, ""], [368, 6760, 440, 18, ""], [312, 4572, 438, 25, ""], [120, 6846, 424, 57, ""], [348, 236, 446, 14, ""], [365, 1046, 448, 10, ""], [94, 5672, 404, 102, ""], [345, 1674, 446, 18, ""], [67, 5492, 400, 113, ""], [334, 5724, 450, 19, ""], [339, 6702, 452, 17, ""], [104, 994, 440, 50, ""], [92, 1474, 432, 69, ""], [103, 1194, 442, 50, ""], [302, 2826, 456, 22, ""], [95, 4772, 408, 119, ""], [365, 564, 464, 9, ""], [65, 3644, 418, 110, ""], [65, 1370, 416, 114, ""], [358, 2532, 464, 18, ""], [361, 6742, 472, 8, ""], [352, 7278, 470, 13, ""], [287, 2630, 462, 30, ""], [120, 4500, 438, 79, ""], [65, 3132, 444, 69, ""], [66, 3732, 446, 67, ""], [326, 252, 472, 20, ""], [369, 5246, 476, 18, ""], [120, 406, 448, 84, ""], [365, 5030, 484, 14, ""], [326, 2512, 484, 17, ""], [104, 7058, 454, 78, ""], [341, 4446, 486, 17, ""], [67, 2736, 460, 71, ""], [305, 1530, 488, 17, ""], [338, 4426, 492, 9, ""], [66, 758, 442, 110, ""], [339, 7214, 490, 16, ""], [64, 4972, 442, 114, ""], [342, 6280, 494, 13, ""], [94, 1292, 470, 64, ""], [105, 7146, 464, 76, ""], [66, 5132, 448, 113, ""], [365, 3010, 494, 21, ""], [365, 4510, 494, 21, ""], [104, 3444, 478, 58, ""], [356, 2546, 498, 19, ""], [64, 1616, 460, 96, ""], [95, 3338, 466, 84, ""], [149, 6914, 476, 66, ""], [370, 5254, 500, 21, ""], [351, 6762, 506, 11, ""], [366, 1194, 506, 12, ""], [323, 2584, 506, 18, ""], [354, 7282, 506, 20, ""], [94, 4868, 478, 79, ""], [364, 964, 512, 15, ""], [366, 408, 512, 16, ""], [291, 3500, 512, 18, ""], [340, 6380, 512, 18, ""], [367, 1598, 516, 10, ""], [363, 832, 514, 16, ""], [349, 6272, 516, 16, ""], [291, 6326, 512, 29, ""], [94, 1042, 492, 73, ""], [340, 7238, 526, 8, ""], [364, 3048, 526, 9, ""], [65, 3182, 502, 67, ""], [64, 898, 474, 124, ""], [119, 5322, 494, 85, ""], [321, 5092, 528, 17, ""], [334, 6892, 532, 11, ""], [65, 6632, 494, 89, ""], [103, 324, 498, 91, ""], [292, 4418, 528, 31, ""], [94, 6460, 482, 124, ""], [120, 670, 518, 54, ""], [364, 5434, 542, 8, ""], [336, 7392, 538, 20, ""], [363, 3006, 540, 19, ""], [353, 6322, 548, 8, ""], [366, 4868, 548, 10, ""], [365, 5414, 546, 21, ""], [296, 3678, 544, 28, ""], [119, 3892, 512, 93, ""], [64, 5682, 510, 100, ""], [93, 2938, 510, 104, ""], [344, 4388, 552, 20, ""], [311, 4448, 552, 24, ""], [120, 6936, 542, 45, ""], [335, 646, 560, 9, ""], [104, 3798, 540, 50, ""], [362, 6774, 562, 8, ""], [363, 3040, 562, 9, ""], [102, 5780, 548, 45, ""], [356, 7120, 566, 15, ""], [312, 3614, 564, 20, ""], [95, 4938, 542, 65, ""], [361, 7320, 568, 15, ""], [343, 5822, 566, 20, ""], [67, 1374, 532, 91, ""], [121, 7008, 530, 96, ""], [310, 2720, 566, 29, ""], [94, 584, 548, 68, ""], [330, 2584, 576, 13, ""], [309, 7422, 576, 22, ""], [339, 7038, 580, 18, ""], [348, 6256, 584, 19, ""], [104, 7356, 570, 49, ""], [104, 1540, 556, 79, ""], [348, 2594, 594, 14, ""], [66, 5498, 562, 79, ""], [119, 6572, 570, 65, ""], [356, 3928, 596, 18, ""], [309, 6322, 594, 23, ""], [291, 7304, 594, 24, ""], [367, 5150, 600, 12, ""], [149, 288, 576, 63, ""], [64, 2658, 566, 83, ""], [120, 6374, 570, 81, ""], [366, 4900, 606, 13, ""], [311, 944, 598, 31, ""], [95, 436, 572, 84, ""], [364, 492, 604, 21, ""], [105, 4414, 596, 47, ""], [366, 2894, 614, 13, ""], [326, 7380, 618, 8, ""], [65, 5586, 576, 101, ""], [350, 4558, 620, 15, ""], [326, 1582, 620, 18, ""], [358, 3856, 622, 16, ""], [103, 3408, 608, 48, ""], [94, 6922, 598, 69, ""], [334, 2524, 624, 17, ""], [149, 7224, 616, 43, ""], [118, 6472, 600, 77, ""], [306, 6216, 626, 26, ""], [363, 4942, 632, 20, ""], [346, 6984, 634, 17, ""], [351, 3828, 638, 11, ""], [362, 254, 636, 15, ""], [302, 758, 636, 18, ""], [92, 6658, 596, 100, ""], [121, 5726, 624, 46, ""], [367, 3908, 642, 10, ""], [369, 3790, 640, 17, ""], [120, 4708, 620, 58, ""], [149, 6754, 624, 52, ""], [306, 304, 640, 20, ""], [341, 1596, 646, 9, ""], [291, 1172, 636, 33, ""], [335, 7150, 646, 18, ""], [290, 7388, 644, 24, ""], [360, 4492, 652, 8, ""], [294, 3162, 642, 31, ""], [120, 4828, 612, 94, ""], [92, 3018, 612, 94, ""], [341, 3780, 656, 8, ""], [357, 2540, 650, 20, ""], [96, 4612, 630, 62, ""], [121, 5794, 630, 65, ""], [301, 724, 654, 17, ""], [320, 6254, 650, 28, ""], [96, 3518, 632, 65, ""], [325, 5822, 660, 12, ""], [305, 696, 658, 22, ""], [92, 5316, 636, 71, ""], [359, 224, 662, 21, ""], [333, 3812, 666, 13, ""], [366, 270, 664, 21, ""], [350, 6184, 664, 21, ""], [334, 4574, 668, 20, ""], [352, 4488, 670, 16, ""], [341, 7274, 672, 12, ""], [325, 2596, 676, 9, ""], [350, 2410, 672, 19, ""], [149, 5512, 650, 67, ""], [312, 2526, 674, 23, ""], [354, 3868, 676, 20, ""], [97, 6522, 658, 63, ""], [342, 2986, 684, 13, ""], [334, 2552, 684, 15, ""], [347, 6184, 686, 13, ""], [118, 5642, 652, 82, ""], [120, 6372, 672, 45, ""], [341, 7320, 690, 10, ""], [65, 5134, 664, 66, ""], [367, 3848, 688, 20, ""], [365, 6894, 692, 13, ""], [370, 6566, 692, 16, ""], [325, 7280, 694, 13, ""], [303, 2496, 692, 18, ""], [348, 328, 692, 20, ""], [344, 2298, 696, 12, ""], [341, 7296, 698, 9, ""], [105, 5740, 678, 51, ""], [294, 4452, 692, 23, ""], [339, 6166, 698, 11, ""], [366, 5372, 696, 19, ""], [9, 4530, 678, 56, ""], [349, 2314, 702, 9, ""], [349, 5824, 700, 13, ""], [349, 7308, 704, 11, ""], [149, 3104, 690, 42, ""], [88, 3314, 650, 124, ""], [340, 3376, 708, 9, ""], [321, 3032, 704, 18, ""], [301, 7008, 700, 29, ""], [300, 5400, 704, 22, ""], [94, 1086, 672, 89, ""], [336, 3060, 706, 21, ""], [353, 528, 708, 18, ""], [319, 2582, 702, 33, ""], [327, 5520, 712, 13, ""], [359, 4618, 710, 19, ""], [331, 1596, 716, 11, ""], [359, 4548, 718, 8, ""], [149, 3198, 700, 45, ""], [121, 7102, 692, 62, ""], [107, 6250, 696, 56, ""], [339, 296, 716, 16, ""], [336, 3836, 718, 19, ""], [328, 338, 718, 19, ""], [359, 742, 720, 19, ""], [297, 3254, 722, 17, ""], [95, 3456, 686, 90, ""], [358, 2242, 722, 18, ""], [118, 6784, 698, 67, ""], [348, 7338, 722, 21, ""], [292, 5234, 722, 22, ""], [120, 1454, 700, 67, ""], [339, 268, 724, 19, ""], [118, 458, 690, 89, ""], [317, 7316, 728, 16, ""], [323, 2216, 732, 8, ""], [362, 394, 732, 9, ""], [362, 2462, 732, 12, ""], [303, 5142, 722, 33, ""], [105, 4720, 712, 55, ""], [330, 4598, 730, 19, ""], [80, 4982, 700, 89, ""], [341, 1230, 734, 21, ""], [118, 2668, 698, 95, ""], [120, 1286, 706, 80, ""], [357, 2482, 738, 19, ""], [149, 3686, 728, 42, ""], [355, 6234, 744, 10, ""], [299, 2826, 734, 33, ""], [361, 2326, 748, 10, ""], [337, 4598, 750, 11, ""], [324, 6774, 752, 10, ""], [66, 5076, 726, 65, ""], [361, 7142, 750, 19, ""], [351, 2716, 752, 18, ""], [357, 1732, 758, 8, ""], [332, 6358, 758, 9, ""], [81, 978, 732, 63, ""], [336, 3078, 758, 11, ""], [363, 2934, 760, 8, ""], [117, 7192, 734, 63, ""], [366, 2876, 756, 20, ""], [352, 6430, 760, 13, ""], [352, 340, 762, 9, ""], [99, 648, 718, 105, ""], [320, 2592, 758, 25, ""], [343, 2208, 766, 14, ""], [123, 5640, 748, 53, ""], [92, 4816, 718, 114, ""], [327, 3594, 768, 15, ""], [324, 7020, 772, 10, ""], [343, 988, 772, 13, ""], [118, 5736, 748, 62, ""], [368, 506, 772, 16, ""], [119, 5414, 748, 65, ""], [148, 3806, 752, 61, ""], [313, 2948, 776, 17, ""], [99, 6902, 742, 86, ""], [357, 4688, 778, 14, ""], [102, 6688, 754, 63, ""], [122, 2408, 746, 80, ""], [104, 6312, 748, 77, ""], [76, 1502, 754, 74, ""], [9, 6618, 770, 46, ""], [105, 6556, 760, 66, ""], [344, 3836, 786, 17, ""], [325, 7126, 792, 9, ""], [343, 5544, 790, 14, ""], [105, 2280, 762, 73, ""], [364, 1518, 796, 11, ""], [289, 6870, 792, 22, ""], [356, 5732, 796, 16, ""], [349, 6414, 794, 21, ""], [109, 448, 776, 60, ""], [358, 1754, 802, 12, ""], [362, 3870, 800, 16, ""], [334, 1600, 800, 16, ""], [360, 6512, 804, 12, ""], [339, 6370, 804, 16, ""], [323, 674, 808, 10, ""], [360, 6536, 808, 11, ""], [116, 1678, 782, 64, ""], [355, 5376, 806, 17, ""], [90, 3376, 770, 90, ""], [103, 2900, 790, 50, ""], [326, 6934, 806, 19, ""], [368, 3340, 812, 15, ""], [370, 3838, 812, 15, ""], [362, 6340, 812, 16, ""], [120, 3284, 786, 72, ""], [338, 4986, 814, 19, ""], [309, 3016, 816, 16, ""], [370, 1608, 818, 12, ""], [336, 3116, 820, 8, ""], [308, 6852, 812, 25, ""], [104, 4748, 786, 80, ""], [341, 6372, 822, 8, ""], [133, 6466, 792, 72, ""], [342, 490, 822, 13, ""], [327, 3916, 820, 19, ""], [332, 7214, 826, 9, ""], [361, 4788, 824, 14, ""], [92, 4892, 788, 90, ""], [364, 642, 828, 11, ""], [104, 2510, 794, 81, ""], [301, 2616, 824, 24, ""], [100, 3488, 788, 97, ""], [359, 6438, 830, 14, ""], [149, 3598, 816, 43, ""], [361, 6508, 834, 12, ""], [71, 5314, 810, 63, ""], [348, 4690, 834, 16, ""], [360, 3072, 838, 11, ""], [340, 456, 838, 13, ""], [116, 5486, 798, 95, ""], [355, 1558, 838, 16, ""], [123, 1030, 820, 58, ""], [345, 7118, 844, 11, ""], [313, 6814, 836, 33, ""], [361, 3636, 846, 18, ""], [107, 6694, 828, 56, ""], [351, 5010, 850, 19, ""], [105, 1308, 820, 80, ""], [108, 5558, 838, 46, ""], [340, 5186, 856, 13, ""], [109, 1644, 838, 50, ""], [368, 1014, 862, 8, ""], [347, 624, 860, 16, ""], [325, 6498, 864, 10, ""], [107, 2280, 840, 59, ""], [104, 3696, 846, 49, ""], [316, 7076, 856, 29, ""], [343, 6764, 866, 15, ""], [104, 1144, 830, 88, ""], [118, 770, 844, 61, ""], [108, 2380, 846, 63, ""], [325, 6622, 874, 8, ""], [343, 5580, 870, 17, ""], [354, 1710, 872, 20, ""], [131, 2676, 846, 73, ""], [325, 892, 876, 13, ""], [9, 2566, 862, 42, ""], [107, 7180, 854, 60, ""], [321, 6566, 876, 17, ""], [102, 1428, 842, 87, ""], [324, 2234, 880, 11, ""], [100, 5408, 846, 82, ""], [339, 5438, 886, 9, ""], [350, 2274, 884, 13, ""], [305, 4748, 876, 32, ""], [337, 4800, 888, 12, ""], [347, 5554, 888, 14, ""], [334, 3658, 886, 20, ""], [359, 6700, 892, 8, ""], [70, 6998, 860, 77, ""], [342, 5136, 892, 15, ""], [316, 3782, 888, 25, ""], [335, 2294, 896, 10, ""], [124, 1764, 868, 69, ""], [327, 1052, 896, 16, ""], [136, 6530, 882, 48, ""], [357, 3088, 902, 8, ""], [120, 954, 862, 91, ""], [323, 6638, 900, 17, ""], [105, 3874, 866, 93, ""], [75, 4910, 872, 81, ""], [121, 4984, 890, 45, ""], [351, 2834, 904, 17, ""], [359, 4786, 904, 21, ""], [338, 1438, 906, 18, ""], [369, 910, 906, 19, ""], [117, 1636, 890, 52, ""], [330, 7296, 912, 8, ""], [341, 1102, 908, 16, ""], [354, 994, 908, 17, ""], [115, 7238, 886, 64, ""], [353, 2666, 908, 20, ""], [353, 2640, 910, 18, ""], [355, 876, 912, 16, ""], [344, 4764, 914, 18, ""], [121, 2446, 898, 51, ""], [341, 6670, 920, 8, ""], [354, 1602, 916, 17, ""], [370, 4124, 918, 14, ""], [323, 6632, 920, 11, ""], [323, 4938, 916, 20, ""], [346, 1062, 922, 10, ""], [150, 2892, 896, 66, ""], [75, 1482, 898, 62, ""], [122, 7156, 908, 46, ""], [106, 5476, 906, 51, ""], [349, 838, 922, 20, ""], [116, 3146, 886, 94, ""], [323, 1568, 928, 12, ""], [349, 5146, 926, 17, ""], [332, 1762, 924, 21, ""], [354, 1618, 928, 14, ""], [329, 5520, 928, 17, ""], [343, 470, 930, 15, ""], [102, 1154, 912, 59, ""], [359, 7254, 934, 15, ""], [344, 1652, 938, 9, ""], [119, 2344, 912, 66, ""], [333, 4960, 940, 11, ""], [354, 2468, 942, 8, ""], [334, 3076, 936, 21, ""], [336, 3002, 936, 21, ""], [355, 1220, 940, 15, ""], [357, 5146, 944, 10, ""], [357, 6648, 940, 18, ""], [330, 1044, 946, 11, ""], [332, 500, 948, 8, ""], [351, 1450, 946, 13, ""], [125, 1696, 924, 59, ""], [345, 4720, 948, 12, ""], [369, 640, 946, 16, ""], [349, 2410, 946, 20, ""], [360, 1750, 952, 10, ""], [324, 6594, 948, 21, ""], [351, 4094, 954, 9, ""], [323, 1244, 954, 9, ""], [336, 2368, 954, 13, ""], [330, 1204, 952, 17, ""], [150, 2770, 936, 53, ""], [367, 406, 956, 13, ""], [354, 1636, 954, 19, ""], [367, 4744, 960, 9, ""], [369, 1422, 960, 9, ""], [117, 3944, 928, 74, ""], [330, 5436, 958, 15, ""], [134, 2526, 944, 46, ""], [328, 1156, 960, 17, ""], [367, 7306, 964, 9, ""], [343, 874, 962, 14, ""], [109, 5226, 926, 94, ""], [353, 7276, 966, 14, ""], [288, 5292, 960, 30, ""], [125, 6852, 928, 97, ""], [114, 3352, 934, 87, ""], [351, 7332, 970, 16, ""], [324, 2554, 968, 21, ""], [344, 452, 970, 19, ""], [9, 6738, 960, 42, ""], [362, 3776, 976, 10, ""], [121, 4034, 940, 83, ""], [334, 3982, 976, 12, ""], [327, 838, 976, 13, ""], [352, 1402, 974, 18, ""], [348, 4690, 978, 12, ""], [134, 3254, 958, 55, ""], [302, 6956, 976, 19, ""], [353, 1142, 976, 19, ""], [108, 1284, 964, 47, ""], [342, 6652, 982, 15, ""], [324, 1630, 984, 14, ""], [354, 2496, 988, 9, ""], [134, 2834, 966, 54, ""], [360, 4134, 988, 10, ""], [362, 2516, 988, 10, ""], [360, 1604, 986, 16, ""], [341, 1646, 988, 12, ""], [352, 2556, 990, 8, ""], [329, 736, 986, 20, ""], [323, 1482, 986, 21, ""], [123, 4870, 972, 53, ""], [361, 2696, 988, 21, ""], [351, 424, 992, 14, ""], [107, 788, 958, 85, ""], [123, 7032, 966, 73, ""], [132, 2624, 964, 78, ""], [326, 3272, 1002, 11, ""], [353, 2470, 1004, 8, ""], [73, 2898, 976, 66, ""], [335, 7330, 1000, 20, ""], [339, 3784, 1006, 8, ""], [356, 7274, 1004, 15, ""], [352, 3632, 1004, 15, ""], [362, 2732, 1004, 17, ""], [361, 4040, 1008, 10, ""], [326, 2594, 1008, 16, ""], [328, 7244, 1006, 21, ""], [325, 6628, 1008, 19, ""], [353, 4876, 1014, 11, ""], [326, 5424, 1010, 21, ""], [362, 4632, 1012, 18, ""], [367, 358, 1016, 11, ""], [105, 494, 990, 66, ""], [101, 4800, 988, 72, ""], [336, 3948, 1014, 21, ""], [334, 802, 1016, 18, ""], [328, 2426, 1016, 20, ""], [360, 7348, 1020, 12, ""], [305, 7092, 1020, 17, ""], [336, 766, 1018, 21, ""], [136, 4942, 996, 66, ""], [150, 3096, 998, 63, ""], [353, 2716, 1024, 12, ""], [130, 3728, 1000, 61, ""], [331, 424, 1022, 20, ""], [347, 3808, 1026, 13, ""], [368, 6900, 1028, 12, ""], [115, 1420, 1010, 49, ""], [318, 3436, 1026, 20, ""], [105, 1696, 1012, 50, ""], [344, 1314, 1032, 19, ""], [354, 2710, 1038, 8, ""], [336, 3976, 1040, 9, ""], [105, 1356, 1020, 52, ""], [292, 4052, 1034, 29, ""], [324, 798, 1044, 13, ""], [324, 3204, 1046, 10, ""], [359, 5482, 1048, 10, ""], [345, 3996, 1048, 14, ""], [360, 3164, 1048, 15, ""], [360, 6768, 1050, 11, ""], [290, 486, 1048, 22, ""], [82, 3522, 1008, 104, ""], [354, 2846, 1056, 8, ""], [352, 3722, 1054, 15, ""], [325, 7314, 1056, 12, ""], [345, 7182, 1058, 10, ""], [329, 3968, 1060, 8, ""], [121, 6692, 1030, 69, ""], [9, 7258, 1042, 45, ""], [326, 402, 1056, 17, ""], [356, 1712, 1060, 18, ""], [305, 3224, 1058, 23, ""], [353, 2866, 1068, 8, ""], [359, 2712, 1068, 15, ""], [354, 3798, 1068, 15, ""], [355, 3946, 1066, 19, ""], [295, 342, 1064, 25, ""], [343, 3814, 1072, 10, ""], [354, 3670, 1072, 14, ""], [344, 3776, 1078, 8, ""], [352, 2778, 1078, 9, ""], [360, 3726, 1074, 17, ""], [352, 3580, 1078, 9, ""], [105, 3876, 1054, 66, ""], [324, 1288, 1080, 16, ""], [104, 666, 1064, 51, ""], [342, 4576, 1084, 12, ""], [361, 1384, 1082, 17, ""], [348, 4002, 1086, 12, ""], [341, 7328, 1082, 21, ""], [330, 5240, 1088, 10, ""], [350, 5212, 1086, 14, ""], [323, 2748, 1090, 9, ""], [115, 6848, 1052, 86, ""], [353, 5280, 1086, 19, ""], [120, 4896, 1064, 64, ""], [351, 3966, 1092, 15, ""], [85, 6940, 1060, 82, ""], [137, 3624, 1068, 66, ""], [333, 732, 1098, 11, ""], [339, 5456, 1098, 12, ""], [354, 5258, 1100, 9, ""], [349, 1118, 1096, 17, ""], [120, 1214, 1064, 82, ""], [369, 3904, 1096, 18, ""], [119, 7056, 1062, 90, ""], [351, 2720, 1098, 20, ""], [329, 640, 1106, 8, ""], [360, 1716, 1104, 13, ""], [364, 6900, 1106, 16, ""], [124, 6620, 1072, 85, ""], [116, 4700, 1076, 80, ""], [97, 3322, 1054, 125, ""], [352, 6526, 1108, 18, ""], [351, 5426, 1114, 11, ""], [351, 1368, 1116, 8, ""], [108, 5370, 1072, 99, ""], [355, 5446, 1116, 11, ""], [354, 3634, 1116, 20, ""], [337, 3856, 1122, 8, ""], [300, 3068, 1110, 33, ""], [342, 506, 1120, 14, ""], [121, 7234, 1098, 65, ""], [367, 1122, 1126, 12, ""], [325, 4908, 1124, 17, ""], [353, 3118, 1128, 17, ""], [150, 3546, 1112, 50, ""], [132, 4814, 1114, 52, ""], [335, 3872, 1136, 11, ""], [357, 622, 1132, 20, ""], [330, 1350, 1134, 18, ""], [335, 1312, 1138, 11, ""], [338, 4880, 1134, 21, ""], [334, 3894, 1136, 18, ""], [370, 718, 1138, 18, ""], [362, 4934, 1144, 11, ""], [362, 3582, 1142, 18, ""], [354, 5272, 1150, 8, ""], [342, 6570, 1146, 16, ""], [117, 4628, 1120, 76, ""], [122, 434, 1112, 94, ""], [84, 3446, 1102, 116, ""], [353, 1168, 1154, 14, ""], [119, 1254, 1130, 66, ""], [105, 7110, 1138, 52, ""], [355, 1294, 1160, 11, ""], [324, 5306, 1160, 14, ""], [323, 3536, 1164, 9, ""], [360, 4926, 1164, 9, ""], [353, 6916, 1164, 9, ""], [294, 2914, 1160, 18, ""], [334, 398, 1160, 21, ""], [362, 3600, 1168, 11, ""], [150, 3172, 1158, 43, ""], [361, 3558, 1178, 12, ""], [324, 6502, 1176, 18, ""], [89, 7024, 1146, 80, ""], [351, 4670, 1176, 21, ""], [107, 6688, 1146, 86, ""], [74, 3362, 1150, 79, ""], [341, 1122, 1182, 15, ""], [299, 3054, 1180, 21, ""], [361, 642, 1186, 15, ""], [305, 1268, 1182, 26, ""], [348, 4622, 1188, 15, ""], [324, 5308, 1190, 13, ""], [266, 508, 1174, 54, "PORT_007"], [332, 5462, 1194, 19, ""], [353, 6954, 1198, 13, ""], [353, 5322, 1200, 10, ""], [343, 7144, 1200, 13, ""], [369, 4658, 1200, 14, ""], [337, 4866, 1206, 8, ""], [67, 3246, 1160, 101, ""], [148, 586, 1188, 47, ""], [345, 1202, 1210, 11, ""], [359, 2742, 1210, 11, ""], [265, 5398, 1190, 54, "PORT_011"], [368, 4636, 1218, 9, ""], [353, 6494, 1224, 11, ""], [323, 4914, 1226, 18, ""], [350, 3552, 1230, 12, ""], [342, 6920, 1230, 13, ""], [132, 2968, 1204, 66, ""], [344, 7306, 1232, 12, ""], [343, 1272, 1230, 16, ""], [329, 6984, 1234, 19, ""], [351, 6636, 1240, 14, ""], [105, 7240, 1204, 87, ""], [360, 4740, 1238, 19, ""], [326, 6914, 1244, 8, ""], [332, 6462, 1242, 19, ""], [330, 7306, 1250, 8, ""], [9, 1156, 1224, 65, ""], [343, 3542, 1252, 16, ""], [333, 4646, 1256, 16, ""], [341, 1132, 1258, 12, ""], [130, 3464, 1228, 89, ""], [131, 2906, 1242, 61, ""], [327, 6856, 1274, 11, ""], [326, 2700, 1278, 9, ""], [370, 1162, 1278, 14, ""], [357, 6920, 1278, 14, ""], [135, 4826, 1240, 91, ""], [148, 7138, 1264, 49, ""], [293, 7230, 1284, 22, ""], [74, 3296, 1248, 98, ""], [328, 6874, 1294, 11, ""], [326, 1104, 1296, 10, ""], [359, 6890, 1300, 14, ""], [108, 6512, 1268, 79, ""], [150, 2960, 1278, 63, ""], [337, 4772, 1304, 14, ""], [9, 4658, 1288, 47, ""], [367, 1244, 1308, 15, ""], [357, 1152, 1314, 8, ""], [131, 2788, 1278, 88, ""], [335, 6542, 1316, 20, ""], [347, 1096, 1320, 12, ""], [359, 2886, 1322, 12, ""], [337, 2728, 1324, 11, ""], [95, 6766, 1270, 120, ""], [359, 2864, 1326, 10, ""], [369, 4844, 1324, 21, ""], [114, 7064, 1306, 64, ""], [358, 6496, 1334, 12, ""], [351, 7240, 1334, 15, ""], [346, 6854, 1336, 20, ""], [332, 1262, 1342, 14, ""], [354, 2754, 1344, 16, ""], [130, 3062, 1328, 49, ""], [348, 7128, 1348, 9, ""], [110, 7192, 1322, 72, ""], [337, 7144, 1352, 17, ""], [110, 1124, 1338, 47, ""], [9, 3341, 1333, 64, ""], [260, 1198, 1340, 54, "PORT_006"], [114, 6580, 1338, 62, ""], [353, 7166, 1362, 15, ""], [323, 4806, 1366, 11, ""], [352, 3062, 1364, 16, ""], [351, 2958, 1364, 18, ""], [353, 4788, 1366, 15, ""], [369, 6508, 1368, 17, ""], [323, 2794, 1372, 11, ""], [6, 3490, 1340, 84, ""], [362, 4764, 1376, 12, ""], [129, 4716, 1334, 98, ""], [347, 6584, 1378, 11, ""], [131, 2832, 1360, 56, ""], [333, 7176, 1384, 12, ""], [361, 2922, 1386, 15, ""], [103, 3154, 1360, 68, ""], [345, 7124, 1390, 14, ""], [362, 6572, 1392, 12, ""], [335, 6906, 1390, 16, ""], [348, 4766, 1394, 15, ""], [359, 6664, 1392, 20, ""], [346, 6542, 1394, 20, ""], [352, 2892, 1400, 18, ""], [338, 4842, 1400, 19, ""], [332, 4814, 1404, 20, ""], [109, 3190, 1401, 45, ""], [326, 7158, 1414, 21, ""], [333, 2792, 1420, 12, ""], [5, 3250, 1370, 113, ""], [330, 7130, 1416, 21, ""], [110, 4722, 1406, 46, ""], [336, 7160, 1436, 10, ""], [338, 7136, 1440, 17, ""], [7, 3385, 1400, 98, ""], [129, 6568, 1426, 49, ""], [334, 6676, 1446, 12, ""], [122, 3470, 1432, 45, ""], [302, 6846, 1446, 17, ""], [344, 2854, 1448, 20, ""], [343, 6528, 1456, 20, ""], [339, 6664, 1464, 20, ""], [367, 3437, 1462, 29, ""], [272, 4760, 1450, 54, "PORT_012"], [74, 6782, 1420, 115, ""], [362, 6540, 1472, 11, ""], [300, 4678, 1468, 22, ""], [14, 3215, 1469, 26, ""], [350, 7102, 1478, 16, ""], [347, 7174, 1490, 8, ""], [295, 2788, 1484, 23, ""], [325, 3435, 1487, 20, ""], [15, 3257, 1490, 19, ""], [322, 3356, 1496, 20, ""], [340, 6772, 1504, 8, ""], [255, 3396, 1486, 55, "PORT_002"], [345, 7192, 1506, 15, ""], [302, 7134, 1504, 31, ""], [22, 3328.7, 1508.9, 34, "beacon"], [327, 6542, 1518, 10, ""], [370, 6826, 1516, 20, ""], [349, 7194, 1522, 9, ""], [344, 7090, 1522, 20, ""], [345, 6762, 1534, 9, ""], [13, 3300, 1504, 77, "PORT_001"], [100, 6718, 1504, 95, ""], [110, 6608, 1508, 96, ""], [326, 6672, 1558, 16, ""], [276, 7154, 1560, 54, "PORT_008"], [342, 6546, 1586, 19, ""], [361, 6748, 1594, 16, ""], [127, 6620, 1588, 65, ""], [347, 6576, 1630, 11, ""], [336, 6158, 1642, 12, ""], [344, 6634, 1650, 9, ""], [259, 6122, 1628, 54, "PORT_010"], [354, 6564, 1646, 19, ""], [362, 6710, 1646, 20, ""], [323, 1588, 1648, 21, ""], [326, 6156, 1662, 20, ""], [331, 1522, 1666, 20, ""], [331, 1666, 1674, 18, ""], [269, 1712, 1658, 54, "PORT_005"], [334, 6802, 1680, 14, ""], [340, 6780, 1678, 20, ""], [336, 6754, 1684, 8, ""], [346, 6082, 1684, 15, ""], [127, 6674, 1670, 57, ""], [330, 6148, 1704, 10, ""], [368, 6584, 1704, 19, ""], [357, 1586, 1710, 21, ""], [348, 6188, 1712, 18, ""], [358, 6674, 1714, 14, ""], [337, 6632, 1716, 11, ""], [347, 1772, 1718, 11, ""], [355, 6250, 1718, 13, ""], [349, 6116, 1718, 16, ""], [360, 6160, 1722, 18, ""], [349, 1738, 1730, 10, ""], [346, 6664, 1732, 9, ""], [343, 1788, 1730, 19, ""], [111, 1538, 1716, 55, ""], [126, 1690, 1726, 46, ""], [332, 6104, 1748, 11, ""], [323, 6180, 1746, 17, ""], [348, 7474, 1746, 21, ""], [337, 1434, 1766, 8, ""], [335, 6634, 1766, 10, ""], [370, 1664, 1762, 21, ""], [280, 6722, 1750, 54, "PORT_009"], [337, 6152, 1770, 21, ""], [332, 1606, 1774, 17, ""], [353, 2998, 1772, 21, ""], [308, 7380, 1782, 19, ""], [327, 2974, 1786, 15, ""], [257, 2932, 1770, 54, "PORT_003"], [342, 2892, 1800, 9, ""], [348, 6352, 1796, 20, ""], [357, 1834, 1796, 21, ""], [334, 1912, 1796, 21, ""], [357, 6172, 1804, 13, ""], [347, 2908, 1804, 13, ""], [330, 7436, 1806, 13, ""], [360, 6200, 1808, 11, ""], [350, 3026, 1804, 20, ""], [340, 6330, 1812, 17, ""], [370, 898, 1816, 14, ""], [336, 84, 1820, 10, ""], [338, 7532, 1822, 9, ""], [336, 2998, 1816, 21, ""], [369, 2898, 1826, 13, ""], [370, 2956, 1828, 10, ""], [111, 1758, 1784, 99, ""], [335, 1894, 1830, 12, ""], [339, 6368, 1834, 10, ""], [111, 1520, 1796, 87, ""], [354, 1774, 1836, 8, ""], [358, 1876, 1834, 15, ""], [129, 7474, 1814, 60, ""], [340, 42, 1844, 18, ""], [346, 1944, 1852, 9, ""], [358, 7542, 1848, 18, ""], [9, 7380, 1836, 51, ""], [339, 1848, 1854, 15, ""], [365, 7484, 1854, 17, ""], [342, 882, 1852, 21, ""], [346, 1932, 1858, 10, ""], [298, 6228, 1854, 25, ""], [369, 4214, 1858, 18, ""], [360, 1442, 1862, 20, ""], [338, 4242, 1864, 21, ""], [112, 6286, 1836, 78, ""], [337, 6452, 1866, 20, ""], [368, 7410, 1872, 13, ""], [112, 1674, 1838, 83, ""], [320, 4294, 1872, 30, ""], [360, 7432, 1884, 8, ""], [341, 1030, 1880, 17, ""], [361, 3028, 1890, 11, ""], [359, 6, 1888, 16, ""], [268, 4120, 1872, 54, "PORT_013"], [340, 832, 1894, 14, ""], [333, 7396, 1896, 11, ""], [330, 4200, 1896, 15, ""], [350, 2862, 1898, 11, ""], [358, 1968, 1900, 8, ""], [333, 6456, 1900, 8, ""], [336, 1112, 1906, 8, ""], [333, 854, 1904, 16, ""], [370, 3044, 1904, 19, ""], [363, 7502, 1904, 20, ""], [331, 6080, 1904, 21, ""], [360, 1028, 1908, 15, ""], [330, 7550, 1912, 9, ""], [312, 6412, 1910, 16, ""], [328, 1938, 1914, 9, ""], [339, 1390, 1914, 10, ""], [126, 2976, 1878, 87, ""], [349, 7364, 1912, 20, ""], [126, 4236, 1900, 45, ""], [333, 1416, 1914, 17, ""], [341, 2888, 1914, 20, ""], [367, 784, 1916, 17, ""], [110, 6144, 1878, 96, ""], [330, 4306, 1918, 19, ""], [327, 3102, 1922, 14, ""], [9, 86, 1906, 47, ""], [127, 6316, 1906, 50, ""], [126, 1476, 1902, 63, ""], [358, 1380, 1932, 10, ""], [114, 1882, 1894, 88, ""], [349, 1924, 1932, 14, ""], [330, 7512, 1934, 14, ""], [334, 878, 1936, 14, ""], [354, 6298, 1942, 12, ""], [127, 7446, 1924, 50, ""], [360, 2938, 1940, 19, ""], [360, 4302, 1946, 8, ""], [115, 1566, 1902, 97, ""], [323, 6048, 1942, 17, ""], [126, 1782, 1902, 98, ""], [358, 76, 1944, 14, ""], [336, 1128, 1948, 8, ""], [339, 1106, 1944, 19, ""], [79, 6244, 1924, 67, ""], [348, 7544, 1952, 12, ""], [348, 744, 1950, 18, ""], [368, 90, 1954, 10, ""], [323, 7404, 1950, 21, ""], [351, 4288, 1954, 14, ""], [332, 1846, 1952, 19, ""], [339, 7514, 1960, 8, ""], [116, 1672, 1936, 59, ""], [351, 6474, 1958, 20, ""], [129, 4340, 1944, 49, ""], [345, 6188, 1964, 12, ""], [344, 2908, 1966, 11, ""], [352, 4316, 1970, 16, ""], [128, 818, 1946, 65, ""], [115, 1456, 1960, 47, ""], [128, 2972, 1958, 52, ""], [325, 4010, 1976, 18, ""], [332, 2490, 1978, 16, ""], [342, 2862, 1980, 16, ""], [114, 952, 1940, 98, ""], [345, 3156, 1982, 15, ""], [339, 2832, 1984, 14, ""], [348, 4402, 1984, 18, ""], [299, 1516, 1982, 25, ""], [348, 1154, 1990, 11, ""], [335, 1186, 1988, 18, ""], [355, 666, 1994, 8, ""], [274, 2440, 1972, 54, "PORT_004"], [330, 4046, 1996, 12, ""], [331, 2346, 1994, 16, ""], [370, 2924, 1998, 10, ""], [129, 4200, 1976, 63, ""], [323, 4302, 2002, 13, ""], [362, 1208, 2004, 14, ""], [115, 6412, 1972, 84, ""], [127, 4112, 1968, 93, ""], [335, 6220, 2006, 17, ""], [111, 1054, 1980, 72, ""], [361, 5734, 2006, 20, ""], [117, 5858, 1988, 61, ""], [321, 1430, 2006, 25, ""], [128, 6084, 1984, 74, ""], [354, 1332, 2016, 15, ""], [129, 766, 1996, 56, ""], [336, 530, 2014, 21, ""], [307, 1016, 2014, 23, ""], [301, 6314, 2014, 24, ""], [313, 6276, 2016, 22, ""], [117, 3094, 1986, 83, ""], [334, 502, 2022, 11, ""], [353, 2882, 2022, 20, ""], [349, 2416, 2024, 20, ""], [329, 3196, 2030, 8, ""], [349, 6506, 2026, 20, ""], [106, 1710, 1998, 77, ""], [133, 5634, 2010, 53, ""], [344, 1396, 2034, 9, ""], [330, 4290, 2034, 19, ""], [348, 4090, 2034, 20, ""], [358, 540, 2040, 11, ""], [110, 1770, 2024, 51, ""], [320, 1878, 2042, 16, ""], [128, 1270, 2028, 46, ""], [350, 1128, 2044, 16, ""], [335, 674, 2050, 13, ""], [337, 2380, 2048, 17, ""], [348, 2946, 2052, 10, ""], [358, 4050, 2052, 12, ""], [325, 4030, 2050, 18, ""], [364, 1664, 2052, 18, ""], [350, 3176, 2058, 9, ""], [129, 1172, 2040, 46, ""], [336, 2420, 2058, 11, ""], [325, 786, 2058, 14, ""], [323, 5646, 2056, 18, ""], [326, 4324, 2064, 9, ""], [150, 5594, 2044, 50, ""], [337, 6180, 2060, 19, ""], [346, 1868, 2062, 15, ""], [348, 4022, 2066, 9, ""], [359, 5630, 2066, 11, ""], [127, 5944, 2042, 66, ""], [124, 3010, 2044, 65, ""], [114, 1450, 2048, 58, ""], [370, 3162, 2070, 14, ""], [134, 5798, 2056, 46, ""], [340, 6542, 2074, 11, ""], [116, 3082, 2056, 53, ""], [120, 5880, 2060, 48, ""], [353, 6506, 2078, 14, ""], [357, 3142, 2076, 20, ""], [352, 5658, 2082, 11, ""], [100, 950, 2042, 92, ""], [368, 2418, 2080, 16, ""], [370, 1850, 2084, 16, ""], [343, 2956, 2090, 8, ""], [105, 6304, 2070, 51, ""], [337, 416, 2090, 14, ""], [337, 4082, 2092, 11, ""], [332, 304, 2090, 17, ""], [309, 4270, 2088, 23, ""], [349, 1298, 2094, 16, ""], [321, 3198, 2088, 32, ""], [72, 1556, 2046, 117, ""], [326, 2906, 2098, 16, ""], [359, 3166, 2102, 8, ""], [368, 186, 2102, 12, ""], [368, 240, 2104, 8, ""], [354, 2544, 2098, 21, ""], [354, 5640, 2100, 17, ""], [338, 224, 2102, 15, ""], [354, 536, 2106, 8, ""], [360, 5662, 2104, 16, ""], [128, 6406, 2072, 83, ""], [345, 944, 2106, 15, ""], [354, 342, 2106, 17, ""], [365, 4230, 2108, 18, ""], [341, 392, 2108, 20, ""], [370, 6540, 2112, 14, ""], [359, 5542, 2110, 19, ""], [332, 2960, 2120, 11, ""], [74, 6108, 2084, 87, ""], [347, 2936, 2124, 11, ""], [129, 606, 2082, 96, ""], [346, 218, 2126, 9, ""], [312, 878, 2116, 31, ""], [368, 3236, 2126, 19, ""], [76, 6238, 2094, 85, ""], [326, 1876, 2130, 13, ""], [367, 1656, 2130, 16, ""], [344, 2878, 2134, 12, ""], [354, 2950, 2134, 13, ""], [361, 2478, 2132, 19, ""], [353, 2360, 2134, 18, ""], [342, 204, 2138, 11, ""], [108, 1358, 2120, 51, ""], [356, 6044, 2142, 13, ""], [130, 5588, 2118, 62, ""], [328, 6554, 2144, 10, ""], [316, 6444, 2138, 27, ""], [359, 3182, 2144, 19, ""], [295, 588, 2142, 25, ""], [341, 6822, 2146, 17, ""], [356, 1884, 2150, 10, ""], [351, 3234, 2148, 19, ""], [307, 284, 2148, 22, ""], [362, 1966, 2150, 20, ""], [359, 5600, 2156, 8, ""], [79, 708, 2126, 70, ""], [106, 5976, 2118, 88, ""], [78, 4146, 2112, 110, ""], [333, 3992, 2158, 18, ""], [104, 1614, 2138, 59, ""], [345, 2970, 2158, 19, ""], [114, 482, 2122, 98, ""], [331, 6812, 2164, 15, ""], [135, 5724, 2130, 88, ""], [136, 2554, 2144, 63, ""], [354, 6346, 2170, 11, ""], [353, 2960, 2172, 8, ""], [121, 6388, 2146, 61, ""], [329, 244, 2170, 13, ""], [82, 4266, 2146, 63, ""], [91, 798, 2128, 106, ""], [286, 2614, 2172, 18, ""], [323, 3160, 2174, 14, ""], [105, 2416, 2144, 75, ""], [326, 6662, 2178, 10, ""], [336, 2870, 2178, 17, ""], [358, 3956, 2180, 14, ""], [97, 1508, 2140, 99, ""], [353, 5548, 2180, 19, ""], [344, 2050, 2182, 16, ""], [351, 6780, 2180, 21, ""], [356, 1860, 2188, 13, ""], [368, 6184, 2190, 11, ""], [311, 642, 2188, 17, ""], [115, 1402, 2174, 48, ""], [351, 2386, 2192, 13, ""], [357, 6726, 2194, 13, ""], [117, 1684, 2166, 72, ""], [70, 3040, 2170, 69, ""], [288, 3908, 2188, 33, ""], [342, 1010, 2196, 19, ""], [340, 716, 2200, 15, ""], [369, 2074, 2198, 21, ""], [335, 1884, 2200, 18, ""], [330, 6564, 2204, 10, ""], [117, 6452, 2182, 56, ""], [362, 612, 2204, 12, ""], [363, 4212, 2206, 8, ""], [71, 5904, 2168, 85, ""], [137, 5638, 2178, 67, ""], [329, 6550, 2208, 8, ""], [323, 2250, 2208, 8, ""], [335, 210, 2206, 18, ""], [363, 884, 2210, 11, ""], [123, 568, 2194, 48, ""], [335, 1916, 2214, 8, ""], [82, 1792, 2162, 117, ""], [360, 5604, 2214, 13, ""], [356, 1982, 2216, 10, ""], [121, 2472, 2196, 56, ""], [366, 4204, 2218, 12, ""], [64, 934, 2184, 82, ""], [290, 1538, 2214, 27, ""], [361, 2216, 2224, 8, ""], [353, 2332, 2222, 12, ""], [351, 2182, 2220, 17, ""], [106, 370, 2190, 85, ""], [121, 3208, 2208, 50, ""], [338, 6332, 2228, 13, ""], [364, 4226, 2230, 9, ""], [323, 2378, 2232, 8, ""], [338, 5822, 2228, 18, ""], [362, 5598, 2230, 14, ""], [83, 6112, 2194, 89, ""], [323, 6736, 2228, 21, ""], [361, 6488, 2232, 13, ""], [314, 1198, 2230, 19, ""], [311, 6188, 2226, 28, ""], [350, 2948, 2234, 12, ""], [362, 582, 2232, 17, ""], [362, 1586, 2236, 11, ""], [360, 6552, 2236, 16, ""], [150, 6686, 2224, 43, ""], [364, 1938, 2244, 10, ""], [105, 6246, 2216, 67, ""], [70, 1106, 2212, 82, ""], [107, 2630, 2220, 67, ""], [348, 6456, 2250, 9, ""], [103, 6928, 2232, 47, ""], [343, 1796, 2248, 17, ""], [115, 6004, 2212, 90, ""], [148, 512, 2230, 57, ""], [360, 2274, 2250, 17, ""], [148, 2534, 2228, 62, ""], [330, 2102, 2254, 15, ""], [324, 886, 2254, 16, ""], [341, 6740, 2252, 20, ""], [104, 2142, 2234, 58, ""], [104, 248, 2238, 51, ""], [360, 6484, 2254, 20, ""], [108, 6842, 2220, 89, ""], [325, 5534, 2260, 11, ""], [337, 284, 2264, 9, ""], [326, 2386, 2262, 15, ""], [360, 3826, 2262, 17, ""], [335, 218, 2264, 14, ""], [329, 3866, 2262, 19, ""], [364, 990, 2264, 15, ""], [336, 2536, 2268, 8, ""], [89, 1270, 2214, 122, ""], [347, 4228, 2270, 10, ""], [339, 6510, 2266, 19, ""], [301, 5918, 2268, 20, ""], [347, 6396, 2270, 18, ""], [351, 2072, 2270, 18, ""], [352, 2962, 2276, 9, ""], [333, 518, 2276, 11, ""], [329, 2936, 2272, 21, ""], [361, 6896, 2278, 15, ""], [104, 1868, 2260, 54, ""], [340, 304, 2278, 21, ""], [354, 3926, 2282, 17, ""], [361, 5506, 2286, 9, ""], [343, 3824, 2284, 16, ""], [315, 5966, 2280, 31, ""], [80, 1470, 2240, 112, ""], [346, 2658, 2290, 13, ""], [114, 4038, 2260, 74, ""], [136, 5586, 2270, 57, ""], [295, 1312, 2290, 18, ""], [364, 4158, 2292, 15, ""], [332, 1738, 2296, 9, ""], [368, 6934, 2296, 11, ""], [117, 6686, 2276, 59, ""], [124, 3180, 2284, 46, ""], [323, 952, 2302, 13, ""], [356, 1658, 2306, 9, ""], [130, 2206, 2284, 55, ""], [105, 612, 2276, 75, ""], [117, 456, 2292, 45, ""], [358, 2936, 2308, 18, ""], [87, 5716, 2270, 95, ""], [369, 6950, 2312, 11, ""], [9, 6846, 2294, 53, ""], [122, 6210, 2292, 61, ""], [294, 1830, 2314, 17, ""], [351, 6012, 2314, 18, ""], [327, 4040, 2322, 8, ""], [359, 5546, 2320, 12, ""], [105, 1688, 2304, 46, ""], [148, 382, 2294, 68, ""], [114, 6470, 2302, 57, ""], [97, 2000, 2280, 111, ""], [369, 3826, 2330, 11, ""], [328, 3522, 2332, 8, ""], [349, 2582, 2326, 21, ""], [353, 3466, 2328, 19, ""], [134, 2334, 2290, 96, ""], [366, 1142, 2332, 15, ""], [360, 3902, 2330, 20, ""], [294, 622, 2332, 17, ""], [339, 6940, 2332, 17, ""], [340, 6806, 2334, 14, ""], [308, 1440, 2334, 16, ""], [299, 6600, 2328, 30, ""], [356, 4264, 2338, 10, ""], [115, 1590, 2304, 79, ""], [344, 2618, 2340, 9, ""], [364, 6054, 2336, 18, ""], [98, 2096, 2312, 68, ""], [290, 5502, 2330, 33, ""], [323, 5466, 2336, 21, ""], [132, 6756, 2308, 83, ""], [327, 1720, 2344, 11, ""], [335, 3380, 2344, 13, ""], [357, 1570, 2348, 12, ""], [338, 3404, 2348, 12, ""], [103, 3022, 2306, 98, ""], [352, 4250, 2352, 10, ""], [311, 2476, 2342, 33, ""], [342, 334, 2352, 14, ""], [75, 1388, 2314, 91, ""], [331, 2578, 2356, 8, ""], [338, 6946, 2356, 10, ""], [365, 1160, 2358, 8, ""], [291, 1474, 2360, 16, ""], [297, 4216, 2354, 31, ""], [291, 5572, 2360, 23, ""], [311, 3314, 2364, 18, ""], [134, 6654, 2348, 55, ""], [344, 3036, 2372, 9, ""], [341, 3538, 2370, 21, ""], [369, 3002, 2372, 17, ""], [359, 4266, 2374, 16, ""], [343, 1804, 2378, 10, ""], [124, 6326, 2354, 60, ""], [335, 6910, 2376, 16, ""], [360, 2116, 2374, 21, ""], [91, 870, 2324, 123, ""], [136, 976, 2350, 73, ""], [121, 420, 2356, 62, ""], [115, 3876, 2360, 55, ""], [329, 3384, 2380, 19, ""], [368, 6360, 2382, 16, ""], [315, 1650, 2376, 29, ""], [352, 1370, 2386, 11, ""], [109, 3942, 2360, 71, ""], [324, 3226, 2392, 9, ""], [120, 1952, 2372, 52, ""], [311, 3342, 2384, 30, ""], [370, 3362, 2396, 11, ""], [350, 452, 2398, 12, ""], [355, 3262, 2398, 13, ""], [105, 6470, 2370, 72, ""], [118, 6736, 2380, 56, ""], [332, 3868, 2400, 19, ""], [94, 4136, 2372, 76, ""], [325, 3218, 2406, 9, ""], [325, 858, 2404, 14, ""], [120, 3468, 2382, 61, ""], [107, 282, 2384, 58, ""], [132, 628, 2386, 58, ""], [368, 4326, 2412, 8, ""], [81, 3152, 2362, 110, ""], [336, 3942, 2414, 8, ""], [345, 3018, 2416, 9, ""], [105, 6096, 2384, 76, ""], [368, 6702, 2416, 14, ""], [327, 574, 2416, 14, ""], [148, 3410, 2404, 42, ""], [148, 6838, 2404, 45, ""], [341, 314, 2418, 17, ""], [119, 6416, 2404, 46, ""], [323, 3902, 2420, 14, ""], [346, 3624, 2420, 16, ""], [87, 5800, 2370, 120, ""], [328, 3216, 2426, 9, ""], [74, 5652, 2370, 123, ""], [335, 2624, 2430, 9, ""], [105, 1862, 2410, 51, ""], [334, 6666, 2426, 21, ""], [125, 4052, 2406, 65, ""], [303, 2398, 2428, 26, ""], [319, 6930, 2428, 30, ""], [78, 2234, 2398, 92, ""], [336, 3270, 2436, 16, ""], [334, 6698, 2438, 13, ""], [125, 1738, 2422, 46, ""], [323, 5936, 2440, 10, ""], [74, 5486, 2396, 102, ""], [363, 1256, 2440, 15, ""], [321, 5344, 2436, 25, ""], [332, 4468, 2442, 14, ""], [330, 332, 2444, 12, ""], [121, 3674, 2422, 60, ""], [351, 834, 2448, 8, ""], [352, 2286, 2448, 10, ""], [328, 1936, 2450, 8, ""], [370, 866, 2446, 18, ""], [118, 6784, 2426, 59, ""], [115, 1554, 2428, 56, ""], [148, 1670, 2432, 48, ""], [125, 486, 2424, 66, ""], [137, 936, 2426, 62, ""], [119, 2552, 2416, 84, ""], [114, 6144, 2434, 48, ""], [132, 792, 2432, 53, ""], [338, 2982, 2452, 14, ""], [332, 1808, 2458, 10, ""], [148, 3532, 2436, 55, ""], [332, 3290, 2460, 12, ""], [337, 2998, 2460, 15, ""], [347, 6420, 2462, 11, ""], [345, 6202, 2458, 19, ""], [338, 4312, 2462, 13, ""], [367, 3024, 2460, 20, ""], [125, 2084, 2432, 77, ""], [352, 5650, 2466, 10, ""], [148, 3930, 2448, 49, ""], [340, 3968, 2466, 16, ""], [115, 6512, 2442, 66, ""], [361, 6472, 2468, 17, ""], [118, 296, 2452, 52, ""], [369, 4464, 2472, 13, ""], [79, 1124, 2418, 122, ""], [367, 4530, 2474, 10, ""], [299, 6392, 2466, 30, ""], [93, 6278, 2426, 111, ""], [329, 5946, 2474, 17, ""], [361, 5286, 2480, 9, ""], [341, 3860, 2478, 13, ""], [368, 6952, 2480, 11, ""], [109, 3426, 2458, 57, ""], [326, 956, 2480, 15, ""], [108, 4240, 2442, 95, ""], [324, 4692, 2482, 16, ""], [367, 3012, 2484, 13, ""], [331, 2154, 2486, 13, ""], [304, 2474, 2480, 31, ""], [354, 4876, 2486, 21, ""], [353, 4806, 2492, 10, ""], [116, 6000, 2454, 87, ""], [80, 1028, 2458, 82, ""], [369, 4548, 2494, 10, ""], [148, 6584, 2472, 63, ""], [137, 2238, 2480, 49, ""], [304, 1728, 2492, 26, ""], [359, 4720, 2496, 18, ""], [91, 3088, 2460, 92, ""], [298, 2110, 2492, 32, ""], [329, 6762, 2498, 21, ""], [330, 2628, 2500, 18, ""], [324, 5316, 2506, 8, ""], [119, 3206, 2478, 65, ""], [335, 322, 2504, 20, ""], [327, 1262, 2506, 21, ""], [321, 6930, 2510, 17, ""], [104, 3588, 2480, 78, ""], [353, 4772, 2518, 8, ""], [348, 280, 2518, 9, ""], [348, 1082, 2516, 16, ""], [120, 564, 2476, 98, ""], [369, 4560, 2518, 14, ""], [104, 6104, 2492, 68, ""], [351, 4724, 2522, 11, ""], [319, 4498, 2518, 23, ""], [134, 5404, 2496, 71, ""], [148, 5744, 2502, 59, ""], [365, 6416, 2522, 21, ""], [356, 1228, 2528, 10, ""], [120, 3700, 2496, 75, ""], [361, 4654, 2530, 8, ""], [330, 3518, 2526, 19, ""], [118, 732, 2508, 56, ""], [368, 5964, 2530, 14, ""], [118, 5610, 2510, 59, ""], [123, 1532, 2508, 66, ""], [341, 832, 2534, 15, ""], [357, 6572, 2532, 21, ""], [341, 7094, 2538, 10, ""], [329, 3496, 2540, 9, ""], [333, 704, 2540, 16, ""], [9, 1838, 2522, 54, ""], [358, 5416, 2542, 16, ""], [103, 1650, 2526, 51, ""], [326, 1058, 2546, 12, ""], [107, 4346, 2506, 93, ""], [324, 2992, 2548, 9, ""], [102, 4242, 2526, 54, ""], [333, 3970, 2544, 18, ""], [361, 5468, 2548, 16, ""], [293, 5364, 2542, 29, ""], [135, 4686, 2534, 46, ""], [329, 1218, 2552, 14, ""], [330, 4652, 2554, 13, ""], [351, 4268, 2554, 15, ""], [353, 4294, 2552, 19, ""], [323, 4436, 2556, 15, ""], [332, 4540, 2554, 21, ""], [92, 4054, 2522, 88, ""], [69, 1152, 2520, 92, ""], [368, 3570, 2558, 16, ""], [354, 1192, 2562, 8, ""], [108, 2574, 2526, 81, ""], [104, 4134, 2530, 74, ""], [368, 5880, 2558, 19, ""], [103, 5832, 2538, 64, ""], [77, 6280, 2538, 66, ""], [150, 4832, 2538, 66, ""], [352, 2994, 2564, 14, ""], [342, 6896, 2566, 12, ""], [352, 4506, 2566, 12, ""], [107, 5528, 2538, 71, ""], [348, 1182, 2570, 10, ""], [345, 3014, 2570, 11, ""], [317, 3436, 2562, 33, ""], [354, 392, 2570, 17, ""], [350, 4648, 2574, 16, ""], [355, 5518, 2578, 8, ""], [339, 5480, 2578, 9, ""], [346, 1608, 2578, 11, ""], [332, 1164, 2578, 12, ""], [303, 778, 2570, 29, ""], [342, 2614, 2576, 19, ""], [368, 5502, 2578, 16, ""], [349, 2492, 2582, 10, ""], [353, 1770, 2582, 15, ""], [125, 7032, 2548, 91, ""], [119, 4594, 2564, 59, ""], [327, 744, 2586, 16, ""], [330, 3052, 2588, 15, ""], [121, 648, 2556, 84, ""], [92, 3122, 2556, 86, ""], [339, 696, 2596, 8, ""], [362, 4752, 2596, 8, ""], [298, 6880, 2586, 29, ""], [366, 2442, 2596, 10, ""], [339, 2494, 2596, 11, ""], [86, 2322, 2562, 80, ""], [347, 4448, 2596, 14, ""], [323, 4802, 2594, 21, ""], [75, 3208, 2564, 82, ""], [348, 310, 2602, 10, ""], [341, 1140, 2600, 15, ""], [355, 5508, 2602, 17, ""], [344, 3988, 2606, 11, ""], [344, 7044, 2608, 9, ""], [120, 6808, 2570, 88, ""], [77, 1424, 2566, 97, ""], [293, 1654, 2606, 18, ""], [347, 3008, 2608, 16, ""], [337, 6544, 2610, 14, ""], [108, 5740, 2576, 85, ""], [328, 384, 2612, 13, ""], [85, 1298, 2568, 112, ""], [102, 3886, 2592, 66, ""], [74, 6478, 2566, 121, ""], [119, 2542, 2598, 59, ""], [102, 3320, 2580, 96, ""], [311, 3688, 2618, 21, ""], [341, 4322, 2618, 21, ""], [324, 352, 2620, 19, ""], [326, 3018, 2624, 12, ""], [323, 3056, 2620, 20, ""], [359, 1578, 2622, 17, ""], [363, 2478, 2622, 17, ""], [338, 5510, 2624, 17, ""], [66, 3610, 2602, 63, ""], [67, 6192, 2600, 67, ""], [370, 5484, 2628, 18, ""], [369, 374, 2630, 15, ""], [9, 2004, 2614, 48, ""], [327, 4750, 2632, 12, ""], [121, 5606, 2606, 65, ""], [101, 3794, 2588, 101, ""], [354, 718, 2632, 16, ""], [327, 1532, 2634, 13, ""], [352, 1716, 2638, 10, ""], [363, 4026, 2640, 9, ""], [104, 468, 2622, 46, ""], [363, 3714, 2640, 15, ""], [369, 5508, 2644, 8, ""], [335, 4730, 2644, 10, ""], [332, 1220, 2642, 18, ""], [94, 6654, 2592, 120, ""], [329, 2992, 2644, 19, ""], [359, 764, 2650, 8, ""], [365, 3112, 2644, 21, ""], [119, 2276, 2630, 51, ""], [366, 4006, 2650, 13, ""], [324, 1976, 2648, 17, ""], [366, 1340, 2654, 8, ""], [122, 2108, 2622, 73, ""], [302, 7154, 2652, 16, ""], [326, 4194, 2658, 14, ""], [364, 6758, 2664, 8, ""], [314, 5960, 2654, 30, ""], [310, 620, 2654, 32, ""], [105, 412, 2646, 52, ""], [361, 1264, 2668, 8, ""], [120, 6550, 2648, 50, ""], [363, 3138, 2666, 18, ""], [357, 2250, 2670, 12, ""], [364, 3714, 2666, 20, ""], [89, 4132, 2636, 87, ""], [334, 3012, 2670, 20, ""], [104, 6022, 2652, 57, ""], [304, 5912, 2666, 30, ""], [100, 4664, 2632, 99, ""], [366, 6830, 2674, 17, ""], [102, 4386, 2658, 51, ""], [329, 1282, 2674, 19, ""], [331, 1914, 2678, 11, ""], [116, 540, 2644, 80, ""], [356, 490, 2680, 9, ""], [336, 2510, 2676, 17, ""], [324, 6594, 2676, 18, ""], [354, 696, 2676, 21, ""], [368, 446, 2680, 14, ""], [346, 1612, 2682, 11, ""], [295, 5956, 2680, 17, ""], [357, 7062, 2684, 9, ""], [123, 7092, 2654, 72, ""], [75, 4534, 2638, 104, ""], [363, 3738, 2684, 12, ""], [352, 2048, 2684, 13, ""], [365, 4702, 2682, 19, ""], [340, 5884, 2688, 12, ""], [365, 3430, 2686, 17, ""], [354, 650, 2686, 18, ""], [365, 3546, 2694, 11, ""], [105, 3060, 2674, 52, ""], [324, 2528, 2696, 8, ""], [104, 5740, 2660, 81, ""], [304, 6486, 2692, 18, ""], [120, 7002, 2672, 62, ""], [368, 2964, 2700, 12, ""], [359, 7104, 2702, 8, ""], [364, 3492, 2702, 11, ""], [360, 568, 2698, 21, ""], [105, 4260, 2676, 67, ""], [339, 6534, 2706, 9, ""], [352, 2118, 2704, 13, ""], [369, 1960, 2702, 21, ""], [94, 1406, 2678, 73, ""], [117, 5580, 2692, 45, ""], [366, 3344, 2712, 8, ""], [118, 2008, 2694, 48, ""], [352, 1930, 2712, 12, ""], [340, 2474, 2712, 16, ""], [346, 7000, 2718, 9, ""], [362, 7016, 2718, 9, ""], [350, 2100, 2718, 10, ""], [337, 1262, 2720, 9, ""], [92, 2424, 2682, 88, ""], [120, 2202, 2702, 54, ""], [365, 4392, 2724, 12, ""], [329, 6370, 2726, 8, ""], [329, 1842, 2720, 20, ""], [103, 2324, 2700, 62, ""], [362, 3026, 2722, 21, ""], [350, 2924, 2732, 9, ""], [327, 5662, 2728, 17, ""], [363, 4016, 2734, 8, ""], [335, 2070, 2734, 17, ""], [362, 6120, 2736, 14, ""], [336, 5870, 2738, 11, ""], [98, 6216, 2702, 84, ""], [292, 3000, 2732, 26, ""], [364, 4386, 2742, 10, ""], [302, 4504, 2732, 31, ""], [64, 3924, 2700, 97, ""], [66, 3814, 2702, 94, ""], [362, 2976, 2744, 10, ""], [66, 1520, 2716, 71, ""], [362, 4670, 2742, 19, ""], [366, 4528, 2744, 16, ""], [329, 3042, 2746, 16, ""], [340, 7066, 2748, 17, ""], [94, 4062, 2726, 66, ""], [352, 1820, 2754, 14, ""], [361, 5656, 2758, 8, ""], [299, 2346, 2754, 20, ""], [118, 5732, 2740, 52, ""], [118, 1674, 2718, 97, ""], [367, 2036, 2758, 17, ""], [325, 2448, 2758, 21, ""], [363, 6634, 2762, 16, ""], [64, 3690, 2738, 65, ""], [95, 3220, 2726, 90, ""], [336, 4740, 2762, 18, ""], [118, 6486, 2742, 59, ""], [337, 2302, 2768, 9, ""], [311, 3732, 2764, 22, ""], [118, 6934, 2734, 87, ""], [369, 1754, 2772, 11, ""], [343, 5554, 2774, 10, ""], [92, 6050, 2728, 106, ""], [360, 5634, 2772, 20, ""], [120, 6328, 2748, 69, ""], [337, 2088, 2784, 11, ""], [349, 2330, 2782, 17, ""], [105, 2224, 2762, 58, ""], [102, 1342, 2742, 99, ""], [370, 2940, 2786, 12, ""], [120, 4238, 2752, 81, ""], [328, 2460, 2790, 8, ""], [105, 7006, 2764, 62, ""], [365, 3562, 2788, 17, ""], [363, 4102, 2788, 18, ""], [342, 1816, 2788, 20, ""], [93, 4350, 2764, 69, ""], [104, 2398, 2768, 65, ""], [356, 5572, 2796, 10, ""], [120, 3090, 2778, 57, ""], [338, 2254, 2800, 17, ""], [102, 4604, 2766, 87, ""], [121, 5900, 2776, 68, ""], [370, 1274, 2804, 14, ""], [358, 4686, 2802, 18, ""], [360, 4704, 2806, 12, ""], [294, 4320, 2802, 24, ""], [355, 1710, 2810, 8, ""], [340, 2404, 2810, 12, ""], [334, 2914, 2808, 17, ""], [103, 1608, 2784, 67, ""], [94, 4454, 2786, 71, ""], [351, 1250, 2812, 20, ""], [92, 6550, 2780, 89, ""], [120, 2994, 2788, 74, ""], [327, 4646, 2820, 10, ""], [357, 6992, 2822, 15, ""], [363, 6790, 2824, 12, ""], [345, 2246, 2824, 14, ""], [105, 6262, 2798, 71, ""], [340, 2356, 2824, 19, ""], [334, 2296, 2826, 15, ""], [149, 6368, 2812, 46, ""], [307, 1326, 2824, 22, ""], [339, 6470, 2832, 12, ""], [363, 3240, 2832, 14, ""], [338, 2264, 2834, 17, ""], [323, 6998, 2842, 9, ""], [340, 1750, 2844, 19, ""], [120, 2444, 2826, 59, ""], [121, 4048, 2814, 83, ""], [67, 3412, 2806, 102, ""], [118, 3146, 2830, 55, ""], [343, 1694, 2852, 12, ""], [348, 3014, 2850, 17, ""], [339, 6360, 2854, 9, ""], [370, 6316, 2856, 8, ""], [327, 2222, 2854, 14, ""], [102, 3728, 2826, 74, ""], [119, 6820, 2840, 47, ""], [359, 5612, 2858, 11, ""], [95, 4164, 2820, 88, ""], [302, 1502, 2858, 24, ""], [103, 4564, 2836, 71, ""], [149, 6408, 2852, 45, ""], [324, 2378, 2864, 21, ""], [360, 6172, 2870, 10, ""], [368, 4524, 2868, 16, ""], [104, 3982, 2852, 51, ""], [119, 5674, 2834, 87, ""], [66, 1450, 2840, 80, ""], [354, 1730, 2870, 20, ""], [92, 4296, 2852, 62, ""], [358, 2922, 2880, 9, ""], [357, 3770, 2880, 9, ""], [362, 6218, 2878, 13, ""], [354, 3806, 2876, 19, ""], [351, 4022, 2880, 13, ""], [365, 3392, 2882, 9, ""], [345, 6358, 2882, 14, ""], [366, 4090, 2880, 21, ""], [364, 3410, 2884, 13, ""], [149, 6746, 2866, 50, ""], [93, 6628, 2840, 108, ""], [350, 6392, 2890, 8, ""], [356, 4064, 2890, 11, ""], [342, 4586, 2886, 19, ""], [334, 3708, 2892, 10, ""], [337, 4554, 2890, 16, ""], [341, 6132, 2894, 9, ""], [149, 2974, 2878, 46, ""], [335, 3942, 2896, 12, ""], [356, 3660, 2894, 17, ""], [344, 6952, 2898, 9, ""], [350, 6274, 2894, 18, ""], [66, 1364, 2870, 67, ""], [357, 6202, 2894, 19, ""], [102, 6074, 2856, 96, ""], [286, 5868, 2894, 23, ""], [149, 3910, 2880, 52, ""], [105, 5748, 2880, 53, ""], [331, 3682, 2902, 11, ""], [330, 6418, 2898, 19, ""], [356, 4472, 2902, 13, ""], [366, 1454, 2900, 18, ""], [325, 3614, 2900, 19, ""], [335, 1238, 2906, 9, ""], [297, 6158, 2896, 30, ""], [338, 6994, 2906, 11, ""], [120, 3156, 2888, 49, ""], [347, 6886, 2910, 14, ""], [363, 4432, 2914, 16, ""], [330, 6220, 2920, 8, ""], [149, 5638, 2898, 57, ""], [334, 6776, 2922, 13, ""], [363, 4114, 2922, 15, ""], [118, 1288, 2898, 65, ""], [325, 3810, 2922, 18, ""], [315, 4474, 2924, 17, ""], [363, 3330, 2926, 13, ""], [67, 3282, 2886, 98, ""], [350, 3462, 2926, 20, ""], [335, 2900, 2930, 19, ""], [66, 1552, 2900, 82, ""], [102, 4228, 2916, 54, ""], [103, 3996, 2920, 49, ""], [102, 1682, 2902, 86, ""], [325, 1234, 2936, 19, ""], [149, 6736, 2926, 44, ""], [340, 2928, 2940, 16, ""], [360, 6874, 2944, 12, ""], [370, 5786, 2944, 13, ""], [103, 4288, 2926, 61, ""], [328, 3900, 2952, 10, ""], [352, 6436, 2956, 10, ""], [105, 6396, 2938, 47, ""], [345, 6818, 2952, 20, ""], [315, 4032, 2948, 30, ""], [353, 4080, 2954, 18, ""], [335, 3782, 2956, 14, ""], [327, 5676, 2958, 12, ""], [335, 5798, 2958, 13, ""], [346, 6060, 2956, 17, ""], [355, 5964, 2960, 10, ""], [368, 1682, 2960, 11, ""], [149, 5728, 2938, 57, ""], [368, 3588, 2962, 15, ""], [361, 5664, 2966, 8, ""], [121, 6922, 2936, 71, ""], [362, 6128, 2966, 11, ""], [355, 6858, 2968, 15, ""], [369, 5756, 2970, 15, ""], [344, 6974, 2972, 12, ""], [339, 5618, 2968, 20, ""], [347, 2862, 2976, 8, ""], [336, 2786, 2976, 8, ""], [334, 1238, 2970, 21, ""], [367, 2836, 2974, 13, ""], [333, 3354, 2980, 13, ""], [327, 5828, 2982, 9, ""], [149, 5900, 2956, 62, ""], [93, 1464, 2954, 70, ""], [343, 5942, 2982, 15, ""], [368, 2906, 2982, 15, ""], [353, 6868, 2984, 12, ""], [370, 4086, 2988, 8, ""], [296, 1380, 2984, 17, ""], [301, 1310, 2980, 25, ""], [335, 4022, 2986, 14, ""], [341, 1664, 2984, 20, ""], [104, 2974, 2956, 78, ""], [311, 3502, 2984, 23, ""], [348, 4056, 2990, 11, ""], [348, 6136, 2988, 18, ""], [350, 6820, 2990, 17, ""], [67, 4362, 2952, 96, ""], [327, 3524, 2994, 13, ""], [326, 3586, 2994, 13, ""], [102, 3072, 2966, 70, ""], [316, 6914, 2992, 19, ""], [331, 2876, 2996, 14, ""], [118, 3432, 2970, 70, ""], [105, 4152, 2962, 87, ""], [342, 1292, 3000, 14, ""], [121, 3186, 2966, 83, ""], [356, 3482, 2998, 20, ""], [361, 1634, 3008, 11, ""], [346, 6872, 3008, 13, ""], [149, 4228, 2990, 57, ""], [326, 1670, 3010, 20, ""], [334, 6540, 3018, 9, ""], [354, 6920, 3020, 8, ""], [349, 2948, 3018, 16, ""], [118, 6608, 2990, 74, ""], [364, 5914, 3020, 16, ""], [365, 1472, 3024, 8, ""], [365, 6008, 3020, 18, ""], [339, 6560, 3026, 8, ""], [369, 3384, 3020, 21, ""], [364, 1388, 3022, 18, ""], [364, 1452, 3028, 21, ""], [332, 4352, 3036, 14, ""], [120, 6486, 3018, 51, ""], [338, 3128, 3036, 16, ""], [336, 6596, 3040, 8, ""], [355, 4170, 3036, 19, ""], [364, 1556, 3040, 15, ""], [339, 5986, 3038, 19, ""], [340, 6770, 3038, 21, ""], [331, 4104, 3040, 17, ""], [353, 6576, 3044, 9, ""], [337, 4368, 3044, 11, ""], [95, 1512, 3016, 68, ""], [349, 3092, 3044, 13, ""], [361, 1326, 3042, 21, ""], [353, 5788, 3046, 17, ""], [355, 4338, 3048, 13, ""], [332, 6896, 3052, 15, ""], [327, 3500, 3054, 13, ""], [348, 1624, 3052, 19, ""], [355, 4214, 3056, 12, ""], [292, 5968, 3056, 16, ""], [336, 3182, 3058, 17, ""], [354, 6722, 3060, 16, ""], [331, 6670, 3066, 10, ""], [345, 3452, 3068, 8, ""], [102, 3404, 3050, 45, ""], [358, 3126, 3066, 14, ""], [64, 6070, 3028, 91, ""], [323, 6786, 3068, 14, ""], [293, 1568, 3068, 22, ""], [118, 6632, 3054, 51, ""], [354, 3166, 3074, 13, ""], [336, 6122, 3076, 11, ""], [103, 3256, 3034, 96, ""], [355, 6760, 3080, 10, ""], [345, 3202, 3078, 20, ""], [365, 6048, 3082, 13, ""], [364, 3392, 3086, 8, ""], [361, 3218, 3100, 13, ""], [368, 3470, 3102, 12, ""], [347, 3260, 3104, 10, ""], [341, 6040, 3110, 17, ""], [363, 1550, 3114, 20, ""], [92, 3334, 3100, 87, ""], [363, 6072, 3162, 10, ""]];
marks.sort((a,b)=>a[2]-b[2]); // 1E.20 深度排序：锚点y小者先画、y大者后画盖住上方物体（修苇湾灯塔被货栈遮挡）；只改绘制顺序，不改坐标/存档/迷雾判定

const data={"version":"chart02-1","width":7560,"height":3400,"wrapX":true,"wrapY":false,"home":"PORT_001","baseSpeed":2,"reservedHalfWidth":16,"ports":{"PORT_001":{"name":"苇湾","x":3300,"y":1550,"berth":[3300,1550],"light":[3328.712,1520.868],"supply":true,"land":"LAND_02","links":["R01","R12","B01"],"approaches":{"R01":[3287.50789,1559.99736],"R12":[3312.49158,1559.99802],"B01":[3316.0,1550.0]}},"PORT_003":{"name":"赤帆埠","x":2922,"y":1720,"berth":[2922,1720],"light":[2923.555,1744.928],"supply":true,"land":"LAND_06","links":["R01","R02"],"approaches":{"R01":[2937.92189,1718.42091],"R02":[2906.0053,1720.41168]}},"PORT_004":{"name":"石钟岬","x":2418,"y":1930,"berth":[2418,1930],"light":[2428.266,1952.769],"supply":true,"land":"LAND_05","links":["R02","R03"],"approaches":{"R02":[2430.44765,1919.94734],"R03":[2402.12834,1927.97756]}},"PORT_005":{"name":"铜泉港","x":1746,"y":1620,"berth":[1746,1620],"light":[1730.37,1639.509],"supply":true,"land":"LAND_05","links":["R03","R04"],"approaches":{"R03":[1758.5232,1629.95838],"R04":[1733.5495,1609.95087]}},"PORT_006":{"name":"榕影洲","x":1200,"y":1390,"berth":[1200,1390],"light":[1199.571,1365.029],"supply":true,"land":"LAND_01","links":["R04","R05"],"approaches":{"R04":[1215.99,1390.56547],"R05":[1184.56305,1394.20722]}},"PORT_007":{"name":"季灯港","x":486,"y":1220,"berth":[486,1220],"light":[473.854,1198.171],"supply":true,"land":"LAND_01","links":["R05","R06"],"approaches":{"R05":[498.80779,1229.58961],"R06":[473.52336,1230.01666]}},"PORT_008":{"name":"白鲸湾","x":7164,"y":1610,"berth":[7164,1610],"light":[7161.673,1585.117],"supply":true,"land":"LAND_04","links":["R06","R07"],"approaches":{"R06":[7179.9471,1608.69999],"R07":[7148.0883,1611.67866]}},"PORT_009":{"name":"冷杉坞","x":6744,"y":1800,"berth":[6744,1800],"light":[6734.291,1775.756],"supply":true,"land":"LAND_04","links":["R07","R08"],"approaches":{"R07":[6756.49839,1790.0105],"R08":[6728.0612,1801.39805]}},"PORT_010":{"name":"灰鲸角","x":6156,"y":1590,"berth":[6156,1590],"light":[6140.405,1609.539],"supply":true,"land":"LAND_07","links":["R08","R09"],"approaches":{"R08":[6168.48172,1600.01033],"R09":[6143.47155,1580.04822]}},"PORT_011":{"name":"绯沙港","x":5400,"y":1240,"berth":[5400,1240],"light":[5401.729,1215.083],"supply":true,"land":"LAND_03","links":["R09","R10"],"approaches":{"R09":[5415.86324,1242.08747],"R10":[5387.55407,1250.05479]}},"PORT_012":{"name":"椰风港","x":4770,"y":1500,"berth":[4770,1500],"light":[4766.002,1475.347],"supply":true,"land":"LAND_03","links":["R10","R11"],"approaches":{"R10":[4785.99755,1499.71974],"R11":[4754.33774,1503.27011]}},"PORT_013":{"name":"银塔湾","x":4098,"y":1830,"berth":[4098,1830],"light":[4108.353,1852.731],"supply":true,"land":"LAND_06","links":["R11","R12"],"approaches":{"R11":[4110.65672,1820.21188],"R12":[4082.07725,1831.5704]}},"PORT_002":{"name":"盐灯埠","x":3396,"y":1550,"berth":[3396,1550],"light":[3378.133,1515.006],"supply":true,"land":"LAND_02","links":["B01"],"approaches":{"B01":[3380.0,1550.0]}}},"land":[{"id":"LAND_01","ring":[[180.6304,356.9086],[183.0209,363.5296],[186.0848,369.8673],[191.2818,374.7515],[197.806,377.6321],[192.8705,389.459],[188.575,401.533],[188.1644,408.336],[190.632,414.6889],[189.6785,421.5092],[185.4782,426.9667],[186.4998,439.7985],[186.9318,452.6637],[192.1684,457.1048],[193.8159,463.7704],[198.4275,468.4745],[204.0805,471.8566],[210.2305,482.6348],[216.56,493.3084],[220.1383,505.3843],[219.4327,517.9593],[217.2333,524.1328],[215.5873,530.4762],[211.9611,536.0021],[206.972,540.3371],[211.7973,545.5847],[212.4068,552.6875],[208.7739,558.7743],[209.3794,565.8369],[207.3043,578.4872],[199.7608,588.8521],[193.2642,590.5042],[188.254,594.9575],[184.5228,600.3427],[182.0364,606.404],[184.3167,612.6325],[185.6324,619.1335],[188.7239,625.3536],[187.6186,632.2111],[183.4451,637.589],[182.0541,644.2526],[181.6173,650.9713],[178.9286,657.1441],[177.3959,663.7092],[175.1463,670.0644],[172.9696,676.6488],[167.97,681.4547],[163.3872,686.5119],[157.6814,690.2562],[150.902,691.4553],[145.0,695.0],[152.9014,700.3159],[161.0401,705.2608],[167.0464,713.2511],[176.5752,716.2711],[181.1772,725.056],[184.57,734.3748],[192.3528,740.5224],[200.8939,745.5637],[211.0468,745.7564],[219.6797,751.1035],[229.0971,747.2382],[239.1407,748.8972],[248.8003,751.3465],[255.8461,758.3938],[265.567,760.2192],[273.3499,766.323],[281.7905,771.8125],[287.1878,780.3124],[296.7259,782.7262],[306.2981,785.0013],[315.063,779.6064],[325.322,780.4332],[334.5352,783.8116],[344.1661,785.6938],[352.5037,790.2889],[361.9876,791.1172],[369.5503,796.6826],[378.2686,800.1695],[387.3464,803.6382],[395.8858,808.2767],[404.8849,803.3831],[415.0,805.0],[410.4053,815.1641],[407.2141,825.8523],[399.7605,834.4912],[396.7465,845.4958],[387.3464,851.9181],[377.9911,858.4054],[369.6455,866.732],[366.6023,878.1214],[373.5164,888.3703],[372.4511,900.6874],[367.4222,911.5413],[367.6589,923.5012],[359.8283,931.9686],[353.6524,941.7089],[347.9702,951.871],[345.8725,963.3232],[339.7977,973.5598],[336.5871,985.0221],[336.7873,996.8223],[337.2807,1008.614],[330.3142,1018.1037],[323.3901,1027.6245],[313.5741,1034.1598],[303.0611,1039.5023],[301.7573,1050.5099],[297.854,1060.8846],[294.6425,1071.7694],[296.9815,1082.8745],[292.9105,1093.5444],[294.3031,1104.8794],[288.2627,1114.2975],[285.0,1125.0],[291.2215,1129.4091],[297.614,1133.5663],[305.5818,1132.7831],[312.5196,1136.7788],[319.6022,1139.3431],[326.5469,1142.2603],[332.6869,1146.623],[339.0193,1150.7014],[344.6862,1155.7656],[351.7463,1158.579],[359.4492,1160.3036],[364.5546,1166.3239],[370.7074,1170.9559],[378.2825,1172.345],[386.0778,1173.8333],[391.2649,1179.8395],[397.3423,1186.0414],[402.8519,1186.7798],[405.7452,1192.8971],[410.3363,1200.5569],[415.656,1207.7298],[421.6533,1214.3467],[428.2702,1220.344],[435.4431,1225.6637],[441.1446,1229.0811],[472.8531,1203.6244],[473.2178,1203.36],[473.5672,1203.0759],[474.0515,1202.7555],[474.5215,1202.4147],[474.9103,1202.1873],[475.286,1201.9387],[475.7993,1201.6674],[476.3005,1201.3742],[476.7097,1201.1861],[477.1079,1200.9755],[477.6453,1200.7558],[478.1728,1200.5132],[478.5985,1200.366],[479.0154,1200.1956],[479.5718,1200.0296],[480.1205,1199.8398],[480.5586,1199.7351],[480.9902,1199.6063],[481.5602,1199.4956],[482.1249,1199.3606],[482.5711,1199.2993],[483.0133,1199.2135],[483.5913,1199.1592],[484.1666,1199.0802],[484.6166,1199.0629],[485.0651,1199.0208],[485.6457,1199.0235],[486.2259,1199.0012],[486.6755,1199.0282],[487.1259,1199.0302],[487.7035,1199.0897],[488.283,1199.1245],[488.7279,1199.1953],[489.1759,1199.2415],[489.7448,1199.3574],[490.3182,1199.4488],[490.7539,1199.5629],[491.1953,1199.6528],[491.7501,1199.8239],[492.3118,1199.971],[492.7342,1200.1273],[493.1646,1200.26],[493.7,1200.4846],[494.2446,1200.6861],[494.6497,1200.883],[495.065,1201.0573],[495.5758,1201.3333],[496.098,1201.5872],[496.4818,1201.8229],[496.8781,1202.037],[497.3594,1202.3618],[497.8541,1202.6656],[498.213,1202.9378],[498.5864,1203.1898],[565.5856,1253.3543],[573.7029,1252.9807],[581.9176,1255.6942],[589.0381,1250.7996],[597.4082,1248.6548],[604.2326,1243.7899],[606.9104,1235.8483],[614.6454,1233.6237],[621.4923,1229.3931],[628.8377,1226.7713],[636.6296,1226.4317],[644.3805,1226.1419],[651.8939,1224.2157],[659.0638,1220.7699],[662.5503,1213.6198],[667.9165,1208.1019],[675.114,1205.3744],[681.9037,1201.3979],[689.0683,1198.145],[695.0477,1192.3578],[696.1355,1184.1079],[698.134,1175.8165],[704.2298,1169.8512],[712.7042,1168.9175],[719.4034,1163.6441],[726.3011,1159.3251],[731.2816,1152.8887],[731.3202,1144.4645],[736.3029,1137.6717],[734.9512,1129.1498],[738.3581,1121.2225],[744.9628,1116.0115],[749.4208,1108.8768],[747.923,1101.0574],[748.2035,1093.1008],[749.5999,1085.1148],[747.4588,1077.2955],[755.3446,1080.7754],[763.946,1080.2192],[770.6188,1074.9554],[778.6813,1072.2664],[786.3323,1069.5236],[792.5891,1064.3358],[800.0359,1060.8149],[808.2683,1061.0974],[813.1234,1054.7515],[819.4288,1049.8439],[822.3282,1042.3163],[827.7879,1036.3781],[833.3764,1030.4623],[839.7111,1025.3536],[839.8573,1016.8162],[845.0,1010.0],[854.1093,1012.2849],[863.2809,1010.2645],[871.8245,1006.7772],[879.1054,1001.1078],[882.491,992.6554],[889.5572,986.9131],[895.8536,980.6708],[900.651,973.2145],[908.5922,970.3319],[916.5896,967.6091],[925.1283,969.8333],[933.4729,966.9654],[940.8404,962.6485],[948.3505,958.5848],[956.6041,955.2202],[965.3477,956.9493],[974.1051,956.0058],[982.8996,955.5152],[991.7996,955.4178],[1000.2923,952.7547],[1008.2223,957.3365],[1017.3801,957.4496],[1026.2047,958.7128],[1035.092,958.0178],[1044.9267,957.7664],[1054.743,958.4192],[1061.0529,950.5485],[1070.181,946.2542],[1077.2475,939.6439],[1079.4514,930.2218],[1083.8569,922.0089],[1090.0,915.0],[1091.6306,922.8134],[1097.1765,928.5537],[1097.1375,936.2344],[1097.9755,943.8693],[1098.6108,951.7992],[1104.1432,957.5157],[1105.0296,965.3468],[1110.3859,971.1279],[1106.8128,978.3883],[1102.9544,985.5013],[1105.0826,993.3411],[1105.7671,1001.4358],[1109.263,1008.927],[1107.4311,1016.9882],[1108.8419,1025.1501],[1115.0238,1030.6628],[1111.2232,1038.0774],[1111.9225,1046.3799],[1104.7108,1050.5963],[1100.9581,1058.0599],[1094.1809,1062.6491],[1090.0529,1069.7169],[1090.6967,1078.0361],[1086.5892,1085.2992],[1092.275,1091.3718],[1093.9784,1099.5143],[1095.3833,1107.4527],[1094.976,1115.5041],[1094.7953,1123.5087],[1096.193,1131.3924],[1091.5332,1138.3268],[1091.6968,1146.6798],[1092.8899,1154.4049],[1096.2286,1161.4727],[1098.7853,1168.9393],[1098.2419,1176.8127],[1098.9934,1184.9704],[1094.3819,1191.7415],[1093.2764,1199.4515],[1090.0471,1206.5393],[1091.3801,1213.9498],[1092.2594,1221.4277],[1092.5379,1228.9569],[1092.1012,1236.4786],[1092.6756,1244.0136],[1091.4824,1251.4756],[1091.458,1259.0101],[1090.1012,1266.4216],[1083.4827,1270.852],[1077.5789,1276.1978],[1072.6087,1282.4049],[1067.0885,1288.1283],[1061.0532,1293.3374],[1055.8286,1299.3593],[1047.6743,1301.4033],[1042.4918,1308.0223],[1035.9509,1313.5818],[1031.0977,1320.6627],[1031.6733,1329.6634],[1026.4909,1337.045],[1030.7156,1344.646],[1033.1178,1353.0037],[1028.8144,1360.9984],[1030.0,1370.0],[1034.1054,1377.9658],[1032.6268,1386.8045],[1037.6753,1393.7273],[1040.8995,1401.6656],[1045.6064,1409.035],[1046.8775,1409.9664],[1194.478,1369.739],[1194.5489,1369.7234],[1194.618,1369.7014],[1195.555,1369.5016],[1196.4905,1369.2953],[1196.5626,1369.2867],[1196.6336,1369.2716],[1197.5856,1369.1646],[1198.5369,1369.051],[1198.6094,1369.0495],[1198.6815,1369.0414],[1199.6394,1369.0283],[1200.5973,1369.0085],[1200.6696,1369.0141],[1200.7422,1369.0131],[1274.8646,1371.6344],[1275.6637,1370.5569],[1280.2548,1362.8971],[1284.073,1354.8242],[1287.0816,1346.4159],[1289.2515,1337.7532],[1290.5618,1328.9196],[1291.0,1320.0],[1290.5618,1311.0804],[1289.2515,1302.2468],[1287.0816,1293.5841],[1284.073,1285.1758],[1280.2548,1277.1029],[1275.6637,1269.4431],[1270.344,1262.2702],[1270.1148,1262.0174],[1269.7723,1259.454],[1271.0619,1249.8472],[1280.5563,1246.6184],[1288.9069,1241.0652],[1295.6143,1233.2391],[1297.423,1223.0918],[1298.8167,1213.7393],[1300.8567,1204.5062],[1307.6917,1197.7535],[1311.6814,1189.0129],[1318.6518,1182.4811],[1327.5449,1178.9933],[1332.9466,1171.3134],[1338.9606,1164.1028],[1348.4592,1161.0786],[1358.2788,1162.7945],[1365.5357,1156.2272],[1374.3872,1152.0509],[1378.7462,1143.7177],[1384.3171,1136.1409],[1391.8329,1130.199],[1396.3308,1121.7396],[1405.4811,1119.3059],[1411.4656,1111.9686],[1417.7788,1105.5241],[1423.3328,1098.4148],[1429.502,1090.9671],[1438.922,1088.7782],[1444.8873,1081.6951],[1448.5828,1073.2039],[1452.6963,1064.6714],[1459.4668,1058.0467],[1466.7856,1052.1009],[1475.5019,1048.5033],[1480.4194,1040.1336],[1488.0137,1034.087],[1486.4261,1024.2655],[1490.4117,1015.1497],[1497.1755,1007.9591],[1497.8422,998.1099],[1498.7318,988.841],[1498.5064,979.5323],[1505.3322,973.2738],[1511.6861,966.5368],[1515.6511,958.1719],[1520.0,950.0],[1529.1224,953.2011],[1537.5428,957.9511],[1547.3159,954.9484],[1556.7844,958.8053],[1561.9139,966.9118],[1566.3036,975.4416],[1573.7669,981.469],[1580.6602,988.1408],[1586.6816,995.4479],[1595.0437,999.8892],[1601.3784,1007.3916],[1601.7621,1017.2031],[1608.3982,1023.7572],[1614.6126,1030.7126],[1613.3535,1040.5319],[1618.6015,1048.926],[1621.8313,1057.5704],[1624.5911,1066.3761],[1629.1936,1074.5395],[1636.3435,1080.5979],[1645.2998,1083.8253],[1651.132,1091.3496],[1660.1616,1093.4196],[1668.0579,1098.264],[1677.0107,1100.9221],[1684.5821,1106.3893],[1693.4773,1109.5996],[1700.0179,1116.4297],[1700.5852,1125.9898],[1706.0029,1133.887],[1711.4243,1141.4282],[1715.0,1150.0],[1716.2367,1138.0933],[1723.6843,1128.7213],[1731.1478,1119.9832],[1738.4641,1111.1214],[1741.828,1099.2673],[1739.4619,1087.1744],[1746.5449,1077.4783],[1754.7865,1068.7459],[1759.7422,1058.1854],[1766.0884,1048.3972],[1768.4648,1036.8253],[1766.7903,1025.1312],[1765.3155,1013.4696],[1767.6177,1001.9428],[1769.7474,989.9483],[1778.4495,981.4231],[1782.4707,970.4253],[1791.0576,962.4636],[1801.5314,957.1851],[1808.3292,947.6273],[1817.2581,939.8374],[1820.0774,928.3283],[1826.1885,918.7668],[1833.9898,910.5263],[1843.6116,903.2043],[1851.7737,894.2842],[1861.385,886.1845],[1873.8648,884.6899],[1872.4259,872.1763],[1878.2984,861.0329],[1881.9633,849.3003],[1890.0,840.0],[1880.4508,834.3078],[1875.0667,824.5814],[1863.9333,824.915],[1854.2218,819.4605],[1843.9026,818.0856],[1833.5161,818.7891],[1822.8805,818.9077],[1813.2899,814.3087],[1804.0322,809.2948],[1797.9232,800.7202],[1791.5891,792.3777],[1782.46,787.2415],[1776.6257,777.8761],[1776.8582,766.8446],[1771.2592,757.5718],[1762.2706,751.5273],[1751.2607,750.2411],[1740.8846,746.3409],[1731.1771,740.0297],[1727.0882,729.197],[1716.372,729.1581],[1706.3437,725.3805],[1695.9579,727.2913],[1685.4311,728.1302],[1676.2106,722.7879],[1666.0069,719.7155],[1655.3122,716.6581],[1648.4284,707.921],[1639.2527,701.3466],[1632.8349,692.0607],[1628.9074,681.3529],[1630.0,670.0],[1630.3298,662.8382],[1631.4065,655.7501],[1627.9811,649.3368],[1626.964,642.1376],[1630.584,635.6927],[1629.8317,628.3391],[1630.4286,621.2875],[1629.7214,614.2462],[1630.0261,606.5298],[1634.5038,600.2381],[1641.3592,597.2489],[1647.0799,592.4317],[1650.1125,585.8302],[1656.2263,581.9062],[1659.1894,575.3781],[1664.7876,570.8996],[1672.2789,569.135],[1677.8742,563.8506],[1681.7908,557.4873],[1684.3195,550.4563],[1685.4942,543.1681],[1684.4507,535.86],[1689.2942,530.2105],[1691.6062,523.1373],[1692.7393,516.2366],[1693.8905,509.339],[1693.2258,502.3001],[1690.5385,495.7605],[1692.0032,488.8026],[1693.0691,481.7726],[1691.7376,474.6773],[1688.0401,468.4769],[1686.7979,461.1625],[1689.2456,454.1588],[1691.5647,447.1591],[1696.7199,441.8869],[1703.0272,438.4775],[1708.7757,434.1924],[1714.5131,429.4051],[1716.6268,422.2379],[1722.7747,418.7843],[1727.4614,413.5156],[1733.1856,409.3939],[1739.9478,407.3872],[1746.2378,403.6309],[1751.9887,399.092],[1752.3707,391.5499],[1756.3635,385.1401],[1759.4517,378.7631],[1759.3756,371.678],[1759.5799,364.7754],[1759.1136,357.8856],[1759.1698,350.6065],[1760.8593,343.5261],[1766.0077,338.4449],[1770.9909,333.2016],[1772.2417,326.0692],[1775.9168,319.8299],[1776.1922,312.3863],[1772.2691,306.0544],[1777.0075,300.7163],[1779.4726,294.0177],[1778.3315,286.956],[1780.0,280.0],[1771.3637,273.884],[1761.7818,269.3923],[1753.2913,262.2534],[1742.2221,261.5278],[1731.9653,257.4644],[1720.9907,258.5911],[1710.4511,255.3902],[1702.4765,247.7919],[1693.2026,242.2892],[1684.4398,236.0045],[1674.061,233.082],[1663.9554,229.3218],[1653.3626,232.4845],[1642.3077,232.4923],[1632.2343,227.9976],[1621.3481,226.2177],[1610.7617,222.4997],[1600.3225,218.3865],[1589.1014,219.849],[1577.8858,218.3455],[1571.5529,209.0474],[1562.247,202.7259],[1557.796,192.0044],[1547.9305,185.886],[1540.0677,178.7647],[1530.5939,173.9916],[1522.3474,166.9237],[1511.704,164.7607],[1501.3951,162.2892],[1491.4076,158.7352],[1482.7515,152.6196],[1473.5417,147.3748],[1462.2433,150.1249],[1453.8464,158.1691],[1442.1817,157.2167],[1431.853,162.7204],[1422.4108,169.2532],[1417.3107,179.5402],[1408.4277,186.3434],[1401.2963,194.9651],[1390.6671,191.0264],[1379.5312,193.1445],[1368.7595,189.4961],[1357.7108,192.1921],[1346.906,193.9269],[1336.4252,197.0745],[1326.0057,200.6263],[1315.0276,201.4402],[1304.4063,197.7262],[1293.3648,199.8925],[1283.2644,204.4238],[1272.1992,204.7601],[1263.4701,212.0548],[1252.1108,212.669],[1243.4929,219.2158],[1234.0266,224.4614],[1223.0817,225.5207],[1213.6484,231.1711],[1202.8387,232.8921],[1192.2132,230.2637],[1181.1583,232.1502],[1171.1253,227.1393],[1161.0124,231.8911],[1150.0,230.0],[1146.5863,236.1984],[1144.2807,242.8885],[1138.3845,246.886],[1133.8616,252.3894],[1127.8231,256.8183],[1120.385,257.6869],[1115.0094,262.8194],[1112.442,269.7943],[1107.516,274.6701],[1104.0534,280.6742],[1100.6736,287.0893],[1094.095,290.1385],[1088.3436,294.5],[1086.3345,301.433],[1081.3062,306.2015],[1077.9132,312.2437],[1070.6704,314.7515],[1063.3017,312.6422],[1056.9894,316.4819],[1052.0637,321.9889],[1044.3873,322.6866],[1037.7815,318.7144],[1032.3463,324.2754],[1024.6202,325.155],[1017.5555,324.5464],[1010.497,323.869],[1003.4669,322.7879],[996.6929,320.6188],[989.8842,323.4162],[982.5351,323.0008],[976.7326,327.3334],[970.0,330.0],[962.8875,328.1802],[955.5971,329.0459],[948.2961,330.6085],[941.1793,328.351],[934.8104,332.6495],[927.1277,332.7728],[919.6768,333.2884],[912.4666,331.3404],[905.8213,327.7857],[898.3082,328.3777],[891.8989,324.985],[885.0642,322.5609],[877.5168,325.1965],[869.9825,322.524],[864.007,317.9113],[857.6358,313.8626],[854.8565,307.0999],[850.2931,301.3872],[844.4489,297.1092],[838.93,292.4189],[832.7987,288.1093],[825.6339,285.9112],[823.4153,278.575],[817.818,273.3394],[812.2603,268.8698],[807.5224,263.5389],[801.1573,259.9991],[796.9088,254.0835],[791.3674,249.2262],[787.6838,242.8442],[782.2174,237.4905],[774.642,236.4149],[771.4108,229.5715],[764.777,225.9293],[763.4624,218.7641],[760.0342,212.3362],[754.4491,207.3639],[753.1542,199.9991],[751.9167,192.9315],[748.3051,186.7315],[743.6544,180.475],[736.1655,178.3094],[729.0426,175.6654],[721.496,176.5457],[713.5784,175.623],[707.5843,170.3685],[702.7199,164.3008],[700.7079,156.7888],[694.2619,154.1163],[689.4598,149.0535],[684.7242,144.1377],[679.9125,139.2963],[676.9092,132.7154],[670.7253,128.9621],[664.916,125.1334],[658.4006,122.6929],[656.0567,115.5758],[650.1408,110.9772],[647.095,104.3952],[642.2039,99.0403],[634.6761,98.3782],[627.1388,98.923],[621.4319,93.9684],[615.0,90.0],[606.8864,92.4049],[598.4804,91.4287],[592.1489,97.4363],[583.4871,98.5097],[575.9209,94.4784],[567.3677,93.8951],[558.7965,93.656],[550.8825,96.9559],[542.1246,97.5711],[534.2269,101.4055],[526.5009,97.4202],[518.0097,95.5563],[512.0907,101.9369],[503.7158,104.3048],[495.3375,105.0065],[487.1862,107.0664],[479.6075,111.1842],[470.9914,110.7902],[464.5986,116.1054],[457.8517,120.9631],[449.2798,122.0011],[441.9847,126.6202],[437.6996,133.9973],[431.3144,139.6552],[426.4531,146.6508],[422.5613,154.2286],[418.1851,161.5333],[412.9689,168.2639],[404.7092,170.7124],[397.5696,175.5334],[390.2558,180.6073],[381.3554,180.7379],[373.678,185.1198],[365.1312,187.3769],[356.9904,191.6211],[352.7021,199.7388],[350.5875,208.2404],[345.4165,215.3121],[342.6477,223.476],[338.6949,231.137],[334.8029,238.8548],[328.3963,244.6573],[327.2247,253.1026],[324.6997,261.2464],[316.1179,264.1934],[310.4913,271.3121],[305.0062,278.6021],[304.658,287.7185],[297.3891,293.5937],[292.8508,301.7643],[283.8659,303.6613],[275.0744,306.3135],[266.7177,303.2004],[257.8029,303.4301],[249.1079,301.3765],[240.3011,302.8805],[232.7233,307.4454],[224.5804,310.9029],[215.7728,310.3287],[206.9934,309.4202],[201.3639,315.9587],[195.363,322.158],[187.7382,326.1901],[180.0,330.0],[178.8097,336.7394],[177.8294,343.5125],[180.6458,349.9145],[180.6304,356.9086]]},{"id":"LAND_02","ring":[[2269.3308,178.7108],[2274.2115,186.6085],[2276.9661,195.0982],[2280.0089,203.4888],[2287.7371,208.3604],[2293.4906,215.4566],[2301.0118,220.4271],[2308.3402,225.6778],[2314.418,233.6202],[2324.0229,236.407],[2325.936,245.7776],[2329.9323,254.4665],[2332.644,263.648],[2339.5315,270.2975],[2347.0846,276.1894],[2350.7087,285.0567],[2351.1591,294.3466],[2349.5794,303.5123],[2346.2856,312.5208],[2348.086,321.9421],[2341.9813,329.2707],[2338.1798,338.0186],[2338.9657,347.6549],[2335.6278,356.7287],[2338.1799,365.6156],[2340.6762,374.5183],[2341.4201,384.1233],[2347.2249,391.8118],[2355.0344,395.8939],[2362.395,400.7387],[2371.0601,402.2799],[2379.706,403.9253],[2386.4912,409.6076],[2391.3006,417.0372],[2399.3828,420.6401],[2406.0569,426.4505],[2408.4153,435.5462],[2413.8038,443.2441],[2421.8901,447.7762],[2429.2681,453.3879],[2438.5396,449.9091],[2448.0688,452.6034],[2455.9209,457.8006],[2463.3216,463.6229],[2472.0929,466.2364],[2477.2542,473.7947],[2482.3048,480.8215],[2488.4229,486.9417],[2494.3897,493.7847],[2496.0992,502.7014],[2502.5338,508.6749],[2509.62,513.8586],[2518.3211,516.5456],[2526.1694,521.1645],[2535.5601,522.1509],[2542.8615,528.1382],[2550.9499,533.4044],[2556.1961,541.5058],[2559.1295,550.5408],[2560.0,560.0],[2557.9456,567.4352],[2553.2914,573.5868],[2545.6266,575.4517],[2540.1484,581.1278],[2536.4125,587.743],[2535.5159,595.2871],[2529.159,599.4718],[2525.0159,605.8558],[2520.2316,611.5662],[2516.0331,617.72],[2510.0984,622.4029],[2502.9048,624.727],[2496.5365,629.246],[2488.7383,628.8406],[2482.1285,632.2877],[2476.7853,637.4859],[2469.0483,636.8554],[2462.2003,640.5109],[2454.621,640.25],[2447.6775,637.2004],[2440.2351,639.2553],[2432.7387,637.4068],[2425.8437,640.3266],[2419.4131,644.1623],[2413.1078,648.7236],[2405.3772,649.6173],[2402.0537,656.6743],[2395.6236,661.0904],[2387.9137,659.4606],[2380.1677,660.9092],[2372.3991,663.4952],[2367.9366,670.3599],[2360.485,669.0722],[2352.9322,668.6978],[2345.5672,670.7111],[2339.1368,674.8279],[2332.8177,670.7182],[2326.0299,667.4399],[2318.497,668.3862],[2310.985,667.2869],[2304.0025,665.6278],[2296.8515,665.0196],[2289.6107,664.9944],[2282.7103,662.8006],[2276.1587,658.4714],[2268.308,658.2916],[2260.7901,659.6707],[2254.087,663.3435],[2247.7847,667.4803],[2244.0428,674.0248],[2237.3659,677.0889],[2231.1402,680.989],[2223.6947,683.961],[2219.2629,690.6414],[2211.6529,692.8213],[2203.9612,690.9498],[2196.5152,693.0228],[2188.8678,694.1439],[2181.6626,690.7631],[2173.7175,691.2319],[2168.1167,697.101],[2165.0066,704.5939],[2157.0473,706.0312],[2150.0,710.0],[2154.7364,716.933],[2155.0421,725.3238],[2152.2453,732.9458],[2151.2486,741.0034],[2151.6909,749.0552],[2155.9576,755.8979],[2158.3836,763.5535],[2157.0836,771.4784],[2162.7371,777.7518],[2166.231,785.4402],[2174.2607,787.7641],[2181.9747,790.9848],[2183.7838,798.8234],[2187.5973,805.9068],[2191.7964,812.7055],[2196.8639,818.8841],[2203.0651,824.3536],[2204.6775,832.4635],[2206.8749,840.2124],[2212.3402,846.1287],[2215.5059,853.5653],[2219.2233,860.7421],[2219.7145,868.8552],[2218.3846,876.8736],[2219.7424,885.3784],[2224.7282,892.401],[2230.8028,898.8086],[2239.4955,900.3554],[2246.0072,904.9849],[2252.8267,909.1477],[2260.1667,912.5092],[2268.1683,913.5818],[2275.4404,916.3971],[2281.4466,921.3706],[2285.2521,928.3296],[2291.8739,932.6954],[2298.2299,938.4144],[2299.6513,946.8456],[2307.8177,948.2112],[2314.5888,952.9764],[2315.017,960.9631],[2318.3846,968.2177],[2322.0324,975.288],[2327.7263,980.8445],[2332.8163,986.6923],[2337.1428,993.1255],[2344.0443,997.0046],[2348.7239,1003.3906],[2355.9927,1005.6954],[2363.4663,1007.2096],[2371.0305,1008.1727],[2378.4498,1009.9333],[2384.1001,1015.5017],[2390.1069,1020.6836],[2398.3432,1019.6448],[2405.721,1023.4506],[2412.0052,1028.3321],[2417.4198,1034.1634],[2421.5757,1041.2195],[2428.6185,1045.398],[2436.8804,1047.7077],[2443.5094,1053.153],[2451.6751,1051.1601],[2460.0,1050.0],[2467.3533,1049.2138],[2474.7469,1049.3663],[2481.5824,1052.2707],[2488.8926,1053.582],[2495.9621,1050.4347],[2501.1758,1044.7162],[2508.7263,1044.1025],[2516.293,1043.7418],[2523.3591,1042.298],[2529.883,1039.2235],[2536.5492,1036.0626],[2543.9199,1036.3834],[2549.7664,1032.2516],[2555.9649,1028.6694],[2563.0161,1026.6548],[2568.5083,1021.7955],[2575.4591,1026.1678],[2583.6455,1026.8126],[2591.378,1024.7196],[2598.5653,1021.1816],[2605.6631,1023.7815],[2612.936,1025.8416],[2620.3616,1028.0533],[2626.0919,1033.2682],[2632.0839,1028.1787],[2639.8565,1026.9981],[2644.2061,1020.5778],[2650.9003,1016.6631],[2658.2956,1015.5495],[2665.6604,1014.2499],[2672.3489,1010.5009],[2680.0,1010.0],[2683.3956,1018.2125],[2687.2099,1026.239],[2687.2121,1035.1403],[2688.3287,1043.9714],[2687.8857,1053.1407],[2683.6655,1061.2931],[2687.9862,1069.6072],[2686.9796,1078.9228],[2689.3094,1088.0658],[2696.022,1094.6964],[2696.6736,1104.1099],[2702.0923,1111.8348],[2699.3329,1120.5693],[2699.3163,1129.7294],[2700.7104,1139.1567],[2696.2451,1147.5756],[2695.8409,1156.7385],[2691.1232,1164.6039],[2686.7255,1172.7675],[2687.4841,1182.0093],[2683.8868,1190.5789],[2684.8988,1199.8176],[2687.5024,1208.4936],[2688.0442,1217.5356],[2689.2959,1226.8433],[2687.2224,1236.003],[2685.0172,1245.2055],[2679.1593,1252.6375],[2671.0914,1257.9189],[2662.3627,1262.0168],[2660.3176,1271.5434],[2655.3777,1279.9419],[2657.8022,1289.0684],[2662.3055,1297.3686],[2662.6712,1306.7914],[2665.0192,1315.9244],[2673.4342,1321.1001],[2676.9018,1330.3509],[2679.642,1339.5586],[2686.2409,1346.5404],[2694.8348,1350.3879],[2700.9216,1357.5717],[2706.7344,1365.0666],[2715.4551,1368.7962],[2722.08,1375.5194],[2728.4569,1382.4781],[2738.075,1383.6142],[2746.2238,1388.8483],[2745.6323,1398.1293],[2747.5385,1407.2316],[2751.9666,1415.4542],[2753.5257,1424.6623],[2758.2279,1432.7268],[2759.6653,1441.9507],[2763.2267,1450.4779],[2768.7327,1457.8996],[2767.1883,1467.4443],[2771.0972,1476.2877],[2772.8828,1485.5155],[2771.5628,1494.8214],[2771.0753,1504.2353],[2768.4758,1513.2963],[2763.9454,1521.4997],[2760.0,1530.0],[2768.439,1524.1834],[2778.527,1522.3724],[2788.4782,1523.8341],[2798.0117,1527.0395],[2806.685,1521.9551],[2816.1257,1518.4979],[2822.688,1510.689],[2825.8543,1500.9927],[2830.5339,1492.8534],[2837.7663,1486.8669],[2844.9394,1480.5481],[2854.3027,1478.6218],[2862.1898,1473.4512],[2869.9026,1468.024],[2873.952,1459.4995],[2877.2967,1450.6747],[2883.6803,1443.6103],[2887.4525,1434.868],[2895.3838,1429.65],[2904.4766,1426.9198],[2910.2799,1419.2969],[2919.492,1416.6656],[2924.339,1408.8057],[2931.6004,1403.1009],[2939.4518,1398.1509],[2947.5563,1393.6272],[2955.6787,1389.0917],[2963.0554,1383.4232],[2972.0765,1380.5627],[2981.1824,1377.9848],[2990.5462,1379.4127],[3000.0,1380.0],[3009.07,1381.6901],[3016.1706,1387.5809],[3022.8653,1393.7905],[3031.5127,1396.7229],[3040.1467,1393.1249],[3049.4823,1393.7073],[3058.4702,1395.3183],[3067.1603,1398.1215],[3075.6401,1401.9945],[3083.2588,1407.3667],[3085.341,1416.6867],[3091.452,1424.0252],[3099.5635,1428.2294],[3108.6705,1428.9599],[3115.9265,1434.2694],[3124.0052,1438.2158],[3133.3601,1437.8614],[3142.0454,1441.3549],[3150.6348,1444.5871],[3159.5867,1446.6089],[3164.4895,1454.4981],[3168.3618,1462.9408],[3176.718,1467.5429],[3182.0317,1475.4656],[3190.0,1478.4367],[3190.0,1495.0],[3192.2,1496.4991],[3194.4,1496.7634],[3196.6,1499.2363],[3198.8,1498.5314],[3201.0,1501.0785],[3203.2,1501.3704],[3205.4,1502.8598],[3207.6,1503.5021],[3209.8,1504.1856],[3212.0,1506.0],[3214.5,1506.234],[3217.0,1506.7596],[3219.5,1506.4574],[3222.0,1507.6767],[3224.5,1506.4293],[3227.0,1506.8121],[3229.5,1507.1528],[3232.0,1508.2529],[3234.5,1509.857],[3237.0,1509.0],[3238.3,1510.2712],[3239.6,1511.8624],[3240.9,1514.6854],[3242.2,1514.6957],[3243.5,1517.944],[3244.8,1518.6814],[3246.1,1520.5321],[3247.4,1521.0903],[3248.7,1522.5083],[3250.0,1525.0],[3251.1,1524.4529],[3252.2,1525.3228],[3253.3,1524.2891],[3254.4,1522.6429],[3255.5,1522.5764],[3256.6,1523.3862],[3257.7,1521.9705],[3258.8,1523.2708],[3259.9,1522.6716],[3261.0,1522.0],[3261.3,1521.3341],[3261.6,1520.7636],[3261.9,1521.4205],[3262.2,1519.7776],[3262.5,1518.6514],[3262.8,1519.4629],[3263.1,1518.2431],[3263.4,1518.0228],[3263.7,1517.1036],[3264.0,1517.0],[3265.3,1515.9192],[3266.6,1517.8656],[3267.9,1516.3566],[3269.2,1516.4148],[3270.5,1516.2821],[3271.8,1517.3723],[3273.1,1515.2711],[3274.4,1515.0819],[3275.7,1515.5692],[3277.0,1516.0],[3277.9,1515.7468],[3278.8,1513.4799],[3279.7,1511.1485],[3280.6,1510.9398],[3281.5,1509.167],[3282.4,1507.2893],[3283.3,1506.521],[3284.2,1504.6165],[3285.1,1504.2098],[3286.0,1503.0],[3287.0,1501.986],[3288.0,1502.8272],[3289.0,1502.2166],[3290.0,1502.1399],[3291.0,1501.6046],[3292.0,1500.7392],[3293.0,1498.5475],[3294.0,1498.6998],[3295.0,1499.6852],[3296.0,1498.0],[3297.0,1497.5194],[3298.0,1499.7054],[3299.0,1499.4172],[3300.0,1499.9808],[3301.0,1500.5561],[3302.0,1500.3512],[3303.0,1500.5095],[3304.0,1500.0107],[3305.0,1499.528],[3306.0,1501.0],[3306.7,1502.9597],[3307.4,1503.2722],[3308.1,1504.3492],[3308.8,1507.2996],[3309.5,1507.5832],[3310.2,1507.9481],[3310.9,1510.2006],[3311.6,1510.8483],[3312.3,1511.5364],[3313.0,1514.0],[3314.0,1514.4869],[3315.0,1513.3126],[3316.0,1514.0589],[3317.0,1515.1498],[3318.0,1515.3326],[3319.0,1514.9337],[3320.0,1516.3798],[3321.0,1515.4231],[3322.0,1515.1455],[3323.0,1516.0],[3323.3,1516.2374],[3323.6,1518.4923],[3323.9,1519.323],[3324.2,1520.1768],[3324.5,1521.7998],[3324.8,1521.6975],[3325.1,1523.1365],[3325.4,1524.8206],[3325.7,1525.6537],[3326.0,1526.0],[3327.3,1524.6603],[3328.6,1525.2456],[3329.9,1524.6862],[3331.2,1525.8873],[3332.5,1524.6522],[3333.8,1525.8289],[3335.1,1523.8486],[3336.4,1524.6487],[3337.7,1525.205],[3339.0,1524.0],[3339.9,1523.2079],[3340.8,1522.3876],[3341.7,1520.7669],[3342.6,1519.8147],[3343.5,1520.1293],[3344.4,1519.1008],[3345.3,1519.3078],[3346.2,1517.9237],[3347.1,1515.8724],[3348.0,1516.0],[3349.6,1515.7363],[3351.2,1516.3022],[3352.8,1514.58],[3354.4,1516.4653],[3356.0,1514.6074],[3357.6,1515.7541],[3359.2,1516.0193],[3360.8,1515.2682],[3362.4,1515.3001],[3364.0,1515.0],[3364.8,1514.989],[3365.6,1517.3648],[3366.4,1517.3644],[3367.2,1517.2051],[3368.0,1518.0825],[3368.8,1518.9569],[3369.6,1520.7588],[3370.4,1520.4056],[3371.2,1520.631],[3372.0,1522.0],[3373.1,1520.7805],[3374.2,1520.2822],[3375.3,1520.9875],[3376.4,1519.6118],[3377.5,1518.9516],[3378.6,1519.2018],[3379.7,1518.7308],[3380.8,1518.0708],[3381.9,1517.3764],[3383.0,1518.0],[3383.4,1517.2037],[3383.8,1515.5865],[3384.2,1514.1874],[3384.6,1514.4846],[3385.0,1512.0245],[3385.4,1511.7471],[3385.8,1509.7084],[3386.2,1509.9616],[3386.6,1507.5468],[3387.0,1507.0],[3388.7,1507.1491],[3390.4,1505.0815],[3392.1,1506.609],[3393.8,1506.372],[3395.5,1505.7347],[3397.2,1503.5609],[3398.9,1503.9248],[3400.6,1503.1948],[3402.3,1503.3966],[3404.0,1503.0],[3405.0,1504.2234],[3406.0,1503.6647],[3407.0,1505.0528],[3408.0,1505.9906],[3409.0,1507.2042],[3410.0,1507.7038],[3411.0,1508.9104],[3412.0,1509.1835],[3413.0,1511.4289],[3414.0,1512.0],[3414.8,1513.7593],[3415.6,1515.1526],[3416.4,1516.0304],[3417.2,1518.4921],[3418.0,1517.815],[3418.8,1519.4491],[3419.6,1521.3235],[3420.4,1523.1791],[3421.2,1524.4729],[3422.0,1526.0],[3423.2,1525.2714],[3424.4,1524.5546],[3425.6,1524.589],[3426.8,1525.7948],[3428.0,1523.7455],[3429.2,1525.2],[3430.4,1522.831],[3431.6,1524.0638],[3432.8,1523.4768],[3434.0,1523.0],[3435.8,1519.9557],[3437.6,1517.0938],[3439.4,1516.2092],[3441.2,1513.5201],[3443.0,1510.8574],[3444.8,1507.6781],[3446.6,1506.8976],[3448.4,1504.7509],[3450.2,1500.6357],[3452.0,1499.0],[3453.4,1500.0497],[3454.8,1501.5637],[3456.2,1501.9185],[3457.6,1501.0886],[3459.0,1502.5896],[3460.4,1503.6397],[3461.8,1503.1273],[3463.2,1503.8352],[3464.6,1505.656],[3466.0,1506.0],[3468.2,1506.2],[3470.4,1505.1803],[3472.6,1503.8082],[3474.8,1502.2832],[3477.0,1501.9077],[3479.2,1501.1253],[3481.4,1500.4211],[3483.6,1499.0624],[3485.8,1498.0315],[3488.0,1497.0],[3489.2,1496.0542],[3490.4,1493.2205],[3491.6,1492.2918],[3492.8,1492.1423],[3494.0,1490.4304],[3495.2,1488.1516],[3496.4,1487.379],[3497.6,1484.704],[3498.8,1484.6014],[3500.0,1483.0],[3500.0,1502.7788],[3505.0851,1498.7302],[3513.9357,1497.6999],[3521.6914,1493.3129],[3526.5718,1485.7845],[3531.5372,1478.312],[3539.2141,1473.2092],[3543.8007,1465.2133],[3543.5927,1455.6576],[3549.3668,1448.0409],[3550.3251,1439.043],[3550.0,1430.0],[3548.345,1423.1668],[3550.8149,1416.5842],[3553.0491,1409.9488],[3558.5057,1405.5616],[3555.8739,1399.3357],[3552.5091,1393.4734],[3553.6687,1386.8158],[3554.0636,1380.0694],[3563.2579,1371.1123],[3574.4128,1364.7613],[3578.0502,1359.1813],[3583.609,1355.5116],[3585.2841,1349.1838],[3588.0175,1343.236],[3593.0857,1331.9986],[3596.0364,1320.0295],[3591.0181,1308.4831],[3591.4865,1295.9019],[3592.2631,1283.804],[3597.6367,1272.9372],[3597.3176,1260.8866],[3600.9682,1249.3978],[3607.0027,1245.3275],[3609.3179,1238.4267],[3611.1076,1231.6254],[3610.1164,1224.6628],[3615.8996,1221.2134],[3620.9652,1216.7767],[3625.2286,1211.5481],[3628.2546,1205.5183],[3624.1532,1200.0145],[3621.449,1193.7057],[3621.235,1186.8912],[3620.7373,1180.0915],[3619.2068,1173.3748],[3620.5346,1166.615],[3622.1261,1160.0242],[3625.1222,1153.9418],[3636.596,1148.218],[3646.534,1140.1156],[3651.1823,1135.1874],[3656.9709,1131.6679],[3663.5842,1129.0031],[3670.3876,1131.136],[3669.7417,1124.0854],[3673.6961,1118.2124],[3678.3532,1113.3826],[3683.9375,1109.6637],[3690.5143,1098.6438],[3700.0,1090.0],[3706.9444,1092.696],[3714.1022,1090.6324],[3719.1868,1095.8489],[3726.1497,1097.9897],[3733.2272,1097.6881],[3740.2754,1096.9769],[3747.4276,1098.476],[3752.9885,1103.2169],[3759.2849,1107.0337],[3761.7059,1113.9872],[3766.814,1118.674],[3771.5763,1123.7118],[3777.6607,1127.4836],[3782.2396,1132.9864],[3788.7616,1135.8026],[3795.7228,1137.2206],[3802.6787,1134.4809],[3808.4445,1129.7221],[3815.9382,1129.5627],[3823.0423,1131.9528],[3830.3654,1133.6191],[3835.582,1139.0221],[3842.7783,1138.8214],[3849.9767,1138.927],[3856.9104,1140.7039],[3861.6909,1146.0312],[3866.4792,1151.4212],[3873.5305,1152.9242],[3880.4414,1153.3593],[3887.2315,1154.7178],[3893.2808,1158.1686],[3900.0,1160.0],[3907.1476,1159.0516],[3912.3573,1154.0671],[3919.4255,1152.3143],[3925.9944,1155.4579],[3931.6425,1151.937],[3936.1676,1147.0561],[3942.0436,1143.7982],[3946.2857,1138.5879],[3947.0874,1131.8728],[3950.1281,1125.8321],[3954.2276,1120.4817],[3959.7532,1116.6217],[3970.075,1108.8323],[3978.9063,1099.3867],[3991.7191,1097.4138],[4004.6514,1098.3168],[4016.9095,1094.2875],[4028.648,1088.93],[4034.2245,1084.6737],[4036.5293,1078.0479],[4043.1698,1076.8259],[4049.4338,1074.3055],[4059.3502,1066.3334],[4070.0152,1059.3946],[4073.1756,1052.9017],[4074.7596,1045.8563],[4080.4899,1041.5253],[4086.6475,1037.8269],[4092.6285,1034.4681],[4098.8508,1031.5809],[4103.1683,1026.0745],[4109.3053,1022.7132],[4116.1066,1024.634],[4123.1251,1023.8043],[4130.4309,1023.2171],[4135.8321,1018.2628],[4142.8288,1020.1209],[4150.0539,1019.6685],[4155.1298,1014.4106],[4161.9164,1011.6989],[4164.5425,1004.9196],[4164.6497,997.6502],[4170.6327,993.2913],[4173.6759,986.5432],[4177.1815,979.9595],[4177.1621,972.5006],[4175.9345,965.2775],[4172.5126,958.7991],[4177.1485,953.0765],[4178.1649,945.7821],[4184.32,942.2505],[4190.3721,938.5453],[4194.2731,932.7302],[4200.5816,929.6913],[4205.2389,924.7951],[4210.0,920.0],[4206.043,914.2761],[4199.8334,911.1359],[4196.3341,904.9331],[4189.7828,902.1404],[4183.6274,898.8061],[4178.1821,894.4068],[4171.107,895.5048],[4164.2802,893.347],[4157.0307,892.6699],[4149.8734,894.0071],[4144.6711,888.4401],[4137.1509,887.215],[4132.6183,881.5139],[4125.976,878.5258],[4124.2029,871.3507],[4118.7665,866.3437],[4111.729,868.4026],[4106.76,873.7946],[4099.6769,873.5497],[4092.7205,872.1935],[4086.2902,874.7108],[4079.4363,873.8675],[4073.2005,876.3976],[4066.5817,877.6133],[4060.1755,875.3331],[4053.4261,874.5055],[4046.7289,875.5269],[4039.955,875.6281],[4033.1753,876.961],[4026.5063,878.7679],[4020.3979,875.079],[4013.266,874.8409],[4010.2496,868.4631],[4004.5042,864.3687],[4000.3486,858.8465],[3998.0903,852.3148],[3995.0365,846.164],[3993.6286,839.4427],[3991.6114,832.795],[3987.1894,827.4372],[3982.3077,821.7042],[3974.9562,820.0759],[3970.6947,814.3232],[3965.6132,809.2802],[3958.9536,806.6047],[3951.927,805.1437],[3944.7933,805.6677],[3937.6405,805.7111],[3933.2232,800.2898],[3926.7472,797.6506],[3922.6362,792.2587],[3918.1383,787.1852],[3914.6638,781.1379],[3912.0767,774.6611],[3911.0937,767.622],[3913.0142,760.7789],[3909.7907,754.4373],[3911.0747,747.4402],[3908.9504,740.9501],[3909.0023,734.1215],[3901.934,732.3974],[3896.6918,727.3525],[3891.6845,722.0763],[3890.0,715.0],[3895.5661,710.3641],[3902.3946,707.9463],[3907.1928,702.3763],[3908.7925,695.2007],[3913.8847,690.3261],[3919.4292,685.9727],[3920.457,678.8381],[3924.3765,672.7886],[3925.2507,665.8111],[3928.7681,659.7219],[3931.6326,653.3767],[3936.1518,648.0812],[3939.9717,641.9711],[3943.7301,635.823],[3941.0952,628.8138],[3942.5194,621.4623],[3940.7057,614.6649],[3942.8884,607.9768],[3942.1469,601.0772],[3944.6362,594.5998],[3944.2742,587.8099],[3945.5207,581.1256],[3948.6291,574.8662],[3948.2001,567.8908],[3953.3246,562.5951],[3953.9768,555.2548],[3955.4475,548.2583],[3953.5404,541.3679],[3958.1911,536.1158],[3961.9186,530.1727],[3962.8252,523.2401],[3963.7391,516.3086],[3967.4332,509.399],[3966.1451,501.6705],[3960.8463,496.1093],[3959.0564,488.6392],[3957.9062,481.6103],[3958.8125,474.5458],[3960.7555,467.7312],[3961.2463,460.662],[3959.8435,453.2392],[3961.7607,445.9324],[3958.3373,439.318],[3953.1619,433.9621],[3949.5451,427.6002],[3949.65,420.2829],[3945.0337,414.8496],[3942.0777,408.3617],[3945.63,401.4247],[3951.1374,395.9102],[3951.962,388.2137],[3954.3466,380.8496],[3960.6675,375.79],[3963.903,368.3681],[3971.3542,365.8644],[3978.7405,363.1754],[3976.4391,355.8885],[3976.7894,348.2548],[3981.0447,341.808],[3982.0184,334.145],[3979.7526,327.0324],[3977.9734,319.7828],[3977.1814,312.1439],[3980.0,305.0],[3967.1037,303.5223],[3954.4638,306.4765],[3942.3154,310.4786],[3930.2761,314.7974],[3917.5834,315.2551],[3904.9479,313.9669],[3898.4303,315.5967],[3892.2391,318.2053],[3886.2693,314.9942],[3879.6071,313.7432],[3872.8183,316.5905],[3868.5991,322.6232],[3868.0173,329.8042],[3864.7829,336.2418],[3857.6876,337.0861],[3850.57,337.7144],[3845.8352,343.085],[3840.4414,347.7934],[3834.3326,350.5546],[3827.6302,350.6909],[3822.047,354.2263],[3815.8204,356.4399],[3809.2127,358.638],[3802.6516,356.3041],[3796.2387,357.8125],[3789.9318,359.7162],[3777.8704,356.2435],[3766.85,350.236],[3754.455,347.1639],[3744.4669,339.2071],[3738.8835,335.4507],[3732.5767,333.1034],[3727.3351,328.7475],[3724.1745,322.7094],[3717.6036,324.1888],[3711.079,322.5171],[3704.533,322.0827],[3698.0875,320.8596],[3692.156,317.5624],[3687.0609,313.0799],[3680.318,313.9002],[3673.5662,313.1571],[3660.5684,313.3452],[3648.2147,317.3905],[3636.5028,312.5125],[3624.7132,307.8252],[3618.6578,310.8575],[3611.9169,310.2082],[3605.4243,309.2778],[3599.3613,306.7759],[3586.8225,304.2121],[3574.1637,302.3282],[3563.783,294.8399],[3553.8869,286.7221],[3541.8145,283.5246],[3529.3715,282.4564],[3517.0941,279.6201],[3504.5454,280.7647],[3498.0763,283.3108],[3491.211,282.2163],[3484.8166,280.1886],[3478.5165,277.8847],[3471.7484,277.1532],[3466.3468,273.0103],[3459.6561,272.5434],[3453.7593,269.3476],[3447.93,265.7947],[3441.7223,262.954],[3437.6317,257.3418],[3431.7234,253.6918],[3426.059,249.2194],[3422.4615,242.9626],[3420.2727,236.06],[3421.0436,228.8599],[3419.8869,221.8185],[3414.5672,217.0623],[3411.6467,210.9988],[3408.9411,204.8364],[3401.974,203.8948],[3396.4676,199.5235],[3390.7414,195.8498],[3385.7179,191.2616],[3385.862,184.2872],[3388.6524,177.8938],[3386.6824,171.3228],[3383.8136,165.0915],[3378.7997,160.4815],[3375.9984,154.2732],[3373.8958,147.926],[3372.6094,141.3647],[3360.2576,137.5058],[3348.3452,132.4507],[3346.4393,125.8485],[3343.4013,119.6847],[3337.3683,116.4416],[3331.5865,112.7693],[3320.507,105.9877],[3307.7766,103.4023],[3297.7462,95.3045],[3290.0,85.0],[3282.8851,88.8895],[3276.503,93.8913],[3270.4345,99.6766],[3262.2562,101.5238],[3254.114,100.1401],[3245.8671,99.6932],[3237.7743,101.4296],[3230.1063,104.546],[3222.6065,108.1557],[3215.1764,111.9068],[3206.779,109.2211],[3198.5365,112.3497],[3194.3722,119.5698],[3188.7356,125.7098],[3182.3844,131.1995],[3174.6154,134.3799],[3166.0185,134.344],[3158.8122,139.0318],[3151.9466,144.1439],[3143.4206,144.9036],[3134.2938,143.7672],[3126.4552,148.5782],[3119.592,154.1209],[3115.1208,161.7257],[3106.8912,159.2308],[3098.2993,158.8728],[3091.5753,153.5252],[3083.783,149.9072],[3075.3925,149.1905],[3066.9791,149.5497],[3058.5867,150.2565],[3050.3599,152.0599],[3043.9183,157.5296],[3037.0607,162.4679],[3036.1356,171.1771],[3030.8821,178.1847],[3025.3477,184.5051],[3018.6687,189.6009],[3017.6652,198.1713],[3012.665,205.2038],[3004.1602,207.8173],[2998.9611,215.0376],[2990.7733,217.9059],[2982.1785,216.7234],[2974.9454,221.3081],[2969.2016,227.6599],[2960.8299,229.072],[2952.3831,229.9279],[2943.5217,231.154],[2935.2313,227.7928],[2927.0002,224.9562],[2918.3287,224.1808],[2913.9419,232.6101],[2905.8589,237.6064],[2897.0372,240.657],[2887.7156,240.1676],[2880.9469,245.1147],[2873.8037,249.5038],[2871.0,257.6328],[2864.9081,263.7016],[2859.6269,270.354],[2855.2721,277.6464],[2847.8451,281.7573],[2840.0,285.0],[2830.0308,289.2499],[2819.6219,286.2328],[2812.162,278.3885],[2801.4308,276.9662],[2793.0361,270.76],[2789.2346,261.037],[2780.1377,256.7098],[2771.9861,250.7912],[2761.7656,253.5441],[2751.8806,249.7593],[2743.6501,243.9555],[2735.0687,238.6845],[2725.2065,237.2974],[2715.7097,240.297],[2705.7658,238.1401],[2696.3604,242.0225],[2686.6799,244.5332],[2676.6818,244.7656],[2666.9853,246.9318],[2657.2301,248.8163],[2647.8616,245.0409],[2637.7838,244.3615],[2628.783,240.0522],[2619.5479,236.2711],[2613.4214,228.1331],[2603.6005,225.4295],[2594.5159,221.6855],[2587.5205,214.7855],[2578.9982,210.0855],[2571.4228,203.9755],[2562.8406,199.3273],[2553.4229,196.7649],[2543.3976,196.6362],[2533.3715,196.6753],[2524.8109,202.1689],[2514.9103,204.5015],[2505.26,201.2831],[2497.6172,194.5695],[2487.6941,193.4295],[2477.9733,191.1326],[2470.6186,184.1341],[2460.7899,181.5913],[2450.9889,184.5504],[2441.136,181.769],[2431.3658,179.9198],[2424.2964,172.9269],[2415.6081,169.0569],[2406.7973,165.4745],[2396.8577,164.2251],[2386.9069,165.3826],[2378.3777,160.2279],[2370.5784,154.024],[2360.9921,153.655],[2351.5892,155.5571],[2341.8511,158.0084],[2332.5926,154.12],[2324.1902,148.9229],[2316.5472,142.6623],[2309.2976,135.4193],[2299.3235,133.0665],[2289.3468,133.1899],[2279.7555,135.9386],[2269.7733,137.6667],[2260.0,135.0],[2264.5235,142.9909],[2264.8599,152.1671],[2266.2545,161.0236],[2269.3805,169.4267],[2269.3308,178.7108]]},{"id":"LAND_03","ring":[[4434.6409,339.4258],[4435.2544,351.964],[4436.6015,364.4447],[4435.2413,376.9688],[4431.6818,389.0532],[4434.092,395.2377],[4434.2609,401.8731],[4436.7999,408.1017],[4436.2172,414.8026],[4438.815,421.2303],[4441.5646,427.5945],[4439.4121,434.1879],[4437.6907,440.9069],[4437.655,447.7437],[4434.5247,453.8221],[4431.339,459.6783],[4427.3332,465.0073],[4421.2144,468.4158],[4418.6054,474.916],[4414.3399,480.123],[4412.3868,486.5644],[4409.0917,492.729],[4409.6815,499.694],[4404.8769,504.8425],[4403.9828,511.8277],[4398.1675,515.2121],[4392.5299,518.8846],[4386.4269,522.4508],[4383.5639,528.9136],[4380.8836,535.2972],[4376.1334,540.3341],[4373.2557,546.6617],[4373.0708,553.6104],[4374.2753,560.4926],[4378.2458,566.2416],[4380.2215,573.0315],[4378.497,579.8895],[4370.5715,590.0783],[4362.1897,599.8951],[4358.744,605.8643],[4353.8686,610.7361],[4354.4673,617.5605],[4354.0887,624.4007],[4351.9953,630.7497],[4348.7961,636.6196],[4346.9989,643.0612],[4344.0278,649.0526],[4346.2649,655.3584],[4347.1983,661.9838],[4347.3572,668.7592],[4350.0,675.0],[4357.0673,673.3363],[4363.7912,676.0757],[4370.1315,678.8423],[4376.3747,681.8213],[4382.9148,678.4977],[4390.2509,678.4764],[4396.7652,681.4166],[4403.5562,683.6441],[4410.3635,687.0963],[4415.11,693.0735],[4415.3858,700.8887],[4420.102,707.1265],[4425.6629,712.272],[4432.9231,714.4374],[4440.3755,713.2838],[4447.6607,715.2318],[4454.5642,713.7633],[4461.6214,713.8684],[4468.3959,712.0274],[4474.9848,709.6046],[4481.8372,710.9583],[4488.7825,711.7008],[4495.174,715.1366],[4502.4162,714.6832],[4509.6409,714.7392],[4516.0259,718.1202],[4520.1181,724.2391],[4526.9848,726.8917],[4531.9185,731.883],[4538.4759,734.3844],[4543.9527,738.527],[4549.8033,742.1225],[4555.2202,746.7478],[4561.3022,750.4553],[4565.036,756.5811],[4570.3506,761.4],[4577.2692,763.9171],[4584.3072,766.0778],[4587.2132,773.1364],[4593.3208,777.7151],[4600.8627,780.0587],[4608.1721,777.0678],[4615.49,774.9138],[4623.0113,776.1867],[4630.621,777.728],[4637.2299,781.8028],[4642.9916,786.9127],[4647.3471,793.2638],[4653.3815,798.0605],[4656.7938,804.9727],[4661.2099,811.6147],[4660.4838,819.5577],[4658.5692,826.8859],[4656.6847,834.2218],[4657.1272,841.9057],[4660.2293,848.9495],[4667.5192,852.8849],[4671.5755,860.1082],[4679.5333,860.7055],[4687.3078,862.5059],[4690.8489,869.3329],[4692.272,876.8909],[4696.1286,883.4498],[4700.0,890.0],[4697.9345,898.4514],[4696.2511,906.9871],[4696.2526,916.0207],[4700.9522,923.7357],[4695.3522,931.4113],[4686.1578,933.8065],[4681.2617,941.6737],[4680.9729,950.9356],[4676.9595,958.8499],[4676.2594,967.6959],[4671.9802,975.8757],[4663.5149,979.5578],[4655.476,982.09],[4648.1411,986.2414],[4639.8517,988.1306],[4632.6511,992.6511],[4624.1206,994.4247],[4616.7958,999.1431],[4608.8459,995.1171],[4599.9703,995.9119],[4593.4454,1001.7067],[4590.7491,1010.0065],[4582.56,1012.7362],[4576.329,1018.7099],[4572.8779,1026.3096],[4566.8668,1032.1003],[4559.9798,1037.372],[4551.3073,1037.2712],[4544.8195,1041.7749],[4538.8434,1046.9386],[4534.9084,1053.7988],[4530.0,1060.0],[4532.4032,1068.3809],[4537.7608,1075.2593],[4542.0789,1082.84],[4548.9497,1088.2163],[4548.5752,1096.7192],[4549.0801,1105.2154],[4548.1532,1113.6842],[4548.3791,1122.2005],[4555.9762,1125.7424],[4562.2576,1131.2927],[4566.2446,1138.7134],[4572.5311,1144.3208],[4578.2493,1150.7042],[4585.133,1155.8092],[4584.9051,1164.7086],[4589.6172,1172.2617],[4590.3183,1180.8731],[4592.8509,1189.1335],[4597.1359,1196.6071],[4602.513,1203.3377],[4607.3522,1210.5724],[4607.9601,1219.255],[4608.0867,1228.0496],[4613.106,1235.2723],[4607.2412,1241.7065],[4604.3618,1249.9226],[4605.1751,1258.8734],[4600.4783,1266.5362],[4600.204,1275.354],[4601.42,1284.0919],[4596.625,1291.4749],[4592.6601,1299.335],[4599.3794,1304.5896],[4602.7598,1312.4211],[4607.8205,1319.4885],[4616.0726,1322.2202],[4623.4628,1326.9574],[4626.1551,1335.3125],[4629.2849,1342.9593],[4632.3177,1350.6451],[4633.6389,1359.0687],[4632.392,1367.5036],[4638.3308,1373.743],[4641.2511,1381.8468],[4644.3242,1389.4081],[4648.3654,1396.4993],[4652.1315,1403.8914],[4652.8578,1412.1558],[4650.994,1420.3409],[4647.1108,1427.7834],[4642.727,1434.9232],[4640.0438,1442.8601],[4635.0011,1450.0242],[4633.8026,1458.7027],[4636.0565,1467.1056],[4634.7358,1475.7048],[4636.4674,1484.3205],[4633.7471,1492.677],[4637.3009,1500.9695],[4635.6948,1506.5886],[4765.708,1479.4433],[4766.6425,1479.2956],[4767.5759,1479.1404],[4767.6601,1479.1348],[4767.7436,1479.1216],[4768.6881,1479.0662],[4769.6322,1479.0032],[4847.4117,1477.6406],[4850.2548,1472.8971],[4854.073,1464.8242],[4857.0816,1456.4159],[4859.2515,1447.7532],[4860.5618,1438.9196],[4861.0,1430.0],[4860.8873,1427.7069],[4862.974,1420.851],[4867.8861,1410.75],[4873.3696,1400.9473],[4872.4948,1389.3525],[4877.563,1378.8874],[4875.7977,1367.8809],[4874.8859,1356.7712],[4874.8189,1345.2256],[4868.899,1335.3131],[4873.7371,1324.4439],[4882.5013,1316.3982],[4894.4977,1315.5327],[4904.5903,1308.9904],[4909.4785,1298.7096],[4916.4373,1289.7005],[4916.4816,1278.2676],[4919.7165,1267.3017],[4928.3341,1260.281],[4932.6135,1250.0222],[4936.4087,1239.4862],[4945.1373,1232.4703],[4955.4026,1227.3111],[4966.8335,1226.1588],[4973.6767,1217.163],[4981.0423,1208.5897],[4971.665,1199.8036],[4969.6643,1187.1101],[4973.0399,1175.2861],[4972.7066,1162.9943],[4968.4572,1151.4265],[4966.5261,1139.2552],[4958.2253,1129.9005],[4946.972,1124.4435],[4947.5164,1112.1424],[4953.9676,1101.6545],[4950.3209,1090.1346],[4950.6021,1078.0546],[4949.0273,1065.2239],[4955.5917,1054.0876],[4963.9243,1045.0483],[4973.7904,1037.7133],[4982.4994,1029.6176],[4993.3841,1024.8308],[5003.1913,1017.4364],[5015.4635,1016.9334],[5020.6212,1005.9463],[5022.4128,993.9418],[5028.2006,982.7217],[5039.4711,977.0326],[5038.9983,965.3421],[5042.7695,954.2664],[5043.2166,942.6713],[5040.6108,931.364],[5047.9241,922.367],[5053.0956,911.9899],[5057.6607,901.3444],[5060.0,890.0],[5072.8801,888.3409],[5084.4889,894.162],[5091.0288,904.9423],[5100.8414,912.8604],[5104.8895,923.9418],[5108.6177,935.135],[5118.3848,942.7894],[5121.7547,954.7322],[5127.3399,965.0713],[5135.4226,973.6013],[5146.3398,979.021],[5152.3232,989.6397],[5163.4544,994.9032],[5175.6207,993.0085],[5186.9654,996.7216],[5196.4588,1003.958],[5194.0504,1015.6353],[5193.9322,1027.5578],[5197.0307,1039.1412],[5196.7224,1051.1279],[5191.6231,1062.5245],[5190.8891,1074.9883],[5196.217,1086.1508],[5198.7655,1098.2543],[5207.0497,1107.3606],[5214.8903,1116.8515],[5218.6552,1122.2904],[5224.1292,1126.004],[5230.3152,1128.9704],[5237.0363,1127.5949],[5238.9763,1139.8529],[5244.7101,1150.8596],[5251.1231,1161.4139],[5260.0,1170.0],[5264.9036,1175.6379],[5271.4629,1179.2163],[5275.3743,1185.5526],[5277.1315,1192.7886],[5282.9145,1197.5767],[5285.2001,1204.7284],[5290.4667,1209.6724],[5296.383,1213.8169],[5297.1927,1221.4317],[5302.2931,1227.1437],[5305.4075,1234.222],[5312.2835,1237.7608],[5312.7742,1245.4099],[5311.8325,1253.0165],[5314.3789,1260.6907],[5321.1567,1265.0995],[5328.5781,1263.8431],[5336.0775,1264.487],[5336.1994,1264.5463],[5386.8031,1223.6647],[5387.015,1223.5101],[5387.215,1223.3403],[5387.8469,1222.9029],[5388.4678,1222.4499],[5388.6938,1222.3167],[5388.9095,1222.1674],[5389.5813,1221.794],[5390.2435,1221.404],[5390.4815,1221.2937],[5390.7108,1221.1662],[5391.4159,1220.8605],[5392.1132,1220.5372],[5392.3609,1220.4508],[5392.6016,1220.3464],[5393.3333,1220.1113],[5394.0589,1219.8579],[5394.3138,1219.7961],[5394.5636,1219.7159],[5395.3148,1219.5536],[5396.0618,1219.3726],[5396.3215,1219.3361],[5396.578,1219.2807],[5397.3415,1219.1928],[5398.1026,1219.0859],[5398.3647,1219.075],[5398.6253,1219.045],[5399.3937,1219.0324],[5400.1616,1219.0006],[5400.4235,1219.0155],[5400.6858,1219.0112],[5401.4518,1219.074],[5402.2192,1219.1176],[5402.4783,1219.1581],[5402.7398,1219.1795],[5470.0639,1228.0388],[5470.344,1227.7298],[5475.6637,1220.5569],[5480.2548,1212.8971],[5484.073,1204.8242],[5487.0816,1196.4159],[5489.2515,1187.7532],[5490.5618,1178.9196],[5491.0,1170.0],[5490.5618,1161.0804],[5489.2515,1152.2468],[5487.0816,1143.5841],[5484.073,1135.1758],[5480.2548,1127.1029],[5477.4831,1122.4785],[5478.2946,1119.5349],[5481.2309,1111.0848],[5486.2198,1103.6594],[5488.8958,1094.676],[5495.468,1087.9925],[5494.3401,1078.9381],[5494.6372,1069.8186],[5494.4923,1060.6701],[5494.1541,1051.5268],[5497.3644,1042.9],[5498.6141,1033.7804],[5497.735,1024.5598],[5494.2859,1015.9635],[5492.2088,1006.6487],[5495.4263,997.6639],[5502.7576,991.4634],[5511.6697,987.8901],[5517.9272,980.5574],[5521.1442,971.4703],[5522.7601,962.1031],[5523.8569,952.661],[5531.2803,946.4139],[5535.6239,937.7382],[5540.7777,930.0147],[5543.6135,921.173],[5549.1686,913.8413],[5555.0878,906.8001],[5563.9999,902.958],[5573.6443,904.0415],[5581.1979,898.4717],[5589.0937,893.3985],[5596.4631,888.2568],[5604.4889,884.2158],[5609.1726,876.4111],[5616.2507,870.6884],[5624.953,868.0624],[5632.2845,862.689],[5640.8964,859.725],[5650.0,860.0],[5658.8926,856.8255],[5667.7808,853.6388],[5677.6911,853.1766],[5685.4641,847.0115],[5694.2814,842.5063],[5704.1786,842.8014],[5714.0737,840.438],[5720.2819,832.3783],[5722.9865,822.276],[5730.8672,815.4008],[5740.3076,812.0918],[5749.7357,808.7478],[5754.9324,800.5717],[5761.5323,793.4798],[5770.9571,790.6172],[5778.4817,784.261],[5777.7883,773.9362],[5783.226,765.132],[5788.605,756.8146],[5795.5493,749.7514],[5804.514,745.6061],[5813.789,742.2115],[5819.4341,734.0142],[5827.0049,727.553],[5833.2516,720.37],[5838.9865,712.772],[5848.218,709.7322],[5855.4601,703.2506],[5857.6782,693.5141],[5863.2159,685.2041],[5873.0919,682.5429],[5880.0,675.0],[5872.8633,671.0786],[5866.0601,666.6037],[5863.4149,658.8675],[5859.3133,651.7949],[5861.742,643.8775],[5859.777,635.8325],[5857.3116,628.1751],[5853.0667,621.3417],[5857.8415,614.9565],[5860.7612,607.5372],[5858.5518,599.6495],[5860.658,591.7335],[5857.2969,584.6558],[5856.4041,576.8716],[5857.1031,569.1564],[5856.7619,561.417],[5849.6574,559.3361],[5843.1987,555.7183],[5837.3631,551.2341],[5831.258,547.1244],[5825.2207,542.9608],[5819.7852,538.0373],[5814.4185,532.8531],[5807.4746,530.122],[5805.739,522.3151],[5799.7399,517.0263],[5794.2308,511.2068],[5793.3007,503.2473],[5786.9558,499.036],[5780.0779,495.7667],[5772.9302,492.9351],[5766.9861,488.059],[5770.2782,480.5521],[5770.178,472.3557],[5772.4815,464.2461],[5779.1338,459.0675],[5775.617,451.9241],[5774.3863,444.0575],[5774.0217,436.1105],[5771.394,428.6017],[5779.1316,426.3343],[5783.9775,419.8899],[5787.7164,413.0046],[5793.9975,408.3212],[5798.0367,401.3907],[5797.9911,393.3692],[5800.5728,385.611],[5807.3593,381.0507],[5804.4642,373.7476],[5806.6119,366.1908],[5805.707,358.3859],[5809.7455,351.646],[5803.8298,346.4979],[5799.9005,339.7111],[5798.0531,332.0948],[5798.7127,324.2853],[5796.5296,317.0088],[5797.8216,309.5224],[5796.2086,301.8597],[5790.184,296.8574],[5785.5573,291.0407],[5784.3641,283.7047],[5782.6819,276.6932],[5780.0,270.0],[5771.4484,267.4726],[5764.0602,262.4793],[5755.3655,260.6433],[5747.4282,256.6472],[5738.0695,256.7469],[5730.6219,251.0786],[5721.806,250.2689],[5713.012,249.2482],[5703.8917,251.426],[5694.5391,250.7536],[5685.2441,251.8712],[5676.0098,250.3309],[5667.9892,244.8809],[5663.1906,236.4544],[5655.7104,230.0526],[5645.9556,228.7188],[5636.7548,226.7269],[5628.0133,230.2211],[5619.9395,234.2545],[5612.518,239.3904],[5604.875,243.9841],[5596.3276,246.5257],[5587.966,250.2341],[5578.8617,249.351],[5569.5109,251.5795],[5560.6403,255.2831],[5550.9022,253.9084],[5542.7583,248.395],[5535.6514,254.7307],[5526.167,255.564],[5519.4347,262.1354],[5510.2331,264.0948],[5504.2324,270.8429],[5498.5153,277.8329],[5492.7118,285.2708],[5492.0159,294.6792],[5483.3262,297.4864],[5475.325,301.8878],[5469.4895,308.8773],[5462.8976,315.1583],[5457.3928,322.6365],[5449.8518,328.0548],[5441.902,332.8175],[5432.9293,335.1359],[5424.0909,337.114],[5415.042,337.4976],[5406.0015,335.1781],[5397.0001,337.6451],[5389.8038,343.0562],[5385.5965,351.0164],[5377.3186,354.0417],[5369.607,358.3083],[5361.5965,361.6617],[5353.052,363.2119],[5346.9491,369.9648],[5338.0125,371.6929],[5329.1008,375.7007],[5319.3895,374.6184],[5311.1488,379.6989],[5306.0221,387.911],[5302.5359,396.7328],[5294.9492,402.4267],[5291.8207,411.0292],[5290.0,420.0],[5287.0079,408.5872],[5278.8569,400.057],[5270.9805,391.3557],[5260.0435,387.0976],[5250.399,381.091],[5240.9847,374.7297],[5233.1253,366.3138],[5228.4024,355.8118],[5223.201,344.3996],[5211.9918,338.7741],[5204.9772,328.8121],[5194.1292,323.2653],[5182.2727,322.8279],[5170.4252,323.4668],[5159.0817,319.177],[5146.98,319.9679],[5145.3754,308.1351],[5143.0716,296.4183],[5136.5773,286.206],[5127.1086,278.6687],[5123.5274,267.2201],[5126.4889,255.5957],[5125.2181,243.5134],[5131.3679,233.0359],[5132.9378,221.2521],[5127.9664,210.4535],[5124.3929,199.603],[5120.1758,188.9862],[5117.0657,177.3284],[5107.8506,169.5401],[5097.0054,164.6271],[5090.0,155.0],[5079.4718,150.1778],[5068.072,148.1431],[5056.6373,146.6353],[5045.1168,147.1873],[5035.2603,154.0576],[5023.5718,156.8374],[5011.9724,154.3405],[5000.1077,154.2394],[4991.08,161.9913],[4982.2291,169.9445],[4973.0399,177.5323],[4963.0634,184.0504],[4951.0639,182.6109],[4939.2359,180.1297],[4928.1864,186.6318],[4915.5176,184.6647],[4903.501,185.7907],[4894.9213,194.2793],[4884.2769,198.2651],[4873.5189,201.9335],[4864.2189,208.898],[4853.3237,212.9338],[4843.8046,219.771],[4837.5952,229.7109],[4832.5296,240.5902],[4826.1435,250.7507],[4824.3832,262.6275],[4820.9831,274.1426],[4814.9881,285.3381],[4805.0634,293.2613],[4792.9158,295.9906],[4781.0399,299.7293],[4770.2916,299.5471],[4759.545,299.8076],[4748.9995,297.6219],[4738.2614,296.7994],[4726.9416,297.045],[4715.9469,299.7491],[4704.7318,296.8762],[4696.0604,289.2055],[4685.4149,293.3233],[4674.1999,291.2002],[4662.9205,290.0646],[4653.6044,283.6051],[4642.9839,281.8709],[4632.2291,282.2409],[4621.4712,282.0527],[4610.9497,279.8023],[4599.4256,279.764],[4587.9057,279.4471],[4580.9452,289.3706],[4569.4714,293.2791],[4558.5248,293.5736],[4547.7694,295.6321],[4536.6133,295.5289],[4526.3729,299.9566],[4516.0792,305.2893],[4504.5178,304.4337],[4493.3815,303.3723],[4482.534,300.6381],[4471.1782,303.6299],[4459.5021,302.3757],[4448.0996,298.7903],[4440.0,290.0],[4438.1673,302.3243],[4435.6983,314.537],[4437.569,327.0834],[4434.6409,339.4258]]},{"id":"LAND_04","ring":[[6433.1608,143.0266],[6432.4783,154.5648],[6435.4731,165.7285],[6429.2625,175.3008],[6423.2938,185.0257],[6421.7176,196.1882],[6420.7291,207.418],[6415.7151,217.8486],[6415.8445,229.421],[6418.9697,240.4081],[6425.5281,249.7607],[6432.067,258.9873],[6436.8613,269.2295],[6428.4725,278.1425],[6427.0343,290.2976],[6415.0417,293.1986],[6407.5815,303.0263],[6404.7296,314.929],[6396.2512,323.7564],[6401.5613,334.8729],[6399.9596,347.088],[6389.3629,351.0589],[6379.4657,356.5455],[6368.3732,359.6642],[6359.4179,366.915],[6352.6569,377.3994],[6341.3407,382.6508],[6338.0626,394.2504],[6337.3529,406.2834],[6328.3483,412.2899],[6321.4423,420.6247],[6312.3114,426.2309],[6303.5267,432.3656],[6299.8086,442.7571],[6291.7485,450.2965],[6282.9469,456.7016],[6276.8038,465.688],[6268.0124,473.0697],[6265.5619,484.2845],[6265.6493,495.5054],[6260.2956,505.3671],[6257.9494,516.0565],[6259.6712,526.8641],[6257.5425,537.4468],[6257.2979,548.2387],[6247.4476,554.6211],[6242.436,565.2347],[6232.147,570.8649],[6220.4324,570.2925],[6212.3418,577.9848],[6205.7451,586.9909],[6207.4293,598.6668],[6201.386,608.798],[6192.9657,615.1201],[6183.1262,618.8691],[6177.7213,628.4087],[6167.738,632.9422],[6158.9724,638.5873],[6149.8357,643.6098],[6139.8304,646.5333],[6130.0,650.0],[6133.5367,660.1832],[6140.7437,668.1996],[6138.0157,678.6499],[6139.7491,689.3104],[6144.8613,698.5762],[6152.184,706.2161],[6161.5481,711.0036],[6171.469,714.4936],[6179.8064,720.2466],[6184.91,728.9967],[6187.4003,738.5917],[6191.2514,747.726],[6196.9625,755.7257],[6202.6773,763.7227],[6211.2172,768.6334],[6219.0265,774.6384],[6225.4548,782.9138],[6228.5909,792.9124],[6238.2873,796.6219],[6246.88,802.4483],[6253.7422,810.2382],[6263.8598,812.5633],[6271.3502,819.0103],[6278.6915,825.6266],[6284.637,834.5552],[6294.0835,839.6379],[6304.0277,843.2873],[6314.6175,843.0417],[6324.6038,841.1571],[6334.7452,841.8128],[6344.343,845.0798],[6354.4111,846.2724],[6358.8028,855.5104],[6367.1581,861.411],[6377.3783,860.9432],[6386.509,865.5585],[6396.3458,866.7446],[6403.3393,873.7631],[6410.765,879.8283],[6420.0555,882.1977],[6429.7617,880.3929],[6439.6223,880.8791],[6448.393,885.2783],[6456.8194,890.3056],[6464.0438,896.7898],[6473.458,899.1587],[6482.5977,901.7072],[6490.8984,906.3037],[6495.7678,915.0883],[6501.4546,923.3673],[6510.536,928.0348],[6517.282,935.6998],[6527.5338,937.5633],[6537.9151,938.4587],[6546.9919,944.0698],[6552.772,953.0398],[6562.9663,957.4371],[6573.7702,954.8805],[6583.3342,959.7625],[6590.3621,967.8813],[6600.7972,967.7541],[6609.9381,962.719],[6619.5969,958.6134],[6630.0,960.0],[6625.8109,966.6185],[6622.7479,973.8276],[6618.6689,980.7613],[6611.8183,984.9783],[6603.6465,987.0633],[6598.563,993.7927],[6595.8285,1001.363],[6590.9839,1007.791],[6583.4525,1011.2188],[6576.9658,1016.3565],[6570.378,1021.6403],[6566.8895,1029.3311],[6557.9694,1030.1297],[6550.1602,1025.7453],[6541.1354,1026.788],[6534.8171,1033.3159],[6527.5105,1036.9649],[6521.9581,1042.9542],[6513.9895,1044.6731],[6507.046,1048.9441],[6504.5433,1056.7802],[6498.6217,1062.4902],[6493.175,1068.6938],[6491.546,1076.787],[6490.5007,1084.7089],[6489.4842,1092.6345],[6491.45,1100.7502],[6488.5733,1108.5895],[6484.4891,1116.0292],[6482.8402,1124.3546],[6475.2931,1128.1778],[6468.9957,1133.8274],[6465.5861,1140.9765],[6466.3343,1148.8616],[6462.9554,1155.9112],[6462.8561,1163.7282],[6462.8419,1171.8166],[6466.2181,1179.1668],[6461.6353,1185.9967],[6461.4122,1194.2186],[6454.0919,1198.2227],[6450.1669,1205.5856],[6444.4852,1211.3204],[6440.5969,1218.395],[6443.0619,1226.3301],[6442.4378,1234.6158],[6438.2486,1241.8343],[6437.3685,1250.1338],[6439.5849,1258.6055],[6443.8635,1266.2458],[6445.5981,1275.2889],[6441.2878,1283.4257],[6440.0496,1292.1192],[6436.7421,1300.2538],[6430.2233,1306.0428],[6423.9936,1312.1419],[6428.8962,1319.2515],[6429.1445,1327.884],[6436.3735,1332.2663],[6441.2975,1339.1378],[6444.7886,1346.6692],[6449.5508,1353.4686],[6449.4013,1361.7445],[6450.0,1370.0],[6451.6997,1378.2565],[6449.4423,1386.3783],[6451.8058,1394.6844],[6458.6756,1399.9173],[6465.6831,1403.4865],[6471.5616,1408.7101],[6478.8391,1412.2174],[6483.3675,1418.9074],[6485.4346,1426.2571],[6489.5965,1432.6579],[6494.0361,1438.941],[6500.5295,1443.0669],[6507.396,1447.0439],[6511.3175,1453.9422],[6512.5523,1461.5463],[6515.38,1468.7121],[6509.635,1474.6316],[6508.6767,1482.8246],[6507.0299,1490.6436],[6508.7443,1498.4481],[6509.2465,1506.1284],[6511.6958,1513.4251],[6515.3017,1520.2669],[6516.5404,1527.901],[6517.4789,1535.2567],[6517.8898,1542.6607],[6518.1529,1550.0675],[6518.1806,1557.479],[6518.5295,1565.4604],[6522.4915,1572.3978],[6519.7967,1579.6824],[6517.4738,1587.094],[6520.7129,1594.031],[6519.2323,1601.5426],[6519.9614,1608.7891],[6521.2506,1615.9571],[6525.9595,1621.7164],[6528.1646,1628.8214],[6532.4308,1635.0835],[6532.8668,1642.6482],[6538.0868,1648.3992],[6545.4815,1650.7742],[6551.7347,1655.712],[6553.4408,1663.4948],[6557.2915,1670.2933],[6563.5044,1675.031],[6565.6535,1682.4743],[6565.4289,1690.2184],[6569.532,1696.8039],[6570.1461,1704.5387],[6572.46,1711.7221],[6574.0889,1719.0912],[6580.2207,1723.4988],[6586.6638,1727.4374],[6592.5773,1731.1397],[6592.7468,1733.0202],[6594.4164,1741.7931],[6596.9378,1750.3601],[6600.2869,1758.6386],[6600.3278,1758.7168],[6600.3638,1759.1011],[6603.0985,1766.0091],[6605.3247,1773.3756],[6607.7561,1780.6768],[6615.3526,1783.4019],[6619.8646,1789.8077],[6620.0702,1789.7897],[6620.9689,1787.0959],[6621.201,1787.3319],[6623.7582,1789.4662],[6735.8448,1779.6347],[6830.9753,1703.6003],[6829.9315,1700.0539],[6826.5825,1691.7753],[6822.4382,1683.8649],[6817.5384,1676.3987],[6811.9305,1669.4488],[6805.6683,1663.082],[6798.8123,1657.3597],[6791.4283,1652.3369],[6783.5877,1648.0621],[6775.3657,1644.5764],[6766.8417,1641.9134],[6758.0977,1640.0986],[6713.4502,1633.0973],[6714.1161,1631.992],[6725.6704,1627.2966],[6737.8408,1624.5709],[6746.9438,1616.099],[6755.4951,1607.0705],[6765.9977,1599.6943],[6770.3841,1587.633],[6774.6611,1576.1549],[6778.171,1564.4195],[6788.5004,1557.9481],[6798.5721,1551.0826],[6810.4921,1547.1905],[6822.8718,1549.1849],[6831.6689,1541.2882],[6841.1699,1534.2541],[6848.2698,1524.0687],[6860.0,1520.0],[6867.218,1513.1569],[6871.319,1504.0956],[6875.623,1494.6874],[6884.8671,1490.0413],[6883.7498,1480.2598],[6885.5312,1470.5771],[6883.0899,1460.896],[6885.0562,1451.1073],[6890.6036,1442.8467],[6891.1143,1432.9093],[6896.7599,1424.5942],[6906.143,1420.9927],[6910.8363,1412.6154],[6918.1754,1406.4231],[6919.8283,1397.1102],[6922.3481,1387.9937],[6917.7165,1378.7211],[6919.6955,1368.5468],[6926.2273,1360.9495],[6929.2283,1351.3905],[6933.1718,1342.8626],[6939.2307,1335.6818],[6944.3514,1327.9049],[6949.4967,1320.1442],[6953.4699,1311.4798],[6959.9405,1304.4805],[6961.4563,1295.1822],[6962.2092,1285.7914],[6965.2182,1277.105],[6967.4909,1268.1975],[6967.5831,1258.9385],[6970.0,1250.0],[6971.8952,1256.8772],[6972.2907,1263.9998],[6978.5618,1267.8203],[6982.0827,1274.2643],[6984.2613,1280.7687],[6985.4002,1287.5331],[6984.3582,1294.3481],[6985.0631,1301.2061],[6986.408,1308.0485],[6991.2197,1313.0957],[6996.5321,1317.5702],[6998.7915,1324.1381],[7003.3295,1329.4461],[7008.0559,1334.5873],[7008.1117,1341.6274],[7009.9549,1348.4223],[7014.049,1353.9113],[7017.4353,1359.863],[7023.2679,1363.8937],[7026.2094,1370.3445],[7030.0679,1376.3606],[7029.9085,1383.5059],[7031.9023,1390.0823],[7035.1959,1396.1134],[7040.2384,1401.0376],[7046.8811,1403.3932],[7052.8307,1406.8595],[7058.9465,1410.0237],[7061.0219,1416.8261],[7064.6576,1422.9385],[7070.5754,1426.8757],[7075.4365,1432.0613],[7076.9203,1439.0087],[7077.1608,1446.1087],[7078.4703,1453.3479],[7083.3916,1458.8162],[7089.1292,1463.647],[7090.4934,1471.0223],[7092.8486,1477.7305],[7093.3603,1482.669],[7088.3363,1489.4431],[7083.7452,1497.1029],[7079.927,1505.1758],[7076.9184,1513.5841],[7074.7485,1522.2468],[7073.4382,1531.0804],[7073.0,1540.0],[7073.4382,1548.9196],[7074.7485,1557.7532],[7076.9184,1566.4159],[7079.927,1574.8242],[7083.7452,1582.8971],[7088.3363,1590.5569],[7092.6758,1596.4081],[7161.7968,1589.1159],[7162.0461,1589.1019],[7162.2937,1589.0694],[7244.5053,1582.3676],[7248.073,1574.8242],[7251.0816,1566.4159],[7253.2515,1557.7532],[7254.5618,1548.9196],[7255.0,1540.0],[7254.5618,1531.0804],[7253.2515,1522.2468],[7251.0816,1513.5841],[7248.073,1505.1758],[7244.2548,1497.1029],[7239.6637,1489.4431],[7234.344,1482.2702],[7228.3467,1475.6533],[7221.7298,1469.656],[7214.5569,1464.3363],[7206.8971,1459.7452],[7198.8242,1455.927],[7190.4159,1452.9184],[7182.6546,1450.9743],[7182.4794,1449.7606],[7184.6492,1438.7072],[7188.8266,1427.7368],[7198.8554,1421.6356],[7196.8903,1410.7286],[7201.4882,1400.6449],[7207.6962,1391.7422],[7209.3935,1381.0223],[7218.7616,1374.4861],[7230.1845,1374.5077],[7234.5695,1363.8037],[7244.7423,1358.2974],[7254.0156,1351.7176],[7257.3563,1340.8488],[7267.1537,1336.3207],[7276.2007,1330.4347],[7283.0816,1322.2865],[7287.6612,1312.6549],[7292.9428,1303.3212],[7294.89,1292.775],[7303.8312,1285.7836],[7308.1005,1275.2669],[7319.0394,1273.2758],[7328.7358,1267.835],[7321.7732,1259.1281],[7317.7166,1248.7439],[7319.1982,1237.7207],[7317.6907,1226.7009],[7319.6954,1215.8987],[7326.2474,1207.0795],[7327.8692,1196.483],[7330.667,1186.1347],[7333.0884,1176.101],[7330.3102,1166.1601],[7333.2515,1156.3878],[7339.8658,1148.6159],[7347.3095,1141.4603],[7348.9374,1131.2641],[7348.8637,1121.3482],[7351.906,1111.9103],[7356.579,1103.4016],[7361.5992,1095.093],[7364.5042,1085.8137],[7368.5164,1076.9566],[7374.7905,1069.1188],[7378.5754,1059.8198],[7380.0416,1049.9641],[7380.0,1040.0],[7374.9426,1032.1787],[7368.7384,1025.232],[7362.4975,1018.215],[7358.6009,1009.6708],[7354.6351,1000.904],[7348.0779,993.8621],[7343.5728,984.9713],[7345.0498,975.1143],[7345.8992,964.7798],[7341.5836,955.3511],[7334.4925,948.2496],[7327.0523,941.5148],[7329.2114,931.691],[7325.3401,922.4076],[7327.8094,913.0686],[7328.0123,903.4108],[7321.5937,895.7315],[7313.6808,889.6032],[7307.1639,881.9721],[7302.8284,872.9219],[7298.4584,863.6137],[7293.7683,854.4626],[7297.3657,844.4906],[7295.8219,834.0026],[7285.5433,837.6342],[7274.9984,834.8696],[7266.2867,829.1433],[7257.9215,822.9217],[7249.8883,816.7016],[7240.8395,812.0821],[7232.8106,805.1967],[7230.0,795.0],[7238.8093,786.4056],[7250.5588,782.7428],[7261.1047,777.0364],[7272.2758,772.6793],[7283.5962,767.5902],[7295.9968,768.1105],[7307.8847,770.6163],[7320.0335,770.5188],[7331.8351,766.1572],[7344.2314,764.0049],[7351.5591,753.5854],[7362.1051,746.4407],[7368.4144,743.939],[7374.5833,741.1085],[7377.862,735.1682],[7381.2046,729.2637],[7381.5521,716.3044],[7385.3755,703.9171],[7382.5855,691.6889],[7386.5379,679.7854],[7395.3239,671.3392],[7401.5822,660.8813],[7405.1073,649.8563],[7406.6649,638.3868],[7410.864,627.1157],[7408.2347,615.3787],[7413.8691,604.5375],[7421.7405,595.1931],[7433.8357,592.1311],[7443.288,583.9871],[7441.8525,571.6062],[7446.3699,559.9898],[7453.4407,550.1693],[7460.0,540.0],[7456.1827,533.1463],[7449.4618,529.0998],[7442.284,526.6609],[7435.0808,524.2983],[7428.2777,520.6841],[7420.5981,521.2904],[7413.2188,520.2724],[7405.8086,521.0345],[7399.2517,516.607],[7394.5425,510.2493],[7386.6939,509.9931],[7379.1226,507.9097],[7376.3611,500.4671],[7369.5245,496.4324],[7364.0393,490.8389],[7362.6927,483.1214],[7354.9972,481.8528],[7348.6946,477.2586],[7344.3846,471.0121],[7340.2766,464.631],[7332.6479,462.6348],[7327.1319,456.9996],[7319.732,460.1081],[7311.9699,458.0656],[7304.8127,454.8231],[7297.1563,453.0569],[7290.1097,456.5713],[7282.4336,458.3269],[7276.4456,453.4634],[7272.1323,447.0677],[7264.0586,447.1691],[7257.6493,442.2583],[7255.4605,435.0689],[7250.8659,429.1218],[7250.145,421.5644],[7246.1482,415.1101],[7239.5709,410.8677],[7234.9118,404.5787],[7230.7919,397.6374],[7231.3869,389.5874],[7223.3717,390.0598],[7216.5575,385.8133],[7210.0268,381.7934],[7204.1013,376.9253],[7198.3799,371.4963],[7196.0923,363.9481],[7191.8033,357.1499],[7184.2918,354.2888],[7182.3571,346.9694],[7178.375,340.5304],[7174.0525,334.0883],[7173.5699,326.3455],[7167.517,321.5305],[7164.4755,314.4192],[7157.5158,310.7718],[7153.8759,303.8082],[7152.1481,296.5198],[7153.1089,289.0913],[7151.4655,281.8417],[7151.7766,274.4147],[7150.5799,266.9924],[7152.1178,259.6331],[7148.7126,252.6561],[7150.0,245.0],[7137.3783,247.5743],[7124.6612,249.6269],[7118.4108,252.3254],[7111.6167,252.7606],[7105.5704,256.2483],[7102.303,262.4165],[7095.7565,260.6763],[7089.1613,259.1305],[7083.0996,262.1572],[7076.8916,264.8713],[7072.2716,269.9857],[7065.4658,271.0726],[7059.2232,273.6581],[7052.5531,272.5791],[7046.693,275.9985],[7041.0739,279.8012],[7037.5888,285.8729],[7031.6103,289.5157],[7031.9,296.4234],[7029.4939,302.905],[7026.9606,309.1915],[7024.3984,315.4664],[7020.6053,320.9309],[7016.5143,326.1761],[7009.641,327.0004],[7004.2714,331.3694],[6997.4436,332.2882],[6992.0712,336.601],[6988.0381,341.8728],[6984.0995,347.2155],[6979.1503,351.8159],[6972.6183,353.5453],[6965.761,354.0577],[6960.4501,358.4256],[6954.6283,355.1781],[6948.1033,353.8133],[6941.3709,354.6221],[6935.0151,352.2593],[6923.6686,346.3464],[6910.8946,347.0741],[6898.5263,345.9508],[6886.7477,342.0136],[6874.3961,344.8432],[6862.2305,341.2979],[6850.3627,338.2065],[6838.4749,335.1926],[6825.9209,334.5995],[6813.706,337.5577],[6801.2098,335.7963],[6790.0,330.0],[6782.7096,332.5881],[6775.0127,331.809],[6767.8822,334.8883],[6760.1333,334.3576],[6752.4145,335.8794],[6745.0,333.249],[6738.3885,328.8022],[6730.4241,329.0309],[6722.8536,328.3189],[6715.5429,330.4104],[6708.1769,332.0696],[6700.6429,331.5707],[6692.9412,330.3804],[6685.5671,332.9017],[6678.2531,335.0463],[6671.6579,338.8671],[6663.1303,337.0905],[6655.2435,333.3927],[6646.7912,335.4974],[6639.0519,339.4943],[6631.1202,335.7],[6622.3284,335.5904],[6618.4879,327.5893],[6611.2228,322.4916],[6602.5255,321.4075],[6594.6482,317.5646],[6589.3921,310.6997],[6584.2344,303.7606],[6581.0703,295.9624],[6580.7428,287.5531],[6576.1581,280.5985],[6573.0194,272.8827],[6565.4879,270.8785],[6557.7156,270.3015],[6550.7053,266.3043],[6546.8609,259.2091],[6540.4997,254.6881],[6538.13,247.2525],[6535.6415,240.2117],[6531.4004,234.0653],[6526.6259,227.7998],[6526.2407,219.9319],[6520.9703,214.3984],[6514.1113,211.0293],[6514.1262,203.5292],[6513.2811,196.0769],[6510.2539,189.0551],[6504.6876,183.8123],[6499.7585,178.533],[6496.872,171.9121],[6495.397,164.7286],[6490.7423,159.0619],[6485.6503,154.0373],[6481.5674,148.1633],[6477.5008,141.9893],[6470.8324,138.7974],[6467.8665,131.987],[6464.3496,125.4441],[6458.2024,121.1787],[6451.181,118.5937],[6448.3802,111.6933],[6442.5121,107.1079],[6436.196,103.6596],[6430.0,100.0],[6428.0911,110.8661],[6430.745,121.5747],[6433.4607,132.1309],[6433.1608,143.0266]]},{"id":"LAND_05","ring":[[164.3973,2053.2192],[162.7699,2062.3145],[156.2285,2068.8401],[159.3437,2077.2826],[158.8691,2086.269],[161.3202,2095.0896],[159.7025,2104.1004],[159.8845,2113.5333],[154.2436,2121.096],[155.9508,2130.0305],[161.4919,2137.2441],[168.5637,2142.9376],[172.4552,2151.1403],[170.7902,2159.7098],[174.0999,2167.7878],[176.8789,2176.133],[174.2159,2184.5159],[176.0544,2193.0307],[173.4794,2201.3525],[177.4157,2209.116],[177.0888,2217.8142],[182.9835,2224.0121],[186.4058,2231.851],[192.5076,2238.2357],[193.8502,2246.9646],[199.9935,2253.5016],[204.4381,2261.2938],[203.4891,2270.1723],[203.7584,2279.0974],[198.869,2286.3849],[197.8434,2295.1006],[197.6634,2303.6299],[197.3067,2312.1536],[204.0208,2318.5569],[206.1216,2327.5939],[208.0863,2336.8298],[203.7409,2345.2132],[205.0456,2354.0375],[211.3617,2360.3363],[215.898,2367.5816],[218.2953,2375.7867],[218.1748,2384.4118],[220.5646,2392.7],[216.8846,2400.8566],[218.5605,2409.6467],[223.1492,2416.9686],[226.2553,2425.032],[228.7315,2433.3976],[233.832,2440.4757],[230.7953,2448.9168],[232.6838,2457.6865],[232.2125,2466.4103],[229.0168,2474.5413],[234.2451,2481.5844],[237.5103,2489.7255],[239.4085,2498.7494],[235.2408,2506.9752],[235.5578,2515.793],[239.8143,2523.5218],[238.4705,2532.0716],[235.0,2540.0],[240.3599,2544.1104],[245.0601,2548.9614],[250.177,2553.3856],[256.0098,2556.8111],[259.7201,2562.7766],[265.5619,2566.6787],[267.8346,2573.1612],[270.4614,2579.5086],[271.4868,2586.4311],[274.6006,2592.6983],[279.7097,2597.359],[284.5055,2602.3415],[287.1978,2608.8406],[292.4605,2613.5087],[298.7332,2616.36],[304.3088,2620.4084],[311.3244,2621.5689],[318.1948,2623.403],[322.9671,2628.8865],[329.5884,2631.8867],[334.7248,2636.6753],[340.7866,2640.2205],[346.4669,2644.5797],[353.4781,2646.0323],[358.9596,2651.9243],[359.9548,2659.9101],[366.984,2662.9592],[373.7812,2666.4956],[377.5183,2672.906],[378.0243,2680.309],[381.6366,2687.0588],[380.2476,2694.5874],[384.1385,2700.8452],[389.2056,2706.1953],[395.3203,2710.5289],[402.6684,2712.0043],[408.2506,2717.0115],[415.3097,2719.5415],[419.1641,2725.8218],[422.3489,2732.4668],[428.1589,2727.0254],[435.7046,2724.49],[443.6446,2723.8571],[451.1141,2726.6234],[455.7732,2733.2599],[463.3704,2736.0942],[471.1286,2734.2012],[478.8592,2736.2041],[484.9201,2732.1146],[491.0105,2728.069],[498.4481,2728.8889],[505.5539,2726.5443],[512.4892,2729.4352],[519.7237,2727.4064],[526.866,2726.0759],[533.913,2727.8428],[540.7724,2731.3252],[544.0008,2738.3078],[550.7391,2741.1898],[556.5176,2745.6975],[563.9749,2745.9633],[571.2762,2744.4231],[579.0126,2745.0597],[585.0,2750.0],[589.731,2743.8371],[591.0522,2736.1809],[595.9841,2730.4728],[600.7974,2724.6644],[608.6119,2724.0802],[616.3424,2722.7971],[620.5764,2715.7961],[627.9894,2712.3337],[634.2515,2707.9978],[641.8678,2707.9193],[648.9018,2705.8905],[656.2023,2705.3462],[661.3317,2700.0569],[667.8923,2696.7034],[672.9798,2691.2124],[680.0339,2688.7074],[686.3757,2693.5254],[692.8279,2698.1944],[700.7545,2699.2151],[708.7402,2698.8936],[716.7223,2700.679],[724.706,2698.9002],[732.3033,2695.838],[737.8001,2689.765],[745.3957,2687.9439],[750.343,2681.8995],[756.7489,2678.0766],[762.0192,2672.7969],[769.4123,2676.1372],[777.4194,2674.8326],[784.5504,2671.6957],[791.1117,2667.4955],[788.2703,2660.3331],[788.8076,2652.6464],[789.911,2645.2128],[791.3197,2637.831],[792.9905,2630.5438],[792.9152,2623.068],[794.4304,2615.7997],[795.8884,2608.5197],[797.6305,2600.7047],[802.3968,2594.271],[808.1799,2588.4287],[816.2768,2587.0094],[820.9589,2581.1191],[823.8418,2574.1688],[829.546,2569.2934],[833.9533,2563.2204],[839.1218,2558.3261],[843.5713,2552.7701],[850.5187,2549.8442],[854.0518,2543.1851],[861.8,2542.587],[868.2377,2538.2341],[872.6166,2532.1151],[876.2803,2525.5428],[881.6117,2520.3527],[887.2021,2515.4428],[894.3806,2512.963],[899.9905,2507.8434],[902.5986,2500.9161],[904.7533,2493.8347],[906.374,2486.5371],[910.0,2480.0],[916.9431,2482.88],[920.5203,2489.491],[927.4864,2490.7948],[934.5132,2491.7168],[939.4253,2496.9224],[945.212,2501.1343],[952.5014,2499.9976],[959.384,2502.6542],[963.7524,2508.1452],[969.9642,2511.4084],[975.6602,2515.8261],[977.7382,2522.7284],[981.7403,2528.7749],[988.3328,2531.7941],[990.6494,2538.3939],[993.9927,2544.5377],[999.962,2547.8694],[1006.0956,2550.8878],[1012.9363,2552.5791],[1018.1628,2557.3056],[1024.6796,2559.6982],[1029.9761,2564.1862],[1035.7191,2567.9534],[1042.085,2570.532],[1049.0772,2570.3456],[1055.6648,2567.9945],[1062.7506,2569.2443],[1069.3975,2566.4893],[1076.5855,2568.5655],[1082.4025,2573.2707],[1089.9921,2573.7149],[1096.7521,2570.2361],[1100.7559,2576.2513],[1103.6088,2582.8902],[1108.768,2587.9229],[1114.4525,2592.3537],[1119.6615,2597.4757],[1122.7325,2604.1042],[1127.7255,2609.4952],[1134.48,2612.3884],[1141.4618,2614.2345],[1147.7401,2617.8035],[1154.9103,2618.3655],[1161.8553,2620.235],[1169.0559,2618.1768],[1176.2947,2616.2577],[1184.234,2616.4362],[1190.3022,2621.5589],[1194.926,2627.3225],[1201.5923,2630.5098],[1203.7363,2637.3875],[1205.9809,2644.233],[1210.2748,2650.0578],[1210.6922,2657.2822],[1211.2151,2664.2057],[1212.3298,2671.0588],[1219.2275,2674.4443],[1223.4153,2680.8865],[1230.3157,2684.0216],[1237.8949,2684.0191],[1244.4067,2688.2379],[1247.5271,2695.3417],[1250.6559,2702.3516],[1250.0,2710.0],[1248.981,2719.1821],[1244.1336,2727.0467],[1240.2103,2735.3123],[1239.3103,2744.4174],[1237.5183,2753.5776],[1234.6288,2762.4529],[1226.2442,2767.305],[1221.6754,2775.8472],[1220.5314,2784.7496],[1219.9882,2793.7088],[1218.0626,2802.5864],[1218.9955,2811.6225],[1216.0857,2820.5849],[1218.9485,2829.5625],[1219.9407,2838.5069],[1219.4859,2847.4946],[1215.3593,2855.8357],[1213.9275,2865.031],[1213.5848,2874.2237],[1212.9765,2883.4026],[1204.0305,2887.1476],[1197.5555,2894.3677],[1191.4111,2901.9943],[1189.8961,2911.6702],[1187.1526,2920.2443],[1184.0814,2928.7065],[1176.5738,2934.3537],[1173.3988,2943.1953],[1165.832,2948.1931],[1160.3222,2955.3955],[1155.0308,2962.6056],[1150.0,2970.0],[1156.6694,2973.4246],[1162.0499,2978.6454],[1168.6375,2982.4149],[1176.1966,2983.0968],[1183.0326,2985.8763],[1190.2898,2987.2135],[1196.0903,2992.1842],[1203.6455,2993.3119],[1210.6148,2995.5976],[1217.8551,2996.7701],[1224.8107,2999.1287],[1232.0849,3000.1438],[1239.3366,3002.0915],[1246.7988,3001.2565],[1254.1947,3002.4836],[1260.6958,3006.2173],[1267.5644,3010.999],[1269.8704,3019.0441],[1272.1592,3026.7101],[1271.7624,3034.7005],[1278.1057,3039.6735],[1281.8533,3046.8097],[1289.5633,3048.7521],[1296.4957,3052.6456],[1304.1186,3053.8342],[1310.3386,3058.3985],[1316.0268,3063.295],[1321.1776,3068.754],[1324.7485,3075.3798],[1330.1958,3080.574],[1336.1388,3085.0399],[1341.9983,3089.6149],[1348.6663,3092.9246],[1356.0394,3093.9505],[1362.9415,3096.4815],[1369.6631,3099.4589],[1375.4286,3104.0736],[1381.9916,3107.4593],[1387.4664,3112.8293],[1394.9891,3114.3195],[1402.3624,3117.0492],[1409.0798,3121.1348],[1416.9326,3120.5647],[1424.4737,3118.3017],[1431.4729,3115.6608],[1438.5481,3113.2308],[1446.0149,3112.6312],[1453.3742,3111.2333],[1458.0546,3117.9323],[1465.8762,3120.2998],[1473.7602,3120.2464],[1481.0223,3123.316],[1487.8347,3127.0656],[1493.5201,3132.3705],[1498.4761,3138.426],[1501.1777,3145.7698],[1509.3265,3147.077],[1517.5692,3146.6644],[1525.2521,3143.4201],[1531.3213,3137.7001],[1536.1059,3144.681],[1544.0336,3147.6438],[1551.771,3150.4871],[1560.0,3150.0],[1570.2123,3146.819],[1576.5986,3138.2385],[1587.2834,3138.7462],[1596.2199,3132.8674],[1599.4084,3122.7756],[1599.5691,3112.1933],[1605.6232,3103.5167],[1613.8802,3096.9018],[1622.8693,3092.7632],[1630.9733,3087.0837],[1641.0275,3089.6092],[1650.6384,3085.7239],[1661.3568,3085.8106],[1669.8087,3079.2187],[1675.9062,3071.127],[1681.2677,3062.53],[1689.1769,3056.5311],[1697.7402,3051.5102],[1699.8551,3041.5166],[1706.4277,3033.6971],[1702.9226,3023.6027],[1706.2474,3013.4475],[1712.9535,3005.834],[1718.6384,2997.4305],[1724.1081,2989.1554],[1729.7607,2981.0041],[1731.2075,2970.9984],[1728.7492,2961.1922],[1733.8172,2952.6057],[1733.2864,2942.6492],[1740.075,2935.6906],[1743.7823,2926.7037],[1752.4266,2921.6724],[1760.4359,2915.6815],[1770.4043,2913.8055],[1780.4058,2915.4968],[1786.3172,2907.2531],[1790.0686,2897.8282],[1799.1009,2893.3746],[1808.2791,2889.2299],[1814.5078,2881.2203],[1818.3602,2871.8337],[1818.5248,2861.7026],[1821.1963,2851.9287],[1829.8079,2846.9397],[1839.0059,2843.139],[1848.119,2838.6105],[1854.4305,2830.6281],[1862.6287,2825.8219],[1868.4992,2818.349],[1876.8371,2814.0943],[1884.4833,2808.6943],[1893.5579,2804.5167],[1903.5142,2805.3367],[1910.9384,2799.1465],[1918.0034,2792.5493],[1927.7407,2790.1385],[1934.0933,2782.3749],[1943.5269,2781.0349],[1952.8004,2778.8462],[1962.0481,2782.4693],[1971.7572,2780.3757],[1980.4682,2776.2951],[1990.0,2775.0],[1998.6136,2777.2436],[2003.881,2784.4187],[2012.3314,2784.9248],[2020.6071,2783.1422],[2027.8209,2786.5392],[2035.3679,2789.1125],[2043.4127,2789.3426],[2051.0456,2791.894],[2056.9498,2797.3658],[2061.5349,2803.9823],[2066.73,2810.4418],[2074.4713,2813.4059],[2081.7407,2817.6812],[2084.79,2825.5441],[2089.2323,2832.1564],[2093.5669,2838.8398],[2101.1325,2841.5393],[2108.4539,2844.8445],[2116.2762,2846.7691],[2124.3115,2847.3381],[2132.2231,2849.8643],[2138.7561,2854.9922],[2145.5877,2860.0929],[2148.5325,2868.0938],[2156.13,2864.7735],[2164.147,2866.8883],[2172.0853,2866.6191],[2179.6667,2868.9876],[2187.3445,2870.4235],[2195.0727,2871.5574],[2202.8535,2873.8088],[2210.6901,2871.7603],[2218.5011,2869.1645],[2226.6284,2867.8625],[2234.4011,2864.8554],[2240.6497,2859.3407],[2249.1675,2857.9471],[2257.7932,2858.2487],[2264.9222,2863.0416],[2271.8832,2868.0753],[2277.9631,2873.8658],[2282.5049,2880.9276],[2290.9844,2882.3232],[2297.8078,2887.5474],[2306.3794,2888.8035],[2313.9643,2884.6178],[2321.9211,2886.9929],[2330.2243,2886.9032],[2338.2955,2884.9448],[2345.8326,2888.4338],[2353.6882,2889.5083],[2360.8859,2892.8335],[2369.0597,2891.9006],[2377.1686,2893.2889],[2384.7064,2890.0026],[2391.0601,2884.7825],[2399.127,2884.0965],[2406.1879,2888.0575],[2413.9375,2890.4952],[2421.666,2887.9913],[2428.1017,2892.4122],[2435.6362,2894.46],[2442.6467,2897.6743],[2450.0,2900.0],[2453.8927,2894.7205],[2456.2457,2888.5976],[2461.271,2883.8641],[2462.1553,2877.0174],[2467.9623,2873.8386],[2472.7914,2869.3104],[2479.5278,2868.6622],[2485.1758,2864.9341],[2492.9373,2855.0287],[2497.1489,2843.1704],[2506.3607,2834.2321],[2510.0331,2821.9333],[2506.6751,2815.8759],[2504.927,2809.1742],[2505.4034,2802.2722],[2507.462,2795.6672],[2509.4207,2789.2989],[2510.7195,2782.764],[2514.45,2777.2246],[2517.1844,2771.1317],[2521.026,2765.7555],[2523.9665,2759.8382],[2530.0846,2757.1518],[2534.9656,2752.5885],[2540.2838,2748.7013],[2544.9617,2744.0632],[2549.1926,2738.798],[2550.5804,2732.1875],[2548.854,2725.68],[2549.2379,2718.9583],[2546.9722,2712.2703],[2549.4633,2705.6629],[2552.1858,2699.4416],[2555.1087,2693.3119],[2560.8646,2689.582],[2565.3482,2684.3915],[2566.7641,2677.478],[2571.2678,2672.0448],[2577.7392,2669.7107],[2583.6287,2666.155],[2584.9347,2659.4194],[2583.5901,2652.6914],[2586.9811,2646.8681],[2590.8817,2641.3731],[2590.7945,2634.5589],[2591.4859,2627.7794],[2595.1443,2622.0158],[2599.6959,2616.9281],[2602.3856,2610.7859],[2607.1141,2606.0317],[2613.2833,2603.2961],[2617.7349,2598.224],[2624.3482,2595.7401],[2628.115,2589.7636],[2631.0266,2583.7054],[2634.9527,2578.2497],[2639.5498,2572.8116],[2646.2459,2570.3889],[2653.1375,2570.7107],[2660.0,2570.0],[2661.5578,2562.5268],[2661.2154,2554.9006],[2658.717,2547.6924],[2658.0011,2540.0972],[2656.7463,2532.5763],[2653.639,2525.6132],[2654.3827,2518.035],[2653.3611,2510.4891],[2649.5937,2503.7368],[2649.0396,2496.0245],[2646.2203,2488.7893],[2647.0123,2481.0648],[2645.2315,2473.3253],[2648.3159,2466.007],[2649.9341,2458.257],[2646.8537,2450.9638],[2648.9199,2442.9264],[2655.1055,2437.3939],[2660.5652,2431.6257],[2665.8067,2425.6586],[2664.8829,2417.6236],[2667.2495,2409.8896],[2666.8558,2401.9797],[2666.8486,2394.0599],[2669.0011,2386.2239],[2667.2178,2378.2958],[2664.65,2370.8405],[2662.3031,2363.3128],[2667.3171,2357.0181],[2668.6786,2349.0866],[2670.1974,2341.4232],[2672.7302,2334.0328],[2676.5446,2326.2876],[2675.0182,2317.79],[2676.0552,2309.5769],[2674.8427,2301.3879],[2671.1998,2293.0376],[2673.4162,2284.201],[2667.1676,2278.2194],[2661.9422,2271.3258],[2663.7992,2263.3179],[2666.6167,2255.5954],[2671.5356,2248.9814],[2677.6178,2243.4186],[2680.31,2235.2959],[2686.4815,2229.368],[2687.0426,2221.0711],[2686.8101,2212.7585],[2680.4322,2207.2146],[2675.1614,2200.6093],[2670.3038,2193.4276],[2669.3612,2184.8088],[2671.9263,2176.8972],[2673.5632,2168.7428],[2671.7489,2160.4328],[2673.6252,2152.1365],[2672.333,2143.4697],[2666.2915,2137.1227],[2658.3829,2134.2462],[2651.3885,2129.5665],[2646.7029,2123.021],[2643.8295,2115.5015],[2642.754,2107.5434],[2640.0,2100.0],[2629.5855,2098.7613],[2620.5432,2093.4477],[2611.5343,2099.0046],[2600.9684,2099.6384],[2590.8201,2101.8672],[2580.9313,2098.6789],[2573.4493,2091.5323],[2563.4677,2088.8081],[2558.7955,2080.0085],[2551.4327,2073.2964],[2544.8266,2065.3766],[2534.8396,2062.8026],[2527.9013,2054.824],[2517.4931,2052.9619],[2512.3981,2044.3865],[2506.8866,2036.0728],[2504.0585,2029.2753],[2505.0816,2026.4159],[2507.2515,2017.7532],[2508.5618,2008.9196],[2509.0,2000.0],[2508.5618,1991.0804],[2507.2515,1982.2468],[2505.0816,1973.5841],[2502.073,1965.1758],[2498.2548,1957.1029],[2493.6637,1949.4431],[2488.344,1942.2702],[2482.3467,1935.6533],[2475.7298,1929.656],[2468.5569,1924.3363],[2462.7482,1920.8546],[2431.1941,1946.3375],[2431.0184,1946.4657],[2430.8532,1946.6071],[2430.1863,1947.0728],[2429.5292,1947.5521],[2429.3418,1947.6625],[2429.1635,1947.787],[2428.4542,1948.185],[2427.7533,1948.5977],[2427.556,1948.6891],[2427.3663,1948.7955],[2426.6214,1949.1221],[2425.8834,1949.4641],[2425.6781,1949.5358],[2425.4789,1949.6231],[2424.7056,1949.8751],[2423.9377,1950.1431],[2423.7263,1950.1943],[2423.5195,1950.2617],[2422.7252,1950.4367],[2421.9347,1950.6281],[2421.7193,1950.6583],[2421.5069,1950.7051],[2420.6993,1950.8014],[2419.8939,1950.9144],[2419.6766,1950.9234],[2419.4606,1950.9491],[2418.6474,1950.9658],[2417.8348,1950.9993],[2417.6176,1950.987],[2417.4002,1950.9914],[2416.5893,1950.9283],[2415.7773,1950.882],[2415.5624,1950.8484],[2415.3456,1950.8316],[2347.708,1942.2129],[2347.656,1942.2702],[2342.3363,1949.4431],[2337.7452,1957.1029],[2333.927,1965.1758],[2330.9184,1973.5841],[2328.7485,1982.2468],[2327.4382,1991.0804],[2327.0,2000.0],[2327.4382,2008.9196],[2328.7485,2017.7532],[2330.9184,2026.4159],[2333.927,2034.8242],[2337.7452,2042.8971],[2342.3363,2050.5569],[2347.656,2057.7298],[2353.6533,2064.3467],[2360.2702,2070.344],[2366.3497,2074.8528],[2361.9366,2079.5776],[2352.1668,2083.8653],[2353.3204,2094.3418],[2350.188,2104.4055],[2344.2618,2112.8782],[2339.4878,2122.0497],[2337.0935,2133.0744],[2328.3923,2140.2553],[2317.6501,2142.0014],[2308.4684,2147.8444],[2300.7655,2155.1812],[2290.4384,2157.7331],[2280.4644,2161.0772],[2270.0,2160.0],[2258.4869,2165.3534],[2246.3019,2168.922],[2233.6493,2168.445],[2221.0078,2167.7325],[2208.1526,2167.1228],[2196.3147,2162.0737],[2183.6213,2163.1136],[2171.4187,2166.7609],[2165.4067,2163.9481],[2160.2289,2159.7951],[2153.7491,2157.4967],[2147.0658,2159.1104],[2134.3158,2157.1839],[2122.6269,2151.7391],[2110.5444,2156.0743],[2097.8323,2157.8584],[2085.2352,2159.9556],[2072.7019,2162.4062],[2061.7353,2155.7019],[2051.5367,2147.8785],[2040.8217,2140.7063],[2028.9446,2135.6876],[2021.8803,2135.0696],[2015.0326,2136.9121],[2008.3463,2134.3673],[2003.3729,2129.2246],[1996.376,2128.8761],[1990.7092,2132.9951],[1984.3464,2135.0005],[1977.6774,2135.1757],[1964.9484,2133.3995],[1952.2212,2135.188],[1939.2978,2134.8833],[1927.0588,2139.044],[1916.6742,2131.2749],[1904.0914,2128.1334],[1898.0719,2124.9849],[1893.4009,2120.0524],[1886.7045,2118.9873],[1880.0,2120.0],[1883.6271,2113.199],[1888.7278,2107.4204],[1895.6518,2104.1549],[1902.5957,2100.9318],[1908.6333,2095.8355],[1911.5391,2088.4883],[1919.5327,2087.63],[1925.5647,2082.3151],[1927.5822,2074.768],[1931.7141,2068.138],[1939.6023,2066.1002],[1944.678,2059.7273],[1946.4405,2052.2463],[1950.781,2045.9034],[1955.3912,2039.7578],[1961.8886,2035.6582],[1965.0282,2028.2311],[1966.0922,2020.2382],[1966.4604,2012.1431],[1969.4548,2004.6133],[1964.9287,1997.748],[1959.8306,1991.296],[1956.7221,1983.4657],[1957.3019,1975.0609],[1963.177,1969.646],[1969.0471,1964.2257],[1971.9412,1956.361],[1978.8327,1951.5926],[1977.1506,1943.5693],[1978.1287,1935.4301],[1981.8252,1928.1218],[1983.0798,1920.0285],[1982.5558,1911.1205],[1987.3525,1903.596],[1982.4807,1896.3867],[1981.1609,1887.7863],[1975.4198,1881.9326],[1971.803,1874.5742],[1965.4126,1869.477],[1960.6687,1862.8201],[1963.2667,1854.9905],[1961.3332,1846.9709],[1961.7864,1839.0519],[1962.0727,1831.1251],[1961.2469,1822.35],[1963.1292,1819.4902],[1732.9296,1636.4367],[1732.8722,1636.3863],[1732.8105,1636.3413],[1696.6041,1607.1181],[1690.0,1610.0],[1679.4828,1610.2035],[1671.2132,1616.7046],[1661.1331,1617.2715],[1651.7127,1620.9026],[1642.1097,1618.2697],[1632.6646,1615.1175],[1622.9668,1612.8509],[1613.4415,1609.9435],[1604.5601,1614.6061],[1597.519,1621.7503],[1588.0447,1625.5748],[1577.886,1624.484],[1568.2272,1628.1099],[1557.9304,1628.7558],[1552.4573,1637.4383],[1545.2508,1644.7464],[1534.7724,1642.656],[1525.3316,1647.6601],[1516.0517,1651.8787],[1508.553,1658.784],[1499.8151,1663.7884],[1490.3257,1667.1568],[1484.7308,1675.6161],[1476.8938,1682.0538],[1471.8264,1690.7696],[1468.3603,1700.2369],[1465.2607,1709.9722],[1465.8853,1720.1698],[1458.5865,1727.4554],[1455.613,1737.3301],[1446.3468,1742.1648],[1441.3381,1751.3381],[1432.5112,1755.8898],[1422.7278,1757.5979],[1416.9376,1765.603],[1409.5094,1772.1168],[1403.2438,1779.6561],[1401.113,1789.2246],[1397.4982,1798.0731],[1395.3198,1807.3799],[1392.2431,1816.3349],[1391.5166,1825.7758],[1394.0562,1835.1922],[1391.3422,1844.5599],[1386.4152,1852.7891],[1383.7031,1861.989],[1376.0376,1867.7745],[1370.2104,1875.4084],[1364.0894,1882.7213],[1357.5859,1889.6961],[1357.4256,1899.332],[1354.4784,1908.5074],[1348.8115,1916.2469],[1346.4318,1925.5394],[1347.7875,1934.9252],[1346.9338,1944.3699],[1345.7841,1954.4049],[1345.6497,1964.5047],[1336.7131,1970.1188],[1332.4731,1979.7832],[1322.965,1982.8657],[1316.722,1990.6714],[1309.0777,1996.6204],[1300.0,2000.0],[1293.5293,1995.0189],[1285.3728,1994.6277],[1279.4888,1989.4639],[1272.7152,1985.5391],[1265.1819,1988.5652],[1257.2463,1986.8528],[1249.289,1987.9344],[1241.841,1984.9319],[1234.968,1981.8206],[1227.6342,1980.0504],[1220.3526,1978.1544],[1213.3475,1975.4078],[1205.5053,1977.99],[1197.5485,1975.7864],[1191.9745,1969.9623],[1184.5753,1966.7618],[1181.9162,1959.3322],[1175.8429,1954.2938],[1171.5626,1947.9588],[1166.1609,1942.5481],[1159.2484,1938.8295],[1154.8849,1932.3049],[1147.7944,1929.112],[1142.5385,1923.381],[1135.3289,1918.9314],[1132.2716,1911.0301],[1128.3531,1903.9903],[1123.3485,1897.6761],[1115.2054,1895.9285],[1106.963,1897.1239],[1099.6254,1893.4683],[1092.2083,1889.9766],[1083.7926,1892.5292],[1075.2065,1890.6276],[1068.9475,1884.7469],[1061.3273,1880.7861],[1052.9591,1879.7079],[1046.3347,1874.4824],[1040.09,1869.2705],[1033.623,1864.3371],[1026.4052,1868.7587],[1017.9711,1869.4748],[1010.0413,1871.775],[1001.8698,1872.9573],[993.5318,1873.0094],[985.2609,1871.952],[977.1672,1869.8345],[969.6964,1866.0688],[967.1059,1858.2893],[964.4487,1850.5324],[960.2701,1843.1602],[953.0216,1838.7706],[954.8474,1830.1371],[951.2454,1822.0813],[943.7674,1817.4843],[940.1549,1809.4843],[931.2623,1811.3135],[922.9176,1807.7373],[918.4448,1799.7436],[910.0033,1796.1875],[908.8662,1787.4151],[904.1005,1779.9628],[898.7462,1772.5812],[890.0,1770.0],[887.5292,1778.6341],[884.6992,1787.1573],[876.9281,1792.2889],[872.8769,1800.6741],[871.4046,1809.5112],[867.7846,1817.7062],[866.3608,1826.623],[868.1179,1835.4801],[859.3067,1838.9548],[852.8919,1845.9232],[843.7726,1847.4143],[834.558,1848.1054],[827.1356,1853.4949],[822.3613,1861.3273],[817.2725,1868.7455],[812.4826,1876.3602],[803.8377,1877.6655],[795.9113,1881.3546],[791.0719,1888.6437],[784.3172,1894.2046],[777.8649,1899.5585],[771.815,1905.363],[765.3724,1911.0143],[761.8198,1918.8132],[754.8129,1924.3844],[746.0319,1926.1245],[739.5383,1932.0447],[734.9579,1939.5438],[729.2559,1946.1375],[723.8962,1953.0123],[721.3414,1961.367],[720.0,1970.0],[710.1826,1970.44],[701.2849,1974.612],[692.9788,1969.2441],[683.1618,1968.0486],[673.8705,1969.6918],[664.5486,1971.1519],[655.8066,1967.314],[646.3134,1966.2986],[637.4547,1969.7016],[628.2196,1971.8862],[618.9521,1969.8057],[609.4724,1969.213],[600.7665,1965.0061],[591.1226,1965.7026],[581.5253,1963.8224],[572.5472,1967.7002],[565.3654,1974.1643],[556.2461,1977.3583],[547.6918,1981.4999],[538.5862,1984.2234],[528.7363,1984.5635],[519.0145,1982.9446],[510.1957,1987.2432],[501.636,1992.037],[494.5483,1999.6365],[493.441,2009.9689],[486.7441,2017.3096],[478.4301,2022.7511],[469.2071,2025.7042],[460.4117,2029.7574],[453.4993,2036.9357],[444.0183,2040.0046],[434.3619,2041.9694],[425.6733,2046.6187],[415.9261,2046.3645],[406.1809,2046.0451],[396.9808,2049.168],[389.3224,2055.1465],[380.0016,2058.0214],[372.408,2064.1435],[361.5754,2063.1624],[351.8043,2067.9408],[342.5948,2062.888],[332.7365,2059.2602],[325.256,2066.1918],[315.6597,2069.6435],[305.8477,2072.7007],[298.4959,2079.8822],[288.3865,2083.1771],[278.2626,2079.9267],[268.5894,2083.8212],[258.2213,2082.7073],[249.1873,2077.5791],[239.459,2073.936],[229.065,2071.2331],[218.7496,2074.2218],[214.2702,2064.4222],[204.7012,2059.4694],[196.8386,2052.5001],[186.6077,2050.109],[180.1355,2042.2948],[175.0393,2033.5209],[165.2002,2029.3403],[160.0,2020.0],[155.6657,2028.1569],[156.8806,2037.3136],[162.8547,2044.2192],[164.3973,2053.2192]]},{"id":"LAND_06","ring":[[2800.4038,2996.8275],[2810.6913,2999.5463],[2820.9528,3002.3617],[2829.9618,3008.4789],[2835.6149,3017.7861],[2841.8533,3026.4719],[2850.1239,3033.2512],[2859.484,3039.382],[2870.6454,3038.5941],[2881.188,3039.8079],[2889.8335,3045.9622],[2900.3847,3043.7565],[2910.2841,3048.0218],[2921.3263,3045.6087],[2930.1101,3038.4956],[2940.5738,3042.447],[2951.7586,3042.3897],[2961.5548,3047.2686],[2972.4963,3047.0376],[2980.1646,3054.7633],[2990.3831,3058.5144],[2998.7902,3051.5591],[3009.5866,3049.9802],[3019.9008,3046.3409],[3030.5659,3048.7662],[3041.0587,3044.9206],[3052.1905,3045.9061],[3059.86,3054.4785],[3071.146,3056.6993],[3080.4551,3061.4383],[3090.889,3060.9365],[3100.388,3064.4903],[3109.0449,3069.7742],[3118.2187,3074.8093],[3126.2797,3081.4825],[3136.8057,3079.2651],[3147.095,3082.4023],[3154.4692,3090.6476],[3158.1859,3101.0664],[3168.1968,3105.277],[3178.4451,3108.8715],[3188.4828,3112.7225],[3196.7499,3119.5959],[3207.3489,3120.2515],[3217.9627,3119.9078],[3228.6721,3123.0537],[3235.5577,3131.8386],[3246.1431,3133.682],[3256.8093,3132.3856],[3260.8084,3142.8404],[3269.885,3149.3913],[3280.0451,3152.858],[3290.4609,3155.4576],[3300.112,3160.6713],[3311.0721,3161.1217],[3319.8628,3167.4615],[3326.0903,3176.3321],[3333.6994,3183.5059],[3338.7656,3192.6544],[3342.4834,3202.5574],[3350.0,3210.0],[3353.1025,3202.1033],[3360.1325,3197.3533],[3365.394,3191.0305],[3372.4894,3186.8693],[3373.6948,3178.553],[3378.2828,3171.5128],[3384.7085,3166.2541],[3389.2546,3159.306],[3396.4821,3155.4955],[3403.7485,3151.7598],[3412.0256,3152.5581],[3420.0215,3150.2748],[3427.382,3146.7323],[3435.5347,3146.2222],[3443.9844,3147.1386],[3451.1444,3142.5589],[3458.0378,3137.104],[3464.6637,3131.327],[3473.2845,3128.9749],[3482.1777,3129.8476],[3488.6913,3124.1542],[3492.3884,3116.3329],[3492.6564,3107.3749],[3498.404,3100.4987],[3497.5388,3092.3751],[3498.9747,3084.3327],[3501.0517,3076.352],[3506.0246,3069.7736],[3510.5687,3063.0977],[3512.6572,3055.2967],[3511.6548,3046.9424],[3515.9759,3039.7224],[3523.2529,3038.1063],[3530.4722,3036.2498],[3536.9028,3032.1691],[3544.432,3031.0223],[3552.2206,3030.5331],[3560.011,3030.9917],[3567.5468,3028.197],[3572.8325,3022.1422],[3580.6467,3020.6999],[3588.3597,3018.7894],[3592.8997,3012.226],[3598.6274,3006.6688],[3606.3089,3006.5406],[3613.9738,3006.0219],[3621.115,3003.1473],[3627.7972,2999.3251],[3635.2796,2997.6906],[3642.813,2996.3105],[3650.5341,2995.9113],[3658.0712,2997.6335],[3666.0473,2995.221],[3670.8265,2988.3948],[3678.8245,2989.6594],[3686.5281,2987.1652],[3690.6846,2980.4321],[3697.1714,2975.9009],[3702.5822,2970.0331],[3710.1036,2967.3616],[3717.9077,2967.1929],[3725.2973,2964.6776],[3732.9673,2963.3404],[3740.0,2960.0],[3747.2854,2963.9026],[3755.1794,2966.3502],[3763.4829,2966.3904],[3771.4926,2964.2006],[3776.5456,2970.4721],[3783.1343,2975.104],[3788.721,2981.1569],[3796.5405,2983.7462],[3804.5442,2985.6667],[3812.2044,2982.6553],[3820.0785,2983.3381],[3827.8997,2982.199],[3835.9323,2983.2851],[3842.44,2988.1175],[3850.59,2988.8874],[3857.0067,2993.9707],[3865.0487,2992.8631],[3872.9936,2994.53],[3880.8409,2997.126],[3888.957,2995.5607],[3896.9242,2996.9824],[3904.7158,2999.1708],[3912.7766,2998.5619],[3920.8467,2998.0903],[3923.349,2989.6144],[3927.8788,2982.026],[3935.2184,2977.2195],[3942.8767,2972.9389],[3950.6166,2968.6171],[3959.3808,2969.948],[3967.5861,2967.9913],[3975.1837,2964.3265],[3982.0156,2968.3166],[3988.9881,2972.0555],[3990.1726,2980.2105],[3995.558,2986.4478],[4002.0969,2990.2848],[4008.187,2994.8005],[4014.8755,2998.557],[4022.4124,2999.9867],[4028.6738,3005.0591],[4036.0126,3008.3875],[4043.8771,3011.0962],[4051.9772,3009.2056],[4056.4526,3015.7281],[4062.9045,3020.3046],[4068.349,3026.0806],[4071.1945,3033.4906],[4076.9841,3039.1431],[4079.5706,3046.8098],[4084.3406,3053.624],[4092.2904,3056.071],[4100.1082,3057.0],[4107.6531,3059.2489],[4114.0079,3063.8884],[4121.0095,3067.478],[4128.9456,3069.7434],[4134.5593,3075.793],[4142.4535,3074.8402],[4150.3864,3074.2966],[4157.9883,3074.417],[4165.3637,3076.2629],[4172.7053,3078.0395],[4180.0,3080.0],[4188.8315,3078.5989],[4197.6094,3080.3036],[4205.2385,3084.7051],[4213.0382,3088.7968],[4221.3066,3091.0419],[4229.3574,3093.9731],[4237.1613,3097.4916],[4245.0112,3100.9063],[4252.1829,3095.9927],[4258.9949,3090.5915],[4267.1758,3087.6621],[4275.454,3085.0201],[4284.2841,3085.2223],[4293.0712,3084.3292],[4299.5751,3077.8352],[4308.5621,3075.9103],[4316.921,3075.37],[4325.1473,3073.7922],[4330.4823,3066.8712],[4338.7685,3064.096],[4347.0747,3063.9164],[4355.3223,3064.9174],[4362.3089,3059.9919],[4370.7975,3058.9827],[4378.8847,3056.1818],[4387.4428,3056.2709],[4395.9487,3056.8315],[4404.2521,3054.9033],[4410.9165,3049.1937],[4414.7937,3041.3209],[4422.3013,3037.1333],[4429.7886,3032.9092],[4435.0007,3026.7046],[4440.5339,3020.7846],[4446.1654,3014.6056],[4454.0699,3011.8827],[4461.3409,3008.219],[4467.8935,3003.3865],[4471.3865,2995.6128],[4478.757,2991.3341],[4486.0519,2987.594],[4492.2356,2982.2121],[4498.7514,2977.3362],[4505.3806,2972.6156],[4509.0208,2965.1454],[4512.3113,2957.5147],[4517.2178,2950.5498],[4524.653,2946.3902],[4527.5253,2938.0588],[4531.9109,2930.4149],[4540.4669,2927.5896],[4546.8812,2921.2617],[4555.5119,2919.5459],[4562.0709,2913.6795],[4570.252,2911.043],[4578.8473,2911.0784],[4586.4663,2907.0597],[4592.2231,2900.6521],[4597.9551,2894.0586],[4606.104,2890.9083],[4614.7171,2892.9135],[4623.1861,2895.4594],[4631.6739,2892.9786],[4640.0,2890.0],[4647.2364,2885.9675],[4655.338,2884.2379],[4660.6563,2877.3666],[4669.1112,2875.3636],[4673.9651,2868.183],[4681.0163,2863.1429],[4689.9113,2864.1448],[4697.7517,2859.8262],[4700.2588,2850.8735],[4706.1673,2843.6953],[4714.3086,2839.6343],[4722.5614,2835.8049],[4719.4487,2827.1705],[4721.8459,2818.3108],[4726.7336,2810.639],[4726.8873,2801.5437],[4732.9187,2795.1594],[4737.1859,2787.4828],[4746.0509,2786.9588],[4754.0611,2783.1245],[4754.2863,2774.2163],[4759.3795,2766.9042],[4766.7507,2762.4117],[4772.46,2755.9369],[4770.9524,2747.5137],[4768.3687,2739.3559],[4773.0029,2731.884],[4773.6537,2723.1159],[4777.4185,2715.6012],[4778.4165,2707.2557],[4784.1414,2701.0545],[4787.0797,2693.1427],[4790.542,2685.6794],[4795.9092,2679.4439],[4797.7187,2671.2777],[4802.9329,2664.7374],[4805.5387,2656.9821],[4808.6479,2649.4145],[4814.3786,2643.3674],[4817.4165,2635.6099],[4824.8481,2630.6571],[4831.8235,2625.0801],[4840.6906,2623.9143],[4849.6338,2623.9717],[4852.3341,2615.3666],[4854.406,2606.589],[4863.0424,2602.981],[4868.5486,2595.4123],[4869.3025,2586.9455],[4872.6982,2579.1529],[4878.5634,2572.6092],[4879.6769,2563.8924],[4887.9312,2560.0896],[4893.8072,2553.1566],[4895.9205,2544.5388],[4897.946,2535.8999],[4903.5859,2528.6212],[4904.0476,2519.4248],[4900.9877,2510.9974],[4901.4778,2502.045],[4895.9999,2495.1278],[4891.4883,2487.545],[4893.022,2478.5793],[4890.0,2470.0],[4879.369,2467.1479],[4871.6826,2459.2693],[4861.2699,2461.4949],[4850.6365,2462.0504],[4840.5026,2460.7463],[4830.6914,2457.8938],[4820.4134,2457.9102],[4810.5032,2460.6353],[4800.3553,2457.6282],[4793.1199,2449.9035],[4782.5402,2451.5776],[4772.9167,2446.8742],[4763.3434,2441.9969],[4752.7123,2443.5507],[4745.9852,2435.1904],[4735.6867,2432.1758],[4728.6921,2440.1611],[4718.7226,2443.8077],[4711.8039,2451.4923],[4703.4472,2457.5823],[4692.5006,2460.0672],[4682.2965,2455.3898],[4672.2045,2458.8794],[4662.9332,2464.1773],[4652.6851,2466.0822],[4644.5739,2472.6289],[4634.4972,2473.4298],[4624.4704,2474.7125],[4618.4073,2483.5964],[4608.2425,2487.1122],[4597.847,2487.3859],[4588.2966,2491.5004],[4578.4063,2491.002],[4568.9744,2487.9848],[4560.3507,2483.277],[4552.0579,2478.008],[4544.4797,2471.7726],[4537.4102,2464.9657],[4529.6581,2458.0338],[4519.2721,2457.5049],[4515.6239,2447.5959],[4506.7447,2441.8812],[4496.6289,2440.2274],[4488.1297,2434.4978],[4478.5437,2432.3949],[4469.1075,2429.6988],[4460.296,2425.2643],[4452.6143,2419.0758],[4442.1231,2420.3745],[4433.942,2427.0696],[4424.0368,2429.3332],[4414.2905,2432.2046],[4404.4716,2437.9375],[4393.2304,2436.2306],[4382.9404,2432.7817],[4374.2071,2426.3389],[4367.347,2417.8594],[4356.8485,2414.902],[4348.2131,2408.9533],[4341.442,2400.9464],[4331.5387,2396.8105],[4320.8071,2396.7007],[4310.6144,2399.6797],[4300.0,2400.0],[4301.9169,2392.2667],[4304.4284,2384.7055],[4304.1325,2376.7429],[4304.4924,2368.7829],[4301.5491,2360.5246],[4294.1337,2355.8476],[4292.591,2347.6289],[4293.3008,2339.2968],[4289.1504,2331.7573],[4289.8573,2323.18],[4283.9239,2317.4581],[4278.2896,2311.4414],[4277.2447,2303.0642],[4273.6191,2295.4403],[4278.9584,2288.5351],[4279.4365,2279.8195],[4288.4609,2280.2113],[4296.6141,2276.3229],[4302.2647,2269.4544],[4309.8879,2264.8728],[4312.5041,2256.6261],[4318.1015,2250.0289],[4322.992,2242.9894],[4325.6753,2234.8486],[4327.8198,2226.1849],[4328.2256,2217.269],[4326.3549,2208.2202],[4319.972,2201.5392],[4327.393,2196.3414],[4330.7634,2187.9314],[4332.2384,2179.369],[4334.2817,2170.9242],[4334.8247,2163.3576],[4338.0513,2156.492],[4341.8339,2150.0216],[4346.8157,2144.4221],[4347.0365,2137.0467],[4348.7773,2129.8764],[4349.6129,2122.5294],[4352.2092,2115.6059],[4352.7189,2108.2445],[4354.4674,2101.0756],[4355.856,2093.7979],[4358.9843,2087.0818],[4360.6548,2079.6073],[4361.9815,2072.0641],[4366.7569,2066.0126],[4372.7957,2061.2212],[4373.9927,2053.2768],[4378.9194,2046.9307],[4382.4154,2039.9857],[4386.1913,2033.1889],[4392.9399,2028.7518],[4400.9193,2027.5021],[4407.5081,2023.0314],[4412.7113,2017.0043],[4416.5273,2010.4962],[4418.5868,2003.2384],[4420.3502,1995.961],[4421.6125,1988.5801],[4422.5149,1981.019],[4426.3809,1974.4587],[4428.2535,1967.2451],[4430.0,1960.0],[4423.5432,1955.3372],[4420.5396,1947.9608],[4422.679,1940.2619],[4420.2409,1932.6523],[4413.3813,1929.3388],[4409.6701,1922.6859],[4404.6333,1917.3651],[4398.3924,1913.527],[4392.472,1909.1413],[4386.1967,1905.2806],[4381.9136,1899.0626],[4380.7534,1891.6019],[4378.2452,1884.5608],[4371.9781,1880.4877],[4365.686,1877.0169],[4360.928,1871.6318],[4357.0102,1864.6113],[4350.4301,1859.9919],[4347.3627,1852.7525],[4343.1805,1846.0946],[4337.4253,1840.2915],[4329.4262,1838.6141],[4321.5267,1837.8399],[4314.3101,1834.5351],[4307.6095,1838.5684],[4299.8638,1839.65],[4292.0443,1841.4269],[4284.5828,1838.4895],[4277.1876,1836.7748],[4269.6222,1837.403],[4262.1512,1836.7015],[4254.7413,1835.5174],[4247.8706,1837.6973],[4240.8046,1836.2726],[4233.7911,1835.0958],[4226.8527,1836.6558],[4219.7565,1835.6087],[4212.6187,1834.8972],[4206.263,1838.425],[4199.1086,1839.7111],[4191.6168,1838.6074],[4184.3162,1836.5958],[4177.8934,1832.19],[4174.2827,1825.2888],[4166.4424,1824.5137],[4159.7469,1828.6659],[4153.1986,1827.7788],[4148.5569,1824.3363],[4143.5395,1821.329],[4110.8469,1846.6119],[4110.2519,1847.0271],[4109.6693,1847.4593],[4109.4073,1847.6164],[4109.1568,1847.7912],[4108.524,1848.146],[4107.9018,1848.519],[4107.6257,1848.6497],[4107.3592,1848.7991],[4106.6947,1849.0901],[4106.0389,1849.4004],[4105.7513,1849.5033],[4105.4715,1849.6259],[4104.7817,1849.8504],[4104.0987,1850.0949],[4103.8024,1850.1692],[4103.5119,1850.2637],[4102.8033,1850.4196],[4102.0996,1850.5959],[4101.7975,1850.6408],[4101.4991,1850.7064],[4100.7787,1850.7921],[4100.0611,1850.8986],[4016.7955,1859.1108],[4013.927,1865.1758],[4010.9184,1873.5841],[4008.7485,1882.2468],[4007.4382,1891.0804],[4007.0,1900.0],[4007.4382,1908.9196],[4008.7485,1917.7532],[4010.1997,1923.5468],[4004.7868,1927.5204],[3995.6516,1936.2267],[3990.9628,1947.9428],[3995.2493,1953.217],[3996.6856,1959.86],[3994.9804,1966.5165],[3997.0282,1973.0757],[4001.2076,1985.3179],[4004.4827,1997.8323],[4000.812,2003.3752],[3998.0812,2009.4365],[3995.3949,2015.657],[3990.4028,2020.2384],[3989.7984,2027.4951],[3993.1927,2033.9374],[3990.5715,2040.4377],[3987.0288,2046.4853],[3980.9558,2057.5595],[3977.0314,2069.5645],[3975.3943,2076.1096],[3970.7547,2081.0079],[3964.0212,2082.4129],[3959.4755,2087.5752],[3949.0647,2094.5766],[3939.8119,2103.0495],[3931.8446,2112.7556],[3925.6521,2123.6799],[3913.3445,2126.9826],[3904.5084,2136.1645],[3895.5381,2144.6154],[3885.2373,2151.3813],[3878.2932,2161.4932],[3870.6906,2171.1198],[3859.8053,2177.8896],[3854.5586,2189.5854],[3852.7312,2202.3945],[3843.267,2211.2174],[3841.3152,2223.4158],[3835.6826,2234.4105],[3827.4906,2243.5415],[3820.0759,2253.3141],[3813.1569,2263.6086],[3809.6836,2275.5158],[3811.9916,2282.0148],[3810.8151,2288.8103],[3807.6825,2294.7017],[3804.7799,2300.7098],[3805.0625,2313.6039],[3807.8885,2326.1876],[3809.3245,2332.9551],[3810.6579,2339.7436],[3814.1584,2345.94],[3820.1002,2349.8569],[3815.5119,2355.384],[3814.1906,2362.4449],[3817.5838,2368.9753],[3816.2052,2376.2044],[3809.8637,2387.152],[3802.3674,2397.3437],[3795.2838,2407.8547],[3790.0054,2419.3785],[3784.0819,2422.677],[3777.7404,2425.0761],[3771.4029,2428.3128],[3768.2131,2434.6741],[3769.3303,2441.6292],[3767.3687,2448.3949],[3763.57,2454.1249],[3760.0,2460.0],[3753.8935,2452.8532],[3744.9218,2450.0472],[3737.009,2445.6892],[3729.0451,2441.4253],[3724.3759,2433.5375],[3722.7063,2424.5248],[3720.3118,2415.785],[3716.3884,2407.6165],[3714.2655,2398.4553],[3709.2222,2390.5182],[3701.8339,2384.7715],[3693.1515,2381.275],[3684.4682,2378.2337],[3677.9818,2371.7089],[3669.5204,2367.7784],[3660.2631,2368.9389],[3654.054,2360.6605],[3644.2862,2357.2436],[3644.1108,2347.0745],[3639.4166,2338.0519],[3632.9386,2330.5796],[3623.3652,2328.0998],[3614.2596,2325.5606],[3604.9603,2323.8623],[3595.2651,2324.2474],[3587.46,2330.0116],[3578.1039,2329.9257],[3569.0512,2332.2905],[3560.7653,2327.9922],[3552.1195,2324.4736],[3542.6818,2324.6807],[3533.6392,2321.971],[3525.3533,2317.0872],[3515.7385,2316.8369],[3511.3245,2308.1717],[3502.8583,2303.3872],[3494.0827,2298.9861],[3484.4122,2300.6775],[3476.5718,2306.1211],[3467.1709,2307.7725],[3458.5738,2309.8366],[3450.0611,2312.2252],[3441.3811,2314.6618],[3434.3092,2320.2533],[3426.1239,2316.2674],[3417.6638,2312.9038],[3408.8978,2316.464],[3399.5735,2314.8591],[3392.2012,2319.3804],[3384.1004,2322.4086],[3377.865,2328.4396],[3370.3403,2332.7561],[3363.22,2338.3634],[3354.6509,2341.3149],[3345.6238,2342.1769],[3336.83,2339.9634],[3329.4094,2344.531],[3321.4327,2348.0383],[3312.7223,2348.2916],[3304.1309,2349.7489],[3295.7575,2352.1797],[3287.0764,2351.3656],[3278.3503,2353.0324],[3270.0,2350.0],[3264.9835,2339.4527],[3266.8301,2327.9202],[3261.8992,2317.9066],[3257.7703,2307.5367],[3252.8451,2296.8123],[3250.4226,2285.2623],[3253.56,2273.9056],[3258.8134,2263.3596],[3256.5761,2251.5289],[3253.4313,2239.9065],[3259.4524,2229.39],[3262.8069,2217.7454],[3270.4466,2208.8814],[3280.2456,2202.485],[3285.1705,2191.9264],[3292.1887,2182.6268],[3281.2166,2178.6886],[3273.4292,2170.0137],[3268.4655,2159.1379],[3257.8557,2153.6285],[3261.2198,2142.1498],[3257.2752,2130.8574],[3255.6573,2119.3111],[3249.3612,2109.498],[3247.9789,2097.9533],[3239.7003,2089.789],[3231.0485,2082.7651],[3225.3202,2073.2061],[3222.6426,2061.9469],[3226.6949,2051.1062],[3226.7657,2039.4689],[3220.0,2030.0],[3214.9302,2024.5356],[3212.2203,2017.5917],[3206.4457,2012.9499],[3202.3336,2006.7868],[3201.2442,1999.411],[3200.6467,1991.9792],[3198.9847,1984.3241],[3193.1477,1979.0999],[3186.6695,1975.0414],[3183.6544,1968.0166],[3176.9504,1964.9448],[3171.4073,1960.0812],[3164.4777,1957.4135],[3157.3046,1955.494],[3150.5567,1951.7935],[3146.6854,1945.1421],[3138.8555,1943.902],[3133.3196,1938.2276],[3128.5619,1932.2027],[3126.522,1924.8018],[3120.3055,1920.5856],[3116.7232,1913.9834],[3114.9567,1906.862],[3111.7677,1900.254],[3105.0142,1896.4085],[3097.3052,1897.3923],[3092.0671,1892.0002],[3085.1576,1889.0384],[3079.2599,1884.1961],[3076.5936,1877.0462],[3070.9456,1872.1567],[3064.0144,1869.3701],[3067.6547,1862.2319],[3066.9618,1854.2491],[3064.9744,1846.8072],[3062.9569,1839.3733],[3062.1199,1831.4499],[3063.7951,1823.6605],[3060.1054,1816.6897],[3055.4741,1810.3056],[3049.7728,1804.6645],[3043.4486,1799.7318],[3044.4453,1791.3511],[3040.2131,1784.0492],[3034.1271,1779.4535],[3027.5814,1775.5403],[3022.1253,1770.2247],[3016.4107,1765.188],[3012.3783,1758.176],[3012.1682,1750.0901],[3005.2998,1746.0135],[3000.4503,1739.6671],[2995.5485,1733.8087],[2924.0726,1740.8975],[2923.3058,1740.9357],[2922.5403,1740.993],[2844.1987,1743.0094],[2841.7452,1747.1029],[2837.927,1755.1758],[2834.9184,1763.5841],[2832.7485,1772.2468],[2831.4382,1781.0804],[2831.0,1790.0],[2831.4382,1798.9196],[2832.7485,1807.7532],[2834.9184,1816.4159],[2837.927,1824.8242],[2841.7452,1832.8971],[2846.3363,1840.5569],[2851.656,1847.7298],[2857.6533,1854.3467],[2864.2702,1860.344],[2871.4431,1865.6637],[2879.1029,1870.2548],[2887.1758,1874.073],[2891.5362,1875.6332],[2889.3526,1877.3185],[2877.718,1878.8255],[2867.2512,1882.0473],[2856.4519,1883.8665],[2845.0997,1885.0477],[2836.2921,1892.3068],[2835.4966,1903.578],[2836.1723,1914.8571],[2830.158,1924.3947],[2824.2921,1934.0244],[2818.5907,1944.0372],[2808.4572,1949.5213],[2805.4193,1960.2524],[2800.0,1970.0],[2807.5387,1974.7262],[2814.2689,1980.5463],[2819.7628,1987.5166],[2825.637,1994.1695],[2833.3882,1999.3862],[2839.7733,2006.2073],[2842.0286,2015.2152],[2843.875,2024.3158],[2844.4788,2033.4742],[2848.8276,2041.5568],[2846.6511,2050.3528],[2847.0392,2059.4058],[2853.5929,2065.9444],[2855.7663,2074.9433],[2858.1681,2083.5428],[2859.4546,2092.3782],[2857.3315,2101.5077],[2851.2614,2108.6499],[2851.6144,2117.9512],[2848.1937,2126.6078],[2850.4874,2135.896],[2848.4007,2145.2328],[2853.5985,2152.9854],[2857.7188,2161.3606],[2858.3795,2170.658],[2855.2236,2179.4284],[2857.5359,2188.4355],[2863.1259,2195.8669],[2867.7789,2203.4163],[2873.5016,2210.1907],[2877.0351,2218.346],[2878.8778,2227.0407],[2881.7023,2235.634],[2886.95,2243.0017],[2889.0127,2251.8869],[2887.4867,2260.8798],[2894.2175,2266.5637],[2899.1923,2273.8344],[2903.0004,2282.2521],[2911.2001,2286.5093],[2907.6434,2295.3108],[2909.5921,2304.6016],[2914.61,2312.1715],[2919.5175,2319.8135],[2925.1377,2327.1145],[2933.3723,2331.2479],[2938.2373,2339.1907],[2938.3639,2348.5042],[2941.1147,2356.9344],[2941.6361,2365.7867],[2942.1342,2374.6913],[2939.689,2383.2681],[2941.0345,2392.1741],[2944.5643,2400.4607],[2951.4205,2406.3017],[2956.6,2413.6704],[2954.985,2422.4712],[2953.6716,2431.3221],[2954.4232,2440.3842],[2951.9366,2449.1308],[2958.1109,2455.7589],[2963.1179,2463.3075],[2964.9461,2472.3188],[2970.0,2480.0],[2974.3932,2488.4342],[2979.6295,2496.3724],[2983.0609,2505.2337],[2985.8927,2514.3044],[2986.1577,2524.213],[2988.4706,2533.8516],[2982.8899,2542.1117],[2979.9798,2551.6461],[2976.0328,2560.9815],[2975.6106,2571.1082],[2979.0054,2580.5303],[2984.0571,2589.1779],[2978.5712,2596.9405],[2975.0198,2605.7575],[2968.1015,2612.9104],[2966.8537,2622.7831],[2967.5912,2632.3074],[2969.5244,2641.6625],[2965.3395,2650.2432],[2962.0744,2659.2143],[2954.2415,2664.723],[2949.5891,2673.0929],[2948.4976,2682.6964],[2942.7383,2690.4584],[2933.4129,2694.4377],[2923.5905,2696.9512],[2916.4754,2704.4042],[2912.7215,2714.0],[2907.413,2722.3113],[2904.2648,2731.6573],[2904.873,2741.4416],[2904.4269,2751.2346],[2898.8019,2759.4776],[2894.8619,2768.6463],[2891.503,2778.4214],[2893.8538,2788.4866],[2894.7104,2798.7516],[2901.4296,2806.559],[2899.5333,2816.5605],[2903.1388,2826.0804],[2900.1506,2835.2087],[2895.6058,2843.6705],[2889.111,2850.7332],[2881.6261,2856.7367],[2873.1094,2861.9403],[2866.7779,2869.6554],[2862.7504,2878.8214],[2862.3119,2888.8236],[2853.4311,2894.2988],[2850.015,2904.1568],[2851.5557,2914.1861],[2848.0686,2923.7152],[2843.3204,2932.5623],[2836.7837,2940.1838],[2826.8818,2941.938],[2817.692,2946.0212],[2809.788,2951.2963],[2800.5798,2953.6429],[2792.2662,2958.0832],[2783.1756,2960.5721],[2776.9,2967.8589],[2773.6494,2976.9096],[2765.4058,2981.9753],[2760.0,2990.0],[2770.2407,2985.5814],[2781.3396,2986.6809],[2791.2771,2990.9927],[2800.4038,2996.8275]]},{"id":"LAND_07","ring":[[5274.563,2517.7895],[5284.536,2520.2407],[5293.7,2525.057],[5302.8306,2529.9366],[5308.0301,2538.8982],[5313.9283,2547.4164],[5318.7097,2556.9014],[5326.967,2563.583],[5334.187,2571.3823],[5343.9968,2575.4722],[5354.4906,2578.0144],[5362.873,2584.8202],[5373.329,2588.3224],[5383.9317,2585.2931],[5393.2299,2591.3403],[5401.2734,2598.9774],[5412.3179,2598.7551],[5423.3638,2598.8833],[5428.6095,2609.2192],[5438.9074,2614.5392],[5449.59,2618.0113],[5460.7986,2617.2742],[5465.7539,2626.6643],[5471.4715,2635.6106],[5479.0256,2643.0753],[5487.2523,2649.7915],[5492.7573,2659.1824],[5500.7633,2666.558],[5502.7889,2677.136],[5505.3713,2687.592],[5508.3167,2698.1401],[5509.6436,2709.0111],[5516.6367,2717.4706],[5525.1756,2724.3664],[5526.1754,2735.3612],[5521.1978,2745.2155],[5521.3315,2755.9611],[5524.7991,2766.1328],[5534.2601,2771.1608],[5543.3327,2776.8599],[5548.894,2786.0476],[5552.9588,2795.9885],[5558.36,2805.538],[5567.1073,2812.1601],[5571.6834,2822.4415],[5569.6047,2833.5017],[5567.6738,2844.151],[5570.3166,2854.6464],[5567.1963,2864.8612],[5566.9912,2875.54],[5576.0041,2881.8834],[5583.7704,2889.7037],[5583.5333,2901.253],[5590.1696,2910.7084],[5590.1681,2921.1989],[5588.1907,2931.5013],[5584.2161,2941.2878],[5583.3214,2951.8126],[5582.2114,2962.9521],[5585.1237,2973.7614],[5593.8884,2980.6654],[5600.0,2990.0],[5609.4937,2991.0025],[5618.9588,2989.759],[5627.542,2993.9243],[5636.8385,2996.0685],[5646.5542,2997.9715],[5656.2846,2999.7982],[5666.315,2997.5648],[5673.7519,2990.4733],[5683.0191,2993.0218],[5691.2735,2997.9453],[5699.755,3002.2807],[5708.3682,3006.3483],[5714.9202,3014.6568],[5725.0557,3017.6953],[5728.3739,3027.231],[5730.9926,3036.9821],[5740.7729,3040.0712],[5748.9706,3046.235],[5751.9433,3056.0881],[5758.3312,3064.1573],[5767.5293,3067.2416],[5777.1889,3068.1423],[5787.12,3067.5603],[5796.1084,3071.8232],[5804.5596,3067.2277],[5814.1549,3067.9146],[5822.6587,3063.2172],[5832.2938,3064.46],[5841.5384,3060.8691],[5849.249,3054.6317],[5859.1881,3054.5324],[5868.6012,3057.7245],[5877.8974,3061.2593],[5884.6255,3068.5838],[5892.5594,3074.2578],[5898.8509,3081.7115],[5908.2922,3083.7222],[5917.7982,3085.4002],[5927.8764,3084.1663],[5936.7394,3089.1197],[5946.5991,3088.5861],[5956.4115,3087.484],[5964.289,3080.6945],[5974.663,3079.9642],[5984.2518,3082.1951],[5993.9867,3083.6623],[6002.6214,3088.4026],[6011.6982,3092.2287],[6015.1267,3101.9435],[6012.5554,3111.9195],[6017.6666,3120.8136],[6017.2446,3131.0631],[6019.1195,3141.34],[6027.0675,3148.1194],[6033.2902,3155.7439],[6039.5875,3163.3069],[6049.7133,3164.6873],[6059.7949,3166.3604],[6064.7569,3175.9497],[6074.546,3180.5048],[6083.5488,3185.1124],[6089.9527,3192.9399],[6092.7373,3202.7886],[6100.0,3210.0],[6098.6034,3202.8804],[6095.8484,3196.1685],[6093.0695,3189.4311],[6092.2044,3182.1947],[6094.2049,3175.1462],[6094.8135,3167.8446],[6097.8255,3161.1971],[6101.337,3154.7994],[6100.4273,3147.4484],[6102.8483,3140.4482],[6104.9237,3133.5124],[6108.1049,3127.0091],[6111.5398,3120.5415],[6115.9059,3114.6623],[6123.1604,3112.3378],[6127.9694,3106.4299],[6128.8266,3099.3292],[6129.6526,3092.2248],[6133.4266,3085.983],[6139.3117,3081.674],[6136.6268,3074.9768],[6137.0311,3067.7728],[6137.8709,3060.5696],[6141.9466,3054.5712],[6145.4638,3048.2055],[6144.5118,3040.9954],[6146.3757,3034.1458],[6151.1105,3028.8569],[6150.6051,3021.9968],[6151.6339,3015.1955],[6149.2028,3008.5248],[6150.5979,3001.5633],[6156.9617,2997.7117],[6160.037,2990.9384],[6164.4339,2985.3495],[6168.3986,2979.4462],[6173.3997,2973.9241],[6175.7778,2966.8637],[6182.342,2963.5803],[6188.0106,2958.9182],[6193.6153,2953.8421],[6199.6325,2949.2625],[6206.4772,2946.0598],[6213.468,2943.1897],[6221.0231,2944.6876],[6228.0558,2947.8286],[6235.8361,2948.4453],[6243.2572,2946.0288],[6248.2806,2940.6722],[6249.5899,2933.4463],[6254.7087,2928.2907],[6261.6634,2926.1898],[6268.8322,2924.9455],[6274.7841,2920.7606],[6280.6356,2916.0562],[6282.3551,2908.7477],[6286.5313,2902.951],[6293.3067,2900.6847],[6299.5115,2897.2851],[6302.9641,2891.1096],[6306.3484,2885.1107],[6311.5891,2880.6411],[6316.9641,2876.245],[6320.0,2870.0],[6326.6603,2875.681],[6329.1723,2884.0668],[6329.469,2892.48],[6330.9721,2900.7632],[6333.7026,2908.8083],[6334.7967,2917.2334],[6341.0622,2922.9485],[6346.3533,2929.576],[6350.7166,2936.8281],[6356.2277,2943.2514],[6359.63,2951.0868],[6360.4044,2959.5939],[6367.5024,2964.388],[6375.2547,2968.0305],[6378.6479,2975.9911],[6384.4038,2982.4528],[6391.5797,2986.5972],[6396.5911,2993.1968],[6402.1369,2999.1353],[6407.4244,3005.3048],[6414.8345,3009.9949],[6417.7363,3018.2706],[6426.0141,3020.3443],[6432.3667,3026.0423],[6435.9575,3033.7148],[6439.8593,3041.234],[6447.6765,3045.1293],[6452.7159,3052.2628],[6457.7047,3059.5523],[6465.728,3063.2472],[6473.3551,3067.8034],[6482.232,3067.4419],[6490.7535,3066.2278],[6499.2237,3067.7601],[6506.0127,3073.4467],[6514.7984,3074.5607],[6523.8024,3074.0686],[6532.0375,3077.7424],[6539.1093,3072.2197],[6547.8416,3070.1568],[6554.1826,3076.1071],[6562.7735,3077.4524],[6570.6517,3080.1109],[6578.6984,3082.2047],[6587.6313,3082.9791],[6594.299,3088.9741],[6599.635,3095.5979],[6605.3033,3101.9398],[6613.6212,3100.6048],[6621.7564,3098.4165],[6630.321,3097.8367],[6638.4352,3100.6382],[6646.6717,3102.8393],[6653.0079,3108.5435],[6658.8889,3115.0396],[6667.5182,3116.5628],[6675.4627,3117.6705],[6683.4682,3118.176],[6690.9829,3121.6672],[6699.2442,3121.0257],[6707.7841,3123.134],[6713.3221,3129.9681],[6721.6578,3131.6996],[6730.0,3130.0],[6733.9632,3118.6758],[6742.6328,3110.3823],[6753.8208,3106.6284],[6763.3855,3099.716],[6774.6086,3097.3007],[6785.9218,3095.3509],[6793.3447,3085.6893],[6805.2039,3082.8955],[6815.4338,3076.9857],[6825.8831,3071.4728],[6837.5934,3068.9986],[6847.9063,3062.924],[6860.2462,3061.9312],[6872.6177,3061.4767],[6882.8184,3068.5046],[6893.5604,3074.6735],[6901.1761,3065.9528],[6910.0728,3058.5434],[6920.9782,3054.3222],[6929.9796,3046.8577],[6935.776,3036.8593],[6938.9907,3025.7584],[6943.9128,3015.2767],[6945.8151,3003.854],[6956.177,2999.3012],[6966.0548,2993.7763],[6976.7087,2989.6554],[6988.0941,2988.7286],[6994.489,2978.9197],[7005.1765,2974.1355],[7015.325,2968.4155],[7021.1284,2958.3144],[7026.4775,2953.8945],[7033.409,2953.5762],[7035.6764,2947.2632],[7040.1672,2942.2804],[7044.2315,2930.4223],[7045.3666,2917.9385],[7053.7989,2909.3353],[7058.7283,2898.3435],[7066.0504,2888.4226],[7067.0453,2876.1325],[7064.4978,2869.9303],[7059.6797,2865.2675],[7057.8208,2858.6971],[7059.7312,2852.1414],[7066.2875,2841.1056],[7067.6445,2828.3412],[7065.3673,2815.7698],[7067.3092,2803.1422],[7060.324,2792.6139],[7051.8698,2783.2243],[7059.0568,2774.5658],[7066.2873,2765.9437],[7076.9374,2761.6428],[7085.0423,2753.5044],[7095.8005,2749.3521],[7106.0533,2744.0735],[7112.8258,2734.7602],[7119.6817,2725.5081],[7128.6057,2717.3191],[7130.8582,2705.4185],[7139.0748,2696.8825],[7150.3407,2693.2143],[7158.3377,2685.0258],[7162.79,2674.4816],[7172.8404,2668.9585],[7180.0,2660.0],[7172.3756,2652.1478],[7168.4313,2641.9385],[7160.3312,2634.6027],[7150.0619,2630.8651],[7142.9184,2622.5352],[7140.1842,2611.9078],[7138.2897,2601.3033],[7139.0795,2590.5599],[7130.9774,2583.5229],[7125.0,2574.6105],[7125.8101,2563.8878],[7123.4802,2553.39],[7117.2978,2545.2885],[7112.6606,2536.2136],[7107.5907,2527.2073],[7106.2156,2516.9638],[7098.214,2508.6693],[7097.0894,2497.1993],[7085.9872,2495.0872],[7077.5855,2487.5287],[7068.0525,2481.7688],[7056.9519,2482.6798],[7046.6215,2478.3153],[7041.1991,2468.4988],[7030.8454,2466.4943],[7020.9378,2462.8809],[7010.4115,2463.1117],[6999.9237,2462.1824],[6990.2545,2457.1137],[6979.6545,2454.5011],[6971.0989,2447.435],[6966.2927,2437.4335],[6970.3366,2427.3246],[6969.2311,2416.4932],[6967.9928,2405.3432],[6960.0034,2397.4674],[6958.9977,2386.9318],[6962.5024,2376.9454],[6965.6951,2366.817],[6973.0731,2359.1787],[6971.631,2349.276],[6971.6368,2339.2688],[6975.9399,2330.1345],[6977.3131,2320.1312],[6979.6268,2310.2668],[6977.5547,2300.3489],[6980.5895,2290.9174],[6982.5377,2281.2031],[6978.0456,2270.9228],[6968.6787,2264.7482],[6963.5663,2254.6991],[6965.1175,2243.5314],[6966.649,2232.0729],[6961.2577,2221.8466],[6969.8948,2214.0475],[6971.9576,2202.5945],[6962.8852,2196.8875],[6956.5724,2188.2257],[6956.5401,2177.5879],[6953.462,2167.4052],[6945.2512,2160.5375],[6940.5021,2150.9444],[6937.2859,2140.5433],[6940.0,2130.0],[6933.4533,2126.7317],[6926.5631,2124.2689],[6919.4099,2126.4383],[6912.002,2125.4399],[6907.6052,2131.5254],[6901.4049,2135.7588],[6893.6427,2134.6503],[6886.8994,2138.6513],[6880.8756,2135.3504],[6875.3928,2131.2128],[6870.2546,2126.1834],[6863.1539,2125.0531],[6855.9779,2123.0871],[6850.3592,2118.2095],[6843.0866,2118.8007],[6836.1045,2120.9198],[6829.2734,2123.1253],[6824.916,2128.8299],[6818.2767,2131.6054],[6811.2633,2129.9937],[6805.0896,2132.7875],[6798.7352,2135.1417],[6794.0831,2140.064],[6789.5583,2145.1037],[6782.7002,2144.357],[6775.841,2143.6206],[6768.9664,2145.8651],[6762.0447,2143.7704],[6755.8849,2146.9339],[6749.6857,2150.0194],[6745.1042,2155.3708],[6738.8982,2158.7042],[6731.8374,2159.2501],[6725.4277,2162.2615],[6718.5676,2163.8444],[6712.449,2167.3271],[6705.4663,2168.5965],[6698.6167,2170.4544],[6691.6137,2169.3393],[6684.6392,2168.0584],[6678.2237,2164.9183],[6671.7348,2161.9328],[6664.824,2158.9338],[6661.1204,2152.3736],[6653.7621,2152.8289],[6647.2598,2149.3545],[6640.0656,2151.4506],[6633.0886,2148.7172],[6628.8365,2154.9587],[6621.598,2157.1128],[6614.323,2155.987],[6607.4466,2158.6153],[6602.0331,2162.9307],[6597.547,2168.2036],[6594.2171,2174.33],[6589.1914,2179.1636],[6583.025,2181.8551],[6577.0379,2184.925],[6570.4238,2187.0454],[6565.6639,2192.1036],[6558.6329,2192.0957],[6551.602,2192.0542],[6544.604,2194.2794],[6540.0,2200.0],[6545.7126,2191.7913],[6550.8109,2183.1877],[6558.444,2176.3706],[6562.5033,2166.976],[6562.7975,2156.792],[6566.8921,2147.4627],[6569.478,2137.7903],[6572.9893,2128.414],[6573.0412,2117.7915],[6569.6936,2107.7101],[6575.2349,2098.2305],[6574.4047,2087.2816],[6564.3741,2082.3355],[6557.5246,2073.4947],[6558.844,2062.0541],[6552.8846,2052.1995],[6545.8111,2044.7248],[6536.5874,2040.1611],[6534.7937,2030.0374],[6529.7008,2021.106],[6524.0013,2013.1686],[6517.0578,2006.2929],[6510.1334,1999.37],[6501.9169,1994.0441],[6498.5106,1984.6179],[6499.134,1974.6144],[6499.2466,1964.7632],[6501.0764,1955.0828],[6496.4356,1946.3243],[6492.3742,1937.2824],[6491.8717,1927.3807],[6490.5931,1917.5489],[6493.1561,1908.0393],[6491.4799,1898.334],[6487.9897,1889.3665],[6483.9226,1880.6455],[6477.5424,1873.6764],[6472.8741,1865.4617],[6468.5557,1857.1146],[6463.5227,1849.1779],[6460.1493,1845.9782],[6451.8349,1846.7075],[6449.8332,1846.7872],[6447.833,1846.6757],[6445.8526,1846.3742],[6443.9098,1845.8853],[6442.0225,1845.2136],[6440.2078,1844.365],[6438.4822,1843.3475],[6436.8614,1842.1701],[6142.8998,1606.413],[6110.951,1581.035],[6105.4431,1584.3363],[6098.2702,1589.656],[6091.6533,1595.6533],[6085.656,1602.2702],[6080.3363,1609.4431],[6075.7452,1617.1029],[6071.927,1625.1758],[6068.9184,1633.5841],[6066.7485,1642.2468],[6065.4382,1651.0804],[6065.0,1660.0],[6065.4382,1668.9196],[6066.7485,1677.7532],[6068.9184,1686.4159],[6071.927,1694.8242],[6075.7452,1702.8971],[6080.3363,1710.5569],[6085.656,1717.7298],[6091.6533,1724.3467],[6092.5313,1725.1425],[6090.3921,1731.8036],[6084.4165,1736.0122],[6085.4554,1742.9418],[6086.5208,1749.8674],[6083.6895,1756.5258],[6084.4245,1763.7238],[6084.3166,1770.4089],[6086.7013,1776.6551],[6087.3392,1783.1909],[6088.2776,1789.6904],[6089.099,1796.2582],[6089.9499,1802.8222],[6093.4249,1808.5529],[6094.9518,1815.0787],[6092.3143,1821.6144],[6086.3215,1825.3236],[6080.4475,1828.8456],[6076.526,1834.4608],[6073.067,1840.5565],[6071.0516,1847.2692],[6074.6405,1853.7345],[6073.3266,1861.0115],[6071.7938,1867.9158],[6069.0151,1874.4195],[6071.8483,1880.8732],[6074.1378,1887.5391],[6069.9675,1892.8586],[6067.9042,1899.2953],[6064.3878,1904.9693],[6060.0,1910.0],[6052.4574,1906.9732],[6046.0975,1901.9131],[6037.9609,1899.9591],[6030.03,1902.6277],[6023.4273,1898.4772],[6016.0009,1896.0957],[6010.2114,1890.826],[6003.1051,1887.5412],[5997.5181,1893.684],[5989.9594,1897.1212],[5982.0813,1899.7147],[5973.8116,1899.0793],[5966.0083,1896.5405],[5958.0431,1898.5132],[5950.4877,1895.9142],[5942.4986,1895.8047],[5935.8756,1900.618],[5929.3479,1905.5596],[5921.2608,1907.664],[5912.9971,1906.4233],[5906.7539,1912.3212],[5904.764,1920.6759],[5896.7186,1922.868],[5889.7877,1927.5045],[5881.8113,1929.1197],[5873.6838,1929.5386],[5867.5256,1935.5734],[5858.9355,1936.318],[5852.4245,1931.1638],[5844.5769,1928.4482],[5836.1922,1930.0402],[5828.2827,1926.8343],[5821.1715,1931.3562],[5814.5992,1936.6308],[5806.2676,1939.0643],[5797.7815,1937.2417],[5790.6347,1933.3349],[5783.5509,1929.315],[5775.6609,1927.2689],[5767.6349,1925.8476],[5759.9824,1928.3133],[5755.4119,1934.9277],[5750.3602,1940.899],[5743.1747,1943.9884],[5736.3489,1947.5689],[5730.342,1952.3988],[5722.3558,1952.7812],[5715.8437,1957.4199],[5708.3513,1959.94],[5700.5014,1959.01],[5692.3981,1958.1985],[5685.4733,1962.4846],[5680.017,1968.2041],[5674.4867,1973.8521],[5666.8043,1975.8445],[5659.6016,1979.1777],[5652.817,1974.3716],[5647.4805,1967.9958],[5639.3139,1966.8064],[5631.0764,1966.305],[5623.204,1964.8621],[5615.2842,1966.0165],[5607.314,1966.7495],[5600.0,1970.0],[5589.1525,1972.1565],[5580.264,1978.7379],[5575.389,1988.6664],[5566.7359,1995.5561],[5563.8345,2006.1129],[5558.3935,2015.6133],[5549.0758,2021.3036],[5541.0984,2028.7574],[5538.7719,2040.0849],[5543.5648,2050.6088],[5543.5183,2062.2121],[5536.4545,2071.4176],[5532.9246,2081.7942],[5525.8768,2090.1884],[5520.1711,2099.4593],[5512.0642,2106.7244],[5509.4239,2117.3992],[5507.4756,2128.2216],[5502.7445,2138.7252],[5504.8676,2150.0479],[5506.6629,2161.4773],[5504.6005,2172.8616],[5512.0827,2181.6808],[5516.2938,2192.4525],[5506.9641,2199.2127],[5504.0622,2210.3627],[5496.8737,2218.5412],[5488.3331,2225.2955],[5480.2748,2232.8814],[5475.734,2242.9742],[5469.4267,2252.1171],[5467.4795,2263.0525],[5461.1764,2272.4088],[5455.7857,2282.3188],[5453.5496,2293.54],[5455.2776,2304.8505],[5451.1177,2315.9364],[5442.1373,2323.6535],[5430.1503,2323.9418],[5420.3612,2330.8661],[5410.8746,2336.7877],[5399.6921,2336.6731],[5392.6375,2344.7687],[5385.1868,2352.5013],[5379.8179,2362.3574],[5369.4123,2366.5637],[5359.2358,2369.4198],[5349.2162,2372.7852],[5338.9647,2375.8535],[5329.1644,2380.1504],[5325.0498,2390.6089],[5315.5467,2396.6088],[5312.6498,2407.1726],[5304.0654,2413.9766],[5294.3131,2418.6068],[5288.2962,2427.5703],[5288.3222,2438.4115],[5282.586,2447.6108],[5278.6988,2457.7212],[5270.0746,2464.275],[5268.4957,2474.9652],[5265.9728,2485.4728],[5259.4575,2494.3539],[5250.0,2500.0],[5257.7235,2506.4755],[5266.5043,2511.4234],[5274.563,2517.7895]]},{"id":"LAND_08","ring":[[-262.4646,1873.8875],[-255.3749,1880.6162],[-245.7423,1882.2757],[-241.1966,1890.9306],[-233.604,1897.089],[-224.7394,1900.7868],[-215.4075,1903.0607],[-210.5094,1910.9885],[-208.2129,1920.02],[-208.2671,1929.7906],[-202.1641,1937.4208],[-197.3486,1946.0834],[-188.8809,1951.2337],[-185.555,1960.3303],[-185.0,1970.0],[-178.1411,1975.0283],[-169.6365,1974.9824],[-161.7102,1976.5607],[-153.6838,1977.5063],[-151.0605,1985.7047],[-145.4599,1992.2414],[-138.0954,1996.3885],[-130.2948,1999.6423],[-122.7337,2003.1404],[-114.5134,2001.7861],[-107.567,2005.6835],[-100.8007,2009.8861],[-92.8968,2007.9685],[-84.9259,2009.5853],[-78.0475,2013.9039],[-70.0,2015.0],[-62.003,2013.5701],[-53.9856,2012.2598],[-48.0259,2006.4532],[-40.1708,2003.7088],[-31.577,2005.3208],[-23.5485,2001.8577],[-16.4308,1997.2846],[-11.0098,1990.7893],[-8.1367,1982.5407],[-3.4563,1975.166],[4.5407,1971.639],[11.4647,1966.3054],[20.1707,1965.346],[28.7927,1966.8878],[35.3915,1961.0504],[43.6196,1957.9011],[52.792,1957.7042],[61.7974,1959.4578],[70.8231,1962.3951],[76.9107,1969.6774],[85.1131,1965.1711],[94.3927,1966.386],[102.7037,1963.1704],[110.5577,1958.9599],[117.3169,1953.6818],[124.6031,1949.159],[131.7819,1943.5821],[140.8698,1943.7992],[146.1565,1937.1372],[152.294,1931.2498],[158.4291,1925.3788],[165.0,1920.0],[159.0896,1912.3931],[151.5158,1906.4402],[143.6549,1900.916],[134.8669,1897.0324],[127.6009,1889.9397],[123.2029,1880.7876],[120.9742,1870.7178],[123.796,1860.7978],[117.6159,1852.9079],[116.7961,1842.9192],[111.3054,1835.0312],[105.091,1827.6997],[108.242,1818.4022],[106.5896,1808.7254],[107.7781,1799.2686],[110.0,1790.0],[105.6741,1784.3626],[99.5068,1780.833],[92.8614,1778.7228],[86.0664,1777.1593],[79.3818,1775.8466],[72.5952,1775.2568],[65.7785,1775.9033],[58.9929,1774.9857],[53.9352,1769.7521],[47.0524,1767.3859],[41.3504,1762.8081],[38.601,1756.0323],[31.5768,1756.4388],[24.6647,1755.1244],[17.3669,1755.6883],[11.058,1751.9772],[4.0962,1753.5101],[-2.4413,1756.352],[-9.5299,1754.1393],[-16.6318,1756.3089],[-23.8102,1758.0097],[-30.8884,1755.9308],[-38.372,1755.3178],[-44.0226,1750.3729],[-51.22,1749.173],[-58.4991,1748.6655],[-65.2497,1745.4701],[-69.9943,1739.7021],[-75.5638,1734.114],[-76.4779,1726.2776],[-83.1876,1723.0282],[-90.0,1720.0],[-96.5682,1723.8584],[-103.9507,1725.7363],[-111.7206,1725.4259],[-118.7157,1728.8223],[-126.2935,1730.1956],[-132.7959,1734.322],[-140.5019,1733.8783],[-147.7493,1736.5344],[-151.8569,1743.6513],[-154.2541,1751.511],[-159.4357,1758.138],[-167.1157,1761.5706],[-173.8241,1766.2045],[-181.4688,1769.0393],[-189.6641,1767.5523],[-197.619,1770.0214],[-203.9759,1775.0009],[-207.7523,1782.1385],[-207.9642,1790.1379],[-210.7062,1797.6557],[-214.9954,1804.6811],[-222.0512,1808.9199],[-221.7289,1817.1324],[-225.1558,1824.6027],[-230.4293,1830.9394],[-233.4237,1838.6204],[-240.6362,1842.5798],[-248.6923,1844.2525],[-256.2618,1846.254],[-262.6589,1850.7684],[-269.3139,1854.7367],[-275.0,1860.0],[-267.7526,1866.0594],[-262.4646,1873.8875]]}],"legs":[{"id":"R01","start":"PORT_001","end":"PORT_003","points":[[3300,1550],[3111.0,1701.2554808668397],[2922,1720]],"calibration":18,"purpose":"瓷罐换灯油","distance":432.0,"class":"ocean","depth":9},{"id":"R02","start":"PORT_003","end":"PORT_004","points":[[2922,1720],[2670.0,1726.4860511252937],[2418,1930]],"calibration":24,"purpose":"紧缺的桅木","distance":576.0,"class":"ocean","depth":9},{"id":"R03","start":"PORT_004","end":"PORT_005","points":[[2418,1930],[2082.0,1887.185407699374],[1746,1620]],"calibration":32,"purpose":"赊购船钉","distance":768.0,"class":"ocean","depth":9},{"id":"R04","start":"PORT_005","end":"PORT_006","points":[[1746,1620],[1473.0,1399.6542918173504],[1200,1390]],"calibration":26,"purpose":"香料寄售","distance":624.0,"class":"ocean","depth":9},{"id":"R05","start":"PORT_006","end":"PORT_007","points":[[1200,1390],[843.0,1487.2974972276438],[486,1220]],"calibration":34,"purpose":"等风或交违约金","distance":816.0,"class":"ocean","depth":9},{"id":"R06","start":"PORT_007","end":"PORT_008","points":[[486,1220],[45.0,1574.0497218919859],[-396,1610]],"calibration":42,"purpose":"取舍淡水和贵货","distance":1008.0,"class":"ocean","depth":9},{"id":"R07","start":"PORT_008","end":"PORT_009","points":[[7164,1610],[6954.0,1632.154730074706],[6744,1800]],"calibration":20,"purpose":"运送失联者家书","distance":480.0,"class":"ocean","depth":9},{"id":"R08","start":"PORT_009","end":"PORT_010","points":[[6744,1800],[6450.0,1825.7878226191356],[6156,1590]],"calibration":28,"purpose":"有偿护航","distance":672.0,"class":"ocean","depth":9},{"id":"R09","start":"PORT_010","end":"PORT_011","points":[[6156,1590],[5778.0,1289.741563320225],[5400,1240]],"calibration":36,"purpose":"封锁与中立锚地","distance":864.0,"class":"ocean","depth":9},{"id":"R10","start":"PORT_011","end":"PORT_012","points":[[5400,1240],[5085.0,1494.4815334654622],[4770,1500]],"calibration":30,"purpose":"补帆或早卖鲜果","distance":720.0,"class":"ocean","depth":9},{"id":"R11","start":"PORT_012","end":"PORT_013","points":[[4770,1500],[4434.0,1570.15311901203],[4098,1830]],"calibration":32,"purpose":"旧识的担保","distance":768.0,"class":"ocean","depth":9},{"id":"R12","start":"PORT_013","end":"PORT_001","points":[[4098,1830],[3699.0,1869.3517764702879],[3300,1550]],"calibration":38,"purpose":"回港兑现约定","distance":912.0,"class":"ocean","depth":9},{"id":"B01","start":"PORT_001","end":"PORT_002","points":[[3300,1550],[3396,1550]],"calibration":4,"purpose":"零银跟船，靠岸领薪","distance":96.0,"class":"coastal","depth":3}],"zones":[{"id":"ZONE_01","ring":[[3140.0,1770.0],[3360.0,1770.0],[3360.0,1623.6401],[3327.4536,1597.5906],[3325.9268,1598.5057],[3321.0476,1600.8134],[3315.9657,1602.6317],[3310.73,1603.9432],[3305.3909,1604.7352],[3300.0,1605.0],[3294.6091,1604.7352],[3289.27,1603.9432],[3284.0343,1602.6317],[3278.9524,1600.8134],[3274.0732,1598.5057],[3272.5439,1597.5891],[3140.0,1703.6631],[3140.0,1770.0]],"holes":[]},{"id":"ZONE_02","ring":[[825.0,1500.0],[825.0,1700.0],[1045.0,1700.0],[1045.0,1500.0],[872.4523,1500.0],[848.259,1506.5937],[846.2871,1507.0255],[844.2817,1507.2564],[842.2633,1507.2839],[840.2524,1507.1079],[838.2694,1506.73],[836.3347,1506.1541],[834.4678,1505.3862],[832.6879,1504.434],[831.013,1503.3072],[826.5959,1500.0],[825.0,1500.0]],"holes":[]},{"id":"ZONE_03","ring":[[2200.0,1090.0],[2200.0,1290.0],[2420.0,1290.0],[2420.0,1090.0],[2200.0,1090.0]],"holes":[]},{"id":"ZONE_04","ring":[[4410.0,1680.0],[4410.0,1880.0],[4630.0,1880.0],[4630.0,1680.0],[4410.0,1680.0]],"holes":[]},{"id":"ZONE_05","ring":[[5980.0,1000.0],[5980.0,1200.0],[6200.0,1200.0],[6200.0,1000.0],[5980.0,1000.0]],"holes":[]},{"id":"ZONE_06","ring":[[7200.0,1810.0],[7200.0,2010.0],[7420.0,2010.0],[7420.0,2008.5962],[7417.2849,2007.4636],[7416.0165,2006.8446],[7408.652,2002.6975],[7407.762,2002.1438],[7406.9237,2001.5145],[7406.1436,2000.8145],[7405.4274,2000.0491],[7399.8268,1993.5124],[7399.0951,1992.5667],[7398.461,1991.5529],[7397.931,1990.4811],[7397.5103,1989.3618],[7397.241,1988.5201],[7396.8858,1988.4783],[7395.9463,1988.3297],[7389.2125,1986.9888],[7381.9237,1987.0281],[7380.6497,1986.9672],[7379.3894,1986.7715],[7378.1571,1986.443],[7376.9665,1985.9857],[7375.8312,1985.4046],[7374.764,1984.7062],[7367.9051,1979.6779],[7366.9933,1978.9383],[7366.1582,1978.1131],[7365.4077,1977.2103],[7364.7491,1976.2385],[7364.1885,1975.2069],[7363.7315,1974.1255],[7363.3823,1973.0046],[7363.1442,1971.855],[7363.0197,1970.6876],[7362.5662,1962.7869],[7361.2921,1959.302],[7356.4155,1956.3359],[7355.3906,1955.6375],[7354.4433,1954.8371],[7353.5836,1953.9431],[7352.8208,1952.9652],[7352.163,1951.9138],[7347.8364,1944.1306],[7342.3618,1937.2861],[7341.6788,1936.3415],[7341.0907,1935.3352],[7340.6029,1934.2766],[7340.2202,1933.1756],[7339.9461,1932.0427],[7339.7832,1930.8885],[7339.7331,1929.724],[7339.7788,1921.489],[7338.3143,1915.7298],[7336.9704,1913.5545],[7332.4197,1912.4457],[7331.5188,1912.1885],[7330.6407,1911.8619],[7321.7761,1908.1641],[7320.7419,1907.6735],[7319.7591,1907.0866],[7318.8367,1906.4087],[7311.2441,1900.2503],[7310.3393,1899.437],[7309.5215,1898.5363],[7308.7991,1897.5574],[7308.1796,1896.5104],[7306.3865,1893.0964],[7302.5878,1892.442],[7301.4392,1892.1855],[7300.3212,1891.8178],[7299.2446,1891.3424],[7298.2198,1890.7637],[7297.2566,1890.0875],[7296.3643,1889.3202],[7289.2746,1882.5915],[7288.3791,1881.6439],[7287.5916,1880.6047],[7283.2513,1874.1796],[7277.3029,1869.2062],[7276.423,1868.3926],[7275.6287,1867.4952],[7274.9278,1866.5232],[7274.3274,1865.486],[7273.8335,1864.3942],[7273.4509,1863.2585],[7273.1835,1862.0903],[7273.0339,1860.9013],[7273.0037,1859.7033],[7273.0931,1858.5082],[7273.3013,1857.328],[7273.6261,1856.1745],[7274.0644,1855.0591],[7274.6117,1853.993],[7275.2627,1852.9868],[7276.0107,1852.0506],[7276.8484,1851.1936],[7282.5345,1845.9303],[7283.4982,1845.1277],[7284.5403,1844.4299],[7290.7991,1840.6979],[7296.8192,1836.4495],[7297.7182,1835.8733],[7298.6648,1835.3793],[7299.6515,1834.9713],[7300.6706,1834.6527],[7308.2401,1832.6512],[7308.8682,1832.5031],[7315.1646,1831.1958],[7316.9795,1830.1994],[7318.3903,1826.5808],[7318.9222,1825.4068],[7319.5769,1824.2967],[7320.347,1823.2633],[7324.6014,1818.1511],[7326.1678,1814.7364],[7325.982,1810.0],[7200.0,1810.0]],"holes":[]}]}, rivers=[[[814, 742], [815, 734], [816, 727], [823, 719], [816, 712], [808, 704], [809, 697], [806, 688], [809, 679], [799, 671], [791, 665], [800, 655], [799, 647], [800, 641], [801, 631], [793, 624], [782, 615], [774, 615], [769, 615], [761, 616], [751, 609], [744, 601], [735, 601], [727, 593], [721, 593], [710, 600], [705, 606], [695, 616], [686, 622], [679, 633], [671, 639], [663, 638], [657, 649], [648, 647], [638, 648], [631, 656], [623, 657], [615, 657], [608, 648], [599, 655], [593, 665], [582, 670], [577, 680], [566, 687], [569, 697], [569, 703], [561, 711], [551, 719], [552, 728], [553, 735], [551, 744], [551, 751], [551, 761], [553, 766], [542, 774], [535, 783], [528, 792], [521, 801], [520, 809], [521, 815], [510, 822], [505, 831], [496, 840], [489, 846], [478, 857], [473, 862], [478, 871], [486, 881], [495, 887], [488, 897], [479, 905], [473, 913], [462, 918], [454, 919], [447, 918], [440, 927], [433, 927], [425, 927], [417, 929], [408, 919], [399, 918], [392, 912], [385, 902], [377, 897], [368, 888]], [[856, 728], [846, 719], [854, 711], [855, 703], [855, 695], [864, 689], [872, 688], [878, 688], [886, 696], [895, 697], [904, 705], [913, 697], [918, 686], [929, 678], [935, 673], [942, 664], [951, 665], [960, 662], [969, 672], [977, 662], [984, 657], [992, 649], [1001, 641], [1008, 632], [1014, 622], [1025, 616], [1033, 608], [1041, 599], [1048, 598], [1055, 590], [1065, 592], [1072, 583], [1081, 576], [1089, 566], [1095, 561], [1103, 552], [1113, 551], [1119, 543], [1110, 535], [1112, 526], [1118, 520], [1110, 510], [1111, 504], [1111, 496], [1112, 489], [1113, 479], [1120, 472], [1127, 463], [1134, 454], [1129, 447], [1120, 441], [1121, 433], [1120, 422], [1121, 416], [1121, 408], [1113, 399], [1103, 400], [1095, 390], [1088, 382], [1078, 384], [1073, 393], [1065, 385], [1055, 392], [1047, 400], [1039, 401], [1031, 398], [1023, 398], [1014, 399], [1006, 393], [998, 382], [991, 377], [992, 368], [984, 358], [990, 351], [983, 345], [976, 334], [966, 329]], [[1232, 543], [1238, 551], [1240, 559], [1239, 568], [1240, 574], [1249, 584], [1249, 592], [1248, 601], [1257, 607], [1256, 617], [1264, 625], [1273, 617], [1280, 617], [1289, 606], [1297, 609], [1302, 598], [1313, 599], [1321, 608], [1327, 616], [1337, 615], [1342, 614], [1350, 625], [1361, 633], [1366, 631], [1374, 630], [1384, 630], [1392, 641], [1401, 638], [1409, 641], [1416, 639], [1423, 647], [1432, 646], [1439, 648], [1446, 647], [1457, 655], [1464, 655], [1470, 656], [1480, 656], [1486, 657], [1495, 657], [1505, 656], [1513, 646], [1518, 656], [1529, 662], [1537, 664], [1544, 655], [1552, 646], [1559, 657], [1568, 665], [1575, 672], [1585, 678], [1593, 681], [1601, 680], [1608, 672], [1614, 673], [1624, 678], [1633, 672]], [[768, 758], [776, 767], [784, 775], [791, 776], [798, 784], [798, 791], [800, 800], [809, 808], [814, 817], [825, 824], [823, 832], [831, 838], [841, 847], [830, 857], [823, 856], [815, 865], [806, 871], [800, 880], [792, 888], [782, 896], [777, 894], [766, 905], [759, 913], [752, 920], [744, 928], [737, 936], [729, 934], [718, 935], [713, 934], [705, 936], [694, 943], [686, 953], [680, 959], [689, 967], [696, 975], [686, 982], [680, 991], [671, 998], [663, 991], [656, 991], [648, 982], [639, 983], [630, 991], [624, 992], [615, 982], [608, 983], [599, 984], [592, 990], [584, 1000], [585, 1009], [577, 1015], [568, 1014], [561, 1014], [553, 1025], [550, 1032], [542, 1038], [535, 1047], [536, 1057], [527, 1062], [527, 1073], [519, 1080], [520, 1087], [518, 1095], [521, 1105], [518, 1113], [526, 1120], [520, 1127], [512, 1134], [504, 1144], [495, 1145], [489, 1150], [479, 1158], [471, 1169], [472, 1175], [464, 1185], [457, 1192], [462, 1198], [470, 1206]], [[542, 599], [552, 593], [558, 582], [553, 575], [544, 568], [536, 561], [527, 550], [519, 544], [513, 536], [511, 528], [511, 518], [505, 511], [494, 505], [495, 494], [487, 489], [489, 481], [481, 470], [486, 462], [480, 455], [471, 449], [472, 439], [479, 432], [486, 423], [495, 417], [489, 407], [479, 400], [471, 393], [470, 384], [473, 376], [463, 367], [456, 358], [456, 352], [449, 345], [439, 342], [430, 336], [425, 327], [414, 320], [406, 327], [399, 327], [393, 320], [384, 311], [377, 319], [367, 329], [359, 328], [351, 320], [344, 312], [335, 303], [327, 295], [319, 287], [313, 279], [303, 270]], [[2831, 672], [2838, 679], [2849, 688], [2856, 697], [2864, 702], [2872, 711], [2881, 719], [2888, 719], [2895, 719], [2903, 711], [2913, 711], [2920, 702], [2929, 702], [2935, 705], [2945, 702], [2950, 705], [2958, 703], [2969, 702], [2977, 713], [2983, 719], [2991, 719], [3000, 720], [3007, 720], [3014, 720], [3024, 718], [3032, 721], [3039, 721], [3046, 721], [3057, 719], [3062, 719], [3073, 721], [3081, 720], [3088, 718], [3096, 721], [3105, 719], [3112, 719], [3119, 729], [3127, 736], [3136, 744], [3145, 743], [3152, 742], [3158, 743], [3166, 742], [3177, 752], [3182, 753], [3193, 759], [3200, 766], [3208, 777], [3206, 784], [3209, 790], [3216, 801], [3222, 807], [3223, 816], [3225, 824], [3233, 831], [3238, 841], [3240, 848], [3231, 855], [3223, 863], [3216, 873], [3206, 878], [3208, 888], [3208, 897], [3208, 905], [3198, 911], [3191, 918], [3183, 926], [3176, 937], [3169, 942], [3160, 952], [3153, 958], [3152, 967], [3150, 976], [3150, 984], [3153, 993], [3153, 999], [3152, 1009], [3152, 1015], [3152, 1024], [3150, 1030], [3151, 1038], [3150, 1049], [3151, 1055], [3150, 1065], [3145, 1072], [3143, 1081], [3144, 1088], [3143, 1095], [3143, 1105], [3144, 1110], [3145, 1120], [3145, 1127], [3145, 1137], [3142, 1142], [3145, 1153], [3142, 1161], [3145, 1168], [3137, 1177], [3129, 1176], [3121, 1183], [3119, 1191], [3113, 1199], [3103, 1207], [3096, 1216], [3087, 1222], [3081, 1232], [3072, 1238], [3071, 1248], [3063, 1254], [3054, 1257], [3048, 1256], [3038, 1263], [3033, 1273], [3033, 1280], [3033, 1288], [3023, 1296], [3016, 1305], [3006, 1311], [3000, 1312], [2993, 1321], [2983, 1327], [2984, 1337], [2993, 1344], [2985, 1352], [2990, 1360], [3000, 1366], [3007, 1376], [2999, 1383]], [[3072, 551], [3080, 559], [3088, 561], [3097, 558], [3102, 567], [3112, 568], [3120, 574], [3128, 574], [3137, 585], [3143, 591], [3150, 600], [3160, 593], [3161, 584], [3161, 576], [3166, 568], [3176, 566], [3184, 559], [3192, 552], [3198, 545], [3206, 553], [3215, 560], [3216, 569], [3222, 577], [3233, 575], [3239, 568], [3248, 559], [3254, 553], [3263, 542], [3273, 543], [3280, 535], [3288, 537], [3296, 544], [3303, 537], [3312, 535], [3321, 528], [3329, 534], [3337, 537], [3345, 537], [3353, 535], [3360, 534], [3367, 534], [3375, 536], [3382, 536], [3390, 535], [3399, 537], [3408, 537], [3414, 536], [3422, 536], [3432, 543], [3439, 551], [3438, 558], [3447, 568], [3455, 575], [3463, 576], [3470, 576], [3481, 574], [3489, 575], [3496, 574], [3503, 575], [3512, 575], [3520, 575], [3526, 582], [3537, 585], [3542, 582], [3552, 585], [3560, 575], [3567, 576], [3575, 569], [3585, 568], [3590, 575], [3599, 577], [3608, 577], [3616, 582], [3625, 592], [3632, 583], [3633, 574], [3638, 568], [3646, 576], [3656, 583], [3664, 585], [3673, 584], [3680, 593], [3689, 601], [3696, 599], [3703, 609], [3710, 617], [3720, 624], [3729, 632], [3734, 641], [3743, 649], [3750, 656], [3758, 665], [3766, 672], [3777, 678], [3783, 688], [3784, 697], [3783, 705], [3782, 710], [3774, 718], [3768, 726], [3761, 729], [3750, 735], [3744, 743], [3736, 750], [3735, 760], [3735, 767], [3735, 775], [3734, 785], [3734, 792], [3735, 799], [3736, 809], [3737, 817], [3742, 823], [3752, 830], [3753, 839], [3753, 849], [3751, 856], [3752, 864], [3744, 870], [3736, 879], [3726, 887], [3720, 897], [3712, 897], [3704, 896], [3697, 905], [3686, 913], [3681, 921], [3670, 929], [3662, 934], [3656, 943], [3649, 950], [3638, 952], [3633, 959], [3639, 967], [3647, 977], [3657, 985], [3662, 992], [3672, 998], [3678, 1007], [3680, 1017], [3681, 1025], [3679, 1030], [3680, 1039], [3688, 1048], [3688, 1054], [3695, 1062], [3705, 1072], [3705, 1078], [3702, 1086], [3694, 1095]], [[3032, 992], [3022, 991], [3014, 982], [3016, 974], [3016, 968], [3025, 959], [3030, 951], [3032, 945], [3038, 937], [3033, 928], [3032, 921], [3032, 911], [3023, 903], [3017, 910], [3008, 902], [3001, 905], [2990, 895], [2984, 894], [2977, 889], [2966, 880], [2958, 879], [2950, 871], [2943, 862], [2937, 864], [2928, 856], [2921, 846], [2911, 840], [2905, 847], [2896, 857], [2886, 854], [2881, 855], [2871, 849], [2865, 848], [2856, 855], [2847, 864], [2839, 870], [2833, 878], [2823, 889], [2814, 895], [2808, 904], [2798, 905], [2793, 903], [2785, 905], [2777, 902], [2768, 902], [2759, 902], [2750, 904], [2743, 902], [2735, 912], [2729, 903], [2721, 911], [2713, 921], [2705, 929], [2696, 928], [2688, 928], [2680, 927], [2671, 935], [2672, 943], [2671, 951], [2672, 959], [2672, 968], [2670, 976], [2670, 982], [2672, 991], [2673, 1001], [2681, 1007], [2670, 1017]], [[2799, 631], [2801, 622], [2800, 616], [2799, 606], [2792, 599], [2793, 591], [2784, 583], [2777, 583], [2766, 577], [2760, 567], [2758, 560], [2758, 552], [2769, 543], [2777, 534], [2783, 537], [2791, 535], [2800, 544], [2808, 535], [2815, 534], [2824, 528], [2830, 521], [2831, 513], [2840, 504], [2849, 496], [2856, 486], [2865, 478], [2870, 472], [2873, 465], [2870, 454], [2870, 448], [2873, 440], [2878, 431], [2887, 424], [2897, 414], [2902, 409], [2903, 400], [2913, 393], [2920, 382], [2927, 375], [2936, 366], [2943, 375], [2953, 375], [2959, 382], [2968, 382], [2976, 385], [2984, 382], [2993, 376], [2998, 376], [3006, 374], [3016, 369], [3014, 360], [3016, 351], [3016, 344], [3014, 336], [3016, 326], [3016, 318], [3017, 312], [3009, 305], [2999, 297], [2998, 287], [2992, 279], [3000, 271], [2991, 262], [2985, 255], [2976, 247], [2968, 238], [2969, 232], [2959, 222]], [[2984, 1072], [2977, 1065], [2967, 1065], [2960, 1072], [2950, 1070], [2945, 1080], [2935, 1081], [2927, 1089], [2920, 1096], [2911, 1104], [2905, 1112], [2897, 1112], [2887, 1111], [2880, 1112], [2873, 1112], [2862, 1113], [2854, 1112], [2846, 1103], [2839, 1104], [2831, 1113], [2823, 1110], [2814, 1112], [2807, 1118], [2801, 1127], [2798, 1137], [2798, 1145], [2799, 1150], [2790, 1161], [2792, 1168], [2798, 1174], [2808, 1184], [2817, 1193], [2823, 1190], [2831, 1200], [2840, 1208], [2848, 1215], [2854, 1223], [2857, 1230], [2857, 1241], [2856, 1248], [2855, 1254], [2848, 1263], [2841, 1273], [2849, 1280], [2855, 1289], [2862, 1294], [2871, 1297], [2880, 1304], [2889, 1305], [2894, 1304], [2905, 1305], [2911, 1304], [2921, 1303], [2926, 1305], [2934, 1313], [2944, 1321], [2951, 1329], [2960, 1337], [2967, 1344], [2974, 1353], [2985, 1359], [2990, 1369], [2984, 1375], [2976, 1383]], [[4598, 496], [4609, 502], [4616, 511], [4625, 511], [4633, 512], [4641, 521], [4649, 526], [4655, 535], [4663, 534], [4673, 537], [4680, 544], [4687, 550], [4688, 559], [4689, 569], [4696, 574], [4704, 582], [4711, 577], [4719, 577], [4727, 566], [4735, 569], [4742, 576], [4752, 584], [4760, 593], [4767, 601], [4768, 607], [4768, 615], [4766, 624], [4766, 631], [4768, 640], [4759, 646], [4753, 657], [4744, 663], [4736, 662], [4726, 670], [4718, 680], [4711, 679], [4705, 681], [4694, 681], [4689, 687], [4687, 697], [4680, 703], [4672, 704], [4665, 712], [4655, 720], [4649, 727], [4639, 736], [4631, 744], [4623, 750], [4614, 761], [4614, 767], [4616, 775]], [[5422, 568], [5415, 574], [5425, 584], [5432, 591], [5430, 600], [5431, 609], [5438, 616], [5433, 625], [5430, 632], [5423, 639], [5424, 648], [5425, 657], [5423, 663], [5423, 670], [5432, 678], [5440, 689], [5448, 696], [5447, 704], [5455, 712], [5465, 713], [5471, 702], [5479, 695], [5489, 695], [5497, 695], [5503, 689], [5513, 689], [5520, 688], [5529, 689], [5534, 697], [5545, 702], [5542, 711], [5553, 719], [5542, 729], [5536, 736], [5537, 745], [5534, 751], [5543, 758], [5551, 767], [5561, 775], [5569, 776], [5575, 776], [5584, 777], [5590, 784], [5600, 791], [5609, 792], [5617, 799], [5616, 809], [5615, 816], [5617, 822], [5622, 830], [5633, 841], [5638, 848], [5647, 854], [5640, 864]], [[4998, 624], [4991, 625], [4984, 614], [4977, 606], [4975, 600], [4975, 590], [4983, 585], [4993, 575], [4998, 575], [5008, 584], [5015, 577], [5024, 567], [5031, 569], [5038, 558], [5049, 560], [5054, 567], [5063, 560], [5072, 550], [5080, 544], [5086, 544], [5096, 545], [5102, 544], [5110, 543], [5120, 537], [5127, 535], [5135, 535], [5142, 526], [5151, 521], [5161, 511], [5169, 521], [5174, 528], [5183, 526], [5191, 518], [5198, 513], [5198, 505], [5200, 494], [5206, 488], [5217, 480], [5225, 472], [5231, 462], [5240, 454], [5239, 449], [5247, 438], [5256, 432], [5264, 425], [5273, 414], [5280, 408], [5281, 398]], [[5312, 751], [5319, 744], [5326, 742], [5337, 734], [5343, 729], [5353, 734], [5359, 745], [5359, 750], [5361, 760], [5350, 766], [5353, 774], [5351, 783], [5361, 793], [5359, 799], [5361, 807], [5361, 815], [5368, 825], [5359, 831], [5351, 838], [5344, 846], [5342, 854], [5345, 862], [5351, 870], [5352, 880], [5358, 886], [5368, 894], [5375, 905], [5384, 903], [5392, 910], [5401, 920], [5400, 927], [5399, 935], [5391, 944], [5385, 950], [5374, 960], [5367, 967], [5369, 974], [5369, 983], [5359, 992], [5361, 1001], [5353, 1006], [5343, 1017], [5337, 1016], [5327, 1023], [5321, 1023], [5311, 1022], [5302, 1025], [5295, 1030], [5286, 1022], [5281, 1022], [5273, 1025], [5263, 1033], [5256, 1031], [5247, 1031], [5239, 1030], [5231, 1030], [5224, 1031], [5215, 1040], [5206, 1040], [5199, 1041], [5190, 1030]], [[5246, 791], [5238, 782], [5239, 774], [5233, 769], [5232, 761], [5238, 752], [5246, 743], [5255, 735], [5257, 729], [5264, 720], [5265, 711], [5254, 702], [5248, 694], [5241, 696], [5231, 695], [5225, 694], [5215, 702], [5208, 712], [5199, 720], [5191, 727], [5182, 719], [5174, 719], [5168, 727], [5161, 735], [5150, 743], [5151, 750], [5150, 760], [5152, 768], [5150, 775], [5145, 782], [5135, 791], [5129, 800], [5128, 806], [5127, 815], [5119, 822], [5121, 832], [5110, 841], [5104, 849], [5097, 857], [5088, 865], [5080, 872], [5073, 881], [5065, 886], [5063, 896]], [[6937, 1008], [6944, 1001], [6944, 993], [6935, 982], [6929, 975], [6937, 969], [6943, 960], [6943, 951], [6936, 942], [6927, 943], [6920, 936], [6918, 927], [6921, 921], [6920, 911], [6926, 903], [6926, 895], [6928, 889], [6927, 879], [6929, 871], [6921, 862], [6918, 856], [6910, 847], [6903, 838], [6894, 832], [6888, 825], [6878, 822], [6871, 823], [6865, 832], [6855, 832], [6846, 841], [6839, 840], [6831, 849], [6825, 854], [6815, 856], [6809, 862], [6800, 870], [6792, 881], [6782, 887], [6776, 894], [6767, 902], [6758, 903], [6751, 912], [6743, 913], [6735, 910], [6729, 910], [6718, 913], [6711, 911], [6703, 921], [6697, 928], [6687, 927], [6680, 937], [6671, 943], [6665, 951], [6657, 961], [6646, 961], [6640, 961], [6630, 958], [6625, 960]], [[7105, 815], [7095, 817], [7087, 822], [7081, 830], [7070, 841], [7064, 840], [7054, 849], [7057, 856], [7054, 864], [7057, 871], [7063, 881], [7073, 886], [7070, 896], [7081, 904], [7086, 902], [7097, 897], [7105, 905], [7111, 913], [7120, 918], [7128, 926], [7127, 937], [7137, 942], [7143, 952], [7150, 961], [7143, 966], [7144, 977], [7136, 982], [7143, 992], [7145, 1000], [7142, 1006], [7150, 1016], [7150, 1022], [7151, 1032], [7142, 1039], [7143, 1048], [7153, 1054], [7151, 1062], [7143, 1073], [7143, 1078], [7144, 1088], [7142, 1097], [7142, 1102], [7145, 1112], [7142, 1120], [7143, 1126], [7142, 1134], [7143, 1144], [7145, 1150], [7144, 1161], [7151, 1169], [7142, 1177], [7134, 1184], [7129, 1193], [7127, 1200], [7119, 1208], [7118, 1215], [7113, 1225], [7103, 1232], [7096, 1241], [7089, 1249], [7080, 1257], [7073, 1264], [7063, 1263], [7054, 1262], [7046, 1263], [7039, 1265], [7030, 1271], [7024, 1281], [7014, 1287], [7007, 1297], [6999, 1302], [6993, 1310], [6982, 1302]], [[6942, 767], [6950, 775], [6961, 784], [6968, 784], [6977, 782], [6982, 790], [6991, 791], [7000, 799], [7007, 801], [7017, 806], [7025, 801], [7030, 792], [7041, 784], [7046, 774], [7039, 768], [7031, 760], [7039, 753], [7040, 745], [7038, 735], [7040, 729], [7048, 721], [7055, 712], [7047, 703], [7038, 696], [7032, 688], [7031, 680], [7030, 673], [7031, 665], [7033, 656], [7022, 649], [7022, 640], [7022, 633], [7023, 624], [7030, 615], [7040, 616], [7048, 607], [7056, 608], [7065, 598], [7070, 590], [7078, 585], [7087, 574], [7095, 569], [7105, 561], [7113, 553], [7118, 543], [7127, 536], [7135, 534], [7142, 535], [7153, 534], [7158, 536], [7168, 534], [7176, 536], [7183, 537], [7190, 534], [7201, 535], [7206, 543], [7215, 552], [7214, 560], [7224, 567], [7231, 575], [7240, 582], [7247, 584], [7257, 593], [7257, 598], [7257, 608], [7254, 617], [7257, 625], [7254, 632], [7262, 639], [7272, 640], [7280, 646], [7286, 655], [7297, 656], [7304, 656], [7313, 655], [7321, 656], [7328, 654], [7335, 654], [7343, 665], [7350, 671], [7361, 678], [7368, 689], [7376, 687], [7383, 695], [7390, 688]], [[6905, 656], [6896, 648], [6886, 654], [6878, 657], [6872, 649], [6862, 638], [6863, 630], [6856, 624], [6846, 617], [6855, 606], [6863, 601], [6864, 591], [6864, 584], [6863, 576], [6862, 566], [6865, 559], [6865, 553], [6865, 542], [6854, 535], [6849, 534], [6839, 527], [6832, 519], [6825, 512], [6815, 505], [6806, 496], [6800, 486], [6798, 481], [6799, 473], [6798, 464], [6799, 456], [6799, 448], [6798, 438], [6798, 432], [6800, 424], [6800, 415], [6799, 406], [6801, 399], [6799, 393], [6801, 383], [6809, 375], [6816, 369], [6814, 360], [6816, 352], [6806, 343], [6807, 335]], [[6863, 1145], [6856, 1134], [6847, 1137], [6841, 1143], [6832, 1152], [6825, 1159], [6825, 1166], [6825, 1174], [6816, 1185], [6809, 1190], [6799, 1193], [6791, 1191], [6785, 1190], [6775, 1183], [6766, 1176], [6760, 1177], [6750, 1182], [6753, 1193], [6743, 1201], [6736, 1209], [6729, 1207], [6718, 1206], [6713, 1216], [6702, 1206], [6695, 1199], [6686, 1199], [6678, 1206], [6673, 1215], [6662, 1217], [6657, 1208], [6648, 1214], [6639, 1209], [6633, 1207], [6624, 1207], [6617, 1207], [6608, 1208], [6600, 1209], [6590, 1200], [6582, 1193], [6574, 1183], [6569, 1176], [6560, 1168], [6550, 1159], [6544, 1158], [6534, 1161], [6529, 1168], [6520, 1168], [6510, 1159], [6512, 1152], [6503, 1145], [6494, 1136], [6487, 1128], [6479, 1120]], [[1112, 2336], [1118, 2343], [1126, 2345], [1137, 2353], [1145, 2350], [1152, 2344], [1161, 2342], [1167, 2337], [1177, 2326], [1183, 2329], [1193, 2329], [1200, 2337], [1206, 2327], [1217, 2321], [1223, 2318], [1231, 2327], [1241, 2334], [1248, 2335], [1257, 2337], [1264, 2334], [1270, 2342], [1281, 2352], [1289, 2359], [1296, 2360], [1304, 2369], [1312, 2376], [1318, 2384], [1328, 2382], [1337, 2393], [1329, 2399], [1321, 2408], [1329, 2415], [1326, 2425], [1326, 2430], [1327, 2440], [1335, 2446], [1343, 2446], [1350, 2455], [1360, 2457], [1367, 2454], [1377, 2456], [1385, 2456], [1391, 2455], [1400, 2456], [1407, 2465], [1414, 2465], [1422, 2462], [1430, 2463], [1439, 2462], [1446, 2454], [1446, 2448], [1447, 2440], [1446, 2431], [1454, 2422], [1465, 2415], [1472, 2406], [1470, 2398], [1478, 2392], [1489, 2383], [1497, 2374], [1504, 2366], [1503, 2361], [1513, 2351], [1518, 2359], [1527, 2360], [1534, 2358], [1543, 2360], [1552, 2361], [1559, 2368], [1567, 2375], [1568, 2384], [1577, 2393], [1582, 2401], [1592, 2407], [1598, 2416], [1608, 2423], [1615, 2433], [1622, 2439], [1631, 2447], [1639, 2456], [1648, 2464], [1654, 2471], [1663, 2478], [1672, 2489], [1681, 2494], [1688, 2497], [1696, 2495], [1703, 2496], [1711, 2502], [1721, 2510], [1726, 2520], [1735, 2529], [1745, 2537], [1753, 2543], [1759, 2553], [1767, 2560], [1774, 2569], [1785, 2574], [1792, 2584], [1800, 2593], [1801, 2601], [1801, 2607], [1806, 2614], [1808, 2624], [1816, 2632], [1822, 2638], [1832, 2649], [1831, 2655], [1830, 2662], [1838, 2672], [1849, 2681], [1848, 2687], [1849, 2697], [1854, 2704], [1863, 2713], [1873, 2718], [1880, 2729], [1886, 2727], [1897, 2726], [1902, 2734], [1903, 2744], [1910, 2750], [1921, 2760], [1928, 2766], [1935, 2775], [1934, 2785]], [[1103, 2343], [1094, 2336], [1087, 2328], [1081, 2319], [1081, 2312], [1079, 2302], [1087, 2294], [1081, 2289], [1080, 2278], [1072, 2273], [1064, 2264], [1064, 2257], [1063, 2247], [1055, 2241], [1055, 2233], [1054, 2222], [1048, 2215], [1038, 2207], [1033, 2201], [1030, 2191], [1032, 2182], [1032, 2177], [1033, 2167], [1033, 2158], [1040, 2150], [1049, 2151], [1056, 2145], [1062, 2134], [1071, 2136], [1079, 2144], [1088, 2134], [1096, 2134], [1102, 2134], [1113, 2126], [1120, 2129], [1126, 2121], [1136, 2112], [1143, 2103], [1152, 2094], [1159, 2095], [1168, 2097], [1175, 2104], [1183, 2113], [1191, 2121], [1192, 2126], [1198, 2135], [1209, 2129], [1216, 2128], [1222, 2119], [1231, 2112], [1240, 2119], [1247, 2121], [1257, 2127], [1265, 2129], [1272, 2129], [1280, 2129], [1289, 2126], [1294, 2129], [1302, 2126], [1313, 2128], [1319, 2120], [1318, 2112], [1329, 2102], [1334, 2095], [1344, 2087], [1344, 2079], [1343, 2072], [1351, 2065], [1358, 2057], [1359, 2046], [1353, 2040], [1345, 2032], [1343, 2025], [1351, 2014], [1343, 2009], [1335, 2000], [1329, 1992], [1319, 1985], [1318, 1976]], [[774, 2208], [768, 2208], [760, 2209], [750, 2216], [753, 2223], [752, 2231], [743, 2238], [752, 2249], [758, 2257], [767, 2263], [761, 2271], [753, 2280], [744, 2289], [736, 2289], [729, 2296], [728, 2304], [727, 2310], [726, 2318], [726, 2326], [729, 2337], [720, 2342], [711, 2350], [704, 2352], [695, 2352], [688, 2358], [680, 2369], [671, 2375], [679, 2384], [673, 2391], [673, 2401], [662, 2406], [656, 2415], [646, 2424], [638, 2433], [640, 2441], [641, 2447], [639, 2457], [638, 2463], [639, 2473], [641, 2481], [639, 2486], [639, 2494], [631, 2504], [622, 2510], [614, 2521], [608, 2526], [598, 2537], [590, 2537], [584, 2536], [576, 2536], [566, 2537], [561, 2537], [552, 2536], [544, 2535], [535, 2537], [528, 2535], [521, 2526], [511, 2521], [504, 2521], [496, 2520], [487, 2513], [478, 2504], [471, 2497], [463, 2494], [457, 2497], [449, 2496], [440, 2503], [430, 2495], [423, 2497], [415, 2504], [408, 2513], [408, 2519], [401, 2527], [390, 2536], [382, 2543], [374, 2545], [369, 2544], [359, 2544], [353, 2542], [344, 2542], [336, 2545], [326, 2552], [320, 2550], [312, 2561], [303, 2559], [294, 2568], [288, 2575], [281, 2584], [273, 2593]], [[2151, 2327], [2161, 2337], [2158, 2345], [2151, 2352], [2152, 2361], [2159, 2368], [2153, 2375], [2145, 2384], [2145, 2392], [2150, 2400], [2158, 2406], [2169, 2416], [2169, 2425], [2169, 2431], [2166, 2438], [2167, 2449], [2166, 2455], [2169, 2462], [2166, 2470], [2167, 2480], [2169, 2488], [2168, 2496], [2169, 2504], [2167, 2512], [2168, 2518], [2167, 2529], [2169, 2537], [2168, 2544], [2169, 2550], [2166, 2559], [2167, 2568], [2167, 2575], [2169, 2584], [2166, 2593], [2167, 2600], [2169, 2609], [2166, 2614], [2168, 2625], [2167, 2631], [2167, 2641], [2166, 2646], [2166, 2655], [2166, 2663], [2166, 2670], [2169, 2678], [2166, 2687], [2166, 2697], [2167, 2702], [2169, 2713], [2169, 2719], [2168, 2727], [2160, 2735], [2159, 2744], [2151, 2751], [2153, 2758], [2159, 2768], [2160, 2777], [2167, 2782], [2177, 2791], [2184, 2791], [2193, 2792], [2200, 2798], [2199, 2809], [2199, 2817], [2191, 2823], [2185, 2831], [2185, 2840], [2182, 2848], [2176, 2856], [2175, 2865], [2167, 2870]], [[2417, 2590], [2409, 2585], [2398, 2575], [2390, 2568], [2399, 2558], [2399, 2550], [2393, 2542], [2390, 2534], [2392, 2527], [2390, 2519], [2399, 2512], [2406, 2513], [2415, 2503], [2414, 2495], [2409, 2486], [2401, 2478], [2391, 2473], [2400, 2462], [2409, 2457], [2417, 2446], [2415, 2438], [2417, 2433], [2416, 2422], [2414, 2414], [2415, 2407], [2416, 2398], [2422, 2393], [2433, 2384], [2440, 2376], [2449, 2366], [2446, 2361], [2449, 2350], [2449, 2344], [2440, 2334], [2447, 2328], [2455, 2318], [2457, 2310], [2454, 2305], [2449, 2296], [2441, 2286], [2430, 2278], [2423, 2271], [2416, 2262], [2406, 2255], [2406, 2248], [2407, 2240], [2401, 2232], [2391, 2225], [2392, 2217], [2383, 2209], [2374, 2199], [2368, 2192], [2358, 2193], [2350, 2185], [2343, 2177], [2334, 2169], [2336, 2158], [2326, 2150], [2321, 2142], [2318, 2137]], [[4112, 2447], [4120, 2441], [4127, 2438], [4134, 2439], [4145, 2448], [4151, 2447], [4160, 2455], [4166, 2464], [4177, 2470], [4182, 2480], [4183, 2488], [4182, 2495], [4192, 2505], [4199, 2510], [4198, 2521], [4200, 2528], [4200, 2536], [4198, 2544], [4199, 2551], [4200, 2558], [4198, 2568], [4198, 2577], [4209, 2583], [4217, 2582], [4222, 2593], [4232, 2591], [4238, 2599], [4249, 2609], [4256, 2617], [4263, 2625], [4271, 2614], [4280, 2609], [4287, 2601], [4294, 2590], [4302, 2582], [4311, 2576], [4318, 2567], [4328, 2568], [4334, 2566], [4343, 2566], [4353, 2567], [4360, 2569], [4367, 2569], [4376, 2560], [4383, 2559], [4392, 2553], [4401, 2543], [4407, 2535], [4414, 2527], [4422, 2528], [4433, 2518], [4432, 2513], [4431, 2504], [4431, 2495], [4431, 2489], [4441, 2481], [4441, 2470], [4438, 2465], [4433, 2457], [4425, 2447], [4416, 2439], [4406, 2432]], [[3257, 2649], [3247, 2657], [3255, 2665], [3256, 2670], [3264, 2678], [3273, 2680], [3281, 2679], [3289, 2686], [3297, 2688], [3304, 2689], [3311, 2689], [3318, 2688], [3329, 2688], [3337, 2680], [3345, 2681], [3350, 2681], [3361, 2679], [3368, 2671], [3376, 2664], [3385, 2664], [3390, 2657], [3401, 2648], [3408, 2640], [3416, 2630], [3422, 2622], [3424, 2615], [3431, 2606], [3440, 2601], [3449, 2593], [3454, 2585], [3463, 2577], [3473, 2566], [3471, 2561], [3471, 2553], [3473, 2545], [3464, 2536], [3456, 2527], [3447, 2519], [3441, 2511], [3431, 2502], [3425, 2505], [3415, 2494], [3406, 2494], [3401, 2494], [3392, 2495], [3382, 2489], [3374, 2479], [3369, 2470], [3358, 2464], [3353, 2455], [3345, 2446], [3353, 2441], [3343, 2432], [3343, 2425], [3335, 2415], [3328, 2424], [3320, 2417], [3312, 2416], [3303, 2407], [3295, 2401], [3287, 2390], [3286, 2383], [3286, 2374], [3286, 2367], [3281, 2360], [3281, 2353]], [[3985, 2680], [3991, 2671], [3993, 2664], [3991, 2657], [3993, 2648], [3998, 2641], [4007, 2632], [4015, 2625], [4014, 2614], [4017, 2609], [4014, 2599], [4016, 2592], [4008, 2583], [3999, 2585], [3990, 2583], [3982, 2583], [3976, 2582], [3966, 2575], [3959, 2567], [3952, 2561], [3943, 2551], [3934, 2543], [3928, 2542], [3919, 2534], [3913, 2527], [3913, 2519], [3903, 2510], [3896, 2504], [3886, 2502], [3878, 2512], [3872, 2510], [3863, 2510], [3856, 2504], [3849, 2502], [3838, 2502], [3830, 2495], [3823, 2489], [3816, 2480], [3806, 2471], [3801, 2473], [3791, 2464], [3785, 2455], [3776, 2447], [3766, 2440]], [[4185, 2256], [4175, 2249], [4169, 2239], [4159, 2246], [4150, 2254], [4143, 2255], [4136, 2264], [4127, 2271], [4119, 2278], [4111, 2288], [4105, 2296], [4103, 2305], [4105, 2313], [4096, 2320], [4088, 2318], [4081, 2311], [4070, 2313], [4065, 2313], [4055, 2312], [4049, 2310], [4041, 2311], [4030, 2311], [4025, 2313], [4016, 2310], [4008, 2312], [3999, 2311], [3992, 2310], [3982, 2311], [3974, 2310], [3969, 2310], [3958, 2311], [3952, 2313], [3943, 2313], [3937, 2312], [3928, 2311], [3918, 2312], [3911, 2312], [3902, 2310], [3896, 2302], [3887, 2295], [3880, 2297], [3872, 2288], [3863, 2278], [3854, 2273], [3848, 2264], [3841, 2255], [3831, 2249], [3824, 2241]], [[3657, 2679], [3648, 2671], [3641, 2664], [3632, 2664], [3623, 2654], [3616, 2664], [3609, 2663], [3598, 2663], [3592, 2672], [3584, 2672], [3574, 2662], [3566, 2672], [3568, 2679], [3558, 2687], [3567, 2695], [3566, 2704], [3558, 2713], [3552, 2719], [3544, 2727], [3537, 2728], [3526, 2735], [3520, 2735], [3510, 2745], [3505, 2753], [3502, 2761], [3504, 2766], [3495, 2777], [3494, 2782], [3488, 2793], [3488, 2799], [3479, 2809], [3471, 2816], [3472, 2825], [3478, 2833], [3478, 2839], [3486, 2846], [3489, 2856], [3486, 2863], [3486, 2872], [3486, 2880], [3497, 2887], [3505, 2896], [3511, 2904], [3519, 2911], [3528, 2919], [3536, 2926], [3544, 2928], [3552, 2934], [3559, 2936], [3569, 2936], [3574, 2927], [3584, 2918], [3590, 2910], [3598, 2910], [3609, 2910], [3615, 2912], [3624, 2911], [3631, 2912], [3639, 2904], [3649, 2903], [3655, 2911], [3663, 2921], [3673, 2926], [3681, 2936], [3670, 2945], [3672, 2953], [3665, 2959], [3663, 2969], [3665, 2976], [3670, 2982], [3671, 2990]], [[5942, 2297], [5953, 2303], [5943, 2313], [5937, 2320], [5937, 2327], [5936, 2335], [5934, 2344], [5935, 2350], [5942, 2358], [5934, 2368], [5935, 2377], [5926, 2383], [5918, 2383], [5910, 2391], [5911, 2401], [5905, 2407], [5896, 2408], [5887, 2416], [5881, 2425], [5873, 2424], [5864, 2424], [5856, 2431], [5846, 2440], [5841, 2446], [5839, 2455], [5838, 2464], [5841, 2472], [5840, 2478], [5839, 2488], [5840, 2497], [5846, 2503], [5857, 2510], [5864, 2521], [5873, 2528], [5880, 2536], [5887, 2544], [5894, 2551], [5896, 2558], [5894, 2568], [5896, 2577], [5897, 2585], [5894, 2591], [5895, 2600], [5897, 2609], [5895, 2614], [5895, 2624], [5897, 2631], [5897, 2640], [5886, 2649], [5879, 2655], [5872, 2664], [5864, 2672], [5854, 2681], [5849, 2686], [5839, 2696], [5838, 2705], [5838, 2712], [5841, 2720], [5839, 2728], [5831, 2736], [5825, 2743], [5817, 2751], [5809, 2759], [5799, 2761], [5792, 2759], [5783, 2768], [5774, 2769], [5769, 2768], [5759, 2775], [5753, 2785], [5744, 2791], [5752, 2798], [5760, 2807], [5769, 2814], [5777, 2823], [5783, 2830], [5792, 2839], [5801, 2846], [5808, 2854], [5814, 2863], [5824, 2873], [5833, 2878], [5838, 2886], [5846, 2897], [5855, 2902], [5855, 2911], [5855, 2919], [5857, 2928], [5855, 2937], [5855, 2943], [5855, 2950], [5857, 2959], [5854, 2967], [5856, 2974], [5854, 2985], [5855, 2991], [5857, 3000], [5857, 3009], [5848, 3014], [5847, 3023], [5847, 3030], [5849, 3040], [5848, 3047], [5857, 3055]], [[6729, 2766], [6736, 2777], [6742, 2774], [6752, 2776], [6759, 2769], [6769, 2759], [6758, 2750], [6759, 2745], [6753, 2735], [6745, 2727], [6736, 2718], [6734, 2712], [6736, 2702], [6735, 2696], [6736, 2688], [6735, 2678], [6734, 2670], [6728, 2665], [6726, 2656], [6729, 2647], [6736, 2639], [6737, 2632], [6728, 2624], [6729, 2616], [6726, 2606], [6734, 2601], [6742, 2592], [6743, 2582], [6737, 2576], [6729, 2569], [6726, 2558], [6734, 2552], [6727, 2544], [6720, 2537], [6721, 2527], [6721, 2519], [6712, 2513], [6703, 2503], [6696, 2494], [6686, 2497], [6678, 2495], [6671, 2488], [6663, 2479], [6656, 2470], [6649, 2465], [6647, 2455], [6648, 2447], [6649, 2439], [6648, 2433], [6646, 2424], [6638, 2416], [6632, 2408], [6623, 2398], [6625, 2390], [6623, 2382], [6623, 2374], [6622, 2368], [6625, 2358], [6622, 2353], [6623, 2343], [6624, 2335], [6623, 2328], [6623, 2321], [6624, 2313], [6622, 2304], [6624, 2296], [6623, 2288], [6625, 2278], [6623, 2273], [6624, 2265], [6622, 2254], [6622, 2249], [6625, 2238], [6632, 2230], [6630, 2225], [6622, 2217], [6615, 2206], [6606, 2208], [6599, 2201], [6591, 2190], [6582, 2183], [6582, 2177]], [[5960, 2248], [5967, 2255], [5976, 2264], [5983, 2271], [5992, 2270], [5999, 2280], [6008, 2287], [6014, 2286], [6023, 2280], [6033, 2273], [6040, 2272], [6046, 2271], [6057, 2273], [6062, 2270], [6072, 2272], [6081, 2273], [6086, 2270], [6097, 2272], [6105, 2278], [6111, 2287], [6119, 2294], [6127, 2303], [6137, 2313], [6142, 2320], [6150, 2326], [6158, 2337], [6168, 2342], [6177, 2353], [6185, 2345], [6190, 2343], [6199, 2342], [6208, 2343], [6215, 2342], [6224, 2335], [6233, 2328], [6239, 2328], [6248, 2326], [6257, 2320], [6263, 2311], [6273, 2303], [6279, 2303], [6289, 2302], [6297, 2305], [6302, 2294], [6312, 2289], [6319, 2280], [6327, 2270], [6336, 2262], [6343, 2255], [6350, 2248], [6359, 2247], [6367, 2249], [6374, 2249], [6382, 2249], [6391, 2248], [6400, 2246], [6406, 2248], [6416, 2246], [6423, 2249], [6430, 2249], [6441, 2246], [6449, 2239], [6455, 2232], [6463, 2222], [6470, 2214], [6479, 2217], [6486, 2209], [6495, 2207], [6503, 2208], [6510, 2200], [6518, 2191], [6528, 2199], [6536, 2191], [6544, 2192], [6552, 2184]], [[6366, 2462], [6359, 2472], [6350, 2473], [6343, 2472], [6336, 2478], [6327, 2488], [6318, 2496], [6319, 2503], [6326, 2512], [6328, 2518], [6337, 2527], [6337, 2536], [6335, 2544], [6335, 2551], [6337, 2561], [6335, 2569], [6337, 2577], [6335, 2583], [6344, 2592], [6350, 2590], [6358, 2599], [6368, 2608], [6374, 2609], [6384, 2608], [6392, 2615], [6390, 2624], [6383, 2632], [6384, 2640], [6384, 2649], [6392, 2655], [6399, 2664], [6401, 2671], [6400, 2678], [6401, 2689], [6399, 2695], [6400, 2703], [6406, 2711], [6408, 2719], [6399, 2729], [6392, 2737], [6392, 2742], [6398, 2750], [6407, 2752], [6414, 2759], [6423, 2759], [6431, 2767], [6438, 2775], [6430, 2784], [6439, 2792], [6446, 2798], [6446, 2808], [6446, 2815], [6447, 2825], [6446, 2831], [6440, 2841], [6441, 2849], [6446, 2854], [6457, 2862], [6462, 2872], [6470, 2879], [6481, 2881], [6488, 2881], [6497, 2872], [6503, 2879], [6512, 2889], [6512, 2896], [6512, 2902], [6511, 2913], [6512, 2921], [6502, 2928], [6494, 2934], [6488, 2944], [6479, 2952], [6480, 2960], [6471, 2966], [6470, 2974], [6463, 2982], [6456, 2993], [6449, 2998], [6440, 3009], [6431, 3016], [6422, 3023]], [[5878, 2273], [5886, 2278], [5878, 2287], [5871, 2289], [5862, 2289], [5857, 2281], [5849, 2278], [5841, 2273], [5838, 2264], [5848, 2257], [5849, 2249], [5854, 2239], [5854, 2233], [5856, 2222], [5855, 2215], [5855, 2209], [5855, 2198], [5846, 2191], [5839, 2190], [5833, 2190], [5822, 2182], [5815, 2185], [5806, 2177], [5800, 2166], [5792, 2159], [5793, 2153], [5799, 2143], [5792, 2137], [5792, 2126], [5792, 2118], [5793, 2112], [5793, 2105], [5784, 2095], [5776, 2087], [5768, 2087], [5759, 2087], [5751, 2079], [5745, 2072], [5734, 2073], [5726, 2073], [5719, 2073], [5713, 2072], [5704, 2071], [5697, 2062], [5689, 2054], [5688, 2047], [5686, 2041], [5680, 2031], [5673, 2024], [5673, 2016], [5672, 2009], [5664, 1999], [5665, 1990], [5663, 1984], [5657, 1974]], [[-41, 1897], [-31, 1887], [-30, 1879], [-25, 1872], [-15, 1873], [-8, 1865], [-1, 1862], [6, 1856], [7, 1847], [8, 1838], [15, 1832], [9, 1823], [6, 1814], [6, 1809], [0, 1798], [8, 1790], [9, 1782], [7, 1776], [0, 1769], [-1, 1761], [-1, 1751]]], files={"atlas": "assets/atlas.webp", "climate": "assets/climate.webp", "coast": "assets/coast.webp", "patch": "assets/patch.webp", "boat": "assets/boat.webp", "page0": "assets/page0.webp", "page1": "assets/page1.webp", "page2": "assets/page2.webp", "page3": "assets/page3.webp", "page4": "assets/page4.webp", "page5": "assets/page5.webp"}, $=s=>document.getElementById(s), cv=$('map'),ctx=cv.getContext('2d'),W=data.width,H=data.height,im={},pi=Math.PI,tau=pi*2,mod=(x,n=W)=>((x%n)+n)%n,clip=(x,a,b)=>Math.min(b,Math.max(a,x)),delta=(x,c)=>mod(x-c+W/2)-W/2;
// 近景细节跟随世界坐标，生成一次后缓存。只影响显示。
const detailTiles=new Map(), tileWidth=60;
let grain;
function dice(seed){
 let state=seed>>>0;
 return ()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296}
}
function makeGrain(){
 const t=document.createElement('canvas');t.width=t.height=384;
 const p=t.getContext('2d'),d=p.createImageData(384,384),rng=dice(512);
 for(let i=0;i<d.data.length;i+=4){
  const bright=rng()>.46;
  d.data.set(bright?[255,246,209,Math.floor(rng()*31)]:[57,42,26,Math.floor(rng()*23)],i)
 }
 p.putImageData(d,0,0);return t
}
function detailTile(tx,ty){
 const key=tx+':'+ty;
 if(detailTiles.has(key)){let tile=detailTiles.get(key);tile.drawId=drawId;return tile}
 const t=document.createElement('canvas');t.width=t.height=384;
 const p=t.getContext('2d'),rng=dice(Math.imul(tx,73856093)^Math.imul(ty,19349663));
 const sample=document.createElement('canvas');sample.width=sample.height=16;
 const sc=sample.getContext('2d',{willReadFrequently:true});
 const x=tx*tileWidth,y=ty*tileWidth;
 const patch=x>=2950&&x+tileWidth<=3750&&y>=1150&&y+tileWidth<=1850;
 if(patch)sc.drawImage(im.patch,(x-2950)*2,(y-1150)*2,120,120,0,0,16,16);
 else sc.drawImage(im.atlas,x/2,y/2,30,30,0,0,16,16);
 const rgb=sc.getImageData(0,0,16,16).data;
 p.drawImage(grain ||= makeGrain(),0,0);
 p.lineCap='round';
 for(let k=0;k<280;k++){
  const u=rng()*384,v=rng()*384,i=(Math.floor(v/24)*16+Math.floor(u/24))*4;
  const r=rgb[i],g=rgb[i+1],b=rgb[i+2];
  if(b>r+14&&g>r+8){
   if(k%3)continue;
   let len=3+rng()*14;
   p.strokeStyle='rgba(244,255,242,'+(.08+.23*rng())+')';p.lineWidth=.6+rng();
   p.beginPath();p.moveTo(u,v);p.quadraticCurveTo(u+len*.4,v-1-rng()*2,u+len,v-1);p.stroke();
   continue
  }
  if(r>220&&g>216)continue;
  if(g>b+23&&g>r-14&&k%6===0){
   for(let j=0;j<5;j++){
    const dx=(j-2)*1.45,ht=2+5*rng();
    p.strokeStyle=j%2?'#43442383':'#fbecaa88';p.lineWidth=.8+rng()*.65;
    p.beginPath();p.moveTo(u+dx*.32,v);p.quadraticCurveTo(u+dx*.4,v-ht*.65,u+dx+1,v-ht);p.stroke()
   }
  }else{
   let a=.3+1.7*rng();p.fillStyle='#483f2840';p.beginPath();p.ellipse(u,v,a*1.6,a,.2,0,tau);p.fill();
   p.fillStyle='#fff6c875';p.fillRect(u-a,v-a,1.8*a,.8)
  }
 }
 if(detailTiles.size>=128){
  // Don't cycle through and evict every visible tile on a wide screen.
  let victim=null;
  for(const [id,tile] of detailTiles)if(tile.drawId<drawId-1){victim=id;break}
  if(victim===null&&detailTiles.size>=160)return t;
  if(victim!==null)detailTiles.delete(victim)
 }
 t.drawId=drawId;
 detailTiles.set(key,t);return t
}
// Limit CPU work to conservative bounds of the existing fog clip, in world units.
function visibleRegion(x,y,s){
 let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
 const hw=w/(2*s)+3,hh=h/(2*s)+3;
 function add(a,b,d,e,r){
  let X=x+delta(a,x),U=X+delta(d,a),l=Math.min(X,U)-r,h=Math.max(X,U)+r,
   t=Math.min(b,e)-r,k=Math.max(b,e)+r;
  if(l>x+hw||h<x-hw||t>y+hh||k<y-hh)return;
  left=Math.min(left,l);right=Math.max(right,h);top=Math.min(top,t);bottom=Math.max(bottom,k)
 }
 for(const [a,b,d,e,r] of cover){
  add(a,b,d,e,r+5);
  if(Math.abs(d-a)>W/2)add(d,e,d,e,r+5);
  if(Math.abs(delta(a,x)-delta(d,x))>W/2 && Math.abs(d-a)<=W/2)add(d,e,a,b,r+5)
 }
 for(const id of [data.home,'PORT_002'])if(isKnown(id)||journey.some(j=>j.to===id)||helm?.rig?.visits?.includes(id)){
  const p=data.ports[id];add(p.x,p.y-50,p.x,p.y-50,60)
 }
 if(!peek&&playing)add(x,y,x,y,Math.max(view.liveVision.radius,cover.at(-1)?.[4]||0)+5);
 if(w/s>W*.8||s<1.6)return null;
 return {left,right,top,bottom}
}
let visibleBox=null;
function ground(c,s,x0){
 if(s<=1.6)return;
 const x1=Math.max(0,Math.floor((x0-w/(2*s))/60)),x2=Math.min(W/60,Math.ceil((x0+w/(2*s))/60)),
 y1=Math.max(0,Math.floor((cy-h/(2*s))/60)),y2=Math.min(Math.ceil(H/60),Math.ceil((cy+h/(2*s))/60));
 c.save();c.globalAlpha=clip((s-1.6)*.4,0,.92);
 const v=visibleBox,offset=cx-x0;
 for(let i=x1;i<x2;i++)for(let j=y1;j<y2;j++){
  if(v&&(i*60+offset>v.right||(i+1)*60+offset<v.left||j*60>v.bottom||(j+1)*60<v.top))continue;
  c.drawImage(detailTile(i,j),i*60,j*60,60,60)
 }
 c.restore()
}
// A detached camera never observes terrain and never advances the simulation.
let peek=null,earthView=false;
function startPeek(){SeaLife.hide();
 if(!playing||peek||$('ashore').open||$('watch').open)return;
 peek={ratio:scale};
 follow=false;cx=view.selfShip.x;cy=view.selfShip.y;
 document.body.classList.add('looking');$('toast').hidden=true;
 const sel=$('findPlace');sel.replaceChildren(new Option('已知地点',''));
 for(const [id,p] of Object.entries(view.knownPlaces)){
   if(Number.isFinite(p.x)&&Number.isFinite(p.y))sel.add(new Option(p.name,id))
 }
 textIf('returnDeck','实景');
 size();z=clip(6,1,limitZoom());clamp();schedule()
}
function hidePeek(){
 peek=null;follow=true;fingers.clear();drag=0;
 document.body.classList.remove('looking')
}
function endPeek(){
 if(!peek)return;
 const {ratio}=peek;
 earthView=false;globe=false;document.body.classList.remove('earth');
 document.querySelector('#bridge .desk').appendChild($('coordBox'));
 hidePeek();size();z=clip(ratio/unit(),1,limitZoom());clamp();syncPanel();schedule()
}
// 1E.19 地图整页：实景/地图两页切换；开图不暂停，船位红旗随航行实时更新
function setMapView(kind){
 if(!playing)return;
 if(!peek)startPeek();
 $('far').appendChild($('coordBox'));
 earthView=kind==='earth';globe=kind==='ball';mode='atlas';
 document.body.classList.toggle('earth',earthView);
 if(globe){cx=view.selfShip.x;cy=view.selfShip.y;ballZoom=1}
 for(const [id,k] of [['mapTerrain','terrain'],['mapEarth','earth'],['mapBall','ball']])$(id).classList.toggle('on',k===kind);
 clamp();schedule()
}
function openMap(){if(!playing)return;setMapView(earthView?'earth':globe?'ball':'terrain')}
function drawFix(c,x,y){
 const a=relX(cx,view.selfShip.x),b=cy-view.selfShip.y,d=Math.hypot(a,b);
 const inside=x>26&&x<w-26&&y>86&&y<h-84;
 textIf('fixText',d<.4?'视野中心 · 本船':'距本船 · '+cardinal(bearing(Math.atan2(a,-b)/DEG))+' '+d.toFixed(d>100?0:1)+' 格');
 c.save();c.translate(w/2,h/2);c.strokeStyle='#eed399b0';c.lineWidth=1.2;
 for(let i=0;i<4;i++){c.rotate(pi/2);c.beginPath();c.moveTo(5,0);c.lineTo(14,0);c.stroke()}
 c.restore();c.save();
 if(inside&&scale>=1.7){
   c.translate(x,y);c.rotate(heading);Yard.render(c);c.restore();return
 }
 if(!inside){
  const dx=x-w/2,dy=y-h/2,k=Math.min((w/2-48)/(Math.abs(dx)||.001),Math.max(26,h/2-115)/(Math.abs(dy)||.001));
  c.translate(w/2+k*dx,h/2+k*dy)
 }else c.translate(x,y);
 c.beginPath();c.arc(0,0,19,0,tau);c.fillStyle='#082533ea';c.fill();c.lineWidth=1.6;c.strokeStyle='#78eddb';c.stroke();
 c.save();c.rotate(inside?heading:Math.atan2(x-w/2,h/2-y));
 if(inside)Yard.draw(c,35,undefined,undefined,helm?rig().sails:true,heading,false,0);
 else{c.fillStyle='#8bf8e3';c.beginPath();c.moveTo(0,-13);c.lineTo(9,10);c.lineTo(0,6);c.lineTo(-9,10);c.fill()}
 c.restore();c.textAlign='center';c.font='bold 12px sans-serif';c.lineWidth=4;c.strokeStyle='#052331';c.fillStyle='#afffef';
 c.strokeText('本船',0,34);c.fillText('本船',0,34);c.restore()
}
document.addEventListener('keydown',e=>{if(e.code==='Escape'&&peek)endPeek()});$('viewA').onclick=()=>setCam('A');$('viewB').onclick=()=>setCam('B');$('scout').onclick=openMap;$('returnDeck').onclick=endPeek;$('mapTerrain').onclick=()=>setMapView('terrain');$('mapEarth').onclick=()=>setMapView('earth');$('mapBall').onclick=()=>setMapView('ball');
$('findPlace').onchange=e=>{
 const p=view.knownPlaces[e.target.value];if(!peek||!p)return;
 cx=p.x;cy=p.y-8;z=clip(Math.min(w,h)/155/unit(),1,limitZoom());clamp();schedule();e.target.value=''
};
$('trackView').onclick=()=>{
 let xmin=0,xmax=0,ymin=view.selfShip.y,ymax=ymin;
 const ref=view.selfShip.x;
 function include(x,y){let a=relX(x,ref);xmin=Math.min(xmin,a);xmax=Math.max(xmax,a);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y)}
 for(let [x,y,u,v] of cover){include(x,y);include(u,v)}
 for(const p of Object.values(view.knownPlaces))include(p.x,p.y);
 cx=mod(ref+(xmin+xmax)/2);cy=(ymin+ymax)/2-20;
 z=clip(Math.min((w-56)/(xmax-xmin+160),Math.max(h-186,100)/(ymax-ymin+165))/unit(),1,limitZoom());
 clamp();schedule()
};
function chartClick(x,y,t){
 if(earthView&&helm){const p=earthToWorld(x,y);if(p)setNav(p.x,p.y,'input');return}
 if(peek){cx=mod(cx+(x-w/2)/scale);cy+=(y-h/2)/scale;clamp();schedule();return}
 if(playing&&helm){
  if(Math.hypot(x-w/2,y-h/2)>12)order(Math.atan2(x-w/2,h/2-y)/DEG);
  return
 }
 if(playing){
  if(waiting){notify('雾中暂停，请选上桅或留守');return}
  if(travel){cruise();return}
  const dx=x-w/2,dy=y-h/2;
  if(Math.hypot(dx,dy)<24){notify('点金色航向标，或选左上方的航线起航');return}
  const bearings=departures().map(l=>{
   const a=l.start===at?l.points:l.points.slice().reverse(),theta=Math.atan2(a[1][1]-a[0][1],a[1][0]-a[0][0]);
   return {l,cos:Math.cos(Math.atan2(dy,dx)-theta)}
  }).sort((a,b)=>b.cos-a.cos);
  if(bearings[0]?.cos>.92){depart(bearings[0].l);return}
  notify('这里没有可选航向，请点金色航向标');return
 }
 if(t){
  if(data.ports[t.id]){
   if(!globe)z=Math.max(z,Math.min(58,Math.min(w/220,h/186)/unit()));
   select(t.id,true)
  }else{
   let p=L.sites[t.id];cx=p.x;cy=p.y;active='manual';clamp();siteCard(t.id);schedule()
  }
  return
 }
 clear();active='manual';
 if(globe){
  const u=(x-w/2)/radius(),v=(h/2-y)/radius(),q=1-u*u-v*v;
  if(q<0)return;
  const lat=(.5-cy/H)*pi,f=Math.sqrt(q);
  cx+=Math.atan2(u,Math.cos(lat)*f-Math.sin(lat)*v)*W/tau;
  cy=(.5-Math.asin(clip(Math.cos(lat)*v+Math.sin(lat)*f,-1,1))/pi)*H
 }else{
  cx+=(x-w/2)/scale;cy+=(y-h/2)/scale;
  z=Math.min(limitZoom(),z*1.55)
 }
 clamp();schedule()
}
let camMode='B'; // 1E.32 A原视角/B舒适近景(默认B)
function comfortScale(){return Math.max(9.5,1.10*Math.hypot(w,h)/2/120)} // 晴天最小船半径120,四角留10%雾边余量
function scaleCap(){return camMode==='B'?Math.max(10.5,comfortScale()*1.2):5.65}
function limitZoom(){return Math.max(1,Math.min(120,scaleCap()/unit()))}
function setCam(m){camMode=m;$('viewA').classList.toggle('on',m==='A');$('viewB').classList.toggle('on',m==='B');if(playing&&!peek)toShip();else{clamp();schedule()}notify(m==='B'?'B 舒适近景 · scale '+comfortScale().toFixed(2):'A 原航行视角')}
function departures(){return data.legs.filter(l=>l.start===at||l.end===at).sort((a,b)=>a.distance-b.distance)}
function depart(l){if(!playing||travel||waiting||!l)return;beginLeg(l.id);cruise()}
function labelFor(l){
 const to=l.start===at?l.end:l.start;
 return (l.id==='B01'?'近海':'远洋')+' · '+(known(to)?data.ports[to].name:l.id==='B01'?(at===data.home?'向东':'向西'):(l.start===at?'向西':'向东'))
}
function arrows(){
 const layer=$('bearings');layer.replaceChildren();
 if(!playing||helm||travel||waiting)return;
 for(const l of departures()){
  const a=l.start===at?l.points:l.points.slice().reverse(),theta=Math.atan2(a[1][1]-a[0][1],a[1][0]-a[0][0]);
  let btn=document.createElement('button');
  btn.className='bearing';
  btn.textContent=['→','↘','↓','↙','←','↖','↑','↗'][Math.round(mod(theta/tau,1)*8)%8]+' '+labelFor(l);
  btn.onclick=()=>depart(l);btn.title='沿此航线起航';layer.appendChild(btn);
  const radius=Math.min(w*.29,h*.31,193);
  btn.style.left=clip(w*.5+radius*Math.cos(theta),60,w-60)+'px';
  btn.style.top=clip(h*.5+radius*Math.sin(theta),23,h-24)+'px';
 }
}

let w,h,dpr,cx=W/2,cy=H/2,z=1,scale,mode='atlas',globe=false,trial=false,selected='',show={water:true,ports:true,routes:true},hits=[],ready=false,pending=false,active='all',ballZoom=1;
function schedule(){if(!pending){pending=true;requestAnimationFrame(draw)}}
function size(){w=cv.clientWidth;h=cv.clientHeight;dpr=Math.min(devicePixelRatio||1,1.5) /* 1E.28 画布像素上限降至1.5倍,全屏合成省44% */;if(cv.width!==Math.floor(w*dpr))cv.width=w*dpr;if(cv.height!==Math.floor(h*dpr))cv.height=h*dpr;ctx.setTransform(dpr,0,0,dpr,0,0);if(playing&&!peek){cx=view.selfShip.x;cy=view.selfShip.y;if(scale)z=Math.min(limitZoom(),Math.min(scale,camMode==='B'?w/90:w/134,camMode==='B'?h/70:h/106)/unit());arrows()}else if(active&&active!='manual'&&!globe)locate(active);schedule()}
function unit(){return Math.min(w/W,h/H)}
function clamp(){if(!globe)z=Math.min(z,limitZoom());scale=z*unit();cx=mod(cx);if(playing){if(!peek){cx=view.selfShip.x;cy=view.selfShip.y}else cy=clip(cy,0,H);return}let m=h/2/scale;cy=globe?clip(cy,0,H):m>=H/2?H/2:clip(cy,m,H-m)}
function clear(){focusArt=0;selected='';$('info').hidden=true}
function locate(a){globe=false;active=a;clear();trial=a==='trial';let [x,y,l,k]=({all:[W/2,H/2,W,H],bay:[3330,1493,660,387],near:[3270,1650,470,295],edge:[0,1580,1640,1130],trial:[3342,1480,604,392]})[a];cx=x;cy=y;z=Math.min(w/l,h/k)/unit();clamp();schedule()}
function zoom(q,x=w/2,y=h/2){if(earthView)return;if(playing&&!peek){x=w/2;y=h/2;follow=true}active='manual';if(globe){ballZoom=clip(ballZoom*q,.75,3);schedule();return}let next=clip(z*q,playing&&!peek?Math.min(limitZoom(),Math.max(4,Math.min(w,h)/430/unit())):1,limitZoom());cx+=(x-w/2)*(1-z/next)/scale;cy+=(y-h/2)*(1-z/next)/scale;z=next;clamp();schedule()}
function shift(dx,dy){if(earthView)return;if(playing&&!peek)startPeek();focusArt=0;active='manual';if(globe){cx-=dx*W/(tau*radius());cy-=dy*H/(pi*radius())}else{cx-=dx/scale;cy-=dy/scale}clamp();schedule()}
function path(c,pts,smooth=false){c.beginPath();c.moveTo(...pts[0]);if(smooth)for(let i=1;i<pts.length-1;i++){let a=pts[i],b=pts[i+1];c.quadraticCurveTo(...a,(a[0]+b[0])/2,(a[1]+b[1])/2)}else for(let p of pts.slice(1))c.lineTo(...p);c.lineTo(...pts[pts.length-1])}
function layers(c,s,base=true,offset=0){
 if(base)c.drawImage(im[mode],0,0,W,H);
 plot(c,s,offset);
 c.lineJoin='round';c.lineCap='round';
 if(show.water&&mode!='coast')for(let pts of rivers){path(c,pts,true);c.strokeStyle='#295964bf';c.lineWidth=1.18+.9/s;c.stroke();c.strokeStyle='#73b8b6';c.lineWidth=.94+.2/s;c.stroke();
 if(Ocean.level&&s>1.1&&!globe){
  c.save();c.lineWidth=.35+.2/s;c.strokeStyle='#cbfff1ba';c.setLineDash([1.4,5,3,7,1.1,6]);c.lineDashOffset=-performance.now()*.0022;c.stroke();c.restore()
 }
 }
 if(show.routes)for(let leg of data.legs){if(!isKnown(leg.start)||!isKnown(leg.end))continue;let start=leg.id==='B01';path(c,leg.points);c.lineWidth=(start?4:3)/s;c.strokeStyle='#092b44aa';c.stroke();c.lineWidth=(start?2.5:1.55)/s;c.strokeStyle=start?'#ffce60':'#fff4cb';c.setLineDash(start?[]:[5/s,5/s]);c.stroke();c.setLineDash([])}
}
function port(id,x,y){
 if(x<0||x>=w||y< -32||y>h+32)return;
 let p=data.ports[id],home=id===data.home,bay=id==='PORT_002',sel=id===selected,gold=home||bay||sel,c=ctx,fs=w<780?11:13;
 c.save();c.translate(x,y);c.fillStyle=gold?'#ffca60':'#fff1c6';c.lineWidth=1.8;c.strokeStyle='#0c3446';c.beginPath();c.arc(0,0,sel?7:home?6:4.3,0,tau);c.fill();c.stroke();
 if(home||sel){c.strokeStyle='#ffe099';c.lineWidth=1.35;c.beginPath();c.arc(0,0,9,0,tau);c.stroke()}
 hits.push({id,x,y,r:12});
 let dir=(p.y>1700||bay||p.name=='灰鲸角')?1:-1;
 if(home&&scale>1)dir=1;if(y<49)dir=1;if(y>h-49)dir=-1;
 let dx=(home?-14:bay?14:0),dy=dir*(home?37:32);
 if(w<780&&!globe&&z<2&&!gold){c.restore();return}
 if(globe&&radius()<260&&!gold){c.restore();return}
 if(show.ports){
 c.font='600 '+fs+'px "Microsoft YaHei","Noto Sans CJK SC",sans-serif';let bw=Math.ceil(c.measureText(p.name).width)+16,bh=fs+10;
 if(x+bw/2+dx>w)dx=w-x-bw/2-3;if(x+dx-bw/2<0)dx=bw/2-x+3;
 c.strokeStyle='#173441';c.lineWidth=2;path(c,[[0,dir*6],[dx,dy]]);c.stroke();c.strokeStyle='#ffe8ac';c.lineWidth=.85;c.stroke();
 c.fillStyle=sel?'#ae5e28':'#092a39ed';c.strokeStyle=gold?'#ffc259':'#dcdfc275';c.beginPath();c.roundRect(dx-bw/2,dy-bh/2,bw,bh,5);c.fill();c.stroke();
 c.fillStyle=gold?'#ffd275':'#fffae5';c.textAlign='center';c.textBaseline='middle';c.fillText(p.name,dx,dy+.5);hits.push({id,x:x+dx,y:y+dy,bw,bh})}
 c.restore()
}

// 1E.15 迷雾门禁：所有地图图层（地貌/气候/原始岸线/星球/河流/航线/港口）只画已探索区，未知一律迷雾。
function isKnown(id){return !!(typeof view!=='undefined'&&view&&view.knownPlaces&&Object.prototype.hasOwnProperty.call(view.knownPlaces,id))}
function exploredPath(px,py,us){
 const rim=new Path2D();
 const cap=(x,y,u,v,rad)=>{const a=px(x),b=py(y),d=px(u),e=py(v),rr=Math.max(rad*us,.8),ang=Math.atan2(e-b,d-a);
  rim.moveTo(a+rr*Math.sin(ang),b-rr*Math.cos(ang));rim.arc(d,e,rr,ang-pi/2,ang+pi/2);rim.arc(a,b,rr,ang+pi/2,ang+1.5*pi);rim.closePath()};
 for(let [x,y,u,v,rad] of cover){if(Math.abs(u-x)>W/2){cap(x,y,x,y,rad);cap(u,v,u,v,rad)}else cap(x,y,u,v,rad)}
 for(let id of [data.home,'PORT_002'])if(isKnown(id)&&data.ports[id]){let p=data.ports[id];cap(p.x,p.y-50,p.x,p.y-50,55)}
 return rim;
}
function inExplored(x,y){
 for(let [a,b,u,v,rad] of cover){
  if(Math.abs(u-a)>W/2){const uu=u+ (u<a?W:-W),xx=x+ (Math.abs(x-a)>W/2?(x<a?W:-W):0),dx2=uu-a,dy2=v-b,l2=dx2*dx2+dy2*dy2||1,t2=clip(((xx-a)*dx2+(y-b)*dy2)/l2,0,1);if(Math.hypot(xx-a-dx2*t2,y-b-dy2*t2)<=rad)return true;continue}
  const dx=delta(u,a),dy=v-b,len2=dx*dx+dy*dy||1,t=clip(((delta(x,a))*dx+(y-b)*dy)/len2,0,1);
  if(Math.hypot(delta(x,a)-dx*t,y-b-dy*t)<=rad)return true;
 }
 for(let id of [data.home,'PORT_002'])if(isKnown(id)&&data.ports[id]&&Math.hypot(delta(x,data.ports[id].x),y-(data.ports[id].y-50))<=55)return true;
 return false;
}
// 1E.15 本船红旗标点：地球展开图/星球/海图通用，迷雾区也显示船位，但不带任何地形信息。
function shipFlag(c,x,y,label){
 c.save();c.translate(x,y);
 c.strokeStyle='#ff4b3e';c.lineWidth=2;c.beginPath();c.arc(0,0,11,0,tau);c.stroke();
 c.strokeStyle='#ffffffcc';c.lineWidth=1;c.beginPath();c.arc(0,0,14,0,tau);c.stroke();
 c.strokeStyle='#2b1608';c.lineWidth=2.4;c.beginPath();c.moveTo(0,8);c.lineTo(0,-18);c.stroke();
 c.fillStyle='#e5392e';c.strokeStyle='#7c130d';c.lineWidth=1;
 c.beginPath();c.moveTo(0,-18);c.lineTo(17,-13);c.lineTo(0,-8);c.closePath();c.fill();c.stroke();
 c.fillStyle='#ff4b3e';c.beginPath();c.arc(0,0,3.6,0,tau);c.fill();
 c.strokeStyle='#fff';c.lineWidth=1.2;c.stroke();
 if(label){c.font='bold 13px sans-serif';c.textAlign='center';c.strokeStyle='#102e3f';c.lineWidth=4;c.fillStyle='#ffe1dc';
  c.strokeText(label,0,30);c.fillText(label,0,30)}
 c.restore();
}
function plane(){visibleBox=visibleRegion(cx,cy,scale);Ocean.prep(cx,cy,scale);
 let a=w/2-cx*scale,b=h/2-cy*scale,sw=W*scale,sh=H*scale;
 ctx.fillStyle='#0e3a54';ctx.fillRect(0,0,w,h); // 1E.28 地貌/地图未探索深蓝纯色迷雾，不飘云、不灰白、无云纹
 let first=Math.floor(-a/sw),last=Math.ceil((w-a)/sw);
 // 地形与全部图层只在已探索裁剪内绘制，未知保持迷雾底图
 ctx.save();let rim=new Path2D();
 for(let i=first-1;i<=last;i++)rim.addPath(exploredPath(x=>a+i*sw+x*scale,y=>b+y*scale,scale));
 ctx.clip(rim);
 for(let i=first;i<last;i++){
 let x=a+i*sw;ctx.save();ctx.translate(x,b);ctx.scale(scale,scale);ctx.drawImage(im[mode],-.5/scale,0,W+1/scale,H);
 ctx.restore()}
 for(let i=first-1;i<=last;i++){ctx.save();ctx.translate(a+i*sw,b);ctx.scale(scale,scale);layers(ctx,scale,false,i*W);ctx.restore()}
 ctx.restore();
 ctx.strokeStyle='#d4eee421';ctx.lineWidth=.7;ctx.setLineDash([2,5]);ctx.beginPath();
 for(let x=a% (sw/18);x<w;x+=sw/18){ctx.moveTo(x,0);ctx.lineTo(x,h)}
 for(let y=b% (sh/8);y<h;y+=sh/8){ctx.moveTo(0,y);ctx.lineTo(w,y)}
 ctx.stroke();ctx.setLineDash([]);
 if(b>0){for(let top of [0,1]){let g=ctx.createLinearGradient(0,top?h:0,0,top?h-b-14:b+14);g.addColorStop(0,'#061f33');g.addColorStop(1,'#0e365300');ctx.fillStyle=g;ctx.fillRect(0,top?h-b-14:0,w,b+14)}}
 if(show.ports)for(let i=first-1;i<=last;i++)for(let [id,p] of Object.entries(data.ports))if(isKnown(id))port(id,a+i*sw+p.x*scale,b+p.y*scale);
 if(view&&view.selfShip){let sx=w/2+delta(view.selfShip.x,cx)*scale,sy=b+view.selfShip.y*scale;
  if(sx>-30&&sx<w+30&&sy>-30&&sy<h+30)shipFlag(ctx,sx,sy,'本船')}
}
const off=document.createElement('canvas'),sphere=document.createElement('canvas');let tex,key='',tw=2268,th=1020;
function radius(){return .459*Math.min(w,h)*ballZoom}
// Precompute only the opaque, undiscovered planet. The map itself is clipped as before.
let globeCache=null;
function projectPlanet(n,co,si,k){
 const mid=n/2;
 let g=globeCache;
 if(!g||g.n!==n){
  sphere.width=sphere.height=n;
  const c=sphere.getContext('2d'),buf=c.createImageData(n,n),base=new Uint8ClampedArray(n*n*4);
  for(let j=0;j<n;j++){const v=(mid-j)/mid;
   for(let i=0;i<n;i++){
    const u=(i-mid)/mid,d=1-u*u-v*v;if(d<=0)continue;
    const f=Math.sqrt(d),l=.56+.52*f+.18*v-.22*u,rim=(1-f)**3,b=(j*n+i)*4;
    base[b]=14*l+43*rim;base[b+1]=58*l+143*rim;base[b+2]=84*l+186*rim;base[b+3]=255
   }
  }
  g=globeCache={n,c,base,buf,lo:new Int32Array(n),hi:new Int32Array(n)}
 }
 if(g.tex===tex&&g.x===cx&&g.y===cy&&g.k===k)return;
 const {lo,hi,buf}=g,t=buf.data;t.set(g.base);lo.fill(n);hi.fill(0);
 // Orthographic projection cannot stretch spherical arc length. Mark a superset
 // of the projected rows of each explored capsule, including texture filtering.
 function bounds(x,y,endX,endY,r){
  const len=Math.hypot(endX-x,endY-y),steps=Math.max(1,Math.ceil(len/200));
  const pad=Math.ceil(mid*Math.max(tau/W,pi/H)*(r+len/(2*steps)+13))+3;
  for(let z=0;z<steps;z++){
   let a=(.5-(y+(endY-y)*(z+.5)/steps)/H)*pi,b=(x+(endX-x)*(z+.5)/steps-cx)*tau/W;
   let ca=Math.cos(a),sa=Math.sin(a),q=ca*Math.cos(b);
   if((si*sa+co*q)*mid < -pad)continue;
   const u=mid+mid*ca*Math.sin(b),v=mid-mid*(co*sa-si*q);
   const L=Math.max(0,Math.floor(u-pad)),U=Math.min(n,Math.ceil(u+pad));
   for(let j=Math.max(0,Math.floor(v-pad));j<Math.min(n,v+pad);j++){lo[j]=Math.min(lo[j],L);hi[j]=Math.max(hi[j],U)}
  }
 }
 for(let [x,y,u,v,r] of cover){
  if(Math.abs(u-x)>W/2){bounds(x,y,x,y,r);bounds(u,v,u,v,r)}else bounds(x,y,u,v,r)
 }
 for(let id of [data.home,'PORT_002'])if(isKnown(id)){const p=data.ports[id];bounds(p.x,p.y-50,p.x,p.y-50,55)}
 for(let j=0;j<n;j++){let v=(mid-j)/mid;for(let i=lo[j];i<hi[j];i++){
  let u=(i-mid)/mid,d=1-u*u-v*v;if(d<=0)continue;
  let f=Math.sqrt(d),lon=Math.atan2(u,co*f-si*v),a=Math.asin(clip(co*v+si*f,-1,1));
  let idx=(Math.min(th-1,Math.floor((.5-a/pi)*th))*tw+Math.floor(mod(cx/W+lon/tau,1)*tw))*4,b=(j*n+i)*4;
  let l=.56+.52*f+.18*v-.22*u,rim=(1-f)**3;
  t[b]=tex[idx]*l+43*rim;t[b+1]=tex[idx+1]*l+143*rim;t[b+2]=tex[idx+2]*l+186*rim;t[b+3]=255
 }}
 g.c.putImageData(buf,0,0);g.tex=tex;g.x=cx;g.y=cy;g.k=k
}
function ball(){
 const R=radius(),k=[mode,show.water,show.routes,cover.length,Object.keys(view.knownPlaces).join(','),cover.at(-1)].join('|');
 if(k!==key){
  if(off.width!==tw||off.height!==th){off.width=tw;off.height=th}
  const c=off.getContext('2d',{willReadFrequently:true});c.setTransform(tw/W,0,0,th/H,0,0);
  c.fillStyle='#0e3a54';c.fillRect(0,0,W,H);
  c.save();c.clip(exploredPath(x=>x,y=>y,1));layers(c,tw/W,true);c.restore();
  tex=c.getImageData(0,0,tw,th).data;key=k
 }
 const n=Math.min(1000,Math.ceil(R*2*dpr)),lat=(.5-cy/H)*pi,co=Math.cos(lat),si=Math.sin(lat);
 projectPlanet(n,co,si,k);
let g=ctx.createRadialGradient(w/2,h/2,0,w/2,h/2,1.55*R);g.addColorStop(0,'#081b2a');g.addColorStop(.63,'#1d5064');g.addColorStop(.72,'#0a273e');g.addColorStop(1,'#04131f');ctx.fillStyle=g;ctx.fillRect(0,0,w,h);
 for(let j=0;j<320;j++){ctx.fillStyle='rgba(255,240,200,'+(.14+j%6*.06)+')';ctx.fillRect(mod(Math.sin(j*65.6)*9874,w),mod(Math.cos(j*31.8)*9837,h),1.25,1.25)}
 ctx.drawImage(sphere,w/2-R,h/2-R,2*R,2*R);
 if(show.ports)for(let [id,p] of Object.entries(data.ports)){if(!isKnown(id))continue;let a=(.5-p.y/H)*pi,b=delta(p.x,cx)*tau/W,ca=Math.cos(a),sa=Math.sin(a),q=ca*Math.cos(b);if(si*sa+co*q>.25)port(id,w/2+R*ca*Math.sin(b),h/2-R*(co*sa-si*q))}
 if(view&&view.selfShip){let p=view.selfShip,a=(.5-p.y/H)*pi,b=delta(p.x,cx)*tau/W,ca=Math.cos(a),sa=Math.sin(a),q=ca*Math.cos(b);if(si*sa+co*q>.02)shipFlag(ctx,w/2+R*ca*Math.sin(b),h/2-R*(co*sa-si*q),'本船 · '+Coord.fmt(p.x,p.y,W,H))}
}

// 1E.34 速度感试验(纯视觉,不改世界大小/船速/探索半径/存档/碰撞/时间)。
// SpeedFeel:由当前航速推导0..1。收帆时rig.speed本身衰减=>同步减弱;停船/暂停/锚泊/靠港目标0,平滑消失。
const SpeedFeel=(()=>{
 let value=0,stamp=0;
 function target(){
  if(helm){if(!helm.running)return 0;const g=rig();if(g.anchor||g.port)return 0;if(g.pilot)return .42;return clip(g.speed*shipSpec().speed/1.30,0,1)}
  return auto?.55:0
 }
 function update(now){
  const dt=stamp?clip(now-stamp,0,.25):0;stamp=now;
  const goal=target(),tau=goal>value?.45:.65;
  value+=(goal-value)*(dt?1-Math.exp(-dt/tau):0);
  if(value<.001&&goal===0)value=0;
  return value
 }
 return {update,target,get value(){return value}}
})();
// 1E.34 近处水面参照物:海沫/海草/碎木/落叶/鱼群/碎光。世界格哈希确定性生成——同格永远同物同坐标,
// 船动它相对移动,回头还在原地;不写入存档/判定。偶尔出现(PROB),只画船周RADIUS内,数量封顶+视口剔除。
const NearWater=(()=>{
 const CELL=24,MAX=36,PROB=.38,RADIUS=112; // CELL整除世界宽7560(315格),跨经线同物
 const landCache=new Map();let newChecks=0; // 每帧新格陆地判定预算,防进新海域一帧扫太多海岸
 function hash(ix,iy,salt){
  let n=Math.imul(ix+1,374761393)^Math.imul(iy+1,668265263)^Math.imul(salt+1,2246822519);
  n=Math.imul(n^(n>>>13),1274126177);return ((n^(n>>>16))>>>0)/4294967296
 }
 function cellProp(ix,iy){ // 纯函数:ix须已对315取模;同格永远返回同一参照物(或null)
  if(iy<0||iy*CELL>=H)return null;
  if(hash(ix,iy,0)>=PROB)return null;
  return {ix,iy,type:Math.floor(hash(ix,iy,1)*6),
   x:mod(ix*CELL+(.16+.68*hash(ix,iy,2))*CELL),y:iy*CELL+(.16+.68*hash(ix,iy,3))*CELL,
   rot:hash(ix,iy,4)*tau,size:.85+.75*hash(ix,iy,5),seed:hash(ix,iy,6)*tau}
 }
 function onWater(p){ // 陆地/礁石上不画;结果按格缓存,每帧不扫海岸线
  const key=(L?.seed??0)+':'+p.ix+':'+p.iy;
  let v=landCache.get(key);
  if(v===undefined){
   if(newChecks>=10)return false; // 本帧预算用完先跳过,下一帧再补,不卡帧
   newChecks++;v=!blocked(p.x,p.y);
   if(landCache.size>=640)landCache.delete(landCache.keys().next().value);
   landCache.set(key,v)
  }
  return v
 }
 function drawOne(c,p,X,Y,s,t,alpha){
  const u=s*p.size; // 世界单位转像素:近景约8-16px基准,随缩放一致
  c.save();c.translate(X,Y);c.rotate(p.rot);c.globalAlpha=alpha;c.lineCap='round';c.lineJoin='round';
  if(p.type===0){ // 海沫:一小簇碎弧,克制,不抢船头破浪
   c.strokeStyle='rgba(238,255,246,.70)';c.lineWidth=Math.max(1,u*.09);
   for(let k=0;k<5;k++){
    const a=p.seed+k*2.4,ox=Math.cos(a)*u*.55,oy=Math.sin(a)*u*.38,r=u*(.28+.13*((k*37)%3));
    c.beginPath();c.arc(ox,oy,r,a,a+2.1);c.stroke()
   }
  }else if(p.type===1){ // 海草:几根弯叶,轻摆(锚点不动)
   for(let k=-2;k<=2;k++){
    const sway=Math.sin(t*1.6+p.seed+k)*u*.12;
    c.strokeStyle=k%2?'rgba(46,139,96,.80)':'rgba(84,178,110,.75)';c.lineWidth=Math.max(1.2,u*.13);
    c.beginPath();c.moveTo(k*u*.22,u*.55);
    c.quadraticCurveTo(k*u*.30+sway*.4,-u*.1,k*u*.42+sway,-u*(.75+.18*Math.abs(k)));c.stroke()
   }
  }else if(p.type===2){ // 碎木:一截漂木
   c.fillStyle='rgba(122,84,48,.92)';c.strokeStyle='rgba(70,45,24,.9)';c.lineWidth=1;
   c.beginPath();c.roundRect(-u*1.05,-u*.20,u*2.1,u*.40,u*.16);c.fill();c.stroke();
   c.strokeStyle='rgba(190,150,96,.85)';c.lineWidth=Math.max(1,u*.07);
   c.beginPath();c.moveTo(-u*.9,-u*.05);c.lineTo(u*.85,-u*.08);c.moveTo(-u*.8,u*.10);c.lineTo(u*.7,u*.07);c.stroke()
  }else if(p.type===3){ // 落叶:两三片小叶
   for(let k=0;k<3;k++){
    const a=p.seed+k*2.2,ox=Math.cos(a)*u*.5,oy=Math.sin(a)*u*.36;
    c.save();c.translate(ox,oy);c.rotate(a+Math.sin(t+p.seed+k)*.15);
    c.fillStyle=k%2?'rgba(196,138,52,.88)':'rgba(128,160,62,.85)';
    c.beginPath();c.ellipse(0,0,u*.34,u*.16,0,0,tau);c.fill();
    c.strokeStyle='rgba(90,64,28,.7)';c.lineWidth=1;
    c.beginPath();c.moveTo(-u*.32,0);c.lineTo(u*.32,0);c.stroke();c.restore()
   }
  }else if(p.type===4){ // 鱼群:一小群暗青鱼影,原地摆尾(群心固定世界坐标)
   const offs=[[0,0],[-1.05,.55],[1,.6],[-.55,-.68],[.68,-.62],[.05,1.1]];
   c.fillStyle='rgba(18,74,86,.78)';
   for(let k=0;k<offs.length;k++){
    c.save();c.translate(offs[k][0]*u*.8,offs[k][1]*u*.8);
    c.rotate(Math.sin(t*3.2+p.seed+k*1.7)*.20);
    c.beginPath();c.ellipse(0,0,u*.42,u*.15,0,0,tau);c.fill();
    c.beginPath();c.moveTo(-u*.38,0);c.lineTo(-u*.66,-u*.20);c.lineTo(-u*.66,u*.20);c.closePath();c.fill();
    c.restore()
   }
  }else{ // 碎光:几道短亮痕,位置固定只明暗呼吸(已按亮斑减半口径克制)
   const tw=.30+.45*(.5+.5*Math.sin(t*2.2+p.seed));
   c.strokeStyle='rgba(255,250,214,'+tw.toFixed(3)+')';c.lineWidth=Math.max(1,u*.10);
   for(let k=0;k<3;k++){
    const oy=(k-1)*u*.42,ox=((k*53)%3-1)*u*.3;
    c.beginPath();c.moveTo(ox-u*.55,oy);c.quadraticCurveTo(ox,oy-u*.14,ox+u*.55,oy-u*.05);c.stroke()
   }
  }
  c.restore()
 }
 function draw(c,camX,camY,s){
  if(s<2.2)return; // 拉远不画,防满屏碎点
  const fadeIn=clip((s-2.2)/1.3,0,1);
  const hw=w/(2*s)+CELL,hh=h/(2*s)+CELL;
  const ix0=Math.floor((camX-hw)/CELL),ix1=Math.floor((camX+hw)/CELL);
  const iy0=Math.floor((camY-hh)/CELL),iy1=Math.floor((camY+hh)/CELL);
  if((ix1-ix0+1)*(iy1-iy0+1)>900)return; // 极端视口直接剔除,不扫全图
  const cand=[];
  for(let ix=ix0;ix<=ix1;ix++)for(let iy=iy0;iy<=iy1;iy++){
   const p=cellProp(mod(ix,W/CELL),iy);if(!p)continue;
   const dx=delta(p.x,camX),dy=p.y-camY,d2=dx*dx+dy*dy;
   if(d2>RADIUS*RADIUS)continue; // 只在船周近处,远处不密
   cand.push({p,dx,dy,d2})
  }
  cand.sort((a,b)=>a.d2-b.d2);newChecks=0; // 近者优先,封顶时不偏向某一角
  const t=performance.now()*.001;
  const dim=(view?.liveVision?.weather==='fog'?.45:1)*(view?.liveVision?.isNight?.65:1);
  let drawn=0;
  for(const q of cand){
   if(drawn>=MAX)break; // 数量上限
   const X=w/2+q.dx*s,Y=h/2+q.dy*s;
   if(X<-40||X>w+40||Y<-40||Y>h+40)continue; // 视口剔除
   if(!onWater(q.p))continue;
   const distFade=clip((RADIUS-Math.sqrt(q.d2))/42,0,1); // 边缘渐入,不跳出
   drawOne(c,q.p,X,Y,s,t,fadeIn*dim*(.25+.75*distFade));
   drawn++
  }
 }
 return {draw,cellProp,CELL,MAX,PROB,RADIUS}
})();
// 1E.3 视觉层。读取已揭开的海图，不写入可航水深、天气或存档。
const Ocean=(()=>{
 const make=()=>document.createElement('canvas'),surface=make(),sheet=make(),fallback=make();
 let slow=0,light=false,level=2,gl,program,loc={},mapTex,noiseTex,failed=false,zone=null,frame=null,now=0,lastSea=-1000;
 let trace=[],stamp=0,showWake=0,anim=0,lockedTime=null;
 const vert='attribute vec2 xy;varying vec2 uv;void main(){uv=vec2(xy.x,-xy.y)*.5+.5;gl_Position=vec4(xy,0.,1.);}';
 const frag=`precision highp float;
varying vec2 uv;
uniform sampler2D coastal;
uniform sampler2D grain;
uniform vec2 span,origin,focus,field;
uniform float sec,detail,roundView;uniform vec3 breeze;
vec3 ripple(vec2 p){return texture2D(grain,p).rgb-.5;}
void main(){
 vec2 local=(uv-.5)*span;
 vec2 st=focus+local/field;
 vec4 bed=texture2D(coastal,st);
 if(bed.a<.001)discard;
 // Coordinates repeat every 120 chart units and agree across the meridian.
 vec2 p=(origin+local)/120.;
 float d=bed.a*58.;
 float outer=smoothstep(6.,55.,d);
 vec2 tide=breeze.xy;
 vec3 broad=ripple(p*vec2(1.,2.)-tide);
 vec2 bent=p+.022*broad.rg;
 vec3 a=ripple(bent*vec2(2.,6.)-sec*vec2(.028,.061));
 vec3 b=ripple((p+.011*a.gb)*vec2(3.,9.)+sec*vec2(.027,-.055));
 vec3 m=ripple((bent+.009*b.rg)*vec2(6.,17.)+sec*vec2(-.093,.086));
 float crest=(.58*a.r+.43*b.g+.32*m.b)*(.64+.42*breeze.z);
 float wave=(.58*a.g-.42*b.b+.36*m.g)*(.59+.48*breeze.z);
 vec2 normal=vec2(crest,wave);
 vec3 sand=texture2D(coastal,st+normal*2.6*clamp(d*.7,0.,1.)/field).rgb;
 vec3 jade=mix(vec3(.46,.84,.755),vec3(.085,.54,.59),smoothstep(1.,30.,d));
 vec3 sea=mix(jade,vec3(.047,.28,.395),smoothstep(25.,59.,d));
 vec3 rgb=mix(sand,sea,.50+.17*outer);
 rgb+=vec3(.05,.09,.10)*broad.b;
 rgb+=(vec3(.19,.24,.23)*wave+vec3(.115,.17,.18)*crest)*.60; // 1E.34 碎浪感-40%
 // Thin, mobile caustics in the shallows.
 float net=abs(a.b+.38*b.r+.24*m.g);
 float sun=(1.-smoothstep(.0,.038,net))*(1.-outer)*(.55+b.g);
 rgb+=vec3(.115,.117,.066)*sun*detail*.50; // 1E.34 浅滩焦散亮斑-50%
 float glint=smoothstep(.144,.335,crest+.43*wave+.105*broad.b);
 float spark=smoothstep(.24,.39,crest-.3*wave+.07*m.g);
 rgb=mix(rgb,vec3(1.,.981,.835),clamp((glint*.79+spark*.62)*.50,0.,.475)); // 1E.34 海面亮斑(glint+spark)-50%
 // Breaking crests, backwash, and broken foam at the seaward side of the shore.
 if(d>=14.0 && roundView<=0.){gl_FragColor=vec4(rgb,.93);return;}
 float sh=d+.52*a.r+.32*b.g+.8*broad.g;
 float edge=1.25+(.33+.56*breeze.z)*sin(sec*1.43+2.6*broad.g+1.5*a.b);
 float phase=sh*.90+sec*1.6+1.5*broad.g+.65*a.g;
 float fizz=clamp(.73+m.g*1.1+a.g+b.r,0.,1.);
 float breakLine=pow(.5+.5*cos(phase),13.)*smoothstep(.3,2.5,d)*(1.-smoothstep(2.,14.,d));
 float foam=(1.-smoothstep(.25,1.4,abs(sh-edge)))*(.53+fizz*.51)+breakLine*fizz*.88;
 foam+=.22*(1.-smoothstep(.0,4.,sh))*fizz;
 foam*=.80; // 1E.34 海岸浪花-20%
 rgb=mix(rgb,vec3(.974,1.,.929),min(.98,foam));
 float opacity=smoothstep(.0,.65,d)*.93;
 if(roundView>0.)opacity*=1.-smoothstep(51.,74.,length(local));
 gl_FragColor=vec4(rgb,opacity);
}
`;
 function noise(){
  const rng=dice(2263),n=256,pix=new Uint8Array(n*n*4);
  for(let ch=0;ch<3;ch++){
   const out=new Float32Array(n*n);
   for(let [count,wgt] of [[8,.41],[16,.28],[32,.19],[64,.09],[128,.03]]){
    const values=Float32Array.from({length:count*count},()=>rng()-.5);
    for(let i=0;i<n;i++){
     let v=i*count/n,y=Math.floor(v),b=v-y;b=b*b*(3-2*b);
     for(let j=0;j<n;j++){
      let u=j*count/n,x=Math.floor(u),a=u-x;a=a*a*(3-2*a);
      const x1=(x+1)%count,y1=(y+1)%count;
      out[i*n+j]+=wgt*((1-b)*(values[y*count+x]*(1-a)+values[y*count+x1]*a)+b*(values[y1*count+x]*(1-a)+values[y1*count+x1]*a))
     }
    }
   }
   for(let i=0;i<out.length;i++){pix[i*4+ch]=clip(128+out[i]*320,0,255);pix[i*4+3]=255}
  }
  return pix
 }
 function createGL(){
  gl=surface.getContext('webgl',{alpha:true,antialias:false,premultipliedAlpha:false,depth:false,stencil:false,preserveDrawingBuffer:true});
  if(!gl)throw Error('no WebGL');
  const g=gl;
  function shader(kind,src){let obj=g.createShader(kind);g.shaderSource(obj,src);g.compileShader(obj);if(!g.getShaderParameter(obj,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(obj));return obj}
  program=g.createProgram();
  g.attachShader(program,shader(g.VERTEX_SHADER,vert));g.attachShader(program,shader(g.FRAGMENT_SHADER,frag));g.linkProgram(program);
  if(!g.getProgramParameter(program,g.LINK_STATUS))throw Error(g.getProgramInfoLog(program));
  g.useProgram(program);
  const buf=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,buf);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),g.STATIC_DRAW);
  const at=g.getAttribLocation(program,'xy');g.enableVertexAttribArray(at);g.vertexAttribPointer(at,2,g.FLOAT,false,0,0);
  for(const name of ['coastal','grain','span','origin','focus','field','sec','detail','roundView','breeze'])loc[name]=g.getUniformLocation(program,name);
  function texture(unit,repeat){
   const obj=g.createTexture();g.activeTexture(g.TEXTURE0+unit);g.bindTexture(g.TEXTURE_2D,obj);
   for(let k of [g.TEXTURE_WRAP_S,g.TEXTURE_WRAP_T])g.texParameteri(g.TEXTURE_2D,k,repeat?g.REPEAT:g.CLAMP_TO_EDGE);
   for(let k of [g.TEXTURE_MAG_FILTER,g.TEXTURE_MIN_FILTER])g.texParameteri(g.TEXTURE_2D,k,g.LINEAR);
   return obj
  }
  mapTex=texture(0,false);noiseTex=texture(1,true);
  g.texImage2D(g.TEXTURE_2D,0,g.RGBA,256,256,0,g.RGBA,g.UNSIGNED_BYTE,noise());g.uniform1i(loc.coastal,0);g.uniform1i(loc.grain,1)
 }
 surface.addEventListener('webglcontextlost',ev=>{ev.preventDefault();fallbackMode()});
 surface.addEventListener('webglcontextrestored',()=>{gl=null;zone=null;failed=false;frame=null;$('waterMode').options[0].textContent='动态海水';$('waterMode').title='';schedule()});
 function fallbackMode(){
  gl=null;failed=true;frame=zone=null;
  $('waterMode').title='当前浏览器使用轻量水纹';
  $('waterMode').options[0].textContent='动态 · 兼容'
 }
 function contours(c,x,y,landmarks){
  c.beginPath();
  for(const l of mainland){
   const offset=Math.round((x-(l.left+l.right)/2)/W)*W;
   if(l.right+offset<zone.left||l.left+offset>zone.left+zone.width||l.top>zone.top+zone.height||l.bottom<zone.top)continue;
   for(let j=0;j<l.ring.length;j++){let p=l.ring[j];if(!j)c.moveTo(p[0]+offset,p[1]);else c.lineTo(p[0]+offset,p[1])}
   c.closePath()
  }
  for(const p of landmarks){
   let xx=x+delta(p.x,x),r=p.radius*(p.kind==='reef'?.50:.72);
   c.moveTo(xx+r,p.y);c.arc(xx,p.y,r,0,tau);c.closePath()
  }
 }
 // Cached two-pass chamfer distance field, not a navigation map.
 function makeZone(x,y,sx,sy,landmarks,key){
  const density=Math.min(playing?2.5:2,2400/(sx+240),1600/(sy+240)),cols=Math.ceil((sx+240)*density),rows=Math.ceil((sy+240)*density); // 1E.33 zone随视口扩大时降密度,网格总量封顶防卡
  zone={key,left:Math.round(x-cols/density/2),top:Math.round(y-rows/density/2),width:cols/density,height:rows/density,cols,rows,density};
  const {left,top}=zone;
  sheet.width=cols;sheet.height=rows;
  const c=sheet.getContext('2d',{willReadFrequently:true});c.setTransform(density,0,0,density,-left*density,-top*density);
  c.fillStyle='#fff';contours(c,x,y,landmarks);c.fill('evenodd');
  let land=c.getImageData(0,0,cols,rows).data;
  c.fillStyle='#1e5366';c.fillRect(left,top,zone.width,zone.height);
  for(let n=-1;n<=1;n++){
   let bx=n*W;if(left>bx+W||left+zone.width<bx)continue;
   c.drawImage(im.atlas,bx,0,W,H);c.drawImage(im.patch,bx+2950,1150,800,700)
  }
  const field=c.getImageData(0,0,cols,rows).data;
  const a=new Float32Array(cols*rows),far=58*density;
  // No propagation across land interiors. Fully offshore rows already have the exact saturated distance.
  let first=0,last=rows;
  while(first<rows){let k=first*cols*4+3,end=k+cols*4;while(k<end&&land[k]<=127)k+=4;if(k!==end)break;first++}
  while(last>first){let k=(last-1)*cols*4+3,end=k+cols*4;while(k<end&&land[k]<=127)k+=4;if(k!==end)break;last--}
  first=first===rows?rows:Math.max(0,first-Math.ceil(far)-1);last=Math.min(rows,last+Math.ceil(far)+1);
  a.fill(far,0,first*cols);a.fill(far,last*cols);
  for(let j=first;j<last;j++)for(let i=0,k=j*cols;i<cols;i++,k++){
   if(land[k*4+3]>127)continue;
   let val=far;
   if(i)val=Math.min(val,a[k-1]+1);
   if(j){val=Math.min(val,a[k-cols]+1);if(i)val=Math.min(val,a[k-cols-1]+1.4142);if(i<cols-1)val=Math.min(val,a[k-cols+1]+1.4142)}
   a[k]=val
  }
  for(let j=last-1;j>=first;j--)for(let i=cols-1,k=(j+1)*cols-1;i>=0;i--,k--){
   let val=a[k];if(!val){field[k*4+3]=0;continue}
   if(i<cols-1)val=Math.min(val,a[k+1]+1);
   if(j<rows-1){val=Math.min(val,a[k+cols]+1);if(i)val=Math.min(val,a[k+cols-1]+1.4142);if(i<cols-1)val=Math.min(val,a[k+cols+1]+1.4142)}
   a[k]=val;field[k*4+3]=Math.round(val/far*255)
  }
  for(let k=3;k<first*cols*4;k+=4)field[k]=255;
  for(let k=last*cols*4+3;k<field.length;k+=4)field[k]=255;
  zone.dist=a;zone.field=field;
  if(gl){gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,mapTex);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,cols,rows,0,gl.RGBA,gl.UNSIGNED_BYTE,field)}
 }
 function seaAt(x,y){
  const i=Math.floor((x-zone.left)*zone.density),j=Math.floor((y-zone.top)*zone.density);
  return zone.dist[j*zone.cols+i]/zone.density
 }
 function soft(x,y,dx,dy,t,landmarks){
  const c=fallback.getContext('2d'),rng=dice(2319);
  c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,fallback.width,fallback.height);
  c.save();c.scale(fallback.width/dx,fallback.height/dy);c.translate(dx/2-x,dy/2-y);
  contours(c,x,y,landmarks);c.rect(x-dx/2,y-dy/2,dx,dy);c.clip('evenodd');
  c.fillStyle='#14506b';c.fillRect(x-dx/2,y-dy/2,dx,dy); // 1E.25 兼容模式先铺深海底色,防浅色底图透出
  c.lineCap='round';
  const tw=Math.ceil(dx/120)*120,th=Math.ceil(dy/120)*120;
  for(let j=0;j<Math.min(2400,tw*th*(level===1?.025:.049));j++){
   let u=rng()*tw,v=rng()*th,k=2+rng()*3,seed=rng()*tau;
   u=x+mod(u-x+tw/2+flow.u*85,tw)-tw/2;v=y+mod(v-y+th/2+flow.v*85,th)-th/2;
   const f=.5+.5*Math.sin(t*1.8+seed);
   c.strokeStyle='rgba(225,255,247,'+f*f*.33+')' /* 1E.34 兼容水面亮斑-50% */;c.lineWidth=.25+.33*f;
   c.beginPath();c.moveTo(u-k*f*.5,v);c.quadraticCurveTo(u,v-.6*f,u+k*f*.5,v-.12);c.stroke()
  }
  for(let i=1;i<=3;i++){
   contours(c,x,y,landmarks);c.strokeStyle='rgba(252,255,233,'+(.16+.08*Math.sin(t*1.4+i))+')' /* 1E.34 兼容海岸浪花-20% */;c.lineWidth=i*(2.1+Math.sin(t*1.35));c.stroke()
  }
  c.restore()
 }
 // The main thread always owns the camera, fog, simulation and save. One sea frame in flight.
 let waveWorker=null,job=null,queued=null,liveZone=null,badWorker=false,watchdog=0;
 function workerBody(){
  let gl,program,loc={},mapTex,noiseTex,vert,frag,grain;
  const surface=new OffscreenCanvas(1,1),noise=()=>grain,clip=(a,l,h)=>Math.max(l,Math.min(a,h));
   function createGL(){
  gl=surface.getContext('webgl',{alpha:true,antialias:false,premultipliedAlpha:false,depth:false,stencil:false,preserveDrawingBuffer:true});
  if(!gl)throw Error('no WebGL');
  const g=gl;
  function shader(kind,src){let obj=g.createShader(kind);g.shaderSource(obj,src);g.compileShader(obj);if(!g.getShaderParameter(obj,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(obj));return obj}
  program=g.createProgram();
  g.attachShader(program,shader(g.VERTEX_SHADER,vert));g.attachShader(program,shader(g.FRAGMENT_SHADER,frag));g.linkProgram(program);
  if(!g.getProgramParameter(program,g.LINK_STATUS))throw Error(g.getProgramInfoLog(program));
  g.useProgram(program);
  const buf=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,buf);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),g.STATIC_DRAW);
  const at=g.getAttribLocation(program,'xy');g.enableVertexAttribArray(at);g.vertexAttribPointer(at,2,g.FLOAT,false,0,0);
  for(const name of ['coastal','grain','span','origin','focus','field','sec','detail','roundView','breeze'])loc[name]=g.getUniformLocation(program,name);
  function texture(unit,repeat){
   const obj=g.createTexture();g.activeTexture(g.TEXTURE0+unit);g.bindTexture(g.TEXTURE_2D,obj);
   for(let k of [g.TEXTURE_WRAP_S,g.TEXTURE_WRAP_T])g.texParameteri(g.TEXTURE_2D,k,repeat?g.REPEAT:g.CLAMP_TO_EDGE);
   for(let k of [g.TEXTURE_MAG_FILTER,g.TEXTURE_MIN_FILTER])g.texParameteri(g.TEXTURE_2D,k,g.LINEAR);
   return obj
  }
  mapTex=texture(0,false);noiseTex=texture(1,true);
  g.texImage2D(g.TEXTURE_2D,0,g.RGBA,256,256,0,g.RGBA,g.UNSIGNED_BYTE,noise());g.uniform1i(loc.coastal,0);g.uniform1i(loc.grain,1)
 }

  onmessage=({data:q})=>{
   if(q.init){vert=q.vert;frag=q.frag;grain=q.grain;createGL();return}
   const {pw,ph,x,y,dx,dy,span,focus,origin,level,now,breeze,box,cols,rows,field}=q;
   const g=gl,canvas=surface;
   if(g.isContextLost())throw Error('sea context');
   if(field){g.activeTexture(g.TEXTURE0);g.bindTexture(g.TEXTURE_2D,mapTex);g.texImage2D(g.TEXTURE_2D,0,g.RGBA,cols,rows,0,g.RGBA,g.UNSIGNED_BYTE,field)}
   if(canvas.width!==pw||canvas.height!==ph){canvas.width=pw;canvas.height=ph}
   g.viewport(0,0,pw,ph);g.clearColor(0,0,0,0);g.clear(g.COLOR_BUFFER_BIT);
   g.uniform3f(loc.breeze,...breeze);g.uniform2f(loc.span,dx,dy);g.uniform2f(loc.origin,...origin);
   g.uniform2f(loc.focus,...focus);
   g.uniform2f(loc.field,...span);g.uniform1f(loc.sec,now);g.uniform1f(loc.detail,level===2?1:0);g.uniform1f(loc.roundView,0); // 1E.25 取消船周圆形淡出
   // Keep the same samples and uniforms. Skip only fully hidden water fragments.
   
   if(box&&box.left<=box.right){
    const sx=pw/dx,sy=ph/dy;
    const l=clip(Math.floor(pw/2+(box.left-x-4)*sx)-2,0,pw),u=clip(Math.ceil(pw/2+(box.right-x+4)*sx)+2,0,pw);
    const top=clip(Math.floor(ph/2+(box.top-y-4)*sy)-2,0,ph),bottom=clip(Math.ceil(ph/2+(box.bottom-y+4)*sy)+2,0,ph);
    g.enable(g.SCISSOR_TEST);g.scissor(l,ph-bottom,u-l,bottom-top)
   }
   g.drawArrays(g.TRIANGLES,0,3);g.disable(g.SCISSOR_TEST)

   const bitmap=surface.transferToImageBitmap();
   postMessage(bitmap,[bitmap])
  }
 }
 function clearBitmap(){if(queued){queued.bitmap.close();queued=null}}
 function disableWorker(){
  clearTimeout(watchdog);waveWorker?.terminate();waveWorker=null;job=null;liveZone=null;badWorker=true;clearBitmap()
 }
 function startWorker(){
  if(waveWorker||badWorker||!window.OffscreenCanvas||!window.Worker)return;
  let url;
  try{
   url=URL.createObjectURL(new Blob(['('+workerBody.toString()+')()'],{type:'text/javascript'}));
   waveWorker=new Worker(url);
   waveWorker.onerror=e=>{e.preventDefault();disableWorker()};
   waveWorker.onmessage=({data:bitmap})=>{
    clearTimeout(watchdog);
    if(job&&job.zone===zone&&job.level===level&&playing&&!peek&&helm?.running){
     clearBitmap();queued={...job,bitmap}
    }else bitmap.close();
    job=null
   };
   const grain=noise();waveWorker.postMessage({init:true,vert,frag,grain},[grain.buffer])
  }catch{disableWorker()}finally{if(url)URL.revokeObjectURL(url)}
 }
 function waves(x,y,s,dx,dy,key,pw,ph){
  startWorker();
  if(!waveWorker)return false;
  const match=q=>q&&q.key===key&&q.s===s&&q.level===level&&q.dx===dx&&q.dy===dy&&q.zone===zone&&
    Math.abs(x-q.x)<3.5&&Math.abs(y-q.y)<3.5;
  if(match(queued)&&now-queued.now<.5){
    frame?.canvas?.close?.();frame={...queued,canvas:queued.bitmap};lastSea=frame.now;queued=null
  }else clearBitmap();
  if(!job&&(!match(frame)||now-lastSea>=(level===1?.066:.048))){
    const field=zone===liveZone?null:zone.field;
    job={x,y,s,dx,dy,key,level,zone,now};
    const q={x,y,dx,dy,level,now,pw,ph,cols:zone.cols,rows:zone.rows,field,breeze:[flow.u,flow.v,windNow().p],
      origin:[mod(x,120),mod(y,120)],focus:[(x-zone.left)/zone.width,(y-zone.top)/zone.height],span:[zone.width,zone.height],box:null}; // 1E.33 不用visibleBox裁水面:其直边切已探索区
    try{waveWorker.postMessage(q,field?[field.buffer]:[]);liveZone=zone;zone.field=null;watchdog=setTimeout(disableWorker,2200)}catch{disableWorker();return false}
  }
  return match(frame)&&now-lastSea<.48
 }
 function prep(x,y,s){
  now=lockedTime??performance.now()*.001;flowStep(now);
  if(visibleBox&&visibleBox.left>visibleBox.right){frame=null;return}
  if(!level||globe||mode!=='atlas'||s<.68||(!marksOn&&!playing)){frame=null;return}
  const dx=w/s+16,dy=h/s+16; // 1E.33 动态海水铺满整个视口世界范围(原720封顶:拉远/船开远后已探索区落在水面框外,露出静态灰水=迷雾恢复假象);像素量由res封顶控制
  const landmarks=Object.values(L.sites).filter(p=>!playing||known(p.id));
  const key=landmarks.map(p=>p.id).join(',')+':'+playing;
  if(frame&&frame.dx===dx&&frame.dy===dy&&frame.key===key&&now-lastSea<(level===1?.066:.048)&&frame.s===s&&Math.abs(delta(x,frame.x))<1.8&&Math.abs(y-frame.y)<1.8)return;
  if(!gl&&!failed)try{createGL()}catch(e){console.warn(e.message);fallbackMode()}
  if(!zone||zone.key!==key||x-dx/2-zone.left<64||zone.left+zone.width-x-dx/2<64||y-dy/2-zone.top<64||zone.top+zone.height-y-dy/2<64)
   makeZone(x,y,dx,dy,landmarks,key);
  const canvas=gl?surface:fallback;
  // Only adjust the water surface on persistently slow frames.
  const elapsed=now-lastSea;
  if(!light&&gl&&level===2&&frame&&frame.s===s&&elapsed>.026&&elapsed<.32){
   slow=clip(slow+(elapsed>.073?1:-1),0,5);
   if(slow===5)light=true
  }
  const res=Math.min(level===2?(light?.60:Math.min(dpr,1.28)):.35,(playing?620:1180)/(s*dx),(playing?620:850)/(s*dy) /* 1E.28 波光着色器像素封顶620 */);
  const pw=Math.ceil(dx*s*res),ph=Math.ceil(dy*s*res);
  if(gl&&helm?.running&&playing&&!peek&&waves(x,y,s,dx,dy,key,pw,ph))return;
  frame?.canvas?.close?.();
  if(canvas.width!==pw||canvas.height!==ph){canvas.width=pw;canvas.height=ph}
  if(gl){
   const g=gl;g.viewport(0,0,pw,ph);g.clearColor(0,0,0,0);g.clear(g.COLOR_BUFFER_BIT);
   g.uniform3f(loc.breeze,flow.u,flow.v,windNow().p);g.uniform2f(loc.span,dx,dy);g.uniform2f(loc.origin,mod(x,120),mod(y,120));
   g.uniform2f(loc.focus,(x-zone.left)/zone.width,(y-zone.top)/zone.height);
   g.uniform2f(loc.field,zone.width,zone.height);g.uniform1f(loc.sec,now);g.uniform1f(loc.detail,level===2?1:0);g.uniform1f(loc.roundView,0); // 1E.25 取消船周圆形淡出
   // Keep the same samples and uniforms. Skip only fully hidden water fragments.
   const box=null; // 1E.33 同上,主线程水面不裁直边
   if(box&&box.left<=box.right){
    const sx=pw/dx,sy=ph/dy;
    const l=clip(Math.floor(pw/2+(box.left-x-4)*sx)-2,0,pw),u=clip(Math.ceil(pw/2+(box.right-x+4)*sx)+2,0,pw);
    const top=clip(Math.floor(ph/2+(box.top-y-4)*sy)-2,0,ph),bottom=clip(Math.ceil(ph/2+(box.bottom-y+4)*sy)+2,0,ph);
    g.enable(g.SCISSOR_TEST);g.scissor(l,ph-bottom,u-l,bottom-top)
   }
   g.drawArrays(g.TRIANGLES,0,3);g.disable(g.SCISSOR_TEST)
  }else soft(x,y,dx,dy,now,landmarks);
  lastSea=now;frame={x,y,dx,dy,s,canvas,key,level,zone,now}
 }
 function lay(c,s,X){
  if(!frame)return;
  const {x,y,dx,dy,canvas}=frame;
  if(x+dx/2<X||x-dx/2>X+W)return;
  c.save();if(x-X-dx/2<0||x-X+dx/2>W||y-dy/2<0||y+dy/2>H){c.beginPath();c.rect(0,0,W,H);c.clip()}c.globalAlpha=clip((s-.68)/.52,0,1);
  c.drawImage(canvas,x-X-dx/2,y-dy/2,dx,dy);
  c.restore()
 }
 function reset(){liveZone=null;clearBitmap();frame?.canvas?.close?.();zone=frame=null;trace=[];stamp=0;showWake=0}
 function bowWave(c,width,vf){ // 1E.34 船头V形破浪:随速度强弱,收帆减弱,停船(vf->0)消失;静态水面也画
  if(vf<.03)return;
  const t=now,reach=width*(.34+.62*vf),spread=width*(.15+.30*vf),bowY=-width*.47;
  c.save();c.translate(w/2,h/2);c.rotate(heading);c.lineCap='round';c.lineJoin='round';
  for(const side of [-1,1]){
   for(let layer=0;layer<3;layer++){
    c.beginPath();
    for(let i=0;i<=14;i++){
     const q=i/14;
     const x=side*(width*.035+spread*q*(.55+.45*q)+layer*width*.028*q)+Math.sin(q*9-t*7+side)*width*.006*vf*q;
     const y=bowY+reach*q+layer*width*.05*q;
     i?c.lineTo(x,y):c.moveTo(x,y)
    }
    c.lineWidth=(layer===0?3.2+4.5*vf:1.6+2.2*vf)*(1-layer*.18);
    c.strokeStyle='rgba('+(layer===0?'252,255,238':'170,245,230')+','+(vf*(layer===0?.82:.38)*(1-layer*.22)).toFixed(3)+')';
    c.stroke()
   }
   const rng=dice(side<0?4101:4102); // 溅沫位置确定性,只随时间明暗,不乱跳
   for(let i=0;i<16;i++){
    const q=rng(),x=side*(width*.04+spread*q*(.55+.45*q)+(rng()-.5)*width*.07),y=bowY+reach*q+(rng()-.5)*width*.06;
    const tw=.55+.45*Math.sin(t*9+i*2.3+side);
    c.beginPath();c.arc(x,y,(0.8+rng()*2.1)*(.5+vf)*tw,0,tau);
    c.fillStyle='rgba(244,255,242,'+(vf*.65*tw).toFixed(3)+')';c.fill()
   }
  }
  c.beginPath();c.ellipse(0,bowY+width*.03,width*(.10+.10*vf),width*(.05+.05*vf),0,0,tau);
  c.lineWidth=2+3*vf;c.strokeStyle='rgba(250,255,240,'+(vf*.55).toFixed(3)+')';c.stroke();
  c.restore()
 }
 function wake(c,x,y,s){
  const vf=SpeedFeel.update(now);
  const prev=trace.at(-1),len=prev?Math.hypot(delta(x,prev.x),y-prev.y):0;
  if(len>8)trace=[];
  if(!trace.length||len>.12)trace.push({x,y,time:now,a:heading,v:vf});
  while(trace.length>340||trace.length>1&&now-trace[0].time>15)trace.shift(); // 1E.34 转弯弧线保留更久
  const dt=clip(now-stamp,0,.2);stamp=now;
  showWake=clip(showWake+(vf>.04?2.6:-.10)*dt,0,1); // 停船后慢慢消散,不瞬间消失
  const width=Yard.length(s);
  if(level&&zone&&showWake>0){
   let trail=[{x:0,y:0,a:heading,d:0,v:vf,age:0}],peakV=vf;
   for(let i=trace.length-1;i>=0;i--){
    const q=trace[i],u=delta(q.x,x)*s,v=(q.y-y)*s,last=trail.at(-1);
    const d=last.d+Math.hypot(u-last.x,v-last.y);if(d>width*2.45)break;
    if(d>last.d+.3){trail.push({x:u,y:v,a:q.a,d,v:q.v??vf,age:now-q.time});if((q.v??vf)>peakV)peakV=q.v??vf}
   }
   const cap=width*(.65+1.55*Math.max(vf,peakV*.92)); // 1E.34 尾迹随速度变长(旧上限1.42倍船长)
   c.save();c.translate(w/2,h/2);c.lineCap='round';c.lineJoin='round';
   const rng=dice(1812),steps=88;
   for(let side of [-1,1]){
    let prevPt=null;
    for(let i=0,k=0;i<=steps;i++){
     const f=i/steps,d=width*.14+cap*f;
     while(k+1<trail.length&&trail[k+1].d<d)k++;
     let q=trail[k],r=trail[k+1]||q;
     const a=q.a,front=clip((1-f)*2,0,1);
     const mix=r===q?0:(d-q.d)/(r.d-q.d),extra=r===q?d-q.d:0;
     const ratio=clip(1-extra/(width*1.20),0,1);
     if(!ratio)break;
     const vSeg=q.v+(r.v-q.v)*mix,ageSeg=q.age+(r.age-q.age)*mix;
     const ageFade=clip(1-ageSeg/(5+7*vSeg),0,1); // 每段按生成时速度定寿命:快时留得久,慢慢散
     if(!ageFade){prevPt=null;continue}
     let breadth=width*(.11+.27*f*(.55+.65*vSeg))+Math.sin(i*.45+side+now*3)*1.1;
     let u=q.x+(r.x-q.x)*mix-extra*Math.sin(a)+side*breadth*Math.cos(a);
     let v=q.y+(r.y-q.y)*mix+extra*Math.cos(a)+side*breadth*Math.sin(a);
     if(!(seaAt(x+u/s,y+v/s)>.5)){prevPt=null;continue}
     const alpha=ratio*showWake*front*(1-f*.55)*ageFade*(.30+.70*vSeg);
     if(prevPt){
      c.beginPath();c.moveTo(prevPt[0],prevPt[1]);c.lineTo(u,v);
      c.lineWidth=(3.5+f*7)*(.65+.65*vSeg);c.strokeStyle='rgba(161,245,232,'+.20*alpha+')';c.stroke();
      c.lineWidth=1.1+1.2*rng();c.strokeStyle='rgba(250,254,232,'+(.38+.50*rng())*alpha+')';c.stroke()
     }
     prevPt=[u,v];
     if(i%2===0)for(let j=0;j<3;j++){
      const radius=.35+rng()*.95,spread=3+f*12;
      c.beginPath();c.arc(u+(rng()-.5)*spread+Math.sin(i+now*2),v+(rng()-.5)*spread+Math.cos(i*2-now),radius,0,tau);
      c.fillStyle='rgba(230,255,242,'+alpha*(.2+.75*rng())+')';c.fill()
     }
    }
   }
   c.restore()
  }
  bowWave(c,width,vf)
 }
 function refreshSea(){
  anim=0;
  if(peek||$('yard').open||$('ashore').open||document.hidden||!level||!ready||globe||mode!=='atlas'||scale<.68||(!playing&&!marksOn))return;
  schedule()
 }
 function animate(){
  if(!helm?.running&&!peek&&!$("yard").open&&!$("ashore").open&&!anim&&level&&lockedTime===null&&!document.hidden&&mode==='atlas'&&!globe&&scale>=.68&&(playing||marksOn))
    anim=setTimeout(refreshSea,level===1?65:48) /* 1E.28 海水动画约20fps,航行插值仍每帧 */
 }
 function set(q){
  clearBitmap();frame?.canvas?.close?.();level=q;light=false;slow=0;frame=null;lastSea=-1000;
  if(anim){clearTimeout(anim);anim=0}
  $('waterMode').value=q;schedule()
 }
 $('waterMode').onchange=e=>{if(e.target.value==='preview'){e.target.value=level;SeaLife.play()}else set(+e.target.value)};
 document.addEventListener('visibilitychange',()=>{if(!document.hidden){trace=[];schedule()}});
 return {prep,lay,wake,reset,animate,set,get stream(){return badWorker?'sync':frame?.bitmap?'thread':waveWorker?'pending':'idle'},get level(){return level},get engine(){return failed?'canvas':gl?'webgl':'idle'}}
})();

const PerfReadout=(()=>{
 let el=null,prev=0,since=0,samples=[];
 window.addEventListener('keydown',e=>{
  if(e.code!=='KeyP'||e.ctrlKey||e.altKey||e.metaKey||e.repeat||e.target.matches('input,textarea'))return;
  if(el){el.remove();el=null;return}
  el=document.createElement('output');el.style.cssText='position:fixed;bottom:6px;right:8px;z-index:80;background:#062131de;color:#eaffed;padding:5px 9px;border-radius:6px;pointer-events:none;font:12px monospace';
  document.body.append(el);el.textContent='正在采样 · P 关闭';since=prev=performance.now();samples=[];schedule()
 });
 function tick(){
   if(!el)return;
   const t=performance.now();if(t-prev>900){samples=[];since=t}else samples.push(t-prev);prev=t;
   if(t-since<950||samples.length<2)return;
   const fps=Math.round(samples.length*1000/(t-since)),sorted=samples.sort((a,b)=>a-b),p95=Math.round(sorted[Math.ceil(.95*samples.length)-1]);
   el.textContent=(peek?'地图':!helm?.running?'停船':Ocean.stream==='thread'?'后台海水':Ocean.level?'同步海水':'静水')+' · '+fps+' 帧/秒 · P95 '+p95+' ms · P 关闭';
   samples=[];since=t
 }
 return {tick}
})();
let drawId=0;function draw(){drawId++;pending=false;PerfReadout.tick();Grove.tick();if(!ready)return;hits=[];clamp();Ocean.animate();if(playing&&earthView){earthDraw();$('pct').innerText='地球';return}if(playing&&peek&&globe){ball();$('pct').innerText='星球';return}if(playing&&peek){plane();textIf('fixText','本船 · '+Coord.fmt(view.selfShip.x,view.selfShip.y,W,H));$('pct').innerText=z.toFixed(1)+'×';return}if(playing){fogView();$('pct').innerText=z.toFixed(1)+'×';$('tips').innerText='拖动看图 · 船周清晰 · 地图未探索深蓝迷雾遮蔽';return}
 $('tips').textContent='单击放大居中 · 拖动平移 · 点港查看';
 if(globe)ball();else{plane();siteNotes();aim()}
 for(let id of ['atlas','climate','coast','ball','ports','water','routes','trial']){$(id).classList.toggle('on',id==='ball'?globe:id==='trial'?marksOn&&mode==='atlas'&&!globe:id in show?show[id]&&(id!=='water'||mode!=='coast'):mode===id)}
 $('pct').textContent=(globe?ballZoom:z).toFixed(1)+'×';$('testHint').hidden=true;$('legend').hidden=false;
 $('legend').innerHTML=globe?'星球 · 红旗为本船 · 未探索为迷雾':mode==='climate'?['冰雪','山地','寒凉','干旱','暖湿','温和'].map((s,i)=>'<i style="background:#'+['e2f1f4','9f8391','74abb2','e8af59','299269','aac371'][i]+'"></i>'+s).join(''):mode==='coast'?'固定海岸 · 原始坐标':!marksOn?'地形底图 · 已隐藏素材层':active==='bay'||active==='near'?'<b>'+seedName()+'</b>　'+sites.filter(m=>L.sites[m[4]].zoneId==='ZONE_01').map(m=>L.sites[m[4]].name).join(' · '):'<b>海图</b>　只显示已探索与已知地点 · 红旗为本船';
}
function select(id,go=false){if(playing)return;if(!isKnown(id))return;if(!data.ports[id])return siteCard(id);let p=data.ports[id];if(go){cx=p.x;cy=p.y;active='manual';trial=false;if(!globe){z=Math.max(z,3);if(id===data.home||id==='PORT_002')cy-=28}clamp()}
 selected=id;let b=$('info');b.hidden=false;b.innerHTML='<button class="x" title="关闭">×</button><h2>'+p.name+'</h2>海图坐标　'+p.x+' · '+p.y+'<br><small>点下方港口，沿航线跳转</small>';
 for(let l of data.legs.filter(l=>[l.start,l.end].includes(id))){let next=l.start===id?l.end:l.start;if(!isKnown(next))continue;B=document.createElement('button');B.innerHTML='→ '+data.ports[next].name+'　'+l.calibration+' 海日　<small>'+l.id+'</small>';B.onclick=()=>select(next,true);b.append(B)}
 b.insertAdjacentHTML('beforeend','<small>仅为航程校准值，实际用时随航速变化。</small>');b.firstChild.onclick=()=>{clear();schedule()};schedule()}
for(let id of ['atlas','climate','coast'])$(id).onclick=()=>{mode=id;trial=false;schedule()};
$('ball').onclick=()=>{clear();trial=false;globe=!globe;active='manual';ballZoom=1;if(globe&&view&&view.selfShip){cx=view.selfShip.x;cy=view.selfShip.y}clamp();schedule()};
for(let id of ['routes','ports','water'])$(id).onclick=()=>{if(id==='water'&&mode==='coast'){mode='atlas';show.water=true}else show[id]=!show[id];clear();schedule()};
for(let id of ['all','bay','edge'])$(id).onclick=()=>{locate(id)};
$('trial').onclick=()=>{if(trial){trial=false;active='manual';schedule()}else {mode='atlas';locate('trial')}};
$('plus').onclick=()=>zoom(1.5);$('minus').onclick=()=>zoom(1/1.5);$('reset').onclick=()=>locate('all');
cv.onwheel=e=>{e.preventDefault();zoom(Math.exp(-clip(e.deltaY,-200,200)*.0025),e.offsetX,e.offsetY)};
let fingers=new Map(),drag=0;
// Ignore a small amount of hand movement while setting a bearing.
function dragLimit(e){return playing&&!peek?(e.pointerType==='touch'?30:24):5}
function span(){let [a,b]=[...fingers.values()];return b?Math.hypot(b.x-a.x,b.y-a.y):0}
cv.onpointerdown=e=>{
 if(e.button!==0)return;
 cv.setPointerCapture(e.pointerId);fingers.set(e.pointerId,{x:e.offsetX,y:e.offsetY,ox:e.offsetX,oy:e.offsetY});
 drag=fingers.size>1?10:0;
 if(fingers.size>1)for(const p of fingers.values())p.pinch=true
};
cv.onpointermove=e=>{
 const p=fingers.get(e.pointerId);if(!p)return;
 if(p.pinch&&fingers.size===1)return;
 let dx=e.offsetX-p.x,dy=e.offsetY-p.y,o=span();
 if(fingers.size===1&&drag<=5){
   const totalX=e.offsetX-p.ox,totalY=e.offsetY-p.oy,dist=Math.hypot(totalX,totalY),limit=dragLimit(e);
   if(dist<=limit)return;
   drag=6;dx=totalX*(1-limit/dist);dy=totalY*(1-limit/dist)
 }
 p.x=e.offsetX;p.y=e.offsetY;
 if(fingers.size===1)shift(dx,dy);
 else if(o>1){let [a,b]=[...fingers.values()];zoom(span()/o,(a.x+b.x)/2,(a.y+b.y)/2)}
};
cv.onpointercancel=cv.onlostpointercapture=e=>{fingers.delete(e.pointerId);if(!fingers.size)drag=0};
cv.onpointerup=e=>{
 const p=fingers.get(e.pointerId);if(!p)return;fingers.delete(e.pointerId);
 if(p.pinch||drag>5||fingers.size)return;
 const x=e.offsetX,y=e.offsetY;
 const tapDist=Math.hypot(x-p.ox,y-p.oy),tapLimit=dragLimit(e);
 if(tapDist>tapLimit){shift((x-p.ox)*(1-tapLimit/tapDist),(y-p.oy)*(1-tapLimit/tapDist));return}
 const t=hits.filter(a=>a.r?Math.hypot(a.x-x,a.y-y)<a.r:Math.abs(a.x-x)<a.bw/2&&Math.abs(a.y-y)<a.bh/2).sort((a,b)=>Math.hypot(a.x-x,a.y-y)-Math.hypot(b.x-x,b.y-y))[0];chartClick(x,y,t)
};
window.onkeydown=e=>{
 if($('yard').open||$('ashore').open||$('watch').open)return;
 if(peek){
   if(['Escape','Home'].includes(e.key)||e.code==='Space'&&!e.target.matches('button,select')){
    e.preventDefault();if(!e.repeat)endPeek();return
   }
   if(e.target.matches('select'))return;
   if(e.key.startsWith('Arrow')){e.preventDefault();shift(e.key==='ArrowRight'?-85:e.key==='ArrowLeft'?85:0,e.key==='ArrowUp'?85:e.key==='ArrowDown'?-85:0)}
   if('+=-'.includes(e.key))zoom(e.key==='-'?.8:1.25);
   return
 }
 if(playing&&helm&&!e.target.matches('input,select')){
  if(e.code==='Space'){e.preventDefault();if(!e.repeat)toggleHelm();return}
  if(['ArrowLeft','ArrowRight','KeyA','KeyD'].includes(e.code)){e.preventDefault();order(helm.target+(['ArrowLeft','KeyA'].includes(e.code)?-5:5));return}
 }
 if(e.key==='Escape'){clear();schedule()}if($('book').open||e.target.matches('input,select'))return;if(e.key==='Home'){if(playing)toShip();else locate('all')}if('+=-'.includes(e.key))zoom(e.key==='-'?.8:1.25);if(e.key.startsWith('Arrow')){e.preventDefault();shift(e.key==='ArrowRight'?-75:e.key==='ArrowLeft'?75:0,e.key==='ArrowUp'?75:e.key==='ArrowDown'?-75:0)}};
// 地图拼装试验。固定航段来自 chart02-1。每个局保留最后生成的布局与观测。
// 船长试舵和原跟船试航使用不同会话。方位以正北为零，顺时针为正。
let helm=null,freeTemp='',routeTemp='',lastTick=0,fraction=0,raf=0,steerPointer=null;
// 1E.26 迷雾匀速推进：记录最近一步的位移，绘制时按 fraction（下一步的完成比例）连续插值船位/相机/揭示圈，逻辑步进不变。
let sailDelta={dx:0,dy:0};
// 1E.11. Distances use the new base speed. Rig.speed is still a
// dimensionless factor, so previous saves keep their trim and inertia.
const BASE_SAIL_SPEED = data.baseSpeed; // map cells per game hour at neutral trim
const DEG=Math.PI/180,stepCount=16,helmSlot='sealord.chart.helm.1e7',rateList=[1,2,4,8];
const bearing=a=>mod(a,360),errorAngle=(to,from)=>mod(to-from+180,360)-180;
const degrees=a=>String(bearing(Math.round(a))).padStart(3,'0')+'°';
const cardinal=a=>['北','北偏东','东北','东偏北','东','东偏南','东南','南偏东','南','南偏西','西南','西偏南','西','西偏北','西北','北偏西'][Math.round(bearing(a)/22.5)%16];
function textIf(id,s){if($(id).textContent!==s)$(id).textContent=s}
function fmtHours(t){const mins=Math.floor(t*60);return Math.floor(mins/60)+'时'+String(mins%60).padStart(2,'0')+'分'}
function roseDraw(){
 const c=$('rose').getContext('2d'),a=helm.angle*DEG,t=helm.target*DEG;
 c.save();c.setTransform(2.4,0,0,2.4,252,252);c.clearRect(-105,-105,210,210);
 function ring(r,color,l,fill){c.beginPath();c.arc(0,0,r,0,tau);if(fill){c.fillStyle=fill;c.fill()}c.lineWidth=l;c.strokeStyle=color;c.stroke()}
 function kite(p,color){c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fillStyle=color;c.fill()}
 const g=c.createRadialGradient(-16,-24,3,0,0,100);g.addColorStop(0,'#205265');g.addColorStop(1,'#061d2a');
 ring(100,'#ae8d58',1,'#061e2b');ring(96,'#e6cd94',1.4,g);ring(78,'#a18c604d',1);ring(57,'#80c3c24a',.7);
 for(let j=0;j<72;j++){
  c.save();c.rotate(j*tau/72);c.strokeStyle=j%9===0?'#ffe6ad':j%3===0?'#bfb895':'#607b7d';c.lineWidth=j%9===0?1.6:.9;
  c.beginPath();c.moveTo(0,-92);c.lineTo(0,j%9===0?-80:j%3===0?-84:-88);c.stroke();
  if(j%9===0){kite([[0,-51],[-5,0],[0,-5],[5,0]],'#d5d8b023')}
  c.restore()
 }
 c.textAlign='center';c.textBaseline='middle';
 for(let j=0;j<8;j++){c.font=j%2?'10px sans-serif':'bold 15px sans-serif';c.fillStyle=j===0?'#ff9477':j%2?'#9eb6b4':'#ffedc4';c.fillText(['北','东北','东','东南','南','西南','西','西北'][j],67*Math.sin(j*pi/4),-67*Math.cos(j*pi/4))}
 c.save();c.rotate(t);kite([[0,-81],[-7,-93],[0,-101],[7,-93]],'#ffc566');c.strokeStyle='#ffca67';c.lineWidth=1.6;c.setLineDash([4,4]);c.beginPath();c.moveTo(0,-12);c.lineTo(0,-56);c.stroke();c.restore();
 c.save();c.rotate(a);kite([[0,-54],[-9,4],[0,0],[9,4]],'#8effed');kite([[0,-54],[0,0],[9,4]],'#34b9bc');kite([[-7,0],[0,36],[7,0]],'#6d9496');c.restore();
 ring(8,'#ffe4aa',1.7,'#113646');ring(3,'#c7a265',1,'#f7cd82');c.restore()
}
function rig(){
 return helm.rig??={sails:true,speed:1,anchor:false,port:'',pilot:null,landed:'',visits:[],vessel:2,damage:0,fleet:[],nav:null}
}
function shipSpec(){return SHIP_SPECS[helm?.rig?.vessel??2]||SHIP_SPECS[2]}
function checkRig(g,q){
 checkBerth(g,q);
 if(typeof g.anchor!=='boolean'||typeof g.sails!=='boolean'||!Number.isFinite(g.speed)||g.speed<0||g.speed>2||typeof g.port!=='string'||!Array.isArray(g.visits)||g.visits.some(id=>!Object.hasOwn(data.ports,id))||(g.anchor&&g.sails))throw Error();
 // 1E.14 新字段可选，旧存档缺省补齐
 if(g.vessel===undefined)g.vessel=2; if(g.damage===undefined)g.damage=0; if(g.fleet===undefined)g.fleet=[]; if(g.nav===undefined)g.nav=null;
 if(![0,1,2].includes(g.vessel)||!Number.isFinite(g.damage)||g.damage<0||g.damage>1||!Array.isArray(g.fleet))throw Error();
 if(g.nav!==null&&(!Number.isFinite(g.nav.x)||!Number.isFinite(g.nav.y)||g.nav.y<0||g.nav.y>H))throw Error();
}
function nearby(){
 const {x,y}=view.selfShip,r=view.liveVision.radius,dist=p=>Math.hypot(delta(p.x,x),p.y-y);
 const ports=Object.entries(data.ports).filter(([id,p])=>known(id)&&dist(p)<=Math.min(24,r)).sort((a,b)=>dist(a[1])-dist(b[1]));
 const site=Object.values(L.sites).filter(p=>known(p.id)&&dist(p)-p.radius<=Math.min(r,16)).sort((a,b)=>dist(a)-dist(b))[0];
 let shore=Infinity,edge;
 for(const l of mainland){
  if(y<l.top-r||y>l.bottom+r)continue;
  const sx=x>l.right+r?x-W:x;
  if(sx<l.left-r||sx>l.right+r)continue;
  let j=l.ring.length-1;
  for(let i=0;i<l.ring.length;j=i++){
   let [a,b]=l.ring[j],[u,v]=l.ring[i],dx=u-a,dy=v-b;
   let t=clip(((sx-a)*dx+(y-b)*dy)/(dx*dx+dy*dy||1),0,1);
   let d=Math.hypot(sx-a-dx*t,y-b-dy*t);
   if(d<shore&&d<=r){shore=d;edge=[mod(a+dx*t),b+dy*t]}
  }
 }
 const id=ports[0]?.[0],reef=site?.kind==='reef',gap=site?dist(site)-site.radius:Infinity;
 return {id,site,reef,edge,shore,gap,portDist:id?dist(data.ports[id]):Infinity,canAnchor:!reef&&(!!id||gap<16||shore<=24)}
}
function velocity(mid,g,b){
 const drift=g.sails?0:(1-g.speed)*.12*b.p;
 const k=BASE_SAIL_SPEED*shipSpec().speed*damageFactor(g.damage);
 return [k*(Math.sin(mid)*g.speed+b.x*drift),
         k*(-Math.cos(mid)*g.speed+b.y*drift)]
}
function motion(mid){
 const g=rig(),b=windNow();
 if(g.sails)g.speed+=clip(targetSpeed(mid)-g.speed,-.045,.045);
 else g.speed=Math.max(0,g.speed-.057);
 return velocity(mid,g,b)
}
function stillHours(n){
 const f=helm,p=S.worldTruth.ships.SHIP_001;
 f.ticks+=n*16;observe(p.u,p.y,Math.floor(f.ticks/16));view=FogSystem.getPlayerView(S,S.actorId,true);
 instruments();schedule()
}
// Bearings are clockwise from true north. Track the unwrapped ship coordinate.
const relX=(x,u)=>mod(x-u+W/2,W)-W/2;
function pier(id,out=false){
 const p=data.ports[id];
 return out?(p.approaches.B01||Object.values(p.approaches)[0]):p.berth
}
function checkBerth(g,q){
 const ship=q.ship.worldTruth.ships.SHIP_001;
 if(g.port){
  if(!Object.hasOwn(data.ports,g.port)||g.pilot||g.anchor||g.sails)throw Error();
  let [x,y]=pier(g.port);
  if(Math.hypot(relX(x,ship.u),y-ship.y)>.001)throw Error()
 }
 if(g.pilot){
  const {id,out}=g.pilot;
  if(!Object.hasOwn(data.ports,id)||typeof out!=='boolean'||g.anchor||!q.ship.knowledge.H01.places[id])throw Error();
  const [x,y]=pier(id,out);
  if(Math.hypot(relX(x,ship.u),y-ship.y)>26)throw Error()
 }
}
function safeLeg(x,y){
 const p=view.selfShip,dx=relX(x,p.x),dy=y-p.y,n=Math.max(1,Math.ceil(Math.hypot(dx,dy)*4));
 for(let j=1;j<=n;j++)if(blocked(p.x+dx*j/n,p.y+dy*j/n))return false;
 return true
}
function goPilot(id,out){
 const g=rig();if(g.anchor||g.pilot||!id||!known(id)||(out?g.port!==id:nearby().id!==id))return;
 const [x,y]=pier(id,out);
 if(!safeLeg(x,y))return notify('前方有阻挡，请先绕到港口水道再靠港');
 stopHelm();g.pilot={id,out};g.port='';g.sails=false;g.speed=0;
 if(Math.hypot(relX(x,view.selfShip.x),y-view.selfShip.y)<.001)finishPilot();
 else toggleHelm()
}
function finishPilot(){
 const g=rig(),{id,out}=g.pilot;g.pilot=null;
 g.port=out?'':id;g.sails=false;g.speed=0;
 if(!out){
  if(!g.visits.includes(id))g.visits.push(id);
  const rec=S.knowledge.H01.places[id];rec.sourceId='DOCK';rec.depthSurveyed=true;
 }
 view=FogSystem.getPlayerView(S,S.actorId,true);
 stopHelm();helm.reason=out?'已出港':'已靠泊';instruments();schedule();
 notify(out?'已驶出水道，选择航向后扬帆':data.ports[id].name+' · 已系缆，可以下船')
}
function pilotStep(steps){
 const g=rig(),p=S.worldTruth.ships.SHIP_001,f=helm,[x,y]=pier(g.pilot.id,g.pilot.out);
 let done=false;
 for(let i=0;i<steps;i++){
  const dx=relX(x,p.u),dy=y-p.y,d=Math.hypot(dx,dy);
  if(d<.00001){done=true;break}
  const dir=bearing(Math.atan2(dx,-dy)/DEG),speed=BASE_SAIL_SPEED*shipSpec().speed*damageFactor(g.damage)*clip(.35+.075*d,.35,1.15),m=Math.min(speed/stepCount,d),u=p.u+dx*m/d,v=p.y+dy*m/d;
  if(blocked((p.u+u)/2,(p.y+v)/2)||blocked(u,v)){g.pilot=null;stopHelm('水道遇阻');notify('进出港中断，请调整方向');break}
  f.angle=f.target=dir;heading=p.heading=dir*DEG;
  f.ticks++;f.distance+=m;sailDelta={dx:u-p.u,dy:v-p.y};observe(u,v,Math.floor(f.ticks/16));p.u=u;
  if(f.ticks%16)S.knowledge.H01.tracks.pop();
  if(m>=d){done=true;break}
 }
 view=FogSystem.getPlayerView(S,S.actorId,true);if(!peek){cx=view.selfShip.x;cy=view.selfShip.y}
 if(done)finishPilot();else instruments();schedule()
}
function pilotLine(c){
 const g=rig();if(!g.pilot)return;
 let [x,y]=pier(g.pilot.id,g.pilot.out);
 c.save();c.translate(w/2,h/2);c.strokeStyle='#ffdf89';c.lineWidth=2;
 const a=relX(x,view.selfShip.x)*scale,b=(y-view.selfShip.y)*scale;
 c.setLineDash([4,6]);c.beginPath();c.moveTo(0,0);c.lineTo(a,b);c.stroke();c.setLineDash([]);c.beginPath();c.arc(a,b,8,0,tau);c.stroke();c.restore()
}
// Trial shore tags are stable in map coordinates. New islands keep their own services.
function shoreInfo(n){
 if(n.reef)return {note:'礁石密集 · 禁止落锚和登陆'};
 if(n.id)return {note:data.ports[n.id].name+' · 泊位 '+n.portDist.toFixed(1)+' 格'};
 let title='',zone='';
 if(n.gap<14&&n.site?.services.berth){title=n.site.name;zone=n.site.kind}
 else if(n.shore<=14){
  const [x,y]=n.edge,band=mod(Math.floor(x/42)+Math.floor(y/60),5);
  if(band===0)return {note:'陡崖 · 这里没有登岸小径'};
  zone='beach';title=band===1?'避风湾':'浅沙滩'
 }
 if(!title)return {note:n.canAnchor?'可落锚 · 小艇需要更靠近岸边':'外海 · 未发现合适锚地'};
 if(view.liveVision.weather==='fog')return {note:'浓雾 · 暂停放艇，可落锚等待'};
 if(windNow().p>1.14)return {note:'浪高 · 暂停放艇，可落锚等风'};
 return {title,zone,note:title+(rig().anchor?' · 小艇就绪':' · 落锚后可乘艇')}
}
function coastUI(g,n){
 const btn=$('moor'),i=shoreInfo(n);
 btn.hidden=false;btn.disabled=false;
 textIf('depth',i.note);if(g.anchor&&!i.title&&!n.id)textIf('depth',i.note.replace('可落锚','已落锚'));
 if(g.pilot){
  const verb=g.pilot.out?'离港':'靠港';
  textIf('situation',helm.running?verb+'中':'引航暂停');textIf('air',data.ports[g.pilot.id].name+' · 港内引航');
  textIf('go',helm.running?'暂停':'继续引航');textIf('moor','取消引航');
  textIf('deckhint','沿金线进出泊位 · 可暂停或取消');textIf('depth','引航自动控速 · 保留定时余量')
 }else if(g.port){
  textIf('go','已系缆');textIf('situation','已靠泊');textIf('air',data.ports[g.port].name+' · 码头泊位');
  textIf('moor','下船');textIf('deckhint','下船查看港口，或点击离港驶出水道');
  textIf('iron','离港');$('iron').disabled=false;textIf('depth','已安全停泊 · 可等风或下船')
 }else if(n.id){
  textIf('moor',g.anchor?'起锚后靠港':'靠港 · '+data.ports[n.id].name);btn.disabled=g.anchor;
  if(!g.anchor)textIf('deckhint',!g.sails&&!helm.running?'点「扬帆」出发，或点「靠港」返回':'轻点定向 · 拖动看图 · 点「靠港」系缆')
 }else if(i.title){
  textIf('moor','乘艇上岸');btn.disabled=!g.anchor
 }else btn.hidden=true
}

$('moor').onclick=()=>{
 const g=rig(),n=nearby();
 if(g.pilot){g.pilot=null;stopHelm('取消引航');instruments();return}
 if(g.port)return stepAshore(data.ports[g.port].name,'port');
 if(n.id&&!g.anchor)return goPilot(n.id,false);
 const i=shoreInfo(n);if(g.anchor&&i.title)stepAshore(i.title,i.zone)
};
function gangway(c){
 const id=rig().port;if(!id||!(id===data.home||id==='PORT_002'))return;
 c.save();c.translate(w/2,h/2);
 const k=scale,top=-(id===data.home?18:45)*k;
 c.fillStyle='#573d29';c.fillRect(-2.5*k,top,5*k,-top-4);
 for(let y=top;y<-6;y+=1.35*k){c.fillStyle=(Math.floor(y/k)%2?'#ad7945':'#c09560');c.fillRect(-2.4*k,y,k*4.8,k*1.19)}
 c.strokeStyle='#624226';c.lineWidth=1.6;
 for(let i of [-1,1]){c.beginPath();c.moveTo(i*2*k,-4*k);c.lineTo(i*14,1);c.stroke()}
 c.restore()
}
const Quay=(()=>{
 const cv=$('quayCanvas'),c=cv.getContext('2d');
 let night=false,labels=true,port,title,scene,actor,spots=[],dest,frame,prev,log,stop,random;
 function box(x,y,w,h,fill){c.fillStyle=fill;c.fillRect(x,y,w,h)}
 function oval(x,y,w,h,fill){c.fillStyle=fill;c.beginPath();c.ellipse(x,y,w,h,0,0,tau);c.fill()}
 function line(x,y,u,v,col,w=1){c.strokeStyle=col;c.lineWidth=w;c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke()}
 function poly(pts,fill){c.beginPath();pts.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fillStyle=fill;c.fill()}
 function wash(y,z,a,b){const g=c.createLinearGradient(0,y,0,z);g.addColorStop(0,a);g.addColorStop(1,b);return g}
 function light(x,y){
  if(night){let g=c.createRadialGradient(x,y,1,x,y,67);g.addColorStop(0,'#ffb942aa');g.addColorStop(1,'#ff9e2f00');box(x-67,y-67,134,134,g)}
  oval(x,y,6,9,night?'#ffdd77':'#c84321');box(x-5,y-10,10,3,'#5b2b20');box(x-5,y+8,10,3,'#612a19')
 }
 function crate(x,y,n){
  for(let i=0;i<n;i++){let xx=x+i*27,yy=y+4*(i%2);
   box(xx,yy,26,22,'#654126');box(xx+2,yy+2,22,17,'#ab7942');line(xx+3,yy+3,xx+22,yy+18,'#e0ac60',3);
   poly([[xx,yy],[xx+6,yy-6],[xx+31,yy-6],[xx+26,yy]],'#d49e59');poly([[xx+26,yy],[xx+31,yy-6],[xx+31,yy+15],[xx+26,yy+22]],'#503622')
  }
 }
 function building(x,y,w,gov){
  c.save();c.translate(x,y);
  let l=-w/2,h=gov?-111:-89;
  poly([[l,0],[l+w,0],[l+w+53,23],[l+32,19]],'#442f2055');
  box(l,h,w,-h,gov?'#e1c897':'#956037');
  for(let j=l;j<w/2;j+=9)line(j,h,j,0,gov?'#73533725':'#67391986',1.4);
  box(l-6,-8,w+12,9,'#72533c');box(l-9,-3,w+18,8,'#a08863');
  for(let i of [-1,1]){
   let u=i*w*.313;
   box(u-26,h+34,52,39,'#422c20');box(u-22,h+38,44,31,night?'#ffc25a':'#637375');
   for(let k=-18;k<=18;k+=9)box(u+k,h+36,3,34,'#4f3328');
   box(u-23,h+50,46,3,'#4f3328');box(i*42-5,h,10,-h,'#683429');
   box(i*(w/2-6)-5,h,10,-h,'#573323')
  }
  box(-31,-60,62,60,'#422d21');box(-25,-57,50,57,gov?'#772f21':'#211e17');
  if(gov){line(0,-56,0,-1,'#2c2620',2);for(let i of [-1,1])oval(i*6,-29,3,3,'#e9c576')}
  else crate(-17,-21,1);
  box(l,h,w,19,'#2f211e66');
  function roof(y,width,rise){
   let u=width*.5,t=gov?35:18;
   poly([[-u-8,y-5],[-u+t,y-rise],[u-t,y-rise],[u+8,y-5],[u,y+6],[-u,y+6]],wash(y-rise,y,gov?'#55767a':'#ab7540',gov?'#203940':'#583322'));
   for(let k=-u;k<=u;k+=6)line(k*(u-t)/u,y-rise,k,y,'#ffecb542',1.4);
   for(let j=7;j<rise;j+=8)line(-u+(rise-j)*t/rise,y-rise+j,u-(rise-j)*t/rise,y-rise+j,'#211f1d52',1.8);
   line(-u-5,y,u+5,y,'#402d21',6);line(-u-5,y-2,u+5,y-2,'#c69e69',1.6);
   line(-u+t-5,y-rise,u-t+5,y-rise,'#513d2f',6);line(-u+t-5,y-rise-2,u-t+5,y-rise-2,'#c4ab78',1.7)
  }
  if(gov){box(-83,h-39,166,39,'#ad6842');roof(h-36,217,38);for(let i=-3;i<=3;i++)box(i*21-6,h-30,12,19,'#433026')}
  roof(h,w+24,gov?27:54);
  if(gov){for(let i of [-1,1]){line(i*66,h,i*66,h+22,'#302921',2);light(i*66,h+24)}}
  else{crate(l-8,-15,3);crate(l+8,-35,2);crate(w/2-39,-13,2)}
  for(let i=0;i<3;i++)box(-35-i*5,i*4,70+i*10,4,['#816044','#cab891','#947f61'][i]);
  c.restore()
 }
 function human(x,y,col,face,walking){
  c.save();c.translate(x,y);let d=walking?Math.sin(performance.now()*.021)*4:0;
  oval(0,1,13,4,'#392e2860');
  for(let i of [-1,1]){
   line(3*i,-17,i*(4+d),0,'#322b24',5);
   line(i*6,-29,i*(9-d*.4),-18,'#492f25',6);oval(i*(9-d*.4),-17,2.5,3,'#d59860')
  }
  poly([[-7,-32],[7,-32],[10,-10],[-10,-10]],col);box(-8,-21,16,3,'#deb773');
  oval(0,-37,7,8,'#d9985e');oval(0,-42,8,5,'#412c21');
  if(face===1){oval(0,-40,13,3,'#bc8444');poly([[-10,-41],[0,-49],[11,-41]],'#e0bf73')}
  if(face===2){box(-8,-43,16,5,'#183641');box(-12,-42,24,2,'#162a32')}
  if(!face){box(-8,-42,16,3,'#a94029');line(6,-41,14,-38,'#ad4226',3)}
  c.restore()
 }
 function landscape(){
  c.setTransform(1.5,0,0,1.5,0,0);random=dice(1731+(port?1:2));
  box(0,0,960,430,wash(0,200,'#86c3c8','#ffe5aa'));
  oval(367,68,27,27,'#fff4c9');
  for(let j=0;j<3;j++)for(let x=-15;x<1000;x+=10){
   const y=89+j*27+Math.sin(x/60+j)*19+Math.cos(x/27)*9;
   oval(x,y+40,28,42+random()*13,['#8eae9e','#648c77','#4d7358'][j])
  }
  box(0,176,960,218,wash(176,329,'#967d51','#e1c28c'));
  for(let i=0;i<120;i++){
   let x=random()*960;Grove.rooted(c,x,192+random()*24,44+random()*60,1,i)
  }
  if(port){
   for(let row=0;row<11;row++)for(let x=(row%2)*25-60;x<960;x+=49)
    box(x,225+row*11,48,10,['#c8ad81','#b79a70','#c1a57e','#cdb185'][Math.floor(random()*4)]);
   building(204,228,252,false);building(743,223,251,true);
   paint(c,22,464,158,151);crate(318,245,3);crate(334,226,1);crate(77,277,2);
   for(let x of [50,394,576,907]){
    line(x,245,x,145,'#473b2a',5);line(x-15,149,x+15,149,'#5e3927',4);light(x+11,164)
   }
  }else{
   for(let i=0;i<115;i++){
    let x=random()*960;Grove.rooted(c,x,190+random()*96,6+random()*21,0,i)
   }
   for(let x of [80,180,735,840,908])Grove.rooted(c,x,266,120+random()*75,1,x);
   if(scene==='water_island'||scene==='hidden_port'){oval(276,263,88,17,'#846a47');oval(276,260,80,14,'#6cc8b4')}
  }
  for(let i=0;i<1800;i++){let x=random()*960,y=230+random()*105;box(x,y,random()*3,1,'#402a1830')}
  for(let i=0;i<=32;i++){let x=i*30;box(x,335,30,25,'#5e4938');box(x,335,29,6,'#99805e')}
  box(0,port?359:337,960,105,wash(344,430,'#53b2ad','#135368'));
  for(let i=0;i<250;i++){
   let y=(port?360:337)+random()*95,x=random()*960;
   line(x,y,x+random()*40,y-1,'#cff9e859',random()*1.7)
  }
  if(port){
   for(let i=0;i<12;i++){box(408,325+i*9,144,9,'#583821');box(410,325+i*9,140,8,i%2?'#ac764c':'#c89157')}
   for(let x of [410,550])for(let y of [332,385,421]){box(x-6,y-18,12,23,'#5a3926');oval(x,y-18,7,4,'#c89558')}
  }
  c.save();c.translate(port?682:493,388);c.rotate(pi/2);Yard.draw(c,port?256:198,undefined,undefined,false,pi/2,true,0);c.restore();
  if(night){box(0,0,960,430,'#081c43a3');for(let i=0;i<55;i++)oval(random()*960,random()*73,1,.8,'#ffeeac');
   if(port)for(let x of [61,405,587,918,677,809])light(x,x===677||x===809?136:164)
  }
  if(port){human(429,266,'#95502f',1,false);human(776,251,'#374955',2,false)}
  if(labels)for(let [label,x,y] of spots){
   const ww=label.length*19+26;
   box(x-ww/2,y-82,ww,29,'#0a2930ee');box(x-ww/2,y-82,ww,1,'#deb976');
   c.font='bold 16px sans-serif';c.fillStyle='#ffe0a2';c.textAlign='center';c.fillText(label,x,y-61)
  }
 }
 let base=document.createElement('canvas');base.width=cv.width;base.height=cv.height;
 function redraw(){landscape();base.getContext('2d').drawImage(cv,0,0);paintFrame()}
 function paintFrame(){
  c.setTransform(1.5,0,0,1.5,0,0);c.drawImage(base,0,0,960,430);
  if(dest){c.strokeStyle='#ffefb4';c.lineWidth=2;c.beginPath();c.ellipse(dest.x,dest.y,13,5,0,0,tau);c.stroke()}
  oval(actor.x,actor.y+1,16,6,'#a4fff3bb');human(actor.x,actor.y,'#207e82',0,!!dest)
 }
 function animate(now){
  let dx=dest.x-actor.x,dy=dest.y-actor.y,d=Math.hypot(dx,dy),step=Math.min(24,(now-prev)*.36);prev=now;
  if(d<=step){actor={x:dest.x,y:dest.y};log(dest.say);dest=null;paintFrame();return}
  actor.x+=dx/d*step;actor.y+=dy/d*step;paintFrame();frame=requestAnimationFrame(animate)
 }
 function walk(x,y,say){cancelAnimationFrame(frame);dest={x,y,say};prev=performance.now();log('沿岸步行中…');frame=requestAnimationFrame(animate)}
 function open(isPort,name,kind,msg,add){
  port=isPort;scene=kind;title=name;log=msg;actor={x:480,y:port?345:316};dest=null;night=false;labels=true;
  const home=rig().port===data.home,second=rig().port==='PORT_002';
  textIf('nightView','预览夜景');textIf('signs','隐藏地名');
  spots=port?[
    ['货栈',204,257,second?'盐包已经捆好。装船前，先去关署核对货单。':'货栈门前堆着木箱。现在可以认路，交易还没开放。'],
    ['船长',455,274,home?'船长说：“出港以后往东走，沿这条水道能到盐灯埠。雾起来就减帆。”':second?'船长说：“苇湾在西面。看准罗盘，留心风向。”':'船长说：“等风向合适再离港，别贪快。”'],
    ['关署',741,252,'值守的书吏正在查船册。下船前的泊位已经登记。']
  ]:[['察看水源',276,295,kind==='water_island'||kind==='hidden_port'?'岩缝下有一处淡泉。':'岸边只有咸水，没有找到淡泉。'],['察看海面',699,304,'母船仍停在原来的锚地，回去后可起锚续航。']];
  $('bankOps').replaceChildren();
  for(let [label,x,y,say] of spots)add(label,()=>walk(x,y,say));
  log(port?'浅青圈是你。点地面走动，点建筑或船长走近交谈。':'乘艇往返计 1 游戏小时。点岸边走动，或查看水源。');
  cv.onclick=e=>{
   const r=cv.getBoundingClientRect(),x=(e.clientX-r.left)*960/r.width,y=(e.clientY-r.top)*430/r.height;
   if(y>340)return walk(480,port?345:317,'小船就在前面，点「返回船上」回船。');
   const q=spots.find(([,a,b])=>Math.abs(x-a)<(a===455?61:140)&&y<=b+18);
   if(q)walk(q[1],q[2],q[3]);else walk(clip(x,32,928),clip(y,port?260:288,322),'站在岸边，能望见停泊的船。')
  };
  $('nightView').onclick=()=>{night=!night;textIf('nightView',night?'预览白昼':'预览夜景');redraw()};
  $('signs').onclick=()=>{labels=!labels;textIf('signs',labels?'隐藏地名':'显示地名');redraw()};
  redraw()
 }
 return {open,close:()=>{cancelAnimationFrame(frame);dest=null}}
})();
function stepAshore(name,kind){
 stopHelm();
 const port=kind==='port';if(!port)stillHours(1);
 const g=rig();g.landed=name;const msg=s=>textIf('bankMsg',s);
 textIf('placeTitle',name+(port?' · 港街':' · 登陆点'));$('bankOps').replaceChildren();
 const add=(label,fn)=>{const el=document.createElement('button');el.textContent=label;el.onclick=fn;$('bankOps').append(el);return el};
 $('ashore').showModal();Quay.open(port,name,kind,msg,add)
}
$('aboard').onclick=()=>$('ashore').close();
$('ashore').onclose=()=>{Quay.close();if(helm){rig().landed='';instruments();schedule()}};
function shipUI(){
 const g=rig(),n=nearby(),lock=!!(g.anchor||g.port||g.pilot);
 $('cloth').disabled=lock;$('iron').disabled=!!(g.port||g.pilot)||!n.canAnchor&&!g.anchor;
 $('go').disabled=!!(g.anchor||g.port);$('rest').hidden=!(g.anchor||g.port);
 for(let id of ['portTurn','stbdTurn','ahead'])$(id).disabled=lock;
 textIf('cloth',g.sails?'收帆':'扬帆');textIf('iron',g.anchor?'起锚':'落锚');
 textIf('air',g.anchor?'锚泊中 · 船位固定':(g.sails?'帆已张开':g.speed?'收帆减速':'随风漂移')+'　·　'+(helm.running?Math.hypot(...velocity(heading,g,windNow())):0).toFixed(2)+' 格/时');
 textIf('depth',g.anchor?'等候合适风向 · 起锚再扬帆':n.reef?'礁石密集 · 禁止落锚和登陆':n.canAnchor?'近岸水域 · 可落锚':'外海 · 尚未发现合适锚地');
 if(!g.sails&&!g.anchor&&!g.port&&!g.pilot){
  if(!helm.running)textIf('go',g.speed>0?'继续减速':'继续漂移');if(helm.running)textIf('situation',g.speed>0?'减速中':'漂移中');
  textIf('deckhint',helm.running?'已收帆 · 减速后随风漂移':'已暂停 · 可扬帆或恢复漂移')
 }
 if(g.anchor){textIf('go','锚泊中');textIf('situation','已落锚');textIf('deckhint','锚泊中 · 可等风、等雾散或起锚')}
 coastUI(g,n);windDisplay();
}
$('cloth').onclick=()=>{
 const g=rig();if(g.anchor||g.port||g.pilot)return;
 g.sails=!g.sails;
 if(g.sails&&!helm.running)toggleHelm();
 instruments();schedule()
};
$('iron').onclick=()=>{if(rig().port)return goPilot(rig().port,true);
 const g=rig();if(g.port||g.pilot)return;
 if(!g.anchor&&!nearby().canAnchor)return;
 stopHelm();g.anchor=!g.anchor;g.sails=false;g.speed=0;
 helm.reason=g.anchor?'已落锚':'已起锚';instruments();schedule()
};
$('repairBtn').onclick=()=>{const g=rig();if(!g.port||!g.damage)return;
 stopHelm();stillHours(6);g.damage=0;notify(data.ports[g.port].name+' · 修理完成（6 小时），航速恢复');instruments();schedule()};
// Forecast only the same local weather and wind functions used for sailing.
function prediction(dt){
 const h0=helm.ticks/16+dt,b=windNow(h0),fog=h0>=37&&h0<49;
 const course=+$('wantWay').value;
 const dot=Math.cos((course-b.to)*DEG);
 return {h0,fog,b,dot,clear:!fog&&b.p<=1.14,
  label:(fog?'浓雾':b.p>1.14?'浪高':'晴朗')+' · 风吹向'+cardinal(b.to)+' · '+(dot>.45?'顺风':dot<-.45?'逆风':'横风'),
  speed:BASE_SAIL_SPEED*shipSpec().speed*damageFactor(rig().damage)*windFactor(b.p,dot)}
}
function waitPlan(){
 const action=$('wantTime').value,now=prediction(0);
 let n=0,note='';
 if(action==='fair'||action==='calm'){
  const ok=x=>x.clear&&(action==='calm'||x.dot>.45);
  if(ok(now))note='当前已经符合条件，可以直接出发。';
  else{
   for(let i=1;i<=120;i++)if(ok(prediction(i))){n=i;break}
   if(!n)note='未来五日内没有合适时段，可改选等候时长。'
  }
 }else n=Number(action);
 const after=prediction(n),day=1+Math.floor(after.h0/24);
 textIf('nowText','当前'+now.label+'。按试算航向，预计航速 '+now.speed.toFixed(2)+' 格/时。');
 textIf('forecast',note||('到第 '+day+' 天 '+fmtHours(after.h0%24)+'　·　'+after.label+'\n预计航速 '+now.speed.toFixed(2)+' → '+after.speed.toFixed(2)+' 格/时'+(!after.clear?'　暂不宜放艇':'')));
 $('waitGo').disabled=!n;textIf('waitGo',n?'确认等候 '+n+' 小时':'无需等候');return n
}
$('rest').onclick=()=>{
 if(!helm||!(rig().anchor||rig().port))return;
 const dirs=$('wantWay'),times=$('wantTime');
 dirs.replaceChildren();
 for(let a of new Set([bearing(Math.round(helm.target)),0,45,90,135,180,225,270,315]))dirs.add(new Option(cardinal(a)+' '+degrees(a),a));
 times.replaceChildren();
 for(let [s,k] of [['等雾散、浪缓','calm'],['等顺风、雾散浪缓','fair'],['等 3 小时',3],['等 6 小时',6],['等 12 小时',12],['等 24 小时',24]])times.add(new Option(s,k));
 const curr=prediction(0);
 times.value=!curr.clear?'calm':curr.dot<=.45?'fair':'3';
 waitPlan();$('watch').showModal()
};
$('wantTime').onchange=$('wantWay').onchange=waitPlan;
$('dismissWait').onclick=()=>$('watch').close();
$('waitGo').onclick=()=>{
 if(!$('watch').open||!helm||!(rig().anchor||rig().port))return;
 const n=waitPlan();if(!n)return;
 $('watch').close();stillHours(n);notify('等候了 '+n+' 小时 · '+prediction(0).label+' · 船位未变')
};
// 1E.10 • Trial appearance only. Changing ship art never touches the voyage or a port.
const Yard=(()=>{
 const models=['东陆 · 龙首硬帆','西海 · 高艉横帆','南洋 · 斜桁三角帆'];
 const types=['旧沿海艇','双桅快船','远洋商船'],sizes=[.62,.81,1];
 const detail=['雕金龙首、朱红帆骨与青瓦艉楼','高艉舷窗、深蓝舷板与多层横帆','尖艏长舷、斜桁大帆与青绿尾篷'];
 const key='sealord.trial.fleet.10';
 let design=0,vessel=2,mag=1,tmp,backToSea=false;
 try{
  const a=JSON.parse(localStorage.getItem(key));
  if(Array.isArray(a)&&[0,1,2].includes(a[0])&&[0,1,2].includes(a[1])&&[.8,1,1.2].includes(a[2]))[design,vessel,mag]=a
 }catch{}
 function length(s){
  return Math.min(clip(s*42,53,240)*mag,Math.min(w,h)*.44)*sizes[vessel]
 }
 const memo=new Map();
 function stamp(k,fn){
  if(memo.has(k))return memo.get(k);
  const b=document.createElement('canvas');b.width=336;b.height=576;let c=b.getContext('2d');c.setTransform(2.5,0,0,2.5,168,288);
  fn(c);memo.set(k,b);return b
 }
 function brush(c){
  const path=(s,f,l='',w=1)=>{let p=new Path2D(s);if(f){c.fillStyle=f;c.fill(p)}if(l){c.lineWidth=w;c.strokeStyle=l;c.stroke(p)}};
  const line=(x,y,u,v,l,w=1)=>{c.strokeStyle=l;c.lineWidth=w;c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke()};
  const rect=(x,y,w,h,l)=>{c.fillStyle=l;c.fillRect(x,y,w,h)};
  const disk=(x,y,r,l)=>{c.beginPath();c.arc(x,y,r,0,tau);c.fillStyle=l;c.fill()};
  const grad=(x,y,u,v,...cols)=>{const g=c.createLinearGradient(x,y,u,v);cols.forEach((l,i)=>g.addColorStop(i/(cols.length-1),l));return g};
  c.lineJoin=c.lineCap='round';return {path,line,rect,disk,grad}
 }
 function dragon(c){
  const {path,line,rect,disk,grad}=brush(c);
  const gold=grad(-16,0,16,0,'#954214','#f7b534','#fff4a7','#dd8a21','#9d4011'),ink='#512510';
  c.save();c.translate(0,-78);c.scale(1.09,1.09);
  for(let s of [-1,1]){
   c.save();c.scale(s,1);
   path('M0 14 L4 3 Q12 -4 20 5 L13 4 L19 15 L11 11 L15 22 L1 17Z','#aa2c1c',ink,1.6);
   path('M3 1 Q10 -2 15 7 L9 5 L13 15 L6 11 L5 17',gold,ink,.85);
   path('M4 -4 Q11 -2 13 8 L18 4 L16 12 L20 18 L14 15 L11 12 L7 3Z',gold,ink,1.15);
   path('M6 -5 Q22 -15 21 -4 Q19 1 16 -2','',ink,2.6);
   path('M6 -5 Q22 -15 21 -4 Q19 1 16 -2','','#ffdb70',1.4);
   c.restore()
  }
  path('M-4 13 Q-13 9 -10 -1 L-6 -9 L-7 -16 Q0 -23 7 -16 L6 -9 L10 -1 Q13 9 4 13 L0 20Z',gold,ink,1.6);
  path('M0 -19 Q-3 -14 0 -9 Q3 -14 0 -19 M0 1 L-4 9 L0 15 L4 9Z','#167669',ink,.8);
  for(let s of [-1,1]){
   disk(s*3.9,-14,1.7,ink);disk(s*7,-3,3.9,ink);disk(s*7,-3,2.65,'#ffed9b');disk(s*7,-4,1.9,'#172b25');
   line(s*3,-6,s*11,-8,ink,1.5);line(s*3,2,s*9,6,'#8e3911',1.4)
  }
  c.restore()
 }
 function hull(c,i,j){
  const {line,path,rect,disk,grad}=brush(c),rng=dice(459+i+j*81),east=i===0,west=i===1,
  trim=['#bd4321','#20445b','#167469'][i],dark='#2d1c16',gold='#ebb451';
  const body=[
   'M0 -85 C-24 -71 -30 -30 -29 4 Q-29 62 -20 87 Q0 94 20 87 Q29 62 29 4 C30 -30 24 -71 0 -85Z',
   'M0 -83 C-35 -57 -33 -7 -30 25 L-24 88 L24 88 L30 25 C33 -7 35 -57 0 -83Z',
   'M0 -95 C-11 -68 -28 -30 -25 13 Q-23 57 -9 91 L9 91 Q23 57 25 13 C28 -30 11 -68 0 -95Z'][i];
  c.save();c.scale([.80,.84,1][j],1);
  line(0,-58,0,-100,dark,4);line(-.5,-58,-.5,-100,gold,1.3);
  rect(-3,82,6,14,'#472719');rect(-1,86,1.7,9,gold);
  path(body,grad(-32,0,32,0,'#32170c','#63331d','#aa6e38','#4b2619','#260f09'),dark,2);
  path(body,null,gold,1.1);
  c.save();c.scale(.92,.974);path(body,trim,'#59301e',1.3);
  c.scale(.89,.95);path(body,'#a87346','#efc774',1.45);
  c.clip(new Path2D(body));
  for(let x=-28;x<=28;x+=4){
   rect(x,-95,3.8,196,rng()>.47?'#c5854c':'#d39f66');line(x,-90,x,96,'#79462e',.85);
   for(let y=-90+20*rng();y<90;y+=25)line(x,y,x+4,y,'#613824',.65)
  }
  c.restore();
  for(let s of [-1,1]){
   c.save();c.scale(s,1);
   for(let y=-47;y<54;y+=11){
    let x=(east?28:west?30:24)-Math.pow(Math.abs(y)/23,2)*(east?1.1:west?.91:1.54);
    rect(x-3,y,5.4,3.2,dark);disk(x+.5,y+1.4,1.05,gold)
   }
   for(let y of [-49,-9,28,60]){
    line(0,y-24,18,y+6,'#301b13',1.05);line(0,y-24,19,y+12,'#e9b761',.65)
   }
   c.restore()
  }
  for(let y of [-42,5,37]){
   rect(-10,y,20,14,dark);rect(-9,y+1,18,12,'#ae7645');
   for(let k=-7;k<=8;k+=3)line(k,y+2,k,y+12,'#523121',1.3);
   for(let k=3;k<13;k+=3)line(-8,y+k,8,y+k,'#482b17',1)
  }
  if(j===0){for(let y of [-56,25,38,51,64]){line(-18,y,18,y,dark,4);line(-18,y-1,18,y-1,'#ecd197',1.5)}}
  if(east){
   for(let y of (j===2?[73,61]:[72])){
    path('M-25 '+(y-8)+' q25 5 50 0 l3 17 q-28 -4 -56 0Z','#27464a',dark,1.3);
    for(let x=-23;x<=23;x+=3)line(x,y-6,x*1.12,y+7,'#7a9984',1.4);
    line(-26,y,26,y,'#db9c39',2.4);line(-26,y-1,26,y-1,'#ffdf76',.8);
    for(let s of [-1,1])disk(s*26,y,2.6,gold)
   }
   dragon(c)
  }else if(west){
   rect(-25,55,50,34,dark);rect(-23,57,46,28,trim);
   for(let y of [58,69,81,87])line(-24,y,24,y,gold,1.5);
   for(let x=-20;x<=20;x+=8){rect(x-2,60,4,6,'#ffd983');rect(x-2,72,4,5,'#80bab2')}
   disk(0,71,8,dark);disk(0,71,6,gold);disk(0,71,3,trim)
  }else{
   for(let y=50;y<=77;y+=4)line(-14+(y-50)*.17,y,14-(y-50)*.17,y,y%8===2?trim:'#f8dc9c',4);
   for(let s of [-1,1]){line(s*18,-53,0,-96,'#543118',1);line(s*19,-4,s*29,66,'#734328',2)}
  }
  c.restore()
 }
 function canvasSail(c,i,open){
  const {path,line,rect,disk,grad}=brush(c);
  const ink='#432516',gold='#f8c46b';
  line(0,-18,0,27,ink,4);line(-.7,-18,-.7,25,'#ce9146',1.4);
  if(!open){
   line(-33,0,33,0,ink,8);
   line(-31,-1,31,-1,['#d77c46','#ffe6ab','#bcd2be'][i],5);
   for(let x=-24;x<=24;x+=12)line(x,-4,x,3,'#70422b',1.8);
  }else if(i===0){
   const cloth=grad(-47,-12,46,10,'#812817','#de5830','#ff9850','#b53824','#7d2014');
   path('M-45 -10 Q-12 -29 35 -23 Q48 -7 48 14 Q-5 4 -40 20 Q-47 5 -45 -10Z',cloth,ink,1.6);
   for(let k=0;k<6;k++){
    let t=k/5,x=-45+5*t,y=-10+30*t,u=35+13*t,v=-23+37*t;
    let a='M'+x+' '+y+' Q-8 '+(-29+t*34)+' '+u+' '+v;
    path(a,null,'#6a2011',2);path(a,null,'#ffc176',.78)
   }
   line(-44,-11,-39,20,ink,1.7);line(-44,-10,-39,19,gold,.9);
   line(-5,-23,-3,10,'#4c1e13',2.4);line(-4,-23,-2,10,gold,1)
  }else if(i===1){
   for(let k of [-1,1]){
    c.save();c.translate(0,k*10);let r=k<0?40:48;
    let cloth=grad(-r,0,r,0,'#a77649','#fce0a3','#fffbe0','#e2bf81','#956038');
    path('M-'+r+' -6 Q0 -21 '+r+' -6 L'+(r-5)+' 11 Q0 0 -'+(r-5)+' 11Z',cloth,ink,1.4);
    for(let x=-30;x<=30;x+=10)line(x,-12+x*x*.003,x*.94,5+x*x*.003,'#9e7d586e',.8);
    line(-r-2,10,r+2,10,ink,2.7);line(-r,9,r,9,gold,.9);
    c.restore()
   }
   path('M-4 -13H4V-5H13V2H4V11H-4V2H-13V-5H-4Z','#206273','#dfbd7a',1)
  }else{
   path('M-48 31 Q-3 -10 33 -38 Q48 -20 36 17 Q-1 31 -48 31Z',grad(-15,-28,20,33,'#cb9050','#fff3d3','#ffdc95','#907246'),ink,1.5);
   path('M-44 28 Q8 20 39 4 L37 15 Q0 28 -44 28Z','#18817c');
   for(let y=-24;y<17;y+=8)line(-46,30,37,y,'#96512c77',.85);
   line(-51,35,37,-42,ink,3.8);line(-51,34,37,-43,gold,1.35)
  }
  disk(0,0,4,ink);disk(0,0,2.3,'#f8d68b')
 }
 function draw(c,len,i=design,j=vessel,open=true,angle=heading,flag=true,feel=0){
  c.save();c.scale(len/200,len/200);c.imageSmoothingEnabled=true;c.imageSmoothingQuality='high';
  function put(b){c.drawImage(b,-67.2,-115.2,134.4,230.4)}
  c.shadowColor='#20180eb0';c.shadowBlur=Math.max(2,len*.041);c.shadowOffsetY=len*.016;
  put(stamp('h'+i+j,d=>hull(d,i,j)));c.shadowBlur=Math.max(1,len*.018);c.shadowOffsetY=len*.012;
  const demo=c.canvas.id.startsWith('sample'),b=windNow(),rel=demo?0:(b.to*DEG-angle);
  let mast=j===0?[[0,.92]]:j===1?[[-34,.75],[19,.94]]:i===2?[[-39,.82],[17,1.05]]:[[-46,.63],[-6,1.04],[36,.63]];
  for(let [y,f] of mast){
   c.save();c.translate(0,y);
   const bulge=open&&!demo?feel:0; // 1E.34 帆布鼓起随速度:横向撑开+轻斜切抖动,收帆/停船回落
   c.scale(f*(1+.075*bulge),f*(1-.018*bulge));
   c.rotate((i===2?-.14:0)+.18*Math.sin(rel)+(open&&!demo?.024*b.p*(.35+.95*feel)*Math.sin(y+performance.now()*(.002+.0035*feel))*!!Ocean.level:0));
   if(bulge)c.transform(1,0,.045*bulge*Math.sin(performance.now()*.004+y),1,0,0);
   put(stamp('s'+i+open,d=>canvasSail(d,i,open)));c.restore()
  }
  c.shadowBlur=0;c.shadowOffsetY=0;
  if(flag){
   let a=demo?pi/2:rel-pi/2;
   const ff=demo?0:feel; // 1E.34 旗帜随速度伸展摆动,慢速变短慢摆
   c.save();c.translate(0,i===0?56:61);c.rotate(a);c.scale(1.85*(.72+.50*ff),1.85*(.90+.18*ff));
   const {path}=brush(c),t=!demo&&Ocean.level?Math.sin(performance.now()*(.003+.007*ff))*(.35+1.65*ff):0;
   path('M0 -3 Q7 '+(-3+t*2)+' 16 -3 L12 0 L16 3 Q7 '+(3+t*2)+' 0 3Z',['#b33117','#184b75','#018578'][i],'#ffcf73',.8);c.restore()
  }
  c.restore()
 }
 function render(c){
  const g=helm?rig():{sails:!!travel};
  const feel=SpeedFeel.update(performance.now()*.001),nowS=performance.now()*.001,len=length(scale);
  if(feel>.02){c.rotate(Math.sin(nowS*1.7)*.011*feel);c.translate(Math.sin(nowS*1.3+1)*len*.006*feel,Math.cos(nowS*2.1)*len*.003*feel)} // 1E.34 船体轻摇随速度
  draw(c,len,design,vessel,g.sails,heading,true,feel);
  if(g.anchor||g.port){
   c.save();c.rotate(-heading);
   const {disk}=brush(c),off=length(scale)*.37+11;
   disk(-off,off,13,'#ffda8e');disk(-off,off,11.8,'#0a3040');
   c.textAlign='center';c.fillStyle='#ffdc99';c.font='bold 14px serif';c.fillText(g.port?'泊':'锚',-off,off+5);c.restore()
  }
 }
 function npc(c,p){
  const id=String(p.id||p.shipId||p.name||'voyager'),n=Array.from(id).reduce((a,b)=>a+b.codePointAt(0),0);
  draw(c,clip(scale*16,22,79),n%3,1,true,Number.isFinite(p.heading)?p.heading:-1,true,.45)
 }
 function status(){textIf('yardBtn','试船 · '+models[design].split(' · ')[1])}
 function preview(){
  const [d,t,m]=tmp;
  for(let i=0;i<3;i++){
   let el=$('sample'+i),c=el.getContext('2d');
   c.clearRect(0,0,600,360);
   c.save();c.translate(300,180);c.rotate(1.18);draw(c,458*sizes[t]*m,i,t,true,1.18,true,0);c.restore();
   el.parentNode.setAttribute('aria-pressed',i===d);
   $('class'+i).setAttribute('aria-pressed',t===i)
  }
  textIf('shipInfo',models[d]+'　/　'+types[t]+'　·　'+detail[d]+'　·　视距×'+SHIP_SPECS[t].vision+' 航速×'+SHIP_SPECS[t].speed+'（占位）');
  $('hullSize').value=m
 }
 function open(){
  if(peek||!playing||$('ashore').open||$('watch').open)return;
  backToSea=helm?helm.running:!!auto;pauseRun();
  tmp=[design,vessel,mag];preview();$('yard').showModal()
 }
 for(let i=0;i<3;i++){
  const a=document.createElement('button'),e=document.createElement('canvas');
  e.id='sample'+i;e.width=600;e.height=360;a.append(e,document.createTextNode(models[i]));
  a.onclick=()=>{tmp[0]=i;preview()};$('sampleList').append(a);
  let b=document.createElement('button');b.textContent=types[i];b.id='class'+i;
  b.onclick=()=>{tmp[1]=i;preview()};$('typeList').append(b)
 }
 $('hullSize').onchange=e=>{tmp[2]=+e.target.value;preview()};
 $('yardBtn').onclick=open;
 $('yardApply').onclick=()=>{[design,vessel,mag]=tmp;try{localStorage.setItem(key,JSON.stringify(tmp))}catch{}status();
 if(helm){rig().vessel=vessel;observe(view.selfShip.x,view.selfShip.y,Math.floor(helm.ticks/16));view=FogSystem.getPlayerView(S,S.actorId,true);instruments()}
 $('yard').close()};
 $('yardCancel').onclick=()=>$('yard').close();
 $('yard').onclose=()=>{syncPanel();schedule();if(backToSea&&!document.hidden){if(helm&&!helm.running)toggleHelm();else if(!helm&&travel&&!waiting&&!auto)cruise()}};
 document.addEventListener('visibilitychange',()=>{if(document.hidden)backToSea=false});
 status();
 return {length,render,npc,draw,get look(){return [design,vessel,mag]},get vessel(){return vessel},setVessel(v){if([0,1,2].includes(v)){vessel=v;status()}}}
})();
// 1E.14 坐标导航：直航目标，遇阻停船报警不自动绕路。source 分级：input/visited 准，chart/rumor 留结构带误差。
let navSteering=false;
function setNav(x,y,source='input',label=''){
 const g=rig();if(g.anchor||g.port||g.pilot)return notify('先离港起锚，再设坐标导航');
 const ll=Coord.toLonLat(x,y,W,H);
 g.nav={x:mod(x),y:clip(y,1,H-1),lon:ll.lon,lat:ll.lat,source,label,errorCells:source==='rumor'?60:source==='chart'?24:0};
 if(!g.sails)g.sails=true;
 notify('坐标导航 · '+(label?label+' · ':'')+Coord.fmt(g.nav.x,g.nav.y,W,H));
 if(!helm.running)toggleHelm();instruments();schedule()
}
function clearNav(why){const g=rig();if(g.nav){g.nav=null;if(why)notify(why)}}
$('coordForm').onsubmit=e=>{e.preventDefault();const lon=Number($('lonIn').value),lat=Number($('latIn').value);
 if(!Number.isFinite(lon)||!Number.isFinite(lat)||lon<-180||lon>180||lat<-90||lat>90)return notify('坐标超出范围：经度 -180~180，纬度 -90~90');
 const p=Coord.toXY(lon,lat,W,H);setNav(p.x,p.y,'input')};
$('navCancel').onclick=()=>{clearNav('已取消坐标导航');instruments()};
$('knownLog').onchange=e=>{const p=view.knownPlaces[e.target.value];e.target.value='';if(p)setNav(p.x,p.y,'visited',p.name)};
// 1E.14 地球视角：全球展开图，只画已探索 cover 内地形与已知地点，未知仍迷雾。
function earthGeom(){const s=Math.min(w/W,h/H)*.97;return {s,ox:(w-W*s)/2,oy:(h-H*s)/2}}
function earthToWorld(x,y){const {s,ox,oy}=earthGeom();const wx=(x-ox)/s,wy=(y-oy)/s;
 if(wx<0||wx>=W||wy<0||wy>H)return null;return {x:wx,y:wy}}
function earthDraw(){
 const c=ctx,{s,ox,oy}=earthGeom(),px=x=>ox+mod(x)*s,py=y=>oy+y*s;
 c.save();c.fillStyle='#04131f';c.fillRect(0,0,w,h);c.fillStyle='#0e3a54';c.fillRect(ox,oy,W*s,H*s);
 // 经纬网
 c.strokeStyle='#adc8bf33';c.lineWidth=1;c.fillStyle='#cfe5e1';c.font='11px sans-serif';c.textAlign='center';
 for(let lon=-180;lon<=180;lon+=30){const x=ox+(lon+180)/360*W*s;c.beginPath();c.moveTo(x,oy);c.lineTo(x,oy+H*s);c.stroke();c.fillText((lon<0?'西':'东')+Math.abs(lon)+'°',x,oy+H*s+14)}
 for(let lat=-60;lat<=60;lat+=30){const y=oy+(90-lat)/180*H*s;c.beginPath();c.moveTo(ox,y);c.lineTo(ox+W*s,y);c.stroke();c.textAlign='left';c.fillText((lat<0?'南':'北')+Math.abs(lat)+'°',ox+4,y-3);c.textAlign='center'}
 // 已探索裁剪（跨界段拆开画）
 const rim=new Path2D();
 function cap(a,b,d,e,rr){const ang=Math.atan2(e-b,d-a);rim.moveTo(a+rr*Math.sin(ang),b-rr*Math.cos(ang));rim.arc(d,e,rr,ang-pi/2,ang+pi/2);rim.arc(a,b,rr,ang+pi/2,ang+1.5*pi);rim.closePath()}
 for(let [x,y,u,v,rad] of cover){
  const rr=Math.max(rad*s,1.2);
  if(Math.abs(u-x)>W/2){cap(px(x),py(y),px(x),py(y),rr);cap(px(u),py(v),px(u),py(v),rr)}
  else cap(px(x),py(y),px(u),py(v),rr)
 }
 c.save();c.clip(rim);c.translate(ox,oy);c.scale(s,s);c.drawImage(im.atlas,0,0,W,H);c.restore();
 // 航迹
 c.strokeStyle='#fbe1ab';c.lineWidth=1.4;c.beginPath();let lx=null,ly=null;
 for(let [x,y,u,v] of cover){const a=px(x),b=py(y),d=px(u),e=py(v);
  if(lx===null||Math.hypot(lx-a,ly-b)>4||Math.abs(d-a)>W*s/2)c.moveTo(a,b);else c.lineTo(a,b);
  if(Math.abs(d-a)<W*s/2)c.lineTo(d,e);lx=d;ly=e}
 c.stroke();
 // 已知地点（仅 knownPlaces，不泄露未知）
 c.font='bold 12px sans-serif';
 for(let p of Object.values(view.knownPlaces)){const x=px(p.x),y=py(p.y);
  c.fillStyle='#ffca60';c.beginPath();c.arc(x,y,3.4,0,tau);c.fill();
  c.strokeStyle='#102e3f';c.lineWidth=3;c.strokeText(p.name,x,y-8);c.fillStyle='#f4e1af';c.fillText(p.name,x,y-8)}
 // 导航目标
 const nav=helm?.rig?.nav;
 if(nav){const x=px(nav.x),y=py(nav.y);c.strokeStyle='#ff9d6b';c.lineWidth=2;
  c.beginPath();c.arc(x,y,9,0,tau);c.stroke();c.beginPath();c.moveTo(x-13,y);c.lineTo(x+13,y);c.moveTo(x,y-13);c.lineTo(x,y+13);c.stroke()}
 // 本船
 const sx=px(view.selfShip.x),sy=py(view.selfShip.y);
 c.save();c.translate(sx,sy);c.rotate(heading);c.fillStyle='#8bf8e3';c.strokeStyle='#052331';
 c.beginPath();c.moveTo(0,-13);c.lineTo(8,10);c.lineTo(0,5);c.lineTo(-8,10);c.closePath();c.fill();c.stroke();c.restore();
 shipFlag(c,sx,sy,'本船 · '+Coord.fmt(view.selfShip.x,view.selfShip.y,W,H));
 c.fillStyle='#d5e4d9';c.font='12px sans-serif';
 c.fillText('地球展开 · 红旗为本船 · 点图设坐标导航 · 未探索深蓝迷雾遮蔽 · 点「实景」回实景页',w/2,20);
 c.restore()
}

function instruments(force=false){
 const f=helm;if(!f||!playing)return;
 const turning=Math.abs(errorAngle(f.target,f.angle))>.01;
 const run=f.running;
 const a=degrees(f.angle),b=degrees(f.target);
 if(force||$('rose').dataset.last!==a+b){
  roseDraw();$('rose').dataset.last=a+b;$('rose').setAttribute('aria-valuenow',Math.round(f.target)%360);
  textIf('actual',cardinal(f.angle)+' '+a);textIf('ordered',cardinal(f.target)+' '+b)
 }
 textIf('situation',run?(turning?'转向中':'定向航行'):f.reason||'准备起航');
 $('situation').classList.toggle('live',run);
 textIf('day','第 '+(1+Math.floor(f.ticks/384))+' 天 · '+fmtHours((f.ticks%384)/16));
 textIf('go',run?'暂停':f.reason==='定时到达'?'再航一段':f.ticks?'继续航行':'扬帆起航');
 $('go').classList.toggle('live',run);
 textIf('remain',f.duration?'剩余 '+fmtHours(f.remaining/16)+' · 转向不重置':'保持航向，直至暂停或遇险');
 textIf('shiplog','航行中　/　已航 '+(f.distance).toFixed(1)+' 格　·　'+(view.liveVision.weather==='fog'?'浓雾':'晴昼')+'　·　视距 '+(Math.round(view.liveVision.radius/12*10)/10)+' 格　·　'+Coord.fmt(view.selfShip.x,view.selfShip.y,W,H));
 textIf('coordNow',Coord.fmt(view.selfShip.x,view.selfShip.y,W,H)+'　·　'+shipSpec().name+(rig().damage?'　·　船体受损 '+Math.round(rig().damage*100)+'%':''));
 const nav=rig().nav;
 textIf('navState',nav?'导航至 '+(nav.label?nav.label+' · ':'')+Coord.fmt(nav.x,nav.y,W,H)+'　·　剩 '+Math.hypot(relX(nav.x,view.selfShip.x),nav.y-view.selfShip.y).toFixed(0)+' 格':'');
 $('navCancel').hidden=!nav;
 $('repairBtn').hidden=!(rig().port&&rig().damage>0);
 if(rig().port&&rig().damage>0)textIf('repairBtn','靠港修理（6 小时）· 受损 '+Math.round(rig().damage*100)+'%');
 const logKey=Object.keys(view.knownPlaces).join(',');
 if($('knownLog').dataset.k!==logKey){$('knownLog').dataset.k=logKey;
  $('knownLog').replaceChildren(new Option('航海日志 · 选已知地点导航',''));
  for(const p of Object.values(view.knownPlaces))$('knownLog').add(new Option(p.name+' · '+Coord.fmt(p.x,p.y,W,H)+(p.sourceId==='DOCK'?'（亲历）':'（亲见）'),p.placeId))}
 textIf('deckhint',f.reason==='遇阻停船'?'前方不可通行，拨动罗盘选新方向再起航':f.reason==='定时到达'?'本段航行结束，可更换时长或继续航行':run?'点海面改向 · 拖动看图 · 空格暂停':'拨罗盘或点海面定向，点「'+$('go').textContent+'」出发');
 shipUI();
}
function order(deg){if(helm&&(rig().anchor||rig().port||rig().pilot))return;
 if(helm&&!navSteering&&rig().nav)clearNav();
 if(!helm||!playing||!Number.isFinite(deg))return;
 helm.target=bearing(Math.round(deg));
 if(!helm.running){helm.angle=helm.target;heading=helm.angle*DEG;S.worldTruth.ships.SHIP_001.heading=heading}
 instruments();schedule()
}
function steer(e){
 const r=$('rose').getBoundingClientRect(),dx=e.clientX-r.left-r.width/2,dy=e.clientY-r.top-r.height/2;
 if(Math.hypot(dx,dy)>r.width*.045)order(Math.atan2(dx,-dy)/DEG)
}
$('rose').onpointerdown=e=>{if(steerPointer!==null||e.button!==0)return;steerPointer=e.pointerId;$('rose').setPointerCapture(steerPointer);steer(e)};
$('rose').onpointermove=e=>{if(e.pointerId===steerPointer)steer(e)};
$('rose').onlostpointercapture=$('rose').onpointercancel=()=>steerPointer=null;
$('rose').onpointerup=e=>{if(e.pointerId===steerPointer){steer(e);steerPointer=null}};
$('portTurn').onclick=()=>order(helm.target-5);$('stbdTurn').onclick=()=>order(helm.target+5);
$('ahead').onclick=()=>order(helm.angle);
function duration(n){
 if(!Number.isInteger(n)||n<0||n>8640)return;
 helm.duration=n;helm.remaining=n*stepCount;
 if(helm.reason==='定时到达')helm.reason='已暂停';
 $('custom').hidden=true;
 $('limit').value=[0,1,6,12,24,48,96].includes(n)?n:-1;
 $('limit').lastElementChild.textContent=$('limit').value==='-1'?n+' 小时':'自定时长';
 instruments()
}
$('custom').onsubmit=e=>{e.preventDefault();duration(Number($('hours').value))};
$('limit').onchange=e=>{if(e.target.value==='-1'){$('custom').hidden=false;$('hours').focus()}else duration(+e.target.value)};
$('rate').onchange=e=>helm.rate=Number(e.target.value);
function stopHelm(why='已暂停'){
 if(!helm)return;
 if(helm.running){helm.running=false;helm.reason=why}
 cancelAnimationFrame(raf);raf=0;instruments();schedule()
}
function toggleHelm(){
 if(!playing||!helm)return;
 if($('ashore').open)return;if(helm.running){stopHelm();return}
 if(rig().anchor||rig().port)return;
 if(!rig().pilot&&helm.duration&&!helm.remaining)helm.remaining=helm.duration*stepCount;
 helm.running=true;helm.reason='';lastTick=performance.now();fraction=0;instruments();raf=requestAnimationFrame(sailFrame)
}
$('go').onclick=toggleHelm;
function sailFrame(now){
 if(!helm?.running||!playing)return;
 // 1E.26 原跳变原因（设置问题，非单纯性能）：逻辑按整数步推进，1倍速约每5帧才走1步、8倍速一帧1~2步，
 // 揭示圈随整数步跳；卡顿后 dt 封顶500ms 还会一次追赶多步。修法：dt封顶120ms防追赶跳变，
 // 每帧都重绘，绘制位置用 fraction 连续插值（见 fogView），步长均匀。
 fraction+=Math.max(0,Math.min(120,now-lastTick))*.0008*helm.rate*stepCount*(rig().pilot?4:1);lastTick=now;
 let steps=Math.floor(fraction);fraction-=steps;
 if(steps>0)navigate(steps);
 if(helm.running){schedule();raf=requestAnimationFrame(sailFrame)}
}
const mainland=data.land.map(o=>{
 const xs=o.ring.map(p=>p[0]),ys=o.ring.map(p=>p[1]);
 return {ring:o.ring,left:Math.min(...xs),right:Math.max(...xs),top:Math.min(...ys),bottom:Math.max(...ys)}
});
function blocked(u,y){
 const x=mod(u);if(y<1||y>H-1)return true;
 for(const l of mainland){
  if(y<l.top||y>l.bottom)continue;
  const a=x>l.right?x-W:x;
  if(a>=l.left&&a<=l.right&&MapGen.pointInRing(a,y,l.ring))return true
 }
 for(const p of Object.values(L.sites))if(Math.hypot(delta(x,p.x),y-p.y)<=p.radius+1)return true;
 return false
}
function navigate(steps){
 if(rig().pilot)return pilotStep(steps);
 const f=helm,p=S.worldTruth.ships.SHIP_001;let end='';
 for(let i=0;i<steps;i++){
  const nav=rig().nav;
  if(nav){
   const dx=relX(nav.x,p.u),dy=nav.y-p.y,d=Math.hypot(dx,dy);
   if(d<1.6){clearNav('已到达坐标 · '+Coord.fmt(nav.x,nav.y,W,H));end='到达坐标';break}
   navSteering=true;f.target=bearing(Math.atan2(dx,-dy)/DEG);navSteering=false;
  }
  const turn=clip(errorAngle(f.target,f.angle),-15/stepCount,15/stepCount);
  const angle=bearing(f.angle+turn),mid=(f.angle+turn*.5)*DEG;
  const g=rig();if(g.anchor||g.port)break;
  const vel=motion(mid),u=p.u+vel[0]/stepCount,y=p.y+vel[1]/stepCount;
  if(blocked((p.u+u)/2,(p.y+y)/2)||blocked(u,y)){end='遇阻停船';
   const g2=rig();g2.damage=Math.min(.8,(g2.damage||0)+.25);
   if(g2.nav){clearNav();notify('⚠ 前方陆地/礁石阻挡，坐标导航已停船，船体受损 · 请改向绕行')}
   else notify('⚠ 触阻停船，船体受损（航速下降），靠港可修理');
   break}
  f.ticks++;f.distance+=Math.hypot(...vel)/stepCount;heading=angle*DEG;f.angle=angle;p.heading=heading;
  sailDelta={dx:vel[0]/stepCount,dy:vel[1]/stepCount}; // 1E.26 供绘制插值
  observe(u,y,Math.floor(f.ticks/stepCount));p.u=u;
  // 保留小时级航海日志。弯道、当前船位与迷雾另存。
  if(f.ticks%stepCount)S.knowledge.H01.tracks.pop();
  if(f.duration&&--f.remaining<=0){end='定时到达';break}
 }
 view=FogSystem.getPlayerView(S,S.actorId,true);cx=view.selfShip.x;cy=view.selfShip.y;
 if(end)stopHelm(end);else instruments();schedule()
}
function paintHeading(c){
 if(rig().port||rig().anchor||rig().pilot)return;
 const size=Yard.length(scale);
 c.save();c.translate(w/2,h/2);c.rotate(heading);
 const offset=size*.52+5;
 c.lineWidth=2;c.strokeStyle='#08374a';c.fillStyle='#84faed';c.beginPath();c.moveTo(0,-offset-12);c.lineTo(7,-offset+2);c.lineTo(0,-offset-1);c.lineTo(-7,-offset+2);c.closePath();c.fill();c.stroke();
 c.rotate(helm.target*DEG-heading);c.setLineDash([5,5]);c.lineWidth=3;c.strokeStyle='#12303b99';
 c.beginPath();c.moveTo(0,-offset-16);c.lineTo(0,-offset-38);c.stroke();c.lineWidth=1.6;c.strokeStyle='#ffe49a';c.stroke();c.setLineDash([]);
 c.translate(0,-offset-42);c.rotate(pi/4);c.fillStyle='#ffd179';c.fillRect(-4,-4,8,8);c.strokeStyle='#613d1d';c.lineWidth=1;c.strokeRect(-4,-4,8,8);c.restore()
}
function bridgeMode(){
 document.body.classList.toggle('captain',!!helm&&playing);
 if(!helm||!playing)return;
 $('rate').value=helm.rate;$('hours').value=helm.duration||36;
 const remaining=helm.remaining,reason=helm.reason;
 duration(helm.duration);helm.remaining=remaining;helm.reason=reason;
 instruments(true)
}
function captainTrial(){
 if(!ready)return;
 routeTemp=snapshot();
 if(freeTemp){
  restore(freeTemp);$('toast').hidden=true;return
 }
 const seed=L.seed;initExp(seed);
 helm={angle:90,target:90,ticks:0,distance:0,rate:4,duration:0,remaining:0,reason:'准备起航',running:false,rig:{sails:true,speed:1,anchor:false,port:'',pilot:null,landed:'',visits:[],vessel:Yard.vessel,damage:0,fleet:[],nav:null}};
 heading=pi/2;S.worldTruth.ships.SHIP_001.heading=heading;setPlay(true)
}
function backToMap(){
 if(helm){
  stopHelm();freeTemp=snapshot();
  if(routeTemp){restore(routeTemp);$('toast').hidden=true}
  else{helm=null;initExp(L.seed);setPlay(false)}
 }else setPlay(false);
 $('captainBtn').textContent='航行'
}
function checkHelm(q){
 let f=q.helm;
 if(!f){if(q.schema.startsWith('chart-helm'))throw Error();return null}
 if(!['chart-helm-1e2','chart-helm-1e7','chart-helm-1e8'].includes(q.schema)||!q.playing||q.travel||q.waiting||q.at!==data.home||!rateList.includes(f.rate))throw Error();
 if(![f.ticks,f.duration,f.remaining].every(t=>Number.isSafeInteger(t)&&t>=0)||f.duration>8640||f.remaining>16*f.duration||(!Number.isFinite(f.distance)||f.distance<0||f.distance>f.ticks/4+.01||(q.schema==='chart-helm-1e2'&&f.distance!==f.ticks/16))||Math.floor(f.ticks/16)!==q.ship.worldTruth.hour)throw Error();
 if(![f.angle,f.target].every(t=>Number.isFinite(t)&&t>=0&&t<360)||!Number.isFinite(q.ship.worldTruth.ships.SHIP_001.u))throw Error();
 if(q.schema==='chart-helm-1e2')delete f.rig;else if(!f.rig)throw Error();
 if(f.rig)checkRig(f.rig,q);
 return {...f,reason:f.duration&&!f.remaining?'定时到达':'已暂停',running:false}
}
$('captainBtn').onclick=captainTrial;

let tween=null;let L,S,sites=[],view,travel=null,at=data.home,journey=[],cover=[],playing=false,auto=0,follow=true,waiting=false,heading=0,marksOn=true,saveWarn=false;
let ledger=new Map(), focusArt=0;
const known=pid=>Object.prototype.hasOwnProperty.call(view.knownPlaces,pid);
const slot='sealord.chart02.expedition.1e1';
function pattern(i){return 'M'+String(i).padStart(3,'0')}
const fullTiles=new Set([1, 2, 3, 363, 300, 365, 366, 364, 297, 307, 304, 359, 290, 340, 93, 66, 314, 361, 352, 329, 103, 330, 293, 354, 67, 333, 328, 327, 350, 64, 95, 318, 336, 294, 92, 306, 120, 353, 323, 326, 331, 348, 324, 119, 338, 313, 295, 341, 332, 312, 337, 325, 299, 355, 94, 65, 347, 298, 368, 334, 104, 369, 339, 149, 345, 302, 358, 287, 305, 342, 105, 356, 370, 351, 291, 367, 349, 321, 292, 296, 344, 311, 335, 362, 102, 343, 121, 310, 309, 118, 346, 360, 357, 96, 301, 320, 97, 303, 9, 88, 319, 107, 317, 80, 81, 117, 99, 123, 148, 122, 76, 289, 109, 116, 90, 308, 133, 100, 71, 108, 316, 131, 70, 124, 136, 75, 115, 150, 106, 125, 134, 288, 114, 132, 73, 101, 130, 82, 85, 137, 84, 89, 74, 266, 265, 135, 110, 260, 6, 129, 5, 7, 272, 14, 15, 322, 255, 22, 13, 276, 127, 259, 269, 111, 126, 280, 257, 112, 268, 79, 128, 274, 72, 78, 91, 286, 83, 315, 87, 98, 69, 77, 86, 21, 19, 220, 251, 226, 174, 233, 180, 184, 243, 190, 194, 253, 201, 232, 207]);
function paint(c,i,x,y,width){
 if(im['large'+i]&&(width>40||i===22)){c.drawImage(im['large'+i],x-width/2,y-width/2,width,width);return}
 let n=i-1;
 const tileSize=[0,2,4].includes(n>>6)&&!fullTiles.has(i)&&!(i>=171&&i<=254)&&![19,20,21].includes(i)?124:256;
 c.drawImage(im['page'+(n>>6)],n%8*260+2,((n>>3)%8)*260+2,tileSize,tileSize,x-width*.5,y-width*.5,width,width)
}
function layoutWorld(seed){
 let result=MapGen.generateWorldLayout(data,'CHART_TRIAL_'+seed,seed);
 if(!result.navCheck.ok)throw Error('生成的航道不通，请切换种子');
 return result
}
function indexWorld(){key="";Ocean.reset();
 sites=Object.values(L.sites).map((v,i)=>{
  let j=Number(v.zoneId.slice(-2)),a=(((L.seed%12391)*37+i*3+j)>>>0);
  let id=v.kind==='reef'?(j===1?21:227+a%28):v.kind==='hidden_port'?(j===1?20:171+a%56):(j===1?19:171+a%56);
  return [id,v.x,v.y,v.radius*2,v.id,v.kind,v.rotationDeg||0]
 });
 ledger=new Map();
 function add(i,x,y,w){if(!ledger.has(i))ledger.set(i,[x,y,w,0]);ledger.get(i)[3]++}
 for(let i of [1,2,3])add(i,3350,1510,180);
 for(let m of marks.concat(sites))add(...m);
 ledger.set(22,[3328.712,1508.868,24,1]);
 $('catalog').textContent='图册 · '+items.length;
 $('seedname').textContent=seedName()+'　'+sites.length+' 处';
 $('aSeed').classList.toggle('on',L.seed===101);$('bSeed').classList.toggle('on',L.seed===202);
 key='';clear()
}
function seedName(){return (L.seed===101?'甲局':L.seed===202?'乙局':'新局')+' '+L.seed}
function initExp(seed){
 pauseRun();L=layoutWorld(seed);S=FogSystem.createState(data,L);at=data.home;journey=[];cover=[];travel=null;heading=0;waiting=false;follow=true;
 indexWorld();observe(3300,1550,0);refresh();schedule()
}
function observe(x,y,hr){
 let fog=hr>=37&&hr<49;
 const knownBefore=new Set(Object.keys(S.knowledge.H01.places));
 let sight=FogSystem.movePlayerShip(S,x,y,{hour:hr,weather:fog?'fog':'clear',lookout:fog&&S.worldTruth.ships.SHIP_001.lookout,isNight:false,visionFactor:helm?shipSpec().vision:1});
 // Sight alone does not certify a berth or deep water.
 for(let [id,p] of Object.entries(S.knowledge.H01.places))if(data.ports[id]&&id!==data.home&&!journey.some(j=>j.to===id)&&!helm?.rig?.visits?.includes(id)&&p.sourceId!=='DOCK')p.depthSurveyed=false;
 let [X,Y]=sight.center,r=sight.radius,last=cover.at(-1);
 if(playing&&last&&last[4]!==r)Haze.change(last[4],r,cover.length,knownBefore);
 if(last&&last[4]===r&&last[2]===X&&last[3]===Y)return;
 if(last&&last[4]===r&&Math.abs(X-last[0])<W/4&&Math.abs(X-last[2])<3&&Math.abs(Y-last[3])<3&&(X-last[2])*(last[2]-last[0])+(Y-last[3])*(last[3]-last[1])>=0&&Math.abs((X-last[2])*(last[3]-last[1])-(Y-last[3])*(last[2]-last[0]))<.00001){last[2]=X;last[3]=Y}
 else cover.push([X,Y,X,Y,r]);
}
function refresh(){view=FogSystem.getPlayerView(S);if(playing&&!peek){cx=view.selfShip.x;cy=view.selfShip.y;clamp()}syncPanel()}
function beginLeg(id){
 if(travel||waiting)return;
 let leg=data.legs.find(x=>x.id===id&&(x.start===at||x.end===at));if(!leg)return;
 let to=leg.start===at?leg.end:leg.start,pts=leg.start===at?leg.points.slice():leg.points.slice().reverse();
 travel={id,from:at,to,elapsed:0,pts};at=null;setDirection(pts[0],pts[1]);syncPanel();schedule()
}
function setDirection(a,b){heading=Math.atan2(b[1]-a[1],b[0]-a[0])+pi/2}
function advance(count){
 if(!playing||waiting||!travel)return;
 const previous=view.selfShip;
 for(let k=0;k<count&&travel;k++){
  let t=travel,points=t.pts,leg=data.legs.find(l=>l.id===t.id),hour=S.worldTruth.hour+1;
  t.elapsed++;let u=t.elapsed;
  for(let i=1;i<points.length;i++){
   let a=points[i-1],b=points[i],len=Math.hypot(b[0]-a[0],b[1]-a[1]);
   if(u>len+.00001&&i<points.length-1){u-=len;continue}
   let f=clip(u/len,0,1);setDirection(a,b);
   observe(a[0]+(b[0]-a[0])*f,a[1]+(b[1]-a[1])*f,hour);break
  }
  if(t.elapsed>=leg.distance){
   at=t.to;journey.push({from:t.from,to:at,hr:hour});let p=S.knowledge.H01.places[at];if(p){p.depthSurveyed=true;p.sourceId='DOCK'}travel=null;pauseRun();break
  }
  if(hour===37){waiting=true;pauseRun();break}
 }
 refresh();
 if(auto&&travel&&!waiting){
  tween={time:performance.now(),span:passageInterval(travel.id),dx:delta(previous.x,view.selfShip.x),dy:previous.y-view.selfShip.y};
 }
 schedule()
}
function lookout(on){if(!waiting)return;waiting=false;S.worldTruth.ships.SHIP_001.lookout=on;observe(view.selfShip.x,view.selfShip.y,37);refresh();schedule()}
function pauseRun(){if(helm)stopHelm();
 if(auto)clearInterval(auto);auto=0;if(tween){tween=null;schedule()}
}
// The scripted passage keeps its story clock. Accelerate playback only.
function passageInterval(id){return (id==='B01'?190:110)/BASE_SAIL_SPEED}
function cruise(){if(auto)pauseRun();else if(travel&&!waiting)auto=setInterval(()=>advance(travel?.id==='B01'?1:5),passageInterval(travel.id));syncPanel()}
function syncPanel(){
 arrows();if(playing&&helm){instruments();return}
 $('begin').textContent=waiting?'选瞭望位置':travel?'继续':!journey.length?'向东起航':'离港';
 $('pick').hidden=!!travel||!!journey.length;
 if(!playing)return;
 $('guide').textContent=waiting?'选好后点海面或「继续航行」':travel?'点海面暂停或继续 · 滚轮缩放 · 船始终居中':'点金色航向标起航 · 深蓝处尚未探索';
 let live=view.liveVision;
 $('clock').textContent='第 '+view.hour+' 小时 · '+(live.weather==='fog'?'雾中':'晴昼')+' · 视距 '+(Math.round(live.radius/12*10)/10)+' 格 · '+Coord.fmt(view.selfShip.x,view.selfShip.y,W,H);
 let v=$('voyage');v.replaceChildren();
 function ctl(title,action,hl=false){let b=document.createElement('button');b.textContent=title;if(hl)b.className='on';b.onclick=action;v.appendChild(b)}
 if(waiting){$('caption').textContent='雾压低了帆影。选择瞭望位置。';ctl('上桅 · 24 格',()=>lookout(true),true);ctl('留守 · 12 格',()=>lookout(false));return}
 if(!travel){
  $('caption').textContent=(journey.length?'已靠岸 · ':'由此出发 · ')+data.ports[at].name;
  for(let l of departures()){
   ctl(labelFor(l),()=>depart(l),l.id==='B01')
  }
 }else{
  $('caption').textContent=(travel.id==='B01'?'近海航行':'远洋航行')+' · '+(known(travel.to)?data.ports[travel.to].name:'前方未明')+' · 已行 '+travel.elapsed+' 格';
  ctl(auto?'暂停':'继续航行',cruise,true);ctl('行 1 小时',()=>{pauseRun();advance(1)});ctl('行 12 小时',()=>{pauseRun();advance(12)})
 }
}
// Coastal groves. Fixed ground contacts and separate, wind-weighted upper foliage.
const Grove=(()=>{
 let sec=0,wind={x:.8,y:0,p:.7};
 const cache=new Map(),patches=new Map();
 function tick(){sec=Ocean.level?performance.now()/1000:0;wind=windNow()}
 function sway(x,y){
  const a=x*.133+y*.093;
  return sec?wind.p*(.44*wind.x+.40*Math.sin(sec*2.9-a)+.24*Math.sin(sec*4.3+a*1.3)+.16*Math.cos(sec*1.7+y*.1)):0
 }
 function sprite(kind,n){
  let k=kind*20+n%9;if(cache.has(k))return cache.get(k);
  const b=document.createElement('canvas'),r=dice(k*171+5814);
  b.width=b.height=200;
  const g=b.getContext('2d');
  if(kind===0){
   for(let j=0;j<72;j++){
    let x=55+r()*90,y=165+r()*26,l=30+r()*116,dx=(x-98)*.55-19+r()*31;
    g.strokeStyle=['#525831','#7c8342','#525c38','#9c9958','#bbb066','#8d9947'][j%6];g.lineWidth=1+r()*2.5;
    g.beginPath();g.moveTo(x,y);g.quadraticCurveTo(x+dx*.3,y-l*.87,x+dx,y-l);g.stroke();
    if(j%7===0){g.strokeStyle=j%2?'#ecce94':'#e2b879';g.lineWidth=4;g.beginPath();g.moveTo(x+dx,y-l);g.lineTo(x+dx*1.1,y-l-14);g.stroke()}
   }
  }else{
   for(let j=0;j<7;j++){
    g.lineWidth=j?4:9;g.strokeStyle='#594638';g.beginPath();g.moveTo(100,186-j*7);g.lineTo(100+(j?100*r()-50:3),77);g.stroke()
   }
   for(let j=0;j<22;j++){
    let x=100+108*(r()-.5),y=112-j*3.35+r()*18;
    for(let i=0;i<115;i++){
     let a=r()*tau,t=Math.sqrt(r()),u=x+Math.cos(a)*32*t,v=y+Math.sin(a)*23*t,
     light=clip(Math.floor((y-v+x-u)*.063+r()*2.3+1),0,5);
     g.fillStyle=(n%3?['#223f34','#36543b','#4f6b3e','#688049','#8d9951','#b0b965']:['#3d4829','#5b6131','#767738','#939040','#bba34d','#dbbe67'])[light];
     g.beginPath();g.ellipse(u,v,3+r()*4,2+r()*2,r()*3,0,tau);g.fill()
    }
   }
  }
  cache.set(k,b);return b
 }
 const gradCache=new Map();
 function shadowGrad(c,d){const k=Math.round(d);if(gradCache.has(k))return gradCache.get(k);const g=c.createRadialGradient(0,0,0,0,0,k*.49);g.addColorStop(0,'#30271788');g.addColorStop(.64,'#3c321839');g.addColorStop(1,'#38321600');gradCache.set(k,g);return g}
 function rooted(c,x,y,d,kind,n){
  const shift=sway(x,y)*d*(kind?.068:.19);
  c.save();c.translate(x,y);const spot=shadowGrad(c,d); /* 1E.28 树影渐变缓存,不再每棵每帧新建 */c.save();c.rotate(-.13);c.scale(1,.36);c.fillStyle=spot;c.fillRect(-d*.5,-d*.5,d,d);c.restore();
  c.transform(1,0,-shift/d,1,0,0);
  c.drawImage(sprite(kind,n),-d*.5,-d*.94,d,d);c.restore()
 }
 function reed(c,x,y,d,n){rooted(c,x,y,d,0,n)}
 function crown(c,i,x,y,d){
  c.save();c.translate(x,y+d*.44);c.transform(1,0,-.043*sway(x,y),1,0,0);paint(c,i,0,-d*.44,d);c.restore()
 }
 function group(id,p){
  if(patches.has(id))return patches.get(id);
  const list=[],r=dice(591+Number(id.slice(-3)));
  for(let j=0;j<320;j++){
   const u=r()*116-58,v=r()*116-58,x=p.x+u,y=p.y+v;
   if(Math.abs(u)<22&&v<0||Math.hypot(x-p.light[0],y-p.light[1])<8)continue;
   let inside=(a,b)=>mainland.some(l=>a>=l.left&&a<=l.right&&b>=l.top&&b<=l.bottom&&MapGen.pointInRing(a,b,l.ring));
   if(!inside(x,y))continue;
   const tree=inside(x,y+6)&&r()<.32,d=tree?9+r()*11:2+r()*4;
   if(tree&&list.some(q=>q[3]&&Math.hypot(x-q[0],y-q[1])<8))continue;
   list.push([x,y,d,+tree,j]);
  }
  patches.set(id,list.sort((a,b)=>a[1]-b[1]));return list
 }
 function land(c,s,x0){
  if(s<1.6)return; /* 1E.28 拉远不画港边树丛细节 */
  c.save();c.globalAlpha=clip((s-1.6)*1.8,0,1);
  for(let [id,p] of Object.entries(data.ports)){
   if(playing&&!known(id)||Math.abs(x0-p.x)>w/s/2+70||Math.abs(cy-p.y)>h/s/2+70)continue;
   for(let q of group(id,p))rooted(c,...q)
  }
  c.restore()
 }
 return {tick,land,reed,crown,rooted,sway}
})();
// A shared wind vector, pointing downwind. The clock belongs to the current mode.
const flow={u:0,v:0,t:0};
function windNow(hr=helm?helm.ticks/16:(view?.hour||0)){
 const to=bearing(90+hr*2.25+32*Math.sin(hr*.113)),p=.77+.34*Math.sin(hr*.193)+.16*Math.sin(hr*.073);
 return {x:Math.sin(to*DEG),y:-Math.cos(to*DEG),p,to}
}
function flowStep(t){
 const b=windNow(),dt=clip(t-flow.t,0,.15);flow.t=t;
 flow.u+=b.x*b.p*dt*.022;flow.v+=b.y*b.p*dt*.022
}
function windFactor(power,dot){return clip(.64+power*(.36+.36*dot),.5,1.52)}
function targetSpeed(a){
 const b=windNow();return windFactor(b.p,Math.cos(a-b.to*DEG))
}
function windDisplay(){
 const b=windNow(),dot=Math.cos(heading-b.to*DEG);
 $('windArrow').style.transform='rotate('+b.to+'deg)';
 textIf('windText',(b.p>1.14?'大风':b.p>.72?'和风':'微风')+'向'+cardinal(b.to)+'吹 · '+(dot>.45?'顺风':dot<-.45?'逆风':'横风'))
}
function streamer(c,x,y,k,theta){
 const b=windNow(),t=Ocean.level?performance.now()*.005:0;
 c.save();c.translate(x,y);c.rotate(theta);c.scale(k*(.58+.45*b.p),k);
 c.fillStyle='#c05232';c.strokeStyle='#743318';c.lineWidth=.5;c.beginPath();c.moveTo(0,-3);
 let z=Math.sin(t)*1.7;
 c.quadraticCurveTo(6,z-4,14,-2-z);c.lineTo(11,-z);c.lineTo(14,2-z);c.quadraticCurveTo(6,1+z,0,3);c.closePath();c.fill();c.stroke();
 c.beginPath();c.strokeStyle='#ffca6d';c.lineWidth=1;c.moveTo(0,-2);c.quadraticCurveTo(6,z-3,13,-1-z);c.stroke();c.restore()
}
function portPennant(c,x,y,d){
 c.save();c.translate(x-d*.26,y-d*.026);c.lineWidth=.49;c.strokeStyle='#50341e';c.beginPath();c.moveTo(0,0);c.lineTo(0,-13);c.stroke();
 streamer(c,0,-12,.54,(windNow().to-90)*DEG);c.restore()
}
const markGrid=new Map();for(const m of marks){const k=Math.floor(m[1]/256)+':'+Math.floor(m[2]/256);(markGrid.get(k)||markGrid.set(k,[]).get(k)).push(m)}
function marksNear(x,y,dx,dy){const out=[];for(let i=Math.floor((x-dx)/256);i<=Math.floor((x+dx)/256);i++)for(let j=Math.floor((y-dy)/256);j<=Math.floor((y+dy)/256);j++){const b=markGrid.get(i+':'+j);if(b)out.push(...b)}return out.sort((a,b)=>a[2]-b[2])} // 1E.28 空间索引,只查视口附近标记并保持y深度序
function plot(c,s,X=0){
 if(mode!=='atlas'||!marksOn&&!playing||globe)return;
 let x0=cx-X,dx=w/2/s+85,dy=h/2/s+85;
 let seen=(x,y)=>Math.abs(x-x0)<=dx&&Math.abs(y-cy)<=dy;
 if(x0+dx>2950&&x0-dx<3750&&cy+dy>1150&&cy-dy<1850){
  c.save();c.globalAlpha=clip((s-.21)*1.5,0,1);c.drawImage(im.patch,2950,1150,800,700);c.restore()
 }
 ground(c,s,x0);Ocean.lay(c,s,X);Grove.land(c,s,x0);
 c.save();
 for(let [id,x,y,d,portId] of marksNear(x0,cy,dx,dy)){
  if(!seen(x,y)||d*s<(s<1.6?10:6))continue; /* 1E.28 拉远时小装饰LOD剔除 */
  if(portId&&!isKnown(portId==='beacon'?data.home:portId))continue;
  if(portId&&!playing&&!show.ports)continue;
  c.globalAlpha=clip((s-.19)*2,0,1)*clip((d*s-5)/14,0,1);
  if(id===22){c.save();c.fillStyle='#ffeb8f';c.beginPath();c.arc(x,y-6,3,0,tau);c.fill();c.restore()}
  if(id===15||id>=122&&id<=129){
   const gen=dice(Math.round(x*93+y*613));
   for(let j=0;j<(s<2?6:14);j++){ /* 1E.28 拉远芦苇减量 */
    const a=gen()*tau,dr=gen()*d*.39;
    Grove.reed(c,x+Math.cos(a)*dr,y+Math.sin(a)*dr*.7,3+gen()*6,id+j)
   }
  }else{
   let width=items[id-1][1]==='植被地表'?Math.min(55,d):d;
   if(items[id-1][1]==='地表装饰')width=Math.min(13,d);
   if(items[id-1][1]==='山脉丘陵')width=Math.min(im['large'+id]?91:68,d);
   if(portId&&portId!=='beacon'&&!playing)hits.push({id:portId,x:w/2+(x-x0)*s,y:h/2+(y-cy)*s,bw:width*s*.75,bh:width*s*.78});
   if((id>=102&&id<=113)||(id>=130&&id<=133)||id===7)Grove.crown(c,id,x,y,width);else paint(c,id,x,y,width);if(id===13||id===255)portPennant(c,x,y,d);
  }
 }
 c.globalAlpha=1;
 for(let [id,x,y,d,k,kind,rot] of sites){
  if(!seen(x,y)||!isKnown(k))continue;
  c.save();c.translate(x,y);c.rotate(rot*pi/180);
  if(d*s>=5){
   c.shadowColor='rgba(166,236,211,.9)';c.shadowBlur=Math.min(16,d*s*.2);paint(c,id,0,0,d);c.shadowBlur=0;
  }
  c.restore()
 }
 c.restore()
}
function siteNotes(){
 if(playing||!marksOn||mode!=='atlas'||!show.ports||scale<.44)return;
 let c=ctx;c.save();c.font='12px "Microsoft YaHei",sans-serif';c.textBaseline='middle';c.textAlign='center';
 for(let [i,x,y,d,id,kind] of sites){if(!isKnown(id))continue;
   let xx=w/2+delta(x,cx)*scale,yy=h/2+(y-cy)*scale;
  if(xx<0||yy<0||xx>w||yy>h)continue;
  let msg=L.sites[id].name,by=yy+d*scale*.54+14,ww=c.measureText(msg).width+15;
  if(hits.some(t=>Math.abs(t.x-xx)<(ww+(t.bw||0))/2+2&&Math.abs(t.y-by)<25))continue;
  c.fillStyle='#082937db';c.beginPath();c.roundRect(xx-ww/2,by-10,ww,20,4);c.fill();c.fillStyle=kind==='reef'?'#ffbb97':'#b6f2e2';c.fillText(msg,xx,by);hits.push({x:xx,y:by,id,bw:ww,bh:20});hits.push({x:xx,y:yy,id,r:Math.max(9,d*scale/2)})
 }
 c.restore()
}
function siteCard(id){if(!isKnown(id))return;
 let b=$('info'),t=L.sites[id],i=sites.find(m=>m[4]===id)[0];clear();b.hidden=false;
 b.innerHTML='<button class="x">×</button><h2>'+t.name+'</h2>'+seedName()+'　'+pattern(i)+'<br>位置　'+t.x+' · '+t.y+'<br><small>生成点位仅在查图模式显示，换局后可能变化。</small>';b.firstChild.onclick=clear
}

// 1E.28 迷雾设计（chenjun定）：云朵只在实景偶尔很少很薄飘过；地貌/地图/地球/星球不飘云，未探索深蓝纯色迷雾遮地形，探索过才显示。地形仍只在已探索裁剪内画。
// 1E.30 Ambient life reads only the player's local scene. No chart discovery, world RNG, time or reward changes.
const SeaLife=(()=>{
 const random=Math.random,between=(a,b)=>a+(b-a)*random();
 let active=null,preview=[],clock=0,stamp=0,nextCloud=between(14,24),nextAnimal=between(4,8),puff;
 function hide(){active=null;preview=[];stamp=0}
 function reset(){hide();clock=0;nextCloud=between(14,24);nextAnimal=between(4,8)}
 function classify(near,lat,weather,wind,moored){
  if(moored||weather==='fog'||wind>1.19)return 'quiet';
  if(near.id||near.shore<=42||near.gap<=24)return 'gull';
  if(lat>.77||near.reef)return 'quiet';
  return 'dolphin'
 }
 function local(){
  return classify(nearby(),Math.abs(2*view.selfShip.y/H-1),view.liveVision.weather,windNow().p,rig().port||rig().anchor||rig().pilot)
 }
 function play(){
  if(!playing||peek||!helm||$('ashore').open)return;
  hide();preview=['gull','dolphin','cloud'];schedule();
  notify('实景预览 · 海鸥、海豚与薄云')
 }
 // Keep one world position even when the helmsman changes course or zoom.
 function placeCloud(a,x,y,s){
  const dx=Math.sin(heading),dy=-Math.cos(heading);
  const span=Math.min(w/Math.max(.01,Math.abs(dx)),h/Math.max(.01,Math.abs(dy)))/s;
  const radius=view.liveVision.radius;
  const ahead=Math.min(radius*.79,span*(a.demo && !helm.running ? .20 : .36));
  const across=a.dir*Math.min(radius*.26,Math.min(w,h)/s*between(.10,.19));
  a.x=mod(x+dx*ahead-dy*across);a.y=y+dy*ahead+dx*across;
  a.prevX=x;a.prevY=y;
  a.width=Math.min(clip(Math.min(w*.54,h*.74),165,580)/s,1.18*radius);
  a.turn=.13*a.dir;a.path=0;a.fadeAt=2*ahead+.60*a.width
 }
 function cloud(c,a,x,y,s,dt){
  const distance=Math.hypot(delta(x,a.prevX),y-a.prevY);
  a.prevX=x;a.prevY=y;
  // The breeze can carry the cloud only a small fraction of the ship's actual displacement.
  const b=windNow(),drift=Math.min(distance*.055,dt*.28)*clip(b.p,.3,1);
  a.x=mod(a.x+b.x*drift);a.y+=b.y*drift;a.path+=distance;
  const X=w/2+delta(a.x,x)*s,Y=h/2+(a.y-y)*s,len=a.width*s;
  const age=clock-a.start;
  const alpha=.30*clip(Math.min(age/1.8,(a.duration-age)/2.5,(a.fadeAt-a.path)/(.48*a.width)),0,1);
  if(!alpha||X<-len||X>w+len||Y<-len||Y>h+len)return;

  if(!puff){
   puff=document.createElement('canvas');puff.width=640;puff.height=420;
   const g=puff.getContext('2d'),r=dice(977);
   g.translate(320,210);g.rotate(-.21);
   for(let i=0;i<49;i++){
    let x=(r()-.5)*395,y=(r()-.5)*134*(1-Math.abs(x)/405),size=26+r()*65;
    g.save();g.translate(x,y);g.scale(1.32,.82);
    let grad=g.createRadialGradient(0,0,0,0,0,size);
    grad.addColorStop(0,'rgba(255,255,250,.18)');grad.addColorStop(.44,'rgba(253,254,252,.115)');grad.addColorStop(1,'rgba(245,253,255,0)');
    g.fillStyle=grad;g.fillRect(-size,-size,size*2,size*2);g.restore()
   }
  }
  c.save();c.globalAlpha=alpha;c.translate(X,Y);
  c.rotate(a.turn);c.drawImage(puff,-len/2,-len*.33,len,len*.66);c.restore()
 }
 const wing=new Path2D('M-1 1 Q-2 -8 6 -18 Q4 -24 -5 -33 Q-1 -25 -3 -21 Q-8 -15 -6 -11 L-4 -6 L-5 -2Z');
 const tip=new Path2D('M6 -18 Q4 -24 -5 -33 L-3 -29 L-5 -29 L-2 -26 L-4 -26 Q0 -21 -1 -19Z');
 const body=new Path2D('M-13 -3 L-7 -1 Q-2 -4 6 -2 Q11 -3 12 0 Q10 3 6 2 Q-3 4 -7 1 L-13 3Z');
 function gull(c,t,a){
  let size=clip(Math.min(w,h)/920,.46,.92);
  for(let i=0;i<a.count;i++){
   const u=t-i*.039,phase=u*32+i*2,flap=Math.sin(phase)*Math.pow(Math.max(0,Math.cos(phase*.22)),2);
   const x=(-.13+1.4*u)*w,y=h*(a.band+.07*Math.sin(t*4.2)+.07*t)+(i%2?1:-1)*Math.ceil(i/2)*size*63;
   const xx=a.dir>0?x:w-x;
   c.save();c.translate(xx,y);c.rotate((a.dir<0?pi:0)+a.dir*(.22*Math.cos(t*4.2)+.05));
   c.scale(size*(1-.08*i),size*(1-.08*i));c.globalAlpha=clip(Math.min(t,1-t)*9,0,1);
   for(let k of [-1,1]){
    c.save();c.scale(1,k*(.95+.045*k*Math.sin(phase*.5)-Math.abs(flap)*.43));c.transform(1,0,flap*.09,1,0,0);
    c.fillStyle='#eaf0ef';c.strokeStyle='#2e474f98';c.lineWidth=1.3;c.stroke(wing);c.fill(wing);
    c.fillStyle='#a6b9c2';c.fill(new Path2D('M-3 -2 L-4 -11 L4 -19 L-1 -10Z'));c.fillStyle='#283e4b';c.fill(tip);c.restore()
   }
   c.fillStyle='#fdad44';c.fillRect(10,-.72,5,1.6);c.fillStyle='#fffdf2';c.fill(body);
   c.fillStyle='#1d3241';c.fillRect(9,-1.8,1,1);c.restore()
  }
 }
 const back=new Path2D('M-26 0 Q-10 -1 -5 -5 Q7 -9 17 -5 Q21 -4 22 -2 L27 -1 Q30 0 27 1 L22 2 Q15 8 3 6 Q-7 4 -14 2Z');
 const fluke=new Path2D('M-20 0 Q-22 -8 -30 -10 Q-27 -3 -28 0 Q-27 3 -30 10 Q-22 8 -20 0Z');
 function splash(c,x,y,t,z){
  if(t<=0||t>=1)return;
  c.save();c.translate(x,y);c.scale(z,z);c.globalAlpha=.77*(1-t);
  c.strokeStyle='#ddfff9';c.lineWidth=1.55*(1-t)+.2;
  c.beginPath();c.ellipse(0,0,5+21*t,3+17*t,.3,0,tau);c.stroke();
  c.fillStyle='#ecffff';
  for(let j=0;j<23;j++){
   const a=j*2.4,r=(7+j%6*5)*Math.sqrt(t);
   c.beginPath();c.arc(Math.cos(a)*r,Math.sin(a)*r-t*(1-t)*22,.48+j%3*.54,0,tau);c.fill()
  }
  c.restore()
 }
 function leap(c,t,a,x,y,s){
  const X=w/2+delta(a.x,x)*s,Y=h/2+(a.y-y)*s;
  const size=clip(s*.31,.64,1.54),u=clip((t-.10)/.64,0,1),arc=Math.sin(pi*u),d=115*size;
  c.save();c.translate(X,Y);c.rotate(a.angle);
  splash(c,-d*.5,0,(t-.09)*2.65,size);splash(c,d*.5,0,(t-.73)*3.75,size);
  if(t<.81){
   const dx=d*(u-.5);
   c.save();c.translate(dx,5*size);c.scale(size,size);c.fillStyle='rgba(5,45,62,.34)';c.fill(back);c.fill(fluke);c.restore();
   c.translate(dx,0);c.rotate(-a.angle);c.translate(0,-arc*23*size);c.rotate(a.angle+.15*Math.cos(pi*u));
   c.scale(size*(.83+.22*arc),size*(.84+.26*arc));c.globalAlpha=.9*clip(Math.min(t,.81-t)*8,0,1);
   c.fillStyle='#244755';c.save();c.translate(-16,0);c.rotate(Math.sin(u*tau)*.39);c.translate(16,0);c.fill(fluke);c.restore();
   c.fill(new Path2D('M9 -3 Q4 -12 -5 -13 L2 -4 M9 3 Q4 12 -5 13 L2 4'));
   let g=c.createLinearGradient(0,-6,0,6);g.addColorStop(0,'#d3edef');g.addColorStop(.36,'#6894a3');g.addColorStop(.65,'#305067');g.addColorStop(1,'#9bc2c9');
   c.fillStyle=g;c.strokeStyle='#18344a';c.lineWidth=.7;c.stroke(back);c.fill(back);c.fillStyle='#213e4e';
   c.fill(new Path2D('M4 1 Q0 -5 -8 -6 L-4 0Z'));c.fillRect(17,-3,1.5,1.5);
   c.strokeStyle='#e2faff';c.lineWidth=.8;c.beginPath();c.moveTo(6,-4);c.quadraticCurveTo(15,-5,18,-3);c.stroke()
  }
  c.restore()
 }
 function findJump(a,x,y,s){
  const range=Math.min(view.liveVision.radius-9,Math.min(w,h)*.295/s);
  for(const angle of [heading-pi/2,heading-pi/2+.25,heading-pi/2-.25]){
   for(const side of [a.dir,-a.dir]){
    let X=x-Math.sin(angle)*range*side,Y=y+Math.cos(angle)*range*side;
    let span=clip(s*.31,.64,1.54)*95/s;
    if(range*s<Yard.length(s)*.36+30||Math.hypot(span,range)+6>view.liveVision.radius)continue;
    let clear=true;
    for(let i=-8;i<=8&&clear;i++){
     const u=X+i*span*Math.cos(angle)/8,v=Y+i*span*Math.sin(angle)/8;
     for(let j=-1;j<=1;j++)if(blocked(u-j*5*Math.sin(angle),v+j*5*Math.cos(angle))){clear=false;break}
    }
    if(clear){Object.assign(a,{x:mod(X),y:Y,angle});return true}
   }
  }
  return false
 }
 function draw(c,x,y,s){
  if(!playing||peek||!helm||document.hidden||$('ashore').open||$('yard').open||$('watch').open){stamp=0;return}
  const now=performance.now()/1000,dt=stamp?clip(now-stamp,0,.20):0;stamp=now;
  const demo=active?.demo||preview.length;
  if(!demo&&active?.kind==='cloud'&&!helm.running&&Ocean.level&&view.liveVision.weather!=='fog'&&!rig().port&&!rig().anchor){
   cloud(c,active,x,y,s,0);return
  }
  if(!demo&&(view.liveVision.isNight||!helm.running||!Ocean.level||rig().pilot||rig().port||rig().anchor||view.liveVision.weather==='fog')){
   active=null;return
  }
  clock+=dt;
  if(!active){
   let kind=preview.shift();
   if(!kind){
    if(clock<nextCloud&&clock<nextAnimal)return;
    if(clock>=nextAnimal){
     const region=local();
     if(region==='gull')kind='gull';
     if(region==='dolphin'&&random()<.56)kind='dolphin';
     nextAnimal=clock+(kind==='gull'?between(64,112):kind?between(115,195):between(23,42))
    }
    if(!kind&&clock>=nextCloud){kind='cloud';nextCloud=clock+between(53,93)}
    if(!kind)return
   }
   const a={kind,dir:random()<.5?1:-1,band:between(.16,.28),count:random()<.6?2:3,start:clock,demo:!!demo,
    duration:kind==='cloud'?(demo?12:56):kind==='gull'?(demo?4.7:6.8):2.35};
   if(kind==='cloud')placeCloud(a,x,y,s);
   if(kind==='dolphin'&&!findJump(a,x,y,s)){
     if(demo){notify('附近没有足够水面，跳过海豚预览');schedule()}else nextAnimal=clock+16;
     return
   }
   active=a
  }
  const a=active,t=clip((clock-a.start)/a.duration,0,1);
  if(a.demo)schedule();
  if(a.kind==='cloud')cloud(c,a,x,y,s,dt);
  else if(a.kind==='gull')gull(c,t,a);
  else leap(c,t,a,x,y,s);
  if(t>=1||(a.kind==='cloud'&&a.path>=a.fadeAt)){active=null;if(!a.demo&&a.kind==='cloud')nextCloud=Math.max(nextCloud,clock+34);if(a.demo&&!preview.length){nextAnimal=clock+45;nextCloud=clock+30}}
 }
 return {draw,hide,reset,play,local,classify,get kind(){return active?.kind||''}}
})();
// 1E.28 未探索深蓝纯色迷雾（不灰白、无云纹），探索边缘一圈羽化。
const FogEdge=(()=>{
 const buf=document.createElement('canvas'),g=buf.getContext('2d');
 const mask=document.createElement('canvas'),m=mask.getContext('2d');
 let ratio=0,pad=0;
 function fillFog(c,width,height){
  c.fillStyle='#0e3a54';c.fillRect(0,0,width,height) // 1E.28 深蓝纯色迷雾，无渐变、无云纹
 }
 function start(c,x,y,s){
  if(s<.8){ratio=0;return}
  ratio=Math.min(.34,600/w,380/h) /* 1E.28 羽化缓冲降分辨率 */;pad=32;
  let ww=Math.ceil(w*ratio)+2*pad,hh=Math.ceil(h*ratio)+2*pad;
  if(buf.width!==ww||buf.height!==hh){buf.width=mask.width=ww;buf.height=mask.height=hh}
  g.setTransform(ratio,0,0,ratio,pad,pad);fillFog(g,w,h);
 }
 function soften(c,core,feather){
  if(!ratio||feather*ratio<1.25)return;
  m.setTransform(1,0,0,1,0,0);m.clearRect(0,0,mask.width,mask.height);
  m.setTransform(ratio,0,0,ratio,pad,pad);m.fill(core);
  g.save();g.setTransform(1,0,0,1,0,0);g.globalCompositeOperation='destination-out';
  g.filter='blur('+Math.min(6,feather*ratio*.58)+'px)';
  g.drawImage(mask,0,0);g.restore();
  c.drawImage(buf,pad,pad,w*ratio,h*ratio,0,0,w,h);
 }
 return {start,soften,fillFog}
})();
// Only the presentation eases. Never modify recorded radii, vision checks or the log.
const Haze=(()=>{
 let active=null;
 function reset(){active=null}
 function phase(now){
  if(!active)return null;
  const f=clip((now-active.start)/active.ms,0,1);
  if(f>=1){active=null;return null}
  const radius=active.from+(active.to-active.from)*f*f*(3-2*f);
  return {radius,index:active.index,grows:active.to>active.from,known:active.known}
 }
 function change(old,r,index,known){
  if(!old||old===r)return;
  const time=performance.now(),prev=phase(time),from=prev?.radius??old;
  active={from,to:r,index,known:prev?.known??known,start:time,ms:r>from?1550:920};
  schedule()
 }
 return {reset,phase,change}
})();

function fogView(){
 let c=ctx,cx0=peek?cx:view.selfShip.x,cy0=peek?cy:view.selfShip.y,r=view.liveVision.radius;
 if(tween){
   const remaining=clip(1-(performance.now()-tween.time)/tween.span,0,1);
   if(remaining){cx0+=remaining*tween.dx;cy0+=remaining*tween.dy;schedule()}else tween=null
 }
 // 1E.26 绘制船位=逻辑船位+下一步位移×fraction，相机与揭示圈随之每帧小步匀速推进，不改存档/判定。
 const smooth=!peek&&helm?.running&&fraction>0;
 if(smooth){cx0+=sailDelta.dx*fraction;cy0+=sailDelta.dy*fraction}
 const camX=mod(cx0),camY=cy0;visibleBox=visibleRegion(camX,camY,scale);Ocean.prep(peek?view.selfShip.x:camX,peek?view.selfShip.y:camY,scale);
 const px=x=>w/2+delta(x,camX)*scale,py=y=>h/2+(y-camY)*scale;
 const phase=Haze.phase(performance.now());
 if(phase)schedule();
 let sx=peek?px(view.selfShip.x):w/2,sy=peek?py(view.selfShip.y):h/2,R=scale*(phase?.radius??r);
 const lastR=cover.at(-1);
 const full=!phase&&!peek&&!tween&&lastR&&Math.abs(delta(lastR[0],camX)-delta(lastR[2],camX))<W/2&&
  (lastR[4]-Math.hypot(delta(lastR[2],camX),lastR[3]-camY))*scale>Math.hypot(w,h)/2+30+30/Math.min(.34,600/w,380/h);
 c.save();FogEdge.fillFog(c,w,h);if(!full)FogEdge.start(c,camX,camY,scale);
 c.save();c.strokeStyle='#adc8bf19';c.lineWidth=1;c.beginPath();
 const space=(peek?(scale<.18?630:scale<.8?210:scale<2?90:45):45)*scale;for(let i=mod(w/2-camX*scale,space);i<w;i+=space){c.moveTo(i,0);c.lineTo(i,h)}
 for(let i=mod(h/2-camY*scale,space);i<h;i+=space){c.moveTo(0,i);c.lineTo(w,i)}c.stroke();
 if(!helm&&!peek&&w>640){
 c.translate(w-90,89);c.strokeStyle='#edd9a392';c.fillStyle='#edd9a3';c.textAlign='center';c.font='12px serif';c.fillText('北',0,-55);
 for(let i=0;i<32;i++){c.rotate(pi/16);c.beginPath();c.moveTo(0,42);c.lineTo(0,i%4===3?46:44);c.stroke()}
 c.beginPath();c.arc(0,0,37,0,tau);c.stroke();
 for(let i=0;i<8;i++){let a=i%2===0?48:27;c.beginPath();c.moveTo(-6,-6);c.lineTo(0,-a);c.lineTo(0,0);c.fill();c.lineTo(6,-6);c.lineTo(0,-a);c.stroke();c.rotate(pi/4)}
 }c.restore();
 // Only draw terrain within the union of observed passages. No site names or links outside the known set.
 const rim=new Path2D(),core=new Path2D(),halo=new Path2D();
 const feather=clip(scale*3.7,0,28);
 function capsule(a,b,d,e,rr){
   const angle=Math.atan2(e-b,d-a);
   for(const path of [rim,core,halo]){
    const radius=path===rim?rr:path===core?rr-feather:rr+2;
    if(radius<.01)continue;
    path.moveTo(a+radius*Math.sin(angle),b-radius*Math.cos(angle));
    path.arc(d,e,radius,angle-pi/2,angle+pi/2);path.arc(a,b,radius,angle+pi/2,angle+1.5*pi);path.closePath()
   }
 }
 if(!full)for(let id of [...new Set([data.home,...journey.map(t=>t.to),...(helm?.rig?.visits||[])])]){
 let p=data.ports[id],x=px(p.x),y=py(p.y),r=scale*55;
 if(id===data.home||id==='PORT_002'){let ny=y-50*scale;capsule(x,ny,x,ny,r)}
 }
 if(!full)for(let i=0;i<cover.length;i++){
  let [x,y,u,v,rad]=cover[i];
  if(phase?.grows&&i>=phase.index)rad=Math.min(rad,phase.radius);
  let a=px(x),b=py(y),d=px(u),e=py(v),rr=rad*scale;
  if(Math.min(a,d)>w+rr||Math.max(a,d)<-rr||Math.min(b,e)>h+rr||Math.max(b,e)<-rr)continue;
  if(Math.abs(a-d)>W*scale/2)continue;
  capsule(a,b,d,e,rr)
 }
 if(!full&&smooth)capsule(px(view.selfShip.x),py(view.selfShip.y),w/2,h/2,(phase?.radius??r)*scale); // 1E.26 揭示边缘连续推进（仅绘制，不入 cover）
 if(!full)c.clip(rim) // 1E.33 只按已探索cover裁剪,删visibleBox矩形裁剪(直边把已探索区切回迷雾);探索过永久清晰
 let A=w/2-camX*scale,B=h/2-camY*scale;
 for(let n=-1;n<=1;n++){
  let left=A+n*W*scale;if(left>w||left+W*scale<0)continue;
  c.save();c.translate(left,B);c.scale(scale,scale);
  const local=camX-n*W,hs=w/2/scale+2,vs=h/2/scale+2;
  if(!(scale>=1&&playing&&mode==='atlas'&&!globe&&local-hs>2950&&local+hs<3750&&camY-vs>1150&&camY+vs<1850))c.drawImage(im.atlas,0,0,W,H);
  if(!peek||scale>.23)plot(c,scale,n*W);c.restore()
 }
 // 1E.25 统一一层纯色迷雾：已探索区一律清晰，不再叠实时视距压暗圈（原 dim 渐变与探索边缘形成两道边界）。
 // 1E.32 The existing terrain clip and feathering also mask the live sky and wildlife.
 if(!peek)SeaLife.draw(c,camX,camY,scale);
 c.restore();if(!full){c.save();c.clip(halo);FogEdge.soften(c,core,feather);c.restore()}
 c.save();if(!full)c.clip(rim);
 c.lineWidth=Ocean.level?1.2:2;c.strokeStyle=Ocean.level?'#fbe1abac':'#fbe1ab';c.beginPath();
 let lastX=null,lastY=null;
 for(let [x,y,u,v] of cover){
  let a=px(x),b=py(y),d=px(u),e=py(v);
  if(Math.min(a,d)>w+40||Math.max(a,d)<-40||Math.min(b,e)>h+40||Math.max(b,e)<-40){lastX=null;continue} /* 1E.28 航迹线视口剔除 */
  if(lastX===null||Math.hypot(lastX-a,lastY-b)>3.01*scale)c.moveTo(a,b);else c.lineTo(a,b);
  if(Math.abs(d-a)<W*scale/2)c.lineTo(d,e);else c.moveTo(d,e);
  lastX=d;lastY=e
 }c.stroke();if(!peek){NearWater.draw(c,camX,camY,scale);Ocean.wake(c,camX,camY,scale)} // 1E.34 参照物在尾迹/船之下,同受已探索裁剪
 c.restore();c.save();c.strokeStyle='#f9f4cc88';c.lineWidth=1;
 c.textAlign='center';c.font='bold 13px sans-serif';c.strokeStyle='#102e3f';c.lineWidth=4;c.fillStyle='#f4e1af';
 for(let p of Object.values(view.knownPlaces)){
  if(phase?.grows&&phase.known&&!phase.known.has(p.placeId)&&Math.hypot(delta(p.x,view.selfShip.x),p.y-view.selfShip.y)>phase.radius)continue;
  let x=px(p.x),y=py(p.y);if(x<-80||x>w+80||y<-40||y>h+40)continue; /* 1E.28 标签视口剔除 */
  if(peek&&scale<.34&&!data.ports[p.placeId])continue;if(peek){if(Math.abs(x-sx)<66&&Math.abs(y-sy)<66)y+=48}
  else{
   let r=Yard.length(scale),dy=Math.abs(Math.cos(heading)),dx=Math.abs(Math.sin(heading));
   const dyMax=r*(.56*dy+.27*dx)+15,dxMax=r*(.56*dx+.27*dy)+34;
   if(Math.abs(x-sx)<dxMax&&Math.abs(y+15-sy)<dyMax){
    if(dy>.68){x=sx+(x<sx?-1:1)*(r*.33+48);y=sy-11}
    else{y=sy+Math.min(dyMax-5,h*.34);x=sx}
   }
  }
  c.strokeText(p.name,x,y+19);c.fillText(p.name,x,y+19)
 }
 for(let p of view.liveVision.visibleShips){
  if(phase?.grows&&Math.hypot(delta(p.x,view.selfShip.x),p.y-view.selfShip.y)>phase.radius)continue;
  c.save();c.translate(px(p.x),py(p.y));c.rotate(Number.isFinite(p.heading)?p.heading:-1);c.globalAlpha=.94;Yard.npc(c,p);c.restore()}
 if(peek){drawFix(c,sx,sy);c.restore();return}if(helm){gangway(c);paintHeading(c);pilotLine(c)}c.translate(sx,sy);c.rotate(heading);Yard.render(c);c.restore() // 1E.34 静态水面船头V形已并入Ocean.wake的bowWave,旧两线删除
}
function toShip(){active='manual';follow=true;cx=view.selfShip.x;cy=view.selfShip.y;z=camMode==='B'?comfortScale()/unit():clip(Math.min(w/(w<600?139:205),h/155)/unit(),6,limitZoom());clamp();schedule()}
function setPlay(enable){SeaLife.reset();Haze.reset();earthView=false;document.body.classList.remove('earth');if(peek)hidePeek();Ocean.reset();
 pauseRun();clear();playing=enable;globe=false;mode='atlas';focusArt=0;
 document.body.classList.toggle('sailing',enable);bridgeMode();arrows();$('toast').hidden=true;size();if(enable){toShip();refresh()}else locate('bay');schedule()
}
function notify(msg){$('toast').innerText=msg;$('toast').hidden=false;clearTimeout(notify.timer);notify.timer=setTimeout(()=>$('toast').hidden=true,3300)}
function changeSeed(n){
 if(n===L.seed)return
 if((freeTemp||travel||journey.length)&&!confirm('换局会离开当前航程。已手动保存的档不会被覆盖。继续吗？'))return;
 freeTemp=routeTemp='';$('captainBtn').textContent='航行';initExp(n);mode='atlas';marksOn=true;show.ports=true;locate('bay');notify(seedName()+' · 13 港固定 · '+sites.length+' 处局部点位')
}
function snapshot(){return JSON.stringify({schema:helm?'chart-helm-1e8':'chart-session-1e21',helm:helm?{...helm,running:false}:undefined,layout:L,ship:S,at,journey,travel,cover,waiting,heading,playing})}
function restore(raw){
 const q=JSON.parse(raw);
 if(!['chart-helm-1e2','chart-helm-1e7','chart-helm-1e8','chart-session-1e','chart-session-1e21'].includes(q.schema)||q.ship.worldTruth.seed!==q.layout.seed||!Array.isArray(q.cover)||!q.cover.length||q.cover.some(t=>t.length!==5||!t.every(Number.isFinite)||![10,12,14,18,20,24,28,30,36,40,42,48,54,56,60,72,80,84,96,108,112,120,144,168,216].includes(t[4])))throw Error();
 if(!Number.isSafeInteger(q.layout.seed)||q.layout.seed<=0||!Number.isFinite(q.heading)||typeof q.playing!=="boolean"||typeof q.waiting!=="boolean"||!Array.isArray(q.journey)||q.journey.some(j=>!data.ports[j.to]||!data.ports[j.from]))throw Error();
 if(q.ship.width!==W||q.ship.height!==H||!Array.isArray(q.ship.knowledge.H01.tracks)||q.ship.actorId!=="H01"||!Number.isSafeInteger(q.ship.worldTruth.hour)||q.ship.worldTruth.hour<0)throw Error();
 const savedShip=q.ship.worldTruth.ships.SHIP_001;
 if(!savedShip||!Number.isFinite(savedShip.x)||savedShip.x<0||savedShip.x>=W||!Number.isFinite(savedShip.y)||savedShip.y<0||savedShip.y>H)throw Error();
 if(JSON.stringify(q.ship.worldTruth.sites)!==JSON.stringify(q.layout.sites)||JSON.stringify(q.ship.worldTruth.ports)!==JSON.stringify(q.layout.fixedPorts))throw Error();
 for(let [id,t] of Object.entries(q.layout.sites)){if(!/^SITE_ZONE_/.test(id)||t.id!==id||!Number.isFinite(t.x)||!Number.isFinite(t.y)||!Number.isFinite(t.radius)||!Number.isFinite(t.rotationDeg)||!/^ZONE_0[1-6]$/.test(t.zoneId)||typeof t.name!=="string"||/[<>&]/.test(t.name))throw Error()}
 if(q.travel){let l=data.legs.find(e=>e.id===q.travel.id);if(!l||![l.start,l.end].includes(q.travel.from)||![l.start,l.end].includes(q.travel.to)||q.travel.from===q.travel.to||JSON.stringify(q.travel.pts)!==JSON.stringify(l.start===q.travel.from?l.points:l.points.slice().reverse())||!Number.isInteger(q.travel.elapsed)||q.travel.elapsed<0||q.travel.elapsed>=l.distance)throw Error()}
 let restored=MapGen.restoreLayout(JSON.stringify(q.layout),data).layout;
 if(!MapGen.checkNavigability(data,restored.sites).ok||!Number.isFinite(q.ship.worldTruth.ships.SHIP_001.x)||!Number.isFinite(q.ship.worldTruth.ships.SHIP_001.y))throw Error();
 if(q.travel?!data.legs.some(l=>l.id===q.travel.id):!data.ports[q.at])throw Error();
 let v=FogSystem.getPlayerView(q.ship),nextHelm=checkHelm(q);
 pauseRun();for(const id of ['ashore','watch','yard','book']){const d=$(id);if(d.open)d.close()}
 if(!['chart-helm-1e8','chart-session-1e21'].includes(q.schema))q.cover.forEach(t=>t[4]*=4); // 1E.21 旧档探索半径按新基数×4迁移，走过的路同步变宽
 helm=nextHelm;if(helm?.rig)Yard.setVessel(helm.rig.vessel);earthView=false;document.body.classList.remove('earth');L=restored;S=q.ship;at=q.at;journey=q.journey;travel=q.travel;cover=q.cover;heading=q.heading;waiting=q.waiting;view=v;indexWorld();setPlay(q.playing);notify('已恢复 '+seedName()+' · 第 '+v.hour+' 小时')
}
function doSave(){pauseRun();syncPanel();try{localStorage.setItem(helm?helmSlot:slot,snapshot());notify('已保存本局布局、船位与见闻 · 第 '+view.hour+' 小时')}catch{notify('浏览器无法保存，请使用导出')}}
function doLoad(){try{let raw=localStorage.getItem(helm?helmSlot:slot)||(helm&&localStorage.getItem('sealord.chart.helm.1e2'));if(!raw)return notify('本浏览器还没有本地存档');restore(raw)}catch{notify('存档不兼容或浏览器禁止读取')}}


let page=0;
for(let k of new Set(items.map(x=>x[1]))){let op=new Option(k,k);$('category').add(op)}
function gallery(){
 const q=$('q').value.trim().toUpperCase(),k=$('category').value,used=$('inuse').value;
 let list=items.map((a,i)=>[i+1,...a]).filter(([id,name,type])=>(pattern(id)+name).includes(q)&&(!k||k===type)&&(!used||ledger.has(id)===(used==='1')));
 let max=Math.max(1,Math.ceil(list.length/15));page=clip(page,0,max-1);
 $('grid').replaceChildren();$('report').textContent='已接入 '+items.length+' 件 · 本局配置 '+ledger.size+' 种 · 备用 '+(items.length-ledger.size)+' 种。选中已配置的素材可前往位置。';
 for(let [i,name,t,r,ht,use] of list.slice(page*15,page*15+15)){
  let b=document.createElement('button'),box=document.createElement('canvas');box.width=box.height=210;
  paint(box.getContext('2d'),i,105,105,210);b.appendChild(box);let entry=ledger.get(i);
  let label=document.createElement('span');label.textContent=pattern(i)+' '+name;b.append(label);
  let status=document.createElement(entry?'b':'small');status.textContent=entry?'定位 · '+entry[3]+' 处':'备用 · '+r+' px';b.append(status);
  b.title=use+' · '+r+'×'+ht;
  b.onclick=()=>{if(!entry){notify(pattern(i)+' '+name+' · 备用');$('report').textContent=name+'　'+r+'×'+ht+'　'+use;return}
   $('book').close();clear();globe=false;mode='atlas';marksOn=true;show.ports=true;active='manual';cx=entry[0];cy=entry[1];z=clip(Math.min(w,h)/(Math.max(105,entry[2]*3)*unit()),2,55);focusArt=i;clamp();schedule()
  };$('grid').append(b)
 }
 $('number').textContent=list.length+' 件　'+(page+1)+' / '+max;$('prev').disabled=page===0;$('nxt').disabled=page>=max-1
}
function aim(){
 if(!focusArt||playing||globe||!marksOn||mode!=='atlas')return;
 let [x,y,d]=ledger.get(focusArt);if(!inExplored(x,y))return;let u=w/2+delta(x,cx)*scale,v=h/2+(y-cy)*scale;
 ctx.save();ctx.beginPath();ctx.arc(u,v,Math.min(d*scale*.68,Math.min(w,h)*.34),0,tau);ctx.lineWidth=1.7;ctx.strokeStyle='#ffdb83';ctx.setLineDash([6,4]);ctx.stroke();ctx.font='bold 15px sans-serif';ctx.textAlign='center';ctx.fillStyle='#fff3bd';ctx.lineWidth=4;ctx.strokeStyle='#102d3b';let msg=pattern(focusArt)+' · '+items[focusArt-1][0];ctx.strokeText(msg,u,v+Math.min(d*scale*.68,Math.min(w,h)*.34)+22);ctx.fillText(msg,u,v+Math.min(d*scale*.68,Math.min(w,h)*.34)+22);ctx.restore()
}
$('catalog').onclick=()=>{gallery();$('book').showModal()};
$('closeBook').onclick=()=>$('book').close();$('prev').onclick=()=>{page--;gallery()};$('nxt').onclick=()=>{page++;gallery()};
for(let name of ['q','category','inuse'])$(name).oninput=()=>{page=0;gallery()};
$('trial').onclick=()=>{marksOn=!marksOn;mode='atlas';globe=false;clear();schedule()};
$('aSeed').onclick=()=>changeSeed(101);$('bSeed').onclick=()=>changeSeed(202);
$('reroll').onclick=()=>changeSeed(1000+Math.floor(Math.random()*899999));
$('save').onclick=doSave;$('load').onclick=doLoad;
$('export').onclick=()=>{
 pauseRun();syncPanel();
 let a=document.createElement('a'),url=URL.createObjectURL(new Blob([snapshot()],{type:'application/json'}));a.download='大航海_地图试航_'+L.seed+'_'+view.hour+'.json';a.href=url;a.click();setTimeout(()=>URL.revokeObjectURL(url),3000)
};
$('import').onclick=()=>$('importFile').click();
$('importFile').onchange=async e=>{let f=e.target.files[0];e.target.value='';if(!f)return;try{if(f.size>12000000)throw Error();restore(await f.text())}catch{notify('未导入。请选择本版导出的地图试航档。')}};
$('pick').onclick=()=>setPlay(true);
$('begin').onclick=()=>{
 if(!ready)return;
 setPlay(true);
 if(waiting)return;
 if(travel)cruise();else if(!journey.length)depart(departures()[0])
};
$('near').onclick=()=>{marksOn=true;mode='atlas';show.ports=true;locate('near')};
$('reset').onclick=()=>playing?toShip():locate('all');
for(let name of ['all','bay','edge'])$(name).onclick=()=>{if(name!=='all'){mode='atlas';marksOn=true}locate(name)};
document.addEventListener('visibilitychange',()=>{if(document.hidden){pauseRun();syncPanel()}});
$('begin').disabled=$('pick').disabled=true;initExp(101);locate('bay')


new ResizeObserver(()=>{if(w!==cv.clientWidth||h!==cv.clientHeight||dpr!==Math.min(devicePixelRatio||1,1.5))size()}).observe(cv);size();
const hd={"22": "assets/large22.webp", "5": "assets/large5.webp", "7": "assets/large7.webp", "13": "assets/large13.webp", "255": "assets/large255.webp"};
for(const [id,src] of Object.entries(hd))files['large'+id]=src;
const b64url=async v=>{try{const r=await fetch(v+'.b64');if(!r.ok)throw 0;const t=(await r.text()).replace(/\s/g,'');const bin=atob(t);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return URL.createObjectURL(new Blob([u],{type:v.endsWith('.mp3')?'audio/mpeg':'image/webp'}))}catch(e){return v}};
Promise.all(Object.entries(files).map(async([id,v])=>{let a=im[id]=new Image();a.src=await b64url(v);return a.decode()})).then(()=>{ready=true;$('captainBtn').disabled=$('begin').disabled=$('pick').disabled=false;$('loading').hidden=true;captainTrial();schedule()}).catch(()=>$('loading').textContent='请下载完整 HTML，用新版 Chrome 或 Edge 打开');

// 1E.35 航行声音三档绑定(占位合成音):01停泊/02正常/03快速三条同时循环,只调音量交叉淡化。
// 速度比 r=SpeedFeel.value(0..1,已含船型/收帆/停船平滑);公式按说明:01=max(0,1-2r),02=1-|r-.5|*2,03=max(0,2r-1)。
// 首次点击/按键后启动(浏览器自动播放限制);不改世界大小/船速数值/迷雾口径/存档。
const SailSound=(()=>{
 const SRC=["assets/sail1.mp3", "assets/sail2.mp3", "assets/sail3.mp3"];
 let tracks=null,started=false,muted=false,master=.8;const cur=[0,0,0];
 try{const p=JSON.parse(localStorage.getItem('sealord.sound')||'null');if(p){muted=!!p.muted;if(p.vol>=0&&p.vol<=1)master=p.vol}}catch(e){}
 const btn=document.getElementById('soundBtn'),vol=document.getElementById('soundVol');
 function save(){try{localStorage.setItem('sealord.sound',JSON.stringify({muted,vol:master}))}catch(e){}}
 function label(){if(btn)btn.textContent=muted?'静音':'声音开';if(vol)vol.value=Math.round(master*100)}
 function targets(r){r=Math.max(0,Math.min(1,r||0));return [Math.max(0,1-r*2),1-Math.abs(r-.5)*2,Math.max(0,r*2-1)]}
 function start(){
  if(started)return;started=true;
  tracks=SRC.map(src=>{const a=new Audio();a.loop=true;a.preload='auto';a.volume=0;b64url(src).then(u=>{a.src=u;a.play().catch(()=>{})});return a});
 }
 function tick(){
  if(!tracks)return;
  const t=targets(typeof SpeedFeel!=='undefined'?SpeedFeel.value:0),k=muted?0:master;
  for(let i=0;i<3;i++){cur[i]+=(t[i]*k-cur[i])*.18;if(Math.abs(t[i]*k-cur[i])<.001)cur[i]=t[i]*k;tracks[i].volume=Math.max(0,Math.min(1,cur[i]))}
 }
 addEventListener('pointerdown',start,{once:true});
 addEventListener('keydown',start,{once:true});
 if(btn)btn.addEventListener('click',()=>{start();muted=!muted;label();save()});
 if(vol)vol.addEventListener('input',()=>{start();master=vol.value/100;if(master>0)muted=false;label();save()});
 label();setInterval(tick,100);
 return {targets,start,get state(){return{started,muted,master,cur:cur.slice()}}};
})();
