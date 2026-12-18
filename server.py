#!/usr/bin/env python3
"""
Chat30 - Web-based chatting app with 30-day history, WebRTC voice/video calling,
and photo/video/file/voice-note sharing.

Zero external dependencies: pure Python 3 standard library.
"""

from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import re
import socket
import sqlite3
import struct
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
UPLOADS_DIR = Path(os.environ.get("UPLOADS_DIR", str(BASE_DIR / "uploads")))
DB_PATH = DATA_DIR / "chat30.db"

RETENTION_DAYS = 30
RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000
MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB
WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0C85B111"

DEFAULT_PORT = int(os.environ.get("PORT", "8080"))
DEFAULT_HOST = os.environ.get("HOST", "0.0.0.0")

# Ensure directories exist
DATA_DIR.mkdir(parents=True, exist_ok=True)
UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
PUBLIC_DIR.mkdir(parents=True, exist_ok=True)

# Ensure common media MIME types are registered
mimetypes.add_type("video/webm", ".webm")
mimetypes.add_type("audio/webm", ".weba")
mimetypes.add_type("audio/mp4", ".m4a")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("video/quicktime", ".mov")


def now_ms() -> int:
    return int(time.time() * 1000)


def cutoff_ms() -> int:
    return now_ms() - RETENTION_MS


def sanitize_filename(name: str) -> str:
    name = os.path.basename(name or "file")
    name = re.sub(r"[^a-zA-Z0-9._\- ]+", "_", name).strip()
    return name[:120] or "file"


def classify_media(mime: str, filename: str) -> str:
    mime = (mime or "").lower()
    ext = Path(filename or "").suffix.lower()
    if mime.startswith("image/") or ext in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"}:
        return "image"
    if mime.startswith("video/") or ext in {".mp4", ".webm", ".mov", ".m4v", ".ogv"}:
        return "video"
    if mime.startswith("audio/") or ext in {".mp3", ".wav", ".ogg", ".m4a", ".weba", ".aac", ".flac"}:
        return "audio"
    return "file"


# ---------------------------------------------------------------------------
# Database Layer (SQLite with 30-day retention)
# ---------------------------------------------------------------------------

_db_lock = threading.Lock()


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


_db = get_db()


def init_db() -> None:
    with _db_lock:
        _db.executescript(
            """
            CREATE TABLE IF NOT EXISTS rooms (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT DEFAULT '',
                is_dm INTEGER DEFAULT 0,
                participants TEXT DEFAULT '[]',
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                sender_id TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                sender_color TEXT DEFAULT '#6366f1',
                type TEXT NOT NULL DEFAULT 'text',
                content TEXT DEFAULT '',
                attachment_url TEXT DEFAULT '',
                attachment_name TEXT DEFAULT '',
                attachment_size INTEGER DEFAULT 0,
                attachment_mime TEXT DEFAULT '',
                reply_to_id TEXT DEFAULT '',
                reply_preview TEXT DEFAULT '',
                reply_sender TEXT DEFAULT '',
                created_at INTEGER NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_messages_room_created
                ON messages(room_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_messages_created
                ON messages(created_at);
            """
        )

        # Seed default rooms if empty
        cur = _db.execute("SELECT COUNT(*) AS c FROM rooms")
        if cur.fetchone()["c"] == 0:
            ts = now_ms()
            default_rooms = [
                ("general", "General", "Everyday chat, updates, and quick calls", 0, "[]", ts),
                ("media", "Media & Drops", "Share photos, videos, voice notes, and files", 0, "[]", ts),
                ("random", "Lounge", "Casual hangouts & screen sharing", 0, "[]", ts),
            ]
            _db.executemany(
                "INSERT INTO rooms (id, name, description, is_dm, participants, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                default_rooms,
            )

            # Seed sample history messages so the 30-day timeline is immediately visible
            samples = [
                (
                    str(uuid.uuid4()),
                    "general",
                    "system",
                    "Chat30",
                    "#6366f1",
                    "system",
                    "Welcome to Chat30! All messages, photos, videos, voice notes, and call logs are kept for 30 days and then automatically cleaned up.",
                    ts - (27 * 24 * 60 * 60 * 1000),
                ),
                (
                    str(uuid.uuid4()),
                    "general",
                    "demo-alex",
                    "Alex",
                    "#0ea5e9",
                    "text",
                    "Tip: Open this app in a second browser tab (or another device on your Wi-Fi) with a different name to test live messaging and WebRTC voice/video calls!",
                    ts - (2 * 24 * 60 * 60 * 1000),
                ),
                (
                    str(uuid.uuid4()),
                    "general",
                    "demo-maya",
                    "Maya",
                    "#10b981",
                    "text",
                    "You can drag & drop photos/videos, paste screenshots with Ctrl/Cmd+V, or hold/click the mic button to send voice notes.",
                    ts - (4 * 60 * 60 * 1000),
                ),
                (
                    str(uuid.uuid4()),
                    "media",
                    "system",
                    "Chat30",
                    "#6366f1",
                    "system",
                    "Drop photos, videos, PDFs, or audio clips here. Supports inline previews and streaming playback up to 100 MB per file.",
                    ts - (12 * 60 * 60 * 1000),
                ),
            ]
            _db.executemany(
                """
                INSERT INTO messages (id, room_id, sender_id, sender_name, sender_color, type, content, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                samples,
            )
        _db.commit()


def purge_expired_messages() -> int:
    """Delete messages older than 30 days and remove their uploaded files from disk."""
    limit = cutoff_ms()
    removed_files: List[str] = []
    deleted_count = 0

    with _db_lock:
        rows = _db.execute(
            "SELECT id, attachment_url FROM messages WHERE created_at < ?",
            (limit,),
        ).fetchall()
        for row in rows:
            url = row["attachment_url"] or ""
            if url.startswith("/uploads/"):
                removed_files.append(url.replace("/uploads/", "", 1))

        cur = _db.execute("DELETE FROM messages WHERE created_at < ?", (limit,))
        deleted_count = cur.rowcount or 0
        _db.commit()

    # Remove orphaned files on disk safely
    for fname in removed_files:
        safe_name = os.path.basename(fname)
        target = UPLOADS_DIR / safe_name
        if target.exists() and target.is_file():
            try:
                target.unlink()
            except OSError:
                pass

    return deleted_count


def retention_worker() -> None:
    """Periodically enforce the 30-day retention window."""
    while True:
        time.sleep(3600)  # every hour
        try:
            count = purge_expired_messages()
            if count > 0:
                print(f"[retention] Purged {count} expired message(s) older than {RETENTION_DAYS} days")
        except Exception as exc:
            print(f"[retention] Error during purge: {exc}")


def row_to_message(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "roomId": row["room_id"],
        "senderId": row["sender_id"],
        "senderName": row["sender_name"],
        "senderColor": row["sender_color"],
        "type": row["type"],
        "content": row["content"],
        "attachmentUrl": row["attachment_url"],
        "attachmentName": row["attachment_name"],
        "attachmentSize": row["attachment_size"],
        "attachmentMime": row["attachment_mime"],
        "replyToId": row["reply_to_id"],
        "replyPreview": row["reply_preview"],
        "replySender": row["reply_sender"],
        "createdAt": row["created_at"],
    }


def list_rooms() -> List[Dict[str, Any]]:
    limit = cutoff_ms()
    with _db_lock:
        rows = _db.execute("SELECT * FROM rooms ORDER BY is_dm ASC, created_at ASC").fetchall()
        result: List[Dict[str, Any]] = []
        for r in rows:
            last = _db.execute(
                """
                SELECT content, type, sender_name, attachment_name, created_at
                FROM messages
                WHERE room_id = ? AND created_at >= ?
                ORDER BY created_at DESC LIMIT 1
                """,
                (r["id"], limit),
            ).fetchone()
            cnt_row = _db.execute(
                "SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND created_at >= ?",
                (r["id"], limit),
            ).fetchone()
            try:
                participants = json.loads(r["participants"] or "[]")
            except json.JSONDecodeError:
                participants = []
            preview = ""
            last_ts = r["created_at"]
            if last:
                last_ts = last["created_at"]
                if last["type"] == "image":
                    preview = f"📷 Photo" + (f": {last['content']}" if last["content"] else "")
                elif last["type"] == "video":
                    preview = f"🎬 Video" + (f": {last['content']}" if last["content"] else "")
                elif last["type"] == "audio":
                    preview = "🎤 Voice message"
                elif last["type"] == "file":
                    preview = f"📎 {last['attachment_name'] or 'File'}"
                elif last["type"] == "call":
                    preview = last["content"] or "Call"
                else:
                    preview = last["content"] or ""
                if last["sender_name"] and last["type"] != "system":
                    preview = f"{last['sender_name']}: {preview}"

            result.append(
                {
                    "id": r["id"],
                    "name": r["name"],
                    "description": r["description"],
                    "isDm": bool(r["is_dm"]),
                    "participants": participants,
                    "createdAt": r["created_at"],
                    "lastMessagePreview": preview[:90],
                    "lastMessageAt": last_ts,
                    "messageCount": cnt_row["c"] if cnt_row else 0,
                }
            )
    return result


def get_or_create_dm_room(user_a: Dict[str, str], user_b: Dict[str, str]) -> Dict[str, Any]:
    ids = sorted([user_a["id"], user_b["id"]])
    room_id = f"dm_{ids[0]}_{ids[1]}"
    participants = [user_a, user_b]
    with _db_lock:
        existing = _db.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
        if not existing:
            ts = now_ms()
            _db.execute(
                """
                INSERT INTO rooms (id, name, description, is_dm, participants, created_at)
                VALUES (?, ?, ?, 1, ?, ?)
                """,
                (room_id, f"{user_a['name']} & {user_b['name']}", "Direct message", json.dumps(participants), ts),
            )
            _db.commit()
    for r in list_rooms():
        if r["id"] == room_id:
            return r
    return {"id": room_id, "name": user_b["name"], "isDm": True, "participants": participants}


def save_message(data: Dict[str, Any]) -> Dict[str, Any]:
    msg_id = data.get("id") or str(uuid.uuid4())
    room_id = str(data.get("roomId") or "general")
    sender_id = str(data.get("senderId") or "anon")
    sender_name = str(data.get("senderName") or "Anonymous")[:40]
    sender_color = str(data.get("senderColor") or "#6366f1")[:20]
    msg_type = str(data.get("type") or "text")
    content = str(data.get("content") or "")[:4000]
    att_url = str(data.get("attachmentUrl") or "")
    att_name = str(data.get("attachmentName") or "")[:160]
    att_size = int(data.get("attachmentSize") or 0)
    att_mime = str(data.get("attachmentMime") or "")[:100]
    reply_to_id = str(data.get("replyToId") or "")
    reply_preview = str(data.get("replyPreview") or "")[:160]
    reply_sender = str(data.get("replySender") or "")[:40]
    ts = int(data.get("createdAt") or now_ms())

    with _db_lock:
        # Ensure room exists
        room = _db.execute("SELECT id FROM rooms WHERE id = ?", (room_id,)).fetchone()
        if not room:
            _db.execute(
                "INSERT INTO rooms (id, name, description, is_dm, participants, created_at) VALUES (?, ?, ?, 0, '[]', ?)",
                (room_id, room_id, "", ts),
            )
        _db.execute(
            """
            INSERT INTO messages (
                id, room_id, sender_id, sender_name, sender_color,
                type, content, attachment_url, attachment_name, attachment_size,
                attachment_mime, reply_to_id, reply_preview, reply_sender, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                msg_id,
                room_id,
                sender_id,
                sender_name,
                sender_color,
                msg_type,
                content,
                att_url,
                att_name,
                att_size,
                att_mime,
                reply_to_id,
                reply_preview,
                reply_sender,
                ts,
            ),
        )
        _db.commit()

    return {
        "id": msg_id,
        "roomId": room_id,
        "senderId": sender_id,
        "senderName": sender_name,
        "senderColor": sender_color,
        "type": msg_type,
        "content": content,
        "attachmentUrl": att_url,
        "attachmentName": att_name,
        "attachmentSize": att_size,
        "attachmentMime": att_mime,
        "replyToId": reply_to_id,
        "replyPreview": reply_preview,
        "replySender": reply_sender,
        "createdAt": ts,
    }


def get_messages(room_id: str, search: str = "", before_ms: Optional[int] = None, limit: int = 200) -> List[Dict[str, Any]]:
    min_ts = cutoff_ms()
    limit = max(1, min(limit, 500))
    params: List[Any] = [room_id, min_ts]
    clauses = ["room_id = ?", "created_at >= ?"]

    if before_ms is not None:
        clauses.append("created_at < ?")
        params.append(before_ms)

    if search.strip():
        clauses.append("(LOWER(content) LIKE ? OR LOWER(attachment_name) LIKE ? OR LOWER(sender_name) LIKE ?)")
        like = f"%{search.strip().lower()}%"
        params.extend([like, like, like])

    sql = f"""
        SELECT * FROM messages
        WHERE {' AND '.join(clauses)}
        ORDER BY created_at DESC
        LIMIT ?
    """
    params.append(limit)

    with _db_lock:
        rows = _db.execute(sql, params).fetchall()
    # Return ascending chronological order
    return [row_to_message(r) for r in reversed(rows)]


def delete_message(msg_id: str, requester_id: str) -> Optional[Dict[str, Any]]:
    removed_file = None
    with _db_lock:
        row = _db.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
        if not row:
            return None
        if row["sender_id"] != requester_id and requester_id != "__system__":
            return {"error": "forbidden"}
        url = row["attachment_url"] or ""
        if url.startswith("/uploads/"):
            removed_file = os.path.basename(url.replace("/uploads/", "", 1))
        _db.execute("DELETE FROM messages WHERE id = ?", (msg_id,))
        _db.commit()
        room_id = row["room_id"]

    if removed_file:
        target = UPLOADS_DIR / removed_file
        if target.exists():
            try:
                target.unlink()
            except OSError:
                pass
    return {"id": msg_id, "roomId": room_id}


def get_retention_stats() -> Dict[str, Any]:
    limit = cutoff_ms()
    with _db_lock:
        total_msgs = _db.execute(
            "SELECT COUNT(*) AS c FROM messages WHERE created_at >= ?", (limit,)
        ).fetchone()["c"]
        oldest_row = _db.execute(
            "SELECT MIN(created_at) AS oldest FROM messages WHERE created_at >= ?", (limit,)
        ).fetchone()
        oldest_ts = oldest_row["oldest"] if oldest_row else None
        media_count = _db.execute(
            "SELECT COUNT(*) AS c FROM messages WHERE created_at >= ? AND type IN ('image','video','audio','file')",
            (limit,),
        ).fetchone()["c"]

    total_bytes = 0
    for f in UPLOADS_DIR.iterdir():
        if f.is_file():
            try:
                total_bytes += f.stat().st_size
            except OSError:
                pass

    return {
        "retentionDays": RETENTION_DAYS,
        "cutoffAt": limit,
        "messageCount": total_msgs,
        "mediaCount": media_count,
        "oldestMessageAt": oldest_ts,
        "storageBytes": total_bytes,
    }


# ---------------------------------------------------------------------------
# Minimal RFC 6455 WebSocket Hub
# ---------------------------------------------------------------------------

class WSClient:
    def __init__(self, sock: socket.socket):
        self.sock = sock
        self.lock = threading.Lock()
        self.closed = False
        self.user_id: Optional[str] = None
        self.display_name: str = "Anonymous"
        self.avatar_color: str = "#6366f1"

    def send_json(self, payload: Dict[str, Any]) -> bool:
        if self.closed:
            return False
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        return self._send_frame(0x1, raw)

    def _send_frame(self, opcode: int, data: bytes) -> bool:
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        length = len(data)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        with self.lock:
            if self.closed:
                return False
            try:
                self.sock.sendall(bytes(header) + data)
                return True
            except OSError:
                self.closed = True
                return False

    def send_pong(self, payload: bytes = b"") -> None:
        self._send_frame(0xA, payload[:125])

    def close(self) -> None:
        self.closed = True
        try:
            self.sock.close()
        except OSError:
            pass


_clients_lock = threading.Lock()
_clients: List[WSClient] = []


def online_users_snapshot() -> List[Dict[str, str]]:
    seen: Dict[str, Dict[str, str]] = {}
    with _clients_lock:
        for c in _clients:
            if not c.closed and c.user_id:
                seen[c.user_id] = {
                    "id": c.user_id,
                    "name": c.display_name,
                    "color": c.avatar_color,
                }
    return list(seen.values())


def broadcast(payload: Dict[str, Any], exclude: Optional[WSClient] = None) -> None:
    dead: List[WSClient] = []
    with _clients_lock:
        targets = list(_clients)
    for c in targets:
        if c is exclude:
            continue
        if not c.send_json(payload):
            dead.append(c)
    if dead:
        with _clients_lock:
            for d in dead:
                if d in _clients:
                    _clients.remove(d)


def send_to_user(user_id: str, payload: Dict[str, Any]) -> bool:
    delivered = False
    with _clients_lock:
        targets = [c for c in _clients if not c.closed and c.user_id == user_id]
    for c in targets:
        if c.send_json(payload):
            delivered = True
    return delivered


def recv_exact(sock: socket.socket, n: int) -> Optional[bytes]:
    buf = bytearray()
    while len(buf) < n:
        try:
            chunk = sock.recv(n - len(buf))
        except OSError:
            return None
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def read_ws_frame(sock: socket.socket) -> Tuple[Optional[int], Optional[bytes]]:
    head = recv_exact(sock, 2)
    if not head:
        return None, None
    b1, b2 = head[0], head[1]
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F

    if length == 126:
        ext = recv_exact(sock, 2)
        if not ext:
            return None, None
        length = struct.unpack("!H", ext)[0]
    elif length == 127:
        ext = recv_exact(sock, 8)
        if not ext:
            return None, None
        length = struct.unpack("!Q", ext)[0]

    # Guard against runaway frames (> 2 MB over WS; large media goes over HTTP /api/upload)
    if length > 2 * 1024 * 1024:
        return 0x8, b""

    mask = recv_exact(sock, 4) if masked else b""
    if masked and mask is None:
        return None, None

    payload = recv_exact(sock, length) if length > 0 else b""
    if payload is None:
        return None, None

    if masked and mask:
        payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))

    return opcode, payload


def handle_ws_message(client: WSClient, msg: Dict[str, Any]) -> None:
    event = msg.get("event")

    if event == "auth":
        client.user_id = str(msg.get("userId") or str(uuid.uuid4()))[:64]
        client.display_name = str(msg.get("name") or "Guest")[:40]
        client.avatar_color = str(msg.get("color") or "#6366f1")[:20]
        client.send_json(
            {
                "event": "auth_ok",
                "userId": client.user_id,
                "onlineUsers": online_users_snapshot(),
                "retentionDays": RETENTION_DAYS,
            }
        )
        broadcast({"event": "presence", "onlineUsers": online_users_snapshot()})
        return

    if event == "chat_message":
        saved = save_message(
            {
                "roomId": msg.get("roomId", "general"),
                "senderId": client.user_id or msg.get("senderId", "anon"),
                "senderName": client.display_name or msg.get("senderName", "Guest"),
                "senderColor": client.avatar_color or msg.get("senderColor", "#6366f1"),
                "type": msg.get("type", "text"),
                "content": msg.get("content", ""),
                "attachmentUrl": msg.get("attachmentUrl", ""),
                "attachmentName": msg.get("attachmentName", ""),
                "attachmentSize": msg.get("attachmentSize", 0),
                "attachmentMime": msg.get("attachmentMime", ""),
                "replyToId": msg.get("replyToId", ""),
                "replyPreview": msg.get("replyPreview", ""),
                "replySender": msg.get("replySender", ""),
            }
        )
        broadcast({"event": "new_message", "message": saved})
        return

    if event == "delete_message":
        res = delete_message(str(msg.get("messageId") or ""), client.user_id or "")
        if res and "error" not in res:
            broadcast({"event": "message_deleted", "messageId": res["id"], "roomId": res["roomId"]})
        return

    if event == "typing":
        broadcast(
            {
                "event": "typing",
                "roomId": msg.get("roomId", "general"),
                "userId": client.user_id,
                "name": client.display_name,
                "isTyping": bool(msg.get("isTyping")),
            },
            exclude=client,
        )
        return

    if event == "room_created":
        broadcast({"event": "rooms_updated"})
        return

    # WebRTC Signaling events (point-to-point)
    if event in {"call_offer", "call_answer", "call_ice", "call_reject", "call_hangup", "call_busy"}:
        target_id = str(msg.get("targetId") or "")
        if not target_id:
            return
        forwarded = dict(msg)
        forwarded["fromId"] = client.user_id
        forwarded["fromName"] = client.display_name
        forwarded["fromColor"] = client.avatar_color
        delivered = send_to_user(target_id, forwarded)
        if not delivered and event == "call_offer":
            client.send_json(
                {
                    "event": "call_unavailable",
                    "targetId": target_id,
                    "reason": "User is currently offline",
                }
            )
        return

    if event == "ping":
        client.send_json({"event": "pong", "ts": now_ms()})


# ---------------------------------------------------------------------------
# HTTP + WebSocket Request Handler
# ---------------------------------------------------------------------------

class ChatRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Concise server logs
        pass

    def _send_json(self, code: int, data: Any) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, code: int, message: str) -> None:
        self._send_json(code, {"error": message})

    def _handle_ws_upgrade(self) -> None:
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            self.send_response(400)
            self.end_headers()
            return
        accept = base64.b64encode(
            hashlib.sha1((key.strip() + WS_MAGIC_GUID).encode("utf-8")).digest()
        ).decode("ascii")

        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        ).encode("ascii")
        self.connection.sendall(response)

        client = WSClient(self.connection)
        with _clients_lock:
            _clients.append(client)

        try:
            while True:
                opcode, payload = read_ws_frame(self.connection)
                if opcode is None or opcode == 0x8:  # close
                    break
                if opcode == 0x9:  # ping
                    client.send_pong(payload or b"")
                    continue
                if opcode == 0x1 and payload is not None:  # text
                    try:
                        data = json.loads(payload.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    handle_ws_message(client, data)
        except Exception:
            pass
        finally:
            client.close()
            with _clients_lock:
                if client in _clients:
                    _clients.remove(client)
            broadcast({"event": "presence", "onlineUsers": online_users_snapshot()})

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        # WebSocket upgrade
        if path == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
            self._handle_ws_upgrade()
            return

        # REST API
        if path == "/api/rooms":
            self._send_json(200, {"rooms": list_rooms(), "onlineUsers": online_users_snapshot()})
            return

        m_msgs = re.match(r"^/api/rooms/([^/]+)/messages$", path)
        if m_msgs:
            room_id = urllib.parse.unquote(m_msgs.group(1))
            qs = urllib.parse.parse_qs(parsed.query)
            q = qs.get("q", [""])[0]
            before_raw = qs.get("before", [None])[0]
            before_val = int(before_raw) if before_raw and before_raw.isdigit() else None
            limit_raw = qs.get("limit", ["200"])[0]
            limit_val = int(limit_raw) if limit_raw.isdigit() else 200
            msgs = get_messages(room_id, search=q, before_ms=before_val, limit=limit_val)
            self._send_json(200, {"messages": msgs, "retentionDays": RETENTION_DAYS})
            return

        if path == "/api/retention":
            self._send_json(200, get_retention_stats())
            return

        # Serve uploaded files with HTTP Range support (for video/audio seeking)
        if path.startswith("/uploads/"):
            fname = os.path.basename(urllib.parse.unquote(path[len("/uploads/"):]))
            target = UPLOADS_DIR / fname
            if not target.exists() or not target.is_file():
                self._send_error_json(404, "File not found or expired")
                return
            self._serve_file_with_range(target, allow_cache=True)
            return

        # Serve static frontend files
        if path == "/" or path == "":
            path = "/index.html"
        rel = path.lstrip("/")
        target = (PUBLIC_DIR / rel).resolve()
        if not str(target).startswith(str(PUBLIC_DIR.resolve())) or not target.exists() or not target.is_file():
            # SPA fallback
            index_file = PUBLIC_DIR / "index.html"
            if index_file.exists():
                self._serve_file_with_range(index_file, allow_cache=False)
                return
            self._send_error_json(404, "Not found")
            return
        self._serve_file_with_range(target, allow_cache=False)

    def _serve_file_with_range(self, target: Path, allow_cache: bool) -> None:
        file_size = target.stat().st_size
        ctype, _ = mimetypes.guess_type(str(target))
        if not ctype:
            ctype = "application/octet-stream"

        range_header = self.headers.get("Range")
        if range_header:
            m = re.match(r"bytes=(\d*)-(\d*)", range_header)
            if m:
                start = int(m.group(1)) if m.group(1) else 0
                end = int(m.group(2)) if m.group(2) else file_size - 1
                end = min(end, file_size - 1)
                if start >= file_size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.end_headers()
                    return
                length = end - start + 1
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(length))
                if allow_cache:
                    self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                with open(target, "rb") as f:
                    f.seek(start)
                    remaining = length
                    while remaining > 0:
                        chunk = f.read(min(65536, remaining))
                        if not chunk:
                            break
                        try:
                            self.wfile.write(chunk)
                        except (BrokenPipeError, ConnectionResetError):
                            break
                        remaining -= len(chunk)
                return

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(file_size))
        self.send_header("Cache-Control", "public, max-age=86400" if allow_cache else "no-cache")
        self.end_headers()
        with open(target, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > 1024 * 1024:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        # Stream raw file upload for photos, videos, voice notes, documents
        if path == "/api/upload":
            content_length = int(self.headers.get("Content-Length") or "0")
            if content_length <= 0:
                self._send_error_json(400, "Empty upload")
                return
            if content_length > MAX_UPLOAD_BYTES:
                self._send_error_json(413, f"File exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MB limit")
                return

            orig_name = sanitize_filename(
                urllib.parse.unquote(self.headers.get("X-File-Name", "upload.bin"))
            )
            mime = self.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
            ext = Path(orig_name).suffix.lower()
            if not ext:
                guessed = mimetypes.guess_extension(mime) or ""
                if guessed == ".jpe":
                    guessed = ".jpg"
                ext = guessed or ".bin"
            # Guard extension safety
            if not re.match(r"^\.[a-z0-9]{1,8}$", ext):
                ext = ".bin"

            stored_name = f"{uuid.uuid4().hex}{ext}"
            dest = UPLOADS_DIR / stored_name

            remaining = content_length
            written = 0
            try:
                with open(dest, "wb") as out:
                    while remaining > 0:
                        chunk = self.rfile.read(min(65536, remaining))
                        if not chunk:
                            break
                        out.write(chunk)
                        remaining -= len(chunk)
                        written += len(chunk)
            except Exception as exc:
                if dest.exists():
                    dest.unlink()
                self._send_error_json(500, f"Upload failed: {exc}")
                return

            kind = classify_media(mime, orig_name)
            self._send_json(
                201,
                {
                    "url": f"/uploads/{stored_name}",
                    "name": orig_name,
                    "size": written,
                    "mime": mime,
                    "kind": kind,
                },
            )
            return

        if path == "/api/rooms":
            try:
                body = self._read_json_body()
            except Exception:
                self._send_error_json(400, "Invalid JSON")
                return

            name = str(body.get("name") or "").strip()[:50]
            desc = str(body.get("description") or "").strip()[:160]
            if not name:
                self._send_error_json(400, "Room name is required")
                return
            slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:32] or uuid.uuid4().hex[:8]
            room_id = slug
            ts = now_ms()
            with _db_lock:
                if _db.execute("SELECT id FROM rooms WHERE id = ?", (room_id,)).fetchone():
                    room_id = f"{slug}-{uuid.uuid4().hex[:4]}"
                _db.execute(
                    "INSERT INTO rooms (id, name, description, is_dm, participants, created_at) VALUES (?, ?, ?, 0, '[]', ?)",
                    (room_id, name, desc, ts),
                )
                _db.commit()
            room = {"id": room_id, "name": name, "description": desc, "isDm": False, "participants": [], "createdAt": ts, "messageCount": 0, "lastMessagePreview": "", "lastMessageAt": ts}
            broadcast({"event": "rooms_updated"})
            self._send_json(201, {"room": room})
            return

        if path == "/api/dm":
            try:
                body = self._read_json_body()
            except Exception:
                self._send_error_json(400, "Invalid JSON")
                return
            user_a = body.get("userA") or {}
            user_b = body.get("userB") or {}
            if not user_a.get("id") or not user_b.get("id"):
                self._send_error_json(400, "Both users required")
                return
            room = get_or_create_dm_room(user_a, user_b)
            broadcast({"event": "rooms_updated"})
            self._send_json(200, {"room": room})
            return

        if path == "/api/retention/purge":
            count = purge_expired_messages()
            self._send_json(200, {"purged": count, "stats": get_retention_stats()})
            return

        self._send_error_json(404, "Endpoint not found")

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        m = re.match(r"^/api/messages/([^/]+)$", parsed.path)
        if m:
            msg_id = urllib.parse.unquote(m.group(1))
            qs = urllib.parse.parse_qs(parsed.query)
            sender_id = qs.get("senderId", [""])[0]
            res = delete_message(msg_id, sender_id)
            if res is None:
                self._send_error_json(404, "Message not found")
                return
            if "error" in res:
                self._send_error_json(403, "Cannot delete another user's message")
                return
            broadcast({"event": "message_deleted", "messageId": res["id"], "roomId": res["roomId"]})
            self._send_json(200, {"deleted": res["id"]})
            return
        self._send_error_json(404, "Not found")


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> None:
    init_db()
    purged = purge_expired_messages()
    if purged:
        print(f"[startup] Purged {purged} expired message(s) older than {RETENTION_DAYS} days")

    t = threading.Thread(target=retention_worker, daemon=True)
    t.start()

    server = ReusableThreadingHTTPServer((DEFAULT_HOST, DEFAULT_PORT), ChatRequestHandler)
    print(f"Chat30 server running at http://localhost:{DEFAULT_PORT} (30-day history retention enabled)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Chat30 server...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
