/* 우선순위 엔진 (규칙 기반 계산만 함 — AI·네트워크 없음). 어떤 입력에도 예외를 내지 않는다. */
(function (root) {
  "use strict";

  var MAX_TASKS = 100, MAX_TITLE = 60, TOP_N = 3;
  var LABEL_URGENT = "🔥 최우선 즉시 실행";
  var LABEL_IMPORTANT = "⭐ 중요 핵심";
  var LABEL_MUST = "📌 오늘 필수";
  var LABEL_PIN = "📍 내가 고정";

  function cleanTitle(s) {
    if (typeof s !== "string") return "";
    try { s = s.normalize("NFC"); } catch (e) { /* 무시 */ }
    return s.replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
  }
  function lengthOf(s) { return Array.from(s).length; }   // 이모지도 1글자로 센다
  function fold(s) { return s.toLowerCase(); }

  /* 1~5 정수로 바꿀 수 있으면 정수, 아니면 null (불리언·소수·이상한 문자열은 null) */
  function scoreValue(v) {
    var n = null;
    if (typeof v === "boolean") return null;
    if (typeof v === "number") { if (Number.isInteger(v)) n = v; }
    else if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) n = parseInt(v, 10);
    return (n !== null && n >= 1 && n <= 5) ? n : null;
  }

  function labelOf(t) {
    if (t.urgency >= 4 && t.importance >= 4) return LABEL_URGENT;
    if (t.importance >= 4) return LABEL_IMPORTANT;
    if (t.urgency >= 4) return LABEL_MUST;
    return null;                                   // 둘 다 3점 이하: 배지 없이 점수만 표시
  }
  function scoreOf(t) { return t.urgency + t.importance; }

  function secValue(v) {                         // 저장된 누적 시간(초): 0 이상 정수, 이상하면 0
    return (typeof v === "number" && isFinite(v) && v > 0) ? Math.min(Math.floor(v), 100 * 3600) : 0;
  }

  function Board() {
    this.tasks = [];
    this._nextId = 1;
    this._nextSeq = 1;
  }

  Board.prototype.add = function (title, urgency, importance) {
    try {
      var t = cleanTitle(title);
      if (!t) return { ok: false, msg: "할 일 이름을 먼저 적어 주세요." };
      if (lengthOf(t) > MAX_TITLE) return { ok: false, msg: "이름이 너무 길어요. " + MAX_TITLE + "자 이내로 줄여 주세요." };
      var u = scoreValue(urgency), i = scoreValue(importance);
      if (u === null || i === null) return { ok: false, msg: "긴급도와 중요도를 1~5점 중에서 골라 주세요." };
      if (this.tasks.length >= MAX_TASKS) return { ok: false, msg: "후보가 너무 많아요(" + MAX_TASKS + "개까지). 끝난 일을 정리해 주세요." };
      var f = fold(t);
      for (var k = 0; k < this.tasks.length; k++) {
        if (fold(this.tasks[k].title) === f) return { ok: false, msg: "같은 이름의 할 일이 이미 있어요. 뒤에 숫자를 붙여 구분해 주세요 (예: " + t + " 2)" };
      }
      this.tasks.push({ id: this._nextId++, title: t, urgency: u, importance: i, done: false, pinned: false, seq: this._nextSeq++, studySec: 0, createdDay: dayKey(Date.now()) });
      return { ok: true, msg: "" };
    } catch (e) {
      return { ok: false, msg: "추가하는 중 문제가 생겼어요. 다시 시도해 주세요." };
    }
  };

  Board.prototype.get = function (id) {
    for (var k = 0; k < this.tasks.length; k++) if (this.tasks[k].id === id) return this.tasks[k];
    return null;
  };
  Board.prototype.remove = function (id) {
    var t = this.get(id);
    if (!t) return false;
    this.tasks.splice(this.tasks.indexOf(t), 1);
    return true;
  };
  Board.prototype.toggleDone = function (id) {
    var t = this.get(id);
    if (!t) return null;
    t.done = !t.done;
    // 기획서: 핀 항목을 완료하면 핀은 해제되지만, 취소선 상태로 TOP 3 자리에 그대로 남는다
    if (t.done && t.pinned) { t.pinned = false; t.kept = true; }
    else if (!t.done) t.kept = false;
    return t.done;
  };
  /* 핀은 항상 1개만. on=true면 나머지 핀은 해제 */
  Board.prototype.setPin = function (id, on) {
    var t = this.get(id);
    if (!t) return false;
    if (on) this.tasks.forEach(function (x) { x.pinned = false; });
    t.pinned = !!on;
    return true;
  };
  /* 이 할 일에 공부한 시간(초)을 더한다 */
  Board.prototype.addStudy = function (id, sec) {
    var t = this.get(id), n = Math.floor(sec);
    if (!t || !(n > 0)) return false;
    t.studySec = Math.min((t.studySec || 0) + n, 100 * 3600);
    return true;
  };
  Board.prototype.clearFinished = function () {
    var n = this.tasks.length;
    this.tasks = this.tasks.filter(function (t) { return !t.done; });
    return n - this.tasks.length;
  };
  Board.prototype.clearAll = function () { this.tasks = []; };

  /* 핀 항목 맨 앞(그 뒤에 완료된 옛 핀), 나머지는 점수 높은 순 → 긴급도 높은 순 → 먼저 입력한 순 */
  /* 이월 규칙: 끝내지 못한 채 날짜가 넘어간 횟수. 1~2일째는 '며칠 이월'로 조용히 알리기만 하고,
     3일째부터는 매일 내부 점수가 +1씩 올라 자연스럽게 TOP 3 위로 올라온다. */
  function dayDiff(a, b) {
    var pa = a.split("-"), pb = b.split("-");
    var da = new Date(parseInt(pa[0], 10), parseInt(pa[1], 10) - 1, parseInt(pa[2], 10));
    var db = new Date(parseInt(pb[0], 10), parseInt(pb[1], 10) - 1, parseInt(pb[2], 10));
    return Math.round((db - da) / 86400000);
  }
  function bonusOf(carry) { return carry > 2 ? carry - 2 : 0; }
  Board.prototype.carryDays = function (t, now) {
    if (t.done || !t.createdDay) return 0;
    var d = dayDiff(t.createdDay, dayKey(now === undefined ? Date.now() : now));
    return d > 0 ? d : 0;
  };
  Board.prototype.effScore = function (t, now) { return scoreOf(t) + bonusOf(this.carryDays(t, now)); };

  /* 과거 기록에서 다시 불러온 할 일: 오늘 하루 동안 맨 위(핀 다음)로 올리고, 이월·완료 상태를 새로 시작한다 */
  Board.prototype.bringToTop = function (id, now) {
    var t = this.get(id), n = now === undefined ? Date.now() : now;
    if (!t) return false;
    t.done = false; t.kept = false;
    t.createdDay = dayKey(n);
    t.boostAt = n; t.boostDay = dayKey(n);
    return true;
  };

  Board.prototype.ranked = function (now) {
    var self = this, today = dayKey(now === undefined ? Date.now() : now);
    var pinned = this.tasks.filter(function (t) { return t.pinned; }).slice(0, 1);
    var boosted = this.tasks.filter(function (t) { return t.boostDay === today && !t.done && !t.pinned; }).sort(function (a, b) { return b.boostAt - a.boostAt; });
    var kept = this.tasks.filter(function (t) { return t.kept && !t.pinned && boosted.indexOf(t) < 0; }).sort(function (a, b) { return a.seq - b.seq; });
    var head = pinned.concat(boosted, kept);
    var rest = this.tasks.filter(function (t) { return head.indexOf(t) < 0; }).sort(function (a, b) {
      return (self.effScore(b, now) - self.effScore(a, now)) || (b.urgency - a.urgency) || (a.seq - b.seq);
    });
    return head.concat(rest);
  };
  Board.prototype.top3 = function (now) { return this.ranked(now).slice(0, TOP_N); };
  Board.prototype.waiting = function (now) { return this.ranked(now).slice(TOP_N); };

  /* {done, total, pct} — 퍼센트는 소수점 버림(0·33·66·100) */
  Board.prototype.progress = function () {
    var top = this.top3(), total = top.length;
    var done = top.filter(function (t) { return t.done; }).length;
    return { done: done, total: total, pct: total ? Math.floor(done * 100 / total) : 0 };
  };
  Board.prototype.reason = function (t) {
    var base = "긴급도 " + t.urgency + " + 중요도 " + t.importance + " = " + scoreOf(t) + "점";
    if (t.pinned) return "내가 직접 고정했어요 (" + base + ")";
    var order = this.ranked(), rank = order.indexOf(t) + 1;
    var text = rank ? base + "으로 " + rank + "번째예요" : base;
    // 동점이면 긴급도가 높은 쪽이 먼저 → 이유를 알려 준다(당장 급한 일부터 하도록 유도)
    var tied = order.some(function (o) {
      return o !== t && !o.pinned && scoreOf(o) === scoreOf(t) && o.urgency < t.urgency;
    });
    return tied ? text + " (같은 점수라 더 급한 일이 먼저)" : text;
  };
  Board.prototype.notice = function () {
    var n = this.tasks.length;
    if (n === 0) return "할 일을 하나씩 추가해 보세요. 점수가 높은 3개를 골라 드려요.";
    if (n < TOP_N) return "지금 " + n + "개예요. 후보를 더 넣으면 3개를 골라 드려요.";
    return "";
  };

  Board.prototype.toJSON = function () {
    return { tasks: this.tasks.map(function (t) {
      return { id: t.id, title: t.title, urgency: t.urgency, importance: t.importance, done: t.done, pinned: t.pinned, kept: !!t.kept, seq: t.seq, studySec: t.studySec || 0, createdDay: t.createdDay, boostAt: t.boostAt || null, boostDay: t.boostDay || null };
    }) };
  };

  /* 깨진 데이터가 들어와도 예외 없이 빈/정상 보드를 돌려준다 */
  Board.fromJSON = function (d) {
    var b = new Board();
    try {
      var items = (d && typeof d === "object" && !Array.isArray(d)) ? d.tasks : null;
      if (!Array.isArray(items)) return b;
      var used = {}, maxId = 0, pinnedSeen = false;
      items.slice(0, MAX_TASKS).forEach(function (raw) {
        if (!raw || typeof raw !== "object") return;
        var title = cleanTitle(raw.title);
        title = Array.from(title).slice(0, MAX_TITLE).join("");
        var u = scoreValue(raw.urgency), i = scoreValue(raw.importance);
        if (!title || u === null || i === null) return;
        var f = fold(title);
        if (b.tasks.some(function (x) { return fold(x.title) === f; })) return;
        var id = raw.id;
        if (!(Number.isInteger(id) && id > 0) || used[id]) id = maxId + 1;
        used[id] = true;
        if (id > maxId) maxId = id;
        var pin = raw.pinned === true && !pinnedSeen;
        pinnedSeen = pinnedSeen || pin;
        b.tasks.push({ id: id, title: title, urgency: u, importance: i, done: raw.done === true, pinned: pin, kept: raw.kept === true && raw.done === true && !pin, seq: b._nextSeq++, studySec: secValue(raw.studySec),
          boostAt: (typeof raw.boostAt === "number" && isFinite(raw.boostAt) && raw.boostAt > 0) ? Math.floor(raw.boostAt) : null,
          boostDay: (typeof raw.boostDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.boostDay)) ? raw.boostDay : null,
          createdDay: (typeof raw.createdDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.createdDay)) ? raw.createdDay : dayKey(Date.now()) });
      });
      b._nextId = maxId + 1;
    } catch (e) {
      return new Board();
    }
    return b;
  };


  /* ───────── 공부 타이머 ─────────
     시계 값은 '시작한 시각'을 기준으로 계산해서, 화면이 꺼지거나 탭이 느려져도 시간이 어긋나지 않는다.
     일시정지·초기화·시간 종료 때마다 그때까지의 공부 시간을 기록에 넘기고(commit), 같은 시간을 두 번 넘기지 않는다. */
  var MAX_MIN = 600, DAY_MS = 24 * 3600 * 1000;
  function Timer() {
    this.mode = "down";            // "down"=카운트다운, "up"=스톱워치
    this.targetMs = 50 * 60000;
    this.baseMs = 0;               // 멈춰 있는 동안 쌓인 시간
    this.startedAt = null;         // 돌아가는 중이면 시작한 시각(ms)
    this.committedMs = 0;          // 이미 기록으로 넘긴 공부 시간(ms)
    this.sessionId = null;         // 이번 집중(시작~초기화)의 번호. 같은 집중은 기록에서 한 줄로 합쳐짐
    this.taskId = null;            // 연결된 할 일 id
  }
  Timer.prototype.running = function () { return this.startedAt !== null; };
  Timer.prototype.elapsed = function (now) {
    return this.baseMs + (this.startedAt !== null ? Math.max(0, now - this.startedAt) : 0);
  };
  Timer.prototype.start = function (now) {
    if (this.startedAt === null) this.startedAt = now;
    if (this.sessionId === null) this.sessionId = now;
  };
  Timer.prototype.pause = function (now) {
    if (this.startedAt !== null) { this.baseMs = this.elapsed(now); this.startedAt = null; }
  };
  Timer.prototype.reset = function () { this.baseMs = 0; this.startedAt = null; this.committedMs = 0; this.sessionId = null; };
  Timer.prototype.finished = function (now) { return this.mode === "down" && this.elapsed(now) >= this.targetMs; };
  /* 화면에 보여 줄 시간(ms): 카운트다운이면 남은 시간, 스톱워치면 지나간 시간 */
  Timer.prototype.shown = function (now) {
    var e = this.elapsed(now);
    return this.mode === "down" ? Math.max(0, this.targetMs - e) : e;
  };
  /* 공부한 시간(ms): 카운트다운은 목표 시간을 넘겨 세지 않는다 */
  Timer.prototype.studiedMs = function (now) {
    var e = this.elapsed(now);
    return this.mode === "down" ? Math.min(e, this.targetMs) : e;
  };
  Timer.prototype.studiedSeconds = function (now) { return Math.floor(this.studiedMs(now) / 1000); };
  /* 아직 기록으로 넘기지 않은 공부 시간(초) */
  Timer.prototype.pendingSeconds = function (now) {
    return Math.max(0, Math.floor((this.studiedMs(now) - this.committedMs) / 1000));
  };
  /* 기록으로 넘길 초를 돌려주고, 넘긴 만큼을 표시해 둔다 */
  Timer.prototype.commit = function (now) {
    var s = this.pendingSeconds(now);
    this.committedMs += s * 1000;
    return s;
  };
  /* 분 입력값(문자열·숫자)을 1~600분 정수로. 이상하면 null */
  Timer.minutes = function (v) {
    var n = typeof v === "number" ? v : (typeof v === "string" && /^\s*\d+\s*$/.test(v) ? parseInt(v, 10) : NaN);
    return (Number.isInteger(n) && n >= 1 && n <= MAX_MIN) ? n : null;
  };
  /* 목표 시간을 초 단위로(1초~23시간 59분 59초). 시·분·초 휠 선택기에서 쓴다 */
  Timer.prototype.setSeconds = function (n) {
    if (!(typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 86399)) return false;
    this.targetMs = n * 1000;
    return true;
  };
  Timer.prototype.setMinutes = function (v) {
    var m = Timer.minutes(v);
    if (m === null) return false;
    this.targetMs = m * 60000;
    return true;
  };
  Timer.prototype.toJSON = function () {
    return { mode: this.mode, targetMs: this.targetMs, baseMs: this.baseMs, startedAt: this.startedAt,
      committedMs: this.committedMs, taskId: this.taskId, sessionId: this.sessionId };
  };
  Timer.fromJSON = function (d, now) {
    var t = new Timer();
    try {
      if (!d || typeof d !== "object" || Array.isArray(d)) return t;
      if (d.mode === "up" || d.mode === "down") t.mode = d.mode;
      if (typeof d.targetMs === "number" && isFinite(d.targetMs) && d.targetMs >= 1000 && d.targetMs <= DAY_MS - 1000) t.targetMs = Math.floor(d.targetMs);
      if (typeof d.baseMs === "number" && isFinite(d.baseMs) && d.baseMs >= 0 && d.baseMs <= DAY_MS) t.baseMs = Math.floor(d.baseMs);
      // 돌아가던 중 닫았다면 이어서 센다. 시작 시각이 미래이거나 하루 넘게 지났으면 믿지 않고 멈춘 상태로 둔다
      if (typeof d.startedAt === "number" && isFinite(d.startedAt) && d.startedAt <= now && now - d.startedAt <= DAY_MS) t.startedAt = Math.floor(d.startedAt);
      if (typeof d.committedMs === "number" && isFinite(d.committedMs) && d.committedMs >= 0 && d.committedMs <= 2 * DAY_MS) t.committedMs = Math.floor(d.committedMs);
      if (Number.isInteger(d.taskId) && d.taskId > 0) t.taskId = d.taskId;
      if (Number.isInteger(d.sessionId) && d.sessionId > 0 && d.sessionId <= now) t.sessionId = d.sessionId;
    } catch (e) { return new Timer(); }
    return t;
  };

  /* ───────── 집중 기록(세션 로그): 날짜 · 목표 · 몰입 시간 ───────── */
  function two(n) { return (n < 10 ? "0" : "") + n; }
  function dayKey(ms) { var d = new Date(ms); return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()); }
  var MAX_SESSIONS = 5000, DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  function sortSessions(list) {                       // 최신순
    return list.sort(function (a, b) { return (b.end - a.end) || (a.id < b.id ? -1 : 1); });
  }
  var Sessions = {
    MAX: MAX_SESSIONS,
    dayKey: dayKey,
    /* 깨진 값은 버리고 {id, day, end, goal, seconds}만 남긴다 */
    clean: function (raw) {
      var out = [], seen = {};
      if (!Array.isArray(raw)) return out;
      raw.forEach(function (x) {
        if (!x || typeof x !== "object") return;
        var id = (typeof x.id === "string" && x.id && x.id.length <= 120) ? x.id : null;
        var day = (typeof x.day === "string" && DAY_RE.test(x.day)) ? x.day : null;
        var goal = cleanTitle(x.goal);
        var end = (typeof x.end === "number" && isFinite(x.end) && x.end > 0) ? Math.floor(x.end) : null;
        var sec = (typeof x.seconds === "number" && isFinite(x.seconds) && x.seconds >= 1) ? Math.min(Math.floor(x.seconds), 86400) : null;
        if (!id || !day || !goal || lengthOf(goal) > 80 || end === null || sec === null || seen[id]) return;
        seen[id] = true;
        out.push({ id: id, day: day, end: end, goal: goal, seconds: sec });
      });
      return sortSessions(out).slice(0, MAX_SESSIONS);
    },
    /* 같은 집중(id)이면 시간을 이어서 더하고, 새 집중이면 한 줄을 만든다 */
    add: function (list, now, id, goal, seconds) {
      var cur = Sessions.clean(list), s = Math.floor(seconds), g = Array.from(cleanTitle(goal)).slice(0, 80).join("");
      if (!(s > 0) || !g) return cur;
      var sid = String(id).slice(0, 120), hit = null;
      cur.forEach(function (x) { if (x.id === sid) hit = x; });
      if (hit) { hit.seconds = Math.min(hit.seconds + s, 86400); hit.end = now; }
      else cur.push({ id: sid, day: dayKey(now), end: now, goal: g, seconds: Math.min(s, 86400) });
      return sortSessions(cur).slice(0, MAX_SESSIONS);
    },
    /* 최근 7일(오늘 포함)과 그 이전으로 나눈다 */
    split: function (list, now) {
      var d = new Date(now); d.setDate(d.getDate() - 6);
      var cutoff = dayKey(d.getTime()), recent = [], past = [];
      Sessions.clean(list).forEach(function (x) { (x.day >= cutoff ? recent : past).push(x); });
      return { recent: recent, past: past };
    },
    /* 예전 버전의 날짜별 {할 일: 초} 기록을 세션 목록으로 옮긴다 */
    fromTaskTime: function (raw) {
      var out = [];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
      Object.keys(raw).forEach(function (k) {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k), day = raw[k];
        if (!m || !day || typeof day !== "object" || Array.isArray(day)) return;
        var end = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), 12, 0, 0).getTime();
        Object.keys(day).forEach(function (title) {
          var g = cleanTitle(title), v = day[title];
          if (!g || lengthOf(g) > 80 || !(typeof v === "number" && isFinite(v) && v >= 1)) return;
          out.push({ id: "old-" + k + "-" + g, day: k, end: end, goal: g, seconds: Math.min(Math.floor(v), 86400) });
        });
      });
      return Sessions.clean(out);
    }
  };

  var SAMPLE_TASKS = [
    ["내일 마감 과제·보고서 끝내기", 5, 5],
    ["병원·은행 예약 전화하기", 3, 5],
    ["공과금·카드값 납부하기", 4, 3],
    ["빨래·방 정리하기", 2, 2],
    ["장보고 저녁 준비하기", 3, 2]
  ];
  function fillSamples(board) {
    var n = 0;
    SAMPLE_TASKS.forEach(function (s) { if (board.add(s[0], s[1], s[2]).ok) n++; });
    return n;
  }

  var api = {
    Board: Board, Timer: Timer, Sessions: Sessions, dayKey: dayKey, fillSamples: fillSamples, labelOf: labelOf, scoreOf: scoreOf, cleanTitle: cleanTitle,
    LABEL_URGENT: LABEL_URGENT, LABEL_IMPORTANT: LABEL_IMPORTANT, LABEL_MUST: LABEL_MUST, LABEL_PIN: LABEL_PIN,
    MAX_TASKS: MAX_TASKS, MAX_TITLE: MAX_TITLE, TOP_N: TOP_N
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof window !== "undefined" ? window : this);
