const state = {
  connected: false,
  config: null,
  chats: [],
  topics: [],
  messages: [],
  activeChatId: null,
  activeTopicId: null,
  eventSource: null,
};

const nodes = {
  accountLabel: document.querySelector("#account-label"),
  unreadList: document.querySelector("#unread-list"),
  chatList: document.querySelector("#chat-list"),
  topicList: document.querySelector("#topic-list"),
  messageList: document.querySelector("#message-list"),
  toast: document.querySelector("#toast"),
  chatTitle: document.querySelector("#chat-title"),
  topicTitle: document.querySelector("#topic-title"),
  syncButton: document.querySelector("#sync-button"),
  exportButton: document.querySelector("#export-button"),
  exportMenu: document.querySelector("#export-menu"),
  exportTopicMarkdown: document.querySelector("#export-topic-md"),
  exportTopicJson: document.querySelector("#export-topic-json"),
  searchInput: document.querySelector("#search-input"),
  replyForm: document.querySelector("#reply-form"),
  replyText: document.querySelector("#reply-text"),
  composeButton: document.querySelector("#compose-button"),
  composeDialog: document.querySelector("#compose-dialog"),
  composeForm: document.querySelector("#compose-form"),
  composeCancel: document.querySelector("#compose-cancel"),
  composeTo: document.querySelector("#compose-to"),
  composeSubject: document.querySelector("#compose-subject"),
  composeText: document.querySelector("#compose-text"),
  settingsButton: document.querySelector("#settings-button"),
  settingsDialog: document.querySelector("#settings-dialog"),
  settingsForm: document.querySelector("#settings-form"),
  settingsClose: document.querySelector("#settings-close"),
  disconnectButton: document.querySelector("#disconnect-button"),
  settingsError: document.querySelector("#settings-error"),
  smtpEnabled: document.querySelector("#smtp-enabled"),
  smtpFields: document.querySelector("#smtp-fields"),
};

await boot();

async function boot() {
  state.config = await apiGet("/client-config.json");
  state.connected = Boolean(state.config.connected);
  bindEvents();
  fillSettingsDefaults(state.config.defaults ?? {});
  renderConnectionState();

  if (state.connected) {
    subscribeEvents();
    await loadChats();
  } else {
    nodes.settingsDialog.showModal();
  }
}

function bindEvents() {
  nodes.settingsButton.addEventListener("click", () => {
    nodes.settingsDialog.showModal();
  });

  nodes.settingsClose.addEventListener("click", () => {
    nodes.settingsDialog.close();
  });

  nodes.smtpEnabled.addEventListener("change", () => {
    renderSmtpFields();
  });

  nodes.settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await withUiError(() => connectMailbox(readSettingsForm()));
  });

  nodes.disconnectButton.addEventListener("click", async () => {
    await withUiError(async () => {
      await apiPost("/api/disconnect", {});
      state.connected = false;
      state.chats = [];
      state.topics = [];
      state.messages = [];
      state.activeChatId = null;
      state.activeTopicId = null;
      state.eventSource?.close();
      renderConnectionState();
      renderChats();
      renderTopics();
      renderExportState();
      renderEmpty("No mailbox connected", "Open settings and connect a mail server.");
      showToast("Disconnected");
    });
  });

  nodes.syncButton.addEventListener("click", async () => {
    await withUiError(() => syncMailbox());
  });

  nodes.exportButton.addEventListener("click", (event) => {
    event.stopPropagation();
    nodes.exportMenu.classList.toggle("hidden");
  });

  nodes.exportTopicMarkdown.addEventListener("click", () => {
    exportCurrent("topic", "md");
  });

  nodes.exportTopicJson.addEventListener("click", () => {
    exportCurrent("topic", "json");
  });

  document.addEventListener("click", () => {
    nodes.exportMenu.classList.add("hidden");
  });

  nodes.searchInput.addEventListener("input", () => {
    renderChats();
  });

  nodes.replyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = nodes.replyText.value.trim();
    const lastMessage = state.messages.at(-1);
    if (!text || !state.activeTopicId || !lastMessage) {
      return;
    }

    await withUiError(async () => {
      await apiPost("/api/messages/reply", {
        topicId: state.activeTopicId,
        messageId: lastMessage.id,
        from: { email: state.config.localAddress },
        text,
      });
      nodes.replyText.value = "";
      await openTopic(state.activeTopicId);
    });
  });

  nodes.composeButton.addEventListener("click", () => {
    nodes.composeDialog.showModal();
  });

  nodes.composeCancel.addEventListener("click", () => {
    nodes.composeDialog.close();
  });

  nodes.composeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const to = nodes.composeTo.value.trim();
    const subject = nodes.composeSubject.value.trim();
    const text = nodes.composeText.value.trim();
    if (!to || !subject || !text) {
      return;
    }

    await withUiError(async () => {
      await apiPost("/api/messages", {
        chatId: `manual:${to.toLowerCase()}`,
        from: { email: state.config.localAddress },
        to: [{ email: to }],
        subject,
        text,
      });
      nodes.composeDialog.close();
      nodes.composeForm.reset();
      await loadChats();
    });
  });
}

async function connectMailbox(settings) {
  setBusy(true);
  clearSettingsError();
  try {
    showToast("Connecting and syncing mailbox...");
    const result = await apiPost("/api/connect", settings);
    state.connected = true;
    state.config = {
      ...state.config,
      connected: true,
      localAddress: result.localAddress,
      maxMessages: result.maxMessages,
      smtpEnabled: result.smtpEnabled,
    };
    state.activeChatId = null;
    state.activeTopicId = null;
    state.messages = [];
    nodes.settingsDialog.close();
    renderConnectionState();
    subscribeEvents();
    await loadChats();
    showToast(`Imported ${result.sync.imported}, skipped ${result.sync.skipped}`);
  } finally {
    setBusy(false);
  }
}

function subscribeEvents() {
  state.eventSource?.close();
  state.eventSource = new EventSource("/api/events");
  state.eventSource.addEventListener("message.created", () => {
    void refreshActiveView();
  });
  state.eventSource.addEventListener("topic.updated", () => {
    void refreshActiveView();
  });
  state.eventSource.addEventListener("chat.updated", () => {
    void loadChats();
  });
  state.eventSource.addEventListener("sync.started", () => {
    showToast("Syncing...");
  });
  state.eventSource.addEventListener("sync.completed", (event) => {
    const result = JSON.parse(event.data);
    showToast(`Imported ${result.imported}, skipped ${result.skipped}`);
    void loadChats();
  });
  state.eventSource.addEventListener("sync.failed", (event) => {
    const payload = JSON.parse(event.data);
    showToast(payload.failure?.reason ?? "Sync failed");
  });
}

async function syncMailbox() {
  setBusy(true);
  try {
    const result = await apiPost("/api/sync", {
      maxMessages: state.config.maxMessages,
      useStoredCursor: false,
    });
    showToast(`Imported ${result.imported}, skipped ${result.skipped}`);
    await loadChats();
  } finally {
    setBusy(false);
  }
}

async function refreshActiveView() {
  await loadChats();
  if (state.activeChatId) {
    await openChat(state.activeChatId);
  }
  if (state.activeTopicId) {
    await openTopic(state.activeTopicId);
  }
}

async function loadChats() {
  state.chats = await apiGet("/api/chats");
  renderChats();

  if (!state.chats.length) {
    renderEmpty("Mailbox synced", "No chats were indexed from this mailbox yet.");
    return;
  }

  if (!state.activeChatId) {
    await openChat(state.chats[0].id);
  }
}

async function openChat(chatId) {
  state.activeChatId = chatId;
  state.activeTopicId = null;
  state.messages = [];
  const chat = state.chats.find((item) => item.id === chatId);
  nodes.chatTitle.textContent = chat?.title ?? "Chat";
  nodes.topicTitle.textContent = chat
    ? `${chat.kind} · ${chat.participants.length} participants`
    : "";
  nodes.replyForm.classList.add("hidden");
  renderEmpty("Select a thread", "Pick an email thread from the right column.");
  state.topics = await apiGet(`/api/chats/${encodeURIComponent(chatId)}/topics`);
  renderChats();
  renderTopics();
  renderExportState();

  if (state.topics.length) {
    await openTopic(state.topics[0].id);
  }
}

async function openTopic(topicId) {
  state.activeTopicId = topicId;
  const topic = state.topics.find((item) => item.id === topicId);
  nodes.topicTitle.textContent = topic?.subject || "(no subject)";
  state.messages = await apiGet(`/api/topics/${encodeURIComponent(topicId)}/messages`);
  renderTopics();
  renderMessages();
  renderExportState();
}

function renderConnectionState() {
  nodes.accountLabel.textContent = state.connected
    ? `${state.config.localAddress} · ${state.config.smtpEnabled ? "SMTP on" : "read-only"}`
    : "Not connected";
  nodes.syncButton.disabled = !state.connected;
  nodes.composeButton.disabled = !state.connected || !state.config.smtpEnabled;
  nodes.disconnectButton.disabled = !state.connected;
  renderExportState();
}

function renderExportState() {
  const hasTopic = state.connected && Boolean(state.activeTopicId);
  nodes.exportButton.disabled = !hasTopic;
  nodes.exportTopicMarkdown.disabled = !hasTopic;
  nodes.exportTopicJson.disabled = !hasTopic;
}

function exportCurrent(_scope, format) {
  if (!state.activeTopicId) {
    return;
  }

  const link = document.createElement("a");
  link.href = `/api/topics/${encodeURIComponent(state.activeTopicId)}/export.${format}`;
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
  nodes.exportMenu.classList.add("hidden");
}

function renderChats() {
  const query = nodes.searchInput.value.trim().toLowerCase();
  const chats = query
    ? state.chats.filter((chat) => chat.title.toLowerCase().includes(query))
    : state.chats;
  const unread = chats.filter((chat) => chat.unreadCount > 0);

  nodes.unreadList.replaceChildren(
    ...(unread.length
      ? unread.map((chat) => chatButton(chat))
      : [emptyLine(state.connected ? "No unread chats" : "Connect mailbox")]),
  );
  nodes.chatList.replaceChildren(
    ...(chats.length ? chats.map((chat) => chatButton(chat)) : [emptyLine("No chats")]),
  );
}

function renderTopics() {
  nodes.topicList.replaceChildren(
    ...(state.topics.length
      ? state.topics.map((topic) => topicButton(topic))
      : [emptyLine("No threads")]),
  );
}

function renderMessages() {
  nodes.replyForm.classList.toggle("hidden", !state.config.smtpEnabled);
  nodes.messageList.className = "messages";
  nodes.messageList.replaceChildren(...state.messages.map((message) => messageNode(message)));
  nodes.messageList.scrollTop = nodes.messageList.scrollHeight;
}

function renderEmpty(title, text) {
  nodes.messageList.className = "messages empty";
  const wrapper = document.createElement("div");
  wrapper.className = "empty-state";
  wrapper.append(textNode(title, "h3"), textNode(text, "p"));
  nodes.messageList.replaceChildren(wrapper);
}

function chatButton(chat) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = chat.id === state.activeChatId ? "channel active" : "channel";
  button.addEventListener("click", () => void openChat(chat.id));

  const avatar = textNode(initials(chat.title), "span", "avatar");
  const label = textNode(chat.title, "span", "channel-name");
  const badge = chat.unreadCount > 0 ? textNode(String(chat.unreadCount), "span", "badge") : null;
  button.append(avatar, label);
  if (badge) {
    button.append(badge);
  }
  return button;
}

function topicButton(topic) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = topic.id === state.activeTopicId ? "topic active" : "topic";
  button.addEventListener("click", () => void openTopic(topic.id));
  button.append(
    textNode(topic.subject || "(no subject)", "span", "topic-subject"),
    textNode(
      `${topic.messageCount} messages · ${formatDate(topic.lastMessageAt)}`,
      "span",
      "topic-meta",
    ),
  );
  if (topic.unreadCount > 0) {
    button.append(textNode(String(topic.unreadCount), "span", "badge"));
  }
  return button;
}

function messageNode(message) {
  const article = document.createElement("article");
  article.className = `message ${message.direction}`;

  const senderName = message.direction === "outgoing" ? "You" : participantName(message.from);
  const avatar = textNode(initials(senderName), "span", "message-avatar");
  const body = document.createElement("div");
  body.className = "message-content";

  const header = document.createElement("div");
  header.className = "message-header";
  header.append(
    textNode(senderName, "strong"),
    textNode(formatTime(message.sentAt), "span", "message-time"),
  );

  if (message.display?.forwarded) {
    body.append(forwardedBadge(message.display.forwarded));
  }

  const text = document.createElement("div");
  text.className = "message-body";
  text.textContent =
    message.display?.text || message.body?.text || stripHtml(message.body?.html) || "";

  body.append(header, text);
  const hiddenParts = hiddenPartsNode(message.display?.hiddenParts);
  if (hiddenParts) {
    body.append(hiddenParts);
  }

  if (message.attachments?.length) {
    const attachments = document.createElement("div");
    attachments.className = "attachments";
    attachments.append(
      ...message.attachments.map((attachment) =>
        textNode(`${attachment.filename} · ${formatSize(attachment.size)}`, "span", "attachment"),
      ),
    );
    body.append(attachments);
  }

  if (message.direction === "outgoing") {
    article.append(body);
  } else {
    article.append(avatar, body);
  }
  return article;
}

function forwardedBadge(forwarded) {
  const node = document.createElement("div");
  node.className = "forwarded-badge";
  const from = forwarded.from ? participantName(forwarded.from) : "unknown sender";
  node.textContent = `Forwarded from ${from}`;
  return node;
}

function hiddenPartsNode(hiddenParts) {
  if (!hiddenParts) {
    return null;
  }

  const wrapper = document.createElement("div");
  wrapper.className = "hidden-parts";
  appendHiddenPart(wrapper, "Show forwarding details", hiddenParts.forwardingHeaders);
  appendHiddenPart(wrapper, "Show quoted text", hiddenParts.quotedText);
  appendHiddenPart(wrapper, "Show signature", hiddenParts.signature);
  return wrapper.childElementCount ? wrapper : null;
}

function appendHiddenPart(wrapper, label, text) {
  if (!text) {
    return;
  }

  const details = document.createElement("details");
  details.className = "hidden-part";
  const summary = document.createElement("summary");
  summary.textContent = label;
  const content = textNode(text, "pre");
  details.append(summary, content);
  wrapper.append(details);
}

function readSettingsForm() {
  return {
    localAddress: value("#local-address"),
    maxMessages: numberValue("#max-messages"),
    imap: {
      host: value("#imap-host"),
      port: numberValue("#imap-port"),
      secure: checked("#imap-secure"),
      user: value("#imap-user"),
      pass: value("#imap-pass"),
      mailbox: value("#imap-mailbox") || "INBOX",
    },
    smtp: {
      enabled: checked("#smtp-enabled"),
      host: value("#smtp-host"),
      port: numberValue("#smtp-port"),
      secure: checked("#smtp-secure"),
      user: value("#smtp-user"),
      pass: value("#smtp-pass"),
    },
  };
}

function fillSettingsDefaults(defaults) {
  setValue("#local-address", defaults.localAddress);
  setValue("#max-messages", defaults.maxMessages ?? 50);
  setValue("#imap-host", defaults.imap?.host);
  setValue("#imap-port", defaults.imap?.port ?? 993);
  setValue("#imap-user", defaults.imap?.user);
  setValue("#imap-pass", defaults.imap?.pass);
  setValue("#imap-mailbox", defaults.imap?.mailbox ?? "INBOX");
  setChecked("#imap-secure", defaults.imap?.secure ?? true);
  setChecked("#smtp-enabled", defaults.smtp?.enabled ?? false);
  setValue("#smtp-host", defaults.smtp?.host);
  setValue("#smtp-port", defaults.smtp?.port ?? 465);
  setValue("#smtp-user", defaults.smtp?.user);
  setValue("#smtp-pass", defaults.smtp?.pass);
  setChecked("#smtp-secure", defaults.smtp?.secure ?? true);
  renderSmtpFields();
}

function renderSmtpFields() {
  const disabled = !nodes.smtpEnabled.checked;
  nodes.smtpFields.classList.toggle("disabled", disabled);
  for (const input of nodes.smtpFields.querySelectorAll("input")) {
    input.disabled = disabled;
  }
}

function emptyLine(text) {
  return textNode(text, "div", "empty-line");
}

function textNode(text, tagName, className) {
  const node = document.createElement(tagName);
  node.textContent = text ?? "";
  if (className) {
    node.className = className;
  }
  return node;
}

function participantName(value) {
  if (!value) {
    return "";
  }
  return value.name || value.email;
}

function initials(value) {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function formatDate(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function formatTime(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function formatSize(value) {
  if (value < 1024) {
    return `${value} B`;
  }
  if (value < 1024 * 1024) {
    return `${Math.round(value / 1024)} KB`;
  }
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function stripHtml(value) {
  if (!value) {
    return "";
  }
  const template = document.createElement("template");
  template.innerHTML = value;
  return template.content.textContent ?? "";
}

function showToast(text) {
  nodes.toast.textContent = text;
  nodes.toast.classList.remove("hidden");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => nodes.toast.classList.add("hidden"), 3500);
}

async function withUiError(action) {
  try {
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed";
    setSettingsError(message);
    showToast(message);
  }
}

function setSettingsError(message) {
  nodes.settingsError.textContent = message;
  nodes.settingsError.classList.remove("hidden");
}

function clearSettingsError() {
  nodes.settingsError.textContent = "";
  nodes.settingsError.classList.add("hidden");
}

function setBusy(busy) {
  nodes.syncButton.disabled = busy || !state.connected;
  for (const node of nodes.settingsForm.querySelectorAll("button, input, textarea")) {
    node.disabled = busy;
  }
  if (!busy) {
    renderSmtpFields();
  }
}

function value(selector) {
  return document.querySelector(selector).value.trim();
}

function numberValue(selector) {
  const parsed = Number(value(selector));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function checked(selector) {
  return document.querySelector(selector).checked;
}

function setValue(selector, valueToSet) {
  if (valueToSet !== undefined) {
    document.querySelector(selector).value = valueToSet;
  }
}

function setChecked(selector, valueToSet) {
  document.querySelector(selector).checked = Boolean(valueToSet);
}

async function apiGet(path) {
  const response = await fetch(path);
  return readResponse(response);
}

async function apiPost(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return readResponse(response);
}

async function readResponse(response) {
  if (response.status === 204) {
    return undefined;
  }
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message ?? "Request failed");
  }
  return payload;
}
