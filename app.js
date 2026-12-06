/* 화면 동작. 서버와 통신하지 않고, 데이터는 이 기기의 브라우저(localStorage)에만 저장한다. */
(function () {
  "use strict";
  var E = window.Engine;
  var KEY = "priority-picker-v1";
  var RING = 2 * Math.PI * 90;                      // 원형 게이지 둘레(반지름 90)
  var FOCUS_MS = 15000;                              // 이 시간 동안 조작이 없으면 자동 집중 모드
  var NO_TASK = "할 일 선택 안 함";
  var NO_TASK_OLD = "(할 일 선택 안 함)";                 // 예전 버전이 남긴 같은 뜻의 이름(괄호 포함)
  var DOW = ["일", "월", "화", "수", "목", "금", "토"];

  var board = new E.Board();
  var timer = new E.Timer();
  var sessions = [];                                 // 집중 기록: {id, day, end, goal, seconds}
  var snaps = {};                                    // 기록 줄마다 그때의 TOP 3: {세션id: [{t:제목, u:긴급도, i:중요도}, ...]}
  var SNAP_KEY = "priority-picker-v1-snaps";
  var storageOk = true, lastRemoved = null, tickId = null, wakeLock = null, pulseTimer = null;
  var lastActive = Date.now(), swallowUntil = 0, pastShown = 150;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;     // textContent만 사용 → 입력 내용이 코드로 실행되지 않음
    return n;
  }
  function loadJSON(k) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 저장이 안 돼도 앱은 동작 */ } }

  /* ───────── 저장 / 불러오기 ───────── */
  /* 예전 버전의 가짜 예시 할 일이 이 기기에 남아 있으면 한 번만 걷어낸다(사용자가 직접 쓴 할 일은 그대로) */
  var LEGACY = ["수학 과제 제출하기", "팀 회의 자료 만들기", "영어 단어 30개 외우기", "친구에게 답장하기", "방 청소하기",
    "내일 마감 과제·보고서 끝내기", "병원·은행 예약 전화하기", "공과금·카드값 납부하기", "장보고 저녁 준비하기", "빨래·방 정리하기"];
  function dropLegacy(b) {
    b.tasks = b.tasks.filter(function (t) { return LEGACY.indexOf(t.title) < 0; });
    return b;
  }
  function load() {
    var keys = [KEY, KEY + "-bak"], needClean = true;
    try { needClean = !localStorage.getItem(KEY + "-clean"); } catch (e) { /* 무시 */ }
    var result = null;
    for (var i = 0; i < keys.length && !result; i++) {
      try {
        var s = localStorage.getItem(keys[i]);
        if (s) {
          result = E.Board.fromJSON(JSON.parse(s));
          if (needClean) dropLegacy(result);
        }
      } catch (e) { /* 다음(백업)으로 */ }
    }
    // 처음 방문한 사람(저장된 데이터 없음)도 표시를 남겨야, 나중에 직접 쓴 할 일이 '옛 예시'로 오해받아 지워지지 않는다
    if (needClean) { try { localStorage.setItem(KEY + "-clean", "1"); } catch (e) { /* 무시 */ } }
    return result || new E.Board();
  }
  function save() {
    try {
      var cur = localStorage.getItem(KEY);
      if (cur) localStorage.setItem(KEY + "-bak", cur);
      localStorage.setItem(KEY, JSON.stringify(board.toJSON()));
      storageOk = true;
    } catch (e) {
      if (storageOk) say("이 브라우저에서는 저장이 안 될 수 있어요. 페이지를 닫으면 목록이 사라질 수 있어요.", "warn");
      storageOk = false;
    }
  }

  /* ───────── 안내 메시지(아래에 떠 있는 토스트) ───────── */
  var sayTimer = null;
  function say(text, kind, undoFn) {
    var m = $("msg");
    clearTimeout(sayTimer);
    m.className = "msg" + (kind ? " " + kind : "");
    m.textContent = text || "";
    if (text) sayTimer = setTimeout(function () { m.textContent = ""; }, undoFn ? 8000 : 4000);
    if (undoFn) {
      var b = el("button", "", "되돌리기");
      b.type = "button";
      b.addEventListener("click", undoFn);
      m.appendChild(b);
    }
  }
  function guarded(fn) {
    return function (ev) {
      try { return fn(ev); }
      catch (e) { say("작은 문제가 생겼지만 괜찮아요. 한 번 더 눌러 주세요.", "warn"); }
    };
  }

  /* ───────── 시간 표시 ───────── */
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function fmtClock(sec) {                          // 3725초 → 1:02:05, 305초 → 05:05
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ":" + pad2(m) : pad2(m)) + ":" + pad2(s);
  }
  function fmtDur(sec) {                            // 사람이 읽는 길이: 45초 / 12분 / 1시간 20분
    sec = Math.floor(sec);
    if (sec < 60) return sec + "초";
    var m = Math.floor(sec / 60);
    if (m < 60) return m + "분";
    return Math.floor(m / 60) + "시간" + (m % 60 ? " " + (m % 60) + "분" : "");
  }
  function fmtDur0(sec) { return sec > 0 ? fmtDur(sec) : "0분"; }
  function fmtTarget(sec) {                          // 목표 시간 표시: 50분 / 1시간 25분 30초
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60, p = [];
    if (h) p.push(h + "시간");
    if (m) p.push(m + "분");
    if (x) p.push(x + "초");
    return p.join(" ") || "0초";
  }

  /* ───────── 할 일 목록 그리기 ───────── */
  function card(t) {
    var linked = timer.taskId === t.id, carry = board.carryDays(t);
    var c = el("article", "task" + (t.done ? " done" : "") + (linked ? " linked" : ""));
    var chk = el("label", "check");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = t.done;
    input.setAttribute("data-act", "toggle");
    input.setAttribute("data-id", String(t.id));
    input.setAttribute("aria-label", "완료 체크: " + t.title);
    chk.appendChild(input);
    chk.appendChild(el("span", "box"));
    c.appendChild(chk);

    var main = el("button", "task-main");              // 누르면 위쪽 타이머의 목표로 연결
    main.type = "button";
    main.setAttribute("data-act", "link");
    main.setAttribute("data-id", String(t.id));
    main.setAttribute("aria-pressed", linked ? "true" : "false");
    main.setAttribute("aria-label", "공부 타이머에 연결" + (linked ? "됨" : "하기") + ": " + t.title + ", 누적 " + fmtDur0(t.studySec || 0) + (carry ? ", " + carry + "일 이월" : ""));
    main.appendChild(el("span", "title", t.title));
    var sub = el("span", "sub");
    sub.appendChild(el("span", "t", "⏱ " + fmtDur0(t.studySec || 0)));
    if (carry) sub.appendChild(el("span", "carry" + (carry > 2 ? " hot" : ""), carry + "일 이월"));   // 1·2일째는 조용히 알리기만, 3일째부터는 점수가 올라 위로 올라옴
    main.appendChild(sub);
    c.appendChild(main);

    var x = el("button", "x", "✕");                    // 언제든 지울 수 있음(되돌리기 가능)
    x.type = "button";
    x.setAttribute("data-act", "del");
    x.setAttribute("data-id", String(t.id));
    x.setAttribute("aria-label", "삭제: " + t.title);
    c.appendChild(x);
    return c;
  }
  function render() {
    var top = board.top3(), wait = board.waiting();
    var topList = $("topList");
    topList.textContent = "";
    top.forEach(function (t) { topList.appendChild(card(t)); });
    for (var s = top.length; s < E.TOP_N; s++) topList.appendChild(el("div", "slot", "—"));   // 비어 있는 자리도 3칸 틀로 보여 줌(점수가 높은 순서로 자동으로 채워짐)
    var nd = board.tasks.filter(function (t) { return t.done; }).length;
    $("btnFinished").hidden = !nd;
    $("btnFinished").textContent = "완료한 일 정리 (" + nd + ")";

    var waitList = $("waitList");
    waitList.textContent = "";
    wait.forEach(function (t) { waitList.appendChild(card(t)); });
    $("waitSec").hidden = !wait.length;
    $("waitCount").textContent = wait.length ? wait.length + "개" : "";
    drawCur();
  }
  function drawCur() {
    var t = timer.taskId ? board.get(timer.taskId) : null;
    if (timer.taskId && !t) { timer.taskId = null; saveTimer(); }
    var c = $("curTitle");
    c.textContent = t ? t.title : (board.tasks.length ? "아래 할 일을 눌러 타이머에 연결하세요" : "아래에서 할 일을 추가해 보세요");
    c.className = "cur-title" + (t ? "" : " empty");
  }

  /* ───────── 공부 타이머(소리·진동·알림 없이 조용히) ───────── */
  function saveTimer() { saveJSON(KEY + "-timer", timer.toJSON()); }
  function setWake(on) {                            // 탁상시계처럼 쓸 때 화면이 꺼지지 않게(지원하는 브라우저만)
    try {
      if (!("wakeLock" in navigator)) return;
      if (on && !wakeLock) {
        navigator.wakeLock.request("screen").then(function (l) {
          wakeLock = l;
          l.addEventListener("release", function () { wakeLock = null; });
        }).catch(function () { /* 허용되지 않아도 타이머는 동작 */ });
      } else if (!on && wakeLock) { wakeLock.release(); wakeLock = null; }
    } catch (e) { /* 무시 */ }
  }
  function isEnded() { return !timer.running() && timer.baseMs > 0 && timer.finished(Date.now()); }
  function showClock() {
    var ms = timer.shown(Date.now()), ended = isEnded();
    var txt = fmtClock(Math.ceil(ms / 1000)), c = $("clock");
    c.textContent = txt;
    c.className = "clock" + (txt.length > 5 ? " long" : "");
    var frac = ended ? 1 : ms / timer.targetMs;                  // 끝난 상태에서는 링을 가득 채워 차분하게 가라앉은 모습으로
    $("ringFg").style.strokeDashoffset = String(RING * (1 - Math.max(0, Math.min(1, frac))));
    $("ringWrap").classList.toggle("ended", ended);
    $("timeSetVal").textContent = fmtTarget(Math.round(timer.targetMs / 1000));
  }

  /* ───────── 시간·분·초 휠 선택기(위아래로 끝없이 이어지는 순환 휠) ───────── */
  var WHEEL_H = 56, WHEELS = { wH: 24, wM: 60, wS: 60 }, wheelQuiet = false, wheelTimer = null;
  function buildWheels() {                           // 같은 숫자열을 3번 이어 붙이고, 항상 가운데 묶음에서 고르게 함
    Object.keys(WHEELS).forEach(function (id) {
      var col = $(id), n = WHEELS[id];
      col.textContent = "";
      for (var i = 0; i < n * 3; i++) col.appendChild(el("div", "wi", pad2(i % n)));
    });
  }
  function wheelIdx(id) { return Math.round($(id).scrollTop / WHEEL_H); }
  function wheelVal(id) { return ((wheelIdx(id) % WHEELS[id]) + WHEELS[id]) % WHEELS[id]; }
  function markWheel(id) {                           // 가운데 줄에 걸린 숫자만 밝게
    var col = $(id), idx = wheelIdx(id), items = col.children, prev = col._sel;
    if (prev !== undefined && items[prev]) items[prev].className = "wi";
    if (items[idx]) items[idx].className = "wi sel";
    col._sel = idx;
    col.setAttribute("aria-valuenow", String(wheelVal(id)));
  }
  function setWheel(id, v) { $(id).scrollTop = (WHEELS[id] + v) * WHEEL_H; markWheel(id); }
  function recenter(id) {                            // 가장자리 묶음까지 오면 가운데 묶음으로 몰래 옮겨 끝없이 돌게 함
    var n = WHEELS[id], idx = wheelIdx(id);
    if (idx < n) $(id).scrollTop += n * WHEEL_H;
    else if (idx >= 2 * n) $(id).scrollTop -= n * WHEEL_H;
    markWheel(id);
  }
  function wheelSeconds() { return wheelVal("wH") * 3600 + wheelVal("wM") * 60 + wheelVal("wS"); }
  function syncWheels() {                            // 저장된 목표 시간에 맞춰 휠을 돌려 둠
    var total = Math.round(timer.targetMs / 1000);
    if (wheelSeconds() === total && $("wM").children.length && wheelIdx("wM") >= WHEELS.wM && wheelIdx("wM") < 2 * WHEELS.wM) return;
    wheelQuiet = true;
    setWheel("wH", Math.floor(total / 3600)); setWheel("wM", Math.floor(total % 3600 / 60)); setWheel("wS", total % 60);
    setTimeout(function () { wheelQuiet = false; }, 250);
  }
  function commitWheels() {                          // 휠에서 고른 시간을 타이머 목표로
    if (timer.running() || timer.baseMs > 0) return true;
    if (!timer.setSeconds(wheelSeconds())) return false;
    saveTimer(); showClock();
    return true;
  }
  var onWheelScroll = function (ev) {
    var id = ev.currentTarget.id;
    markWheel(id);
    if (wheelQuiet) return;
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(function () {            // 손을 떼고 잠시 멈추면 값을 확정
      wheelQuiet = true; Object.keys(WHEELS).forEach(recenter);
      setTimeout(function () { wheelQuiet = false; }, 80);
      commitWheels();
    }, 160);
  };
  var onWheelKey = function (ev) {                   // 키보드: ↑↓로 1씩, PageUp/Down으로 10씩(끝에서 처음으로 이어짐)
    var step = ev.key === "ArrowUp" ? -1 : ev.key === "ArrowDown" ? 1 : ev.key === "PageUp" ? -10 : ev.key === "PageDown" ? 10 : 0;
    if (!step) return;
    ev.preventDefault();
    var id = ev.currentTarget.id, n = WHEELS[id];
    setWheel(id, (((wheelVal(id) + step) % n) + n) % n);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(commitWheels, 160);
  };
  var onQuickSec = guarded(function (ev) {
    var n = ev.target.closest ? ev.target.closest("[data-sec]") : null;
    if (!n || n.disabled) return;
    if (timer.running() || timer.baseMs > 0) return;
    if (timer.setSeconds(parseInt(n.getAttribute("data-sec"), 10))) { saveTimer(); syncWheels(); showClock(); }
  });

  /* 시간 설정 팝업: 시간 설정 버튼(또는 가운데 시간)을 누르면 열리고, 휠로 고른 뒤 '확인' */
  function openSheet() {
    if (timer.running() || timer.baseMs > 0) return;
    $("sheetErr").textContent = "";
    $("timeSheet").hidden = false;
    syncWheels();
    try { $("sheetCard").focus({ preventScroll: true }); } catch (e) { /* 무시 */ }
  }
  function closeSheet() {
    if (!commitWheels()) { $("sheetErr").textContent = "1초 이상으로 정해 주세요."; return; }
    $("timeSheet").hidden = true;
    try { $("clock").focus({ preventScroll: true }); } catch (e) { /* 무시 */ }
  }
  var onClockClick = guarded(function () { openSheet(); });
  var onSheetKey = function (ev) { if (ev.key === "Escape" && !$("timeSheet").hidden) closeSheet(); };

  function noteText(fresh) {
    var now = Date.now();
    if (fresh) return "";
    if (isEnded()) return fmtTarget(Math.round(timer.targetMs / 1000)) + " 집중을 마쳤어요.";
    return "목표 " + fmtTarget(Math.round(timer.targetMs / 1000)) + " 중 " + fmtDur(timer.studiedSeconds(now)) + " 집중했어요.";
  }
  function drawTimer() {
    var running = timer.running(), fresh = !running && timer.baseMs === 0, ended = isEnded();
    $("timeSet").disabled = !fresh;                                      // 시작 전에만 목표 시간을 바꿀 수 있음(초기화하면 다시 바꿀 수 있음)
    $("clock").disabled = !fresh;
    $("tStart").textContent = running ? "⏸ 일시정지" : ended ? "▶ 다시 시작" : (timer.baseMs > 0 ? "▶ 이어서" : "▶ 시작");
    $("tReset").disabled = fresh;
    $("timerNote").textContent = noteText(fresh);
    if (!running) document.body.classList.remove("focus");
    showClock();
  }
  /* 아직 기록하지 않은 집중 시간을 기록(세션 로그)에 쌓는다. 같은 집중은 한 줄로 합쳐지고, 연결된 할 일의 누적 시간에도 더해진다 */
function recordPending(now) {
  var sec = timer.commit(now);
  if (sec < 1) return 0;
  var t = timer.taskId ? board.get(timer.taskId) : null;
  var memoEl = $("memo");
  var memo = memoEl ? E.cleanTitle(memoEl.value) : "";
  var goal = t ? t.title : (memo || NO_TASK);
  var sid = String(timer.sessionId || now);
  if (!t && memo && !snaps[sid]) {                 // 할 일 연결 없이 메모로 기록할 때, 그 순간의 TOP 3를 함께 저장
    var top = board.top3(now);
    if (top.length) snaps[sid] = top.map(function (x) { return { t: x.title, u: x.urgency, i: x.importance }; });
  }
  sessions = E.Sessions.add(sessions, now, sid, goal, sec);
  var keep = {};
  sessions.forEach(function (x) { keep[x.id] = 1; });
  Object.keys(snaps).forEach(function (k) { if (!keep[k]) delete snaps[k]; });   // 지워진 기록의 저장분 정리
  saveJSON(SNAP_KEY, snaps);
  saveJSON(KEY + "-sessions", sessions);
  if (t) { board.addStudy(t.id, sec); save(); }
  return sec;
}
  /*function recordPending(now) {
  var sec = timer.commit(now);
  if (sec < 1) return 0;
  var t = timer.taskId ? board.get(timer.taskId) : null;
  var memoEl = $("memo");
  var memo = memoEl ? E.cleanTitle(memoEl.value) : "";
  var goal = t ? t.title : (memo || NO_TASK);
  sessions = E.Sessions.add(sessions, now, String(timer.sessionId || now), goal, sec);
  saveJSON(KEY + "-sessions", sessions);
  if (t) { board.addStudy(t.id, sec); save(); }
  return sec;
}*/
/* 아직 기록하지 않은 집중 시간을 기록(세션 로그)에 쌓는다. 같은 집중은 한 줄로 합쳐지고, 연결된 할 일의 누적 시간에도 더해진다 
  function recordPending(now) {
    var sec = timer.commit(now);
    if (sec < 1) return 0;
    var t = timer.taskId ? board.get(timer.taskId) : null;
    sessions = E.Sessions.add(sessions, now, String(timer.sessionId || now), t ? t.title : NO_TASK, sec);
    saveJSON(KEY + "-sessions", sessions);
    if (t) { board.addStudy(t.id, sec); save(); }
    return sec;
  }
*/
  
  function refreshLogs() {
    if (!$("viewRecent").hidden) renderRecent();
    if (!$("viewPast").hidden) renderPast();
  }

  var onStart = guarded(function () {
    var now = Date.now();
    if (soundOn) getCtx();////////// 추가
    stopSound(); ///////////////////////////////////////추가
    if (timer.running()) {                           // 일시정지: 지금까지의 집중 시간을 기록
      timer.pause(now);
      var sec = recordPending(now);
      saveTimer(); ensureTick(); drawTimer(); render(); refreshLogs();
      say(sec ? "⏸ " + fmtDur(sec) + " 집중한 것을 기록했어요." : "일시정지했어요.", sec ? "ok" : "");
      return;
    }
    if (timer.finished(now)) timer.reset();           // 끝난 뒤 '다시 시작'이면 새 집중으로
    var fresh = timer.baseMs === 0;
    if (fresh && !timer.taskId && board.tasks.length) say("할 일을 연결하지 않아서 '" + NO_TASK + "'으로 기록돼요.", "");
    timer.start(now);
    clearPulse();
    saveTimer(); ensureTick(); drawTimer();
  });
  var onReset = guarded(function () {
    var now = Date.now();
    stopSound(); //////////////////추가
    if (timer.running()) timer.pause(now);
    var sec = recordPending(now);
    timer.reset();
    clearPulse();
    saveTimer(); ensureTick(); drawTimer(); render(); refreshLogs();
    say(sec ? "✅ " + fmtDur(sec) + " 집중한 것을 기록하고 초기화했어요." : "초기화했어요.", sec ? "ok" : "");
  });
  function clearPulse() { clearTimeout(pulseTimer); $("ringWrap").classList.remove("pulse"); }
  /* 00:00이 되면: 소리·진동·알림 없이, 링이 3초 동안 두 번 부드럽게 밝아졌다 가라앉고, 집중한 시간이 자동으로 기록된다 */
  /* ───── 소리: 4가지 종류 · 켜고 끄기 · 볼륨 (소리 파일 없이 브라우저가 직접 만듦) ───── */
var SOUND_KEY = "priority-picker-v1-sound";
var SOUNDS = [
  { id: "rooster", name: " 뻐꾸기 소리 " },
  { id: "school",  name: " 학교 종소리 " },
  { id: "alarm",   name: " 자명종 " },
  { id: "desk",    name: " 탁상시계 알람 " }
];
var soundOn = false, soundId = "school", soundVol = 0.6, audioCtx = null;
var soundOut = null;
function stopSound() {
  try { if (soundOut) { soundOut.gain.value = 0; soundOut.disconnect(); soundOut = null; } } catch (e) { soundOut = null; }
}
function loadSound() {
  try {
    var s = JSON.parse(localStorage.getItem(SOUND_KEY) || "null");
    if (s && typeof s === "object") {
      soundOn = s.on === true;
      if (SOUNDS.some(function (x) { return x.id === s.id; })) soundId = s.id;
      if (typeof s.vol === "number" && s.vol >= 0 && s.vol <= 1) soundVol = s.vol;
    }
  } catch (e) { /* 무시 */ }
}
function saveSound() {
  try { localStorage.setItem(SOUND_KEY, JSON.stringify({ on: soundOn, id: soundId, vol: soundVol })); } catch (e) { /* 무시 */ }
}
function getCtx() {                                // 소리를 낼 수 있는 상태로 준비
  try {
    if (!audioCtx) { var AC = window.AudioContext || window.webkitAudioContext; if (AC) audioCtx = new AC(); }
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  } catch (e) { audioCtx = null; }
  return audioCtx;
}
/* 소리 한 토막: 부드럽게 시작하고 끝남. f2가 있으면 음높이가 f1에서 f2로 미끄러짐 */
function blip(c, out, type, f1, f2, at, dur, peak) {
  var o = c.createOscillator(), g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f1, at);
  if (f2 && f2 !== f1) o.frequency.exponentialRampToValueAtTime(f2, at + dur);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(peak, at + Math.min(0.02, dur / 4));
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.connect(g); g.connect(out);
  o.start(at); o.stop(at + dur + 0.05);
}
function sndRooster(c, out, t) {

  function cuckoo(start, duration, volume, lowFreq, highFreq) {
    var osc1 = c.createOscillator();
    var osc2 = c.createOscillator();
    var gain = c.createGain();
    var filter = c.createBiquadFilter();

    osc1.type = "sine";
    osc2.type = "triangle";

    filter.type = "bandpass";
    filter.frequency.value = 750;
    filter.Q.value = 1.2;

    // 첫 번째 음: 낮은 소리에서 높은 소리로
    osc1.frequency.setValueAtTime(lowFreq, start);
    osc1.frequency.linearRampToValueAtTime(highFreq, start + duration * 0.4);
    osc1.frequency.linearRampToValueAtTime(lowFreq * 0.85, start + duration);

    // 두 번째 배음
    osc2.frequency.setValueAtTime(lowFreq * 2, start);
    osc2.frequency.linearRampToValueAtTime(highFreq * 2, start + duration * 0.4);
    osc2.frequency.linearRampToValueAtTime(lowFreq * 1.7, start + duration);

    gain.gain.setValueAtTime(0.001, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.04);
    gain.gain.setValueAtTime(volume, start + duration * 0.65);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(out);

    osc1.start(start);
    osc2.start(start);
    osc1.stop(start + duration + 0.02);
    osc2.stop(start + duration + 0.02);
  }

  // 뻐꾸기 울음소리 4세트
  // 첫 번째 울음
   cuckoo(t, 0.22, 0.35, 650, 675);
   cuckoo(t + 0.26, 0.28, 0.35, 560, 535);

// 두 번째 울음
   cuckoo(t + 0.85, 0.22, 0.35, 650, 675);
   cuckoo(t + 1.11, 0.28, 0.35, 560, 535);

// 세 번째 울음
   cuckoo(t + 1.70, 0.22, 0.35, 650, 675);
   cuckoo(t + 1.96, 0.28, 0.35, 560, 535);

// 네 번째 울음
   cuckoo(t + 2.55, 0.22, 0.35, 650, 675);
   cuckoo(t + 2.81, 0.28, 0.35, 560, 535);

  
/*// 첫 번째 울음
    cuckoo(t,        0.25, 0.35, 680, 750);
    cuckoo(t + 0.28, 0.25, 0.35, 550, 510);

// 두 번째 울음
    cuckoo(t + 0.85, 0.25, 0.35, 680, 750);
    cuckoo(t + 1.13, 0.25, 0.35, 550, 510);

// 세 번째 울음
    cuckoo(t + 1.70, 0.25, 0.35, 680, 750);
    cuckoo(t + 1.98, 0.25, 0.35, 550, 510);

// 네 번째 울음
    cuckoo(t + 2.55, 0.25, 0.35, 680, 750);
    cuckoo(t + 2.83, 0.25, 0.35, 550, 510);*/
  // 첫 번째 음절 ("뻐-"): 높고 짧게 (약 680Hz -> 650Hz로 살짝 떨어짐)
  /*cuckoo(t, 0.25, 0.35, 680, 650);

// 두 번째 음절 ("꾹"): 첫 음보다 단3도 낮고 약간 길게 (약 550Hz -> 510Hz)
  cuckoo(t + 0.35, 0.35, 0.35, 550, 510);*/

  /*// 첫 번째 울음
  cuckoo(t, 0.38, 0.35, 520, 720);

  // 두 번째 울음
  cuckoo(t + 0.52, 0.55, 0.35, 300, 600);*/
}



/*function sndRooster(c, out, t) {                   // 꼬-끼-오~
  var lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2400; lp.connect(out);
  blip(c, lp, "sawtooth", 500, 700, t, 0.18, 0.5);
  blip(c, lp, "sawtooth", 800, 1000, t + 0.24, 0.22, 0.5);
  blip(c, lp, "sawtooth", 1000, 600, t + 0.5, 0.6, 0.5);
}*/
function sndSchool(c, out, t) {                    // 딩-동-댕-동
  [784, 659, 880, 784].forEach(function (f, i) {
    blip(c, out, "sine", f, 0, t + i * 0.55, 1.0, 0.5);
    blip(c, out, "sine", f * 2, 0, t + i * 0.55, 0.6, 0.12);
  });
}
function sndAlarm(c, out, t) {                     // 따르르릉 × 3
  for (var b = 0; b < 3; b++)
    for (var i = 0; i < 14; i++)
      blip(c, out, "square", i % 2 ? 1900 : 1700, 0, t + b * 1.0 + i * 0.07, 0.05, 0.18);
}
function sndDesk(c, out, t) {                      // 삐-삐-삐-삐 × 2
  for (var g = 0; g < 2; g++)
    for (var i = 0; i < 4; i++)
      blip(c, out, "square", 2400, 0, t + g * 1.2 + i * 0.2, 0.1, 0.18);
}
function playSound(id, force) {                    // force=true면 켜기/끄기와 관계없이 들려 줌(미리 듣기)
  if (!force && !soundOn) return;
  var c = getCtx(); if (!c) return;
  stopSound();
  var out = c.createGain();
  soundOut = out;
  out.gain.value = soundVol * soundVol;            // 슬라이더가 자연스럽게 느껴지도록 제곱
  out.connect(c.destination);
  var t = c.currentTime + 0.05;
  ({ rooster: sndRooster, school: sndSchool, alarm: sndAlarm, desk: sndDesk }[id] || sndSchool)(c, out, t);
}
function playDone() { playSound(soundId, false); } /* 시간이 끝났을 때 */

/* 소리 버튼과 패널을 타이머 링 옆에 만든다 */
function initSoundUI() {
  loadSound();
  var ring = $("ringWrap");
  if (!ring || !ring.parentNode) return;
  var host = ring.parentNode;
  var st = document.createElement("style");
  st.textContent =
    ".snd-btn{position:absolute;top:8px;left:6px;z-index:5;width:44px;height:44px;border-radius:14px;border:1px solid #2a2d33;background:#121418;color:#cfd8d6;font-size:20px;cursor:pointer}" +
    ".snd-btn.on{border-color:#6f9b95}" +
    ".snd-panel{position:absolute;top:58px;left:6px;z-index:6;width:min(270px,calc(100% - 12px));padding:12px;border-radius:14px;border:1px solid #2a2d33;background:#121418;box-shadow:0 8px 24px rgba(0,0,0,.6);color:#e6ecea;font-size:15px}" +
    ".snd-panel[hidden]{display:none}" +
    ".snd-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:700}" +
    ".snd-toggle{border:1px solid #2a2d33;background:#0b0c0e;color:#cfd8d6;border-radius:999px;padding:4px 12px;cursor:pointer}" +
    ".snd-toggle[aria-pressed=true]{border-color:#6f9b95;color:#9ccbc4}" +
    ".snd-row{display:flex;align-items:center;gap:6px;padding:2px;border-radius:10px}" +
    ".snd-row.sel{background:#1d2a28}" +
    ".snd-pick{flex:1;text-align:left;background:none;border:none;color:inherit;font-size:15px;padding:8px 6px;cursor:pointer}" +
    ".snd-play{border:1px solid #2a2d33;background:#0b0c0e;color:#cfd8d6;border-radius:8px;padding:4px 10px;cursor:pointer}" +
    ".snd-vol{display:flex;align-items:center;gap:8px;margin-top:10px}" +
    ".snd-vol input{flex:1}";
  document.head.appendChild(st);
  try { if (getComputedStyle(host).position === "static") host.style.position = "relative"; } catch (e) { /* 무시 */ }

  var btn = el("button", "snd-btn"); btn.type = "button"; btn.setAttribute("aria-expanded", "false");
  var panel = el("div", "snd-panel"); panel.hidden = true;
  var top = el("div", "snd-top"); top.appendChild(el("span", "", "🔊 소리"));
  var tg = el("button", "snd-toggle"); tg.type = "button"; top.appendChild(tg);
  var rows = el("div", "snd-rows");
  SOUNDS.forEach(function (s) {
    var r = el("div", "snd-row"); r.setAttribute("data-id", s.id);
    var pick = el("button", "snd-pick", s.name); pick.type = "button";
    pick.addEventListener("click", function () { soundId = s.id; saveSound(); draw(); playSound(s.id, true); });
    var pl = el("button", "snd-play", "▶"); pl.type = "button"; pl.setAttribute("aria-label", s.name + " 들어보기");
    pl.addEventListener("click", function () { playSound(s.id, true); });
    r.appendChild(pick); r.appendChild(pl); rows.appendChild(r);
  });
  var vr = el("div", "snd-vol"); vr.appendChild(el("span", "", "🔈"));
  var vol = document.createElement("input");
  vol.type = "range"; vol.min = "0"; vol.max = "100"; vol.step = "1"; vol.setAttribute("aria-label", "소리 크기");
  var vv = el("span", "snd-vv"); vr.appendChild(vol); vr.appendChild(vv);
  panel.appendChild(top); panel.appendChild(rows); panel.appendChild(vr);

  function draw() {
    btn.className = "snd-btn" + (soundOn ? " on" : "");
    /*btn.textContent = soundOn ? " 🔔 " : " 🔕 ";*/
    btn.innerHTML = soundOn
  ? '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>'
  : '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="m16 9 5 6"/><path d="m21 9-5 6"/></svg>';
    btn.setAttribute("aria-label", "소리 설정 (현재 " + (soundOn ? "켜짐" : "꺼짐") + ")");
    tg.textContent = soundOn ? "켜짐" : "꺼짐";
    tg.setAttribute("aria-pressed", soundOn ? "true" : "false");
    Array.prototype.forEach.call(rows.children, function (r) {
      var on = r.getAttribute("data-id") === soundId;
      r.className = "snd-row" + (on ? " sel" : "");
      r.firstChild.setAttribute("aria-pressed", on ? "true" : "false");
    });
    vol.value = String(Math.round(soundVol * 100));
    vv.textContent = Math.round(soundVol * 100) + "%";
  }
  function setOpen(o) { panel.hidden = !o; btn.setAttribute("aria-expanded", o ? "true" : "false"); if (o) getCtx(); }

  btn.addEventListener("click", function (ev) { ev.stopPropagation(); setOpen(panel.hidden); });
  tg.addEventListener("click", function () { soundOn = !soundOn; saveSound(); draw(); if (soundOn) getCtx(); });
  vol.addEventListener("input", function () { soundVol = parseInt(vol.value, 10) / 100; saveSound(); vv.textContent = vol.value + "%"; });
  vol.addEventListener("change", function () { playSound(soundId, true); });
  document.addEventListener("click", function (ev) { if (!panel.hidden && !panel.contains(ev.target) && ev.target !== btn) setOpen(false); });
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && !panel.hidden) setOpen(false); });

  host.appendChild(btn); host.appendChild(panel);
  draw();
} ////////////////////////////////////// 추가
  function completeCountdown(pulse) {
    var now = Date.now();
    timer.pause(now);
    var sec = recordPending(now);
    saveTimer(); drawTimer(); render(); refreshLogs();
    if (pulse) {
      playDone(); //    //////////////소리 끄거나 키는것을 추가
      var w = $("ringWrap");
      var w = $("ringWrap");
      w.classList.remove("pulse"); void w.offsetWidth;            // 같은 애니메이션을 다시 시작할 수 있게
      w.classList.add("pulse");
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(function () { w.classList.remove("pulse"); }, 3000);
    }
    say("✅ " + fmtDur(sec) + " 집중을 기록했어요.", "ok");
  }
  function tick() {
    try {
      if (!timer.running()) return;
      if (timer.finished(Date.now())) {
        completeCountdown(true);
        ensureTick();
        return;
      }
      showClock();
      $("timerNote").textContent = noteText(false);
      var t = timer.taskId ? board.get(timer.taskId) : null;       // 연결된 카드의 누적 시간을 실시간으로
      var span = document.querySelector(".task.linked .sub .t");
      if (t && span) span.textContent = "⏱ " + fmtDur0((t.studySec || 0) + timer.pendingSeconds(Date.now()));
      checkFocus();
    } catch (e) { /* 다음 틱에 다시 */ }
  }
  function ensureTick() {
    var running = timer.running();
    if (running && !tickId) tickId = setInterval(tick, 1000);
    if (!running && tickId) { clearInterval(tickId); tickId = null; }
    setWake(running);
  }

  /* 할 일 카드를 누르면 타이머의 목표로 연결(다시 누르면 해제). 진행 중에는 바꾸지 않아 기록이 섞이지 않게 함 */
  function link(id) {
    var t = board.get(id); if (!t) return;
    if (timer.running() || timer.baseMs > 0) {
      if (timer.taskId !== id) say("진행 중인 타이머를 먼저 초기화한 뒤 다른 할 일을 연결해 주세요.", "warn");
      return;
    }
    timer.taskId = timer.taskId === id ? null : id;
    saveTimer(); render(); drawTimer();
    say(timer.taskId ? "'" + t.title + "'을(를) 공부 목표로 연결했어요." : "연결을 풀었어요.", "ok");
  }

  /* ───────── 할 일 동작 ───────── */
  function nameTaken(name) {
    var f = E.cleanTitle(name).toLowerCase();
    return board.tasks.some(function (t) { return E.cleanTitle(t.title).toLowerCase() === f; });
  }
  function showTop() {   // 바뀐 목록을 바로 볼 수 있게 TOP 3 제목이 화면 위쪽에 오도록 이동
    try { $("topH").scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) { /* 무시 */ }
  }
  function resetScores() { $("urg").value = "3"; $("imp").value = "3"; }
  var onAdd = guarded(function (ev) {
    ev.preventDefault();
    var input = $("title");
    var r = board.add(input.value, $("urg").value, $("imp").value);
    if (!r.ok) { say(r.msg, "bad"); input.focus(); return; }
    input.value = "";
    resetScores();
    save(); render();
    say("추가했어요!", "ok");
    showTop();
    // 휴대폰에서는 입력창에 포커스를 주면 키보드가 목록을 가리므로, 마우스·키보드 기기에서만 포커스
    try { if (window.matchMedia("(pointer:fine)").matches) input.focus({ preventScroll: true }); } catch (e) { /* 무시 */ }
  });
  function refocus(act, id) {   // 다시 그린 뒤에도 키보드 위치가 유지되도록
    try {
      var n = document.querySelector('[data-act="' + act + '"][data-id="' + id + '"]');
      if (n) n.focus({ preventScroll: true });
    } catch (e) { /* 무시 */ }
  }
  function toggle(id) {
    board.toggleDone(id); save(); render(); refocus("toggle", id);
    var p = board.progress();
    if (p.total && p.done === p.total) say("🎉 오늘의 3개를 모두 끝냈어요! '완료한 일 정리'를 누르면 다음 3개를 보여 드려요.", "ok");
    else say("", "");
  }
  function del(id) {
    var t = board.get(id); if (!t) return;
    if (timer.taskId === id) {                      // 연결된 할 일을 지우면, 지금까지의 집중 시간은 먼저 기록
      var now = Date.now();
      if (timer.running()) timer.pause(now);
      recordPending(now);
      timer.taskId = null; saveTimer(); ensureTick(); drawTimer();
    }
    lastRemoved = JSON.parse(JSON.stringify(board.get(id)));
    board.remove(id); save(); render();
    say("삭제했어요.", "", undo);
  }
  function undo() {
    if (!lastRemoved) return;
    var t = lastRemoved; lastRemoved = null;
    if (nameTaken(t.title)) { say("같은 이름의 할 일이 이미 있어서 되돌릴 수 없어요.", "warn"); return; }
    if (!board.get(t.id) && board.tasks.length < E.MAX_TASKS) {
      if (t.pinned && board.tasks.some(function (x) { return x.pinned; })) t.pinned = false;   // 핀은 항상 1개만
      board.tasks.push(t); save(); render(); say("되돌렸어요.", "ok");
    }
  }
  var onList = guarded(function (ev) {
    var n = ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!n) return;
    var id = parseInt(n.getAttribute("data-id"), 10), act = n.getAttribute("data-act");
    if (ev.type === "change" && act === "toggle") toggle(id);
    else if (ev.type === "click" && act === "link") link(id);
    else if (ev.type === "click" && act === "del") del(id);
  });
  var onFinished = guarded(function () {
    var n = board.clearFinished();
    save(); render();
    say(n ? "완료한 일 " + n + "개를 정리했어요." : "정리할 완료한 일이 없어요.", n ? "ok" : "");
  });

  /* ───────── 집중 기록(날짜 · 목표 · 몰입 시간) ───────── */
  function dayLabel(key, now) {
    var p = key.split("-"), d = new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
    var t = new Date(now); t.setHours(0, 0, 0, 0);
    var diff = Math.round((t - d) / 86400000);
    return (d.getMonth() + 1) + "월 " + d.getDate() + "일 (" + DOW[d.getDay()] + ")" + (diff === 0 ? " · 오늘" : diff === 1 ? " · 어제" : "");
  }
  /* 기록 한 줄: 할 일을 연결해서 쓴 기록은 눌러서 오늘의 TOP 3 맨 위로 다시 불러올 수 있다 */
  function logRow(goal, sec, ph, sid) {
  var none = goal === NO_TASK || goal === NO_TASK_OLD, again = !ph && !none;
  var row = el(again ? "button" : "div", "log-row" + (ph ? " ph" : "") + (again ? " again" : ""));
  if (again) {
    row.type = "button";
    row.setAttribute("data-review", goal);
    if (sid && snaps[sid]) row.setAttribute("data-sid", sid);      // TOP 3를 저장해 둔 기록
    row.setAttribute("aria-label", goal + " " + fmtDur0(sec) + ", 누르면 오늘의 TOP 3 맨 위로 다시 불러와요");
  }
  row.appendChild(el("span", "lg-goal" + (none ? " none" : ""), none ? NO_TASK : goal));
  var right = el("span", "lg-right");
  right.appendChild(el("span", "lg-dur", fmtDur0(sec)));
  if (again) right.appendChild(el("span", "lg-re", "↺"));
  row.appendChild(right);
  return row;
}
  /*function logRow(goal, sec, ph) {
    var none = goal === NO_TASK || goal === NO_TASK_OLD, again = !ph && !none;
    var row = el(again ? "button" : "div", "log-row" + (ph ? " ph" : "") + (again ? " again" : ""));
    if (again) {
      row.type = "button";
      row.setAttribute("data-review", goal);
      row.setAttribute("aria-label", goal + " " + fmtDur0(sec) + ", 누르면 오늘의 TOP 3 맨 위로 다시 불러와요");
    }
    row.appendChild(el("span", "lg-goal" + (none ? " none" : ""), none ? NO_TASK : goal));   // 할 일을 연결하지 않고 쓴 기록은 같은 이름으로 흐리게
    var right = el("span", "lg-right");
    right.appendChild(el("span", "lg-dur", fmtDur0(sec)));
    if (again) right.appendChild(el("span", "lg-re", "↺"));
    row.appendChild(right);
    return row;
  }*/
  /* 기록이 없어도 빈 틀(— · 0분)이 먼저 보이게 */
  function skeleton(box) {
    var h = el("div", "log-day ph", "—");
    box.appendChild(h);
    for (var i = 0; i < 3; i++) box.appendChild(logRow("—", 0, true));
  }
  function renderLog(box, list, withMonth) {
  var now = Date.now(), lastDay = null, lastMonth = null;
  box.textContent = "";
  if (!list.length) { skeleton(box); return; }
  list.forEach(function (x) {
    if (withMonth && x.day.slice(0, 7) !== lastMonth) {
      lastMonth = x.day.slice(0, 7);
      box.appendChild(el("div", "log-month", lastMonth.slice(0, 4) + "년 " + parseInt(lastMonth.slice(5), 10) + "월"));
      lastDay = null;
    }
    if (x.day !== lastDay) {
      lastDay = x.day;
      var hd = el("div", "log-day");                 // 날짜 줄: 오른쪽 끝에 '그날 전체 선택' 네모
      hd.setAttribute("data-dayhead", x.day);
      hd.appendChild(el("span", "", dayLabel(x.day, now)));
      hd.appendChild(el("span", "lg-chk lg-chk-day"));
      box.appendChild(hd);
    }
    var r = logRow(x.goal, x.seconds, false, x.id);
    r.setAttribute("data-lid", x.id);
    r.setAttribute("data-day", x.day);
    var ck = el("span", "lg-chk");                   // 기록 줄: 시간 왼쪽에 네모
    var rt = r.querySelector(".lg-right");
    if (rt) rt.insertBefore(ck, rt.firstChild); else r.appendChild(ck);
    box.appendChild(r);
  });
  markSel();                                      // 선택 모드 중에 목록이 다시 그려져도 체크 표시를 맞춘다
}
    /*function renderLog(box, list, withMonth) {
    var now = Date.now(), lastDay = null, lastMonth = null;
    box.textContent = "";
    if (!list.length) { skeleton(box); return; }
    list.forEach(function (x) {
      if (withMonth && x.day.slice(0, 7) !== lastMonth) {
        lastMonth = x.day.slice(0, 7);
        box.appendChild(el("div", "log-month", lastMonth.slice(0, 4) + "년 " + parseInt(lastMonth.slice(5), 10) + "월"));
        lastDay = null;
      }
      if (x.day !== lastDay) { lastDay = x.day; box.appendChild(el("div", "log-day", dayLabel(x.day, now))); }
      box.appendChild(logRow(x.goal, x.seconds, false, x.id));
      /*box.appendChild(logRow(x.goal, x.seconds, false));*/
    //}); 
   //}
  function renderRecent() { renderLog($("recentLog"), E.Sessions.split(sessions, Date.now()).recent, false); }
  function renderPast() {
    var past = E.Sessions.split(sessions, Date.now()).past;
    renderLog($("pastLog"), past.slice(0, pastShown), true);
    $("pastMore").hidden = past.length <= pastShown;
  }
  /* ───── 기록 선택 삭제: 꾹 누르면 선택 모드 → 체크 → 확인 창 → 삭제 ───── */
/*var selMode = false, selSet = {}, selBar = null, selCount = null, selDelBtn = null, dlgOpen = false; ///////////////////////////추가

function markSel() {                               // 화면의 줄들에 체크 표시를 맞춘다
  Array.prototype.forEach.call(document.querySelectorAll("[data-lid]"), function (r) {
    var on = !!selSet[r.getAttribute("data-lid")];
    r.classList.toggle("sel", on);
    var ck = r.querySelector(".lg-chk");
    if (ck) ck.textContent = on ? "✓" : "";
  });
  Array.prototype.forEach.call(document.querySelectorAll("[data-dayhead]"), function (h) {   // 날짜 줄 네모: 그날 기록이 모두 선택됐을 때만 체크
    var day = h.getAttribute("data-dayhead");
    var rows = document.querySelectorAll('[data-lid][data-day="' + day + '"]'), all = rows.length > 0;
    Array.prototype.forEach.call(rows, function (r) { if (!selSet[r.getAttribute("data-lid")]) all = false; });
    var c = h.querySelector(".lg-chk");
    if (c) c.textContent = all ? "✓" : "";
  });
  var n = Object.keys(selSet).length;
  if (selCount) selCount.textContent = n + "개 선택";
  if (selDelBtn) selDelBtn.disabled = n === 0;
}
function enterSel(id) {
  selMode = true; selSet = {}; selSet[id] = 1;
  document.body.classList.add("selmode");
  if (selBar) selBar.hidden = false;
  markSel();
}
function exitSel() {
  selMode = false; selSet = {};
  document.body.classList.remove("selmode");
  if (selBar) selBar.hidden = true;
  markSel();
}
function toggleSel(id) {
  if (selSet[id]) delete selSet[id]; else selSet[id] = 1;
  markSel();
}
function toggleDay(day) {                          // 날짜 줄의 네모: 그날 기록을 모두 선택/해제
  var rows = document.querySelectorAll('[data-lid][data-day="' + day + '"]'), all = rows.length > 0;
  Array.prototype.forEach.call(rows, function (r) { if (!selSet[r.getAttribute("data-lid")]) all = false; });
  Array.prototype.forEach.call(rows, function (r) {
    var id = r.getAttribute("data-lid");
    if (all) delete selSet[id]; else selSet[id] = 1;
  });
  markSel();
}
function doDelete() {
  var ids = selSet, n = Object.keys(ids).length;
  if (!n) return;
  sessions = sessions.filter(function (x) { return !ids[x.id]; });
  Object.keys(ids).forEach(function (k) { delete snaps[k]; });
  saveJSON(KEY + "-sessions", sessions);
  saveJSON(SNAP_KEY, snaps);
  exitSel(); refreshLogs();
  say(n + "개의 기록을 삭제했어요.", "ok");
}
function askDelete() {                             // "삭제하시겠습니까?" 확인 창
  var n = Object.keys(selSet).length;
  if (!n || dlgOpen) return;
  dlgOpen = true;
  var bg = el("div", "dlg-bg"), card = el("div", "dlg-card");
  card.setAttribute("role", "alertdialog"); card.setAttribute("aria-modal", "true");
  card.appendChild(el("p", "dlg-msg", n + "개의 기록을 삭제하시겠습니까?"));
  card.appendChild(el("p", "dlg-sub", "삭제하면 되돌릴 수 없어요."));
  var row = el("div", "dlg-btns");
  var no = el("button", "dlg-no", "취소"), ok = el("button", "dlg-ok", "삭제");
  no.type = "button"; ok.type = "button";
  function close() {
    dlgOpen = false;
    document.removeEventListener("keydown", onKey, true);
    if (bg.parentNode) bg.parentNode.removeChild(bg);
  }
  function onKey(ev) { if (ev.key === "Escape") { ev.stopPropagation(); close(); } }
  no.addEventListener("click", close);
  ok.addEventListener("click", function () { close(); doDelete(); });
  bg.addEventListener("click", function (ev) { if (ev.target === bg) close(); });
  document.addEventListener("keydown", onKey, true);
  row.appendChild(no); row.appendChild(ok); card.appendChild(row); bg.appendChild(card);
  document.body.appendChild(bg);
  try { no.focus(); } catch (e) {  무시  }
//}
function initSelect() {
  var st = document.createElement("style");
  st.textContent =
    ".log-row{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}" +
    ".lg-chk{display:none}" +
    "body.selmode .lg-chk{display:inline-flex;flex:none;width:22px;height:22px;margin-right:10px;border-radius:6px;border:1.5px solid #5b6168;background:#1a1d21;align-items:center;justify-content:center;font-size:14px;color:#9ccbc4}" +
    "body.selmode .log-row.sel .lg-chk{background:#2b3f3c;border-color:#6f9b95}" +
    "body.selmode .lg-right{display:flex;align-items:center}" +
    "body.selmode .lg-re{display:none}" +
    "body.selmode .log-day[data-dayhead]{display:flex;justify-content:space-between;align-items:center}" +
    "body.selmode .lg-chk-day{margin-right:0}" +
    ".sel-bar{position:fixed;top:calc(8px + env(safe-area-inset-top, 0px));right:8px;z-index:30;display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:14px;border:1px solid #2a2d33;background:#121418;color:#e6ecea;font-size:14px;box-shadow:0 6px 20px rgba(0,0,0,.6)}" +
    ".sel-bar[hidden]{display:none}" +
    ".sel-bar button{border:1px solid #2a2d33;background:#0b0c0e;color:#e6ecea;border-radius:10px;padding:6px 12px;font-size:14px;cursor:pointer}" +
    ".sel-bar .sel-del{border-color:#8a4a4a;color:#f0a8a8}" +
    ".sel-bar button:disabled{opacity:.4;cursor:default}" +
    ".dlg-bg{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.65);padding:16px}" +
    ".dlg-card{width:min(320px,100%);padding:18px;border-radius:16px;border:1px solid #2a2d33;background:#121418;color:#e6ecea}" +
    ".dlg-msg{margin:0 0 6px;font-weight:700;font-size:16px}" +
    ".dlg-sub{margin:0 0 16px;font-size:13px;color:#9aa3a0}" +
    ".dlg-btns{display:flex;gap:10px}" +
    ".dlg-btns button{flex:1;padding:10px;border-radius:10px;border:1px solid #2a2d33;background:#0b0c0e;color:#e6ecea;font-size:15px;cursor:pointer}" +
    ".dlg-btns .dlg-ok{border-color:#8a4a4a;color:#f0a8a8}";
  document.head.appendChild(st);

  selBar = el("div", "sel-bar"); selBar.hidden = true;
  selCount = el("span", "", "0개 선택");
  selDelBtn = el("button", "sel-del", "삭제"); selDelBtn.type = "button";
  var cancel = el("button", "", "취소"); cancel.type = "button";
  selDelBtn.addEventListener("click", askDelete);
  cancel.addEventListener("click", exitSel);
  selBar.appendChild(selCount); selBar.appendChild(selDelBtn); selBar.appendChild(cancel);
  document.body.appendChild(selBar);

  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && selMode && !dlgOpen) exitSel(); });

  ["recentLog", "pastLog"].forEach(function (id) {
    var box = $(id); if (!box) return;
    var lpTimer = null, lpX = 0, lpY = 0, lpFired = false;
    function cancelLP() { clearTimeout(lpTimer); lpTimer = null; }
    box.addEventListener("pointerdown", function (ev) {
      lpFired = false;
      var row = ev.target.closest ? ev.target.closest("[data-lid]") : null;
      if (!row || selMode) return;
      lpX = ev.clientX; lpY = ev.clientY; cancelLP();
      lpTimer = setTimeout(function () { lpFired = true; enterSel(row.getAttribute("data-lid")); }, 500);
    });
    box.addEventListener("pointermove", function (ev) {
      if (lpTimer && (Math.abs(ev.clientX - lpX) > 10 || Math.abs(ev.clientY - lpY) > 10)) cancelLP();
    });
    ["pointerup", "pointercancel", "pointerleave"].forEach(function (t) { box.addEventListener(t, cancelLP); });
    box.addEventListener("contextmenu", function (ev) {
      if (ev.target.closest && ev.target.closest("[data-lid]")) ev.preventDefault();
    });
    box.addEventListener("click", function (ev) {  // 맨 먼저 받아서, 선택 중이거나 꾹 누른 직후의 클릭은 '복구'로 새지 않게 막는다
      if (lpFired) { lpFired = false; ev.stopPropagation(); ev.preventDefault(); return; }
      if (!selMode) return;
      ev.stopPropagation(); ev.preventDefault();
      var hd = ev.target.closest ? ev.target.closest("[data-dayhead]") : null;
      if (hd) { toggleDay(hd.getAttribute("data-dayhead")); return; }
      var row = ev.target.closest ? ev.target.closest("[data-lid]") : null;
      if (row) toggleSel(row.getAttribute("data-lid"));
    }, true);
  });
}*/
 /* ───── 사용기록 삭제: ⋮ 메뉴 → 회색 칸 → ✓ → 아래 [삭제] → 확인 창 ───── */
var selMode = false, selSet = {}, selBar = null, dlgOpen = false, menuItems = [];

function markSel() {                               // 화면의 줄들에 체크 표시를 맞춘다
  Array.prototype.forEach.call(document.querySelectorAll("[data-lid]"), function (r) {
    var on = !!selSet[r.getAttribute("data-lid")];
    r.classList.toggle("sel", on);
    var ck = r.querySelector(".lg-chk");
    if (ck) ck.textContent = on ? "✓" : "";
  });
  Array.prototype.forEach.call(document.querySelectorAll("[data-dayhead]"), function (h) {   // 날짜 줄 네모: 그날 기록이 모두 선택됐을 때만 체크
    var day = h.getAttribute("data-dayhead");
    var rows = document.querySelectorAll('[data-lid][data-day="' + day + '"]'), all = rows.length > 0;
    Array.prototype.forEach.call(rows, function (r) { if (!selSet[r.getAttribute("data-lid")]) all = false; });
    var c = h.querySelector(".lg-chk");
    if (c) c.textContent = all ? "✓" : "";
  });
}
function setMenuText() {                           // 선택 중에는 메뉴 글자가 '선택 끝내기'로 바뀜
  menuItems.forEach(function (b) { b.textContent = selMode ? "선택 끝내기" : "사용기록 삭제"; });
}
function enterSel() {
  selMode = true; selSet = {};
  document.body.classList.add("selmode");
  if (selBar) selBar.hidden = false;
  setMenuText(); markSel();
}
function exitSel() {
  selMode = false; selSet = {};
  document.body.classList.remove("selmode");
  if (selBar) selBar.hidden = true;
  setMenuText(); markSel();
}
function toggleSel(id) {
  if (selSet[id]) delete selSet[id]; else selSet[id] = 1;
  markSel();
}
function toggleDay(day) {                          // 날짜 줄의 네모: 그날 기록을 모두 선택/해제
  var rows = document.querySelectorAll('[data-lid][data-day="' + day + '"]'), all = rows.length > 0;
  Array.prototype.forEach.call(rows, function (r) { if (!selSet[r.getAttribute("data-lid")]) all = false; });
  Array.prototype.forEach.call(rows, function (r) {
    var id = r.getAttribute("data-lid");
    if (all) delete selSet[id]; else selSet[id] = 1;
  });
  markSel();
}
function doDelete() {
  var ids = selSet, n = Object.keys(ids).length;
  if (!n) return;
  sessions = sessions.filter(function (x) { return !ids[x.id]; });
  Object.keys(ids).forEach(function (k) { delete snaps[k]; });
  saveJSON(KEY + "-sessions", sessions);
  saveJSON(SNAP_KEY, snaps);
  exitSel(); refreshLogs();
  say(n + "개의 사용기록을 삭제했어요.", "ok");
}
function askDelete() {                             // 아래 [삭제]를 누르면: "사용기록 ○개를 삭제할까요?" 창
  var n = Object.keys(selSet).length;
  if (dlgOpen) return;
  if (!n) { say("삭제할 사용기록을 선택해 주세요.", "warn"); return; }
  dlgOpen = true;
  var bg = el("div", "dlg-bg"), card = el("div", "dlg-card");
  card.setAttribute("role", "alertdialog"); card.setAttribute("aria-modal", "true");
  card.appendChild(el("p", "dlg-msg", "사용기록 " + n + "개를 삭제할까요?"));
  card.appendChild(el("p", "dlg-sub", "삭제하면 되돌릴 수 없어요."));
  var row = el("div", "dlg-btns");
  var ok = el("button", "dlg-ok", "삭제"), no = el("button", "dlg-no", "취소");
  ok.type = "button"; no.type = "button";
  function close() {
    dlgOpen = false;
    document.removeEventListener("keydown", onKey, true);
    if (bg.parentNode) bg.parentNode.removeChild(bg);
  }
  function onKey(ev) { if (ev.key === "Escape") { ev.stopPropagation(); close(); } }
  ok.addEventListener("click", function () { close(); doDelete(); });
  no.addEventListener("click", close);                // 취소: 창만 닫고 선택은 그대로 둠
  bg.addEventListener("click", function (ev) { if (ev.target === bg) close(); });
  document.addEventListener("keydown", onKey, true);
  row.appendChild(ok); row.appendChild(no); card.appendChild(row); bg.appendChild(card);
  document.body.appendChild(bg);
  try { no.focus(); } catch (e) { /* 무시 */ }        // 실수로 Enter를 눌러도 지워지지 않게 '취소'에 먼저 포커스
}
function initSelect() {
  var st = document.createElement("style");
  st.textContent =
    ".lg-chk{display:none}" +
    "body.selmode{padding-bottom:96px}" +
    "body.selmode .lg-chk{display:inline-flex;flex:none;width:22px;height:22px;margin-right:10px;border-radius:6px;border:1.5px solid #5b6168;background:#1a1d21;align-items:center;justify-content:center;font-size:14px;color:#9ccbc4}" +
    "body.selmode .log-row.sel .lg-chk{background:#2b3f3c;border-color:#6f9b95}" +
    "body.selmode .lg-right{display:flex;align-items:center}" +
    "body.selmode .lg-re{display:none}" +
    "body.selmode .log-day[data-dayhead]{display:flex;justify-content:space-between;align-items:center}" +
    "body.selmode .lg-chk-day{margin-right:0}" +
    ".log-tools{position:relative;display:flex;justify-content:flex-end;margin:4px 0 8px}" +
    ".kebab{width:40px;height:40px;border-radius:12px;border:1px solid #2a2d33;background:#121418;color:#cfd8d6;font-size:22px;line-height:1;cursor:pointer}" +
    ".kebab-menu{position:absolute;right:0;top:46px;z-index:25;min-width:160px;padding:6px;border-radius:12px;border:1px solid #2a2d33;background:#121418;box-shadow:0 8px 24px rgba(0,0,0,.6)}" +
    ".kebab-menu[hidden]{display:none}" +
    ".kebab-menu button{display:block;width:100%;text-align:left;padding:10px 12px;border:none;border-radius:8px;background:none;color:#e6ecea;font-size:15px;cursor:pointer}" +
    ".sel-bar{position:fixed;left:0;right:0;bottom:0;z-index:30;display:flex;justify-content:center;padding:14px 16px calc(14px + env(safe-area-inset-bottom, 0px));background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.9) 45%)}" +
    ".sel-bar[hidden]{display:none}" +
    ".sel-bar .sel-del{min-width:180px;padding:12px 24px;border-radius:14px;border:1px solid #8a4a4a;background:#2a1717;color:#f0a8a8;font-size:16px;font-weight:700;cursor:pointer}" +
    ".dlg-bg{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.65);padding:16px}" +
    ".dlg-card{width:min(320px,100%);padding:18px;border-radius:16px;border:1px solid #2a2d33;background:#121418;color:#e6ecea}" +
    ".dlg-msg{margin:0 0 6px;font-weight:700;font-size:16px}" +
    ".dlg-sub{margin:0 0 16px;font-size:13px;color:#9aa3a0}" +
    ".dlg-btns{display:flex;gap:10px}" +
    ".dlg-btns button{flex:1;padding:10px;border-radius:10px;border:1px solid #2a2d33;background:#0b0c0e;color:#e6ecea;font-size:15px;cursor:pointer}" +
    ".dlg-btns .dlg-ok{border-color:#8a4a4a;color:#f0a8a8}";
  document.head.appendChild(st);

  /* 화면 맨 아래의 [삭제] 바: 선택 모드일 때만 보이고, 처음에는 [삭제] 버튼 하나만 있다 */
  selBar = el("div", "sel-bar"); selBar.hidden = true;
  var del = el("button", "sel-del", "삭제"); del.type = "button";
  del.addEventListener("click", askDelete);
  selBar.appendChild(del);
  document.body.appendChild(selBar);

  /* 최근 기록 · 지난 기록 화면 오른쪽 위의 ⋮ 버튼과 작은 메뉴 */
  var menus = [];
  function closeMenus() {
    menus.forEach(function (m) { m.menu.hidden = true; m.kb.setAttribute("aria-expanded", "false"); });
  }
  ["viewRecent", "viewPast"].forEach(function (vid) {
    var view = $(vid); if (!view) return;
    var tools = el("div", "log-tools");
    var kb = el("button", "kebab", "⋮"); kb.type = "button";
    kb.setAttribute("aria-label", "더보기"); kb.setAttribute("aria-haspopup", "true"); kb.setAttribute("aria-expanded", "false");
    var menu = el("div", "kebab-menu"); menu.hidden = true;
    var item = el("button", "", "사용기록 삭제"); item.type = "button";
    menuItems.push(item); menus.push({ menu: menu, kb: kb });
    menu.appendChild(item); tools.appendChild(kb); tools.appendChild(menu);
    view.insertBefore(tools, view.firstChild);
    kb.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var open = menu.hidden;
      closeMenus();
      menu.hidden = !open; kb.setAttribute("aria-expanded", open ? "true" : "false");
    });
    item.addEventListener("click", function () { closeMenus(); if (selMode) exitSel(); else enterSel(); });
  });
  document.addEventListener("click", closeMenus);
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape" || dlgOpen) return;
    closeMenus(); if (selMode) exitSel();
  });

  /* 선택 모드에서 줄을 누르면 ✓만 켜고 끈다(TOP 3 복구는 실행되지 않음). 날짜 줄을 누르면 그날 전체 */
  ["recentLog", "pastLog"].forEach(function (id) {
    var box = $(id); if (!box) return;
    box.addEventListener("click", function (ev) {   // 복구 동작보다 먼저 받아서 막는다
      if (!selMode) return;
      ev.stopPropagation(); ev.preventDefault();
      var hd = ev.target.closest ? ev.target.closest("[data-dayhead]") : null;
      if (hd) { toggleDay(hd.getAttribute("data-dayhead")); return; }
      var row = ev.target.closest ? ev.target.closest("[data-lid]") : null;
      if (row) toggleSel(row.getAttribute("data-lid"));
    }, true);
  });
}
 /* 저장해 둔 TOP 3를 원래 순서대로 오늘의 맨 위로 복구(없어진 할 일은 원래 점수로 다시 만듦) */
function restoreSnap(list) {
  if (!Array.isArray(list) || !list.length) return;
  var base = Date.now(), n = 0;
  for (var k = list.length - 1; k >= 0; k--) {     // 뒤에서부터 올려야 첫 번째가 맨 위에 온다
    var s = list[k] || {}, f = E.cleanTitle(s.t).toLowerCase();
    var t = board.tasks.filter(function (x) { return E.cleanTitle(x.title).toLowerCase() === f; })[0];
    if (!t) {
      if (!board.add(s.t, s.u, s.i).ok) continue;
      t = board.tasks[board.tasks.length - 1];
    }
    board.bringToTop(t.id, base + (list.length - k));
    n++;
  }
  save();
  showTab("main"); render(); drawTimer();
  say(n ? "그때의 TOP 3 " + n + "개를 원래 순서대로 불러왔어요." : "불러올 할 일이 없어요.", n ? "ok" : "warn");
}
  /* 과거 기록 한 줄을 누르면: 같은 이름의 할 일이 있으면 되살리고, 없으면 새로 만들어 오늘의 TOP 3 맨 위로 올린 뒤 타이머에 연결 */
  var onReview = guarded(function (ev) {
    var n = ev.target.closest ? ev.target.closest("[data-review]") : null;
    if (!n) return; 
    var sid = n.getAttribute("data-sid"); // 추가
    if (sid && snaps[sid]) { restoreSnap(snaps[sid]); return; } //추가
    var goal = n.getAttribute("data-review"), f = E.cleanTitle(goal).toLowerCase();
    var t = board.tasks.filter(function (x) { return E.cleanTitle(x.title).toLowerCase() === f; })[0];
    if (!t) {
      var r = board.add(goal, 3, 3);
      if (!r.ok) { say(r.msg, "bad"); return; }
      t = board.tasks[board.tasks.length - 1];
    }
    board.bringToTop(t.id);
    save();
    var linked = !timer.running() && timer.baseMs === 0;           // 진행 중인 타이머가 없으면 바로 이어서 쓸 수 있게 연결
    if (linked) { timer.taskId = t.id; saveTimer(); }
    showTab("main");
    render(); drawTimer();
    say(linked ? "'" + t.title + "'을(를) 오늘의 TOP 3 맨 위로 불러왔어요. 시작을 눌러 이어가세요."
      : "'" + t.title + "'을(를) 오늘의 TOP 3 맨 위로 불러왔어요. (진행 중인 타이머를 초기화하면 연결할 수 있어요)", "ok");
  });

  function showTab(name) {
    if (selMode) exitSel();/////////////////////// 추가
    var map = { main: ["viewMain", "tabMain"], recent: ["viewRecent", "tabRecent"], past: ["viewPast", "tabPast"] };
    Object.keys(map).forEach(function (k) {
      var on = k === name;
      $(map[k][0]).hidden = !on;
      $(map[k][1]).className = on ? "on" : "";
      $(map[k][1]).setAttribute("aria-selected", on ? "true" : "false");
    });
    document.body.classList.toggle("tab-rec", name !== "main");
    if (name !== "main") document.body.classList.remove("focus");
    if (name === "recent") renderRecent();
    if (name === "past") { pastShown = 150; renderPast(); }
    try { window.scrollTo(0, 0); } catch (e) { /* 무시 */ }
  }

  /* ───────── 자동 집중 모드 ─────────
     타이머가 돌아가는 중 15초 동안 조작이 없으면 탭·목록·입력줄이 서서히 사라지고 제목과 시간만 남는다.
     화면을 건드리면 바로 돌아오며, 깨우는 그 한 번의 터치는 아래 버튼을 누르지 않게 막는다. */
  function checkFocus() {
    var on = timer.running() && !$("viewMain").hidden && Date.now() - lastActive > FOCUS_MS;
    document.body.classList.toggle("focus", on);
  }
  function activity(ev) {
    lastActive = Date.now();
    if (document.body.classList.contains("focus")) {
      document.body.classList.remove("focus");
      if (ev && (ev.type === "pointerdown" || ev.type === "touchstart" || ev.type === "keydown")) swallowUntil = Date.now() + 500;
    }
  }

  /* ───────── 시작 ───────── */
  function boot() {
    board = load();
    timer = E.Timer.fromJSON(loadJSON(KEY + "-timer"), Date.now());
    sessions = E.Sessions.clean(loadJSON(KEY + "-sessions"));
    var sn = loadJSON(SNAP_KEY);// 추가
    snaps = (sn && typeof sn === "object" && !Array.isArray(sn)) ? sn : {}; //추가
    if (localStorage.getItem(KEY + "-sessions") === null) {          // 예전 버전의 날짜별 기록이 있으면 집중 기록으로 옮김
      var old = E.Sessions.fromTaskTime(loadJSON(KEY + "-tasktime"));
      if (old.length) { sessions = old; saveJSON(KEY + "-sessions", sessions); }
    }
    buildWheels();
    initSoundUI();   ///////////////////////////////////////////////////////////////////////////////// 추가
    initSelect();
    var memoEl = $("memo");                                         // 한 줄 메모('기록 :'): 언제든 직접 입력하고 고칠 수 있음
    if (memoEl) {
      try { memoEl.value = localStorage.getItem(KEY + "-memo") || ""; } catch (e) { /* 무시 */ }
      var memoTimer = null;
      memoEl.addEventListener("input", function () {
        clearTimeout(memoTimer);
        memoTimer = setTimeout(function () { try { localStorage.setItem(KEY + "-memo", memoEl.value); } catch (e) { /* 무시 */ } }, 250);
      });
      memoEl.addEventListener("keydown", function (ev) { if (ev.key === "Enter") { ev.preventDefault(); memoEl.blur(); } });
    }

    function on(id, type, fn) { var n = $(id); if (n) n.addEventListener(type, fn); }   // 요소가 없어도 나머지 버튼이 죽지 않게
    on("addForm", "submit", onAdd);
    on("topList", "click", onList);
    on("topList", "change", onList);
    on("waitList", "click", onList);
    on("btnFinished", "click", onFinished);
    on("tabMain", "click", function () { showTab("main"); });
    on("tabRecent", "click", function () { showTab("recent"); });
    on("tabPast", "click", function () { showTab("past"); });
    on("pastMore", "click", function () { pastShown += 150; renderPast(); });
    on("recentLog", "click", onReview);
    on("pastLog", "click", onReview);
    on("timeSet", "click", onClockClick);
    on("sheetQuick", "click", onQuickSec);
    on("clock", "click", onClockClick);
    on("sheetOk", "click", closeSheet);
    on("sheetBack", "click", closeSheet);
    document.addEventListener("keydown", onSheetKey);
    Object.keys(WHEELS).forEach(function (id) { on(id, "scroll", onWheelScroll); on(id, "keydown", onWheelKey); });
    on("tStart", "click", onStart);
    on("tReset", "click", onReset);

    ["pointerdown", "touchstart", "keydown", "mousemove", "wheel", "scroll"].forEach(function (t) {
      document.addEventListener(t, activity, { passive: true });
    });
    document.addEventListener("click", function (ev) {            // 집중 모드를 깨운 터치가 버튼으로 새어 들어가지 않게
      if (Date.now() < swallowUntil) { ev.stopPropagation(); ev.preventDefault(); }
    }, true);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { tick(); if (timer.running()) setWake(true); }
    });

    if (timer.mode !== "down") {                                  // 아주 예전 버전의 스톱워치 상태가 남아 있으면 기록하고 카운트다운으로
      var nowB = Date.now();
      if (timer.running()) timer.pause(nowB);
      recordPending(nowB);
      timer.reset(); timer.mode = "down"; saveTimer();
    }
    render();
    if (timer.running() && timer.finished(Date.now())) completeCountdown(false);   // 닫아 둔 사이에 시간이 다 된 경우: 조용히 기록만
    drawTimer();
    ensureTick();

    // 어떤 오류가 나도 화면이 멈추거나 비지 않도록
    window.addEventListener("error", function () { say("작은 문제가 생겼지만 괜찮아요. 하던 내용은 그대로 있어요.", "warn"); });
    window.addEventListener("unhandledrejection", function () { say("작은 문제가 생겼지만 괜찮아요.", "warn"); });

    // 홈 화면에 추가했을 때 오프라인에서도 열리도록(https 또는 localhost에서만 동작)
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("sw.js").catch(function () { /* 실패해도 앱은 정상 */ });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
   //initSelect(); ////// 추가
})();
