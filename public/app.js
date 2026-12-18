(() => {
  "use strict";

  const RETENTION_DAYS = 30;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const COLORS = [
    "#6366f1", "#0ea5e9", "#10b981", "#f59e0b",
    "#ec4899", "#8b5cf6", "#14b8a6", "#f43f5e",
  ];
  const EMOJIS = [
    "😀", "😄", "😂", "🥰", "😍", "😎", "🤩", "🤔",
    "👍", "👏", "🙌", "🔥", "❤️", "🎉", "✨", "🚀",
    "📷", "🎬", "🎤", "📞", "💻", "☕", "🍕", "🌙",
    "✅", "❌", "⭐", "💯", "🙏", "😅", "😴", "🥳",
  ];

  // Use sessionStorage first so opening a second tab gives an independent identity option,
  // fallback to localStorage for persistent returning users.
  const storageKey = "chat30_profile_v1";

  const state = {
    user: loadProfile(),
    rooms: [],
    activeRoomId: "general",
    messages: [],
    onlineUsers: [],
    ws: null,
    wsConnected: false,
    searchQuery: "",
    replyTo: null,
    typingUsers: new Map(), // userId -> { name, timeout }
    myTypingTimeout: null,
    // Voice note recorder
    mediaRecorder: null,
    recordedChunks: [],
    recStartAt: 0,
    recTimerInterval: null,
    recCancelled: false,
    // WebRTC call state
    pc: null,
    localStream: null,
    screenTrack: null,
    callPeer: null,
    callMode: "video", // 'audio' | 'video'
    callRoomId: null,
    callStartedAt: null,
    callTimerInterval: null,
    callRingInterval: null,
    pendingOffer: null,
    micEnabled: true,
    camEnabled: true,
    isScreenSharing: false,
    audioCtx: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function loadProfile() {
    try {
      const raw = sessionStorage.getItem(storageKey) || localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.id && parsed.name) return parsed;
      }
    } catch {}
    return null;
  }

  function saveProfile(profile) {
    state.user = profile;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(profile));
      localStorage.setItem(storageKey, JSON.stringify(profile));
    } catch {}
  }

  function randomId(prefix = "u") {
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
  }

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return parts[0].slice(0, 2).toUpperCase();
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function linkify(text) {
    const escaped = escapeHtml(text);
    const withLinks = escaped.replace(
      /(https?:\/\/[^\s<]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return withLinks.replace(/\n/g, "<br>");
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatDateLabel(ts) {
    const d = new Date(ts);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfMsg = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((startOfToday - startOfMsg) / DAY_MS);
    if (diffDays === 0) return "Today";
    if (diffDays === 1) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function daysUntilExpiry(ts) {
    const expiresAt = ts + RETENTION_DAYS * DAY_MS;
    return Math.max(0, Math.ceil((expiresAt - Date.now()) / DAY_MS));
  }

  function toast(msg, duration = 3200) {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    $("toastContainer").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, duration);
  }

  // -------------------------------------------------------------------------
  // Theme & Profile
  // -------------------------------------------------------------------------

  function initTheme() {
    const saved = localStorage.getItem("chat30_theme") || "dark";
    document.documentElement.setAttribute("data-theme", saved);
    $("themeToggleBtn").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", cur);
      localStorage.setItem("chat30_theme", cur);
    });
  }

  function renderMyProfile() {
    if (!state.user) return;
    $("myName").textContent = state.user.name;
    $("myAvatar").textContent = initials(state.user.name);
    $("myAvatar").style.background = state.user.color;
  }

  function openProfileModal(isFirstRun = false) {
    const modal = $("profileModal");
    const input = $("profileNameInput");
    const swatches = $("colorSwatches");
    let chosenColor = state.user ? state.user.color : COLORS[Math.floor(Math.random() * COLORS.length)];

    input.value = state.user ? state.user.name : "";
    swatches.innerHTML = "";
    COLORS.forEach((c) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `swatch ${c === chosenColor ? "selected" : ""}`;
      btn.style.background = c;
      btn.addEventListener("click", () => {
        chosenColor = c;
        swatches.querySelectorAll(".swatch").forEach((s) => s.classList.remove("selected"));
        btn.classList.add("selected");
      });
      swatches.appendChild(btn);
    });

    modal.classList.remove("hidden");
    setTimeout(() => input.focus(), 40);

    const commit = () => {
      const name = input.value.trim();
      if (!name) {
        toast("Please enter a display name");
        input.focus();
        return;
      }
      const profile = {
        id: state.user ? state.user.id : randomId("u"),
        name,
        color: chosenColor,
      };
      saveProfile(profile);
      renderMyProfile();
      modal.classList.add("hidden");
      if (state.ws && state.wsConnected) {
        sendWs({ event: "auth", userId: profile.id, name: profile.name, color: profile.color });
      } else {
        connectWebSocket();
      }
      if (isFirstRun) toast(`Welcome, ${name}!`);
    };

    $("saveProfileBtn").onclick = commit;
    input.onkeydown = (e) => {
      if (e.key === "Enter") commit();
    };
  }

  // -------------------------------------------------------------------------
  // WebSocket Connection
  // -------------------------------------------------------------------------

  function wsUrl() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws`;
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function connectWebSocket() {
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }
    const ws = new WebSocket(wsUrl());
    state.ws = ws;

    ws.addEventListener("open", () => {
      state.wsConnected = true;
      updateWsStatus(true);
      if (state.user) {
        sendWs({
          event: "auth",
          userId: state.user.id,
          name: state.user.name,
          color: state.user.color,
        });
      }
    });

    ws.addEventListener("close", () => {
      state.wsConnected = false;
      updateWsStatus(false);
      setTimeout(() => {
        if (!state.wsConnected && state.user) connectWebSocket();
      }, 2500);
    });

    ws.addEventListener("message", (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleWsEvent(data);
    });
  }

  function updateWsStatus(online) {
    const dot = $("wsStatusDot");
    dot.className = `ws-dot ${online ? "online" : "offline"}`;
    dot.title = online ? "Connected (Real-time)" : "Reconnecting…";
  }

  function handleWsEvent(data) {
    switch (data.event) {
      case "auth_ok":
      case "presence":
        state.onlineUsers = data.onlineUsers || [];
        renderOnlineUsers();
        break;

      case "rooms_updated":
        loadRooms();
        break;

      case "new_message": {
        const msg = data.message;
        if (!msg) break;
        if (msg.roomId === state.activeRoomId) {
          if (!state.messages.some((m) => m.id === msg.id)) {
            state.messages.push(msg);
            renderMessages(true);
          }
        } else if (state.user && msg.senderId !== state.user.id) {
          toast(`${msg.senderName}: ${msg.type === "text" ? msg.content.slice(0, 45) : `Sent a ${msg.type}`}`);
        }
        loadRooms();
        break;
      }

      case "message_deleted":
        if (data.roomId === state.activeRoomId) {
          state.messages = state.messages.filter((m) => m.id !== data.messageId);
          renderMessages(false);
        }
        loadRooms();
        break;

      case "typing":
        if (data.roomId !== state.activeRoomId || !data.userId) break;
        if (data.isTyping) {
          clearTimeout(state.typingUsers.get(data.userId)?.timeout);
          const timeout = setTimeout(() => {
            state.typingUsers.delete(data.userId);
            renderTypingIndicator();
          }, 3000);
          state.typingUsers.set(data.userId, { name: data.name, timeout });
        } else {
          clearTimeout(state.typingUsers.get(data.userId)?.timeout);
          state.typingUsers.delete(data.userId);
        }
        renderTypingIndicator();
        break;

      // WebRTC signaling
      case "call_offer":
        handleIncomingCall(data);
        break;
      case "call_answer":
        handleCallAnswer(data);
        break;
      case "call_ice":
        handleRemoteIce(data);
        break;
      case "call_reject":
        toast(`${data.fromName || "User"} declined the call`);
        endCallCleanup(false);
        break;
      case "call_hangup":
        toast("Call ended");
        endCallCleanup(false);
        break;
      case "call_unavailable":
        toast(data.reason || "User is unavailable");
        endCallCleanup(false);
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Rooms & Messages
  // -------------------------------------------------------------------------

  async function loadRooms() {
    try {
      const res = await fetch("/api/rooms");
      const data = await res.json();
      state.rooms = data.rooms || [];
      if (data.onlineUsers) {
        state.onlineUsers = data.onlineUsers;
        renderOnlineUsers();
      }
      renderRooms();
    } catch (err) {
      console.error("Failed loading rooms:", err);
    }
  }

  function displayNameForRoom(room) {
    if (!room.isDm || !state.user) return room.name;
    const other = (room.participants || []).find((p) => p.id !== state.user.id);
    return other ? other.name : room.name;
  }

  function renderRooms() {
    const roomsEl = $("roomsList");
    const dmEl = $("dmList");
    roomsEl.innerHTML = "";
    dmEl.innerHTML = "";

    const channels = state.rooms.filter((r) => !r.isDm);
    const dms = state.rooms.filter((r) => r.isDm);

    const makeItem = (room) => {
      const btn = document.createElement("button");
      btn.className = `room-item ${room.id === state.activeRoomId ? "active" : ""}`;
      const title = displayNameForRoom(room);
      const timeLabel = room.lastMessageAt ? formatTime(room.lastMessageAt) : "";
      btn.innerHTML = `
        <div class="room-item-icon">${room.isDm ? escapeHtml(initials(title)) : "#"}</div>
        <div class="room-item-body">
          <div class="room-item-top">
            <span class="room-item-name">${escapeHtml(title)}</span>
            <span class="room-item-time">${escapeHtml(timeLabel)}</span>
          </div>
          <div class="room-item-preview">${escapeHtml(room.lastMessagePreview || room.description || "No messages yet")}</div>
        </div>
      `;
      btn.addEventListener("click", () => selectRoom(room.id));
      return btn;
    };

    channels.forEach((r) => roomsEl.appendChild(makeItem(r)));
    dms.forEach((r) => dmEl.appendChild(makeItem(r)));
    $("dmSection").classList.toggle("hidden", dms.length === 0);

    const active = state.rooms.find((r) => r.id === state.activeRoomId);
    if (active) {
      const title = displayNameForRoom(active);
      $("activeRoomName").textContent = title;
      $("activeRoomDesc").textContent = active.isDm
        ? "Direct message • 30-day history"
        : (active.description || "Group room • 30-day history");
      $("activeRoomBadge").textContent = active.isDm ? initials(title) : "#";
    }
  }

  function renderOnlineUsers() {
    const el = $("onlineUsersList");
    const users = state.onlineUsers || [];
    $("onlineCount").textContent = String(users.length);
    el.innerHTML = "";

    if (users.length === 0) {
      el.innerHTML = '<div style="font-size:12px;color:var(--text-soft);padding:4px 8px;">No one else online yet</div>';
      return;
    }

    users.forEach((u) => {
      const isMe = state.user && u.id === state.user.id;
      const row = document.createElement("div");
      row.className = "online-user-row";
      row.innerHTML = `
        <div class="avatar sm" style="background:${escapeHtml(u.color)}">${escapeHtml(initials(u.name))}</div>
        <div class="online-user-info" title="${isMe ? "You" : "Open direct message"}">
          <div class="online-user-name">${escapeHtml(u.name)}${isMe ? " (you)" : ""}</div>
          <div class="online-user-tag">● Online</div>
        </div>
        ${isMe ? "" : `
          <div class="online-quick-btns">
            <button class="icon-btn sm call-action" data-call="audio" title="Voice call ${escapeHtml(u.name)}">📞</button>
            <button class="icon-btn sm call-action" data-call="video" title="Video call ${escapeHtml(u.name)}">📹</button>
          </div>
        `}
      `;
      if (!isMe) {
        row.querySelector(".online-user-info").addEventListener("click", () => startDmWith(u));
        row.querySelector('[data-call="audio"]').addEventListener("click", () => initiateCall(u, "audio"));
        row.querySelector('[data-call="video"]').addEventListener("click", () => initiateCall(u, "video"));
      }
      el.appendChild(row);
    });
  }

  async function startDmWith(otherUser) {
    if (!state.user) return;
    try {
      const res = await fetch("/api/dm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userA: state.user, userB: otherUser }),
      });
      const data = await res.json();
      if (data.room) {
        await loadRooms();
        selectRoom(data.room.id);
      }
    } catch {
      toast("Could not start direct message");
    }
  }

  async function selectRoom(roomId) {
    state.activeRoomId = roomId;
    state.typingUsers.clear();
    renderTypingIndicator();
    clearReply();
    renderRooms();
    closeMobileSidebar();
    await loadMessages(roomId, state.searchQuery);
  }

  async function loadMessages(roomId, query = "") {
    try {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      params.set("limit", "300");
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/messages?${params}`);
      const data = await res.json();
      state.messages = data.messages || [];
      renderMessages(true);
    } catch (err) {
      console.error("Failed loading messages:", err);
    }
  }

  function renderTypingIndicator() {
    const el = $("typingIndicator");
    if (state.typingUsers.size === 0) {
      el.classList.add("hidden");
      return;
    }
    const names = Array.from(state.typingUsers.values()).map((v) => v.name);
    el.textContent = names.length === 1
      ? `${names[0]} is typing…`
      : `${names.join(", ")} are typing…`;
    el.classList.remove("hidden");
  }

  function renderMessages(scrollBottom = false) {
    const list = $("messagesList");
    list.innerHTML = "";

    if (state.messages.length === 0) {
      list.innerHTML = `
        <div class="msg-system">
          ${state.searchQuery
            ? `No messages matching "${escapeHtml(state.searchQuery)}" in the last 30 days.`
            : "No messages yet in this 30-day window. Say hello or drop a photo/video!"}
        </div>
      `;
      return;
    }

    let lastDateLabel = "";

    state.messages.forEach((msg) => {
      const dateLabel = formatDateLabel(msg.createdAt);
      if (dateLabel !== lastDateLabel) {
        lastDateLabel = dateLabel;
        const div = document.createElement("div");
        div.className = "date-divider";
        div.innerHTML = `<span>${escapeHtml(dateLabel)}</span>`;
        list.appendChild(div);
      }

      if (msg.type === "system") {
        const el = document.createElement("div");
        el.className = "msg-system";
        el.textContent = msg.content;
        list.appendChild(el);
        return;
      }

      if (msg.type === "call") {
        const el = document.createElement("div");
        el.className = "msg-call-log";
        el.innerHTML = `<span>${escapeHtml(msg.content)}</span><span style="opacity:0.65;font-size:11px;">• ${escapeHtml(formatTime(msg.createdAt))}</span>`;
        list.appendChild(el);
        return;
      }

      const isOwn = state.user && msg.senderId === state.user.id;
      const daysLeft = daysUntilExpiry(msg.createdAt);
      const expiringSoon = daysLeft <= 5;

      const row = document.createElement("div");
      row.className = `msg-row ${isOwn ? "own" : ""}`;

      let bodyHtml = "";
      if (msg.replyPreview) {
        bodyHtml += `
          <div class="msg-reply-quote">
            <strong>${escapeHtml(msg.replySender || "Message")}</strong>: ${escapeHtml(msg.replyPreview)}
          </div>
        `;
      }

      if (msg.type === "image" && msg.attachmentUrl) {
        bodyHtml += `<img class="msg-image" src="${escapeHtml(msg.attachmentUrl)}" alt="${escapeHtml(msg.attachmentName || "Photo")}" loading="lazy" />`;
      } else if (msg.type === "video" && msg.attachmentUrl) {
        bodyHtml += `<video class="msg-video" src="${escapeHtml(msg.attachmentUrl)}" controls preload="metadata"></video>`;
      } else if (msg.type === "audio" && msg.attachmentUrl) {
        bodyHtml += `<audio class="msg-audio" src="${escapeHtml(msg.attachmentUrl)}" controls preload="metadata"></audio>`;
      } else if (msg.type === "file" && msg.attachmentUrl) {
        bodyHtml += `
          <a class="msg-file-card" href="${escapeHtml(msg.attachmentUrl)}" download="${escapeHtml(msg.attachmentName || "file")}">
            <div class="msg-file-icon">📎</div>
            <div class="msg-file-info">
              <div class="msg-file-name">${escapeHtml(msg.attachmentName || "Download file")}</div>
              <div class="msg-file-size">${escapeHtml(formatBytes(msg.attachmentSize))}</div>
            </div>
            <span>↓</span>
          </a>
        `;
      }

      if (msg.content) {
        bodyHtml += `<div class="msg-text">${linkify(msg.content)}</div>`;
      }

      row.innerHTML = `
        <div class="avatar sm" style="background:${escapeHtml(msg.senderColor || "#6366f1")}">${escapeHtml(initials(msg.senderName))}</div>
        <div class="msg-col">
          <div class="msg-meta">
            <span class="msg-sender">${escapeHtml(isOwn ? "You" : msg.senderName)}</span>
            <span>${escapeHtml(formatTime(msg.createdAt))}</span>
            ${expiringSoon ? `<span class="expiry-chip" title="Automatically deleted after 30 days">Expires in ${daysLeft}d</span>` : ""}
          </div>
          <div class="msg-bubble-wrap">
            <div class="msg-bubble">${bodyHtml}</div>
            <div class="msg-actions">
              <button class="icon-btn sm" data-action="reply" title="Reply">↩</button>
              ${msg.content ? '<button class="icon-btn sm" data-action="copy" title="Copy text">⧉</button>' : ""}
              ${isOwn ? '<button class="icon-btn sm" data-action="delete" title="Delete">🗑</button>' : ""}
            </div>
          </div>
        </div>
      `;

      const img = row.querySelector(".msg-image");
      if (img) {
        img.addEventListener("click", () => openLightbox(msg.attachmentUrl, msg.attachmentName || "Photo"));
      }

      row.querySelector('[data-action="reply"]').addEventListener("click", () => setReply(msg));
      const copyBtn = row.querySelector('[data-action="copy"]');
      if (copyBtn) {
        copyBtn.addEventListener("click", () => {
          navigator.clipboard?.writeText(msg.content);
          toast("Copied to clipboard");
        });
      }
      const delBtn = row.querySelector('[data-action="delete"]');
      if (delBtn) {
        delBtn.addEventListener("click", () => {
          if (confirm("Delete this message for everyone?")) {
            sendWs({ event: "delete_message", messageId: msg.id });
          }
        });
      }

      list.appendChild(row);
    });

    if (scrollBottom) {
      const container = $("messagesContainer");
      requestAnimationFrame(() => {
        container.scrollTop = container.scrollHeight;
      });
    }
  }

  function setReply(msg) {
    const preview = msg.content || (msg.type === "image" ? "📷 Photo" : msg.type === "video" ? "🎬 Video" : msg.type === "audio" ? "🎤 Voice note" : msg.attachmentName || "Attachment");
    state.replyTo = {
      id: msg.id,
      sender: msg.senderName,
      preview: preview.slice(0, 120),
    };
    $("replyBarSender").textContent = state.replyTo.sender;
    $("replyBarText").textContent = state.replyTo.preview;
    $("replyBar").classList.remove("hidden");
    $("messageInput").focus();
  }

  function clearReply() {
    state.replyTo = null;
    $("replyBar").classList.add("hidden");
  }

  function sendTextMessage() {
    const input = $("messageInput");
    const text = input.value.trim();
    if (!text) return;
    if (!state.wsConnected) {
      toast("Reconnecting to server… please wait");
      return;
    }
    sendWs({
      event: "chat_message",
      roomId: state.activeRoomId,
      type: "text",
      content: text,
      replyToId: state.replyTo?.id || "",
      replyPreview: state.replyTo?.preview || "",
      replySender: state.replyTo?.sender || "",
    });
    input.value = "";
    input.style.height = "auto";
    clearReply();
    sendWs({ event: "typing", roomId: state.activeRoomId, isTyping: false });
  }

  // -------------------------------------------------------------------------
  // Uploads: Photos, Videos, Audio & Files
  // -------------------------------------------------------------------------

  function uploadFile(file, caption = "") {
    if (!file) return;
    const progressWrap = $("uploadProgressWrap");
    const progressBar = $("uploadProgressBar");
    const progressPct = $("uploadProgressPct");
    const progressLabel = $("uploadProgressLabel");

    progressWrap.classList.remove("hidden");
    progressLabel.textContent = `Uploading ${file.name} (${formatBytes(file.size)})…`;
    progressBar.style.width = "0%";
    progressPct.textContent = "0%";

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload", true);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name || "upload.bin"));

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) {
        const pct = Math.round((e.loaded / e.total) * 100);
        progressBar.style.width = `${pct}%`;
        progressPct.textContent = `${pct}%`;
      }
    });

    xhr.addEventListener("load", () => {
      progressWrap.classList.add("hidden");
      if (xhr.status >= 200 && xhr.status < 300) {
        const res = JSON.parse(xhr.responseText);
        sendWs({
          event: "chat_message",
          roomId: state.activeRoomId,
          type: res.kind || "file",
          content: caption,
          attachmentUrl: res.url,
          attachmentName: res.name,
          attachmentSize: res.size,
          attachmentMime: res.mime,
          replyToId: state.replyTo?.id || "",
          replyPreview: state.replyTo?.preview || "",
          replySender: state.replyTo?.sender || "",
        });
        clearReply();
      } else {
        let errMsg = "Upload failed";
        try { errMsg = JSON.parse(xhr.responseText).error || errMsg; } catch {}
        toast(errMsg);
      }
    });

    xhr.addEventListener("error", () => {
      progressWrap.classList.add("hidden");
      toast("Network error while uploading file");
    });

    xhr.send(file);
  }

  function handleSelectedFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const caption = $("messageInput").value.trim();
    if (caption) {
      $("messageInput").value = "";
      $("messageInput").style.height = "auto";
    }
    files.forEach((f, idx) => uploadFile(f, idx === 0 ? caption : ""));
  }

  // -------------------------------------------------------------------------
  // Voice Note Recorder
  // -------------------------------------------------------------------------

  async function startVoiceRecording() {
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      toast("Voice recording is not supported in this browser");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.recordedChunks = [];
      state.recCancelled = false;
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      state.mediaRecorder = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.recordedChunks.push(e.data);
      };

      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        clearInterval(state.recTimerInterval);
        $("normalComposer").classList.remove("hidden");
        $("recordingBar").classList.add("hidden");
        if (!state.recCancelled && state.recordedChunks.length > 0) {
          const blob = new Blob(state.recordedChunks, { type: recorder.mimeType || "audio/webm" });
          const ext = blob.type.includes("mp4") ? "m4a" : "webm";
          const file = new File([blob], `voice-note-${Date.now()}.${ext}`, { type: blob.type });
          uploadFile(file);
        }
      };

      recorder.start();
      state.recStartAt = Date.now();
      $("recTimer").textContent = "00:00";
      state.recTimerInterval = setInterval(() => {
        $("recTimer").textContent = formatDuration(Date.now() - state.recStartAt);
      }, 250);
      $("normalComposer").classList.add("hidden");
      $("recordingBar").classList.remove("hidden");
    } catch {
      toast("Microphone access denied or unavailable");
    }
  }

  // -------------------------------------------------------------------------
  // WebRTC Voice & Video Calling
  // -------------------------------------------------------------------------

  const RTC_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ],
  };

  function playRingTone() {
    stopRingTone();
    try {
      const ctx = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      state.audioCtx = ctx;
      const chirp = () => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, ctx.currentTime);
        osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.14);
        gain.gain.setValueAtTime(0.08, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.46);
      };
      chirp();
      state.callRingInterval = setInterval(chirp, 1800);
    } catch {}
  }

  function stopRingTone() {
    if (state.callRingInterval) {
      clearInterval(state.callRingInterval);
      state.callRingInterval = null;
    }
  }

  function openCallPicker(mode) {
    const others = state.onlineUsers.filter((u) => !state.user || u.id !== state.user.id);
    if (others.length === 1) {
      initiateCall(others[0], mode);
      return;
    }
    $("callPickerTitle").textContent = mode === "video" ? "Start a Video Call" : "Start a Voice Call";
    const list = $("callPickerList");
    list.innerHTML = "";
    if (others.length === 0) {
      list.innerHTML = `
        <div style="font-size:13px;color:var(--text-muted);padding:12px 0;text-align:center;">
          No other users are currently online.<br>
          <span style="font-size:12px;opacity:0.8;">Open Chat30 in a second browser tab or another device on your network to test live calling!</span>
        </div>
      `;
    } else {
      others.forEach((u) => {
        const item = document.createElement("div");
        item.className = "call-picker-item";
        item.innerHTML = `
          <div class="call-picker-user">
            <div class="avatar sm" style="background:${escapeHtml(u.color)}">${escapeHtml(initials(u.name))}</div>
            <strong>${escapeHtml(u.name)}</strong>
          </div>
          <button class="btn primary sm">${mode === "video" ? "Video Call" : "Voice Call"}</button>
        `;
        item.querySelector("button").addEventListener("click", () => {
          $("callPickerModal").classList.add("hidden");
          initiateCall(u, mode);
        });
        list.appendChild(item);
      });
    }
    $("callPickerModal").classList.remove("hidden");
  }

  async function acquireMedia(mode) {
    const constraints = {
      audio: true,
      video: mode === "video" ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    };
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  function showCallOverlay(peer, mode, statusText) {
    $("callPeerName").textContent = peer.name;
    $("callStatusText").textContent = statusText;
    $("callTimer").textContent = "00:00";
    $("callStageAvatar").textContent = initials(peer.name);
    $("callStageAvatar").style.background = peer.color || "#6366f1";
    $("callStageLabel").textContent = mode === "video" ? "Connecting video…" : "Voice Call Active";
    $("audioOnlyStage").classList.toggle("hidden", mode === "video");
    $("localVideo").classList.toggle("hidden", mode !== "video");
    $("toggleCamBtn").classList.toggle("off", !state.camEnabled);
    $("toggleMicBtn").classList.toggle("off", !state.micEnabled);
    $("screenShareBtn").classList.toggle("active", state.isScreenSharing);
    $("callOverlay").classList.remove("hidden");
  }

  function createPeerConnection(peerId) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        sendWs({ event: "call_ice", targetId: peerId, candidate: ev.candidate });
      }
    };
    pc.ontrack = (ev) => {
      const remoteVideo = $("remoteVideo");
      if (remoteVideo.srcObject !== ev.streams[0]) {
        remoteVideo.srcObject = ev.streams[0];
      }
      if (state.callMode === "video") {
        $("audioOnlyStage").classList.add("hidden");
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        $("callStatusText").textContent = "Connected";
        startCallTimer();
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        endCallCleanup(false);
      }
    };
    state.pc = pc;
    return pc;
  }

  function startCallTimer() {
    if (state.callTimerInterval) return;
    state.callStartedAt = Date.now();
    state.callTimerInterval = setInterval(() => {
      $("callTimer").textContent = formatDuration(Date.now() - state.callStartedAt);
    }, 500);
  }

  async function initiateCall(peer, mode = "video") {
    if (state.pc) {
      toast("You are already in a call");
      return;
    }
    state.callPeer = peer;
    state.callMode = mode;
    state.callRoomId = state.activeRoomId;
    state.micEnabled = true;
    state.camEnabled = mode === "video";
    state.isScreenSharing = false;

    try {
      state.localStream = await acquireMedia(mode);
    } catch {
      toast(`Could not access ${mode === "video" ? "camera/microphone" : "microphone"}`);
      state.callPeer = null;
      return;
    }

    $("localVideo").srcObject = state.localStream;
    showCallOverlay(peer, mode, "Calling…");

    const pc = createPeerConnection(peer.id);
    state.localStream.getTracks().forEach((t) => pc.addTrack(t, state.localStream));

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendWs({
      event: "call_offer",
      targetId: peer.id,
      sdp: offer,
      mode,
      roomId: state.activeRoomId,
    });
  }

  function handleIncomingCall(data) {
    if (state.pc) {
      sendWs({ event: "call_reject", targetId: data.fromId });
      return;
    }
    state.pendingOffer = data;
    $("incomingAvatar").textContent = initials(data.fromName || "?");
    $("incomingAvatar").style.background = data.fromColor || "#6366f1";
    $("incomingCallerName").textContent = data.fromName || "Unknown caller";
    $("incomingCallType").textContent = data.mode === "video" ? "Incoming video call…" : "Incoming voice call…";
    $("incomingCallModal").classList.remove("hidden");
    playRingTone();
  }

  async function acceptIncomingCall() {
    stopRingTone();
    $("incomingCallModal").classList.add("hidden");
    const offerData = state.pendingOffer;
    state.pendingOffer = null;
    if (!offerData) return;

    const peer = { id: offerData.fromId, name: offerData.fromName, color: offerData.fromColor };
    state.callPeer = peer;
    state.callMode = offerData.mode || "video";
    state.callRoomId = offerData.roomId || state.activeRoomId;
    state.micEnabled = true;
    state.camEnabled = state.callMode === "video";
    state.isScreenSharing = false;

    try {
      state.localStream = await acquireMedia(state.callMode);
    } catch {
      toast("Could not access microphone/camera");
      sendWs({ event: "call_reject", targetId: peer.id });
      state.callPeer = null;
      return;
    }

    $("localVideo").srcObject = state.localStream;
    showCallOverlay(peer, state.callMode, "Connecting…");

    const pc = createPeerConnection(peer.id);
    state.localStream.getTracks().forEach((t) => pc.addTrack(t, state.localStream));

    await pc.setRemoteDescription(new RTCSessionDescription(offerData.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendWs({ event: "call_answer", targetId: peer.id, sdp: answer });
    startCallTimer();
  }

  function declineIncomingCall() {
    stopRingTone();
    $("incomingCallModal").classList.add("hidden");
    if (state.pendingOffer) {
      sendWs({ event: "call_reject", targetId: state.pendingOffer.fromId });
      state.pendingOffer = null;
    }
  }

  async function handleCallAnswer(data) {
    if (!state.pc) return;
    await state.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    $("callStatusText").textContent = "Connected";
    startCallTimer();
  }

  async function handleRemoteIce(data) {
    if (!state.pc || !data.candidate) return;
    try {
      await state.pc.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch {}
  }

  function toggleMic() {
    if (!state.localStream) return;
    state.micEnabled = !state.micEnabled;
    state.localStream.getAudioTracks().forEach((t) => { t.enabled = state.micEnabled; });
    $("toggleMicBtn").classList.toggle("off", !state.micEnabled);
  }

  function toggleCam() {
    if (!state.localStream) return;
    state.camEnabled = !state.camEnabled;
    state.localStream.getVideoTracks().forEach((t) => { t.enabled = state.camEnabled; });
    $("toggleCamBtn").classList.toggle("off", !state.camEnabled);
  }

  async function toggleScreenShare() {
    if (!state.pc) return;
    if (state.isScreenSharing) {
      // Stop screen sharing and restore camera
      if (state.screenTrack) state.screenTrack.stop();
      const camTrack = state.localStream?.getVideoTracks()[0];
      const sender = state.pc.getSenders().find((s) => s.track && s.track.kind === "video");
      if (sender && camTrack) await sender.replaceTrack(camTrack);
      $("localVideo").srcObject = state.localStream;
      state.isScreenSharing = false;
      $("screenShareBtn").classList.remove("active");
      return;
    }
    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = screenStream.getVideoTracks()[0];
      state.screenTrack = track;
      const sender = state.pc.getSenders().find((s) => s.track && s.track.kind === "video");
      if (sender) {
        await sender.replaceTrack(track);
      } else {
        state.pc.addTrack(track, screenStream);
      }
      $("localVideo").srcObject = screenStream;
      $("localVideo").classList.remove("hidden");
      $("audioOnlyStage").classList.add("hidden");
      state.isScreenSharing = true;
      $("screenShareBtn").classList.add("active");
      track.onended = () => {
        if (state.isScreenSharing) toggleScreenShare();
      };
    } catch {
      toast("Screen sharing cancelled");
    }
  }

  function hangupCall() {
    if (state.callPeer) {
      sendWs({ event: "call_hangup", targetId: state.callPeer.id });
    }
    endCallCleanup(true);
  }

  function endCallCleanup(logSummary = false) {
    stopRingTone();
    const durationMs = state.callStartedAt ? Date.now() - state.callStartedAt : 0;
    const peer = state.callPeer;
    const mode = state.callMode;
    const roomId = state.callRoomId || state.activeRoomId;

    if (logSummary && peer) {
      const label = mode === "video" ? "📹 Video call" : "📞 Voice call";
      const summary = durationMs >= 1000
        ? `${label} with ${peer.name} • ${formatDuration(durationMs)}`
        : `${label} to ${peer.name} (cancelled)`;
      sendWs({ event: "chat_message", roomId, type: "call", content: summary });
    }

    if (state.callTimerInterval) {
      clearInterval(state.callTimerInterval);
      state.callTimerInterval = null;
    }
    if (state.screenTrack) {
      state.screenTrack.stop();
      state.screenTrack = null;
    }
    if (state.localStream) {
      state.localStream.getTracks().forEach((t) => t.stop());
      state.localStream = null;
    }
    if (state.pc) {
      state.pc.close();
      state.pc = null;
    }
    $("remoteVideo").srcObject = null;
    $("localVideo").srcObject = null;
    $("callOverlay").classList.add("hidden");
    state.callPeer = null;
    state.callStartedAt = null;
    state.isScreenSharing = false;
  }

  // -------------------------------------------------------------------------
  // Modals: Retention, New Room, Lightbox, Emoji
  // -------------------------------------------------------------------------

  async function openRetentionModal() {
    $("retentionModal").classList.remove("hidden");
    try {
      const res = await fetch("/api/retention");
      const s = await res.json();
      const oldest = s.oldestMessageAt
        ? new Date(s.oldestMessageAt).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })
        : "—";
      $("retentionStatsGrid").innerHTML = `
        <div class="stat-box"><div class="stat-val">${s.retentionDays} days</div><div class="stat-lbl">Auto-retention window</div></div>
        <div class="stat-box"><div class="stat-val">${s.messageCount}</div><div class="stat-lbl">Saved messages</div></div>
        <div class="stat-box"><div class="stat-val">${s.mediaCount}</div><div class="stat-lbl">Photos / videos / files</div></div>
        <div class="stat-box"><div class="stat-val">${escapeHtml(formatBytes(s.storageBytes))}</div><div class="stat-lbl">Media storage used</div></div>
        <div class="stat-box" style="grid-column:span 2;"><div class="stat-val" style="font-size:15px;">${escapeHtml(oldest)}</div><div class="stat-lbl">Oldest message currently kept</div></div>
      `;
    } catch {
      $("retentionStatsGrid").innerHTML = '<div style="font-size:13px;color:var(--text-muted);">Unable to load retention stats</div>';
    }
  }

  function openLightbox(url, caption) {
    $("lightboxImg").src = url;
    $("lightboxCaption").textContent = caption || "Photo";
    $("lightboxDownload").href = url;
    $("lightboxDownload").download = caption || "photo";
    $("lightboxModal").classList.remove("hidden");
  }

  function initEmojiPicker() {
    const picker = $("emojiPicker");
    picker.innerHTML = "";
    EMOJIS.forEach((em) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "emoji-item";
      btn.textContent = em;
      btn.addEventListener("click", () => {
        const input = $("messageInput");
        input.value += em;
        input.focus();
        picker.classList.add("hidden");
      });
      picker.appendChild(btn);
    });
    $("emojiBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      picker.classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      if (!picker.contains(e.target) && e.target !== $("emojiBtn")) {
        picker.classList.add("hidden");
      }
    });
  }

  function closeMobileSidebar() {
    $("sidebar").classList.remove("open");
    $("sidebarBackdrop").classList.add("hidden");
  }

  // -------------------------------------------------------------------------
  // Wire up events
  // -------------------------------------------------------------------------

  function bindEvents() {
    // Send message
    $("sendBtn").addEventListener("click", sendTextMessage);
    $("messageInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendTextMessage();
      }
    });
    $("messageInput").addEventListener("input", (e) => {
      const el = e.target;
      el.style.height = "auto";
      el.style.height = `${Math.min(130, el.scrollHeight)}px`;
      sendWs({ event: "typing", roomId: state.activeRoomId, isTyping: el.value.length > 0 });
      clearTimeout(state.myTypingTimeout);
      state.myTypingTimeout = setTimeout(() => {
        sendWs({ event: "typing", roomId: state.activeRoomId, isTyping: false });
      }, 2200);
    });

    // Paste images from clipboard
    $("messageInput").addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) {
            e.preventDefault();
            uploadFile(f);
            toast(`Uploading pasted ${f.type.startsWith("image/") ? "image" : "file"}…`);
            return;
          }
        }
      }
    });

    // File attach
    $("attachBtn").addEventListener("click", () => $("fileInput").click());
    $("fileInput").addEventListener("change", (e) => {
      handleSelectedFiles(e.target.files);
      e.target.value = "";
    });

    // Drag & Drop anywhere on chat main
    const chatMain = document.querySelector(".chat-main");
    const dropOverlay = $("dropOverlay");
    let dragCounter = 0;
    chatMain.addEventListener("dragenter", (e) => {
      e.preventDefault();
      dragCounter++;
      dropOverlay.classList.remove("hidden");
    });
    chatMain.addEventListener("dragover", (e) => e.preventDefault());
    chatMain.addEventListener("dragleave", () => {
      dragCounter--;
      if (dragCounter <= 0) {
        dragCounter = 0;
        dropOverlay.classList.add("hidden");
      }
    });
    chatMain.addEventListener("drop", (e) => {
      e.preventDefault();
      dragCounter = 0;
      dropOverlay.classList.add("hidden");
      handleSelectedFiles(e.dataTransfer?.files);
    });

    // Voice recorder
    $("recordBtn").addEventListener("click", startVoiceRecording);
    $("cancelRecordBtn").addEventListener("click", () => {
      state.recCancelled = true;
      state.mediaRecorder?.stop();
    });
    $("stopSendRecordBtn").addEventListener("click", () => {
      state.recCancelled = false;
      state.mediaRecorder?.stop();
    });

    // Reply cancel
    $("cancelReplyBtn").addEventListener("click", clearReply);

    // Search
    let searchTimer = null;
    $("searchInput").addEventListener("input", (e) => {
      state.searchQuery = e.target.value.trim();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadMessages(state.activeRoomId, state.searchQuery), 200);
    });

    // Profile
    $("profileBtn").addEventListener("click", () => openProfileModal(false));

    // New Room
    $("newRoomBtn").addEventListener("click", () => {
      $("newRoomName").value = "";
      $("newRoomDesc").value = "";
      $("newRoomModal").classList.remove("hidden");
      setTimeout(() => $("newRoomName").focus(), 40);
    });
    $("createRoomConfirmBtn").addEventListener("click", async () => {
      const name = $("newRoomName").value.trim();
      const description = $("newRoomDesc").value.trim();
      if (!name) return toast("Please enter a room name");
      const res = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, description }),
      });
      const data = await res.json();
      if (data.room) {
        $("newRoomModal").classList.add("hidden");
        await loadRooms();
        selectRoom(data.room.id);
      } else {
        toast(data.error || "Could not create room");
      }
    });

    // Retention modal
    $("retentionInfoBtn").addEventListener("click", openRetentionModal);
    $("retentionPill").addEventListener("click", openRetentionModal);
    $("runPurgeBtn").addEventListener("click", async () => {
      const res = await fetch("/api/retention/purge", { method: "POST" });
      const data = await res.json();
      toast(`Cleanup complete — ${data.purged} expired item(s) removed`);
      openRetentionModal();
      loadMessages(state.activeRoomId, state.searchQuery);
    });

    // Calls
    $("voiceCallBtn").addEventListener("click", () => openCallPicker("audio"));
    $("videoCallBtn").addEventListener("click", () => openCallPicker("video"));
    $("acceptCallBtn").addEventListener("click", acceptIncomingCall);
    $("declineCallBtn").addEventListener("click", declineIncomingCall);
    $("toggleMicBtn").addEventListener("click", toggleMic);
    $("toggleCamBtn").addEventListener("click", toggleCam);
    $("screenShareBtn").addEventListener("click", toggleScreenShare);
    $("hangupCallBtn").addEventListener("click", hangupCall);

    // Close modals via data-close
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(btn.getAttribute("data-close")).classList.add("hidden");
      });
    });

    // Mobile sidebar
    $("mobileMenuBtn").addEventListener("click", () => {
      $("sidebar").classList.add("open");
      $("sidebarBackdrop").classList.remove("hidden");
    });
    $("sidebarBackdrop").addEventListener("click", closeMobileSidebar);
  }

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  async function init() {
    initTheme();
    initEmojiPicker();
    bindEvents();
    await loadRooms();
    await loadMessages(state.activeRoomId);

    if (state.user) {
      renderMyProfile();
      connectWebSocket();
    } else {
      openProfileModal(true);
    }
  }

  init();
})();
