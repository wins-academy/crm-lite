# Setup guide · 安装指南

Follow these steps in order. Your AI assistant (Grok Bot, Claude Code or Codex) can walk you through each one — just say:

> "Read GROKBOT.md (or CLAUDE.md) in this repo and set up CRM Lite with me step by step."

按顺序做。也可以直接跟你的 AI 说：「读这个 repo 的 GROKBOT.md，一步步带我把 CRM Lite 搭起来。」

---

## ✅ Checklist: what you need · 你要准备的东西

| # | Sign up / prepare · 注册或准备 | What it's for · 用来做什么 | Cost · 费用 |
|---|---|---|---|
| 1 | **GitHub** account — github.com | Get your own copy of this code · 存你自己的副本 | Free |
| 2 | **Railway** account — railway.com (sign in with GitHub) | Runs the CRM + database online · 在线运行系统和数据库 | ~USD 5 / month |
| 3 | A **WhatsApp number** (spare phone or WhatsApp Business) | Scan QR to connect · 扫码绑定 | — |
| 4 | **Facebook Page + Meta ad account** | Run Click-to-WhatsApp ads · 跑「点击到 WhatsApp」广告 | Your ad budget |
| 5 | **One AI API key** — *optional, skip if Grok Bot will reply (Step 7)* · 可选，用 Grok Bot 回复就不用 (pick one): xAI Grok — console.x.ai · Anthropic Claude — console.anthropic.com · OpenAI — platform.openai.com · Google Gemini — aistudio.google.com | AI Agent replies to leads · AI 回复客户 | Pay per use (a few USD/month for small volume) |
| 6 | **An AI coding assistant**: Grok Bot (used in class), Claude Code or Codex | Walks you through setup, then customizes the CRM · 带你搭建、之后帮你改 | Subscription |

> ⚠️ **About WhatsApp · 关于 WhatsApp**
> CRM Lite connects by QR code, like WhatsApp Web. This is **not** an official WhatsApp API.
> It is built to **reply to and follow up with people who message you first** (e.g. from your Click-to-WhatsApp ads).
> Do **not** use it to blast strangers — WhatsApp will ban the number. Use a spare or business number.
> 这不是官方接口。只用来回复和跟进主动找你的人。拿来群发陌生号码会被封号。

---

## Step 1 · Get your own copy on GitHub · 复制一份到你的 GitHub

1. Sign in to GitHub (create a free account at github.com if you don't have one).
2. Open https://github.com/wins-academy/crm-lite → click the green **Use this template → Create a new repository** button.
3. Name it e.g. `my-crm`, set it to **Private**, click **Create**.

✔ Check: you see `my-crm` under your own GitHub account.

## Step 2 · Deploy on Railway · 部署到 Railway

1. Go to **railway.com** → **Login with GitHub**.
2. **New Project → Deploy from GitHub repo** → pick `my-crm`. (Allow Railway to access the repo if asked.)
3. In the same project click **+ Create → Database → PostgreSQL**.
4. Click your app service (not the database) → **Variables** → add these 3 variables:

   | Name | Value | Why |
   |---|---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` | connects the app to the database |
   | `ADMIN_PASSWORD` | a strong password you choose (8+ characters) | your login password · 登录密码 |
   | `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` | `0` | stops the old copy before the new one starts, so WhatsApp isn't connected twice |

   Keep the password secret. To change it later, change this variable (everyone gets logged out).
5. App service → **Settings → Networking → Generate Domain**.
6. Wait for the deploy to turn green (1–3 minutes).

✔ Check: opening the domain shows the **CRM Lite** login screen.

## Step 3 · First login + tour the demo · 第一次登录，看模拟数据

1. Open your Railway domain and log in with your `ADMIN_PASSWORD`.
2. Look around — everything you see is **demo data** (a pretend baking school):
   - **Inbox**: chats from leads. The right panel shows which **Facebook ad** they came from and what product they want.
   - **Leads**: everyone in a table. Value = price of products they're interested in.
   - **AI Agent**: replies the AI drafted, waiting for you to Send or Ignore.
   - **Broadcast**: send one message to a filtered group of leads, slowly (drip).
   - **Settings**: WhatsApp, AI, products, ad → product mapping.

✔ Check: you can open a chat, send a reply to a demo lead, and press Send on one of the demo AI drafts.
(Demo leads are fake — nothing is really sent.)

## Step 4 · Connect AI (optional) · 接上 AI（可选）

**Skip this step if your Grok Bot will reply to customers** — you connect it in Step 7, no API key needed here. Without a key the CRM still works: Inbox, Leads, Broadcast and ad tracking all run; only the built-in AI Agent stays off. You can come back to this step any time.
**用 Grok Bot 回复客户的话，这一步直接跳过**，第 7 步接上 Grok Bot 就行，不用在这里贴 key。没有 key，Inbox、Leads、Broadcast、广告来源照样能用，只有内建的 AI Agent 不会动，以后想用再回来做。

Do this step only if you want CRM Lite's **built-in AI Agent** to draft replies by itself, 24 hours, without Grok Bot:

1. Get an API key from the provider you chose (checklist #5). Add a few dollars of credit if needed.
2. CRM → **Settings → AI provider** → click your provider → paste the key → **Save** → **Test connection**.
3. **AI Agent → Settings** → tick **AI Agent on**, keep **Draft — I press Send** → **Save**.
4. **Settings → Practice & demo data → Simulate message**. Wait ~45 seconds.

✔ Check: **AI Agent → Waiting** shows a new draft written by your AI.

## Step 5 · Connect your real WhatsApp · 扫码绑 WhatsApp

1. **Settings → Practice & demo data → ❌ Delete all demo data** (do this first, it can't be undone).
2. **Settings → Lists**: change stages / areas if you want. **Products**: add what you really sell, with prices.
3. **Settings → WhatsApp → Show QR code**.
4. On your phone: WhatsApp → **⋮ / Settings → Linked devices → Link a device** → scan.
5. From another phone, send a WhatsApp message to your number.

✔ Check: the message appears in **Inbox** within a few seconds, and a new lead appears in **Leads**.

## Step 6 · Connect Facebook ads · 接上 Facebook 广告

1. Link the WhatsApp number to your Facebook Page: **Facebook Page → Settings → Linked accounts → WhatsApp → Connect**, enter the number and the code WhatsApp sends you.
2. In **Meta Ads Manager** create a campaign with objective **Engagement** (or **Leads**) → conversion location **Messaging apps → WhatsApp** → choose the number you just linked.
3. When someone clicks the ad and messages you, CRM Lite saves **which ad** they came from (Inbox right panel → "From Facebook ad").
4. **Settings → Facebook ads → product**: the ad appears after its first lead. Choose which product it sells.
   From then on every lead from that ad gets that product automatically.

✔ Check: a test click on your ad shows the ad name in the lead's profile.

## Step 7 · Connect your Grok Bot (optional) · 接上你的 Grok Bot（可选）

Your Grok Bot runs on a computer that **goes to sleep**, so on its own it misses customer messages.
CRM Lite runs 24 hours, so it **wakes the bot** when a customer writes, and lets the bot **read and reply through CRM Lite's WhatsApp**.
Grok Bot 的电脑会休眠，自己会漏掉客户消息。CRM Lite 24 小时在线：客户一来讯就叫醒 Grok Bot，再让它通过 CRM 的 WhatsApp 读消息、回消息。

1. In Grok Bot, create a routine with a **webhook trigger** (for example "reply to new CRM customers"). Copy its **webhook URL** and **key**.
2. **Settings → Grok Bot connection**: paste the URL and the key → tick **Connected** → **Save** → **Test wake**.
3. Press **Make token** and copy it (shown only once). Give the token and your CRM address to Grok Bot, e.g. *"Use the CRM Lite bot API in GROKBOT.md with this token."* Paste the token into Grok Bot's secret settings, not into the chat.
4. If **AI Agent → Send automatically** is on, turn it off (or don't let Grok Bot reply) so customers don't get two answers.

✔ Check: **Test wake** shows *Bot answered (200)*; then send a WhatsApp message from another phone — Grok Bot wakes up and its reply appears in **Inbox**.

## Step 8 · Daily use · 日常使用

- Reply in **Inbox**, or let the AI (Grok Bot, or the built-in AI Agent if you did Step 4) draft and you press Send.
- If you did Step 4: turn on **Follow-ups** (AI Agent → Settings) to nudge quiet leads on day 2, 5 and 10. (Follow-ups only run for real leads, not demo data.)
- If you did Step 4: when you trust the AI, switch to **Send automatically** (it still stops if you replied yourself recently, and never sends at night).
- Fill in **AI Agent → Knowledge base** with your FAQ: location, schedule, payment, refund policy.

## Step 9 · Make it yours · 开始定制

Ask your AI assistant, for example:

- "Add a **Birthday** field to leads and show it in the Inbox profile."
- "Change the stages to: New, Quoted, Paid, Delivered, Lost."
- "Make the AI reply in a more casual Malaysian style, mixing English and 华语."
- "Add a page that shows how many leads each Facebook ad brought this month."

After the AI changes code: it commits and pushes to GitHub → Railway redeploys automatically in ~2 minutes.

---

### Running on your own computer (optional) · 在自己电脑上跑（可选）

Needs Node.js 20+ and PostgreSQL.

```bash
npm install
cp .env.example .env   # then edit DATABASE_URL and ADMIN_PASSWORD
node --env-file=.env server/index.js
```

Open http://localhost:3000
