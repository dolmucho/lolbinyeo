// Port of server/lanes.py + server/ingest.py. Also trims raw LCU JSON to a compact form we store.
export const LANES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
const MAP_MAX = 14800;
const SMITE = 11;
const MIN_DURATION = 600;

export function validate(game) {
  if (game.gameType !== "CUSTOM_GAME") return "사용자 설정 게임이 아님";
  if (game.mapId !== 11) return "소환사의 협곡이 아님";
  const parts = game.participants || [];
  if (parts.length !== 10) return `참가자 ${parts.length}명 (10명 아님)`;
  const ids = game.participantIdentities || [];
  if (ids.filter((i) => i.player && i.player.puuid).length !== 10) return "봇 또는 식별 안 되는 참가자 포함";
  if ((game.gameDuration || 0) < MIN_DURATION) return "10분 미만 게임";
  return null;
}

const STAT_KEYS = ["kills", "deaths", "assists", "totalMinionsKilled", "neutralMinionsKilled", "goldEarned",
  "totalDamageDealtToChampions", "totalDamageTaken", "damageSelfMitigated", "visionScore", "wardsPlaced",
  "wardsKilled", "timeCCingOthers", "damageDealtToObjectives", "damageDealtToTurrets", "win",
  "champLevel", "item0", "item1", "item2", "item3", "item4", "item5", "item6", "perk0", "perkSubStyle"];

// per-team totals for the match list header (kills, gold, objectives)
function summarize(game, events) {
  const s = {};
  for (const t of [100, 200]) {
    const ps = game.participants.filter((p) => p.teamId === t);
    s[t] = { kills: ps.reduce((a, p) => a + (p.stats?.kills || 0), 0), gold: ps.reduce((a, p) => a + (p.stats?.goldEarned || 0), 0),
      dragons: 0, barons: 0, heralds: 0, grubs: 0, towers: 0, inhibs: 0 };
  }
  for (const e of events) {
    const x = s[e.team]; if (!x) continue;
    if (e.type === "ELITE_MONSTER_KILL") {
      if (e.monster === "DRAGON") x.dragons++; else if (e.monster === "BARON_NASHOR") x.barons++;
      else if (e.monster === "RIFTHERALD") x.heralds++; else if (e.monster === "HORDE") x.grubs++;
    } else if (e.type === "BUILDING_KILL") { if (e.building === "INHIBITOR_BUILDING") x.inhibs++; else x.towers++; }
  }
  return s;
}
const FRAME_KEYS = ["position", "totalGold", "minionsKilled", "jungleMinionsKilled", "xp"];

// Keep only what parse() and the gold graph need (~15KB instead of ~500KB).
export function compact(game, timeline) {
  const g = {
    gameId: game.gameId, gameCreationDate: game.gameCreationDate, gameDuration: game.gameDuration,
    gameType: game.gameType, mapId: game.mapId,
    participantIdentities: (game.participantIdentities || []).map((i) => ({
      participantId: i.participantId,
      player: { puuid: i.player?.puuid, gameName: i.player?.gameName || i.player?.summonerName || "", tagLine: i.player?.tagLine || "", profileIcon: i.player?.profileIcon },
    })),
    participants: game.participants.map((p) => ({
      participantId: p.participantId, teamId: p.teamId, championId: p.championId, spell1Id: p.spell1Id, spell2Id: p.spell2Id,
      timeline: { lane: p.timeline?.lane, role: p.timeline?.role },
      stats: Object.fromEntries(STAT_KEYS.map((k) => [k, p.stats?.[k] ?? 0])),
    })),
  };
  const frames = timeline?.frames || [];
  const teamOf = Object.fromEntries(game.participants.map((p) => [p.participantId, p.teamId]));
  const gold = [], events = [];
  frames.forEach((f, i) => {
    const tot = { 100: 0, 200: 0 };
    for (const [pid, pf] of Object.entries(f.participantFrames || {})) tot[teamOf[+pid] || 100] += pf.totalGold || 0;
    gold.push({ minute: i, diff: tot[100] - tot[200], blue: tot[100], red: tot[200] });
    for (const e of f.events || []) {
      if (!["CHAMPION_KILL", "ELITE_MONSTER_KILL", "BUILDING_KILL"].includes(e.type)) continue;
      let team = e.type === "BUILDING_KILL" ? e.teamId : teamOf[e.killerId || 0];
      if (e.type === "BUILDING_KILL") team = team === 100 ? 200 : 100; // teamId = owner of destroyed building
      events.push({ t: Math.round((e.timestamp || 0) / 600) / 100, type: e.type, team, monster: e.monsterType, building: e.buildingType });
    }
  });
  const tl = frames.length ? {
    frames: frames.slice(0, 16).map((f) => ({
      participantFrames: Object.fromEntries(Object.entries(f.participantFrames || {}).map(([pid, pf]) =>
        [pid, Object.fromEntries(FRAME_KEYS.map((k) => [k, pf[k] ?? 0]))])),
    })),
  } : null;
  return { game: g, timeline: tl, gold, events, summary: summarize(game, events) };
}

function zone(x, y) {
  if ((x < 3000 && y < 3000) || (x > 11800 && y > 11800)) return null;
  const c = [[Math.min(x, MAP_MAX - y), "TOP"], [Math.abs(x - y) / 1.414, "MIDDLE"], [Math.min(MAP_MAX - x, y), "BOTTOM"]];
  c.sort((a, b) => a[0] - b[0]);
  return c[0][0] < 2200 ? c[0][1] : null;
}
const frameStat = (frames, pid, minute, key) => {
  if (!frames.length) return 0;
  const f = frames[Math.min(minute, frames.length - 1)];
  return (f.participantFrames?.[String(pid)] || {})[key] || 0;
};
function fallbackLane(p) {
  const { lane, role } = p.timeline || {};
  if (lane === "TOP") return "TOP";
  if (lane === "MIDDLE" || lane === "MID") return "MIDDLE";
  if (lane === "BOTTOM" || lane === "BOT") return role === "SUPPORT" ? "UTILITY" : "BOTTOM";
  return null;
}
function permutations(arr) {
  if (arr.length <= 1) return [arr];
  return arr.flatMap((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));
}

function inferTeam(teamParts, frames) {
  const pids = teamParts.map((p) => p.participantId);
  const by = Object.fromEntries(teamParts.map((p) => [p.participantId, p]));
  let confident = true;
  const smiters = pids.filter((pid) => [by[pid].spell1Id, by[pid].spell2Id].includes(SMITE));
  let jungler;
  if (smiters.length === 1) jungler = smiters[0];
  else {
    if (smiters.length > 1) confident = false;
    const pool = smiters.length ? smiters : pids;
    const jg = (pid) => frameStat(frames, pid, 10, "jungleMinionsKilled") || by[pid].stats.neutralMinionsKilled || 0;
    jungler = pool.reduce((a, b) => (jg(b) > jg(a) ? b : a));
  }
  const rest = pids.filter((pid) => pid !== jungler);
  const counts = Object.fromEntries(rest.map((pid) => [pid, { TOP: 0, MIDDLE: 0, BOTTOM: 0 }]));
  if (frames.length) {
    for (const f of frames.slice(2, 11)) for (const pid of rest) {
      const pos = f.participantFrames?.[String(pid)]?.position;
      if (pos) { const z = zone(pos.x, pos.y); if (z) counts[pid][z] += 1; }
    }
  } else {
    confident = false;
    for (const pid of rest) { const fb = fallbackLane(by[pid]); if (fb) counts[pid][fb === "UTILITY" ? "BOTTOM" : fb] += 5; }
  }
  const slots = ["TOP", "MIDDLE", "BOTTOM", "BOTTOM"];
  let best = null, bestScore = -1;
  for (const perm of permutations(rest)) {
    const sc = perm.reduce((s, pid, i) => s + counts[pid][slots[i]], 0);
    if (sc > bestScore) { bestScore = sc; best = perm; }
  }
  const lanes = { [jungler]: "JUNGLE", [best[0]]: "TOP", [best[1]]: "MIDDLE" };
  if (frames.length && Math.min(...best.map((pid, i) => counts[pid][slots[i]])) < 3) confident = false;
  const laneCs = (pid) => frameStat(frames, pid, 10, "minionsKilled") || by[pid].stats.totalMinionsKilled || 0;
  const [adc, sup] = laneCs(best[2]) >= laneCs(best[3]) ? [best[2], best[3]] : [best[3], best[2]];
  lanes[adc] = "BOTTOM"; lanes[sup] = "UTILITY";
  return [lanes, confident];
}

// Returns { meta, rows }. overrides: { puuid: lane }
export function parse(game, timeline, overrides = {}) {
  const frames = timeline?.frames || [];
  const ids = {};
  for (const i of game.participantIdentities) ids[i.participantId] = {
    puuid: i.player.puuid, game_name: i.player.gameName || "", tag_line: i.player.tagLine || "", profile_icon: i.player.profileIcon ?? null,
  };
  const parts = game.participants;
  const laneOf = {};
  let confident = true;
  for (const t of [100, 200]) {
    const [got, ok] = inferTeam(parts.filter((p) => p.teamId === t), frames);
    Object.assign(laneOf, got); confident = confident && ok;
  }
  const manual = new Set();
  for (const p of parts) {
    const pu = ids[p.participantId].puuid;
    if (overrides[pu]) { laneOf[p.participantId] = overrides[pu]; manual.add(p.participantId); }
  }
  const sum = (t, k) => parts.filter((p) => p.teamId === t).reduce((s, p) => s + p.stats[k], 0);
  const tk = { 100: sum(100, "kills"), 200: sum(200, "kills") };
  const td = { 100: sum(100, "totalDamageDealtToChampions"), 200: sum(200, "totalDamageDealtToChampions") };
  const tg = { 100: sum(100, "goldEarned"), 200: sum(200, "goldEarned") };
  const at = (pid, key) => {
    const f = frames[Math.min(15, frames.length - 1)];
    const pf = f.participantFrames?.[String(pid)] || {};
    return key === "cs" ? (pf.minionsKilled || 0) + (pf.jungleMinionsKilled || 0) : (pf[key] || 0);
  };
  const opp = {};
  for (const p of parts) for (const q of parts)
    if (q.teamId !== p.teamId && laneOf[q.participantId] === laneOf[p.participantId]) opp[p.participantId] = q.participantId;

  const rows = parts.map((p) => {
    const pid = p.participantId, s = p.stats, t = p.teamId, o = opp[pid];
    const diff = (k) => (!frames.length || o == null ? null : at(pid, k) - at(o, k));
    return {
      ...ids[pid], team: t, champion_id: p.championId, lane: laneOf[pid], lane_manual: manual.has(pid) ? 1 : 0,
      kills: s.kills, deaths: s.deaths, assists: s.assists,
      cs: (s.totalMinionsKilled || 0) + (s.neutralMinionsKilled || 0), gold: s.goldEarned,
      dmg: s.totalDamageDealtToChampions, dmg_taken: s.totalDamageTaken || 0, mitigated: s.damageSelfMitigated || 0,
      vision: s.visionScore || 0, wards_placed: s.wardsPlaced || 0, wards_killed: s.wardsKilled || 0,
      cc: s.timeCCingOthers || 0, obj_dmg: s.damageDealtToObjectives || 0, turret_dmg: s.damageDealtToTurrets || 0,
      win: s.win ? 1 : 0,
      kp: tk[t] ? (s.kills + s.assists) / tk[t] : 0,
      dmg_share: td[t] ? s.totalDamageDealtToChampions / td[t] : 0,
      gold_share: tg[t] ? s.goldEarned / tg[t] : 0,
      gd15: diff("totalGold"), csd15: diff("cs"), xpd15: diff("xp"),
      champ_level: s.champLevel ?? null, spell1: p.spell1Id ?? null, spell2: p.spell2Id ?? null,
      items: s.item0 == null ? null : JSON.stringify([s.item0, s.item1, s.item2, s.item3, s.item4, s.item5, s.item6]),
      keystone: s.perk0 || null, sub_style: s.perkSubStyle || null,
    };
  });
  const winner = (parts.find((p) => p.stats.win) || {}).teamId ?? null;
  return {
    meta: { game_id: game.gameId, created_at: game.gameCreationDate, duration: game.gameDuration, winner,
      has_timeline: frames.length ? 1 : 0, lane_confident: confident ? 1 : 0 },
    rows,
  };
}

export const PART_COLS = ["puuid", "team", "champion_id", "lane", "lane_manual", "kills", "deaths", "assists", "cs",
  "gold", "dmg", "dmg_taken", "mitigated", "vision", "wards_placed", "wards_killed", "cc",
  "obj_dmg", "turret_dmg", "win", "kp", "dmg_share", "gold_share", "gd15", "csd15", "xpd15",
  "champ_level", "spell1", "spell2", "items", "keystone", "sub_style"];
