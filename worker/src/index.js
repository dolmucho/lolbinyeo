// 내전 기록실 API on Cloudflare Workers + D1.
// Worker only stores/validates; ratings & team building run in the browser (free-plan CPU limit).
import { LANES, PART_COLS, compact, parse, validate } from "./ingest.js";
import * as discord from "./discord.js";

const CAPACITY = 10;
const EVENT_DURATION = 24 * 3600e3;
const KST_MS = 9 * 3600 * 1000; // Korea has no DST
const MANUAL = "manual:";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token, X-Upload-Token, X-Cancel-Key",
  "Access-Control-Max-Age": "86400",
};
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS } });
const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "+00:00");
const isoOf = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "+00:00");

function requireToken(req, header, secret) {
  if (!secret || req.headers.get(header) !== secret) throw new HttpError(401, "토큰이 맞지 않아");
}
async function body(req) {
  try { return await req.json(); } catch { throw new HttpError(400, "요청 형식이 틀렸어"); }
}

function positionList(lanes) {
  if (!Array.isArray(lanes) || lanes.length > LANES.length || lanes.some((lane) => !LANES.includes(lane))) {
    throw new HttpError(400, "라인 목록이 틀렸어");
  }
  return [...new Set(lanes)];
}

// ---------- games ----------
// pending=true → players first seen here stay hidden until an admin approves the game
async function upsertPlayers(db, rows, pending = false) {
  const stmts = [];
  for (const r of rows) {
    stmts.push(db.prepare(
      `INSERT INTO players (puuid, game_name, tag_line, profile_icon, updated_at, hidden, pending_only) VALUES (?1,?2,?3,?4,?5,?6,?6)
       ON CONFLICT(puuid) DO UPDATE SET game_name=excluded.game_name, tag_line=excluded.tag_line,
       profile_icon=COALESCE(excluded.profile_icon, profile_icon), updated_at=excluded.updated_at`)
      .bind(r.puuid, r.game_name, r.tag_line, r.profile_icon, nowIso(), pending ? 1 : 0));
  }
  await db.batch(stmts);
  for (const r of rows) await mergeManual(db, r.puuid, r.game_name, r.tag_line);
}
const partStmts = (db, gid, rows) => [
  db.prepare("DELETE FROM parts WHERE game_id = ?").bind(gid),
  ...rows.map((r) => db.prepare(`INSERT INTO parts (game_id, ${PART_COLS.join(", ")}) VALUES (?${", ?".repeat(PART_COLS.length)})`)
    .bind(gid, ...PART_COLS.map((c) => r[c] ?? null))),
];

const RAW_MAX = 1_500_000;     // base64 gzip; a full game+timeline is ~80KB
// Only games where all 10 are registered members are stored (2026-12-19 decision).
// Registered = a real account not marked pending_only, or a manual: placeholder with the same Riot ID
// (pre-registered new member; mergeManual adopts it right after). The old "≥7 known or a 내전 was
// scheduled" rule let a member's custom game with another group in, and its strangers then counted
// as known for the next game.
async function unregistered(db, rows) {
  const ids = rows.map((r) => r.puuid);
  const reg = new Set((await db.prepare(`SELECT puuid FROM players WHERE pending_only = 0 AND puuid IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids).all()).results.map((r) => r.puuid));
  const out = [];
  for (const r of rows) {
    if (reg.has(r.puuid)) continue;
    const m = await db.prepare("SELECT 1 FROM players WHERE puuid LIKE 'manual:%' AND lower(game_name) = lower(?) AND lower(tag_line) = lower(?) LIMIT 1")
      .bind(r.game_name, r.tag_line).first();
    if (!m) out.push(`${r.game_name}#${r.tag_line}`);
  }
  return out;
}
async function storeRaw(db, gid, gz) {
  if (typeof gz !== "string" || !gz || gz.length > RAW_MAX) return;
  await db.prepare("INSERT OR IGNORE INTO raws (game_id, gz, size, stored_at) VALUES (?,?,?,?)").bind(gid, gz, gz.length, nowIso()).run();
}

async function upload(req, env) {
  requireToken(req, "X-Upload-Token", env.UPLOAD_TOKEN);
  const b = await body(req);
  const db = env.DB;
  try {
    const reason = validate(b.game || {});
    if (reason) return { status: "rejected", reason };
    const gid = b.game.gameId;
    const ex = await db.prepare("SELECT has_timeline, lane_overrides FROM games WHERE game_id = ?").bind(gid).first();
    if (ex) {
      await db.prepare("UPDATE games SET upload_count = upload_count + 1 WHERE game_id = ?").bind(gid).run();
      await storeRaw(db, gid, b.raw_gz);
      if (!ex.has_timeline && b.timeline?.frames?.length) {
        const c = compact(b.game, b.timeline);
        const { meta, rows } = parse(c.game, c.timeline, JSON.parse(ex.lane_overrides || "{}"));
        await db.batch([
          db.prepare("UPDATE games SET compact = ?, summary = ?, has_timeline = 1, lane_confident = ? WHERE game_id = ?")
            .bind(JSON.stringify(c), JSON.stringify(c.summary), meta.lane_confident, gid),
          ...partStmts(db, gid, rows)]);
        return { status: "updated", game_id: gid };
      }
      return { status: "dup", game_id: gid };
    }
    const c = compact(b.game, b.timeline);
    const { meta, rows } = parse(c.game, c.timeline);
    const missing = await unregistered(db, rows);
    if (missing.length) return { status: "rejected", reason: `등록 안 된 선수 ${missing.length}명: ${missing.join(", ")}` };
    const pending = false;
    await upsertPlayers(db, rows, pending);
    await db.batch([
      db.prepare(`INSERT INTO games (game_id, created_at, duration, winner, has_timeline, uploaded_at, uploader, lane_confident, compact, summary, pending)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(gid, meta.created_at, meta.duration, meta.winner, meta.has_timeline, nowIso(),
        b.uploader ?? null, meta.lane_confident, JSON.stringify(c), JSON.stringify(c.summary), pending ? 1 : 0),
      ...partStmts(db, gid, rows)]);
    await storeRaw(db, gid, b.raw_gz);
    return { status: pending ? "pending" : "new", game_id: gid, lane_confident: !!meta.lane_confident };
  } finally {
    if (b.ranked && Object.keys(b.ranked).length) await saveRanked(db, b.ranked);
  }
}

const SOLO_COLS = ["tier", "division", "lp", "wins", "losses", "prev_tier", "prev_division", "highest_tier"];
async function saveRanked(db, ranked) {
  const known = new Set((await db.prepare("SELECT puuid FROM players").all()).results.map((r) => r.puuid));
  const stmts = Object.entries(ranked).filter(([pu]) => known.has(pu)).map(([pu, s]) =>
    db.prepare(`INSERT OR REPLACE INTO solo (puuid, ${SOLO_COLS.join(", ")}, updated_at) VALUES (?${", ?".repeat(SOLO_COLS.length)}, ?)`)
      .bind(pu, ...SOLO_COLS.map((c) => s[c] ?? null), nowIso()));
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

async function reparse(db, gid) {
  const g = await db.prepare("SELECT compact, lane_overrides FROM games WHERE game_id = ?").bind(gid).first();
  if (!g) throw new HttpError(404, "없는 게임");
  const c = JSON.parse(g.compact);
  const { meta, rows } = parse(c.game, c.timeline, JSON.parse(g.lane_overrides || "{}"));
  await db.batch([db.prepare("UPDATE games SET lane_confident = ? WHERE game_id = ?").bind(meta.lane_confident, gid), ...partStmts(db, gid, rows)]);
}

// Everything the browser needs to compute ratings, cards, game list.
async function data(env) {
  const db = env.DB;
  const [players, solo, games, parts, links] = await db.batch([
    db.prepare("SELECT puuid, game_name, tag_line, nickname, main_pos, sub_pos, extra_sub_positions, avoid_positions, hidden, profile_icon, lookup_failed, pending_only FROM players"),
    db.prepare("SELECT * FROM solo"),
    db.prepare("SELECT game_id, created_at, duration, winner, excluded, pending, has_timeline, upload_count, lane_confident, summary FROM games ORDER BY created_at DESC"),
    db.prepare(`SELECT game_id, ${PART_COLS.join(", ")} FROM parts`),
    db.prepare("SELECT alt_puuid, main_puuid FROM account_links"),
  ]);
  for (const g of games.results) g.summary = g.summary ? JSON.parse(g.summary) : null;
  const profiles = players.results.map(({ extra_sub_positions, avoid_positions, ...p }) => {
    const sub = [...new Set([p.sub_pos, ...JSON.parse(extra_sub_positions)])].filter((lane) => lane && lane !== p.main_pos);
    const avoid = JSON.parse(avoid_positions).filter((lane) => lane !== p.main_pos && !sub.includes(lane));
    return { ...p, sub_pos: sub[0] || null, sub_positions: sub, avoid_positions: avoid };
  });
  return { players: profiles, solo: solo.results, games: games.results, parts: parts.results, links: links.results };
}

// ---------- schedule ----------
const eventEndsAt = (e) => e.ended_at || isoOf(Date.parse(e.starts_at) + EVENT_DURATION);
const eventStatus = (e, now) => e.canceled_at ? "canceled"
  : e.starts_at > now ? "scheduled" : eventEndsAt(e) > now ? "in_progress" : "ended";
const notEnded = "canceled_at IS NULL AND ended_at IS NULL AND starts_at > ?";

// A calendar range includes history. Without a range, return upcoming and ongoing events.
async function listEvents(db, from, to) {
  const now = Date.now(), nowText = isoOf(now);
  const evs = (from && to
    ? await db.prepare("SELECT * FROM events WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at").bind(isoOf(Date.parse(from)), isoOf(Date.parse(to))).all()
    : await db.prepare(`SELECT * FROM events WHERE ${notEnded} ORDER BY starts_at`).bind(isoOf(now - EVENT_DURATION)).all()).results;
  if (!evs.length) return [];
  const sig = (await db.prepare(`SELECT event_id, puuid, created_at FROM signups WHERE event_id IN (${evs.map(() => "?").join(",")}) ORDER BY id`)
    .bind(...evs.map((e) => e.id)).all()).results;
  return evs.map((e) => {
    const rows = sig.filter((s) => s.event_id === e.id).map(({ puuid, created_at }) => ({ puuid, created_at }));
    return { ...e, status: eventStatus(e, nowText), ends_at: e.canceled_at ? null : eventEndsAt(e),
      teams: e.teams ? JSON.parse(e.teams) : null, confirmed: rows.slice(0, CAPACITY), waitlist: rows.slice(CAPACITY), capacity: CAPACITY };
  });
}
async function openEvent(db, id) {
  const e = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first();
  if (!e) throw new HttpError(404, "없는 내전이야");
  const status = eventStatus(e, nowIso());
  if (status === "canceled") throw new HttpError(400, "취소된 내전이야");
  if (status === "ended") throw new HttpError(400, "종료된 내전이야");
  return e;
}
const clearTeams = (db, id) => db.prepare("UPDATE events SET teams = NULL WHERE id = ?").bind(id).run();
const MAX_UPCOMING = 30; // anyone can open a 내전, so cap how many stay open at once
const nameOf = async (db, puuid) => { const r = await db.prepare("SELECT nickname, game_name FROM players WHERE puuid = ?").bind(puuid).first(); return r?.nickname || r?.game_name || "?"; };
const queue = async (db, id) => (await db.prepare("SELECT puuid FROM signups WHERE event_id = ? ORDER BY id").bind(id).all()).results.map((r) => r.puuid);

function parseRiotId(s) {
  s = (s || "").trim();
  const i = s.lastIndexOf("#");
  if (i < 0) throw new HttpError(400, "닉네임#태그 형식으로 적어줘 (예: 닉네임#KR1)");
  const name = s.slice(0, i).trim(), tag = s.slice(i + 1).trim();
  if (!(name.length >= 1 && name.length <= 16 && tag.length >= 2 && tag.length <= 5)) throw new HttpError(400, "닉네임은 16자, 태그는 2~5자까지야");
  return [name, tag];
}
async function findOrAddPlayer(db, riotId, allowAdd = true) {
  const [name, tag] = parseRiotId(riotId);
  const row = await db.prepare(`SELECT puuid FROM players WHERE lower(game_name) = lower(?) AND lower(tag_line) = lower(?)
    ORDER BY puuid LIKE 'manual:%' LIMIT 1`).bind(name, tag).first();
  if (row) return [row.puuid, false];
  if (!allowAdd) throw new HttpError(404, "선수 목록에 없어. 관리자한테 추가해달라고 해줘");
  const puuid = `${MANUAL}${name}#${tag}`.toLowerCase();
  await db.prepare("INSERT INTO players (puuid, game_name, tag_line, updated_at) VALUES (?,?,?,?)").bind(puuid, name, tag, nowIso()).run();
  return [puuid, true];
}
// A Riot-ID placeholder (manual:…) becomes the real account found by an uploader.
function copyManualPreferences(db, manual, real) {
  return db.prepare(`UPDATE players SET nickname = COALESCE(nickname, ?), main_pos = COALESCE(main_pos, ?),
    extra_sub_positions = CASE WHEN sub_pos IS NULL AND extra_sub_positions = '[]' THEN ? ELSE extra_sub_positions END,
    sub_pos = COALESCE(sub_pos, ?),
    avoid_positions = CASE WHEN avoid_positions = '[]' THEN ? ELSE avoid_positions END WHERE puuid = ?`)
    .bind(manual.nickname, manual.main_pos, manual.extra_sub_positions, manual.sub_pos, manual.avoid_positions, real);
}

async function adoptManual(db, manual, real, name, tag, icon) {
  const m = await db.prepare("SELECT * FROM players WHERE puuid = ?").bind(manual).first();
  if (!m) return false;
  const exists = await db.prepare("SELECT 1 FROM players WHERE puuid = ?").bind(real).first();
  const stmts = [];
  if (exists) {
    stmts.push(copyManualPreferences(db, m, real), db.prepare("UPDATE players SET profile_icon = COALESCE(profile_icon, ?) WHERE puuid = ?")
      .bind(icon ?? null, real));
  } else {
    stmts.push(db.prepare(`INSERT INTO players (puuid, game_name, tag_line, nickname, main_pos, sub_pos, extra_sub_positions, avoid_positions,
      hidden, profile_icon, updated_at, pending_only, lookup_failed) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0)`)
      .bind(real, name || m.game_name, tag || m.tag_line, m.nickname, m.main_pos, m.sub_pos,
        m.extra_sub_positions, m.avoid_positions, m.hidden || 0, icon ?? null, nowIso()));
  }
  stmts.push(
    db.prepare("DELETE FROM signups WHERE puuid = ? AND event_id IN (SELECT event_id FROM signups WHERE puuid = ?)").bind(manual, real),
    db.prepare("UPDATE signups SET puuid = ? WHERE puuid = ?").bind(real, manual),
    db.prepare("UPDATE OR IGNORE account_links SET alt_puuid = ? WHERE alt_puuid = ?").bind(real, manual),
    db.prepare("UPDATE account_links SET main_puuid = ? WHERE main_puuid = ?").bind(real, manual),
    db.prepare("DELETE FROM account_links WHERE alt_puuid = main_puuid OR alt_puuid = ?").bind(manual),
    db.prepare("DELETE FROM players WHERE puuid = ?").bind(manual));
  await db.batch(stmts);
  return true;
}

async function mergeManual(db, puuid, name, tag) {
  const ms = (await db.prepare("SELECT * FROM players WHERE puuid LIKE 'manual:%' AND lower(game_name) = lower(?) AND lower(tag_line) = lower(?)")
    .bind(name, tag).all()).results;
  for (const m of ms) {
    await db.batch([
      db.prepare("DELETE FROM signups WHERE puuid = ? AND event_id IN (SELECT event_id FROM signups WHERE puuid = ?)").bind(m.puuid, puuid),
      db.prepare("UPDATE signups SET puuid = ? WHERE puuid = ?").bind(puuid, m.puuid),
      copyManualPreferences(db, m, puuid),
      db.prepare("UPDATE OR IGNORE account_links SET alt_puuid = ? WHERE alt_puuid = ?").bind(puuid, m.puuid),
      db.prepare("UPDATE account_links SET main_puuid = ? WHERE main_puuid = ?").bind(puuid, m.puuid),
      db.prepare("DELETE FROM account_links WHERE alt_puuid = main_puuid OR alt_puuid = ?").bind(m.puuid),
      db.prepare("DELETE FROM players WHERE puuid = ?").bind(m.puuid),
    ]);
  }
}

// Link alt → main (flattening chains). Throws on self-link, unknown players, or a shared game.
async function linkAccounts(db, alt, mainIn) {
  const link = await db.prepare("SELECT main_puuid FROM account_links WHERE alt_puuid = ?").bind(mainIn || "").first();
  const main = link ? link.main_puuid : mainIn; // linking to an alt → its main
  if (!main || main === alt) throw new HttpError(400, "자기 자신과는 연결할 수 없어");
  const exist = (await db.prepare("SELECT puuid FROM players WHERE puuid IN (?, ?)").bind(alt, main).all()).results;
  if (exist.length !== 2) throw new HttpError(404, "없는 선수야");
  // the alt's own alts move with it
  const altGroup = [alt, ...(await db.prepare("SELECT alt_puuid FROM account_links WHERE main_puuid = ?").bind(alt).all()).results.map((r) => r.alt_puuid)];
  const mainGroup = [main, ...(await db.prepare("SELECT alt_puuid FROM account_links WHERE main_puuid = ?").bind(main).all()).results.map((r) => r.alt_puuid)];
  const q = (n) => Array(n).fill("?").join(",");
  const clash = await db.prepare(`SELECT a.game_id FROM parts a JOIN parts b ON a.game_id = b.game_id
    WHERE a.puuid IN (${q(altGroup.length)}) AND b.puuid IN (${q(mainGroup.length)}) LIMIT 1`).bind(...altGroup, ...mainGroup).first();
  if (clash) throw new HttpError(400, "두 계정이 같은 내전에 같이 나온 적이 있어서 같은 사람일 수 없어");
  const stmts = [
    db.prepare("UPDATE account_links SET main_puuid = ? WHERE main_puuid = ?").bind(main, alt),
    db.prepare("INSERT OR REPLACE INTO account_links (alt_puuid, main_puuid, created_at) VALUES (?, ?, ?)").bind(alt, main, nowIso()),
  ];
  // signups: same person can't hold two spots → drop the alt's where the main is already in, move the rest
  for (const a of altGroup) {
    stmts.push(db.prepare(`DELETE FROM signups WHERE puuid = ? AND event_id IN (SELECT event_id FROM signups WHERE puuid IN (${q(mainGroup.length)}))`).bind(a, ...mainGroup));
    stmts.push(db.prepare("UPDATE signups SET puuid = ? WHERE puuid = ?").bind(main, a));
  }
  await db.batch(stmts);
  return main;
}

// ---------- router ----------
async function route(req, env, ctx) {
  const later = (p) => ctx?.waitUntil(p.catch(() => {})); // Discord 알림은 응답을 막지 않고, 실패해도 무시
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  const db = env.DB;
  const seg = path.split("/").map(decodeURIComponent); // ["", "api", ...]
  const admin = () => requireToken(req, "X-Admin-Token", env.ADMIN_TOKEN);
  const isAdmin = !!env.ADMIN_TOKEN && req.headers.get("X-Admin-Token") === env.ADMIN_TOKEN;
  if (m === "GET" && path === "/api/admin/check") { admin(); return { ok: true }; }

  if (m === "GET" && path === "/api/data") return data(env);
  if (m === "GET" && seg[2] === "games" && seg[4] === "timeline") {
    const g = await db.prepare("SELECT compact FROM games WHERE game_id = ?").bind(+seg[3]).first();
    if (!g) throw new HttpError(404, "없는 게임");
    const c = JSON.parse(g.compact);
    return { gold: c.gold, events: c.events };
  }
  if (m === "POST" && path === "/api/upload") return upload(req, env);
  if (m === "GET" && path === "/api/sync/puuids") {
    requireToken(req, "X-Upload-Token", env.UPLOAD_TOKEN);
    return (await db.prepare("SELECT puuid FROM players WHERE hidden = 0 AND pending_only = 0 AND puuid NOT LIKE 'manual:%'").all()).results.map((r) => r.puuid);
  }
  if (m === "GET" && path === "/api/sync/unresolved") { // Riot-ID-only players an uploader should look up
    requireToken(req, "X-Upload-Token", env.UPLOAD_TOKEN);
    return (await db.prepare("SELECT puuid, game_name, tag_line FROM players WHERE puuid LIKE 'manual:%' AND COALESCE(lookup_failed, 0) = 0 LIMIT 30").all()).results;
  }
  if (m === "POST" && path === "/api/sync/resolve") {
    requireToken(req, "X-Upload-Token", env.UPLOAD_TOKEN);
    const b = await body(req);
    let done = 0;
    for (const it of (b.items || []).slice(0, 30)) {
      if (!String(it.manual || "").startsWith(MANUAL)) continue;
      if (it.not_found) { await db.prepare("UPDATE players SET lookup_failed = 1 WHERE puuid = ?").bind(it.manual).run(); continue; }
      if (!it.puuid || String(it.puuid).startsWith(MANUAL)) continue;
      if (await adoptManual(db, it.manual, it.puuid, it.game_name, it.tag_line, it.profile_icon)) done++;
      if (it.ranked) await saveRanked(db, { [it.puuid]: it.ranked });
    }
    return { resolved: done };
  }
  if (m === "POST" && path === "/api/players") { // admin adds a member by Riot ID
    admin();
    const b = await body(req);
    const [puuid, added] = await findOrAddPlayer(db, b.riot_id);
    if (!added) await db.prepare("UPDATE players SET lookup_failed = 0 WHERE puuid = ? AND puuid LIKE 'manual:%'").bind(puuid).run();
    return { puuid, added };
  }
  if (m === "POST" && path === "/api/sync/solo") {
    requireToken(req, "X-Upload-Token", env.UPLOAD_TOKEN);
    return { updated: await saveRanked(db, (await body(req)).ranked || {}) };
  }

  if (m === "POST" && seg[2] === "players" && seg[3] && seg[4] === "alts") { // add an alt by Riot ID
    const b = await body(req);
    const [alt, added] = await findOrAddPlayer(db, b.riot_id, true);
    try {
      return { ok: true, alt_puuid: alt, added, main_puuid: await linkAccounts(db, alt, seg[3]) };
    } catch (e) {
      if (added) await db.prepare("DELETE FROM players WHERE puuid = ?").bind(alt).run(); // don't leave a stray member
      throw e;
    }
  }
  // alt accounts: anyone can link/unlink; records merge into the main in the browser (raw rows untouched)
  if (seg[2] === "players" && seg[3] && seg[4] === "link") {
    const alt = seg[3];
    if (m === "DELETE") {
      const r = await db.prepare("DELETE FROM account_links WHERE alt_puuid = ?").bind(alt).run();
      if (!r.meta.changes) throw new HttpError(404, "연결된 부캐가 아니야");
      return { ok: true };
    }
    if (m === "POST") {
      const b = await body(req);
      return { ok: true, main_puuid: await linkAccounts(db, alt, b.main_puuid) };
    }
  }

  // Anyone can edit position preferences. An empty choice is unset.
  if (m === "POST" && seg[2] === "players" && seg[3] && seg[4] === "positions") {
    const b = await body(req);
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "요청 형식이 틀렸어");
    const main = b.main_pos === "" ? null : b.main_pos ?? null;
    if (main !== null && !LANES.includes(main)) throw new HttpError(400, "라인 이름이 틀렸어");
    const hasLists = Object.hasOwn(b, "sub_positions") || Object.hasOwn(b, "avoid_positions");
    const sub = positionList(hasLists ? b.sub_positions : (b.sub_pos ? [b.sub_pos] : []));
    const avoid = hasLists ? positionList(b.avoid_positions) : [];
    if (sub.includes(main) || avoid.includes(main) || sub.some((lane) => avoid.includes(lane))) {
      throw new HttpError(400, "한 라인은 한 종류로만 지정할 수 있어");
    }
    const first = sub[0] || null;
    const r = hasLists
      ? await db.prepare("UPDATE players SET main_pos = ?, sub_pos = ?, extra_sub_positions = ?, avoid_positions = ? WHERE puuid = ?")
        .bind(main, first, JSON.stringify(sub.slice(1)), JSON.stringify(avoid), seg[3]).run()
      : await db.prepare("UPDATE players SET main_pos = ?, sub_pos = ? WHERE puuid = ?").bind(main, first, seg[3]).run();
    if (!r.meta.changes) throw new HttpError(404, "없는 선수야");
    return { ok: true };
  }

  // schedule
  if (m === "GET" && path === "/api/events") {
    const from = url.searchParams.get("from"), to = url.searchParams.get("to");
    if (from && to && (isNaN(Date.parse(from)) || isNaN(Date.parse(to)) || Date.parse(to) - Date.parse(from) > 62 * 86400000))
      throw new HttpError(400, "기간이 이상해");
    return listEvents(db, from, to);
  }
  if (m === "POST" && path === "/api/events") { // anyone can open a 내전 on a calendar day
    const b = await body(req);
    const mm = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(b.starts_at || "");
    if (!mm) throw new HttpError(400, "날짜와 시간을 다시 확인해줘");
    const t = Date.UTC(+mm[1], +mm[2] - 1, +mm[3], +mm[4], +mm[5]) - KST_MS;
    if (t <= Date.now()) throw new HttpError(400, "이미 지난 시간이야");
    if (t > Date.now() + 366 * 86400000) throw new HttpError(400, "1년 안의 날짜만 열 수 있어");
    const opener = String(b.opened_by || "").trim().slice(0, 20);
    if (!opener) throw new HttpError(400, "여는 사람 이름을 적어줘");
    const same = await db.prepare("SELECT id, canceled_at FROM events WHERE starts_at = ?").bind(isoOf(t)).first();
    if (same && !same.canceled_at) throw new HttpError(400, "같은 시간에 이미 내전이 있어");
    const open = (await db.prepare("SELECT COUNT(*) AS n FROM events WHERE canceled_at IS NULL AND starts_at > ?").bind(nowIso()).first()).n;
    if (open >= MAX_UPCOMING) throw new HttpError(400, "열려 있는 내전이 너무 많아. 지난 내전이 끝난 뒤에 열어줘");
    if (same) await db.batch([ // a canceled one at the same time makes way for the new one
      db.prepare("DELETE FROM signups WHERE event_id = ?").bind(same.id), db.prepare("DELETE FROM events WHERE id = ?").bind(same.id)]);
    const title = String(b.title || "").trim().slice(0, 40) || "내전", created = nowIso();
    const r = await db.prepare("INSERT INTO events (starts_at, kind, title, opened_by, created_at) VALUES (?, 'open', ?, ?, ?)")
      .bind(isoOf(t), title, opener, created).run();
    const id = r.meta.last_row_id;
    later(discord.announce(env, db, { id, starts_at: isoOf(t), title, opened_by: opener }, CAPACITY));
    return { id };
  }
  if (m === "POST" && seg[2] === "events" && seg[3] && seg[4] === "cancel") { // anyone; kept as 취소됨
    const id = +seg[3];
    const b = await body(req);
    const by = String(b.by || "").trim().slice(0, 20);
    if (!by) throw new HttpError(400, "취소하는 사람 이름을 적어줘");
    const now = nowIso();
    const r = await db.prepare(`UPDATE events SET canceled_at = ?, canceled_by = ?, cancel_reason = ?, teams = NULL
      WHERE id = ? AND ${notEnded}`)
      .bind(now, by, String(b.reason || "").trim().slice(0, 60) || null, id, now).run();
    if (!r.meta.changes) {
      await openEvent(db, id);
      throw new HttpError(400, "이미 시작한 내전이야");
    }
    later((async () => { await discord.refresh(env, db, id, CAPACITY); await discord.notifyCanceled(env, db, id); })());
    return { ok: true };
  }
  if (m === "POST" && seg.length === 6 && seg[2] === "admin" && seg[3] === "events" && seg[4] && seg[5] === "end") {
    admin();
    const id = +seg[4], now = Date.now(), nowText = isoOf(now);
    const r = await db.prepare(`UPDATE events SET ended_at = ? WHERE id = ? AND starts_at <= ? AND ${notEnded}`)
      .bind(nowText, id, nowText, isoOf(now - EVENT_DURATION)).run();
    if (!r.meta.changes) {
      const e = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first();
      if (!e) throw new HttpError(404, "없는 내전이야");
      if (eventStatus(e, nowText) !== "ended") throw new HttpError(400, "진행 중인 내전만 종료할 수 있어");
    }
    return { ok: true };
  }
  if (m === "POST" && seg[2] === "admin" && seg[3] === "events" && seg[4] && seg[5] === "restore") {
    admin();
    const e = await db.prepare("SELECT starts_at, canceled_at FROM events WHERE id = ?").bind(+seg[4]).first();
    if (!e) throw new HttpError(404, "없는 내전이야");
    if (!e.canceled_at) throw new HttpError(400, "취소된 내전이 아니야");
    if (e.starts_at <= nowIso()) throw new HttpError(400, "이미 지난 내전이야");
    await db.prepare("UPDATE events SET canceled_at = NULL, canceled_by = NULL, cancel_reason = NULL WHERE id = ?").bind(+seg[4]).run();
    later(discord.refresh(env, db, +seg[4], CAPACITY, "↩️ 취소가 되돌려졌어요"));
    return { ok: true };
  }
  if (seg[2] === "events" && seg[4] === "signup") {
    const id = +seg[3];
    if (m === "POST") {
      const b = await body(req);
      await openEvent(db, id);
      let pu, added = false;
      if (b.puuid) {
        if (!(await db.prepare("SELECT 1 FROM players WHERE puuid = ?").bind(b.puuid).first())) throw new HttpError(404, "선수 목록에 없는 사람이야");
        pu = b.puuid;
      } else [pu, added] = await findOrAddPlayer(db, b.riot_id, isAdmin);
      const link = await db.prepare("SELECT main_puuid FROM account_links WHERE alt_puuid = ?").bind(pu).first();
      if (link) pu = link.main_puuid; // alt account signs up as its main
      if ((await queue(db, id)).includes(pu)) throw new HttpError(400, "이미 이 내전에 신청돼 있어");
      const key = crypto.randomUUID(), now = Date.now();
      const r = await db.prepare(`INSERT INTO signups (event_id, puuid, created_at, cancel_key)
        SELECT id, ?, ?, ? FROM events WHERE id = ? AND ${notEnded}`)
        .bind(pu, isoOf(now), key, id, isoOf(now - EVENT_DURATION)).run();
      if (!r.meta.changes) throw new HttpError(400, "신청할 수 없는 내전이야");
      const pos = (await queue(db, id)).indexOf(pu);
      if (pos < CAPACITY) { // confirmed roster changed (waitlist joins aren't shown on Discord)
        await clearTeams(db, id);
        later((async () => discord.refresh(env, db, id, CAPACITY, discord.changeLine.join(await nameOf(db, pu), pos === CAPACITY - 1)))());
      }
      return { ...(pos < CAPACITY ? { status: "confirmed", number: pos + 1 } : { status: "waitlist", number: pos - CAPACITY + 1 }), puuid: pu, added, cancel_key: key };
    }
    if (m === "DELETE" && seg[5]) {
      await openEvent(db, id);
      const pu = seg[5], q = await queue(db, id);
      if (!q.includes(pu)) throw new HttpError(404, "이 내전 신청 명단에 없어");
      if (!isAdmin) {
        const row = await db.prepare("SELECT cancel_key FROM signups WHERE event_id = ? AND puuid = ?").bind(id, pu).first();
        if (!row?.cancel_key || row.cancel_key !== req.headers.get("X-Cancel-Key"))
          throw new HttpError(403, "본인이 한 신청만 취소할 수 있어. 다른 사람 신청은 관리자가 빼줘");
      }
      const promoted = q.indexOf(pu) < CAPACITY && q.length > CAPACITY ? q[CAPACITY] : null;
      const leaverName = await nameOf(db, pu);
      const r = await db.prepare(`DELETE FROM signups WHERE event_id = ? AND puuid = ?
        AND EXISTS (SELECT 1 FROM events WHERE id = ? AND ${notEnded})`)
        .bind(id, pu, id, isoOf(Date.now() - EVENT_DURATION)).run();
      if (!r.meta.changes) throw new HttpError(400, "신청을 취소할 수 없어");
      if (q.indexOf(pu) < CAPACITY) { // confirmed roster changed (waitlist leavers aren't shown on Discord)
        await clearTeams(db, id);
        later((async () => discord.refresh(env, db, id, CAPACITY, discord.changeLine.leave(leaverName, promoted ? await nameOf(db, promoted) : null)))());
      }
      return { promoted };
    }
  }
  if (seg[2] === "admin" && seg[3] === "events" && seg[4] && seg[5] === "teams") {
    admin();
    const id = +seg[4];
    await openEvent(db, id);
    if (m === "DELETE") { await clearTeams(db, id); return { ok: true }; }
    if (m === "POST") {
      const b = await body(req);
      const confirmed = (await queue(db, id)).slice(0, CAPACITY);
      const side = (s) => (s?.members || []).map((x) => ({ puuid: String(x.puuid), lane: String(x.lane), rating: Math.round(+x.rating || 0) }));
      const blue = side(b.blue), red = side(b.red);
      const members = [...blue, ...red];
      if (confirmed.length !== CAPACITY) throw new HttpError(400, "참가 확정이 10명일 때만 팀을 확정할 수 있어");
      if (blue.length !== 5 || red.length !== 5 || new Set(members.map((x) => x.puuid)).size !== 10
        || !members.every((x) => confirmed.includes(x.puuid))
        || ![blue, red].every((t) => LANES.every((l) => t.some((x) => x.lane === l))))
        throw new HttpError(400, "팀 구성이 지금 참가자 명단과 안 맞아. 새로고침하고 다시 해줘");
      const teams = { win_prob_blue: +b.win_prob_blue || 0.5, blue: { avg_rating: Math.round(+b.blue.avg_rating || 0), members: blue },
        red: { avg_rating: Math.round(+b.red.avg_rating || 0), members: red }, locked_at: nowIso() };
      await db.prepare("UPDATE events SET teams = ? WHERE id = ?").bind(JSON.stringify(teams), id).run();
      return { ok: true };
    }
  }
  if (m === "DELETE" && seg.length === 5 && seg[2] === "admin" && seg[3] === "events" && seg[4]) {
    admin();
    const e = await db.prepare("SELECT kind, discord_msg_id FROM events WHERE id = ?").bind(+seg[4]).first();
    if (!e) throw new HttpError(404, "없는 내전이야");
    later(discord.remove(env, e.discord_msg_id));
    await db.batch([db.prepare("DELETE FROM signups WHERE event_id = ?").bind(+seg[4]), db.prepare("DELETE FROM events WHERE id = ?").bind(+seg[4])]);
    return { ok: true };
  }
  if (m === "POST" && path === "/api/admin/players") {
    admin();
    const [puuid, added] = await findOrAddPlayer(db, (await body(req)).riot_id);
    return { puuid, added };
  }

  // admin: records
  if (m === "POST" && path === "/api/admin/reingest") { // rebuild a stored game from its raw LCU JSON (new fields)
    admin();
    const b = await body(req);
    const gid = b.game?.gameId;
    const g = await db.prepare("SELECT lane_overrides FROM games WHERE game_id = ?").bind(gid ?? -1).first();
    if (!g) throw new HttpError(404, "없는 게임");
    const c = compact(b.game, b.timeline);
    const { meta, rows } = parse(c.game, c.timeline, JSON.parse(g.lane_overrides || "{}"));
    await db.batch([
      db.prepare("UPDATE games SET compact = ?, summary = ?, has_timeline = ?, lane_confident = ? WHERE game_id = ?")
        .bind(JSON.stringify(c), JSON.stringify(c.summary), meta.has_timeline, meta.lane_confident, gid),
      ...partStmts(db, gid, rows)]);
    return { ok: true, game_id: gid };
  }
  if (m === "POST" && path === "/api/admin/lane") {
    admin();
    const b = await body(req);
    if (!LANES.includes(b.lane)) throw new HttpError(400, "라인 이름이 틀렸어");
    const g = await db.prepare("SELECT lane_overrides FROM games WHERE game_id = ?").bind(b.game_id).first();
    if (!g) throw new HttpError(404, "없는 게임");
    const ov = JSON.parse(g.lane_overrides || "{}"); ov[b.puuid] = b.lane;
    await db.prepare("UPDATE games SET lane_overrides = ? WHERE game_id = ?").bind(JSON.stringify(ov), b.game_id).run();
    await reparse(db, b.game_id);
    return { ok: true };
  }
  if (m === "POST" && path === "/api/admin/approve") { // pending game: approve → counts; reject → excluded
    admin();
    const b = await body(req);
    const g = await db.prepare("SELECT pending FROM games WHERE game_id = ?").bind(b.game_id).first();
    if (!g) throw new HttpError(404, "없는 게임");
    if (b.approve) {
      await db.batch([
        db.prepare("UPDATE games SET pending = 0, excluded = 0 WHERE game_id = ?").bind(b.game_id),
        db.prepare("UPDATE players SET hidden = 0, pending_only = 0 WHERE pending_only = 1 AND puuid IN (SELECT puuid FROM parts WHERE game_id = ?)").bind(b.game_id),
      ]);
    } else await db.prepare("UPDATE games SET pending = 0, excluded = 1 WHERE game_id = ?").bind(b.game_id).run();
    return { ok: true };
  }
  if (m === "GET" && seg[2] === "admin" && seg[3] === "raw" && seg[4]) {
    admin();
    const r = await db.prepare("SELECT gz FROM raws WHERE game_id = ?").bind(+seg[4]).first();
    if (!r) throw new HttpError(404, "원본이 없어");
    return { game_id: +seg[4], gz: r.gz };
  }
  if (m === "POST" && path === "/api/admin/raw") { // backfill raw for games uploaded before raws existed
    admin();
    const b = await body(req);
    if (!(await db.prepare("SELECT 1 FROM games WHERE game_id = ?").bind(b.game_id).first())) throw new HttpError(404, "없는 게임");
    await storeRaw(db, b.game_id, b.gz);
    return { ok: true };
  }
  if (m === "GET" && path === "/api/admin/raws") {
    admin();
    return (await db.prepare("SELECT g.game_id, r.size FROM games g LEFT JOIN raws r USING(game_id) ORDER BY g.created_at").all()).results;
  }
  if (m === "POST" && path === "/api/admin/exclude") {
    admin();
    const b = await body(req);
    await db.prepare("UPDATE games SET excluded = ? WHERE game_id = ?").bind(b.excluded ? 1 : 0, b.game_id).run();
    return { ok: true };
  }
  if (m === "POST" && path === "/api/admin/player") {
    admin();
    const b = await body(req);
    for (const pos of [b.main_pos, b.sub_pos]) if (pos && !LANES.includes(pos)) throw new HttpError(400, "라인 이름이 틀렸어");
    await db.prepare(`UPDATE players SET nickname = COALESCE(?, nickname), main_pos = COALESCE(?, main_pos),
      sub_pos = COALESCE(?, sub_pos), hidden = COALESCE(?, hidden) WHERE puuid = ?`)
      .bind(b.nickname || null, b.main_pos || null, b.sub_pos || null, b.hidden == null ? null : (b.hidden ? 1 : 0), b.puuid).run();
    return { ok: true };
  }
  throw new HttpError(404, "없는 주소야");
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      return json(await route(req, env, ctx));
    } catch (e) {
      if (e instanceof HttpError) return json({ detail: e.message }, e.status);
      console.error(e);
      return json({ detail: "서버 오류" }, 500);
    }
  },
};
