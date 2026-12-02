"use strict";

(() => {
  const STORAGE = "oudon-report-draft";
  // The draft's format marker. Drafts without it (the chat screen's) are discarded,
  // and the chat screen discards these because they have no `answers`/`pending`.
  const DRAFT_FORMAT = 2;
  const TIMEOUT_MS = 45000;
  // A persistent widget error fires again right after a reset, so space out retries.
  const TURNSTILE_RETRY_MS = 5000;
  // Long enough for a reloaded page to let go of its own lock.
  const TAB_WAIT_MS = 1000;
  // Long enough for assistive technology to notice a new live region first.
  const LIVE_DELAY_MS = 100;
  const RETENTION_MS = 30 * 86400000;
  const DEFAULT_ISSUES = "https://github.com/oud0n/laploupe/issues";
  const TURNSTILE_URL =
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  // The same characters the worker drops or spells out when formatting.
  const INVISIBLE =
    /[\p{Cc}\u2028\u2029\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
  // Every name validation.ts can report besides question IDs (400 `field`), plus
  // the submission fields it rejects with 403. These keep the plan 12 handling.
  const FIXED_FIELDS = [
    "body",
    "appId",
    "submissionId",
    "answers",
    "consent",
    "hash",
    "honeypot",
    "startedAt",
    "turnstileToken",
  ];
  // The app chooser is laid out and checked like a choice question.
  const APP_FIELD = "app";
  const root = document.getElementById("report-root");
  const initialLanguage = navigator.language.toLowerCase().startsWith("ja")
    ? "ja"
    : "en";
  let language = initialLanguage;
  let config;
  let draft;
  let screen = "loading";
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
  // Problems shown under the form's fields, by question ID. Kept only on screen.
  let errors = {};
  // "updated" while the form shows that the service changed its questions.
  let formNotice;
  // Set when a 400 brought the form back, which offers the copy button.
  let returned = false;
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
  // While the result is unknown, a 409 with other content or any 400 means the
  // same report can no longer be accepted, so waiting will not help.
  function staleAfter(state, status, outcome) {
    return (
      state === "unknown" &&
      ((status === 409 && outcome === "not_created") || status === 400)
    );
  }
  // Where a 400 for an unsent report leads: "field" (that field on the form),
  // "updated" (the form's top: the service changed) or "fixed" (plan 12 handling).
  function invalidTarget(field, questionList) {
    if (typeof field !== "string") return "fixed";
    if (questionList.some((q) => q.id === field)) return "field";
    return FIXED_FIELDS.includes(field) ? "fixed" : "updated";
  }
  function cleanAnswer(text) {
    return text.replace(INVISIBLE, "").trim() ? text.trim() : "";
  }
  function answerLength(text) {
    return [...cleanAnswer(text)].length;
  }
  // undefined when the text is acceptable, otherwise "choose", "empty" or "long".
  function fieldProblem(q, text) {
    const value = cleanAnswer(text);
    if (!value)
      return q.required
        ? q.type === "choice"
          ? "choose"
          : "empty"
        : undefined;
    if (q.type === "choice")
      return q.choices.some((c) => c.value === text) ? undefined : "choose";
    return [...value].length > q.maxLength ? "long" : undefined;
  }
  // The answers sent for review: checked, trimmed, empty optional ones left out.
  function checkForm(questionList, texts) {
    const problems = {};
    const answers = {};
    for (const q of questionList) {
      const text = texts[q.id] ?? "";
      const problem = fieldProblem(q, text);
      if (problem) problems[q.id] = problem;
      else if (cleanAnswer(text))
        answers[q.id] = q.type === "choice" ? text : cleanAnswer(text);
    }
    return { problems, answers };
  }
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function isTextMap(value) {
    return (
      isRecord(value) &&
      Object.values(value).every((text) => typeof text === "string")
    );
  }
  function validPreview(value) {
    return (
      isRecord(value) &&
      typeof value.title === "string" &&
      typeof value.body === "string" &&
      typeof value.hash === "string" &&
      /^[a-f0-9]{64}$/.test(value.hash)
    );
  }
  function validSent(value) {
    return validPreview(value) && isTextMap(value.answers);
  }
  // An unsent draft is checked for shape only, so text that is empty, too long or
  // for a question no longer asked survives. A sent one needs what was sent.
  function validDraft(value, appList) {
    if (
      !isRecord(value) ||
      value.format !== DRAFT_FORMAT ||
      !["ja", "en"].includes(value.language) ||
      !["unsent", "unknown", "exhausted"].includes(value.state) ||
      typeof value.sending !== "boolean" ||
      (value.dailyLimit !== undefined &&
        typeof value.dailyLimit !== "boolean") ||
      (value.ageWarning !== undefined &&
        typeof value.ageWarning !== "boolean") ||
      (value.stale !== undefined && typeof value.stale !== "boolean") ||
      !Number.isFinite(value.startedAt) ||
      !Number.isFinite(value.idAt) ||
      typeof value.submissionId !== "string" ||
      !/^[A-Za-z0-9_-]{22}$/.test(value.submissionId) ||
      typeof value.appId !== "string" ||
      !isTextMap(value.texts) ||
      (value.sent !== null && !validSent(value.sent))
    )
      return false;
    const known = appList.some((a) => a.id === value.appId);
    if (value.sending || value.state !== "unsent")
      return known && value.sent !== null;
    // An app no longer offered is handled when opening; the text is kept.
    return true;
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
  function fresh(appId = "", texts = {}) {
    const now = Date.now();
    return {
      format: DRAFT_FORMAT,
      appId,
      // What is typed in each field, as typed.
      texts,
      language,
      startedAt: now,
      idAt: now,
      submissionId: newId(),
      state: "unsent",
      sending: false,
      // The checked answers sent for review and the title, body and hash returned.
      sent: null,
    };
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
    for (const id of ["save-notice", "clear-notice"])
      document.getElementById(id)?.remove();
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
    if (!validDraft(value, config.apps)) {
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
  function defaultAppId() {
    return config.apps.length === 1 ? config.apps[0].id : "";
  }
  function selectedApp() {
    return config?.apps.find((a) => a.id === draft?.appId);
  }
  function questions() {
    return selectedApp()?.questions ?? [];
  }
  function appQuestion() {
    return {
      id: APP_FIELD,
      ja: "どのアプリですか",
      en: "Which app?",
      required: true,
      type: "choice",
      choices: config.apps.map((a) => ({
        value: a.id,
        ja: a.name,
        en: a.name,
      })),
    };
  }
  // The form's fields in order, the app chooser first when there is a choice.
  function formQuestions() {
    return [...(config.apps.length > 1 ? [appQuestion()] : []), ...questions()];
  }
  function fieldText(q) {
    return q.id === APP_FIELD ? draft.appId : (draft.texts[q.id] ?? "");
  }
  function locked() {
    return draft?.state !== "unsent";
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
  function problemText(problem) {
    if (problem === "choose")
      return tr("選んでください。", "Please choose one.");
    if (problem === "empty")
      return tr("入力してください。", "Please fill this in.");
    if (problem === "server")
      return tr(
        "受け付けられませんでした。受付側が更新された可能性があります。直しても同じなら、ページを開き直してください（入力は残ります）。",
        "Not accepted. The service may have been updated. If it still fails after you correct it, reload this page (your input is kept).",
      );
    // Too long: the character count already says how many to remove.
    return undefined;
  }
  function countText(q, text) {
    const length = answerLength(text);
    const over = length - q.maxLength;
    const used = length.toLocaleString("en");
    const limit = q.maxLength.toLocaleString("en");
    return {
      over: over > 0,
      text:
        over > 0
          ? tr(
              `いま ${used}字／${limit}字まで。あと${over.toLocaleString("en")}字減らしてください。`,
              `${used} / ${limit} characters. Remove ${over.toLocaleString("en")} to continue.`,
            )
          : tr(
              `いま ${used}字／${limit}字まで`,
              `${used} / ${limit} characters`,
            ),
    };
  }
  // Brings a field's count, problem text and ARIA state up to date in place,
  // so typing never rebuilds the field under the cursor.
  function decorate(q) {
    const box = document.getElementById("box-" + q.id);
    if (!box) return;
    const text = fieldText(q);
    const ids = [];
    if (q.hint) ids.push("hint-" + q.id);
    let over = false;
    if (q.type !== "choice") {
      const count = document.getElementById("count-" + q.id);
      const shown = countText(q, text);
      over = shown.over;
      count.textContent = shown.text;
      count.classList.toggle("report-error", over);
      ids.push(count.id);
    }
    const problem = problemText(errors[q.id]);
    let error = document.getElementById("error-" + q.id);
    if (problem) {
      if (!error) {
        error = el("p", undefined, "report-error report-field-error");
        error.id = "error-" + q.id;
        box.append(error);
      }
      error.textContent = problem;
      ids.push(error.id);
    } else error?.remove();
    const invalid = String(over || Boolean(errors[q.id]));
    const described =
      q.type === "choice" ? box : box.querySelector("#field-" + q.id);
    if (ids.length) described.setAttribute("aria-describedby", ids.join(" "));
    else described.removeAttribute("aria-describedby");
    if (q.type === "choice")
      for (const radio of box.querySelectorAll("input"))
        radio.setAttribute("aria-invalid", invalid);
    else described.setAttribute("aria-invalid", invalid);
  }
  function editField(q, text) {
    draft.texts[q.id] = text;
    // The review was made from other text, so it no longer stands.
    draft.sent = null;
    // A checked problem follows the text; the server's goes once it is rewritten.
    if (errors[q.id] === "server") delete errors[q.id];
    else if (errors[q.id]) {
      const problem = fieldProblem(q, text);
      if (problem) errors[q.id] = problem;
      else delete errors[q.id];
    }
    decorate(q);
    save();
    showSaveNotice(q);
  }
  function saveText() {
    return tr(
      "この環境では下書きを保存できません。",
      "Drafts cannot be saved in this browser.",
    );
  }
  function clearText() {
    return tr(
      "下書きを消せませんでした。この端末に残っている可能性があります。",
      "The draft could not be cleared and may remain on this device.",
    );
  }
  // An empty live region placed ahead of its text, so the text is announced
  // when it arrives. A status, not an error: plan 13 §3.2 keeps role="alert"
  // off the form. Empty, it takes no space.
  function liveSlot(id) {
    const node = el("div", undefined, "report-live");
    node.id = id;
    node.setAttribute("role", "status");
    return node;
  }
  function fillSlot(slot, text, noticeId) {
    slot.textContent = text;
    slot.classList.add("notice");
    slot.id = noticeId;
  }
  // Text put into a region created in the same render may go unannounced, so
  // fill it once the region is in the page, unless it was dismissed meanwhile.
  function fillSlotLater(slot, text, noticeId, isWanted) {
    setTimeout(() => {
      // Typing may already have shown the same notice by its field.
      if (slot.isConnected && isWanted() && !document.getElementById(noticeId))
        fillSlot(slot, text, noticeId);
    }, LIVE_DELAY_MS);
  }
  // A save can first fail while typing, so tell it there and then, in the
  // region right after the field being edited where it can be seen.
  function showSaveNotice(q) {
    if (saveNotice !== "visible" || document.getElementById("save-notice"))
      return;
    const slot = document.getElementById("status-" + q.id);
    if (slot) fillSlot(slot, saveText(), "save-notice");
  }
  // Choosing the first app keeps what was typed; changing it starts afresh.
  function selectApp(appId) {
    if (draft.appId) draft = fresh(appId);
    else draft = { ...draft, appId, sent: null };
    errors = {};
    formNotice = undefined;
    returned = false;
    save();
    render();
    document.getElementById("choice-" + APP_FIELD + "-" + appId)?.focus();
  }
  function field(parent, q) {
    const choice = q.type === "choice";
    const box = el(choice ? "fieldset" : "div", undefined, "report-field");
    box.id = "box-" + q.id;
    const name = el(choice ? "legend" : "label", q[language]);
    if (!choice) name.htmlFor = "field-" + q.id;
    if (!q.required)
      name.append(el("span", tr("任意", "Optional"), "report-optional"));
    box.append(name);
    if (q.hint) {
      const hint = el("p", q.hint[language], "report-hint");
      hint.id = "hint-" + q.id;
      box.append(hint);
    }
    const text = fieldText(q);
    if (choice) {
      const options = el("div", undefined, "report-options");
      for (const option of q.choices) {
        const label = el("label");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "field-" + q.id;
        radio.id = "choice-" + q.id + "-" + option.value;
        radio.value = option.value;
        radio.checked = text === option.value;
        radio.addEventListener("change", () => {
          dismissNotices();
          if (q.id === APP_FIELD) selectApp(option.value);
          else editField(q, option.value);
        });
        label.append(radio, el("span", option[language]));
        options.append(label);
      }
      box.append(options);
    } else {
      const input = el(
        q.type === "line" ? "input" : "textarea",
        undefined,
        "report-input",
      );
      input.id = "field-" + q.id;
      input.value = text;
      // Typing keeps a notice that a failed save just showed.
      input.addEventListener("input", () => editField(q, input.value));
      // Enter in a one-line field reviews, except while it confirms a conversion.
      if (q.type === "line")
        input.addEventListener("keydown", (event) => {
          if (
            event.key === "Enter" &&
            !event.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            review();
          }
        });
      const count = el("p", undefined, "report-count");
      count.id = "count-" + q.id;
      box.append(input, count);
    }
    parent.append(box, liveSlot("status-" + q.id));
    decorate(q);
  }
  // A problem is announced on the first radio (plan 13 §3.2); otherwise the
  // chosen one keeps the focus, as arrow keys expect.
  function focusField(id, isProblem = false) {
    const box = document.getElementById("box-" + id);
    (
      (isProblem ? null : box?.querySelector("input:checked")) ??
      box?.querySelector("input, textarea")
    )?.focus();
  }
  function focusFirstField() {
    const first = formQuestions()[0];
    if (first) focusField(first.id);
  }
  // Plan 13 §3.4: errors stay hidden when returning to edit.
  function showForm() {
    screen = "form";
    preview = undefined;
    consent = false;
    token = "";
    message = undefined;
    render();
    focusFirstField();
  }
  function returnToForm(target, fieldId) {
    screen = "form";
    preview = undefined;
    consent = false;
    token = "";
    message = undefined;
    returned = true;
    errors = target === "field" ? { [fieldId]: "server" } : {};
    formNotice = target === "field" ? undefined : "updated";
    render();
    if (target === "field") focusField(fieldId, true);
    else focusCurrent();
  }
  function review() {
    if (busy) return;
    dismissNotices();
    formNotice = undefined;
    const { problems } = checkForm(formQuestions(), {
      ...draft.texts,
      [APP_FIELD]: draft.appId,
    });
    errors = problems;
    if (Object.keys(problems).length) {
      render();
      focusField(formQuestions().find((q) => problems[q.id]).id, true);
      return;
    }
    void makePreview();
  }
  function form() {
    const section = el("section", undefined, "report-form");
    if (formNotice === "updated")
      section.append(
        focusable(
          "p",
          tr(
            "受付側が更新されました。ページを開き直してください（入力は残ります）。",
            "The service was updated. Please reload this page (your input is kept).",
          ),
          "report-error",
        ),
      );
    if (returned) copyButton(actions(section));
    root.append(section);
    for (const q of formQuestions()) field(section, q);
    const controls = actions(section);
    button(
      tr("送信内容を確認する", "Review report"),
      review,
      controls,
      "review",
      true,
    );
    button(
      tr("下書きを消す", "Clear draft"),
      () => startNew(false),
      controls,
      "clear",
    );
  }
  function displayAnswer(q, text) {
    const value = cleanAnswer(text ?? "");
    if (!value) return tr("（なし）", "(None)");
    return q.type === "choice"
      ? (q.choices.find((c) => c.value === value)?.[language] ?? value)
      : value;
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
  // Builds the review from the typed text. Invalid text goes back to the form.
  async function makePreview(nextMessage) {
    if (busy) return;
    if (locked()) {
      preview = draft.sent;
      screen = "preview";
      render();
      return;
    }
    const { problems, answers } = checkForm(questions(), draft.texts);
    if (!selectedApp() || Object.keys(problems).length) {
      errors = selectedApp() ? problems : { [APP_FIELD]: "choose" };
      screen = "form";
      render();
      focusField(formQuestions().find((q) => errors[q.id]).id, true);
      return;
    }
    busy = true;
    screen = "preview";
    preview = undefined;
    consent = false;
    token = "";
    message = nextMessage;
    errors = {};
    formNotice = undefined;
    returned = false;
    draft.sent = null;
    save();
    render();
    previewWaitMinutes = undefined;
    let result;
    try {
      result = await request("/preview", {
        appId: draft.appId,
        submissionId: draft.submissionId,
        answers,
      });
    } catch {
      result = undefined;
    }
    busy = false;
    if (result?.ok && validPreview(result.data)) {
      const { title, body, hash } = result.data;
      draft.sent = { answers, title, body, hash };
      save();
      preview = draft.sent;
    } else if (result?.status === 400) {
      const target = invalidTarget(result.data?.field, questions());
      if (target !== "fixed") {
        returnToForm(target, result.data.field);
        return;
      }
      screen = "preview-error";
    } else {
      if (result?.status === 429 && result.data?.retryAfterSeconds > 0)
        previewWaitMinutes = Math.ceil(result.data.retryAfterSeconds / 60);
      screen = "preview-error";
    }
    render();
    focusCurrent();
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
  // The reviewed title and body while they still match the text, otherwise the
  // typed answers listed by question.
  function copyText() {
    const formatted =
      screen === "preview-error"
        ? undefined
        : screen === "form"
          ? draft.sent
          : (preview ?? draft.sent);
    if (formatted) return formatted.title + "\n\n" + formatted.body;
    return questions()
      .map((q) => q[language] + "\n" + displayAnswer(q, draft.texts[q.id]))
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
  function startNew(keepTexts) {
    const appId = keepTexts ? draft.appId : defaultAppId();
    const texts = keepTexts ? { ...draft.texts } : {};
    clearStorage();
    draft = fresh(appId, texts);
    save();
    receipt = undefined;
    errors = {};
    formNotice = undefined;
    returned = false;
    showForm();
  }
  function rotateExpiredId() {
    if (Date.now() - draft.idAt <= RETENTION_MS) return false;
    draft = {
      ...fresh(draft.appId, { ...draft.texts }),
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
      !draft.sent ||
      draft.stale ||
      draft.state === "exhausted"
    )
      return;
    if (rotateExpiredId()) {
      await makePreview();
      return;
    }
    // A resend uses exactly what was reviewed, whatever the questions are now.
    const data = {
      appId: draft.appId,
      submissionId: draft.submissionId,
      answers: draft.sent.answers,
      startedAt: draft.startedAt,
      consent: true,
      honeypot: document.getElementById("website").value,
      hash: draft.sent.hash,
      turnstileToken: token,
    };
    const previous = draft.state;
    draft = { ...draft, ...beginSendState(previous) };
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
      // The stored report can no longer match what the worker would accept.
      if (staleAfter(draft.state, result.status, outcome)) draft.stale = true;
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
      const target = invalidTarget(response.field, questions());
      if (
        draft.state === "unsent" &&
        result.status === 400 &&
        target !== "fixed"
      ) {
        returnToForm(target, response.field);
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
      button(tr("戻って直す", "Back to edit"), showForm, controls, "back");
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
    const clearSlot = liveSlot("clear-status");
    const saveSlot = liveSlot("save-status");
    root.append(clearSlot, saveSlot);
    if (clearNotice === "visible")
      fillSlotLater(
        clearSlot,
        clearText(),
        "clear-notice",
        () => clearNotice === "visible",
      );
    if (saveNotice === "visible")
      fillSlotLater(
        saveSlot,
        saveText(),
        "save-notice",
        () => saveNotice === "visible",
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
    if (screen === "form") {
      form();
      return;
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
      button(tr("戻って直す", "Back to edit"), showForm, controls, "back");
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
  // An unsent draft always opens the form; only the user asks for a review.
  function openDraft() {
    draft = load() ?? fresh(defaultAppId());
    if (!selectedApp()) {
      draft.appId = defaultAppId();
      // The review was for another app.
      draft.sent = null;
    }
    language = draft.language;
    // Consent given for an earlier report does not carry over.
    consent = false;
    token = "";
    errors = {};
    formNotice = undefined;
    returned = false;
    save();
    if (locked()) {
      preview = draft.sent;
      screen = "preview";
      render();
    } else showForm();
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
    if (held) openDraft();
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
      openDraft();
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
