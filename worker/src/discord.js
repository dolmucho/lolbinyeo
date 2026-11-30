// Discord webhook notifications for 내전 일정.
// - 일정이 열리면 알림 채널에 메시지 1개를 올리고(@everyone 은 이때만), 그 메시지 ID를 events.discord_msg_id 에 저장한다.
// - 이후 신청/취소/정원 마감/일정 취소 때 같은 메시지를 "수정"해서 참가 명단을 갱신한다(수정은 멘션을 다시 울리지 않는다).
// - DISCORD_WEBHOOK(비밀 값)이 없거나 전송이 실패해도 일정 기능은 그대로 동작한다. URL은 로그에 남기지 않는다.
// - 사용자 입력(일정 이름·개설자·닉네임)은 멘션이 울리지 않는 임베드 안에만 넣고, 멘션/링크/마크다운은 무력화한다.

const SITE = "https://dolmucho.github.io/naejeon/#/schedule";
const KST_MS = 9 * 3600 * 1000;
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const HOOK_RE = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const COLORS = { open: 0x4f8cff, full: 0xe0a030, canceled: 0x6b7280 };

// ---- text safety ----
export function clean(s, max = 40) {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[@＠]/g, "")              // no @everyone / @here / <@id>
    .replace(/<[^>]*>/g, "")             // <@&role>, <#channel>, <:emoji:>
    .replace(/https?:\/\/\S+/gi, "")     // no links other than ours
    .replace(/[`*_~|>\\[\]()]/g, "")     // markdown
    .replace(/\s+/g, " ").trim().slice(0, max);
}

function kst(iso) {
  const d = new Date(Date.parse(iso) + KST_MS);
  const h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, "0");
  return {
    date: `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${WD[d.getUTCDay()]})`,
    time: `${h < 12 ? "오전" : "오후"} ${h % 12 || 12}:${m}`,
  };
}

// ---- webhook transport ----
const base = (env) => (HOOK_RE.test(env.DISCORD_WEBHOOK || "") ? env.DISCORD_WEBHOOK : null);
async function call(method, url, payload) {
  try {
    const r = await fetch(url, {
      method,
      headers: payload ? { "Content-Type": "application/json" } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) { console.warn("discord", method, r.status); return null; }
    return r.status === 204 ? {} : await r.json();
  } catch (e) {
    console.warn("discord", method, "failed", e?.name || "error"); // never log the URL
    return null;
  }
}

// ---- message ----
async function roster(db, eventId, capacity) {
  const rows = (await db.prepare(
    `SELECT s.puuid, COALESCE(NULLIF(p.nickname, ''), p.game_name, '?') AS name
     FROM signups s LEFT JOIN players p ON p.puuid = s.puuid WHERE s.event_id = ? ORDER BY s.id`).bind(eventId).all()).results;
  return rows.slice(0, capacity).map((r) => clean(r.name, 20));
}

function embed(ev, names, capacity, change) {
  const t = kst(ev.starts_at);
  const full = names.length >= capacity;
  const canceled = !!ev.canceled_at;
  const title = clean(ev.title, 40) || "내전";
  const head = [`📅 **${t.date}** ⏰ **${t.time}**`, `🙋 개설: ${clean(ev.opened_by, 20) || "-"}`];
  if (canceled) {
    const why = clean(ev.cancel_reason, 60);
    head.push(`❌ **취소됨** · ${clean(ev.canceled_by, 20)}${why ? ` · ${why}` : ""}`);
  } else if (change) {
    head.push(change);
  }
  const lines = Array.from({ length: capacity }, (_, i) => `${String(i + 1).padStart(2, " ")}. ${names[i] || "·"}`).join("\n");
  const e = {
    title: canceled ? `❌ ${title}` : full ? `🔒 ${title} — 정원 마감` : `🎮 ${title} — 참가자 모집`,
    description: head.join("\n"),
    color: canceled ? COLORS.canceled : full ? COLORS.full : COLORS.open,
    fields: [{ name: `참가 확정 ${names.length}/${capacity}`, value: "```\n" + lines + "\n```" }],
  };
  if (!canceled) e.fields.push({ name: "신청하기", value: `[내전 일정에서 참가 신청](${SITE})` });
  return e;
}

// 새 일정: 메시지를 올리고 ID를 저장한다. @everyone 은 도배 방지 조건을 통과했을 때만 붙인다.
export async function announce(env, db, ev, capacity) {
  const url = base(env);
  if (!url) return;
  const since = (ms) => new Date(Date.now() - ms).toISOString().replace(/\.\d+Z$/, "+00:00");
  const hourly = (await db.prepare("SELECT COUNT(*) AS n FROM events WHERE discord_msg_id IS NOT NULL AND created_at > ?").bind(since(3600e3)).first()).n;
  if (hourly >= 6) return;                                   // 한 시간에 6건 넘으면 알림 생략(일정은 정상 생성)
  const recentPing = (await db.prepare("SELECT COUNT(*) AS n FROM events WHERE discord_pinged = 1 AND created_at > ?").bind(since(600e3)).first()).n;
  const ping = recentPing === 0;                             // 10분 안에 이미 멘션했다면 멘션 없이
  const payload = {
    embeds: [embed(ev, [], capacity)],
    allowed_mentions: { parse: ping ? ["everyone"] : [] },
    ...(ping ? { content: "@everyone" } : {}),
  };
  const r = await call("POST", `${url}?wait=true`, payload);
  if (r?.id) await db.prepare("UPDATE events SET discord_msg_id = ?, discord_pinged = ? WHERE id = ?").bind(String(r.id), ping ? 1 : 0, ev.id).run();
}

// 같은 메시지를 현재 DB 상태로 다시 그린다(멘션 없음). change 는 "최근 변동" 한 줄.
export async function refresh(env, db, eventId, capacity, change) {
  const url = base(env);
  if (!url) return;
  const ev = await db.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first();
  if (!ev?.discord_msg_id) return;
  const names = await roster(db, eventId, capacity);
  await call("PATCH", `${url}/messages/${ev.discord_msg_id}`, { embeds: [embed(ev, names, capacity, change)], allowed_mentions: { parse: [] } });
}

// 일정 취소를 새 메시지로도 알린다(멘션 없음).
export async function notifyCanceled(env, db, eventId) {
  const url = base(env);
  if (!url) return;
  const ev = await db.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first();
  if (!ev) return;
  const t = kst(ev.starts_at), why = clean(ev.cancel_reason, 60);
  await call("POST", url, { content: `❌ **${clean(ev.title, 40) || "내전"}** (${t.date} ${t.time}) 일정이 취소됐어요${why ? ` — ${why}` : ""}`, allowed_mentions: { parse: [] } });
}

export async function remove(env, msgId) {
  const url = base(env);
  if (!url || !msgId) return;
  await call("DELETE", `${url}/messages/${msgId}`);
}

export const changeLine = {
  join: (name, full) => `➕ **${clean(name, 20)}** 신청${full ? " — 🔒 정원이 찼어요" : ""}`,
  leave: (name, promoted) => `➖ **${clean(name, 20)}** 취소${promoted ? ` · ⬆️ 대기 → 확정: **${clean(promoted, 20)}**` : ""}`,
};
