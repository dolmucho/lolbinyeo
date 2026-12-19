// ================= constants =================
const LANES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
const LANE_KO = { TOP: "탑", JUNGLE: "정글", MIDDLE: "미드", BOTTOM: "원딜", UTILITY: "서폿" };
const TIER_KO = { IRON: "아이언", BRONZE: "브론즈", SILVER: "실버", GOLD: "골드", PLATINUM: "플래티넘", EMERALD: "에메랄드", DIAMOND: "다이아", MASTER: "마스터", GRANDMASTER: "그랜드마스터", CHALLENGER: "챌린저" };
const APEX = ["MASTER", "GRANDMASTER", "CHALLENGER"];
// validated (dark, surface #171c25): lanes = categorical slots 1-5 in fixed order, teams = blue/red
const COL = {
  blue: "#338ced", red: "#eb6263", grid: "#2a3142", axis: "#3d475c", text3: "#6b7489", surface: "#151a23", line: "#c8cdd8",
  lane: { TOP: "#338ced", JUNGLE: "#e76624", MIDDLE: "#00a888", BOTTOM: "#d28e05", UTILITY: "#e24d8b" },
};
const CDRAGON = "https://raw.communitydragon.org/latest/plugins";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const isImeKey = (event) => event.isComposing || event.keyCode === 229;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (a, b) => (b ? Math.round((a / b) * 100) + "%" : "-");
const fmtSigned = (n) => (n > 0 ? "+" : "") + n.toLocaleString();
const signed = (n) => n == null ? "-" : `<span class="${n > 0 ? "up" : n < 0 ? "down" : ""}">${fmtSigned(n)}</span>`;
const date = (s) => (s || "").slice(5, 10).replace("-", ".");
const store = {
  get: (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};

let PLAYERS = [];
let BY_ID = {};
let RAW = null;  // /api/data payload
let ROWS = [];   // participations with perf, from Engine.compute
let CHAMP = {};
let SPELL = {};  // summoner spell key -> image file
let RUNE = {};   // rune/style id -> icon path
let DD_VER = "15.1.1";
const picked = new Map();
let laneFilter = "";
let search = "";

// ================= api =================
let API_BASE = "";
let UPLOADER = { version: "", url: "https://github.com/dolmucho/naejeon/releases/latest/download/naejeon-uploader.exe" };
function uploaderDialog() {
  const box = openDialog(`<h3 class="dlg-title">내전 업로더${UPLOADER.version ? ` <span class="muted" style="font-weight:600">${esc(UPLOADER.version)}</span>` : ""}</h3>
    <ol class="steps"><li>받아서 아무 폴더에 두고 실행해.</li><li>처음 한 번 업로드 토큰을 물어봐. 토큰은 관리자한테 받아.</li><li>내전 할 때 켜두면 기록이 자동으로 올라가.</li></ol>
    <div class="dlg-actions"><button id="uclose" class="ghost">닫기</button><a class="btn primary" href="${esc(UPLOADER.url)}" id="udl">다운로드</a></div>`);
  $("#uclose", box).onclick = closeDialog;
  $("#udl", box).onclick = () => setTimeout(closeDialog, 300);
}
document.addEventListener("click", (e) => { if (e.target.closest("#uploaderBtn")) uploaderDialog(); });
async function resolveApi() {
  try {
    const r = await fetch(`api.json?t=${Date.now()}`, { cache: "no-store" });
    if (r.ok) { const j = await r.json(); API_BASE = (j.api || "").replace(/\/$/, ""); if (j.uploader) UPLOADER = j.uploader; }
  } catch {}
}
const cancelKeys = () => { try { return JSON.parse(store.get("cancelKeys") || "{}"); } catch { return {}; } };
const keyOf = (eid, pu) => cancelKeys()[`${eid}|${pu}`];
function setKey(eid, pu, key) { const k = cancelKeys(); if (key) k[`${eid}|${pu}`] = key; else delete k[`${eid}|${pu}`]; store.set("cancelKeys", JSON.stringify(k)); }
const isAdminUI = () => !!store.get("adminToken");

// Reads are served from local copies; a visit (see sync) or our own write goes back to the server.
let dirty = false;
const evCache = new Map(); // events URL → response
async function api(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  if (method !== "GET") { // schedule writes only touch events; everything else changes /api/data
    if (!/^\/api\/(admin\/)?events/.test(path)) dirty = true;
    evCache.clear();
  }
  else if (path.startsWith("/api/events") && evCache.has(path)) return evCache.get(path);
  const headers = { "Content-Type": "application/json" };
  const tok = store.get("adminToken");
  if (tok) headers["X-Admin-Token"] = tok;
  let res;
  try { res = await fetch(API_BASE + path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } }); }
  catch { throw new Error("서버가 꺼져 있어. 방장 PC가 켜져 있는지 확인해줘."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText);
  if (method === "GET" && path.startsWith("/api/events")) evCache.set(path, data);
  return data;
}
let matchAssets = null;
function loadMatchAssets() {
  return (matchAssets ||= (async () => {
    try {
      const [sp, rn] = await Promise.all([
        fetch(`https://ddragon.leagueoflegends.com/cdn/${DD_VER}/data/ko_KR/summoner.json`).then((r) => r.json()),
        fetch(`https://ddragon.leagueoflegends.com/cdn/${DD_VER}/data/ko_KR/runesReforged.json`).then((r) => r.json())]);
      for (const x of Object.values(sp.data)) SPELL[x.key] = x.image.full;
      for (const st of rn) { RUNE[st.id] = st.icon; for (const slot of st.slots) for (const r of slot.runes) RUNE[r.id] = r.icon; }
    } catch {}
  })());
}
async function loadChamps() {
  try {
    DD_VER = (await (await fetch("https://ddragon.leagueoflegends.com/api/versions.json")).json())[0];
    const data = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${DD_VER}/data/ko_KR/champion.json`)).json();
    for (const c of Object.values(data.data)) CHAMP[c.key] = { name: c.name, id: c.id };
  } catch {}
}

// ================= small renderers =================
const champName = (id) => CHAMP[id]?.name || `#${id}`;
const champImg = (id, cls = "") => CHAMP[id]
  ? `<img class="champ ${cls}" src="https://ddragon.leagueoflegends.com/cdn/${DD_VER}/img/champion/${CHAMP[id].id}.png" alt="${esc(CHAMP[id].name)}" loading="lazy">`
  : `<span class="champ ${cls}" style="background:var(--surface-3)"></span>`;
const laneIcon = (l) => l ? `<img class="lane-ic" src="${CDRAGON}/rcp-fe-lol-clash/global/default/assets/images/position-selector/positions/icon-position-${l.toLowerCase()}.png" alt="${LANE_KO[l]}">` : "";
const crest = (t) => t ? `<img class="crest" src="${CDRAGON}/rcp-fe-lol-static-assets/global/default/images/ranked-mini-crests/${t.toLowerCase()}.svg" alt="">` : "";
const pname = (p) => esc(p.nickname || p.game_name);
const riotId = (a) => `${String(a.game_name || "").trim()}#${String(a.tag_line || "").trim()}`; // stored names can carry stray spaces
async function copyText(text, label = text) {
  try { await navigator.clipboard.writeText(text); toast(`복사했어: ${label}`); } catch { prompt("이 내용을 복사해", text); }
}
const COPY_IC = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3 11V3a1 1 0 0 1 1-1h7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
// players with alts: the copy button opens a small menu to pick 본캐 / 부캐
function closeAcctMenu() { $("#acctMenu")?.remove(); }
function openAcctMenu(btn) {
  const open = $("#acctMenu");
  closeAcctMenu();
  if (open && open.dataset.for === btn.dataset.acctMenu) return; // second click closes
  const pu = btn.dataset.acctMenu, p = playerOf(pu), signed = acctOf(pu).puuid;
  const accts = [{ a: p, kind: "본캐" }, ...p.alts.map((a) => ({ a, kind: "부캐" }))];
  const m = document.createElement("div");
  m.id = "acctMenu"; m.className = "acct-menu"; m.dataset.for = pu; m.setAttribute("role", "menu");
  m.innerHTML = `<div class="acct-menu-head">복사할 계정</div>` + accts.map(({ a, kind }) => `<button role="menuitem" data-copy="${esc(riotId(a))}">
      <span class="acct-kind ${kind === "본캐" ? "main" : ""}">${kind}</span><span class="id">${esc(riotId(a))}</span>${a.puuid === signed ? `<span class="muted">신청</span>` : ""}${COPY_IC}</button>`).join("");
  document.body.append(m);
  const r = btn.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  m.style.top = `${r.bottom + 6 + h > innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
  $("button", m).focus();
}
document.addEventListener("click", (e) => {
  const menuBtn = e.target.closest("[data-acct-menu]");
  if (menuBtn) { openAcctMenu(menuBtn); return; }
  const b = e.target.closest("[data-copy]");
  if (b) copyText(b.dataset.copy, b.dataset.copyLabel || b.dataset.copy);
  if (!e.target.closest(".acct-menu-head")) closeAcctMenu();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !isImeKey(e)) closeAcctMenu(); });
window.addEventListener("scroll", closeAcctMenu, { passive: true });
window.addEventListener("hashchange", closeAcctMenu);
// "본캐 이름#태그 [복사]" chip; alts also get an unlink ×
const acctChip = (a, kind) => `<span class="acct-chip ${kind}"><span class="acct-kind">${kind === "main" ? "본캐" : "부캐"}</span><b>${esc(a.game_name)}</b><span class="muted">#${esc(a.tag_line)}</span>
  <button class="copy" data-copy="${esc(riotId(a))}" title="계정명 복사" aria-label="${esc(riotId(a))} 복사">${COPY_IC}</button>
  ${kind === "alt" ? `<button class="x" data-unlink="${esc(a.puuid)}" aria-label="${esc(a.game_name)} 연결 해제">×</button>` : ""}</span>`;
function avatar(p, size = 48, withGrade = false) {
  const inner = p.profile_icon != null
    ? `<img src="https://ddragon.leagueoflegends.com/cdn/${DD_VER}/img/profileicon/${p.profile_icon}.png" alt="" loading="lazy" onerror="this.outerHTML='<div class=ph>${esc((p.nickname || p.game_name || "?")[0])}</div>'">`
    : `<div class="ph">${esc((p.nickname || p.game_name || "?")[0])}</div>`;
  return `<div class="avatar" style="--sz:${size}px">${inner}${withGrade ? `<span class="grade grade-dot ${p.grade}">${p.grade}</span>` : ""}</div>`;
}
const tierText = (t, d) => `${TIER_KO[t] || t}${APEX.includes(t) || !d ? "" : " " + d}`;
function soloText(s) {
  if (!s) return "솔랭 정보 없음";
  if (s.tier) return `${crest(s.tier)} ${tierText(s.tier, s.division)} · ${s.lp ?? 0}LP`;
  if (s.prev_tier) return `${crest(s.prev_tier)} 언랭 <span class="muted">(지난 시즌 ${tierText(s.prev_tier, s.prev_division)})</span>`;
  return "언랭";
}
function avgPerf(p) {
  let s = 0, n = 0;
  for (const l of LANES) { const x = p.lanes[l]; if (x.perf != null) { s += x.perf * x.games; n += x.games; } }
  return n ? Math.round(s / n) : null;
}

// ================= tooltip =================
const tip = $("#tip");
function showTip(html, ev) { tip.innerHTML = html; tip.classList.add("on"); moveTip(ev); }
function moveTip(ev) {
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = ev.clientX + 14, y = ev.clientY + 14;
  if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
  if (y + h > innerHeight - 8) y = ev.clientY - h - 14;
  tip.style.left = x + "px"; tip.style.top = y + "px";
}
function hideTip() { tip.classList.remove("on"); }
function bindTips(root) {
  $$("[data-tip]", root).forEach((el) => {
    el.addEventListener("mouseenter", (e) => showTip(el.dataset.tip, e));
    el.addEventListener("mousemove", moveTip);
    el.addEventListener("mouseleave", hideTip);
  });
}
const svgPt = (svg, ev) => {
  const r = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
  return { x: ((ev.clientX - r.left) / r.width) * vb.width, y: ((ev.clientY - r.top) / r.height) * vb.height };
};
const niceTicks = (lo, hi, n = 4) => {
  const step0 = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(step0 || 1));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
};

// ================= charts =================
// sparkline: cumulative custom-rating change across all lanes
function sparkline(p) {
  const h = p.history || [];
  if (h.length < 2) return `<div class="spark"></div>`;
  let acc = 0;
  const ys = [0, ...h.map((g) => (acc += g.after - g.before))];
  const W = 120, H = 38, lo = Math.min(...ys), hi = Math.max(...ys), span = hi - lo || 1;
  const X = (i) => 2 + (i / (ys.length - 1)) * (W - 4), Y = (v) => H - 3 - ((v - lo) / span) * (H - 6);
  const d = ys.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join("");
  const last = ys[ys.length - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" aria-label="내전 누적 점수 변화 ${fmtSigned(last)}">
    <line x1="0" x2="${W}" y1="${Y(0)}" y2="${Y(0)}" stroke="${COL.axis}" stroke-dasharray="2 3"/>
    <path d="${d}" fill="none" stroke="${last >= 0 ? COL.blue : COL.red}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${X(ys.length - 1)}" cy="${Y(last)}" r="3" fill="${last >= 0 ? COL.blue : COL.red}" stroke="${COL.surface}" stroke-width="2"/></svg>`;
}

// rating trend: one line per lane (fixed lane colors), crosshair tooltip per game
function trendChart(el, p) {
  const h = p.history || [];
  if (!h.length) { el.innerHTML = `<p class="muted">아직 내전 기록이 없어.</p>`; return; }
  const W = 560, H = 220, L = 44, R = 12, T = 12, B = 26;
  const vals = h.flatMap((g) => [g.before, g.after]);
  const lo = Math.min(...vals) - 15, hi = Math.max(...vals) + 15;
  const n = h.length;
  const X = (i) => L + (n === 1 ? (W - L - R) / 2 : (i / (n - 1)) * (W - L - R));
  const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const ticks = niceTicks(lo, hi);
  const lanes = LANES.filter((l) => h.some((g) => g.lane === l));
  const paths = lanes.map((l) => {
    const pts = h.map((g, i) => ({ g, i })).filter((x) => x.g.lane === l);
    const d = pts.map(({ g, i }, k) => `${k ? "L" : "M"}${X(i).toFixed(1)},${Y(g.after).toFixed(1)}`).join("");
    const dots = pts.map(({ g, i }) => `<circle cx="${X(i)}" cy="${Y(g.after)}" r="4" fill="${COL.lane[l]}" stroke="${COL.surface}" stroke-width="2"/>`).join("");
    return `<path d="${d}" fill="none" stroke="${COL.lane[l]}" stroke-width="2" stroke-linejoin="round"/>${dots}`;
  }).join("");
  const xEvery = Math.max(1, Math.ceil(n / 8));
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="라인별 내전 점수 추이">
    ${ticks.map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 8}" y="${Y(t) + 4}" text-anchor="end">${t}</text>`).join("")}
    ${h.map((g, i) => i % xEvery === 0 || i === n - 1 ? `<text x="${X(i)}" y="${H - 6}" text-anchor="middle">${i + 1}</text>` : "").join("")}
    <line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
    ${paths}
    <line id="xh" x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="${COL.axis}" stroke-width="1" visibility="hidden"/>
    <circle id="xd" r="6" fill="none" stroke="#fff" stroke-width="2" visibility="hidden"/>
    <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent" id="hit"/>
  </svg>
  <div class="legend">${lanes.map((l) => `<span><i style="background:${COL.lane[l]}"></i>${LANE_KO[l]} ${p.lanes[l].rating}</span>`).join("")}<span class="muted">가로축: 내전 판 순서</span></div>`;
  const svg = $("svg", el), xh = $("#xh", el), xd = $("#xd", el);
  $("#hit", el).addEventListener("mousemove", (ev) => {
    const { x } = svgPt(svg, ev);
    const i = n === 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round(((x - L) / (W - L - R)) * (n - 1))));
    const g = h[i];
    xh.setAttribute("x1", X(i)); xh.setAttribute("x2", X(i)); xh.setAttribute("visibility", "visible");
    xd.setAttribute("cx", X(i)); xd.setAttribute("cy", Y(g.after)); xd.setAttribute("visibility", "visible");
    showTip(`<b>${i + 1}번째 내전</b> · ${date(g.created_at)}<br>${LANE_KO[g.lane]} · ${esc(champName(g.champion_id))} · ${g.win ? '<span class="up">승</span>' : '<span class="down">패</span>'}<br>
      <span class="k">점수</span> ${g.before} → <b>${g.after}</b> (${fmtSigned(g.after - g.before)})<br>
      <span class="k">예상 승률</span> ${Math.round(g.expected * 100)}% · <span class="k">퍼포먼스</span> ${g.perf}`, ev);
  });
  $("#hit", el).addEventListener("mouseleave", () => { hideTip(); xh.setAttribute("visibility", "hidden"); xd.setAttribute("visibility", "hidden"); });
}

// radar: 6 axes as percentile (50 = middle)
const rankText = (pct) => pct >= 50 ? `상위 ${Math.max(1, 100 - pct)}%` : `하위 ${Math.max(1, pct)}%`;
const RADAR = [
  ["combat", "전투", (v) => `KDA ${v.toFixed(2)}`],
  ["damage", "딜", (v) => `팀 내 딜 비중 ${Math.round(v * 100)}%`],
  ["laning", "라인전", (v) => `15분 골드 차 ${fmtSigned(Math.round(v))}`],
  ["growth", "성장", (v) => `분당 골드 ${Math.round(v)}`],
  ["vision", "시야", (v) => `분당 시야 점수 ${v.toFixed(2)}`],
  ["teamplay", "팀플레이", (v) => `킬 관여율 ${Math.round(v * 100)}%`],
];
// per lane: ranked against all games played in that lane; under Engine.RADAR_MIN games → "데이터 부족"
function radarChart(el, p, lane) {
  if (!p.radar) { el.innerHTML = `<p class="muted">내전 기록이 쌓이면 보여줄게.</p>`; return; }
  const rl = (l) => p.radar[l] || { games: 0, ok: false };
  const ok = LANES.filter((l) => rl(l).ok).sort((a, b) => rl(b).games - rl(a).games); // only lanes with enough games get a tab
  if (!ok.length) {
    const most = [...LANES].sort((a, b) => rl(b).games - rl(a).games)[0];
    el.innerHTML = `<p class="muted" style="padding:48px 0;text-align:center">데이터 부족 (최다 ${LANE_KO[most]} ${rl(most).games}판)<br><span style="font-size:12px">한 라인 ${Engine.RADAR_MIN}판부터 보여줘</span></p>`;
    return;
  }
  if (!ok.includes(lane)) lane = ok.includes(p.main_pos) ? p.main_pos : ok[0];
  const cur = rl(lane);
  const tabs = ok.length < 2 ? "" : `<div class="seg" style="flex-wrap:wrap;margin-bottom:8px">${ok.map((l) => `<button data-rl="${l}" class="${l === lane ? "on" : ""}">${laneIcon(l)}${LANE_KO[l]}</button>`).join("")}</div>`;
  const bind = () => { $$("[data-rl]", el).forEach((b) => b.addEventListener("click", () => radarChart(el, p, b.dataset.rl))); bindTips(el); };
  const A = (k) => cur.axes[k];
  const W = 320, H = 280, cx = 160, cy = 142, R = 96, n = RADAR.length;
  const ang = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
  const pt = (i, r) => [cx + Math.cos(ang(i)) * r, cy + Math.sin(ang(i)) * r];
  const ring = (f) => RADAR.map((_, i) => pt(i, R * f).map((v) => v.toFixed(1)).join(",")).join(" ");
  const data = RADAR.map(([k], i) => pt(i, R * Math.max(0.04, (A(k) ? A(k).pct : 0) / 100)));
  el.innerHTML = `${tabs}<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${LANE_KO[lane]} 능력치 레이더">
    ${[0.25, 0.5, 0.75, 1].map((f) => `<polygon points="${ring(f)}" fill="none" stroke="${f === 0.5 ? COL.axis : COL.grid}" ${f === 0.5 ? 'stroke-dasharray="3 3"' : ""}/>`).join("")}
    ${RADAR.map((_, i) => { const [x, y] = pt(i, R); return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" stroke="${COL.grid}"/>`; }).join("")}
    <polygon points="${data.map((d) => d.join(",")).join(" ")}" fill="${COL.blue}" fill-opacity=".22" stroke="${COL.blue}" stroke-width="2" stroke-linejoin="round"/>
    ${RADAR.map(([k, label], i) => {
      const [x, y] = pt(i, R + 22), [dx, dy] = data[i], v = A(k);
      const anchor = Math.abs(x - cx) < 4 ? "middle" : x > cx ? "start" : "end";
      return `<circle cx="${dx}" cy="${dy}" r="4" fill="${COL.blue}" stroke="${COL.surface}" stroke-width="2"/>
        <text x="${x}" y="${y}" text-anchor="${anchor}" style="fill:var(--text);font-weight:700;font-size:12px">${label}</text>
        <text x="${x}" y="${y + 14}" text-anchor="${anchor}">${v ? rankText(v.pct) : "—"}</text>
        <circle cx="${dx}" cy="${dy}" r="16" fill="transparent" data-tip="<b>${label}</b> · ${LANE_KO[lane]} 판 중 ${v ? rankText(v.pct) : "기록 없음"}${v ? `<br>평균 ${RADAR[i][2](v.value)}` : ""}"/>`;
    }).join("")}
  </svg><div class="legend"><span><i style="background:${COL.blue}"></i>${pname(p)} · ${LANE_KO[lane]} ${cur.games}판</span><span class="muted">점선 = ${LANE_KO[lane]} 중간값</span></div>`;
  bind();
}

// lane breakdown: games per lane (one measure → one color), rating & winrate as text
function laneBars(el, p) {
  const max = Math.max(1, ...LANES.map((l) => p.lanes[l].games));
  el.innerHTML = `<div class="stack" style="gap:10px">${LANES.map((l) => {
    const x = p.lanes[l];
    return `<div style="display:grid;grid-template-columns:62px 1fr 128px;gap:10px;align-items:center" data-tip="<b>${LANE_KO[l]}</b><br>${x.games}판 ${x.wins}승 · 승률 ${pct(x.wins, x.games)}<br>점수 ${x.rating} (시작 ${x.initial})${x.perf != null ? `<br>퍼포먼스 ${x.perf}` : ""}">
      <span style="display:flex;gap:6px;align-items:center">${laneIcon(l)}${LANE_KO[l]}</span>
      <div style="height:10px;background:var(--surface-3);border-radius:5px;overflow:hidden"><div style="height:100%;width:${(x.games / max) * 100}%;background:${COL.blue};border-radius:4px"></div></div>
      <span style="font-size:12px;color:var(--text-2);text-align:right;font-variant-numeric:tabular-nums"><b style="color:var(--text)">${x.games}판</b> · ${pct(x.wins, x.games)} · ${x.rating}</span></div>`;
  }).join("")}</div>`;
  bindTips(el);
}

// recent performance: bar per game, 50 = group average for that lane; win/loss = team colors
function perfBars(el, p) {
  const h = (p.history || []).slice(-20);
  if (!h.length) { el.innerHTML = `<p class="muted">아직 기록이 없어.</p>`; return; }
  const W = 560, H = 190, L = 30, R = 8, T = 10, B = 24;
  const bw = Math.min(26, (W - L - R) / h.length - 4);
  const X = (i) => L + ((i + 0.5) * (W - L - R)) / h.length;
  const Y = (v) => T + (1 - v / 100) * (H - T - B);
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 내전 퍼포먼스">
    ${[0, 25, 50, 75, 100].map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" ${t === 50 ? `stroke="${COL.axis}" stroke-dasharray="4 3"` : ""}/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${t}</text>`).join("")}
    ${h.map((g, i) => {
      const x = X(i) - bw / 2, y = Y(g.perf), hgt = Y(0) - y;
      return `<path d="M${x},${Y(0)} V${y + 4} q0,-4 4,-4 h${bw - 8} q4,0 4,4 V${Y(0)} Z" fill="${g.win ? COL.blue : COL.red}"/>
        <rect x="${X(i) - (W - L - R) / h.length / 2}" y="${T}" width="${(W - L - R) / h.length}" height="${H - T - B}" fill="transparent"
          data-tip="<b>${date(g.created_at)} ${g.win ? "승" : "패"}</b><br>${LANE_KO[g.lane]} · ${esc(champName(g.champion_id))}<br>퍼포먼스 <b>${g.perf}</b>"/>`;
    }).join("")}
    <line class="axis" x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}"/>
  </svg><div class="legend"><span><i style="background:${COL.blue}"></i>승리</span><span><i style="background:${COL.red}"></i>패배</span><span class="muted">점선 50 = 같은 라인 그룹 평균</span></div>`;
  bindTips(el);
}

// game gold graph: team gold difference (blue − red), area split at zero, objective markers below
async function goldChart(el, gameId) {
  el.innerHTML = `<p class="muted">불러오는 중...</p>`;
  let tl;
  try { tl = await api(`/api/games/${gameId}/timeline`); } catch (e) { el.innerHTML = `<p class="down">${esc(e.message)}</p>`; return; }
  const g = tl.gold;
  if (g.length < 2) { el.innerHTML = `<p class="muted">타임라인이 없는 게임이야.</p>`; return; }
  const W = 760, L = 52, R = 12, T = 12;
  const m = Math.max(1000, ...g.map((x) => Math.abs(x.diff))) * 1.1;
  const maxMin = g[g.length - 1].minute;
  const objs = tl.events.filter((e) => e.type !== "CHAMPION_KILL").sort((a, b) => a.t - b.t);
  const rowEnd = [];
  for (const e of objs) {
    const x = L + (e.t / maxMin) * (W - L - R);
    let r = rowEnd.findIndex((end) => x - end >= 19);
    if (r < 0) { r = rowEnd.length; rowEnd.push(-1e9); }
    rowEnd[r] = x; e.row = r;
  }
  const B = 40 + Math.max(1, rowEnd.length) * 20, H = 176 + B;
  const X = (t) => L + (t / maxMin) * (W - L - R);
  const Y = (v) => T + (1 - (v + m) / (2 * m)) * (H - T - B);
  const line = g.map((x, i) => `${i ? "L" : "M"}${X(x.minute).toFixed(1)},${Y(x.diff).toFixed(1)}`).join("");
  const area = `${line}L${X(maxMin)},${Y(0)}L${X(0)},${Y(0)}Z`;
  const ticks = niceTicks(-m, m, 4);
  const OBJ = { DRAGON: ["드래곤", "D"], BARON_NASHOR: ["바론", "B"], RIFTHERALD: ["전령", "H"], HORDE: ["공허 유충", "V"], ATAKHAN: ["아타칸", "A"] };
  const objLabel = (e) => e.type === "BUILDING_KILL" ? (e.building === "INHIBITOR_BUILDING" ? ["억제기", "I"] : ["포탑", "T"]) : (OBJ[e.monster] || [e.monster || "오브젝트", "?"]);
  const kills = { 100: tl.events.filter((e) => e.type === "CHAMPION_KILL" && e.team === 100).length, 200: tl.events.filter((e) => e.type === "CHAMPION_KILL" && e.team === 200).length };
  const uid = `c${gameId}`;
  el.innerHTML = `<div class="panel-head"><h3>팀 골드 차이 (블루 − 레드)</h3><span class="muted" style="font-size:12px">킬 <b style="color:var(--blue)">${kills[100]}</b> : <b style="color:var(--red)">${kills[200]}</b></span></div>
  <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="팀 골드 차이 그래프">
    <defs><clipPath id="${uid}a"><rect x="0" y="0" width="${W}" height="${Y(0)}"/></clipPath><clipPath id="${uid}b"><rect x="0" y="${Y(0)}" width="${W}" height="${H}"/></clipPath></defs>
    ${ticks.map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 8}" y="${Y(t) + 4}" text-anchor="end">${t > 0 ? "+" : ""}${(t / 1000).toFixed(t % 1000 ? 1 : 0)}k</text>`).join("")}
    ${niceTicks(0, maxMin, 6).map((t) => `<text x="${X(t)}" y="${H - B + 16}" text-anchor="middle">${t}분</text>`).join("")}
    <path d="${area}" fill="${COL.blue}" fill-opacity=".28" clip-path="url(#${uid}a)"/>
    <path d="${area}" fill="${COL.red}" fill-opacity=".28" clip-path="url(#${uid}b)"/>
    <line x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}" stroke="${COL.axis}"/>
    <path d="${line}" fill="none" stroke="${COL.line}" stroke-width="2" stroke-linejoin="round"/>
    ${objs.map((e) => { const [nm, ch] = objLabel(e); const c = e.team === 100 ? COL.blue : COL.red; const y = H - B + 34 + e.row * 20;
      return `<g data-tip="<b>${e.team === 100 ? "블루" : "레드"}</b> ${nm} ${Math.floor(e.t)}:${String(Math.round((e.t % 1) * 60)).padStart(2, "0")}">
        <circle cx="${X(e.t)}" cy="${y}" r="8" fill="${c}" stroke="${COL.surface}" stroke-width="2"/><text x="${X(e.t)}" y="${y + 4}" text-anchor="middle" style="fill:#fff;font-size:9px;font-weight:800">${ch}</text></g>`; }).join("")}
    <line id="${uid}x" y1="${T}" y2="${H - B}" stroke="${COL.axis}" visibility="hidden"/>
    <circle id="${uid}d" r="5" fill="${COL.line}" stroke="${COL.surface}" stroke-width="2" visibility="hidden"/>
    <rect x="${L}" y="0" width="${W - L - R}" height="${H - B}" fill="transparent" id="${uid}h"/>
  </svg>
  <div class="legend"><span><i style="background:${COL.blue}"></i>블루 우세</span><span><i style="background:${COL.red}"></i>레드 우세</span><span class="muted">D 드래곤 · B 바론 · H 전령 · V 유충 · T 포탑 · I 억제기</span></div>`;
  bindTips(el);
  const svg = $("svg", el), xh = $(`#${uid}x`, el), xd = $(`#${uid}d`, el);
  $(`#${uid}h`, el).addEventListener("mousemove", (ev) => {
    const { x } = svgPt(svg, ev);
    const i = Math.max(0, Math.min(g.length - 1, Math.round(((x - L) / (W - L - R)) * maxMin)));
    const pnt = g[i];
    xh.setAttribute("x1", X(pnt.minute)); xh.setAttribute("x2", X(pnt.minute)); xh.setAttribute("visibility", "visible");
    xd.setAttribute("cx", X(pnt.minute)); xd.setAttribute("cy", Y(pnt.diff)); xd.setAttribute("visibility", "visible");
    showTip(`<b>${pnt.minute}분</b><br><span style="color:var(--blue)">블루</span> ${pnt.blue.toLocaleString()} · <span style="color:var(--red)">레드</span> ${pnt.red.toLocaleString()}<br>차이 <b>${fmtSigned(pnt.diff)}</b>`, ev);
  });
  $(`#${uid}h`, el).addEventListener("mouseleave", () => { hideTip(); xh.setAttribute("visibility", "hidden"); xd.setAttribute("visibility", "hidden"); });
}

// ================= views =================
const view = $("#view");

const memberTier = (p) => !p.puuid.startsWith("manual:") ? soloText(p.solo)
  : p.lookup_failed ? `<span class="down">Riot ID를 못 찾았어</span>` : `<span class="muted">티어 확인 중</span>`;

function addMemberDialog() {
  const box = openDialog(`<h3 class="dlg-title">선수 추가</h3>
    <label class="fld" style="margin-top:12px">Riot ID<input id="mr" placeholder="닉네임#태그" autocomplete="off"></label>
    <p class="hint" style="font-size:12px;margin:0">업로더를 켜둔 사람이 있으면 아이콘과 솔랭 티어가 자동으로 채워져.</p>
    <p id="merr" class="err"></p>
    <div class="dlg-actions"><button id="mclose" class="ghost">닫기</button><button id="mgo" class="primary">추가하기</button></div>`);
  $("#mclose", box).onclick = closeDialog;
  const go = async () => {
    const b = $("#mgo", box); b.disabled = true; b.textContent = "추가 중…";
    try {
      const r = await api("/api/players", { method: "POST", body: JSON.stringify({ riot_id: $("#mr", box).value }) });
      closeDialog(); toast(r.added ? "선수를 추가했어" : "이미 있는 선수야");
      await refresh(true); location.hash = `#/p/${encodeURIComponent(r.puuid)}`;
    } catch (e) { $("#merr", box).textContent = e.message; b.disabled = false; b.textContent = "추가하기"; }
  };
  $("#mgo", box).onclick = go;
  $("#mr", box).addEventListener("keydown", (e) => { if (e.key === "Enter" && !isImeKey(e)) go(); });
}

function positionPills(p, detailed = false) {
  const pill = (lane, kind, label) => `<span class="lane-pill ${kind}" title="${label} 포지션">${laneIcon(lane)}${detailed ? label + " " : ""}${LANE_KO[lane]}</span>`;
  return [
    p.main_pos ? pill(p.main_pos, "main", "주") : "",
    ...(p.sub_positions || []).map((lane) => pill(lane, "sub", "부")),
    ...(p.avoid_positions || []).map((lane) => pill(lane, "avoid", "비선호")),
  ].join("");
}

function preferredLaneNames(p) {
  return [p.main_pos, ...(p.sub_positions || [])].filter(Boolean).map((lane) => LANE_KO[lane]).join("/");
}

function renderPlayers() {
  view.innerHTML = `
    <div class="panel-head"><h2>선수 <span class="muted" style="font-weight:600">${PLAYERS.length}</span></h2>${isAdminUI() ? `<button id="addMember">선수 추가</button>` : ""}</div>
    <div class="toolbar">
      <input id="search" placeholder="이름·계정명 검색" value="${esc(search)}" style="flex:1;min-width:160px;max-width:280px">
      <div class="seg">${["", ...LANES].map((l) => `<button data-lane="${l}" class="${laneFilter === l ? "on" : ""}">${l ? laneIcon(l) + LANE_KO[l] : "전체"}</button>`).join("")}</div>
    </div>
    <div class="cards"></div>`;
  const cards = $(".cards", view);
  renderPlayerCards(cards);
  if ($("#addMember")) $("#addMember").onclick = addMemberDialog;
  $("#search", view).addEventListener("input", (e) => {
    search = e.target.value;
    renderPlayerCards(cards);
  });
  $$(".seg button", view).forEach((b) => b.addEventListener("click", () => { laneFilter = b.dataset.lane; renderPlayers(); }));
}

function renderPlayerCards(cards) {
  const q = search.trim().toLowerCase();
  let list = PLAYERS.filter((p) => !q || (p.nickname || "").toLowerCase().includes(q) || [p, ...p.alts].some((a) => riotId(a).toLowerCase().includes(q)));
  if (laneFilter) list = list.filter((p) => p.main_pos === laneFilter || p.sub_positions.includes(laneFilter)).sort((a, b) => b.lanes[laneFilter].rating - a.lanes[laneFilter].rating);
  cards.innerHTML = list.map((p) => {
      const l = laneFilter || p.best_lane, lr = p.lanes[l], perf = avgPerf(p);
      return `<a class="card" href="#/p/${encodeURIComponent(p.puuid)}">
        <div class="card-top">${avatar(p, 52, true)}
          <div style="min-width:0;flex:1">
            <div class="card-name">${pname(p)} <span class="tagline">${p.nickname ? esc(riotId(p)) : "#" + esc(p.tag_line)}</span>${p.alts.length ? `<span class="alt-tag" title="${esc(p.alts.map(riotId).join(", "))}">부캐 ${p.alts.length}</span>` : ""}</div>
            <div class="card-sub">${memberTier(p)}</div>
            <div class="position-pills">${positionPills(p)}</div>
          </div></div>
        <div class="card-mid">
          <div><div class="big">${lr.rating}</div><div class="lbl">${LANE_KO[l]} 점수</div></div>
          <div style="text-align:right">${sparkline(p)}<div class="lbl">내전 누적 ${signed((p.history || []).reduce((s, g) => s + g.after - g.before, 0))}</div></div>
        </div>
        <div class="card-foot">
          <div style="flex:1;max-width:130px">내전 <b style="color:var(--text)">${p.wins}승 ${p.games - p.wins}패</b> ${pct(p.wins, p.games)}<div class="wr-bar"><i style="width:${p.games ? (p.wins / p.games) * 100 : 0}%"></i></div></div>
          <div>퍼포 <b style="color:var(--text)">${perf ?? "-"}</b></div>
          <div class="champ-row">${p.champs.slice(0, 3).map((c) => champImg(c.champion_id, "sm")).join("")}</div>
        </div></a>`;
    }).join("") || `<p class="hint">${q ? "검색 결과가 없어." : laneFilter ? "이 라인을 주·부 포지션으로 설정한 선수가 없어." : "아직 기록이 없어. 업로더를 돌려서 내전을 올려줘."}</p>`;
}

// ---- player page (lol.ps summoner page style) ----
const emblem = (t) => `${CDRAGON}/rcp-fe-lol-static-assets/global/default/images/ranked-mini-crests/${t.toLowerCase()}.svg`;
const wrCls = (w, n) => (n && w / n >= 0.6 ? "wr-hi" : n && w / n < 0.4 ? "wr-lo" : "");

function donut(w, l) {
  const n = w + l, r = 34, c = 2 * Math.PI * r, f = n ? w / n : 0;
  return `<svg class="donut" viewBox="0 0 84 84" role="img" aria-label="승률 ${Math.round(f * 100)}%">
    <circle cx="42" cy="42" r="${r}" fill="none" stroke="${COL.red}" stroke-width="9"/>
    <circle cx="42" cy="42" r="${r}" fill="none" stroke="${COL.blue}" stroke-width="9" stroke-dasharray="${(f * c).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 42 42)"/>
    <text x="42" y="47" text-anchor="middle" style="fill:var(--text);font-size:16px;font-weight:800">${n ? Math.round(f * 100) : 0}%</text></svg>`;
}

function soloCard(s, from) {
  const t = s?.tier || s?.prev_tier;
  return `<div class="panel side-card"><h3>솔로랭크</h3>
    ${t ? `<div class="rank-row"><img class="emblem" src="${emblem(t)}" alt="">
      <div>${s.tier ? `<div class="rank-tier">${tierText(s.tier, s.division)}</div><div class="rank-lp">${s.lp ?? 0} LP</div>`
        : `<div class="rank-tier">언랭</div><div class="rank-lp muted">지난 시즌 ${tierText(s.prev_tier, s.prev_division)}</div>`}
      ${s.wins != null ? `<div class="muted" style="font-size:12px">${s.wins}승${s.losses != null ? ` ${s.losses}패` : ""}</div>` : ""}</div></div>
      ${s.highest_tier ? `<div class="muted" style="font-size:12px;margin-top:8px">시즌 최고 ${TIER_KO[s.highest_tier] || s.highest_tier}</div>` : ""}
      ${from ? `<div class="muted" style="font-size:12px;margin-top:4px">부캐 ${esc(from)} 기준</div>` : ""}`
      : `<p class="muted" style="margin:8px 0 0">솔랭 정보 없음</p>`}</div>`;
}

function naejeonCard(p) {
  return `<div class="panel side-card"><h3>내전 점수</h3>
    <div class="rank-row"><span class="grade lg ${p.grade}" style="width:56px;height:56px;font-size:28px;border-radius:14px">${p.grade}</span>
      <div><div class="rank-tier">${laneIcon(p.best_lane)} ${p.best_rating}</div>
      <div class="rank-lp">${LANE_KO[p.best_lane]}</div>
      <div style="font-size:12px">솔랭 대비 ${signed(p.delta)}</div></div></div>
    <div class="mini-stats"><span><b>${p.games}</b>판</span><span><b>${p.wins}</b>승 <b>${p.games - p.wins}</b>패</span><span class="${wrCls(p.wins, p.games)}"><b>${pct(p.wins, p.games)}</b></span></div></div>`;
}

function champCard(rows) {
  const by = {};
  for (const r of rows) {
    const c = (by[r.champion_id] ||= { id: r.champion_id, n: 0, w: 0, k: 0, d: 0, a: 0, cs: 0, min: 0 });
    c.n++; c.w += r.win; c.k += r.kills; c.d += r.deaths; c.a += r.assists; c.cs += r.cs; c.min += (r.duration || 0) / 60;
  }
  const list = Object.values(by).sort((a, b) => b.n - a.n || b.w - a.w);
  return `<div class="panel side-card"><h3>챔피언</h3>
    ${list.length ? list.slice(0, 10).map((c) => {
      const ratio = c.d ? ((c.k + c.a) / c.d).toFixed(2) : "Perfect";
      return `<div class="champ-line">${champImg(c.id)}
        <div class="cl-main"><b>${esc(champName(c.id))}</b><span class="muted">CS ${(c.cs / c.n).toFixed(0)} (${(c.cs / Math.max(c.min, 1)).toFixed(1)})</span></div>
        <div class="cl-kda"><b class="${kdaCls({ kills: c.k, assists: c.a, deaths: c.d })}">${ratio}${c.d ? ":1" : ""}</b><span class="muted">${(c.k / c.n).toFixed(1)}/${(c.d / c.n).toFixed(1)}/${(c.a / c.n).toFixed(1)}</span></div>
        <div class="cl-wr"><b class="${wrCls(c.w, c.n)}">${pct(c.w, c.n)}</b><span class="muted">${c.n}게임</span></div></div>`;
    }).join("") : `<p class="muted" style="margin:8px 0 0">기록 없음</p>`}</div>`;
}

function laneCard(p) {
  return `<div class="panel side-card"><h3>라인</h3>
    ${LANES.map((l) => { const x = p.lanes[l];
      const kind = Engine.lanePreference(p, l), role = { main: "주", sub: "부", avoid: "비선호" }[kind];
      return `<div class="lane-line">${laneIcon(l)}<span class="ll-nm">${LANE_KO[l]}${role ? ` <span class="lane-pill ${kind}" style="padding:0 6px">${role}</span>` : ""}</span>
        <span class="ll-bar ${x.games ? "" : "none"}"><i style="width:${x.games ? (x.wins / x.games) * 100 : 0}%"></i></span>
        <span class="ll-txt">${x.games ? `${x.wins}승 ${x.games - x.wins}패` : "-"}</span><b class="ll-r">${x.rating}</b></div>`; }).join("")}</div>`;
}

function recentSummary(rows) {
  const r = rows.slice(-20);
  if (!r.length) return `<div class="panel"><p class="muted" style="margin:0">아직 내전 기록이 없어.</p></div>`;
  const w = r.filter((x) => x.win).length, n = r.length;
  const sum = (k) => r.reduce((a, x) => a + x[k], 0);
  const k = sum("kills") / n, d = sum("deaths") / n, a = sum("assists") / n;
  const kp = r.reduce((s, x) => s + x.kp, 0) / n;
  const champs = {};
  for (const x of r) { const c = (champs[x.champion_id] ||= { id: x.champion_id, n: 0, w: 0, k: 0, d: 0, a: 0 }); c.n++; c.w += x.win; c.k += x.kills; c.d += x.deaths; c.a += x.assists; }
  const top = Object.values(champs).sort((p, q) => q.n - p.n).slice(0, 3);
  const lanes = LANES.map((l) => [l, r.filter((x) => x.lane === l).length]);
  const maxL = Math.max(1, ...lanes.map(([, c]) => c));
  return `<div class="panel summary">
    <div class="sum-rec"><div class="muted" style="font-size:12px">최근 ${n}게임 ${w}승 ${n - w}패</div>
      <div style="display:flex;align-items:center;gap:14px;margin-top:6px">${donut(w, n - w)}
        <div><div class="sum-kda">${k.toFixed(1)} / <span class="down">${d.toFixed(1)}</span> / ${a.toFixed(1)}</div>
        <div class="sum-ratio ${kdaCls({ kills: k, assists: a, deaths: d })}">${d ? ((k + a) / d).toFixed(2) + ":1" : "Perfect"}</div>
        <div class="muted" style="font-size:12px">킬관여 ${Math.round(kp * 100)}%</div></div></div></div>
    <div class="sum-champs"><div class="muted" style="font-size:12px;margin-bottom:6px">많이 한 챔피언</div>
      ${top.map((c) => `<div class="sc-line">${champImg(c.id, "sm")}<span class="${wrCls(c.w, c.n)}"><b>${pct(c.w, c.n)}</b></span><span class="muted">(${c.w}승 ${c.n - c.w}패)</span><span class="${kdaCls({ kills: c.k, assists: c.a, deaths: c.d })}">${c.d ? ((c.k + c.a) / c.d).toFixed(2) : "Perfect"}</span></div>`).join("")}</div>
    <div class="sum-pos"><div class="muted" style="font-size:12px;margin-bottom:6px">포지션</div>
      <div class="pos-bars">${lanes.map(([l, c]) => `<div class="pb" title="${LANE_KO[l]} ${c}게임"><div class="pb-track"><i style="height:${(c / maxL) * 100}%"></i></div>${laneIcon(l)}</div>`).join("")}</div></div>
  </div>`;
}

function myMatchRow(g, puuid) {
  const me = g.parts.find((p) => p.puuid === puuid);
  const team = (t) => g.parts.filter((p) => p.team === t);
  const mins = Math.max(g.duration / 60, 1);
  const res = g.excluded ? "제외" : me.win ? "승리" : "패배";
  return `<a class="mm ${me.win ? "w" : "l"} ${g.excluded ? "excluded" : ""}" href="#/games/${g.game_id}">
    <span class="stripe"></span>
    <div class="mm-meta"><b>${res}</b>${me.altName ? `<span class="alt-tag" title="${esc(me.altName)}">부캐</span>` : ""}<span>${(g.created_at || "").slice(5, 10).replace("-", ".")}</span><span>${Math.floor(g.duration / 60)}분 ${g.duration % 60}초</span>${rankBadge(me)}</div>
    <div class="loadout">
      <div class="ch">${champImg(me.champion_id, "xl")}${me.champ_level ? `<span class="lv">${me.champ_level}</span>` : ""}</div>
      <div class="col2">${spellImg(me.spell1)}${spellImg(me.spell2)}</div>
      <div class="col2">${runeImg(me.keystone, "rn")}${runeImg(me.sub_style, "rn sub")}</div></div>
    <div class="mm-kda"><div class="kda"><b>${me.kills}</b> / <b class="d">${me.deaths}</b> / <b>${me.assists}</b></div>
      <div class="sub2"><span class="${kdaCls(me)}">${kdaRatio(me)}${me.deaths ? ":1" : ""}</span> 평점</div>
      <div class="sub2">퍼포 <b style="color:var(--text)">${me.perf ?? "-"}</b></div></div>
    <div class="mm-stats"><span>킬관여 ${Math.round(me.kp * 100)}%</span><span>CS ${me.cs} (${(me.cs / mins).toFixed(1)})</span><span>시야 ${me.vision}</span><span>피해 ${me.dmg.toLocaleString()}</span></div>
    <div class="items">${me.itemList ? me.itemList.map(itemImg).join("") : ""}</div>
    <div class="m-teams">${[100, 200].map((t) => `<div class="mini-team">${team(t).map((p) => `<span class="${p.puuid === puuid ? "hl" : ""}">${champImg(p.champion_id, "xs")}<span class="nm">${esc(p.name)}</span></span>`).join("")}</div>`).join("")}</div>
  </a>`;
}

function linkAltDialog(p) {
  const skip = new Set([p.puuid, ...p.alts.map((a) => a.puuid)]);
  const box = openDialog(`<h3 class="dlg-title">${pname(p)}의 부캐 연결</h3>
    <p class="hint" style="margin:2px 0 12px">고른 계정의 전적이 ${pname(p)}에게 합쳐져.</p>
    <input id="aq" placeholder="부캐 검색 또는 닉네임#태그" autocomplete="off" style="width:100%">
    <div id="ares" class="sres"></div><p id="aerr" class="err"></p>
    <div class="dlg-actions"><button id="aclose" class="ghost">닫기</button></div>`);
  const draw = () => {
    const raw = $("#aq", box).value.trim(), q = raw.toLowerCase();
    // any account that isn't already someone's alt — hidden ones too
    const alts = Engine.mainMap(RAW);
    const pool = RAW.players.filter((x) => !skip.has(x.puuid) && !alts[x.puuid]);
    const list = pool.filter((x) => !q || `${x.game_name}#${x.tag_line}`.toLowerCase().includes(q) || (x.nickname || "").toLowerCase().includes(q)).slice(0, 8);
    const exact = pool.some((x) => `${x.game_name}#${x.tag_line}`.toLowerCase() === q);
    $("#ares", box).innerHTML = list.map((x) => `<button class="res-row" data-alt="${esc(x.puuid)}">${rosterRow(x.puuid, "")}</button>`).join("")
      + (q.includes("#") && !exact ? `<button class="res-row new" data-alt-riot="${esc(raw)}"><b>‘${esc(raw)}’</b> 부캐로 추가</button>` : "")
      + (!list.length && !q.includes("#") ? `<p class="muted" style="margin:10px 2px">목록에 없으면 닉네임#태그로 적어줘.</p>` : "");
    $$("[data-alt-riot]", box).forEach((b) => b.addEventListener("click", async () => {
      $$(".res-row", box).forEach((x) => (x.disabled = true));
      try {
        await api(`/api/players/${encodeURIComponent(p.puuid)}/alts`, { method: "POST", body: JSON.stringify({ riot_id: b.dataset.altRiot }) });
        closeDialog(); toast("부캐를 추가했어"); await refresh(true); renderPlayer(p.puuid);
      } catch (e) { $("#aerr", box).textContent = e.message; $$(".res-row", box).forEach((x) => (x.disabled = false)); }
    }));
    $$("[data-alt]", box).forEach((b) => b.addEventListener("click", async () => {
      $$(".res-row", box).forEach((x) => (x.disabled = true));
      try {
        await api(`/api/players/${encodeURIComponent(b.dataset.alt)}/link`, { method: "POST", body: JSON.stringify({ main_puuid: p.puuid }) });
        closeDialog(); toast("부캐를 연결했어"); await refresh(true); renderPlayer(p.puuid);
      } catch (e) { $("#aerr", box).textContent = e.message; $$(".res-row", box).forEach((x) => (x.disabled = false)); }
    }));
  };
  $("#aq", box).addEventListener("input", draw);
  $("#aclose", box).onclick = closeDialog;
  draw();
}

function positionsDialog(p) {
  const picks = {
    main: new Set(p.main_pos ? [p.main_pos] : []),
    sub: new Set(p.sub_positions),
    avoid: new Set(p.avoid_positions),
  };
  const row = (kind, title) => `<div class="fld">${title}<div class="pos-pick" data-kind="${kind}" role="group" aria-label="${title}">
    ${kind === "main" ? '<button data-v="">미설정</button>' : ""}
    ${LANES.map((l) => `<button data-v="${l}" aria-label="${LANE_KO[l]}">${laneIcon(l)}<span>${LANE_KO[l]}</span></button>`).join("")}</div></div>`;
  const box = openDialog(`<h3 class="dlg-title">${pname(p)} 포지션</h3>
    <div style="margin-top:12px">${row("main", "주 포지션")}${row("sub", "부 포지션")}${row("avoid", "비선호 포지션")}</div>
    <p class="hint" style="font-size:12px;margin:0">부 포지션과 비선호 포지션은 여러 개 고를 수 있어. 팀 추천은 가능한 한 비선호 포지션을 피해.</p>
    <p id="perr" class="err"></p>
    <div class="dlg-actions"><button id="pclose" class="ghost">닫기</button><button id="pgo" class="primary">저장</button></div>`);
  const buttons = $$(".pos-pick button", box);
  const paint = () => buttons.forEach((b) => {
    const selected = picks[b.parentElement.dataset.kind];
    const on = b.dataset.v ? selected.has(b.dataset.v) : !selected.size;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
  });
  buttons.forEach((b) => b.onclick = () => {
    const kind = b.parentElement.dataset.kind, lane = b.dataset.v;
    const wasSelected = picks[kind].has(lane);
    if (kind === "main") picks.main.clear();
    for (const selected of Object.values(picks)) selected.delete(lane);
    if (lane && !wasSelected) picks[kind].add(lane);
    paint();
  });
  paint();
  $("#pclose", box).onclick = closeDialog;
  $("#pgo", box).onclick = async () => {
    const b = $("#pgo", box); b.disabled = true; b.textContent = "저장 중…";
    try {
      const prefs = { main_pos: [...picks.main][0] || null, sub_positions: [...picks.sub], avoid_positions: [...picks.avoid] };
      await api(`/api/players/${encodeURIComponent(p.puuid)}/positions`, { method: "POST", body: JSON.stringify(prefs) });
      await refresh(true); closeDialog(); toast("포지션을 바꿨어"); renderPlayer(p.puuid);
    } catch (e) { $("#perr", box).textContent = e.message; b.disabled = false; b.textContent = "저장"; }
  };
}

const MATCH_PAGE = 20;
async function renderPlayer(puuid) {
  if (!BY_ID[puuid]) await refresh(true);
  if (!BY_ID[puuid]) throw new Error("없는 선수야");
  puuid = BY_ID[puuid].puuid; // an alt's page shows its main
  await loadMatchAssets();
  const p = BY_ID[puuid];
  const myRows = ROWS.filter((r) => r.puuid === puuid);
  const matches = buildMatches().filter((g) => g.parts.some((x) => x.puuid === puuid));
  const admin = !!store.get("adminToken");
  view.innerHTML = `
    <a class="back" href="#/players">← 선수 목록</a>
    <div class="profile">${avatar(p, 96, true)}
      <div style="flex:1;min-width:220px">
        <div style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap"><span class="profile-name">${pname(p)}</span>${p.nickname ? `<span class="nick-tag">별명</span>` : `<span class="tagline" style="font-size:16px">#${esc(p.tag_line)}</span>`}</div>
        <div class="profile-meta">${positionPills(p, true) || '<span>포지션 미설정</span>'}<button class="ghost sm" id="editPos">포지션 수정</button></div>
        <div class="alt-row acct-row">${acctChip(p, "main")}${p.alts.map((a) => acctChip(a, "alt")).join("")}
          ${p.alts.length ? `<button class="ghost sm" id="copyAll" title="본캐·부캐 계정명을 한 줄씩 복사">전체 복사</button>` : ""}<button class="ghost sm" id="linkAlt">부캐 연결</button></div>
      </div>
    </div>
    ${admin ? `<div class="panel toolbar" style="margin-top:16px">
      <b>관리</b><input id="ed-nick" placeholder="별명" value="${esc(p.nickname || "")}">
      <button id="ed-save" class="primary">저장</button><button id="ed-hide">${p.hidden ? "숨김 해제" : "목록에서 숨기기"}</button></div>` : ""}
    <div class="pg">
      <aside class="pg-side">${soloCard(p.solo, p.solo_from)}${naejeonCard(p)}${champCard(myRows)}${laneCard(p)}</aside>
      <section class="pg-main">
        ${recentSummary(myRows)}
        <div class="grid2 w57">
          <div class="panel"><div class="panel-head"><h3>능력치</h3></div><div id="radar"></div></div>
          <div class="panel"><div class="panel-head"><h3>내전 점수 추이</h3></div><div id="trend"></div></div>
        </div>
        <div class="mm-list" id="mmList"></div>
        <button class="ghost" id="mmMore" style="width:100%;margin-top:8px" hidden></button>
      </section>
    </div>`;
  // match list: 20 at a time (each row is ~30 images), "더 보기" appends the next 20
  let shown = 0;
  const more = () => {
    $("#mmList").insertAdjacentHTML("beforeend", matches.slice(shown, shown + MATCH_PAGE).map((g) => myMatchRow(g, puuid)).join(""));
    shown = Math.min(shown + MATCH_PAGE, matches.length);
    const left = matches.length - shown, b = $("#mmMore");
    b.hidden = left <= 0;
    b.textContent = `더 보기 (${left}판 남음)`;
  };
  more();
  $("#mmMore").onclick = more;
  radarChart($("#radar"), p);
  trendChart($("#trend"), p);
  $("#editPos").onclick = () => positionsDialog(p);
  $("#linkAlt").onclick = () => linkAltDialog(p);
  if ($("#copyAll")) $("#copyAll").onclick = () => copyText([`본캐 ${riotId(p)}`, ...p.alts.map((a) => `부캐 ${riotId(a)}`)].join("\n"), `계정 ${1 + p.alts.length}개`);
  $$("[data-unlink]").forEach((b) => b.addEventListener("click", () => {
    const a = p.alts.find((x) => x.puuid === b.dataset.unlink);
    const box = openDialog(`<h3 class="dlg-title">${esc(a.game_name)}#${esc(a.tag_line)} 연결을 끊을까?</h3>
      <p class="hint" style="margin:6px 0 0">이 계정 전적이 다시 따로 계산돼.</p><p id="uerr" class="err"></p>
      <div class="dlg-actions"><button id="ukeep" class="ghost">그만두기</button><button id="ugo" class="danger">연결 끊기</button></div>`);
    $("#ukeep", box).onclick = closeDialog;
    $("#ugo", box).onclick = async () => {
      try { await api(`/api/players/${encodeURIComponent(a.puuid)}/link`, { method: "DELETE" }); closeDialog(); toast("연결을 끊었어"); await refresh(true); renderPlayer(p.puuid); }
      catch (e) { $("#uerr", box).textContent = e.message; }
    };
  }));
  if (admin) {
    $("#ed-save").onclick = async () => {
      await api("/api/admin/player", { method: "POST", body: JSON.stringify({ puuid, nickname: $("#ed-nick").value }) });
      await refresh(true); renderPlayer(puuid);
    };
    $("#ed-hide").onclick = async () => {
      await api("/api/admin/player", { method: "POST", body: JSON.stringify({ puuid, hidden: !p.hidden }) });
      await refresh(true); location.hash = "#/players";
    };
  }
}

// blue-vs-red lane matchup for one team option { win_prob_blue, blue:{members}, red:{members} }
function matchupHtml(o, opts) {
  const all = opts.flatMap((x) => [...x.blue.members, ...x.red.members].map((m) => m.rating));
  const lo = Math.min(...all) - 80, hi = Math.max(...all);
  const wpct = (r) => Math.max(6, ((r - lo) / (hi - lo || 1)) * 100);
  const b = Math.round(o.win_prob_blue * 100);
  const rows = LANES.map((l) => {
    const bm = o.blue.members.find((m) => m.lane === l), rm = o.red.members.find((m) => m.lane === l);
    const bp = playerOf(bm.puuid), rp = playerOf(rm.puuid);
    const off = (pl, ln) => {
      const kind = Engine.lanePreference(pl, ln);
      if (kind === "avoid") return '<span class="off avoid">비선호</span>';
      return kind === "other" ? '<span class="off">비주력</span>' : "";
    };
    return `<div class="side l"><div style="min-width:0"><div class="nm">${off(bp, l)} ${pname(bp)}</div>
        <div style="display:flex;justify-content:flex-end;align-items:center;gap:6px;font-size:12px;color:var(--text-2)">${bm.rating}<div class="mbar" style="width:${wpct(bm.rating) * 0.9}px;background:${COL.blue}"></div></div></div>${avatar(bp, 34)}</div>
      <div class="mid">${laneIcon(l)}</div>
      <div class="side">${avatar(rp, 34)}<div style="min-width:0"><div class="nm">${pname(rp)} ${off(rp, l)}</div>
        <div style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-2)"><div class="mbar" style="width:${wpct(rm.rating) * 0.9}px;background:${COL.red}"></div>${rm.rating}</div></div></div>`;
  }).join("");
  return `<div class="prob"><span class="b">블루 ${b}%</span><span class="r">${100 - b}% 레드</span></div>
    <div class="prob-bar"><i style="width:${b}%;background:${COL.blue}"></i><i style="flex:1;background:${COL.red}"></i></div>
    <div class="matchup">${rows}</div>`;
}

function renderTeams(preset) {
  if (preset) { picked.clear(); preset.split(",").filter((id) => BY_ID[id]).slice(0, 10).forEach((id) => picked.set(id, "")); }
  view.innerHTML = `
    <h2 style="margin-bottom:12px">팀 짜기</h2>
    <div class="toolbar"><b id="pickCount"></b><button id="buildBtn" class="primary">팀 짜기</button><button id="draftBtn">드래프트</button><button id="clearPick">선택 해제</button><button id="shareLink">링크 복사</button><span id="shareMsg" class="muted"></span></div>
    <div class="picks" id="picks"></div>
    <div id="teamResults"></div>`;
  const drawPicks = () => {
    $("#picks").innerHTML = PLAYERS.map((p) => {
      const on = picked.has(p.puuid);
      return `<span class="chip ${on ? "sel" : ""}" data-puuid="${p.puuid}">${avatar(p, 28)}<span class="grade ${p.grade}" style="width:20px;height:20px;font-size:11px;border-radius:6px;border:0">${p.grade}</span>${pname(p)}
        ${on ? `<select data-lock="${p.puuid}"><option value="">라인 자유</option>${LANES.map((l) => `<option value="${l}" ${picked.get(p.puuid) === l ? "selected" : ""}>${LANE_KO[l]} 고정</option>`).join("")}</select>` : `<span class="muted" style="font-size:12px">${preferredLaneNames(p)}</span>`}</span>`;
    }).join("");
    $("#pickCount").textContent = `${picked.size} / 10명`;
    $("#buildBtn").disabled = picked.size !== 10;
    $("#draftBtn").disabled = picked.size !== 10;
    $$("#picks .chip").forEach((c) => c.addEventListener("click", (e) => {
      if (e.target.tagName === "SELECT" || e.target.tagName === "OPTION") return;
      const id = c.dataset.puuid;
      if (picked.has(id)) picked.delete(id); else if (picked.size < 10) picked.set(id, "");
      drawPicks();
    }));
    $$("#picks select").forEach((s) => s.addEventListener("change", () => picked.set(s.dataset.lock, s.value)));
  };
  drawPicks();
  if (preset && picked.size === 10) setTimeout(() => $("#buildBtn").click(), 0);
  $("#shareLink").onclick = async () => {
    const url = `${location.origin}${location.pathname}#/teams/${encodeURIComponent([...picked.keys()].join(","))}`;
    try { await navigator.clipboard.writeText(url); $("#shareMsg").textContent = "복사했어"; } catch { prompt("이 링크를 복사해", url); }
  };
  $("#clearPick").onclick = () => { picked.clear(); drawPicks(); $("#teamResults").innerHTML = ""; };
  $("#draftBtn").onclick = () => draftDialog([...picked.keys()]);
  $("#buildBtn").onclick = async () => {
    const locks = {};
    for (const [k, v] of picked) if (v) locks[k] = v;
    $("#teamResults").innerHTML = `<p class="muted">계산 중...</p>`;
    try {
      await new Promise((r) => setTimeout(r, 0)); // let "계산 중" paint
      const opts = Engine.buildTeams(BY_ID, [...picked.keys()], locks);
      $("#teamResults").innerHTML = opts.map((o, i) => `<div class="panel option">
          <div class="panel-head"><h3>${i + 1}안</h3><span class="muted" style="font-size:12px">평균 ${o.blue.avg_rating} vs ${o.red.avg_rating} · 포지션 벌점 ${o.blue.penalty + o.red.penalty}</span></div>
          ${matchupHtml(o, opts)}</div>`).join("");
    } catch (e) { $("#teamResults").innerHTML = `<p class="down">${esc(e.message)}</p>`; }
  };
}

// ---- captain draft (site-only, no server) ----
// order after captains: first side 1, then 2 each alternating, last 1  → F S S F F S S F
const draftOrder = (first) => { const s = first === "b" ? "r" : "b"; return [first, s, s, first, first, s, s, first]; };
const SIDE_KO = { b: "블루", r: "레드" };
let draftState = null; // kept so closing the window by mistake doesn't lose the draft

const draftHash = (d) => `#/draft/${encodeURIComponent([d.first, d.blueCap, d.redCap, d.picks.join(",")].join("~"))}`;
const draftUrl = (d) => `${location.origin}${location.pathname}${draftHash(d)}`;
function parseDraft(arg) {
  const [first, blueCap, redCap, picks = ""] = String(arg || "").split("~");
  const d = { first, blueCap, redCap, picks: picks.split(",").filter(Boolean) };
  if (!["b", "r"].includes(first) || !blueCap || !redCap || d.picks.length !== 8) return null;
  return d;
}
// team lists in pick order: [{ puuid, cap, no }]
function draftTeams(d) {
  const order = draftOrder(d.first), t = { b: [{ puuid: d.blueCap, cap: true }], r: [{ puuid: d.redCap, cap: true }] };
  d.picks.forEach((pu, i) => t[order[i]].push({ puuid: pu, no: i + 1 }));
  return t;
}
function draftTeamCol(side, list) {
  return `<div class="dr-team ${side}"><div class="dr-team-head">${SIDE_KO[side]} 팀</div>
    ${list.map((m) => { const p = playerOf(m.puuid); return `<div class="dr-mem">${avatar(p, 30)}<span class="nm">${pname(p)}</span>
      ${m.cap ? `<span class="dr-cap">팀장</span>` : `<span class="muted dr-no">${m.no}픽</span>`}</div>`; }).join("")}
    ${Array.from({ length: 5 - list.length }, () => `<div class="dr-mem empty">비어 있음</div>`).join("")}</div>`;
}
// teams only — positions come later, from the "포지션 추천" button (bindDraftLanes)
function draftResultHtml(d) {
  const t = draftTeams(d);
  const known = [...t.b, ...t.r].every((m) => BY_ID[m.puuid]);
  return `<p class="muted" style="margin:0 0 10px;font-size:13px">${SIDE_KO[d.first]} 선픽 · ${draftOrder(d.first).map((s) => SIDE_KO[s][0]).join(" ")} · 포지션은 아직 안 정함</p>
    <div class="dr-board">${draftTeamCol("b", t.b)}${draftTeamCol("r", t.r)}</div>
    ${known ? `<div class="dr-lane-cta"><button class="dr-lane-btn primary">포지션 추천</button><span class="muted" style="font-size:12px">각 팀 안에서 가장 잘 맞는 라인으로 배정하고 승률을 계산해</span></div>`
      : `<p class="muted" style="font-size:13px;margin-top:12px">등록되지 않은 선수가 있어 포지션 추천을 할 수 없어</p>`}
    <div class="dr-lanes"></div>`;
}
// Best lane fit per team, then higher average on ties.
function draftLanesHtml(d) {
  const t = draftTeams(d);
  const o = Engine.evalSplit(BY_ID, t.b.map((m) => m.puuid), t.r.map((m) => m.puuid));
  return `<div class="panel option" style="margin-top:14px"><div class="panel-head"><h3>추천 포지션 · 예상 승률</h3>
    <span class="muted" style="font-size:12px">평균 ${o.blue.avg_rating} vs ${o.red.avg_rating} · 포지션 벌점 ${o.blue.penalty + o.red.penalty}</span></div>${matchupHtml(o, [o])}</div>`;
}
function bindDraftLanes(root, d) {
  const btn = $(".dr-lane-btn", root), out = $(".dr-lanes", root);
  if (!btn) return;
  btn.onclick = () => {
    const open = !!out.innerHTML;
    out.innerHTML = open ? "" : draftLanesHtml(d);
    btn.textContent = open ? "포지션 추천" : "추천 닫기";
    btn.classList.toggle("primary", open);
    if (!open) { bindTips(out); out.scrollIntoView({ behavior: "smooth", block: "nearest" }); }
  };
}
async function copyDraftLink(d, msgEl) {
  const url = draftUrl(d);
  try { await navigator.clipboard.writeText(url); if (msgEl) msgEl.textContent = "복사했어"; else toast("결과 링크를 복사했어"); }
  catch { prompt("이 링크를 복사해", url); }
}

function draftDialog(pool) {
  const same = draftState && draftState.pool.length === pool.length && pool.every((pu) => draftState.pool.includes(pu));
  if (!same) draftState = { pool, step: "cap", caps: [], capSide: {}, first: "b", picks: [] };
  const s = draftState;
  const box = openDialog("");
  box.classList.add("wide");
  const sideOf = (pu) => s.capSide[pu];
  const finalize = () => {
    s.blueCap = s.caps.find((pu) => sideOf(pu) === "b"); s.redCap = s.caps.find((pu) => sideOf(pu) === "r");
  };
  const head = (title, sub) => `<div class="panel-head" style="margin-bottom:10px"><span class="dlg-title">드래프트 · ${title}</span><span class="muted" style="font-size:12px">${sub}</span></div>`;
  const chip = (pu, extra = "") => { const p = playerOf(pu); return `<span class="chip ${extra}" data-pu="${esc(pu)}">${avatar(p, 28)}<span class="grade ${p.grade}" style="width:20px;height:20px;font-size:11px;border-radius:6px;border:0">${p.grade}</span>${pname(p)}
      <span class="muted" style="font-size:12px">${preferredLaneNames(p)}</span></span>`; };

  const draw = () => {
    if (s.step === "cap") {
      box.innerHTML = `${head("1. 팀장 등록", `${s.caps.length} / 2명`)}
        <p class="muted" style="margin:0 0 10px;font-size:13px">팀장 2명을 골라줘.</p>
        <div class="picks">${s.pool.map((pu) => chip(pu, s.caps.includes(pu) ? "sel" : "")).join("")}</div>
        <div class="dlg-actions"><button id="drClose">닫기</button><button id="drNext" class="primary" ${s.caps.length === 2 ? "" : "disabled"}>다음</button></div>`;
      $$(".chip", box).forEach((c) => c.onclick = () => {
        const pu = c.dataset.pu;
        if (s.caps.includes(pu)) s.caps = s.caps.filter((x) => x !== pu); else if (s.caps.length < 2) s.caps.push(pu);
        draw();
      });
      $("#drNext", box).onclick = () => {
        if (!s.caps.every((pu) => sideOf(pu))) s.capSide = { [s.caps[0]]: "b", [s.caps[1]]: "r" };
        s.step = "side"; draw();
      };
    } else if (s.step === "side") {
      box.innerHTML = `${head("2. 진영·순서", "")}
        ${s.caps.map((pu) => { const p = playerOf(pu); return `<div class="dr-side-row">${avatar(p, 34)}<b class="nm">${pname(p)}</b>
          <div class="seg" data-cap="${esc(pu)}"><button data-side="b" class="${sideOf(pu) === "b" ? "on" : ""}">블루</button><button data-side="r" class="${sideOf(pu) === "r" ? "on" : ""}">레드</button></div></div>`; }).join("")}
        <div class="dr-side-row"><b class="nm">먼저 뽑는 쪽</b>
          <div class="seg" id="drFirst"><button data-f="b" class="${s.first === "b" ? "on" : ""}">블루 먼저</button><button data-f="r" class="${s.first === "r" ? "on" : ""}">레드 먼저</button></div></div>
        <p class="muted" style="font-size:13px;margin:10px 0 0">순서: ${draftOrder(s.first).map((x) => `<span class="dr-dot ${x}">${SIDE_KO[x][0]}</span>`).join("")} (먼저 1명 → 2명씩 번갈아 → 마지막 1명)</p>
        <div class="dlg-actions"><button id="drBack">이전</button><button id="drRand" class="ghost">무작위</button><button id="drNext" class="primary">드래프트 시작</button></div>`;
      $$(".seg[data-cap] button", box).forEach((b) => b.onclick = () => {
        const pu = b.parentElement.dataset.cap, other = s.caps.find((x) => x !== pu);
        s.capSide[pu] = b.dataset.side; s.capSide[other] = b.dataset.side === "b" ? "r" : "b"; draw();
      });
      $$("#drFirst button", box).forEach((b) => b.onclick = () => { s.first = b.dataset.f; draw(); });
      $("#drRand", box).onclick = () => {
        const flip = Math.random() < 0.5;
        s.capSide = { [s.caps[0]]: flip ? "r" : "b", [s.caps[1]]: flip ? "b" : "r" };
        s.first = Math.random() < 0.5 ? "b" : "r"; draw();
      };
      $("#drBack", box).onclick = () => { s.step = "cap"; draw(); };
      $("#drNext", box).onclick = () => { finalize(); s.picks = []; s.step = "pick"; draw(); };
    } else {
      const order = draftOrder(s.first), done = s.picks.length === 8;
      const d = { first: s.first, blueCap: s.blueCap, redCap: s.redCap, picks: s.picks };
      if (done) {
        box.innerHTML = `${head("완료", "")}${draftResultHtml(d)}
          <div class="dlg-actions"><span id="drMsg" class="muted" style="margin-right:auto;align-self:center"></span><button id="drUndo">되돌리기</button><button id="drReset" class="ghost">처음부터</button>
            <button id="drOpen">결과 페이지</button><button id="drCopy" class="primary">결과 링크 복사</button></div>`;
        $("#drCopy", box).onclick = () => copyDraftLink(d, $("#drMsg", box));
        bindDraftLanes(box, d);
        $("#drOpen", box).onclick = () => { closeDialog(); location.hash = draftHash(d); };
      } else {
        const side = order[s.picks.length];
        let left = 1; for (let i = s.picks.length + 1; i < 8 && order[i] === side; i++) left++;
        const cap = playerOf(side === "b" ? s.blueCap : s.redCap);
        const remain = s.pool.filter((pu) => !s.caps.includes(pu) && !s.picks.includes(pu));
        const t = draftTeams(d);
        box.innerHTML = `${head("3. 선수 뽑기", `${s.picks.length} / 8`)}
          <div class="dr-turn ${side}">${SIDE_KO[side]} 팀장 <b>${pname(cap)}</b> 차례 · ${left}명 더</div>
          <div class="dr-order">${order.map((x, i) => `<span class="dr-dot ${x} ${i < s.picks.length ? "used" : i === s.picks.length ? "now" : ""}">${i + 1}</span>`).join("")}</div>
          <div class="dr-board">${draftTeamCol("b", t.b)}${draftTeamCol("r", t.r)}</div>
          <p class="muted" style="margin:12px 0 8px;font-size:13px">남은 선수 — 눌러서 뽑기</p>
          <div class="picks dr-pool ${side}">${remain.map((pu) => chip(pu)).join("")}</div>
          <div class="dlg-actions"><button id="drUndo" ${s.picks.length ? "" : "disabled"}>되돌리기</button><button id="drReset" class="ghost">처음부터</button><button id="drClose">닫기</button></div>`;
        $$(".dr-pool .chip", box).forEach((c) => c.onclick = () => { s.picks.push(c.dataset.pu); draw(); });
      }
      $("#drUndo", box).onclick = () => { if (s.picks.length) s.picks.pop(); else s.step = "side"; draw(); };
      $("#drReset", box).onclick = () => { draftState = { pool: s.pool, step: "cap", caps: [], capSide: {}, first: "b", picks: [] }; draftDialog(s.pool); };
    }
    const c = $("#drClose", box); if (c) c.onclick = closeDialog;
    bindTips(box);
  };
  draw();
}

function renderDraftResult(arg) {
  const d = parseDraft(arg);
  if (!d) { view.innerHTML = `<p class="down">드래프트 링크가 올바르지 않아</p>`; return; }
  view.innerHTML = `<h2 style="margin-bottom:12px">드래프트 결과</h2>
    <div class="toolbar"><button id="drCopyPage" class="primary">링크 복사</button><a class="btn" href="#/teams">팀 짜기로</a><span id="drMsgPage" class="muted"></span></div>
    <div class="panel">${draftResultHtml(d)}</div>`;
  $("#drCopyPage").onclick = () => copyDraftLink(d, $("#drMsgPage"));
  bindDraftLanes(view, d);
}

// ---- match list (lol.ps / op.gg style) ----
const DD = (path) => `https://ddragon.leagueoflegends.com/cdn/${DD_VER}/img/${path}`;
const spellImg = (id) => SPELL[id] ? `<img class="sp" src="${DD(`spell/${SPELL[id]}`)}" alt="" loading="lazy">` : `<span class="sp empty"></span>`;
const runeImg = (id, cls) => RUNE[id] ? `<img class="${cls}" src="https://ddragon.leagueoflegends.com/cdn/img/${RUNE[id]}" alt="" loading="lazy">` : `<span class="${cls} empty"></span>`;
const itemImg = (id) => id ? `<img class="it" src="${DD(`item/${id}.png`)}" alt="" loading="lazy">` : `<span class="it empty"></span>`;
const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
const kdaRatio = (p) => (p.deaths ? ((p.kills + p.assists) / p.deaths).toFixed(2) : "Perfect");
const kdaCls = (p) => { const r = p.deaths ? (p.kills + p.assists) / p.deaths : 99; return r >= 5 ? "kda-5" : r >= 3 ? "kda-3" : ""; };
const altTag = (p) => (p.altName ? ` <span class="alt-tag" title="${esc(p.altName)}로 플레이">부캐</span>` : "");
const rankBadge = (p) => p.badge === "MVP" ? `<span class="rk mvp">MVP</span>` : p.badge === "ACE" ? `<span class="rk ace">ACE</span>` : p.rank ? `<span class="rk">${p.rank}등</span>` : "";

function buildMatches() {
  const perfOf = Object.fromEntries(ROWS.map((r) => [`${r.game_id}|${r.puuid}`, r.perf]));
  const names = Object.fromEntries(RAW.players.map((p) => [p.puuid, p]));
  const order = Object.fromEntries(LANES.map((l, i) => [l, i]));
  const mainOf = Engine.mainMap(RAW);
  return RAW.games.slice(0, 200).map((g) => {
    const parts = RAW.parts.filter((p) => p.game_id === g.game_id).map((raw) => ({ ...raw, acct: raw.puuid, puuid: mainOf[raw.puuid] || raw.puuid }))
      .map((p) => ({
      ...p, name: names[p.puuid] ? names[p.puuid].nickname || names[p.puuid].game_name : "?",
      altName: p.acct !== p.puuid && names[p.acct] ? `${names[p.acct].game_name}#${names[p.acct].tag_line}` : null,
      profile_icon: names[p.puuid]?.profile_icon, perf: perfOf[`${g.game_id}|${p.puuid}`],
      itemList: p.items ? JSON.parse(p.items) : null,
    }));
    // rank 1..10 by performance; MVP = best on the winning team, ACE = best on the losing team
    const ranked = parts.filter((p) => p.perf != null).sort((a, b) => b.perf - a.perf);
    ranked.forEach((p, i) => { p.rank = i + 1; });
    const best = (win) => ranked.find((p) => p.win === win);
    const mvp = best(1), ace = best(0);
    if (mvp) mvp.badge = "MVP";
    if (ace) ace.badge = "ACE";
    parts.sort((a, b) => a.team - b.team || (order[a.lane] ?? 9) - (order[b.lane] ?? 9));
    return { ...g, parts, mvp, ace };
  });
}

function starCard(p, kind) {
  if (!p) return `<div class="star empty s-${kind.toLowerCase()}"></div>`;
  return `<div class="star s-${kind.toLowerCase()}"><div class="star-ic">${champImg(p.champion_id, "lg")}<span class="rk ${kind.toLowerCase()}">${kind}</span></div>
    <div style="min-width:0"><div class="star-nm">${esc(p.name)}</div><div class="star-sub">${p.kills}/${p.deaths}/${p.assists} · 퍼포 <b>${p.perf}</b></div></div></div>`;
}

function teamBlock(g, team, admin) {
  const ps = g.parts.filter((p) => p.team === team);
  const s = g.summary?.[team];
  const win = g.winner === team;
  const maxDmg = Math.max(1, ...g.parts.map((p) => p.dmg));
  const color = team === 100 ? COL.blue : COL.red;
  const obj = s ? [["킬", s.kills], ["골드", kfmt(s.gold)], ["드래곤", s.dragons], ["바론", s.barons], ["전령", s.heralds], ["유충", s.grubs], ["포탑", s.towers], ["억제기", s.inhibs]]
    .map(([k, v]) => `<span><span class="muted">${k}</span> <b>${v}</b></span>`).join("") : "";
  const mins = Math.max(g.duration / 60, 1);
  return `<div class="tm ${win ? "win" : "lose"}" style="--tc:${color}">
    <div class="tm-head"><b style="color:${color}">${team === 100 ? "블루팀" : "레드팀"} · ${win ? "승리" : "패배"}</b><span class="tm-obj">${obj}</span></div>
    <div class="scroll"><table class="tbl mt">
      <tr><th>챔피언</th><th>선수</th><th>KDA</th><th>피해량</th><th class="num">CS</th><th class="num">시야</th><th>아이템</th><th class="num">15분 골드</th></tr>
      ${ps.map((p) => `<tr class="${p.badge ? "star-row" : ""}">
        <td><div class="loadout">
          <div class="ch">${champImg(p.champion_id, "lg")}${p.champ_level ? `<span class="lv">${p.champ_level}</span>` : ""}</div>
          <div class="col2">${spellImg(p.spell1)}${spellImg(p.spell2)}</div>
          <div class="col2">${runeImg(p.keystone, "rn")}${runeImg(p.sub_style, "rn sub")}</div></div></td>
        <td><div class="pl"><a href="#/p/${encodeURIComponent(p.puuid)}" class="pl-nm">${esc(p.name)}${altTag(p)}</a>
          <div class="pl-sub">${admin ? `<select class="lane-sel" data-game="${g.game_id}" data-puuid="${esc(p.puuid)}" aria-label="라인">${LANES.map((l) => `<option value="${l}" ${l === p.lane ? "selected" : ""}>${LANE_KO[l]}</option>`).join("")}</select>` : `${laneIcon(p.lane)}`}${p.lane_manual ? "✎" : ""}
          ${rankBadge(p)}<span class="muted">퍼포 ${p.perf ?? "-"}</span></div></div></td>
        <td><div class="kda"><b>${p.kills}</b> / <b class="d">${p.deaths}</b> / <b>${p.assists}</b></div>
          <div class="sub2"><span class="${kdaCls(p)}">${kdaRatio(p)}${p.deaths ? ":1" : ""}</span> · 킬관여 ${Math.round(p.kp * 100)}%</div></td>
        <td><div class="dmg"><span>${p.dmg.toLocaleString()}</span><i><b style="width:${(p.dmg / maxDmg) * 100}%"></b></i></div>
          <div class="sub2">받은 피해 ${p.dmg_taken.toLocaleString()}</div></td>
        <td class="num">${p.cs}<div class="sub2">${(p.cs / mins).toFixed(1)}/분</div></td>
        <td class="num">${p.vision}<div class="sub2">와드 ${p.wards_placed} · 제거 ${p.wards_killed}</div></td>
        <td><div class="items">${p.itemList ? p.itemList.map(itemImg).join("") : `<span class="muted" style="font-size:12px">기록 없음</span>`}</div></td>
        <td class="num">${signed(p.gd15)}</td></tr>`).join("")}
    </table></div></div>`;
}

async function renderGames(openId) {
  view.innerHTML = `<h2 style="margin-bottom:12px">내전 기록</h2><div id="gameList"><p class="muted">불러오는 중...</p></div>`;
  await Promise.all([refresh(), loadMatchAssets()]);
  const games = buildMatches();
  const admin = !!store.get("adminToken");
  $("#gameList").innerHTML = games.map((g) => {
    const blueWin = g.winner === 100;
    const s = g.summary || {};
    const team = (t) => g.parts.filter((p) => p.team === t);
    const roster = (t) => `<div class="mini-team">${team(t).map((p) => `<span class="${p.badge ? "hl" : ""}">${champImg(p.champion_id, "xs")}<span class="nm">${esc(p.name)}</span></span>`).join("")}</div>`;
    const k100 = s[100]?.kills ?? team(100).reduce((a, p) => a + p.kills, 0), k200 = s[200]?.kills ?? team(200).reduce((a, p) => a + p.kills, 0);
    return `<div class="match ${blueWin ? "bw" : "rw"} ${g.excluded || g.pending ? "excluded" : ""}" data-game="${g.game_id}">
      <div class="match-head" role="button" tabindex="0" aria-expanded="false">
        <span class="stripe"></span>
        <div class="m-meta"><b style="color:${blueWin ? COL.blue : COL.red}">${blueWin ? "블루 승리" : "레드 승리"}</b>
          <span>${(g.created_at || "").slice(5, 16).replace("T", " ").replace("-", ".")}</span><span>${Math.floor(g.duration / 60)}분 ${g.duration % 60}초</span></div>
        <div class="m-score"><div><b style="color:${COL.blue}">${k100}</b><span class="muted"> : </span><b style="color:${COL.red}">${k200}</b></div>
          ${s[100] ? `<span class="muted">골드 ${kfmt(s[100].gold)} : ${kfmt(s[200].gold)}</span>` : ""}</div>
        ${starCard(g.mvp, "MVP")}${starCard(g.ace, "ACE")}
        <div class="m-teams">${roster(100)}${roster(200)}</div>
        <div class="m-flags">${g.pending ? `<span class="flag warn">확인 대기</span>${admin ? `<button class="primary sm" data-approve="${g.game_id}" data-val="1">반영</button><button class="ghost sm" data-approve="${g.game_id}" data-val="0">제외</button>` : ""}` : ""}${g.lane_confident ? "" : '<span class="flag warn">라인 확인</span>'}${g.excluded ? '<span class="flag warn">집계 제외</span>' : ""}
          ${admin && !g.pending ? `<button class="ghost sm" data-exclude="${g.game_id}" data-val="${g.excluded ? 0 : 1}">${g.excluded ? "집계 포함" : "집계 제외"}</button>` : ""}<span class="chev">⌄</span></div>
      </div>
      <div class="match-body">
        ${teamBlock(g, g.winner === 200 ? 200 : 100, admin)}${teamBlock(g, g.winner === 200 ? 100 : 200, admin)}
        <div class="gold panel" style="margin-top:12px"></div>
      </div>
    </div>`;
  }).join("") || `<p class="hint">아직 올라온 내전이 없어.</p>`;
  const toggle = (el) => {
    el.classList.toggle("open");
    $(".match-head", el).setAttribute("aria-expanded", el.classList.contains("open"));
    const gold = $(".gold", el);
    if (el.classList.contains("open") && !gold.dataset.loaded) { gold.dataset.loaded = 1; goldChart(gold, el.dataset.game); }
  };
  $$(".match").forEach((el) => {
    const h = $(".match-head", el);
    h.addEventListener("click", (e) => { if (!e.target.closest("button, select, a")) toggle(el); });
    h.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target === h) { e.preventDefault(); toggle(el); } });
  });
  if (openId) { const el = $(`.match[data-game="${openId}"]`); if (el) { toggle(el); setTimeout(() => el.scrollIntoView({ block: "start" }), 50); } }
  $$("[data-exclude]").forEach((b) => b.addEventListener("click", async () => {
    await api("/api/admin/exclude", { method: "POST", body: JSON.stringify({ game_id: +b.dataset.exclude, excluded: b.dataset.val === "1" }) });
    await refresh(true); renderGames();
  }));
  $$("[data-approve]").forEach((b) => b.addEventListener("click", async () => {
    await api("/api/admin/approve", { method: "POST", body: JSON.stringify({ game_id: +b.dataset.approve, approve: b.dataset.val === "1" }) });
    toast(b.dataset.val === "1" ? "반영했어" : "제외했어"); await refresh(true); renderGames();
  }));
  $$(".lane-sel").forEach((s) => s.addEventListener("change", async () => {
    await api("/api/admin/lane", { method: "POST", body: JSON.stringify({ game_id: +s.dataset.game, puuid: s.dataset.puuid, lane: s.value }) });
    toast("라인을 고쳤어"); await refresh(true); renderGames(s.dataset.game);
  }));
}


function renderSettings() {
  // the token is never rendered back into the page: logged in → just a status + logout
  const on = isAdminUI();
  view.innerHTML = `<h2>설정</h2>
    <div class="panel" style="margin-top:12px">
      <h3 style="margin-bottom:8px">관리자</h3>
      ${on ? `<div class="toolbar" style="margin:0"><span class="admin-badge" style="margin:0">관리자 모드 켜짐</span><button id="logout" class="ghost">로그아웃</button></div>
        <h3 style="margin:18px 0 8px">숨긴 선수</h3><div id="hiddenList"><p class="muted" style="margin:0">불러오는 중...</p></div>`
        : `<div class="toolbar" style="margin:0"><input id="adminToken" type="password" placeholder="관리자 토큰" autocomplete="off"><button id="saveToken" class="primary">관리자 로그인</button><span id="tokMsg" class="muted"></span></div>`}
    </div>
    <div class="panel" style="margin-top:16px">
      <h3 style="margin-bottom:8px">점수 계산 방식</h3>
      <p class="hint" style="margin:0">시작 점수 = 솔랭 티어 환산(주 라인 0 / 부 라인 −100 / 그 외 −250) → 내전 결과로 라인별 Elo 갱신(이긴 판은 퍼포먼스가 높을수록, 진 판은 낮을수록 크게 반영: 0.6~1.4배).
      퍼포먼스 = 같은 라인 그룹 기록과 비교한 점수(50이 평균). 등급 = 최고 라인 점수 기준 S 1900↑ · A 1650↑ · B 1450↑ · C 1200↑ · D.</p>
    </div>`;
  if (on) {
    $("#logout").onclick = () => { store.set("adminToken", ""); adminBadge(); toast("로그아웃했어"); renderSettings(); };
    const drawHidden = async () => {
      if (!RAW) await refresh();
      const alts = Engine.mainMap(RAW);
      const hid = RAW.players.filter((x) => x.hidden && !alts[x.puuid]);
      $("#hiddenList").innerHTML = hid.length ? hid.map((x) => `<div class="hid-row"><a href="#/p/${encodeURIComponent(x.puuid)}"><b>${esc(x.nickname || x.game_name)}</b> <span class="tagline">#${esc(x.tag_line)}</span></a>
          ${x.pending_only ? `<span class="muted" style="font-size:12px">확인 대기 판에서만 나온 사람</span>` : ""}<button class="ghost sm" data-unhide="${esc(x.puuid)}">다시 보이기</button></div>`).join("")
        : `<p class="muted" style="margin:0">숨긴 선수가 없어.</p>`;
      $$("[data-unhide]").forEach((b) => b.addEventListener("click", async () => {
        await api("/api/admin/player", { method: "POST", body: JSON.stringify({ puuid: b.dataset.unhide, hidden: false }) });
        toast("다시 보이게 했어"); await refresh(true); drawHidden();
      }));
    };
    drawHidden();
    return;
  }
  const login = async () => {
    const tok = $("#adminToken").value.trim(), m = $("#tokMsg");
    if (!tok) return;
    store.set("adminToken", tok);
    try { await api("/api/admin/check"); adminBadge(); toast("관리자로 로그인했어"); renderSettings(); }
    catch { store.set("adminToken", ""); m.className = "err"; m.textContent = "토큰이 맞지 않아"; }
  };
  $("#saveToken").onclick = login;
  $("#adminToken").addEventListener("keydown", (e) => { if (e.key === "Enter" && !isImeKey(e)) login(); });
}

// ================= toast & dialog =================
let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 2600);
}
function openDialog(html) {
  const d = $("#dialog"), box = $(".dialog-box", d);
  box.className = "dialog-box"; box.innerHTML = html; d.hidden = false;
  // focus the input or the safe action — never a destructive button
  const first = $("input", box) || $("button.primary", box) || $(".dlg-actions button", box); if (first) first.focus();
  d.onclick = (e) => { if (e.target === d) closeDialog(); };
  return box;
}
function closeDialog() { $("#dialog").hidden = true; }
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !isImeKey(e) && !$("#dialog").hidden) closeDialog(); });

// ================= schedule =================
const KST_FMT = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" });
const whenText = (iso) => KST_FMT.format(new Date(iso));
const dday = (iso) => {
  const kst = (d) => new Date(d.toLocaleString("en-US", { timeZone: "Asia/Seoul" })).setHours(0, 0, 0, 0);
  const n = Math.round((kst(new Date(iso)) - kst(new Date())) / 86400000);
  return n === 0 ? "오늘" : n === 1 ? "내일" : `D-${n}`;
};
const isManual = (pu) => pu.startsWith("manual:");
const playerOf = (pu) => BY_ID[pu] || { puuid: pu, game_name: "알 수 없는 선수", tag_line: "", grade: "D", lanes: {} };
const acctOf = (pu) => (RAW?.players || []).find((x) => x.puuid === pu) || playerOf(pu);
function rosterRow(pu, num, { cancel = null, flash = false } = {}) {
  const p = playerOf(pu), id = riotId(acctOf(pu));
  const tier = isManual(pu) ? memberTier(p) : soloText(p.solo);
  return `<div class="roster-row ${flash ? "flash" : ""}" data-puuid="${esc(pu)}">
    <span class="num">${num}</span>
    <span class="grade ${p.grade}" style="width:28px;height:28px">${p.grade}</span>
    <div class="who"><span class="nm">${pname(p)}</span> <span class="tagline">${p.nickname ? esc(id) : "#" + esc(acctOf(pu).tag_line)}</span>
      ${p.alts?.length
        ? `<button class="copy-id has-alts" data-acct-menu="${esc(pu)}" aria-haspopup="menu" title="본캐·부캐 중 골라서 복사" aria-label="${pname(p)} 계정 골라 복사">${COPY_IC}<span class="n">${1 + p.alts.length}</span></button>`
        : `<button class="copy-id" data-copy="${esc(id)}" title="${esc(id)} 복사 — 롤 클라이언트 초대창에 붙여넣기" aria-label="${esc(id)} 복사">${COPY_IC}</button>`}<div class="tier">${tier}</div></div>
    <div class="pills">${positionPills(p)}</div>
    ${cancel ? `<button class="ghost sm" data-cancel="${esc(pu)}" data-event="${cancel}" aria-label="${pname(p)} 신청 취소">취소</button>` : ""}
  </div>`;
}
let flashIds = new Set();
// ---- calendar state (Korea time) ----
const KST_OFF = 9 * 3600e3;
const kstOf = (ms) => { const d = new Date(ms + KST_OFF); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay() }; };
const dayKey = (y, m, d) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const keyOfIso = (iso) => { const k = kstOf(new Date(iso).getTime()); return dayKey(k.y, k.m, k.d); };
const todayKey = () => { const k = kstOf(Date.now()); return dayKey(k.y, k.m, k.d); };
const HM_FMT = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false });
const hm = (iso) => HM_FMT.format(new Date(iso));
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const dayTitle = (key) => { const [y, m, d] = key.split("-").map(Number); return `${m}월 ${d}일 (${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`; };
let cal = null;      // { y, m } month on screen
let selDay = null;   // 'YYYY-MM-DD'
let scheduleTimer;
let scheduleRender = 0;

function eventStatus(e, now) {
  if (e.canceled_at) return "canceled";
  if (Date.parse(e.starts_at) > now) return "scheduled";
  return Date.parse(e.ends_at) <= now ? "ended" : "in_progress";
}

const EVENT_LABEL = { in_progress: "진행 중", ended: "종료", canceled: "취소" };

function eventCard(e, me, admin) {
  const canceled = e.status === "canceled";
  const ongoing = e.status === "in_progress";
  const closed = canceled || e.status === "ended";
  const left = e.capacity - e.confirmed.length;
  const mine = [...e.confirmed, ...e.waitlist].map((x) => x.puuid).find((pu) => keyOf(e.id, pu));
  if (mine) me = mine;
  const mineC = !!mine && e.confirmed.some((x) => x.puuid === mine), mineW = !!mine && e.waitlist.some((x) => x.puuid === mine);
  const btn = closed ? ""
    : mineC ? `<button class="ev-btn ghost" data-cancel="${esc(me)}" data-event="${e.id}">신청 취소</button>`
    : mineW ? `<button class="ev-btn ghost" data-cancel="${esc(me)}" data-event="${e.id}">대기 취소</button>`
    : left > 0 ? `<button class="ev-btn primary" data-signup="${e.id}">참가 신청하기</button>`
    : `<button class="ev-btn" data-signup="${e.id}">대기 신청하기</button>`;
  const cancelFor = (pu) => (closed || !(admin || keyOf(e.id, pu)) ? null : e.id);
  const counts = LANES.map((l) => [l, e.confirmed.filter((x) => playerOf(x.puuid).main_pos === l).length]);
  const confirmedRows = Array.from({ length: e.capacity }, (_, i) => e.confirmed[i]
    ? rosterRow(e.confirmed[i].puuid, i + 1, { cancel: cancelFor(e.confirmed[i].puuid), flash: flashIds.has(e.confirmed[i].puuid) })
    : `<div class="roster-row empty"><span class="num">${i + 1}</span><span class="muted">빈 자리</span></div>`).join("");
  const seats = canceled ? `<div class="big">취소</div>${e.confirmed.length ? `<div class="lbl">${e.confirmed.length}명 신청했었어</div>` : ""}`
    : closed ? `<div class="big">종료</div><div class="lbl">${e.confirmed.length}명 참가</div>`
    : ongoing ? `<div class="big">진행 중</div><div class="lbl">${e.confirmed.length}/${e.capacity}명 · 대기 ${e.waitlist.length}명</div>`
    : left > 0 ? `<div class="lbl">남은 자리</div><div class="big">${left}<span class="of"> / ${e.capacity}</span></div>`
    : `<div class="big">마감</div><div class="lbl">대기 ${e.waitlist.length}명</div>`;
  const actions = [
    e.status === "scheduled" ? `<button class="ghost sm" data-cancel-event="${e.id}">내전 취소</button>` : "",
    admin && ongoing ? `<button class="danger sm" data-end-event="${e.id}">내전 종료</button>` : "",
    admin && canceled && Date.parse(e.starts_at) > Date.now() ? `<button class="ghost sm" data-restore="${e.id}">취소 되돌리기</button>` : "",
    admin ? `<button class="ghost sm" data-del-event="${e.id}">삭제</button>` : "",
  ].join("");
  return `<section class="panel ev-card ${closed ? "closed" : ""} ${e.status}" aria-label="${esc(e.title)} ${whenText(e.starts_at)}">
    <div class="ev-head">
      <div><div class="ev-kind">${esc(e.title)}${e.status === "scheduled" ? ` · ${dday(e.starts_at)}` : ""}${e.opened_by ? ` · 개설 ${esc(e.opened_by)}` : ""}</div><div class="ev-when">${whenText(e.starts_at)} 시작</div></div>
      <div class="seats">${seats}</div>
    </div>
    ${canceled ? `<div class="ev-canceled">취소됨 · ${esc(e.canceled_by || "")}${e.cancel_reason ? ` · ${esc(e.cancel_reason)}` : ""}</div>` : ""}
    ${ongoing ? `<p class="muted ev-deadline">${whenText(e.ends_at)} 자동 종료</p>` : ""}
    ${btn}
    ${!closed && (mineC || mineW) ? `<button class="linkish" data-signup="${e.id}">다른 사람 신청하기</button>` : ""}
    <div class="ev-sec"><h4>참가자 ${e.confirmed.length}/${e.capacity}${e.confirmed.length ? ` <button class="ghost sm copy-all" data-copy="${esc(e.confirmed.map((x) => riotId(acctOf(x.puuid))).join("\n"))}" data-copy-label="참가자 아이디 ${e.confirmed.length}개">${COPY_IC}아이디 전체 복사</button>` : ""}</h4>
      <span class="pos-sum" title="참가 확정자의 주 포지션 수">주 포지션 ${counts.map(([l, n]) => `<span class="${n ? "" : "zero"}">${laneIcon(l)}${n}</span>`).join("")}</span></div>
    <div class="roster">${confirmedRows}</div>
    ${e.confirmed.length === e.capacity ? `<div class="ev-teams" data-teams="${e.id}"></div>` : ""}
    ${closed && !e.waitlist.length ? "" : `<div class="ev-sec"><h4>대기 명단 ${e.waitlist.length}</h4></div>
    <div class="roster">${e.waitlist.length ? e.waitlist.map((x, i) => rosterRow(x.puuid, `<span class="wait-chip">대기 ${i + 1}</span>`, { cancel: cancelFor(x.puuid) })).join("") : `<p class="muted" style="margin:6px 0 0">아직 대기자가 없어.</p>`}</div>`}
    ${actions ? `<div class="ev-actions">${actions}</div>` : ""}
  </section>`;
}

function calendarHtml(byDay) {
  const { y, m } = cal;
  const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
  const start = Date.UTC(y, m, 1 - first);
  const today = todayKey();
  const cells = Array.from({ length: 42 }, (_, i) => {
    const dt = new Date(start + i * 86400000);
    const k = dayKey(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
    const evs = byDay[k] || [];
    const cls = [dt.getUTCMonth() !== m && "other", k === today && "today", k === selDay && "sel", k < today && "past", evs.length && "has", dt.getUTCDay() === 0 && "sun", dt.getUTCDay() === 6 && "sat"].filter(Boolean).join(" ");
    const label = `${dayTitle(k)}${evs.length ? `, 내전 ${evs.length}개` : ""}`;
    return `<button class="cal-cell ${cls}" data-day="${k}" aria-label="${label}" aria-pressed="${k === selDay}">
      <span class="cal-d">${dt.getUTCDate()}</span>
      ${evs.slice(0, 2).map((e) => `<span class="cal-ev ${e.status} ${e.status === "scheduled" && e.confirmed.length >= e.capacity ? "full" : ""}">${hm(e.starts_at)}<b>${EVENT_LABEL[e.status] || `${e.confirmed.length}/${e.capacity}`}</b></span>`).join("")}
      ${evs.length > 2 ? `<span class="cal-more">+${evs.length - 2}</span>` : ""}
    </button>`;
  }).join("");
  // trim a trailing week that is entirely next month
  return `<div class="cal-head">
      <button class="ghost sm" data-cal="-1" aria-label="이전 달">‹</button>
      <b>${y}년 ${m + 1}월</b>
      <button class="ghost sm" data-cal="1" aria-label="다음 달">›</button>
      <button class="ghost sm" data-cal="0" style="margin-left:auto">오늘</button>
    </div>
    <div class="cal-grid">${WD.map((w, i) => `<span class="cal-wd ${i === 0 ? "sun" : i === 6 ? "sat" : ""}">${w}</span>`).join("")}${cells}</div>`;
}

async function renderSchedule() {
  clearTimeout(scheduleTimer);
  const hash = location.hash;
  const render = ++scheduleRender;
  const upcomingP = api("/api/events");
  if (!cal) {
    const up = await upcomingP;
    if (render !== scheduleRender || location.hash !== hash) return;
    const first = up.find((e) => eventStatus(e, Date.now()) !== "ended");
    selDay = first ? keyOfIso(first.starts_at) : todayKey();
    const [y, m] = selDay.split("-").map(Number);
    cal = { y, m: m - 1 };
  }
  const from = new Date(Date.UTC(cal.y, cal.m, 1) - 6 * 86400000 - KST_OFF).toISOString();
  const to = new Date(Date.UTC(cal.y, cal.m + 1, 1) + 14 * 86400000 - KST_OFF).toISOString();
  const [monthEvs, upcoming] = await Promise.all([
    api(`/api/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`), upcomingP, refresh()]);
  if (render !== scheduleRender || location.hash !== hash) return;
  const now = Date.now();
  const withStatus = (e) => ({ ...e, status: eventStatus(e, now) });
  const active = upcoming.map(withStatus).filter((e) => e.status === "scheduled" || e.status === "in_progress");
  const admin = !!store.get("adminToken");
  const me = store.get("naejeonMe");
  const byDay = {};
  const month = monthEvs.map(withStatus);
  for (const e of month) (byDay[keyOfIso(e.starts_at)] ||= []).push(e);
  const dayEvs = byDay[selDay] || [];
  const pastDay = selDay < todayKey();
  view.innerHTML = `
    <h2 style="margin-bottom:12px">내전 일정</h2>
    ${active.length ? `<div class="up-strip" aria-label="진행 중이거나 예정된 내전">${active.slice(0, 8).map((e) => `<button class="up-chip ${e.status} ${keyOfIso(e.starts_at) === selDay ? "on" : ""}" data-goto="${keyOfIso(e.starts_at)}">
        <span>${dayTitle(keyOfIso(e.starts_at))} ${hm(e.starts_at)}</span><b>${EVENT_LABEL[e.status] || (e.confirmed.length >= e.capacity ? "마감" : `${e.confirmed.length}/${e.capacity}`)}</b></button>`).join("")}</div>` : ""}
    <div class="sched-wrap">
      <div class="panel cal">${calendarHtml(byDay)}</div>
      <div class="sched-day">
        <div class="day-head"><h3 class="day-title">${dayTitle(selDay)}</h3>
          ${pastDay ? "" : `<button class="primary" id="openEvent">이 날 내전 열기</button>`}</div>
        ${dayEvs.length ? dayEvs.map((e) => eventCard(e, me, admin)).join("")
          : `<div class="panel empty-day"><p class="muted" style="margin:0">${pastDay ? "이 날은 내전이 없었어." : "이 날은 아직 내전이 없어. ‘이 날 내전 열기’로 열 수 있어."}</p></div>`}
      </div>
    </div>`;
  flashIds = new Set();
  const byId = Object.fromEntries(month.map((e) => [String(e.id), e]));
  const go = (key) => { selDay = key; const [y, m] = key.split("-").map(Number); cal = { y, m: m - 1 }; renderSchedule(); };
  $$("[data-day]").forEach((b) => b.addEventListener("click", () => go(b.dataset.day)));
  $$("[data-goto]").forEach((b) => b.addEventListener("click", () => go(b.dataset.goto)));
  $$("[data-cal]").forEach((b) => b.addEventListener("click", () => {
    const dlt = +b.dataset.cal;
    if (!dlt) return go(todayKey());
    const d = new Date(Date.UTC(cal.y, cal.m + dlt, 1));
    cal = { y: d.getUTCFullYear(), m: d.getUTCMonth() };
    renderSchedule();
  }));
  $$("[data-signup]").forEach((b) => b.addEventListener("click", () => signupDialog(byId[b.dataset.signup])));
  $$("[data-cancel]").forEach((b) => b.addEventListener("click", () => cancelDialog(byId[b.dataset.event], b.dataset.cancel)));
  $$("[data-del-event]").forEach((b) => b.addEventListener("click", () => deleteEventDialog(byId[b.dataset.delEvent])));
  $$("[data-cancel-event]").forEach((b) => b.addEventListener("click", () => cancelEventDialog(byId[b.dataset.cancelEvent])));
  $$("[data-end-event]").forEach((b) => b.addEventListener("click", () => endEventDialog(byId[b.dataset.endEvent])));
  $$("[data-restore]").forEach((b) => b.addEventListener("click", async () => {
    try { await api(`/api/admin/events/${b.dataset.restore}/restore`, { method: "POST" }); toast("취소를 되돌렸어"); renderSchedule(); }
    catch (e) { toast(e.message); }
  }));
  const oe = $("#openEvent"); if (oe) oe.addEventListener("click", () => openEventDialog(selDay));
  $$("[data-teams]").forEach((el) => {
    const e = byId[el.dataset.teams];
    renderEventTeams(el, e, admin && (e.status === "scheduled" || e.status === "in_progress"));
  });
  const next = Math.min(...[...month, ...active].flatMap((e) => [
    Date.parse(e.starts_at), Date.parse(e.ends_at),
  ]).filter((time) => time > now));
  if (Number.isFinite(next)) {
    const redraw = () => {
      if (render !== scheduleRender || location.hash !== hash) return;
      if (!canRedraw()) { scheduleTimer = setTimeout(redraw, 1000); return; }
      renderSchedule().catch((e) => toast(e.message));
    };
    scheduleTimer = setTimeout(redraw, Math.min(Math.max(next - Date.now(), 0), 2147483647));
  }
}

// 10 confirmed → auto team options; admin can lock one so it stops moving when ratings change
// Once a 내전 has started, its auto teams use ratings from games before it, so the options
// people are playing from don't reshuffle as that night's results come in.
let snapCache = {};
function ratingsAt(iso) {
  const hit = snapCache[iso];
  if (hit && hit.raw === RAW) return hit.by;
  const t = Date.parse(iso);
  const { out } = Engine.compute({ ...RAW, games: RAW.games.filter((g) => Date.parse(g.created_at) < t) });
  const by = { ...out };
  for (const [alt, main] of Object.entries(Engine.mainMap(RAW))) if (out[main]) by[alt] = out[main];
  snapCache[iso] = { raw: RAW, by };
  return by;
}

function renderEventTeams(el, ev, admin, pick = 0) {
  const ids = ev.confirmed.map((x) => x.puuid);
  const started = ev.status !== "scheduled";
  const teamLink = `<a class="linkish" href="#/teams/${encodeURIComponent(ids.join(","))}">팀 짜기 탭에서 라인 고정해 보기</a>`;
  if (ev.teams) {
    el.innerHTML = `<div class="ev-sec"><h4>확정 팀</h4><span class="muted" style="font-size:12px">관리자가 확정했어 · 참가자가 바뀌면 풀려</span></div>
      <div class="ev-team-box">${matchupHtml(ev.teams, [ev.teams])}</div>
      ${admin ? `<div style="text-align:right;margin-top:8px"><button class="ghost sm" data-unlock>확정 풀기</button></div>` : ""}`;
    const u = $("[data-unlock]", el);
    if (u) u.onclick = async () => {
      try { await api(`/api/admin/events/${ev.id}/teams`, { method: "DELETE" }); toast("팀 확정을 풀었어"); renderSchedule(); }
      catch (e) { toast(e.message); }
    };
    return;
  }
  let opts;
  try { opts = Engine.buildTeams(started ? ratingsAt(ev.starts_at) : BY_ID, ids, {}); }
  catch (e) { el.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const o = opts[pick];
  el.innerHTML = `<div class="ev-sec"><h4>자동 팀 구성</h4>
      <div class="seg">${opts.map((_, i) => `<button data-opt="${i}" class="${i === pick ? "on" : ""}">${i + 1}안</button>`).join("")}</div></div>
    <p class="muted" style="font-size:12px;margin:0 0 10px">${started ? "시작 시점 점수 기준 · " : ""}비선호 배정을 먼저 줄이고 승률과 주·부 포지션을 맞춰 · 포지션 벌점 ${o.blue.penalty + o.red.penalty}</p>
    <div class="ev-team-box">${matchupHtml(o, opts)}</div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;gap:8px;flex-wrap:wrap">${teamLink}
      ${admin ? `<button class="primary sm" data-lock>${pick + 1}안으로 팀 확정</button>` : ""}</div>`;
  $$("[data-opt]", el).forEach((b) => b.addEventListener("click", () => renderEventTeams(el, ev, admin, +b.dataset.opt)));
  const lk = $("[data-lock]", el);
  if (lk) lk.onclick = async () => {
    lk.disabled = true; lk.textContent = "확정 중…";
    const slim = (side) => ({ avg_rating: side.avg_rating, members: side.members.map(({ puuid, lane, rating }) => ({ puuid, lane, rating })) });
    try {
      await api(`/api/admin/events/${ev.id}/teams`, { method: "POST", body: JSON.stringify({ win_prob_blue: o.win_prob_blue, blue: slim(o.blue), red: slim(o.red) }) });
      toast(`${pick + 1}안으로 팀을 확정했어`); renderSchedule();
    } catch (e) { toast(e.message); lk.disabled = false; lk.textContent = `${pick + 1}안으로 팀 확정`; }
  };
}

function signupDialog(ev) {
  const taken = new Set([...ev.confirmed, ...ev.waitlist].map((x) => x.puuid));
  const full = ev.confirmed.length >= ev.capacity;
  const box = openDialog(`<h3 class="dlg-title">${full ? "대기 신청" : "참가 신청"}</h3>
    <p class="hint" style="margin:2px 0 12px">${whenText(ev.starts_at)} · ${full ? `지금 신청하면 대기 ${ev.waitlist.length + 1}번이야` : `남은 자리 ${ev.capacity - ev.confirmed.length}석`}</p>
    <input id="sq" placeholder="내 소환사명 검색" autocomplete="off" style="width:100%">
    <p class="hint" style="font-size:12px;margin:6px 0 0">목록에 없으면 <b>닉네임#태그</b>로 적어줘. 새 멤버로 추가돼.</p>
    <div id="sres" class="sres"></div><p id="serr" class="err"></p>
    <div class="dlg-actions"><button id="sclose" class="ghost">닫기</button></div>`);
  const draw = () => {
    const raw = $("#sq", box).value.trim(), q = raw.toLowerCase();
    const list = PLAYERS.filter((p) => !taken.has(p.puuid) && (!q || (p.nickname || "").toLowerCase().includes(q) || `${p.game_name}#${p.tag_line}`.toLowerCase().includes(q))).slice(0, 8);
    const exact = q.includes("#") && PLAYERS.some((p) => `${p.game_name}#${p.tag_line}`.toLowerCase() === q);
    $("#sres", box).innerHTML = list.map((p) => `<button class="res-row" data-pick="${esc(p.puuid)}">${rosterRow(p.puuid, "")}</button>`).join("")
      + (q.includes("#") && !exact ? `<button class="res-row new" data-new="${esc(raw)}"><b>‘${esc(raw)}’</b> ${isAdminUI() ? "새 멤버로 신청하기" : "로 신청하기"}</button>` : "")
      + (!list.length && !q.includes("#") ? `<p class="muted" style="margin:10px 2px">검색 결과가 없어.</p>` : "");
    $$("[data-pick], [data-new]", box).forEach((b) => b.addEventListener("click", () => submit(b)));
  };
  const submit = async (b) => {
    $$(".res-row", box).forEach((x) => (x.disabled = true));
    const old = b.innerHTML; b.innerHTML = `<span class="muted" style="padding:6px">신청 중…</span>`;
    try {
      const res = await api(`/api/events/${ev.id}/signup`, { method: "POST", body: JSON.stringify(b.dataset.pick ? { puuid: b.dataset.pick } : { riot_id: b.dataset.new }) });
      store.set("naejeonMe", res.puuid);
      setKey(ev.id, res.puuid, res.cancel_key);
      if (res.added || !BY_ID[res.puuid]) await refresh(true);
      closeDialog();
      toast(res.status === "confirmed" ? "참가 신청했어" : `대기 ${res.number}번으로 신청했어`);
      flashIds = new Set([res.puuid]);
      renderSchedule();
    } catch (e) {
      $("#serr", box).textContent = e.message;
      b.innerHTML = old; $$(".res-row", box).forEach((x) => (x.disabled = false));
    }
  };
  $("#sq", box).addEventListener("input", draw);
  $("#sclose", box).onclick = closeDialog;
  draw();
}

function cancelDialog(ev, pu) {
  const p = playerOf(pu);
  const idx = ev.confirmed.findIndex((x) => x.puuid === pu);
  const next = idx >= 0 && ev.waitlist[0] ? playerOf(ev.waitlist[0].puuid) : null;
  const box = openDialog(`<h3 class="dlg-title">${pname(p)} 신청을 취소할까?</h3>
    <p class="hint" style="margin:6px 0 0">${idx >= 0 ? `참가 확정 ${idx + 1}번 자리가 빠져.` : "대기 명단에서 빠지고 뒷사람이 한 칸씩 앞으로 와."}
    ${next ? `<br>대기 1번 <b style="color:var(--text)">${pname(next)}</b>이(가) 대신 참가하게 돼.` : ""}</p>
    <p id="cerr" class="err"></p>
    <div class="dlg-actions"><button id="ckeep" class="ghost">그만두기</button><button id="cgo" class="danger">신청 취소하기</button></div>`);
  $("#ckeep", box).onclick = closeDialog;
  $("#cgo", box).onclick = async () => {
    const b = $("#cgo", box); b.disabled = true; b.textContent = "취소 중…";
    try {
      const res = await api(`/api/events/${ev.id}/signup/${encodeURIComponent(pu)}`, { method: "DELETE", headers: { "X-Cancel-Key": keyOf(ev.id, pu) || "" } });
      if (store.get("naejeonMe") === pu) store.set("naejeonMe", "");
      setKey(ev.id, pu, null);
      closeDialog();
      toast(res.promoted ? `취소했어. ${pname(playerOf(res.promoted))}이(가) 참가로 올라갔어` : "신청을 취소했어");
      flashIds = new Set(res.promoted ? [res.promoted] : []);
      renderSchedule();
    } catch (e) { $("#cerr", box).textContent = e.message; b.disabled = false; b.textContent = "신청 취소하기"; }
  };
}

function openEventDialog(day) {
  const names = [...new Set(PLAYERS.map((p) => p.nickname || p.game_name))];
  const box = openDialog(`<h3 class="dlg-title">${dayTitle(day)} 내전 열기</h3>
    <p class="hint" style="margin:2px 0 12px">한국 시간 기준이야. 정원 10명, 넘치면 대기 명단으로 받아.</p>
    <label class="fld">롤 클라이언트에서 내전을 시작할 시간<input id="ot" type="time" value="23:00" step="600"></label>
    <label class="fld">이름 (선택)<input id="on" placeholder="내전" maxlength="40"></label>
    <label class="fld">여는 사람<input id="ob" list="ob-list" placeholder="내 이름" maxlength="20" value="${esc(store.get("naejeonOpener"))}"></label>
    <datalist id="ob-list">${names.map((n) => `<option value="${esc(n)}">`).join("")}</datalist>
    <p id="oerr" class="err"></p>
    <div class="dlg-actions"><button id="oclose" class="ghost">닫기</button><button id="ogo" class="primary">내전 열기</button></div>`);
  $("#oclose", box).onclick = closeDialog;
  $("#ogo", box).onclick = async () => {
    const b = $("#ogo", box), opener = $("#ob", box).value.trim();
    if (!opener) { $("#oerr", box).textContent = "여는 사람 이름을 적어줘"; return; }
    b.disabled = true; b.textContent = "여는 중…";
    try {
      await api("/api/events", { method: "POST", body: JSON.stringify({ starts_at: `${day}T${$("#ot", box).value}`, title: $("#on", box).value, opened_by: opener }) });
      store.set("naejeonOpener", opener);
      closeDialog(); toast("내전을 열었어"); renderSchedule();
    } catch (e) { $("#oerr", box).textContent = e.message; b.disabled = false; b.textContent = "내전 열기"; }
  };
}

function cancelEventDialog(ev) {
  const n = ev.confirmed.length + ev.waitlist.length;
  const me = BY_ID[store.get("naejeonMe")];
  const box = openDialog(`<h3 class="dlg-title">${esc(ev.title)}을(를) 취소할까?</h3>
    <p class="hint" style="margin:2px 0 12px">${whenText(ev.starts_at)}${n ? ` · 신청한 ${n}명의 신청은 더 이상 유효하지 않아.` : ""}</p>
    <label class="fld">취소하는 사람<input id="cb" maxlength="20" placeholder="내 이름" value="${esc(store.get("naejeonOpener") || (me ? me.nickname || me.game_name : ""))}"></label>
    <label class="fld">사유 (선택)<input id="cr" maxlength="60" placeholder="예: 인원 부족"></label>
    <p id="ceerr" class="err"></p>
    <div class="dlg-actions"><button id="cekeep" class="ghost">그만두기</button><button id="cego" class="danger">내전 취소하기</button></div>`);
  $("#cekeep", box).onclick = closeDialog;
  $("#cego", box).onclick = async () => {
    const by = $("#cb", box).value.trim();
    if (!by) { $("#ceerr", box).textContent = "취소하는 사람 이름을 적어줘"; return; }
    const b = $("#cego", box); b.disabled = true; b.textContent = "취소 중…";
    try {
      await api(`/api/events/${ev.id}/cancel`, { method: "POST", body: JSON.stringify({ by, reason: $("#cr", box).value }) });
      store.set("naejeonOpener", by);
      closeDialog(); toast("내전을 취소했어"); renderSchedule();
    } catch (e) { $("#ceerr", box).textContent = e.message; b.disabled = false; b.textContent = "내전 취소하기"; }
  };
}

function endEventDialog(ev) {
  const box = openDialog(`<h3 class="dlg-title">${esc(ev.title)}을(를) 종료할까?</h3>
    <p class="hint" style="margin:6px 0 0">종료하면 참가 신청과 신청 취소가 마감돼.</p>
    <p id="enderr" class="err"></p>
    <div class="dlg-actions"><button id="endkeep" class="ghost">그만두기</button><button id="endgo" class="danger">내전 종료하기</button></div>`);
  $("#endkeep", box).onclick = closeDialog;
  $("#endgo", box).onclick = async () => {
    const button = $("#endgo", box);
    button.disabled = true;
    try {
      await api(`/api/admin/events/${ev.id}/end`, { method: "POST" });
      closeDialog(); toast("내전을 종료했어"); renderSchedule();
    } catch (e) { $("#enderr", box).textContent = e.message; button.disabled = false; }
  };
}

function deleteEventDialog(ev) {
  const n = ev.confirmed.length + ev.waitlist.length;
  const box = openDialog(`<h3 class="dlg-title">${esc(ev.title)}을(를) 삭제할까?</h3>
    <p class="hint" style="margin:6px 0 0">${whenText(ev.starts_at)}${n ? ` · 신청한 ${n}명의 신청도 같이 지워져.` : ""}</p>
    <p id="derr" class="err"></p>
    <div class="dlg-actions"><button id="dkeep" class="ghost">그만두기</button><button id="dgo" class="danger">내전 삭제하기</button></div>`);
  $("#dkeep", box).onclick = closeDialog;
  $("#dgo", box).onclick = async () => {
    try { await api(`/api/admin/events/${ev.id}`, { method: "DELETE" }); closeDialog(); toast("내전을 삭제했어"); renderSchedule(); }
    catch (e) { $("#derr", box).textContent = e.message; }
  };
}

// ================= router =================
async function route() {
  clearTimeout(scheduleTimer);
  hideTip();
  const [, page = "players", rawArg] = (location.hash || "#/players").split("/");
  const arg = rawArg ? decodeURIComponent(rawArg) : rawArg;
  $$("nav a").forEach((a) => a.classList.toggle("on", a.dataset.nav === (page === "p" ? "players" : page === "draft" ? "teams" : page)));
  try {
    if (page === "p" && arg) await renderPlayer(arg);
    else if (page === "teams") renderTeams(arg);
    else if (page === "draft") renderDraftResult(arg);
    else if (page === "games") await renderGames(arg);
    else if (page === "schedule") await renderSchedule();
    else if (page === "settings") renderSettings();
    else renderPlayers();
  } catch (e) { view.innerHTML = `<p class="down">${esc(e.message)}</p>`; }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);

let loadedAt = 0;
const DATA_KEY = "dataCache";
function useData(data, at) {
  RAW = data; loadedAt = at;
  const { out, rows } = Engine.compute(RAW);
  BY_ID = { ...out };
  for (const [alt, main] of Object.entries(Engine.mainMap(RAW))) if (out[main]) BY_ID[alt] = out[main];
  ROWS = rows;
  PLAYERS = Object.values(out).filter((p) => !p.hidden).sort((a, b) => b.best_rating - a.best_rating);
}
async function refresh(force = false) {
  if (RAW && !force && !dirty) return;
  if (!RAW && !force && !dirty) { // first paint from this browser's saved copy
    try {
      const c = JSON.parse(localStorage.getItem(DATA_KEY) || "null");
      if (c && c.data) { useData(c.data, c.at); return; }
    } catch {}
  }
  const data = await api("/api/data");
  dirty = false;
  useData(data, Date.now());
  try { localStorage.setItem(DATA_KEY, JSON.stringify({ at: loadedAt, data })); } catch {}
}

// Every visit: the saved copy is already on screen, so fetch the latest behind it and redraw only if it differs.
let touched = false; // clicked or typed since this page was drawn
const markTouched = () => { touched = true; };
document.addEventListener("click", markTouched, true);
document.addEventListener("input", markTouched, true);
window.addEventListener("hashchange", () => { touched = false; });
function canRedraw() { // never wipe something the visitor is in the middle of; the next page they open uses the new data anyway
  if (!$("#dialog").hidden || $(".match.open") || view.querySelector("input:focus, select:focus")) return false;
  return !touched || !/^#\/(teams|draft|settings)/.test(location.hash);
}
async function sync(returning = false) {
  const at = loadedAt, before = JSON.stringify(RAW);
  let data;
  try { data = await api("/api/data"); } catch { return; } // offline: keep the saved copy
  if (dirty || loadedAt !== at) return; // a write or newer load happened meanwhile
  useData(data, Date.now());
  try { localStorage.setItem(DATA_KEY, JSON.stringify({ at: loadedAt, data })); } catch {}
  if (returning) evCache.clear();
  const stale = JSON.stringify(data) !== before || (returning && location.hash.startsWith("#/schedule"));
  if (!stale || !canRedraw()) return;
  const y = window.scrollY, hash = location.hash;
  await route();
  if (location.hash === hash) window.scrollTo(0, y);
}
document.addEventListener("visibilitychange", () => { // coming back to a tab left open counts as a visit
  if (!document.hidden && RAW && Date.now() - loadedAt > 60000) sync(true);
});

function adminBadge() {
  let b = $("#adminBadge");
  if (!b) { b = document.createElement("span"); b.id = "adminBadge"; b.className = "admin-badge"; b.textContent = "관리자"; $(".brand").after(b); }
  b.hidden = !isAdminUI();
}

(async () => {
  const opened = Date.now();
  adminBadge();
  await Promise.all([loadChamps(), resolveApi()]);
  try { await refresh(); } catch (e) { view.innerHTML = `<p class="down">${esc(e.message)}</p>`; return; }
  route();
  if (loadedAt < opened) sync(); // painted from the saved copy
})();
