function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style" && v && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node[k] = v;
  }
  for (const c of children) {
    if (c !== undefined && c !== null) node.append(c);
  }
  return node;
}

function formatTime(iso) {
  if (!iso) return "ещё не было";
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function pluralChats(n) {
  const num = Number(n) || 0;
  const mod10 = num % 10;
  const mod100 = num % 100;
  if (mod10 === 1 && mod100 !== 11) return `${num} чат`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${num} чата`;
  return `${num} чатов`;
}

function formatError(prefix, err) {
  const msg = String(err?.message || err || "Неизвестная ошибка");
  if (/ETIMEDOUT|timed out/i.test(msg)) {
    return `${prefix}: iCloud Drive временно не отвечает (ETIMEDOUT). Подождите несколько секунд, пока iCloud завершит загрузку файлов, и повторите попытку.`;
  }
  return `${prefix}: ${msg}`;
}

function formatDeletionParts(res) {
  const parts = [];
  if (res.deleted > 0) parts.push(`удалено чатов — ${res.deleted}`);
  if (res.deletedRecords > 0) parts.push(`удалено записей графа — ${res.deletedRecords}`);
  return parts;
}

const CLOUD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';

const ARROW_UP_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>';

const ARROW_DOWN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>';

const REFRESH_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';

function makeIconButton(doc, svg, title, btnStyle) {
  const btn = el(doc, "button", {
    type: "button",
    style: btnStyle,
    title,
    ariaLabel: title,
  });
  btn.innerHTML = svg;
  return btn;
}

function mountSyncPanel(ctx, container, signal, { inDialog = false } = {}) {
  const doc = container.ownerDocument;
  const root = el(doc, "div", {
    style: {
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      width: "100%",
      maxWidth: inDialog ? "none" : "460px",
      fontSize: "13px",
      lineHeight: "1.45",
      boxSizing: "border-box",
    },
  });

  const panelRow = el(doc, "div", {
    style: inDialog
      ? {
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "18px",
          width: "100%",
          padding: "26px 2px 4px 2px",
          boxSizing: "border-box",
        }
      : {
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "16px",
          width: "100%",
          padding: "12px 14px",
          borderRadius: "10px",
          border: "1px solid rgba(128,128,128,0.28)",
          boxSizing: "border-box",
        },
  });

  const statusText = el(doc, "div", {
    style: { fontWeight: "500", fontSize: "13.5px" },
    textContent: "Загрузка статуса iCloud...",
  });
  const countsText = el(doc, "div", {
    style: { opacity: "0.88", fontSize: "13px" },
    textContent: "",
  });
  const lastSyncText = el(doc, "div", {
    style: { opacity: "0.78", fontSize: "13px" },
    textContent: "",
  });

  const details = el(
    doc,
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        flex: "1 1 auto",
        minWidth: "0",
      },
    },
    statusText,
    countsText,
    lastSyncText
  );

  const divider = el(doc, "div", {
    style: {
      width: "1px",
      alignSelf: "stretch",
      background: "rgba(128,128,128,0.32)",
      flexShrink: "0",
    },
  });

  const btnStyle = {
    width: "34px",
    height: "34px",
    flex: "0 0 34px",
    padding: "0",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "8px",
    border: "1px solid rgba(128,128,128,0.45)",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    lineHeight: "1",
    boxSizing: "border-box",
  };

  const pushBtn = makeIconButton(doc, ARROW_UP_SVG, "Отправить в облако", btnStyle);
  const pullBtn = makeIconButton(doc, ARROW_DOWN_SVG, "Загрузить из облака", btnStyle);
  const refreshBtn = makeIconButton(doc, REFRESH_SVG, "Обновить данные", btnStyle);

  const btnCol = el(
    doc,
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: "0",
      },
    },
    pushBtn,
    pullBtn,
    refreshBtn
  );

  const feedback = el(doc, "div", {
    style: {
      display: "none",
      fontSize: "12px",
      opacity: "0.9",
      whiteSpace: "pre-wrap",
      paddingTop: "4px",
      borderTop: "1px solid rgba(128,128,128,0.2)",
    },
  });

  const setFeedback = text => {
    feedback.textContent = text || "";
    feedback.style.display = text ? "block" : "none";
  };

  panelRow.append(details, divider, btnCol);
  root.append(panelRow, feedback);
  container.append(root);

  const setBusy = busy => {
    pushBtn.disabled = busy;
    pullBtn.disabled = busy;
    refreshBtn.disabled = busy;
    pushBtn.style.opacity = busy ? "0.55" : "1";
    pullBtn.style.opacity = busy ? "0.55" : "1";
    refreshBtn.style.opacity = busy ? "0.55" : "1";
    pushBtn.style.cursor = busy ? "default" : "pointer";
    pullBtn.style.cursor = busy ? "default" : "pointer";
    refreshBtn.style.cursor = busy ? "default" : "pointer";
  };

  const renderStatus = s => {
    if (signal.aborted || !s) return;
    if (!s.found) {
      statusText.textContent = "iCloud Drive: не найден";
      countsText.textContent = `Локально: ${pluralChats(s.localChats)} · В облаке: ${pluralChats(0)}`;
      lastSyncText.textContent = "Проверьте, что включён iCloud Drive.";
      return;
    }
    statusText.textContent = "iCloud Drive: подключён";
    countsText.textContent = `Локально: ${pluralChats(s.localChats)} · В облаке: ${pluralChats(s.cloudChats)}`;
    lastSyncText.textContent = `Последняя выгрузка: ${formatTime(s.meta?.lastPushAt)}`;
  };

  async function refresh() {
    try {
      const s = await ctx.call("status");
      renderStatus(s);
    } catch (err) {
      if (!signal.aborted) setFeedback(formatError("Ошибка", err));
    }
  }

  pushBtn.addEventListener("click", async () => {
    setBusy(true);
    setFeedback("Выгружаю чаты, граф и удаления в iCloud...");
    try {
      const res = await ctx.call("push");
      if (signal.aborted) return;
      renderStatus(res.status);
      const parts = [];
      if (res.pushed > 0) parts.push(`выгружено файлов — ${res.pushed}`);
      parts.push(...formatDeletionParts(res));
      setFeedback(
        parts.length > 0
          ? `Готово: ${parts.join(", ")}.`
          : "Всё уже актуально в iCloud."
      );
    } catch (err) {
      if (!signal.aborted) setFeedback(formatError("Ошибка выгрузки", err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  refreshBtn.addEventListener("click", async () => {
    setBusy(true);
    setFeedback("Обновляю данные из iCloud...");
    try {
      const res = await ctx.call("refresh");
      if (signal.aborted) return;
      renderStatus(res.status);
      const parts = [];
      if (res.pulled > 0) parts.push(`подтянуто файлов — ${res.pulled}`);
      parts.push(...formatDeletionParts(res));
      setFeedback(
        parts.length > 0
          ? `Обновлено: ${parts.join(", ")}. Обновите страницу, чтобы увидеть актуальные чаты.`
          : "Данные уже актуальны в iCloud."
      );
    } catch (err) {
      if (!signal.aborted) setFeedback(formatError("Ошибка обновления", err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  pullBtn.addEventListener("click", async () => {
    setBusy(true);
    setFeedback("Подтягиваю сохранения и удаления из iCloud...");
    try {
      const res = await ctx.call("pull");
      if (signal.aborted) return;
      renderStatus(res.status);
      const parts = [];
      if (res.pulled > 0) parts.push(`подтянуто файлов — ${res.pulled}`);
      parts.push(...formatDeletionParts(res));
      setFeedback(
        parts.length > 0
          ? `Готово: ${parts.join(", ")} (локальный бэкап сохранён). Перезапустите LearnHarness или обновите страницу, чтобы увидеть актуальные чаты.`
          : "Локальная копия уже совпадает с облаком."
      );
    } catch (err) {
      if (!signal.aborted) setFeedback(formatError("Ошибка загрузки", err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  refresh();
  return () => container.replaceChildren();
}

export function activate(ctx) {
  ctx.registerAction({
    id: "icloud-sync-dialog",
    name: "iCloud Sync",
    icon: CLOUD_SVG,
    run() {
      const dialogController = new AbortController();
      const onHostAbort = () => dialogController.abort();
      ctx.signal.addEventListener("abort", onHostAbort, { once: true });
      ctx.ui.openDialog(
        {
          title: "iCloud Sync",
          content: container => {
            const dispose = mountSyncPanel(ctx, container, dialogController.signal, { inDialog: true });
            return () => {
              dialogController.abort();
              ctx.signal.removeEventListener("abort", onHostAbort);
              dispose?.();
            };
          },
        },
        { signal: ctx.signal }
      );
    },
  });

  // Compact icon-only button in lesson top-bar + entry in sidebar
  ctx.placeAction({ id: "icloud-sidebar", actionId: "icloud-sync-dialog", location: "sidebar" });
  ctx.placeAction({
    id: "icloud-topbar",
    actionId: "icloud-sync-dialog",
    location: "top-bar",
    sessions: ["teaching", "practice"],
    iconOnly: true,
  });

  ctx.registerSettings((container, signal) => mountSyncPanel(ctx, container, signal, { inDialog: false }));
}
