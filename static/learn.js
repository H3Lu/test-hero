/* LernStudio – Offline-First Learning PWA (100% Local Progress on Device)
 *
 * Syncs ONLY test configurations from GET /api/sync/bundle.
 * All learning progress (Leitner boxes, mistakes, readiness, exam simulations)
 * is stored and evaluated strictly locally on this device (localStorage).
 */
(function () {
  "use strict";

  const BUNDLE_KEY = "lernstudio_bundle_v1";
  const PROGRESS_KEY = "lernstudio_progress_v1";
  const APP_CONFIG = window.LERNSTUDIO_CONFIG || {};
  const IS_STATIC_MODE = Boolean(APP_CONFIG.staticMode);
  const BUNDLE_URL = APP_CONFIG.bundleUrl || "/api/sync/bundle";

  const QTYPE_LABELS = {
    multiple_choice: "Multiple Choice",
    multi_select: "Mehrfachauswahl",
    cloze: "Lückentext",
    text_input: "Kurzantwort / Vokabel",
    matching: "Zuordnen",
    ordering: "Reihenfolge",
    flashcard: "Lernkarte / Offene Frage",
  };

  const BOX_MASTERY_WEIGHTS = { 0: 0.0, 1: 0.3, 2: 0.55, 3: 0.78, 4: 0.92, 5: 1.0 };
  const BOX_INTERVAL_HOURS = { 0: 0, 1: 4, 2: 24, 3: 72, 4: 168, 5: 336 };

  const state = {
    bundle: null, // { synced_at, subjects, tests }
    progress: loadProgress(), // { cards: {}, exams: {} }
    syncStatus: "syncing", // syncing | ok | offline
    view: "dashboard", // dashboard | test_hub | practice | exam | exam_report
    subjectFilter: "all",
    currentTestId: null,
    practice: null,
    exam: null,
    examReport: null,
    examTimerInterval: null,
    feedbackSentIds: new Set(),
  };

  const $root = document.getElementById("app-root");
  const $modalBackdrop = document.getElementById("modal-backdrop");
  const $modalCard = document.getElementById("modal-card");
  const $toasts = document.getElementById("toast-container");
  const $printArea = document.getElementById("print-area");

  function openModal(html) {
    if (!$modalBackdrop || !$modalCard) return;
    $modalCard.innerHTML = html;
    $modalBackdrop.classList.remove("hidden");
  }

  function closeModal() {
    if (!$modalBackdrop || !$modalCard) return;
    $modalBackdrop.classList.add("hidden");
    $modalCard.innerHTML = "";
  }

  function isModalOpen() {
    return Boolean($modalBackdrop && !$modalBackdrop.classList.contains("hidden"));
  }

  if ($modalBackdrop) {
    $modalBackdrop.addEventListener("click", (e) => {
      if (e.target === $modalBackdrop) closeModal();
    });
  }

  /* ---------- Utilities ---------- */

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function formatDate(iso) {
    if (!iso) return "";
    const parts = String(iso).slice(0, 10).split("-");
    if (parts.length !== 3) return iso;
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function computeDaysUntil(examDate) {
    if (!examDate) return null;
    const parts = String(examDate).split("-").map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const target = new Date(parts[0], parts[1] - 1, parts[2]);
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }

  function countdownBadge(examDate) {
    const daysUntil = computeDaysUntil(examDate);
    if (daysUntil === null || !examDate) return "";
    if (daysUntil < 0) return `<span class="pill">War am ${esc(formatDate(examDate))}</span>`;
    if (daysUntil === 0) return `<span class="pill pill-bad">Heute!</span>`;
    if (daysUntil === 1) return `<span class="pill pill-bad">Morgen!</span>`;
    if (daysUntil <= 4) return `<span class="pill pill-warn">In ${daysUntil} Tagen</span>`;
    return `<span class="pill pill-primary">In ${daysUntil} Tagen (${esc(formatDate(examDate))})</span>`;
  }

  function progressColorClass(pct) {
    if (pct >= 80) return "ok";
    if (pct >= 50) return "";
    if (pct >= 25) return "warn";
    return "bad";
  }

  function toast(msg, kind = "") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $toasts.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  function stopExamTimer() {
    if (state.examTimerInterval) {
      clearInterval(state.examTimerInterval);
      state.examTimerInterval = null;
    }
  }

  /* ---------- Local Storage (Bundle & Device-Only Progress) ---------- */

  function loadBundleCache() {
    try {
      const raw = localStorage.getItem(BUNDLE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && Array.isArray(parsed.tests) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function saveBundleCache(bundle) {
    try {
      localStorage.setItem(BUNDLE_KEY, JSON.stringify(bundle));
    } catch (_) {}
  }

  function loadProgress() {
    try {
      const raw = localStorage.getItem(PROGRESS_KEY);
      if (!raw) return { cards: {}, exams: {} };
      const parsed = JSON.parse(raw);
      return {
        cards: parsed && typeof parsed.cards === "object" && parsed.cards ? parsed.cards : {},
        exams: parsed && typeof parsed.exams === "object" && parsed.exams ? parsed.exams : {},
      };
    } catch (_) {
      return { cards: {}, exams: {} };
    }
  }

  function saveProgress() {
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(state.progress));
    } catch (_) {}
  }

  function getCardProgress(questionId) {
    const p = state.progress.cards[String(questionId)];
    const nowMs = Date.now();
    if (!p) {
      return {
        box: 0,
        correct_count: 0,
        wrong_count: 0,
        consecutive_correct: 0,
        ever_wrong: 0,
        last_result: "",
        last_reviewed_at: 0,
        next_review_at: 0,
        is_due: true,
      };
    }
    const nextMs = Number(p.next_review_at || 0);
    return {
      box: Number(p.box || 0),
      correct_count: Number(p.correct_count || 0),
      wrong_count: Number(p.wrong_count || 0),
      consecutive_correct: Number(p.consecutive_correct || 0),
      ever_wrong: Number(p.ever_wrong || 0),
      last_result: p.last_result || "",
      last_reviewed_at: Number(p.last_reviewed_at || 0),
      next_review_at: nextMs,
      is_due: !nextMs || nextMs <= nowMs,
    };
  }

  function recordLocalReview(questionId, outcome, examDate) {
    const prev = getCardProgress(questionId);
    let box = prev.box;
    let correctCount = prev.correct_count;
    let wrongCount = prev.wrong_count;
    let consecutive = prev.consecutive_correct;
    let everWrong = prev.ever_wrong;

    if (outcome === "correct") {
      box = Math.min(5, box + 1);
      correctCount += 1;
      consecutive += 1;
    } else if (outcome === "partial") {
      box = Math.max(1, Math.min(box, 2));
      consecutive = 0;
      everWrong = 1;
    } else {
      box = box >= 4 ? 1 : 0;
      wrongCount += 1;
      consecutive = 0;
      everWrong = 1;
    }

    let intervalHours = BOX_INTERVAL_HOURS[box] || 0;
    const daysLeft = computeDaysUntil(examDate);
    if (daysLeft !== null && intervalHours > 0) {
      if (daysLeft >= 0 && daysLeft <= 2) intervalHours = Math.min(intervalHours, 6);
      else if (daysLeft >= 3 && daysLeft <= 5) intervalHours = Math.min(intervalHours, 24);
    }

    const nowMs = Date.now();
    const nextMs = nowMs + intervalHours * 3600 * 1000;
    state.progress.cards[String(questionId)] = {
      box,
      correct_count: correctCount,
      wrong_count: wrongCount,
      consecutive_correct: consecutive,
      ever_wrong: everWrong,
      last_result: outcome,
      last_reviewed_at: nowMs,
      next_review_at: nextMs,
    };
    saveProgress();
    return { box, next_review_at: nextMs };
  }

  function getLocalExamHistory(testId) {
    const arr = state.progress.exams[String(testId)];
    return Array.isArray(arr) ? arr : [];
  }

  function saveLocalExamAttempt(testId, attempt) {
    const key = String(testId);
    const list = getLocalExamHistory(testId).slice();
    list.unshift(attempt);
    state.progress.exams[key] = list.slice(0, 30);
    saveProgress();
  }

  function resetLocalTestProgress(test) {
    for (const q of test.questions || []) {
      delete state.progress.cards[String(q.id)];
    }
    delete state.progress.exams[String(test.id)];
    saveProgress();
  }

  function computeLocalTestMetrics(test) {
    const qs = test.questions || [];
    const totalQ = qs.length;
    const totalPoints = qs.reduce((s, q) => s + Number(q.points || 1), 0);

    let dueCount = 0;
    let weakCount = 0;
    let masteredCount = 0;
    let masterySum = 0;
    const topicsMap = {};

    for (const q of qs) {
      const p = getCardProgress(q.id);
      const w = BOX_MASTERY_WEIGHTS[p.box] ?? 0;
      masterySum += w;
      if (p.box >= 4) masteredCount++;
      if (p.is_due || p.box === 0) dueCount++;
      const isWeak = p.last_result === "wrong" || p.last_result === "partial" || (p.wrong_count > 0 && p.box <= 1);
      if (isWeak) weakCount++;

      const tname = q.topic || "Allgemein";
      if (!topicsMap[tname]) {
        topicsMap[tname] = {
          topic: tname,
          count: 0,
          points: 0,
          mastered_count: 0,
          mastery_sum: 0,
          weak_count: 0,
          due_count: 0,
        };
      }
      topicsMap[tname].count++;
      topicsMap[tname].points += Number(q.points || 1);
      topicsMap[tname].mastery_sum += w;
      if (p.box >= 4) topicsMap[tname].mastered_count++;
      if (isWeak) topicsMap[tname].weak_count++;
      if (p.is_due || p.box === 0) topicsMap[tname].due_count++;
    }

    const masteryPct = totalQ > 0 ? (masterySum / totalQ) * 100 : 0;
    const exams = getLocalExamHistory(test.id);
    const latestExam = exams.length > 0 ? exams[0] : null;

    let readiness = 0;
    if (totalQ > 0) {
      if (latestExam) {
        readiness = Math.round(0.7 * masteryPct + 0.3 * Number(latestExam.percent || 0));
      } else {
        readiness = Math.round(Math.min(92, masteryPct));
      }
    }

    // Preserve natural syllabus/book chapter order (order of first appearance)
    const topics = Object.values(topicsMap).map((tp) => ({
      topic: tp.topic,
      count: tp.count,
      points: tp.points,
      mastered_count: tp.mastered_count,
      mastery_percent: Math.round((tp.mastery_sum / Math.max(1, tp.count)) * 100),
      weak_count: tp.weak_count,
      due_count: tp.due_count,
    }));

    return {
      question_count: totalQ,
      total_points: totalPoints,
      due_count: dueCount,
      weak_count: weakCount,
      mastered_count: masteredCount,
      mastery_percent: Math.round(masteryPct),
      readiness_percent: Math.max(0, Math.min(100, readiness)),
      exam_count: exams.length,
      latest_exam: latestExam,
      topics,
    };
  }

  /* ---------- Local Answer Evaluation Engine (100% Offline) ---------- */

  function normalizeText(text, caseSensitive = false, ignorePunct = true) {
    let s = String(text ?? "").normalize("NFC").trim();
    s = s
      .replace(/[’‘`]/g, "'")
      .replace(/[„“”]/g, '"')
      .replace(/[–—−]/g, "-");
    if (/^[+-]?\d+[.,]\d+$/.test(s)) {
      s = s.replace(",", ".");
    }
    if (!caseSensitive) s = s.toLowerCase();
    if (ignorePunct) {
      s = s.replace(/[?!;:„“"()[\]{}]/g, "");
      s = s.replace(/\.(?!\d)/g, "");
      s = s.replace(/,(?!\d)/g, "");
    }
    return s.replace(/\s+/g, " ").trim();
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    if (a.length < b.length) [a, b] = [b, a];
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const curr = [i];
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr.push(Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost));
      }
      prev = curr;
    }
    return prev[b.length];
  }

  function parseClozeBlanks(template) {
    const blanks = [];
    const re = /\{\{([^{}]+)\}\}/g;
    let m;
    while ((m = re.exec(template || "")) !== null) {
      const opts = m[1].split("|").map((s) => s.trim()).filter(Boolean);
      blanks.push(opts.length ? opts : [m[1].trim()]);
    }
    return blanks;
  }

  function matchTextAnswer(userRaw, acceptedList, caseSensitive = false) {
    let bestExpected = acceptedList[0] || "";
    const uNorm = normalizeText(userRaw, caseSensitive);
    if (!uNorm) return { ok: false, isTypo: false, expected: bestExpected };

    let bestDist = 999;
    for (const cand of acceptedList) {
      const cNorm = normalizeText(cand, caseSensitive);
      if (!cNorm) continue;
      if (uNorm === cNorm) return { ok: true, isTypo: false, expected: cand };
      if (/^[0-9a-zA-Z+\-*/=^.,()\s]+$/.test(cNorm) && /[0-9+\-*/=]/.test(cNorm)) {
        if (uNorm.replace(/\s+/g, "") === cNorm.replace(/\s+/g, "")) {
          return { ok: true, isTypo: false, expected: cand };
        }
      }
      const d = levenshtein(uNorm, cNorm);
      if (d < bestDist) {
        bestDist = d;
        bestExpected = cand;
      }
    }
    const cLen = normalizeText(bestExpected, caseSensitive).length;
    const isTypo = cLen >= 5 && bestDist === 1 && !/\d/.test(bestExpected);
    return { ok: false, isTypo, expected: bestExpected };
  }

  function evaluateAnswerLocal(q, userAnswer) {
    const qtype = q.qtype || "multiple_choice";
    const data = q.data || {};
    const maxPoints = Number(q.points || 1);

    if (qtype === "multiple_choice") {
      const options = data.options || [];
      const correctIdx = Number(data.correct_index ?? 0);
      const chosenIdx = userAnswer !== null && userAnswer !== undefined && userAnswer !== "" ? Number(userAnswer) : -1;
      const isOk = chosenIdx === correctIdx;
      return {
        outcome: isOk ? "correct" : "wrong",
        score_ratio: isOk ? 1 : 0,
        earned_points: isOk ? maxPoints : 0,
        max_points: maxPoints,
        feedback: isOk ? "Richtig!" : `Richtige Antwort: ${options[correctIdx] || ""}`,
        details: { correct_index: correctIdx, chosen_index: chosenIdx },
      };
    }

    if (qtype === "multi_select") {
      const options = data.options || [];
      const correctSet = new Set((data.correct_indices || []).map(Number));
      const chosenSet = new Set(Array.isArray(userAnswer) ? userAnswer.map(Number) : []);
      let ratio = 0;
      if (correctSet.size === 0) {
        ratio = chosenSet.size === 0 ? 1 : 0;
      } else {
        let tp = 0;
        let fp = 0;
        chosenSet.forEach((v) => (correctSet.has(v) ? tp++ : fp++));
        ratio = Math.max(0, (tp - fp) / correctSet.size);
      }
      const outcome = ratio >= 0.999 ? "correct" : ratio >= 0.5 ? "partial" : "wrong";
      const correctLabels = Array.from(correctSet).sort((a, b) => a - b).map((i) => options[i]).filter(Boolean);
      const feedback =
        outcome === "correct"
          ? "Alle richtigen Antworten erkannt!"
          : outcome === "partial"
            ? "Teilweise richtig – schau dir die fehlenden oder überschüssigen Optionen an."
            : `Richtig waren: ${correctLabels.join(", ")}`;
      return {
        outcome,
        score_ratio: ratio,
        earned_points: Math.round(maxPoints * ratio * 100) / 100,
        max_points: maxPoints,
        feedback,
        details: { correct_indices: Array.from(correctSet), chosen_indices: Array.from(chosenSet) },
      };
    }

    if (qtype === "cloze") {
      const blanks = parseClozeBlanks(data.template || "");
      const cs = Boolean(data.case_sensitive);
      const uBlanks = Array.isArray(userAnswer) ? userAnswer : [];
      const blankResults = [];
      let hits = 0;
      let typos = 0;
      blanks.forEach((accepted, idx) => {
        const uVal = uBlanks[idx] ?? "";
        const m = matchTextAnswer(uVal, accepted, cs);
        if (m.ok) hits++;
        else if (m.isTypo) typos++;
        blankResults.push({ index: idx, user: uVal, expected: m.expected, accepted, correct: m.ok, near_typo: m.isTypo });
      });
      const total = Math.max(1, blanks.length);
      const ratio = hits / total;
      const outcome = ratio >= 0.999 ? "correct" : ratio > 0 ? "partial" : "wrong";
      const feedback =
        outcome === "correct"
          ? "Alle Lücken perfekt ausgefüllt!"
          : outcome === "partial"
            ? `${hits} von ${total} Lücken richtig.`
            : typos > 0
              ? "Ganz knapp – achte auf die genaue Schreibweise!"
              : "Schau dir die Lösungen der Lücken genau an.";
      return {
        outcome,
        score_ratio: ratio,
        earned_points: Math.round(maxPoints * ratio * 100) / 100,
        max_points: maxPoints,
        feedback,
        details: { blanks: blankResults },
      };
    }

    if (qtype === "text_input") {
      const accepted = (data.accepted_answers || []).map(String).filter(Boolean);
      const cs = Boolean(data.case_sensitive);
      const uText = String(userAnswer ?? "");
      const m = matchTextAnswer(uText, accepted, cs);
      let outcome = "wrong";
      let ratio = 0;
      let feedback = `Musterlösung: ${m.expected}`;
      if (m.ok) {
        outcome = "correct";
        ratio = 1;
        feedback = "Richtig!";
      } else if (m.isTypo) {
        outcome = "partial";
        ratio = 0.5;
        feedback = `Fast richtig (kleiner Tippfehler)! Richtige Schreibweise: ${m.expected}`;
      }
      return {
        outcome,
        score_ratio: ratio,
        earned_points: Math.round(maxPoints * ratio * 100) / 100,
        max_points: maxPoints,
        feedback,
        details: { user: uText, expected: m.expected, accepted, near_typo: m.isTypo },
      };
    }

    if (qtype === "matching") {
      const pairs = data.pairs || [];
      const uMap = userAnswer && typeof userAnswer === "object" ? userAnswer : {};
      let hits = 0;
      const pairResults = pairs.map((p) => {
        const chosen = uMap[p.left] || "";
        const ok = chosen === p.right && p.right !== "";
        if (ok) hits++;
        return { left: p.left, expected: p.right, chosen, correct: ok };
      });
      const total = Math.max(1, pairs.length);
      const ratio = hits / total;
      const outcome = ratio >= 0.999 ? "correct" : ratio >= 0.5 ? "partial" : "wrong";
      const feedback =
        outcome === "correct"
          ? "Alle Paare richtig zugeordnet!"
          : `${hits} von ${total} Paaren richtig zugeordnet.`;
      return {
        outcome,
        score_ratio: ratio,
        earned_points: Math.round(maxPoints * ratio * 100) / 100,
        max_points: maxPoints,
        feedback,
        details: { pairs: pairResults },
      };
    }

    if (qtype === "ordering") {
      const expected = (data.items || []).map(String);
      const uItems = Array.isArray(userAnswer) ? userAnswer.map(String) : [];
      const total = Math.max(1, expected.length);
      let exact = 0;
      expected.forEach((exp, i) => {
        if (uItems[i] === exp) exact++;
      });
      const isAll = expected.length > 0 && exact === expected.length && uItems.length === expected.length;
      const ratio = isAll ? 1 : exact / total;
      const outcome = isAll ? "correct" : ratio >= 0.5 ? "partial" : "wrong";
      const feedback = isAll
        ? "Perfekte Reihenfolge!"
        : outcome === "partial"
          ? `${exact} von ${total} Positionen stimmen bereits.`
          : "Die Reihenfolge stimmt noch nicht ganz – vergleiche mit der Lösung.";
      return {
        outcome,
        score_ratio: ratio,
        earned_points: Math.round(maxPoints * ratio * 100) / 100,
        max_points: maxPoints,
        feedback,
        details: { expected, user: uItems },
      };
    }

    if (qtype === "flashcard") {
      const rating = (typeof userAnswer === "object" && userAnswer ? userAnswer.rating : userAnswer) || "unknown";
      const r = String(rating).toLowerCase();
      if (r === "known" || r === "correct") {
        return { outcome: "correct", score_ratio: 1, earned_points: maxPoints, max_points: maxPoints, feedback: "Super – als gewusst verbucht!", details: { rating: r } };
      }
      if (r === "partial") {
        return { outcome: "partial", score_ratio: 0.5, earned_points: Math.round(maxPoints * 50) / 100, max_points: maxPoints, feedback: "Teilweise gewusst – kommt bald noch einmal.", details: { rating: r } };
      }
      return { outcome: "wrong", score_ratio: 0, earned_points: 0, max_points: maxPoints, feedback: "Kein Problem – diese Karte üben wir gezielt wieder.", details: { rating: r } };
    }

    return { outcome: "wrong", score_ratio: 0, earned_points: 0, max_points: maxPoints, feedback: "Unbekannter Typ", details: {} };
  }

  function calculateAustrianGrade(percent, scale) {
    const s = scale || { "1": 88, "2": 75, "3": 63, "4": 50 };
    if (percent >= Number(s["1"] ?? 88)) return { grade: 1, label: "Sehr gut" };
    if (percent >= Number(s["2"] ?? 75)) return { grade: 2, label: "Gut" };
    if (percent >= Number(s["3"] ?? 63)) return { grade: 3, label: "Befriedigend" };
    if (percent >= Number(s["4"] ?? 50)) return { grade: 4, label: "Genügend" };
    return { grade: 5, label: "Nicht genügend" };
  }

  /* ---------- Server Sync (Config Only) ---------- */

  function isServerConnected() {
    return state.syncStatus === "ok" && navigator.onLine !== false;
  }

  function canSendFeedback() {
    return !IS_STATIC_MODE && isServerConnected();
  }

  function updateOnlineFeedbackButtons() {
    const show = canSendFeedback();
    document.querySelectorAll("[data-online-only]").forEach((el) => {
      el.classList.toggle("hidden", !show);
    });
  }

  function updateSyncPill() {
    const dot = document.getElementById("sync-dot");
    const lbl = document.getElementById("sync-label");
    if (!dot || !lbl) return;
    if (state.syncStatus === "syncing") {
      dot.textContent = "↻";
      lbl.textContent = "Synchronisiere …";
    } else if (state.syncStatus === "ok") {
      dot.textContent = "✓";
      lbl.textContent = "Synchronisiert";
    } else {
      dot.textContent = "📡";
      lbl.textContent = "Offline (lokal)";
    }
    updateOnlineFeedbackButtons();
  }

  function openQuestionFeedbackModal(test, q, context = "practice", triggerBtn = null) {
    if (!canSendFeedback()) {
      toast("Feedback ist nur mit Verbindung zum Server möglich.");
      return;
    }
    const promptPreview = String(q.prompt || "").trim();
    const shortPrompt = promptPreview.length > 220 ? `${promptPreview.slice(0, 217)}…` : promptPreview;

    openModal(`
      <div class="stack" style="gap:14px;">
        <div class="row-between">
          <h3>💬 Feedback zu dieser Aufgabe</h3>
          <button class="btn btn-sm" id="fb-close" type="button" aria-label="Schließen">✕</button>
        </div>

        <div class="small" style="padding:10px 12px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);">
          <div class="subtle" style="margin-bottom:4px;">${esc(test.subject_icon || "")} ${esc(test.subject_name || "")} · ${esc(q.topic || "Allgemein")} · ${esc(QTYPE_LABELS[q.qtype] || q.qtype || "")}</div>
          <div style="font-weight:600;">${esc(shortPrompt)}</div>
        </div>

        <div class="field">
          <label for="fb-text">Dein Hinweis (Freitext)</label>
          <textarea class="textarea" id="fb-text" maxlength="2000" style="min-height:110px;" placeholder="Was stimmt nicht oder könnte besser sein? (z. B. Frage unklar, Antwort sollte auch gelten, Tippfehler, Anzeige-Problem …)"></textarea>
        </div>

        <div class="row-between">
          <span class="small subtle">Wird direkt an den Server gesendet.</span>
          <div class="row">
            <button class="btn" id="fb-cancel" type="button">Abbrechen</button>
            <button class="btn btn-primary" id="fb-send" type="button" disabled>Absenden</button>
          </div>
        </div>
      </div>
    `);

    const ta = document.getElementById("fb-text");
    const sendBtn = document.getElementById("fb-send");
    document.getElementById("fb-close").onclick = closeModal;
    document.getElementById("fb-cancel").onclick = closeModal;

    const updateSendState = () => {
      if (sendBtn && ta) sendBtn.disabled = !ta.value.trim();
    };
    if (ta) {
      ta.focus();
      ta.addEventListener("input", updateSendState);
      ta.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && ta.value.trim()) {
          e.preventDefault();
          sendBtn.click();
        }
      });
    }

    if (sendBtn) {
      sendBtn.onclick = async () => {
        const text = (ta?.value || "").trim();
        if (!text) return;
        sendBtn.disabled = true;
        sendBtn.textContent = "Sende …";
        try {
          const res = await fetch("/api/feedback", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              question_id: Number(q.id),
              test_id: Number(test.id),
              feedback_text: text,
              context,
              question_prompt: q.prompt || "",
              qtype: q.qtype || "",
              topic: q.topic || "",
              test_title: test.title || "",
              subject_name: test.subject_name || "",
            }),
          });
          if (!res.ok) {
            let msg = `Fehler ${res.status}`;
            try {
              const errData = await res.json();
              if (errData && errData.detail) msg = errData.detail;
            } catch (_) {}
            throw new Error(msg);
          }
          state.feedbackSentIds.add(Number(q.id));
          closeModal();
          toast("✓ Danke! Dein Feedback wurde gesendet.", "ok");
          if (triggerBtn) {
            triggerBtn.textContent = context === "exam" ? "✓ 💬" : "✓ Feedback gesendet";
            triggerBtn.classList.add("btn-soft");
          }
        } catch (err) {
          if (err instanceof TypeError) {
            state.syncStatus = "offline";
            updateSyncPill();
            toast("Server nicht erreichbar – Feedback konnte nicht gesendet werden.", "bad");
          } else {
            toast(err.message || "Feedback konnte nicht gesendet werden.", "bad");
          }
          sendBtn.disabled = false;
          sendBtn.textContent = "Absenden";
        }
      };
    }
  }

  function reconcileLocalProgressWithBundle(newBundle, prevBundle) {
    const validQuestionIds = new Set(
      Array.isArray(newBundle.all_question_ids)
        ? newBundle.all_question_ids.map(String)
        : (newBundle.tests || []).flatMap((t) => (t.questions || []).map((q) => String(q.id)))
    );
    const validTestIds = new Set(
      Array.isArray(newBundle.all_test_ids)
        ? newBundle.all_test_ids.map(String)
        : (newBundle.tests || []).map((t) => String(t.id))
    );

    // 1) Prune deleted questions & deleted tests from local progress so they vanish from statistics
    let changed = false;
    for (const qid of Object.keys(state.progress.cards || {})) {
      if (!validQuestionIds.has(String(qid))) {
        delete state.progress.cards[qid];
        changed = true;
      }
    }
    for (const tid of Object.keys(state.progress.exams || {})) {
      if (!validTestIds.has(String(tid))) {
        delete state.progress.exams[tid];
        changed = true;
      }
    }
    if (changed) saveProgress();

    // 2) Keep active practice session coherent without interrupting the current question
    if (state.practice && state.practice.test) {
      const freshTest = (newBundle.tests || []).find((t) => Number(t.id) === Number(state.practice.test.id));
      if (freshTest) {
        const freshMap = new Map((freshTest.questions || []).map((q) => [Number(q.id), q]));
        state.practice.test = freshTest;
        const head = state.practice.questions.slice(0, state.practice.index + 1);
        const tail = state.practice.questions
          .slice(state.practice.index + 1)
          .map((q) => freshMap.get(Number(q.id)))
          .filter(Boolean);
        state.practice.questions = head.concat(tail);
        state.practice.results = (state.practice.results || [])
          .filter((r) => freshMap.has(Number(r.question.id)))
          .map((r) => ({ ...r, question: freshMap.get(Number(r.question.id)) }));
      }
    }

    // 3) Compute diff summary vs previous bundle for clear sync feedback
    const diff = { added: 0, removed: 0, updated: 0 };
    if (prevBundle && Array.isArray(prevBundle.tests)) {
      const prevMap = new Map();
      for (const t of prevBundle.tests) {
        for (const q of t.questions || []) prevMap.set(Number(q.id), q);
      }
      const nextMap = new Map();
      for (const t of newBundle.tests || []) {
        for (const q of t.questions || []) nextMap.set(Number(q.id), q);
      }
      for (const [qid, q] of nextMap.entries()) {
        if (!prevMap.has(qid)) diff.added++;
        else {
          const old = prevMap.get(qid);
          if ((q.updated_at && old.updated_at && q.updated_at !== old.updated_at) || q.prompt !== old.prompt) {
            diff.updated++;
          }
        }
      }
      for (const qid of prevMap.keys()) {
        if (!nextMap.has(qid)) diff.removed++;
      }
    }
    return diff;
  }

  async function syncFromServer(showToast = false) {
    state.syncStatus = "syncing";
    updateSyncPill();
    try {
      const fetchUrl = IS_STATIC_MODE
        ? `${BUNDLE_URL}${BUNDLE_URL.includes("?") ? "&" : "?"}v=${Date.now()}`
        : BUNDLE_URL;
      const res = await fetch(fetchUrl, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const prevBundle = state.bundle;
      const bundle = await res.json();
      state.bundle = bundle;
      saveBundleCache(bundle);
      const diff = reconcileLocalProgressWithBundle(bundle, prevBundle);
      state.syncStatus = "ok";
      updateSyncPill();
      if (showToast) {
        const parts = [];
        if (diff.added > 0) parts.push(`+${diff.added} neu`);
        if (diff.updated > 0) parts.push(`${diff.updated} geändert`);
        if (diff.removed > 0) parts.push(`${diff.removed} entfernt`);
        const suffix = parts.length ? ` (${parts.join(", ")})` : "";
        toast(`✓ ${bundle.tests.length} Test(s) synchronisiert${suffix}`, "ok");
      }
      // Only re-render if not mid-practice or mid-exam so we never interrupt active solving
      if (state.view === "dashboard" || state.view === "test_hub") {
        render();
      }
    } catch (_) {
      state.syncStatus = "offline";
      updateSyncPill();
      if (showToast) toast("Server nicht erreichbar – Offline-Modus aktiv");
      if (!state.bundle) render();
    }
  }

  function getTestById(testId) {
    return (state.bundle?.tests || []).find((t) => Number(t.id) === Number(testId)) || null;
  }

  /* ---------- Theme ---------- */

  function initTheme() {
    const saved = localStorage.getItem("lernstudio_theme");
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.setAttribute("data-theme", saved || (prefersDark ? "dark" : "light"));
  }

  function toggleTheme() {
    const curr = document.documentElement.getAttribute("data-theme") || "light";
    const next = curr === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("lernstudio_theme", next);
  }

  /* ---------- Screen Wake Lock (keep display awake during active exercises & exams) ---------- */

  let wakeLockSentinel = null;
  let wakeLockRequestPending = false;

  function shouldKeepScreenAwake() {
    if (document.visibilityState !== "visible") return false;
    if (state.view === "practice" && state.practice && !state.practice.finished) return true;
    if (state.view === "exam" && state.exam) return true;
    return false;
  }

  async function syncWakeLock() {
    if (!("wakeLock" in navigator) || !navigator.wakeLock) return;
    if (shouldKeepScreenAwake()) {
      if (wakeLockSentinel || wakeLockRequestPending) return;
      wakeLockRequestPending = true;
      try {
        const sentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel = sentinel;
        sentinel.addEventListener("release", () => {
          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        });
        if (!shouldKeepScreenAwake() && wakeLockSentinel) {
          const toRelease = wakeLockSentinel;
          wakeLockSentinel = null;
          toRelease.release().catch(() => {});
        }
      } catch (_) {
        // Ignore if blocked by battery saver / browser policy
      } finally {
        wakeLockRequestPending = false;
      }
    } else if (wakeLockSentinel) {
      const toRelease = wakeLockSentinel;
      wakeLockSentinel = null;
      try {
        await toRelease.release();
      } catch (_) {}
    }
  }

  /* ---------- Render Router ---------- */

  function render() {
    syncWakeLock();
    if (!state.bundle) {
      $root.innerHTML =
        state.syncStatus === "offline"
          ? `<div class="card" style="text-align:center;padding:42px;">
               <h3>Keine Verbindung zum Server</h3>
               <p class="muted">Für den allerersten Start wird einmalig eine Verbindung im Heimnetz benötigt, um die Tests herunterzuladen.</p>
               <button class="btn btn-primary" id="retry-first-sync" type="button">↻ Erneut versuchen</button>
             </div>`
          : `<div class="card" style="text-align:center;padding:42px;"><div class="spinner"></div><p class="muted">Lade Tests vom Server …</p></div>`;
      const btn = document.getElementById("retry-first-sync");
      if (btn) btn.onclick = () => syncFromServer(true);
      return;
    }

    switch (state.view) {
      case "dashboard":
        renderDashboard();
        break;
      case "test_hub":
        renderTestHub();
        break;
      case "practice":
        renderPractice();
        break;
      case "exam":
        renderExam();
        break;
      case "exam_report":
        renderExamReport();
        break;
      default:
        renderDashboard();
    }
  }

  /* ---------- VIEW 1: Test Dashboard ---------- */

  function renderDashboard() {
    const tests = state.bundle.tests || [];
    const usedSubjects = [];
    const seenSubj = new Set();
    for (const t of tests) {
      if (!seenSubj.has(t.subject_slug)) {
        seenSubj.add(t.subject_slug);
        usedSubjects.push({ slug: t.subject_slug, name: t.subject_name, icon: t.subject_icon });
      }
    }

    const filtered = tests.filter((t) => state.subjectFilter === "all" || t.subject_slug === state.subjectFilter);

    $root.innerHTML = `
      <div class="row-between" style="margin-bottom:14px;">
        <div>
          <h1 style="font-size:1.5rem;">Meine Tests</h1>
          <p class="small muted" style="margin:2px 0 0;">Dein Lernfortschritt wird direkt auf diesem Gerät gespeichert – du kannst auch offline üben.</p>
        </div>
      </div>

      <div class="filter-bar">
        <button class="filter-pill ${state.subjectFilter === "all" ? "active" : ""}" data-subj="all" type="button">Alle Fächer (${tests.length})</button>
        ${usedSubjects
          .map(
            (s) =>
              `<button class="filter-pill ${state.subjectFilter === s.slug ? "active" : ""}" data-subj="${esc(s.slug)}" type="button">${esc(s.icon)} ${esc(s.name)}</button>`
          )
          .join("")}
      </div>

      ${
        filtered.length === 0
          ? `<div class="card" style="text-align:center;padding:42px;">
               <h3>Noch keine Tests vorhanden</h3>
               <p class="muted">Sobald neue Tests angelegt wurden, tippe oben rechts auf <strong>↻</strong> zum Aktualisieren.</p>
             </div>`
          : `<div class="tests-grid">${filtered.map(renderTestCard).join("")}</div>`
      }
    `;

    document.querySelectorAll(".filter-pill").forEach((btn) => {
      btn.onclick = () => {
        state.subjectFilter = btn.dataset.subj;
        renderDashboard();
      };
    });
    document.querySelectorAll("[data-open-test]").forEach((el) => {
      el.onclick = () => openTestHub(Number(el.dataset.openTest));
    });
    document.querySelectorAll("[data-train-test]").forEach((el) => {
      el.onclick = () => startPractice(Number(el.dataset.trainTest), "smart");
    });
    document.querySelectorAll("[data-exam-test]").forEach((el) => {
      el.onclick = () => startExam(Number(el.dataset.examTest));
    });
  }

  function renderTestCard(t) {
    const m = computeLocalTestMetrics(t);
    const readyCls = progressColorClass(m.readiness_percent);
    const latestExamBadge = m.latest_exam
      ? `<span class="grade-badge grade-${m.latest_exam.grade}">Note ${m.latest_exam.grade} (${Math.round(m.latest_exam.percent)}%)</span>`
      : `<span class="pill">Noch keine Simulation</span>`;

    return `
      <article class="test-card">
        <div class="test-card-stripe" style="background:${esc(t.subject_color)}"></div>
        <div class="test-card-body">
          <div class="row-between">
            <span class="pill" style="background:${esc(t.subject_color)}1a;color:${esc(t.subject_color)}">${esc(t.subject_icon)} ${esc(t.subject_name)}</span>
            ${countdownBadge(t.exam_date)}
          </div>

          <div>
            <div class="test-card-title" data-open-test="${t.id}">${esc(t.title)}</div>
            <div class="small subtle" style="margin-top:3px;">
              ${m.topics.length} Kapitel · ${m.question_count} Aufgaben · ${m.total_points} Punkte${t.grade_level ? ` · ${esc(t.grade_level)}` : ""}
            </div>
          </div>

          <div class="readiness-row">
            <div class="row-between small">
              <span class="muted"><strong>Prüfungsreife</strong></span>
              <strong>${m.readiness_percent}%</strong>
            </div>
            <div class="progress-track"><div class="progress-fill ${readyCls}" style="width:${m.readiness_percent}%"></div></div>
          </div>

          <div class="row-between small">
            <div class="row" style="gap:6px;">
              ${m.due_count > 0 ? `<span class="pill pill-primary">${m.due_count} fällig</span>` : `<span class="pill pill-ok">Alles aktuell</span>`}
              ${m.weak_count > 0 ? `<span class="pill pill-warn">${m.weak_count} Fehler</span>` : ""}
            </div>
            ${latestExamBadge}
          </div>

          <div class="test-card-actions">
            <button class="btn btn-primary btn-sm" data-train-test="${t.id}" type="button" ${m.question_count === 0 ? "disabled" : ""}>Smart üben</button>
            <button class="btn btn-soft btn-sm" data-exam-test="${t.id}" type="button" ${m.question_count === 0 ? "disabled" : ""}>Simulation</button>
            <button class="btn btn-sm" data-open-test="${t.id}" type="button" style="flex:0 0 auto;">Details</button>
          </div>
        </div>
      </article>
    `;
  }

  /* ---------- VIEW 2: Test Hub ---------- */

  function openTestHub(testId) {
    stopExamTimer();
    state.currentTestId = testId;
    state.view = "test_hub";
    render();
  }

  function renderTestHub() {
    const t = getTestById(state.currentTestId);
    if (!t) {
      state.view = "dashboard";
      return renderDashboard();
    }
    const m = computeLocalTestMetrics(t);
    const examHistory = getLocalExamHistory(t.id);
    const readyCls = progressColorClass(m.readiness_percent);

    $root.innerHTML = `
      <div class="row-between" style="margin-bottom:14px;">
        <button class="btn btn-sm" id="hub-back" type="button">← Zur Übersicht</button>
        <div class="row">
          <button class="btn btn-sm" id="hub-print-sheet" type="button" ${m.question_count === 0 ? "disabled" : ""}>🖨️ Arbeitsblatt</button>
          <button class="btn btn-sm" id="hub-print-key" type="button" ${m.question_count === 0 ? "disabled" : ""}>🖨️ Lösungsblatt</button>
          <button class="btn btn-sm" id="hub-reset-local" type="button">↺ Fortschritt zurücksetzen</button>
        </div>
      </div>

      <div class="card">
        <div class="row-between" style="margin-bottom:10px;">
          <span class="pill" style="background:${esc(t.subject_color)}1a;color:${esc(t.subject_color)}">${esc(t.subject_icon)} ${esc(t.subject_name)}</span>
          ${countdownBadge(t.exam_date)}
        </div>
        <h1 style="font-size:1.55rem;">${esc(t.title)}</h1>
        ${t.description ? `<p class="muted" style="margin:6px 0 0;">${esc(t.description)}</p>` : ""}
        <div class="row small subtle" style="margin-top:8px;">
          <span>${m.topics.length} Kapitel</span>
          <span>•</span>
          <span>${m.question_count} Aufgaben</span>
          <span>•</span>
          <span>${m.total_points} Gesamtpunkte</span>
          <span>•</span>
          <span>Zeitlimit Simulation: ${t.time_limit_minutes} Min.</span>
          ${t.grade_level ? `<span>•</span><span>${esc(t.grade_level)}</span>` : ""}
        </div>

        <div style="margin-top:16px;">
          <div class="row-between small" style="margin-bottom:6px;">
            <strong>Prüfungsreife (dieses Gerät)</strong>
            <span><strong>${m.readiness_percent}%</strong> (${m.mastered_count}/${m.question_count} sicher gemeistert)</span>
          </div>
          <div class="progress-track lg"><div class="progress-fill ${readyCls}" style="width:${m.readiness_percent}%"></div></div>
        </div>
      </div>

      <div class="mode-grid">
        <button class="mode-card" id="mode-smart" type="button" ${m.question_count === 0 ? "disabled" : ""}>
          <span class="mode-icon">🧠</span>
          <strong>Smart-Training</strong>
          <p>Repräsentativer Mix aus ${m.topics.length > 1 ? `allen ${m.topics.length} Kapiteln` : "dem Stoff"} (${m.due_count} fällig).</p>
        </button>

        <button class="mode-card" id="mode-weak" type="button" ${m.question_count === 0 ? "disabled" : ""}>
          <span class="mode-icon">🎯</span>
          <strong>Fehler-Training</strong>
          <p>${m.weak_count > 0 ? `${m.weak_count} Schwachstellen gezielt üben, bis sie sicher sitzen.` : "Aktuell keine offenen Fehler – trainiert die niedrigsten Stufen."}</p>
        </button>

        <button class="mode-card" id="mode-quick" type="button" ${m.question_count === 0 ? "disabled" : ""}>
          <span class="mode-icon">⚡</span>
          <strong>5-Minuten-Blitzrunde</strong>
          <p>Bis zu 8 gemischte Aufgaben quer durch die Kapitel für zwischendurch.</p>
        </button>

        <button class="mode-card" id="mode-exam" type="button" ${m.question_count === 0 ? "disabled" : ""}>
          <span class="mode-icon">📝</span>
          <strong>Test-Simulation</strong>
          <p>Repräsentative Auswahl (${computeExamQuestionTarget(t)} von ${m.question_count} Aufgaben) · ${t.time_limit_minutes} Min. · Note 1–5.</p>
        </button>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <div class="row-between" style="margin-bottom:12px;">
          <div>
            <h2 style="font-size:1.18rem;">📖 Kapitel aus dem Stoff (${m.topics.length})</h2>
            <p class="small muted" style="margin:2px 0 0;">Wähle ein Kapitel aus, um gezielt nur die Aufgaben dieses Kapitels zu üben.</p>
          </div>
        </div>
        ${
          m.topics.length === 0
            ? `<p class="muted small">Noch keine Aufgaben vorhanden.</p>`
            : `<div class="chapter-cards-grid">
                ${m.topics
                  .map(
                    (tp) => `
                  <div class="chapter-card">
                    <div class="row-between" style="gap:8px;align-items:flex-start;">
                      <strong style="font-size:0.98rem;line-height:1.3;">📖 ${esc(tp.topic)}</strong>
                      <span class="pill ${tp.mastery_percent >= 80 ? "pill-ok" : tp.mastery_percent >= 45 ? "pill-primary" : ""}"><strong>${tp.mastery_percent}%</strong></span>
                    </div>
                    <div class="progress-track"><div class="progress-fill ${progressColorClass(tp.mastery_percent)}" style="width:${tp.mastery_percent}%"></div></div>
                    <div class="row small subtle" style="gap:6px;">
                      <span>${tp.count} Aufgaben (${tp.mastered_count} sicher)</span>
                      ${tp.due_count > 0 ? `<span class="pill pill-primary">${tp.due_count} fällig</span>` : `<span class="pill pill-ok">Aktuell</span>`}
                      ${tp.weak_count > 0 ? `<span class="pill pill-warn">${tp.weak_count} Fehler</span>` : ""}
                    </div>
                    <div class="row" style="gap:6px;margin-top:2px;">
                      <button class="btn btn-primary btn-sm" data-train-topic="${esc(tp.topic)}" type="button" style="flex:1;">🧠 Kapitel üben</button>
                      ${tp.weak_count > 0 ? `<button class="btn btn-warn btn-sm" data-train-topic-weak="${esc(tp.topic)}" type="button">🎯 Fehler (${tp.weak_count})</button>` : ""}
                      ${tp.count > 15 ? `<button class="btn btn-sm" data-train-topic-all="${esc(tp.topic)}" type="button" title="Alle ${tp.count} Aufgaben dieses Kapitels der Reihe nach durchgehen">Alle (${tp.count})</button>` : ""}
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
        }
      </div>

      <div class="card">
        <h3 style="margin-bottom:10px;">Bisherige Simulationen</h3>
        ${
          examHistory.length === 0
            ? `<p class="muted small">Noch keine Test-Simulation absolviert. Starte deine erste Simulation, um deinen realistischen Leistungsstand zu sehen!</p>`
            : `<div class="stack" style="gap:8px;">
                ${examHistory
                  .map(
                    (ex) => `
                  <div class="row-between" style="padding:10px 12px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);">
                    <div>
                      <div class="small"><strong>${Math.round(ex.percent)}%</strong> · ${ex.earned_points}/${ex.max_points} Pkt.</div>
                      <div class="small subtle">${esc(formatDate(ex.finished_at))} · Dauer ${formatDuration(ex.duration_seconds)}</div>
                    </div>
                    <span class="grade-badge grade-${ex.grade}">Note ${ex.grade} · ${esc(ex.grade_label)}</span>
                  </div>`
                  )
                  .join("")}
              </div>`
        }
      </div>
    `;

    document.getElementById("hub-back").onclick = () => {
      state.view = "dashboard";
      renderDashboard();
    };
    document.getElementById("mode-smart").onclick = () => startPractice(t.id, "smart");
    document.getElementById("mode-weak").onclick = () => startPractice(t.id, "weak");
    document.getElementById("mode-quick").onclick = () => startPractice(t.id, "quick");
    document.getElementById("mode-exam").onclick = () => startExam(t.id);
    document.getElementById("hub-print-sheet").onclick = () => printTestWorksheet(t, false);
    document.getElementById("hub-print-key").onclick = () => printTestWorksheet(t, true);
    document.getElementById("hub-reset-local").onclick = () => {
      if (!confirm("Deinen lokalen Lernfortschritt für diesen Test auf diesem Gerät zurücksetzen?")) return;
      resetLocalTestProgress(t);
      toast("Lernfortschritt zurückgesetzt.", "ok");
      renderTestHub();
    };

    document.querySelectorAll("[data-train-topic]").forEach((btn) => {
      btn.onclick = () => startPractice(t.id, "topic", btn.dataset.trainTopic);
    });
    document.querySelectorAll("[data-train-topic-weak]").forEach((btn) => {
      btn.onclick = () => startPractice(t.id, "topic_weak", btn.dataset.trainTopicWeak);
    });
    document.querySelectorAll("[data-train-topic-all]").forEach((btn) => {
      btn.onclick = () => startPractice(t.id, "topic_all", btn.dataset.trainTopicAll);
    });
  }

  /* ---------- Interactive Question Renderer ---------- */

  function initQuestionUIState(q) {
    const data = q?.data || {};
    if (q.qtype === "multiple_choice") return { selected: null };
    if (q.qtype === "multi_select") return { selected: [] };
    if (q.qtype === "cloze") {
      const count = (String(data.template || "").match(/\{\{[^{}]+\}\}/g) || []).length;
      return { blanks: Array(count).fill("") };
    }
    if (q.qtype === "text_input") return { text: "" };
    if (q.qtype === "matching") {
      const pairs = data.pairs || [];
      return {
        leftItems: pairs.map((p) => p.left),
        rightItems: shuffle(pairs.map((p) => p.right)),
        activeLeft: pairs.length ? pairs[0].left : null,
        map: {},
      };
    }
    if (q.qtype === "ordering") {
      const orig = (data.items || []).slice();
      let shuffled = shuffle(orig);
      if (orig.length > 1 && JSON.stringify(shuffled) === JSON.stringify(orig)) {
        shuffled = orig.slice(1).concat(orig[0]);
      }
      return { items: shuffled };
    }
    if (q.qtype === "flashcard") return { response: "", revealed: false, rating: "" };
    return {};
  }

  function extractUserAnswer(q, uiState) {
    if (q.qtype === "multiple_choice") return uiState.selected;
    if (q.qtype === "multi_select") return uiState.selected;
    if (q.qtype === "cloze") return uiState.blanks;
    if (q.qtype === "text_input") return uiState.text;
    if (q.qtype === "matching") return uiState.map;
    if (q.qtype === "ordering") return uiState.items;
    if (q.qtype === "flashcard") return { rating: uiState.rating, response: uiState.response };
    return null;
  }

  function isAnswerReady(q, uiState, isExamMode) {
    if (q.qtype === "multiple_choice") return uiState.selected !== null;
    if (q.qtype === "multi_select") return uiState.selected.length > 0;
    if (q.qtype === "cloze") return uiState.blanks.some((b) => String(b || "").trim().length > 0);
    if (q.qtype === "text_input") return String(uiState.text || "").trim().length > 0;
    if (q.qtype === "matching") return Object.keys(uiState.map).length > 0;
    if (q.qtype === "ordering") return true;
    if (q.qtype === "flashcard") return isExamMode ? String(uiState.response || "").trim().length > 0 : Boolean(uiState.rating);
    return false;
  }

  function renderQuestionInteractive(container, q, uiState, opts) {
    const { locked = false, evaluation = null, isExamMode = false, onChange = () => {}, onEnterSubmit = null } = opts;
    const letters = ["A", "B", "C", "D", "E", "F", "G", "H"];

    if (q.qtype === "multiple_choice") {
      const options = q.data.options || [];
      container.innerHTML = `<div class="option-list">${options
        .map((opt, idx) => {
          let cls = "option-tile";
          if (locked && evaluation) {
            if (idx === evaluation.details.correct_index) cls += " correct";
            else if (idx === uiState.selected) cls += " wrong";
          } else if (uiState.selected === idx) {
            cls += " selected";
          }
          return `<button class="${cls}" data-mc-idx="${idx}" type="button" ${locked ? "disabled" : ""}>
            <span class="option-key">${letters[idx] || idx + 1}</span>
            <span>${esc(opt)}</span>
          </button>`;
        })
        .join("")}</div>`;
      if (!locked) {
        container.querySelectorAll("[data-mc-idx]").forEach((btn) => {
          btn.onclick = () => {
            uiState.selected = Number(btn.dataset.mcIdx);
            renderQuestionInteractive(container, q, uiState, opts);
            onChange();
          };
        });
      }
      return;
    }

    if (q.qtype === "multi_select") {
      const options = q.data.options || [];
      const correctSet = new Set(evaluation?.details?.correct_indices || []);
      container.innerHTML = `
        <div class="small subtle" style="margin-bottom:8px;">Mehrere Antworten können richtig sein – wähle alle zutreffenden aus:</div>
        <div class="option-list">${options
          .map((opt, idx) => {
            const isSel = uiState.selected.includes(idx);
            let cls = "option-tile";
            if (locked && evaluation) {
              if (correctSet.has(idx)) cls += " correct";
              else if (isSel) cls += " wrong";
            } else if (isSel) {
              cls += " selected";
            }
            return `<button class="${cls}" data-ms-idx="${idx}" type="button" ${locked ? "disabled" : ""}>
              <span class="option-key">${isSel ? "✓" : ""}</span>
              <span>${esc(opt)}</span>
            </button>`;
          })
          .join("")}</div>`;
      if (!locked) {
        container.querySelectorAll("[data-ms-idx]").forEach((btn) => {
          btn.onclick = () => {
            const idx = Number(btn.dataset.msIdx);
            if (uiState.selected.includes(idx)) uiState.selected = uiState.selected.filter((x) => x !== idx);
            else uiState.selected = uiState.selected.concat(idx);
            renderQuestionInteractive(container, q, uiState, opts);
            onChange();
          };
        });
      }
      return;
    }

    if (q.qtype === "cloze") {
      const parts = q.data.template.split(/(\{\{[^{}]+\}\})/g);
      let blankIdx = 0;
      const html = parts
        .map((part) => {
          if (part.startsWith("{{") && part.endsWith("}}")) {
            const idx = blankIdx++;
            const val = uiState.blanks[idx] || "";
            const bRes = evaluation?.details?.blanks?.[idx];
            const cls = locked && bRes ? (bRes.correct ? "cloze-input ok" : "cloze-input bad") : "cloze-input";
            const correction =
              locked && bRes && !bRes.correct ? ` <span class="pill pill-ok" style="vertical-align:middle;">→ ${esc(bRes.expected)}</span>` : "";
            return `<input class="${cls}" data-cloze-idx="${idx}" value="${esc(val)}" placeholder="…" autocomplete="off" ${locked ? "disabled" : ""}>${correction}`;
          }
          return esc(part).replace(/\n/g, "<br>");
        })
        .join("");
      container.innerHTML = `<div class="cloze-box">${html}</div>`;
      if (!locked) {
        container.querySelectorAll("[data-cloze-idx]").forEach((inp) => {
          inp.addEventListener("input", () => {
            uiState.blanks[Number(inp.dataset.clozeIdx)] = inp.value;
            onChange();
          });
          inp.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && onEnterSubmit) onEnterSubmit();
          });
        });
        const firstEmpty = container.querySelector(".cloze-input");
        if (firstEmpty && !uiState.blanks.some(Boolean)) firstEmpty.focus();
      }
      return;
    }

    if (q.qtype === "text_input") {
      const placeholder = q.data.placeholder || "Antwort eingeben …";
      container.innerHTML = `
        <input class="answer-input" id="text-ans-input" value="${esc(uiState.text)}" placeholder="${esc(placeholder)}" autocomplete="off" ${locked ? "disabled" : ""}>
      `;
      const inp = container.querySelector("#text-ans-input");
      if (!locked && inp) {
        inp.focus();
        inp.addEventListener("input", () => {
          uiState.text = inp.value;
          onChange();
        });
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && onEnterSubmit) onEnterSubmit();
        });
      }
      return;
    }

    if (q.qtype === "matching") {
      const leftOrder = uiState.leftItems || [];
      const rightOrder = uiState.rightItems || [];
      const evalPairs = {};
      if (evaluation?.details?.pairs) {
        for (const p of evaluation.details.pairs) evalPairs[p.left] = p;
      }

      if (!locked && (!uiState.activeLeft || !leftOrder.includes(uiState.activeLeft))) {
        uiState.activeLeft = leftOrder.find((l) => !uiState.map[l]) || null;
      }

      const usedRights = new Set(Object.values(uiState.map).filter(Boolean));
      const allPaired = leftOrder.length > 0 && leftOrder.every((l) => Boolean(uiState.map[l]));

      container.innerHTML = `
        ${
          locked
            ? ""
            : `<div class="small subtle" style="margin-bottom:10px;">
                 ${
                   allPaired
                     ? "Alle Paare zugeordnet – tippe auf ein Feld, um es zu ändern."
                     : "Tippe unten auf die passende Antwort für das markierte Feld."
                 }
               </div>`
        }

        <div class="match-slot-list">
          ${leftOrder
            .map((l, i) => {
              const assigned = uiState.map[l] || "";
              const ev = evalPairs[l];
              let cardCls = "match-slot-card";
              if (locked && ev) cardCls += ev.correct ? " ok" : " bad";
              else if (!locked && uiState.activeLeft === l) cardCls += " active";
              else if (assigned) cardCls += " filled";

              let slotHtml = "";
              if (locked && ev) {
                slotHtml = ev.correct
                  ? `<div class="match-slot-filled ok"><span>✅ ${esc(assigned)}</span></div>`
                  : `<div class="match-slot-filled bad"><span>❌ ${assigned ? esc(assigned) : "<em>(nicht zugeordnet)</em>"}</span></div>
                     <div class="match-slot-correction">→ Richtig: <strong>${esc(ev.expected)}</strong></div>`;
              } else if (assigned) {
                slotHtml = `
                  <div class="match-slot-filled">
                    <span>${esc(assigned)}</span>
                    <button class="match-slot-clear" data-match-clear="${i}" type="button" aria-label="Zuordnung entfernen" title="Entfernen">✕</button>
                  </div>`;
              } else if (uiState.activeLeft === l) {
                slotHtml = `<div class="match-slot-empty active">👇 Tippe unten auf die passende Antwort …</div>`;
              } else {
                slotHtml = `<div class="match-slot-empty">Antippen zum Auswählen</div>`;
              }

              return `
                <div class="${cardCls}" data-match-card="${i}" role="button" tabindex="${locked ? "-1" : "0"}">
                  <div class="match-slot-term">
                    <span class="match-slot-num">${i + 1}</span>
                    <span>${esc(l)}</span>
                  </div>
                  ${slotHtml}
                </div>`;
            })
            .join("")}
        </div>

        ${
          locked
            ? ""
            : `<div class="match-chip-tray">
                 <div class="match-chip-tray-label">Antwort-Auswahl</div>
                 <div class="match-chip-pool">
                   ${rightOrder
                     .map((r, i) => {
                       const isUsed = usedRights.has(r);
                       return `<button class="match-chip ${isUsed ? "used" : ""}" data-match-chip="${i}" type="button" ${isUsed ? "disabled" : ""}>${esc(r)}</button>`;
                     })
                     .join("")}
                 </div>
               </div>`
        }
      `;

      if (!locked) {
        const findNextEmpty = (afterIdx) => {
          for (let k = afterIdx + 1; k < leftOrder.length; k++) {
            if (!uiState.map[leftOrder[k]]) return leftOrder[k];
          }
          for (let k = 0; k <= afterIdx; k++) {
            if (!uiState.map[leftOrder[k]]) return leftOrder[k];
          }
          return null;
        };

        container.querySelectorAll("[data-match-clear]").forEach((btn) => {
          btn.onclick = (e) => {
            e.stopPropagation();
            const leftVal = leftOrder[Number(btn.dataset.matchClear)];
            delete uiState.map[leftVal];
            uiState.activeLeft = leftVal;
            renderQuestionInteractive(container, q, uiState, opts);
            onChange();
          };
        });

        container.querySelectorAll("[data-match-card]").forEach((card) => {
          const activate = () => {
            const idx = Number(card.dataset.matchCard);
            const leftVal = leftOrder[idx];
            if (uiState.map[leftVal] && uiState.activeLeft === leftVal) {
              delete uiState.map[leftVal];
              onChange();
            }
            uiState.activeLeft = leftVal;
            renderQuestionInteractive(container, q, uiState, opts);
          };
          card.onclick = activate;
          card.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              activate();
            }
          };
        });

        container.querySelectorAll("[data-match-chip]").forEach((btn) => {
          btn.onclick = () => {
            const rightVal = rightOrder[Number(btn.dataset.matchChip)];
            let targetLeft = uiState.activeLeft;
            if (!targetLeft) {
              targetLeft = leftOrder.find((l) => !uiState.map[l]) || null;
            }
            if (!targetLeft) {
              toast("Tippe zuerst oben auf das Feld, das du ändern möchtest.");
              return;
            }
            for (const k of Object.keys(uiState.map)) {
              if (uiState.map[k] === rightVal) delete uiState.map[k];
            }
            uiState.map[targetLeft] = rightVal;
            const currentIdx = leftOrder.indexOf(targetLeft);
            uiState.activeLeft = findNextEmpty(currentIdx);
            renderQuestionInteractive(container, q, uiState, opts);
            onChange();
          };
        });
      }
      return;
    }

    if (q.qtype === "ordering") {
      const expected = evaluation?.details?.expected || [];
      container.innerHTML = `
        <div class="small subtle" style="margin-bottom:10px;">Bringe die Elemente mit ↑ und ↓ in die richtige Reihenfolge:</div>
        <div class="order-list">
          ${uiState.items
            .map((item, idx) => {
              let cls = "order-item";
              if (locked && expected.length) cls += expected[idx] === item ? " ok" : " bad";
              return `<div class="${cls}">
                <span class="order-num">${idx + 1}</span>
                <span class="order-text">${esc(item)}</span>
                ${
                  locked
                    ? ""
                    : `<div class="order-controls">
                        <button class="btn btn-sm" data-ord-up="${idx}" type="button" ${idx === 0 ? "disabled" : ""} aria-label="Nach oben">↑</button>
                        <button class="btn btn-sm" data-ord-down="${idx}" type="button" ${idx === uiState.items.length - 1 ? "disabled" : ""} aria-label="Nach unten">↓</button>
                      </div>`
                }
              </div>`;
            })
            .join("")}
        </div>
        ${
          locked && evaluation && evaluation.outcome !== "correct"
            ? `<div class="small" style="margin-top:10px;"><strong>Richtige Reihenfolge:</strong><ol style="margin:6px 0 0 18px;">${expected.map((x) => `<li>${esc(x)}</li>`).join("")}</ol></div>`
            : ""
        }
      `;
      if (!locked) {
        container.querySelectorAll("[data-ord-up]").forEach((btn) => {
          btn.onclick = () => {
            const i = Number(btn.dataset.ordUp);
            if (i > 0) {
              [uiState.items[i - 1], uiState.items[i]] = [uiState.items[i], uiState.items[i - 1]];
              renderQuestionInteractive(container, q, uiState, opts);
              onChange();
            }
          };
        });
        container.querySelectorAll("[data-ord-down]").forEach((btn) => {
          btn.onclick = () => {
            const i = Number(btn.dataset.ordDown);
            if (i < uiState.items.length - 1) {
              [uiState.items[i + 1], uiState.items[i]] = [uiState.items[i], uiState.items[i + 1]];
              renderQuestionInteractive(container, q, uiState, opts);
              onChange();
            }
          };
        });
      }
      return;
    }

    if (q.qtype === "flashcard") {
      if (isExamMode) {
        container.innerHTML = `
          <textarea class="textarea" id="fc-exam-text" placeholder="Schreibe hier deine Antwort oder deine wichtigsten Stichpunkte auf …" ${locked ? "disabled" : ""}>${esc(uiState.response)}</textarea>
          <div class="small subtle" style="margin-top:6px;">Bei der Abgabe vergleichst du deine Antwort Schritt für Schritt mit der Musterlösung.</div>
        `;
        const ta = container.querySelector("#fc-exam-text");
        if (!locked && ta) {
          ta.addEventListener("input", () => {
            uiState.response = ta.value;
            onChange();
          });
        }
        return;
      }

      const kp = q.data.key_points || [];
      container.innerHTML = `
        <textarea class="textarea" id="fc-practice-text" style="min-height:84px;" placeholder="Optional: Eigene Antwort kurz aufschreiben oder im Kopf überlegen …" ${locked ? "disabled" : ""}>${esc(uiState.response)}</textarea>
        ${
          !uiState.revealed
            ? `<div style="margin-top:12px;"><button class="btn btn-primary" id="fc-reveal-btn" type="button">Musterlösung aufdecken</button></div>`
            : `<div class="flashcard-solution">
                 <div class="small" style="font-weight:700;margin-bottom:6px;">Musterlösung</div>
                 <div style="white-space:pre-wrap;">${esc(q.data.model_answer)}</div>
                 ${kp.length ? `<div class="small" style="font-weight:700;margin-top:10px;">Wichtige Punkte:</div><ul class="keypoint-list small">${kp.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}
               </div>
               ${
                 locked
                   ? ""
                   : `<div style="margin-top:14px;">
                        <div class="small muted" style="margin-bottom:8px;">Wie sicher hast du diese Aufgabe gewusst?</div>
                        <div class="row">
                          <button class="btn btn-danger" data-fc-rate="unknown" type="button">❌ Noch nicht</button>
                          <button class="btn btn-warn" data-fc-rate="partial" type="button">🟡 Teilweise</button>
                          <button class="btn btn-ok" data-fc-rate="known" type="button">✅ Sicher gewusst</button>
                        </div>
                      </div>`
               }`
        }
      `;
      const ta = container.querySelector("#fc-practice-text");
      if (ta && !locked) {
        ta.addEventListener("input", () => {
          uiState.response = ta.value;
        });
      }
      const revBtn = container.querySelector("#fc-reveal-btn");
      if (revBtn) {
        revBtn.onclick = () => {
          uiState.revealed = true;
          renderQuestionInteractive(container, q, uiState, opts);
        };
      }
      container.querySelectorAll("[data-fc-rate]").forEach((btn) => {
        btn.onclick = () => {
          uiState.rating = btn.dataset.fcRate;
          onChange(true);
        };
      });
    }
  }

  /* ---------- VIEW 3: Practice Mode (100% Local) ---------- */

  function selectChapterBalancedSmart(qs, cap) {
    if (!qs.length) return [];
    const target = Math.min(qs.length, cap || qs.length);

    const scoreQ = (q) => {
      const p = getCardProgress(q.id);
      const bucket =
        p.last_result === "wrong" || p.last_result === "partial"
          ? 0
          : p.box === 0
            ? 1
            : p.is_due
              ? 2
              : 3;
      return { q, bucket, box: p.box, rnd: Math.random() };
    };

    // Group questions by chapter and sort each chapter internally by Spaced Repetition urgency
    const chMap = new Map();
    for (const q of qs) {
      const ch = (q.topic || "Allgemein").trim() || "Allgemein";
      if (!chMap.has(ch)) chMap.set(ch, []);
      chMap.get(ch).push(scoreQ(q));
    }

    const chapters = Array.from(chMap.entries()).map(([topic, items]) => {
      items.sort((a, b) => a.bucket - b.bucket || a.box - b.box || a.rnd - b.rnd);
      const topBucket = items[0].bucket;
      const avgBox = items.reduce((s, it) => s + it.box, 0) / items.length;
      return { topic, items, topBucket, avgBox, rnd: Math.random(), cursor: 0 };
    });

    // Prioritize more urgent chapters first, with random rotation among equally urgent chapters
    chapters.sort((a, b) => a.topBucket - b.topBucket || a.avgBox - b.avgBox || a.rnd - b.rnd);

    // Round-robin across all chapters so no single chapter dominates the round
    const picked = [];
    while (picked.length < target) {
      let progressed = false;
      for (const ch of chapters) {
        if (picked.length >= target) break;
        if (ch.cursor < ch.items.length) {
          picked.push(ch.items[ch.cursor++].q);
          progressed = true;
        }
      }
      if (!progressed) break;
    }

    return shuffle(picked);
  }

  function computeExamQuestionTarget(test) {
    const totalQ = (test?.questions || []).length;
    if (totalQ === 0) return 0;
    const mins = Math.max(5, Number(test.time_limit_minutes || 20));
    // 20 min exam -> 18 questions (0.9 questions / minute), capped at available questions
    const desired = Math.max(1, Math.round((mins * 18) / 20));
    return Math.min(totalQ, desired);
  }

  function buildRepresentativeExamQuestions(test) {
    const qs = (test?.questions || []).slice();
    const target = computeExamQuestionTarget(test);
    if (target <= 0 || qs.length <= target) return qs;

    // Group questions by chapter in natural syllabus order
    const chapters = [];
    const chMap = new Map();
    qs.forEach((q) => {
      const ch = (q.topic || "Allgemein").trim() || "Allgemein";
      if (!chMap.has(ch)) {
        const entry = { topic: ch, questions: [], orderIdx: chapters.length, rnd: Math.random() };
        chMap.set(ch, entry);
        chapters.push(entry);
      }
      chMap.get(ch).questions.push(q);
    });

    const quotas = new Map();
    if (target >= chapters.length) {
      // Guarantee at least 1 question from every chapter, then distribute remaining proportionally
      let remaining = target - chapters.length;
      for (const ch of chapters) quotas.set(ch.topic, 1);

      const totalSurplus = chapters.reduce((s, ch) => s + Math.max(0, ch.questions.length - 1), 0);
      if (remaining > 0 && totalSurplus > 0) {
        const shares = chapters.map((ch) => {
          const cap = Math.max(0, ch.questions.length - 1);
          const exact = (cap / totalSurplus) * remaining;
          const base = Math.min(cap, Math.floor(exact));
          return { ch, cap, base, frac: exact - base, rnd: Math.random() };
        });
        let assigned = 0;
        for (const s of shares) {
          quotas.set(s.ch.topic, (quotas.get(s.ch.topic) || 0) + s.base);
          assigned += s.base;
        }
        let leftover = remaining - assigned;
        shares.sort((a, b) => b.frac - a.frac || b.cap - a.cap || a.rnd - b.rnd);
        for (const s of shares) {
          if (leftover <= 0) break;
          const curr = quotas.get(s.ch.topic) || 0;
          if (curr < s.ch.questions.length) {
            quotas.set(s.ch.topic, curr + 1);
            leftover--;
          }
        }
        // Fallback pass if any rounding edge left slots unassigned
        while (leftover > 0) {
          let addedAny = false;
          for (const ch of chapters) {
            if (leftover <= 0) break;
            const curr = quotas.get(ch.topic) || 0;
            if (curr < ch.questions.length) {
              quotas.set(ch.topic, curr + 1);
              leftover--;
              addedAny = true;
            }
          }
          if (!addedAny) break;
        }
      }
    } else {
      // More chapters than target slots -> pick 1 question from target distinct chapters (favoring larger chapters + variety)
      const ranked = chapters.slice().sort((a, b) => b.questions.length - a.questions.length || a.rnd - b.rnd);
      for (let i = 0; i < target && i < ranked.length; i++) {
        quotas.set(ranked[i].topic, 1);
      }
    }

    // Pick balanced difficulty mix inside each chapter, keeping final exam in natural chapter order
    const selected = [];
    for (const ch of chapters) {
      const need = quotas.get(ch.topic) || 0;
      if (need <= 0) continue;
      const byDiff = [
        shuffle(ch.questions.filter((q) => (q.difficulty || 2) === 1)),
        shuffle(ch.questions.filter((q) => (q.difficulty || 2) === 2)),
        shuffle(ch.questions.filter((q) => (q.difficulty || 2) >= 3)),
      ];
      const chPicked = [];
      let guard = 0;
      while (chPicked.length < need && guard < 100) {
        guard++;
        let took = false;
        for (const tier of byDiff) {
          if (chPicked.length >= need) break;
          if (tier.length > 0) {
            chPicked.push(tier.pop());
            took = true;
          }
        }
        if (!took) break;
      }
      selected.push(...chPicked);
    }

    return selected;
  }

  function buildLocalPracticeQueue(test, mode, topic) {
    let qs = (test.questions || []).slice();
    const smartRank = (list, cap) => {
      const scored = list.map((q) => {
        const p = getCardProgress(q.id);
        const bucket =
          p.last_result === "wrong" || p.last_result === "partial"
            ? 0
            : p.box === 0
              ? 1
              : p.is_due
                ? 2
                : 3;
        return { q, bucket, box: p.box, rnd: Math.random() };
      });
      scored.sort((a, b) => a.bucket - b.bucket || a.box - b.box || a.rnd - b.rnd);
      return (cap ? scored.slice(0, cap) : scored).map((x) => x.q);
    };

    if (topic && (mode === "topic" || mode === "topic_weak" || mode === "topic_all")) {
      const chQs = qs.filter((q) => (q.topic || "Allgemein") === topic);
      if (mode === "topic_all") return chQs;
      if (mode === "topic_weak") {
        const weak = chQs.filter((q) => {
          const p = getCardProgress(q.id);
          return p.last_result === "wrong" || p.last_result === "partial" || (p.wrong_count > 0 && p.box <= 2);
        });
        return weak.length > 0 ? shuffle(weak) : smartRank(chQs, 15);
      }
      return smartRank(chQs, 15);
    }
    if (mode === "weak") {
      const weak = qs.filter((q) => {
        const p = getCardProgress(q.id);
        return p.last_result === "wrong" || p.last_result === "partial" || (p.wrong_count > 0 && p.box <= 2);
      });
      if (weak.length > 0) return selectChapterBalancedSmart(weak, 15);
      return selectChapterBalancedSmart(qs, 15);
    }
    // smart (15) or quick (8) -> always representative across chapters!
    return selectChapterBalancedSmart(qs, mode === "quick" ? 8 : 15);
  }

  function startPractice(testId, mode = "smart", topic = "") {
    const test = getTestById(testId);
    if (!test) return;
    const queue = buildLocalPracticeQueue(test, mode, topic);
    if (queue.length === 0) {
      toast("Keine passenden Aufgaben in diesem Modus gefunden.", "bad");
      return;
    }
    state.currentTestId = test.id;
    state.practice = {
      test,
      mode,
      topic,
      questions: queue,
      index: 0,
      uiState: initQuestionUIState(queue[0]),
      showHint: false,
      submitted: null,
      results: [],
      finished: false,
    };
    state.view = "practice";
    render();
  }

  function renderPractice() {
    syncWakeLock();
    const p = state.practice;
    if (!p) {
      state.view = "dashboard";
      return renderDashboard();
    }

    if (p.finished) {
      const total = p.results.length;
      const correct = p.results.filter((r) => r.outcome === "correct").length;
      const partial = p.results.filter((r) => r.outcome === "partial").length;
      const wrongQs = p.results.filter((r) => r.outcome !== "correct").map((r) => r.question);
      const pct = total ? Math.round((correct / total) * 100) : 0;
      const m = computeLocalTestMetrics(p.test);
      const activeChapterStat = p.topic ? m.topics.find((tp) => tp.topic === p.topic) : null;

      $root.innerHTML = `
        <div class="stage-wrap">
          <div class="card" style="text-align:center;padding:34px 26px;">
            <div style="font-size:2.4rem;margin-bottom:8px;">${pct >= 85 ? "🎯" : pct >= 60 ? "💪" : "📘"}</div>
            <h2>${p.topic ? "Kapitel-Runde abgeschlossen!" : "Runde abgeschlossen!"}</h2>
            <p class="muted">${esc(p.test.title)}${p.topic ? ` · <strong>📖 ${esc(p.topic)}</strong>` : ""}</p>

            <div class="row" style="justify-content:center;gap:16px;margin:22px 0;">
              <div class="card" style="padding:14px 22px;">
                <div class="kpi-label">Richtig</div>
                <div class="kpi-value" style="color:var(--ok);">${correct} / ${total}</div>
              </div>
              <div class="card" style="padding:14px 22px;">
                <div class="kpi-label">Quote</div>
                <div class="kpi-value">${pct}%</div>
              </div>
              <div class="card" style="padding:14px 22px;">
                <div class="kpi-label">${activeChapterStat ? "Kapitel-Fortschritt" : "Prüfungsreife"}</div>
                <div class="kpi-value" style="color:var(--primary);">${activeChapterStat ? activeChapterStat.mastery_percent : m.readiness_percent}%</div>
              </div>
            </div>

            ${partial > 0 ? `<p class="small muted">${partial} Aufgabe(n) teilweise richtig – kommen bald noch einmal dran.</p>` : ""}

            <div class="row" style="justify-content:center;margin-top:20px;">
              ${
                wrongQs.length > 0
                  ? `<button class="btn btn-primary btn-lg" id="prac-retry-wrong" type="button">🎯 ${wrongQs.length} Fehler sofort wiederholen</button>`
                  : `<button class="btn btn-primary btn-lg" id="prac-next-round" type="button">${p.topic ? "📖 Kapitel weiter üben" : "Nächste Runde starten"}</button>`
              }
              <button class="btn btn-soft btn-lg" id="prac-to-exam" type="button">📝 Test simulieren</button>
              <button class="btn btn-lg" id="prac-to-hub" type="button">Zur Kapitel-Übersicht</button>
            </div>
          </div>
        </div>
      `;

      const retryBtn = document.getElementById("prac-retry-wrong");
      if (retryBtn) {
        retryBtn.onclick = () => {
          const freshTest = getTestById(p.test.id) || p.test;
          const freshMap = new Map((freshTest.questions || []).map((fq) => [Number(fq.id), fq]));
          const liveWrongQs = wrongQs.map((wq) => freshMap.get(Number(wq.id))).filter(Boolean);
          if (!liveWrongQs.length) {
            toast("Diese Aufgaben wurden inzwischen aktualisiert – starte eine neue Runde.");
            startPractice(freshTest.id, p.mode, p.topic);
            return;
          }
          state.practice = {
            ...p,
            test: freshTest,
            questions: liveWrongQs,
            index: 0,
            uiState: initQuestionUIState(liveWrongQs[0]),
            showHint: false,
            submitted: null,
            results: [],
            finished: false,
          };
          renderPractice();
        };
      }
      const nextBtn = document.getElementById("prac-next-round");
      if (nextBtn) nextBtn.onclick = () => startPractice(p.test.id, p.mode, p.topic);
      document.getElementById("prac-to-exam").onclick = () => startExam(p.test.id);
      document.getElementById("prac-to-hub").onclick = () => openTestHub(p.test.id);
      return;
    }

    const q = p.questions[p.index];
    const pct = Math.round(((p.index + (p.submitted ? 1 : 0)) / p.questions.length) * 100);
    const diffDots = "●".repeat(q.difficulty || 2) + "○".repeat(3 - (q.difficulty || 2));
    const boxLevel = p.submitted ? p.submitted.box : getCardProgress(q.id).box;

    $root.innerHTML = `
      <div class="stage-wrap">
        <div class="row-between" style="margin-bottom:12px;">
          <button class="btn btn-sm" id="prac-exit" type="button">← Beenden</button>
          <div class="small muted" style="text-align:center;">
            <strong>${esc(p.test.subject_icon)} ${esc(p.test.title)}</strong>
            ${p.topic ? `<span class="pill pill-primary" style="margin-left:6px;">📖 ${esc(p.topic)}</span>` : ""}
          </div>
          <span class="pill pill-primary">Aufgabe ${p.index + 1} / ${p.questions.length}</span>
        </div>

        <div class="progress-track" style="margin-bottom:18px;">
          <div class="progress-fill" style="width:${pct}%"></div>
        </div>

        <div class="question-card">
          <div class="row-between">
            <div class="row" style="gap:6px;">
              <span class="pill">${esc(q.topic)}</span>
              <span class="pill">${esc(QTYPE_LABELS[q.qtype] || q.qtype)}</span>
            </div>
            <div class="row small subtle" style="gap:8px;">
              <span title="Schwierigkeit">${diffDots}</span>
              <span class="pill" title="Lernstufe (Spaced Repetition)">Stufe ${boxLevel}/5</span>
            </div>
          </div>

          <div class="question-prompt">${esc(q.prompt)}</div>
          <div id="prac-interactive"></div>

          ${
            !p.submitted && q.hint
              ? p.showHint
                ? `<div class="hint-box">💡 <strong>Tipp:</strong> ${esc(q.hint)}</div>`
                : `<div style="margin-top:14px;"><button class="btn btn-sm" id="prac-hint-btn" type="button">💡 Tipp anzeigen</button></div>`
              : ""
          }

          ${
            p.submitted
              ? `<div class="feedback-box ${p.submitted.evaluation.outcome}">
                   <div class="row-between">
                     <strong>${
                       p.submitted.evaluation.outcome === "correct"
                         ? "✅ Richtig!"
                         : p.submitted.evaluation.outcome === "partial"
                           ? "🟡 Teilweise richtig"
                           : "❌ Noch nicht ganz"
                     }</strong>
                     <span class="pill pill-primary">Lernstufe ${p.submitted.box}/5</span>
                   </div>
                   <p style="margin:6px 0 0;">${esc(p.submitted.evaluation.feedback)}</p>
                   ${
                     q.explanation
                       ? p.submitted.evaluation.outcome !== "correct"
                         ? `<div class="explanation-box">
                              <div class="explanation-title">💡 Erklärung</div>
                              <div style="white-space:pre-wrap;">${esc(q.explanation)}</div>
                            </div>`
                         : `<details class="small muted" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);">
                              <summary style="cursor:pointer;font-weight:600;">💡 Erklärung anzeigen</summary>
                              <div style="margin-top:6px;white-space:pre-wrap;color:var(--text);">${esc(q.explanation)}</div>
                            </details>`
                       : ""
                   }
                 </div>`
              : ""
          }

          <div class="row-between" style="margin-top:20px;padding-top:16px;border-top:1px solid var(--border);">
            <div class="row" style="gap:8px;">
              <span class="small subtle">${q.points} ${q.points === 1 ? "Punkt" : "Punkte"}</span>
              <button
                class="btn btn-sm ${state.feedbackSentIds.has(Number(q.id)) ? "btn-soft" : ""} ${canSendFeedback() ? "" : "hidden"}"
                id="prac-feedback-btn"
                data-online-only="1"
                type="button"
                title="Feedback zu dieser Frage an den Server senden"
              >
                ${state.feedbackSentIds.has(Number(q.id)) ? "✓ Feedback gesendet" : "💬 Feedback"}
              </button>
            </div>
            <div>
              ${
                p.submitted
                  ? `<button class="btn btn-primary btn-lg" id="prac-next" type="button">${p.index + 1 < p.questions.length ? "Weiter →" : "Auswertung ansehen →"}</button>`
                  : q.qtype === "flashcard"
                    ? `<span class="small muted">Aufdecken & selbst bewerten</span>`
                    : `<button class="btn btn-primary btn-lg" id="prac-check" type="button" ${isAnswerReady(q, p.uiState, false) ? "" : "disabled"}>Antwort prüfen</button>`
              }
            </div>
          </div>
        </div>
      </div>
    `;

    const submitCurrent = () => {
      if (p.submitted) return;
      const ans = extractUserAnswer(q, p.uiState);
      const evaluation = evaluateAnswerLocal(q, ans);
      const prog = recordLocalReview(q.id, evaluation.outcome, p.test.exam_date);
      p.submitted = { evaluation, box: prog.box };
      p.results.push({ question: q, outcome: evaluation.outcome });
      renderPractice();
    };

    renderQuestionInteractive(document.getElementById("prac-interactive"), q, p.uiState, {
      locked: Boolean(p.submitted),
      evaluation: p.submitted?.evaluation || null,
      isExamMode: false,
      onChange: (autoSubmit = false) => {
        if (autoSubmit) {
          submitCurrent();
          return;
        }
        const checkBtn = document.getElementById("prac-check");
        if (checkBtn) checkBtn.disabled = !isAnswerReady(q, p.uiState, false);
      },
      onEnterSubmit: () => {
        if (isAnswerReady(q, p.uiState, false)) submitCurrent();
      },
    });

    document.getElementById("prac-exit").onclick = () => openTestHub(p.test.id);
    const fbBtn = document.getElementById("prac-feedback-btn");
    if (fbBtn) {
      fbBtn.onclick = () => openQuestionFeedbackModal(p.test, q, "practice", fbBtn);
    }
    const hintBtn = document.getElementById("prac-hint-btn");
    if (hintBtn) {
      hintBtn.onclick = () => {
        p.showHint = true;
        renderPractice();
      };
    }
    const checkBtn = document.getElementById("prac-check");
    if (checkBtn) checkBtn.onclick = submitCurrent;

    const nextBtn = document.getElementById("prac-next");
    if (nextBtn) {
      nextBtn.focus();
      nextBtn.onclick = () => {
        if (p.index + 1 < p.questions.length) {
          p.index++;
          p.uiState = initQuestionUIState(p.questions[p.index]);
          p.showHint = false;
          p.submitted = null;
          renderPractice();
        } else {
          p.finished = true;
          renderPractice();
        }
      };
    }
  }

  /* ---------- VIEW 4: Exam Simulation (100% Local) ---------- */

  function startExam(testId) {
    const test = getTestById(testId);
    if (!test || !test.questions || test.questions.length === 0) {
      toast("Dieser Test enthält noch keine Aufgaben.", "bad");
      return;
    }
    stopExamTimer();
    const examQuestions = buildRepresentativeExamQuestions(test);
    const uiStates = {};
    for (const q of examQuestions) uiStates[q.id] = initQuestionUIState(q);
    state.currentTestId = test.id;
    state.exam = {
      test,
      questions: examQuestions,
      index: 0,
      uiStates,
      flagged: new Set(),
      startEpoch: Date.now(),
      totalSeconds: (test.time_limit_minutes || 20) * 60,
      hideTimer: false,
      selfGradingStep: false,
    };
    state.view = "exam";
    render();

    state.examTimerInterval = setInterval(() => {
      if (!state.exam || state.view !== "exam" || state.exam.selfGradingStep) return;
      const elapsed = Math.floor((Date.now() - state.exam.startEpoch) / 1000);
      const rem = Math.max(0, state.exam.totalSeconds - elapsed);
      const el = document.getElementById("exam-timer-label");
      if (el) {
        el.textContent = state.exam.hideTimer ? "Timer ausgeblendet" : `⏱️ ${formatDuration(rem)}`;
        el.classList.toggle("pill-bad", rem <= 120 && !state.exam.hideTimer);
      }
    }, 1000);
  }

  function renderExam() {
    syncWakeLock();
    const ex = state.exam;
    if (!ex) {
      state.view = "dashboard";
      return renderDashboard();
    }

    if (ex.selfGradingStep) {
      const flashcards = ex.questions.filter((q) => q.qtype === "flashcard");
      const allRated = flashcards.every((q) => Boolean(ex.uiStates[q.id].rating));
      $root.innerHTML = `
        <div class="stage-wrap">
          <div class="card">
            <h2>Selbst-Korrektur der offenen Aufgaben</h2>
            <p class="muted small">Vergleiche deine Antwort ehrlich mit der Musterlösung, bevor die Gesamtnote berechnet wird.</p>
            <div class="stack" style="margin-top:16px;">
              ${flashcards
                .map((q, idx) => {
                  const st = ex.uiStates[q.id];
                  const kp = q.data.key_points || [];
                  return `
                    <div class="question-preview-item">
                      <div class="row-between small">
                        <strong>Offene Aufgabe ${idx + 1} · ${esc(q.topic)}</strong>
                        <span>${q.points} Punkte</span>
                      </div>
                      <div>${esc(q.prompt)}</div>
                      <div class="small" style="padding:10px;border-radius:8px;background:var(--surface);border:1px solid var(--border);">
                        <strong>Deine Antwort:</strong><br>${st.response ? esc(st.response) : "<em class='subtle'>(Keine Antwort eingegeben)</em>"}
                      </div>
                      <div class="flashcard-solution" style="margin-top:4px;">
                        <strong class="small">Musterlösung:</strong>
                        <div class="small" style="white-space:pre-wrap;">${esc(q.data.model_answer)}</div>
                        ${kp.length ? `<ul class="keypoint-list small">${kp.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}
                      </div>
                      <div class="row" style="margin-top:6px;">
                        <button class="btn btn-sm ${st.rating === "unknown" ? "btn-danger" : ""}" data-sg-qid="${q.id}" data-sg-val="unknown" type="button">❌ Nicht erreicht (0 Pkt.)</button>
                        <button class="btn btn-sm ${st.rating === "partial" ? "btn-warn" : ""}" data-sg-qid="${q.id}" data-sg-val="partial" type="button">🟡 Teilweise (50%)</button>
                        <button class="btn btn-sm ${st.rating === "known" ? "btn-ok" : ""}" data-sg-qid="${q.id}" data-sg-val="known" type="button">✅ Voll erreicht (100%)</button>
                      </div>
                    </div>`;
                })
                .join("")}
            </div>
            <div class="row-between" style="margin-top:20px;">
              <button class="btn" id="sg-back" type="button">← Zurück zum Test</button>
              <button class="btn btn-primary btn-lg" id="sg-finish" type="button" ${allRated ? "" : "disabled"}>Note jetzt berechnen →</button>
            </div>
          </div>
        </div>
      `;
      document.querySelectorAll("[data-sg-qid]").forEach((btn) => {
        btn.onclick = () => {
          ex.uiStates[Number(btn.dataset.sgQid)].rating = btn.dataset.sgVal;
          renderExam();
        };
      });
      document.getElementById("sg-back").onclick = () => {
        ex.selfGradingStep = false;
        renderExam();
      };
      document.getElementById("sg-finish").onclick = finalizeExamLocally;
      return;
    }

    const q = ex.questions[ex.index];
    const uiState = ex.uiStates[q.id];
    const elapsed = Math.floor((Date.now() - ex.startEpoch) / 1000);
    const rem = Math.max(0, ex.totalSeconds - elapsed);
    const answeredCount = ex.questions.filter((item) => isAnswerReady(item, ex.uiStates[item.id], true)).length;

    $root.innerHTML = `
      <div class="stage-wrap">
        <div class="row-between" style="margin-bottom:12px;">
          <button class="btn btn-sm" id="exam-abort" type="button">✕ Abbrechen</button>
          <div class="small"><strong>📝 ${esc(ex.test.title)}</strong></div>
          <div class="row">
            <button class="pill ${rem <= 120 && !ex.hideTimer ? "pill-bad" : "pill-primary"}" id="exam-timer-label" style="border:none;cursor:pointer;" title="Klicken zum Ein-/Ausblenden">
              ${ex.hideTimer ? "Timer ausgeblendet" : `⏱️ ${formatDuration(rem)}`}
            </button>
            <button class="btn btn-primary btn-sm" id="exam-submit-top" type="button">Abgeben (${answeredCount}/${ex.questions.length})</button>
          </div>
        </div>

        <div class="exam-nav-pills">
          ${ex.questions
            .map((item, idx) => {
              const cls = [
                "exam-pill",
                idx === ex.index ? "current" : "",
                isAnswerReady(item, ex.uiStates[item.id], true) ? "answered" : "",
                ex.flagged.has(item.id) ? "flagged" : "",
              ].join(" ");
              return `<button class="${cls}" data-exam-jump="${idx}" type="button">${idx + 1}</button>`;
            })
            .join("")}
        </div>

        <div class="question-card">
          <div class="row-between">
            <div class="row" style="gap:6px;">
              <span class="pill">Aufgabe ${ex.index + 1} / ${ex.questions.length}</span>
              <span class="pill">${esc(q.topic)}</span>
              <span class="pill">${q.points} ${q.points === 1 ? "Punkt" : "Punkte"}</span>
            </div>
            <div class="row" style="gap:6px;">
              <button
                class="btn btn-sm ${state.feedbackSentIds.has(Number(q.id)) ? "btn-soft" : ""} ${canSendFeedback() ? "" : "hidden"}"
                id="exam-feedback-btn"
                data-online-only="1"
                type="button"
                title="Feedback zu dieser Frage senden"
              >
                ${state.feedbackSentIds.has(Number(q.id)) ? "✓ 💬" : "💬 Feedback"}
              </button>
              <button class="btn btn-sm ${ex.flagged.has(q.id) ? "btn-warn" : ""}" id="exam-flag" type="button">
                ${ex.flagged.has(q.id) ? "🚩 Markiert" : "🚩 Merken"}
              </button>
            </div>
          </div>

          <div class="question-prompt">${esc(q.prompt)}</div>
          <div id="exam-interactive"></div>

          <div class="row-between" style="margin-top:22px;padding-top:16px;border-top:1px solid var(--border);">
            <button class="btn" id="exam-prev" type="button" ${ex.index === 0 ? "disabled" : ""}>← Zurück</button>
            ${
              ex.index + 1 < ex.questions.length
                ? `<button class="btn btn-primary" id="exam-next" type="button">Nächste Aufgabe →</button>`
                : `<button class="btn btn-primary" id="exam-submit-bottom" type="button">Test abgeben & auswerten ✓</button>`
            }
          </div>
        </div>
      </div>
    `;

    renderQuestionInteractive(document.getElementById("exam-interactive"), q, uiState, {
      locked: false,
      evaluation: null,
      isExamMode: true,
      onChange: () => {
        const pill = document.querySelector(`[data-exam-jump="${ex.index}"]`);
        if (pill) pill.classList.toggle("answered", isAnswerReady(q, uiState, true));
      },
    });

    document.getElementById("exam-timer-label").onclick = () => {
      ex.hideTimer = !ex.hideTimer;
      renderExam();
    };
    document.getElementById("exam-abort").onclick = () => {
      if (confirm("Test-Simulation wirklich abbrechen?")) {
        stopExamTimer();
        openTestHub(ex.test.id);
      }
    };
    document.getElementById("exam-flag").onclick = () => {
      if (ex.flagged.has(q.id)) ex.flagged.delete(q.id);
      else ex.flagged.add(q.id);
      renderExam();
    };
    const examFbBtn = document.getElementById("exam-feedback-btn");
    if (examFbBtn) {
      examFbBtn.onclick = () => openQuestionFeedbackModal(ex.test, q, "exam", examFbBtn);
    }
    document.querySelectorAll("[data-exam-jump]").forEach((btn) => {
      btn.onclick = () => {
        ex.index = Number(btn.dataset.examJump);
        renderExam();
      };
    });
    document.getElementById("exam-prev").onclick = () => {
      if (ex.index > 0) {
        ex.index--;
        renderExam();
      }
    };
    const nextBtn = document.getElementById("exam-next");
    if (nextBtn) {
      nextBtn.onclick = () => {
        ex.index++;
        renderExam();
      };
    }

    const triggerSubmit = () => {
      const unanswered = ex.questions.filter((item) => !isAnswerReady(item, ex.uiStates[item.id], true)).length;
      if (unanswered > 0 && !confirm(`Du hast noch ${unanswered} unbeantwortete Aufgabe(n). Trotzdem abgeben?`)) {
        return;
      }
      if (ex.questions.some((item) => item.qtype === "flashcard")) {
        ex.selfGradingStep = true;
        renderExam();
      } else {
        finalizeExamLocally();
      }
    };
    document.getElementById("exam-submit-top").onclick = triggerSubmit;
    const subBottom = document.getElementById("exam-submit-bottom");
    if (subBottom) subBottom.onclick = triggerSubmit;
  }

  function finalizeExamLocally() {
    const ex = state.exam;
    if (!ex) return;
    stopExamTimer();
    const durationSec = Math.floor((Date.now() - ex.startEpoch) / 1000);

    let earnedTotal = 0;
    let maxTotal = 0;
    const answers = [];
    const topicStats = {};

    const freshTest = getTestById(ex.test.id);
    const liveQIds = freshTest ? new Set((freshTest.questions || []).map((fq) => Number(fq.id))) : null;

    for (const q of ex.questions) {
      const uAns = extractUserAnswer(q, ex.uiStates[q.id]);
      const ev = evaluateAnswerLocal(q, uAns);
      earnedTotal += ev.earned_points;
      maxTotal += ev.max_points;
      if (!liveQIds || liveQIds.has(Number(q.id))) {
        recordLocalReview(q.id, ev.outcome, ex.test.exam_date);
      }

      const tname = q.topic || "Allgemein";
      if (!topicStats[tname]) topicStats[tname] = { topic: tname, earned: 0, max: 0, total_q: 0, correct_q: 0 };
      topicStats[tname].earned += ev.earned_points;
      topicStats[tname].max += ev.max_points;
      topicStats[tname].total_q++;
      if (ev.outcome === "correct") topicStats[tname].correct_q++;

      answers.push({
        question_id: q.id,
        qtype: q.qtype,
        topic: tname,
        prompt: q.prompt,
        explanation: q.explanation,
        evaluation: ev,
      });
    }

    const percent = Math.round((earnedTotal / Math.max(0.01, maxTotal)) * 1000) / 10;
    const g = calculateAustrianGrade(percent, ex.test.grading_scale);
    const topicBreakdown = Object.values(topicStats)
      .sort((a, b) => a.earned / Math.max(0.01, a.max) - b.earned / Math.max(0.01, b.max))
      .map((ts) => ({
        topic: ts.topic,
        earned_points: Math.round(ts.earned * 100) / 100,
        max_points: Math.round(ts.max * 100) / 100,
        percent: Math.round((ts.earned / Math.max(0.01, ts.max)) * 1000) / 10,
        correct_q: ts.correct_q,
        total_q: ts.total_q,
      }));

    const attempt = {
      id: Date.now(),
      finished_at: new Date().toISOString(),
      duration_seconds: durationSec,
      earned_points: Math.round(earnedTotal * 100) / 100,
      max_points: Math.round(maxTotal * 100) / 100,
      percent,
      grade: g.grade,
      grade_label: g.label,
      topic_breakdown: topicBreakdown,
    };
    saveLocalExamAttempt(ex.test.id, attempt);
    const metrics = computeLocalTestMetrics(ex.test);

    state.examReport = { test: ex.test, report: { ...attempt, answers, metrics } };
    state.view = "exam_report";
    render();
  }

  function renderExamReport() {
    const wrap = state.examReport;
    if (!wrap) {
      state.view = "dashboard";
      return renderDashboard();
    }
    const { test, report } = wrap;
    const wrongCount = report.answers.filter((a) => a.evaluation.outcome !== "correct").length;

    $root.innerHTML = `
      <div class="stage-wrap">
        <div class="card" style="text-align:center;padding:30px 24px;margin-bottom:18px;">
          <div class="small muted">${esc(test.subject_icon)} ${esc(test.subject_name)} · ${esc(test.title)}</div>
          <div style="margin:14px 0 8px;">
            <span class="grade-badge xl grade-${report.grade}">Note ${report.grade} · ${esc(report.grade_label)}</span>
          </div>
          <div class="row" style="justify-content:center;gap:14px;margin-top:12px;">
            <span class="pill pill-primary"><strong>${report.percent}%</strong> (${report.earned_points} / ${report.max_points} Punkte)</span>
            <span class="pill">⏱️ Dauer: ${formatDuration(report.duration_seconds)}</span>
            <span class="pill pill-ok">Prüfungsreife: ${report.metrics.readiness_percent}%</span>
          </div>

          <div class="row" style="justify-content:center;margin-top:20px;">
            ${
              wrongCount > 0
                ? `<button class="btn btn-primary btn-lg" id="rep-train-weak" type="button">🎯 ${wrongCount} Fehler jetzt gezielt üben</button>`
                : `<button class="btn btn-ok btn-lg" id="rep-retry" type="button">Perfekt! Noch eine Simulation</button>`
            }
            <button class="btn btn-lg" id="rep-hub" type="button">Zur Test-Übersicht</button>
          </div>
        </div>

        <div class="card" style="margin-bottom:18px;">
          <h3 style="margin-bottom:12px;">Auswertung nach Kapiteln</h3>
          ${report.topic_breakdown
            .map(
              (tb) => `
            <div class="topic-row">
              <div class="topic-info">
                <div class="row-between small" style="margin-bottom:5px;">
                  <strong>📖 ${esc(tb.topic)}</strong>
                  <span>${tb.percent}% (${tb.earned_points}/${tb.max_points} Pkt.)</span>
                </div>
                <div class="progress-track"><div class="progress-fill ${progressColorClass(tb.percent)}" style="width:${tb.percent}%"></div></div>
              </div>
              <div class="row" style="gap:6px;">
                <span class="pill ${tb.percent >= 80 ? "pill-ok" : tb.percent >= 55 ? "pill-warn" : "pill-bad"}">
                  ${tb.percent >= 80 ? "Sitzt" : tb.percent >= 55 ? "Festigen" : "Üben"}
                </span>
                <button class="btn btn-sm" data-rep-train-ch="${esc(tb.topic)}" type="button">Üben</button>
              </div>
            </div>`
            )
            .join("")}
        </div>

        <div class="card">
          <h3 style="margin-bottom:12px;">Aufgaben-Rückblick</h3>
          <div class="stack" style="gap:10px;">
            ${report.answers
              .map(
                (a, idx) => `
              <div class="feedback-box ${a.evaluation.outcome}" style="margin-top:0;">
                <div class="row-between small">
                  <strong>#${idx + 1} · ${esc(a.topic)}</strong>
                  <div class="row" style="gap:8px;">
                    <span><strong>${a.evaluation.earned_points} / ${a.evaluation.max_points} Pkt.</strong></span>
                    <button
                      class="btn btn-sm ${state.feedbackSentIds.has(Number(a.question_id)) ? "btn-soft" : ""} ${canSendFeedback() ? "" : "hidden"}"
                      data-rep-fb="${idx}"
                      data-online-only="1"
                      type="button"
                      title="Feedback zu dieser Aufgabe senden"
                    >
                      ${state.feedbackSentIds.has(Number(a.question_id)) ? "✓ Feedback gesendet" : "💬 Feedback"}
                    </button>
                  </div>
                </div>
                <div style="margin:6px 0;font-weight:600;">${esc(a.prompt)}</div>
                <div class="small">${esc(a.evaluation.feedback)}</div>
                ${
                  a.explanation
                    ? a.evaluation.outcome !== "correct"
                      ? `<div class="explanation-box" style="margin-top:8px;"><div class="explanation-title">💡 Erklärung</div><div class="small" style="white-space:pre-wrap;">${esc(a.explanation)}</div></div>`
                      : `<div class="small muted" style="margin-top:6px;"><strong>Erklärung:</strong> ${esc(a.explanation)}</div>`
                    : ""
                }
              </div>`
              )
              .join("")}
          </div>
        </div>
      </div>
    `;

    const weakBtn = document.getElementById("rep-train-weak");
    if (weakBtn) weakBtn.onclick = () => startPractice(test.id, "weak");
    const retryBtn = document.getElementById("rep-retry");
    if (retryBtn) retryBtn.onclick = () => startExam(test.id);
    document.getElementById("rep-hub").onclick = () => openTestHub(test.id);
    document.querySelectorAll("[data-rep-train-ch]").forEach((btn) => {
      btn.onclick = () => startPractice(test.id, "topic", btn.dataset.repTrainCh);
    });
    document.querySelectorAll("[data-rep-fb]").forEach((btn) => {
      btn.onclick = () => {
        const a = report.answers[Number(btn.dataset.repFb)];
        if (!a) return;
        const fullQ = (test.questions || []).find((x) => Number(x.id) === Number(a.question_id)) || {
          id: a.question_id,
          qtype: a.qtype,
          topic: a.topic,
          prompt: a.prompt,
        };
        openQuestionFeedbackModal(test, fullQ, "exam_report", btn);
      };
    });
  }

  /* ---------- Print Worksheet ---------- */

  function printTestWorksheet(test, withSolutions) {
    const qs = test.questions || [];
    const totalPoints = qs.reduce((s, q) => s + Number(q.points || 1), 0);
    const renderPrintQ = (q, i) => {
      let body = "";
      let sol = "";
      if (q.qtype === "multiple_choice" || q.qtype === "multi_select") {
        body = `<ul style="list-style:none;padding-left:10px;margin:6px 0;">${(q.data.options || []).map((o) => `<li>☐ ${esc(o)}</li>`).join("")}</ul>`;
        sol = q.qtype === "multiple_choice" ? (q.data.options || [])[q.data.correct_index] || "" : (q.data.correct_indices || []).map((idx) => (q.data.options || [])[idx]).join("; ");
      } else if (q.qtype === "cloze") {
        body = `<p style="margin:6px 0;">${esc(q.data.template).replace(/\{\{[^{}]+\}\}/g, "________________")}</p>`;
        sol = q.data.template.replace(/\{\{([^{}]+)\}\}/g, (_, g) => `[${g.split("|")[0]}]`);
      } else if (q.qtype === "text_input") {
        body = `<div class="print-line"></div>`;
        sol = (q.data.accepted_answers || []).join(" / ");
      } else if (q.qtype === "matching") {
        const pairs = q.data.pairs || [];
        const rights = shuffle(pairs.map((p) => p.right));
        body = `<table style="width:100%;border-collapse:collapse;margin:6px 0;">${pairs
          .map((p, idx) => `<tr><td style="padding:3px 8px;width:48%;">${idx + 1}. ${esc(p.left)}</td><td style="padding:3px 8px;">☐ ${esc(rights[idx])}</td></tr>`)
          .join("")}</table>`;
        sol = pairs.map((p) => `${p.left} → ${p.right}`).join(" | ");
      } else if (q.qtype === "ordering") {
        const shuffled = shuffle(q.data.items || []);
        body = `<ul style="list-style:none;padding-left:10px;margin:6px 0;">${shuffled.map((it) => `<li>( __ ) ${esc(it)}</li>`).join("")}</ul>`;
        sol = (q.data.items || []).map((it, idx) => `${idx + 1}. ${it}`).join(" → ");
      } else if (q.qtype === "flashcard") {
        body = `<div class="print-line"></div><div class="print-line"></div><div class="print-line"></div>`;
        sol = q.data.model_answer || "";
      }

      return `
        <div class="print-q">
          <div><strong>${i + 1}. ${esc(q.prompt)}</strong> <span style="float:right;font-size:9pt;">(${q.points} Pkt. · ${esc(q.topic)})</span></div>
          ${body}
          ${withSolutions ? `<div class="print-solution"><strong>Lösung:</strong> ${esc(sol)}${q.explanation ? `<br><em>Merksatz: ${esc(q.explanation)}</em>` : ""}</div>` : ""}
        </div>`;
    };

    $printArea.innerHTML = `
      <div class="print-header">
        <div>
          <div style="font-size:9.5pt;">${esc(test.subject_name)} ${withSolutions ? "· LÖSUNGSBLATT" : "· ÜBUNGSBLATT"}</div>
          <h1 style="font-size:16pt;margin:4px 0 0;">${esc(test.title)}</h1>
        </div>
        <div style="text-align:right;font-size:9.5pt;">
          <div>Name: _______________________</div>
          <div>Punkte: _____ / ${totalPoints}</div>
        </div>
      </div>
      ${qs.map(renderPrintQ).join("")}
    `;
    window.print();
  }

  /* ---------- Global Bindings & Boot ---------- */

  document.getElementById("brand-home").onclick = () => {
    stopExamTimer();
    state.view = "dashboard";
    render();
  };
  document.getElementById("theme-toggle").onclick = toggleTheme;
  document.getElementById("sync-btn").onclick = () => syncFromServer(true);

  window.addEventListener("online", () => syncFromServer(false));
  window.addEventListener("offline", () => {
    state.syncStatus = "offline";
    updateSyncPill();
  });
  document.addEventListener("visibilitychange", () => syncWakeLock());
  window.addEventListener("pagehide", () => syncWakeLock());

  document.addEventListener("keydown", (e) => {
    if (isModalOpen()) {
      if (e.key === "Escape") closeModal();
      return;
    }
    if (state.view !== "practice" || !state.practice || state.practice.finished) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    const p = state.practice;
    const q = p.questions[p.index];
    if (!p.submitted && q.qtype === "multiple_choice" && ["1", "2", "3", "4", "5", "6"].includes(e.key)) {
      const idx = Number(e.key) - 1;
      if (idx < (q.data.options || []).length) {
        p.uiState.selected = idx;
        renderPractice();
      }
    } else if (e.key === "Enter") {
      if (p.submitted) {
        const nextBtn = document.getElementById("prac-next");
        if (nextBtn) nextBtn.click();
      } else {
        const checkBtn = document.getElementById("prac-check");
        if (checkBtn && !checkBtn.disabled) checkBtn.click();
      }
    }
  });

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
  }

  initTheme();
  // Instant boot from cached bundle, then sync fresh test configs from server
  state.bundle = loadBundleCache();
  render();
  syncFromServer(false);
})();
