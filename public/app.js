(() => {
  "use strict";

  // ============================================================
  // 기본 도우미
  // ============================================================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const pad2 = (n) => String(n).padStart(2, "0");
  const won = (n) => (n === null || n === undefined || n === "" ? "-" : `${Number(n).toLocaleString("ko-KR")}원`);
  const fmtQty = (q) => {
    if (q === null || q === undefined || q === "") return "";
    const n = Math.round(Number(q) * 100) / 100;
    if (!isFinite(n)) return "";
    return Number.isInteger(n) ? String(n) : String(n).replace(/0+$/, "").replace(/\.$/, "");
  };

  function fmtDate(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function parseDate(s) { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); }
  function addDaysStr(s, n) { const d = parseDate(s); d.setDate(d.getDate() + n); return fmtDate(d); }
  function mondayOfStr(s) { const d = parseDate(s); const dow = (d.getDay() + 6) % 7; d.setDate(d.getDate() - dow); return fmtDate(d); }
  const todayStr = () => fmtDate(new Date());
  function shortDate(s) { const d = parseDate(s); return `${d.getMonth() + 1}/${d.getDate()}`; }
  function dayLabel(s) { const d = parseDate(s); return `${d.getMonth() + 1}월 ${d.getDate()}일`; }
  function weekLabel(weekStart) { return `${dayLabel(weekStart)}(월) ~ ${dayLabel(addDaysStr(weekStart, 6))}(일)`; }
  function fmtDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
  }
  function fmtDateTimeMin(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  const kakaoUrl = (q) => `https://map.kakao.com/?q=${encodeURIComponent(q)}`;
  const naverUrl = (q) => `https://map.naver.com/p/search/${encodeURIComponent(q)}`;
  const regionQuery = (region, what) => `${region || ""} ${what || ""}`.trim();
  function storeQuery(s) {
    const region = state.data?.room?.region || "";
    return `${s.name} ${s.address || region}`.replace(/\s+/g, " ").trim();
  }

  const SLOT_DEFS = [
    { key: "breakfast", label: "아침", icon: "🌅" },
    { key: "lunch", label: "점심", icon: "☀️" },
    { key: "dinner", label: "저녁", icon: "🌙" },
  ];
  const SLOT_LABEL = { breakfast: "아침", lunch: "점심", dinner: "저녁" };
  const DAYS = ["월", "화", "수", "목", "금", "토", "일"];
  const UNIT_PRICE_DEFAULTS = { g: "100g당", ml: "100ml당", ea: "1개당" };
  const DEFAULT_RECIPE_CATEGORIES = ["한식", "중식", "일식", "양식", "분식·간식", "캠핑·야외", "기타"];
  const RECIPE_CATEGORY_ICON = { "캠핑·야외": "🏕️" };

  class UserError extends Error {}
  class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }

  // 레시피 음식 분류 도우미 (허용 목록은 서버 /api/state 의 recipeCategories 와 같다)
  function recipeCategories() {
    const list = state.data && state.data.recipeCategories;
    return Array.isArray(list) && list.length ? list : DEFAULT_RECIPE_CATEGORIES;
  }
  function recipeCategoryOf(r) {
    const c = r && r.category;
    return recipeCategories().includes(c) ? c : "한식";
  }
  function recipeCategoryLabel(c) {
    return RECIPE_CATEGORY_ICON[c] ? `${RECIPE_CATEGORY_ICON[c]} ${c}` : c;
  }
  function recipeCategoryBadgeHtml(category) {
    const c = recipeCategories().includes(category) ? category : "한식";
    return `<span class="badge badge-category${c === "캠핑·야외" ? " camp" : ""}">${esc(recipeCategoryLabel(c))}</span>`;
  }
  function categoryChipsHtml(selected, target) {
    const cats = ["전체", ...recipeCategories()];
    const active = cats.includes(selected) ? selected : "전체";
    return `<div class="category-chips" role="group" aria-label="음식 분류 필터">${cats.map((c) =>
      `<button type="button" class="category-chip${active === c ? " active" : ""}" data-action="recipe-category" data-target="${target}" data-category="${esc(c)}" aria-pressed="${active === c}">${esc(c === "전체" ? "전체" : recipeCategoryLabel(c))}</button>`).join("")}</div>`;
  }

  const state = {
    view: "auth",        // auth | app
    tab: "plan",         // plan | recipes | shopping | family
    weekStart: null,
    data: null,
    quickSlot: "dinner",
    recipeQuery: "",
    recipeCategory: "전체", // 우리 집 레시피 분류 필터
    recipesView: "mine", // mine | plaza
    plazaQuery: "",
    plazaCategory: "전체", // 모두의 레시피 분류 필터
    plazaSort: "latest", // latest | comments
    plaza: null,          // null = 아직 안 불러옴
    plazaTotal: 0,
    plazaStale: true,
    plazaLoading: false,
    plazaSeq: 0,
    plazaError: "",
    sharedDetailId: null,
    shopView: "list",    // list | store
    nearby: null,
    previewCode: null,
    recipePhoto: null,   // 레시피 시트에서 새로 고른 완성 사진
    recipePhotoAction: "none", // keep(기존 유지) | replace(새 사진) | remove(사진 빼기) | none
    recipePhotoHadExisting: false,
    commentPhoto: null,  // 댓글 폼에서 편집 중인 사진
    photoBusy: null,     // 사진 압축 중이면 그 Promise (저장 전에 기다림)
  };

  // ============================================================
  // API / 토스트
  // ============================================================
  async function api(method, path, body) {
    const opts = { method, credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    let res;
    try { res = await fetch(`/api${path}`, opts); }
    catch { throw new ApiError("네트워크에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.", 0); }
    let data = null;
    try { data = await res.json(); } catch { /* JSON 아님 */ }
    if (!res.ok) {
      if (res.status === 401 && state.view === "app") showAuth();
      throw new ApiError((data && data.error) || `요청을 처리하지 못했어요. (${res.status})`, res.status);
    }
    return data;
  }

  let toastTimer = null;
  function toast(msg, kind = "ok") {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = "toast"; }, 3400);
  }

  async function attempt(fn, okMsg) {
    try {
      const res = await fn();
      if (okMsg) toast(okMsg);
      return res;
    } catch (e) {
      if (e instanceof UserError || e instanceof ApiError) toast(e.message, "err");
      else { console.error(e); toast("문제가 생겼어요. 잠시 후 다시 시도해 주세요.", "err"); }
      return null;
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* 아래 대체 방법 */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.className = "clipboard-helper";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch { return false; }
  }

  const ALLERGY_NOTE = "알레르기 주의 표시는 보조용이에요. 심각한 알레르기가 있으면 재료와 조리 과정을 직접 확인해 주세요.";
  const PIN_RE = /^[0-9]{4}$/;
  function readPin(selector, label) {
    const el = $(selector);
    const pin = el ? el.value.trim() : "";
    if (!PIN_RE.test(pin)) throw new UserError(`${label}은(는) 숫자 4자리로 입력해 주세요.`);
    return pin;
  }
  function isOwner() {
    const d = state.data;
    if (!d) return false;
    if (d.me && d.me.role === "owner") return true;
    const me = (d.members || []).find((m) => m.isMe);
    return !!(me && me.role === "owner");
  }
  function inviteUrl(code) { return `${location.origin}/?code=${code}`; }

  // 사진 지연 로딩: 상태 응답에는 hasPhoto만 오고, 원본은 사진 전용 주소에서 따로 받는다.
  const photoCache = new Map(); // 주소 -> Promise<string|null>
  const PHOTO_PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 90'%3E%3Crect width='120' height='90' fill='%23f6f4ec'/%3E%3Ctext x='60' y='52' font-size='28' text-anchor='middle'%3E%F0%9F%8D%B1%3C/text%3E%3C/svg%3E";
  function lazyPhotoHtml(hasPhoto, path, className, alt) {
    if (!hasPhoto || !path) return "";
    return `<img class="${className} lazy-photo" src="${PHOTO_PLACEHOLDER}" data-photo-path="${esc(path)}" alt="${esc(alt)}" loading="lazy">`;
  }
  function fetchPhoto(path) {
    if (!photoCache.has(path)) {
      photoCache.set(path, api("GET", path)
        .then((res) => (res && res.photoData) || null)
        .catch(() => null));
    }
    return photoCache.get(path);
  }
  function hydrateLazyPhotos(rootEl) {
    $$("img[data-photo-path]", rootEl || document).forEach((img) => {
      const path = img.dataset.photoPath;
      if (!path || img.dataset.photoLoaded === "1") return;
      img.dataset.photoLoaded = "1";
      fetchPhoto(path).then((dataUrl) => {
        if (!document.body.contains(img)) return;
        if (dataUrl) { img.src = dataUrl; img.classList.remove("lazy-photo"); }
        else img.classList.add("hidden");
      });
    });
  }

  // ============================================================
  // 사진 자동 압축 (사진 전용 · 브라우저 Canvas 압축 · D1 무료 저장)
  // ============================================================
  const PHOTO_MAX_SIDE = 900;          // 긴 변 최대 900px
  const PHOTO_FIRST_TARGET = 180000;   // 1차 압축 후 목표 문자열 길이(약 135KB)
  const PHOTO_HARD_LIMIT = 214000;     // 서버 상한 220,000자보다 여유를 둔 절대 상한
  const PHOTO_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.addEventListener("load", () => { URL.revokeObjectURL(url); resolve(img); });
      img.addEventListener("error", () => {
        URL.revokeObjectURL(url);
        reject(new UserError("사진을 불러오지 못했어요. 다른 사진으로 시도해 주세요."));
      });
      img.src = url;
    });
  }

  function pickPhotoMime() {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    try {
      return canvas.toDataURL("image/webp", 0.75).startsWith("data:image/webp") ? "image/webp" : "image/jpeg";
    } catch { return "image/jpeg"; }
  }

  function canvasPhotoDataUrl(img, maxSide, quality, mime) {
    const w0 = img.naturalWidth || img.width;
    const h0 = img.naturalHeight || img.height;
    const scale = Math.min(1, maxSide / Math.max(w0, h0, 1));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL(mime, quality);
  }

  async function compressPhotoFile(file) {
    if (!file) throw new UserError("사진을 선택해 주세요.");
    const type = String(file.type || "").toLowerCase();
    if (type.startsWith("video/")) throw new UserError("동영상은 올릴 수 없어요. 사진만 올려 주세요.");
    if (!type.startsWith("image/")) throw new UserError("사진 파일만 올릴 수 있어요.");
    if (!PHOTO_TYPES.has(type)) throw new UserError("JPG·PNG·WebP 사진만 올릴 수 있어요.");
    const img = await loadImageFile(file);
    const mime = pickPhotoMime();
    let maxSide = PHOTO_MAX_SIDE;
    let quality = 0.75; // 0.72~0.78
    let data = canvasPhotoDataUrl(img, maxSide, quality, mime);
    let tries = 0;
    while (data.length > PHOTO_FIRST_TARGET && tries < 6) {
      tries++;
      quality = Math.max(0.5, quality - 0.08);
      maxSide = Math.round(maxSide * 0.82);
      data = canvasPhotoDataUrl(img, maxSide, quality, mime);
      if (maxSide < 140) break;
    }
    if (data.length > PHOTO_HARD_LIMIT) {
      // 마지막 수단: 아주 작은 썸네일로 다시 압축
      data = canvasPhotoDataUrl(img, 320, 0.5, mime);
    }
    if (data.length > PHOTO_HARD_LIMIT) {
      throw new UserError("사진 용량이 너무 큽니다. 더 작은 사진을 선택해 주세요.");
    }
    return data;
  }

  const photoKb = (dataUrl) => Math.max(1, Math.round((dataUrl.length * 3) / 4 / 1024));
  function photoPreviewInner(dataUrl, alt) {
    return `<img class="photo-preview-img" src="${esc(dataUrl)}" alt="${esc(alt)}">
      <span class="photo-size">자동 압축 완료 · 약 ${photoKb(dataUrl)}KB</span>`;
  }
  function setRecipePhoto(dataUrl) {
    state.recipePhoto = dataUrl || null;
    if (dataUrl) state.recipePhotoAction = "replace";
    const box = $("#rf-photo-preview");
    const clearBtn = $("#rf-photo-clear");
    if (box) {
      box.classList.toggle("hidden", !dataUrl);
      box.innerHTML = dataUrl ? photoPreviewInner(dataUrl, "완성 사진 미리보기") : "";
    }
    if (clearBtn) clearBtn.classList.toggle("hidden", !dataUrl);
  }
  function setCommentPhoto(dataUrl) {
    state.commentPhoto = dataUrl || null;
    const box = $("#comment-photo-preview");
    const clearBtn = $("#comment-photo-clear");
    if (box) {
      box.classList.toggle("hidden", !dataUrl);
      box.innerHTML = dataUrl ? photoPreviewInner(dataUrl, "댓글 사진 미리보기") : "";
    }
    if (clearBtn) clearBtn.classList.toggle("hidden", !dataUrl);
  }

  const normalizeCodeInput = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  function parseAvoidInput(text) {
    return String(text || "")
      .split(/[,\n]/)
      .map((t) => t.replace(/^#+/, "").trim())
      .filter(Boolean);
  }

  // ============================================================
  // 상태 로딩 / 루트 렌더
  // ============================================================
  async function loadState() {
    const week = state.weekStart || mondayOfStr(todayStr());
    const data = await api("GET", `/state?week=${encodeURIComponent(week)}`);
    state.data = data;
    state.weekStart = data.weekStart;
    if (data.room && data.room.code) localStorage.setItem("fmb_last_code", data.room.code);
  }
  async function refresh() {
    await loadState();
    renderRoot();
  }

  function showAuth() {
    state.view = "auth";
    state.data = null;
    state.nearby = null;
    state.plaza = null;
    state.plazaStale = true;
    state.recipesView = "mine";
    state.recipeCategory = "전체";
    state.plazaCategory = "전체";
    closeSheet();
    renderRoot();
  }

  function renderRoot() {
    const inApp = state.view === "app" && !!state.data;
    $("#view-auth").classList.toggle("hidden", inApp);
    $("#view-app").classList.toggle("hidden", !inApp);
    $("#topbar").classList.toggle("hidden", !inApp);
    $("#bottom-nav").classList.toggle("hidden", !inApp);
    if (inApp) renderApp();
    else renderAuthTabs();
  }

  function renderAuthTabs() {
    const join = state.authTab !== "create";
    $("#auth-tab-join").classList.toggle("active", join);
    $("#auth-tab-create").classList.toggle("active", !join);
    $("#auth-tab-join").setAttribute("aria-selected", String(join));
    $("#auth-tab-create").setAttribute("aria-selected", String(!join));
    $("#join-form").classList.toggle("hidden", !join);
    $("#create-form").classList.toggle("hidden", join);
  }

  function renderApp() {
    if (!state.data) return;
    const d = state.data;
    $("#room-line").textContent = `${d.room.name}${d.room.region ? ` · ${d.room.region}` : ""}`;
    $("#me-chip").textContent = d.me.name;
    $$("#bottom-nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
    const body = $("#tab-body");
    if (state.tab === "plan") body.innerHTML = planTabHtml();
    else if (state.tab === "recipes") {
      body.innerHTML = recipesTabHtml();
      if (state.recipesView === "plaza" && (state.plaza === null || state.plazaStale) && !state.plazaLoading) {
        loadSharedRecipes();
      }
    }
    else if (state.tab === "shopping") body.innerHTML = shoppingTabHtml();
    else body.innerHTML = familyTabHtml();
    hydrateLazyPhotos(body);
  }

  function weekBarHtml() {
    const d = state.data;
    const isCurrent = d.weekStart === mondayOfStr(todayStr());
    return `<div class="week-bar">
      <button type="button" class="icon-btn" data-action="week-prev" aria-label="이전 주">◀</button>
      <div class="week-info">
        <div class="week-title">${esc(weekLabel(d.weekStart))}</div>
        <div class="week-sub">${isCurrent ? "이번 주" : "다른 주"} · 오늘 ${esc(shortDate(d.today))}</div>
      </div>
      <button type="button" class="icon-btn" data-action="week-next" aria-label="다음 주">▶</button>
      ${isCurrent ? "" : '<button type="button" class="mini-btn" data-action="week-today">이번 주로</button>'}
    </div>`;
  }

  // ============================================================
  // 공통 조각 (주의 표시 등)
  // ============================================================
  function warningsHtml(recipe) {
    const ws = recipe.warnings || [];
    if (!ws.length) return "";
    return `<div class="warn-row">${ws.map((w) => {
      const tagText = w.tags.map((t) => esc(t.tag)).join(", ");
      const detail = w.tags.flatMap((t) => t.ingredients).join(", ");
      return `<span class="warn-chip" title="${esc(detail)}">⚠ ${esc(w.memberName)} · ${tagText}</span>`;
    }).join("")}</div><p class="warn-allergy-note">${ALLERGY_NOTE}</p>`;
  }
  function categoryLabelOf(key) {
    const c = (state.data.categories || []).find((x) => x.key === key);
    return c ? c.label : key;
  }
  function typeLabelOf(key) {
    const t = (state.data.storeTypes || []).find((x) => x.key === key);
    return t ? t.label : key;
  }

  // ============================================================
  // 탭 1: 식단·투표
  // ============================================================
  function planTabHtml() {
    const d = state.data;
    const recipeById = new Map(d.recipes.map((r) => [r.id, r]));
    const todayIdx = d.weekStart === mondayOfStr(d.today) ? d.todayIndex : -1;

    let html = weekBarHtml();
    html += `<div class="plan-tools">
        <button type="button" class="secondary-btn small" data-action="copy-previous-week">지난주 식단 복사</button>
      </div>
      <h2 class="section-title">이번 주 식단</h2>
      <p class="section-sub">요일·끼니별로 메뉴를 배치해 보세요. 메뉴 이름을 누르면 재료와 우리 집 인분 환산량을 볼 수 있어요.</p>
      <div class="day-list">`;

    for (let i = 0; i < 7; i++) {
      const dateStr = addDaysStr(d.weekStart, i);
      const isToday = i === todayIdx;
      html += `<section class="day-card${isToday ? " today" : ""}">
        <header class="day-head">
          <span class="day-name">${DAYS[i]}요일</span>
          <span class="day-date">${shortDate(dateStr)}</span>
          ${isToday ? '<span class="badge badge-today">오늘</span>' : ""}
        </header>`;
      for (const slot of SLOT_DEFS) {
        const meals = d.mealPlans.filter((p) => p.dayOfWeek === i && p.slot === slot.key);
        html += `<div class="slot-row"><div class="slot-label">${slot.icon} ${slot.label}</div><div class="slot-meals">`;
        for (const p of meals) {
          const r = recipeById.get(p.recipeId);
          if (!r) continue;
          const warn = r.warnings && r.warnings.length > 0;
          html += `<span class="meal-chip${warn ? " has-warning" : ""}">
            <button type="button" class="meal-chip-title" data-action="open-recipe" data-id="${r.id}">${warn ? "⚠️ " : ""}${esc(r.title)}</button>
            <button type="button" class="meal-chip-x" data-action="remove-plan" data-id="${p.id}" aria-label="${esc(r.title)} 식단에서 빼기">×</button>
          </span>`;
        }
        html += `<button type="button" class="add-meal-btn" data-action="open-add-meal" data-day="${i}" data-slot="${slot.key}" aria-label="${DAYS[i]}요일 ${slot.label} 메뉴 추가">＋</button>
        </div></div>`;
      }
      html += `</section>`;
    }
    html += `</div>`;

    const sorted = [...d.recipes].sort((a, b) => (b.votes.count - a.votes.count) || a.title.localeCompare(b.title, "ko"));
    html += `<h2 class="section-title">먹고 싶은 메뉴 투표</h2>
      <p class="section-sub">가족이 먹고 싶은 메뉴에 ♥를 눌러 주세요. 다시 누르면 취소돼요. 메뉴 카드의 요일 버튼을 누르면 바로 식단에 들어가요.</p>
      <div class="quick-slot-row">
        <label for="quick-slot" class="quick-slot-label">식단에 넣을 끼니</label>
        <select id="quick-slot" aria-label="식단에 넣을 끼니">
          ${SLOT_DEFS.map((s) => `<option value="${s.key}"${state.quickSlot === s.key ? " selected" : ""}>${s.label}</option>`).join("")}
        </select>
        <button type="button" class="secondary-btn small" data-action="open-propose">＋ 메뉴 제안</button>
      </div>
      <div class="vote-list">`;

    if (!sorted.length) {
      html += `<div class="empty">아직 메뉴가 없어요. ‘＋ 메뉴 제안’으로 첫 메뉴를 올려 보세요.</div>`;
    }
    for (const r of sorted) {
      const voted = r.votes.votedByMe;
      const voters = r.votes.voters;
      html += `<article class="vote-card${voted ? " voted" : ""}">
        <div class="vote-main">
          <button type="button" class="vote-heart${voted ? " on" : ""}" data-action="toggle-vote" data-id="${r.id}" aria-pressed="${voted}" aria-label="${esc(r.title)} 좋아요">
            <span class="heart">${voted ? "♥" : "♡"}</span><span class="vote-count">${r.votes.count}</span>
          </button>
          <div class="vote-info">
            <button type="button" class="vote-title" data-action="open-recipe" data-id="${r.id}">${esc(r.title)}</button>
            <div class="vote-meta">${voters.length ? `투표: ${esc(voters.join(", "))}` : "아직 투표가 없어요"}</div>
            ${warningsHtml(r)}
          </div>
        </div>
        <div class="vote-place">
          <span class="vote-place-label">식단에 넣기</span>
          <div class="day-picker">
            ${DAYS.map((D, i) => `<button type="button" class="day-pick${i === todayIdx ? " today" : ""}" data-action="quick-place" data-id="${r.id}" data-day="${i}" aria-label="${DAYS[i]}요일 ${SLOT_LABEL[state.quickSlot]}에 넣기">${D}</button>`).join("")}
          </div>
        </div>
      </article>`;
    }
    html += `</div>`;
    return html;
  }

  // ============================================================
  // 탭 2: 레시피·인분 환산
  // ============================================================
  function recipesTabHtml() {
    const d = state.data;
    const view = state.recipesView;
    const seg = `<div class="tabs recipe-tabs" role="tablist" aria-label="레시피 보기">
        <button type="button" class="tab${view === "mine" ? " active" : ""}" role="tab" aria-selected="${view === "mine"}" data-action="recipes-view" data-view="mine">우리 집 레시피</button>
        <button type="button" class="tab${view === "plaza" ? " active" : ""}" role="tab" aria-selected="${view === "plaza"}" data-action="recipes-view" data-view="plaza">모두의 레시피</button>
      </div>`;
    if (view === "plaza") {
      return `<h2 class="section-title">레시피·인분 환산</h2>
        <p class="section-sub">다른 방이 광장에 공유한 레시피를 우리 집 기준 <strong>${d.room.baseServings}인분</strong>으로 환산해 보고, 마음에 들면 우리 방으로 가져올 수 있어요.</p>
        ${seg}
        <div class="recipe-toolbar">
          <input id="plaza-search" type="search" maxlength="60" placeholder="메뉴·재료 검색" value="${esc(state.plazaQuery)}" aria-label="공유 레시피 검색">
          <select id="plaza-sort" class="plaza-sort" aria-label="공유 레시피 정렬">
            <option value="latest"${state.plazaSort === "latest" ? " selected" : ""}>최신 공유순</option>
            <option value="comments"${state.plazaSort === "comments" ? " selected" : ""}>댓글 많은 순</option>
          </select>
        </div>
        ${categoryChipsHtml(state.plazaCategory, "plaza")}
        <div id="plaza-list">${plazaCardsHtml()}</div>
        <p class="hint center">공유된 레시피는 출처 방 이름과 함께 보여요. 가져온 레시피는 우리 방에서 자유롭게 고칠 수 있어요.</p>`;
    }
    return `<h2 class="section-title">레시피·인분 환산</h2>
      <p class="section-sub">레시피마다 원래 기준 인분을 우리 집 기준 <strong>${d.room.baseServings}인분</strong>으로 자동 환산해 보여 드려요.</p>
      ${seg}
      <div class="recipe-toolbar">
        <input id="recipe-search" type="search" maxlength="30" placeholder="메뉴·재료 검색" value="${esc(state.recipeQuery)}" aria-label="레시피 검색">
        <button type="button" class="primary-btn small" data-action="open-recipe-form">＋ 새 레시피</button>
      </div>
      ${categoryChipsHtml(state.recipeCategory, "mine")}
      <div id="recipe-list">${recipeCardsHtml()}</div>
      <p class="hint center">총 ${d.recipes.length}개 메뉴 · 기준 인분은 가족·설정 탭에서 바꿀 수 있어요.</p>`;
  }

  async function loadSharedRecipes() {
    const seq = ++state.plazaSeq;
    state.plazaLoading = true;
    state.plazaStale = false;
    const params = new URLSearchParams();
    const q = state.plazaQuery.trim();
    if (q) params.set("q", q);
    if (state.plazaCategory && state.plazaCategory !== "전체") params.set("category", state.plazaCategory);
    if (state.plazaSort === "comments") params.set("sort", "comments");
    const qs = params.toString();
    try {
      const res = await api("GET", `/shared-recipes${qs ? `?${qs}` : ""}`);
      if (seq !== state.plazaSeq) return;
      state.plaza = res.recipes || [];
      state.plazaTotal = res.total ?? state.plaza.length;
      state.plazaError = "";
    } catch (e) {
      if (seq !== state.plazaSeq) return;
      if (state.view !== "app") return;
      state.plazaError = e.message || "공유 레시피를 불러오지 못했어요.";
      if (state.plaza === null) state.plaza = [];
    } finally {
      if (seq === state.plazaSeq) {
        state.plazaLoading = false;
        const box = $("#plaza-list");
        if (box) { box.innerHTML = plazaCardsHtml(); hydrateLazyPhotos(box); }
      }
    }
  }

  function plazaCardsHtml() {
    if (state.plazaError) return `<div class="empty">${esc(state.plazaError)}</div>`;
    if (state.plaza === null) return `<div class="empty">공유 레시피를 불러오는 중…</div>`;
    const list = state.plaza;
    if (!list.length) {
      const filtering = state.plazaQuery.trim() || state.plazaCategory !== "전체";
      return `<div class="empty">${filtering ? "조건에 맞는 공유 레시피가 없어요." : "아직 공유된 레시피가 없어요. ‘우리 집 레시피’에서 마음에 드는 메뉴를 광장에 공유해 보세요."}</div>`;
    }
    return list.map(sharedRecipeCardHtml).join("");
  }

  function sharedRecipeCardHtml(r) {
    const roomBase = state.data.room.baseServings;
    const preview = r.ingredients.slice(0, 4);
    const factorText = r.factor === 1 ? "그대로" : `×${fmtQty(r.factor)}`;
    const previewHtml = preview.length
      ? `<table class="ing-table shared-preview">
          <thead><tr><th>재료</th><th>${esc(r.roomName)} ${r.baseServings}인분</th><th>우리 집 ${roomBase}인분</th></tr></thead>
          <tbody>${preview.map((i) => `<tr><td>${esc(i.name)}</td><td>${fmtQty(i.qty)}${esc(i.unit)}</td><td class="scaled">${fmtQty(i.scaledQty)}${esc(i.unit)}</td></tr>`).join("")}</tbody>
        </table>
        ${r.ingredients.length > preview.length ? `<p class="hint">외 ${r.ingredients.length - preview.length}개 재료는 ‘상세 & 댓글’에서 볼 수 있어요.</p>` : ""}`
      : `<p class="hint">등록된 재료가 없어요.</p>`;
    return `<article class="card recipe-card shared-card">
      <div class="recipe-head">
        <div>
          <h3 class="recipe-title">${esc(r.title)}</h3>
          ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
        </div>
        ${lazyPhotoHtml(r.hasPhoto, `/shared-recipes/${encodeURIComponent(r.id)}/photo`, "recipe-thumb", `${r.title} 완성 사진`)}
      </div>
      <div class="recipe-meta">
        ${recipeCategoryBadgeHtml(r.category)}
        <span class="badge badge-room">🏠 ${esc(r.roomName)} 방</span>
        ${r.isMine ? `<span class="badge badge-me">우리 방</span>` : ""}
        <span class="badge badge-servings">${r.baseServings}인분 → ${roomBase}인분</span>
        <span class="badge badge-factor">${factorText}</span>
        <span class="badge badge-comments">💬 댓글 ${r.commentCount}</span>
        ${r.forkedFromRoomName ? `<span class="badge badge-fork">출처: ${esc(r.forkedFromRoomName)} 방</span>` : ""}
      </div>
      ${previewHtml}
      <div class="card-actions">
        <button type="button" class="secondary-btn small" data-action="open-shared-recipe" data-id="${r.id}">상세 & 댓글</button>
        ${r.isMine ? "" : `<button type="button" class="primary-btn small" data-action="import-shared-recipe" data-id="${r.id}">우리 방으로 가져오기</button>`}
      </div>
    </article>`;
  }

  function filteredRecipes() {
    const q = state.recipeQuery.trim().toLowerCase().replace(/\s+/g, "");
    const cat = state.recipeCategory;
    let list = [...state.data.recipes];
    if (cat && cat !== "전체") list = list.filter((r) => recipeCategoryOf(r) === cat);
    if (!q) return list;
    return list.filter((r) =>
      r.title.toLowerCase().replace(/\s+/g, "").includes(q) ||
      r.ingredients.some((i) => i.name.toLowerCase().replace(/\s+/g, "").includes(q)));
  }

  function recipeCardsHtml() {
    const list = filteredRecipes();
    if (!list.length) {
      const filtering = state.recipeQuery.trim() || state.recipeCategory !== "전체";
      return `<div class="empty">${filtering ? "조건에 맞는 레시피가 없어요." : "레시피가 없어요. ‘＋ 새 레시피’로 첫 메뉴를 추가해 보세요."}</div>`;
    }
    const roomBase = state.data.room.baseServings;
    return list.map((r) => recipeCardHtml(r, roomBase)).join("");
  }

  function ingredientTableHtml(r, roomBase, origLabel) {
    const origHead = origLabel || `원래 ${r.baseServings}인분`;
    const rows = r.ingredients.length
      ? r.ingredients.map((i) => `<tr>
          <td>${esc(i.name)}</td>
          <td>${fmtQty(i.qty)}${esc(i.unit)}</td>
          <td class="scaled">${fmtQty(i.scaledQty)}${esc(i.unit)}</td>
        </tr>`).join("")
      : `<tr><td colspan="3" class="muted-cell">재료가 아직 없어요. ‘수정’에서 재료를 추가하면 환산과 장보기에 반영돼요.</td></tr>`;
    return `<table class="ing-table">
      <thead><tr><th>재료</th><th>${esc(origHead)}</th><th>우리 집 ${roomBase}인분</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  function recipeCardHtml(r, roomBase) {
    const factorText = r.factor === 1 ? "그대로" : `×${fmtQty(r.factor)}`;
    return `<article class="card recipe-card">
      <div class="recipe-head">
        <div>
          <h3 class="recipe-title">${esc(r.title)}</h3>
          ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
        </div>
        ${lazyPhotoHtml(r.hasPhoto, `/recipes/${encodeURIComponent(r.id)}/photo`, "recipe-thumb", `${r.title} 완성 사진`)}
      </div>
      <div class="recipe-meta">
        ${recipeCategoryBadgeHtml(r.category)}
        <span class="badge badge-servings">${r.baseServings}인분 → ${roomBase}인분</span>
        <span class="badge badge-factor">${factorText}</span>
        ${r.votes.count > 0 ? `<span class="badge badge-votes">♥ ${r.votes.count}</span>` : ""}
        ${r.isShared ? `<span class="badge badge-shared">공유 중</span>` : ""}
        ${r.isShared && r.commentCount > 0 ? `<span class="badge badge-comments">💬 ${r.commentCount}</span>` : ""}
        ${r.forkedFromRoomName ? `<span class="badge badge-fork">출처: ${esc(r.forkedFromRoomName)} 방</span>` : ""}
      </div>
      ${warningsHtml(r)}
      ${ingredientTableHtml(r, roomBase)}
      ${r.steps ? `<details class="steps"><summary>조리 순서</summary><p>${esc(r.steps)}</p></details>` : ""}
      <div class="card-actions">
        <button type="button" class="secondary-btn small" data-action="toggle-share-recipe" data-id="${r.id}">${r.isShared ? "공유 내리기" : "광장에 공유하기"}</button>
        <button type="button" class="secondary-btn small" data-action="edit-recipe" data-id="${r.id}">수정</button>
        <button type="button" class="danger-btn" data-action="delete-recipe" data-id="${r.id}">삭제</button>
      </div>
    </article>`;
  }

  // ============================================================
  // 탭 3: 장보기 (가격·구매처)
  // ============================================================
  function qtyLabel(it) {
    if (it.qty !== null && it.qty !== undefined) return `${fmtQty(it.qty)}${it.unit || ""}`;
    return it.unit || "";
  }
  function shoppingSummary(items) {
    let expected = 0, bought = 0, remaining = 0;
    let todoCount = 0, haveCount = 0, boughtCount = 0, noPriceCount = 0;
    for (const it of items) {
      const est = it.estimatedPrice ?? 0;
      if (it.status === "have") { haveCount++; continue; }
      expected += est;
      if (it.status === "bought") {
        boughtCount++;
        bought += it.purchasedPrice ?? est;
      } else {
        todoCount++;
        remaining += est;
        if (it.estimatedPrice === null) noPriceCount++;
      }
    }
    return { expected, bought, remaining, todoCount, haveCount, boughtCount, noPriceCount };
  }
  function recommendStores(item, stores) {
    if (item.storeId) {
      const s = stores.find((x) => x.id === item.storeId);
      return s ? [s] : [];
    }
    return stores.filter((s) => !s.categories.length || s.categories.includes(item.category));
  }
  function shopPriceHtml(it) {
    if (it.status === "bought") {
      if (it.purchasedPrice !== null && it.purchasedPrice !== undefined) return `<span class="price-paid">${won(it.purchasedPrice)}</span>`;
      if (it.estimatedPrice !== null && it.estimatedPrice !== undefined) return `<span class="price-est">약 ${won(it.estimatedPrice)}</span>`;
      return `<span class="price-none">가격 미입력</span>`;
    }
    if (it.estimatedPrice !== null && it.estimatedPrice !== undefined) return `<span class="price-est">예상 ${won(it.estimatedPrice)}</span>`;
    return `<span class="price-none">가격 미입력</span>`;
  }
  function lastPurchaseHtml(it) {
    const lp = it.lastPurchase;
    if (!lp) return "";
    return `<div class="shop-last">최근 구매: ${lp.storeName ? `${esc(lp.storeName)} ` : ""}${won(lp.price)}${lp.quantityLabel ? ` / ${esc(lp.quantityLabel)}` : ""}</div>`;
  }

  function shopItemRowHtml(it, stores) {
    const autoRecs = stores.filter((s) => !s.categories.length || s.categories.includes(it.category));
    const designated = it.storeId ? stores.find((s) => s.id === it.storeId) : null;
    const effectiveStore = designated || autoRecs[0] || null;
    const qty = qtyLabel(it);

    let statusButtons;
    if (it.status === "todo") {
      statusButtons = `<button type="button" class="mini-btn done" data-action="shop-status" data-id="${it.id}" data-status="bought">✓ 구매 완료</button>
        <button type="button" class="mini-btn" data-action="shop-status" data-id="${it.id}" data-status="have">집에 있음</button>`;
    } else if (it.status === "have") {
      statusButtons = `<button type="button" class="mini-btn" data-action="shop-status" data-id="${it.id}" data-status="todo">살 것</button>
        <button type="button" class="mini-btn done" data-action="shop-status" data-id="${it.id}" data-status="bought">✓ 구매 완료</button>`;
    } else {
      statusButtons = `<button type="button" class="mini-btn" data-action="shop-status" data-id="${it.id}" data-status="todo">되돌리기</button>
        <button type="button" class="mini-btn" data-action="shop-status" data-id="${it.id}" data-status="have">집에 있음</button>`;
    }

    let storeLine = "";
    if (stores.length) {
      // 선택칸 안에서는 긴 가게 이름이 잘리므로, 전체 이름은 아래 안내 문구로 접어 보여 준다.
      const storeHint = designated
        ? `<div class="shop-last">구매처: ${esc(designated.name)}</div>`
        : autoRecs.length
          ? `<div class="shop-last">자동 추천: ${esc(autoRecs[0].name)}${autoRecs.length > 1 ? ` 외 ${autoRecs.length - 1}곳` : ""}</div>`
          : "";
      storeLine = `<div class="shop-store-line">
        <button type="button" class="store-picker-btn" data-action="open-store-picker" data-id="${it.id}" aria-label="${esc(it.name)} 구매처 지정">
          <span>${designated ? esc(designated.name) : autoRecs.length ? "자동 추천으로 두기" : "구매처 자동 (추천 없음)"}</span><span aria-hidden="true">▾</span>
        </button>
        ${effectiveStore ? `<a class="map-link" href="${kakaoUrl(storeQuery(effectiveStore))}" target="_blank" rel="noopener">지도</a>` : ""}
      </div>${storeHint}`;
    }

    return `<li class="shop-item ${it.status}">
      <div class="shop-top">
        <div class="shop-main">
          <span class="shop-name">${esc(it.name)}</span>
          ${qty ? `<span class="shop-qty">${esc(qty)}</span>` : ""}
          ${it.unitNote ? `<span class="shop-note">${esc(it.unitNote)}</span>` : ""}
          <span class="cat-chip">${esc(it.categoryLabel)}</span>
          ${it.source === "manual" ? '<span class="src-chip">수동</span>' : ""}
        </div>
        <div class="shop-price">${shopPriceHtml(it)}</div>
      </div>
      ${lastPurchaseHtml(it)}
      ${storeLine}
      <div class="shop-actions">
        ${statusButtons}
        <button type="button" class="mini-btn" data-action="open-price" data-id="${it.id}">${it.estimatedPrice != null || it.purchasedPrice != null ? "가격 수정" : "가격 입력"}</button>
        <button type="button" class="mini-btn" data-action="open-price-history" data-id="${it.id}" data-name="${esc(it.name)}">이력</button>
        <button type="button" class="mini-btn ghost x" data-action="delete-shop" data-id="${it.id}" aria-label="${esc(it.name)} 삭제">×</button>
      </div>
    </li>`;
  }

  function shopListHtml(items, stores) {
    const groups = [
      { key: "todo", title: "살 것", items: items.filter((i) => i.status === "todo") },
      { key: "have", title: "집에 있음 (제외)", items: items.filter((i) => i.status === "have") },
      { key: "bought", title: "구매 완료", items: items.filter((i) => i.status === "bought") },
    ];
    let html = "";
    if (!items.length) {
      html += `<div class="empty">장보기 목록이 비어 있어요.<br>‘🧺 이번 주 식단으로 자동 합산’을 누르거나, 아래에서 직접 항목을 추가해 보세요.</div>`;
      return html;
    }
    for (const g of groups) {
      if (!g.items.length) continue;
      html += `<section class="shop-group">
        <h3 class="group-title">${g.title} <span class="group-count">${g.items.length}</span></h3>
        <ul class="shop-list">${g.items.map((it) => shopItemRowHtml(it, stores)).join("")}</ul>
      </section>`;
    }
    return html;
  }

  function shopStoreHtml() {
    const d = state.data;
    const stores = d.stores;
    const items = d.shopping;
    if (!stores.length) {
      return `<div class="card empty-card">
        <p>아직 등록된 단골 가게가 없어요.<br>가족·설정 탭에서 우리 동네와 단골 마트·전통시장을 등록하면, 재료마다 어느 가게에서 사면 좋을지 묶어서 보여 드려요.</p>
        <button type="button" class="secondary-btn small" data-action="tab" data-tab="family">단골 가게 등록하러 가기</button>
      </div>`;
    }
    const buckets = new Map(stores.map((s) => [s.id, []]));
    const unmatched = [];
    let excludedCount = 0;
    for (const it of items) {
      if (it.status === "have") { excludedCount++; continue; }
      let targetId = null;
      let reason = "";
      if (it.storeId && buckets.has(it.storeId)) {
        targetId = it.storeId; reason = "designated";
      } else {
        const recs = stores.filter((s) => !s.categories.length || s.categories.includes(it.category));
        if (recs.length) {
          const lastStoreName = it.lastPurchase && it.lastPurchase.storeName;
          const lastMatch = lastStoreName ? recs.find((s) => s.name === lastStoreName) : null;
          targetId = (lastMatch || recs[0]).id;
          reason = lastMatch ? "history" : "category";
        }
      }
      if (targetId) buckets.get(targetId).push({ item: it, reason });
      else unmatched.push(it);
    }

    let html = `<div class="notice-box">실시간 재고를 알려 주는 서비스는 아니에요. 단골 가게에 등록한 <strong>주력 품목(카테고리)</strong>과 최근 구매 이력을 기준으로 추천을 묶었어요. 실제 진열은 가게에 확인해 주세요.</div>`;

    for (const s of stores) {
      const list = buckets.get(s.id);
      const catLabels = s.categories.map((c) => categoryLabelOf(c));
      html += `<section class="card store-bucket">
        <header class="bucket-head">
          <div>
            <h3 class="bucket-title">🏪 ${esc(s.name)}</h3>
            <div class="bucket-meta">${esc(s.typeLabel)} · ${catLabels.length ? catLabels.map((c) => esc(c)).join(", ") : "모든 품목"}${s.hours ? ` · ${esc(s.hours)}` : ""}</div>
          </div>
          <div class="bucket-links">
            <a class="map-link" href="${kakaoUrl(storeQuery(s))}" target="_blank" rel="noopener">카카오맵</a>
            <a class="map-link" href="${naverUrl(storeQuery(s))}" target="_blank" rel="noopener">네이버지도</a>
          </div>
        </header>
        ${list.length
          ? `<ul class="bucket-list">${list.map(({ item, reason }) => `<li class="bucket-item">
              <div class="bucket-item-main">
                <span class="bucket-item-name">${esc(item.name)}</span>
                <span class="bucket-item-qty">${esc(qtyLabel(item))}${item.unitNote ? ` · ${esc(item.unitNote)}` : ""}</span>
                <span class="cat-chip">${esc(item.categoryLabel)}</span>
                <span class="reason-chip ${reason}">${reason === "designated" ? "직접 지정" : reason === "history" ? "최근 구매처" : "품목 추천"}</span>
                ${item.status === "bought" ? '<span class="reason-chip bought">구매 완료</span>' : ""}
              </div>
              <div class="bucket-item-side">${shopPriceHtml(item)}</div>
            </li>`).join("")}</ul>`
          : `<div class="empty small-empty">이 가게에 추천된 살 것이 없어요.</div>`}
      </section>`;
    }

    if (unmatched.length) {
      html += `<section class="card store-bucket">
        <header class="bucket-head">
          <div>
            <h3 class="bucket-title">🧭 추천 구매처가 없는 재료</h3>
            <div class="bucket-meta">단골 가게의 주력 품목에 맞는 곳이 없어요. 지도에서 동네 가게를 찾아보거나 단골 가게를 등록해 주세요.</div>
          </div>
        </header>
        <ul class="bucket-list">${unmatched.map((it) => `<li class="bucket-item">
          <div class="bucket-item-main">
            <span class="bucket-item-name">${esc(it.name)}</span>
            <span class="bucket-item-qty">${esc(qtyLabel(it))}</span>
            <span class="cat-chip">${esc(it.categoryLabel)}</span>
          </div>
          <div class="bucket-item-side">
            <a class="map-link" href="${kakaoUrl(regionQuery(d.room.region, `${it.categoryLabel} 마트`))}" target="_blank" rel="noopener">카카오맵</a>
            <a class="map-link" href="${naverUrl(regionQuery(d.room.region, `${it.categoryLabel} 마트`))}" target="_blank" rel="noopener">네이버</a>
          </div>
        </li>`).join("")}</ul>
      </section>`;
    }
    if (excludedCount) html += `<p class="hint center">‘집에 있음’으로 표시한 ${excludedCount}개 항목은 구매처 묶음에서 뺐어요.</p>`;
    return html;
  }

  function shoppingTabHtml() {
    const d = state.data;
    const region = d.room.region || "";
    const items = d.shopping;
    const stores = d.stores;
    const sum = shoppingSummary(items);
    const autoCount = items.filter((i) => i.source === "auto").length;

    let html = weekBarHtml();
    html += `<h2 class="section-title">장보기</h2>`;

    // 예상 금액 요약 카드
    html += `<div class="price-summary">
      <div class="price-cell wide">
        <span class="price-label">이번 주 예상 장보기 합계</span>
        <strong class="price-value">${won(sum.expected)}</strong>
        <span class="price-sub">${sum.todoCount + sum.boughtCount}개 항목${sum.noPriceCount ? ` · 가격 미입력 ${sum.noPriceCount}개` : ""}</span>
      </div>
      <div class="price-cell">
        <span class="price-label">구매 완료 합계</span>
        <strong class="price-value green">${won(sum.bought)}</strong>
        <span class="price-sub">${sum.boughtCount}개</span>
      </div>
      <div class="price-cell">
        <span class="price-label">남은 예상 금액</span>
        <strong class="price-value accent">${won(sum.remaining)}</strong>
        <span class="price-sub">${sum.todoCount}개</span>
      </div>
    </div>`;

    // 우리 동네 / 지도 검색
    const hasRegion = !!region;
    html += `<div class="region-bar">
      <span class="region-text">📍 ${hasRegion ? esc(region) : "우리 동네 미설정"}</span>
      ${hasRegion
        ? `<a class="link-btn" href="${kakaoUrl(regionQuery(region, "마트"))}" target="_blank" rel="noopener">카카오맵 마트</a>
           <a class="link-btn" href="${naverUrl(regionQuery(region, "마트"))}" target="_blank" rel="noopener">네이버지도 마트</a>
           <a class="link-btn" href="${kakaoUrl(regionQuery(region, "전통시장"))}" target="_blank" rel="noopener">전통시장 검색</a>`
        : `<button type="button" class="link-btn" data-action="tab" data-tab="family">동네 설정하기</button>`}
    </div>`;

    // 도구 막대
    html += `<div class="shop-toolbar">
      <button type="button" class="primary-btn small" data-action="shop-generate">🧺 이번 주 식단으로 자동 합산</button>
      <button type="button" class="secondary-btn small" data-action="share-shopping">장보기 목록 공유·복사</button>
      <div class="view-toggle" role="tablist" aria-label="장보기 보기 방식">
        <button type="button" class="${state.shopView === "list" ? "active" : ""}" data-action="shop-view" data-view="list">목록</button>
        <button type="button" class="${state.shopView === "store" ? "active" : ""}" data-action="shop-view" data-view="store">구매처별 모아보기</button>
      </div>
    </div>
    <p class="hint">이번 주 식단에 배치된 메뉴의 재료를 우리 집 <strong>${d.room.baseServings}인분</strong> 기준으로 합쳐요(물·얼음 제외, 같은 재료+단위 합산). 이미 체크한 상태·가격은 유지되고, ${autoCount}개 항목이 자동 합산돼 있어요.</p>`;

    html += state.shopView === "store" ? shopStoreHtml() : shopListHtml(items, stores);

    // 직접 추가
    html += `<form id="manual-shop-form" class="card manual-form" novalidate>
      <h3 class="card-title">직접 추가</h3>
      <div class="manual-row">
        <input id="manual-name" maxlength="30" placeholder="예: 우유, 계란" aria-label="항목 이름" required>
        <input id="manual-qty" type="number" inputmode="decimal" step="0.1" min="0" placeholder="수량" aria-label="수량">
        <input id="manual-unit" list="unit-list" maxlength="10" placeholder="단위" aria-label="단위">
      </div>
      <div class="manual-row">
        <input id="manual-note" maxlength="20" placeholder="예: 1L, 30구" aria-label="단위 메모">
        <input id="manual-price" type="number" inputmode="numeric" min="0" step="100" placeholder="예상 가격" aria-label="예상 가격">
        <button type="submit" class="secondary-btn">추가</button>
      </div>
      <p class="hint">예상 가격을 비워 두면 예전에 기록한 최근 구매가가 있으면 자동으로 채워 드려요.</p>
    </form>`;

    // 단가 비교 계산기
    html += `<details class="card calc-panel">
      <summary>🧮 대용량 단가 비교 계산기</summary>
      <p class="hint">두 상품의 가격과 양을 넣으면 100g·100ml·1개당 단가와 몇 % 더 싼지 바로 알려 드려요.</p>
      <div class="uc-grid">
        <div class="uc-col">
          <strong>A 상품</strong>
          <input id="uc-a-price" type="number" inputmode="numeric" min="0" placeholder="가격(원)" aria-label="A 상품 가격">
          <input id="uc-a-amount" type="number" inputmode="decimal" min="0" step="any" placeholder="용량·개수" aria-label="A 상품 용량">
        </div>
        <div class="uc-col">
          <strong>B 상품</strong>
          <input id="uc-b-price" type="number" inputmode="numeric" min="0" placeholder="가격(원)" aria-label="B 상품 가격">
          <input id="uc-b-amount" type="number" inputmode="decimal" min="0" step="any" placeholder="용량·개수" aria-label="B 상품 용량">
        </div>
      </div>
      <div class="uc-unit-row">
        <label for="uc-unit">단위</label>
        <select id="uc-unit">
          <option value="g">g (100g당)</option>
          <option value="ml">ml (100ml당)</option>
          <option value="ea">개 (1개당)</option>
        </select>
      </div>
      <div id="uc-result" class="uc-result"><span class="muted">가격과 용량을 모두 입력하면 바로 계산돼요.</span></div>
    </details>`;

    if (items.length) {
      html += `<div class="btn-row center"><button type="button" class="text-btn danger-text" data-action="shop-clear">이번 주 장보기 목록 비우기</button></div>`;
    }
    return html;
  }

  function computeUnitCompare() {
    const box = $("#uc-result");
    if (!box) return;
    const ap = Number($("#uc-a-price").value), aa = Number($("#uc-a-amount").value);
    const bp = Number($("#uc-b-price").value), ba = Number($("#uc-b-amount").value);
    const unit = $("#uc-unit").value;
    const base = unit === "ea" ? 1 : 100;
    const unitName = unit === "ea" ? "개" : unit;
    const fmtUnit = (v) => (v < 100 ? `${v.toFixed(1)}원` : `${Math.round(v).toLocaleString("ko-KR")}원`);
    if (!(ap >= 0 && aa > 0 && bp >= 0 && ba > 0 && ($("#uc-a-price").value !== "") && ($("#uc-b-price").value !== ""))) {
      box.innerHTML = `<span class="muted">가격과 용량을 모두 입력하면 바로 계산돼요.</span>`;
      return;
    }
    const ua = (ap / aa) * base;
    const ub = (bp / ba) * base;
    const hi = Math.max(ua, ub);
    const diffPct = hi > 0 ? (Math.abs(ua - ub) / hi) * 100 : 0;
    let verdict;
    if (Math.abs(ua - ub) < 1e-9) verdict = "두 상품의 단가가 같아요.";
    else if (ua < ub) verdict = `A 상품이 ${diffPct.toFixed(1)}% 더 쌉니다.`;
    else verdict = `B 상품이 ${diffPct.toFixed(1)}% 더 쌉니다.`;
    box.innerHTML = `<div class="uc-lines">
        <div><span>A</span><strong>${fmtUnit(ua)} / ${base}${esc(unitName)}</strong></div>
        <div><span>B</span><strong>${fmtUnit(ub)} / ${base}${esc(unitName)}</strong></div>
      </div>
      <div class="uc-verdict">${verdict}</div>`;
  }

  // ============================================================
  // 탭 4: 가족·설정 (단골 가게 포함)
  // ============================================================
  function nearbyHtml() {
    const nb = state.nearby;
    if (!nb) return "";
    if (nb.loading) return `<div class="nearby-box"><p class="muted">주변 마트·전통시장을 찾는 중…</p></div>`;
    const links = nb.links || {};
    const mk = nb.marketLinks || {};
    const linkRow = `<div class="btn-row">
        ${links.kakao ? `<a class="link-btn" href="${esc(links.kakao)}" target="_blank" rel="noopener">카카오맵 마트 검색</a>` : ""}
        ${links.naver ? `<a class="link-btn" href="${esc(links.naver)}" target="_blank" rel="noopener">네이버지도 마트 검색</a>` : ""}
        ${mk.market && mk.market.kakao ? `<a class="link-btn" href="${esc(mk.market.kakao)}" target="_blank" rel="noopener">카카오맵 전통시장 검색</a>` : ""}
        ${mk.market && mk.market.naver ? `<a class="link-btn" href="${esc(mk.market.naver)}" target="_blank" rel="noopener">네이버지도 전통시장 검색</a>` : ""}
      </div>`;
    if (!nb.configured) {
      return `<div class="nearby-box">
        <p class="nearby-msg">${esc(nb.message || "앱 안 주변 검색을 사용할 수 없어요.")}</p>
        ${linkRow}
      </div>`;
    }
    const results = nb.results || [];
    const registered = new Set(state.data.stores.map((s) => s.name));
    const list = results.map((r, i) => `<li class="nearby-item">
        <div class="nearby-main">
          <div class="nearby-name"><strong>${esc(r.name)}</strong> <span class="badge badge-type">${esc(typeLabelOf(r.type))}</span></div>
          <div class="nearby-sub">${esc(r.categoryName || "")}${r.address ? ` · ${esc(r.address)}` : ""}${r.distance != null ? ` · ${r.distance < 1000 ? `${Math.round(r.distance)}m` : `${(r.distance / 1000).toFixed(1)}km`}` : ""}</div>
          <div class="nearby-sub muted">추천 주력 품목: ${r.categories.map((c) => esc(categoryLabelOf(c))).join(", ") || "모든 품목"}</div>
        </div>
        <div class="nearby-actions">
          <a class="map-link" href="${esc(r.placeUrl || kakaoUrl(`${r.name} ${state.data.room.region}`))}" target="_blank" rel="noopener">지도</a>
          ${registered.has(r.name)
            ? '<span class="reason-chip">등록됨</span>'
            : `<button type="button" class="mini-btn primary" data-action="add-nearby-store" data-idx="${i}">＋ 단골 등록</button>`}
        </div>
      </li>`).join("");
    return `<div class="nearby-box">
      ${nb.region ? `<p class="hint">기준 지역: ${esc(nb.region)} · 카카오 로컬 검색 결과</p>` : ""}
      ${nb.message ? `<p class="nearby-msg">${esc(nb.message)}</p>` : ""}
      ${nb.notice ? `<p class="hint">${esc(nb.notice)}</p>` : ""}
      ${results.length ? `<ul class="nearby-list">${list}</ul>` : ""}
      ${linkRow}
    </div>`;
  }

  function storeItemHtml(s) {
    const catLabels = s.categories.map((c) => categoryLabelOf(c));
    return `<li class="store-item">
      <div class="store-main">
        <div class="store-name-line"><strong>${esc(s.name)}</strong><span class="badge badge-type">${esc(s.typeLabel)}</span></div>
        ${s.hours ? `<div class="store-sub">🕒 ${esc(s.hours)}</div>` : ""}
        ${s.address ? `<div class="store-sub">📍 ${esc(s.address)}</div>` : ""}
        ${s.memo ? `<div class="store-sub">${esc(s.memo)}</div>` : ""}
        <div class="store-cats">${catLabels.length ? catLabels.map((c) => `<span class="cat-chip">${esc(c)}</span>`).join("") : '<span class="muted">모든 품목 취급</span>'}</div>
        <div class="store-links">
          <a class="map-link" href="${kakaoUrl(storeQuery(s))}" target="_blank" rel="noopener">카카오맵</a>
          <a class="map-link" href="${naverUrl(storeQuery(s))}" target="_blank" rel="noopener">네이버지도</a>
          ${s.placeUrl ? `<a class="map-link" href="${esc(s.placeUrl)}" target="_blank" rel="noopener">가게 정보</a>` : ""}
        </div>
      </div>
      <div class="store-actions">
        <button type="button" class="secondary-btn small" data-action="edit-store" data-id="${s.id}">수정</button>
        <button type="button" class="danger-btn" data-action="delete-store" data-id="${s.id}">삭제</button>
      </div>
    </li>`;
  }

  function storesCardHtml() {
    const d = state.data;
    const region = d.room.region || "";
    return `<section class="card">
      <h3 class="card-title">우리 동네 &amp; 단골 가게 ${d.stores.length}곳</h3>
      <p class="hint">전통시장·마트를 등록하고 주력 품목을 골라 두면, 장보기 탭 ‘구매처별 모아보기’에서 재료마다 어디서 사면 좋을지 묶어서 보여 드려요. 실시간 재고 조회가 아니라 카테고리 기반 추천이에요.</p>
      <div class="btn-row">
        <a class="link-btn" href="${kakaoUrl(regionQuery(region, "마트"))}" target="_blank" rel="noopener">카카오맵 주변 마트</a>
        <a class="link-btn" href="${naverUrl(regionQuery(region, "전통시장"))}" target="_blank" rel="noopener">네이버지도 전통시장</a>
      </div>
      <div class="btn-row">
        <button type="button" class="secondary-btn small" data-action="find-nearby">📍 주변 가게 찾기</button>
        <button type="button" class="primary-btn small" data-action="open-store-form">＋ 단골 가게 추가</button>
      </div>
      ${nearbyHtml()}
      ${d.stores.length
        ? `<ul class="store-list">${d.stores.map(storeItemHtml).join("")}</ul>`
        : '<div class="empty small-empty">아직 등록한 단골 가게가 없어요.</div>'}
    </section>`;
  }

  function familyTabHtml() {
    const d = state.data;
    const room = d.room;
    const owner = isOwner();
    const dis = owner ? "" : " disabled";
    const ownerNote = owner ? "" : '<p class="owner-only-note">방 이름·동네·기준 인분·방 비밀번호 같은 방 설정은 방장만 바꿀 수 있어요. 바꾸고 싶은 내용이 있으면 방장에게 부탁해 주세요.</p>';
    return `<h2 class="section-title">가족·설정</h2>
      <p class="section-sub">방 코드와 기준 인분, 구성원의 못 먹는 재료, 단골 가게를 관리해요.</p>
      ${ownerNote}

      <section class="card">
        <h3 class="card-title">방 코드</h3>
        <div class="code-box"><span class="room-code">${esc(room.code)}</span></div>
        <div class="btn-row center">
          <button type="button" class="secondary-btn small" data-action="copy-code">코드 복사</button>
          <button type="button" class="secondary-btn small" data-action="copy-invite">초대 문구 복사</button>
        </div>
        <p class="hint">초대 링크를 받은 가족은 링크를 열어 이름과 내 개인 비밀번호(숫자 4자리)를 정하면 들어올 수 있어요.${room.hasPassword ? " 이 방은 방 비밀번호도 걸려 있어요." : ""}</p>
        <form id="room-name-form" class="inline-form" novalidate>
          <label for="room-name-input">방 이름</label>
          <div class="inline-row">
            <input id="room-name-input" maxlength="40" value="${esc(room.name)}" required${dis}>
            <button type="submit" class="secondary-btn small"${dis}>저장</button>
          </div>
        </form>
        <form id="room-region-form" class="inline-form" novalidate>
          <label for="room-region-input">우리 동네</label>
          <div class="inline-row">
            <input id="room-region-input" maxlength="40" value="${esc(room.region)}" placeholder="예: 양평군 서종면"${dis}>
            <button type="submit" class="secondary-btn small"${dis}>저장</button>
          </div>
          <p class="hint">동네 이름은 주변 마트·시장 검색과 지도 링크에 쓰여요.</p>
        </form>
      </section>

      <section class="card">
        <h3 class="card-title">우리 집 기준 인분</h3>
        <form id="base-servings-form" class="inline-form" novalidate>
          <div class="inline-row">
            <input id="base-servings-input" type="number" inputmode="numeric" min="1" max="30" step="1" value="${room.baseServings}" required aria-label="기준 인분"${dis}>
            <span>인분</span>
            <button type="submit" class="secondary-btn small"${dis}>적용</button>
          </div>
          <p class="hint">바꾸면 모든 레시피의 재료 환산이 즉시 바뀌고, 이미 만든 장보기 목록의 자동 합산 수량도 새 인분으로 다시 계산돼요(체크 상태·가격은 유지).</p>
        </form>
      </section>

      <section class="card">
        <h3 class="card-title">방 비밀번호</h3>
        <p class="hint">${room.hasPassword ? "지금은 비밀번호가 설정되어 있어요. 방에 들어올 때 코드와 함께 입력해야 합니다." : "지금은 비밀번호가 없어요. 방 코드만 알면 들어올 수 있으니, 필요하면 정해 주세요."} 비밀번호를 정하거나 바꿀 때는 4자 이상으로 입력해 주세요.</p>
        <form id="room-pass-form" class="inline-form" novalidate>
          <div class="inline-row">
            <input id="room-pass-input" type="password" maxlength="30" autocomplete="new-password" placeholder="${room.hasPassword ? "새 비밀번호" : "비밀번호"}"${dis}>
            <button type="submit" class="secondary-btn small"${dis}>${room.hasPassword ? "변경" : "설정"}</button>
          </div>
        </form>
        ${room.hasPassword && owner ? '<button type="button" class="text-btn" data-action="clear-room-pass">비밀번호 없애기</button>' : ""}
      </section>

      <section class="card">
        <h3 class="card-title">구성원 ${d.members.length}명</h3>
        <p class="hint">못 먹는 재료·알레르기를 적어 두면, 그 재료가 든 메뉴에 ⚠ 주의 표시가 붙어요. 비슷한 말(계란=달걀, 닭=닭고기, 두부=콩)도 함께 찾아드려요. ${ALLERGY_NOTE}</p>
        <ul class="member-list">
          ${d.members.map((m) => `<li class="member-item">
            <div class="member-main">
              <div class="member-name-line">
                <span class="member-name">${esc(m.name)}</span>
                ${m.isMe ? '<span class="badge badge-me">나</span>' : ""}
                ${m.role === "owner" ? '<span class="badge badge-owner">방장</span>' : ""}
                ${m.hasPin === false ? '<span class="badge badge-type">개인 비밀번호 없음</span>' : ""}
              </div>
              <div class="avoid-row">${m.avoid.length ? m.avoid.map((t) => `<span class="avoid-chip">${esc(t)}</span>`).join("") : '<span class="muted">등록된 못 먹는 재료 없음</span>'}</div>
            </div>
            ${(m.isMe || owner) ? `<button type="button" class="secondary-btn small" data-action="edit-member" data-id="${m.id}">수정</button>` : ""}
          </li>`).join("")}
        </ul>
      </section>

      ${storesCardHtml()}

      ${owner ? `<section class="card danger-zone">
        <h3 class="card-title">방 삭제 (방장만)</h3>
        <p class="hint">방을 삭제하면 식단·레시피·장보기·구성원 정보가 모두 사라지고 되돌릴 수 없어요. 정말 삭제하려면 아래에 방 코드 <strong>${esc(room.code)}</strong>를 직접 입력해 주세요.</p>
        <label for="delete-room-code">방 코드 직접 입력</label>
        <div class="inline-row">
          <input id="delete-room-code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="10" placeholder="예: ${esc(room.code)}">
          <button type="button" class="danger-btn" data-action="delete-room">방 삭제</button>
        </div>
      </section>` : ""}

      <section class="card">
        <h3 class="card-title">앱 안내</h3>
        <p class="hint">• 장보기 구매처 안내는 실시간 재고 조회가 아니라, 단골 가게에 등록한 주력 품목(카테고리)을 기준으로 추천을 묶어 주는 방식이에요. 실제 진열·재고는 가게에 확인해 주세요.<br>
        • 가격은 우리 집이 기록한 실제 구매가와 예상가를 모아 보여 주며, 외부 시세를 자동으로 가져오지는 않아요.<br>
        • 데이터는 방 코드별로 분리 저장되고, 이메일·전화번호는 받지 않아요.</p>
        <button type="button" class="danger-btn" data-action="logout">로그아웃</button>
      </section>`;
  }

  // ============================================================
  // 시트(하단 상세 창)
  // ============================================================
  function sheetHead(title) {
    return `<div class="sheet-head"><h3>${esc(title)}</h3><button type="button" class="sheet-close" data-action="close-sheet" aria-label="닫기">×</button></div>`;
  }
  function openSheet(html) {
    $("#sheet").innerHTML = html;
    $("#sheet-backdrop").classList.remove("hidden");
    document.body.classList.add("sheet-open");
    $("#sheet").scrollTop = 0;
    hydrateLazyPhotos($("#sheet"));
  }
  function closeSheet() {
    $("#sheet-backdrop").classList.add("hidden");
    $("#sheet").innerHTML = "";
    document.body.classList.remove("sheet-open");
    state.sharedDetailId = null;
    state.recipePhoto = null;
    state.recipePhotoAction = "none";
    state.recipePhotoHadExisting = false;
    state.commentPhoto = null;
  }

  function openRecipeDetail(id) {
    const r = state.data && state.data.recipes.find((x) => x.id === id);
    if (!r) return;
    const roomBase = state.data.room.baseServings;
    openSheet(`${sheetHead(r.title)}
      <div class="sheet-body">
        ${lazyPhotoHtml(r.hasPhoto, `/recipes/${encodeURIComponent(r.id)}/photo`, "recipe-photo-lg", `${r.title} 완성 사진`)}
        ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
        <div class="recipe-meta">
          ${recipeCategoryBadgeHtml(r.category)}
          <span class="badge badge-servings">${r.baseServings}인분 → ${roomBase}인분</span>
          <span class="badge badge-votes">♥ ${r.votes.count}</span>
          ${r.isShared ? `<span class="badge badge-shared">공유 중${r.commentCount > 0 ? ` · 💬 ${r.commentCount}` : ""}</span>` : ""}
          ${r.forkedFromRoomName ? `<span class="badge badge-fork">출처: ${esc(r.forkedFromRoomName)} 방</span>` : ""}
        </div>
        ${warningsHtml(r)}
        ${ingredientTableHtml(r, roomBase)}
        ${r.steps ? `<h4 class="sheet-sub">조리 순서</h4><p class="steps-text">${esc(r.steps)}</p>` : ""}
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">닫기</button>
          <button type="button" class="secondary-btn" data-action="toggle-share-recipe" data-id="${r.id}">${r.isShared ? "공유 내리기" : "광장에 공유하기"}</button>
          <button type="button" class="primary-btn" data-action="edit-recipe" data-id="${r.id}">수정</button>
        </div>
      </div>`);
  }

  function openSharedRecipeDetail(id) {
    const r = (state.plaza || []).find((x) => x.id === id);
    if (!r) {
      toast("공유 레시피를 찾을 수 없어요. 목록을 새로 불러와 주세요.", "err");
      return;
    }
    state.sharedDetailId = id;
    state.commentPhoto = null;
    const roomBase = state.data.room.baseServings;
    const factorText = r.factor === 1 ? "그대로" : `×${fmtQty(r.factor)}`;
    openSheet(`${sheetHead(r.title)}
      <div class="sheet-body">
        <div class="recipe-meta">
          ${recipeCategoryBadgeHtml(r.category)}
          <span class="badge badge-room">🏠 ${esc(r.roomName)} 방</span>
          ${r.isMine ? `<span class="badge badge-me">우리 방</span>` : ""}
          <span class="badge badge-servings">${r.baseServings}인분 → ${roomBase}인분</span>
          <span class="badge badge-factor">${factorText}</span>
          ${r.forkedFromRoomName ? `<span class="badge badge-fork">출처: ${esc(r.forkedFromRoomName)} 방</span>` : ""}
        </div>
        ${lazyPhotoHtml(r.hasPhoto, `/shared-recipes/${encodeURIComponent(r.id)}/photo`, "recipe-photo-lg", `${r.title} 완성 사진`)}
        ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
        <h4 class="sheet-sub">재료 비교 — ${esc(r.roomName)} 방 ${r.baseServings}인분 ↔ 우리 집 ${roomBase}인분</h4>
        ${ingredientTableHtml(r, roomBase, `${r.roomName} 방 ${r.baseServings}인분`)}
        ${r.steps ? `<h4 class="sheet-sub">조리 방법·노하우</h4><p class="steps-text">${esc(r.steps)}</p>` : ""}
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">닫기</button>
          ${r.isMine ? "" : `<button type="button" class="primary-btn" data-action="import-shared-recipe" data-id="${r.id}">우리 방으로 가져오기</button>`}
        </div>
        <section class="comments-section">
          <h4 class="sheet-sub">댓글 <span id="comment-count">${r.commentCount}</span></h4>
          <div id="comment-list"><p class="muted comment-empty">댓글을 불러오는 중…</p></div>
          <form id="comment-form" class="comment-form" data-id="${r.id}" novalidate>
            <div class="comment-form-row">
              <input id="comment-input" maxlength="500" autocomplete="off" placeholder="댓글을 입력해 주세요" aria-label="댓글 내용">
              <button type="submit" class="primary-btn small">댓글 등록</button>
            </div>
            <p class="hint">댓글은 500자 이내로 입력해 주세요.</p>
            <div class="photo-pick-row">
              <label for="comment-photo" class="photo-pick-btn">📷 사진 첨부 (선택)</label>
              <input id="comment-photo" type="file" accept="image/*" class="photo-input" aria-label="댓글 사진 첨부">
              <button type="button" id="comment-photo-clear" class="secondary-btn small hidden" data-action="remove-comment-photo">사진 빼기</button>
            </div>
            <div id="comment-photo-preview" class="photo-preview-box hidden"></div>
          </form>
        </section>
      </div>`);
    loadSharedComments(id);
  }

  async function loadSharedComments(recipeId) {
    try {
      const res = await api("GET", `/shared-recipes/${recipeId}/comments`);
      if (state.sharedDetailId !== recipeId) return;
      renderSharedComments(recipeId, res.comments || []);
    } catch (e) {
      if (state.sharedDetailId !== recipeId) return;
      const box = $("#comment-list");
      if (box) box.innerHTML = `<p class="muted err-text">${esc(e.message || "댓글을 불러오지 못했어요.")}</p>`;
    }
  }

  function renderSharedComments(recipeId, comments) {
    const box = $("#comment-list");
    const countEl = $("#comment-count");
    if (countEl) countEl.textContent = String(comments.length);
    if (!box) return;
    if (!comments.length) {
      box.innerHTML = `<p class="muted comment-empty">아직 댓글이 없어요. 첫 댓글을 남겨 보세요.</p>`;
      return;
    }
    box.innerHTML = `<ul class="comment-list">${comments.map((c) => `<li class="comment-item">
        <div class="comment-head">
          <span class="comment-author">${esc(c.authorName)}</span>
          <span class="badge badge-room">${esc(c.roomName)} 방</span>
          <span class="comment-time">${esc(fmtDateTimeMin(c.createdAt))}</span>
          ${(c.isMine || c.canDelete) ? `<button type="button" class="text-btn danger-text comment-del" data-action="delete-shared-comment" data-recipe-id="${recipeId}" data-id="${c.id}">삭제</button>` : ""}
        </div>
        <p class="comment-content">${esc(c.content)}</p>
        ${lazyPhotoHtml(c.hasPhoto, `/shared-recipes/${encodeURIComponent(recipeId)}/comments/${encodeURIComponent(c.id)}/photo`, "comment-photo", `${c.authorName} 님의 조리 사진`)}
      </li>`).join("")}</ul>`;
    hydrateLazyPhotos(box);
  }

  function ingRowHtml(ing) {
    const i = ing || {};
    return `<div class="ing-row">
      <input class="ing-name" maxlength="30" placeholder="재료명" value="${esc(i.name ?? "")}" aria-label="재료명">
      <input class="ing-qty" type="number" inputmode="decimal" min="0" step="0.1" placeholder="수량" value="${i.qty ?? ""}" aria-label="수량">
      <input class="ing-unit" list="unit-list" maxlength="10" placeholder="단위" value="${esc(i.unit ?? "")}" aria-label="단위">
      <button type="button" class="ing-remove" data-action="remove-ing-row" aria-label="재료 줄 삭제">×</button>
    </div>`;
  }

  function openRecipeForm(recipe) {
    const isEdit = !!recipe;
    const r = recipe || { title: "", description: "", category: "한식", baseServings: 4, ingredients: [], steps: "" };
    const curCategory = recipeCategoryOf(r);
    const categoryOptions = recipeCategories().map((c) =>
      `<option value="${esc(c)}"${c === curCategory ? " selected" : ""}>${esc(recipeCategoryLabel(c))}</option>`).join("");
    const list = r.ingredients && r.ingredients.length ? r.ingredients : [{ name: "", qty: "", unit: "" }];
    const hasExistingPhoto = !!(isEdit && r.hasPhoto);
    state.recipePhoto = null;
    state.recipePhotoHadExisting = hasExistingPhoto;
    state.recipePhotoAction = hasExistingPhoto ? "keep" : "none";
    const existingPhotoHtml = hasExistingPhoto
      ? `${lazyPhotoHtml(true, `/recipes/${encodeURIComponent(r.id)}/photo`, "photo-preview-img", "기존 완성 사진 미리보기")}<span class="photo-size">지금 사진이에요. 바꾸지 않으면 그대로 유지돼요.</span>`
      : "";
    openSheet(`${sheetHead(isEdit ? "레시피 수정" : "새 레시피")}
      <form id="recipe-form" class="sheet-body" data-id="${isEdit ? r.id : ""}" novalidate>
        <label for="rf-title">메뉴 이름</label>
        <input id="rf-title" name="title" maxlength="50" value="${esc(r.title)}" placeholder="예: 떡볶이" required>
        <label for="rf-desc">한 줄 설명 (선택)</label>
        <input id="rf-desc" name="description" maxlength="200" value="${esc(r.description)}" placeholder="예: 아이들 간식">
        <label for="rf-category">음식 분류</label>
        <select id="rf-category" name="category">${categoryOptions}</select>
        <label for="rf-servings">원래 기준 인분</label>
        <div class="num-row"><input id="rf-servings" name="baseServings" type="number" inputmode="numeric" min="1" max="30" step="1" value="${r.baseServings}" required><span>인분</span></div>
        <fieldset class="ing-fieldset">
          <legend>재료 <span class="hint-inline">— 원래 기준 인분 양으로 적어 주세요</span></legend>
          <div id="ing-rows">${list.map(ingRowHtml).join("")}</div>
          <button type="button" class="secondary-btn small" data-action="add-ing-row">＋ 재료 추가</button>
        </fieldset>
        <div class="photo-field">
          <span class="field-label">완성 사진 (선택 · 자동 압축)</span>
          <div class="photo-pick-row">
            <label for="rf-photo" class="photo-pick-btn">📷 사진 선택</label>
            <input id="rf-photo" type="file" accept="image/*" class="photo-input" aria-label="완성 사진 선택">
            <button type="button" id="rf-photo-clear" class="secondary-btn small${hasExistingPhoto ? "" : " hidden"}" data-action="remove-recipe-photo">사진 빼기</button>
          </div>
          <p class="hint">사진은 고르는 순간 긴 변 900px 이하로 자동 압축돼요. 동영상은 올릴 수 없어요.</p>
          <div id="rf-photo-preview" class="photo-preview-box${hasExistingPhoto ? "" : " hidden"}">${existingPhotoHtml}</div>
        </div>
        <label for="rf-steps">조리 순서 (선택)</label>
        <textarea id="rf-steps" name="steps" rows="5" maxlength="2000" placeholder="1. …&#10;2. …">${esc(r.steps)}</textarea>
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">취소</button>
          <button type="submit" class="primary-btn">저장</button>
        </div>
      </form>`);
  }

  function openProposeSheet() {
    openSheet(`${sheetHead("먹고 싶은 메뉴 제안")}
      <form id="propose-form" class="sheet-body" novalidate>
        <label for="prop-title">먹고 싶은 메뉴 이름</label>
        <input id="prop-title" maxlength="50" placeholder="예: 떡볶이, 삼겹살" required>
        <label for="prop-desc">한 줄 설명 (선택)</label>
        <input id="prop-desc" maxlength="200" placeholder="예: 아이들 간식 메뉴">
        <label for="prop-servings">기준 인분 <span class="label-sub">— 재료를 적었다면 그 재료의 기준</span></label>
        <div class="num-row"><input id="prop-servings" type="number" inputmode="numeric" min="1" max="30" step="1" value="4" required><span>인분</span></div>
        <label for="prop-ingredients">재료 (선택, 한 줄에 하나)</label>
        <textarea id="prop-ingredients" rows="4" placeholder="예:&#10;떡 400 g&#10;고추장 2 큰술&#10;양파 1 개"></textarea>
        <p class="hint">재료를 적어 두면 인분 환산·알레르기 주의 표시·장보기 합산에 모두 쓰여요. 이름만 올려도 투표할 수 있어요.</p>
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">취소</button>
          <button type="submit" class="primary-btn">후보로 올리기</button>
        </div>
      </form>`);
  }

  function openAddMealSheet(day, slot) {
    const d = state.data;
    const sorted = [...d.recipes].sort((a, b) => (b.votes.count - a.votes.count) || a.title.localeCompare(b.title, "ko"));
    const list = sorted.map((r) => `<button type="button" class="pick-item" data-action="add-meal-pick" data-id="${r.id}" data-day="${day}" data-slot="${slot}">
        <span class="pick-main">
          <span class="pick-title">${esc(r.title)}</span>
          <span class="pick-meta">♥ ${r.votes.count}${r.ingredients.length ? "" : " · 재료 없음"}</span>
        </span>
        ${r.warnings.length ? `<span class="warn-chip">⚠ ${r.warnings.map((w) => esc(w.memberName)).join(", ")}</span>` : ""}
      </button>`).join("");
    openSheet(`${sheetHead(`${DAYS[day]}요일 ${SLOT_LABEL[slot]}에 넣을 메뉴`)}
      <div class="sheet-body"><div class="pick-list">${sorted.length ? list : '<div class="empty">메뉴가 없어요. 먼저 ‘메뉴 제안’으로 추가해 주세요.</div>'}</div></div>`);
  }

  function openEditMemberSheet(memberId) {
    const m = state.data.members.find((x) => x.id === memberId);
    if (!m) return;
    const owner = isOwner();
    if (!m.isMe && !owner) { toast("구성원 정보는 본인 또는 방장만 고칠 수 있어요.", "err"); return; }
    const pinSection = m.isMe ? `
      <div class="sheet-divider">
        <h4 class="sheet-sub">내 개인 비밀번호 바꾸기</h4>
        <form id="member-pin-form" data-id="${m.id}" novalidate>
          <label for="mf-current-pin">지금 개인 비밀번호 (숫자 4자리)</label>
          <input id="mf-current-pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="current-password" required>
          <label for="mf-new-pin">새 개인 비밀번호 (숫자 4자리)</label>
          <input id="mf-new-pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" required>
          <p class="hint">잊어버리면 방장에게 초기화를 요청해 주세요.</p>
          <button type="submit" class="secondary-btn">개인 비밀번호 변경</button>
        </form>
      </div>` : "";
    const ownerSection = owner ? `
      <div class="sheet-divider">
        <h4 class="sheet-sub">방장 관리</h4>
        <p class="hint">${m.hasPin === false ? "이 구성원은 아직 개인 비밀번호가 없어요. " : ""}개인 비밀번호를 잊어버렸으면 초기화해 주세요.</p>
        <div class="btn-row">
          <button type="button" class="secondary-btn small" data-action="reset-member-pin" data-id="${m.id}">개인 비밀번호 초기화</button>
          ${m.isMe ? "" : `<button type="button" class="danger-btn" data-action="kick-member" data-id="${m.id}">구성원 내보내기</button>`}
        </div>
      </div>` : "";
    openSheet(`${sheetHead(`${m.name} 구성원 수정`)}
      <div class="sheet-body">
      <form id="member-form" data-id="${m.id}" novalidate>
        <label for="mf-name">이름</label>
        <input id="mf-name" maxlength="20" value="${esc(m.name)}" required>
        <label for="mf-avoid">못 먹는 재료·알레르기 (쉼표로 구분)</label>
        <input id="mf-avoid" maxlength="200" value="${esc(m.avoid.join(", "))}" placeholder="예: 땅콩, 새우, 오이">
        <p class="hint">이 재료가 든 메뉴에는 ⚠ 주의 표시가 붙어요. 비슷한 말(계란=달걀, 닭=닭고기, 두부=콩)도 함께 찾아드려요. ${ALLERGY_NOTE}</p>
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">취소</button>
          <button type="submit" class="primary-btn">저장</button>
        </div>
      </form>
      ${pinSection}
      ${ownerSection}
      </div>`);
  }

  function openStorePickerSheet(itemId) {
    const d = state.data;
    const it = d.shopping.find((x) => x.id === itemId);
    if (!it) return;
    const autoRecs = d.stores.filter((s) => !s.categories.length || s.categories.includes(it.category));
    const autoRow = `<button type="button" class="pick-item" data-action="pick-item-store" data-id="${it.id}" data-store-id="">
        <span class="pick-main">
          <span class="pick-title">${autoRecs.length ? "자동 추천으로 두기" : "구매처 자동 (추천 없음)"}</span>
          <span class="pick-meta">${autoRecs.length ? `자동 추천: ${esc(autoRecs[0].name)}${autoRecs.length > 1 ? ` 외 ${autoRecs.length - 1}곳` : ""}` : "주력 품목에 맞는 단골 가게가 없어요"}</span>
        </span>
        ${!it.storeId ? '<span class="badge badge-me">지금 선택</span>' : ""}
      </button>`;
    const rows = d.stores.map((s) => `<button type="button" class="pick-item" data-action="pick-item-store" data-id="${it.id}" data-store-id="${s.id}">
        <span class="pick-main">
          <span class="pick-title">${esc(s.name)}</span>
          <span class="pick-meta">${esc(s.typeLabel)}${s.address ? ` · ${esc(s.address)}` : ""}</span>
        </span>
        ${it.storeId === s.id ? '<span class="badge badge-me">지금 선택</span>' : ""}
      </button>`).join("");
    openSheet(`${sheetHead("구매처 고르기")}
      <div class="sheet-body">
        <p class="sheet-lead"><strong>${esc(it.name)}</strong> <span class="muted">${esc(qtyLabel(it))}</span></p>
        <div class="pick-list">${autoRow}${rows}</div>
      </div>`);
  }

  function openPriceSheet(itemId) {
    const d = state.data;
    const it = d.shopping.find((x) => x.id === itemId);
    if (!it) { closeSheet(); return; }
    const stores = d.stores;
    const autoRec = !it.storeId ? (recommendStores(it, stores)[0] || null) : null;
    const storeOpts = stores.map((s) => `<option value="${s.id}"${it.storeId === s.id ? " selected" : ""}>${esc(s.name)}</option>`).join("");
    const designatedStore = it.storeId ? stores.find((s) => s.id === it.storeId) : null;
    const lp = it.lastPurchase;
    const last = lp
      ? `<p class="recent-purchase">최근 구매: ${lp.storeName ? `${esc(lp.storeName)} ` : ""}${won(lp.price)}${lp.quantityLabel ? ` / ${esc(lp.quantityLabel)}` : ""} · ${fmtDateTime(lp.recordedAt)}</p>`
      : "";
    openSheet(`${sheetHead("가격·구매처 입력")}
      <form id="price-form" class="sheet-body" data-id="${it.id}" novalidate>
        <p class="sheet-lead"><strong>${esc(it.name)}</strong> <span class="muted">${esc(qtyLabel(it))} · ${esc(it.categoryLabel)}</span></p>
        ${last}
        <label for="pf-est">예상 가격 (원)</label>
        <input id="pf-est" type="number" inputmode="numeric" min="0" step="100" value="${it.estimatedPrice ?? ""}" placeholder="예: 18900">
        <label for="pf-paid">실제 구매 가격 (원) <span class="label-sub">— 구매했을 때만</span></label>
        <input id="pf-paid" type="number" inputmode="numeric" min="0" step="100" value="${it.purchasedPrice ?? ""}" placeholder="구매 후 입력">
        <label for="pf-note">단위 메모 (선택)</label>
        <input id="pf-note" maxlength="20" value="${esc(it.unitNote)}" placeholder="예: 1kg, 30구 1판">
        <label for="pf-store">구매처 (단골 가게)</label>
        <select id="pf-store">
          <option value="">${autoRec ? "선택 안 함 (자동 추천)" : "선택 안 함"}</option>
          ${storeOpts}
        </select>
        ${designatedStore ? `<p class="hint">지금 지정된 구매처: ${esc(designatedStore.name)}</p>` : autoRec ? `<p class="hint">자동 추천 구매처: ${esc(autoRec.name)}</p>` : ""}
        <label class="check-label"><input id="pf-bought" type="checkbox"${it.status === "bought" ? " checked" : ""}> 구매 완료로 표시</label>
        <p class="hint">저장한 실제 구매가와 구매처는 ‘최근 구매가’로 기억해 두었다가, 다음에 같은 재료가 장보기에 생기면 예상 가격과 구매처로 자동으로 불러와요.</p>
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="open-price-history" data-id="${it.id}" data-name="${esc(it.name)}">가격 이력</button>
          <button type="submit" class="primary-btn">저장</button>
        </div>
      </form>`);
  }

  async function openPriceHistorySheet(itemId, name) {
    openSheet(`${sheetHead(`‘${name}’ 가격 이력`)}<div class="sheet-body"><p class="muted">불러오는 중…</p></div>`);
    try {
      const res = await api("GET", `/shopping/price-history?name=${encodeURIComponent(name)}`);
      const byStoreHtml = res.byStore.length
        ? `<table class="history-table">
            <thead><tr><th>구매처</th><th>최근 가격</th><th>최저가</th><th>기록</th></tr></thead>
            <tbody>${res.byStore.map((b) => `<tr>
              <td>${esc(b.storeName)}</td>
              <td><strong>${won(b.latestPrice)}</strong>${b.quantityLabel ? `<span class="muted"> / ${esc(b.quantityLabel)}</span>` : ""}</td>
              <td>${won(b.minPrice)}</td>
              <td>${b.count}회</td>
            </tr>`).join("")}</tbody>
          </table>`
        : `<div class="empty">아직 가격 기록이 없어요.<br>가격을 입력하거나 ‘구매 완료’로 표시하면 여기에 쌓여요.</div>`;
      const recordsHtml = res.records.length
        ? `<h4 class="sheet-sub">최근 기록</h4>
           <ul class="history-list">${res.records.slice(0, 20).map((r) => `<li>
             <span class="history-date">${fmtDateTime(r.recordedAt)}</span>
             <span class="history-store">${esc(r.storeName || "구매처 미지정")}</span>
             <span class="history-price">${won(r.price)}${r.quantityLabel ? ` <span class="muted">/ ${esc(r.quantityLabel)}</span>` : ""}</span>
           </li>`).join("")}</ul>`
        : "";
      openSheet(`${sheetHead(`‘${name}’ 가격 이력`)}
        <div class="sheet-body">
          <p class="hint">우리 집이 기록한 가격만 모아 보여 드려요. 가게별로 비교해 보고 더 싼 곳을 골라 보세요.</p>
          ${byStoreHtml}
          ${recordsHtml}
          <div class="sheet-actions">
            <button type="button" class="secondary-btn" data-action="open-price" data-id="${itemId}">가격 입력으로 돌아가기</button>
            <button type="button" class="primary-btn" data-action="close-sheet">닫기</button>
          </div>
        </div>`);
    } catch (e) {
      if (state.view !== "app") return;
      openSheet(`${sheetHead(`‘${name}’ 가격 이력`)}
        <div class="sheet-body">
          <div class="empty">${esc(e.message || "가격 이력을 불러오지 못했어요.")}</div>
          <div class="sheet-actions"><button type="button" class="primary-btn" data-action="close-sheet">닫기</button></div>
        </div>`);
    }
  }

  function openStoreForm(store) {
    const d = state.data;
    const isEdit = !!store;
    const s = store || { name: "", type: "local_mart", categories: [], hours: "", memo: "", address: "" };
    const typeOpts = d.storeTypes.map((t) => `<option value="${t.key}"${s.type === t.key ? " selected" : ""}>${esc(t.label)}</option>`).join("");
    const catBoxes = d.categories.map((c) => `<label class="check-chip"><input type="checkbox" class="store-cat" value="${c.key}"${s.categories.includes(c.key) ? " checked" : ""}> ${esc(c.label)}</label>`).join("");
    openSheet(`${sheetHead(isEdit ? "단골 가게 수정" : "단골 가게 추가")}
      <form id="store-form" class="sheet-body" data-id="${isEdit ? s.id : ""}" novalidate>
        <label for="store-name">가게 이름</label>
        <input id="store-name" maxlength="30" value="${esc(s.name)}" placeholder="예: 서종시장, 하나로마트" required>
        <label for="store-type">유형</label>
        <select id="store-type">${typeOpts}</select>
        <fieldset class="chip-fieldset">
          <legend>주력 품목 <span class="hint-inline">— 고르지 않으면 모든 품목을 취급하는 곳으로 봐요</span></legend>
          <div class="check-chips">${catBoxes}</div>
        </fieldset>
        <label for="store-hours">영업시간 (선택)</label>
        <input id="store-hours" maxlength="60" value="${esc(s.hours)}" placeholder="예: 매일 08:00~21:00">
        <label for="store-address">주소 (선택)</label>
        <input id="store-address" maxlength="100" value="${esc(s.address)}" placeholder="예: 양평군 서종면 …">
        <label for="store-memo">메모 (선택)</label>
        <input id="store-memo" maxlength="100" value="${esc(s.memo)}" placeholder="예: 주차 가능, 카드만">
        <div class="sheet-actions">
          <button type="button" class="secondary-btn" data-action="close-sheet">취소</button>
          <button type="submit" class="primary-btn">${isEdit ? "수정 저장" : "등록"}</button>
        </div>
      </form>`);
  }

  function showRoomCreatedSheet(room) {
    openSheet(`<div class="sheet-body created-box">
      <p class="created-lead">🎉 방이 만들어졌어요!</p>
      <p class="hint">가족에게 이 방 코드를 알려 주세요.</p>
      <div class="code-box big"><span class="room-code">${esc(room.code)}</span></div>
      <div class="btn-row center">
        <button type="button" class="secondary-btn small" data-action="copy-code">코드 복사</button>
        <button type="button" class="secondary-btn small" data-action="copy-invite">초대 문구 복사</button>
      </div>
      <p class="hint">초대 문구를 복사해 가족에게 보내면, 링크를 열어 이름과 내 개인 비밀번호(숫자 4자리)를 정하고 바로 들어올 수 있어요.</p>
      <button type="button" class="primary-btn" data-action="close-sheet">시작하기</button>
    </div>`);
  }

  // ============================================================
  // 폼 읽기 도우미
  // ============================================================
  function collectIngredients(form) {
    const rows = $$(".ing-row", form);
    const items = [];
    for (const row of rows) {
      const name = row.querySelector(".ing-name").value.trim();
      const qtyRaw = row.querySelector(".ing-qty").value.trim();
      const unit = row.querySelector(".ing-unit").value.trim();
      if (!name && !qtyRaw && !unit) continue;
      if (!name) throw new UserError("재료 이름을 적어 주세요.");
      const qty = Number(qtyRaw);
      if (!qtyRaw || !isFinite(qty) || qty <= 0) throw new UserError(`‘${name}’ 재료의 수량을 0보다 큰 숫자로 적어 주세요.`);
      items.push({ name, qty, unit });
    }
    return items;
  }

  function parseIngredientLines(text) {
    const items = [];
    const bad = [];
    for (const raw of String(text || "").split(/\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = line.match(/^(.+?)\s+([0-9]+(?:\.[0-9]+)?)\s*(.*)$/);
      if (!m || !m[1].trim()) { bad.push(line); continue; }
      const qty = Number(m[2]);
      if (!(qty > 0)) { bad.push(line); continue; }
      items.push({ name: m[1].trim().slice(0, 30), qty, unit: m[3].trim().slice(0, 10) });
    }
    return { items, bad };
  }

  // ============================================================
  // 폼 제출 처리
  // ============================================================
  const FORM_HANDLERS = {
    "join-form": async () => {
      const code = normalizeCodeInput($("#join-code").value);
      if (code.length !== 6) throw new UserError("방 코드는 영문·숫자 6자리예요. 방장에게 받은 코드를 확인해 주세요.");
      const name = $("#join-name").value.trim();
      if (!name) throw new UserError("내 이름을 입력해 주세요.");
      const pin = readPin("#join-pin", "내 개인 비밀번호");
      const payload = { code, name, pin };
      const pw = $("#join-password").value;
      if (pw) payload.password = pw;
      const avoid = parseAvoidInput($("#join-avoid").value);
      if (avoid.length) payload.avoid = avoid;
      const res = await api("POST", "/join", payload);
      localStorage.setItem("fmb_last_code", res.room.code);
      state.view = "app";
      state.tab = "plan";
      state.weekStart = null;
      state.nearby = null;
      await refresh();
      toast(res.isNew ? `${res.me.name}님, 환영해요! 새 구성원으로 등록했어요.` : `${res.me.name}님, 다시 오셨네요!`);
    },

    "create-form": async () => {
      const roomName = $("#create-room-name").value.trim();
      if (!roomName) throw new UserError("방 이름을 입력해 주세요.");
      const baseServings = Number($("#create-servings").value);
      if (!Number.isInteger(baseServings) || baseServings < 1 || baseServings > 30) throw new UserError("기준 인분은 1~30 사이 숫자로 입력해 주세요.");
      const name = $("#create-name").value.trim();
      if (!name) throw new UserError("내 이름을 입력해 주세요.");
      const pin = readPin("#create-pin", "내 개인 비밀번호");
      const payload = { roomName, baseServings, name, pin };
      const region = $("#create-region").value.trim();
      if (region) payload.region = region;
      const pw = $("#create-password").value;
      if (pw) payload.password = pw;
      const avoid = parseAvoidInput($("#create-avoid").value);
      if (avoid.length) payload.avoid = avoid;
      const res = await api("POST", "/rooms", payload);
      localStorage.setItem("fmb_last_code", res.room.code);
      state.view = "app";
      state.tab = "plan";
      state.weekStart = null;
      state.nearby = null;
      await refresh();
      showRoomCreatedSheet(res.room);
    },

    "propose-form": async () => {
      const title = $("#prop-title").value.trim();
      if (!title) throw new UserError("먹고 싶은 메뉴 이름을 입력해 주세요.");
      const description = $("#prop-desc").value.trim();
      const baseServings = Number($("#prop-servings").value);
      if (!Number.isInteger(baseServings) || baseServings < 1 || baseServings > 30) throw new UserError("기준 인분은 1~30 사이 숫자로 입력해 주세요.");
      const { items, bad } = parseIngredientLines($("#prop-ingredients").value);
      if (bad.length) throw new UserError(`재료 줄을 알아보지 못했어요: “${bad[0]}” — ‘재료명 수량 단위’ 형식으로 적어 주세요. (예: 떡 400 g)`);
      const res = await api("POST", "/recipes", { title, description, baseServings, ingredients: items, steps: "" });
      try { await api("POST", `/recipes/${res.recipe.id}/vote`, { weekStart: state.data.weekStart }); } catch { /* 투표 실패해도 제안은 유지 */ }
      closeSheet();
      await refresh();
      toast(`‘${title}’ 메뉴를 후보에 올리고 ♥ 투표했어요.`);
    },

    "recipe-form": async (form) => {
      const id = form.dataset.id;
      const title = form.querySelector('[name="title"]').value.trim();
      if (!title) throw new UserError("메뉴 이름을 입력해 주세요.");
      const description = form.querySelector('[name="description"]').value.trim();
      const category = form.querySelector('[name="category"]').value;
      const baseServings = Number(form.querySelector('[name="baseServings"]').value);
      if (!Number.isInteger(baseServings) || baseServings < 1 || baseServings > 30) throw new UserError("원래 기준 인분은 1~30 사이 숫자로 입력해 주세요.");
      const ingredients = collectIngredients(form);
      const steps = form.querySelector('[name="steps"]').value.trim();
      if (state.photoBusy) await state.photoBusy;
      const payload = { title, description, category, baseServings, ingredients, steps };
      if (state.recipePhotoAction === "replace" && state.recipePhoto) payload.photoData = state.recipePhoto;
      else if (state.recipePhotoAction === "remove") payload.photoData = null;
      else if (!id) payload.photoData = null;
      // 기존 사진을 바꾸지 않았으면 photoData를 보내지 않아 기존 사진이 유지됩니다.
      if (id) {
        await api("PATCH", `/recipes/${id}`, payload);
        photoCache.delete(`/recipes/${id}/photo`);
        photoCache.delete(`/shared-recipes/${id}/photo`);
      } else await api("POST", "/recipes", payload);
      closeSheet();
      await refresh();
      toast(id ? "레시피를 수정했어요." : "새 레시피를 추가했어요.");
    },

    "comment-form": async (form) => {
      const id = form.dataset.id;
      const input = $("#comment-input");
      const content = input ? input.value.trim() : "";
      if (!content) throw new UserError("댓글 내용을 입력해 주세요.");
      if ([...content].length > 500) throw new UserError("댓글은 500자 이내로 입력해 주세요.");
      if (state.photoBusy) await state.photoBusy;
      await api("POST", `/shared-recipes/${id}/comments`, { content, photoData: state.commentPhoto || null });
      if (input) input.value = "";
      setCommentPhoto(null);
      const fileInput = $("#comment-photo");
      if (fileInput) fileInput.value = "";
      if (state.sharedDetailId === id) {
        try {
          const res = await api("GET", `/shared-recipes/${id}/comments`);
          renderSharedComments(id, res.comments || []);
        } catch { /* 목록은 새로고침 때 다시 불러온다 */ }
      }
      await loadSharedRecipes();
      toast("댓글을 남겼어요.");
    },

    "member-form": async (form) => {
      const id = form.dataset.id;
      const name = $("#mf-name").value.trim();
      if (!name) throw new UserError("이름을 입력해 주세요.");
      const avoid = parseAvoidInput($("#mf-avoid").value);
      await api("PATCH", `/members/${id}`, { name, avoid });
      closeSheet();
      await refresh();
      toast("구성원 정보를 저장했어요.");
    },

    "member-pin-form": async (form) => {
      const id = form.dataset.id;
      const currentPin = readPin("#mf-current-pin", "지금 개인 비밀번호");
      const pin = readPin("#mf-new-pin", "새 개인 비밀번호");
      if (pin === currentPin) throw new UserError("새 개인 비밀번호는 지금 번호와 다르게 정해 주세요.");
      await api("PATCH", `/members/${id}`, { pin, currentPin });
      closeSheet();
      await refresh();
      toast("내 개인 비밀번호를 바꿨어요. 다음 입장 때 새 번호를 입력해 주세요.");
    },

    "manual-shop-form": async () => {
      const name = $("#manual-name").value.trim();
      if (!name) throw new UserError("추가할 항목 이름을 입력해 주세요.");
      const payload = { weekStart: state.data.weekStart, name };
      const qtyRaw = $("#manual-qty").value.trim();
      if (qtyRaw) {
        const q = Number(qtyRaw);
        if (!(q > 0)) throw new UserError("수량은 0보다 큰 숫자로 입력해 주세요.");
        payload.qty = q;
      }
      const unit = $("#manual-unit").value.trim();
      if (unit) payload.unit = unit;
      const note = $("#manual-note").value.trim();
      if (note) payload.unitNote = note;
      const priceRaw = $("#manual-price").value.trim();
      if (priceRaw) {
        const p = Number(priceRaw);
        if (!Number.isInteger(p) || p < 0) throw new UserError("예상 가격은 원 단위 숫자로 입력해 주세요.");
        payload.estimatedPrice = p;
      }
      await api("POST", "/shopping/items", payload);
      await refresh();
      toast(`‘${name}’ 항목을 추가했어요.`);
    },

    "price-form": async (form) => {
      const id = form.dataset.id;
      const item = state.data.shopping.find((i) => i.id === id);
      const payload = {};
      const estRaw = $("#pf-est").value.trim();
      if (estRaw === "") payload.estimatedPrice = null;
      else {
        const p = Number(estRaw);
        if (!Number.isInteger(p) || p < 0) throw new UserError("예상 가격은 0원 이상의 원 단위 숫자로 입력해 주세요.");
        payload.estimatedPrice = p;
      }
      const paidRaw = $("#pf-paid").value.trim();
      if (paidRaw === "") payload.purchasedPrice = null;
      else {
        const p = Number(paidRaw);
        if (!Number.isInteger(p) || p < 0) throw new UserError("구매 가격은 0원 이상의 원 단위 숫자로 입력해 주세요.");
        payload.purchasedPrice = p;
      }
      payload.unitNote = $("#pf-note").value.trim();
      payload.storeId = $("#pf-store").value || null;
      const checked = $("#pf-bought").checked;
      if (checked) payload.status = "bought";
      else if (item && item.status === "bought") payload.status = "todo";
      const res = await api("PATCH", `/shopping/items/${id}`, payload);
      closeSheet();
      await refresh();
      toast(res.historyRecorded ? "가격을 저장하고 구매 이력에 남겼어요." : "가격 정보를 저장했어요.");
    },

    "room-name-form": async () => {
      const v = $("#room-name-input").value.trim();
      if (!v) throw new UserError("방 이름을 입력해 주세요.");
      await api("PATCH", "/room", { name: v });
      await refresh();
      toast("방 이름을 바꿨어요.");
    },

    "room-region-form": async () => {
      const v = $("#room-region-input").value.trim();
      await api("PATCH", "/room", { region: v });
      state.nearby = null;
      await refresh();
      toast(v ? `우리 동네를 ‘${v}’로 저장했어요.` : "우리 동네 설정을 비웠어요.");
    },

    "base-servings-form": async () => {
      const n = Number($("#base-servings-input").value);
      if (!Number.isInteger(n) || n < 1 || n > 30) throw new UserError("기준 인분은 1~30 사이 숫자로 입력해 주세요.");
      await api("PATCH", "/room", { baseServings: n });
      await refresh();
      toast(`기준 인분을 ${n}인분으로 바꿨어요. 레시피·장보기에 바로 반영됐어요.`);
    },

    "room-pass-form": async () => {
      const pw = $("#room-pass-input").value;
      if (pw.trim().length < 4) throw new UserError("방 비밀번호는 4자 이상으로 정해 주세요.");
      await api("PATCH", "/room", { password: pw });
      await refresh();
      toast("방 비밀번호를 저장했어요.");
    },

    "store-form": async (form) => {
      const id = form.dataset.id;
      const name = $("#store-name").value.trim();
      if (!name) throw new UserError("가게 이름을 입력해 주세요.");
      const payload = {
        name,
        type: $("#store-type").value,
        categories: $$(".store-cat", form).filter((c) => c.checked).map((c) => c.value),
        hours: $("#store-hours").value.trim(),
        address: $("#store-address").value.trim(),
        memo: $("#store-memo").value.trim(),
      };
      if (id) await api("PATCH", `/stores/${id}`, payload);
      else await api("POST", "/stores", payload);
      closeSheet();
      await refresh();
      toast(id ? "단골 가게 정보를 수정했어요." : "단골 가게를 등록했어요.");
    },
  };

  document.addEventListener("submit", async (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const handler = FORM_HANDLERS[form.id];
    if (!handler) return;
    e.preventDefault();
    if (form.dataset.busy === "1") return;
    form.dataset.busy = "1";
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await handler(form);
    } catch (err) {
      if (err instanceof UserError || err instanceof ApiError) toast(err.message, "err");
      else { console.error(err); toast("문제가 생겼어요. 잠시 후 다시 시도해 주세요.", "err"); }
    } finally {
      form.dataset.busy = "";
      if (submitBtn && document.body.contains(submitBtn)) submitBtn.disabled = false;
    }
  });

  // ============================================================
  // 클릭 동작
  // ============================================================
  document.addEventListener("click", async (e) => {
    if (e.target && e.target.id === "sheet-backdrop") { closeSheet(); return; }
    const el = e.target.closest("[data-action]");
    if (!el) return;
    if (el.tagName === "SELECT") return;
    const action = el.dataset.action;

    switch (action) {
      case "auth-tab":
        state.authTab = el.dataset.tab;
        renderAuthTabs();
        return;

      case "calc-servings": {
        const adults = Math.max(0, Number($("#calc-adults").value) || 0);
        const kids = Math.max(0, Number($("#calc-kids").value) || 0);
        const total = Math.max(1, Math.min(30, Math.round(adults + kids * 0.7)));
        $("#create-servings").value = String(total);
        toast(`어른 ${adults}명 + 아이 ${kids}명(×0.7) → ${total}인분으로 채웠어요.`);
        return;
      }

      case "tab":
        state.tab = el.dataset.tab;
        closeSheet();
        renderApp();
        window.scrollTo({ top: 0 });
        return;

      case "week-prev":
      case "week-next":
      case "week-today":
        await attempt(async () => {
          if (action === "week-today") state.weekStart = mondayOfStr(todayStr());
          else state.weekStart = addDaysStr(state.weekStart, action === "week-prev" ? -7 : 7);
          await refresh();
        });
        return;

      case "copy-code": {
        const ok = await copyText(state.data.room.code);
        toast(ok ? "방 코드를 복사했어요." : "복사하지 못했어요. 코드를 길게 눌러 복사해 주세요.", ok ? "ok" : "err");
        return;
      }
      case "copy-invite": {
        const r = state.data.room;
        const text = `[우리집 식탁] ‘${r.name}’에 초대해요!\n아래 링크를 열어 이름과 내 개인 비밀번호(숫자 4자리)를 정하면 들어올 수 있어요.\n${inviteUrl(r.code)}\n방 코드: ${r.code}`;
        const ok = await copyText(text);
        toast(ok ? "초대 문구를 복사했어요. 가족에게 붙여 넣어 보내세요." : "복사하지 못했어요.", ok ? "ok" : "err");
        return;
      }

      case "open-add-meal":
        openAddMealSheet(Number(el.dataset.day), el.dataset.slot);
        return;

      case "add-meal-pick": {
        const day = Number(el.dataset.day);
        const slot = el.dataset.slot;
        const recipe = state.data.recipes.find((r) => r.id === el.dataset.id);
        await attempt(async () => {
          await api("POST", "/meal-plans", { weekStart: state.data.weekStart, dayOfWeek: day, slot, recipeId: el.dataset.id });
          closeSheet();
          await refresh();
          toast(`${recipe ? `‘${recipe.title}’을 ` : ""}${DAYS[day]}요일 ${SLOT_LABEL[slot]}에 넣었어요.`);
        });
        return;
      }

      case "quick-place": {
        const day = Number(el.dataset.day);
        const slot = state.quickSlot;
        const recipe = state.data.recipes.find((r) => r.id === el.dataset.id);
        await attempt(async () => {
          await api("POST", "/meal-plans", { weekStart: state.data.weekStart, dayOfWeek: day, slot, recipeId: el.dataset.id });
          await refresh();
          toast(`${recipe ? `‘${recipe.title}’을 ` : ""}${DAYS[day]}요일 ${SLOT_LABEL[slot]}에 넣었어요.`);
        });
        return;
      }

      case "remove-plan":
        await attempt(async () => {
          await api("DELETE", `/meal-plans/${el.dataset.id}`);
          await refresh();
          toast("식단에서 뺐어요.");
        });
        return;

      case "open-recipe":
        openRecipeDetail(el.dataset.id);
        return;

      case "recipes-view":
        state.recipesView = el.dataset.view === "plaza" ? "plaza" : "mine";
        if (state.recipesView === "plaza") state.plazaStale = true;
        renderApp();
        return;

      case "recipe-category": {
        const cat = el.dataset.category || "전체";
        if (el.dataset.target === "plaza") {
          state.plazaCategory = cat;
          state.plaza = null; // 분류가 바뀌면 이전 목록을 비우고 새로 불러온다
          state.plazaError = "";
          state.plazaLoading = false;
          renderApp();
        } else {
          state.recipeCategory = cat;
          renderApp();
        }
        return;
      }

      case "toggle-share-recipe": {
        const r = state.data.recipes.find((x) => x.id === el.dataset.id);
        if (!r) return;
        await attempt(async () => {
          const res = await api("POST", `/recipes/${r.id}/share`, {});
          state.plazaStale = true;
          await refresh();
          if (!$("#sheet-backdrop").classList.contains("hidden")) {
            if (state.data.recipes.some((x) => x.id === r.id)) openRecipeDetail(r.id);
            else closeSheet();
          }
          toast(res.shared ? `‘${r.title}’을(를) 모두의 레시피 광장에 공유했어요.` : `‘${r.title}’ 공유를 내렸어요.`);
        });
        return;
      }

      case "open-shared-recipe":
        openSharedRecipeDetail(el.dataset.id);
        return;

      case "import-shared-recipe":
        await attempt(async () => {
          const res = await api("POST", `/shared-recipes/${el.dataset.id}/import`, {});
          closeSheet();
          await refresh();
          toast(`‘${res.recipe.title}’을(를) 우리 방 레시피로 가져왔어요. 이제 자유롭게 고칠 수 있어요.`);
        });
        return;

      case "delete-shared-comment": {
        const recipeId = el.dataset.recipeId;
        const commentId = el.dataset.id;
        if (!window.confirm("이 댓글을 삭제할까요?")) return;
        await attempt(async () => {
          await api("DELETE", `/shared-recipes/${recipeId}/comments/${commentId}`);
          photoCache.delete(`/shared-recipes/${recipeId}/comments/${commentId}/photo`);
          if (state.sharedDetailId === recipeId) {
            const res = await api("GET", `/shared-recipes/${recipeId}/comments`);
            renderSharedComments(recipeId, res.comments || []);
          }
          await loadSharedRecipes();
          toast("댓글을 삭제했어요.");
        });
        return;
      }

      case "toggle-vote":
        await attempt(async () => {
          await api("POST", `/recipes/${el.dataset.id}/vote`, { weekStart: state.data.weekStart });
          await refresh();
        });
        return;

      case "copy-previous-week": {
        if (!window.confirm("바로 앞 주의 식단을 지금 보고 있는 주로 복사할까요?")) return;
        await attempt(async () => {
          const res = await api("POST", "/meal-plans/copy-previous-week", { weekStart: state.data.weekStart });
          await refresh();
          const n = res && (res.copied ?? res.copiedCount ?? res.count ?? res.added);
          toast(typeof n === "number" ? `지난주 식단 ${n}개를 복사했어요.` : "지난주 식단을 복사했어요.");
        });
        return;
      }

      case "share-shopping": {
        const d = state.data;
        const todo = d.shopping.filter((it) => it.status === "todo");
        if (!todo.length) { toast("공유할 ‘살 것’ 항목이 없어요.", "err"); return; }
        const lines = todo.map((it) => {
          const designated = it.storeId ? d.stores.find((x) => x.id === it.storeId) : null;
          const auto = d.stores.filter((x) => !x.categories.length || x.categories.includes(it.category))[0];
          const store = designated || auto || null;
          const qty = qtyLabel(it);
          const parts = [`- ${it.name}${qty ? ` ${qty}` : ""}${it.unitNote ? ` (${it.unitNote})` : ""}`];
          if (it.estimatedPrice !== null && it.estimatedPrice !== undefined) parts.push(`예상 ${won(it.estimatedPrice)}`);
          if (store) parts.push(store.name);
          return parts.join(" · ");
        });
        const text = `[우리집 식탁] ${d.room.name} 장보기 (${weekLabel(d.weekStart)})\n살 것 ${todo.length}개\n${lines.join("\n")}`;
        if (navigator.share) {
          try { await navigator.share({ title: "우리집 식탁 장보기", text }); }
          catch (err) { if (!err || err.name !== "AbortError") toast("공유하지 못했어요. 다시 시도해 주세요.", "err"); }
        } else {
          const ok = await copyText(text);
          toast(ok ? "장보기 목록을 복사했어요. 가족에게 붙여 넣어 보내세요." : "복사하지 못했어요.", ok ? "ok" : "err");
        }
        return;
      }

      case "reset-member-pin": {
        const m = state.data.members.find((x) => x.id === el.dataset.id);
        if (!m) return;
        if (!window.confirm(`‘${m.name}’ 님의 개인 비밀번호를 초기화할까요?`)) return;
        await attempt(async () => {
          await api("PATCH", `/members/${m.id}`, { resetPin: true });
          closeSheet();
          await refresh();
          toast(`‘${m.name}’ 님의 개인 비밀번호를 초기화했어요. 본인에게 알려 주세요.`);
        });
        return;
      }

      case "kick-member": {
        const m = state.data.members.find((x) => x.id === el.dataset.id);
        if (!m) return;
        if (!window.confirm(`‘${m.name}’ 님을 방에서 내보낼까요?\n내보낸 뒤에는 다시 초대해야 들어올 수 있어요.`)) return;
        await attempt(async () => {
          await api("DELETE", `/members/${m.id}`);
          closeSheet();
          await refresh();
          toast(`‘${m.name}’ 님을 내보냈어요.`);
        });
        return;
      }

      case "delete-room": {
        const room = state.data.room;
        const confirmCode = normalizeCodeInput($("#delete-room-code") ? $("#delete-room-code").value : "");
        if (confirmCode !== room.code) { toast(`방을 삭제하려면 방 코드 ${room.code}를 정확히 입력해 주세요.`, "err"); return; }
        if (!window.confirm(`‘${room.name}’ 방을 정말 삭제할까요?\n식단·레시피·장보기·구성원 정보가 모두 사라지고 되돌릴 수 없어요.`)) return;
        await attempt(async () => {
          await api("DELETE", "/room", { confirmCode });
          localStorage.removeItem("fmb_last_code");
          photoCache.clear();
          state.authTab = "create";
          showAuth();
          if ($("#join-code")) $("#join-code").value = "";
          state.previewCode = null;
          toast("방을 삭제했어요.");
        });
        return;
      }

      case "open-propose":
        openProposeSheet();
        return;

      case "open-recipe-form":
        openRecipeForm(null);
        return;

      case "edit-recipe": {
        const r = state.data.recipes.find((x) => x.id === el.dataset.id);
        if (r) openRecipeForm(r);
        return;
      }

      case "delete-recipe": {
        const r = state.data.recipes.find((x) => x.id === el.dataset.id);
        if (!r) return;
        if (!window.confirm(`‘${r.title}’ 메뉴를 삭제할까요?\n이번 주 식단과 투표에서도 함께 빠져요.`)) return;
        await attempt(async () => {
          await api("DELETE", `/recipes/${r.id}`);
          photoCache.delete(`/recipes/${r.id}/photo`);
          photoCache.delete(`/shared-recipes/${r.id}/photo`);
          closeSheet();
          await refresh();
          toast("메뉴를 삭제했어요.");
        });
        return;
      }

      case "add-ing-row": {
        const box = $("#ing-rows");
        if (box) {
          box.insertAdjacentHTML("beforeend", ingRowHtml(null));
          const inputs = $$(".ing-row .ing-name", box);
          if (inputs.length) inputs[inputs.length - 1].focus();
        }
        return;
      }

      case "remove-ing-row": {
        const row = el.closest(".ing-row");
        if (!row) return;
        const box = $("#ing-rows");
        if (box && $$(".ing-row", box).length <= 1) {
          $$("input", row).forEach((i) => { i.value = ""; });
        } else {
          row.remove();
        }
        return;
      }

      case "remove-recipe-photo": {
        state.recipePhoto = null;
        state.recipePhotoAction = state.recipePhotoHadExisting ? "remove" : "none";
        const box = $("#rf-photo-preview");
        if (box) { box.classList.add("hidden"); box.innerHTML = ""; }
        const clearBtn = $("#rf-photo-clear");
        if (clearBtn) clearBtn.classList.add("hidden");
        const input = $("#rf-photo");
        if (input) input.value = "";
        return;
      }

      case "remove-comment-photo": {
        setCommentPhoto(null);
        const input = $("#comment-photo");
        if (input) input.value = "";
        return;
      }

      case "close-sheet":
        closeSheet();
        return;

      case "shop-generate":
        await attempt(async () => {
          const res = await api("POST", "/shopping/generate", { weekStart: state.data.weekStart });
          await refresh();
          const s = res.summary;
          if (s.dishCount === 0) toast("이번 주 식단에 배치된 메뉴가 없어요. 식단 탭에서 메뉴를 먼저 배치해 주세요.", "err");
          else toast(`메뉴 ${s.recipeCount}개(${s.dishCount}끼) → 재료 ${s.itemCount}개로 합산했어요. (새 ${s.added} · 갱신 ${s.updated} · 정리 ${s.removed})`);
        });
        return;

      case "shop-view":
        state.shopView = el.dataset.view;
        renderApp();
        return;

      case "shop-status":
        await attempt(async () => {
          const status = el.dataset.status;
          const res = await api("PATCH", `/shopping/items/${el.dataset.id}`, { status });
          await refresh();
          if (status === "bought" && res.historyRecorded) toast("구매 완료! 이 가격을 최근 구매가로 기억해 둘게요.");
          else if (status === "bought") toast("구매 완료로 표시했어요.");
          else if (status === "have") toast("‘집에 있음’으로 옮겼어요. 장보기에서 제외돼요.");
          else toast("‘살 것’으로 되돌렸어요.");
        });
        return;

      case "shop-clear": {
        if (!window.confirm("이번 주 장보기 목록을 모두 비울까요?\n가격 기록(구매 이력)은 그대로 남아요.")) return;
        await attempt(async () => {
          await api("POST", "/shopping/clear", { weekStart: state.data.weekStart });
          await refresh();
          toast("이번 주 장보기 목록을 비웠어요.");
        });
        return;
      }

      case "delete-shop": {
        const it = state.data.shopping.find((x) => x.id === el.dataset.id);
        if (!window.confirm(`‘${it ? it.name : "이 항목"}’을(를) 장보기 목록에서 지울까요?`)) return;
        await attempt(async () => {
          await api("DELETE", `/shopping/items/${el.dataset.id}`);
          await refresh();
          toast("항목을 지웠어요.");
        });
        return;
      }

      case "open-store-picker":
        openStorePickerSheet(el.dataset.id);
        return;

      case "pick-item-store": {
        const storeId = el.dataset.storeId || null;
        await attempt(async () => {
          await api("PATCH", `/shopping/items/${el.dataset.id}`, { storeId });
          closeSheet();
          await refresh();
          toast(storeId ? "구매처를 지정했어요." : "구매처 지정을 풀었어요.");
        });
        return;
      }

      case "open-price":
        openPriceSheet(el.dataset.id);
        return;

      case "open-price-history":
        openPriceHistorySheet(el.dataset.id, el.dataset.name || "");
        return;

      case "edit-member":
        openEditMemberSheet(el.dataset.id);
        return;

      case "open-store-form":
        openStoreForm(null);
        return;

      case "edit-store": {
        const s = state.data.stores.find((x) => x.id === el.dataset.id);
        if (s) openStoreForm(s);
        return;
      }

      case "delete-store": {
        const s = state.data.stores.find((x) => x.id === el.dataset.id);
        if (!s) return;
        if (!window.confirm(`‘${s.name}’ 단골 가게를 삭제할까요?\n이 가게로 지정한 장보기 항목은 ‘자동 추천’으로 돌아가요.`)) return;
        await attempt(async () => {
          await api("DELETE", `/stores/${s.id}`);
          await refresh();
          toast("단골 가게를 삭제했어요.");
        });
        return;
      }

      case "find-nearby": {
        state.nearby = { loading: true };
        renderApp();
        try {
          const res = await api("GET", "/stores/nearby");
          state.nearby = res;
        } catch (e2) {
          state.nearby = { configured: false, results: [], message: e2.message || "주변 가게를 불러오지 못했어요." };
        }
        renderApp();
        return;
      }

      case "add-nearby-store": {
        const r = (state.nearby && state.nearby.results) ? state.nearby.results[Number(el.dataset.idx)] : null;
        if (!r) return;
        await attempt(async () => {
          await api("POST", "/stores", {
            name: r.name, type: r.type, categories: r.categories || [],
            address: r.address || "", phone: r.phone || "", placeUrl: r.placeUrl || "",
            lat: r.lat, lng: r.lng,
          });
          await refresh();
          toast(`‘${r.name}’ 가게를 단골로 등록했어요. 주력 품목은 ‘수정’에서 바꿀 수 있어요.`);
        });
        return;
      }

      case "clear-room-pass": {
        if (!window.confirm("방 비밀번호를 없앨까요?\n방 코드만 알면 누구나 들어올 수 있게 돼요.")) return;
        await attempt(async () => {
          await api("PATCH", "/room", { clearPassword: true });
          await refresh();
          toast("방 비밀번호를 없앴어요.");
        });
        return;
      }

      case "logout":
        await attempt(async () => {
          await api("POST", "/logout", {});
          showAuth();
          toast("로그아웃했어요.");
        });
        return;

      default:
        return;
    }
  });

  // ============================================================
  // 변경/입력 동작
  // ============================================================
  document.addEventListener("change", async (e) => {
    const el = e.target;
    if (!el) return;
    if (el.id === "quick-slot") {
      state.quickSlot = el.value;
      renderApp();
      return;
    }
    if (el.id === "uc-unit") {
      computeUnitCompare();
      return;
    }
    if (el.id === "plaza-sort") {
      state.plazaSort = el.value === "comments" ? "comments" : "latest";
      loadSharedRecipes();
      return;
    }
    if (el.id === "rf-photo" || el.id === "comment-photo") {
      const file = el.files && el.files[0];
      if (!file) return;
      const isRecipe = el.id === "rf-photo";
      const box = isRecipe ? $("#rf-photo-preview") : $("#comment-photo-preview");
      const clearBtn = isRecipe ? $("#rf-photo-clear") : $("#comment-photo-clear");
      if (box) {
        box.classList.remove("hidden");
        box.innerHTML = `<span class="photo-size">사진을 압축하는 중…</span>`;
      }
      if (clearBtn) clearBtn.classList.add("hidden");
      state.photoBusy = (async () => {
        try {
          const dataUrl = await compressPhotoFile(file);
          if (!document.body.contains(el)) return;
          if (isRecipe) setRecipePhoto(dataUrl);
          else setCommentPhoto(dataUrl);
          toast(`사진을 자동 압축했어요 (약 ${photoKb(dataUrl)}KB).`);
        } catch (err) {
          if (!document.body.contains(el)) return;
          // 실패하면 이전 사진 상태로 되돌린다
          if (isRecipe && state.recipePhotoAction === "keep" && state.recipePhotoHadExisting) {
            const form = $("#recipe-form");
            const rid = form ? form.dataset.id : "";
            const pbox = $("#rf-photo-preview");
            if (pbox && rid) {
              pbox.classList.remove("hidden");
              pbox.innerHTML = `${lazyPhotoHtml(true, `/recipes/${encodeURIComponent(rid)}/photo`, "photo-preview-img", "기존 완성 사진 미리보기")}<span class="photo-size">지금 사진이에요. 바꾸지 않으면 그대로 유지돼요.</span>`;
              hydrateLazyPhotos(pbox);
            }
            const cbtn = $("#rf-photo-clear");
            if (cbtn) cbtn.classList.remove("hidden");
          } else if (isRecipe) setRecipePhoto(state.recipePhoto);
          else setCommentPhoto(state.commentPhoto);
          toast(err instanceof UserError ? err.message : "사진을 처리하지 못했어요. 다른 사진으로 시도해 주세요.", "err");
        } finally {
          state.photoBusy = null;
          el.value = "";
        }
      })();
      return;
    }
  });

  let previewTimer = null;
  let plazaTimer = null;
  async function loadPreview(code) {
    const box = $("#room-preview");
    if (!box) return;
    if (state.previewCode === code) return;
    state.previewCode = code;
    try {
      const res = await api("GET", `/room-preview?code=${encodeURIComponent(code)}`);
      if (state.previewCode !== code) return;
      box.className = "room-preview";
      box.innerHTML = `🏠 <strong>방을 찾았어요</strong> · 구성원 ${res.memberCount}명 ${res.hasPassword ? "· 🔒 방 비밀번호 필요" : "· 방 비밀번호 없음"}`;
      box.classList.remove("hidden");
      $("#join-pass-wrap").classList.toggle("hidden", !res.hasPassword);
      $("#join-password").required = !!res.hasPassword;
    } catch (e) {
      if (state.previewCode !== code) return;
      box.className = "room-preview err-text";
      box.textContent = e.message || "그런 방 코드가 없어요.";
      box.classList.remove("hidden");
      $("#join-pass-wrap").classList.add("hidden");
      $("#join-password").required = false;
    }
  }

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!el) return;
    if (el.id === "join-code") {
      clearTimeout(previewTimer);
      const code = normalizeCodeInput(el.value);
      if (code.length !== 6) {
        state.previewCode = null;
        $("#room-preview").classList.add("hidden");
        $("#join-pass-wrap").classList.add("hidden");
        $("#join-password").required = false;
        return;
      }
      previewTimer = setTimeout(() => loadPreview(code), 350);
      return;
    }
    if (el.id === "recipe-search") {
      state.recipeQuery = el.value;
      const box = $("#recipe-list");
      if (box) { box.innerHTML = recipeCardsHtml(); hydrateLazyPhotos(box); }
      return;
    }
    if (el.id === "plaza-search") {
      state.plazaQuery = el.value;
      clearTimeout(plazaTimer);
      plazaTimer = setTimeout(() => {
        if (state.tab === "recipes" && state.recipesView === "plaza") loadSharedRecipes();
      }, 300);
      return;
    }
    if (["uc-a-price", "uc-a-amount", "uc-b-price", "uc-b-amount"].includes(el.id)) {
      computeUnitCompare();
    }
  });

  // ============================================================
  // 시작
  // ============================================================
  function registerHomeScreenInstall() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => { /* 설치 없이도 그대로 쓸 수 있어요 */ });
  }

  async function boot() {
    registerHomeScreenInstall();
    const inviteCode = normalizeCodeInput(new URLSearchParams(location.search).get("code") || "");
    const hasInvite = inviteCode.length === 6;
    const lastCode = localStorage.getItem("fmb_last_code");
    // 신규 방문자는 '새 방 만들기'가 기본, 초대 링크나 저장된 코드가 있으면 '방 들어가기'
    state.authTab = hasInvite || lastCode ? "join" : "create";
    renderAuthTabs();
    const fillCode = hasInvite ? inviteCode : lastCode;
    if (fillCode && $("#join-code")) $("#join-code").value = fillCode;
    try {
      await loadState();
      if (hasInvite && state.data.room.code !== inviteCode) {
        // 다른 방 초대 링크로 온 경우 입장 화면에서 그 방으로 들어갈 수 있게 보여 준다
        state.authTab = "join";
        showAuth();
        if ($("#join-code")) $("#join-code").value = inviteCode;
        loadPreview(inviteCode);
        return;
      }
      state.view = "app";
      renderRoot();
    } catch (e) {
      state.view = "auth";
      renderRoot();
      if (hasInvite) {
        if ($("#join-code")) $("#join-code").value = inviteCode;
        loadPreview(inviteCode);
      }
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
