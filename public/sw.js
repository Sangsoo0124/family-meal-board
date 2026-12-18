// 홈 화면 설치용 서비스 워커 — 정적 껍데기만 저장하고, 방 데이터(/api/)는 절대 저장하지 않습니다.
const CACHE_NAME = "family-meal-board-shell-v1";
const SHELL_FILES = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/manifest.webmanifest",
  "/icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 방 데이터는 항상 네트워크에서만 가져오고 저장하지 않습니다.
  if (url.pathname.startsWith("/api/")) return;
  // 운영 현황 화면은 껍데기 저장본과 섞이지 않게 항상 네트워크에서 받습니다.
  if (url.pathname === "/admin.html" || url.pathname === "/admin.js") return;

  const isShell = SHELL_FILES.includes(url.pathname);
  if (request.mode === "navigate") {
    // 화면 이동은 최신 껍데기를 먼저 받고, 오프라인이면 저장해 둔 껍데기를 보여 줍니다.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
          return response;
        })
        .catch(() => caches.match("/index.html"))
    );
    return;
  }
  if (!isShell) return;

  // 정적 껍데기: 저장본을 바로 보여 주고, 뒤에서 최신본으로 바꿔 둡니다.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
