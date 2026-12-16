# Interactive Approvals Setup Guide (Discord & Slack)

Backenly supports **out-of-band interactive approvals** for **Discord** and **Slack**, allowing project admins and developers to approve or dismiss:
- **MCP Agent Approvals** (branch merges, destructive DDL, restores, rollbacks, protected production changes)
- **Autonomy Health Repairs** (`pending_approval` findings)
- **Architecture Evolution Proposals** (`architecture_evolution` plans)

Every action is cryptographically verified, bound to the exact rehearsed plan (`shownDigest` / `planVersion`), and role-checked before execution. Works in both **Backenly Cloud** (including multi-region projects) and **self-hosted** deployments.

---

## Discord Setup (Step-by-Step)

### 1. Create a Discord Application & Bot
1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application** (e.g., `Backenly Approvals`).
2. On the **General Information** tab, copy the **PUBLIC KEY** (64-character hex string).
3. Go to the **Bot** tab (left sidebar):
   - Click **Reset Token** (or **Add Bot**) and copy the **Bot Token**.
   - *(Optional)* Under **Privileged Gateway Intents**, no privileged intents are required.

### 2. Invite the Bot to Your Server
1. Go to **OAuth2 → URL Generator**.
2. Under **Scopes**, check **`bot`**.
3. Under **Bot Permissions**, check:
   - `View Channels`
   - `Send Messages`
   - `Embed Links`
4. Copy the generated URL at the bottom, open it in your browser, select your Discord server, and click **Authorize**.
5. Verify the bot appears in your server's member list.

### 3. Copy the Target Text Channel ID
1. In Discord, open **User Settings → Advanced** and enable **Developer Mode**.
2. Right-click the **text channel** where approval cards should appear (e.g., `#backend-approvals`) — **not** the server icon — and click **Copy Channel ID**.

> **Troubleshooting `Unknown Channel` (10003):**
> - Ensure you copied the **Text Channel ID**, not the Server (Guild) ID.
> - Confirm the bot is invited to that server.
> - If it is a private channel, explicitly grant the bot role **View Channel** and **Send Messages**.

### 4. Save Credentials in Backenly *First*
> **Important:** Save your **Application Public Key** in Backenly **before** setting the Interactions Endpoint URL in Discord. Discord sends a signed `PING` verification request the moment you save the URL.

1. Open your project in Backenly and go to **Settings → Approval channels** (`#approval-channels`).
2. Toggle **Discord interactive approvals** **ON**.
3. Enter:
   - **Channel ID**: Your copied Text Channel ID
   - **Bot Token**: Your Discord Bot Token (stored encrypted at rest)
   - **Application Public Key (Ed25519)**: The 64-char hex Public Key
4. Click **Save channels**.

### 5. Set the Discord Interactions Endpoint URL
1. Copy the **Interactions URL** shown in Backenly Settings:
   - **Backenly Cloud**: `https://backenly.com/api/integrations/approvals/discord`
   - **Self-hosted / Local tunnel**: `https://<your-domain>/api/integrations/approvals/discord`
2. Return to the **Discord Developer Portal → General Information**.
3. Paste the URL into **INTERACTIONS ENDPOINT URL** and click **Save Changes**.
4. Discord will verify the Ed25519 signature and confirm: *"All your edits have been carefully saved."*

### 6. Test Connectivity & User Mapping
1. In Backenly **Settings → Approval channels**, click **Send test card**.
2. A test embed with **Approve & Run**, **Dismiss**, and **Open Console** buttons will appear in your Discord channel.
3. **Who can click Approve / Dismiss?**
   - Backenly resolves the clicking Discord user (`user.id`) against `User.provider === 'discord'` (`providerId`) or the project's `discordUserMap` (`{ "<discordUserId>": "admin@company.com" }`), then verifies `canAdministerProject` (for MCP & Architecture) or `canWriteProject` (for Autonomy fixes).

---

## Slack Setup (Step-by-Step)

1. Go to [Slack API Apps](https://api.slack.com/apps) → **Create New App** → **From scratch**.
2. Under **OAuth & Permissions → Bot Token Scopes**, add:
   - `chat:write`
   - `users:read.email` (used to match the clicking Slack user's email to their Backenly account)
3. Install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
4. Under **Basic Information → App Credentials**, copy the **Signing Secret**.
5. Invite the bot to your target channel (`/invite @Backenly Approvals`) and copy the **Channel ID** (from channel details, e.g., `C0123456789`).
6. In Backenly **Settings → Approval channels**:
   - Toggle **Slack interactive approvals** **ON**, enter Channel ID, Bot Token, and Signing Secret, and click **Save channels**.
7. In Slack App settings → **Interactivity & Shortcuts**, turn Interactivity **ON** and set the **Request URL** to:
   - `https://<your-domain>/api/integrations/approvals/slack`
8. Click **Send test card** in Backenly Settings to verify.
