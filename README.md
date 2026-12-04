# CRM Lite

A simple WhatsApp CRM for small businesses that get leads from **Facebook Click-to-WhatsApp ads**.
一个给中小企业用的简单 WhatsApp CRM：接住 Facebook「点击到 WhatsApp」广告进来的客户，并持续跟进。

| Inbox | Leads | AI Agent | Broadcast |
|---|---|---|---|
| WhatsApp chats + which ad each lead came from | All leads, stage, value, filters | AI drafts replies and follows up on day 2/5/10 | Drip messages to leads who talked to you |

- Works with **Grok, Claude, ChatGPT or Gemini** — pick one in Settings.
- **Grok Bot connection** (optional): CRM Lite wakes your Grok Bot when a customer writes, and lets it read and reply through CRM Lite — even while the bot's computer sleeps.
- Starts with **demo data** so you can see how everything connects before using real WhatsApp.
- Plain Node.js + PostgreSQL + vanilla JavaScript — small enough for your AI assistant to read and customize.

## Start in 1 step · 一步开始

Copy this repo link, paste it into **Grok Bot** (or Claude Code / Codex) and say:
复制这个 repo 的链接，贴到 **Grok Bot**，然后说：

> **Set up CRM Lite for me step by step: https://github.com/wins-academy/crm-lite**
> **帮我一步步安装这个 CRM Lite：https://github.com/wins-academy/crm-lite**

The AI reads GROKBOT.md and walks you through everything. AI 会读 GROKBOT.md，一步步带你做完。

## Get started (manual)

👉 **[SETUP.md](SETUP.md)** — checklist of accounts you need, then step-by-step setup on Railway.

Or tell your AI assistant: *"Read GROKBOT.md in this repo and set up CRM Lite with me step by step."*

## ⚠️ Important

- WhatsApp connects by QR code (like WhatsApp Web). This is **not** the official WhatsApp API.
- Use it to **reply to and follow up with people who messaged you first**. Never blast strangers — WhatsApp bans numbers that do.
- Use a spare or WhatsApp Business number.
- Keep your API keys private. Never put them in the code or in GitHub.

---
© WINS Management. For enrolled students only. Do not redistribute.
