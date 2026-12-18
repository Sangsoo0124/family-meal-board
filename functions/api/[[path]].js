// 우리집 식탁 (family-meal-board) API — Cloudflare Pages Functions + D1
//
// 한 파일에서 /api/* 요청을 모두 처리합니다.
// - 방은 6자리 코드 + 선택 비밀번호로 접근하고, 세션 토큰(해시 저장)은 HttpOnly 쿠키로 유지합니다.
// - 모든 데이터 조회·변경은 세션의 room_id 로 격리됩니다.
// - 주변 마트/시장 검색은 환경변수 KAKAO_REST_API_KEY 가 있을 때만 카카오 로컬 API 를 호출합니다.

const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 60000; // Workers 무료 CPU 한도를 고려한 값
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
const MAX_ROOMS = 500;
const MAX_MEMBERS_PER_ROOM = 30;
const MAX_RECIPES_PER_ROOM = 200;
const MAX_STORES_PER_ROOM = 30;
const MAX_HISTORY_PER_ROOM = 1000;
const MAX_PRICE = 100000000; // 1억 원
const FAIL_LIMIT = 8;
const LOCK_MINUTES = 5;
const MAX_BODY_BYTES = 100000;
// 사진(Data URL)을 포함하는 요청 본문 상한. 사진 문자열 상한 220,000자 + 나머지 필드를 넉넉히 담는다.
const MAX_PHOTO_BODY_BYTES = 300000;
const MAX_PHOTO_DATA_LENGTH = 220000; // 약 160KB 바이너리 수준 (브라우저 자동 압축 후 목표는 180,000자 이하)
const PHOTO_DATA_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const MAX_COMMENT_LENGTH = 500;
const MAX_COMMENTS_PER_RECIPE = 500;
const MAX_SHARED_LIST = 100;

const SLOT_VALUES = ["breakfast", "lunch", "dinner"];
const STORE_TYPES = [
  { key: "traditional_market", label: "전통시장" },
  { key: "mart", label: "대형마트" },
  { key: "local_mart", label: "동네마트" },
  { key: "warehouse_online", label: "창고형·온라인" },
];
const STORE_TYPE_KEYS = new Set(STORE_TYPES.map((t) => t.key));

// 장보기 품목 카테고리. 단골 가게의 "주력 품목"도 같은 키를 씁니다.
const CATEGORIES = [
  { key: "meat_egg", label: "정육·계란" },
  { key: "produce", label: "채소·과일" },
  { key: "seafood", label: "수산·해산물" },
  { key: "processed", label: "양념·가공" },
  { key: "bulk", label: "대용량·생필품" },
];
const CATEGORY_KEYS = new Set(CATEGORIES.map((c) => c.key));

// 재료 이름 → 카테고리 자동 분류 규칙. 앞선 규칙이 우선합니다.
// (가공·양념 단어를 먼저 보아 "고추장"이 고추로, "다진 마늘"이 마늘로 잘못 가는 것을 막습니다.)
const CATEGORY_RULES = [
  {
    key: "processed",
    words: [
      "다진 마늘", "고추장", "고춧가루", "국간장", "진간장", "간장", "설탕", "소금", "후춧가루", "후추",
      "참기름", "들기름", "식용유", "맛술", "카레가루", "카레", "두부", "우유", "치즈", "버터", "요거트",
      "생크림", "소면", "국수", "라면", "당면", "밀가루", "부침가루", "튀김가루", "참치캔", "햄", "소시지",
      "어묵", "떡", "만두", "식빵", "잼", "마요네즈", "케첩", "깨", "참깨", "들깨",
    ],
  },
  {
    key: "seafood",
    words: [
      "새우", "조개", "바지락", "홍합", "멸치", "다시마", "미역", "오징어", "낙지", "문어", "고등어",
      "참치", "명태", "동태", "대구", "연어", "갈치", "꽁치", "조기", "굴", "가리비", "게살", "랍스터",
      "생선", "해물", "진미채",
    ],
  },
  {
    key: "meat_egg",
    words: [
      "고기", "돼지", "소고기", "쇠고기", "닭", "삼겹", "앞다리", "목살", "불고기", "국거리", "계란",
      "달걀", "메추리알", "한우", "소갈비", "등심", "안심", "차돌", "돈육",
    ],
  },
  {
    key: "bulk",
    words: [
      "생수", "휴지", "키친타월", "물티슈", "세제", "섬유유연제", "락스", "비닐봉지", "은박지", "랩",
      "지퍼백", "치약", "샴푸", "컨디셔너", "비누", "건전지", "쌀", "찹쌀", "현미", "잡곡",
    ],
  },
  {
    key: "produce",
    words: [
      "양파", "대파", "쪽파", "마늘", "생강", "감자", "고구마", "당근", "무", "배추", "상추", "깻잎",
      "오이", "애호박", "호박", "가지", "고추", "버섯", "팽이", "느타리", "표고", "토마토", "사과",
      "바나나", "딸기", "포도", "귤", "오렌지", "레몬", "아보카도", "브로콜리", "파프리카", "샐러드",
      "김치", "콩나물", "숙주", "부추", "시금치", "쑥갓", "양배추", "배",
    ],
  },
];

// 못 먹는 재료(알레르기·기피)의 같은 뜻 묶음. 같은 그룹끼리만 서로 일치시킨다.
// (예: 닭고기 ↔ 닭, 계란 ↔ 달걀, 소면 ↔ 국수)
const AVOID_ALIAS_GROUPS = [
  ["달걀", "계란", "에그"],
  ["우유", "치즈", "버터", "생크림", "요거트", "분유"],
  ["소고기", "쇠고기", "소갈비", "한우"],
  ["돼지고기", "돼지", "삼겹살", "앞다리살", "목살", "돈육"],
  ["닭고기", "닭", "치킨"],
  ["두부", "순두부", "유부"],
  ["된장", "청국장"],
  ["고추장", "초고추장"],
  ["간장", "국간장", "진간장", "양조간장"],
  ["밀", "밀가루", "소면", "국수", "라면", "빵", "부침가루", "튀김가루", "우동", "수제비"],
  ["땅콩", "피넛", "땅콩버터"],
  ["토마토", "방울토마토"],
  ["복숭아", "천도복숭아"],
  ["참깨", "통깨", "들깨"],
  ["새우", "건새우"],
  ["조개", "바지락", "홍합", "동죽", "가리비", "조갯살"],
  ["오징어", "낙지", "문어"],
];

// 넓은 범주 태그: 이 태그를 적으면 그 범주에 속한 재료도 함께 찾는다.
// (예: "콩" → 두부·된장·고추장·간장, "견과류" → 호두·아몬드·땅콩)
const AVOID_BROAD_TAGS = [
  { tags: ["대두", "콩", "콩류", "대두류"], items: ["두부", "된장", "고추장", "간장", "콩나물", "청국장", "콩기름", "두유"] },
  { tags: ["견과", "견과류", "넛츠"], items: ["아몬드", "호두", "잣", "캐슈넛", "피스타치오", "땅콩", "피넛", "땅콩버터"] },
  { tags: ["갑각류", "해산물", "해물"], items: ["새우", "게살", "크랩", "랍스터", "조개", "바지락", "홍합", "오징어", "낙지", "문어"] },
  { tags: ["생선", "어류"], items: ["멸치", "고등어", "참치", "명태", "동태", "대구", "갈치", "연어", "꽁치", "조기"] },
  { tags: ["고기", "육류"], items: ["소고기", "돼지고기", "닭고기", "오리고기", "양고기", "불고기감", "삼겹살", "앞다리살", "목살", "닭", "돼지"] },
];

// 레시피 음식 분류. 배열 순서가 화면의 분류 칩 순서가 됩니다.
const RECIPE_CATEGORIES = ["한식", "중식", "일식", "양식", "분식·간식", "캠핑·야외", "기타"];
const RECIPE_CATEGORY_SET = new Set(RECIPE_CATEGORIES);
const DEFAULT_RECIPE_CATEGORY = "한식";
const recipeCategoryOf = (value) => (RECIPE_CATEGORY_SET.has(value) ? value : DEFAULT_RECIPE_CATEGORY);

// 대가족 기본 샘플 레시피 (모두 4인분 기준). 새 방을 만들면 방마다 복사되어 자유롭게 수정·삭제할 수 있습니다.
const SEED_RECIPES = [
  {
    title: "제육볶음",
    category: "한식",
    description: "매콤달콤한 돼지고기 볶음, 밥도둑 대표 메뉴",
    baseServings: 4,
    ingredients: [
      ["돼지고기 앞다리살", 600, "g"], ["양파", 1, "개"], ["대파", 2, "대"],
      ["고추장", 1, "큰술"], ["고춧가루", 2, "큰술"], ["진간장", 2, "큰술"],
      ["설탕", 1, "큰술"], ["맛술", 1, "큰술"], ["다진 마늘", 1, "큰술"],
      ["참기름", 1, "작은술"], ["식용유", 1, "큰술"],
    ],
    steps: "1. 돼지고기는 한입 크기로 썰어 고추장, 고춧가루, 진간장, 설탕, 맛술, 다진 마늘에 20분 재운다.\n2. 양파는 굵게 채치고 대파는 어슷썬다.\n3. 달군 팬에 식용유를 두르고 고기를 센 불에서 볶는다.\n4. 고기가 거의 익으면 양파와 대파를 넣고 함께 볶는다.\n5. 참기름을 두르고 한 번 더 볶아 마무리한다.",
  },
  {
    title: "카레라이스",
    category: "양식",
    description: "아이부터 어른까지 잘 먹는 부드러운 카레",
    baseServings: 4,
    ingredients: [
      ["카레가루", 100, "g"], ["돼지고기", 300, "g"], ["감자", 2, "개"],
      ["당근", 1, "개"], ["양파", 1, "개"], ["물", 700, "ml"],
      ["식용유", 2, "큰술"], ["쌀", 2, "컵"],
    ],
    steps: "1. 쌀을 씻어 밥을 짓는다.\n2. 돼지고기와 채소(감자, 당근, 양파)는 깍둑썰기한다.\n3. 냄비에 식용유를 두르고 고기와 채소를 볶는다.\n4. 물을 붓고 채소가 부드러워질 때까지 끓인다.\n5. 불을 끄고 카레가루를 넣어 골고루 섞은 뒤 한 번 더 끓인다.\n6. 밥 위에 카레를 얹어 낸다.",
  },
  {
    title: "소고기 미역국",
    category: "한식",
    description: "생일·아침상에 좋은 담백한 미역국",
    baseServings: 4,
    ingredients: [
      ["소고기 국거리", 200, "g"], ["건미역", 20, "g"], ["참기름", 1, "큰술"],
      ["국간장", 1, "큰술"], ["다진 마늘", 1, "큰술"], ["물", 1500, "ml"], ["소금", 1, "작은술"],
    ],
    steps: "1. 건미역은 찬물에 10분 불린 뒤 먹기 좋게 썬다.\n2. 냄비에 참기름을 두르고 소고기와 미역을 볶는다.\n3. 물을 붓고 끓어오르면 중불에서 20분 끓인다.\n4. 국간장과 다진 마늘을 넣고, 간이 부족하면 소금으로 맞춘다.",
  },
  {
    title: "닭볶음탕",
    category: "한식",
    description: "매콤한 양념에 감자까지 듬뿍, 온 가족 한 냄비",
    baseServings: 4,
    ingredients: [
      ["닭", 1, "마리"], ["감자", 2, "개"], ["당근", 1, "개"], ["양파", 1, "개"],
      ["대파", 2, "대"], ["고추장", 2, "큰술"], ["고춧가루", 2, "큰술"], ["진간장", 3, "큰술"],
      ["설탕", 1, "큰술"], ["맛술", 2, "큰술"], ["다진 마늘", 1, "큰술"], ["물", 800, "ml"],
    ],
    steps: "1. 닭은 한입 크기로 자르고 끓는 물에 살짝 데워 불순물을 뺀다.\n2. 감자, 당근, 양파는 큼직하게 썰고 대파는 어슷썬다.\n3. 냄비에 닭, 채소, 양념 재료, 물을 넣고 센 불에서 끓인다.\n4. 끓어오르면 중불로 줄여 감자가 익을 때까지 25분 정도 끓인다.\n5. 대파를 넣고 2~3분 더 끓여 마무리한다.",
  },
  {
    title: "잔치국수",
    category: "한식",
    description: "멸치 육수에 애호박·양파 고명을 올린 따뜻한 국수",
    baseServings: 4,
    ingredients: [
      ["소면", 400, "g"], ["멸치", 20, "g"], ["다시마", 10, "g"], ["무", 150, "g"],
      ["애호박", 1, "개"], ["양파", 1, "개"], ["대파", 1, "대"], ["청양고추", 1, "개"],
      ["국간장", 1, "큰술"], ["진간장", 2, "큰술"], ["다진 마늘", 1, "작은술"],
      ["참기름", 1, "큰술"], ["물", 1500, "ml"],
    ],
    steps: "1. 냄비에 물, 멸치, 다시마를 넣고 15분 끓여 육수를 낸 뒤 건더기를 건진다.\n2. 무는 채썰고 애호박, 양파, 대파는 얇게 썬다.\n3. 육수에 국간장과 다진 마늘을 넣고 무를 먼저 익힌 뒤 나머지 채소를 넣는다.\n4. 소면은 따로 삶아 찬물에 헹구고, 그릇에 담아 뜨거운 육수를 붓는다.\n5. 고명을 올리고 진간장과 참기름으로 간을 맞춘다.",
  },
  {
    title: "김치찌개",
    category: "한식",
    description: "잘 익은 김치와 돼지고기, 두부를 넣어 끓인 국물 찌개",
    baseServings: 4,
    ingredients: [
      ["잘 익은 김치", 400, "g"], ["돼지고기 앞다리살", 200, "g"], ["두부", 1, "모"],
      ["양파", 1, "개"], ["대파", 1, "대"], ["고춧가루", 1, "큰술"],
      ["다진 마늘", 1, "큰술"], ["진간장", 1, "작은술"], ["물", 800, "ml"], ["참기름", 1, "큰술"],
    ],
    steps: "1. 김치는 한입 크기로 썰고 돼지고기도 한입 크기로 준비한다.\n2. 냄비에 참기름을 두르고 고기와 김치를 달달 볶는다.\n3. 물을 붓고 끓어오르면 고춧가루, 다진 마늘, 진간장을 넣고 20분 끓인다.\n4. 두부와 양파를 넣고 5분 더 끓인 뒤 대파를 올린다.",
  },
  {
    title: "된장찌개",
    category: "한식",
    description: "구수한 된장 국물에 채소와 두부가 가득",
    baseServings: 4,
    ingredients: [
      ["된장", 2, "큰술"], ["두부", 1, "모"], ["감자", 1, "개"], ["애호박", 1, "개"],
      ["양파", 1, "개"], ["청양고추", 1, "개"], ["대파", 1, "대"], ["다진 마늘", 1, "큰술"],
      ["물", 800, "ml"],
    ],
    steps: "1. 물에 된장을 풀어 끓인다.\n2. 감자, 애호박, 양파는 먹기 좋게 썰어 넣고 10분 끓인다.\n3. 두부와 청양고추, 다진 마늘을 넣고 5분 더 끓인다.\n4. 대파를 넣고 한 번 끓여 마무리한다.",
  },
  {
    title: "소불고기",
    category: "한식",
    description: "달콤 짭짤한 양념에 채소를 듬뿍 넣은 소불고기",
    baseServings: 4,
    ingredients: [
      ["소고기 불고기감", 600, "g"], ["양파", 1, "개"], ["대파", 1, "대"], ["당근", 0.5, "개"],
      ["팽이버섯", 1, "봉"], ["진간장", 4, "큰술"], ["설탕", 2, "큰술"], ["맛술", 2, "큰술"],
      ["참기름", 1, "큰술"], ["다진 마늘", 1, "큰술"], ["후춧가루", 1, "작은술"], ["물", 100, "ml"],
    ],
    steps: "1. 소고기는 핏물을 키친타월로 살짝 닦는다.\n2. 진간장, 설탕, 맛술, 참기름, 다진 마늘, 후춧가루, 물을 섞어 양념을 만든다.\n3. 고기에 양념을 부어 30분 이상 재운다.\n4. 양파, 당근, 대파를 썰어 팬에 볶다가 고기와 팽이버섯을 넣는다.\n5. 양념이 살짝 졸아들 때까지 센 불에서 볶는다.",
  },
  {
    title: "캠핑 바비큐 모둠",
    category: "캠핑·야외",
    description: "숯불 위에 고기·소시지·채소를 골고루 구워 먹는 야외 바비큐",
    baseServings: 4,
    ingredients: [
      ["삼겹살", 500, "g"], ["목살", 300, "g"], ["모둠 소시지", 4, "개"], ["새송이버섯", 4, "개"],
      ["애호박", 1, "개"], ["양파", 1, "개"], ["파프리카", 1, "개"], ["쌈채소", 200, "g"],
      ["쌈장", 2, "큰술"], ["소금", 1, "작은술"], ["후춧가루", 1, "작은술"], ["참기름", 1, "큰술"],
    ],
    steps: "1. 삼겹살과 목살은 먹기 좋은 크기로 썰어 소금, 후춧가루로 밑간한다.\n2. 새송이버섯, 애호박, 양파, 파프리카는 큼직하게 썰고 소시지는 칼집을 낸다.\n3. 숯불을 충분히 달군 뒤 고기부터 올려 겉이 노릇해질 때까지 굽는다.\n4. 소시지와 채소를 곁들여 굽고, 쌈채소에 쌈장과 참기름을 섞은 소스를 올려 싸 먹는다.",
  },
];

// ---------- 기본 도우미 ----------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const nowIso = () => new Date().toISOString();
const kstToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (dateStr, days) =>
  new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

function mondayOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0=일 … 6=토
  const diff = (dow + 6) % 7;
  return new Date(d.getTime() - diff * 86400000).toISOString().slice(0, 10);
}
function validDate(d) {
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, day] = d.split("-").map(Number);
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === day;
}
function resolveWeek(value) {
  const today = kstToday();
  if (!value) return mondayOf(today);
  if (!validDate(value)) fail(400, "주(week) 날짜 형식이 올바르지 않습니다.");
  return mondayOf(value);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}
const err = (status, message) => json({ error: message }, status);

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const newId = () => randomHex(16);
function randomCode(length) {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashSecret(secret, saltHex, iterations = PBKDF2_ITERATIONS) {
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- 텍스트/숫자 정규화 ----------

// 보이지 않는 문자(형식 문자 Cf, 제어 문자)를 제거하고 NFKC → NFC 로 정규화한다.
function normalizeDisplayText(value) {
  if (typeof value !== "string") return "";
  let s = value.normalize("NFKC");
  s = s.replace(/[\uFE00-\uFE0F\u0000-\u001F\u007F-\u009F]/g, "");
  s = s.replace(/\p{Cf}/gu, "");
  s = s.normalize("NFC");
  return s.trim().replace(/\s+/g, " ");
}
const charLen = (s) => [...s].length;
const normKey = (s) => normalizeDisplayText(String(s ?? "")).toLowerCase().replace(/\s+/g, "");

function parseName(value, label, max = 20) {
  if (typeof value !== "string") fail(400, `${label} 항목을 입력해 주세요.`);
  const text = normalizeDisplayText(value);
  if (!text) fail(400, `${label} 항목을 입력해 주세요.`);
  if (charLen(text) > max) fail(400, `${label} 항목은 ${max}자 이내로 입력해 주세요.`);
  return text;
}
function parseOptionalText(value, max, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") fail(400, `${label} 항목 형식이 올바르지 않습니다.`);
  const text = normalizeDisplayText(value);
  if (charLen(text) > max) fail(400, `${label} 항목은 ${max}자 이내로 입력해 주세요.`);
  return text;
}
function parseServings(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 30) fail(400, "기준 인분은 1~30 사이의 정수로 입력해 주세요.");
  return n;
}
// 레시피 음식 분류 검증.
// 생략(undefined)했을 때만 기본값 '한식'을 쓰고, 그 밖의 값은 허용 목록에 있어야 한다.
function parseRecipeCategory(value, { useDefault = false } = {}) {
  if (value === undefined && useDefault) return DEFAULT_RECIPE_CATEGORY;
  const text = typeof value === "string" ? normalizeDisplayText(value) : "";
  if (!RECIPE_CATEGORY_SET.has(text)) {
    fail(400, `음식 분류를 다시 골라 주세요. (${RECIPE_CATEGORIES.join(", ")})`);
  }
  return text;
}
function parsePositiveNumber(value, label, max = 100000) {
  const n = Number(value);
  if (!isFinite(n) || n <= 0 || n > max) fail(400, `${label}은(는) 0보다 큰 숫자로 입력해 주세요.`);
  return Math.round(n * 100) / 100;
}
function parseNullablePrice(value, label) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PRICE) fail(400, `${label}은(는) 0원~1억 원 사이의 원 단위 정수로 입력해 주세요.`);
  return n;
}
function parseAvoid(value) {
  if (value === undefined || value === null) return null;
  let arr = value;
  if (typeof value === "string") arr = value.split(/[,\n]/);
  if (!Array.isArray(arr)) fail(400, "못 먹는 재료는 목록으로 보내 주세요.");
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (typeof raw !== "string") continue;
    const t = normalizeDisplayText(raw).replace(/^#+/, "");
    if (!t) continue;
    if (charLen(t) > 20) fail(400, "못 먹는 재료는 하나에 20자 이내로 적어 주세요.");
    if (out.length >= 15) fail(400, "못 먹는 재료는 한 사람당 15개까지 등록할 수 있어요.");
    const k = normKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}
// 레시피 대표 사진/댓글 사진(Data URL) 검증.
// - null·빈 문자열은 사진 없음(제거)으로 본다.
// - JPG·PNG·WebP Base64 Data URL 만 허용한다(SVG·HTML 등 스크립트 위험 포맷 차단).
function parsePhotoData(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") fail(400, "사진 형식이 올바르지 않습니다.");
  if (value.length > MAX_PHOTO_DATA_LENGTH) {
    fail(400, "사진 용량이 너무 큽니다. 더 작은 사진을 선택해 주세요.");
  }
  if (!PHOTO_DATA_PATTERN.test(value)) {
    fail(400, "사진 형식이 올바르지 않습니다. JPG·PNG·WebP 이미지만 올릴 수 있어요.");
  }
  return value;
}
function parsePassword(value) {
  if (typeof value !== "string") fail(400, "방 비밀번호 형식이 올바르지 않습니다.");
  const pw = value.trim();
  if (charLen(pw) < 4 || charLen(pw) > 30) fail(400, "방 비밀번호는 4~30자로 정해 주세요.");
  return pw;
}
const normalizeCode = (v) => (typeof v === "string" ? v.toUpperCase().replace(/[^A-Z0-9]/g, "") : "");

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const text = await request.text();
  if (text.length > maxBytes) fail(413, "요청이 너무 큽니다.");
  if (!text) return {};
  let data;
  try { data = JSON.parse(text); } catch { fail(400, "요청 형식이 올바르지 않습니다."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "요청 형식이 올바르지 않습니다.");
  return data;
}
function parseJsonArray(text) {
  if (!text) return [];
  try { const v = JSON.parse(text); return Array.isArray(v) ? v : []; } catch { return []; }
}

// ---------- DB 도우미 ----------

async function all(env, sql, ...args) {
  const res = await env.DB.prepare(sql).bind(...args).all();
  return (res && res.results) || [];
}
async function first(env, sql, ...args) {
  const row = await env.DB.prepare(sql).bind(...args).first();
  return row || null;
}
async function run(env, sql, ...args) {
  return await env.DB.prepare(sql).bind(...args).run();
}

// 방 간 레시피 공유 기능을 쓰기 전에 기존 DB(스키마 이전 버전)에 필요한 컬럼·테이블을 안전하게 보강한다.
// DB 바인딩 객체별로 한 번만 확인한다.
const shareSchemaReady = new WeakMap();
const SHARE_RECIPE_COLUMNS = [
  ["is_shared", "INTEGER NOT NULL DEFAULT 0"],
  ["shared_at", "TEXT"],
  ["forked_from_recipe_id", "TEXT"],
  ["forked_from_room_name", "TEXT"],
  ["photo_data", "TEXT"],
  ["category", "TEXT NOT NULL DEFAULT '한식'"],
];
const SHARE_COMMENT_COLUMNS = [
  ["photo_data", "TEXT"],
];
function ensureShareSchema(env) {
  const db = env.DB;
  if (!db) return Promise.resolve();
  if (shareSchemaReady.has(db)) return shareSchemaReady.get(db);
  const pending = (async () => {
    const cols = await all(env, "PRAGMA table_info(recipes)");
    const names = new Set(cols.map((c) => c.name));
    for (const [name, def] of SHARE_RECIPE_COLUMNS) {
      if (!names.has(name)) await run(env, `ALTER TABLE recipes ADD COLUMN ${name} ${def}`);
    }
    await run(env, `CREATE TABLE IF NOT EXISTS recipe_comments (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      room_name TEXT NOT NULL,
      author_member_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      content TEXT NOT NULL,
      photo_data TEXT,
      created_at TEXT NOT NULL
    )`);
    // 예전 DB의 recipe_comments 에 photo_data 컬럼이 없으면 추가한다.
    const commentCols = await all(env, "PRAGMA table_info(recipe_comments)");
    const commentNames = new Set(commentCols.map((c) => c.name));
    for (const [name, def] of SHARE_COMMENT_COLUMNS) {
      if (!commentNames.has(name)) await run(env, `ALTER TABLE recipe_comments ADD COLUMN ${name} ${def}`);
    }
    await run(env, "CREATE INDEX IF NOT EXISTS idx_recipes_shared ON recipes(is_shared, shared_at)");
    await run(env, "CREATE INDEX IF NOT EXISTS idx_recipe_comments_recipe ON recipe_comments(recipe_id, created_at)");
  })().catch((e) => {
    shareSchemaReady.delete(db);
    throw e;
  });
  shareSchemaReady.set(db, pending);
  return pending;
}

function getCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return null;
}

async function createSession(env, request, roomId, memberId) {
  const token = randomHex(32);
  const hash = await sha256Hex(token);
  const now = nowIso();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await run(env, "INSERT INTO sessions (token_hash, member_id, room_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    hash, memberId, roomId, expires, now);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `fmb_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}
const clearCookieHeader = () => "fmb_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0";

async function getAuth(request, env) {
  const token = getCookie(request, "fmb_session");
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const row = await first(env, `SELECT s.member_id, s.room_id, s.expires_at, m.name AS member_name, m.role AS member_role
    FROM sessions s JOIN members m ON m.id = s.member_id
    WHERE s.token_hash = ?`, hash);
  if (!row) return null;
  if (row.expires_at <= nowIso()) return null;
  return {
    tokenHash: hash, memberId: row.member_id, roomId: row.room_id,
    memberName: row.member_name, memberRole: row.member_role,
  };
}

// ---------- 분류/환산/주의 표시 ----------

function categoryLabel(key) {
  const c = CATEGORIES.find((x) => x.key === key);
  return c ? c.label : "양념·가공";
}
function classifyCategory(name) {
  const s = normKey(name);
  if (!s) return "processed";
  for (const rule of CATEGORY_RULES) {
    for (const w of rule.words) {
      if (s.includes(normKey(w))) return rule.key;
    }
  }
  return "processed";
}

// 인분 환산 수량을 깔끔하게 정리: 20 이상 정수, 1 이상 0.5 단위, 1 미만 0.1 단위
function roundNice(v) {
  if (!isFinite(v)) return 0;
  if (v >= 20) return Math.round(v);
  if (v >= 1) return Math.round(v * 2) / 2;
  return Math.round(v * 10) / 10;
}
const roundQty = (v) => Math.round(v * 10) / 10;
const fmtQty = (n) => {
  const v = Math.round(Number(n) * 100) / 100;
  if (!isFinite(v)) return "";
  return Number.isInteger(v) ? String(v) : String(v).replace(/0+$/, "").replace(/\.$/, "");
};

function avoidAliasGroups(normTerm) {
  // 가장 길게 일치하는 이름을 우선한다. ("땅콩버터"는 땅콩 그룹, "버터"는 우유 그룹)
  const hits = [];
  for (let i = 0; i < AVOID_ALIAS_GROUPS.length; i++) {
    for (const member of AVOID_ALIAS_GROUPS[i]) {
      const m = normKey(member);
      if (m && normTerm.includes(m)) hits.push([i, m.length]);
    }
  }
  if (!hits.length) return [];
  let max = 0;
  for (const h of hits) if (h[1] > max) max = h[1];
  return [...new Set(hits.filter((h) => h[1] === max).map((h) => h[0]))];
}
function groupsIntersect(a, b) {
  for (const g of a) if (b.includes(g)) return true;
  return false;
}
function matchesAvoid(tag, text) {
  const t = normKey(tag);
  const x = normKey(text);
  if (!t || !x) return false;
  if (x.includes(t)) return true;
  if (t.includes(x) && x.length >= 2) return true;
  const gx = avoidAliasGroups(x);
  if (groupsIntersect(avoidAliasGroups(t), gx)) return true;
  for (const broad of AVOID_BROAD_TAGS) {
    if (!broad.tags.some((k) => normKey(k) === t)) continue;
    for (const item of broad.items) {
      const n = normKey(item);
      if (x.includes(n) || groupsIntersect(avoidAliasGroups(n), gx)) return true;
    }
  }
  return false;
}
function buildWarnings(recipe, members) {
  const warnings = [];
  const names = recipe.ingredients.map((i) => i.name);
  for (const m of members) {
    const tags = [];
    for (const tag of m.avoid) {
      const hits = [];
      const seen = new Set();
      const check = (text, isTitle) => {
        if (!matchesAvoid(tag, text)) return;
        const k = normKey(text);
        if (seen.has(k)) return;
        seen.add(k);
        hits.push(isTitle ? `${text} (메뉴 이름)` : text);
      };
      check(recipe.title, true);
      for (const nm of names) check(nm, false);
      if (hits.length) tags.push({ tag, ingredients: hits.slice(0, 4) });
    }
    if (tags.length) warnings.push({ memberId: m.id, memberName: m.name, tags });
  }
  return warnings;
}

// ---------- 직렬화 ----------

function serializeRoom(row) {
  return {
    id: row.id, name: row.name, code: row.code, region: row.region || "",
    baseServings: row.base_servings, hasPassword: !!row.pass_hash, createdAt: row.created_at,
  };
}
function serializeMember(row, meId) {
  return {
    id: row.id, name: row.name, role: row.role, avoid: parseJsonArray(row.avoid),
    isMe: row.id === meId, createdAt: row.created_at,
  };
}
function serializeRecipe(row, roomRow, votesByRecipe, members, meId, commentsByRecipe) {
  const factor = roomRow.base_servings / row.base_servings;
  const rawIngredients = parseJsonArray(row.ingredients)
    .filter((i) => i && typeof i.name === "string")
    .map((i) => ({
      name: i.name, qty: Number(i.qty), unit: typeof i.unit === "string" ? i.unit : "",
      scaledQty: roundNice(Number(i.qty) * factor),
    }));
  const votes = votesByRecipe.get(row.id) || [];
  return {
    id: row.id, title: row.title, description: row.description || "", category: recipeCategoryOf(row.category), baseServings: row.base_servings,
    ingredients: rawIngredients, steps: row.steps || "", isSeed: !!row.is_seed,
    factor: Math.round(factor * 1000) / 1000,
    votes: { count: votes.length, voters: votes.map((v) => v.name), votedByMe: votes.some((v) => v.memberId === meId) },
    warnings: buildWarnings({ title: row.title, ingredients: rawIngredients }, members),
    updatedAt: row.updated_at,
    isShared: !!row.is_shared,
    sharedAt: row.shared_at || null,
    forkedFromRecipeId: row.forked_from_recipe_id || null,
    forkedFromRoomName: row.forked_from_room_name || "",
    photoData: row.photo_data || null,
    commentCount: (commentsByRecipe && commentsByRecipe.get(row.id)) || 0,
  };
}
function serializeSharedRecipe(row, roomRow, commentCount, myRoomId) {
  const factor = roomRow ? roomRow.base_servings / row.base_servings : 1;
  const ingredients = parseJsonArray(row.ingredients)
    .filter((i) => i && typeof i.name === "string")
    .map((i) => ({
      name: i.name, qty: Number(i.qty), unit: typeof i.unit === "string" ? i.unit : "",
      scaledQty: roundNice(Number(i.qty) * factor),
    }));
  return {
    id: row.id, title: row.title, description: row.description || "", category: recipeCategoryOf(row.category),
    baseServings: row.base_servings, ingredients, steps: row.steps || "",
    roomName: row.room_name || "",
    isMine: row.room_id === myRoomId,
    sharedAt: row.shared_at || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    forkedFromRoomName: row.forked_from_room_name || "",
    photoData: row.photo_data || null,
    commentCount: commentCount || 0,
    factor: Math.round(factor * 1000) / 1000,
    myBaseServings: roomRow ? roomRow.base_servings : null,
  };
}
function serializeComment(row, auth) {
  return {
    id: row.id, recipeId: row.recipe_id,
    roomName: row.room_name, authorName: row.author_name,
    content: row.content, photoData: row.photo_data || null, createdAt: row.created_at,
    isMine: row.room_id === auth.roomId && row.author_member_id === auth.memberId,
  };
}
function serializeStore(row) {
  return {
    id: row.id, name: row.name, type: row.type,
    typeLabel: (STORE_TYPES.find((t) => t.key === row.type) || {}).label || row.type,
    categories: parseJsonArray(row.categories).filter((c) => CATEGORY_KEYS.has(c)),
    hours: row.hours || "", memo: row.memo || "", address: row.address || "", phone: row.phone || "",
    placeUrl: row.place_url || "", lat: row.lat ?? null, lng: row.lng ?? null, createdAt: row.created_at,
  };
}
function serializeItem(row, lastHist, storeById) {
  const store = row.store_id ? storeById.get(row.store_id) : null;
  return {
    id: row.id, name: row.name, qty: row.qty ?? null, unit: row.unit || "",
    category: row.category, categoryLabel: categoryLabel(row.category),
    unitNote: row.unit_note || "",
    estimatedPrice: row.estimated_price ?? null, purchasedPrice: row.purchased_price ?? null,
    status: row.status, source: row.source,
    storeId: store ? store.id : null, storeName: store ? store.name : "",
    lastPurchase: lastHist ? {
      price: lastHist.price, storeName: lastHist.store_name || "", quantityLabel: lastHist.quantity_label || "",
      recordedAt: lastHist.recorded_at,
    } : null,
    updatedAt: row.updated_at,
  };
}

// ---------- 레시피 입력 검증 ----------

function parseIngredientsInput(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(400, "재료 목록 형식이 올바르지 않습니다.");
  if (value.length > 30) fail(400, "재료는 한 레시피에 30개까지 넣을 수 있어요.");
  const out = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") fail(400, "재료 형식이 올바르지 않습니다.");
    const name = parseName(raw.name, "재료 이름", 30);
    const qty = parsePositiveNumber(raw.qty, `${name} 재료의 수량`);
    const unit = parseOptionalText(raw.unit, 10, "단위");
    out.push({ name, qty, unit });
  }
  return out;
}

async function recipeToPayload(env, row, roomRow, members, meId) {
  const voteRows = await all(env, `SELECT v.member_id, m.name FROM menu_votes v JOIN members m ON m.id = v.member_id
    WHERE v.recipe_id = ? ORDER BY v.created_at ASC, v.rowid ASC`, row.id);
  const map = new Map([[row.id, voteRows.map((v) => ({ memberId: v.member_id, name: v.name }))]]);
  const cc = await first(env, "SELECT COUNT(*) AS c FROM recipe_comments WHERE recipe_id = ?", row.id);
  const commentsMap = new Map([[row.id, cc ? cc.c : 0]]);
  return serializeRecipe(row, roomRow, map, members, meId, commentsMap);
}

function buildStorePayload(body) {
  const payload = {};
  if ("name" in body) payload.name = parseName(body.name, "가게 이름", 30);
  if ("type" in body) {
    if (!STORE_TYPE_KEYS.has(body.type)) fail(400, "가게 유형을 다시 골라 주세요.");
    payload.type = body.type;
  }
  if ("categories" in body) {
    if (!Array.isArray(body.categories)) fail(400, "주력 품목 형식이 올바르지 않습니다.");
    const cats = [];
    for (const c of body.categories) {
      if (!CATEGORY_KEYS.has(c)) fail(400, "주력 품목을 다시 골라 주세요.");
      if (!cats.includes(c)) cats.push(c);
    }
    payload.categories = cats;
  }
  if ("hours" in body) payload.hours = parseOptionalText(body.hours, 60, "영업시간");
  if ("memo" in body) payload.memo = parseOptionalText(body.memo, 100, "메모");
  if ("address" in body) payload.address = parseOptionalText(body.address, 100, "주소");
  if ("phone" in body) payload.phone = parseOptionalText(body.phone, 30, "전화번호");
  if ("placeUrl" in body) {
    const url = parseOptionalText(body.placeUrl, 300, "가게 링크");
    if (url && !/^https?:\/\//i.test(url)) fail(400, "가게 링크는 http(s) 주소여야 합니다.");
    payload.placeUrl = url;
  }
  if ("lat" in body) {
    const n = Number(body.lat);
    payload.lat = body.lat === null || body.lat === "" ? null : (isFinite(n) ? n : fail(400, "위도 값이 올바르지 않습니다."));
  }
  if ("lng" in body) {
    const n = Number(body.lng);
    payload.lng = body.lng === null || body.lng === "" ? null : (isFinite(n) ? n : fail(400, "경도 값이 올바르지 않습니다."));
  }
  return payload;
}

// ---------- 지도/카카오 도우미 ----------

function buildMapLinks(region, query) {
  const r = normalizeDisplayText(region || "");
  const q = normalizeDisplayText(query || "마트");
  const text = `${r} ${q}`.trim();
  return {
    query: text,
    kakao: `https://map.kakao.com/?q=${encodeURIComponent(text)}`,
    naver: `https://map.naver.com/p/search/${encodeURIComponent(text)}`,
  };
}
function guessStoreType(name, categoryName) {
  const text = `${name} ${categoryName}`;
  if (/코스트코|트레이더스|쿠팡|마켓컬리|컬리|온라인|쓱닷컴/.test(text)) return "warehouse_online";
  if (/시장/.test(text)) return "traditional_market";
  if (/대형마트|이마트|롯데마트|홈플러스|하나로마트|농협/.test(text)) return "mart";
  return "local_mart";
}
function guessStoreCategories(name, categoryName, type) {
  const text = `${name} ${categoryName}`;
  const cats = [];
  const add = (c) => { if (!cats.includes(c)) cats.push(c); };
  if (/정육|축산|고기/.test(text)) add("meat_egg");
  if (/수산|해산|어시장|생선/.test(text)) add("seafood");
  if (/청과|과일|채소|야채/.test(text)) add("produce");
  if (/코스트코|트레이더스|창고|온라인/.test(text)) { add("bulk"); add("processed"); add("meat_egg"); }
  if (type === "traditional_market") { add("produce"); add("meat_egg"); add("seafood"); }
  if (type === "mart") { add("produce"); add("meat_egg"); add("processed"); add("bulk"); }
  if (type === "local_mart" && !cats.length) { add("produce"); add("meat_egg"); add("processed"); }
  return cats;
}

// ---------- 방 만들기 / 들어가기 ----------

async function handleCreateRoom(request, env) {
  // 예전 DB(recipes.category 없음)에 새 방의 시드 레시피를 넣기 전에 먼저 보강한다.
  await ensureShareSchema(env);
  const body = await readJson(request);
  const roomName = parseName(body.roomName, "방 이름", 40);
  const ownerName = parseName(body.name, "내 이름", 20);
  const baseServings = body.baseServings === undefined ? 4 : parseServings(body.baseServings);
  const region = parseOptionalText(body.region, 40, "우리 동네");
  const avoid = parseAvoid(body.avoid) || [];
  const password = body.password === undefined || body.password === null || body.password === "" ? null : parsePassword(body.password);

  const countRow = await first(env, "SELECT COUNT(*) AS c FROM rooms");
  if (countRow && countRow.c >= MAX_ROOMS) fail(503, "지금은 새 방을 만들 수 없어요. 잠시 후 다시 시도해 주세요.");

  let code = null;
  for (let i = 0; i < 12; i++) {
    const candidate = randomCode(CODE_LENGTH);
    const exists = await first(env, "SELECT id FROM rooms WHERE code = ?", candidate);
    if (!exists) { code = candidate; break; }
  }
  if (!code) fail(503, "방 코드를 만들지 못했어요. 잠시 후 다시 시도해 주세요.");

  const now = nowIso();
  const roomId = newId();
  const memberId = newId();
  let salt = null, hash = null;
  if (password) {
    salt = randomHex(16);
    hash = await hashSecret(password, salt);
  }
  await run(env, `INSERT INTO rooms (id, name, code, region, base_servings, pass_salt, pass_hash, pass_iterations, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    roomId, roomName, code, region, baseServings, salt, hash, password ? PBKDF2_ITERATIONS : null, now);
  await run(env, `INSERT INTO members (id, room_id, name, name_norm, role, avoid, created_at, last_active_at)
    VALUES (?, ?, ?, ?, 'owner', ?, ?, ?)`,
    memberId, roomId, ownerName, normKey(ownerName), JSON.stringify(avoid), now, now);

  for (const seed of SEED_RECIPES) {
    const ingredients = seed.ingredients.map(([name, qty, unit]) => ({ name, qty, unit }));
    await run(env, `INSERT INTO recipes (id, room_id, title, description, category, base_servings, ingredients, steps, is_seed, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      newId(), roomId, seed.title, seed.description, recipeCategoryOf(seed.category), seed.baseServings, JSON.stringify(ingredients), seed.steps, now, now);
  }

  const cookie = await createSession(env, request, roomId, memberId);
  const roomRow = await first(env, "SELECT * FROM rooms WHERE id = ?", roomId);
  const memberRow = await first(env, "SELECT * FROM members WHERE id = ?", memberId);
  return json({ room: serializeRoom(roomRow), me: serializeMember(memberRow, memberId), isNew: true }, 201, { "set-cookie": cookie });
}

async function handleRoomPreview(env, url) {
  const code = normalizeCode(url.searchParams.get("code") || "");
  if (code.length !== CODE_LENGTH) fail(400, "방 코드는 영문·숫자 6자리입니다.");
  const room = await first(env, "SELECT id, name, pass_hash FROM rooms WHERE code = ?", code);
  if (!room) fail(404, "그런 방 코드가 없어요. 방 코드를 다시 확인해 주세요.");
  const cnt = await first(env, "SELECT COUNT(*) AS c FROM members WHERE room_id = ?", room.id);
  return json({ exists: true, name: room.name, memberCount: cnt ? cnt.c : 0, hasPassword: !!room.pass_hash });
}

async function handleJoin(request, env) {
  const body = await readJson(request);
  const code = normalizeCode(body.code || "");
  if (code.length !== CODE_LENGTH) fail(400, "방 코드는 영문·숫자 6자리입니다.");
  const name = parseName(body.name, "내 이름", 20);
  const avoid = parseAvoid(body.avoid);
  const room = await first(env, "SELECT * FROM rooms WHERE code = ?", code);
  if (!room) fail(404, "그런 방 코드가 없어요. 방 코드를 다시 확인해 주세요.");

  const now = nowIso();
  if (room.locked_until && room.locked_until > now) fail(429, "비밀번호를 여러 번 틀렸어요. 5분 뒤에 다시 시도해 주세요.");
  if (room.pass_hash) {
    const pw = typeof body.password === "string" ? body.password.trim() : "";
    const hash = pw ? await hashSecret(pw, room.pass_salt, room.pass_iterations || PBKDF2_ITERATIONS) : "";
    if (!pw || !timingSafeEqual(hash, room.pass_hash)) {
      const fails = (room.fail_count || 0) + 1;
      if (fails >= FAIL_LIMIT) {
        const until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
        await run(env, "UPDATE rooms SET fail_count = 0, locked_until = ? WHERE id = ?", until, room.id);
        fail(429, "비밀번호를 여러 번 틀려 5분 동안 잠갔어요. 잠시 후 다시 시도해 주세요.");
      }
      await run(env, "UPDATE rooms SET fail_count = ? WHERE id = ?", fails, room.id);
      const left = FAIL_LIMIT - fails;
      fail(401, `방 비밀번호가 맞지 않아요. (앞으로 ${left}번 더 틀리면 잠시 잠겨요)`);
    }
    await run(env, "UPDATE rooms SET fail_count = 0, locked_until = NULL WHERE id = ?", room.id);
  }

  const nameNorm = normKey(name);
  let member = await first(env, "SELECT * FROM members WHERE room_id = ? AND name_norm = ?", room.id, nameNorm);
  let isNew = false;
  if (member) {
    if (avoid !== null) {
      await run(env, "UPDATE members SET avoid = ?, last_active_at = ? WHERE id = ?", JSON.stringify(avoid), now, member.id);
      member = { ...member, avoid: JSON.stringify(avoid) };
    } else {
      await run(env, "UPDATE members SET last_active_at = ? WHERE id = ?", now, member.id);
    }
  } else {
    const cnt = await first(env, "SELECT COUNT(*) AS c FROM members WHERE room_id = ?", room.id);
    if (cnt && cnt.c >= MAX_MEMBERS_PER_ROOM) fail(409, "이 방은 구성원이 너무 많아 더 들어갈 수 없어요.");
    const id = newId();
    await run(env, `INSERT INTO members (id, room_id, name, name_norm, role, avoid, created_at, last_active_at)
      VALUES (?, ?, ?, ?, 'member', ?, ?, ?)`,
      id, room.id, name, nameNorm, JSON.stringify(avoid || []), now, now);
    member = await first(env, "SELECT * FROM members WHERE id = ?", id);
    isNew = true;
  }

  const cookie = await createSession(env, request, room.id, member.id);
  return json({ room: serializeRoom(room), me: serializeMember(member, member.id), isNew }, 200, { "set-cookie": cookie });
}

async function handleLogout(request, env) {
  const token = getCookie(request, "fmb_session");
  if (token && /^[0-9a-f]{64}$/.test(token)) {
    const hash = await sha256Hex(token);
    await run(env, "DELETE FROM sessions WHERE token_hash = ?", hash);
  }
  return json({ ok: true }, 200, { "set-cookie": clearCookieHeader() });
}

// ---------- 상태 묶음 ----------

async function getLatestHistoryMap(env, roomId) {
  const rows = await all(env, `SELECT * FROM price_history WHERE room_id = ?
    ORDER BY recorded_at DESC, rowid DESC LIMIT 500`, roomId);
  const map = new Map();
  for (const r of rows) if (!map.has(r.item_name_norm)) map.set(r.item_name_norm, r);
  return map;
}

async function handleState(env, auth, url) {
  const roomRow = await first(env, "SELECT * FROM rooms WHERE id = ?", auth.roomId);
  if (!roomRow) fail(401, "다시 들어가 주세요.");
  const weekStart = resolveWeek(url.searchParams.get("week"));
  const memberRows = await all(env, `SELECT * FROM members WHERE room_id = ?
    ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, created_at ASC, rowid ASC`, auth.roomId);
  const members = memberRows.map((m) => serializeMember(m, auth.memberId));
  const recipeRows = await all(env, "SELECT * FROM recipes WHERE room_id = ? ORDER BY is_seed DESC, created_at ASC", auth.roomId);
  const voteRows = await all(env, `SELECT v.recipe_id, v.member_id, m.name FROM menu_votes v
    JOIN members m ON m.id = v.member_id WHERE v.room_id = ? ORDER BY v.created_at ASC, v.rowid ASC`, auth.roomId);
  const votesByRecipe = new Map();
  for (const v of voteRows) {
    if (!votesByRecipe.has(v.recipe_id)) votesByRecipe.set(v.recipe_id, []);
    votesByRecipe.get(v.recipe_id).push({ memberId: v.member_id, name: v.name });
  }
  const commentRows = await all(env, `SELECT c.recipe_id, COUNT(*) AS c FROM recipe_comments c
    JOIN recipes r ON r.id = c.recipe_id WHERE r.room_id = ? GROUP BY c.recipe_id`, auth.roomId);
  const commentsByRecipe = new Map(commentRows.map((c) => [c.recipe_id, c.c]));
  const recipes = recipeRows.map((row) => serializeRecipe(row, roomRow, votesByRecipe, members, auth.memberId, commentsByRecipe));
  const planRows = await all(env, `SELECT * FROM meal_plans WHERE room_id = ? AND week_start = ?
    ORDER BY day_of_week ASC, CASE slot WHEN 'breakfast' THEN 0 WHEN 'lunch' THEN 1 ELSE 2 END, created_at ASC`,
    auth.roomId, weekStart);
  const mealPlans = planRows.map((p) => ({ id: p.id, dayOfWeek: p.day_of_week, slot: p.slot, recipeId: p.recipe_id }));
  const storeRows = await all(env, "SELECT * FROM stores WHERE room_id = ? ORDER BY created_at ASC, rowid ASC", auth.roomId);
  const stores = storeRows.map(serializeStore);
  const storeById = new Map(stores.map((s) => [s.id, s]));
  const itemRows = await all(env, "SELECT * FROM shopping_items WHERE room_id = ? AND week_start = ? ORDER BY created_at ASC, rowid ASC",
    auth.roomId, weekStart);
  const latestByNorm = await getLatestHistoryMap(env, auth.roomId);
  const shopping = itemRows.map((row) => serializeItem(row, latestByNorm.get(row.name_norm), storeById));
  const today = kstToday();
  const todayIndex = Math.floor((Date.parse(today) - Date.parse(weekStart)) / 86400000);
  return json({
    room: serializeRoom(roomRow),
    me: { id: auth.memberId, name: auth.memberName, role: auth.memberRole },
    members, recipes, mealPlans, shopping, stores,
    weekStart, weekEnd: addDays(weekStart, 6), today, todayIndex,
    categories: CATEGORIES, storeTypes: STORE_TYPES, recipeCategories: RECIPE_CATEGORIES,
  });
}

// ---------- 방/구성원 수정 ----------

async function handlePatchRoom(request, env, auth) {
  const body = await readJson(request);
  const room = await first(env, "SELECT * FROM rooms WHERE id = ?", auth.roomId);
  if (!room) fail(404, "방을 찾을 수 없어요.");
  const sets = [];
  const args = [];
  let newBase = room.base_servings;

  if ("name" in body) { sets.push("name = ?"); args.push(parseName(body.name, "방 이름", 40)); }
  if ("region" in body) { sets.push("region = ?"); args.push(parseOptionalText(body.region, 40, "우리 동네")); }
  if ("baseServings" in body) {
    newBase = parseServings(body.baseServings);
    sets.push("base_servings = ?"); args.push(newBase);
  }
  if (body.clearPassword === true) {
    sets.push("pass_salt = NULL", "pass_hash = NULL", "pass_iterations = NULL", "fail_count = 0", "locked_until = NULL");
  } else if ("password" in body) {
    const pw = parsePassword(body.password);
    const salt = randomHex(16);
    const hash = await hashSecret(pw, salt);
    sets.push("pass_salt = ?", "pass_hash = ?", "pass_iterations = ?", "fail_count = 0", "locked_until = NULL");
    args.push(salt, hash, PBKDF2_ITERATIONS);
  }
  if (!sets.length) fail(400, "바꿀 내용이 없어요.");

  // SET 절은 코드 안의 고정 문자열만 들어간다.
  await run(env, `UPDATE rooms SET ${sets.join(", ")} WHERE id = ?`, ...args, room.id);
  const updated = await first(env, "SELECT * FROM rooms WHERE id = ?", room.id);

  if (newBase !== room.base_servings) {
    const weeks = await all(env, "SELECT DISTINCT week_start FROM shopping_items WHERE room_id = ? AND source = 'auto'", room.id);
    for (const w of weeks) await generateAutoShopping(env, updated, w.week_start);
  }
  return json({ room: serializeRoom(updated) });
}

async function handlePatchMember(request, env, auth, memberId) {
  const body = await readJson(request);
  const member = await first(env, "SELECT * FROM members WHERE id = ? AND room_id = ?", memberId, auth.roomId);
  if (!member) fail(404, "구성원을 찾을 수 없어요.");
  const sets = [];
  const args = [];
  if ("name" in body) {
    const name = parseName(body.name, "이름", 20);
    const nameNorm = normKey(name);
    if (nameNorm !== member.name_norm) {
      const dup = await first(env, "SELECT id FROM members WHERE room_id = ? AND name_norm = ? AND id <> ?", auth.roomId, nameNorm, memberId);
      if (dup) fail(409, "이미 같은 이름의 구성원이 있어요.");
    }
    sets.push("name = ?", "name_norm = ?");
    args.push(name, nameNorm);
  }
  if ("avoid" in body) {
    const avoid = parseAvoid(body.avoid);
    sets.push("avoid = ?");
    args.push(JSON.stringify(avoid || []));
  }
  if (!sets.length) fail(400, "바꿀 내용이 없어요.");
  await run(env, `UPDATE members SET ${sets.join(", ")} WHERE id = ? AND room_id = ?`, ...args, memberId, auth.roomId);
  const updated = await first(env, "SELECT * FROM members WHERE id = ?", memberId);
  return json({ member: serializeMember(updated, auth.memberId) });
}

// ---------- 레시피 ----------

async function requireRoomRow(env, auth) {
  const room = await first(env, "SELECT * FROM rooms WHERE id = ?", auth.roomId);
  if (!room) fail(401, "다시 들어가 주세요.");
  return room;
}
async function getRoomMembers(env, auth) {
  const rows = await all(env, "SELECT * FROM members WHERE room_id = ?", auth.roomId);
  return rows.map((m) => serializeMember(m, auth.memberId));
}

async function handleListRecipes(env, auth) {
  const room = await requireRoomRow(env, auth);
  const members = await getRoomMembers(env, auth);
  const recipeRows = await all(env, "SELECT * FROM recipes WHERE room_id = ? ORDER BY is_seed DESC, created_at ASC", auth.roomId);
  const voteRows = await all(env, `SELECT v.recipe_id, v.member_id, m.name FROM menu_votes v
    JOIN members m ON m.id = v.member_id WHERE v.room_id = ? ORDER BY v.created_at ASC, v.rowid ASC`, auth.roomId);
  const votesByRecipe = new Map();
  for (const v of voteRows) {
    if (!votesByRecipe.has(v.recipe_id)) votesByRecipe.set(v.recipe_id, []);
    votesByRecipe.get(v.recipe_id).push({ memberId: v.member_id, name: v.name });
  }
  const commentRows = await all(env, `SELECT c.recipe_id, COUNT(*) AS c FROM recipe_comments c
    JOIN recipes r ON r.id = c.recipe_id WHERE r.room_id = ? GROUP BY c.recipe_id`, auth.roomId);
  const commentsByRecipe = new Map(commentRows.map((c) => [c.recipe_id, c.c]));
  return json({ recipes: recipeRows.map((row) => serializeRecipe(row, room, votesByRecipe, members, auth.memberId, commentsByRecipe)) });
}

async function handleCreateRecipe(request, env, auth) {
  const body = await readJson(request, MAX_PHOTO_BODY_BYTES);
  const room = await requireRoomRow(env, auth);
  const title = parseName(body.title, "메뉴 이름", 50);
  const description = parseOptionalText(body.description, 200, "설명");
  const category = parseRecipeCategory(body.category, { useDefault: true });
  const baseServings = body.baseServings === undefined ? 4 : parseServings(body.baseServings);
  const ingredients = parseIngredientsInput(body.ingredients);
  const steps = parseOptionalText(body.steps, 2000, "조리 순서");
  const photoData = "photoData" in body ? parsePhotoData(body.photoData) : null;

  const cnt = await first(env, "SELECT COUNT(*) AS c FROM recipes WHERE room_id = ?", auth.roomId);
  if (cnt && cnt.c >= MAX_RECIPES_PER_ROOM) fail(409, "레시피가 너무 많아요. 쓰지 않는 메뉴를 정리해 주세요.");
  const dup = await first(env, "SELECT id FROM recipes WHERE room_id = ? AND lower(replace(title, ' ', '')) = ?",
    auth.roomId, normKey(title));
  if (dup) fail(409, "같은 이름의 메뉴가 이미 있어요.");

  const id = newId();
  const now = nowIso();
  await run(env, `INSERT INTO recipes (id, room_id, title, description, category, base_servings, ingredients, steps, is_seed, created_by, created_at, updated_at, photo_data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    id, auth.roomId, title, description, category, baseServings, JSON.stringify(ingredients), steps, auth.memberId, now, now, photoData);
  const row = await first(env, "SELECT * FROM recipes WHERE id = ?", id);
  const members = await getRoomMembers(env, auth);
  const recipe = await recipeToPayload(env, row, room, members, auth.memberId);
  return json({ recipe }, 201);
}

async function handlePatchRecipe(request, env, auth, recipeId) {
  const body = await readJson(request, MAX_PHOTO_BODY_BYTES);
  const room = await requireRoomRow(env, auth);
  const row = await first(env, "SELECT * FROM recipes WHERE id = ? AND room_id = ?", recipeId, auth.roomId);
  if (!row) fail(404, "레시피를 찾을 수 없어요.");
  const sets = [];
  const args = [];
  if ("title" in body) {
    const title = parseName(body.title, "메뉴 이름", 50);
    const dup = await first(env, "SELECT id FROM recipes WHERE room_id = ? AND lower(replace(title, ' ', '')) = ? AND id <> ?",
      auth.roomId, normKey(title), recipeId);
    if (dup) fail(409, "같은 이름의 메뉴가 이미 있어요.");
    sets.push("title = ?"); args.push(title);
  }
  if ("description" in body) { sets.push("description = ?"); args.push(parseOptionalText(body.description, 200, "설명")); }
  if ("category" in body) { sets.push("category = ?"); args.push(parseRecipeCategory(body.category)); }
  if ("baseServings" in body) { sets.push("base_servings = ?"); args.push(parseServings(body.baseServings)); }
  if ("ingredients" in body) { sets.push("ingredients = ?"); args.push(JSON.stringify(parseIngredientsInput(body.ingredients))); }
  if ("steps" in body) { sets.push("steps = ?"); args.push(parseOptionalText(body.steps, 2000, "조리 순서")); }
  if ("photoData" in body) { sets.push("photo_data = ?"); args.push(parsePhotoData(body.photoData)); }
  if (!sets.length) fail(400, "바꿀 내용이 없어요.");
  sets.push("updated_at = ?"); args.push(nowIso());
  await run(env, `UPDATE recipes SET ${sets.join(", ")} WHERE id = ? AND room_id = ?`, ...args, recipeId, auth.roomId);
  const updated = await first(env, "SELECT * FROM recipes WHERE id = ?", recipeId);
  const members = await getRoomMembers(env, auth);
  const recipe = await recipeToPayload(env, updated, room, members, auth.memberId);
  return json({ recipe });
}

async function handleDeleteRecipe(env, auth, recipeId) {
  const row = await first(env, "SELECT * FROM recipes WHERE id = ? AND room_id = ?", recipeId, auth.roomId);
  if (!row) fail(404, "레시피를 찾을 수 없어요.");
  const planCnt = await first(env, "SELECT COUNT(*) AS c FROM meal_plans WHERE room_id = ? AND recipe_id = ?", auth.roomId, recipeId);
  const voteCnt = await first(env, "SELECT COUNT(*) AS c FROM menu_votes WHERE room_id = ? AND recipe_id = ?", auth.roomId, recipeId);
  await run(env, "DELETE FROM menu_votes WHERE room_id = ? AND recipe_id = ?", auth.roomId, recipeId);
  await run(env, "DELETE FROM meal_plans WHERE room_id = ? AND recipe_id = ?", auth.roomId, recipeId);
  await run(env, "DELETE FROM recipe_comments WHERE recipe_id = ?", recipeId);
  await run(env, "DELETE FROM recipes WHERE id = ? AND room_id = ?", recipeId, auth.roomId);
  return json({ ok: true, removedPlans: planCnt ? planCnt.c : 0, removedVotes: voteCnt ? voteCnt.c : 0 });
}

// ---------- 레시피 공유(광장)와 댓글 ----------

async function handleToggleShareRecipe(request, env, auth, recipeId) {
  const body = await readJson(request);
  const room = await requireRoomRow(env, auth);
  const row = await first(env, "SELECT * FROM recipes WHERE id = ? AND room_id = ?", recipeId, auth.roomId);
  if (!row) fail(404, "레시피를 찾을 수 없어요.");
  const next = typeof body.shared === "boolean" ? body.shared : !row.is_shared;
  const sharedAt = next ? (row.is_shared && row.shared_at ? row.shared_at : nowIso()) : null;
  await run(env, "UPDATE recipes SET is_shared = ?, shared_at = ? WHERE id = ? AND room_id = ?",
    next ? 1 : 0, sharedAt, recipeId, auth.roomId);
  const updated = await first(env, "SELECT * FROM recipes WHERE id = ?", recipeId);
  const members = await getRoomMembers(env, auth);
  const recipe = await recipeToPayload(env, updated, room, members, auth.memberId);
  return json({ recipe, shared: next, sharedAt });
}

async function handleListSharedRecipes(env, auth, url) {
  const room = await requireRoomRow(env, auth);
  const qRaw = normalizeDisplayText((url.searchParams.get("q") || "").slice(0, 60));
  const q = normKey(qRaw);
  const sort = url.searchParams.get("sort") === "comments" ? "comments" : "latest";
  // 분류 필터: 빈 값·'전체'는 전체 목록, 그 외에는 허용된 분류만 받는다.
  const categoryRaw = normalizeDisplayText(url.searchParams.get("category") || "");
  let category = null;
  if (categoryRaw && categoryRaw !== "전체") {
    if (!RECIPE_CATEGORY_SET.has(categoryRaw)) {
      fail(400, `분류 필터가 올바르지 않습니다. (${RECIPE_CATEGORIES.join(", ")})`);
    }
    category = categoryRaw;
  }
  const rows = await all(env, `SELECT r.*, rm.name AS room_name,
      (SELECT COUNT(*) FROM recipe_comments c WHERE c.recipe_id = r.id) AS comment_count
    FROM recipes r JOIN rooms rm ON rm.id = r.room_id
    WHERE r.is_shared = 1
    ORDER BY COALESCE(r.shared_at, r.created_at) DESC, r.rowid DESC LIMIT 500`);
  let list = rows.map((row) => serializeSharedRecipe(row, room, row.comment_count, auth.roomId));
  if (category) {
    list = list.filter((r) => r.category === category);
  }
  if (q) {
    list = list.filter((r) =>
      normKey(r.title).includes(q) ||
      normKey(r.description).includes(q) ||
      normKey(r.roomName).includes(q) ||
      r.ingredients.some((i) => normKey(i.name).includes(q)));
  }
  if (sort === "comments") {
    list.sort((a, b) => (b.commentCount - a.commentCount) ||
      String(b.sharedAt || "").localeCompare(String(a.sharedAt || "")));
  }
  return json({ recipes: list.slice(0, MAX_SHARED_LIST), total: list.length, query: qRaw, sort, category: category || "" });
}

async function handleImportSharedRecipe(env, auth, sourceId) {
  const src = await first(env, `SELECT r.*, rm.name AS room_name FROM recipes r
    JOIN rooms rm ON rm.id = r.room_id WHERE r.id = ? AND r.is_shared = 1`, sourceId);
  if (!src) fail(404, "공유된 레시피를 찾을 수 없어요.");
  if (src.room_id === auth.roomId) fail(400, "이미 우리 방 레시피예요.");
  const room = await requireRoomRow(env, auth);
  const cnt = await first(env, "SELECT COUNT(*) AS c FROM recipes WHERE room_id = ?", auth.roomId);
  if (cnt && cnt.c >= MAX_RECIPES_PER_ROOM) fail(409, "레시피가 너무 많아요. 쓰지 않는 메뉴를 정리해 주세요.");

  const titleTaken = async (t) => !!(await first(env,
    "SELECT id FROM recipes WHERE room_id = ? AND lower(replace(title, ' ', '')) = ?", auth.roomId, normKey(t)));
  let title = src.title;
  if (await titleTaken(title)) {
    const suffix = ` (${src.room_name})`;
    candidate: {
      const c1 = title.slice(0, Math.max(1, 50 - suffix.length)) + suffix;
      if (!(await titleTaken(c1))) { title = c1; break candidate; }
      for (let n = 2; n < 100; n++) {
        const s2 = ` (${n})`;
        const c2 = title.slice(0, Math.max(1, 50 - s2.length)) + s2;
        if (!(await titleTaken(c2))) { title = c2; break candidate; }
      }
      title = c1;
    }
  }

  const id = newId();
  const now = nowIso();
  await run(env, `INSERT INTO recipes (id, room_id, title, description, category, base_servings, ingredients, steps, is_seed,
      created_by, created_at, updated_at, is_shared, shared_at, forked_from_recipe_id, forked_from_room_name, photo_data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    id, auth.roomId, title, src.description || "", recipeCategoryOf(src.category), src.base_servings, src.ingredients, src.steps || "",
    auth.memberId, now, now, src.id, src.room_name, src.photo_data || null);
  const row = await first(env, "SELECT * FROM recipes WHERE id = ?", id);
  const members = await getRoomMembers(env, auth);
  const recipe = await recipeToPayload(env, row, room, members, auth.memberId);
  return json({ recipe, sourceRoomName: src.room_name }, 201);
}

async function requireSharedRecipe(env, recipeId) {
  const row = await first(env, "SELECT id FROM recipes WHERE id = ? AND is_shared = 1", recipeId);
  if (!row) fail(404, "공유된 레시피를 찾을 수 없어요.");
  return row;
}

async function handleListSharedComments(env, auth, recipeId) {
  await requireSharedRecipe(env, recipeId);
  const rows = await all(env, "SELECT * FROM recipe_comments WHERE recipe_id = ? ORDER BY created_at ASC, rowid ASC", recipeId);
  const comments = rows.map((c) => serializeComment(c, auth));
  return json({ recipeId, count: comments.length, comments });
}

async function handleCreateSharedComment(request, env, auth, recipeId) {
  const body = await readJson(request, MAX_PHOTO_BODY_BYTES);
  if (typeof body.content !== "string") fail(400, "댓글 내용을 입력해 주세요.");
  const content = normalizeDisplayText(body.content);
  if (!content) fail(400, "댓글 내용을 입력해 주세요.");
  if (charLen(content) > MAX_COMMENT_LENGTH) fail(400, `댓글은 ${MAX_COMMENT_LENGTH}자 이내로 입력해 주세요.`);
  const photoData = "photoData" in body ? parsePhotoData(body.photoData) : null;
  await requireSharedRecipe(env, recipeId);
  const cnt = await first(env, "SELECT COUNT(*) AS c FROM recipe_comments WHERE recipe_id = ?", recipeId);
  if (cnt && cnt.c >= MAX_COMMENTS_PER_RECIPE) fail(409, "댓글이 너무 많아요. 새 댓글을 더 달 수 없어요.");
  const room = await first(env, "SELECT name FROM rooms WHERE id = ?", auth.roomId);
  if (!room) fail(401, "다시 들어가 주세요.");
  const id = newId();
  const now = nowIso();
  await run(env, `INSERT INTO recipe_comments (id, recipe_id, room_id, room_name, author_member_id, author_name, content, photo_data, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, recipeId, auth.roomId, room.name, auth.memberId, auth.memberName, content, photoData, now);
  const row = await first(env, "SELECT * FROM recipe_comments WHERE id = ?", id);
  return json({ comment: serializeComment(row, auth) }, 201);
}

async function handleDeleteSharedComment(env, auth, recipeId, commentId) {
  await requireSharedRecipe(env, recipeId);
  const row = await first(env, "SELECT * FROM recipe_comments WHERE id = ? AND recipe_id = ?", commentId, recipeId);
  if (!row) fail(404, "댓글을 찾을 수 없어요.");
  if (row.room_id !== auth.roomId || row.author_member_id !== auth.memberId) {
    fail(403, "내가 쓴 댓글만 삭제할 수 있어요.");
  }
  await run(env, "DELETE FROM recipe_comments WHERE id = ? AND recipe_id = ?", commentId, recipeId);
  return json({ ok: true, id: commentId });
}

// ---------- 메뉴 투표 ----------

async function handleVote(request, env, auth, recipeId) {
  const body = await readJson(request);
  const recipe = await first(env, "SELECT id FROM recipes WHERE id = ? AND room_id = ?", recipeId, auth.roomId);
  if (!recipe) fail(404, "메뉴를 찾을 수 없어요.");
  const existing = await first(env, "SELECT id FROM menu_votes WHERE recipe_id = ? AND member_id = ?", recipeId, auth.memberId);
  let voted;
  if (body.voted === true) voted = true;
  else if (body.voted === false) voted = false;
  else voted = !existing;

  if (voted && !existing) {
    await run(env, "INSERT INTO menu_votes (id, room_id, recipe_id, member_id, created_at) VALUES (?, ?, ?, ?, ?)",
      newId(), auth.roomId, recipeId, auth.memberId, nowIso());
  } else if (!voted && existing) {
    await run(env, "DELETE FROM menu_votes WHERE id = ?", existing.id);
  }
  const cnt = await first(env, "SELECT COUNT(*) AS c FROM menu_votes WHERE recipe_id = ?", recipeId);
  const mine = await first(env, "SELECT id FROM menu_votes WHERE recipe_id = ? AND member_id = ?", recipeId, auth.memberId);
  return json({ recipeId, votedByMe: !!mine, count: cnt ? cnt.c : 0 });
}

// ---------- 주간 식단 ----------

async function handleAddMealPlan(request, env, auth) {
  const body = await readJson(request);
  const weekStart = resolveWeek(body.weekStart || null);
  const day = Number(body.dayOfWeek);
  if (!Number.isInteger(day) || day < 0 || day > 6) fail(400, "요일 값이 올바르지 않습니다.");
  if (!SLOT_VALUES.includes(body.slot)) fail(400, "끼니 값이 올바르지 않습니다.");
  const recipe = await first(env, "SELECT id, title FROM recipes WHERE id = ? AND room_id = ?", body.recipeId, auth.roomId);
  if (!recipe) fail(404, "그 메뉴를 찾을 수 없어요.");

  const existing = await first(env, `SELECT * FROM meal_plans WHERE room_id = ? AND week_start = ? AND day_of_week = ? AND slot = ? AND recipe_id = ?`,
    auth.roomId, weekStart, day, body.slot, body.recipeId);
  if (existing) {
    return json({ entry: { id: existing.id, dayOfWeek: existing.day_of_week, slot: existing.slot, recipeId: existing.recipe_id }, existed: true }, 200);
  }
  const id = newId();
  await run(env, `INSERT INTO meal_plans (id, room_id, week_start, day_of_week, slot, recipe_id, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, auth.roomId, weekStart, day, body.slot, body.recipeId, auth.memberId, nowIso());
  return json({ entry: { id, dayOfWeek: day, slot: body.slot, recipeId: body.recipeId }, existed: false, title: recipe.title }, 201);
}

async function handleDeleteMealPlan(env, auth, planId) {
  const row = await first(env, "SELECT id FROM meal_plans WHERE id = ? AND room_id = ?", planId, auth.roomId);
  if (!row) fail(404, "식단 항목을 찾을 수 없어요.");
  await run(env, "DELETE FROM meal_plans WHERE id = ? AND room_id = ?", planId, auth.roomId);
  return json({ ok: true });
}

// ---------- 장보기 ----------

async function generateAutoShopping(env, room, weekStart) {
  const plans = await all(env, `SELECT p.recipe_id, r.title, r.base_servings, r.ingredients
    FROM meal_plans p JOIN recipes r ON r.id = p.recipe_id
    WHERE p.room_id = ? AND p.week_start = ?`, room.id, weekStart);
  const roomBase = room.base_servings;
  const agg = new Map();
  for (const p of plans) {
    const factor = roomBase / p.base_servings;
    for (const ing of parseJsonArray(p.ingredients)) {
      if (!ing || typeof ing.name !== "string") continue;
      const name = normalizeDisplayText(ing.name);
      const nameNorm = normKey(name);
      if (!nameNorm || nameNorm === "물" || nameNorm === "얼음") continue;
      const unit = normalizeDisplayText(typeof ing.unit === "string" ? ing.unit : "");
      const qty = roundNice(Number(ing.qty) * factor);
      if (!(qty > 0)) continue;
      const key = `${nameNorm}|${normKey(unit)}`;
      if (!agg.has(key)) agg.set(key, { name, nameNorm, unit, qty: 0 });
      agg.get(key).qty += qty;
    }
  }
  for (const a of agg.values()) a.qty = roundQty(a.qty);

  const existing = await all(env, "SELECT * FROM shopping_items WHERE room_id = ? AND week_start = ?", room.id, weekStart);
  const autoByKey = new Map();
  for (const row of existing) {
    if (row.source === "auto") autoByKey.set(`${row.name_norm}|${normKey(row.unit)}`, row);
  }
  const latestByNorm = await getLatestHistoryMap(env, room.id);
  const storeRows = await all(env, "SELECT id, name, name_norm FROM stores WHERE room_id = ?", room.id);
  const storeById = new Map(storeRows.map((s) => [s.id, s]));
  const storeByNormName = new Map(storeRows.map((s) => [s.name_norm, s]));
  const storeForHistory = (hist) => {
    if (!hist) return null;
    if (hist.store_id && storeById.has(hist.store_id)) return storeById.get(hist.store_id);
    if (hist.store_name) return storeByNormName.get(normKey(hist.store_name)) || null;
    return null;
  };

  const now = nowIso();
  let added = 0, updated = 0, removed = 0;
  const keptKeys = new Set();
  for (const [key, a] of agg) {
    keptKeys.add(key);
    const prev = autoByKey.get(key);
    if (prev) {
      const hist = prev.estimated_price == null ? latestByNorm.get(a.nameNorm) : null;
      const est = prev.estimated_price != null ? prev.estimated_price : (hist ? hist.price : null);
      let storeId = prev.store_id;
      if (!storeId) { const st = storeForHistory(hist || latestByNorm.get(a.nameNorm)); if (st) storeId = st.id; }
      await run(env, "UPDATE shopping_items SET name = ?, qty = ?, estimated_price = ?, store_id = ?, updated_at = ? WHERE id = ?",
        a.name, a.qty, est, storeId, now, prev.id);
      updated++;
    } else {
      const hist = latestByNorm.get(a.nameNorm);
      const st = storeForHistory(hist);
      await run(env, `INSERT INTO shopping_items (id, room_id, week_start, name, name_norm, qty, unit, category, unit_note,
        estimated_price, purchased_price, status, source, store_id, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, NULL, 'todo', 'auto', ?, NULL, ?, ?)`,
        newId(), room.id, weekStart, a.name, a.nameNorm, a.qty, a.unit, classifyCategory(a.name),
        hist ? hist.price : null, st ? st.id : null, now, now);
      added++;
    }
  }
  for (const [key, row] of autoByKey) {
    if (!keptKeys.has(key)) {
      await run(env, "DELETE FROM shopping_items WHERE id = ?", row.id);
      removed++;
    }
  }
  return {
    dishCount: plans.length,
    recipeCount: new Set(plans.map((p) => p.recipe_id)).size,
    itemCount: agg.size, added, updated, removed,
  };
}

async function handleGenerateShopping(request, env, auth) {
  const body = await readJson(request);
  const weekStart = resolveWeek(body.weekStart || null);
  const room = await requireRoomRow(env, auth);
  const summary = await generateAutoShopping(env, room, weekStart);
  return json({ weekStart, summary });
}

async function handleClearShopping(request, env, auth) {
  const body = await readJson(request);
  const weekStart = resolveWeek(body.weekStart || null);
  await run(env, "DELETE FROM shopping_items WHERE room_id = ? AND week_start = ?", auth.roomId, weekStart);
  return json({ ok: true });
}

async function handleCreateShoppingItem(request, env, auth) {
  const body = await readJson(request);
  const weekStart = resolveWeek(body.weekStart || null);
  const name = parseName(body.name, "항목 이름", 30);
  const nameNorm = normKey(name);
  const qty = body.qty === undefined || body.qty === null || body.qty === "" ? null : parsePositiveNumber(body.qty, "수량", 100000);
  const unit = parseOptionalText(body.unit, 10, "단위");
  const unitNote = parseOptionalText(body.unitNote, 20, "단위 메모");
  let estimatedPrice = "estimatedPrice" in body ? parseNullablePrice(body.estimatedPrice, "예상 가격") : null;

  let storeId = null;
  if (body.storeId) {
    const store = await first(env, "SELECT id FROM stores WHERE id = ? AND room_id = ?", body.storeId, auth.roomId);
    if (!store) fail(400, "선택한 단골 가게를 찾을 수 없어요.");
    storeId = store.id;
  }
  const dup = await first(env, `SELECT id FROM shopping_items WHERE room_id = ? AND week_start = ? AND name_norm = ? AND lower(unit) = ?`,
    auth.roomId, weekStart, nameNorm, unit.toLowerCase());
  if (dup) fail(409, "이미 장보기 목록에 있는 항목이에요.");

  const latestByNorm = await getLatestHistoryMap(env, auth.roomId);
  const hist = latestByNorm.get(nameNorm);
  if (estimatedPrice === null && hist) estimatedPrice = hist.price;
  if (!storeId && hist) {
    if (hist.store_id) {
      const s = await first(env, "SELECT id FROM stores WHERE id = ? AND room_id = ?", hist.store_id, auth.roomId);
      if (s) storeId = s.id;
    }
    if (!storeId && hist.store_name) {
      const s = await first(env, "SELECT id FROM stores WHERE room_id = ? AND name_norm = ?", auth.roomId, normKey(hist.store_name));
      if (s) storeId = s.id;
    }
  }
  const id = newId();
  const now = nowIso();
  await run(env, `INSERT INTO shopping_items (id, room_id, week_start, name, name_norm, qty, unit, category, unit_note,
    estimated_price, purchased_price, status, source, store_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'todo', 'manual', ?, ?, ?, ?)`,
    id, auth.roomId, weekStart, name, nameNorm, qty, unit, classifyCategory(name), unitNote, estimatedPrice, storeId, auth.memberId, now, now);
  const row = await first(env, "SELECT * FROM shopping_items WHERE id = ?", id);
  const storeRows = await all(env, "SELECT * FROM stores WHERE room_id = ?", auth.roomId);
  const storeById = new Map(storeRows.map((s) => [s.id, serializeStore(s)]));
  return json({ item: serializeItem(row, hist, storeById) }, 201);
}

async function handlePatchShoppingItem(request, env, auth, itemId) {
  const body = await readJson(request);
  const item = await first(env, "SELECT * FROM shopping_items WHERE id = ? AND room_id = ?", itemId, auth.roomId);
  if (!item) fail(404, "장보기 항목을 찾을 수 없어요.");

  let status = item.status, name = item.name, nameNorm = item.name_norm, qty = item.qty, unit = item.unit;
  let unitNote = item.unit_note, est = item.estimated_price, purchased = item.purchased_price;
  let storeId = item.store_id, category = item.category;

  if ("status" in body) {
    if (!["todo", "have", "bought"].includes(body.status)) fail(400, "상태 값이 올바르지 않습니다.");
    status = body.status;
  }
  if ("name" in body) {
    name = parseName(body.name, "항목 이름", 30);
    nameNorm = normKey(name);
    category = classifyCategory(name);
  }
  if ("qty" in body) qty = body.qty === null || body.qty === "" ? null : parsePositiveNumber(body.qty, "수량", 100000);
  if ("unit" in body) unit = parseOptionalText(body.unit, 10, "단위");
  if ("unitNote" in body) unitNote = parseOptionalText(body.unitNote, 20, "단위 메모");
  if ("estimatedPrice" in body) est = parseNullablePrice(body.estimatedPrice, "예상 가격");
  if ("purchasedPrice" in body) purchased = parseNullablePrice(body.purchasedPrice, "구매 가격");
  if ("category" in body) {
    if (!CATEGORY_KEYS.has(body.category)) fail(400, "카테고리를 다시 골라 주세요.");
    category = body.category;
  }
  if ("storeId" in body) {
    if (body.storeId === null || body.storeId === "") storeId = null;
    else {
      const s = await first(env, "SELECT id FROM stores WHERE id = ? AND room_id = ?", body.storeId, auth.roomId);
      if (!s) fail(400, "선택한 단골 가게를 찾을 수 없어요.");
      storeId = s.id;
    }
  }

  const now = nowIso();
  await run(env, `UPDATE shopping_items SET name = ?, name_norm = ?, qty = ?, unit = ?, category = ?, unit_note = ?,
    estimated_price = ?, purchased_price = ?, status = ?, store_id = ?, updated_at = ? WHERE id = ? AND room_id = ?`,
    name, nameNorm, qty, unit, category, unitNote, est, purchased, status, storeId, now, itemId, auth.roomId);

  // 구매 완료로 바뀌거나 구매 가격을 새로 저장하면 price_history 에 남긴다.
  let historyRecorded = false;
  let storeName = "";
  if (storeId) {
    const s = await first(env, "SELECT name FROM stores WHERE id = ? AND room_id = ?", storeId, auth.roomId);
    storeName = s ? s.name : "";
  }
  const transitionToBought = status === "bought" && item.status !== "bought";
  const purchasedProvided = "purchasedPrice" in body && purchased !== null && purchased > 0;
  let recordPrice = null;
  if (status === "bought") {
    if (purchasedProvided) recordPrice = purchased;
    else if (transitionToBought) recordPrice = purchased ?? est;
  }
  if (recordPrice !== null && recordPrice > 0) {
    const qLabel = unitNote || (qty !== null && qty !== undefined ? `${fmtQty(qty)}${unit}` : "");
    await run(env, `INSERT INTO price_history (id, room_id, item_name, item_name_norm, store_id, store_name, price, quantity_label, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(), auth.roomId, name, nameNorm, storeId, storeName, recordPrice, qLabel, now);
    historyRecorded = true;
    // 방마다 최근 기록 1000개만 남긴다.
    await run(env, `DELETE FROM price_history WHERE room_id = ? AND id NOT IN (
      SELECT id FROM price_history WHERE room_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT ?)`,
      auth.roomId, auth.roomId, MAX_HISTORY_PER_ROOM);
  }

  const updated = await first(env, "SELECT * FROM shopping_items WHERE id = ?", itemId);
  const latestByNorm = await getLatestHistoryMap(env, auth.roomId);
  const storeRows = await all(env, "SELECT * FROM stores WHERE room_id = ?", auth.roomId);
  const storeById = new Map(storeRows.map((s) => [s.id, serializeStore(s)]));
  return json({ item: serializeItem(updated, latestByNorm.get(updated.name_norm), storeById), historyRecorded });
}

async function handleDeleteShoppingItem(env, auth, itemId) {
  const item = await first(env, "SELECT id FROM shopping_items WHERE id = ? AND room_id = ?", itemId, auth.roomId);
  if (!item) fail(404, "장보기 항목을 찾을 수 없어요.");
  await run(env, "DELETE FROM shopping_items WHERE id = ? AND room_id = ?", itemId, auth.roomId);
  return json({ ok: true });
}

async function handlePriceHistory(env, auth, url) {
  const name = parseName(url.searchParams.get("name") || "", "재료 이름", 30);
  const nameNorm = normKey(name);
  const rows = await all(env, `SELECT h.*, s.name AS store_current_name FROM price_history h
    LEFT JOIN stores s ON s.id = h.store_id
    WHERE h.room_id = ? AND h.item_name_norm = ?
    ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 100`, auth.roomId, nameNorm);
  const records = rows.map((r) => ({
    id: r.id, price: r.price, storeId: r.store_id || null,
    storeName: r.store_current_name || r.store_name || "",
    quantityLabel: r.quantity_label || "", recordedAt: r.recorded_at,
  }));
  const byStoreMap = new Map();
  for (const r of records) {
    const key = r.storeName || "(구매처 미지정)";
    if (!byStoreMap.has(key)) {
      byStoreMap.set(key, { storeName: key, latestPrice: r.price, minPrice: r.price, count: 0, lastAt: r.recordedAt, quantityLabel: r.quantityLabel });
    }
    const g = byStoreMap.get(key);
    g.count++;
    if (r.price < g.minPrice) g.minPrice = r.price;
  }
  const byStore = [...byStoreMap.values()].sort((a, b) => (a.latestPrice - b.latestPrice));
  return json({ name, records, byStore });
}

// ---------- 단골 가게 ----------

async function handleListStores(env, auth) {
  const rows = await all(env, "SELECT * FROM stores WHERE room_id = ? ORDER BY created_at ASC, rowid ASC", auth.roomId);
  return json({ stores: rows.map(serializeStore) });
}

async function handleCreateStore(request, env, auth) {
  const body = await readJson(request);
  if (typeof body.name !== "string") fail(400, "가게 이름 항목을 입력해 주세요.");
  const name = parseName(body.name, "가게 이름", 30);
  const nameNorm = normKey(name);
  const payload = buildStorePayload({ ...body, name });
  const cnt = await first(env, "SELECT COUNT(*) AS c FROM stores WHERE room_id = ?", auth.roomId);
  if (cnt && cnt.c >= MAX_STORES_PER_ROOM) fail(409, "단골 가게는 방마다 30곳까지 등록할 수 있어요.");
  const dup = await first(env, "SELECT id FROM stores WHERE room_id = ? AND name_norm = ?", auth.roomId, nameNorm);
  if (dup) fail(409, "이미 등록된 단골 가게예요.");
  const id = newId();
  await run(env, `INSERT INTO stores (id, room_id, name, name_norm, type, categories, hours, memo, address, phone, place_url, lat, lng, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, auth.roomId, name, nameNorm, payload.type || "local_mart", JSON.stringify(payload.categories || []),
    payload.hours || "", payload.memo || "", payload.address || "", payload.phone || "", payload.placeUrl || "",
    payload.lat ?? null, payload.lng ?? null, nowIso());
  const row = await first(env, "SELECT * FROM stores WHERE id = ?", id);
  return json({ store: serializeStore(row) }, 201);
}

async function handlePatchStore(request, env, auth, storeId) {
  const body = await readJson(request);
  const row = await first(env, "SELECT * FROM stores WHERE id = ? AND room_id = ?", storeId, auth.roomId);
  if (!row) fail(404, "단골 가게를 찾을 수 없어요.");
  const payload = buildStorePayload(body);
  const sets = [];
  const args = [];
  if ("name" in payload) {
    const nameNorm = normKey(payload.name);
    const dup = await first(env, "SELECT id FROM stores WHERE room_id = ? AND name_norm = ? AND id <> ?", auth.roomId, nameNorm, storeId);
    if (dup) fail(409, "이미 같은 이름의 단골 가게가 있어요.");
    sets.push("name = ?", "name_norm = ?"); args.push(payload.name, nameNorm);
  }
  const cols = { type: "type", hours: "hours", memo: "memo", address: "address", phone: "phone", placeUrl: "place_url", lat: "lat", lng: "lng" };
  for (const [key, col] of Object.entries(cols)) {
    if (key in payload) { sets.push(`${col} = ?`); args.push(payload[key]); }
  }
  if ("categories" in payload) { sets.push("categories = ?"); args.push(JSON.stringify(payload.categories)); }
  if (!sets.length) fail(400, "바꿀 내용이 없어요.");
  await run(env, `UPDATE stores SET ${sets.join(", ")} WHERE id = ? AND room_id = ?`, ...args, storeId, auth.roomId);
  const updated = await first(env, "SELECT * FROM stores WHERE id = ?", storeId);
  return json({ store: serializeStore(updated) });
}

async function handleDeleteStore(env, auth, storeId) {
  const row = await first(env, "SELECT id FROM stores WHERE id = ? AND room_id = ?", storeId, auth.roomId);
  if (!row) fail(404, "단골 가게를 찾을 수 없어요.");
  await run(env, "UPDATE shopping_items SET store_id = NULL WHERE room_id = ? AND store_id = ?", auth.roomId, storeId);
  await run(env, "DELETE FROM stores WHERE id = ? AND room_id = ?", storeId, auth.roomId);
  return json({ ok: true });
}

async function handleNearbyStores(env, auth, url) {
  const room = await first(env, "SELECT id, region FROM rooms WHERE id = ?", auth.roomId);
  const region = room ? normalizeDisplayText(room.region || "") : "";
  const query = normalizeDisplayText(url.searchParams.get("query") || "").slice(0, 30);
  const links = buildMapLinks(region, query || "마트");
  const marketLinks = { market: buildMapLinks(region, "전통시장"), store: buildMapLinks(region, "마트") };
  const key = env.KAKAO_REST_API_KEY;
  if (!key) {
    return json({
      configured: false, region, results: [], links, marketLinks,
      message: "카카오 로컬 API 키(KAKAO_REST_API_KEY)가 설정되어 있지 않아 앱 안에서 바로 검색할 수 없어요. 아래 지도 링크에서 주변 마트·전통시장을 찾아 보세요.",
    });
  }
  let lat = Number(url.searchParams.get("lat"));
  let lng = Number(url.searchParams.get("lng"));
  if (!(isFinite(lat) && isFinite(lng) && lat !== 0 && lng !== 0)) { lat = NaN; lng = NaN; }

  const kakaoGet = async (path, params) => {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`https://dapi.kakao.com${path}?${qs}`, {
      headers: { Authorization: `KakaoAK ${key}` },
    });
    if (!res.ok) throw new Error(`kakao ${res.status}`);
    return await res.json();
  };

  try {
    if (!isFinite(lat) || !isFinite(lng)) {
      if (!region) {
        return json({
          configured: true, region, results: [], links, marketLinks,
          message: "먼저 가족·설정 탭에서 우리 동네(예: 양평군 서종면)를 입력해 주세요.",
        });
      }
      const geo = await kakaoGet("/v2/local/search/keyword.json", { query: region, size: 1 });
      const doc = (geo.documents || [])[0];
      if (!doc) {
        return json({
          configured: true, region, results: [], links, marketLinks,
          message: "우리 동네 위치를 찾지 못했어요. 동네 이름을 조금 더 구체적으로 적거나 아래 지도에서 직접 찾아보세요.",
        });
      }
      lat = Number(doc.y); lng = Number(doc.x);
    }
    const queries = query ? [query] : ["마트", "전통시장"];
    const seen = new Map();
    for (const q of queries) {
      const data = await kakaoGet("/v2/local/search/keyword.json", {
        query: q, x: lng, y: lat, radius: 5000, size: 15, sort: "distance",
      });
      for (const d of data.documents || []) {
        if (seen.has(d.id)) continue;
        const type = guessStoreType(d.place_name || "", d.category_name || "");
        seen.set(d.id, {
          id: String(d.id), name: d.place_name || "", type,
          categoryName: d.category_name || "",
          address: d.road_address_name || d.address_name || "",
          phone: d.phone || "", placeUrl: d.place_url || "",
          lat: Number(d.y), lng: Number(d.x),
          distance: d.distance ? Number(d.distance) : null,
          categories: guessStoreCategories(d.place_name || "", d.category_name || "", type),
        });
      }
    }
    const results = [...seen.values()]
      .sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9))
      .slice(0, 25);
    return json({
      configured: true, region, results, links, marketLinks,
      notice: "카카오 로컬 검색 결과예요. 실제 취급 품목·영업시간은 가게에 확인해 주세요. 주력 품목은 등록 후 수정에서 바꿀 수 있어요.",
    });
  } catch (e) {
    return json({
      configured: true, region, results: [], links, marketLinks,
      message: "주변 가게를 불러오지 못했어요. 잠시 후 다시 시도하거나 아래 지도에서 직접 찾아보세요.",
    });
  }
}

// ---------- 라우터 ----------

export async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = request.method.toUpperCase();

  try {
    if (path === "health" && method === "GET") return json({ ok: true });
    if (path === "room-preview" && method === "GET") return await handleRoomPreview(env, url);
    if (path === "rooms" && method === "POST") return await handleCreateRoom(request, env);
    if (path === "join" && method === "POST") return await handleJoin(request, env);
    if (path === "logout" && method === "POST") return await handleLogout(request, env);

    const auth = await getAuth(request, env);
    if (!auth) return err(401, "다시 들어가 주세요.");
    await ensureShareSchema(env);

    if (path === "state" && method === "GET") return await handleState(env, auth, url);
    if (path === "room" && method === "PATCH") return await handlePatchRoom(request, env, auth);

    let m;
    if ((m = path.match(/^members\/([0-9a-f]{32})$/)) && method === "PATCH") {
      return await handlePatchMember(request, env, auth, m[1]);
    }

    if (path === "recipes" && method === "GET") return await handleListRecipes(env, auth);
    if (path === "recipes" && method === "POST") return await handleCreateRecipe(request, env, auth);
    if ((m = path.match(/^recipes\/([0-9a-f]{32})$/)) && method === "PATCH") {
      return await handlePatchRecipe(request, env, auth, m[1]);
    }
    if ((m = path.match(/^recipes\/([0-9a-f]{32})$/)) && method === "DELETE") {
      return await handleDeleteRecipe(env, auth, m[1]);
    }
    if ((m = path.match(/^recipes\/([0-9a-f]{32})\/vote$/)) && method === "POST") {
      return await handleVote(request, env, auth, m[1]);
    }
    if ((m = path.match(/^recipes\/([0-9a-f]{32})\/share$/)) && method === "POST") {
      return await handleToggleShareRecipe(request, env, auth, m[1]);
    }

    if (path === "shared-recipes" && method === "GET") return await handleListSharedRecipes(env, auth, url);
    if ((m = path.match(/^shared-recipes\/([0-9a-f]{32})\/import$/)) && method === "POST") {
      return await handleImportSharedRecipe(env, auth, m[1]);
    }
    if ((m = path.match(/^shared-recipes\/([0-9a-f]{32})\/comments$/)) && method === "GET") {
      return await handleListSharedComments(env, auth, m[1]);
    }
    if ((m = path.match(/^shared-recipes\/([0-9a-f]{32})\/comments$/)) && method === "POST") {
      return await handleCreateSharedComment(request, env, auth, m[1]);
    }
    if ((m = path.match(/^shared-recipes\/([0-9a-f]{32})\/comments\/([0-9a-f]{32})$/)) && method === "DELETE") {
      return await handleDeleteSharedComment(env, auth, m[1], m[2]);
    }

    if (path === "meal-plans" && method === "POST") return await handleAddMealPlan(request, env, auth);
    if ((m = path.match(/^meal-plans\/([0-9a-f]{32})$/)) && method === "DELETE") {
      return await handleDeleteMealPlan(env, auth, m[1]);
    }

    if (path === "shopping/generate" && method === "POST") return await handleGenerateShopping(request, env, auth);
    if (path === "shopping/clear" && method === "POST") return await handleClearShopping(request, env, auth);
    if (path === "shopping/items" && method === "POST") return await handleCreateShoppingItem(request, env, auth);
    if (path === "shopping/price-history" && method === "GET") return await handlePriceHistory(env, auth, url);
    if ((m = path.match(/^shopping\/items\/([0-9a-f]{32})$/)) && method === "PATCH") {
      return await handlePatchShoppingItem(request, env, auth, m[1]);
    }
    if ((m = path.match(/^shopping\/items\/([0-9a-f]{32})$/)) && method === "DELETE") {
      return await handleDeleteShoppingItem(env, auth, m[1]);
    }

    if (path === "stores" && method === "GET") return await handleListStores(env, auth);
    if (path === "stores" && method === "POST") return await handleCreateStore(request, env, auth);
    if (path === "stores/nearby" && method === "GET") return await handleNearbyStores(env, auth, url);
    if ((m = path.match(/^stores\/([0-9a-f]{32})$/)) && method === "PATCH") {
      return await handlePatchStore(request, env, auth, m[1]);
    }
    if ((m = path.match(/^stores\/([0-9a-f]{32})$/)) && method === "DELETE") {
      return await handleDeleteStore(env, auth, m[1]);
    }

    return err(404, "요청을 찾을 수 없습니다.");
  } catch (e) {
    if (e instanceof HttpError) return err(e.status, e.message);
    console.error("api error", e && e.message);
    return err(500, "서버에서 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.");
  }
}

export async function onRequest(context) {
  return handleApi(context.request, context.env);
}
