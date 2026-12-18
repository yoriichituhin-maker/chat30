# Chat30

A modern, zero-dependency web-based chatting app with **30-day automatic history retention**, **real-time messaging**, **photo/video/audio/file sharing**, and **WebRTC voice & video calling**.

## Features
- **30-Day History Retention**: Powered by SQLite (`data/chat30.db`). All messages, media attachments, voice notes, and call logs are kept for 30 days and automatically purged hourly (and on startup), including deleting expired files from `uploads/`.
- **Photos, Videos, Voice Notes & Files**:
  - Drag & drop or attach images, videos, audio clips, PDFs, ZIPs, and documents (up to 100 MB per file).
  - Paste screenshots directly with `Ctrl+V` / `Cmd+V`.
  - Inline image lightbox with download button.
  - Inline HTML5 video streaming playback with HTTP `Range` request support.
  - Built-in microphone voice-note recorder.
- **Voice & Video Calling (WebRTC)**:
  - Peer-to-peer voice and video calls with live signaling over WebSocket.
  - Mute mic, toggle camera, screen sharing, call timer, incoming call ringtone, and automatic call log entries in the 30-day chat history.
- **Rooms, Direct Messages & Search**:
  - Default rooms (`General`, `Media & Drops`, `Lounge`), create custom rooms, click any online user to DM or call.
  - Instant search across the 30-day message history.
  - Dark & light mode toggle.

## Quick Start

Requires only **Python 3.9+** (no `pip install` or `npm install` needed).

```bash
cd /Users/manish/.gemini/antigravity/scratch/chat30
python3 server.py
```

Then open **http://localhost:8080** in your browser.

### Testing Live Chat & Calls
Open `http://localhost:8080` in a **second browser tab** (or an incognito window / another device on the same Wi-Fi using your computer's local IP) and pick a different display name. You can message in real time, send photos/videos, and place live voice or video calls between the two tabs!
