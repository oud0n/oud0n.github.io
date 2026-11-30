"use strict";

(() => {
  const STORAGE = "oudon-report-draft";
  const TIMEOUT_MS = 45000;
  // A persistent widget error fires again right after a reset, so space out retries.
  const TURNSTILE_RETRY_MS = 5000;
  // Long enough for a reloaded page to let go of its own lock.
  const TAB_WAIT_MS = 1000;
  const RETENTION_MS = 30 * 86400000;
  const DEFAULT_ISSUES = "https://github.com/oud0n/laploupe/issues";
  const TURNSTILE_URL =
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  // The same characters the worker drops or spells out when formatting.
  const INVISIBLE =
    /[\p{Cc}\u2028\u2029\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
  const root = document.getElementById("report-root");
  const initialLanguage = navigator.language.toLowerCase().startsWith("ja")
    ? "ja"
    : "en";
  let language = initialLanguage;
  let config;
  let draft;
  let screen = "loading";
  let questionIndex = 0;
  let editing = false;
  let preview;
  let token = "";
  let consent = false;
  let busy = false;
  let message;
  let receipt;
  let previewWaitMinutes;
  let widget;
  let turnstileLoading;
  let turnstileRetry;
  // undefined, "visible" until the next operation, then "done".
  let saveNotice;
  let clearNotice;
  let releaseTab;
  let lockRequest;
  // Set while the page is kept for history navigation, where another tab may take over.
  let suspended = false;
  // Lets a draft that could not be cleared after sending be ignored.
  let sentId;

  // State transitions depend only on the previous draft state and the outcome.
  function restoreState(state, sending) {
    return {
      state: sending ? "unknown" : state,
      sending: false,
    };
  }
  function beginSendState(state) {
    return { state, sending: true };
  }
  function finishSendState(state, status, outcome) {
    return { state: resultState(state, status, outcome), sending: false };
  }
  function resultState(state, status, outcome) {
    if (outcome === "created" || outcome === "existing") return "unsent";
    if (state === "exhausted") return state;
    if (state === "unknown")
      return outcome === "unknown_exhausted" ? "exhausted" : state;
    return outcome === "unknown_exhausted"
      ? "exhausted"
      : outcome === "in_progress" ||
          status === 504 ||
          (status === 429 && outcome === "unknown") ||
          outcome === "unreadable"
        ? "unknown"
        : "unsent";
  }
  function newId() {
    return btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  }
  function apiBase(hostname, origin) {
    if (hostname === "oud0n.github.io")
      return "https://intake-worker-production.749kw2wwf8.workers.dev";
    if (hostname.endsWith(".workers.dev")) return origin;
    if (hostname === "127.0.0.1") return "http://127.0.0.1:8787";
    throw new Error("Unsupported host");
  }
  function tr(ja, en) {
    return language === "ja" ? ja : en;
  }
  function fresh(appId = "", answers = {}) {
    const now = Date.now();
    return {
      appId,
      answers,
      // Text typed but not yet confirmed, by question.
      pending: {},
      language,
      startedAt: now,
      idAt: now,
      submissionId: newId(),
      state: "unsent",
      sending: false,
      sent: null,
    };
  }
  function validPreview(value) {
    return (
      value &&
      typeof value.title === "string" &&
      typeof value.body === "string" &&
      typeof value.hash === "string" &&
      /^[a-f0-9]{64}$/.test(value.hash)
    );
  }
  function cleanAnswer(text) {
    return text.replace(INVISIBLE, "").trim() ? text.trim() : "";
  }
  function answerLength(text) {
    return [...cleanAnswer(text)].length;
  }
  function validAnswer(q, answer) {
    return (
      typeof answer === "string" &&
      (!cleanAnswer(answer)
        ? !q.required
        : q.type === "choice"
          ? q.choices.some((c) => c.value === answer)
          : answerLength(answer) <= q.maxLength)
    );
  }
  function validDraft(value) {
    if (
      !value ||
      !["ja", "en"].includes(value.language) ||
      !["unsent", "unknown", "exhausted"].includes(value.state) ||
      typeof value.sending !== "boolean" ||
      (value.dailyLimit !== undefined &&
        typeof value.dailyLimit !== "boolean") ||
      (value.ageWarning !== undefined &&
        typeof value.ageWarning !== "boolean") ||
      !Number.isFinite(value.startedAt) ||
      !Number.isFinite(value.idAt) ||
      typeof value.submissionId !== "string" ||
      !/^[A-Za-z0-9_-]{22}$/.test(value.submissionId) ||
      !value.answers ||
      typeof value.answers !== "object" ||
      Array.isArray(value.answers)
    )
      return false;
    if (
      (value.sending || value.state !== "unsent" || value.sent !== null) &&
      !validPreview(value.sent)
    )
      return false;
    if (value.stale !== undefined && typeof value.stale !== "boolean")
      return false;
    const app = config.apps.find((a) => a.id === value.appId);
    if (
      !value.pending ||
      typeof value.pending !== "object" ||
      Array.isArray(value.pending) ||
      !Object.entries(value.pending).every(
        ([id, text]) =>
          typeof text === "string" && app?.questions.some((q) => q.id === id),
      )
    )
      return false;
    if (!app)
      return (
        value.appId === "" &&
        value.state === "unsent" &&
        !value.sending &&
        Object.keys(value.answers).length === 0
      );
    if (
      (value.state !== "unsent" || value.sending) &&
      !app.questions.every((q) => Object.hasOwn(value.answers, q.id))
    )
      return false;
    return Object.entries(value.answers).every(([id, answer]) =>
      app.questions.some((q) => q.id === id && validAnswer(q, answer)),
    );
  }
  function save() {
    if (!draft || suspended) return;
    try {
      localStorage.setItem(STORAGE, JSON.stringify(draft));
    } catch {
      saveNotice ??= "visible";
    }
  }
  function clearStorage() {
    if (suspended) return;
    try {
      localStorage.removeItem(STORAGE);
      return;
    } catch {
      // Fall through: an empty value also counts as no draft.
    }
    try {
      localStorage.setItem(STORAGE, "");
    } catch {
      clearNotice = "visible";
    }
  }
  function dismissNotices() {
    if (saveNotice) saveNotice = "done";
    if (clearNotice) clearNotice = "done";
  }
  function load() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE);
    } catch {
      saveNotice ??= "visible";
      return null;
    }
    if (!raw) return null;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      clearStorage();
      return null;
    }
    if (!validDraft(value)) {
      clearStorage();
      return null;
    }
    if (value.submissionId === sentId) return null;
    return {
      ...value,
      ...restoreState(value.state, value.sending),
      ...(value.sending ? { dailyLimit: false } : {}),
    };
  }
  // Only one tab may hold the draft. Browsers without Web Locks keep working unguarded.
  function holdTab() {
    if (!navigator.locks) return Promise.resolve(true);
    return new Promise((resolve) => {
      const controller = new AbortController();
      lockRequest = controller;
      const timer = setTimeout(() => controller.abort(), TAB_WAIT_MS);
      navigator.locks
        .request(STORAGE, { signal: controller.signal }, () => {
          clearTimeout(timer);
          if (suspended) {
            resolve(false);
            return;
          }
          return new Promise((release) => {
            releaseTab = release;
            resolve(true);
          });
        })
        .catch(() => {
          clearTimeout(timer);
          // A refusal other than the timeout means the lock is unavailable here.
          resolve(!controller.signal.aborted);
        });
    });
  }
  function letGoOfTab() {
    releaseTab?.();
    releaseTab = undefined;
  }
  function selectedApp() {
    return config?.apps.find((a) => a.id === draft?.appId);
  }
  function questions() {
    return selectedApp()?.questions ?? [];
  }
  function firstMissing() {
    return questions().findIndex((q) => !Object.hasOwn(draft.answers, q.id));
  }
  function locked() {
    return draft?.state !== "unsent";
  }
  function payload() {
    return {
      appId: draft.appId,
      submissionId: draft.submissionId,
      answers: draft.answers,
    };
  }

  function el(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  }
  // Screens without an input move focus here, so the change is announced.
  function focusable(tag, content, className) {
    const node = el(tag, content, className);
    node.tabIndex = -1;
    node.setAttribute("data-current", "");
    return node;
  }
  function button(label, action, parent, id, primary = false) {
    const node = el("button", label, primary ? "primary" : undefined);
    node.type = "button";
    if (id) node.id = id;
    node.disabled = busy;
    node.addEventListener("click", () => {
      dismissNotices();
      action();
    });
    parent.append(node);
    return node;
  }
  function actions(parent) {
    const node = el("div", undefined, "report-actions");
    parent.append(node);
    return node;
  }
  function link(label, url) {
    const node = el("a", label);
    node.href = url;
    return node;
  }
  function safeIssue(url) {
    return (
      typeof url === "string" && url.startsWith("https://github.com/oud0n/")
    );
  }
  function notice() {
    const node = el("aside", undefined, "notice report-notice");
    const repo =
      selectedApp()?.issuesUrl ??
      config.apps.map((app) => app.issuesUrl).join(", ");
    const name = repo
      .replaceAll("https://github.com/", "")
      .replaceAll("/issues", "");
    node.append(
      el(
        "p",
        tr("⚠ 送る前にご確認ください", "⚠ Before you send"),
        "report-notice-title",
      ),
    );
    const list = el("ul");
    for (const line of [
      tr(
        "送った内容は、誰でも見られる場所（GitHub）に公開されます。",
        "Your report will be posted where anyone can see it (GitHub).",
      ),
      tr(
        "氏名・メールアドレス・住所・走行場所の座標など、個人が分かる情報は書かないでください。",
        "Do not include anything that identifies a person, such as names, email addresses, home addresses or the coordinates of where you drove.",
      ),
      tr(
        "BOT対策のため、IPアドレスを取得します。公開はしません。",
        "Your IP address is collected to prevent bots. It is not published.",
      ),
      tr(
        "入力した内容はこのブラウザに残り、送信が終わるか「下書きを消す」を押すと消えます。",
        "What you enter stays in this browser until the report is sent or you press “Clear draft”.",
      ),
    ])
      list.append(el("li", line));
    const details = el("details");
    details.append(
      el(
        "summary",
        tr("情報の扱いについて", "How your information is handled"),
      ),
      el(
        "p",
        tr(
          "入力内容とIPアドレスは、確認画面を表示するときと送信するときに、外部サービス（Cloudflare）で処理されます。BOTかどうかの判定には、ブラウザの情報も使われます。IPアドレスはそのままでは保存せず、別の値に変換して送信回数を数えるために使います。1時間を過ぎた記録は使わず、その後に削除します。",
          "Your answers and IP address are processed by an external service (Cloudflare) when the review screen is shown and when you send. Browser information is also used to check for bots. Your IP address is not stored as is; it is converted to another value and used to count submissions. Records older than one hour are not used and are deleted afterward.",
        ),
      ),
      el("p", tr("投稿先：", "Posted to: ") + name),
    );
    const privacy = el("p");
    privacy.append(
      link(
        "Cloudflare Privacy Policy",
        "https://www.cloudflare.com/privacypolicy/",
      ),
      el("span", " · "),
      link(
        "GitHub Privacy Statement",
        "https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement",
      ),
    );
    details.append(privacy);
    node.append(list, details);
    return node;
  }
  function focusCurrent() {
    root.querySelector("[data-current]")?.focus();
  }
  function setQuestion(index, isEditing = false, nextMessage) {
    questionIndex = index;
    editing = isEditing;
    screen = "chat";
    preview = undefined;
    consent = false;
    token = "";
    message = nextMessage;
    render();
    focusCurrent();
  }
  function answer(q, value) {
    dismissNotices();
    if (!validAnswer(q, value)) {
      document.getElementById("answer-error").textContent = tr(
        "必須項目または文字数を確認してください。",
        "Check the required answer and character limit.",
      );
      return;
    }
    draft.answers[q.id] = cleanAnswer(value);
    delete draft.pending[q.id];
    draft.sent = null;
    save();
    if (editing && firstMissing() === -1) {
      if (questionIndex + 1 < questions().length)
        setQuestion(questionIndex + 1, true);
      else toPreview();
    } else {
      const next = firstMissing();
      if (next === -1) toPreview();
      else setQuestion(next);
    }
  }
  // Unconfirmed text is never sent, so it must be settled before the preview.
  function toPreview() {
    const index = questions().findIndex((q) =>
      Object.hasOwn(draft.pending, q.id),
    );
    if (index === -1) void makePreview();
    else setQuestion(index, true);
  }
  function displayAnswer(q, value) {
    if (!value) return tr("（飛ばした）", "(Skipped)");
    return q.type === "choice"
      ? (q.choices.find((c) => c.value === value)?.[language] ?? value)
      : value;
  }
  function chat() {
    const log = el("div", undefined, "report-log");
    log.setAttribute("role", "log");
    log.setAttribute("aria-live", "polite");
    root.append(log);
    if (!selectedApp()) {
      log.append(
        el("p", tr("どのアプリですか", "Which app?"), "report-question"),
      );
      const list = actions(log);
      for (const app of config.apps)
        button(
          app.name,
          () => {
            draft.appId = app.id;
            draft.answers = {};
            save();
            setQuestion(0);
          },
          list,
        );
      list.firstElementChild?.setAttribute("data-current", "");
      return;
    }
    questions().forEach((q, index) => {
      if (index > questionIndex && !Object.hasOwn(draft.answers, q.id)) return;
      const bubble = el("p", q[language], "report-question");
      if (index === questionIndex) bubble.id = "question-label";
      log.append(bubble);
      if (Object.hasOwn(draft.answers, q.id)) {
        const reply = el("div", undefined, "report-answer");
        reply.append(el("p", displayAnswer(q, draft.answers[q.id])));
        button(
          tr("直す", "Edit"),
          () => setQuestion(index, true),
          reply,
          "edit-" + q.id,
        );
        log.append(reply);
      }
    });
    const q = questions()[questionIndex];
    if (!q) return;
    const panel = el("section");
    panel.setAttribute("aria-labelledby", "question-label");
    const controls = actions(panel);
    if (q.type === "choice") {
      for (const choice of q.choices)
        button(
          choice[language],
          () => answer(q, choice.value),
          controls,
          "choice-" + choice.value,
        );
      controls.firstElementChild?.setAttribute("data-current", "");
    } else {
      const input = el(
        q.type === "line" ? "input" : "textarea",
        undefined,
        "report-input",
      );
      input.id = "answer";
      input.value = draft.pending[q.id] ?? draft.answers[q.id] ?? "";
      input.addEventListener("input", () => {
        if (input.value === (draft.answers[q.id] ?? ""))
          delete draft.pending[q.id];
        else draft.pending[q.id] = input.value;
        save();
        showCount();
      });
      input.setAttribute("aria-labelledby", "question-label");
      input.setAttribute("data-current", "");
      panel.insertBefore(input, controls);
      const count = el("p");
      count.id = "answer-count";
      input.setAttribute("aria-describedby", count.id);
      const showCount = () => {
        const length = answerLength(input.value);
        const over = length - q.maxLength;
        const used = length.toLocaleString("en");
        const limit = q.maxLength.toLocaleString("en");
        count.textContent =
          over > 0
            ? tr(
                `いま ${used}字／${limit}字まで。あと${over.toLocaleString("en")}字減らしてください。`,
                `${used} / ${limit} characters. Remove ${over.toLocaleString("en")} to continue.`,
              )
            : tr(
                `いま ${used}字／${limit}字まで`,
                `${used} / ${limit} characters`,
              );
        count.classList.toggle("report-error", over > 0);
        input.setAttribute("aria-invalid", String(over > 0));
      };
      showCount();
      panel.insertBefore(count, controls);
      button(
        tr("次へ", "Next"),
        () => answer(q, input.value),
        controls,
        "next",
        true,
      );
      if (q.type === "line")
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            answer(q, input.value);
          }
        });
    }
    if (!q.required)
      button(tr("飛ばす", "Skip"), () => answer(q, ""), controls, "skip");
    if (editing && firstMissing() === -1)
      button(
        tr("確認へ戻る", "Return to preview"),
        () => {
          const input = document.getElementById("answer");
          if (input && !validAnswer(q, input.value)) {
            document.getElementById("answer-error").textContent = tr(
              "入力を確認してください。",
              "Check your answer.",
            );
            return;
          }
          if (input) draft.answers[q.id] = cleanAnswer(input.value);
          delete draft.pending[q.id];
          draft.sent = null;
          save();
          toPreview();
        },
        controls,
        "return-preview",
      );
    const error = el("p", "", "report-error");
    error.id = "answer-error";
    error.setAttribute("role", "alert");
    panel.append(error);
    root.append(panel);
  }

  async function request(path, data) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(
        apiBase(location.hostname, location.origin) + path,
        {
          ...(data
            ? {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(data),
              }
            : {}),
          signal: controller.signal,
        },
      );
      return {
        status: response.status,
        ok: response.ok,
        data: await response.json(),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  async function makePreview(nextMessage) {
    if (busy) return;
    if (locked()) {
      preview = draft.sent;
      screen = "preview";
      render();
      return;
    }
    busy = true;
    screen = "preview";
    preview = undefined;
    consent = false;
    token = "";
    message = nextMessage;
    render();
    previewWaitMinutes = undefined;
    try {
      const result = await request("/preview", payload());
      if (result.status === 429 && result.data?.retryAfterSeconds > 0)
        previewWaitMinutes = Math.ceil(result.data.retryAfterSeconds / 60);
      if (!result.ok || !validPreview(result.data))
        throw new Error("Preview unavailable");
      preview = result.data;
    } catch {
      screen = "preview-error";
    } finally {
      busy = false;
      render();
      focusCurrent();
    }
  }
  function removeWidget() {
    clearTimeout(turnstileRetry);
    turnstileRetry = undefined;
    if (widget !== undefined && window.turnstile)
      window.turnstile.remove(widget);
    widget = undefined;
    token = "";
  }
  function resetWidget() {
    token = "";
    updateSubmit();
    if (widget !== undefined) window.turnstile.reset(widget);
  }
  function updateSubmit() {
    const submit = document.getElementById("submit");
    if (submit) submit.disabled = busy || !consent || !token;
  }
  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (!turnstileLoading)
      turnstileLoading = new Promise((resolve, reject) => {
        const script = el("script");
        script.src = TURNSTILE_URL;
        const timer = setTimeout(() => {
          script.remove();
          reject(new Error("Turnstile timeout"));
        }, TIMEOUT_MS);
        script.onload = () => {
          clearTimeout(timer);
          window.turnstile
            ? resolve()
            : reject(new Error("Turnstile unavailable"));
        };
        script.onerror = () => {
          clearTimeout(timer);
          script.remove();
          reject(new Error("Turnstile unavailable"));
        };
        document.head.append(script);
      }).catch((error) => {
        turnstileLoading = undefined;
        throw error;
      });
    return turnstileLoading;
  }
  async function mountWidget(container) {
    try {
      await loadTurnstile();
      if (!container.isConnected) return;
      widget = window.turnstile.render(container, {
        sitekey: config.turnstileSitekey,
        action: "report",
        callback: (value) => {
          if (container.isConnected) {
            // A retry still waiting would discard this answer.
            clearTimeout(turnstileRetry);
            turnstileRetry = undefined;
            document.getElementById("turnstile-status").textContent = "";
            token = value;
            updateSubmit();
          }
        },
        "expired-callback": () => {
          if (container.isConnected) resetWidget();
        },
        "error-callback": () => {
          if (container.isConnected) {
            document.getElementById("turnstile-status").textContent = tr(
              "判定に失敗しました。やり直します。",
              "Verification failed. Retrying.",
            );
            token = "";
            updateSubmit();
            turnstileRetry ??= setTimeout(() => {
              turnstileRetry = undefined;
              if (!container.isConnected) return;
              document.getElementById("turnstile-status").textContent = "";
              resetWidget();
            }, TURNSTILE_RETRY_MS);
          }
        },
      });
    } catch {
      if (!container.isConnected) return;
      document.getElementById("turnstile-status").textContent = tr(
        "判定を読み込めません。自動でやり直します。",
        "Verification could not load. Retrying automatically.",
      );
      turnstileRetry ??= setTimeout(() => {
        turnstileRetry = undefined;
        if (!container.isConnected) return;
        document.getElementById("turnstile-status").textContent = "";
        void mountWidget(container);
      }, TURNSTILE_RETRY_MS);
    }
  }
  function copyText() {
    const formatted =
      screen === "preview-error" ? undefined : (preview ?? draft.sent);
    if (formatted) return formatted.title + "\n\n" + formatted.body;
    return questions()
      .map(
        (q) => q[language] + "\n" + displayAnswer(q, draft.answers[q.id] ?? ""),
      )
      .join("\n\n");
  }
  function copyButton(parent) {
    button(
      tr("本文をコピー", "Copy report"),
      async () => {
        try {
          await navigator.clipboard.writeText(copyText());
          document.getElementById("copy-status").textContent = tr(
            "コピーしました",
            "Copied",
          );
        } catch {
          document.getElementById("copy-status").textContent = tr(
            "コピーできませんでした。",
            "Could not copy.",
          );
        }
      },
      parent,
      "copy",
    );
    const status = el("span");
    status.id = "copy-status";
    status.setAttribute("role", "status");
    parent.append(status);
  }
  function startNew(keepAnswers) {
    const appId = keepAnswers
      ? draft.appId
      : config.apps.length === 1
        ? config.apps[0].id
        : "";
    const answers = keepAnswers ? { ...draft.answers } : {};
    clearStorage();
    draft = fresh(appId, answers);
    save();
    preview = undefined;
    receipt = undefined;
    message = undefined;
    consent = false;
    token = "";
    setQuestion(0, keepAnswers);
  }
  function rotateExpiredId() {
    if (Date.now() - draft.idAt <= RETENTION_MS) return false;
    draft = {
      ...fresh(draft.appId, { ...draft.answers }),
      startedAt: draft.startedAt,
      ageWarning: true,
    };
    save();
    return true;
  }
  async function submit() {
    if (
      busy ||
      !consent ||
      !token ||
      !preview ||
      draft.stale ||
      draft.state === "exhausted"
    )
      return;
    if (rotateExpiredId()) {
      await makePreview();
      return;
    }
    const data = {
      ...payload(),
      startedAt: draft.startedAt,
      consent: true,
      honeypot: document.getElementById("website").value,
      hash: preview.hash,
      turnstileToken: token,
    };
    const previous = draft.state;
    draft = { ...draft, ...beginSendState(previous), sent: preview };
    save();
    busy = true;
    for (const lang of ["ja", "en"])
      document.getElementById(lang).disabled = true;
    document.getElementById("submit").disabled = true;
    for (const control of root.querySelectorAll("button, input:not(#website)"))
      control.disabled = true;
    let result;
    try {
      result = await request("/reports", data);
    } catch {
      result = { status: 0, data: { outcome: "unreadable" } };
    }
    const response = result.data ?? {};
    const outcome = [
      "created",
      "existing",
      "not_created",
      "unknown",
      "in_progress",
      "unknown_exhausted",
    ].includes(response.outcome)
      ? response.outcome
      : "unreadable";
    busy = false;
    if (
      (outcome === "created" || outcome === "existing") &&
      Number.isSafeInteger(response.receiptNumber) &&
      response.receiptNumber > 0 &&
      result.status >= 200 &&
      result.status < 300
    ) {
      receipt = response;
      sentId = draft.submissionId;
      clearStorage();
      draft = undefined;
      letGoOfTab();
      screen = "success";
    } else {
      draft = {
        ...draft,
        ...finishSendState(
          previous,
          result.status,
          outcome === "created" || outcome === "existing"
            ? "unreadable"
            : outcome,
        ),
      };
      message = { status: result.status, ...response };
      // The stored report can no longer match what the worker would post.
      if (
        draft.state === "unknown" &&
        result.status === 409 &&
        outcome === "not_created"
      )
        draft.stale = true;
      draft.dailyLimit =
        draft.state === "unknown" &&
        result.status === 429 &&
        response.reason === "daily_limit";
      save();
      if (
        draft.state === "unsent" &&
        result.status === 409 &&
        outcome === "not_created"
      ) {
        await makePreview(message);
        return;
      }
      if (
        draft.state === "unsent" &&
        result.status === 400 &&
        questions().some((q) => q.id === response.field)
      ) {
        setQuestion(
          questions().findIndex((q) => q.id === response.field),
          true,
          message,
        );
        return;
      }
      consent = false;
      resetWidget();
    }
    render();
    focusCurrent();
  }
  function resultNotice(panel) {
    if (!message && !locked()) return;
    let text;
    if (draft.state === "exhausted")
      text = tr(
        "届いたかを自動では確かめられませんでした。Issues 一覧で確かめ、見当たらなければ新しい報告として送ってください。",
        "Automatic reconciliation is exhausted. Check the issues list; if not found, send a new report.",
      );
    else if (locked() && draft.stale)
      text = tr(
        "届いたか確認できませんでした。受付側が更新されたため、待っても送れません。Issues 一覧で確かめ、見当たらなければ新しい報告として送ってください。",
        "Could not confirm whether your report arrived. The service was updated, so waiting will not help. Check the issues list; if not found, send a new report.",
      );
    else if (locked()) {
      text = tr(
        "届いたか確認できませんでした。",
        "Could not confirm whether your report arrived.",
      );
      text +=
        draft.dailyLimit ||
        (message?.status === 429 && message.reason === "daily_limit")
          ? tr(
              " 本日の受付は終了しました（日本時間の午前9時に再開）。その後に同じ内容でもう一度送ってください。",
              " Today's intake is closed (reopens at 9:00 JST). Then resend the same report.",
            )
          : message?.outcome === "in_progress"
            ? tr(
                " 処理中です。1分後にもう一度送ってください。",
                " Processing. Please try again in one minute.",
              )
            : tr(
                " 1分待って同じ内容でもう一度送ってください。",
                " Wait one minute and resend the same report.",
              );
      text += tr(
        " ごくまれに2件になることがあります。",
        " Rarely, this may create two issues.",
      );
    } else if (message?.status === 400)
      text = tr(
        "入力を確認して直してください。",
        "Check and correct your answers.",
      );
    else if (message?.status === 403)
      text = tr(
        "判定に失敗しました。判定をやり直して再送してください。",
        "Verification failed. Verify again and resend.",
      );
    else if (message?.status === 409)
      text = tr(
        "確認した内容が変わりました。確認をやり直してください。",
        "The preview changed. Review it again.",
      );
    else if (message?.reason === "daily_limit")
      text = tr(
        "本日の受付は終了しました（日本時間の午前9時に再開）。その後に再送してください。",
        "Today's intake is closed (reopens at 9:00 JST). Please resend afterward.",
      );
    else if (message?.status === 413)
      text = tr(
        "入力内容が大きすぎます。内容を直して再送してください。",
        "The report is too large. Edit your answers and retry.",
      );
    else if (message?.status === 405)
      text = tr(
        "受付方法が無効です。ページを開き直してください。",
        "The request method is invalid. Reopen the page.",
      );
    else if (message?.reason === "ip_limit")
      text = tr(
        "連投制限です。あと " +
          Math.ceil(message.retryAfterSeconds / 60) +
          " 分待って再送してください。",
        "Rate limited. Wait " +
          Math.ceil(message.retryAfterSeconds / 60) +
          " minute(s) and resend.",
      );
    else
      text = tr(
        "送信できませんでした。時間をおいて再送してください。",
        "Could not submit. Wait and retry.",
      );
    const status = el("p", text, "report-error");
    status.setAttribute("role", "alert");
    panel.append(status);
    if (locked()) {
      if (safeIssue(selectedApp().issuesUrl))
        panel.append(
          link(tr("Issues 一覧", "Issues list"), selectedApp().issuesUrl),
        );
      panel.append(
        el(
          "p",
          tr("照合用の印: ", "Reference: ") + draft.submissionId,
          "report-reference",
        ),
      );
      panel.append(
        el(
          "p",
          tr(
            "新しい報告として送ると、前の分が届いていれば2件になります。",
            "Sending as a new report may create a duplicate if the previous report arrived.",
          ),
        ),
      );
      button(
        tr("内容を直して新しい報告として送る", "Edit and send as a new report"),
        () => startNew(true),
        panel,
        "new-report",
      );
    }
  }
  function previewPanel() {
    const panel = el("section");
    panel.append(focusable("h2", tr("送信内容の確認", "Review your report")));
    panel.append(notice());
    resultNotice(panel);
    if (!preview) {
      panel.append(el("p", tr("確認中…", "Preparing preview…")));
      root.append(panel);
      return;
    }
    const title = el("pre", preview.title, "report-preview");
    title.id = "preview-title";
    const body = el("pre", preview.body, "report-preview");
    body.id = "preview-body";
    panel.append(
      el("h3", tr("件名", "Title")),
      title,
      el("h3", tr("本文", "Body")),
      body,
    );
    const controls = actions(panel);
    if (!locked())
      button(
        tr("戻って直す", "Back to edit"),
        () => setQuestion(0, true),
        controls,
        "back",
      );
    copyButton(controls);
    if (draft.state !== "exhausted" && !draft.stale) {
      const label = el(
        "label",
        tr("公開されることを理解しました", "I understand this will be public"),
        "report-checkbox",
      );
      const check = el("input");
      check.type = "checkbox";
      check.id = "consent";
      check.checked = consent;
      check.disabled = busy;
      check.addEventListener("change", () => {
        consent = check.checked;
        updateSubmit();
      });
      label.prepend(check);
      panel.append(label);
      const hidden = el("div", undefined, "report-honeypot");
      hidden.setAttribute("aria-hidden", "true");
      const input = el("input");
      input.id = "website";
      input.tabIndex = -1;
      input.autocomplete = "off";
      hidden.append(input);
      panel.append(hidden);
      const widgetContainer = el("div", undefined, "report-turnstile");
      panel.append(widgetContainer);
      const status = el("p", "", "report-error");
      status.id = "turnstile-status";
      status.setAttribute("role", "status");
      panel.append(status);
      const send = button(
        locked()
          ? tr("同じ内容でもう一度送る", "Resend the same report")
          : tr("送信する", "Submit report"),
        () => void submit(),
        actions(panel),
        "submit",
        true,
      );
      send.disabled = true;
      void mountWidget(widgetContainer);
    }
    root.append(panel);
  }
  function render() {
    removeWidget();
    document.documentElement.lang = language;
    document.getElementById("page-kind").textContent = tr(
      "不具合報告",
      "Bug report",
    );
    document.getElementById("app-name").textContent =
      selectedApp()?.name ?? (config?.apps.length > 1 ? "oudon" : "LapLoupe");
    for (const lang of ["ja", "en"]) {
      const control = document.getElementById(lang);
      control.setAttribute("aria-pressed", String(lang === language));
      control.disabled = busy;
    }
    root.replaceChildren();
    root.setAttribute("aria-busy", String(busy || screen === "loading"));
    if (screen === "loading") {
      root.append(el("p", tr("読み込み中…", "Loading…")));
      return;
    }
    if (screen === "other-tab") {
      root.append(
        focusable(
          "h2",
          tr("別のタブで開いています", "Already open in another tab"),
        ),
        el(
          "p",
          tr(
            "そのタブで続けてください。ここで続けるときは、そのタブを閉じてから「開き直す」を押してください。",
            "Continue in that tab. To continue here, close it and press “Reopen”.",
          ),
        ),
      );
      button(
        tr("開き直す", "Reopen"),
        () => location.reload(),
        actions(root),
        "reopen",
        true,
      );
      return;
    }
    if (screen === "apps-error") {
      root.append(
        el(
          "p",
          tr(
            "受付画面を使えません。時間をおいて開き直してください。",
            "The report form is unavailable. Reopen later.",
          ),
          "report-error",
        ),
        link(tr("Issues 一覧", "Issues list"), DEFAULT_ISSUES),
      );
      return;
    }
    if (clearNotice === "visible")
      root.append(
        el(
          "p",
          tr(
            "下書きを消せませんでした。この端末に残っている可能性があります。",
            "The draft could not be cleared and may remain on this device.",
          ),
          "notice",
        ),
      );
    if (saveNotice === "visible")
      root.append(
        el(
          "p",
          tr(
            "この環境では下書きを保存できません。",
            "Drafts cannot be saved in this browser.",
          ),
          "notice",
        ),
      );
    if (draft?.ageWarning)
      root.append(
        el(
          "p",
          tr(
            "前の送信から30日たったので新しい報告として送ります。前の分が届いていれば2件になります。",
            "After 30 days this will be sent as a new report. If the previous report arrived, this may create a duplicate.",
          ),
          "notice",
        ),
      );
    if (screen === "success") {
      const status = el("div");
      status.setAttribute("role", "status");
      status.append(
        focusable(
          "h2",
          tr("受け付けました", "Report received") +
            " #" +
            receipt.receiptNumber,
          "report-success",
        ),
      );
      root.append(status);
      if (receipt.contentChanged)
        root.append(
          el(
            "p",
            tr(
              "前の内容で届いています。",
              "The previous content was received.",
            ),
          ),
        );
      if (safeIssue(receipt.issueUrl))
        root.append(link(tr("Issue を開く", "Open issue"), receipt.issueUrl));
      root.append(
        el(
          "p",
          tr(
            "返事はこの Issue に書きます。GitHub アカウントがなくても読めます。",
            "Replies will be posted on this issue. No GitHub account is required to read them.",
          ),
        ),
      );
      button(
        tr("新しい報告", "New report"),
        () => void startAfterSuccess(),
        root,
        "new-report",
      );
      return;
    }
    // The preview panel shows the notice next to the final text instead.
    if (screen !== "preview") root.append(notice());
    if (screen === "chat") {
      if (message) {
        resultNotice(root);
        copyButton(actions(root));
      }
      chat();
    }
    if (screen === "preview") previewPanel();
    if (screen === "preview-error") {
      root.append(
        focusable(
          "p",
          tr("確認画面を作れませんでした。", "Could not prepare preview.") +
            (previewWaitMinutes
              ? tr(
                  " 短い時間に確認しすぎました。あと " +
                    previewWaitMinutes +
                    " 分待って再試行してください。",
                  " Too many previews in a short time. Wait " +
                    previewWaitMinutes +
                    " minute(s) and retry.",
                )
              : ""),
          "report-error",
        ),
      );
      const controls = actions(root);
      button(
        tr("再試行", "Retry"),
        () => void makePreview(),
        controls,
        "retry",
      );
      button(
        tr("戻って直す", "Back to edit"),
        () => setQuestion(0, true),
        controls,
        "back",
      );
      copyButton(controls);
    }
    button(
      tr("下書きを消す", "Clear draft"),
      () => startNew(false),
      actions(root),
      "clear",
    );
  }
  for (const lang of ["ja", "en"])
    document.getElementById(lang).addEventListener("click", () => {
      dismissNotices();
      language = lang;
      if (draft) {
        draft.language = lang;
        save();
      }
      render();
    });
  function showOtherTab() {
    screen = "other-tab";
    render();
    focusCurrent();
  }
  async function openDraft() {
    draft = load() ?? fresh(config.apps.length === 1 ? config.apps[0].id : "");
    language = draft.language;
    // Consent given for an earlier report does not carry over.
    consent = false;
    token = "";
    save();
    if (locked()) {
      preview = draft.sent;
      screen = "preview";
      render();
    } else if (Object.keys(draft.pending).length) {
      const index = questions().findIndex((q) =>
        Object.hasOwn(draft.pending, q.id),
      );
      setQuestion(index, Object.hasOwn(draft.answers, questions()[index].id));
    } else if (selectedApp() && firstMissing() === -1) await makePreview();
    else setQuestion(Math.max(0, firstMissing()));
  }
  // The tab was let go after sending, so another tab may have started a draft since.
  async function startAfterSuccess() {
    if (busy) return;
    busy = true;
    render();
    const held = await holdTab();
    busy = false;
    preview = undefined;
    receipt = undefined;
    message = undefined;
    if (held) await openDraft();
    else showOtherTab();
  }
  async function initialize() {
    render();
    if (!(await holdTab())) {
      showOtherTab();
      return;
    }
    try {
      const result = await request("/apps");
      if (
        !result.ok ||
        !Array.isArray(result.data?.apps) ||
        !result.data.apps.length ||
        typeof result.data.turnstileSitekey !== "string"
      )
        throw new Error("Apps unavailable");
      config = result.data;
      await openDraft();
    } catch {
      screen = "apps-error";
      letGoOfTab();
      render();
    }
  }
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) return;
    suspended = true;
    lockRequest?.abort();
    letGoOfTab();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    // The receipt is shown only once, and that screen holds no draft.
    if (screen === "success" && !busy) suspended = false;
    else location.reload();
  });
  void initialize();
})();
