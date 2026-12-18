-- family-meal-board schema (Cloudflare D1 / SQLite)
-- 다자녀 가족 식단·인분 환산·장보기(가격/단골 구매처) 앱의 전체 스키마.
-- 모든 방 데이터는 room_id 로 격리되며, 방을 지우면 자식 행도 함께 지워진다(ON DELETE CASCADE).
-- 방 비밀번호는 솔트 + PBKDF2 해시로만 저장한다.

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,              -- 6자리 방 코드 (영문 대문자·숫자, 혼동되는 0/O/1/I/L 제외)
  region TEXT NOT NULL DEFAULT '',        -- 우리 동네 (예: 양평군 서종면)
  base_servings INTEGER NOT NULL DEFAULT 4,
  pass_salt TEXT,
  pass_hash TEXT,
  pass_iterations INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',    -- owner | member
  avoid TEXT NOT NULL DEFAULT '[]',       -- JSON 배열: 못 먹는 재료/알레르기 태그
  created_at TEXT NOT NULL,
  last_active_at TEXT,
  pin_salt TEXT,                          -- 개인 비밀번호(숫자 4자리) 해시 재료
  pin_hash TEXT,
  pin_iterations INTEGER,
  pin_fail_count INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,
  UNIQUE (room_id, name_norm)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '한식',     -- 음식 분류: 한식 | 중식 | 일식 | 양식 | 분식·간식 | 캠핑·야외 | 기타
  base_servings INTEGER NOT NULL DEFAULT 4,
  ingredients TEXT NOT NULL DEFAULT '[]',  -- JSON 배열: [{name, qty, unit}]
  steps TEXT NOT NULL DEFAULT '',
  is_seed INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  is_shared INTEGER NOT NULL DEFAULT 0,      -- 1이면 '모두의 레시피' 광장에 공유 중
  shared_at TEXT,                            -- 광장에 공유한 시각 (공유 내리면 NULL)
  forked_from_recipe_id TEXT,                -- 다른 방 레시피를 가져온 경우 원본 레시피 id
  forked_from_room_name TEXT,                -- 가져온 원본 방 이름 (출처 표시용)
  photo_data TEXT                            -- 완성 사진 1장 (Data URL, 브라우저 자동 압축·선택)
);

-- 공유 레시피에 남기는 댓글. 방 간 소통용이며, 작성한 방·구성원만 삭제할 수 있다.
CREATE TABLE IF NOT EXISTS recipe_comments (
  id TEXT PRIMARY KEY,
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  room_name TEXT NOT NULL,
  author_member_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  content TEXT NOT NULL,
  photo_data TEXT,                           -- 조리 인증·팁 사진 1장 (Data URL, 선택)
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS menu_votes (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL DEFAULT '',    -- 투표한 주(월요일). 주가 바뀌면 표가 새로 시작된다
  created_at TEXT NOT NULL,
  UNIQUE (recipe_id, member_id, week_start)
);

CREATE TABLE IF NOT EXISTS meal_plans (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,               -- 월요일 YYYY-MM-DD
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6), -- 0=월 … 6=일
  slot TEXT NOT NULL DEFAULT 'together' CHECK (slot = 'together'), -- 하루 한 끼(같이 먹는 한 끼)만 둔다
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (room_id, week_start, day_of_week, slot, recipe_id)
);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'local_mart', -- traditional_market | mart | local_mart | warehouse_online
  categories TEXT NOT NULL DEFAULT '[]',   -- JSON 배열: 주력 품목 키 (meat_egg, produce, seafood, processed, bulk)
  hours TEXT NOT NULL DEFAULT '',          -- 영업시간 메모
  memo TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  place_url TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  created_at TEXT NOT NULL,
  UNIQUE (room_id, name_norm)
);

CREATE TABLE IF NOT EXISTS shopping_items (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,                -- 월요일 YYYY-MM-DD
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  qty REAL,                                -- 없을 수도 있음(수동 항목)
  unit TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'processed', -- meat_egg | produce | seafood | processed | bulk
  unit_note TEXT NOT NULL DEFAULT '',      -- 예: "1kg", "30구 1판"
  estimated_price INTEGER,                 -- 예상 가격 (원)
  purchased_price INTEGER,                 -- 실제 구매 가격 (원)
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'have', 'bought')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('auto', 'manual')),
  store_id TEXT REFERENCES stores(id) ON DELETE SET NULL, -- 지정한 단골 구매처
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  manual_qty REAL,                        -- 수동으로 더한 양(자동 합산과 합쳐진 항목)
  auto_qty REAL                           -- 자동 합산으로 들어온 양
);

CREATE TABLE IF NOT EXISTS price_history (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  item_name TEXT NOT NULL,
  item_name_norm TEXT NOT NULL,
  store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
  store_name TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL,                  -- 실제 구매가(또는 저장한 가격), 원 단위
  quantity_label TEXT NOT NULL DEFAULT '', -- 예: "1kg", "30구 1판", "600g"
  recorded_at TEXT NOT NULL,
  shopping_item_id TEXT                   -- 어느 장보기 항목에서 기록됐는지
);

-- 접속 주소(해시) 기준 속도 제한 기록. 원본 주소는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id);
CREATE INDEX IF NOT EXISTS idx_sessions_member ON sessions(member_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_recipes_room ON recipes(room_id);
CREATE INDEX IF NOT EXISTS idx_votes_room ON menu_votes(room_id);
CREATE INDEX IF NOT EXISTS idx_votes_recipe ON menu_votes(recipe_id);
CREATE INDEX IF NOT EXISTS idx_meal_plans_room_week ON meal_plans(room_id, week_start);
CREATE INDEX IF NOT EXISTS idx_stores_room ON stores(room_id);
CREATE INDEX IF NOT EXISTS idx_shopping_room_week ON shopping_items(room_id, week_start);
CREATE INDEX IF NOT EXISTS idx_shopping_store ON shopping_items(store_id);
CREATE INDEX IF NOT EXISTS idx_price_history_lookup ON price_history(room_id, item_name_norm, recorded_at);
CREATE INDEX IF NOT EXISTS idx_recipes_shared ON recipes(is_shared, shared_at);
CREATE INDEX IF NOT EXISTS idx_recipe_comments_recipe ON recipe_comments(recipe_id, created_at);
-- menu_votes.week_start 인덱스는 기존 데이터베이스 보강(ensureShareSchema)에서 만든다.
-- (예전 데이터베이스에는 week_start 컬럼이 아직 없어 여기서 만들면 마이그레이션이 실패한다.)
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
