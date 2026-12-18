"use strict";

// 운영자 전용 현황 화면. 키는 주소에 넣지 않고 본문으로만 보내며, 어디에도 저장하지 않는다.
(function () {
  var form = document.getElementById("admin-form");
  var keyInput = document.getElementById("admin-key");
  var submitBtn = document.getElementById("admin-submit");
  var errorBox = document.getElementById("admin-error");
  var result = document.getElementById("admin-result");
  var refreshBtn = document.getElementById("admin-refresh");
  var currentKey = "";

  function setText(id, value) {
    document.getElementById(id).textContent = String(value);
  }
  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.remove("hidden");
  }
  function hideError() {
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
  }
  function dayLabel(dateStr) {
    var parts = String(dateStr || "").split("-");
    if (parts.length !== 3) return String(dateStr || "");
    return Number(parts[1]) + "월 " + Number(parts[2]) + "일";
  }

  async function loadStats(key) {
    submitBtn.disabled = true;
    refreshBtn.disabled = true;
    hideError();
    try {
      var res = await fetch("/api/admin/stats", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: key }),
      });
      var data = null;
      try { data = await res.json(); } catch (e) { /* 아래에서 처리 */ }
      if (!res.ok) {
        throw new Error((data && data.error) || "현황을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.");
      }
      currentKey = key;
      setText("stat-rooms", (Number(data.rooms) || 0) + "개");
      setText("stat-members", (Number(data.members) || 0) + "명");
      setText("stat-shared", (Number(data.sharedRecipes) || 0) + "개");
      setText("stat-recipes", (Number(data.recipes) || 0) + "개");
      setText("stat-comments", (Number(data.comments) || 0) + "개");
      setText("stat-active", (Number(data.activeRooms) || 0) + "개");
      var list = document.getElementById("admin-days");
      list.textContent = "";
      (data.newRoomsByDay || []).forEach(function (row) {
        var li = document.createElement("li");
        var day = document.createElement("span");
        day.textContent = dayLabel(row.date);
        var count = document.createElement("span");
        count.textContent = (Number(row.count) || 0) + "개";
        li.appendChild(day);
        li.appendChild(count);
        list.appendChild(li);
      });
      var when = data.generatedAt ? new Date(data.generatedAt) : null;
      document.getElementById("admin-updated").textContent = when && !isNaN(when)
        ? "기준 시각: " + when.toLocaleString("ko-KR")
        : "";
      result.classList.remove("hidden");
      form.classList.add("hidden");
    } catch (e) {
      showError(e.message || "현황을 불러오지 못했어요.");
    } finally {
      submitBtn.disabled = false;
      refreshBtn.disabled = false;
    }
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var key = keyInput.value.trim();
    if (!key) {
      showError("운영자 키를 입력해 주세요.");
      keyInput.focus();
      return;
    }
    loadStats(key);
  });
  refreshBtn.addEventListener("click", function () {
    if (currentKey) loadStats(currentKey);
  });
})();
