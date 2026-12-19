// Ratings + team builder, computed in the browser (port of server/rating.py + server/teams.py).
// Input: /api/data payload { players, solo, games, parts }.
const Engine = (() => {
  const LANES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
  const TIER_BASE = { IRON: 800, BRONZE: 1000, SILVER: 1200, GOLD: 1400, PLATINUM: 1600, EMERALD: 1800, DIAMOND: 2000, MASTER: 2200, GRANDMASTER: 2200, CHALLENGER: 2200 };
  const DIV = { IV: 0, III: 50, II: 100, I: 150 };
  const DEFAULT_BASE = 1500;
  const OFFSET = { main: 0, sub: -100, other: -250 };
  const PERF_METRICS = {
    TOP: [["kda", 1], ["dmg_share", 1], ["gd15", 1], ["csd15", 1], ["mitigated_pm", 1]],
    JUNGLE: [["kp", 1], ["gd15", 1], ["obj_pm", 1], ["vision_pm", 1], ["kda", 1]],
    MIDDLE: [["kda", 1], ["dmg_share", 1], ["gd15", 1], ["csd15", 1], ["kp", 1]],
    BOTTOM: [["dmg_share", 1], ["cs_pm", 1], ["gd15", 1], ["kda", 1], ["deaths_pm", -1]],
    UTILITY: [["kp", 1], ["vision_pm", 1], ["wk_pm", 1], ["kda", 1], ["cc_pm", 1]],
  };
  const RADAR_AXES = ["combat", "damage", "laning", "growth", "vision", "teamplay"];
  // fixed cutoffs on the best-lane rating (≈ solo ladder: S 에메랄드2+, A 플래3+, B 골드3+, C 실버4+), so only your own score moves your grade
  const GRADES = [[1900, "S"], [1650, "A"], [1450, "B"], [1200, "C"], [-Infinity, "D"]];
  const round1 = (x) => Math.round(x * 10) / 10;
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

  const tierPoints = (tier, div, lp) => {
    const t = (tier || "").toUpperCase(), base = TIER_BASE[t];
    if (base == null) return null;
    if (["MASTER", "GRANDMASTER", "CHALLENGER"].includes(t)) return base + Math.floor((lp || 0) / 2);
    return base + (DIV[div || "IV"] || 0) + Math.floor((lp || 0) / 2);
  };
  const soloPoints = (s) => (s ? tierPoints(s.tier, s.division, s.lp) ?? tierPoints(s.prev_tier, s.prev_division, 0) : null);
  const kFactor = (n) => (n < 5 ? 40 : n < 15 ? 28 : 20);
  // own play scales the team result: perf 50 → ×1, 10 → ×0.6, 90 → ×1.4 on a win; a loss uses the mirror (perf 10 → ×1.4 loss)
  const perfMult = (perf) => (perf == null ? 1 : Math.max(0.6, Math.min(1.4, 1 + (perf - 50) / 100)));
  const eloDelta = (n, win, exp, perf) => kFactor(n) * (win - exp) * (win ? perfMult(perf) : 2 - perfMult(perf));
  const winProb = (a, b) => 1 / (1 + 10 ** ((b - a) / 400));

  function derived(r, minutes) {
    const m = Math.max(minutes, 1);
    return {
      kda: (r.kills + r.assists) / Math.max(r.deaths, 1), kp: r.kp, dmg_share: r.dmg_share, gd15: r.gd15, csd15: r.csd15,
      cs_pm: r.cs / m, vision_pm: r.vision / m, wk_pm: r.wards_killed / m, cc_pm: r.cc / m,
      obj_pm: r.obj_dmg / m, mitigated_pm: r.mitigated / m, deaths_pm: r.deaths / m,
    };
  }
  function perfScores(rows) {
    const byLane = {};
    for (const r of rows) { r._d = derived(r, (r.duration || 0) / 60); (byLane[r.lane] ||= []).push(r); }
    for (const [lane, lr] of Object.entries(byLane)) {
      const metrics = PERF_METRICS[lane] || [], stats = {};
      for (const [k] of metrics) {
        const vals = lr.map((x) => x._d[k]).filter((v) => v != null);
        if (vals.length < 2) { stats[k] = null; continue; }
        const mu = avg(vals);
        stats[k] = [mu, Math.sqrt(avg(vals.map((v) => (v - mu) ** 2))) || 1];
      }
      for (const x of lr) {
        const zs = [];
        for (const [k, sign] of metrics) {
          const v = x._d[k];
          if (v == null || !stats[k]) continue;
          zs.push((sign * (v - stats[k][0])) / stats[k][1]);
        }
        const z = zs.length ? avg(zs) : 0;
        x.perf = round1(Math.max(0, Math.min(100, 50 + 12 * z)));
      }
    }
    for (const r of rows) delete r._d;
  }
  // radar per lane: each game ranked against every game played in that lane (support vision vs support vision),
  // a player's axis = average of those per-game percentiles; lanes under RADAR_MIN games get no hexagon
  const RADAR_MIN = 1;
  const radarVals = (r) => {
    const m = Math.max((r.duration || 0) / 60, 1);
    return { combat: (r.kills + r.assists) / Math.max(r.deaths, 1), damage: r.dmg_share, laning: r.gd15,
      growth: r.gold / m, vision: r.vision / m, teamplay: r.kp };
  };
  function radarByLane(rows) {
    const byLane = {};
    for (const r of rows) (byLane[r.lane] ||= []).push({ r, v: radarVals(r), p: {} });
    for (const lr of Object.values(byLane)) {
      for (const k of RADAR_AXES) {
        const vals = lr.map((x) => x.v[k]).filter((v) => v != null);
        for (const x of lr) {
          const v = x.v[k];
          if (v == null) continue;
          const below = vals.filter((y) => y < v).length, equal = vals.filter((y) => y === v).length;
          x.p[k] = (100 * (below + 0.5 * equal)) / vals.length;
        }
      }
    }
    const out = {}; // puuid -> lane -> { games, ok, axes: { k: { value, pct } | null } }
    for (const [lane, lr] of Object.entries(byLane)) {
      const mine = {};
      for (const x of lr) (mine[x.r.puuid] ||= []).push(x);
      for (const [pu, xs] of Object.entries(mine)) {
        const axes = {};
        for (const k of RADAR_AXES) {
          const has = xs.filter((x) => x.p[k] != null);
          axes[k] = has.length ? { value: Math.round(avg(has.map((x) => x.v[k])) * 1000) / 1000, pct: Math.round(avg(has.map((x) => x.p[k]))) } : null;
        }
        (out[pu] ||= {})[lane] = { games: xs.length, ok: xs.length >= RADAR_MIN, axes };
      }
    }
    return out;
  }
  const cmpGame = (a, b) => (a.created_at || "").localeCompare(b.created_at || "") || a.game_id - b.game_id;

  // returns { out: {puuid: player}, rows }
  // alt (부캐) → main (본캐): every alt row is credited to the main; acct keeps the account actually used
  const mainMap = (data) => Object.fromEntries((data.links || []).map((l) => [l.alt_puuid, l.main_puuid]));
  function positionPreferences(p) {
    const main = LANES.includes(p.main_pos) ? p.main_pos : null;
    const sub = (p.sub_positions ?? [p.sub_pos]).filter((lane) => LANES.includes(lane) && lane !== main);
    const avoid = (p.avoid_positions ?? []).filter((lane) => LANES.includes(lane) && lane !== main && !sub.includes(lane));
    return { main_pos: main, sub_positions: sub, avoid_positions: avoid };
  }

  function lanePreference(p, lane) {
    if (lane === p.main_pos) return "main";
    if (p.sub_positions?.includes(lane)) return "sub";
    if (p.avoid_positions?.includes(lane)) return "avoid";
    return p.main_pos || p.sub_positions?.length ? "other" : "unset";
  }

  function compute(data) {
    const mainOf = mainMap(data);
    const M = (pu) => mainOf[pu] || pu;
    const everyone = Object.fromEntries(data.players.map((p) => [p.puuid, p]));
    const players = Object.fromEntries(data.players.filter((p) => !mainOf[p.puuid]).map((p) => [p.puuid, p]));
    const altsOf = {};
    for (const [alt, main] of Object.entries(mainOf)) if (everyone[alt]) (altsOf[main] ||= []).push(everyone[alt]);
    const rawSolo = Object.fromEntries(data.solo.map((s) => [s.puuid, s]));
    const solos = {}, soloFrom = {}; // best (highest) solo tier across the main and its alts
    for (const pu of Object.keys(players)) {
      for (const acct of [pu, ...(altsOf[pu] || []).map((a) => a.puuid)]) {
        const sp = soloPoints(rawSolo[acct]);
        if (sp != null && (solos[pu] == null || sp > soloPoints(solos[pu]))) { solos[pu] = rawSolo[acct]; soloFrom[pu] = acct; }
      }
      if (!solos[pu] && rawSolo[pu]) { solos[pu] = rawSolo[pu]; soloFrom[pu] = pu; }
    }
    const gm = Object.fromEntries(data.games.map((g) => [g.game_id, g]));
    const rows = data.parts.filter((p) => gm[p.game_id] && !gm[p.game_id].excluded && !gm[p.game_id].pending)
      .map((p) => ({ ...p, acct: p.puuid, puuid: M(p.puuid), duration: gm[p.game_id].duration, created_at: gm[p.game_id].created_at }))
      .sort(cmpGame);
    perfScores(rows);
    const radars = radarByLane(rows);

    const preferences = Object.fromEntries(Object.entries(players).map(([pu, p]) => [pu, positionPreferences(p)]));
    const initial = (pu, lane) => {
      const base = soloPoints(solos[pu]) || DEFAULT_BASE;
      const p = preferences[pu];
      if (!p?.main_pos && !p?.sub_positions.length) return base;
      return base + OFFSET[lane === p.main_pos ? "main" : p.sub_positions.includes(lane) ? "sub" : "other"];
    };
    const rating = {}, count = {}, wins = {}, perf = {}, history = {};
    const cur = (pu, lane) => { const r = (rating[pu] ||= {}); if (r[lane] == null) r[lane] = initial(pu, lane); return r[lane]; };
    const inc = (o, pu, lane, v) => { const x = (o[pu] ||= {}); x[lane] = (x[lane] || 0) + v; };

    const games = {};
    for (const r of rows) (games[r.game_id] ||= []).push(r);
    const order = Object.values(games).sort((a, b) => cmpGame(a[0], b[0]));
    for (const gr of order) {
      const team = { 100: gr.filter((r) => r.team === 100), 200: gr.filter((r) => r.team === 200) };
      if (team[100].length !== 5 || team[200].length !== 5) continue;
      const av = { 100: avg(team[100].map((r) => cur(r.puuid, r.lane))), 200: avg(team[200].map((r) => cur(r.puuid, r.lane))) };
      for (const [t, o] of [[100, 200], [200, 100]]) {
        const exp = winProb(av[t], av[o]);
        for (const r of team[t]) {
          const pu = r.puuid, lane = r.lane, before = cur(pu, lane), n = (count[pu] || {})[lane] || 0;
          rating[pu][lane] = before + eloDelta(n, r.win, exp, r.perf);
          inc(count, pu, lane, 1); inc(wins, pu, lane, r.win);
          ((perf[pu] ||= {})[lane] ||= []).push(r.perf);
          (history[pu] ||= []).push({ game_id: r.game_id, created_at: r.created_at, lane, before: Math.round(before), after: Math.round(rating[pu][lane]),
            expected: Math.round(exp * 1000) / 1000, win: r.win, perf: r.perf, champion_id: r.champion_id });
        }
      }
    }

    const champs = {};
    for (const r of rows) { const c = ((champs[r.puuid] ||= {})[r.champion_id] ||= { champion_id: r.champion_id, games: 0, wins: 0 }); c.games++; c.wins += r.win; }
    const out = {};
    for (const [pu, p] of Object.entries(players)) {
      const prefs = preferences[pu];
      const lanes = {};
      for (const lane of LANES) {
        const n = (count[pu] || {})[lane] || 0, ps = (perf[pu] || {})[lane] || [];
        lanes[lane] = { rating: Math.round(cur(pu, lane)), initial: initial(pu, lane), games: n, wins: (wins[pu] || {})[lane] || 0, perf: ps.length ? round1(avg(ps)) : null };
      }
      const played = LANES.filter((l) => lanes[l].games > 0);
      const cands = played.length ? played : [prefs.main_pos || prefs.sub_positions[0] || "MIDDLE"];
      const best = cands.reduce((a, b) => (lanes[b].rating > lanes[a].rating ? b : a));
      const total = Object.values(count[pu] || {}).reduce((a, b) => a + b, 0);
      const cl = Object.values(champs[pu] || {}).sort((a, b) => b.games - a.games);
      const top3 = cl.slice(0, 3).reduce((s, c) => s + c.games, 0);
      out[pu] = {
        puuid: pu, game_name: p.game_name, tag_line: p.tag_line, nickname: p.nickname, hidden: p.hidden,
        ...prefs,
        solo: solos[pu] || null, solo_points: soloPoints(solos[pu]),
        lanes, games: total, wins: Object.values(wins[pu] || {}).reduce((a, b) => a + b, 0),
        best_lane: best, best_rating: lanes[best].rating, delta: lanes[best].rating - lanes[best].initial,
        champ_pool: cl.length, top3_share: total ? Math.round((top3 / total) * 100) / 100 : null, champs: cl.slice(0, 15),
        profile_icon: p.profile_icon, lookup_failed: p.lookup_failed, history: history[pu] || [], radar: radars[pu] || null,
        alts: (altsOf[pu] || []).map((a) => ({ puuid: a.puuid, game_name: a.game_name, tag_line: a.tag_line })),
        solo_from: soloFrom[pu] && soloFrom[pu] !== pu ? everyone[soloFrom[pu]] && `${everyone[soloFrom[pu]].game_name}#${everyone[soloFrom[pu]].tag_line}` : null,
      };
    }
    for (const v of Object.values(out)) {
      v.grade = GRADES.find(([th]) => v.best_rating >= th)[1];
    }
    return { out, rows };
  }

  // ---------- team builder ----------
  // One avoided lane outweighs ordinary preference penalties and any 0–50 win-probability cost.
  // A manual lock takes priority over all ten lane preferences combined.
  const PENALTY = { main: 0, sub: 3, other: 12, unset: 0, avoid: 200 };
  const LOCK_BREAK = 3000;
  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    return arr.flatMap((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));
  }
  const LANE_PERMS = permutations(LANES);
  function assignments(group, players, locks) {
    const out = LANE_PERMS.map((perm) => {
      let total = 0, pen = 0;
      group.forEach((pu, i) => {
        const pl = players[pu], lane = perm[i];
        total += pl.lanes[lane].rating;
        pen += PENALTY[lanePreference(pl, lane)];
        if (locks[pu] && locks[pu] !== lane) pen += LOCK_BREAK;
      });
      return [total / 5, pen, perm];
    });
    const minPen = Math.min(...out.map((a) => a[1]));
    return out.filter((a) => a[1] <= minPen + 15);
  }
  function combos(arr, k, start = 0, acc = [], res = []) {
    if (acc.length === k) { res.push([...acc]); return res; }
    for (let i = start; i < arr.length; i++) { acc.push(arr[i]); combos(arr, k, i + 1, acc, res); acc.pop(); }
    return res;
  }
  function buildTeams(players, puuids, locks = {}, top = 3) {
    if (puuids.length !== 10 || new Set(puuids).size !== 10) throw new Error("정확히 10명을 골라야 해");
    const cache = new Map();
    const assigns = (group) => {
      const key = [...group].sort();
      const k = key.join("|");
      if (!cache.has(k)) cache.set(k, [key, assignments(key, players, locks)]);
      return cache.get(k);
    };
    const [first, ...rest] = puuids;
    const results = [];
    for (const combo of combos(rest, 4)) {
      const ga = [first, ...combo], gb = puuids.filter((p) => !ga.includes(p));
      const [ka, aa] = assigns(ga), [kb, ab] = assigns(gb);
      let best = null;
      for (const [ra, pa, permA] of aa) for (const [rb, pb, permB] of ab) {
        const p = winProb(ra, rb), score = Math.abs(p - 0.5) * 100 + pa + pb;
        if (!best || score < best[0]) best = [score, p, [ka, permA, ra, pa], [kb, permB, rb, pb]];
      }
      results.push(best);
    }
    results.sort((a, b) => a[0] - b[0]);
    const side = ([group, perm, av, pen]) => ({
      avg_rating: Math.round(av), penalty: pen,
      members: group.map((pu, i) => ({ puuid: pu, lane: perm[i], rating: players[pu].lanes[perm[i]].rating }))
        .sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane)),
    });
    return results.slice(0, top).map((r) => ({ score: Math.round(r[0] * 100) / 100, win_prob_blue: Math.round(r[1] * 1000) / 1000, blue: side(r[2]), red: side(r[3]) }));
  }

  // fixed 5 v 5 split (e.g. from a captain draft): best lane assignment for each side + blue win chance
  function evalSplit(players, blue, red) {
    const best = (group) => {
      const key = [...group];
      const [av, pen, perm] = assignments(key, players, {}).sort((a, b) => a[1] - b[1] || b[0] - a[0])[0];
      return {
        avg_rating: Math.round(av), penalty: pen, rawAvg: av,
        members: key.map((pu, i) => ({ puuid: pu, lane: perm[i], rating: players[pu].lanes[perm[i]].rating }))
          .sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane)),
      };
    };
    const b = best(blue), r = best(red);
    return { win_prob_blue: Math.round(winProb(b.rawAvg, r.rawAvg) * 1000) / 1000, blue: b, red: r };
  }

  return { RADAR_MIN, compute, buildTeams, evalSplit, lanePreference, mainMap, LANES };
})();
