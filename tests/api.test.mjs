import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = fs.readFileSync(path.join(__dirname, "../db/schema.sql"), "utf8");
const { handleApi } = await import(pathToFileURL(path.join(__dirname, "../functions/api/[[path]].js")).href);

// Node 22+ 는 내장 node:sqlite 를 쓰고, 그보다 오래된 Node(20 등)에서는 Python 3 sqlite3 브리지를 쓴다.
let sqliteMod = null;
try { sqliteMod = await import("node:sqlite"); } catch { sqliteMod = null; }

async function openDb(schemaText = schemaSql) {
  if (sqliteMod && sqliteMod.DatabaseSync) {
    const db = new sqliteMod.DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(schemaText);
    return {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() { return db.prepare(sql).get(...args) ?? null; },
              async all() { return { results: db.prepare(sql).all(...args) }; },
              async run() { db.prepare(sql).run(...args); return { success: true }; },
            };
          },
        };
      },
      async batch(stmts) { for (const s of stmts) await s.run(); },
      close() { try { db.close(); } catch { /* noop */ } },
    };
  }
  const child = spawn("python3", [path.join(__dirname, "sqlite_bridge.py")], { stdio: ["pipe", "pipe", "inherit"] });
  let buf = "";
  let nextId = 1;
  const waiters = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (!w) continue;
      waiters.delete(msg.id);
      if (msg.ok) w.resolve(msg);
      else w.reject(new Error(msg.error || "sqlite bridge error"));
    }
  });
  const send = (payload) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiters.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
  });
  await send({ mode: "exec", sql: "PRAGMA foreign_keys = ON;" });
  await send({ mode: "exec", sql: schemaText });
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() { return (await send({ mode: "get", sql, args })).row ?? null; },
            async all() { return { results: (await send({ mode: "all", sql, args })).rows || [] }; },
            async run() { await send({ mode: "run", sql, args }); return { success: true }; },
          };
        },
      };
    },
    async batch(stmts) { for (const s of stmts) await s.run(); },
    close() { try { child.stdin.end(); child.kill(); } catch { /* noop */ } },
  };
}

async function newEnv(t, extra = {}) {
  const DB = await openDb();
  if (t && typeof t.after === "function") t.after(() => DB.close());
  return { DB, ...extra };
}

async function call(env, method, pathName, { body, rawBody, cookie, headers = {} } = {}) {
  if (body && (pathName === "/api/rooms" || pathName === "/api/join") && !("pin" in body)) {
    body = { ...body, pin: "1234" };
  }
  const res = await handleApi(new Request(`https://example.test${pathName}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  }), env);
  const setCookie = res.headers.get("set-cookie");
  const sessionCookie = setCookie ? (setCookie.match(/fmb_session=[0-9a-f]{64}/) || [])[0] : undefined;
  const isJson = (res.headers.get("content-type") || "").includes("json");
  let data = null;
  try { data = isJson ? await res.json() : null; } catch { /* noop */ }
  return { status: res.status, data, cookie: sessionCookie, setCookie, headers: res.headers };
}

async function createRoom(env, overrides = {}) {
  const res = await call(env, "POST", "/api/rooms", {
    body: { roomName: "우리집 식탁", baseServings: 9, name: "상수", ...overrides },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res;
}
async function getState(env, cookie, week) {
  const res = await call(env, "GET", `/api/state${week ? `?week=${week}` : ""}`, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
}
const findRecipe = (state, title) => state.recipes.find((r) => r.title === title);
const findIng = (recipe, name) => recipe.ingredients.find((i) => i.name === name);

// ============================================================
test("공개 상태 확인과 인증 경계", async (t) => {
  const env = await newEnv(t);
  assert.equal((await call(env, "GET", "/api/health")).status, 200);
  assert.deepEqual((await call(env, "GET", "/api/health")).data, { ok: true });

  assert.equal((await call(env, "GET", "/api/state")).status, 401);
  assert.equal((await call(env, "POST", "/api/recipes", { body: { title: "x" } })).status, 401);
  assert.equal((await call(env, "PATCH", "/api/room", { body: { name: "x" } })).status, 401);
  assert.equal((await call(env, "GET", "/api/stores")).status, 401);
  assert.equal((await call(env, "GET", "/api/stores/nearby")).status, 401);
  assert.equal((await call(env, "GET", "/api/nope", { cookie: undefined })).status, 401);

  assert.equal((await call(env, "GET", "/api/room-preview?code=bad")).status, 400);
  assert.equal((await call(env, "GET", "/api/room-preview?code=ZZZZZZ")).status, 404);
});

test("방 생성: 6자리 코드, 기본 레시피 9종, 9인분 환산, 로그아웃", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { region: "양평군 서종면", avoid: "땅콩, 새우" });
  const { room, me } = created.data;
  assert.match(room.code, /^[A-Z0-9]{6}$/);
  assert.equal(room.baseServings, 9);
  assert.equal(room.region, "양평군 서종면");
  assert.equal(room.hasPassword, false);
  assert.equal(me.name, "상수");
  assert.equal(me.role, "owner");
  assert.deepEqual(me.avoid, ["땅콩", "새우"]);
  assert.ok(created.cookie, "세션 쿠키가 설정되어야 한다");
  assert.match(created.setCookie, /HttpOnly/);
  assert.match(created.setCookie, /SameSite=Lax/);

  const preview = await call(env, "GET", `/api/room-preview?code=${room.code.toLowerCase()}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.name, undefined); // 미리보기에서는 방 이름을 알려 주지 않는다
  assert.equal(preview.data.memberCount, 1);
  assert.equal(preview.data.hasPassword, false);

  // 주중 날짜를 보내면 그 주 월요일로 정규화된다 (2026-12-16 수요일 → 2026-12-14 월요일)
  const state = await getState(env, created.cookie, "2026-12-16");
  assert.equal(state.weekStart, "2026-12-14");
  assert.equal(state.weekEnd, "2026-12-20");
  assert.equal(state.recipes.length, 9);
  assert.equal(state.members.length, 1);
  assert.equal(state.me.name, "상수");

  const titles = state.recipes.map((r) => r.title);
  for (const tName of ["제육볶음", "카레라이스", "소고기 미역국", "닭볶음탕", "잔치국수", "김치찌개", "된장찌개", "소불고기", "캠핑 바비큐 모둠"]) {
    assert.ok(titles.includes(tName), `${tName} 샘플 레시피가 있어야 한다`);
  }
  // 모든 샘플 레시피에 음식 분류가 지정되어 있다
  const allowedCategories = ["한식", "중식", "일식", "양식", "분식·간식", "캠핑·야외", "기타"];
  assert.deepEqual(state.recipeCategories, allowedCategories);
  for (const r of state.recipes) assert.ok(allowedCategories.includes(r.category), `${r.title} 분류: ${r.category}`);
  assert.equal(findRecipe(state, "제육볶음").category, "한식");
  assert.equal(findRecipe(state, "카레라이스").category, "양식");
  const camp = findRecipe(state, "캠핑 바비큐 모둠");
  assert.equal(camp.category, "캠핑·야외");
  assert.equal(camp.baseServings, 4);
  assert.ok(camp.ingredients.length >= 4, "캠핑 샘플도 4인분 재료를 갖춘다");
  assert.ok(findIng(camp, "삼겹살"));

  const jeyuk = findRecipe(state, "제육볶음");
  assert.equal(jeyuk.baseServings, 4);
  assert.equal(jeyuk.factor, 2.25);
  assert.equal(findIng(jeyuk, "돼지고기 앞다리살").qty, 600);
  assert.equal(findIng(jeyuk, "돼지고기 앞다리살").scaledQty, 1350);
  assert.equal(findIng(jeyuk, "양파").scaledQty, 2.5); // 2.25 → 0.5 단위 반올림
  assert.equal(findIng(jeyuk, "대파").scaledQty, 4.5);
  assert.equal(findIng(jeyuk, "고추장").scaledQty, 2.5);
  assert.equal(jeyuk.votes.count, 0);
  assert.deepEqual(jeyuk.warnings, []); // 땅콩·새우는 제육볶음에 없다

  const kimchi = findRecipe(state, "김치찌개");
  assert.ok(findIng(kimchi, "두부"));

  const logout = await call(env, "POST", "/api/logout", { cookie: created.cookie, body: {} });
  assert.equal(logout.status, 200);
  assert.equal((await call(env, "GET", "/api/state", { cookie: created.cookie })).status, 401);
});

test("방 들어가기: 새 구성원, 기존 구성원 재입장, 비밀번호, 잠금", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { roomName: "비밀방", baseServings: 4, name: "엄마", password: "1234" });
  const code = created.data.room.code;
  assert.equal(created.data.room.hasPassword, true);

  const noCode = await call(env, "POST", "/api/join", { body: { code: "AAAAAA", name: "아빠" } });
  assert.equal(noCode.status, 404);

  const noPass = await call(env, "POST", "/api/join", { body: { code, name: "아빠" } });
  assert.equal(noPass.status, 401);
  assert.match(noPass.data.error, /비밀번호/);

  const wrong = await call(env, "POST", "/api/join", { body: { code, name: "아빠", password: "0000" } });
  assert.equal(wrong.status, 401);
  assert.match(wrong.data.error, /6번 더/);

  const joined = await call(env, "POST", "/api/join", {
    body: { code: code.toLowerCase(), name: "아빠", password: "1234", avoid: "땅콩, 새우, 땅콩" },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.isNew, true);
  assert.equal(joined.data.me.name, "아빠");
  assert.equal(joined.data.me.role, "member");
  assert.deepEqual(joined.data.me.avoid, ["땅콩", "새우"]);

  // 같은 이름(공백 차이 포함)으로 다시 들어오면 기존 구성원으로 입장한다
  const again = await call(env, "POST", "/api/join", { body: { code, name: " 아 빠 ", password: "1234" } });
  assert.equal(again.status, 200);
  assert.equal(again.data.isNew, false);
  assert.equal(again.data.me.id, joined.data.me.id);
  assert.deepEqual(again.data.me.avoid, ["땅콩", "새우"]);

  // 다시 들어올 때 못 먹는 재료를 보내면 갱신된다
  const updated = await call(env, "POST", "/api/join", { body: { code, name: "아빠", password: "1234", avoid: "오이" } });
  assert.deepEqual(updated.data.me.avoid, ["오이"]);

  // 비밀번호 없는 방은 코드+이름만으로 입장
  const open = await createRoom(env, { roomName: "열린방", name: "첫째" });
  const openJoin = await call(env, "POST", "/api/join", { body: { code: open.data.room.code, name: "둘째" } });
  assert.equal(openJoin.status, 200);
  assert.equal(openJoin.data.isNew, true);
  assert.equal(openJoin.data.room.hasPassword, false);

  // 8번 틀리면 5분 잠금, 맞는 비밀번호도 잠금 중에는 거절
  let lastStatus = 0;
  for (let i = 0; i < 8; i++) {
    const r = await call(env, "POST", "/api/join", { body: { code, name: "엄마", password: "9999" } });
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429);
  const locked = await call(env, "POST", "/api/join", { body: { code, name: "엄마", password: "1234" } });
  assert.equal(locked.status, 429);
  assert.match(locked.data.error, /5분/);
});

test("방 격리: 다른 방 데이터에는 접근할 수 없다", async (t) => {
  const env = await newEnv(t);
  const r1 = await createRoom(env, { roomName: "방1", name: "하나", baseServings: 4 });
  const r2 = await createRoom(env, { roomName: "방2", name: "둘", baseServings: 6 });
  const s1 = await getState(env, r1.cookie);
  const s2 = await getState(env, r2.cookie);
  assert.equal(s1.room.code !== s2.room.code, true);

  const recipe1 = findRecipe(s1, "제육볶음");
  assert.equal((await call(env, "PATCH", `/api/recipes/${recipe1.id}`, { cookie: r2.cookie, body: { title: "해킹" } })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/recipes/${recipe1.id}`, { cookie: r2.cookie })).status, 404);
  assert.equal((await call(env, "POST", `/api/recipes/${recipe1.id}/vote`, { cookie: r2.cookie, body: {} })).status, 404);
  assert.equal((await call(env, "PATCH", `/api/members/${s1.me.id}`, { cookie: r2.cookie, body: { name: "x" } })).status, 404);

  const plan = await call(env, "POST", "/api/meal-plans", {
    cookie: r1.cookie, body: { weekStart: s1.weekStart, dayOfWeek: 0, slot: "together", recipeId: recipe1.id },
  });
  assert.equal(plan.status, 201);
  assert.equal((await call(env, "DELETE", `/api/meal-plans/${plan.data.entry.id}`, { cookie: r2.cookie })).status, 404);

  await call(env, "POST", "/api/shopping/generate", { cookie: r1.cookie, body: { weekStart: s1.weekStart } });
  const shop1 = await getState(env, r1.cookie);
  assert.ok(shop1.shopping.length > 0);
  assert.equal((await call(env, "PATCH", `/api/shopping/items/${shop1.shopping[0].id}`, { cookie: r2.cookie, body: { status: "bought" } })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/shopping/items/${shop1.shopping[0].id}`, { cookie: r2.cookie })).status, 404);

  const store1 = await call(env, "POST", "/api/stores", { cookie: r1.cookie, body: { name: "시장", type: "traditional_market", categories: ["produce"] } });
  assert.equal(store1.status, 201);
  assert.equal((await call(env, "PATCH", `/api/stores/${store1.data.store.id}`, { cookie: r2.cookie, body: { name: "x" } })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/stores/${store1.data.store.id}`, { cookie: r2.cookie })).status, 404);
  const s2After = await getState(env, r2.cookie);
  assert.equal(s2After.recipes.length, 9);
  assert.equal(s2After.shopping.length, 0);
  assert.equal(s2After.stores.length, 0);
  assert.equal(s2After.mealPlans.length, 0);

  // 바꿀 내용 없는 PATCH
  assert.equal((await call(env, "PATCH", "/api/room", { cookie: r1.cookie, body: {} })).status, 400);
  assert.equal((await call(env, "GET", "/api/unknown", { cookie: r1.cookie })).status, 404);
});

test("레시피 CRUD·검증, 삭제 시 식단·투표 정리", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 9, name: "상수" });
  const cookie = created.cookie;
  const state0 = await getState(env, cookie);

  const bad1 = await call(env, "POST", "/api/recipes", { cookie, body: { title: "", baseServings: 4, ingredients: [] } });
  assert.equal(bad1.status, 400);
  const bad2 = await call(env, "POST", "/api/recipes", { cookie, body: { title: "떡볶이", baseServings: 4, ingredients: [{ name: "떡", qty: 0, unit: "g" }] } });
  assert.equal(bad2.status, 400);
  const bad3 = await call(env, "POST", "/api/recipes", { cookie, body: { title: "떡볶이", baseServings: 99, ingredients: [] } });
  assert.equal(bad3.status, 400);
  const bad4 = await call(env, "POST", "/api/recipes", { cookie, rawBody: "{not json" });
  assert.equal(bad4.status, 400);

  const made = await call(env, "POST", "/api/recipes", {
    cookie,
    body: {
      title: "떡볶이", description: "매콤한 간식", baseServings: 4,
      ingredients: [{ name: "떡", qty: 400, unit: "g" }, { name: "고추장", qty: 2, unit: "큰술" }, { name: "양파", qty: 1, unit: "개" }],
      steps: "1. 끓인다.",
    },
  });
  assert.equal(made.status, 201);
  const madeRecipe = made.data.recipe;
  assert.equal(madeRecipe.factor, 2.25);
  assert.equal(findIng(madeRecipe, "떡").scaledQty, 900);
  assert.equal(findIng(madeRecipe, "고추장").scaledQty, 4.5);

  const dup = await call(env, "POST", "/api/recipes", { cookie, body: { title: " 떡 볶 이 ", baseServings: 4, ingredients: [] } });
  assert.equal(dup.status, 409);

  const patched = await call(env, "PATCH", `/api/recipes/${madeRecipe.id}`, {
    cookie, body: { title: "국물떡볶이", baseServings: 2, ingredients: [{ name: "떡", qty: 200, unit: "g" }], steps: "끓인다" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.recipe.title, "국물떡볶이");
  assert.equal(patched.data.recipe.factor, 4.5);
  assert.equal(patched.data.recipe.ingredients[0].scaledQty, 900);
  assert.equal(patched.data.recipe.ingredients.length, 1);

  // 투표 2명 + 식단 1끼 → 삭제하면 함께 정리
  const join = await call(env, "POST", "/api/join", { body: { code: created.data.room.code, name: "미영" } });
  await call(env, "POST", `/api/recipes/${madeRecipe.id}/vote`, { cookie, body: {} });
  await call(env, "POST", `/api/recipes/${madeRecipe.id}/vote`, { cookie: join.cookie, body: {} });
  const plan = await call(env, "POST", "/api/meal-plans", {
    cookie, body: { weekStart: state0.weekStart, dayOfWeek: 2, slot: "together", recipeId: madeRecipe.id },
  });
  assert.equal(plan.status, 201);

  const removed = await call(env, "DELETE", `/api/recipes/${madeRecipe.id}`, { cookie });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removedPlans, 1);
  assert.equal(removed.data.removedVotes, 2);
  const state1 = await getState(env, cookie);
  assert.equal(findRecipe(state1, "국물떡볶이"), undefined);
  assert.equal(state1.mealPlans.length, 0);
  assert.equal(state1.recipes.length, 9);
});

test("메뉴 투표: 하트 토글, 중복 방지, 취소", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 4, name: "상수" });
  const cookie = created.cookie;
  const state0 = await getState(env, cookie);
  const recipe = findRecipe(state0, "제육볶음");
  const join = await call(env, "POST", "/api/join", { body: { code: created.data.room.code, name: "미영" } });

  const v1 = await call(env, "POST", `/api/recipes/${recipe.id}/vote`, { cookie, body: {} });
  assert.equal(v1.data.recipeId, recipe.id); assert.equal(v1.data.votedByMe, true); assert.equal(v1.data.count, 1); assert.ok(v1.data.weekStart);

  // 같은 사람이 다시 눌러도 한 표
  const v2 = await call(env, "POST", `/api/recipes/${recipe.id}/vote`, { cookie, body: { voted: true } });
  assert.equal(v2.data.count, 1);
  assert.equal(v2.data.votedByMe, true);

  const v3 = await call(env, "POST", `/api/recipes/${recipe.id}/vote`, { cookie: join.cookie, body: {} });
  assert.equal(v3.data.count, 2);

  const state1 = await getState(env, cookie);
  const r1 = findRecipe(state1, "제육볶음");
  assert.equal(r1.votes.count, 2);
  assert.deepEqual(r1.votes.voters, ["상수", "미영"]);
  assert.equal(r1.votes.votedByMe, true);

  // 다시 누르면 취소(토글)
  const v4 = await call(env, "POST", `/api/recipes/${recipe.id}/vote`, { cookie, body: {} });
  assert.equal(v4.data.count, 1);
  assert.equal(v4.data.votedByMe, false);

  const v5 = await call(env, "POST", `/api/recipes/${recipe.id}/vote`, { cookie: join.cookie, body: { voted: false } });
  assert.equal(v5.data.count, 0);
});

test("주간 식단 배치·해제와 검증", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 9, name: "상수" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);
  const a = findRecipe(s0, "제육볶음");
  const b = findRecipe(s0, "된장찌개");
  const week = s0.weekStart;

  const p1 = await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: a.id } });
  assert.equal(p1.status, 201);
  assert.equal(p1.data.existed, false);
  assert.equal(p1.data.entry.dayOfWeek, 0);
  assert.equal(p1.data.entry.slot, "together");

  // 같은 메뉴를 같은 날 같이 먹는 한 끼에 또 넣으면 중복 없이 기존 항목 반환
  const p2 = await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: a.id } });
  assert.equal(p2.status, 200);
  assert.equal(p2.data.existed, true);
  assert.equal(p2.data.entry.id, p1.data.entry.id);

  // 같이 먹는 한 끼에 다른 메뉴를 추가로 배치 가능 (국 + 찌개 등)
  const p3 = await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: b.id } });
  assert.equal(p3.status, 201);

  // 날짜 정규화: 수요일을 보내도 그 주 월요일 기준으로 저장
  const wed = addDaysStr(week, 2);
  const p4 = await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: wed, dayOfWeek: 6, slot: "together", recipeId: a.id } });
  assert.equal(p4.status, 201);

  assert.equal((await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 7, slot: "together", recipeId: a.id } })).status, 400);
  assert.equal((await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "brunch", recipeId: a.id } })).status, 400);
  // 예전 화면이 보내는 아침·점심·저녁 값도 같이 먹는 한 끼로 통합된다
  const legacy = await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "dinner", recipeId: a.id } });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.data.existed, true);
  assert.equal(legacy.data.entry.slot, "together");
  assert.equal((await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: "0".repeat(32) } })).status, 404);

  const s1 = await getState(env, cookie, week);
  assert.equal(s1.mealPlans.length, 3);
  assert.deepEqual(s1.mealPlans.map((p) => p.dayOfWeek), [0, 0, 6]);

  // 다른 주는 별도
  const nextWeek = addDaysStr(week, 7);
  const s2 = await getState(env, cookie, nextWeek);
  assert.equal(s2.mealPlans.length, 0);

  const del = await call(env, "DELETE", `/api/meal-plans/${p1.data.entry.id}`, { cookie });
  assert.equal(del.status, 200);
  assert.equal((await getState(env, cookie, week)).mealPlans.length, 2);
  assert.equal((await call(env, "DELETE", `/api/meal-plans/${p1.data.entry.id}`, { cookie })).status, 404);
});

function addDaysStr(s, n) {
  return new Date(Date.parse(`${s}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

test("장보기 자동 합산: 같은 재료+단위 합치기, 상태 유지, 수동 항목, 물 제외", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 9, name: "상수" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);
  const week = s0.weekStart;
  const jeyuk = findRecipe(s0, "제육볶음");
  const kimchi = findRecipe(s0, "김치찌개");

  // 제육볶음 2끼 + 김치찌개 1끼
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: jeyuk.id } });
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 1, slot: "together", recipeId: jeyuk.id } });
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 2, slot: "together", recipeId: kimchi.id } });

  const gen = await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  assert.equal(gen.status, 200);
  assert.equal(gen.data.summary.dishCount, 3);
  assert.equal(gen.data.summary.recipeCount, 2);
  assert.equal(gen.data.summary.added, gen.data.summary.itemCount);

  let state = await getState(env, cookie, week);
  const byName = new Map(state.shopping.map((it) => [it.name, it]));
  assert.ok(byName.size >= 12);

  // 같은 재료(돼지고기 앞다리살, g) 합산: 1350×2 + 450 = 3150g
  assert.equal(byName.get("돼지고기 앞다리살").qty, 3150);
  assert.equal(byName.get("돼지고기 앞다리살").unit, "g");
  assert.equal(byName.get("돼지고기 앞다리살").source, "auto");
  assert.equal(byName.get("돼지고기 앞다리살").category, "meat_egg");
  // 양파: 정확히 2.25×2 + 2.25 = 6.75 → 한 번만 반올림해 7개 / 대파: 4.5×2 + 2.25 = 11.25 → 11.5대
  assert.equal(byName.get("양파").qty, 7);
  assert.equal(byName.get("양파").category, "produce");
  assert.equal(byName.get("대파").qty, 11.5);
  assert.equal(byName.get("두부").qty, 2.5);
  assert.equal(byName.get("두부").category, "processed");
  assert.equal(byName.get("김치").qty, 900); // 잘 익은 김치 → 김치로 정규화
  assert.equal(byName.get("김치").category, "produce");
  // 조리용 물은 장보기에서 빠진다
  assert.equal(byName.has("물"), false);
  // 상태는 todo로 시작
  assert.ok(state.shopping.every((it) => it.status === "todo"));
  assert.equal(state.shopping.every((it) => it.source === "auto"), true);

  // 상태 변경: 양파 → 집에 있음, 대파 → 구매 완료
  const onion = byName.get("양파");
  const leek = byName.get("대파");
  const p1 = await call(env, "PATCH", `/api/shopping/items/${onion.id}`, { cookie, body: { status: "have" } });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.item.status, "have");
  assert.equal(p1.data.historyRecorded, false);
  await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { status: "bought" } });
  assert.equal((await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { status: "nope" } })).status, 400);

  // 수동 항목 추가 (최근 구매 이력 없음 → 예상 가격은 입력값 그대로)
  const manual = await call(env, "POST", "/api/shopping/items", {
    cookie, body: { weekStart: week, name: "우유", qty: 1, unit: "L", unitNote: "1L 1병", estimatedPrice: 2800 },
  });
  assert.equal(manual.status, 201);
  assert.equal(manual.data.item.source, "manual");
  assert.equal(manual.data.item.category, "processed");
  assert.equal(manual.data.item.estimatedPrice, 2800);
  assert.equal(manual.data.item.unitNote, "1L 1병");
  assert.equal((await call(env, "POST", "/api/shopping/items", { cookie, body: { weekStart: week, name: "우유", unit: "L" } })).status, 409);

  // 식단이 바뀐 뒤 다시 합산: 제육볶음 1끼 제거 → 양파 5개, 대파 9대, 체크 상태 유지, 사라진 재료 정리
  const plans = (await getState(env, cookie, week)).mealPlans;
  const tueJeyuk = plans.find((p) => p.dayOfWeek === 1 && p.recipeId === jeyuk.id);
  await call(env, "DELETE", `/api/meal-plans/${tueJeyuk.id}`, { cookie });

  const gen2 = await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  assert.equal(gen2.data.summary.recipeCount, 2);
  assert.equal(gen2.data.summary.added, 0);
  assert.ok(gen2.data.summary.removed >= 0);

  state = await getState(env, cookie, week);
  const byName2 = new Map(state.shopping.map((it) => [it.name, it]));
  assert.equal(byName2.get("양파").qty, 4.5); // 2.25 + 2.25
  assert.equal(byName2.get("양파").status, "have"); // 상태 유지
  assert.equal(byName2.get("대파").qty, 7); // 제육 4.5 + 김치찌개 2.5
  assert.equal(byName2.get("대파").status, "bought"); // 상태 유지
  assert.equal(gen2.data.summary.updated, 13); // 큰술·작은술 등 단위 환산 병합으로 항목 수가 줄었다
  assert.equal(gen2.data.summary.removed, 0);
  assert.equal(byName2.get("우유").source, "manual"); // 수동 항목 유지
  assert.equal(byName2.get("우유").estimatedPrice, 2800);

  // 제육볶음을 모두 빼면 제육에만 있던 양념 6가지가 자동 정리된다
  const monJeyuk = plans.find((p) => p.dayOfWeek === 0 && p.recipeId === jeyuk.id);
  await call(env, "DELETE", `/api/meal-plans/${monJeyuk.id}`, { cookie });
  const gen3 = await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  assert.equal(gen3.data.summary.recipeCount, 1);
  assert.equal(gen3.data.summary.removed, 4); // 단위 환산 병합으로 정리되는 항목 수가 줄었다
  assert.equal(gen3.data.summary.itemCount, 9);
  state = await getState(env, cookie, week);
  const byName3 = new Map(state.shopping.map((it) => [it.name, it]));
  assert.equal(byName3.has("고추장"), false);
  assert.equal(byName3.get("양파").qty, 2.5); // 2.25 → 2.5
  assert.equal(byName3.get("양파").status, "have");
  assert.equal(byName3.get("우유").source, "manual");

  // 삭제와 전체 비우기
  const del = await call(env, "DELETE", `/api/shopping/items/${manual.data.item.id}`, { cookie });
  assert.equal(del.status, 200);
  const cleared = await call(env, "POST", "/api/shopping/clear", { cookie, body: { weekStart: week } });
  assert.equal(cleared.status, 200);
  assert.equal((await getState(env, cookie, week)).shopping.length, 0);
});

test("기준 인분 변경: 레시피 환산 즉시 반영 + 장보기 자동 재계산(상태·수동 항목 유지)", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 9, name: "상수" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);
  const week = s0.weekStart;
  const jeyuk = findRecipe(s0, "제육볶음");
  const kimchi = findRecipe(s0, "김치찌개");
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: jeyuk.id } });
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 1, slot: "together", recipeId: kimchi.id } });
  await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  const st1 = await getState(env, cookie, week);
  const onion1 = st1.shopping.find((i) => i.name === "양파");
  await call(env, "PATCH", `/api/shopping/items/${onion1.id}`, { cookie, body: { status: "have", estimatedPrice: 3000 } });
  await call(env, "POST", "/api/shopping/items", { cookie, body: { weekStart: week, name: "생수", qty: 2, unit: "L", estimatedPrice: 1000 } });

  // 4인분으로 변경
  const patched = await call(env, "PATCH", "/api/room", { cookie, body: { baseServings: 4 } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.room.baseServings, 4);

  const st2 = await getState(env, cookie, week);
  const jeyuk2 = findRecipe(st2, "제육볶음");
  assert.equal(jeyuk2.factor, 1);
  assert.equal(findIng(jeyuk2, "돼지고기 앞다리살").scaledQty, 600);

  const byName = new Map(st2.shopping.map((i) => [i.name, i]));
  assert.equal(byName.get("양파").qty, 2); // 제육 1개 + 김치찌개 1개
  assert.equal(byName.get("양파").status, "have"); // 상태 유지
  assert.equal(byName.get("양파").estimatedPrice, 1333); // 9인분→4인분 비율로 예상 가격도 조정 (3000×4/9)
  assert.equal(byName.get("돼지고기 앞다리살").qty, 800); // 600 + 200
  assert.equal(byName.get("생수").source, "manual"); // 수동 항목 유지
  assert.equal(byName.get("생수").category, "bulk");
  assert.equal(byName.get("생수").estimatedPrice, 1000);

  // 잘못된 인분 값은 거부
  assert.equal((await call(env, "PATCH", "/api/room", { cookie, body: { baseServings: 0 } })).status, 400);
  assert.equal((await call(env, "PATCH", "/api/room", { cookie, body: { baseServings: 31 } })).status, 400);
  assert.equal((await call(env, "PATCH", "/api/room", { cookie, body: { baseServings: 2.5 } })).status, 400);
});

test("가격·구매 이력: 구매 완료 기록, 최근 구매가 자동 반영, 가게별 비교, 단가 메모", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 4, name: "상수" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);
  const week = s0.weekStart;
  const jeyuk = findRecipe(s0, "제육볶음");
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: jeyuk.id } });
  await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });

  const market = await call(env, "POST", "/api/stores", { cookie, body: { name: "서종시장", type: "traditional_market", categories: ["produce", "meat_egg"] } });
  const mart = await call(env, "POST", "/api/stores", { cookie, body: { name: "하나로마트", type: "mart", categories: ["produce", "meat_egg", "processed", "bulk"] } });
  assert.equal(market.status, 201);
  assert.equal(mart.status, 201);

  let state = await getState(env, cookie, week);
  const onion = state.shopping.find((i) => i.name === "양파");
  assert.equal(onion.estimatedPrice, null);
  assert.equal(onion.lastPurchase, null);

  // 1) 가격·구매처·구매 완료를 한 번에 저장 → 이력 기록
  const buy1 = await call(env, "PATCH", `/api/shopping/items/${onion.id}`, {
    cookie,
    body: {
      estimatedPrice: 3000, purchasedPrice: 2800, unitNote: "1.5kg",
      storeId: market.data.store.id, status: "bought",
    },
  });
  assert.equal(buy1.status, 200);
  assert.equal(buy1.data.historyRecorded, true);
  assert.equal(buy1.data.item.estimatedPrice, 3000);
  assert.equal(buy1.data.item.purchasedPrice, 2800);
  assert.equal(buy1.data.item.storeId, market.data.store.id);
  assert.equal(buy1.data.item.storeName, "서종시장");
  assert.equal(buy1.data.item.status, "bought");
  assert.deepEqual(
    { price: buy1.data.item.lastPurchase.price, storeName: buy1.data.item.lastPurchase.storeName, quantityLabel: buy1.data.item.lastPurchase.quantityLabel },
    { price: 2800, storeName: "서종시장", quantityLabel: "1.5kg" },
  );

  // 2) 다른 가게에서 더 싸게 구매 → 이력이 하나 더 쌓이고 최신가 갱신
  const buy2 = await call(env, "PATCH", `/api/shopping/items/${onion.id}`, {
    cookie, body: { purchasedPrice: 2500, storeId: mart.data.store.id, status: "bought", unitNote: "1.5kg" },
  });
  assert.equal(buy2.data.historyRecorded, true);
  assert.equal(buy2.data.item.purchasedPrice, 2500);
  assert.equal(buy2.data.item.lastPurchase.price, 2500);
  assert.equal(buy2.data.item.lastPurchase.storeName, "하나로마트");

  const hist = await call(env, "GET", `/api/shopping/price-history?name=${encodeURIComponent("양파")}`, { cookie });
  assert.equal(hist.status, 200);
  assert.equal(hist.data.records.length, 2);
  assert.equal(hist.data.byStore.length, 2);
  // 최신 가격이 싼 순으로 정렬
  assert.equal(hist.data.byStore[0].storeName, "하나로마트");
  assert.equal(hist.data.byStore[0].latestPrice, 2500);
  assert.equal(hist.data.byStore[0].minPrice, 2500);
  assert.equal(hist.data.byStore[1].storeName, "서종시장");
  assert.equal(hist.data.byStore[1].latestPrice, 2800);
  assert.equal(hist.data.records[0].storeName, "하나로마트"); // 최근 기록이 먼저

  // 3) 목록을 비워도 가격 이력은 남는다. 수동 항목으로 양파를 추가하면(가격 생략) 최근 구매가·구매처가 자동으로 채워진다
  await call(env, "POST", "/api/shopping/clear", { cookie, body: { weekStart: week } });
  const manualOnion = await call(env, "POST", "/api/shopping/items", { cookie, body: { weekStart: week, name: "양파" } });
  assert.equal(manualOnion.status, 201);
  assert.equal(manualOnion.data.item.estimatedPrice, 2500);
  assert.equal(manualOnion.data.item.storeId, mart.data.store.id);
  assert.equal(manualOnion.data.item.source, "manual");

  // 다시 합산하면 새 자동 항목에도 최근 구매가·구매처가 자동 반영된다
  const gen = await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  assert.equal(gen.status, 200);
  state = await getState(env, cookie, week);
  const onion2 = state.shopping.find((i) => i.name === "양파" && i.source === "auto");
  assert.equal(onion2.estimatedPrice, 2500);
  assert.equal(onion2.storeId, mart.data.store.id);
  assert.equal(onion2.status, "todo");
  assert.equal(onion2.lastPurchase.price, 2500);
  // 이력이 없는 재료는 예상 가격 없음
  assert.equal(state.shopping.find((i) => i.name === "대파").estimatedPrice, null);
  // 이력이 있어도 수동 항목(단위 없음)과 자동 항목(단위 개)은 따로 유지된다
  assert.ok(state.shopping.find((i) => i.name === "양파" && i.source === "manual" && i.unit === ""));

  // 5) 예상 가격만 넣고 구매 완료를 눌러도 가격 이력에는 남지 않는다(실제 구매가만 기록)
  const leek = state.shopping.find((i) => i.name === "대파");
  await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { estimatedPrice: 2000 } });
  const leekBuy = await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { status: "bought" } });
  assert.equal(leekBuy.data.historyRecorded, false);
  assert.equal(leekBuy.data.item.lastPurchase, null);
  // 실제 구매가를 넣으면 기록되고, 같은 구매가를 다시 저장해도 중복 기록하지 않는다
  const leekPaid = await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { purchasedPrice: 1900, status: "bought" } });
  assert.equal(leekPaid.data.historyRecorded, true);
  assert.equal(leekPaid.data.item.lastPurchase.price, 1900);
  const leekAgain = await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { purchasedPrice: 1900, status: "bought" } });
  assert.equal(leekAgain.data.historyRecorded, false);
  const leekHist = await call(env, "GET", `/api/shopping/price-history?name=${encodeURIComponent("대파")}`, { cookie });
  assert.equal(leekHist.data.records.length, 1);
  assert.equal(leekHist.data.byStore[0].storeName, "(구매처 미지정)");

  // 6) 가격 검증
  assert.equal((await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { estimatedPrice: -1 } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { purchasedPrice: 12.5 } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/shopping/items/${leek.id}`, { cookie, body: { storeId: "f".repeat(32) } })).status, 400);
});

test("단골 가게 CRUD와 주변 가게 검색(키 없음/카카오 모의 응답)", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 4, name: "상수", region: "양평군 서종면" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);

  const st = await call(env, "POST", "/api/stores", {
    cookie,
    body: { name: "서종전통시장", type: "traditional_market", categories: ["produce", "meat_egg", "seafood"], hours: "매일 07:00~19:00", memo: "주차 가능" },
  });
  assert.equal(st.status, 201);
  const store = st.data.store;
  assert.equal(store.typeLabel, "전통시장");
  assert.deepEqual(store.categories, ["produce", "meat_egg", "seafood"]);
  assert.equal((await call(env, "POST", "/api/stores", { cookie, body: { name: " 서종전통시장 ", type: "mart" } })).status, 409);
  assert.equal((await call(env, "POST", "/api/stores", { cookie, body: { name: "이상한곳", type: "super" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/stores", { cookie, body: { name: "이상한곳", type: "mart", categories: ["nope"] } })).status, 400);
  assert.equal((await call(env, "POST", "/api/stores", { cookie, body: { name: "이상한곳", type: "mart", placeUrl: "javascript:alert(1)" } })).status, 400);

  const upd = await call(env, "PATCH", `/api/stores/${store.id}`, {
    cookie, body: { name: "서종시장", categories: ["produce", "seafood"], memo: "새벽 배송 없음" },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.store.name, "서종시장");
  assert.deepEqual(upd.data.store.categories, ["produce", "seafood"]);

  const mart = await call(env, "POST", "/api/stores", { cookie, body: { name: "하나로마트 서종점", type: "mart", categories: [] } });
  assert.equal(mart.status, 201);
  assert.equal((await call(env, "PATCH", `/api/stores/${mart.data.store.id}`, { cookie, body: { name: "서종시장" } })).status, 409);

  // 가게를 지정한 장보기 항목은 가게 삭제 시 지정이 풀린다
  const item = await call(env, "POST", "/api/shopping/items", { cookie, body: { weekStart: s0.weekStart, name: "사과", qty: 3, unit: "개", storeId: store.id } });
  assert.equal(item.status, 201);
  assert.equal(item.data.item.storeId, store.id);
  assert.equal(item.data.item.category, "produce");

  assert.equal((await call(env, "DELETE", `/api/stores/${store.id}`, { cookie })).status, 200);
  const s1 = await getState(env, cookie, s0.weekStart);
  assert.equal(s1.stores.length, 1);
  assert.equal(s1.shopping.find((i) => i.name === "사과").storeId, null);

  // 키가 없으면 지도 링크와 안내 메시지
  const noKey = await call(env, "GET", "/api/stores/nearby", { cookie });
  assert.equal(noKey.status, 200);
  assert.equal(noKey.data.configured, false);
  assert.equal(noKey.data.results.length, 0);
  assert.match(noKey.data.links.kakao, /map\.kakao\.com/);
  assert.match(noKey.data.links.naver, /map\.naver\.com/);
  assert.ok(decodeURIComponent(noKey.data.links.kakao).includes("양평군 서종면"));
  assert.ok(noKey.data.message.includes("KAKAO_REST_API_KEY"));

  // 카카오 키가 있으면 로컬 키워드 검색을 호출해 결과를 정리한다 (fetch 모의)
  const envKey = { DB: env.DB, KAKAO_REST_API_KEY: "test-kakao-key" };
  const originalFetch = globalThis.fetch;
  const fetched = [];
  const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url, init) => {
    fetched.push({ url: String(url), auth: init && init.headers ? init.headers.Authorization : "" });
    const u = new URL(String(url));
    const q = u.searchParams.get("query");
    if (u.hostname !== "dapi.kakao.com") throw new Error(`unexpected host ${u.hostname}`);
    if (q === "양평군 서종면") {
      return jsonRes({ documents: [{ place_name: "서종면", x: "127.5", y: "37.6" }] });
    }
    if (q === "마트") {
      return jsonRes({
        documents: [
          { id: "1", place_name: "하나로마트 서종점", category_name: "가정,생활 > 마트 > 대형마트", road_address_name: "경기 양평군 서종면 큰길 1", address_name: "", phone: "031-000-0000", place_url: "http://place.map.kakao.com/1", x: "127.51", y: "37.61", distance: "350" },
          { id: "2", place_name: "서종 슈퍼", category_name: "가정,생활 > 마트 > 동네마트", road_address_name: "", address_name: "경기 양평군 서종면 작은길 2", phone: "", place_url: "http://place.map.kakao.com/2", x: "127.52", y: "37.62", distance: "800" },
        ],
      });
    }
    if (q === "전통시장") {
      return jsonRes({
        documents: [
          { id: "3", place_name: "서종전통시장", category_name: "가정,생활 > 시장", road_address_name: "", address_name: "경기 양평군 서종면 시장길 3", phone: "", place_url: "http://place.map.kakao.com/3", x: "127.53", y: "37.63", distance: "1200" },
          { id: "1", place_name: "하나로마트 서종점", category_name: "가정,생활 > 마트 > 대형마트", road_address_name: "", address_name: "", phone: "", place_url: "http://place.map.kakao.com/1", x: "127.51", y: "37.61", distance: "350" },
        ],
      });
    }
    return jsonRes({ documents: [] });
  };
  try {
    const near = await call(envKey, "GET", "/api/stores/nearby", { cookie });
    assert.equal(near.status, 200);
    assert.equal(near.data.configured, true);
    assert.equal(near.data.results.length, 3); // 중복 id 제거
    assert.equal(near.data.results[0].name, "하나로마트 서종점");
    assert.equal(near.data.results[0].type, "mart");
    assert.equal(near.data.results[1].name, "서종 슈퍼");
    assert.equal(near.data.results[1].type, "local_mart");
    assert.equal(near.data.results[2].name, "서종전통시장");
    assert.equal(near.data.results[2].type, "traditional_market");
    assert.ok(near.data.results[2].categories.includes("produce"));
    assert.equal(near.data.results[0].distance, 350);
    assert.ok(near.data.notice.includes("카카오"));
    assert.equal(fetched.length, 3); // 지역 좌표 찾기 1 + 마트 1 + 전통시장 1
    assert.ok(fetched.every((f) => f.auth === "KakaoAK test-kakao-key"));
    assert.ok(fetched[1].url.includes("x=127.5") && fetched[1].url.includes("y=37.6"));

    // 카카오 호출 실패 → 친절한 안내와 지도 링크
    globalThis.fetch = async () => jsonRes({ error: "boom" }, 500);
    const failed = await call(envKey, "GET", "/api/stores/nearby", { cookie });
    assert.equal(failed.status, 200);
    assert.equal(failed.data.results.length, 0);
    assert.ok(failed.data.message.includes("지도"));
    assert.ok(failed.data.links.kakao);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("알레르기·기피 재료 주의 표시: 비슷한 말(계란=달걀, 닭=닭고기, 두부=콩) 포함", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 4, name: "엄마", avoid: "돼지고기, 달걀" });
  const cookie = created.cookie;
  const joined = await call(env, "POST", "/api/join", {
    body: { code: created.data.room.code, name: "민준", avoid: "닭고기, 두부, 땅콩" },
  });
  assert.equal(joined.status, 200);

  // 메뉴 제안처럼 제목만으로 올린 메뉴도 주의 표시 대상
  await call(env, "POST", "/api/recipes", { cookie, body: { title: "땅콩버터 토스트", baseServings: 4, ingredients: [] } });
  await call(env, "POST", "/api/recipes", { cookie, body: { title: "계란말이", baseServings: 4, ingredients: [{ name: "계란", qty: 4, unit: "개" }] } });

  const state = await getState(env, cookie);
  const jeyuk = findRecipe(state, "제육볶음");
  const momOnJeyuk = jeyuk.warnings.find((w) => w.memberName === "엄마");
  assert.ok(momOnJeyuk, "돼지고기 고지를 엄마 경고에 포함");
  assert.equal(momOnJeyuk.tags[0].tag, "돼지고기");
  assert.ok(momOnJeyuk.tags[0].ingredients.some((x) => x.includes("돼지고기 앞다리살")));
  assert.ok(!jeyuk.warnings.some((w) => w.memberName === "민준"));

  const dak = findRecipe(state, "닭볶음탕");
  const kidOnDak = dak.warnings.find((w) => w.memberName === "민준");
  assert.ok(kidOnDak, "닭고기 기피 → 닭 요리 경고");
  assert.ok(kidOnDak.tags[0].ingredients.some((x) => x.includes("닭볶음탕") || x === "닭"));

  const kimchi = findRecipe(state, "김치찌개");
  const momKimchi = kimchi.warnings.find((w) => w.memberName === "엄마");
  const kidKimchi = kimchi.warnings.find((w) => w.memberName === "민준");
  assert.ok(momKimchi && momKimchi.tags.some((x) => x.tag === "돼지고기"));
  assert.ok(kidKimchi && kidKimchi.tags.some((x) => x.tag === "두부"));

  const soegg = findRecipe(state, "소고기 미역국");
  assert.ok(!soegg.warnings.some((w) => w.memberName === "엄마"), "소고기는 돼지고기 경고를 띄우지 않는다");

  const eggRoll = findRecipe(state, "계란말이");
  const momEgg = eggRoll.warnings.find((w) => w.memberName === "엄마");
  assert.ok(momEgg && momEgg.tags.some((x) => x.tag === "달걀"), "달걀 ↔ 계란 비슷한 말 매칭");

  const toast = findRecipe(state, "땅콩버터 토스트");
  const kidToast = toast.warnings.find((w) => w.memberName === "민준");
  assert.ok(kidToast && kidToast.tags.some((x) => x.tag === "땅콩" && x.ingredients.some((i) => i.includes("메뉴 이름"))));

  // 구성원의 못 먹는 재료를 비우면 경고가 사라진다
  const kid = state.members.find((m) => m.name === "민준");
  const patched = await call(env, "PATCH", `/api/members/${kid.id}`, { cookie, body: { avoid: "" } });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.data.member.avoid, []);
  const state2 = await getState(env, cookie);
  assert.ok(!findRecipe(state2, "닭볶음탕").warnings.some((w) => w.memberName === "민준"));
  assert.equal((await call(env, "PATCH", `/api/members/${kid.id}`, { cookie, body: { name: "엄마" } })).status, 409);
});

test("입력 검증·정규화: 긴 제목, 태그 수, XSS 문자는 그대로 저장(화면에서 이스케이프)", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { baseServings: 4, name: "상수" });
  const cookie = created.cookie;
  const s0 = await getState(env, cookie);

  assert.equal((await call(env, "PATCH", "/api/room", { cookie, body: { name: "가".repeat(41) } })).status, 400);
  assert.equal((await call(env, "PATCH", "/api/room", { cookie, body: { password: "12" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/shopping/items", { cookie, body: { name: "", weekStart: s0.weekStart } })).status, 400);
  assert.equal((await call(env, "POST", "/api/shopping/items", { cookie, body: { name: "사과", qty: -2, weekStart: s0.weekStart } })).status, 400);

  const many = Array.from({ length: 16 }, (_, i) => `태그${i}`);
  assert.equal((await call(env, "PATCH", `/api/members/${s0.me.id}`, { cookie, body: { avoid: many } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/members/${s0.me.id}`, { cookie, body: { avoid: ["가".repeat(21)] } })).status, 400);

  const xss = await call(env, "POST", "/api/recipes", {
    cookie, body: { title: "<script>alert(1)</script>맛있는 밥", baseServings: 4, ingredients: [] },
  });
  assert.equal(xss.status, 201);
  assert.equal(xss.data.recipe.title, "<script>alert(1)</script>맛있는 밥");
  assert.equal(xss.data.recipe.isSeed, false);

  // 기준 인분·인원·문자 정규화(전각/공백)
  const patched = await call(env, "PATCH", "/api/room", { cookie, body: { region: "  양평군   서종면  " } });
  assert.equal(patched.data.room.region, "양평군 서종면");

  const pw = await call(env, "PATCH", "/api/room", { cookie, body: { password: "9999" } });
  assert.equal(pw.status, 200);
  assert.equal(pw.data.room.hasPassword, true);
  const cleared = await call(env, "PATCH", "/api/room", { cookie, body: { clearPassword: true } });
  assert.equal(cleared.data.room.hasPassword, false);
});

// ============================================================
// 방 간 레시피 공유 광장 · 댓글
// ============================================================
test("방 간 레시피 공유: 비공개 격리, 공유 토글, 광장 목록·검색, 가져오기(출처·인분 환산)", async (t) => {
  const env = await newEnv(t);
  const roomA = await createRoom(env, { roomName: "김씨네 식탁", baseServings: 8, name: "상수" });
  const roomB = await createRoom(env, { roomName: "이씨네 식탁", baseServings: 6, name: "미영" });
  const cookieA = roomA.cookie;
  const cookieB = roomB.cookie;

  // 세션 없이는 공유 API 모두 거부
  assert.equal((await call(env, "GET", "/api/shared-recipes")).status, 401);
  assert.equal((await call(env, "POST", `/api/recipes/${"0".repeat(32)}/share`, { body: {} })).status, 401);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${"0".repeat(32)}/import`, { body: {} })).status, 401);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${"0".repeat(32)}/comments`)).status, 401);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${"0".repeat(32)}/comments`, { body: { content: "x" } })).status, 401);

  const made = await call(env, "POST", "/api/recipes", {
    cookie: cookieA,
    body: {
      title: "할머니식 잡채", description: "명절에 꼭 나오는 잡채", baseServings: 4,
      ingredients: [{ name: "당면", qty: 200, unit: "g" }, { name: "시금치", qty: 100, unit: "g" }, { name: "간장", qty: 2, unit: "큰술" }],
      steps: "1. 당면을 불린다.\n2. 채소와 함께 볶는다.",
    },
  });
  assert.equal(made.status, 201);
  const rec = made.data.recipe;
  assert.equal(rec.isShared, false);
  assert.equal(rec.forkedFromRoomName, "");
  assert.equal(rec.commentCount, 0);

  // 비공개 레시피는 다른 방에서 광장·가져오기·댓글로 접근할 수 없다 (404)
  let listB = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(listB.status, 200);
  assert.equal(listB.data.recipes.length, 0);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieB, body: {} })).status, 404);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB })).status, 404);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "비공개 댓글" } })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${"a".repeat(32)}`, { cookie: cookieB })).status, 404);
  // 다른 방 레시피는 공유 토글도 불가
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieB, body: {} })).status, 404);

  // A 방이 공유 토글 → 광장에 노출
  const shared1 = await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} });
  assert.equal(shared1.status, 200);
  assert.equal(shared1.data.shared, true);
  assert.equal(shared1.data.recipe.isShared, true);
  assert.ok(shared1.data.recipe.sharedAt);
  assert.equal(findRecipe(await getState(env, cookieA), "할머니식 잡채").isShared, true);

  listB = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(listB.data.recipes.length, 1);
  const item = listB.data.recipes[0];
  assert.equal(item.id, rec.id);
  assert.equal(item.title, "할머니식 잡채");
  assert.equal(item.roomName, "김씨네 식탁");
  assert.equal(item.baseServings, 4);
  assert.equal(item.myBaseServings, 6);
  assert.equal(item.factor, 1.5);
  assert.equal(findIng(item, "당면").qty, 200);
  assert.equal(findIng(item, "당면").scaledQty, 300);
  assert.equal(findIng(item, "시금치").scaledQty, 150);
  assert.equal(findIng(item, "간장").unit, "큰술");
  assert.equal(item.commentCount, 0);
  assert.equal(item.isMine, false);
  assert.ok(item.steps.includes("당면을 불린다"));

  // 자기 방에서는 isMine = true
  const listA = await call(env, "GET", "/api/shared-recipes", { cookie: cookieA });
  assert.equal(listA.data.recipes[0].isMine, true);

  // 검색: 제목·재료·방 이름
  const search = async (q) => (await call(env, "GET", `/api/shared-recipes?q=${encodeURIComponent(q)}`, { cookie: cookieB })).data.recipes;
  assert.equal((await search("잡채")).length, 1);
  assert.equal((await search("시금치")).length, 1);
  assert.equal((await search("김씨네")).length, 1);
  assert.equal((await search("없는메뉴")).length, 0);

  // B 방으로 가져오기: 복사본 생성, 출처 기록, 기본 비공개, 우리 집 인분 환산
  const imported = await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieB, body: {} });
  assert.equal(imported.status, 201);
  const copy = imported.data.recipe;
  assert.notEqual(copy.id, rec.id);
  assert.equal(copy.title, "할머니식 잡채");
  assert.equal(copy.forkedFromRecipeId, rec.id);
  assert.equal(copy.forkedFromRoomName, "김씨네 식탁");
  assert.equal(copy.isShared, false);
  assert.equal(copy.baseServings, 4);
  assert.equal(copy.factor, 1.5);
  assert.equal(findIng(copy, "당면").qty, 200);
  assert.equal(findIng(copy, "당면").scaledQty, 300);
  assert.equal(imported.data.sourceRoomName, "김씨네 식탁");

  const stB = await getState(env, cookieB);
  const forked = findRecipe(stB, "할머니식 잡채");
  assert.ok(forked, "가져온 레시피가 우리 방 목록에 있어야 한다");
  assert.equal(forked.forkedFromRoomName, "김씨네 식탁");
  assert.equal(forked.isShared, false);
  assert.equal(stB.recipes.length, 10); // 시드 9 + 가져온 1

  // 같은 레시피를 다시 가져오면 이름이 겹치지 않게 출처 방 이름이 붙는다
  const imported2 = await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieB, body: {} });
  assert.equal(imported2.status, 201);
  assert.notEqual(imported2.data.recipe.title, "할머니식 잡채");
  assert.ok(imported2.data.recipe.title.includes("김씨네 식탁"));
  assert.equal(imported2.data.recipe.forkedFromRoomName, "김씨네 식탁");

  // 가져온 레시피는 우리 방에서 자유롭게 수정 가능
  const edited = await call(env, "PATCH", `/api/recipes/${copy.id}`, { cookie: cookieB, body: { title: "우리집 잡채" } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.recipe.forkedFromRoomName, "김씨네 식탁");
  assert.equal(edited.data.recipe.isShared, false);

  // 자기 방이 이미 가진 레시피는 가져오기 불가
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieA, body: {} })).status, 400);

  // 공유 해제 → 광장·가져오기 다시 차단
  const shared2 = await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} });
  assert.equal(shared2.data.shared, false);
  assert.equal(shared2.data.recipe.isShared, false);
  assert.equal(shared2.data.sharedAt, null);
  listB = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(listB.data.recipes.length, 0);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieB, body: {} })).status, 404);

  // 명시적 shared 값으로도 토글 가능
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: { shared: true } })).data.shared, true);
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: { shared: true } })).data.shared, true);
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: { shared: false } })).data.shared, false);
});

test("공유 레시피 댓글: 작성·조회·삭제 권한(403)·공유 해제 시 차단", async (t) => {
  const env = await newEnv(t);
  const roomA = await createRoom(env, { roomName: "김씨네 식탁", baseServings: 8, name: "상수" });
  const roomB = await createRoom(env, { roomName: "이씨네 식탁", baseServings: 6, name: "미영" });
  const cookieA = roomA.cookie;
  const cookieB = roomB.cookie;
  const joinB = await call(env, "POST", "/api/join", { body: { code: roomB.data.room.code, name: "아들" } });
  assert.equal(joinB.status, 200);

  const stA = await getState(env, cookieA);
  const rec = findRecipe(stA, "제육볶음");
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} })).status, 200);

  // 댓글 내용 검증
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "   " } })).status, 400);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: 123 } })).status, 400);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: {} })).status, 400);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "가".repeat(501) } })).status, 400);
  const maxLen = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "가".repeat(500) } });
  assert.equal(maxLen.status, 201);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${maxLen.data.comment.id}`, { cookie: cookieB })).status, 200);

  // 작성 (XSS 문자는 원문 저장, 화면에서 이스케이프)
  const c1 = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, {
    cookie: cookieB, body: { content: "<b>정말 맛있어요</b> 우리 집은 당근 빼요" },
  });
  assert.equal(c1.status, 201);
  const commentB = c1.data.comment;
  assert.equal(commentB.authorName, "미영");
  assert.equal(commentB.roomName, "이씨네 식탁");
  assert.equal(commentB.content, "<b>정말 맛있어요</b> 우리 집은 당근 빼요");
  assert.equal(commentB.isMine, true);
  assert.ok(commentB.createdAt);

  const c2 = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, {
    cookie: cookieA, body: { content: "우리 집은 고추장 듬뿍 넣어요" },
  });
  assert.equal(c2.status, 201);
  const commentA = c2.data.comment;
  assert.equal(commentA.roomName, "김씨네 식탁");
  assert.equal(commentA.authorName, "상수");

  // 조회: 작성 순서, 방 이름·작성자·본인 여부
  const listB = await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB });
  assert.equal(listB.status, 200);
  assert.equal(listB.data.count, 2);
  assert.equal(listB.data.comments[0].id, commentB.id);
  assert.equal(listB.data.comments[0].isMine, true);
  assert.equal(listB.data.comments[0].roomName, "이씨네 식탁");
  assert.equal(listB.data.comments[1].id, commentA.id);
  assert.equal(listB.data.comments[1].isMine, false);
  assert.equal(listB.data.comments[1].roomName, "김씨네 식탁");

  const listA = await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieA });
  assert.equal(listA.data.comments[0].isMine, false);
  assert.equal(listA.data.comments[1].isMine, true);

  // 광장 목록의 댓글 수·댓글순 정렬
  const stA2 = await getState(env, cookieA);
  const curry = findRecipe(stA2, "카레라이스");
  await call(env, "POST", `/api/recipes/${curry.id}/share`, { cookie: cookieA, body: {} });
  const plazaLatest = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(plazaLatest.data.recipes.find((r) => r.id === rec.id).commentCount, 2);
  assert.equal(plazaLatest.data.recipes.find((r) => r.id === curry.id).commentCount, 0);
  const plazaByComments = await call(env, "GET", "/api/shared-recipes?sort=comments", { cookie: cookieB });
  assert.equal(plazaByComments.data.recipes[0].id, rec.id);
  assert.equal(plazaByComments.data.recipes[1].id, curry.id);

  // 삭제 권한: 쓴 사람 본인과 레시피 주인 방만 삭제할 수 있다
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${commentA.id}`, { cookie: cookieB })).status, 403);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${commentB.id}`, { cookie: joinB.cookie })).status, 403);
  const spam = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "광고 댓글" } });
  assert.equal(spam.status, 201);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${spam.data.comment.id}`, { cookie: cookieA })).status, 200);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${"f".repeat(32)}`, { cookie: cookieB })).status, 404);

  // 본인 댓글 삭제
  const del = await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${commentB.id}`, { cookie: cookieB });
  assert.equal(del.status, 200);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB })).data.count, 1);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${commentB.id}`, { cookie: cookieB })).status, 404);

  // 공유 해제 시 광장·댓글 접근 차단 (조회·작성·삭제 모두 404)
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} })).status, 200);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB })).status, 404);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieA })).status, 404);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "다시 공유 전" } })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/shared-recipes/${rec.id}/comments/${commentA.id}`, { cookie: cookieA })).status, 404);

  // 다시 공유한 뒤 댓글이 달린 레시피를 삭제해도 오류 없이 정리된다
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} })).status, 200);
  const c3 = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "삭제 전 댓글" } });
  assert.equal(c3.status, 201);
  const removed = await call(env, "DELETE", `/api/recipes/${rec.id}`, { cookie: cookieA });
  assert.equal(removed.status, 200);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB })).status, 404);
  const plazaAfter = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(plazaAfter.data.recipes.some((r) => r.id === rec.id), false);
});

test("사진 공유: 레시피·광장·가져오기·댓글 사진 저장과 검증(위험 MIME·용량 차단)", async (t) => {
  const env = await newEnv(t);
  const roomA = await createRoom(env, { roomName: "김씨네 식탁", baseServings: 8, name: "상수" });
  const roomB = await createRoom(env, { roomName: "이씨네 식탁", baseServings: 6, name: "미영" });
  const cookieA = roomA.cookie;
  const cookieB = roomB.cookie;
  const JPEG = "data:image/jpeg;base64," + "A".repeat(1200);
  const WEBP = "data:image/webp;base64," + "B".repeat(800);
  const PNG = "data:image/png;base64," + "C".repeat(800);
  const JPG = "data:image/jpg;base64," + "D".repeat(400);

  // 1) 레시피 대표 사진 저장
  const made = await call(env, "POST", "/api/recipes", {
    cookie: cookieA,
    body: {
      title: "사진 잡채", description: "사진이 있는 잡채", baseServings: 4,
      ingredients: [{ name: "당면", qty: 200, unit: "g" }],
      steps: "1. 볶는다.", photoData: JPEG,
    },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data).slice(0, 300));
  const rec = made.data.recipe;
  assert.equal(rec.hasPhoto, true); assert.equal(rec.photoData, null);
  assert.equal(findRecipe(await getState(env, cookieA), "사진 잡채").hasPhoto, true);
  assert.equal((await call(env, "GET", `/api/recipes/${rec.id}/photo`, { cookie: cookieA })).data.photoData, JPEG);
  assert.equal((await call(env, "GET", `/api/recipes/${rec.id}/photo`, { cookie: cookieB })).status, 404);

  // 사진 없이 추가하면 photoData 는 null
  const plain = await call(env, "POST", "/api/recipes", {
    cookie: cookieA, body: { title: "사진 없는 국", baseServings: 4, ingredients: [], steps: "" },
  });
  assert.equal(plain.status, 201);
  assert.equal(plain.data.recipe.hasPhoto, false); assert.equal(plain.data.recipe.photoData, null);
  // 빈 문자열·null 도 사진 없음으로 허용
  const blank = await call(env, "POST", "/api/recipes", {
    cookie: cookieA, body: { title: "빈 사진 레시피", baseServings: 4, ingredients: [], steps: "", photoData: "" },
  });
  assert.equal(blank.status, 201);
  assert.equal(blank.data.recipe.hasPhoto, false);

  // 2) 레시피 수정: 교체·제거
  const patched = await call(env, "PATCH", `/api/recipes/${rec.id}`, { cookie: cookieA, body: { photoData: WEBP } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.recipe.hasPhoto, true);
  assert.equal((await call(env, "GET", `/api/recipes/${rec.id}/photo`, { cookie: cookieA })).data.photoData, WEBP);
  const cleared = await call(env, "PATCH", `/api/recipes/${rec.id}`, { cookie: cookieA, body: { photoData: null } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.recipe.hasPhoto, false);
  assert.equal(findRecipe(await getState(env, cookieA), "사진 잡채").hasPhoto, false);
  const restored = await call(env, "PATCH", `/api/recipes/${rec.id}`, { cookie: cookieA, body: { photoData: JPEG } });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.recipe.hasPhoto, true);

  // 3) 공유 광장 노출
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: cookieA, body: {} })).status, 200);
  const plazaB = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(plazaB.status, 200);
  const plazaItem = plazaB.data.recipes.find((r) => r.id === rec.id);
  assert.ok(plazaItem);
  assert.equal(plazaItem.hasPhoto, true); assert.equal(plazaItem.photoData, null);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/photo`, { cookie: cookieB })).data.photoData, JPEG);

  // 4) 가져오기: photo_data 도 함께 복사
  const imported = await call(env, "POST", `/api/shared-recipes/${rec.id}/import`, { cookie: cookieB, body: {} });
  assert.equal(imported.status, 201);
  assert.equal(imported.data.recipe.hasPhoto, true);
  const copyInState = findRecipe(await getState(env, cookieB), "사진 잡채");
  assert.equal(copyInState.hasPhoto, true);

  // 5) 댓글 사진 첨부·조회
  const withPhoto = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, {
    cookie: cookieB, body: { content: "따라 해봤어요", photoData: PNG },
  });
  assert.equal(withPhoto.status, 201, JSON.stringify(withPhoto.data).slice(0, 300));
  assert.equal(withPhoto.data.comment.hasPhoto, true); assert.equal(withPhoto.data.comment.photoData, null);
  const textOnly = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, {
    cookie: cookieB, body: { content: "사진 없는 댓글" },
  });
  assert.equal(textOnly.status, 201);
  assert.equal(textOnly.data.comment.hasPhoto, false);
  const commentList = await call(env, "GET", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieA });
  assert.equal(commentList.status, 200);
  assert.equal(commentList.data.comments[0].hasPhoto, true);
  assert.equal((await call(env, "GET", `/api/shared-recipes/${rec.id}/comments/${commentList.data.comments[0].id}/photo`, { cookie: cookieB })).data.photoData, PNG);
  assert.equal(commentList.data.comments[0].content, "따라 해봤어요");
  assert.equal(commentList.data.comments[1].hasPhoto, false);

  // 6) 허용되지 않은 MIME·형식 차단 (SVG 등 스크립트 위험 포맷 포함 400)
  const SVG = "data:image/svg+xml;base64," + Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>").toString("base64");
  for (const bad of [SVG, "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==", "javascript:alert(1)", "data:image/gif;base64,AAAA", "https://example.com/a.jpg", 123]) {
    const res = await call(env, "POST", "/api/recipes", {
      cookie: cookieA, body: { title: "나쁜 사진 " + String(bad).slice(-8), baseServings: 4, ingredients: [], steps: "", photoData: bad },
    });
    assert.equal(res.status, 400, `허용되지 않은 사진은 400이어야 한다: ${String(bad).slice(0, 40)}`);
  }
  // 잘못된 형식의 수정은 기존 사진을 바꾸지 않는다
  assert.equal((await call(env, "PATCH", `/api/recipes/${rec.id}`, { cookie: cookieA, body: { photoData: SVG } })).status, 400);
  assert.equal(findRecipe(await getState(env, cookieA), "사진 잡채").hasPhoto, true);
  assert.equal((await call(env, "GET", `/api/recipes/${rec.id}/photo`, { cookie: cookieA })).data.photoData, JPEG);
  assert.equal((await call(env, "GET", `/api/recipes/${rec.id}/photo`, { cookie: cookieB })).status, 404);
  // 댓글에도 같은 검증 적용
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "svg", photoData: SVG } })).status, 400);
  assert.equal((await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: cookieB, body: { content: "html", photoData: "data:text/html;base64,AAAA" } })).status, 400);

  // 7) 크기 상한: 220,000자 초과는 400 + 안내 문구, 정확히 220,000자는 허용
  const prefix = "data:image/jpeg;base64,";
  const tooBig = prefix + "A".repeat(220000 - prefix.length + 1);
  assert.equal(tooBig.length, 220001);
  const bigRes = await call(env, "POST", "/api/recipes", {
    cookie: cookieA, body: { title: "너무 큰 사진", baseServings: 4, ingredients: [], steps: "", photoData: tooBig },
  });
  assert.equal(bigRes.status, 400);
  assert.ok(bigRes.data.error.includes("사진 용량이 너무 큽니다"), bigRes.data.error);
  const bigComment = await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, {
    cookie: cookieB, body: { content: "너무 큰 댓글 사진", photoData: tooBig },
  });
  assert.equal(bigComment.status, 400);
  assert.ok(bigComment.data.error.includes("사진 용량이 너무 큽니다"));

  const maxPrefix = "data:image/jpg;base64,";
  const maxLen = maxPrefix + "D".repeat(220000 - maxPrefix.length);
  assert.equal(maxLen.length, 220000);
  const okMax = await call(env, "POST", "/api/recipes", {
    cookie: cookieA, body: { title: "꽉 찬 사진", baseServings: 4, ingredients: [], steps: "", photoData: maxLen },
  });
  assert.equal(okMax.status, 201, JSON.stringify(okMax.data).slice(0, 200));
  assert.equal(okMax.data.recipe.hasPhoto, true);
  // JPG 확장자 MIME 도 허용된다
  const jpgRes = await call(env, "PATCH", `/api/recipes/${rec.id}`, { cookie: cookieA, body: { photoData: JPG } });
  assert.equal(jpgRes.status, 200);
  assert.equal(jpgRes.data.recipe.hasPhoto, true);
});

test("기존 DB(photo_data 컬럼 없는 스키마)도 ensureShareSchema가 무중단 보강한다", async (t) => {
  const oldSchema = schemaSql
    .replace(/,([^\n]*)\n  photo_data TEXT[^\n]*\n\);/g, "$1\n);")
    .replace(/\n  photo_data TEXT,[^\n]*/g, "");
  assert.ok(!oldSchema.includes("photo_data"), "이전 스키마 시뮬레이션에 photo_data 가 없어야 한다");
  const DB = await openDb(oldSchema);
  t.after(() => DB.close());
  const env = { DB };

  const roomA = await createRoom(env, { roomName: "옛날 식탁", baseServings: 6, name: "상수" });
  const roomB = await createRoom(env, { roomName: "옆집 식탁", baseServings: 4, name: "미영" });
  // 인증 요청을 보내면 ensureShareSchema 가 recipes·recipe_comments 의 photo_data 컬럼을 보강한다
  await getState(env, roomA.cookie);
  await getState(env, roomB.cookie);

  const PHOTO = "data:image/webp;base64," + "E".repeat(600);
  const made = await call(env, "POST", "/api/recipes", {
    cookie: roomA.cookie,
    body: { title: "보강 후 사진 레시피", baseServings: 4, ingredients: [], steps: "", photoData: PHOTO },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data).slice(0, 300));
  assert.equal(made.data.recipe.hasPhoto, true);

  const recId = made.data.recipe.id;
  assert.equal((await call(env, "POST", `/api/recipes/${recId}/share`, { cookie: roomA.cookie, body: {} })).status, 200);
  const plazaB = await call(env, "GET", "/api/shared-recipes", { cookie: roomB.cookie });
  assert.equal(plazaB.data.recipes.find((r) => r.id === recId).hasPhoto, true);

  const comment = await call(env, "POST", `/api/shared-recipes/${recId}/comments`, {
    cookie: roomB.cookie, body: { content: "보강 후 댓글 사진", photoData: PHOTO },
  });
  assert.equal(comment.status, 201, JSON.stringify(comment.data).slice(0, 300));
  assert.equal(comment.data.comment.hasPhoto, true);

  // 두 번째 호출(이미 컬럼이 있는 상태)도 오류 없이 통과해야 한다
  const again = await call(env, "GET", "/api/shared-recipes", { cookie: roomB.cookie });
  assert.equal(again.status, 200);
  assert.equal(again.data.recipes[0].hasPhoto, true);
});

test("레시피 음식 분류: 생성·수정·검증, 공유 광장 분류 필터, 가져오기 시 분류 복사", async (t) => {
  const env = await newEnv(t);
  const roomA = await createRoom(env, { roomName: "김씨네 식탁", baseServings: 8, name: "상수" });
  const roomB = await createRoom(env, { roomName: "이씨네 식탁", baseServings: 6, name: "미영" });
  const cookieA = roomA.cookie;
  const cookieB = roomB.cookie;

  // 1) 분류를 생략하면 기본값 '한식'
  const def = await call(env, "POST", "/api/recipes", {
    cookie: cookieA, body: { title: "시금치 나물", baseServings: 4, ingredients: [{ name: "시금치", qty: 200, unit: "g" }], steps: "" },
  });
  assert.equal(def.status, 201);
  assert.equal(def.data.recipe.category, "한식");
  assert.equal(findRecipe(await getState(env, cookieA), "시금치 나물").category, "한식");

  // 2) 분류를 지정해 추가
  const camp = await call(env, "POST", "/api/recipes", {
    cookie: cookieA,
    body: {
      title: "야외 솥뚜껑 어묵탕", category: "캠핑·야외", baseServings: 4,
      ingredients: [{ name: "어묵", qty: 400, unit: "g" }, { name: "무", qty: 0.5, unit: "개" }], steps: "1. 끓인다.",
    },
  });
  assert.equal(camp.status, 201);
  assert.equal(camp.data.recipe.category, "캠핑·야외");
  const campId = camp.data.recipe.id;
  const listed = await call(env, "GET", "/api/recipes", { cookie: cookieA });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.recipes.find((r) => r.id === campId).category, "캠핑·야외");
  assert.ok(listed.data.recipes.every((r) => typeof r.category === "string" && r.category.length > 0), "모든 레시피에 category 가 있다");

  // 3) 유효하지 않은 분류는 명시적 400 (생략만 기본값을 쓴다)
  for (const bad of ["이탈리안", "해산물", "", null, 123, true, "한 식"]) {
    const res = await call(env, "POST", "/api/recipes", {
      cookie: cookieA, body: { title: `잘못된 분류 ${String(bad)}`, category: bad, baseServings: 4, ingredients: [] },
    });
    assert.equal(res.status, 400, `잘못된 분류 ${JSON.stringify(bad)}는 400이어야 한다`);
  }
  const stateAfterBad = await getState(env, cookieA);
  assert.equal(stateAfterBad.recipes.length, 9 + 2, "400으로 거절된 레시피는 저장되지 않는다");

  // 4) 수정: 분류 변경, 잘못된 분류는 400이고 기존 값 유지
  const patched = await call(env, "PATCH", `/api/recipes/${campId}`, { cookie: cookieA, body: { category: "한식" } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.recipe.category, "한식");
  assert.equal((await call(env, "PATCH", `/api/recipes/${campId}`, { cookie: cookieA, body: { category: "없는분류" } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/recipes/${campId}`, { cookie: cookieA, body: { category: null } })).status, 400);
  assert.equal(findRecipe(await getState(env, cookieA), "야외 솥뚜껑 어묵탕").category, "한식");
  const back = await call(env, "PATCH", `/api/recipes/${campId}`, { cookie: cookieA, body: { category: "캠핑·야외" } });
  assert.equal(back.status, 200);
  assert.equal(back.data.recipe.category, "캠핑·야외");
  // 다른 방 레시피의 분류는 바꿀 수 없다
  assert.equal((await call(env, "PATCH", `/api/recipes/${campId}`, { cookie: cookieB, body: { category: "한식" } })).status, 404);

  // 5) 공유 광장: 응답에 category 포함, ?category= 필터
  const jeyuk = findRecipe(await getState(env, cookieA), "제육볶음");
  await call(env, "POST", `/api/recipes/${jeyuk.id}/share`, { cookie: cookieA, body: {} });
  await call(env, "POST", `/api/recipes/${campId}/share`, { cookie: cookieA, body: {} });

  const all = await call(env, "GET", "/api/shared-recipes", { cookie: cookieB });
  assert.equal(all.status, 200);
  assert.equal(all.data.recipes.length, 2);
  assert.equal(all.data.recipes.find((r) => r.id === campId).category, "캠핑·야외");
  assert.equal(all.data.recipes.find((r) => r.id === jeyuk.id).category, "한식");

  const plazaBy = async (category, extra = "") =>
    await call(env, "GET", `/api/shared-recipes?category=${encodeURIComponent(category)}${extra}`, { cookie: cookieB });
  const onlyCamp = await plazaBy("캠핑·야외");
  assert.equal(onlyCamp.status, 200);
  assert.deepEqual(onlyCamp.data.recipes.map((r) => r.id), [campId]);
  assert.equal(onlyCamp.data.category, "캠핑·야외");
  const onlyKorean = await plazaBy("한식");
  assert.equal(onlyKorean.status, 200);
  assert.deepEqual(onlyKorean.data.recipes.map((r) => r.id), [jeyuk.id]);
  const none = await plazaBy("중식");
  assert.equal(none.status, 200);
  assert.equal(none.data.recipes.length, 0);
  const whole = await plazaBy("전체");
  assert.equal(whole.status, 200);
  assert.equal(whole.data.recipes.length, 2);
  // 검색어와 분류를 함께 적용
  const combined = await call(env, "GET", `/api/shared-recipes?q=${encodeURIComponent("제육")}&category=${encodeURIComponent("캠핑·야외")}`, { cookie: cookieB });
  assert.equal(combined.data.recipes.length, 0);
  // 잘못된 분류 필터는 400, 빈 값은 전체
  assert.equal((await plazaBy("해산물")).status, 400);
  assert.equal((await plazaBy("")).status, 200);

  // 6) 가져오기: 원본 분류를 그대로 복사
  const imported = await call(env, "POST", `/api/shared-recipes/${campId}/import`, { cookie: cookieB, body: {} });
  assert.equal(imported.status, 201);
  assert.equal(imported.data.recipe.category, "캠핑·야외");
  const stB = await getState(env, cookieB);
  assert.equal(findRecipe(stB, "야외 솥뚜껑 어묵탕").category, "캠핑·야외");
});

test("기존 DB(category 컬럼 없는 스키마)도 ensureShareSchema가 분류 컬럼을 무중단 보강한다", async (t) => {
  const oldSchema = schemaSql.replace(/\n  category TEXT NOT NULL DEFAULT '한식',[^\n]*/, "");
  assert.ok(!oldSchema.includes("DEFAULT '한식'"), "이전 스키마 시뮬레이션에 recipes.category 가 없어야 한다");
  const DB = await openDb(oldSchema);
  t.after(() => DB.close());
  const env = { DB };

  // 예전 스키마에 이미 방·구성원·레시피가 쌓여 있던 상황을 직접 만든다
  const now = new Date().toISOString();
  const roomId = "1".repeat(32);
  const memberId = "2".repeat(32);
  const recipeId = "3".repeat(32);
  const token = "ab".repeat(32);
  const sqlRun = (sql, ...args) => DB.prepare(sql).bind(...args).run();
  await sqlRun("INSERT INTO rooms (id, name, code, region, base_servings, created_at) VALUES (?, ?, ?, ?, ?, ?)", roomId, "옛날 식탁", "OLD234", "", 4, now);
  await sqlRun("INSERT INTO members (id, room_id, name, name_norm, role, avoid, created_at, last_active_at) VALUES (?, ?, ?, ?, 'owner', '[]', ?, ?)",
    memberId, roomId, "상수", "상수", now, now);
  await sqlRun("INSERT INTO sessions (token_hash, member_id, room_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    createHash("sha256").update(token).digest("hex"), memberId, roomId, new Date(Date.now() + 86400000).toISOString(), now);
  await sqlRun("INSERT INTO recipes (id, room_id, title, description, base_servings, ingredients, steps, is_seed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    recipeId, roomId, "옛 제육볶음", "", 4, JSON.stringify([{ name: "돼지고기", qty: 500, unit: "g" }]), "", now, now);
  const cookie = `fmb_session=${token}`;

  // 인증 요청을 보내면 ensureShareSchema 가 recipes.category 컬럼을 기본값 '한식'으로 보강한다
  const st = await getState(env, cookie);
  assert.equal(st.recipes.length, 1);
  assert.equal(st.recipes[0].id, recipeId);
  assert.equal(st.recipes[0].category, "한식");
  assert.deepEqual(st.recipeCategories, ["한식", "중식", "일식", "양식", "분식·간식", "캠핑·야외", "기타"]);

  // 보강 후에는 분류 지정 생성·수정·공유 필터가 모두 동작한다
  const made = await call(env, "POST", "/api/recipes", {
    cookie, body: { title: "보강 후 캠핑 요리", category: "캠핑·야외", baseServings: 4, ingredients: [], steps: "" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data).slice(0, 200));
  assert.equal(made.data.recipe.category, "캠핑·야외");
  const patched = await call(env, "PATCH", `/api/recipes/${recipeId}`, { cookie, body: { category: "분식·간식" } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.recipe.category, "분식·간식");
  assert.equal((await call(env, "POST", `/api/recipes/${made.data.recipe.id}/share`, { cookie, body: {} })).status, 200);
  const plaza = await call(env, "GET", `/api/shared-recipes?category=${encodeURIComponent("캠핑·야외")}`, { cookie });
  assert.equal(plaza.status, 200);
  assert.equal(plaza.data.recipes.length, 1);
  assert.equal(plaza.data.recipes[0].id, made.data.recipe.id);

  // 두 번째 호출(이미 컬럼이 있는 상태)도 오류 없이 통과한다
  assert.equal((await call(env, "GET", "/api/state", { cookie })).status, 200);

  // 예전 스키마 DB에서 바로 새 방을 만들어도 시드 9종이 분류와 함께 들어간다
  const DB2 = await openDb(oldSchema);
  t.after(() => DB2.close());
  const env2 = { DB: DB2 };
  const room2 = await createRoom(env2, { roomName: "새 방", baseServings: 4, name: "미영" });
  const st2 = await getState(env2, room2.cookie);
  assert.equal(st2.recipes.length, 9);
  assert.equal(findRecipe(st2, "캠핑 바비큐 모둠").category, "캠핑·야외");
  assert.equal(findRecipe(st2, "제육볶음").category, "한식");
});

// ============================================================
// 배포 전 개선: 속도 제한·개인 비밀번호·권한·사진 쿼터·장보기 정확도·주별 투표
test("속도 제한: 방 코드 미리보기·방 만들기·입장에 429를 적용한다", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { name: "상수" });
  const code = created.data.room.code;
  let last = 0;
  for (let i = 0; i < 31; i++) {
    last = (await call(env, "GET", `/api/room-preview?code=${code}`)).status;
  }
  assert.equal(last, 429);
  // 다른 접속 주소는 제한에 걸리지 않는다
  const other = await call(env, "GET", `/api/room-preview?code=${code}`, { headers: { "cf-connecting-ip": "203.0.113.9" } });
  assert.equal(other.status, 200);
  assert.equal(other.data.name, undefined);

  // 방 만들기는 하루 5개까지 (위에서 1개 만들었으므로 4개 더 가능, 6번째는 429)
  let createLast = 0;
  for (let i = 0; i < 5; i++) {
    createLast = (await call(env, "POST", "/api/rooms", { body: { roomName: `방${i}`, name: "상수" } })).status;
  }
  assert.equal(createLast, 429);

  // 입장 시도는 10분에 30회까지
  let joinLast = 0;
  for (let i = 0; i < 31; i++) {
    joinLast = (await call(env, "POST", "/api/join", { body: { code: "ZZZZZZ", name: "아무개" }, headers: { "cf-connecting-ip": "198.51.100.7" } })).status;
  }
  assert.equal(joinLast, 429);
});

test("개인 비밀번호와 권한: 방장 사칭 차단·초기화·내보내기·세션 무효화·방 삭제", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { name: "상수", pin: "1111" });
  const code = created.data.room.code;
  const ownerCookie = created.cookie;

  // 개인 비밀번호 없이/틀리게 방장 이름으로 들어올 수 없다
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "상수", pin: null } })).status, 400);
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "상수", pin: "9999" } })).status, 401);
  const ownerAgain = await call(env, "POST", "/api/join", { body: { code, name: "상수", pin: "1111" } });
  assert.equal(ownerAgain.status, 200);
  assert.equal(ownerAgain.data.me.role, "owner");

  // 신규 구성원은 개인 비밀번호를 정해야 하고, 재입장 때 확인한다
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "12" } })).status, 400);
  const wife = await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "2222" } });
  assert.equal(wife.status, 200);
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "3333" } })).status, 401);

  // 일반 구성원은 방 설정·다른 구성원 정보를 바꿀 수 없다
  assert.equal((await call(env, "PATCH", "/api/room", { cookie: wife.cookie, body: { baseServings: 4 } })).status, 403);
  assert.equal((await call(env, "PATCH", "/api/room", { cookie: wife.cookie, body: { clearPassword: true } })).status, 403);
  const state = await getState(env, ownerCookie);
  const owner = state.members.find((m) => m.role === "owner");
  const wifeMember = state.members.find((m) => m.name === "미영");
  assert.equal(owner.hasPin, true);
  assert.equal((await call(env, "PATCH", `/api/members/${owner.id}`, { cookie: wife.cookie, body: { name: "바꿈" } })).status, 403);
  assert.equal((await call(env, "PATCH", `/api/members/${wifeMember.id}`, { cookie: wife.cookie, body: { avoid: "오이" } })).status, 200);

  // 일반 구성원은 샘플 레시피(만든 사람 없음)를 지울 수 없고, 자기가 만든 레시피는 지울 수 있다
  const seed = findRecipe(state, "제육볶음");
  assert.equal((await call(env, "DELETE", `/api/recipes/${seed.id}`, { cookie: wife.cookie })).status, 403);
  const mine = await call(env, "POST", "/api/recipes", { cookie: wife.cookie, body: { title: "미영표 국수", baseServings: 4, ingredients: [], steps: "1. 삶는다.\n2. 비빈다." } });
  assert.equal(mine.status, 201);
  assert.equal(mine.data.recipe.steps, "1. 삶는다.\n2. 비빈다."); // 조리 순서 줄바꿈 보존
  assert.equal((await call(env, "DELETE", `/api/recipes/${mine.data.recipe.id}`, { cookie: wife.cookie })).status, 200);

  // 방 비밀번호를 바꾸면 다른 기기 세션은 끊기고 방장 본인 세션은 유지된다
  const wifeSession = await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "2222" } });
  assert.equal((await call(env, "PATCH", "/api/room", { cookie: ownerCookie, body: { password: "가족비밀번호" } })).status, 200);
  assert.equal((await call(env, "GET", "/api/state", { cookie: wifeSession.cookie })).status, 401);
  assert.equal((await call(env, "GET", "/api/state", { cookie: ownerCookie })).status, 200);

  // 방장이 구성원 개인 비밀번호를 초기화하면 기존 세션이 끊기고 새 비밀번호로 들어올 수 있다
  const wife2 = await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "2222", password: "가족비밀번호" } });
  assert.equal(wife2.status, 200);
  assert.equal((await call(env, "PATCH", `/api/members/${wifeMember.id}`, { cookie: ownerCookie, body: { resetPin: true } })).status, 200);
  assert.equal((await call(env, "GET", "/api/state", { cookie: wife2.cookie })).status, 401);
  const wife3 = await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "7777", password: "가족비밀번호" } });
  assert.equal(wife3.status, 200);
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "2222", password: "가족비밀번호" } })).status, 401);

  // 본인 개인 비밀번호 변경은 지금 비밀번호 확인이 필요하다
  assert.equal((await call(env, "PATCH", `/api/members/${wifeMember.id}`, { cookie: wife3.cookie, body: { pin: "8888", currentPin: "0000" } })).status, 401);
  assert.equal((await call(env, "PATCH", `/api/members/${wifeMember.id}`, { cookie: wife3.cookie, body: { pin: "8888", currentPin: "7777" } })).status, 200);

  // 구성원 내보내기: 방장만, 세션 무효화
  assert.equal((await call(env, "DELETE", `/api/members/${owner.id}`, { cookie: wife3.cookie })).status, 403);
  assert.equal((await call(env, "DELETE", `/api/members/${wifeMember.id}`, { cookie: ownerCookie })).status, 200);
  assert.equal((await call(env, "GET", "/api/state", { cookie: wife3.cookie })).status, 401);

  // 방 삭제: 방장만, 방 코드 확인 필요
  assert.equal((await call(env, "DELETE", "/api/room", { cookie: ownerCookie, body: { confirmCode: "ZZZZZZ" } })).status, 400);
  assert.equal((await call(env, "DELETE", "/api/room", { cookie: ownerCookie, body: { confirmCode: code } })).status, 200);
  assert.equal((await call(env, "GET", "/api/state", { cookie: ownerCookie })).status, 401);
  assert.equal((await call(env, "GET", `/api/room-preview?code=${code}`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 404);
});

test("사진 쿼터와 지연 로딩: 목록 응답에 사진 원본이 없고 방별 총량을 제한한다", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { name: "상수" });
  const cookie = created.cookie;
  const BIG = "data:image/webp;base64," + "A".repeat(219900);
  let lastStatus = 0;
  for (let i = 0; i < 15; i++) {
    const res = await call(env, "POST", "/api/recipes", {
      cookie, body: { title: `사진 메뉴 ${i}`, baseServings: 4, ingredients: [], steps: "", photoData: BIG },
    });
    lastStatus = res.status;
    if (i < 13) assert.equal(res.status, 201, `사진 ${i}번째`);
  }
  assert.equal(lastStatus, 409); // 방별 사진 총량 상한 초과
  const state = await getState(env, cookie);
  assert.ok(!JSON.stringify(state).includes("A".repeat(1000)), "상태 응답에 사진 원본이 없어야 한다");
  assert.ok(state.recipes.some((r) => r.hasPhoto));
});

test("댓글 속도 제한: 한 사람이 시간당 20개를 넘기면 429", async (t) => {
  const env = await newEnv(t);
  const roomA = await createRoom(env, { name: "상수" });
  const roomB = await createRoom(env, { name: "미영" });
  const rec = findRecipe(await getState(env, roomA.cookie), "제육볶음");
  await call(env, "POST", `/api/recipes/${rec.id}/share`, { cookie: roomA.cookie, body: {} });
  let last = 0;
  for (let i = 0; i < 21; i++) {
    last = (await call(env, "POST", `/api/shared-recipes/${rec.id}/comments`, { cookie: roomB.cookie, body: { content: `댓글 ${i}` } })).status;
  }
  assert.equal(last, 429);
});

test("장보기 정확도: 단위 환산·동의어·수동 병합·소량 재료", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { name: "상수", baseServings: 4 });
  const cookie = created.cookie;
  const week = (await getState(env, cookie)).weekStart;
  const mk = async (title, ingredients, baseServings = 4) => {
    const res = await call(env, "POST", "/api/recipes", { cookie, body: { title, baseServings, ingredients, steps: "" } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.recipe;
  };
  const r1 = await mk("단위 테스트 1", [
    { name: "다진 마늘", qty: 1, unit: "큰술" },
    { name: "달걀", qty: 2, unit: "개" },
    { name: "돼지고기", qty: 0.5, unit: "kg" },
    { name: "우유", qty: 0.5, unit: "L" },
  ]);
  const r2 = await mk("단위 테스트 2", [
    { name: "간마늘", qty: 3, unit: "작은술" },
    { name: "계란", qty: 3, unit: "개" },
    { name: "돼지고기", qty: 300, unit: "g" },
    { name: "우유", qty: 200, unit: "ml" },
  ]);
  const r3 = await mk("소량 테스트", [{ name: "후춧가루", qty: 0.5, unit: "작은술" }], 30);
  for (const [i, r] of [r1, r2, r3].entries()) {
    await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: i, slot: "together", recipeId: r.id } });
  }
  // 자동 합산 전에 수동으로 계란 10개를 넣어 두면 한 줄로 합쳐진다
  const manual = await call(env, "POST", "/api/shopping/items", { cookie, body: { weekStart: week, name: "계란", qty: 10, unit: "개" } });
  assert.equal(manual.status, 201);
  await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  const state = await getState(env, cookie, week);
  const byName = new Map(state.shopping.map((it) => [it.name, it]));
  assert.equal(byName.get("다진 마늘").qty, 2); // 1큰술 + 3작은술(=1큰술)
  assert.equal(byName.get("다진 마늘").unit, "큰술");
  assert.equal(byName.get("계란").qty, 15); // 수동 10 + 달걀 2 + 계란 3 (한 줄)
  assert.equal(state.shopping.filter((it) => it.name === "계란").length, 1);
  assert.equal(byName.get("돼지고기").qty, 800); // 0.5kg + 300g
  assert.equal(byName.get("돼지고기").unit, "g");
  assert.equal(byName.get("우유").qty, 700); // 0.5L + 200ml
  assert.ok(byName.get("후춧가루").qty > 0, "소량 재료가 0으로 사라지면 안 된다");

  // 식단에서 계란 메뉴를 빼면 수동분 10개만 남는다
  const plans = state.mealPlans;
  for (const plan of plans.filter((plan) => plan.recipeId === r1.id || plan.recipeId === r2.id)) {
    await call(env, "DELETE", `/api/meal-plans/${plan.id}`, { cookie });
  }
  await call(env, "POST", "/api/shopping/generate", { cookie, body: { weekStart: week } });
  const state2 = await getState(env, cookie, week);
  assert.equal(state2.shopping.find((it) => it.name === "계란").qty, 10);
});

test("투표 주별 분리와 지난주 식단 복사", async (t) => {
  const env = await newEnv(t);
  const created = await createRoom(env, { name: "상수", baseServings: 4 });
  const cookie = created.cookie;
  const state0 = await getState(env, cookie);
  const week = state0.weekStart;
  const nextWeekDate = new Date(Date.parse(week) + 7 * 86400000).toISOString().slice(0, 10);
  const rec = findRecipe(state0, "제육볶음");
  await call(env, "POST", `/api/recipes/${rec.id}/vote`, { cookie, body: { weekStart: week } });
  await call(env, "POST", "/api/meal-plans", { cookie, body: { weekStart: week, dayOfWeek: 0, slot: "together", recipeId: rec.id } });

  // 다음 주에는 지난주 표가 보이지 않는다
  const nextState = await getState(env, cookie, nextWeekDate);
  assert.equal(findRecipe(nextState, "제육볶음").votes.count, 0);
  assert.equal(nextState.mealPlans.length, 0);
  // 이번 주 표는 그대로
  assert.equal(findRecipe(await getState(env, cookie, week), "제육볶음").votes.count, 1);

  // 지난주 식단 복사
  const copied = await call(env, "POST", "/api/meal-plans/copy-previous-week", { cookie, body: { weekStart: nextWeekDate } });
  assert.equal(copied.status, 200);
  assert.equal(copied.data.copied, 1);
  const copiedAgain = await call(env, "POST", "/api/meal-plans/copy-previous-week", { cookie, body: { weekStart: nextWeekDate } });
  assert.equal(copiedAgain.data.copied, 0);
  assert.equal(copiedAgain.data.skipped, 1);
  assert.equal((await getState(env, cookie, nextWeekDate)).mealPlans.length, 1);
});

test("기존 데이터베이스 보강: 개인 비밀번호·속도 제한·주별 투표 컬럼이 자동 적용된다", async (t) => {
  // 개선 전 스키마를 흉내 낸다: 새 컬럼·테이블 제거 + 예전 투표 유일 제약 복원
  const oldSchema = schemaSql
    .replace(/,\n  last_active_at TEXT\n\);/, "\n);")
    .replace(/\n  pin_salt TEXT,[^\n]*\n  pin_hash TEXT,\n  pin_iterations INTEGER,\n  pin_fail_count INTEGER NOT NULL DEFAULT 0,\n  pin_locked_until TEXT,/, "")
    .replace(/\n  week_start TEXT NOT NULL DEFAULT '',[^\n]*/, "")
    .replace("UNIQUE (recipe_id, member_id, week_start)", "UNIQUE (recipe_id, member_id)")
    .replace(/,\n  manual_qty REAL,[^\n]*\n  auto_qty REAL[^\n]*/, "")
    .replace(/,\n  shopping_item_id TEXT[^\n]*/, "")
    .replace(/\n-- 접속 주소\(해시\) 기준 속도 제한 기록[^\n]*\nCREATE TABLE IF NOT EXISTS rate_limits \([^;]*;/, "")
    .replace(/\nCREATE INDEX IF NOT EXISTS idx_votes_week[^\n]*/, "")
    .replace(/\nCREATE INDEX IF NOT EXISTS idx_rate_limits_window[^\n]*/, "");
  assert.ok(!oldSchema.includes("pin_hash") && !oldSchema.includes("rate_limits"), "이전 스키마 시뮬레이션");
  const DB = await openDb(oldSchema);
  t.after(() => DB.close());
  const env = { DB };

  const created = await createRoom(env, { name: "상수", pin: "1111" });
  const code = created.data.room.code;
  // 개인 비밀번호가 없던 예전 구성원도 입장 때 새로 정할 수 있다
  const joined = await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "2222" } });
  assert.equal(joined.status, 200);
  assert.equal((await call(env, "POST", "/api/join", { body: { code, name: "미영", pin: "9999" } })).status, 401);
  // 주별 투표: 같은 메뉴에 이번 주와 다음 주 모두 투표할 수 있다
  const state = await getState(env, created.cookie);
  const rec = findRecipe(state, "제육볶음");
  const nextWeekDate = new Date(Date.parse(state.weekStart) + 7 * 86400000).toISOString().slice(0, 10);
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/vote`, { cookie: created.cookie, body: { weekStart: state.weekStart } })).status, 200);
  assert.equal((await call(env, "POST", `/api/recipes/${rec.id}/vote`, { cookie: created.cookie, body: { weekStart: nextWeekDate } })).status, 200);
  assert.equal(findRecipe(await getState(env, created.cookie, nextWeekDate), "제육볶음").votes.count, 1);
});

test("새 방 알림: 환경 변수가 있을 때만 개인정보 없이 발행하고, 실패해도 방 생성은 성공한다", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = [];
  globalThis.fetch = async (url, opts) => { sent.push({ url, opts }); return new Response("ok", { status: 200 }); };

  const env = await newEnv(t, { NTFY_TOPIC: "dummy-topic-for-test" });
  const waits = [];
  const ctx = { waitUntil: (promise) => waits.push(promise) };
  const res = await handleApi(new Request("https://example.test/api/rooms", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ roomName: "비밀 방 이름", region: "양평군 서종면", baseServings: 9, name: "상수", pin: "1111" }),
  }), env, ctx);
  assert.equal(res.status, 201);
  const created = await res.json();
  await Promise.all(waits);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://ntfy.sh/");
  const payload = JSON.parse(sent[0].opts.body);
  assert.equal(payload.topic, "dummy-topic-for-test");
  assert.equal(payload.title, "우리집 식탁");
  assert.match(payload.message, /새 방이 만들어졌어요 \(기준 9인분, 전체 방 1개\)/);
  assert.equal(payload.priority, 4);
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("비밀 방 이름") && !serialized.includes(created.room.code)
    && !serialized.includes("상수") && !serialized.includes("양평"), "알림에 개인정보가 없어야 한다");

  // 알림 발행이 실패해도 방 생성은 성공한다
  globalThis.fetch = async () => { throw new Error("network down"); };
  const waits2 = [];
  const res2 = await handleApi(new Request("https://example.test/api/rooms", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ roomName: "둘째 방", baseServings: 4, name: "미영", pin: "2222" }),
  }), env, { waitUntil: (promise) => waits2.push(promise) });
  assert.equal(res2.status, 201);
  await Promise.all(waits2);

  // 환경 변수가 없으면 알림을 보내지 않는다
  let fetchCount = 0;
  globalThis.fetch = async () => { fetchCount++; return new Response("ok"); };
  const envNoTopic = await newEnv(t);
  const res3 = await handleApi(new Request("https://example.test/api/rooms", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ roomName: "셋째 방", baseServings: 4, name: "상수", pin: "1111" }),
  }), envNoTopic, { waitUntil: () => {} });
  assert.equal(res3.status, 201);
  assert.equal(fetchCount, 0);

  // 속도 제한에 걸린 방 생성 시도에는 알림을 보내지 않는다
  const envLimited = await newEnv(t, { NTFY_TOPIC: "dummy-topic-for-test", NTFY_SERVER: "https://ntfy.example.test/" });
  const sentLimited = [];
  globalThis.fetch = async (url, opts) => { sentLimited.push({ url, opts }); return new Response("ok"); };
  let lastStatus = 0;
  for (let i = 0; i < 6; i++) {
    const waitsN = [];
    const r = await handleApi(new Request("https://example.test/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomName: `방${i}`, baseServings: 4, name: "상수", pin: "1111" }),
    }), envLimited, { waitUntil: (promise) => waitsN.push(promise) });
    lastStatus = r.status;
    await Promise.all(waitsN);
  }
  assert.equal(lastStatus, 429);
  assert.equal(sentLimited.length, 5); // 실제로 만들어진 5개만 알림
  assert.equal(sentLimited[0].url, "https://ntfy.example.test/");
});

test("정적 검증: 프론트/백엔드 공유 API 경로 일치, CSP·XSS 안전 규칙", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const apiJs = fs.readFileSync(path.join(__dirname, "../functions/api/[[path]].js"), "utf8");
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const headers = fs.readFileSync(path.join(__dirname, "../public/_headers"), "utf8");

  // 프론트가 호출하는 공유 API 경로가 백엔드 라우터에 모두 있다
  for (const frag of ["/shared-recipes", "/comments", "/share", "/import"]) {
    assert.ok(appJs.includes(frag), `app.js가 ${frag} 경로를 사용해야 한다`);
  }
  for (const frag of ["recipes\\/([0-9a-f]{32})\\/share", "shared-recipes", "\\/import$", "\\/comments$", "comments\\/([0-9a-f]{32})$"]) {
    assert.ok(apiJs.includes(frag), `백엔드 라우터에 ${frag} 경로가 있어야 한다`);
  }

  // 인라인 스크립트·이벤트 핸들러·동적 코드 실행 금지 (CSP script-src 'self')
  assert.ok(!/onclick\s*=|onerror\s*=|onload\s*=/i.test(html), "index.html에 인라인 이벤트 핸들러 금지");
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "index.html에 인라인 스크립트 금지");
  assert.ok(!/onclick\s*=|onerror\s*=|onload\s*=/i.test(appJs), "app.js가 인라인 이벤트 핸들러 문자열을 만들지 않는다");
  assert.ok(!/\beval\s*\(|new Function\s*\(/.test(appJs), "app.js에 eval/new Function 금지");
  assert.ok(headers.includes("script-src 'self'") && !headers.includes("unsafe-inline") && !headers.includes("unsafe-eval"),
    "CSP는 self 스크립트만 허용해야 한다");
  // 댓글·공유 레시피 등 사용자 입력은 esc()로 이스케이프해 innerHTML에 넣는다
  assert.ok(appJs.includes("${esc(c.content)}"), "댓글 내용은 esc()로 이스케이프");
  assert.ok(appJs.includes("${esc(r.roomName)}"), "방 이름은 esc()로 이스케이프");
  assert.ok(appJs.includes("${esc(c.authorName)}"), "작성자 이름은 esc()로 이스케이프");

  // ---- 사진 공유 기능 정적 검증 ----
  // CSP: Data URL 이미지 렌더링을 위해 img-src 'self' data: 허용
  assert.ok(/img-src[^;]*'self'[^;]*data:/.test(headers), "CSP img-src 에 self 와 data: 가 허용되어야 한다");
  // 클라이언트: 사진 전용(image/*) 입력, Canvas 자동 압축(900px·webp→jpeg·0.72~0.78 품질), 180,000자 목표
  assert.ok(appJs.includes('accept="image/*"'), "사진 파일 입력은 accept=image/*");
  assert.ok(appJs.includes("PHOTO_MAX_SIDE = 900"), "긴 변 최대 900px 리사이즈");
  assert.ok(appJs.includes("PHOTO_FIRST_TARGET = 180000"), "1차 압축 목표 180,000자");
  assert.ok(appJs.includes('toDataURL("image/webp"') && appJs.includes('"image/jpeg"'), "webp 우선·jpeg 대체 압축");
  assert.ok(/let quality = 0\.7[2-8]/.test(appJs), "기본 품질 0.72~0.78");
  assert.ok(appJs.includes("동영상은 올릴 수 없어요"), "동영상 미지원 안내");
  assert.ok(!/video\//i.test(appJs.replace(/type\.startsWith\("video\/"\)/, "")), "동영상 선택 처리 없음");
  // 사진 미리보기·빼기·카드 썸네일·상세 큰 사진·댓글 사진 템플릿
  assert.ok(appJs.includes('data-action="remove-recipe-photo"'), "레시피 사진 빼기 버튼");
  assert.ok(appJs.includes('data-action="remove-comment-photo"'), "댓글 사진 빼기 버튼");
  assert.ok(appJs.includes("lazyPhotoHtml(r.hasPhoto") && appJs.includes("data-photo-path"), "사진 지연 로딩");
  assert.ok(!appJs.includes("${esc(r.photoData)}") && !appJs.includes("${esc(c.photoData)}"), "목록 응답 사진 원본 직접 사용 금지");
  assert.ok(appJs.includes("payload.photoData = state.recipePhoto") && appJs.includes("photoData: state.commentPhoto || null"), "레시피·댓글 저장 시 photoData 전송");
  assert.ok(html.includes('rel="manifest"'), "홈 화면 설치 정보 연결");
  const swJs = fs.readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");
  assert.ok(swJs.includes("/api/"), "서비스 워커가 API 응답을 캐시하지 않음");
  assert.ok(appJs.includes("완성 사진 (선택 · 자동 압축)") && appJs.includes("📷 사진 첨부 (선택)"), "사진 선택 UI 문구");
  // 서버: 사진 검증·스키마 보강·응답 연동
  assert.ok(apiJs.includes("MAX_PHOTO_DATA_LENGTH = 220000"), "서버 사진 문자열 상한 220,000자");
  assert.ok(apiJs.includes("jpeg|jpg|png|webp") && !apiJs.includes("svg+xml"), "사진 MIME 화이트리스트(SVG 미허용)");
  assert.ok(apiJs.includes("사진 용량이 너무 큽니다. 더 작은 사진을 선택해 주세요."), "용량 초과 안내 문구");
  assert.ok(apiJs.includes('["photo_data", "TEXT"]'), "ensureShareSchema photo_data 보강");
  assert.ok(schemaSql.includes("photo_data TEXT"), "schema.sql 에 photo_data 컬럼");
  // 위험 포맷(SVG 등)은 서버 검증 정규식의 MIME 화이트리스트에 포함되지 않아야 한다
  assert.ok(apiJs.includes("^data:image\\/(?:jpeg|jpg|png|webp);base64,"), "사진 Data URL 정규식은 JPG·PNG·WebP Base64 만 허용");
  assert.ok(!/PHOTO_DATA_PATTERN[^\n]*svg/i.test(apiJs), "PHOTO_DATA_PATTERN 에 SVG 미포함");
  const photoPattern = new RegExp("^data:image/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$", "i");
  assert.ok(photoPattern.test("data:image/jpeg;base64,QUJD"), "정상 JPEG 허용");
  assert.ok(photoPattern.test("data:image/png;base64,QUJD") && photoPattern.test("data:image/webp;base64,QUJD"), "PNG·WebP 허용");
  assert.ok(!photoPattern.test("data:image/svg+xml;base64,PHN2Zz4="), "SVG 차단");
  assert.ok(!photoPattern.test("data:text/html;base64,PHNjcmlwdD4="), "HTML 차단");

  // ---- 레시피 음식 분류 정적 검증 ----
  assert.ok(schemaSql.includes("category TEXT NOT NULL DEFAULT '한식'"), "schema.sql 에 recipes.category 컬럼");
  assert.ok(apiJs.includes("[\"category\", \"TEXT NOT NULL DEFAULT '한식'\"]"), "ensureShareSchema category 보강");
  assert.ok(apiJs.includes("RECIPE_CATEGORIES = [\"한식\", \"중식\", \"일식\", \"양식\", \"분식·간식\", \"캠핑·야외\", \"기타\"]"), "허용 분류 상수");
  assert.ok(apiJs.includes("recipeCategories: RECIPE_CATEGORIES"), "/api/state 에 허용 분류 목록 제공");
  assert.ok(apiJs.includes("category: \"캠핑·야외\""), "캠핑·야외 샘플 레시피 시드");
  assert.ok(appJs.includes("data-action=\"recipe-category\"") && appJs.includes("category-chips"), "프론트 분류 칩 필터");
  assert.ok(appJs.includes("id=\"rf-category\"") && appJs.includes("name=\"category\""), "레시피 시트 음식 분류 선택");
  assert.ok(appJs.includes("badge-category"), "카드·상세 분류 배지");
  assert.ok(appJs.includes("🏕️"), "캠핑·야외 시각 구분 아이콘");
  assert.ok(appJs.includes("params.set(\"category\", state.plazaCategory)"), "공유 광장 category 쿼리 전달");
  assert.ok(appJs.includes("recipeCategory: \"전체\"") && appJs.includes("plazaCategory: \"전체\""), "분류 필터 상태(전체 기본값)");
  assert.ok(/category-chips/.test(fs.readFileSync(path.join(__dirname, "../public/styles.css"), "utf8")), "분류 칩 스타일");
});

test("예전 3끼 식단이 있는 DB도 같이 먹는 한 끼로 보강돼 식단이 보인다", async (t) => {
  // 아침·점심·저녁 CHECK가 있던 예전 meal_plans 스키마를 흉내 낸다.
  const oldSchema = schemaSql.replace(
    "slot TEXT NOT NULL DEFAULT 'together' CHECK (slot = 'together'), -- 하루 한 끼(같이 먹는 한 끼)만 둔다",
    "slot TEXT NOT NULL CHECK (slot IN ('breakfast', 'lunch', 'dinner')),");
  assert.ok(oldSchema.includes("'breakfast'"), "예전 스키마 시뮬레이션");
  const DB = await openDb(oldSchema);
  t.after(() => DB.close());
  const env = { DB };
  const now = new Date().toISOString();
  const roomId = "a".repeat(32), memberId = "b".repeat(32);
  const recipeA = "c".repeat(32), recipeB = "d".repeat(32);
  const token = "e".repeat(64);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const insert = (sql, ...args) => DB.prepare(sql).bind(...args).run();
  await insert("INSERT INTO rooms (id, name, code, region, base_servings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    roomId, "예전 방", "ABC234", "", 9, now);
  await insert("INSERT INTO members (id, room_id, name, name_norm, role, avoid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    memberId, roomId, "상수", "상수", "owner", "[]", now);
  await insert("INSERT INTO sessions (token_hash, member_id, room_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    tokenHash, memberId, roomId, new Date(Date.now() + 86400000).toISOString(), now);
  for (const [id, title] of [[recipeA, "제육볶음"], [recipeB, "된장찌개"]]) {
    await insert("INSERT INTO recipes (id, room_id, title, base_servings, ingredients, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, roomId, title, 4, "[]", now, now);
  }
  // 월요일 아침·점심·저녁 + 화요일 저녁. 월요일 제육볶음은 아침·저녁 중복이다.
  const week = "2026-12-14";
  const plans = [
    ["1".repeat(32), 0, "breakfast", recipeA],
    ["2".repeat(32), 0, "lunch", recipeB],
    ["3".repeat(32), 0, "dinner", recipeA],
    ["4".repeat(32), 1, "dinner", recipeB],
  ];
  for (const [id, day, slot, recipeId] of plans) {
    await insert("INSERT INTO meal_plans (id, room_id, week_start, day_of_week, slot, recipe_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, roomId, week, day, slot, recipeId, memberId, now);
  }

  const state = await getState(env, `fmb_session=${token}`, week);
  // 같은 날 메뉴는 모두 남고, 같은 메뉴 중복만 하나로 합쳐진다.
  assert.equal(state.mealPlans.length, 3);
  assert.ok(state.mealPlans.every((p) => p.slot === "together"));
  assert.deepEqual(state.mealPlans.map((p) => [p.dayOfWeek, p.recipeId]),
    [[0, recipeA], [0, recipeB], [1, recipeB]]);

  // 보강 뒤에도 새 배치·지난주 복사가 한 끼 구조로 동작한다.
  const added = await call(env, "POST", "/api/meal-plans", {
    cookie: `fmb_session=${token}`,
    body: { weekStart: week, dayOfWeek: 2, slot: "together", recipeId: recipeA },
  });
  assert.equal(added.status, 201);
  const copied = await call(env, "POST", "/api/meal-plans/copy-previous-week", {
    cookie: `fmb_session=${token}`, body: { weekStart: addDaysStr(week, 7) },
  });
  assert.equal(copied.status, 200);
  assert.equal(copied.data.copied, 4);
});

test("식단 탭 화면 구조: 투표가 위, 같이 먹는 한 끼가 아래", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const voteIdx = appJs.indexOf("먹고 싶은 메뉴 투표");
  const planIdx = appJs.indexOf("이번 주 같이 먹는 한 끼");
  assert.ok(voteIdx !== -1 && planIdx !== -1 && voteIdx < planIdx, "투표 섹션이 식단 섹션보다 먼저 렌더링된다");
  assert.ok(appJs.includes("같이 먹는 한 끼에 넣기"), "투표 카드 배치 문구");
  assert.ok(appJs.includes("하루 한 끼는 가족이 같이 먹어요"), "한 끼 의미 문구");
  assert.ok(!appJs.includes('id="quick-slot"'), "끼니 선택 드롭다운 제거");
  assert.ok(!appJs.includes('"breakfast"') && !appJs.includes('"lunch"') && !appJs.includes('"dinner"'), "프론트에 아침·점심·저녁 끼니 없음");
});

test("모두의 레시피 현황 한 줄과 운영 현황: 개수만, 키 확인, 개인정보 없음", async (t) => {
  const env = await newEnv(t, { ADMIN_KEY: "test-admin-key-123" });
  const a = await createRoom(env, { roomName: "비밀방이름", name: "비밀구성원" });
  const b = await createRoom(env, { roomName: "다른방", name: "이웃" });
  // 구성원 한 명 더 입장, 레시피 하나 공유
  const join = await call(env, "POST", "/api/join", {
    body: { code: a.data.room.code, name: "가족", pin: "5678" },
  });
  assert.equal(join.status, 200);
  const stateA = await getState(env, a.cookie);
  const recipe = stateA.recipes[0];
  const share = await call(env, "POST", `/api/recipes/${recipe.id}/share`, {
    cookie: a.cookie, body: { shared: true },
  });
  assert.equal(share.status, 200);

  // 공개 현황: 광장 응답에 개수만 담긴다
  const plaza = await call(env, "GET", "/api/shared-recipes", { cookie: b.cookie });
  assert.equal(plaza.status, 200);
  assert.deepEqual(plaza.data.stats, { rooms: 2, members: 3, sharedRecipes: 1 });

  // 운영 현황: 틀린 키·빈 키는 거부
  for (const body of [{ key: "wrong" }, { key: "" }, {}]) {
    const res = await call(env, "POST", "/api/admin/stats", { body });
    assert.equal(res.status, 401, JSON.stringify(body));
  }
  // 맞는 키: 전체 수치와 최근 7일 추이, 개인정보 없음
  const ok = await call(env, "POST", "/api/admin/stats", { body: { key: "test-admin-key-123" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.rooms, 2);
  assert.equal(ok.data.members, 3);
  assert.equal(ok.data.sharedRecipes, 1);
  assert.equal(ok.data.recipes, 18);
  assert.equal(ok.data.comments, 0);
  assert.equal(ok.data.activeRooms, 2);
  assert.equal(ok.data.newRoomsByDay.length, 7);
  assert.equal(ok.data.newRoomsByDay.reduce((sum, r) => sum + r.count, 0), 2);
  const serialized = JSON.stringify(ok.data);
  for (const secret of ["비밀방이름", "비밀구성원", a.data.room.code, "test-admin-key-123"]) {
    assert.ok(!serialized.includes(secret), `운영 현황 응답에 ${secret} 포함 금지`);
  }

  // ADMIN_KEY가 없으면 기능 자체가 닫힌다
  const envNoKey = await newEnv(t);
  const closed = await call(envNoKey, "POST", "/api/admin/stats", { body: { key: "test-admin-key-123" } });
  assert.equal(closed.status, 404);

  // 틀린 키 반복 시도는 속도 제한에 걸린다 (한도 20회/10분)
  let limited = null;
  for (let i = 0; i < 25 && !limited; i++) {
    const res = await call(env, "POST", "/api/admin/stats", {
      body: { key: "wrong" }, headers: { "cf-connecting-ip": "203.0.113.9" },
    });
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, "운영자 키 반복 시도는 429로 제한된다");

  // 화면 정적 검증: 현황 한 줄, 운영 화면, 일반 화면에 운영 링크 없음
  const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const adminHtml = fs.readFileSync(path.join(__dirname, "../public/admin.html"), "utf8");
  const adminJs = fs.readFileSync(path.join(__dirname, "../public/admin.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  assert.ok(appJs.includes('id="plaza-stats"') && appJs.includes("전체 방 ${Number(s.rooms)"), "모두의 레시피 현황 한 줄");
  assert.ok(adminHtml.includes('id="admin-key"') && adminHtml.includes('src="/admin.js"'), "운영 현황 화면과 스크립트");
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(adminHtml), "admin.html 인라인 스크립트 금지");
  assert.ok(adminJs.includes('"/api/admin/stats"'), "운영 현황 API 호출");
  assert.ok(!appJs.includes("admin.html") && !indexHtml.includes("admin.html"), "일반 화면에 운영 현황 링크 노출 금지");
});

test("입장 화면 입력칸 첫 터치 회귀 방지: 이름·개인 비밀번호 자동완성 끄기", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../public/styles.css"), "utf8");
  // 안드로이드 크롬 자동완성/비밀번호 관리자가 첫 터치를 가로채지 않게
  // 이름 칸(별명)과 숫자 4자리 개인 비밀번호 칸은 자동완성을 끈다.
  assert.ok(!html.includes('autocomplete="name"'), "이름 칸에 autocomplete=name 금지");
  for (const id of ["join-name", "create-name", "join-pin", "create-pin", "join-code",
    "create-room-name", "create-region", "join-avoid", "create-avoid"]) {
    const tag = html.match(new RegExp(`<input id="${id}"[^>]*>`));
    assert.ok(tag, `${id} 입력칸이 있다`);
    assert.ok(tag[0].includes('autocomplete="off"'), `${id} 자동완성 끄기`);
  }
  for (const id of ["mf-current-pin", "mf-new-pin"]) {
    const tag = appJs.match(new RegExp(`<input id="${id}"[^>]*>`));
    assert.ok(tag && tag[0].includes('autocomplete="off"'), `${id} 자동완성 끄기`);
  }
  assert.ok(css.includes("touch-action: manipulation"), "입력칸 터치 지연·가로채기 방지");
});
